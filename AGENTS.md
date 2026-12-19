# Night Desk: instructions for coding agents

Night Desk is an after-hours emergency agent for property managers. It was built at the Grok Build Hackathon Vienna on 18 December 2026 and is finished: there is no open work list. Change it only to fix a defect or to keep it running. The rules and plans of the day are in `docs/hackathon/` for the record and no longer apply.

## Read first

- `README.md`: what it is, what is real and what is simulated.
- `docs/how-it-works.md`: what happens on a call, who decides what, and a table of the files.
- `docs/mazed-connection.md`: the voice agents on Mazed.

## Run and check

- Node 22 or newer. `npm ci`, then `npm test` (about a minute, no key), `npm run mock` (the story in the terminal) and `npm run start:mock` (the board on http://localhost:3000).
- Every change ends with a green `npm test`. A fixed defect gets a test that failed before.
- Tests never call xAI or Mazed. They run against local stand-ins, and so should you.

## Rules the code has to keep

- The company rules win over any model. A model only chooses from the fixed lists in `src/rules.js`.
- Safety steps, locations, prices and arrival times come from the building file, a tool result or the call itself, never from a model's imagination.
- Nothing reaches the owner or the insurer without the manager's click, and texts and emails stay simulated.
- A real phone call goes only to `LIVE_PLUMBER_PHONE`, within the dial limits. Never loosen this in passing.
- The public board stays read-only, with phone numbers masked.
- Every action is logged with its time and reason.

## Style

- Plain JavaScript modules, no build step, no database, no new dependency without a clear gain.
- Everything people see or hear is US English with the 24-hour clock and euros.
- The board has one ink blue, orange only for what needs a click, green only for what is done. No gradients, no glass, no emoji.
- The website at nightdesk.taschler.net uses the files in `public/`. Don't rename or move them.
- Keys live in `.env`, which is never committed. Demo people, companies and phone numbers are invented, and new ones have to be too.
- Commits have a short imperative English subject.
