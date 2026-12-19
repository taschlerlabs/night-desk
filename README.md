# Night Desk

**An after-hours emergency agent for property managers.** A pipe bursts at 02:40 and the office is closed. Night Desk takes the tenant's video call, sees the leak, phones the plumber and leaves the manager two drafts to approve in the morning.

[![Burst pipe at 02:40. Nobody answers. Night Desk takes the call, books the plumber and drafts the reports. The manager only approves.](docs/img/title.png)](https://nightdesk.taschler.net/video)

**[Watch the video](https://nightdesk.taschler.net/video)** · **[Try the demo](https://nightdesk.taschler.net/demo)** · **[Website](https://nightdesk.taschler.net)**

Built by Taschler Labs at the Grok Build Hackathon Vienna on 18 December 2026.
<!-- WIN: wording from Nikolas -->

## What makes it different

- **It sees the damage.** The tenant points the camera at the leak, and what the agent sees goes into the case.
- **It gets help on the way.** A second agent phones the plumber and gets an arrival time. The tenant hears it by text, and it goes into the drafts for the owner and the insurer.
- **Rules decide, models talk.** The company rules say what counts as an emergency and what the owner has to approve, and the building file says where the main valve is. Where a rule applies, no model can overrule it.
- **The manager has the last word.** Nothing goes to the owner or the insurer until the manager clicks Approve.

## One night in Apartment 7

Nikolas is the tenant in Apartment 7. Water runs out of the wall under his kitchen sink and drips into the apartment below, so he calls the after-hours line. Night Desk opens a case, classifies it as a water damage emergency and adds the insurance policy and the deductible from the building file. It tells him to close the valve under the sink, and if that isn't enough, it knows where the main one is: "Basement, door B, red wheel left of the meters."

![The board during the call: the leak is seen on camera, the plumber's phone is ringing, the neighbor is warned and two drafts are ready](docs/img/dashboard-live.png)

While he is still on the line, Night Desk phones the plumber, warns the neighbor below and drafts the email to the owner and the damage report to the insurer. The plumber says 40 minutes, and Nikolas gets a text saying that help will be there at about 03:20. In the morning, Eva, the property manager, reads one briefing and approves both drafts.

![The next morning: a briefing for the manager, both drafts approved, the case closed](docs/img/dashboard-closed.png)

Water damage is expensive. In Germany, the average claim for damage from pipes in a residential building passed 4,600 euros in 2025 ([GDV](https://www.gdv.de/gdv/medien/medieninformationen/leitungswasserschaeden-weniger-faelle-aber-hoehere-kosten-219842)).

## How it works

```mermaid
flowchart LR
    tenant(["Tenant"]) <-->|video call| percept["Percept 1 + Grok 4.5<br/>on Mazed"]
    percept <-->|MCP| server["<b>Night Desk server</b><br/>company rules, building file,<br/>case, plan, drafts"]
    server <-->|MCP| voice["Grok Voice 3.0<br/>on Mazed"]
    voice <-->|phone call| plumber(["Plumber"])
    server -->|live| board["Board"]
    board <-->|approves| manager(["Manager"])
```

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

`npm test` runs 117 tests in about a minute, without a key and against local stand-ins for Mazed and xAI. They cover the company rules, both MCP servers, the limits on real phone calls, the masked phone numbers, the access rules and what happens when a model breaks the rules.

## Read more

- [How it works](docs/how-it-works.md): the call step by step, who decides what, and the code
- [Connecting Mazed](docs/mazed-connection.md): setup of both voice agents
- [The hackathon day](docs/hackathon/README.md): plan, board and log of 18 December 2026

## Team

- **Nikolas Taschler** built Night Desk.
- **Matthias Stadlinger** was responsible for the demo, networking, tests and team morale.
