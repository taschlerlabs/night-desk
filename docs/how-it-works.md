# How Night Desk works

Night Desk is a prototype with invented data. Don't use it for real emergencies.

This page explains what happens on a call, who decides what, and how the server protects itself. For a first look, start with the [README](../README.md).

![The board once the plumber has named a time: the arrival at 03:20 is in the case and in the tenant's text, and two drafts wait for approval](img/dashboard-arrival.png)

## Two ways to carry the voice

| Part | Mazed (the main path) | xAI directly |
|---|---|---|
| Tenant's call | A video call in a Mazed room. Percept 1 sees the camera and speaks, Grok 4.5 reasons | Our browser page `/phone`, relayed to the Grok Voice realtime API |
| Plumber's call | A real phone call by a second Mazed agent on Grok Voice 3.0 | Our browser page `/plumber`, same relay |
| Tools | Over MCP, `/mcp` and `/mcp/plumber` | As function calls in the voice session |
| Who classifies the case | The company rules, with the agent's own view checked against them | A Grok text model with a strict JSON schema, checked against the company rules |
| What you need | A Mazed account, see [mazed-connection.md](mazed-connection.md) | `XAI_API_KEY` |

Without any key, scripted calls run through the same server, the same rules and the same board.

## What happens on a call

At the hackathon, we measured about 20 seconds for every tool the voice agent used. A full case takes several tools, and a caller standing in water can't wait that long, so the server does the work:

1. The server watches the live Mazed session and reads its transcript. As soon as the caller has said what happened, it opens the case. The agent can also open it with `open_case_now` or `create_case`. It keeps listening afterwards: when a ticket about hot water is followed by "now I smell gas", the ticket becomes an emergency and the missing steps start.
2. The company rules classify the case, and the whole plan starts at once: plumber call, warning for the neighbor below, drafts for the owner and the insurer.
3. The agent gets back one short text to read out, with the safety steps from the building file and what is already under way.
4. When the agent says what it sees on camera, that sentence goes on the board as "Seen on camera".
5. The plumber names a time. The server reads it from the live transcript of that call, and the agent can also report it with `confirm_arrival`. The time goes into the case, the tenant's text and both drafts. If the answer holds two different times, or only says when the plumber leaves, the agent asks again.
6. If the tenant is still on the line, the next tool result carries the news as `news_for_caller`, and the agent reads it out.

If a planned step is still open when the call ends, the server runs it. On the xAI path, it already does so 30 seconds after the case opened. Every step is logged with its time and its reason.

## The tools

| Tool | What it does |
|---|---|
| `open_case_now` | Opens the case from what the caller has said so far. It takes no arguments |
| `create_case` | Identifies the caller, classifies the case, opens it and starts the plan. Returns what to say to the caller. A second call with something new raises the same case |
| `lookup_tenant` | Finds the caller by name and address when the caller ID is unknown |
| `log_observation` | Puts what the agent sees on camera on the board |
| `call_contractor` | Phones the right trade, only if the plan still lists it |
| `notify_tenant` | Texts the caller the arrival time, a cost warning or the date of the ticket |
| `notify_neighbor` | Warns the tenant below |
| `draft_owner_email`, `draft_insurance_report` | Prepare the two drafts and hold them for approval |
| `check_case_status` | Answers "when does help arrive?" from the case, never from the agent's memory |
| `end_call` | Ends the call after the goodbye and runs the steps that are still open |

The plumber's agent has its own four: `get_case_brief`, `confirm_arrival`, `report_unavailable` and `end_call`.

## Who decides what

Four principles hold for every case:

1. **A case is only ever raised.** The company rules read what the caller says. A later sentence, the camera or a model can make a case more serious, but never less serious. They can also add a problem, a model only one that is at least as serious as what the rules found. If the agent or Grok disagrees with the rules when the case opens, it gets a "Manager review" badge.
2. **Danger comes first.** The rules look for danger to people before anything else, so a fire gets help first, even when the caller also asks for new bank details. Those are never changed on a call. A request that comes after the case is open is flagged as well. One that comes before, together with the emergency, stays in the transcript.
3. **When in doubt, a person decides.** A report becomes a ticket only if every part of it is harmless, such as a dripping tap or a question about a bill. A report that no rule covers alerts the manager at once, and the caller hears to call 112 if anyone is in danger.
4. **A refusal wins.** If the plumber takes back a time, it disappears from the case and from drafts that still wait. The tenant gets a new text, and the manager an alert. A draft that was already approved isn't changed, so the alert points to it.

The rules in detail:

- **Emergencies** outside office hours (Monday to Friday, 08:00 to 16:00) are gas, carbon monoxide, fire, a medical emergency, a person stuck in the elevator, a break-in, a dangerous electrical fault, water damage, heating below 15 °C and a lockout. They are handled at once.
- **Danger to people** (all of these up to the electrical fault) alerts the manager right away, not only in the morning summary. Where everybody has to leave, no contractor is sent.
- **Medical emergencies:** the caller hears to phone 144 or 112, and the manager is alerted. Night Desk doesn't call an ambulance itself.
- **Safety steps** come from a fixed list, and the valve location comes from the building file. If the building is unknown, that step is left out instead of guessed.
- **Costs** above the owner's limit go to the owner as a draft, never as a decision.
- **Reports state what happened.** The insurance report and the morning briefing take the safety steps from the transcript: what the agent said and what the caller reported. A planned step never counts as done.
- **Nobody on the way** is an alert of its own: if the contractor declines, doesn't answer or gives no time, the manager hears it at once. The tenant gets a text, and the agent says it with its next answer.
- **Every case can be closed.** Approving the drafts closes a case in which every step is done. A ticket, a case that alerted the manager or a night without a contractor waits for the manager's click on "Close case".
- **Fraud**: a caller who only asks for new bank details gets a refusal and no contractor. The case is flagged, and the manager calls back on the number on file.

## How the server protects itself

- **Anyone can watch, but acting needs the key.** With `NIGHTDESK_KEY` set, the board stays public and read-only. Every call, approval and reset needs the key, except on the machine that runs the server. A page from another website can't use that exception.
- **Phone numbers are masked** for everybody without the key, on the board, in the event stream and in the API.
- **Set the key before the server is public.** Without one, everybody who reaches the server can also use it. A proxy in front has to add a header such as `X-Forwarded-For`, or its visitors look like the machine itself.
- **Real calls are limited.** Only the number in `LIVE_PLUMBER_PHONE` is ever dialed, at most once every 3 minutes and 6 times per server start. One case never dials twice, and a server started with `npm run start:mock` never dials at all.
- **A webhook without the key is never trusted on its own.** The server asks Mazed whether the session exists, belongs to one of its agents and is over before it ends a call.
- **Nothing is really sent.** Texts and emails appear on the board. An approved draft is marked as approved.

## Known limits

- The rules are keyword patterns in English, with a few in German. They can miss an unusual sentence and can raise a false alarm. That is why an unclear report goes to a person.
- The alert to the manager appears on the board only. Like the texts and emails, it isn't sent anywhere.
- A case has one contractor. A second problem, such as a lockout during a burst pipe, alerts the manager instead of calling a second firm.
- Once a case is open, a later sentence raises it only if it names an emergency, a threat or a hazard the rules know, such as "loose" or "coming down". Anything else stays in the transcript, unless the agent calls `create_case` again. The agent is told to do that for anything new.
- A second harmless request on the same call stays in the transcript and gets no step of its own.
- The board shows the newest case. An older one is still in `/api/state` and can be closed through the API.
- On Mazed, nothing can be pushed into a running call. The agent says news with its next tool result.
- Words a caller said before a case was open are lost if the server restarts at that moment.
- After a server restart, the server no longer follows a contractor call that was under way. The manager is asked to call the contractor, and the contractor's agent can still report a time.
- The arrival time is read only from clear English statements.

## The code

| File | What it does |
|---|---|
| `src/server.js`, `src/app.js` | Start, routes, access rules, static files |
| `src/orchestrator.js` | Cases: opening, raising, the plan, the tools, approving and closing |
| `src/contractor-side.js` | The arrival time, a refusal, and what everybody hears about it |
| `src/rules.js` | Office hours, emergencies, safety steps, plan, cost estimate, the demo clock |
| `src/classifier.js`, `src/classify.js`, `src/xai.js` | Classification by the agent or Grok, under the company rules |
| `src/case-facts.js` | What a case takes from the building file: contractor, neighbor, safety steps, plan |
| `src/agent-answers.js` | What the voice agent hears back |
| `src/messages.js` | Every text, email and report |
| `src/transcript.js`, `src/numbers.js` | Facts from what was said: arrival minutes or a refusal, what the agent saw, which safety steps were given |
| `src/mcp.js`, `src/tool-defs.js` | The MCP servers for both agents |
| `src/mazed-watch.js`, `src/mazed-dialer.js`, `src/mazed-webhook.js`, `src/mazed-api.js` | Live sessions, the plumber call and the end of a call on Mazed |
| `src/calls.js`, `src/realtime/session.js`, `src/prompts.js` | The phone pages and the relay to the Grok Voice API |
| `src/store.js`, `src/privacy.js` | State in memory with a JSON snapshot, the event stream, masked numbers |
| `src/mock/` | Scripted calls and a local stand-in for the voice API |
| `public/` | The board, the title slide and the phone pages, plain HTML, CSS and JavaScript |
| `demo-data.json` | The invented company, buildings, tenants and contractors |

The demo runs on a story clock that starts at 02:40. With the first approval it skips to 07:25 the next morning, and the timeline logs that step. Without `NIGHTDESK_CLOCK`, the real time counts.

There is no build step and no database. The only dependency is `ws`.

## How it came about

A first working version was prepared in the night and the morning before the SpaceX Super Intelligence Hackathon. The camera, the real phone call to the plumber and the live reading of both calls were added during the event. Grok Build reviewed four of the commits: the plumber dialer (`7802c33`), the dial limits (`9074106`), the masked phone numbers (`1d29bf6`) and the server hardening (`94b2dfb`). Every commit carries the line `Co-authored-by: Grok Build`, because a commit hook adds it. On the other commits, it doesn't mean that Grok Build wrote them.
