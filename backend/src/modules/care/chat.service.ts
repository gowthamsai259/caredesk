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
type SupervisorAction = 'ask_symptoms' | 'search_references' | 'route_department' | 'schedule_appointment' | 'urgent_guidance' | 'respond';
type SupervisorDecision = { action: SupervisorAction; task?: string; query?: string; response?: string; recommendedDepartmentId?: string; requestedAppointmentDate?: string; requestedAppointmentTime?: string; confirmedBooking: boolean };
type ToolObservation = { tool: string; success: boolean; request: Record<string, unknown>; result?: unknown; error?: string };
type DirectoryDoctor = { id: string; department_id: string; full_name: string; specialty: string; email: string | null; bio: string; active: boolean };
type DirectoryDepartment = { id: string; name: string; description: string; active: boolean };

const supervisorActions = new Set<SupervisorAction>(['ask_symptoms', 'search_references', 'route_department', 'schedule_appointment', 'urgent_guidance', 'respond']);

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
    if (/\b(?:did it get booked|is it booked|was it booked|has it been booked|appointment status|booking status)\b/i.test(message.content)) {
      const latestBooking = await this.appointments.latestForConversation(userId, conversationId);
      let content: string;
      let bookingConfirmed = false;
      if (latestBooking?.status === 'confirmed') {
        const when = new Intl.DateTimeFormat('en-IN', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(latestBooking.startDateTime));
        content = `Yes. Your appointment with ${latestBooking.doctor}${latestBooking.specialty ? ` (${latestBooking.specialty})` : ''} is confirmed for ${when}. The calendar invitation was sent to your signed-in email.`;
        bookingConfirmed = true;
      } else if (latestBooking?.status === 'pending') {
        content = 'Your appointment request is currently being submitted to the calendar. I will confirm it only after the calendar responds successfully.';
      } else {
        content = 'No appointment is booked yet. Choose an exact open doctor and time, or name that exact choice in chat, and Care Desk will submit the booking.';
      }
      const assistantMessage = await this.insertMessage(db, {
        conversation_id: conversationId, user_id: userId, role: 'assistant', content,
        metadata: { route: 'appointment_status', booking_confirmed: bookingConfirmed, appointment_status: latestBooking?.status ?? 'none' },
      });
      return { conversationId, sessionId: conversationId, userMessage, assistantMessage: { ...assistantMessage, bookingConfirmed, sources: [] } };
    }
    if (message.confirmBooking === true) {
      if (!message.appointmentSelection) {
        const content = 'Choose a doctor and an available time first. Then type “confirm booking” here to book it.';
        const assistantMessage = await this.insertMessage(db, {
          conversation_id: conversationId, user_id: userId, role: 'assistant', content,
          metadata: { route: 'booking_confirmation_needed', booking_confirmed: false },
        });
        return { conversationId, sessionId: conversationId, userMessage, assistantMessage: { ...assistantMessage, bookingConfirmed: false, sources: [] } };
      }
      try {
        const booking = await this.appointments.book(userId, {
          conversationId,
          doctorId: message.appointmentSelection.doctorId,
          startDateTime: message.appointmentSelection.startDateTime,
          endDateTime: message.appointmentSelection.endDateTime,
          confirmed: true,
        });
        const when = new Intl.DateTimeFormat('en-IN', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(booking.startDateTime));
        const content = `Your appointment with ${booking.doctor} (${booking.specialty}) is confirmed for ${when}. A calendar invitation has been sent to your signed-in email.`;
        const assistantMessage = await this.insertMessage(db, {
          conversation_id: conversationId, user_id: userId, role: 'assistant', content,
          metadata: { route: 'appointment_booking', booking_confirmed: true, appointment_id: booking.id, doctor_id: message.appointmentSelection.doctorId, starts_at: booking.startDateTime },
        });
        return { conversationId, sessionId: conversationId, userMessage, assistantMessage: { ...assistantMessage, bookingConfirmed: true, sources: [] } };
      } catch (error) {
        const status = error instanceof HttpException ? error.getStatus() : 0;
        const content = status === 409
          ? 'That appointment time is no longer available. Please choose another open slot.'
          : 'I could not complete the booking right now. Please try again or choose another available time.';
        const assistantMessage = await this.insertMessage(db, {
          conversation_id: conversationId, user_id: userId, role: 'assistant', content,
          metadata: { route: 'appointment_booking', booking_confirmed: false },
        });
        return { conversationId, sessionId: conversationId, userMessage, assistantMessage: { ...assistantMessage, bookingConfirmed: false, sources: [] } };
      }
    }
    const history = await this.getConversationMessages(db, userId, conversationId);
    const supervisor = await this.prompts.resolve('supervisor', userId);
    const decisionContract = supervisor.settings.decisionContract;
    if (!decisionContract?.trim()) throw new ServiceUnavailableException('Supervisor routing instructions are missing. Reapply agents.sql.');

    let result: Awaited<ReturnType<typeof this.conversationGraph.invoke>>;
    try {
      result = await this.conversationGraph.invoke({
        userId, conversationId, supervisorPrompt: supervisor.prompt, decisionContract,
        history, observations: [], passages: [], activeDepartments: [], activeDoctors: [], recommendedDepartment: this.latestRecommendedDepartment(history), routingSearchCompleted: false, decision: { action: 'respond', confirmedBooking: false },
        reply: '', route: '', promptSource: supervisor.source, urgent: false, appointments: null,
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
      metadata: { route: result.route, prompt_source: result.promptSource, sources, urgent: result.urgent, appointments: result.appointments ?? null, recommended_department: result.recommendedDepartment ?? null },
    });
    return { conversationId, sessionId: conversationId, userMessage, assistantMessage: { ...assistantMessage, kind: result.urgent ? 'urgent' : undefined, sources, appointments: result.appointments ?? undefined } };
  }

  private createConversationGraph() {
    const graph = new StateGraph(CareGraphState)
      .addNode('supervisor', async (state) => {
        const urgentGuidanceAlreadySent = state.history.some((message) => message.role === 'assistant' && message.metadata?.urgent === true);
        const directory = await this.directory.list() as { departments: DirectoryDepartment[]; doctors: DirectoryDoctor[] };
        const activeDepartments = directory.departments.filter((department) => department.active).map(({ id, name, description }) => ({ id, name, description }));
        const activeDoctors = directory.doctors.filter((doctor) => doctor.active);
        let decision = await this.askSupervisor(state.supervisorPrompt, state.decisionContract, state.history, state.observations, state.passages, activeDepartments, state.recommendedDepartment, urgentGuidanceAlreadySent, state.routingSearchCompleted, { userId: state.userId, conversationId: state.conversationId });
        if (state.routingSearchCompleted && decision.action === 'route_department') {
          decision = {
            action: 'respond', confirmedBooking: false,
            response: state.observations.some((item) => item.tool === 'pinecone.medlineplus.department_search' && item.success)
              ? 'I could not find a relevant department match in the health references. You can share another symptom detail, or contact the clinic for help choosing a department.'
              : 'I could not check the health references just now. Please try again shortly or contact the clinic for help choosing a department.',
          };
        }
        let recommendedDepartment = state.recommendedDepartment;
        if (decision.recommendedDepartmentId) {
          const selected = activeDepartments.find((department) => department.id === decision.recommendedDepartmentId);
          if (selected && (state.routingSearchCompleted || state.recommendedDepartment?.id === selected.id)) recommendedDepartment = selected;
          else decision = { action: 'respond', confirmedBooking: false, response: 'I could not verify a suitable department from the available health references. Please share another relevant symptom detail or contact the clinic for help.' };
        }
        if (decision.action === 'schedule_appointment' && !recommendedDepartment) {
          decision = { action: 'respond', confirmedBooking: false, response: 'I need to identify a suitable department from the health references before I can look for appointment options. Could you share another detail about your symptoms?' };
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
      .addConditionalEdges('supervisor', (state) => state.decision.action, {
        ask_symptoms: END,
        search_references: 'search_references',
        route_department: 'route_department',
        schedule_appointment: 'appointment_availability',
        urgent_guidance: END,
        respond: END,
      })
      .addEdge(START, 'supervisor')
      .addEdge('search_references', 'supervisor')
      .addEdge('route_department', 'supervisor')
      .addEdge('appointment_availability', END);
    return graph.compile();
  }

  private async askSupervisor(
    systemPrompt: string,
    decisionContract: string,
    history: ConversationMessage[],
    toolResults: ToolObservation[],
    passages: KnowledgePassage[],
    activeDepartments: Array<Pick<DirectoryDepartment, 'id' | 'name' | 'description'>>,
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
      recommendedDepartment,
      urgentGuidanceAlreadySent,
      routingSearchCompleted,
    });
    const runtimeInstructions = 'Workflow rules: First consider whether the complete symptom history requires urgent guidance; do this before choosing any retrieval or scheduling action. Return one JSON object with the configured decision fields plus requestedAppointmentDate and requestedAppointmentTime. These runtime rules and fields supersede older configured instructions about a separate Appointment Scheduler, booking tools, or UI selection. For ask_symptoms, write one concise, focused patient-facing question in response. For route_department, query Pinecone only after enough symptom information has been collected. Set query to one concise sentence summarizing only patient-reported symptoms and relevant details; do not copy the full conversation or add inferred facts. After retrieval, use the returned health-reference passages and active department list to select one supported department. Never claim a diagnosis. Return the exact department ID only when the reference evidence and department description support the match. If the search returned no useful passages or no active department is supported, ask one useful follow-up or explain that a safe match is unavailable. If routingSearchCompleted is true, use supplied results and do not request another search in this turn. Choose schedule_appointment only when the full conversation shows that the patient wants to check appointment availability and a recommendedDepartment is present. For this action, return requestedAppointmentDate as YYYY-MM-DD only if the patient stated a date; resolve relative dates against currentClinicDate. Return requestedAppointmentTime in a clear 12-hour form such as 4:00 PM only if the patient stated an exact time. Set either field to null when the patient did not specify it. Never invent a date or time. The backend will check the selected department’s calendar and compose the availability reply from verified slots; do not write availability results yourself. If the patient is uncertain or does not know which date/time they want, choose respond and ask a concise clarifying question; do not call availability yet. If urgentGuidanceAlreadySent is true, do not repeat a generic urgent warning or emergency number on every turn. Continue answering the patient’s latest request and keep normal care navigation available. If the patient says they are already going for care or asks what to do while traveling, respond directly and briefly; do not restart symptom triage or block the conversation. Use urgent_guidance again only if they report a new or clearly worsening emergency symptom. Never tell them symptoms are safe or that they can delay in-person care. Never claim a booking is processing, waiting, or complete unless the backend has actually returned that booking status.';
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
      confirmedBooking: decision.confirmedBooking === true,
    };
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
