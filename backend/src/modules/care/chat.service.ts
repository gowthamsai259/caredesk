import { ForbiddenException, HttpException, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { AgentPromptService } from '../admin/agent-prompt.service';
import { DirectoryService } from '../admin/directory.service';
import { ModelSettingsService } from '../admin/model-settings.service';
import { TraceService } from '../admin/trace.service';
import { KnowledgeService, type KnowledgePassage } from '../knowledge/knowledge.service';
import { AppointmentsService, type AppointmentAvailability } from '../appointments/appointments.service';
import type { ChatMessageDto } from './chat-message.dto';

type ConversationMessage = { role: 'user' | 'assistant'; content: string; metadata?: Record<string, unknown> | null };
type SourceReference = { title: string; url: string };
type SupervisorAction = 'ask_symptoms' | 'search_references' | 'route_department' | 'schedule_appointment' | 'book_appointment' | 'appointment_status' | 'urgent_guidance' | 'respond';
type AppointmentSelection = { doctorId: string; startDateTime: string; endDateTime: string };
type SupervisorDecision = { action: SupervisorAction; task?: string; query?: string; response?: string; recommendedDepartmentId?: string; requestedAppointmentDate?: string; requestedAppointmentTime?: string; appointmentSelection?: AppointmentSelection };
type ToolObservation = { tool: string; success: boolean; request: Record<string, unknown>; result?: unknown; error?: string };
type DirectoryDoctor = { id: string; department_id: string; full_name: string; specialty: string; email: string | null; bio: string; active: boolean };
type DirectoryDepartment = { id: string; name: string; description: string; active: boolean };

const supervisorActions = new Set<SupervisorAction>(['ask_symptoms', 'search_references', 'route_department', 'schedule_appointment', 'book_appointment', 'appointment_status', 'urgent_guidance', 'respond']);

const CareGraphState = Annotation.Root({
  userId: Annotation<string>(),
  conversationId: Annotation<string>(),
  supervisorPrompt: Annotation<string>(),
  decisionContract: Annotation<string>(),
  history: Annotation<ConversationMessage[]>(),
  observations: Annotation<ToolObservation[]>(),
  passages: Annotation<KnowledgePassage[]>(),
  activeDepartments: Annotation<Array<Pick<DirectoryDepartment, 'id' | 'name' | 'description'>>>(),
  activeDoctors: Annotation<DirectoryDoctor[]>(),
  recommendedDepartment: Annotation<Pick<DirectoryDepartment, 'id' | 'name' | 'description'> | null>(),
  routingSearchCompleted: Annotation<boolean>(),
  decision: Annotation<SupervisorDecision>(),
  bookingConfirmed: Annotation<boolean>(),
  reply: Annotation<string>(),
  route: Annotation<string>(),
  promptSource: Annotation<string>(),
  urgent: Annotation<boolean>(),
  appointments: Annotation<AppointmentAvailability | null>(),
});

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private databaseClient: SupabaseClient | null = null;
  private conversationGraph!: ReturnType<ChatService['createConversationGraph']>;

  constructor(
    private readonly config: ConfigService,
    private readonly knowledge: KnowledgeService,
    private readonly models: ModelSettingsService,
    private readonly traces: TraceService,
    private readonly prompts: AgentPromptService,
    private readonly directory: DirectoryService,
    private readonly appointments: AppointmentsService,
  ) {
    this.conversationGraph = this.createConversationGraph();
  }

  async saveAndReply(userId: string, message: ChatMessageDto) {
    const db = this.client();
    const conversationId = await this.getConversationId(db, userId, message.conversationId, message.content);
    const userMessage = await this.insertMessage(db, {
      conversation_id: conversationId, user_id: userId, role: 'user', content: message.content.trim(),
    });
    const history = await this.getConversationMessages(db, userId, conversationId);
    const supervisor = await this.prompts.resolve('supervisor', userId);
    const decisionContract = supervisor.settings.decisionContract;
    if (!decisionContract?.trim()) throw new ServiceUnavailableException('Supervisor routing instructions are missing. Reapply agents.sql.');

    let result: Awaited<ReturnType<typeof this.conversationGraph.invoke>>;
    try {
      result = await this.conversationGraph.invoke({
        userId, conversationId, supervisorPrompt: supervisor.prompt, decisionContract,
        history, observations: [], passages: [], activeDepartments: [], activeDoctors: [], recommendedDepartment: this.latestRecommendedDepartment(history), routingSearchCompleted: false, decision: { action: 'respond' },
        reply: '', route: '', promptSource: supervisor.source, urgent: false, appointments: null, bookingConfirmed: false,
      }, {
        recursionLimit: 12,
        configurable: { thread_id: conversationId },
        metadata: { care_desk_session_id: conversationId, care_desk_user_id: userId },
        tags: ['care-desk'],
      });
    } catch (error) {
      this.logger.error(`Care workflow failed for session ${conversationId}: ${error instanceof Error ? error.message : 'unknown error'}`);
      const fallback = 'I saved your message, but I could not complete a reply just now. Please try again in a moment.';
      const assistantMessage = await this.insertMessage(db, {
        conversation_id: conversationId, user_id: userId, role: 'assistant', content: fallback,
        metadata: { route: 'processing_error', session_id: conversationId },
      });
      return { conversationId, sessionId: conversationId, userMessage, assistantMessage: { ...assistantMessage, kind: 'notice', sources: [] } };
    }
    if (!result.reply?.trim()) throw new ServiceUnavailableException('The care workflow did not complete a response. Please try again.');
    const sources = this.toSourceReferences(result.passages ?? []);
    const assistantMessage = await this.insertMessage(db, {
      conversation_id: conversationId,
      user_id: userId,
      role: 'assistant',
      content: result.reply.trim(),
      metadata: { route: result.route, prompt_source: result.promptSource, sources, urgent: result.urgent, appointments: result.appointments ?? null, recommended_department: result.recommendedDepartment ?? null, booking_confirmed: result.bookingConfirmed },
    });
    return { conversationId, sessionId: conversationId, userMessage, assistantMessage: { ...assistantMessage, kind: result.urgent ? 'urgent' : undefined, sources, appointments: result.appointments ?? undefined, bookingConfirmed: result.bookingConfirmed } };
  }

  private createConversationGraph() {
    const graph = new StateGraph(CareGraphState)
      .addNode('supervisor', async (state) => {
        const urgentGuidanceAlreadySent = state.history.some((message) => message.role === 'assistant' && message.metadata?.urgent === true);
        const directory = await this.directory.list() as { departments: DirectoryDepartment[]; doctors: DirectoryDoctor[] };
        const activeDepartments = directory.departments.filter((department) => department.active).map(({ id, name, description }) => ({ id, name, description }));
        const activeDoctors = directory.doctors.filter((doctor) => doctor.active);
        let decision = await this.askSupervisor(state.supervisorPrompt, state.decisionContract, state.history, state.observations, state.passages, activeDepartments, activeDoctors, state.recommendedDepartment, urgentGuidanceAlreadySent, state.routingSearchCompleted, { userId: state.userId, conversationId: state.conversationId });
        if (state.routingSearchCompleted && decision.action === 'route_department') {
          decision = {
            action: 'respond',
            response: state.observations.some((item) => item.tool === 'pinecone.medlineplus.department_search' && item.success)
              ? 'I could not find a relevant department match in the health references. You can share another symptom detail, or contact the clinic for help choosing a department.'
              : 'I could not check the health references just now. Please try again shortly or contact the clinic for help choosing a department.',
          };
        }
        let recommendedDepartment = state.recommendedDepartment;
        if (decision.recommendedDepartmentId) {
          const selected = activeDepartments.find((department) => department.id === decision.recommendedDepartmentId);
          if (selected && (state.routingSearchCompleted || state.recommendedDepartment?.id === selected.id)) recommendedDepartment = selected;
          else decision = { action: 'respond', response: 'I could not verify a suitable department from the available health references. Please share another relevant symptom detail or contact the clinic for help.' };
        }
        if ((decision.action === 'schedule_appointment' || decision.action === 'book_appointment') && !recommendedDepartment) {
          decision = { action: 'respond', response: 'I need to identify a suitable department before I can help with an appointment. Could you share another detail about your symptoms?' };
        }
        if (decision.action === 'book_appointment') {
          const selection = decision.appointmentSelection;
          const doctor = selection ? activeDoctors.find((item) => item.id === selection.doctorId) : undefined;
          if (!selection || !doctor || doctor.department_id !== recommendedDepartment?.id) {
            decision = { action: 'respond', response: 'Which doctor and exact date and time would you like me to book?' };
          }
        }
        return {
          decision,
          route: decision.action,
          reply: decision.action === 'respond' || decision.action === 'urgent_guidance' || decision.action === 'ask_symptoms' ? this.requireResponse(decision.response, decision.action) : '',
          urgent: decision.action === 'urgent_guidance',
          activeDepartments,
          activeDoctors,
          recommendedDepartment,
          promptSource: state.promptSource,
        };
      })
      .addNode('search_references', async (state) => {
        const query = state.decision.query?.trim();
        if (!query) throw new InternalServerErrorException('Supervisor selected reference search without a query.');
        const startedAt = new Date().toISOString();
        const started = Date.now();
        const request = { query, topK: 5 };
        try {
          const passages = await this.knowledge.search(query, 5);
          const result = { passages };
          await this.traces.record({ userId: state.userId, conversationId: state.conversationId, eventType: 'tool_call', name: 'pinecone.search', status: 'success', request, response: result, startedAt, durationMs: Date.now() - started });
          return { passages: [...state.passages, ...passages], observations: [...state.observations, { tool: 'pinecone.search', success: true, request, result }] };
        } catch (error) {
          const errorText = error instanceof Error ? error.message : 'Reference search failed.';
          await this.traces.record({ userId: state.userId, conversationId: state.conversationId, eventType: 'tool_call', name: 'pinecone.search', status: 'failed', request, error: errorText, startedAt, durationMs: Date.now() - started });
          return { observations: [...state.observations, { tool: 'pinecone.search', success: false, request, error: errorText }] };
        }
      })
      .addNode('route_department', async (state) => {
        if (state.routingSearchCompleted) return { observations: state.observations };
        const query = state.decision.query?.trim();
        if (!query) throw new InternalServerErrorException('Supervisor selected department routing without a symptom summary query.');
        const startedAt = new Date().toISOString();
        const started = Date.now();
        const topK = 5;
        const namespace = this.config.get<string>('PINECONE_NAMESPACE') || 'medlineplus-en';
        const request = { query, topK, namespace };
        try {
          const retrieved = await this.knowledge.search(query, topK);
          const directory = await this.directory.list() as { departments: DirectoryDepartment[] };
          const activeDepartments = directory.departments.filter((department) => department.active).map(({ id, name, description }) => ({ id, name, description }));
          const result = { rawMatchCount: retrieved.length, rawMatches: retrieved, activeDepartments };
          await this.traces.record({ userId: state.userId, conversationId: state.conversationId, eventType: 'tool_call', name: 'pinecone.medlineplus.department_search', status: 'success', request, response: result, startedAt, durationMs: Date.now() - started });
          return { passages: [...state.passages, ...retrieved], activeDepartments, recommendedDepartment: null, routingSearchCompleted: true, observations: [...state.observations, { tool: 'pinecone.medlineplus.department_search', success: true, request, result }] };
        } catch (error) {
          const errorText = error instanceof Error ? error.message : 'Department routing search failed.';
          await this.traces.record({ userId: state.userId, conversationId: state.conversationId, eventType: 'tool_call', name: 'pinecone.medlineplus.department_search', status: 'failed', request, error: errorText, startedAt, durationMs: Date.now() - started });
          return { routingSearchCompleted: true, observations: [...state.observations, { tool: 'pinecone.medlineplus.department_search', success: false, request, error: errorText }] };
        }
      })
      .addNode('appointment_availability', async (state) => {
        if (!state.recommendedDepartment) {
          return { reply: 'I could not verify a suitable department, so I cannot check appointment availability yet.', appointments: null };
        }
        const doctors = state.activeDoctors.filter((doctor) => doctor.department_id === state.recommendedDepartment?.id);
        const startedAt = new Date().toISOString();
        const started = Date.now();
        const request = {
          departmentId: state.recommendedDepartment.id,
          requestedDate: state.decision.requestedAppointmentDate ?? null,
          requestedTime: state.decision.requestedAppointmentTime ?? null,
          doctorIds: doctors.map((doctor) => doctor.id),
        };
        try {
          const availability = await this.appointments.availability(state.decision.requestedAppointmentDate, doctors.map((doctor) => doctor.id));
          const response = { appointmentDate: availability.date, availableSlots: availability.doctors.flatMap((doctor) => doctor.slots.map((slot) => ({ doctorId: doctor.id, doctorName: doctor.name, specialty: doctor.specialty, department: doctor.department, slot }))), error: availability.error };
          await this.traces.record({ userId: state.userId, conversationId: state.conversationId, eventType: 'tool_call', name: 'appointments.availability', status: availability.error ? 'failed' : 'success', request, response, error: availability.error, startedAt, durationMs: Date.now() - started });
          return { reply: this.formatAvailabilityReply(state.recommendedDepartment.name, availability, state.decision.requestedAppointmentTime), appointments: availability };
        } catch (error) {
          const errorText = error instanceof Error ? error.message : 'Calendar availability check failed.';
          await this.traces.record({ userId: state.userId, conversationId: state.conversationId, eventType: 'tool_call', name: 'appointments.availability', status: 'failed', request, error: errorText, startedAt, durationMs: Date.now() - started });
          return { reply: error instanceof HttpException && error.getStatus() === 409
            ? `${errorText} Please give me another date within the next seven days.`
            : 'I could not check the shared clinic calendar right now. Please try again shortly.', appointments: null };
        }
      })
      .addNode('book_appointment', async (state) => {
        const selection = state.decision.appointmentSelection;
        const doctor = selection ? state.activeDoctors.find((item) => item.id === selection.doctorId) : undefined;
        if (!selection || !doctor || !state.recommendedDepartment || doctor.department_id !== state.recommendedDepartment.id) {
          return { reply: 'I could not match that request to a doctor in the recommended department. Please tell me the doctor, date, and exact time you want.', route: 'appointment_booking', bookingConfirmed: false };
        }
        const startedAt = new Date().toISOString();
        const started = Date.now();
        const request = { doctorId: selection.doctorId, startDateTime: selection.startDateTime, endDateTime: selection.endDateTime };
        try {
          const booking = await this.appointments.book(state.userId, {
            conversationId: state.conversationId,
            ...selection,
            confirmed: true,
          });
          const when = new Intl.DateTimeFormat('en-IN', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(booking.startDateTime));
          const reply = `Your appointment with Dr. ${booking.doctor}${booking.specialty ? ` (${booking.specialty})` : ''} is confirmed for ${when}. A calendar invitation has been sent to your signed-in email.`;
          await this.traces.record({ userId: state.userId, conversationId: state.conversationId, eventType: 'tool_call', name: 'appointments.book', status: 'success', request, response: { appointmentId: booking.id, doctor: booking.doctor, startDateTime: booking.startDateTime, endDateTime: booking.endDateTime }, startedAt, durationMs: Date.now() - started });
          return { reply, route: 'appointment_booking', bookingConfirmed: true };
        } catch (error) {
          const errorText = error instanceof Error ? error.message : 'Appointment booking failed.';
          await this.traces.record({ userId: state.userId, conversationId: state.conversationId, eventType: 'tool_call', name: 'appointments.book', status: 'failed', request, error: errorText, startedAt, durationMs: Date.now() - started });
          const status = error instanceof HttpException ? error.getStatus() : 0;
          return {
            reply: status === 409
              ? 'That exact appointment slot is no longer available. Please tell me another date and time that works for you.'
              : 'I could not complete the booking on the clinic calendar. Please try again or tell me another date and time.',
            route: 'appointment_booking', bookingConfirmed: false,
          };
        }
      })
      .addNode('appointment_status', async (state) => {
        const booking = await this.appointments.latestForConversation(state.userId, state.conversationId);
        const bookingConfirmed = booking?.status === 'confirmed';
        const reply = bookingConfirmed
          ? `Your appointment with ${booking.doctor}${booking.specialty ? ` (${booking.specialty})` : ''} is confirmed for ${new Intl.DateTimeFormat('en-IN', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(booking.startDateTime))}. The calendar invitation was sent to your signed-in email.`
          : booking?.status === 'pending'
            ? 'Your appointment request is still being submitted to the calendar. I will confirm it after the calendar responds successfully.'
            : booking?.status === 'failed'
              ? 'The latest appointment attempt was not completed. Tell me the doctor, date, and time you want, and I can try again.'
              : 'There is no confirmed appointment in this conversation yet. Tell me the doctor, date, and time you would like.';
        return { reply, route: 'appointment_status', bookingConfirmed };
      })
      .addConditionalEdges('supervisor', (state) => state.decision.action, {
        ask_symptoms: END,
        search_references: 'search_references',
        route_department: 'route_department',
        schedule_appointment: 'appointment_availability',
        book_appointment: 'book_appointment',
        appointment_status: 'appointment_status',
        urgent_guidance: END,
        respond: END,
      })
      .addEdge(START, 'supervisor')
      .addEdge('search_references', 'supervisor')
      .addEdge('route_department', 'supervisor')
      .addEdge('appointment_availability', END)
      .addEdge('book_appointment', END)
      .addEdge('appointment_status', END);
    return graph.compile();
  }

  private async askSupervisor(
    systemPrompt: string,
    decisionContract: string,
    history: ConversationMessage[],
    toolResults: ToolObservation[],
    passages: KnowledgePassage[],
    activeDepartments: Array<Pick<DirectoryDepartment, 'id' | 'name' | 'description'>>,
    activeDoctors: DirectoryDoctor[],
    recommendedDepartment: Pick<DirectoryDepartment, 'id' | 'name' | 'description'> | null,
    urgentGuidanceAlreadySent: boolean,
    routingSearchCompleted: boolean,
    traceContext: { userId: string; conversationId: string },
  ): Promise<SupervisorDecision> {
    const input = JSON.stringify({
      conversation: this.serializeHistory(history),
      latestPatientMessage: [...history].reverse().find((item) => item.role === 'user')?.content ?? '',
      currentClinicDate: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()),
      toolResults,
      healthReferences: passages,
      activeDepartments,
      activeDoctors: activeDoctors.map(({ id, full_name, specialty, department_id }) => ({ id, name: full_name, specialty, departmentId: department_id })),
      recommendedDepartment,
      previouslyOfferedAppointments: this.latestOfferedAppointments(history),
      urgentGuidanceAlreadySent,
      routingSearchCompleted,
    });
    const runtimeInstructions = 'Workflow rules: Consider the complete conversation and supplied results before choosing an action. Return one JSON object using this schema: {"action":"ask_symptoms|search_references|route_department|schedule_appointment|book_appointment|appointment_status|urgent_guidance|respond","task":"brief action instruction","query":null,"response":null,"recommendedDepartmentId":null,"requestedAppointmentDate":null,"requestedAppointmentTime":null,"appointmentSelection":null}. These rules replace conflicting legacy prompt fields about confirmedBooking, client-side matching, confirmation phrases, or UI selection. For ask_symptoms, respond with one concise focused question. For route_department, query Pinecone only after enough patient-reported symptom detail exists; write one concise query using reported facts, then select a supported active department from the returned references. Never diagnose or guess a department. Use schedule_appointment when the patient wants to see available appointments. Return a patient-stated date as YYYY-MM-DD and time as h:mm AM/PM when available; otherwise use null. The backend checks and formats verified slots. Use book_appointment when the patient clearly wants a booking and the doctor, date, and exact slot can be resolved from the conversation, activeDoctors, and previouslyOfferedAppointments. Resolve partial follow-up replies using the preceding conversation and offered slot data. Return appointmentSelection with the exact doctorId, startDateTime, and endDateTime copied from the matching active doctor or offered slot. Do not perform another availability lookup before this action; the booking service validates the exact slot against the live calendar. If doctor/date/time cannot be resolved uniquely, use respond to ask only for the missing detail. Do not choose book_appointment merely because the patient asks to view slots. If active doctors have equal matching slots and the user has not identified a doctor, ask which doctor. Use appointment_status when the patient asks for the status of an appointment in this conversation. For possible emergencies, use urgent_guidance and advise seeking emergency care now. If urgent guidance was already sent, address the latest request without repeating it unless symptoms are new or clearly worse. Never claim booking succeeded until the booking service returns success.';
    const result = await this.models.generateCareResponse(`${systemPrompt}\n\n${decisionContract}\n\n${runtimeInstructions}`, input, { ...traceContext, agentName: 'supervisor' });
    return this.parseDecision(result.content);
  }

  private formatAvailabilityReply(department: string, availability: AppointmentAvailability, requestedTime?: string) {
    const dateLabel = new Intl.DateTimeFormat('en-IN', {
      weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'Asia/Kolkata',
    }).format(new Date(`${availability.date}T12:00:00+05:30`));
    if (availability.error) return 'I could not check the shared clinic calendar right now. Please try again shortly.';

    const doctorsWithSlots = availability.doctors.filter((doctor) => doctor.slots.length > 0);
    if (!doctorsWithSlots.length) {
      return `There are no open appointment slots in ${department} for ${dateLabel} (India time). Please tell me another date and a time that works for you.`;
    }

    const normaliseTime = (value: string) => {
      const match = value.toLowerCase().match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/);
      if (!match) return undefined;
      let hour = Number(match[1]);
      if (match[3] === 'pm' && hour < 12) hour += 12;
      if (match[3] === 'am' && hour === 12) hour = 0;
      return `${String(hour).padStart(2, '0')}:${match[2] ?? '00'}`;
    };
    const exactTimeDoctors = requestedTime
      ? doctorsWithSlots.flatMap((doctor) => doctor.slots
        .filter((slot) => normaliseTime(slot.label) === normaliseTime(requestedTime))
        .map((slot) => ({ doctor, slot })))
      : [];
    const outputDoctors = requestedTime && exactTimeDoctors.length
      ? exactTimeDoctors.map(({ doctor, slot }) => ({ ...doctor, slots: [slot] }))
      : doctorsWithSlots;
    const heading = requestedTime && !exactTimeDoctors.length
      ? `I could not find an open ${requestedTime} slot for ${dateLabel}. Here are the available times in ${department}:`
      : `Available appointments in ${department} for ${dateLabel} (India time):`;
    const lines = outputDoctors.map((doctor) =>
      `• ${doctor.name}${doctor.specialty ? ` (${doctor.specialty})` : ''}: ${doctor.slots.map((slot) => slot.label).join(', ')}`);
    return `${heading}\n${lines.join('\n')}\nLet me know which doctor and exact time slot you would like.`;
  }

  private parseDecision(content: string): SupervisorDecision {
    const trimmed = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start < 0 || end <= start) throw new InternalServerErrorException('Supervisor returned an invalid routing response.');
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed.slice(start, end + 1)); }
    catch { throw new InternalServerErrorException('Supervisor returned an invalid routing response.'); }
    if (!parsed || typeof parsed !== 'object') throw new InternalServerErrorException('Supervisor returned an invalid routing response.');
    const decision = parsed as Record<string, unknown>;
    if (typeof decision.action !== 'string' || !supervisorActions.has(decision.action as SupervisorAction)) throw new InternalServerErrorException('Supervisor selected an unknown action.');
    return {
      action: decision.action as SupervisorAction,
      task: typeof decision.task === 'string' ? decision.task : undefined,
      query: typeof decision.query === 'string' ? decision.query : undefined,
      response: typeof decision.response === 'string' ? decision.response : undefined,
      recommendedDepartmentId: typeof decision.recommendedDepartmentId === 'string' ? decision.recommendedDepartmentId : undefined,
      requestedAppointmentDate: typeof decision.requestedAppointmentDate === 'string' ? decision.requestedAppointmentDate : undefined,
      requestedAppointmentTime: typeof decision.requestedAppointmentTime === 'string' ? decision.requestedAppointmentTime : undefined,
      appointmentSelection: this.parseAppointmentSelection(decision.appointmentSelection),
    };
  }

  private parseAppointmentSelection(value: unknown): AppointmentSelection | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const selection = value as Record<string, unknown>;
    if (typeof selection.doctorId !== 'string' || typeof selection.startDateTime !== 'string' || typeof selection.endDateTime !== 'string') return undefined;
    return { doctorId: selection.doctorId, startDateTime: selection.startDateTime, endDateTime: selection.endDateTime };
  }

  private requireResponse(response: string | undefined, action: string) {
    if (!response?.trim()) throw new InternalServerErrorException(`Supervisor selected ${action} without a patient response.`);
    return response.trim();
  }

  private serializeHistory(history: ConversationMessage[]) {
    return history.map((message) => ({ speaker: message.role === 'user' ? 'patient' : 'care_desk', text: message.content }));
  }

  private latestRecommendedDepartment(history: ConversationMessage[]): Pick<DirectoryDepartment, 'id' | 'name' | 'description'> | null {
    const latest = [...history].reverse().find((message) => message.role === 'assistant' && message.metadata && Object.hasOwn(message.metadata, 'recommended_department'));
    const value = latest?.metadata?.recommended_department;
    if (!value || typeof value !== 'object') return null;
    const department = value as Record<string, unknown>;
    if (typeof department.id !== 'string' || typeof department.name !== 'string') return null;
    return { id: department.id, name: department.name, description: typeof department.description === 'string' ? department.description : '' };
  }

  private latestOfferedAppointments(history: ConversationMessage[]): AppointmentAvailability | null {
    const message = [...history].reverse().find((item) => {
      const value = item.role === 'assistant' ? item.metadata?.appointments : null;
      return Boolean(value && typeof value === 'object' && !Array.isArray(value));
    });
    const value = message?.metadata?.appointments;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const appointments = value as Partial<AppointmentAvailability>;
    if (typeof appointments.date !== 'string' || !Array.isArray(appointments.doctors)) return null;
    return appointments as AppointmentAvailability;
  }

  private toSourceReferences(passages: KnowledgePassage[]): SourceReference[] {
    const seen = new Set<string>();
    return passages.flatMap((passage) => {
      if (!passage.sourceUrl || seen.has(passage.sourceUrl)) return [];
      seen.add(passage.sourceUrl);
      return [{ title: passage.title, url: passage.sourceUrl }];
    });
  }

  private async getConversationMessages(db: SupabaseClient, userId: string, conversationId: string): Promise<ConversationMessage[]> {
    const { data, error } = await db.from('messages').select('role, content, metadata').eq('conversation_id', conversationId).eq('user_id', userId).order('created_at', { ascending: true }).limit(40);
    if (error) throw new InternalServerErrorException('Could not load the conversation history.');
    return (data ?? []).filter((row) => row.role === 'user' || row.role === 'assistant') as ConversationMessage[];
  }

  private async getConversationId(db: SupabaseClient, userId: string, requestedId: string | undefined, firstMessage: string) {
    if (requestedId) {
      const { data, error } = await db.from('conversations').select('id').eq('id', requestedId).eq('user_id', userId).maybeSingle();
      if (error) throw new InternalServerErrorException('Could not load the conversation.');
      if (!data) throw new ForbiddenException('This conversation does not belong to the signed-in user.');
      return data.id as string;
    }
    const title = firstMessage.trim().replace(/\s+/g, ' ').slice(0, 80) || 'Care conversation';
    const { data, error } = await db.from('conversations').insert({ user_id: userId, title }).select('id').single();
    if (error || !data) throw new InternalServerErrorException('Could not create a conversation. Apply schema.sql and try again.');
    return data.id as string;
  }

  private async insertMessage(db: SupabaseClient, row: Record<string, unknown>) {
    const { data, error } = await db.from('messages').insert(row).select('id, role, content, metadata, created_at').single();
    if (error || !data) throw new InternalServerErrorException('Could not save the chat message. Apply schema.sql and try again.');
    return data;
  }

  private client() {
    if (this.databaseClient) return this.databaseClient;
    const url = this.config.get<string>('SUPABASE_URL');
    const serviceRoleKey = this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceRoleKey) throw new ServiceUnavailableException('Supabase database access is not configured.');
    this.databaseClient = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    return this.databaseClient;
  }
}
