import { createHash, randomBytes } from 'node:crypto';
import { BadGatewayException, BadRequestException, Body, Controller, Delete, Get, Injectable, InternalServerErrorException, Post, Put, Query, Req, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Request, Response as ExpressResponse } from 'express';
import { SecretEncryptionService } from '../../common/secret-encryption.service';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedRequest } from '../../common/authenticated-request';

const scopes = [
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.freebusy',
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/calendar.events',
];
type CalendarRow = { owner_user_id: string; access_token_encrypted: string; refresh_token_encrypted: string; token_expires_at: string; calendar_id: string; scope: string | null };
type GoogleTokenResponse = { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string };

const calendarTools = [
  { name: 'list_calendars', description: 'List calendars available to the connected Google account.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_events_for_day', description: 'Read events on a calendar for one local calendar day. Defaults to the connected account primary calendar.', inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'Date in YYYY-MM-DD format.' }, timeZone: { type: 'string', description: 'IANA timezone. Defaults to Asia/Kolkata.' }, calendarId: { type: 'string', description: 'Optional Google Calendar ID.' } }, required: ['date'], additionalProperties: false } },
  { name: 'list_events_in_range', description: 'Read busy intervals from the connected primary calendar without returning event titles or attendees.', inputSchema: { type: 'object', properties: { timeMin: { type: 'string' }, timeMax: { type: 'string' }, calendarId: { type: 'string' } }, required: ['timeMin', 'timeMax'], additionalProperties: false } },
  { name: 'get_free_busy', description: 'Check busy intervals for a calendar in a time range. Defaults to the connected account primary calendar.', inputSchema: { type: 'object', properties: { timeMin: { type: 'string', description: 'ISO 8601 start datetime.' }, timeMax: { type: 'string', description: 'ISO 8601 end datetime.' }, calendarId: { type: 'string', description: 'Optional Google Calendar ID.' } }, required: ['timeMin', 'timeMax'], additionalProperties: false } },
  { name: 'create_event', description: 'Create a calendar appointment only after the patient has clearly confirmed the exact doctor and time. Use the patient email provided by the authenticated application.', inputSchema: { type: 'object', properties: { doctorId: { type: 'string' }, calendarId: { type: 'string' }, summary: { type: 'string' }, description: { type: 'string' }, startDateTime: { type: 'string', description: 'ISO 8601 start datetime.' }, endDateTime: { type: 'string', description: 'ISO 8601 end datetime.' }, timeZone: { type: 'string', description: 'IANA timezone.' }, attendeeEmail: { type: 'string' }, patientConfirmed: { type: 'boolean' } }, required: ['doctorId', 'summary', 'startDateTime', 'endDateTime', 'attendeeEmail', 'patientConfirmed'], additionalProperties: false } },
  { name: 'update_event', description: 'Update an existing event only after the patient has clearly confirmed the changed details.', inputSchema: { type: 'object', properties: { eventId: { type: 'string' }, calendarId: { type: 'string' }, summary: { type: 'string' }, description: { type: 'string' }, location: { type: 'string' }, startDateTime: { type: 'string', description: 'New ISO 8601 event start.' }, endDateTime: { type: 'string', description: 'New ISO 8601 event end.' }, timeZone: { type: 'string', description: 'IANA timezone for changed start/end values.' }, patientConfirmed: { type: 'boolean' } }, required: ['eventId', 'patientConfirmed'], additionalProperties: false } },
];

@Injectable()
export class GoogleCalendarService {
  private databaseClient: SupabaseClient | null = null;
  private cachedOAuthToken: { accessToken: string; expiresAt: number } | null = null;

  constructor(private readonly config: ConfigService, private readonly encryption: SecretEncryptionService) {}

  async status() {
    const configured = Boolean(this.config.get<string>('GOOGLE_OAUTH_CLIENT_ID') && this.config.get<string>('GOOGLE_OAUTH_CLIENT_SECRET'));
    if (!configured) return { configured: false, connected: false, calendarId: null, tokenExpiresAt: null };
    if (this.config.get<string>('GOOGLE_OAUTH_REFRESH_TOKEN')) return { configured: true, connected: true, calendarId: 'primary', tokenExpiresAt: this.cachedOAuthToken ? new Date(this.cachedOAuthToken.expiresAt).toISOString() : null };
    const { data, error } = await this.client().from('google_calendar_connections')
      .select('calendar_id, token_expires_at').eq('id', 1).maybeSingle();
    if (error) throw new InternalServerErrorException('Could not load Google Calendar connection. Apply calendar.sql and try again.');
    return { configured: true, connected: Boolean(data), calendarId: data?.calendar_id ?? null, tokenExpiresAt: data?.token_expires_at ?? null };
  }

  async authorizationUrl(userId: string) {
    const { clientId, redirectUri } = this.oauthConfig();
    const state = randomBytes(32).toString('base64url');
    const db = this.client();
    const { error } = await db.from('google_calendar_oauth_states').insert({
      state_hash: this.hash(state), user_id: userId, expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    if (error) throw new InternalServerErrorException('Could not start Google Calendar authorization. Apply calendar.sql and try again.');
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(' '),
      access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
    }).toString();
    return { url: url.toString() };
  }

  async completeAuthorization(code: string, state: string) {
    if (!code || !state) throw new BadRequestException('Google did not return an authorization code.');
    const db = this.client();
    const stateHash = this.hash(state);
    const { data: oauthState, error } = await db.from('google_calendar_oauth_states')
      .select('user_id, expires_at').eq('state_hash', stateHash).maybeSingle();
    if (error || !oauthState || Date.parse(oauthState.expires_at) < Date.now()) {
      await db.from('google_calendar_oauth_states').delete().eq('state_hash', stateHash);
      throw new BadRequestException('Google authorization expired. Start the connection again.');
    }
    await db.from('google_calendar_oauth_states').delete().eq('state_hash', stateHash);
    const { clientId, clientSecret, redirectUri } = this.oauthConfig();
    const tokens = await this.exchangeToken({ code, clientId, clientSecret, redirectUri, grantType: 'authorization_code' });
    if (!tokens.access_token) throw new BadGatewayException('Google did not return an access token.');
    const { data: current } = await db.from('google_calendar_connections')
      .select('refresh_token_encrypted, calendar_id').eq('id', 1).maybeSingle();
    const refreshToken = tokens.refresh_token
      ? this.encryption.encrypt(tokens.refresh_token)
      : current?.refresh_token_encrypted;
    if (!refreshToken) throw new BadGatewayException('Google did not provide a refresh token. Reconnect and approve offline access.');
    const { error: saveError } = await db.from('google_calendar_connections').upsert({
      id: 1, owner_user_id: oauthState.user_id, access_token_encrypted: this.encryption.encrypt(tokens.access_token),
      refresh_token_encrypted: refreshToken, token_expires_at: this.expiry(tokens.expires_in),
      calendar_id: current?.calendar_id ?? 'primary', scope: tokens.scope ?? scopes.join(' '), updated_at: new Date().toISOString(),
    }, { onConflict: 'id' });
    if (saveError) throw new InternalServerErrorException('Google authorized successfully, but the connection could not be saved.');
    return true;
  }

  async testConnection() {
    const calendars = await this.listCalendars();
    return { tools: calendarTools.map(({ name, description }) => ({ name, description })), calendars };
  }

  toolDefinitions() { return calendarTools; }

  async callTool(name: string, args: Record<string, unknown> = {}) {
    switch (name) {
      case 'list_calendars': return this.listCalendars();
      case 'list_events_for_day': return this.listEventsForDay(args);
      case 'list_events_in_range': return this.listEventsInRange(args);
      case 'get_free_busy': return this.getFreeBusy(args);
      case 'create_event': return this.createEvent(args);
      case 'update_event': return this.updateEvent(args);
      default: throw new BadRequestException(`Unknown calendar tool: ${name}`);
    }
  }

  async selectCalendar(calendarId: string) {
    const id = calendarId.trim();
    if (!id) throw new BadRequestException('Choose a calendar.');
    const { calendars } = await this.testConnection();
    if (!calendars.some((calendar) => calendar.id === id)) throw new BadRequestException('That calendar is not available to the connected Google account.');
    const { error } = await this.client().from('google_calendar_connections')
      .update({ calendar_id: id, updated_at: new Date().toISOString() }).eq('id', 1);
    if (error) throw new InternalServerErrorException('Could not save the selected calendar.');
    return { calendarId: id };
  }

  async disconnect() {
    const { error } = await this.client().from('google_calendar_connections').delete().eq('id', 1);
    if (error) throw new InternalServerErrorException('Could not remove the Google Calendar connection.');
    return { ok: true };
  }

  private async listCalendars(): Promise<Array<{ id: string; summary: string; timeZone?: string; primary: boolean; accessRole?: string }>> {
    const data = await this.googleRequest('/users/me/calendarList?maxResults=250');
    return (data.items ?? []).map((calendar: any) => ({ id: calendar.id, summary: calendar.summary ?? calendar.id, timeZone: calendar.timeZone, primary: Boolean(calendar.primary), accessRole: calendar.accessRole }));
  }

  private async listEventsForDay(args: Record<string, unknown>) {
    const date = this.stringArg(args.date, 'date');
    const [year, month, day] = date.split('-').map(Number);
    const parsedDate = new Date(Date.UTC(year, month - 1, day));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || parsedDate.toISOString().slice(0, 10) !== date) throw new BadRequestException('date must be a real date in YYYY-MM-DD format.');
    const timeZone = typeof args.timeZone === 'string' && args.timeZone ? args.timeZone : 'Asia/Kolkata';
    const start = zonedDateTimeToUtc(date, timeZone);
    const nextDate = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const end = zonedDateTimeToUtc(nextDate, timeZone);
    const calendarId = await this.calendarId(args.calendarId);
    const params = new URLSearchParams({ timeMin: start, timeMax: end, singleEvents: 'true', orderBy: 'startTime', maxResults: '250' });
    const data = await this.googleRequest(`/calendars/${encodeURIComponent(calendarId)}/events?${params}`);
    return (data.items ?? []).map((event: any) => ({ id: event.id, summary: event.summary ?? '(No title)', start: event.start?.dateTime ?? event.start?.date, end: event.end?.dateTime ?? event.end?.date, timeZone: event.start?.timeZone ?? timeZone, status: event.status, location: event.location }));
  }

  private async getFreeBusy(args: Record<string, unknown>) {
    const timeMin = this.stringArg(args.timeMin, 'timeMin');
    const timeMax = this.stringArg(args.timeMax, 'timeMax');
    if (!Number.isFinite(Date.parse(timeMin)) || !Number.isFinite(Date.parse(timeMax)) || Date.parse(timeMax) <= Date.parse(timeMin)) throw new BadRequestException('Provide a valid time range where timeMax is after timeMin.');
    const calendarId = await this.calendarId(args.calendarId);
    return this.googleRequest('/freeBusy', { method: 'POST', body: JSON.stringify({ timeMin, timeMax, items: [{ id: calendarId }] }) });
  }

  private async listEventsInRange(args: Record<string, unknown>) {
    const timeMin = this.stringArg(args.timeMin, 'timeMin');
    const timeMax = this.stringArg(args.timeMax, 'timeMax');
    if (!Number.isFinite(Date.parse(timeMin)) || !Number.isFinite(Date.parse(timeMax)) || Date.parse(timeMax) <= Date.parse(timeMin)) {
      throw new BadRequestException('Provide a valid time range where timeMax is after timeMin.');
    }
    const calendarId = await this.calendarId(args.calendarId);
    const params = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', orderBy: 'startTime', maxResults: '250' });
    const data = await this.googleRequest(`/calendars/${encodeURIComponent(calendarId)}/events?${params}`);
    return (data.items ?? []).filter((event: any) => event.status !== 'cancelled').map((event: any) => ({
      start: event.start?.dateTime ?? event.start?.date,
      end: event.end?.dateTime ?? event.end?.date,
      doctorId: event.extendedProperties?.private?.careDeskDoctorId ?? null,
    }));
  }

  private async updateEvent(args: Record<string, unknown>) {
    if (args.patientConfirmed !== true) throw new BadRequestException('The patient must confirm the changed appointment details before the calendar update.');
    const eventId = this.stringArg(args.eventId, 'eventId');
    const calendarId = await this.calendarId(args.calendarId);
    const patch: Record<string, unknown> = {};
    for (const field of ['summary', 'description', 'location'] as const) if (typeof args[field] === 'string') patch[field] = args[field];
    const timeZone = typeof args.timeZone === 'string' && args.timeZone ? args.timeZone : 'Asia/Kolkata';
    if (args.startDateTime !== undefined) {
      if (typeof args.startDateTime !== 'string' || !Number.isFinite(Date.parse(args.startDateTime))) throw new BadRequestException('startDateTime must be a valid ISO 8601 datetime.');
      patch.start = { dateTime: args.startDateTime, timeZone };
    }
    if (args.endDateTime !== undefined) {
      if (typeof args.endDateTime !== 'string' || !Number.isFinite(Date.parse(args.endDateTime))) throw new BadRequestException('endDateTime must be a valid ISO 8601 datetime.');
      patch.end = { dateTime: args.endDateTime, timeZone };
    }
    if (!Object.keys(patch).length) throw new BadRequestException('Provide at least one event field to update.');
    const data = await this.googleRequest(`/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    return { id: data.id, summary: data.summary, start: data.start?.dateTime ?? data.start?.date, end: data.end?.dateTime ?? data.end?.date, status: data.status, htmlLink: data.htmlLink };
  }

  private async createEvent(args: Record<string, unknown>) {
    if (args.patientConfirmed !== true) throw new BadRequestException('The patient must confirm the doctor and appointment time before calendar booking.');
    const summary = this.stringArg(args.summary, 'summary');
    const attendeeEmail = this.stringArg(args.attendeeEmail, 'attendeeEmail');
    const doctorId = this.stringArg(args.doctorId, 'doctorId');
    if (!/^[0-9a-f-]{36}$/i.test(doctorId)) throw new BadRequestException('doctorId must be a UUID.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(attendeeEmail)) throw new BadRequestException('attendeeEmail must be a valid email address.');
    const startDateTime = this.stringArg(args.startDateTime, 'startDateTime');
    const endDateTime = this.stringArg(args.endDateTime, 'endDateTime');
    if (!Number.isFinite(Date.parse(startDateTime)) || !Number.isFinite(Date.parse(endDateTime)) || Date.parse(endDateTime) <= Date.parse(startDateTime)) {
      throw new BadRequestException('Provide a valid appointment interval where the end is after the start.');
    }
    const timeZone = typeof args.timeZone === 'string' && args.timeZone ? args.timeZone : 'Asia/Kolkata';
    const calendarId = await this.calendarId(args.calendarId);
    const data = await this.googleRequest(`/calendars/${encodeURIComponent(calendarId)}/events?sendUpdates=all`, {
      method: 'POST',
      body: JSON.stringify({
        summary,
        ...(typeof args.description === 'string' && args.description ? { description: args.description } : {}),
        start: { dateTime: startDateTime, timeZone },
        end: { dateTime: endDateTime, timeZone },
        attendees: [{ email: attendeeEmail }],
        extendedProperties: { private: { careDeskDoctorId: doctorId } },
      }),
    });
    return { id: data.id, summary: data.summary, start: data.start?.dateTime, end: data.end?.dateTime, status: data.status, htmlLink: data.htmlLink };
  }

  private async calendarId(value: unknown) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (this.config.get<string>('GOOGLE_OAUTH_REFRESH_TOKEN')) return 'primary';
    const { data, error } = await this.client().from('google_calendar_connections').select('calendar_id').eq('id', 1).maybeSingle();
    if (error || !data?.calendar_id) throw new InternalServerErrorException('Could not load the selected Google Calendar.');
    return data.calendar_id as string;
  }

  private stringArg(value: unknown, name: string) {
    if (typeof value !== 'string' || !value.trim()) throw new BadRequestException(`${name} is required.`);
    return value.trim();
  }

  private async googleRequest(path: string, init: RequestInit = {}): Promise<any> {
    const token = await this.accessToken();
    let response: Response;
    try {
      response = await fetch(`https://www.googleapis.com/calendar/v3${path}`, {
        ...init, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new BadGatewayException('Could not connect to the Google Calendar API.');
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new BadRequestException('Google rejected this calendar request. Reconnect the account and check its calendar permissions.');
      if (response.status === 404) throw new BadRequestException('The requested calendar or event was not found.');
      throw new BadGatewayException(`Google Calendar returned HTTP ${response.status}.`);
    }
    return payload;
  }

  private async accessToken() {
    const configuredRefreshToken = this.config.get<string>('GOOGLE_OAUTH_REFRESH_TOKEN');
    if (configuredRefreshToken) {
      if (this.cachedOAuthToken && this.cachedOAuthToken.expiresAt > Date.now() + 60_000) return this.cachedOAuthToken.accessToken;
      const { clientId, clientSecret } = this.oauthConfig();
      const tokens = await this.exchangeToken({ refreshToken: configuredRefreshToken, clientId, clientSecret, grantType: 'refresh_token' });
      if (!tokens.access_token) throw new BadRequestException('The configured Google refresh token was rejected. Reauthorize the Google account and update the backend environment.');
      this.cachedOAuthToken = { accessToken: tokens.access_token, expiresAt: Date.now() + Math.max(60, tokens.expires_in ?? 3600) * 1000 };
      return tokens.access_token;
    }
    const db = this.client();
    const { data, error } = await db.from('google_calendar_connections').select('*').eq('id', 1).maybeSingle();
    if (error) throw new InternalServerErrorException('Could not load Google Calendar credentials.');
    if (!data) throw new BadRequestException('Connect Google Calendar first.');
    const row = data as CalendarRow;
    if (Date.parse(row.token_expires_at) > Date.now() + 60_000) return this.encryption.decrypt(row.access_token_encrypted);
    const refreshToken = this.encryption.decrypt(row.refresh_token_encrypted);
    const { clientId, clientSecret } = this.oauthConfig();
    const tokens = await this.exchangeToken({ refreshToken, clientId, clientSecret, grantType: 'refresh_token' });
    if (!tokens.access_token) throw new BadRequestException('Google authorization expired. Disconnect and reconnect Google Calendar.');
    const { error: saveError } = await db.from('google_calendar_connections').update({
      access_token_encrypted: this.encryption.encrypt(tokens.access_token),
      ...(tokens.refresh_token ? { refresh_token_encrypted: this.encryption.encrypt(tokens.refresh_token) } : {}),
      token_expires_at: this.expiry(tokens.expires_in), updated_at: new Date().toISOString(),
    }).eq('id', 1);
    if (saveError) throw new InternalServerErrorException('Could not update Google Calendar credentials.');
    return tokens.access_token;
  }

  private async exchangeToken(input: { clientId: string; clientSecret: string; grantType: string; code?: string; redirectUri?: string; refreshToken?: string }) {
    const body = new URLSearchParams({ client_id: input.clientId, client_secret: input.clientSecret, grant_type: input.grantType });
    if (input.code) { body.set('code', input.code); body.set('redirect_uri', input.redirectUri ?? ''); }
    if (input.refreshToken) body.set('refresh_token', input.refreshToken);
    let response: Response;
    try {
      response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new BadGatewayException('Could not connect to Google OAuth. Check backend network and TLS configuration.');
    }
    const tokens = await response.json().catch(() => ({})) as GoogleTokenResponse;
    if (!response.ok) throw new BadGatewayException(tokens.error_description || 'Google rejected the OAuth request. Check the OAuth client and redirect URI.');
    return tokens;
  }

  private oauthConfig() {
    const clientId = this.config.get<string>('GOOGLE_OAUTH_CLIENT_ID');
    const clientSecret = this.config.get<string>('GOOGLE_OAUTH_CLIENT_SECRET');
    const redirectUri = this.config.get<string>('GOOGLE_OAUTH_REDIRECT_URI') || 'http://localhost:8059/api/admin/tools/google-calendar/callback';
    if (!clientId || !clientSecret) throw new ServiceUnavailableException('Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in the backend environment.');
    return { clientId, clientSecret, redirectUri };
  }

  private expiry(expiresIn?: number) { return new Date(Date.now() + Math.max(60, expiresIn ?? 3600) * 1000).toISOString(); }
  private hash(value: string) { return createHash('sha256').update(value).digest('hex'); }

  private client() {
    if (this.databaseClient) return this.databaseClient;
    const url = this.config.get<string>('SUPABASE_URL');
    const serviceRoleKey = this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceRoleKey) throw new ServiceUnavailableException('Supabase database access is not configured.');
    this.databaseClient = createClient(url, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    return this.databaseClient;
  }
}

function zonedDateTimeToUtc(date: string, timeZone: string) {
  const [year, month, day] = date.split('-').map(Number);
  const desiredWallTime = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guess = desiredWallTime;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    for (let iteration = 0; iteration < 3; iteration += 1) {
      const parts = Object.fromEntries(formatter.formatToParts(new Date(guess)).map((part) => [part.type, part.value]));
      const representedWallTime = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
      guess += desiredWallTime - representedWallTime;
    }
  } catch {
    throw new BadRequestException('timeZone must be a valid IANA timezone.');
  }
  return new Date(guess).toISOString();
}

type JsonRpcRequest = { jsonrpc?: unknown; id?: string | number | null; method?: unknown; params?: Record<string, unknown> };

@Controller('admin/tools/google-calendar')
@UseGuards(AdminAuthGuard)
export class GoogleCalendarController {
  constructor(private readonly calendar: GoogleCalendarService) {}

  @Get('status') status() { return this.calendar.status(); }
  @Get('connect') connect(@Req() request: AuthenticatedRequest) { return this.calendar.authorizationUrl(request.user.id); }
  @Post('test') test() { return this.calendar.testConnection(); }
  @Put('calendar') selectCalendar(@Body() body: { calendarId: string }) { return this.calendar.selectCalendar(body.calendarId); }
  @Delete('connection') disconnect() { return this.calendar.disconnect(); }

  @Post('mcp')
  async mcp(@Body() body: JsonRpcRequest, @Req() request: Request, @Res() response: ExpressResponse) {
    const messageId = body?.id;
    const method = typeof body?.method === 'string' ? body.method : '';
    const params = body?.params ?? {};
    const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
    const protocolVersion = requestedVersion || request.header('MCP-Protocol-Version') || '2025-03-26';
    response.setHeader('MCP-Protocol-Version', protocolVersion);
    if (body?.jsonrpc !== '2.0' || !method) {
      return response.status(400).json({ jsonrpc: '2.0', id: messageId ?? null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } });
    }
    if (method.startsWith('notifications/')) return response.status(202).end();
    try {
      if (method === 'initialize') {
        return response.json({ jsonrpc: '2.0', id: messageId, result: { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'care-desk-google-calendar', version: '1.0.0' } } });
      }
      if (method === 'ping') return response.json({ jsonrpc: '2.0', id: messageId, result: {} });
      if (method === 'tools/list') return response.json({ jsonrpc: '2.0', id: messageId, result: { tools: this.calendar.toolDefinitions() } });
      if (method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name : '';
        const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments as Record<string, unknown> : {};
        try {
          const result = await this.calendar.callTool(name, args);
          return response.json({ jsonrpc: '2.0', id: messageId, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Calendar tool failed.';
          return response.json({ jsonrpc: '2.0', id: messageId, result: { content: [{ type: 'text', text: message }], isError: true } });
        }
      }
      return response.json({ jsonrpc: '2.0', id: messageId, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch {
      return response.json({ jsonrpc: '2.0', id: messageId ?? null, error: { code: -32603, message: 'Internal server error.' } });
    }
  }
}

@Controller('admin/tools/google-calendar')
export class GoogleCalendarCallbackController {
  constructor(private readonly calendar: GoogleCalendarService, private readonly config: ConfigService) {}

  @Get('callback')
  async callback(@Query('code') code: string, @Query('state') state: string, @Query('error') error: string, @Req() request: Request, @Res() response: ExpressResponse) {
    const origin = this.config.get<string>('FRONTEND_ORIGIN') || `${request.protocol}://${request.get('host')}`;
    const destination = new URL('/', origin);
    try {
      if (error) throw new Error('Google authorization was declined.');
      await this.calendar.completeAuthorization(code, state);
      destination.searchParams.set('googleCalendar', 'connected');
    } catch {
      destination.searchParams.set('googleCalendar', 'error');
    }
    return response.redirect(destination.toString());
  }
}
