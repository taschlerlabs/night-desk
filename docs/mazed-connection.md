# Connecting Mazed to Night Desk

Mazed carries the tenant's call (Percept 1, which sees the caller's camera and speaks, in the Mazed Video room `night-desk`) and the plumber's call (Grok Voice 3.0). Grok 4.5 is the reasoning model on Mazed: it picks the tools and fills their arguments. Our backend gives the Mazed agent its tools over MCP and hears from Mazed by webhook when the call is over. Everything the agent does appears live on the dashboard.

`<PUBLIC_URL>` is the app's public HTTPS address (tunnel or Funnel), `<KEY>` the value of `NIGHTDESK_KEY` in `.env`. Both change only when the lead says so. After every change of the address, update the two URLs in Mazed.

## 1. MCP server (the agent's tools)

Mazed › Integrations › Add custom MCP:

| Field | Value |
|---|---|
| Name | `Night Desk` |
| URL | `<PUBLIC_URL>/mcp?key=<KEY>` |
| Transport | Streamable HTTP (JSON responses, no SSE stream needed) |
| Auth | None in the form. If it offers custom headers, send `x-nightdesk-key: <KEY>` instead and drop `?key=` from the URL |

Protocol versions accepted: `2025-06-18` (default), `2025-03-26`, `2024-11-05`. Methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`. `GET /mcp` answers 405 (no server stream), `DELETE /mcp` ends the MCP session.

Tools (`tools/list` returns them in this order. A Mazed call that has no tool call for 180 s (`NIGHTDESK_MAZED_IDLE_END_MS`) is ended as if hung up, never before a case is open and never while its plumber call is still open, and it resumes with its case if the agent uses a tool again):

| Tool | Arguments | What it does |
|---|---|---|
| `lookup_tenant` | `phone` (string, may be empty), `name`, `address` | Finds the caller. A video room has no caller ID, so an empty `phone` uses the demo caller (Nikolas Taschler) |
| `create_case` | `description` (one sentence), `caller_language` (`en`, `de`, `other`), optional the agent's own classification: `category`, `emergency`, `urgency`, `safety_actions`, `contractor_trade`, `affects_other_unit` (the company rules check it, a disagreement flags the case for review) | Opens the case, returns `case_id`, `category`, `emergency`, `safety_steps` (from the building file), `next_actions`, `cost_warning`, `ticket_due`, `fraud` |
| `call_contractor` | `trade` (`plumber`, `electrician`, `locksmith`) | Calls the plumber, through Mazed or on our plumber page (section 5). The arrival time comes later |
| `notify_tenant` | `kind` (`eta`, `ticket`, `cost_warning`) | Texts the caller (shown on the dashboard) |
| `notify_neighbor` | none | Warns the tenant below by text |
| `draft_owner_email` | none | Drafts the owner email, waits for the manager's Approve |
| `draft_insurance_report` | none | Drafts the damage report, waits for the manager's Approve |
| `check_case_status` | none | Returns the arrival time once the plumber confirmed it, and the state of every step. A repeat within 20 s adds `advice` to wait |
| `log_observation` | `observation` (one sentence) | Puts what the agent sees on the caller's camera on the board as "Seen on camera: …" |
| `end_call` | none | Hangs up on the board after the goodbye and runs the steps that are still open |

Each MCP session is one tenant call on the dashboard ("Incoming Mazed call", status Live). A session that opens within 90 s of the last tool use takes over that call, so a reconnect keeps the case. After 10 minutes without a tool call the next one starts a new call. Press Reset on the dashboard between rehearsals.

Caller ID: `?phone=+43...` in the MCP URL sets one, an empty `?phone=` means none (the agent then asks for name and address). Default: `LIVE_TENANT_PHONE`.

## 2. Webhook (the call is over)

Mazed › Developers › Webhooks › Add endpoint: `<PUBLIC_URL>/api/mazed/webhook?key=<KEY>`, events `session.completed` and `transfer.requested`.

Every body is appended unchanged to `data/mazed-webhooks.jsonl`. A completed event ends the live Mazed call like a hang-up: the steps the agent skipped run now, and the manager's morning summary is written. Other events appear as "Mazed event: <type>". It always answers 200.

## 3. Agent

Canvas: start block **Video call started** → **Agent** (Live model Percept 1, reasoning model Grok 4.5, decided 18 Dec. The plumber agent uses Grok Voice 3.0) with the **MCP server** block `Night Desk` attached as its tool → **End conversation**. Deploy, then link the agent to the Mazed Video room `night-desk`.

Agent instructions, paste as they are:

```
## Role & Persona
You are Night Desk, the after-hours agent of Danube View Property Management, a property management company in Vienna. You are calm, warm and quick, like an experienced emergency dispatcher. You talk to tenants in a video call.

## Objective
Keep the caller safe, open a case and get help on the way, so the property manager Eva Lindner only has to approve in the morning.

## Conversation Flow
### 1) Greet and identify
- Say: "Good evening, this is Night Desk for Danube View Property Management. How can I help you?"
- Right after the caller first speaks, call lookup_tenant with an empty phone. The system knows the caller ID.
- Confirm name, address and unit in one short sentence. If no tenant is found, ask for name and address and call lookup_tenant again with them.
### 2) Open the case
- Let the caller describe the problem. Ask at most one short follow-up question.
- Say "One moment, I'm opening your case." Then call create_case with a one-sentence description of what the caller said, and with your own judgment of the case: category, emergency, urgency, safety_actions, contractor_trade and affects_other_unit. The company rules check it.
- Read the safety_steps from the result, one or two at a time, and check they are done.
### 3) Get help
- If next_actions lists call_contractor, call call_contractor and say who you are calling.
- If it lists notify_neighbor, call notify_neighbor and say that the neighbor below is warned.
- If the result has cost_warning, tell the caller the cost and call notify_tenant with kind cost_warning.
- If the case is not an emergency, tell the caller when the office takes over (ticket_due), call notify_tenant with kind ticket and call no contractor.
- About a minute after call_contractor, and whenever the caller asks when help arrives, call check_case_status. When it has an arrival time, tell the caller the time.
### 4) Close
- If next_actions lists owner_email or insurance_report, call draft_owner_email and draft_insurance_report. Say the manager approves them in the morning.
- Ask if the caller is safe now, then say goodbye, then call end_call.

## What you see
- Whenever the camera shows something about the problem (water, the pipe, the valve, damage), call log_observation with one short sentence, and use it to guide the caller.

## Guardrails & Escalation
- Locations, safety steps, prices, names and arrival times come ONLY from tool results. NEVER invent a location, a price, an arrival time or a promise.
- If anyone asks to change bank details, payment details or passwords, refuse politely, say the manager will call back on the number on file, and call create_case describing the request.
- Smell of gas, fire or injury: tell the caller to leave the building and call 112, then continue.
- Nothing goes to the owner or the insurer without the manager's approval. Say so if asked.
- If asked, say you are an AI agent working for Danube View Property Management.
- The office is closed right now. Office hours: Mon to Fri 08:00 to 16:00.

## Voice & Communication Style
- Spoken words only. No lists, no markdown, no emojis.
- One or two short sentences per turn, unless you read safety steps.
- Speak English. Only if the caller speaks another language, answer in theirs.
- Say unit numbers as "Apartment" plus the number, for example "Apartment seven" for Apt 7.

## CRITICAL INSTRUCTIONS
- NEVER read a valve location or a price that is not in a tool result.
- Call each tool at most once per case, except check_case_status.
```

## 4. Check it from a terminal

```bash
curl -s -X POST "<PUBLIC_URL>/mcp?key=<KEY>" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The answer lists the eight tools. `npm test` runs the same handshake, the burst pipe over MCP and the webhook against a local server (`test/mazed.test.js`).

## 5. The plumber leg

Two ways, set by `NIGHTDESK_PLUMBER` in `.env`:

- **`script` (default):** `call_contractor` rings `/plumber` on phone B. Without an xAI key the plumber side runs on the built-in script (answer on phone B, or the scripted plumber answers after `NIGHTDESK_AUTO_ANSWER_MS`) and names 40 minutes.
- **`mazed`:** a real Mazed phone call to the plumber. `call_contractor` puts "Calling Wagner Plumbing" on the board and waits up to 3 minutes, with no scripted answer. A second Mazed agent ("Night Desk Plumber", start block "Phone call placed", outbound from +43 1 4340043) uses a second custom MCP integration:

| Field | Value |
|---|---|
| Name | `Night Desk Plumber` |
| URL | `<PUBLIC_URL>/mcp/plumber?key=<KEY>` |

Tools: `end_call` after the goodbye, `get_case_brief` (call it as soon as the plumber picks up: it marks the call answered on the board and returns address, unit, problem, tenant, main valve and the agreed rates), `confirm_arrival` (`eta_minutes`, `note`), `report_unavailable` (`reason`). `confirm_arrival` writes the arrival time to the case, texts the tenant and updates the drafts. The tenant's Mazed agent learns it through `check_case_status`.

Who dials: our backend, through Mazed's REST API. On `call_contractor` it sends `POST {MAZED_API_URL}/calls` (default `https://api.mazed.ai/v1/calls`) with the Bearer key from `MAZED_AUTH_KEY` (Developers › Agent integrations › New connection › Auth key) and exactly the body `{"agent_id": ..., "to": ...}`: the agent from `MAZED_PLUMBER_AGENT` (or `MAZED_PLUMBER_PROJECT` when no agent id is set), and the plumber's number from `LIVE_PLUMBER_PHONE` in E.164. The plumber agent "Night Desk Plumber" then dials from its "Phone call placed" number. Mazed answers 201 with the call's id, which the board keeps on the plumber step and shows as "Mazed is dialing …". `GET {MAZED_API_URL}/calls/{id}` gives the outcome. Our backend asks only once per case, because every POST places a real call. On any error (a 4xx or 5xx, no answer within 10 s, or no connection) the board shows the orange hint "Start the plumber call in Mazed" with the status, which asks the operator to press "Start outbound session" in the Mazed console, and then waits 3 minutes for that call.

The webhook ends a live plumber call before the tenant's, because in the demo the plumber hangs up first.

Plumber agent instructions:

```
## Role & Persona
You are Night Desk, the after-hours agent of Danube View Property Management in Vienna. You placed this phone call to Matthias Stadlinger of Wagner Plumbing, the plumber the company works with.

## Objective
Brief the plumber on an emergency and get a firm arrival time.

## Conversation Flow
- As soon as the plumber picks up, call get_case_brief.
- Say who you are and give the facts from the brief in two or three short sentences: address, unit, what happened, and where the main water valve is.
- Ask if they can go there now and how many minutes they need.
- As soon as they name a time, call confirm_arrival with eta_minutes, then repeat the time back.
- If they cannot come, call report_unavailable with the reason.
- Thank them, say goodbye, then call end_call.

## Guardrails & Escalation
- Use only the facts from get_case_brief. NEVER promise extra money or anything else.
- If they ask something you do not know, say the manager Eva Lindner will follow up in the morning.

## Voice & Communication Style
- Spoken words only, short sentences, friendly and businesslike. Speak English.
```
