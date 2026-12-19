# Night Desk state

> A working file of the hackathon day, 18 December 2026, kept as it was. The running log of the day, last updated at 14:48. Its "Open" list was finished or dropped by the submission at 18:15.

Last updated: 2026-12-18 by Grok (server hardening)

## Now
- Built today from 12:04 at the Grok Build Hackathon Vienna.
- Working end to end: a caller reaches the Night Desk agent in a Mazed video room, the agent uses the backend's MCP tools to identify the tenant, open the case and plan the actions, and the dashboard shows every step live with its reason. Owner email and insurance report wait for one-click approval.
- Voice and reasoning: Percept 1 on Mazed takes the tenant call and can see the caller's camera, Grok 4.5 is the reasoning model on Mazed, Grok Voice 3.0 on Mazed places the call to the plumber.
- `call_contractor` places that plumber call with one `POST /v1/calls` (`agent_id` and `to` in E.164). A failure shows "Start the plumber call in Mazed" and does not dial again.
- A real dial goes only to `LIVE_PLUMBER_PHONE`. Other contractors are refused. At most one dial every 3 minutes, and 6 per server start (`NIGHTDESK_DIAL_MIN_GAP_MS`, `NIGHTDESK_DIAL_MAX`). A bad value keeps those defaults. The plumber brief names the tenant and leaves out the phone number.
- Public board at https://nightdesk.taschler.net, read-only without the access key. Public readers see each phone number as its first part and the last two digits. The presenting laptop and a reader with the key see the full number.
- A page from another site cannot use the laptop exemption. The voice stand-in and every change need this machine or the access key. The live board takes at most 200 viewers at once. A bad cap keeps 200.

## Open
- Agent classification on the call, checked against the company rules.
- The plumber call through Mazed, proven with one real call.
- Judge mode: every new call starts on a clean board.
- Demo video and submission by 18:00.

## Decisions
- 12:04 Every commit carries the line "Co-authored-by: Grok Build".
- 12:35 The backend starts the plumber call through Mazed. The Mazed console button is the fallback.
- 12:40 The board is public and read-only. Every change needs the access key.
- 13:00 Percept 1 takes the tenant call because it sees the camera and chains the tools reliably. Grok Voice 3.0 keeps the plumber call.
- 13:40 The plumber call is one POST to Mazed's REST API, not a second POST and not a call with an empty agent id. The auth key is stripped from any error Mazed sends back, because the board is public. A redirect is refused so a 307 cannot place a second call.
- 14:05 Real calls dial only the team's plumber phone, because the other numbers in the demo data are invented. The cap is per server start so Reset cannot be used to place more calls. An unreadable limit keeps the default instead of removing the cap.
- 14:32 Phone numbers on the public board are masked to the prefix and the last two digits, because the board is on the open internet. The presenting laptop and the access key still see the full number. Timeline titles do not contain a phone number.
- 14:48 A page from another site cannot reset, dial or open the voice stand-in from the laptop, because a browser on another site can still reach localhost. IPv6 localhost counts as this machine, same as the existing loopback check. A blank, zero or unreadable viewer cap keeps 200 so the live board stays up. A viewer whose stream breaks is dropped, so it cannot fill the cap or crash the process.

## Done
- 12:14 Server, live event stream and dashboard.
- 12:20 Case logic: caller lookup, building rules, plan, texts, drafts, approvals.
- 12:23 MCP endpoint and webhook for Mazed.
- 12:41 Access key for every change, public read-only board.
- 12:43 Main tenant renamed to Nikolas Taschler, plumber contact Matthias Stadlinger.
- 13:40 Plumber dial over Mazed's REST API, commit 7802c33. Checked with `npm test` (49 passed after the rebase onto the 3-minute idle end), including one POST per case, a 422, a missing agent, a key echoed in an error, and an unreachable Mazed. No real Mazed call was placed.
- 14:11 Dial only the team plumber phone, with a dial limit, commit c4831e2. Checked with `npm test` (62 passed). A locksmith number is not dialed, a second plumber case inside 3 minutes is refused, a failed attempt counts, and a bad limit keeps the default of 6 calls and 3 minutes. No real Mazed call was placed.
- 14:32 Masked phone numbers for public readers, commit 1d29bf6. Checked with `npm test` (77 passed after the rebase onto the edge-case commits). A remote reader without the key gets the masked state and event stream. Localhost and the key get the full number. Timestamps, policy WH-2291-0042 and amounts stay as they are. No code change was needed after review.
- 14:48 Server hardening, commit 94b2dfb. Checked with `npm test` (80 passed). A foreign origin cannot reset or open the voice stand-in. The key still can. The third viewer gets 503 and a closed stream frees the place. A bad viewer cap stays 200. No real Mazed call was placed.
