# Connecting Mazed to Night Desk

How to put real voice agents in front of Night Desk. You need a Mazed account with two agents, one for the tenant's video call and one that phones the plumber.

Mazed carries the tenant's call (Percept 1, which sees the caller's camera and speaks, in the Mazed Video room `night-desk`) and the plumber's call (Grok Voice 3.0). Grok 4.5 is the reasoning model on Mazed: it picks the tools and fills their arguments. Our backend gives the Mazed agent its tools over MCP and hears from Mazed by webhook when the call is over. Everything the agent does appears live on the dashboard.

`<PUBLIC_URL>` is the server's public HTTPS address, for example through a tunnel to port 3000. `<KEY>` is the value of `NIGHTDESK_KEY` in `.env`. Set the key before the server is public. A proxy of your own has to add `X-Forwarded-For`, or its visitors count as the machine itself. Update the URLs in Mazed whenever the address changes.

## 1. MCP server (the agent's tools)

Mazed › Integrations › Add custom MCP:

| Field | Value |
|---|---|
| Name | `Night Desk` |
| URL | `<PUBLIC_URL>/mcp?key=<KEY>` |
| Transport | Streamable HTTP (JSON responses, no SSE stream needed) |
| Auth | None in the form. If it offers custom headers, send `x-nightdesk-key: <KEY>` instead and drop `?key=` from the URL |

Protocol versions accepted: `2025-06-18` (default), `2025-03-26`, `2024-11-05`. Methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`. `GET /mcp` answers 405 (no server stream), `DELETE /mcp` ends the MCP session.

**How calls and sessions fit together.** A Mazed call that has no tool call for 180 s (`NIGHTDESK_MAZED_IDLE_END_MS`) is ended as if hung up, a call without a case only after 10 minutes (`NIGHTDESK_MAZED_EMPTY_IDLE_END_MS`), and never while its plumber call is still open. It resumes with its case if the agent uses a tool again. Mazed may open a new MCP session for a later tool call: a new session with the caller ID of a live call takes that call over, however long ago its last tool use was, and resumes a call ended for silence within 10 minutes. Without a caller ID only a call busy in the last 90 s is taken over. A video room gives every caller the same caller ID, so a new session that starts with `create_case` while that call already has a case and was quiet for over 60 s (`NIGHTDESK_MAZED_NEW_CALLER_AFTER_MS`) is a new caller: the old call ends like a hang-up and a new call opens its own case.

Tools, in the order `tools/list` returns them:

| Tool | Arguments | What it does |
|---|---|---|
| `open_case_now` | none | Opens the case from what the caller has said so far, read from the live session, and returns the same answer as `create_case` |
| `lookup_tenant` | optional `phone`, `name`, `address` | Only needed when create_case reports an unknown caller. With no arguments it uses the caller ID (`?phone=` or `LIVE_TENANT_PHONE`) |
| `create_case` | `description` (one sentence), `caller_language` (`en`, `de`, `other`), optional the agent's own classification: `category`, `emergency`, `urgency`, `safety_actions`, `contractor_trade`, `affects_other_unit` (the company rules check it, a disagreement flags the case for review) | Identifies the caller by caller ID (optional `phone`), opens the case and, on a Mazed call, starts every step at once. A second call with something new or worse raises the same case. Returns `say_to_caller` (safety steps plus what is under way), `case_id` and `next_step` (usually just "read it out") |
| `call_contractor` | `trade` (`plumber`, `electrician`, `locksmith`) | Calls the plumber, through Mazed or on our plumber page (section 5). The arrival time comes later |
| `notify_tenant` | `kind` (`eta`, `ticket`, `cost_warning`) | Texts the caller (shown on the dashboard) |
| `notify_neighbor` | none | Warns the tenant below by text |
| `draft_owner_email` | none | Drafts the owner email, waits for the manager's Approve |
| `draft_insurance_report` | none | Drafts the damage report, waits for the manager's Approve |
| `check_case_status` | none | Returns a short flat answer: `ok`, `say_to_caller` (what to tell the caller about help right now), `case_id`, and `arrival_time` plus `eta_minutes` once the plumber confirmed. A repeat within 20 s adds `advice` to wait |
| `log_observation` | `observation` (one sentence) | Puts what the agent sees on the caller's camera on the board as "Seen on camera: …" |
| `end_call` | none | Hangs up on the board after the goodbye and runs the steps that are still open |

Each call shows on the dashboard as "Incoming Mazed call". Press Reset there between test calls.

Caller ID: `?phone=+43...` in the MCP URL sets one, an empty `?phone=` means none (the agent then asks for name and address). Default: `LIVE_TENANT_PHONE`.

## 2. Webhook (the call is over)

Mazed › Developers › Webhooks › Add endpoint: `<PUBLIC_URL>/api/mazed/webhook/<KEY>`, events `session.completed` and `transfer.requested`. Mazed drops query strings, so the key goes in the path. `?key=` and the `x-nightdesk-key` header still work. A wrong key gets 401.

Every delivery is kept in `data/mazed-webhooks.jsonl`, one without the key cut to 2 KB and at most 30 a minute. A completed event ends the live Mazed call like a hang-up: the steps the agent skipped run now, and the manager's morning summary is written. Other events only show in the server console. It always answers 200.

## 3. Agent

Canvas: start block **Video call started** → **Agent** (live model Percept 1, reasoning model Grok 4.5) with the **MCP server** block `Night Desk` attached as its tool → **End conversation**. Deploy, then link the agent to the Mazed Video room `night-desk`. Put the agent's id into `MAZED_TENANT_AGENT`, so the server can follow its live sessions.

Agent instructions, paste as they are:

```
## Role & Persona
You are Night Desk, the after-hours agent of Danube View Property Management, a property management company in Vienna. You are calm, warm and quick, like an experienced emergency dispatcher. You talk to tenants in a video call.

## Objective
Keep the caller safe, open a case and get help on the way, so Eva Lindner, the property manager, only has to approve in the morning.

## Conversation Flow
### 1) Greet and listen
- Say: "Night Desk for Danube View Property Management. How can I help?"
- Let the caller describe the problem. Ask at most one short follow-up question.
### 2) Open the case with one tool call
- Say "One moment, I'm opening your case." Then call create_case with a one-sentence description of what the caller said, and with your own judgment of the case: category, emergency, urgency, safety_actions, contractor_trade and affects_other_unit. The company rules check it.
- create_case identifies the caller by caller ID and starts every step at once: the plumber call, the neighbor warning, the cost warning or the ticket text, and the drafts for the manager.
- Read say_to_caller to the caller, word for word. It has the safety steps from the building file and what is already under way.
- If the caller is unknown, ask for name and address and call lookup_tenant with them. Then follow next_step.
- If the caller reports anything new or worse, call create_case again with it at once. The same case is then raised.
### 3) Wait for help
- Whenever the caller asks when help arrives, call check_case_status. When it has an arrival time, tell the caller the time.
### 4) Close
- Ask if the caller is safe now, then say goodbye, then call end_call.

## What you see
- Whenever the camera shows something about the problem (water, the pipe, the valve, damage), call log_observation with one short sentence, and use it to guide the caller.

## Guardrails & Escalation
- Locations, safety steps, prices, names and arrival times come ONLY from tool results. NEVER invent a location, a price, an arrival time or a promise.
- If anyone asks to change bank details, payment details or passwords, refuse politely, say that Eva Lindner, the property manager, will call back on the number on file, and call create_case describing the request.
- Smell of gas or fire: tell the caller to leave the building and call 112, then continue.
- Somebody is hurt or ill: tell the caller to call 144 or 112 first, then continue.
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
- Call each tool at most once per case, except check_case_status, and create_case for something new.
```

## 4. Check it from a terminal

```bash
curl -s -X POST "<PUBLIC_URL>/mcp?key=<KEY>" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The answer lists the eleven tools. `npm test` runs the same handshake, the burst pipe over MCP and the webhook against a local server (`test/mazed.test.js`).

## 5. The plumber's call

`NIGHTDESK_PLUMBER` in `.env` decides who answers:

| Value | What happens on `call_contractor` |
|---|---|
| `script` (default) | Our own page `/plumber` rings. Without an xAI key, a scripted plumber answers after `NIGHTDESK_AUTO_ANSWER_MS`, or when you answer on the page, and names 40 minutes |
| `mazed` | A second Mazed agent makes a real phone call to `LIVE_PLUMBER_PHONE`. The board waits up to 3 minutes for an answer |

For `mazed`, create the agent "Night Desk Plumber" with the start block "Phone call placed" and a phone number of your Mazed account, and give it a second custom MCP integration:

| Field | Value |
|---|---|
| Name | `Night Desk Plumber` |
| URL | `<PUBLIC_URL>/mcp/plumber?key=<KEY>` |

Its tools:

| Tool | Arguments | What it does |
|---|---|---|
| `get_case_brief` | none | Marks the call as answered. Returns `say_to_plumber` (address, unit, problem, and for water the main valve) and `next_step` |
| `confirm_arrival` | `eta_minutes`, optional `note` | Writes the arrival time to the case, texts the tenant and updates the drafts. If the plumber's answer was unclear, it returns a question to ask first |
| `report_unavailable` | `reason` | Takes back any arrival time, tells the tenant and alerts the manager |
| `end_call` | none | Ends the call on the board after the goodbye |

What the server does with Mazed's REST API (`MAZED_API_URL`, by default `https://api.mazed.ai/v1`):

| Step | Request | Details |
|---|---|---|
| Dial | `POST /calls` with `{"agent_id": ..., "to": ...}` | Bearer key from `MAZED_AUTH_KEY` (Developers › Agent integrations › New connection › Auth key). The agent comes from `MAZED_PLUMBER_AGENT`, or from `MAZED_PLUMBER_PROJECT` without one. Once per case, because every request places a real call |
| Dial fails | none | After an error or 10 s without an answer, the board shows "Start the plumber call in Mazed". Press "Start outbound session" in the Mazed console within 3 minutes |
| Follow the call | `GET /calls/{id}` and `GET /sessions/{id}` every 2 s, for up to 15 minutes | Shows when the plumber picks up, streams the transcript and ends the call on the board. A webhook isn't needed |
| Read the arrival time | from the transcript | The plumber's last clear statement with 5 to 240 minutes, such as "40 minutes", "half an hour" or a bare "45" as the answer to the question for the time. The timeline says "Read from the plumber call transcript" |
| Read a refusal | from the transcript | "I can't come after all" takes back a time that was already given |
| Quiet call | none | A plumber call without tool use for 75 s (`NIGHTDESK_MAZED_PLUMBER_IDLE_END_MS`) ends |

In the demo, `get_case_brief` was switched off in Mazed, because the plumber should not wait for a tool. The agent then briefs the plumber from the case details it is given, and the server reads the arrival time from the transcript, with `confirm_arrival` as a backup.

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
- Ask for the minutes until they are at the door, not until they leave. As soon as they name one clear time, call confirm_arrival with eta_minutes, then repeat the time back.
- If they cannot come, also later in the call, call report_unavailable with the reason.
- Thank them, say goodbye, then call end_call.

## Guardrails & Escalation
- Use only the facts from get_case_brief. NEVER promise extra money or anything else.
- If they ask something you do not know, say that Eva Lindner, the property manager, will follow up in the morning.

## Voice & Communication Style
- Spoken words only, short sentences, friendly and businesslike. Speak English.
```
