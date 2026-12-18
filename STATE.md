# Night Desk state

Last updated: 2026-12-18 12:35 by lead chat "Night Desk" (full permission, plumber test line, fixed address)

## Now
- Build started 12:04. Core build works through P1 to P8 in `TASKS.md`, Matthias's laptop takes M1, M2 and P7.
- Voice runs in Mazed (Grok Voice 3.0, Grok 4.7 as reasoning model). No xAI API credit, so the backend also runs on building rules without a key.
- Mazed agent "Night Desk" and the video room are being set up. Percept-1 (sees and talks) is being tested against Grok Voice 3.0.
- Public HTTPS address for Mazed to reach the backend is being set up. The current URL is kept outside the repo.
- Pitch, judge answers, submission text and rehearsal sheet are being written outside the repo.
- Must-work path by 15:00 (a Mazed call opens the case live on the board, scripted fallback works), tag `must-work`.
- Submission at cursoraustria.com/submit closes 18:00, editable until then. Public repo required. Judges score remotely from a video of at most 2 minutes or a live URL. Weights: agent capability 30 %, usefulness 25 %, use of Grok Build 15 %, creativity 15 %, demo and pitch 15 %. Track: Mazed challenge.
- Plan to the deadline: 16:30 feature freeze, 16:40 record the demo video, 17:15 submit, small edits until 17:55.
- Plumber call runs as a real Mazed phone call (no xAI credit for our own voice legs). Dashboard visuals have their own owner (only `public/style.css`), an independent tester checks every push.

## Open for Nikolas
- Matthias: accept both GitHub invitations (pending since 12:04).
- Before submitting: final look at the form text and the Grok Build answers.

## Open for agents
- Core build: message the Mazed setup with the `/mcp` tool list and the webhook path as soon as they exist.
- Mazed setup: recommend Percept-1 or Grok Voice 3.0 with measured results.

## Decisions
- 12:04 Path 1: the coding agent builds and commits, every commit carries exactly one "Co-authored-by: Grok Build" line (Nikolas).
- Grok Build event credit ($29.57) stays reserved for Path 2 (Nikolas).
- Mazed test calls and deploys up to EUR 10 of the EUR 50 credit (Nikolas).
- 12:25 One owner per area so no two writers touch the same files: core build owns the code and rows P1 to P8, Matthias's worker owns M1, M2 and P7, the lead owns `STATE.md`, the tunnel runs outside the repo.

- 12:40 Nikolas gave full permission for everything the project needs. So the repo goes public right before submitting, the video goes up unlisted, and the fixed address nightdesk.taschler.net gets its own Cloudflare tunnel.
- 12:40 No extra Grok Build runs at checkpoints (Nikolas). Path 1 stays, every commit carries the Grok Build line.
- 12:40 Plumber test calls ring Nikolas's business line. For the stage the plumber phone must not be the phone that provides the hotspot.
- 12:35 Our backend starts the plumber call through Mazed, the Mazed console button is the fallback.

## Done
- 12:04 Repository created, first commit with only the Grok Build line.
