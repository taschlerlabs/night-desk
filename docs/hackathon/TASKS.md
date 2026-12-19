# Tasks

> A working file of the hackathon day, 18 December 2026, kept as it was. The shared board of the day, as it stood when the build ended. Nothing here is open any more.

Mode: agent-commits

The shared board for both laptops and every agent on them. Rules in `AGENTS.md`, "Team protocol". Steps and prompts in `PLAYBOOK.md` section 8.

| Step | From | What | Owner | Status | Commit |
|---|---|---|---|---|---|
| P1 | 12:00 | Skeleton and live dashboard | Nikolas | done | bccc798 |
| P2 | 12:45 | Grok triage and drafts | Nikolas | done (building rules, Grok when a key is set) | 2235505 |
| P3 | 13:00 | Voice relay and tenant phone page | Nikolas | done (phone page serves `/phone` and `/plumber`) | 96ce40f |
| M1 | 12:00 | Plumber phone page `/plumber` | Matthias | dropped 12:20: the plumber call runs as a real Mazed phone call, the scripted `/plumber` page stays as fallback | |
| M2 | 13:30 | Dashboard visual finish against the template look, only `public/style.css` | design chat | taken over by the design chat 12:30. Note from core: new markup uses existing classes only (`.badge` for the orange plumber hint, `.line.system-note` for the Mazed room line) | |
| C1 | 13:30 | Checkpoint 13:30: P1 to P3 pass, tunnel up | both | open | |
| P4 | 13:45 | Tools in the call | Nikolas | done | 96ce40f |
| P5 | 14:30 | Orchestrator and texts | Nikolas | done with P2 | 2235505 |
| C2 | 15:00 | Checkpoint 15:00: must-work path three times in a row, tag `must-work` | both | open | |
| N1 | 12:20 | Mazed connection: `/mcp` endpoint and `/api/mazed/webhook`, `docs/mazed-connection.md` | Nikolas | done | 384d570 |
| N2 | 12:30 | Mazed plumber leg: `/mcp/plumber`, dialing through Mazed's MCP server, tool steps on the board | Nikolas | done | d73619c |
| N3 | 13:30 | Plumber dial over the Mazed REST API | Nikolas | done | 7802c33 |
| N4 | 14:00 | Dial only the team plumber phone, with a dial limit | Nikolas | done | c4831e2 |
| N5 | 14:20 | Masked phone numbers for public readers | Nikolas | done | 1d29bf6 |
| server hardening | 14:30 | Laptop origin check, voice stand-in auth, live viewer cap | Nikolas | done | 94b2dfb |
| P6 | 15:00 | Outbound plumber call, wired to Matthias's `/plumber` page | Nikolas | done (scripted plumber without an xAI key) | 96ce40f |
| P7 | 16:00 | Demo polish: reset button, empty states, error messages on the dashboard | Matthias | open | |
| T | 12:30 | Test call from Matthias's phone every 30 minutes, timekeeper | Matthias (phone) | open | |
| C3 | 16:30 | Checkpoint 16:30: feature freeze, backup video | both | open | |
| P8 | 16:45 | Extras, only if everything above passes | both | open | |

From: the earliest time an agent may start the step (PLAYBOOK.md section 8). Status: open, claimed by <owner> <time>, done. Owner "Matthias (phone)" and "both" are steps for people, no agent takes them.

Mode (first line, set by Nikolas, read by the work loop before every step): `agent-commits`, the coding agent writes, tests, commits and pushes each step. `grok-only`, Grok Build writes and commits everything. `agent-review`, the coding agent writes a step and Grok Build reviews, fixes and commits it.
