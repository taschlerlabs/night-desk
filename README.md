# Night Desk

**The after-hours agent for property managers.** It takes the tenant's emergency call, gets help on the way and leaves the manager two drafts to approve in the morning.

Demo video (2 minutes): [VIDEO LINK]

![Night Desk dashboard during the call: the case card is filled and the plumber's phone is ringing](docs/img/dashboard-live.png)

## The 90-second story

Friday, 18:40. The office of Danube View Property Management is closed. Nikolas Taschler in Apt 7, Margaretenstrasse 42, calls because water is coming out of the wall under his sink and dripping into the apartment below.

1. Night Desk answers in a Mazed video room, recognizes Nikolas and opens a case: water damage, emergency, policy WH-2291-0042, deductible EUR 300.
2. It talks him to the main water valve, "basement, door B, red wheel left of the meters", read from the building file.
3. It phones Matthias Stadlinger of Wagner Plumbing, briefs him and writes his arrival time back into the case.
4. Nikolas gets the arrival time by text, and the neighbor below gets a warning.
5. The owner email and the insurance report are drafted with policy, deductible and arrival time filled in. They wait for the manager.
6. In the morning the manager clicks Approve twice, and the case closes.

The dashboard shows all of it live, with the time and the reason for every step.

![The plumber confirmed: Wagner Plumbing arrives at 19:20, and the arrival time is texted to the tenant](docs/img/dashboard-arrival.png)

![Both drafts approved with one click, case closed](docs/img/dashboard-closed.png)

The screenshots come from the scripted demo run, which needs no key, so the case card says "Classified by the company rules". In a live Mazed call the voice agent classifies the case and the company rules check it, and with an xAI key Grok classifies it directly.

## What the agent does on its own

The voice agent decides which tool to call. Our backend runs the tool and enforces the company rules.

| Tool | What happens |
|---|---|
| `lookup_tenant` | Finds the caller, the unit and the building file |
| `create_case` | Classifies the case and returns the plan: category, emergency or not, safety steps, next actions, cost warning, ticket date |
| `call_contractor` | Phones the right trade (plumber, electrician, locksmith) and gets an arrival time |
| `notify_tenant` | Texts the caller the arrival time, a cost warning or the ticket date |
| `notify_neighbor` | Warns the tenant below by text |
| `draft_owner_email` | Drafts the owner update, held for Approve |
| `draft_insurance_report` | Drafts the damage report, held for Approve |
| `check_case_status` | Tells the agent the arrival time once the plumber has confirmed it |

If the agent skips a planned step, the autopilot runs it 30 seconds after the case opened or when the call ends. Every step is logged with its time and reason.

## Guardrails

- **Safety steps come only from the building file.** The model picks safety codes from a fixed list, and the backend turns them into text with the valve location from `demo-data.json`. The agent never reads out a location, a price or an arrival time that is not in a tool result.
- **Nothing reaches the owner or the insurer without one click.** Both drafts stay in "waiting for approval" until the manager clicks Approve on the dashboard.
- **Owner limits are respected.** Costs above the owner's limit in the building file go to the owner as a draft, never as a decision.
- **Office hours decide.** Outside Mon to Fri 08:00 to 16:00, water, gas, heating below 15 C, break-ins and lockouts are handled now. Everything else becomes a ticket for the next working day, and the tenant hears the date.
- **Fraud is refused.** A caller who asks to change bank details gets no contractor, the case is flagged, and the manager calls back on the number on file.
- **The board is public, changes are not.** Anyone with the link can watch the dashboard. Every call, approval and reset needs the access key, except on the presenting laptop itself.
- **The demo sends nothing real.** Texts and emails appear on the dashboard instead of going out, and approved drafts are marked as simulated.

## Architecture

```
 Tenant                                    Plumber
 Mazed video room "night-desk"             real phone call from a Mazed number
        |                                            |
 Mazed agent                               second Mazed agent
 Grok Voice 3.0, reasoning Grok 4.5        Grok Voice 3.0
        |  MCP, streamable HTTP                      |  MCP
        v                                            v
 +------------------------------------------------------------------+
 | Night Desk backend (Node 22, plain http + ws)                    |
 |   /mcp            tenant tools          src/mcp.js               |
 |   /mcp/plumber    get_case_brief, confirm_arrival,               |
 |                   report_unavailable                             |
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

With `NIGHTDESK_PLUMBER=mazed` and a Mazed key, `call_contractor` places the plumber call through Mazed's own MCP server, and the plumber agent reports back over `/mcp/plumber`. Without it, `call_contractor` rings our own plumber page `/plumber`, and a scripted plumber answers if nobody picks up.

## How Grok and Mazed are used

- **Mazed** runs both conversations: the tenant's video room, the plumber's phone call, turn-taking and interruptions. Its agents reach our backend as a custom MCP server and choose the tools themselves.
- **Grok Voice 3.0** is the live voice of both agents (voice Eve).
- **Grok 4.5** is the Mazed agent's reasoning model. It decides what to do next and fills the tool arguments.
- **Grok through the xAI API** is built in as a second path. With `XAI_API_KEY` set, `classify.js` triages each case with a Grok text model and a strict JSON schema, and `src/realtime/session.js` relays our own browser phone pages to the Grok Voice realtime API. Without a key, the building rules decide and a local stand-in carries the voice.
- [PERCEPT-1: one line here only if vision ships]

Agent instructions and the exact Mazed setup are in [docs/mazed-connection.md](docs/mazed-connection.md).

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

Open http://localhost:3000 and click "Run scripted call". `npm test` runs the test suite, including the MCP handshake and the burst pipe over MCP.

For the live setup, copy `.env.example` to `.env`, set `NIGHTDESK_KEY` and expose port 3000 over HTTPS, then follow [docs/mazed-connection.md](docs/mazed-connection.md).

## What we built today

Night Desk was built at the Grok Build Hackathon Vienna on 18 December 2026, from the first commit at 12:04 to 18:00, by two people on two laptops. The plan, the agent prompts and the invented demo data were prepared before 12:00. The code was written today.

The repository is set up for coding agents, Grok Build included. `AGENTS.md` holds the rules, `PLAYBOOK.md` the plan and prompts, and `TASKS.md` the shared board both laptops worked through in parallel. Every step was small, had one owner and its own files, and was tested and committed on its own, so the history shows the day step by step.

## Team

Taschler Labs builds AI agents that run whole parts of a business.

- **Nikolas Taschler**, Taschler Labs
- **Matthias Stadlinger**

All companies, people, phone numbers and policies in the demo data are invented.
