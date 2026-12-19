# Night Desk

**An AI agent that answers the emergency line for property managers when the office is closed.** At 02:40 a pipe bursts. Night Desk takes the tenant's video call, sees the leak and phones the plumber. By morning, the email to the owner and the damage report for the insurer are written, and the manager only has to approve them.

[![Burst pipe at 02:40. Nobody answers. Night Desk takes the call, books the plumber and drafts the reports. The manager only approves.](docs/img/title.png)](https://nightdesk.taschler.net/video)

**[Watch the video](https://nightdesk.taschler.net/video)** · **[Try the demo](https://nightdesk.taschler.net/demo)** · **[Website](https://nightdesk.taschler.net)**

Presented by Taschler Labs at the Grok Build Hackathon Vienna on 18 December 2026, where it won the prize for the best voice or video agent. It is a prototype with invented data, not a service for real emergencies.

## What makes it different

- **It sees the damage.** The tenant points the camera at the leak, and what the agent sees goes into the case.
- **It gets help on the way.** A second agent phones the plumber and gets an arrival time. The tenant hears it by text, and it goes into the email to the owner and the damage report.
- **The company's rules come first.** They say what counts as an emergency and when the owner has to be asked, and the building file says where the main valve is. The AI can make a case more serious than the rules say, never less.
- **The manager has the last word.** Nothing goes to the owner or the insurer until the manager clicks Approve.

## One night in Apartment 7

Nikolas is the tenant in Apartment 7. Water runs out of the wall under his kitchen sink and drips into the apartment below, so he calls the after-hours line. Night Desk opens a case, classifies it as a water damage emergency and adds the insurance policy and the deductible from the building file. It tells him to close the valve under the sink, and if that isn't enough, it knows where the main one is: "Basement, door B, red wheel left of the meters."

![The board during the call: the leak is seen on camera, the plumber's phone is ringing, the neighbor is warned and two drafts are ready](docs/img/dashboard-live.png)

While he is still on the line, Night Desk phones the plumber, warns the neighbor below and drafts the email to the owner and the damage report to the insurer. The plumber says 40 minutes, and Nikolas gets a text saying that help will be there at about 03:20. In the morning, Eva, the property manager, reads one briefing and approves both drafts.

![The next morning: a briefing for the manager, both drafts approved, the case closed](docs/img/dashboard-closed.png)

Water damage is expensive. In Germany, the average claim for tap water damage to a residential building passed 4,600 euros in 2025, counting burst pipes as well as worn seals and faulty appliance connections ([GDV](https://www.gdv.de/gdv/medien/medieninformationen/leitungswasserschaeden-weniger-faelle-aber-hoehere-kosten-219842)).

## How it works

![Architecture: the tenant talks to a Mazed agent by video, the plumber to a second one by phone, both agents use the Night Desk server over MCP, and the manager approves on the live board](docs/img/architecture.svg)

Both conversations run on [Mazed](https://mazed.ai), a platform for voice agents. Percept 1 sees the tenant's camera and speaks, Grok 4.5 does the reasoning, and Grok Voice 3.0 phones the plumber. The server follows the call live: as soon as the caller has said what happened, it opens the case and starts every step, without waiting for the agent to pick a tool. With an xAI key, it can also run the calls itself through the Grok Voice API. [How it works](docs/how-it-works.md) has the details.

## What is real and what is simulated

| Part | How it runs |
|---|---|
| Tenant's call | **Real** with a Mazed account: a video call in which Percept 1 sees and speaks |
| Plumber's call | **Real** with a Mazed account: a phone call to the one number you set. Without it, a scripted plumber answers |
| Case, rules, plan and board | **Real.** The same code runs with and without voice agents |
| Texts, emails and reports | **Simulated.** They appear on the board and are never sent |
| People, companies and policies | **Invented.** Only the tenant and the plumber carry the names of the team |

The pictures on this page show the demo data, played through the server with a local stand-in for Mazed.

## Run it in one minute

You need Node.js 22 or newer. No API key is required.

```bash
git clone https://github.com/taschlerlabs/night-desk.git
cd night-desk
npm ci
npm run start:mock
```

Open http://localhost:3000 and click "Run scripted call". `npm run mock` plays the same night in the terminal and prints every text, email and report. To connect real voice agents, follow [Connecting Mazed](docs/mazed-connection.md).

## Tests

`npm test` runs 157 tests in about a minute, without a key and against local stand-ins for Mazed and xAI. They cover the company rules, how a case is raised and closed, both MCP servers, the limits on real phone calls, the masked phone numbers, the access rules and what happens when a model breaks the rules.

## Read more

- [How it works](docs/how-it-works.md): the call step by step, who decides what, and the code
- [Connecting Mazed](docs/mazed-connection.md): setup of both voice agents

## Team

At Taschler Labs, we develop AI agents that run whole businesses.

- **Nikolas Taschler** built Night Desk.
- **Matthias Stadlinger** was responsible for the demo, networking, tests and team morale.
