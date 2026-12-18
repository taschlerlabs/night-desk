# Night Desk state

Last updated: 2026-12-18 12:25 by lead chat "Night Desk" (took over coordination)

## Now
- Build started 12:04. Core build works through P1 to P8 in `TASKS.md`, Matthias's laptop takes M1, M2 and P7.
- Voice runs in Mazed (Grok Voice 3.0, Grok 4.7 as reasoning model). No xAI API credit, so the backend also runs on building rules without a key.
- Mazed agent "Night Desk" and the video room are being set up. Percept-1 (sees and talks) is being tested against Grok Voice 3.0.
- Public HTTPS address for Mazed to reach the backend is being set up. The current URL is kept outside the repo.
- Pitch, judge answers, submission text and rehearsal sheet are being written outside the repo.
- Must-work path by 15:00 (a Mazed call opens the case live on the board, scripted fallback works), tag `must-work`.

## Open for Nikolas
- Public address: the venue Wi-Fi blocks the Cloudflare tunnel. Recommended: switch the Mac to the iPhone hotspot when asked. Fallback Tailscale Funnel needs his OK.
- Submission website: link needed, so fields and deadline can be checked.
- Grok Build visible at the checkpoints 13:30, 15:00, 16:30: recommendation in the lead chat, needs his yes.

## Open for agents
- Core build: message the Mazed setup with the `/mcp` tool list and the webhook path as soon as they exist.
- Mazed setup: recommend Percept-1 or Grok Voice 3.0 with measured results.

## Decisions
- 12:04 Path 1: the coding agent builds and commits, every commit carries exactly one "Co-authored-by: Grok Build" line (Nikolas).
- Grok Build event credit ($29.57) stays reserved for Path 2 (Nikolas).
- Mazed test calls and deploys up to EUR 10 of the EUR 50 credit (Nikolas).
- 12:25 One owner per area so no two writers touch the same files: core build owns the code and rows P1 to P8, Matthias's worker owns M1, M2 and P7, the lead owns `STATE.md`, the tunnel runs outside the repo.

## Done
- 12:04 Repository created, first commit with only the Grok Build line.
