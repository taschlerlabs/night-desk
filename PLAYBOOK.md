# Night Desk: build playbook for 18 Dec 2026, 12:00 to 18:00

Written 18 Dec 2026 from the primary docs, before the build. Sources at the end.

**What was built (status 18 Dec, 13:30).** Mazed carries both calls. The tenant talks to a Mazed agent on Percept 1 in a Mazed video room, and the agent sees the caller's camera. Grok 4.5 is the reasoning model on Mazed and picks the tools. A second Mazed agent on Grok Voice 3.0 places a real phone call to the plumber. Both agents reach our backend as custom MCP servers (`/mcp`, `/mcp/plumber`). The xAI relay with browser phone pages from sections 2, 3 and 5 is built as the second path, for a setup with an xAI key. The current setup is in `README.md` and `docs/mazed-connection.md`. The sections below are the plan as written, with names and facts updated.

No code exists yet. Everything below is plan, data and prompts. The repository is created at 12:00.

## 1. What changed overnight and what it means

- **xAI's API moved to `api.grok.com`** (docs now at docs.grok.com). `api.x.ai` still answers (both returned 401 without a key at 02:45), and the official cookbook still uses it. Use `api.grok.com` and keep `api.x.ai` as the fallback in one env var.
- **Voice model is `grok-voice-3.0`** (`grok-voice-latest` points to it). USD 0.08 per minute. Standard realtime voice event pattern, so Grok Build knows it.
- **Phone numbers from xAI are US numbers** (`POST /v2/phone-numbers`, `origin: "xai_provisioned"`, the only filter is a 3-digit US area code). There is **no documented API to place an outbound call**. The Voice Agent Builder page that described console outbound calls now returns 404. So the plumber call stays a browser "phone".
- **Mazed sign-ups are still paused** ("New signups are temporarily paused", app.mazed.ai/login, 02:40). Its docs are still "coming soon". Mazed access depends on the Mazed team on site.
- **Grok Build has a docs MCP** (`https://docs.grok.com/api/mcp`), so the coding agent can read the voice docs itself instead of guessing.

## 2. Architecture

As built: one Node.js service on Nikolas's Mac with a public HTTPS address, Mazed in front of it.

```
 Tenant: Mazed video room, Percept 1      Plumber: real phone call, Grok Voice 3.0
 reasoning Grok 4.5 on Mazed               placed by a second Mazed agent
        |  MCP  /mcp                                |  MCP  /mcp/plumber
        v                                           v
 Night Desk backend: tools, company rules, orchestrator, store
        |  server-sent events  /api/events
        v
 Dashboard (timeline, transcript, case card, actions, drafts with Approve)
```

The plan below, a relay to the Grok Voice API with browser phone pages, is built as the second path.

```
 Tenant phone (Matthias)          Plumber phone (Matthias, 2nd device)
 https://<tunnel>/call            https://<tunnel>/plumber
        |  mic PCM16 24 kHz, base64 over WebSocket     |
        v                                              v
 +--------------------------------------------------------------+
 |  Night Desk server (Node.js, Express + ws, port 3000)        |
 |                                                              |
 |  Voice relay: one upstream WebSocket per call                |
 |     wss://api.grok.com/v1/realtime?model=grok-voice-3.0      |
 |     tenant session: lookup_tenant, create_case,              |
 |                     call_contractor, notify_tenant           |
 |     plumber session: record_contractor_eta                   |
 |                                                              |
 |  Tool layer  POST /api/tools/:name  (same code for the voice |
 |              relay, for Mazed API calls and for curl tests)  |
 |                                                              |
 |  Orchestrator: Grok triage, drafts from src/messages.js     |
 |     POST https://api.grok.com/v1/responses (json_schema)     |
 |                                                              |
 |  Case store in memory + data/snapshot.json                   |
 |  Live feed  GET /api/stream  (server-sent events)            |
 +--------------------------------------------------------------+
        |
        v
 Dashboard on the projector  http://localhost:3000/dashboard
 (timeline, transcript, case card, actions, drafts with Approve)

 Optional, only if Mazed works on site:
 Mazed agent (phone or web widget) --API call action--> https://<tunnel>/api/tools/:name
```

Why a server relay and not the browser talking to xAI directly: the API key never leaves the Mac, tools run on the server and survive a phone page reload, the dashboard gets every transcript straight from the xAI events, and the same code relays the plumber call. The cost is one extra hop through the tunnel. If latency is bad (decision rule in section 3), switch the tenant page to a direct connection with an ephemeral token.

## 3. Voice path, fallback order and decision rules

| Order | Path | Use when |
|---|---|---|
| 1 | **Mazed for both calls over MCP** (built, the demo path) | Percept 1 on the tenant call, Grok Voice 3.0 on the plumber call |
| 2 | **Grok Voice API through our relay, browser phones** (built, second path) | With an xAI API key |
| 3 | **Same as 2, tenant page on the laptop itself** (localhost, no tunnel) | Tunnel or phone browser fails |
| 4 | **Text-driven call**: "Simulate call" button sends the tenant's lines as text into the same voice session, Grok still answers out loud | Microphone or room noise fails |
| 5 | **Backup video** recorded at 16:30 | Network or API is down at judging |

Not used: Twilio (trial blocks Media Streams, a real number costs money), the xAI US number (an Austrian phone calling a US number costs money on the phone tariff, and outbound has no API), Vapi or Retell (Mazed's competitors at Mazed's event).

**Fork A, Mazed or not. Decided: Mazed.** The Mazed agent reaches our tools as a custom MCP server instead of API call actions, takes the tenant call in a Mazed video room and places the plumber call from a Mazed number.

**Fork B, 13:30, does the relay talk.** Done means: on the laptop, `/call` connects, you say "Hello", you hear Grok answer within about 2 seconds, and both transcripts appear on the dashboard. If not: run `/call` on localhost first (path 3) and fix the phone later. If the upstream socket itself fails (401), stop and fix the key before anything else.

**Fork C, 15:00, must-work path.** Done means three runs in a row of the main scenario: the call comes in, the agent recognizes Nikolas Taschler and gives the valve steps from the building file, and the case card appears on the dashboard with policy WH-2291-0042. If not: cut the outbound call and the extras, spend until 16:30 only on this path.

**Fork D, 16:30, outbound call.** The plumber call goes into the live demo only if it worked in 2 of the last 3 runs. Otherwise the demo ends at "the plumber is being called" and the dashboard shows the queued call, and the backup video shows the full run.

**Latency rule.** Measure the time from the end of the caller's sentence to the first audio. Above 2 seconds: first set `reasoning.effort` to `"none"` in `session.update` and measure again. Still slow: switch the tenant page to a direct browser connection with an ephemeral token (section 5.2).

## 4. Environment variables

`.env` in the repository root, listed in `.gitignore`, values from 1Password, never in the code.

| Variable | Value | Notes |
|---|---|---|
| `XAI_API_KEY` | from console.x.ai › API Keys | Optional. Without it the backend runs on the company rules |
| `XAI_BASE_URL` | `https://api.grok.com/v1` | Fallback `https://api.x.ai/v1` |
| `XAI_REALTIME_URL` | `wss://api.grok.com/v1/realtime` | Fallback `wss://api.x.ai/v1/realtime` |
| `XAI_VOICE_MODEL` | `grok-voice-3.0` | Pinned, `grok-voice-latest` is the alias |
| `XAI_TEXT_MODEL` | `grok-4.7` | Triage. The drafts come from the templates in `src/messages.js` |
| `XAI_VOICE` | `eve` | Default voice. Try `ara` and `rex` in the console playground before 12:00 and keep the best |
| `PORT` | `3000` | |
| `PUBLIC_URL` | the `https://….trycloudflare.com` address | Set after the tunnel starts, shown as a QR code on the dashboard |
| `NIGHTDESK_CLOCK` | `2026-12-18T18:40:00+01:00` | Fixes "now" to the scenario time, so tests at 13:00 still count as outside office hours. Empty means real time |
| `LIVE_TENANT_PHONE` | the tenant's phone in the demo | Replaces the placeholder of the same name in demo-data |
| `LIVE_PLUMBER_PHONE` | the phone that takes the plumber call | Replaces the placeholder of the same name in demo-data |
| `NIGHTDESK_KEY` | a random string | Shared secret for the public tunnel: every page and API call needs `?key=<value>`, so strangers with the URL can't call the tools |

Names follow `../reference-build/.env.example`, written the same night by a parallel helper, so the two never drift.

Mazed needs `NIGHTDESK_KEY` in its MCP URLs, and the plumber call through Mazed needs `NIGHTDESK_PLUMBER=mazed` and `MAZED_AUTH_KEY`. Details in `docs/mazed-connection.md`.

## 5. Exact API calls and events

### 5.1 Voice session (server relay)

Connect: `wss://api.grok.com/v1/realtime?model=grok-voice-3.0` with header `Authorization: Bearer $XAI_API_KEY`. One upstream socket per call. Concurrent sessions on the lowest tier: 10.

First message after `session.created`:

```json
{
  "type": "session.update",
  "session": {
    "voice": "eve",
    "instructions": "<tenant prompt from section 7>",
    "turn_detection": { "type": "server_vad" },
    "audio": {
      "input":  { "format": { "type": "audio/pcm", "rate": 24000 },
                  "transcription": { "keyterms": ["Margaretenstrasse", "Apt 7", "Danube View", "Wagner Plumbing", "Nikolas Taschler"] } },
      "output": { "format": { "type": "audio/pcm", "rate": 24000 } }
    },
    "tools": [ "<function tools from section 6>" ]
  }
}
```

Greeting, spoken word for word without the model (no `response.create` after it):

```json
{ "type": "conversation.item.create",
  "item": { "type": "force_message", "role": "assistant",
            "content": [{ "type": "output_text", "text": "Good evening, this is Night Desk for Danube View Property Management. How can I help you?" }] } }
```

Events to handle:

| Event (server to client) | What the server does |
|---|---|
| `response.output_audio.delta` | Forward `delta` (base64 PCM16) to the phone page, which plays it |
| `response.output_audio_transcript.delta` / `.done` | Agent transcript to the dashboard |
| `conversation.item.input_audio_transcription.completed` | Caller transcript (`transcript`) to the dashboard. If none arrives, add `"model": "grok-transcribe"` under `audio.input.transcription` (the docs name this setting only for the live `…transcription.updated` event, so test it in P3) |
| `input_audio_buffer.speech_started` | Barge-in: tell the phone page to stop and clear its playback queue. The server cancels the response itself |
| `response.function_call_arguments.done` | Run the tool by `name` with `JSON.parse(arguments)`, keep `call_id` |
| `response.done` | Turn finished. Safe point to send the next `response.create` |
| `error` | Show on the dashboard. Most errors leave the session open |

Send the tool result back, then ask the model to continue:

```json
{ "type": "conversation.item.create",
  "item": { "type": "function_call_output", "call_id": "call_001", "output": "{\"case_id\":\"NB-0001\",\"status\":\"open\"}" } }
```
```json
{ "type": "response.create" }
```

Rules from the docs: if several `function_call_arguments.done` events arrive, answer all of them first, then send one `response.create`. Wait until the phone has finished playing the current audio before `response.create`, or the two answers overlap.

Push news into a running call (the plumber's arrival time into the tenant call, if it is still open):

```json
{ "type": "conversation.item.create",
  "item": { "type": "message", "role": "system",
            "content": [{ "type": "input_text", "text": "Update: Wagner Plumbing confirmed arrival in 40 minutes. Tell the caller." }] } }
```
then `{ "type": "response.create" }`. Do not use `response.create` with `instructions` for this: per-response instructions replace the whole session prompt for that turn.

Mic audio from the page to xAI: `{ "type": "input_audio_buffer.append", "audio": "<base64 PCM16 24 kHz mono>" }`, in chunks of about 100 ms.

Push-to-talk fallback for a noisy room: `"turn_detection": null`, the page sends `input_audio_buffer.commit` and `response.create` when the button is released.

### 5.2 Direct browser connection (fallback only)

Server: `POST https://api.grok.com/v1/realtime/client_secrets` with body `{"expires_after":{"seconds":300}}` and the API key. Reply: `{"value": "...", "expires_at": 1750000000}`. Browser: `new WebSocket("wss://api.grok.com/v1/realtime?model=grok-voice-3.0", ["xai-client-secret." + value])`. Tools then run in the page, which POSTs each call to `/api/tools/:name` and forwards transcripts to the server.

### 5.3 Grok 4.7 structured output (triage and drafts)

`POST https://api.grok.com/v1/responses`, header `Authorization: Bearer $XAI_API_KEY`:

```json
{
  "model": "grok-4.7",
  "input": [
    { "role": "system", "content": "You triage after-hours calls for a Vienna property manager. Use only facts from the building file. Never invent a location, price or promise." },
    { "role": "user", "content": "<building file + tenant + transcript as JSON>" }
  ],
  "text": { "format": { "type": "json_schema", "name": "triage", "schema": "<schema below>" } }
}
```

The reply matches the schema when only supported keywords are used (`type`, `enum`, `required`, `properties`, `minimum`, `maximum`, `pattern`). `additionalProperties` defaults to false. Any chat completions SDK works with `baseURL: "https://api.grok.com/v1"`. Reasoning effort default is high, which is fine here because the call runs in the background.

Triage schema:

```json
{
  "type": "object",
  "properties": {
    "category": { "type": "string", "enum": ["water_damage", "gas", "heating_failure", "break_in", "locked_out", "other"] },
    "emergency": { "type": "boolean" },
    "handle_now": { "type": "boolean" },
    "contractor_id": { "type": "string", "enum": ["plumber-1", "plumber-2", "electrician-1", "locksmith-1", "none"] },
    "safety_steps": { "type": "array", "items": { "type": "string" }, "maxItems": 4 },
    "notify_tenant_ids": { "type": "array", "items": { "type": "string" } },
    "owner_email_needed": { "type": "boolean" },
    "insurance_report_needed": { "type": "boolean" },
    "fraud_suspected": { "type": "boolean" },
    "reason": { "type": "string" }
  },
  "required": ["category", "emergency", "handle_now", "contractor_id", "safety_steps", "notify_tenant_ids", "owner_email_needed", "insurance_report_needed", "fraud_suspected", "reason"]
}
```

The code then enforces the hard rules: `handle_now` only outside office hours (Mon to Fri 08:00 to 16:00, by `NIGHTDESK_CLOCK`) and only for the five emergency categories, and `contractor_id` must be in the building's `contractors` list.

## 6. Tool schema, mapped to demo-data.json

All tools are one function each in the tool layer and reachable as `POST /api/tools/<name>` with the arguments as JSON body. Every call writes a timeline entry with time and reason.

| Tool | Session | Arguments | Reads from demo-data | Returns and does |
|---|---|---|---|---|
| `lookup_tenant` | tenant | `phone` (string), `name` (string), `address_hint` (string), all optional, at least one | `tenants[]` by phone, then name, then building address | Tenant, unit, `note`, building with `main_water_valve`, `insurance`, `owner`, allowed `contractors`. The server also runs it once at call start with `LIVE_TENANT_PHONE`, so the agent knows the tenant before he speaks |
| `create_case` | tenant | `tenant_id` (enum of tenant ids), `description` (string), `caller_reported` (array of strings), `safety_steps_given` (array of strings) | tenant and building | Case id `NB-0001`, runs the Grok 4.7 triage (5.3) in the background, returns `{case_id, category, emergency, handle_now, contractor_id}` within about 3 seconds or a "triage running" placeholder |
| `call_contractor` | tenant | `case_id` (string), `contractor_id` (enum of contractor ids) | `contractors[]` (company, phone, `callout_eur`, `hourly_eur`, `languages`) | Starts the plumber session and rings `/plumber`. Returns `{status:"dialing", company:"Wagner Plumbing"}` at once, the arrival time comes later |
| `notify_tenant` | tenant and orchestrator | `case_id`, `tenant_id`, `language` (`en`), `message` (string) | `tenants[]` phone and `language` | Simulated SMS: shown on the dashboard and on the tenant page. Used twice in the main run: Nikolas Taschler gets the arrival time in English, Mehmet Yilmaz (T-MG42-04, Apt 4, below) a water warning in English |
| `draft_owner_email` | orchestrator | `case_id` | building `owner` (Dr. Thomas Berger, `en`, "update on every repair over EUR 500"), contractor rates | English email written from the templates in `src/messages.js`, state `waiting_for_approval`, Approve button. Nothing is sent |
| `draft_insurance_report` | orchestrator | `case_id` | building `insurance` (WH-2291-0042, deductible EUR 300, "report water damage without delay, keep photos and the plumber's report") | Damage report written from the templates in `src/messages.js`, state `waiting_for_approval`, Approve button |
| `record_contractor_eta` | plumber | `case_id`, `eta_minutes` (integer 5 to 240), `accepted` (boolean), `notes` (string) | | Writes the arrival time to the case, then the orchestrator runs `notify_tenant` for Nikolas Taschler |

Keep the tenant session to four tools. Fewer tools mean fewer wrong calls and faster turns. The two drafts and the neighbor warning run in the orchestrator after `create_case` and `record_contractor_eta`, so the agent never has to remember them.

Function tool format for `session.update` (one example, the others follow the table):

```json
{
  "type": "function",
  "name": "call_contractor",
  "description": "Phone the contractor for this case now. Use only after create_case returned handle_now true.",
  "parameters": {
    "type": "object",
    "properties": {
      "case_id": { "type": "string" },
      "contractor_id": { "type": "string", "enum": ["plumber-1", "plumber-2", "electrician-1", "locksmith-1"] }
    },
    "required": ["case_id", "contractor_id"]
  }
}
```

Expected main run (the `expected_agent_actions` in demo-data): `lookup_tenant` (at call start) › agent gives the valve steps › `create_case` › triage: water_damage, emergency, handle_now, plumber-1 › agent tells Nikolas Taschler the plumber is being called and ends the call › `call_contractor` rings `/plumber` › plumber agent explains the case › Matthias says "I can be there in 40 minutes" › `record_contractor_eta` › SMS to Nikolas Taschler (en) and to Mehmet (de) › owner email and insurance report wait for Approve.

## 7. Agent prompts (paste into the code as files `prompts/tenant.md` and `prompts/plumber.md`)

The xAI prompting guide wants second person, these five sections in this order, only tools that really exist, facts written out and the greeting kept separate.

**Tenant agent**

```text
## Role & Persona
You are the after-hours phone agent of Danube View Property Management in Vienna. You are calm, quick and kind.

## Objective
Make the caller safe, open a case and get the right contractor on the way. The manager Eva Lindner approves everything else in the morning.

## Conversation Flow
The caller is already identified: {tenant_name}, {unit}, {address}. Confirm the address in one short sentence.
Ask one question at a time until you know what is wrong and how bad it is.
For water: tell them to close the valve under the sink first. If that fails, the main valve is: {main_water_valve}. Tell them to keep away from sockets and take photos.
Then call create_case. If it returns handle_now true, say that you are calling {contractor_company} now, call call_contractor, and tell the caller they will get a text with the arrival time. Then say goodbye.
If handle_now is false, tell them it is booked for the next working day after 08:00.

## Guardrails & Escalation
Give safety steps only from the building file above. Never invent a location, price or arrival time.
Never promise that costs are covered. Never change bank details or payment instructions, and if someone asks, say the manager will call back on the known number.
If anyone is hurt, or there is a smell of gas, tell them to call 144 or 128 first.

## Voice & Communication Style
Spoken words only, no lists. One or two short sentences per turn.
Speak English. If a caller uses another language, answer in that language.
```

**Plumber agent**: same five sections, role "calling the on-call plumber for Danube View Property Management", objective "get a yes and an arrival time", flow "say who you are, give address, unit, what happened and that the main valve is {main_water_valve}, ask when they can be there, call record_contractor_eta with the minutes, thank them and say goodbye", guardrails "do not agree on a price beyond the callout fee of EUR {callout_eur}".

## 8. Prompts for Grok Build, in order

Before P1, in a terminal at 12:00:
```bash
PREP=~/Projects/general/topics/2026-12-09-funding-strategy/grok-hackathon/prep
mkdir ~/Projects/night-desk && cd ~/Projects/night-desk && git init
cp $PREP/AGENTS.md $PREP/demo-data.json . && cp $PREP/playbook.md PLAYBOOK.md
grok mcp add --transport http xai-docs https://docs.grok.com/api/mcp
grok
```
The GitHub repository goes into the organization taschlerlabs (decided 17 Dec), created at 12:00 with `gh repo create taschlerlabs/night-desk --private --source . --push` after the first commit. `PLAYBOOK.md` in the repository lets the agent read sections 4 to 7. Start P1 in plan mode (`/plan`), approve with `a`. Commit after every prompt that passes its test, so the history shows the day.

**P1, 12:05, skeleton and live dashboard.**
"Read AGENTS.md, PLAYBOOK.md sections 2, 4 and 6, and demo-data.json. Build a Node.js server (Express, ws, plain JavaScript ESM, no build step, no database) on port 3000 that loads demo-data.json, replaces LIVE_TENANT_PHONE and LIVE_PLUMBER_PHONE from the env, keeps cases in memory with a snapshot in data/snapshot.json, serves GET /api/stream as server-sent events, POST /api/tools/:name for the tools in section 6 (stub the Grok calls for now), POST /api/reset, and a dashboard page /dashboard: dark background, large type, one accent color, a timeline where the newest entry animates in, a case card, an action list with states planned, running, done, waiting_for_approval. Add .env.example and .gitignore with .env."
Done when: `npm start` runs, the dashboard opens, and `curl -X POST localhost:3000/api/tools/lookup_tenant -H 'content-type: application/json' -d '{"name":"Nikolas Taschler"}'` returns Nikolas Taschler with building MG42 and shows a timeline entry live.

**P2, 12:45, Grok triage and drafts.**
"Implement the Grok 4.7 calls from PLAYBOOK.md section 5.3: triage on create_case with the json_schema exactly as given, plus draft_owner_email (English, to the owner in the building file) and draft_insurance_report. Use the Responses API at XAI_BASE_URL. Enforce the hard rules in code: office hours by NIGHTDESK_CLOCK, contractor must belong to the building. Log every Grok call with its latency on the timeline."
Done when: a curl to `create_case` for T-MG42-07 with the burst pipe text returns water_damage, emergency true, handle_now true, plumber-1, and two drafts appear with Approve buttons. Same call with `NIGHTDESK_CLOCK=2026-12-18T10:00:00+01:00` returns handle_now false.

**P3, 13:00, voice relay and tenant phone page.**
"Use the xai-docs MCP to read the Speech to Speech docs. Build /call: a phone-style page with a big green Call button. On tap it creates an AudioContext at 24 kHz, captures the mic with echo cancellation, sends PCM16 base64 chunks of about 100 ms over a WebSocket to our server at /ws/call?role=tenant, and plays the audio deltas it receives through a gapless queue. On input_audio_buffer.speech_started it stops and clears playback. The server opens one upstream socket per call to XAI_REALTIME_URL with model XAI_VOICE_MODEL, sends session.update from PLAYBOOK.md section 5.1 with prompts/tenant.md filled from lookup_tenant(LIVE_TENANT_PHONE), sends the force_message greeting, relays audio both ways and streams both transcripts to the dashboard."
Done when: on the laptop at localhost, tapping Call plays the greeting, you say "Hello, can you hear me?", Grok answers within about 2 seconds, and both lines appear on the dashboard.
**Checkpoint 13:30 (Fork B):** P1 to P3 pass. Start the tunnel now and leave it running: `cloudflared tunnel --url http://localhost:3000`. Put the URL in `PUBLIC_URL` and open `/call` on Matthias's phone.

**P4, 13:45, tools in the call.**
"Wire the tenant tools lookup_tenant, create_case, call_contractor and notify_tenant into the voice session exactly as in PLAYBOOK.md section 5.1: handle response.function_call_arguments.done, run the tool through the same tool layer as POST /api/tools, send function_call_output with the call_id, wait until all calls of that turn are answered and the phone finished playing, then send one response.create. call_contractor stays a stub that marks the action running."
Done when: Matthias reads `spoken_by_tenant` from demo-data into `/call` on his phone, the agent gives the sink valve and the main valve (basement, door B, red wheel), the case card fills with WH-2291-0042 and deductible EUR 300, and the action list shows the plumber call as running. Three runs in a row.

**P5, 14:30, orchestrator and texts.**
"After create_case, run the orchestrator: notify_tenant for the tenant below (T-MG42-04) in English, draft_owner_email, draft_insurance_report. Show each text as a phone-style SMS bubble on the dashboard and, for Nikolas Taschler, on /call after the call ends. Approve buttons set the draft to approved, nothing is sent anywhere."
Done when: one main run produces the English warning for Mehmet Yilmaz, both drafts in waiting_for_approval, and Approve flips them.
**Checkpoint 15:00 (Fork C):** the must-work path passes three times in a row from Matthias's phone. Commit and tag `must-work`.

**P6, 15:00, outbound plumber call.**
"Build /plumber: a phone page that shows an incoming call from Night Desk with ringing sound and an Accept button (the tap unlocks audio). call_contractor now opens a second upstream voice session with prompts/plumber.md filled from the case and contractor, and the tool record_contractor_eta. When the plumber accepts, the server relays audio like /call. On record_contractor_eta, write the arrival time to the case and run notify_tenant for Nikolas Taschler in English with the time. If the tenant call is still open, push the update as a system message as in section 5.1."
Done when: after a main run, `/plumber` rings on the second phone, the agent explains the case, Matthias says "I can be there in 40 minutes", the case shows ETA 40 minutes and the tenant's SMS shows the time.

**P7, 16:00, demo polish.**
"Add a Reset demo button (clears cases, keeps the tunnel), a QR code of PUBLIC_URL/call and PUBLIC_URL/plumber on the dashboard, a Simulate call button that sends spoken_by_tenant as text turns into a real voice session (fallback path 4), a visible connection state per call, an error banner for xAI errors, and a footer 'Built today with Grok Build, Grok 4.7 and Grok Voice'."
Done when: Reset gives an empty board, Simulate call runs the whole main scenario without a microphone, and a forced wrong API key shows the error banner instead of a silent hang.
**Checkpoint 16:30 (Fork D):** feature freeze. Record a 60 to 90 second screen video of a full run with the phone audio (QuickTime with the phone mirrored, or the dashboard plus a second phone filming). Save it locally and in the repository's release, not only in the cloud.

**P8, only if everything above passes.**
Scam call: the backup scenario "someone claims to be the plumber and asks for new bank details" sets `fraud_suspected`, the dashboard flags it red and the agent refuses. Locked-out backup scenario at Wiedner Hauptstrasse 7 with the cost warning (locksmith callout EUR 180 paid by the tenant).

**If Mazed is in (Fork A yes):** Matthias builds the tenant flow in the Mazed canvas from section 7, with API call actions to `PUBLIC_URL/api/tools/lookup_tenant`, `create_case` and `call_contractor`. Nikolas still runs P1, P2, P5, P6 and P7. P3 and P4 become the fallback and are built only after P6.

## 9. Team split

- **Nikolas** (his Mac, his Grok Build account): server, tools, orchestrator, voice relay. Presents.
- **Matthias** (his laptop): from 12:00 either the Mazed canvas (Fork A yes) or, in a git worktree (`grok -w plumber`), the /plumber page and the dashboard styling. Test caller every 30 minutes. Timekeeper. Plays the plumber.
- Shared GitHub repository, small commits, pull often, never edit the same file at the same time.

## 10. Risk register

| Risk | Sign | Mitigation |
|---|---|---|
| Venue Wi-Fi with 300 people | Upstream socket drops, audio stutters | Mac on Nikolas's phone hotspot from 12:00, phones on mobile data, venue Wi-Fi never used for the demo |
| Wrong or missing API key | 401 on the first upstream connect | Test the key with one `curl https://api.grok.com/v1/models -H "Authorization: Bearer $XAI_API_KEY"` before 12:00 |
| Mic permission on the phone | No audio, silent page | Page only over the HTTPS tunnel (getUserMedia needs HTTPS), audio starts on the Call tap, iPhone silent switch off, Chrome or Safari up to date, fallback path 3 or 4 |
| Echo and self-interruption on speaker | Agent cuts itself off | `echoCancellation: true`, phone volume at about 70 %, wired or Bluetooth headphones for rehearsals, push-to-talk (`turn_detection: null`) as switch |
| Room noise triggers VAD | Agent stops mid-sentence | Push-to-talk switch on the page, speak close to the phone |
| Latency | More than 2 seconds to first audio | `reasoning.effort: "none"`, keep tools at four, fallback direct connection with ephemeral token |
| Overlapping answers after a tool call | Two voices at once | Wait for playback end before `response.create`, answer all parallel calls first |
| Rate limits | 429, `code: "slow_down"` | Tier 0 allows 10 concurrent voice sessions and 150 requests per second on grok-4.7, far above our needs. Retry after `retry-after`, never loop retries |
| Quick tunnel URL changes or drops | Phones lose the page | Start once at 13:30 and never restart, QR code on the dashboard, laptop path 3 as fallback |
| Wrong voice language | Agent answers in another language to an English caller | Language rule in the prompt, `language_hint` only if needed |
| Strangers on the public tunnel | Unknown calls in the timeline | `NIGHTDESK_KEY` required on every page and API call, the QR codes carry it |
| Secrets in the repository | `.env` committed | `.gitignore` from P1, check `git status` before the first push |
| Laptop sleeps or locks | Server pauses | `caffeinate -dimsu` in a terminal during the build and the demo, charger connected |

## 11. Demo-day checklist

**10:00 to 12:00**
- [ ] `grok -p "say ok"` answers on both laptops
- [ ] API key in 1Password and `.env`, one `curl …/v1/models` returns 200
- [ ] Voice playground in console.x.ai: pick the voice, try the opening line
- [ ] Questions to the hosts asked (`status-2026-12-18.md`), answers noted in this folder
- [ ] Mazed checks of Fork A done, decision by 11:30
- [ ] Hotspot on, `caffeinate` running, both phones charged, chargers in

**18:00 judging**
- [ ] Reset demo, empty board on the screen
- [ ] Tunnel up, `/call` open on Matthias's phone, `/plumber` on the second phone, both screens set to stay awake
- [ ] Phone volume about 70 %, Do Not Disturb on, mobile data on
- [ ] One quiet test call 10 minutes before, then Reset
- [ ] Backup video ready to play offline
- [ ] Cue card: pitch, the tenant's line, "I can be there in 40 minutes"
- [ ] After every run: Reset

**19:30 finals (if shortlisted)**
- [ ] HDMI with the USB-C adapter tested in the break, mirror the dashboard
- [ ] Ask for a handheld mic for the phone speaker, or hold the phone at the stage mic
- [ ] Same run as at the table, nothing new

## Sources (read 18 Dec 2026 02:00 to 03:00)

- Speech to Speech guide (endpoint, session parameters, tools, function calls, force_message, resumption, best practices): https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech
- Realtime API reference (all client and server events, phone numbers, client secrets): https://docs.grok.com/developers/rest-api-reference/inference/voice and https://docs.grok.com/voice-realtime.ws.json
- SIP phone calls (inbound only, transfer, hang up, no outbound API): https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech/sip
- Ephemeral tokens: https://docs.grok.com/developers/model-capabilities/audio/ephemeral-tokens
- Prompting guide (five sections, greeting separate): https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech/prompting-guide
- Pricing (voice USD 0.08 per minute, grok-4.7 USD 2 and 6 per million tokens): https://docs.grok.com/developers/pricing
- Rate limits (voice 10 concurrent sessions on Tier 0): https://docs.grok.com/developers/rate-limits
- Structured outputs (`text.format` json_schema): https://docs.grok.com/developers/model-capabilities/text/structured-outputs
- Grok 4.7: https://docs.grok.com/developers/grok-4-7
- Docs MCP: https://docs.grok.com/developers/docs-mcp
- Cookbook examples (web relay, WebRTC relay, Twilio phone): https://github.com/xai-org/xai-cookbook/tree/main/examples/voice-agent-web , https://github.com/xai-org/xai-cookbook/tree/main/examples/voice-agent-webrtc , https://github.com/xai-org/xai-cookbook/tree/main/examples/voice-agent-phone
- Voice Agent Builder launch post (free number per account, tools to APIs and MCP, USD 0.08 per minute plus 0.01 telephony): https://grok.com/news/grok-voice-agent-builder . Its docs page https://docs.grok.com/developers/model-capabilities/audio/agent-builder returns 404 since at least 18 Dec 02:30
- Grok Build TUI, plan mode, subagents, worktrees, CLI: https://docs.grok.com/build/overview , https://docs.grok.com/build/features/plan-mode , https://docs.grok.com/build/features/subagents , https://docs.grok.com/build/features/worktrees , https://docs.grok.com/build/cli/reference
- Grok Build models and pricing: https://docs.grok.com/build/agents-window/models-and-pricing , https://docs.grok.com/x-subscription/prepaid-balance , https://docs.grok.com/x-subscription/usage-limits
- Mazed (pricing table with MCP and outbound telephony, sign-ups paused, docs coming soon): https://mazed.ai/pricing , https://app.mazed.ai/login , https://mazed.ai/docs , https://mazed.ai/blog/from-canvas-to-production
