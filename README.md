# Night Desk

**An after-hours emergency agent for property managers.** A tenant video-calls at night, the agent sees the damage on camera, phones the plumber on a real phone line and leaves the manager two drafts to approve in the morning. Built by Taschler Labs at the Grok Build Hackathon Vienna on 18 December 2026.

![Burst pipe at 02:40. Nobody answers. Night Desk takes the call, books the plumber and drafts the reports. The manager only approves.](docs/img/title.png)

**Watch the 2-minute pitch:** https://youtu.be/UwlgZt0Dv2Q · Live board, read-only: https://nightdesk.taschler.net

**02:40 at night, a pipe bursts.** The property manager's office is closed. The tenant opens a video call, and Night Desk takes it from there. It sees the water on camera, talks him to the main valve named in the building file, calls the plumber, texts the tenant the arrival time, warns the neighbor below and drafts the owner email and the insurance report. In the morning the manager approves both with one click.

**What runs live**

- **Mazed video call with Percept 1.** The agent sees the caller's camera and logs what it sees on the board as "Seen on camera".
- **Grok 4.5** is the reasoning model of both agents and runs the conversation.
- **Grok Voice 3.0** phones the plumber on a real phone line through Mazed, and the arrival time he gives is written back into the case.
- **MCP tools** connect both agents to our Node backend, which opens the case, calls the contractor, notifies and drafts.
- **Company rules** decide: office hours, what counts as an emergency, safety steps only from the building file, the owner's cost limit and refused fraud.
- **Live board** with the timeline, the transcript, the case card and every action with its time and reason.
- **Approvals.** Nothing reaches the owner or the insurer without the manager's click.

Texts and emails appear on the board and are not sent. The company, buildings, policies and phone numbers in the demo data are invented.

**Run it** with Node 22 or newer, no key needed:

```bash
npm install
npm test            # 117 tests, about 2 minutes
npm run mock        # the whole story in the terminal
npm run start:mock  # dashboard on http://localhost:3000, click "Run scripted call"
```

## The 90-second story

Every hour counts. In Germany, one burst-pipe claim on a residential building cost over 4,600 euros on average in 2025, and leaks in pipes hidden in floors stay undetected longer ([GDV, the German insurers' association](https://www.gdv.de/gdv/medien/medieninformationen/leitungswasserschaeden-weniger-faelle-aber-hoehere-kosten-219842)).

02:40 at night. The office of Danube View Property Management is closed. Nikolas Taschler in Apt 7, Margaretenstrasse 42, calls because a pipe burst in his kitchen and water is dripping into the apartment below.

1. Night Desk answers in a Mazed video room with "Night Desk for Danube View Property Management. How can I help?", takes his name and opens a case: water damage, emergency, policy WH-2291-0042, deductible EUR 300.
2. He turns his camera on. The agent sees the leak, says what it sees and logs it on the board as "Seen on camera".
3. It talks him to the main water valve, "basement, door B, red wheel left of the meters", read from the building file.
4. It phones Matthias Stadlinger of Wagner Plumbing, briefs him and writes his arrival time back into the case.
5. Nikolas gets the arrival time by text, and the neighbor below gets a warning.
6. The owner email and the insurance report are drafted with policy, deductible and arrival time filled in. They wait for the manager, who approves both with one click in the morning, and the board ends on the manager's morning briefing.

The dashboard shows all of it live, with the time and the reason for every step.

![Night Desk dashboard during the call: the case card is filled and the plumber's phone is ringing](docs/img/dashboard-live.png)

![Night Desk dashboard: the plumber confirmed, Wagner Plumbing arrives at 19:20, and the arrival time is texted to the tenant](docs/img/dashboard-arrival.png)

![Both drafts approved with one click, case closed](docs/img/dashboard-closed.png)

The screenshots come from the scripted run, whose clock is set to Friday 18:40. The case card says "Classified by the company rules", as it does on a live Mazed call without an xAI key.

## Who does what on the call

| Model | Role |
|---|---|
| **Percept 1**, Mazed's own model | Carries the tenant's video call. It sees the caller's camera and talks with him |
| **Grok 4.5** | The reasoning model of both Mazed agents. It runs the conversation. Our server opens the case from the call itself, classifies it under the company rules and runs the plan |
| **Grok Voice 3.0** | Carries the plumber call, a real phone call placed through Mazed |

Mazed runs both conversations: the video room, the phone call, turn-taking and interruptions. Its agents reach our backend as a custom MCP server, and our server also watches the live Mazed session and reads its transcript. Agent instructions and the exact Mazed setup are in [docs/mazed-connection.md](docs/mazed-connection.md).

A second path is built in for a direct xAI connection. With `XAI_API_KEY` set, `classify.js` triages each case with a Grok text model and a strict JSON schema, and `src/realtime/session.js` relays our own browser phone pages to the Grok Voice realtime API.

## Live and simulated

| Part | In the demo |
|---|---|
| Tenant call | Live. Mazed video room, Percept 1 sees and talks |
| Tool calls | Live. The Mazed agent calls our MCP tools over HTTPS |
| Case and plan | Live. The server opens the case from the live call transcript, the company rules classify it from what the caller said and the building file, and the plan follows. An agent classification, if one comes, is checked against them |
| Case state and dashboard | Live. In-memory store, pushed to the board by server-sent events |
| Plumber call | A real phone call through Mazed when the Mazed key is set. Without it, the board asks for the Mazed console button, and offline our `/plumber` page with a scripted plumber stands in |
| Texts and emails | Simulated. They appear on the board, nothing is sent |
| "Run scripted call" button | Simulated. Replays the same story as text, with no voice and no key |

## What the agent does on its own

A Mazed agent spends about 20 seconds per tool step, so the agent never has to wait for one. Night Desk opens the case from the call itself: the server reads the live Mazed transcript, and as soon as the caller has said what happened, it opens the case and starts the whole plan at once. The agent can also open it with `open_case_now` or `create_case`. The other tools are for the steps still listed in `next_actions` and for questions during the call.

| Tool | What happens |
|---|---|
| `lookup_tenant` | Finds the caller by name and address, only if `create_case` can't identify him |
| `open_case_now` | Opens the case from what the caller has said so far, with no arguments, if the server has not opened it already |
| `create_case` | Identifies the caller, classifies the case under the company rules (an optional classification from the agent is checked against them), opens the case and starts the plumber call, the neighbor warning and the drafts. Returns what to say to the caller, the safety steps and the steps still open |
| `log_observation` | Writes what the agent sees on the caller's camera to the board as "Seen on camera" |
| `call_contractor` | Phones the right trade (plumber, electrician, locksmith), only if the plan still lists it |
| `notify_tenant` | Texts the caller the arrival time, a cost warning or the ticket date |
| `notify_neighbor` | Warns the tenant below by text |
| `draft_owner_email` | Drafts the owner update, held for Approve |
| `draft_insurance_report` | Drafts the damage report, held for Approve |
| `check_case_status` | Tells the agent the arrival time once the plumber has confirmed it. Every tool result can also carry `news_for_caller`, such as the confirmed arrival time, which the agent says right away |
| `end_call` | Ends the call after the goodbye and runs any step still open. A call with an open case ends the same way after 3 minutes without a tool call, a call without a case after 10 minutes, and never while its plumber call is still running |

If the agent skips a planned step, the autopilot runs it 30 seconds after the case opened or when the call ends. Every step is logged with its time and reason.

## Guardrails

- **Safety steps come only from the building file.** Safety codes come from a fixed list, and the backend turns them into text with the valve location from `demo-data.json`. The agent never reads out a location, a price or an arrival time that is not in the building file or a tool result.
- **Nothing reaches the owner or the insurer without one click.** Both drafts stay in "waiting for approval" until the manager clicks Approve on the dashboard.
- **The company rules win.** Where a rule matches what the caller said, its classification stands. If the agent said something else, the case gets a "Manager review" badge and the timeline says "Rules overruled the agent". Where no rule matches, the agent decides within the fixed lists: only seven categories can be emergencies, gas and fire always are, and a fraud attempt never gets a contractor.
- **Danger to people reaches the manager at once.** Gas, fire, a person stuck in the elevator or a break-in alerts the manager right away, not only in the morning summary.
- **Owner limits are respected.** Costs above the owner's limit in the building file go to the owner as a draft, never as a decision.
- **Office hours decide.** Outside Mon to Fri 08:00 to 16:00, water damage, gas, fire, a person stuck in the elevator, heating below 15 C, break-ins and lockouts are handled now. Everything else becomes a ticket for the next working day, and the tenant hears the date.
- **Fraud is refused.** A caller who asks to change bank details gets no contractor, the case is flagged, and the manager calls back on the number on file.
- **The board is public, changes are not.** Anyone with the link can watch the dashboard, with phone numbers masked. Every call, approval and reset needs the access key, except on the presenting laptop itself, and a page from another site can't use that exemption. The live board takes at most 200 viewers at once.
- **Real calls are rationed.** Only the team's own plumber phone is ever dialed, at most once every 3 minutes and 6 times per server run.
- **The demo sends nothing real.** Texts and emails appear on the dashboard instead of going out. An approved draft is marked approved, not sent.

## Architecture

```
 Tenant                                    Plumber
 Mazed video room "night-desk"             real phone call from a Mazed number
        |                                            |
 Mazed agent                               second Mazed agent
 Percept 1, reasoning Grok 4.5             Grok Voice 3.0
        |  MCP, streamable HTTP                      |  MCP
        v                                            v
 +------------------------------------------------------------------+
 | Night Desk backend (Node 22, plain http + ws)                    |
 |   /mcp            tenant tools          src/mcp.js               |
 |   /mcp/plumber    get_case_brief, confirm_arrival,               |
 |                   report_unavailable, end_call                   |
 |   /api/mazed/webhook   call finished    src/mazed-webhook.js     |
 |   orchestrator.js  cases, plan, tools, approvals, autopilot      |
 |   rules.js         office hours, emergencies, safety steps, plan |
 |   classify.js      Grok triage with a JSON schema, rules fallback|
 |   messages.js      every text, email and report                  |
 |   store.js         in memory, JSON snapshot                      |
 +------------------------------------------------------------------+
        |  server-sent events  /api/events
        v
 Dashboard (public/index.html): timeline, transcript, case card, actions, Approve
```

With `NIGHTDESK_PLUMBER=mazed` and a Mazed key, `call_contractor` places the plumber call through Mazed's REST API (`POST /v1/calls`), and the plumber agent briefs the plumber from the case details it is given. The backend reads the arrival time from the live plumber call transcript, with `confirm_arrival` over `/mcp/plumber` as a backup. Without it, `call_contractor` rings our own plumber page `/plumber`, and a scripted plumber answers if nobody picks up.

## Run it locally

Node 22 or newer. No key and no credit needed.

```bash
npm install
npm run mock
```

`npm run mock` plays the whole burst-pipe story in the terminal and prints every text, email and report. To watch it on the dashboard:

```bash
npm run start:mock
```

Open http://localhost:3000 and click "Run scripted call".

For the live setup, copy `.env.example` to `.env`, set `NIGHTDESK_KEY` and expose port 3000 over HTTPS, then follow [docs/mazed-connection.md](docs/mazed-connection.md).

## Tests

`npm test` runs 117 tests in about 2 minutes, against a local server and stand-ins, with no key. They cover the MCP protocol and its key check, the Mazed webhook, the plumber dialer and its limits, office hours in Vienna time, and model output that is forced back into the company rules. A case closes in any order. The lockout cost warning, the refused scam call, the next-day ticket, the masked phone numbers and the server hardening each have their own tests.

## What we built today

Night Desk was built at the Grok Build Hackathon Vienna on 18 December 2026, from the first commit at 12:04. The plan, the agent prompts and the invented demo data were prepared before 12:00. The code was written today, one small step at a time, each tested and committed on its own, so the history shows the day step by step.

The repository is set up for Grok Build: `AGENTS.md` holds the rules, `PLAYBOOK.md` the plan and prompts, and `TASKS.md` the board. Grok Build reviewed, tested and committed four steps, each with the full test suite:

- `7802c33`, the plumber dialer: it added a guard against dialing without an agent or a valid number, a filter that keeps the API key out of errors on the board, and two tests.
- `9074106`, the dial limits: it made a bad, negative or unreadable limit keep the safe default instead of turning the limit off.
- `1d29bf6`, masked phone numbers on the public board: committed as written.
- `94b2dfb`, server hardening: it added IPv6 localhost as this machine, a safe fallback for a bad viewer cap, and error handling so a dropped live stream can't crash the server.

## Team

Taschler Labs builds AI agents that run whole parts of a business.

- **Nikolas Taschler**, Taschler Labs, built Night Desk and presents it.
- **Matthias Stadlinger** tested the calls and plays the plumber.

The tenant and the plumber are played by the team under their own names. All other people, companies, phone numbers and policies in the demo data are invented.
