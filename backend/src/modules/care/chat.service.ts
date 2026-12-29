import { ConflictException, ForbiddenException, HttpException, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { z } from 'zod';
import { AgentPromptService, type AgentPromptKey } from '../admin/agent-prompt.service';
import { DirectoryService } from '../admin/directory.service';
import { ModelSettingsService } from '../admin/model-settings.service';
import { TraceService } from '../admin/trace.service';
import { KnowledgeService, type KnowledgePassage } from '../knowledge/knowledge.service';
import { AppointmentsService, type AppointmentAvailability } from '../appointments/appointments.service';
import type { ChatMessageDto } from './chat-message.dto';

type ConversationMessage = { role: 'user' | 'assistant'; content: string; metadata?: Record<string, unknown> | null };
type SourceReference = { title: string; url: string };
type SupervisorAction = 'ask_symptoms' | 'search_references' | 'route_department' | 'schedule_appointment' | 'urgent_guidance' | 'respond';
type SupervisorDecision = { action: SupervisorAction; task?: string; query?: string; response?: string; recommendedDepartmentId?: string; confirmedBooking: boolean };
type ToolObservation = { tool: string; success: boolean; request: Record<string, unknown>; result?: unknown; error?: string };
type DirectoryDoctor = { id: string; department_id: string; full_name: string; specialty: string; email: string | null; bio: string; active: boolean };
type DirectoryDepartment = { id: string; name: string; description: string; active: boolean };

const supervisorActions = new Set<SupervisorAction>(['ask_symptoms', 'search_references', 'route_department', 'schedule_appointment', 'urgent_guidance', 'respond']);

const CareGraphState = Annotation.Root({
  history: Annotation<ConversationMessage[]>(),
  observations: Annotation<ToolObservation[]>(),
  passages: Annotation<KnowledgePassage[]>(),
  activeDepartments: Annotation<Array<Pick<DirectoryDepartment, 'id' | 'name' | 'description'>>>(),
  recommendedDepartment: Annotation<Pick<DirectoryDepartment, 'id' | 'name' | 'description'> | null>(),
  routingSearchCompleted: Annotation<boolean>(),
  decision: Annotation<SupervisorDecision>(),
  reply: Annotation<string>(),
  route: Annotation<string>(),
  promptSource: Annotation<string>(),
  urgent: Annotation<boolean>(),
  appointments: Annotation<AppointmentAvailability | null>(),
  bookingConfirmed: Annotation<boolean>(),
});

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);
  private databaseClient: SupabaseClient | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly knowledge: KnowledgeService,
    private readonly models: ModelSettingsService,
    private readonly traces: TraceService,
    private readonly prompts: AgentPromptService,
    private readonly directory: DirectoryService,
    private readonly appointments: AppointmentsService,
  ) {}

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
        const content = 'Tell me the exact doctor, date, and available appointment time you want in this chat, and I can submit that booking.';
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

    const graph = this.createConversationGraph(userId, conversationId, supervisor.prompt, decisionContract, supervisor.source);
    let result: Awaited<ReturnType<typeof graph.invoke>>;
    try {
      result = await graph.invoke({
        history, observations: [], passages: [], activeDepartments: [], recommendedDepartment: this.latestRecommendedDepartment(history), routingSearchCompleted: false, decision: { action: 'respond', confirmedBooking: false },
        reply: '', route: '', promptSource: supervisor.source, urgent: false, appointments: null,
        bookingConfirmed: false,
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
      metadata: { route: result.route, prompt_source: result.promptSource, sources, urgent: result.urgent, appointments: result.appointments ?? null, booking_confirmed: result.bookingConfirmed, recommended_department: result.recommendedDepartment ?? null },
    });
    return { conversationId, sessionId: conversationId, userMessage, assistantMessage: { ...assistantMessage, kind: result.urgent ? 'urgent' : undefined, sources, appointments: result.appointments ?? undefined, bookingConfirmed: result.bookingConfirmed } };
  }

  private createConversationGraph(userId: string, conversationId: string, supervisorPrompt: string, decisionContract: string, promptSource: string) {
    const graph = new StateGraph(CareGraphState)
      .addNode('supervisor', async (state) => {
        const urgentGuidanceAlreadySent = state.history.some((message) => message.role === 'assistant' && message.metadata?.urgent === true);
        const directory = await this.directory.list() as { departments: DirectoryDepartment[] };
        const activeDepartments = directory.departments.filter((department) => department.active).map(({ id, name, description }) => ({ id, name, description }));
        let decision = await this.askSupervisor(supervisorPrompt, decisionContract, state.history, state.observations, state.passages, activeDepartments, state.recommendedDepartment, urgentGuidanceAlreadySent, state.routingSearchCompleted, { userId, conversationId });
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
          recommendedDepartment,
          promptSource,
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
          await this.traces.record({ userId, conversationId, eventType: 'tool_call', name: 'pinecone.search', status: 'success', request, response: result, startedAt, durationMs: Date.now() - started });
          return { passages: [...state.passages, ...passages], observations: [...state.observations, { tool: 'pinecone.search', success: true, request, result }] };
        } catch (error) {
          const errorText = error instanceof Error ? error.message : 'Reference search failed.';
          await this.traces.record({ userId, conversationId, eventType: 'tool_call', name: 'pinecone.search', status: 'failed', request, error: errorText, startedAt, durationMs: Date.now() - started });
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
          await this.traces.record({ userId, conversationId, eventType: 'tool_call', name: 'pinecone.medlineplus.department_search', status: 'success', request, response: result, startedAt, durationMs: Date.now() - started });
          return { passages: [...state.passages, ...retrieved], activeDepartments, recommendedDepartment: null, routingSearchCompleted: true, observations: [...state.observations, { tool: 'pinecone.medlineplus.department_search', success: true, request, result }] };
        } catch (error) {
          const errorText = error instanceof Error ? error.message : 'Department routing search failed.';
          await this.traces.record({ userId, conversationId, eventType: 'tool_call', name: 'pinecone.medlineplus.department_search', status: 'failed', request, error: errorText, startedAt, durationMs: Date.now() - started });
          return { routingSearchCompleted: true, observations: [...state.observations, { tool: 'pinecone.medlineplus.department_search', success: false, request, error: errorText }] };
        }
      })
      .addNode('appointment_scheduler', async (state) => {
        const agent = await this.prompts.resolve('appointment_scheduler', userId);
        const result = await this.runSchedulerAgent(agent.prompt, state.history, state.observations, state.recommendedDepartment, userId, conversationId);
        return { reply: result.reply, promptSource: agent.source, appointments: result.appointments ?? null, bookingConfirmed: result.bookingConfirmed ?? false };
      })
      .addConditionalEdges('supervisor', (state) => state.decision.action, {
        ask_symptoms: END,
        search_references: 'search_references',
        route_department: 'route_department',
        schedule_appointment: 'appointment_scheduler',
        urgent_guidance: END,
        respond: END,
      })
      .addEdge(START, 'supervisor')
      .addEdge('search_references', 'supervisor')
      .addEdge('route_department', 'supervisor')
      .addEdge('appointment_scheduler', END);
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
      toolResults,
      healthReferences: passages,
      activeDepartments,
      recommendedDepartment,
      urgentGuidanceAlreadySent,
      routingSearchCompleted,
    });
    const runtimeInstructions = 'Workflow rules: First consider whether the complete symptom history requires urgent guidance; do this before choosing any retrieval or scheduling action. For ask_symptoms, write the next concise, focused patient-facing question in response. Do not delegate to another symptom agent. For route_department, query Pinecone only after enough symptom information has been collected. Set query to one concise sentence summarizing only patient-reported symptoms and relevant details; do not copy the full conversation or add inferred facts. After retrieval, use the returned health-reference passages and the supplied active department list to select one department. Never claim a diagnosis. Return its exact department ID in recommendedDepartmentId only when the reference evidence and department description support the match. If the search returned no useful passages or no active department is supported, do not select a department; ask one useful follow-up or explain that a safe match is unavailable. If routingSearchCompleted is true, use the supplied results and do not request another search in this turn. Schedule only when the patient has agreed and a recommendedDepartment is already present. If the patient confirms one exact doctor/date/time offer from the immediately preceding assistant message, select schedule_appointment so the Appointment Scheduler can call its booking tool; do not send the patient back through availability lookup. A general yes to an offer to look for appointment options means search only. Never say a booking is processing, waiting, or complete unless the backend has actually returned that booking status. If urgentGuidanceAlreadySent is true, do not repeat a generic urgent warning or emergency number on every turn. Continue answering the patient’s latest request and keep normal care navigation available. If the patient says they are already going for care or asks what to do while traveling, respond directly and briefly; do not restart symptom triage or block the conversation. Use urgent_guidance again only if they report a new or clearly worsening emergency symptom. Never tell them symptoms are safe or that they can delay in-person care.';
    const result = await this.models.generateCareResponse(`${systemPrompt}\n\n${decisionContract}\n\n${runtimeInstructions}`, input, { ...traceContext, agentName: 'supervisor' });
    return this.parseDecision(result.content);
  }

  private async runSchedulerAgent(
    systemPrompt: string,
    history: ConversationMessage[],
    observations: ToolObservation[],
    recommendedDepartment: Pick<DirectoryDepartment, 'id' | 'name' | 'description'> | null,
    userId: string,
    conversationId: string,
  ): Promise<{ reply: string; appointments?: AppointmentAvailability; bookingConfirmed?: boolean }> {
    const directory = await this.directory.list() as { departments: DirectoryDepartment[]; doctors: DirectoryDoctor[] };
    const doctors = directory.doctors.filter((doctor) => doctor.active);
    const departments = directory.departments.filter((department) => department.active);
    const departmentById = new Map(departments.map((department) => [department.id, department]));
    const recommendedDepartmentId = recommendedDepartment?.id;
    const selectedDepartment = recommendedDepartmentId ? departmentById.get(recommendedDepartmentId) : undefined;
    if (!selectedDepartment) return { reply: 'I could not verify the recommended department in the active clinic directory. Please try again or contact the clinic for help.' };
    let appointmentOptions = this.latestAppointmentOffer(history);
    let bookingResult: Awaited<ReturnType<AppointmentsService['book']>> | undefined;
    let bookingAttempted = false;

    const clinicianTool = tool(async ({ departmentId, date }) => {
      const selectedDepartment = departmentById.get(departmentId);
      if (!selectedDepartment || departmentId !== recommendedDepartmentId) throw new Error('Choose only the department recommended by the Supervisor from the retrieved health references.');
      let matchedDoctors = doctors.filter((doctor) => doctor.department_id === selectedDepartment.id);
      let availability = await this.appointments.availability(date, matchedDoctors.map((doctor) => doctor.id));
      let availabilityDepartment = selectedDepartment;
      if (!availability.error && !availability.doctors.some((doctor) => doctor.slots.length > 0)) {
        const generalMedicine = departments.find((department) => department.name.trim().toLocaleLowerCase() === 'general medicine');
        if (generalMedicine && generalMedicine.id !== selectedDepartment.id) {
          const fallbackDoctors = doctors.filter((doctor) => doctor.department_id === generalMedicine.id);
          if (fallbackDoctors.length) {
            const fallbackAvailability = await this.appointments.availability(date, fallbackDoctors.map((doctor) => doctor.id));
            matchedDoctors = fallbackDoctors;
            availability = fallbackAvailability;
            availabilityDepartment = generalMedicine;
          }
        }
      }
      appointmentOptions = availability;
      return {
        department: { id: availabilityDepartment.id, name: availabilityDepartment.name },
        doctors: matchedDoctors.map((doctor) => ({
          doctorId: doctor.id, doctorName: doctor.full_name, specialty: doctor.specialty,
          department: availabilityDepartment.name,
          notes: doctor.bio,
        })),
        availableSlots: availability.doctors.map((doctor) => ({ doctorId: doctor.id, doctorName: doctor.name, specialty: doctor.specialty, department: doctor.department, slots: doctor.slots })),
        appointmentDate: availability.date,
        timeZone: availability.timeZone,
        availabilityError: availability.error,
        usedGeneralMedicineFallback: availabilityDepartment.id !== selectedDepartment.id,
      };
    }, { name: 'find_doctors', description: 'Fetch active doctors and open appointment slots for the selected department on the requested date. If it has no open doctors or slots, use the configured General Medicine department as the fallback.', schema: z.object({ departmentId: z.string().uuid().describe('The ID of the one active department selected by the Supervisor.'), date: z.string().optional().describe('Requested appointment date in YYYY-MM-DD format. Use the patient requested date; otherwise use the current date in Asia/Kolkata.') }) });

    const bookingTool = tool(async ({ doctorId, startDateTime, endDateTime }) => {
      const offered = appointmentOptions ?? this.latestAppointmentOffer(history);
      const offeredDoctor = offered?.doctors.find((doctor) => doctor.id === doctorId);
      const offeredSlot = offeredDoctor?.slots.find((slot) => slot.start === startDateTime && slot.end === endDateTime);
      if (!offeredDoctor || !offeredSlot) throw new ConflictException('Book only a doctor and exact time slot previously offered in this conversation.');
      bookingAttempted = true;
      bookingResult = await this.appointments.book(userId, {
        conversationId,
        doctorId,
        startDateTime: offeredSlot.start,
        endDateTime: offeredSlot.end,
        confirmed: true,
      });
      return {
        status: 'confirmed',
        doctor: bookingResult.doctor,
        specialty: bookingResult.specialty,
        department: bookingResult.department,
        startDateTime: bookingResult.startDateTime,
        endDateTime: bookingResult.endDateTime,
      };
    }, { name: 'book_appointment', description: 'Create a calendar appointment only after the patient clearly requests this exact offered slot or confirms an immediately preceding offer containing one exact doctor, date, and time. Never infer confirmation from a general yes to the appointment search.', schema: z.object({ doctorId: z.string().uuid().describe('Doctor ID from a verified appointment offer in this conversation.'), startDateTime: z.string().datetime().describe('Exact start timestamp from the verified appointment offer.'), endDateTime: z.string().datetime().describe('Exact end timestamp from the verified appointment offer.') }) });

    const tools: StructuredToolInterface[] = [clinicianTool, bookingTool];

    const messages: BaseMessage[] = [
      new SystemMessage(`${systemPrompt}\n\nThis scheduler may use only the find_doctors and book_appointment tools. The LLM must decide from the full conversation whether the patient is asking to search for options, choosing a slot, or affirming a specific booking offer. A general yes to “would you like help finding an appointment?” means search only. A clear affirmative reply to the immediately preceding assistant message that offered one exact doctor, date, and time confirms that slot; call book_appointment directly without repeating find_doctors. If the patient directly requests a specific doctor/date/time that is among verified options, call book_appointment. Use only exact doctor IDs and timestamps from verified appointment offers supplied in the conversation context or returned by find_doctors. If the patient has not selected or confirmed one exact slot, call find_doctors when needed and ask them to choose in chat. Never require a particular confirmation phrase. Never say a booking is processing or complete unless book_appointment returns confirmed. The backend checks that the slot was offered and rechecks calendar availability before creating the event. If booking fails, explain the tool result and do not claim success. Use the single department selected by the Supervisor; if it has no open doctor or slot, the tool may return the configured General Medicine fallback. Clearly label fallback options. Use the patient's requested date in YYYY-MM-DD format or today's date in Asia/Kolkata when they gave none. List available doctors, dates, and times in chat; there is no appointment picker. All doctors use one shared Google Calendar account. Calendar event details are private: never expose event titles or other attendees. Keep event descriptions neutral and omit symptoms and diagnoses.`),
      new HumanMessage(JSON.stringify({ conversation: this.serializeHistory(history), previouslyOfferedAppointments: this.latestAppointmentOffer(history) ?? null, previousToolResults: observations, supervisorDepartmentSelection: selectedDepartment, task: 'Follow the patient’s latest appointment intent; search only if they have not selected or confirmed an exact offered slot.' })),
    ];
    const toolByName = new Map<string, StructuredToolInterface>(tools.map((item) => [item.name, item]));
    let finalText = '';
    // LangGraph bounds tool rounds for a single scheduler turn; the model chooses each tool and whether to finish.
    for (let round = 0; round < 5; round += 1) {
      const result = await this.models.invokeWithTools(messages, tools, { userId, conversationId, agentName: 'appointment_scheduler' });
      const calls = result.message.tool_calls ?? [];
      if (!calls.length) { finalText = this.contentText(result.message.content); break; }
      messages.push(result.message);
      for (const [toolIndex, call] of calls.entries()) {
        const selectedTool = toolByName.get(call.name);
        const startedAt = new Date().toISOString();
        const started = Date.now();
        if (!selectedTool) {
          const errorText = 'The requested tool "' + call.name + '" is not available. Use only find_doctors or book_appointment.';
          await this.traces.record({ userId, conversationId, eventType: 'tool_call', name: call.name, status: 'failed', request: call.args, error: errorText, startedAt, durationMs: Date.now() - started });
          messages.push(new ToolMessage({ content: JSON.stringify({ error: errorText }), tool_call_id: call.id ?? `${call.name}-${round}-${toolIndex}`, status: 'error' }));
          continue;
        }
        try {
          const toolResult = await selectedTool.invoke(call.args as never);
          const output = typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult);
          await this.traces.record({ userId, conversationId, eventType: 'tool_call', name: call.name, status: 'success', request: call.args, response: toolResult, startedAt, durationMs: Date.now() - started });
          messages.push(new ToolMessage({ content: output, tool_call_id: call.id ?? `${call.name}-${round}-${toolIndex}` }));
          if (call.name === 'book_appointment' && bookingResult) break;
        } catch (error) {
          const errorText = error instanceof Error ? error.message : 'Calendar tool failed.';
          await this.traces.record({ userId, conversationId, eventType: 'tool_call', name: call.name, status: 'failed', request: call.args, error: errorText, startedAt, durationMs: Date.now() - started });
          messages.push(new ToolMessage({ content: JSON.stringify({ error: errorText }), tool_call_id: call.id ?? `${call.name}-${round}-${toolIndex}`, status: 'error' }));
          if (call.name === 'book_appointment') {
            bookingAttempted = true;
            finalText = 'I could not complete the booking. Please choose another available time or try again.';
            break;
          }
        }
      }
      if (bookingResult) {
        finalText = `Your appointment with Dr. ${bookingResult.doctor} (${bookingResult.specialty}) is confirmed for ${new Intl.DateTimeFormat('en-IN', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(bookingResult.startDateTime))}. A calendar invitation has been sent to your signed-in email.`;
        break;
      }
      if (bookingAttempted) break;
    }
    if (!finalText.trim()) throw new ServiceUnavailableException('The appointment assistant did not finish this request. Please try again.');
    return { reply: finalText.trim(), appointments: appointmentOptions, bookingConfirmed: Boolean(bookingResult) };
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
      confirmedBooking: decision.confirmedBooking === true,
    };
  }

  private requireResponse(response: string | undefined, action: string) {
    if (!response?.trim()) throw new InternalServerErrorException(`Supervisor selected ${action} without a patient response.`);
    return response.trim();
  }

  private contentText(content: unknown) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((part) => part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : '').join('');
  }

  private serializeHistory(history: ConversationMessage[]) {
    return history.map((message) => ({ speaker: message.role === 'user' ? 'patient' : 'care_desk', text: message.content }));
  }

  private latestAppointmentOffer(history: ConversationMessage[]): AppointmentAvailability | undefined {
    const latest = [...history].reverse().find((message) => message.role === 'assistant' && message.metadata?.appointments && typeof message.metadata.appointments === 'object');
    const value = latest?.metadata?.appointments as Partial<AppointmentAvailability> | undefined;
    if (typeof value?.date !== 'string' || !Array.isArray(value.doctors)) return undefined;
    return value as AppointmentAvailability;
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
