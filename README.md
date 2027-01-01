# Care Desk

Care Desk is a receptionist workspace for symptom intake, care navigation, appointment requests, reminders, and patient profile management. It is not a diagnostic service: retrieved disease information can support a care summary, but must never be presented as a confirmed diagnosis.

## Project layout

```text
care-desk/
├── backend/     NestJS API, split into feature modules
├── frontend/    React + Vite patient and admin interfaces
├── docker-compose.yml
├── .env.example
└── PLAN.md
```

Docker Compose runs exactly two application services, `backend` and `frontend`. Supabase, Pinecone, model providers, and Google Calendar are external services.

## Run locally with Docker

1. Copy `.env.example` to `.env` and set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and a stable random `MODEL_SETTINGS_ENCRYPTION_KEY` of at least 32 characters. On Linux, `HOST_CA_BUNDLE_PATH` defaults to the host CA bundle so backend outbound HTTPS trusts organization proxy certificates. Set it to your CA bundle path if your host uses a different location.
2. In the Supabase SQL editor, apply [`backend/database/schema.sql`](backend/database/schema.sql), [`backend/database/models.sql`](backend/database/models.sql), [`backend/database/traces.sql`](backend/database/traces.sql), [`backend/database/prompts.sql`](backend/database/prompts.sql), [`backend/database/agents.sql`](backend/database/agents.sql), [`backend/database/calendar.sql`](backend/database/calendar.sql), [`backend/database/directory.sql`](backend/database/directory.sql), and [`backend/database/appointments.sql`](backend/database/appointments.sql). Existing installations should rerun `agents.sql` to update the single-call Supervisor contract while preserving parent overrides.
3. Run `docker compose up --build`.
4. Open `http://localhost:5173`; the API health endpoint is `http://localhost:3001/api/health`.

The backend can also run without Supabase configured, but signup, login, profiles, and chat persistence need the database connection and schema.

## Run local servers with PM2

PM2 runs the NestJS backend and Vite frontend as separate local processes. Install PM2 globally once with `npm install -g pm2`, then from the repository root run:

```sh
pm2 start ecosystem.config.cjs
pm2 logs
```

Use `pm2 status` to check both processes. Filter output with `pm2 logs care-desk-backend` or `pm2 logs care-desk-frontend`. The PM2 backend loads the root `.env` and listens on port 8059. Do not run these processes alongside Docker Compose because the apps use the same local ports.

## Deploy to Vercel

Deploy this repository as two Vercel projects connected to the same Git repository. Set the backend project's Root Directory to `backend` and the frontend project's Root Directory to `frontend`. The backend is a NestJS Function; the frontend is a Vite static deployment.

1. Deploy the backend project first. Use the NestJS framework preset, `npm run build`, and no output directory. Add the production backend environment variables from `.env.example` in Vercel. Keep the Supabase service role key, model encryption key, provider credentials, Google refresh token, and LangSmith key in backend-only environment variables.
2. Copy the backend deployment URL. Set `GOOGLE_OAUTH_REDIRECT_URI` to `https://<backend-domain>/api/admin/tools/google-calendar/callback` and add the exact URL to the Google OAuth client's authorized redirect URIs.
3. Deploy the frontend project with the Vite preset, `npm run build`, and output directory `dist`. Set `VITE_API_BASE_URL` to `https://<backend-domain>/api`.
4. Set the backend's `FRONTEND_ORIGIN` to the frontend production URL, then redeploy the backend. The chat Socket.IO client uses the origin from `VITE_API_BASE_URL`; no same-domain rewrite is needed.
5. Verify login, API requests, chat messages, doctor availability, and a test calendar booking. The chat uses WebSocket transport, so verify Socket.IO in a Vercel preview before sharing the production URL.

Do not deploy the repository root as one Vercel project: the frontend and backend have separate package manifests and build processes. The `frontend` and `backend` Vercel projects must each use their own Root Directory. Keep `.env` out of Git and never put backend secrets in a `VITE_` variable.

## Pinecone reference ingestion

Create a Pinecone document index with integrated embedding enabled for the `chunk_text` field. Set `PINECONE_API_KEY`, `PINECONE_INDEX`, and `PINECONE_NAMESPACE=medlineplus-en` in the root `.env`. Care Desk uses this namespace both for general health-reference answers and for symptom-based department routing. Keep the downloaded MedlinePlus XML outside Git. To ingest through the Docker backend (which uses the configured CA bundle), run this from the project root and replace the XML path with your file:

```sh
docker compose run --build --rm \
  -v /absolute/path/to/mplus_topics_YYYY-MM-DD.xml:/tmp/medlineplus.xml:ro \
  --entrypoint node backend \
  dist/modules/knowledge/ingest-medlineplus.js --file /tmp/medlineplus.xml
```

The command chunks English health-topic summaries, adds MedlinePlus source metadata, and upserts them in batches. Pinecone creates the namespace on the first upsert. A host-side alternative is `cd backend && npm run ingest:medlineplus -- --file /absolute/path/to/file.xml`. For department routing, the Supervisor receives the retrieved passages and active department list, then chooses a supported department.

## Email and password accounts

Care Desk does not use Supabase Auth. NestJS accepts the email and password, stores a per-account salted scrypt password hash in `app_users`, and creates expiring sessions whose random tokens are stored as hashes in `app_sessions`. The original password is never stored or logged. Apply `schema.sql` for accounts and chat tables. Supabase email-confirmation settings do not affect this custom flow.

The admin Model Settings page can validate OpenAI, Anthropic, and Google keys, retrieve supported chat models, save selected models, and choose the default. LangChain connects to the configured model providers, while LangGraph routes each chat turn through the Supervisor, reference lookup, or backend appointment availability check. The Supervisor asks symptom follow-up questions directly, avoiding a second model call for ordinary clarification turns. Provider keys are encrypted in the backend before being stored in `model_providers`; `MODEL_SETTINGS_ENCRYPTION_KEY` must remain unchanged so existing keys can be decrypted.

The admin login option currently accepts the same account and password as patient login, as requested for this prototype. The selected role is client-selectable and is not a production authorization boundary. Do not use this admin mode with real patient data until trusted admin provisioning and server-side role checks are added.

## Clinic-reviewed department routing (RAG)

Apply `backend/database/directory.sql` in Supabase for the active departments and doctor records. The department editor manages only the department name and description. No additional department-routing documents or namespace are needed.

After symptom clarification, the Supervisor creates one concise query from patient-reported facts and searches Pinecone once in `medlineplus-en`. It receives up to 5 MedlinePlus passages and the active department list, then chooses a department only when the retrieved passages support the match. If no useful passages support an active department, it must not guess. Traces for `pinecone.medlineplus.department_search` show the raw passages, scores, and active departments. The graph prevents a second department search in the same turn. After appointment consent, the Supervisor returns one structured availability request and the backend checks doctors only from the selected department.

Reapply `agents.sql` to install the Supervisor's MedlinePlus-based routing instructions and structured appointment-request contract. Existing parent custom prompt overrides are preserved; the backend adds workflow instructions at runtime so old overrides receive the updated retrieval and scheduling contract.

## Doctor appointments

All doctors use the single configured Google Calendar primary account. After appointment consent, one Supervisor LLM decision returns any date and time the patient stated. The backend checks only the recommended department's doctors for open one-hour slots from 9:00 AM to 9:00 PM India time, then formats verified options directly in chat. If the patient did not specify a date, availability defaults to today in India time; occupied and past slots are omitted. The patient states the exact doctor and slot in chat, and the backend rechecks availability before creating a Google Calendar event with the signed-in patient's email as attendee. Apply `appointments.sql` after `directory.sql`.

## Agent prompts and parent accounts

Apply `prompts.sql` and `agents.sql` to create or migrate prompt defaults, parent-level overrides, and the patient email allowlist. The Agent Prompts page edits the Supervisor prompt, which handles symptom clarification, routing, and appointment intent. The Supervisor returns one structured decision; the backend validates and executes any availability request and formats verified slots. Allowlisted patient emails inherit the parent customization.

## Admin conversation traces

The Traces page lists chat sessions with the account email, conversation title, message count, and trace count. Each chat's conversation UUID is its session ID; it appears in the chat header and is stored as `session_id` on each trace event. Opening a session shows user and assistant messages alongside timestamped LLM calls and tool calls, including their request, response, status, and duration. These endpoints require an admin session. Reapply `traces.sql` after `schema.sql` to add and backfill `session_id` on an existing trace table. Trace payloads can contain patient-provided information, so limit admin access and define retention before using real patient data. Model credentials and common API-key patterns are redacted before trace storage. The session list is searchable by email; a persisted email allowlist can be added later as a visibility filter.

## Chat and current prototype scope

The React client sends chat messages over Socket.IO to the NestJS backend. The backend checks the session, verifies conversation ownership, and saves both sides of each exchange in Supabase. Every patient message reaches the Supervisor LLM. The LLM decides whether it needs more symptom details; there is no fixed question counter or regex-based urgent route in chat code. LangGraph runs the chosen workflow node, and LangChain connects the model and tools. Administrators manage departments and doctors on one page. Every doctor uses the configured Google account’s primary calendar; the patient’s signed-in email is added to a confirmed appointment. Email reminders are not connected yet.

## Safety and integration boundaries

- The receptionist gathers information and supports care navigation. It does not diagnose, prescribe, or rule out disease.
- Emergency guidance takes precedence when first needed, then the assistant continues answering follow-up requests without repeating the warning on every turn. It repeats urgent guidance only for new or clearly worsening symptoms. The current example uses 108 for India; validate emergency guidance for the service region before deployment.
- Pinecone should contain reviewed reference documents only. Keep patient-specific data out of the shared knowledge index and show uncertainty and source context.
- Calendar changes and reminder emails require explicit patient confirmation and an audit record.
- Admin-provided MCP URLs are untrusted input. Production must enforce outbound host allowlists, HTTPS, DNS/IP checks, timeouts, authentication secret storage, and audit logging to prevent SSRF and credential exposure.
- Use synthetic data until privacy, retention, access control, consent, and applicable healthcare requirements are reviewed.

## Environment

See `.env.example`. Keep `SUPABASE_SERVICE_ROLE_KEY` and model/provider credentials backend-only; never put them in a `VITE_` variable or frontend code. No credentials are committed.
# Google Calendar MCP setup

Care Desk implements a small MCP Streamable HTTP endpoint in the Nest backend without an MCP SDK or a third Docker service. The MCP endpoint is `POST /api/admin/tools/google-calendar/mcp`; it requires a Care Desk admin bearer token. Its tools read events/free-busy data, create confirmed appointments, and update confirmed events. All doctors use the same primary calendar for availability and appointment writes.

1. In Google Cloud Console, create or select a project and enable the **Google Calendar API**.
2. Configure Google Auth consent/branding and audience. If the app is in External/Testing mode, add the admin account as a test user.
3. The root `.env` uses the OAuth client ID and secret from `~/Desktop/google_calender_mcp/.env` and the existing authorized refresh token from `~/.google-calendar-mcp-tokens.json`. The refresh token stays backend-only and is not stored in the browser. Care Desk refreshes short-lived access tokens automatically.
4. Rebuild/restart with `docker compose up -d --build`.
5. Add doctors and departments from the admin **Departments & doctors** page. No calendar connection or calendar assignment is needed there; all bookings use the same primary calendar.

The OAuth refresh token must have permission to read events/free-busy and create/update events. The tool definitions and MCP JSON-RPC handler are handwritten in `backend/src/modules/tools/google-calendar.service.ts`; there is no MCP SDK dependency. Event deletion is not exposed.

Official API reference: https://developers.google.com/calendar/api/v3/reference
