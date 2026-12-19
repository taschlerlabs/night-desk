# Night Desk: emergency call agent for property managers

> A working file of the hackathon day, 18 December 2026, kept as it was. The rules the coding agents followed on the day. The current ones are in [AGENTS.md](../../AGENTS.md).

Instructions for the coding agent (Grok Build reads this file). Written before the event as prepared notes and prompts. It contains no code. Everything in this repository is built on 18 Dec 2026 from 12:00.

## Goal

A tenant calls the property manager outside office hours. A voice agent on Mazed takes the call in a Mazed video room (Percept 1, which sees the caller's camera, with Grok 4.5 as the reasoning model), and a second Mazed agent on Grok Voice 3.0 phones the contractor. Both reach our backend's tools over MCP. The exact steps, events and prompts are in `PLAYBOOK.md`, which wins where this file differs. Our backend gets the case, decides what to do with Grok, does it, and shows everything live on one dashboard. The demo runs on stage in 90 seconds, so reliability beats features.

## The one path that must work (build this first, nothing else until it runs end to end)

1. The voice session (the Mazed agent over MCP, or Grok Voice through our relay from a browser phone page) calls our backend's tools with the caller's phone number and what the caller said.
2. Backend looks up tenant, unit and building in `demo-data.json`.
3. The company rules classify the case from the building file, and with an xAI key Grok (`XAI_TEXT_MODEL` through the xAI API) classifies it and returns structured JSON: category, urgency, emergency yes or no, safety steps for the caller, contractor to call, messages to draft.
4. Backend stores the case and pushes every step to the dashboard live (server-sent events or WebSocket).
5. Dashboard shows: a live timeline, the transcript, the case card (building, unit, insurance policy, deductible, main valve location), and the action list with states (planned, running, done, waiting for approval).

## Then, in this order

1. Outbound call to the contractor: a second Mazed agent on Grok Voice 3.0 places a real phone call and briefs the plumber (offline fallback: our browser plumber page). The callee says an arrival time, the agent writes it back to the case.
2. Text to the tenant with the arrival time, warning text to the tenant below.
3. Drafts for the owner email and the insurance damage report, each with an "Approve" button. Nothing goes to an owner or insurer without that click.
4. A "Reset demo" button that clears all cases.
5. Only if all of the above runs: the scam scenario (caller asks for new bank details, agent refuses and flags it).

## Rules for the agent's decisions

- Emergencies outside office hours (water, gas, heating failure below 15 C, break-in, locked out) are handled now. Everything else becomes a ticket for the next working day and the tenant is told when.
- Safety steps come only from the building file (valve locations, contacts). The agent never invents a location, a price or a promise.
- Costs above the owner's limit in the building file go to the owner as a draft, not as a decision.
- Every action is logged with time and reason so the dashboard can show why.

## Stack and style

- Keep it small: one backend service, one dashboard page, one config file for keys. No database, an in-memory store with a JSON snapshot is enough.
- Keys come from environment variables (XAI_API_KEY, a Mazed key if used), never in the code or the repo.
- Everything a judge can see or hear is in US English: the dashboard, the phone pages, the agent's speech, every text, draft and report. Company Danube View Property Management, plumber Wagner Plumbing, insurer Vienna Home Insurance, units "Apt 7".
- The dashboard is readable from the back of a room: large type, a calm light theme by default (warm paper background, one ink blue, orange only for what needs attention, green only for what is done), a dark theme on the T key for LED walls or a dimmed room, serif headings, the newest step animates in. No generic AI look: no gradients, glass or emoji.
- Commit after every working step with a short message, so the history shows the day's work.
- After each step, run one real test call or a scripted request with the main scenario and fix what breaks before moving on.

## Demo data

`demo-data.json` holds the invented company, two buildings, three tenants, four contractors and the scenarios. The main scenario is "Burst pipe, Friday 18:40, office closed" with tenant Nikolas Taschler, Margaretenstrasse 42, Apt 7. LIVE_TENANT_PHONE and LIVE_PLUMBER_PHONE are filled in on the day with the team's phones.

## Team protocol (two laptops, several agents)

Two people work in this repository at the same time, each with his own agents. `TASKS.md` is the shared board, and GitHub is the only channel between the laptops.
- Before every step: `git pull --rebase`, read `TASKS.md`, take only an open step of your owner, set it to "claimed by <owner> <time>", commit and push that line at once, so the other laptop sees it.
- Work only in the files of your step. If you need a change in a file another step owns, write it into `TASKS.md` as a note for its owner instead of editing it.
- After every step: run the test or the scripted request, set the step to done with the commit, `git pull --rebase`, then push. If the push is rejected, pull with rebase again, fix conflicts in your own files only, push.
- Pull at least every 30 minutes and before every checkpoint, so nobody builds on an old state.
- Nobody waits on anybody: a step still open 30 minutes after its time in `PLAYBOOK.md` may be claimed by either side, with a note in `TASKS.md`.
