# The hackathon day

Night Desk was built at the Grok Build Hackathon Vienna on 18 December 2026. The first commit landed at 12:04 and the last one at 18:14, a minute before the deadline. Together, the 106 commits of that afternoon show step by step how it was built. The plan, the agent prompts and the invented demo data were prepared the night before, the code was written on the day.

These are the working files of the day, kept as they were. They show the plan and the state of that afternoon, and parts were built differently in the end. For Night Desk as it is now, read the [README](../../README.md) and [How it works](../how-it-works.md).

| File | What it was for |
|---|---|
| [PLAYBOOK.md](PLAYBOOK.md) | The plan: decision points with a time, API notes, prompts for every step, risks and fallbacks |
| [AGENTS.md](AGENTS.md) | The rules for the coding agents, and how two laptops shared one repository |
| [TASKS.md](TASKS.md) | The shared board: who took which step, and the commit that finished it |
| [STATE.md](STATE.md) | The log: every decision with its time and reason |

## How the day went

| Time | What worked |
|---|---|
| 12:14 | Server, live event stream and the first dashboard |
| 12:20 | Case logic: caller lookup, company rules, plan, texts and drafts |
| 12:23 | The MCP endpoint for Mazed |
| 13:44 | The plumber call through Mazed's REST API |
| 14:49 | Masked phone numbers, dial limits and a hardened public board |
| 16:12 | A complete live call: video call, "Seen on camera", plumber on the phone, arrival time back to the tenant |
| 16:16 | The server opens the case from the live transcript, without waiting for the agent to pick a tool |
| 18:14 | Last commit before the deadline |

## What Grok Build did

Grok Build worked from the rules, the plan and the task board in this folder. It reviewed, tested and committed the four steps below, each with the full test suite. Every commit also carries the line `Co-authored-by: Grok Build`, as the event asked. On the other commits, that line doesn't mean that Grok Build wrote them.

- `7802c33`, the plumber dialer: a guard against dialing without an agent or a valid number, a filter that keeps the API key out of errors on the board, and two tests.
- `9074106`, the dial limits: a bad, negative or unreadable limit keeps the safe default instead of turning the limit off.
- `1d29bf6`, masked phone numbers on the public board.
- `94b2dfb`, server hardening: IPv6 localhost counts as this machine, an invalid viewer limit falls back to a safe value, and a dropped live stream can't crash the server.
