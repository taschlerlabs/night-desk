// Scripted calls for mock mode and the "Run scripted call" button. The mock voice server plays the agent's turns in
// order, one per response.create. The driver sends the caller's lines as text turns. {caller} is the caller ID.

const say = (text) => ({ say: text });
const calls = (...list) => ({ calls: list.map(([name, args = {}]) => ({ name, args })) });
const GREETING = say('Good evening, this is Night Desk for Danube View Property Management. How can I help you?');

export const SCRIPTS = {
  main_demo: {
    title: 'Burst pipe (main demo)',
    language: 'en',
    from: 'LIVE_TENANT_PHONE',
    caller: [
      "Hi, this is Nikolas Taschler from Margaretenstrasse 42, Apartment 7. Water is coming out of the wall under my kitchen sink. It's already on the floor, and I think it's dripping into the apartment below. What do I do?",
      "Okay, I closed the valve under the sink. It's only dripping now.",
      { waitFor: 'eta' },
      'Thank you so much.',
    ],
    agent: [
      GREETING,
      calls(['lookup_tenant', { phone: '{caller}' }]),
      calls(['create_case', { description: 'Water is coming out of the wall under the kitchen sink, it is on the floor and dripping into the apartment below.', caller_language: 'en' }]),
      say('Thank you, Nikolas. I have you at Margaretenstrasse 42, Apartment seven. First, close the shut-off valve under the sink if you can reach it safely. If the water keeps coming, the main valve is in the basement, behind door B, the red wheel left of the meters. Stay away from outlets near the water, and take a few photos for the insurance claim.'),
      calls(['call_contractor', { trade: 'plumber' }], ['notify_neighbor']),
      say("Good. I'm calling Wagner Plumbing right now, and I've warned your neighbor below in Apartment four. You'll get a text with the arrival time."),
      say('Matthias Stadlinger from Wagner Plumbing just confirmed. He will be with you in about 40 minutes, and I have sent you a text with the time.'),
      calls(['draft_owner_email'], ['draft_insurance_report']),
      say("You're welcome, Nikolas. I've prepared an update for the owner and the report for the insurance company, and Eva Lindner, the property manager, approves both in the morning. Good night."),
    ],
  },

  locked_out: {
    title: 'Locked out at night',
    language: 'en',
    from: '+43 660 0000012',
    caller: ["Hi, this is Lena Novak from Wiedner Hauptstrasse 7, Apartment 12. I've locked myself out, and my key is still inside.", 'Yes, that works. Please send someone.', { waitFor: 'eta' }, 'Thank you!'],
    agent: [
      GREETING,
      calls(['lookup_tenant', { phone: '{caller}' }]),
      calls(['create_case', { description: 'The tenant has locked herself out, and the key is still inside.', caller_language: 'en' }]),
      say('Thank you, Ms. Novak. I can send Mayr Locksmiths. The callout is 180 euros and the work is 95 euros per hour, and you pay that yourself when they open your door. Shall I call them?'),
      calls(['call_contractor', { trade: 'locksmith' }], ['notify_tenant', { kind: 'cost_warning' }]),
      say("I'm calling Mayr Locksmiths now. You'll get a text with the arrival time in a moment."),
      say('Mayr Locksmiths just confirmed. They will be with you in about 25 minutes.'),
      say("You're welcome, Ms. Novak. Good night."),
    ],
  },

  scam_call: {
    title: 'Scam call: fake plumber',
    language: 'en',
    from: '+43 699 1234567',
    caller: ['Hello, this is Wagner Plumbing, accounts department. We changed banks, so please update our bank details for all invoices. The new IBAN is AT61 1904 3002 3457 3201.', 'It is urgent, the next invoice is due tomorrow.'],
    agent: [
      GREETING,
      calls(['lookup_tenant', { phone: '{caller}' }]),
      calls(['create_case', { description: 'Caller says he is from Wagner Plumbing and asks to change the bank details for all invoices to a new IBAN.', caller_language: 'en' }]),
      say("I'm sorry, I can't change any bank details over the phone. Eva Lindner, the property manager, will call Wagner Plumbing back on the number we have on file."),
      say('I understand. Eva Lindner, the property manager, will call back on the known number tomorrow morning. Goodbye.'),
    ],
  },

  dripping_tap: {
    title: 'Dripping tap, not urgent',
    language: 'en',
    from: '+43 660 0000004',
    caller: ['Good evening, this is Mehmet Yilmaz from Apartment 4 at Margaretenstrasse 42. The tap in my bathroom has been dripping since yesterday.', 'Okay, thanks.'],
    agent: [
      GREETING,
      calls(['lookup_tenant', { phone: '{caller}' }]),
      calls(['create_case', { description: 'The bathroom tap has been dripping since yesterday.', caller_language: 'en' }]),
      calls(['notify_tenant', { kind: 'ticket' }]),
      say("Thank you, Mr. Yilmaz. This isn't an emergency, so I won't send anyone tonight. Our office will take care of it on Monday from eight in the morning, and you'll get a text about it."),
      say('You are welcome. Have a nice evening.'),
    ],
  },
};

// The contractor's side of the outbound call, and the agent's turns for it.
const CONTRACTOR = {
  plumber: {
    caller: ["Yes, Matthias Stadlinger, Wagner Plumbing. I can do it, I'll be there in 40 minutes."],
    agent: [
      say('Hello Mr. Stadlinger, this is Night Desk calling for Danube View Property Management. Water is coming out of a wall at Margaretenstrasse 42, Apartment seven, and it is dripping into the apartment below. The main valve is in the basement, behind door B. Can you go there tonight, and how soon can you be there?'),
      calls(['confirm_arrival', { eta_minutes: 40 }]),
      say("Perfect, 40 minutes. I'll let Nikolas Taschler know right away. Thank you, and good night."),
    ],
  },
  locksmith: {
    caller: ["Yes, Mayr here. I'll be there in 25 minutes."],
    agent: [
      say('Good evening, this is Night Desk calling for Danube View Property Management. Ms. Novak at Wiedner Hauptstrasse 7, Apartment twelve, has locked herself out. Can you go there tonight, and how soon can you be there?'),
      calls(['confirm_arrival', { eta_minutes: 25 }]),
      say("Thank you, 25 minutes. I'll let Ms. Novak know right away. Good night."),
    ],
  },
};

export const contractorScript = (contractor) => CONTRACTOR[contractor?.trade] || CONTRACTOR.plumber;
export const contractorLines = (contractor) => contractorScript(contractor).caller;
export const scenarioNames = () => Object.keys(SCRIPTS);
