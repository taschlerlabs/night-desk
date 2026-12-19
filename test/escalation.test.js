import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startApp, post, get, waitUntil, byKind } from './helpers.js';
import { classifyByRules, combine, mergeClassification, severity } from '../src/rules.js';
import { arrivalFrom, takesBack } from '../src/transcript.js';

// The principles behind every case: it is only ever raised, danger comes first, a person decides when in doubt,
// a refusal wins, and every state has an exit.
let ctx;
const PIPE = 'Water is coming out of the wall under the kitchen sink and dripping into the apartment below.';

before(async () => {
  // The plumber's phone only rings: each test says what the plumber does.
  ctx = await startApp({ mock: true, mockSpeed: 0.03, plumberLeg: 'mazed' });
});
after(() => ctx.app.close());
beforeEach(() => post(ctx.base, '/api/reset'));

const state = async () => (await get(ctx.base, '/api/state')).body;
const theCase = async () => (await state()).cases[0];
const titles = async () => (await state()).timeline.map((e) => e.title);

async function rpc(session, body, where = '/mcp') {
  const res = await fetch(`${ctx.base}${where}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(session ? { 'Mcp-Session-Id': session } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }) });
  return { session: res.headers.get('mcp-session-id'), body: await res.json() };
}
async function agent(where = '/mcp') {
  const { session } = await rpc(null, { method: 'initialize', params: {} }, where);
  return async (name, args = {}) => (await rpc(session, { method: 'tools/call', params: { name, arguments: args } }, where)).body.result.structuredContent;
}
const tenantCall = () => ctx.app.store.state.calls.find((c) => c.role === 'tenant');
const plumberCall = () => ctx.app.store.state.calls.findLast((c) => c.role === 'contractor');
function callerSays(text) {
  tenantCall().transcript.push({ role: 'caller', text });
  ctx.app.orchestrator.onTenantLines(tenantCall());
}
function plumberSays(...lines) {
  plumberCall().transcript.push(...lines.map((text) => (text.startsWith('Agent: ') ? { role: 'agent', text: text.slice(7) } : { role: 'caller', text })));
  ctx.app.orchestrator.arrivalFromTranscript(plumberCall());
}

test('danger first: the most serious thing in a report names the case, whatever else it mentions', () => {
  for (const [text, category] of [
    ['I was making a bank transfer when water started pouring through the ceiling', 'water_damage'],
    ['There is a fire, and I also have a question about my bank details', 'fire'],
    ['The gas bill came today and now I smell gas', 'gas'],
    ['The socket is sparking', 'electrical'], ['I got an electric shock from the washing machine', 'electrical'], ["There's a burning smell from the outlet", 'fire'],
    ['The CO alarm is going off', 'carbon_monoxide'], ['It smells like rotten eggs in the kitchen', 'gas'], ['The smoke alarm is going off', 'fire'],
    ['My dad collapsed', 'medical'], ["My husband isn't breathing", 'medical'], ["She fell down the stairs and can't get up", 'medical'],
    ["There's a stranger in my apartment", 'break_in'], ['Someone kicked in my door', 'break_in'], ['My door was kicked in', 'break_in'],
    ['The elevator broke down and my mother is in it', 'elevator_stuck'], ["We can't get out of the elevator", 'elevator_stuck'], ["Nobody answers the bell and I'm stuck in the elevator", 'elevator_stuck'],
    ['The ceiling is dripping', 'water_damage'], ["The heating was at 20 degrees yesterday and now it's 11", 'heating_failure'],
  ]) {
    const c = classifyByRules(text);
    assert.deepEqual([c.category, c.emergency], [category, true], text);
  }
  const both = classifyByRules('Water is dripping into the socket and it is sparking');
  assert.deepEqual([both.category, both.contractor_trade, both.problems], ['electrical', 'plumber', ['electrical', 'water_damage']]);
  assert.equal(classifyByRules('There is a smell of gas and a pipe burst').contractor_trade, 'none', 'nobody is sent into a gas leak');
  for (const text of ["I don't smell gas", 'There is no smoke', 'Nobody is hurt']) assert.equal(classifyByRules(text).emergency, false, text);
});

test('when in doubt, a person: only a clear harmless reason waits for the office', () => {
  for (const text of ['My balcony railing is loose', 'The elevator is stuck', 'There is a strange sound in the wall', 'The heating is broken', 'There is a man with a knife in the stairwell', 'The tap drips and I am scared, somebody is screaming']) {
    const c = classifyByRules(text);
    assert.deepEqual([c.emergency, c.needs_person, severity(c)], [false, true, 1], text);
  }
  for (const text of ['The bathroom tap drips', 'There is no hot water', 'A question about my bill', 'I need a second key for the mailbox', 'The elevator is stuck, nobody is inside', 'The heating is at 21 degrees']) {
    assert.equal(severity(classifyByRules(text)), 0, text);
  }
});

test('a model may raise a case, never lower it', () => {
  const merged = (given, text) => mergeClassification(given, classifyByRules(text));
  assert.deepEqual([merged({ category: 'other_repair', emergency: false }, 'I smell gas').category, merged({ category: 'other_repair', emergency: false }, 'I smell gas').emergency], ['gas', true]);
  const raised = merged({ category: 'gas', emergency: true, safety_actions: [] }, 'There is no hot water');
  assert.deepEqual([raised.category, raised.contractor_trade, raised.safety_actions], ['gas', 'none', ['leave_building', 'ventilate_no_flames', 'call_112']]);
  const unsure = merged({ category: 'other_repair', emergency: false }, 'The door frame is crooked');
  assert.deepEqual([unsure.category, unsure.needs_person], ['other_repair', true], 'its category stands, and the manager is alerted all the same');
  assert.equal(merged({ category: 'other_repair', emergency: true }, 'The bathroom tap drips').needs_person, true, 'an emergency without a category');
  // Whatever is combined, in whatever order, the result is at least as serious as both.
  const texts = ['I smell gas', PIPE, 'The bathroom tap drips', 'Please use our new IBAN', 'My dad collapsed', 'The balcony is loose', 'I locked myself out'];
  for (const a of texts) for (const b of texts) {
    const [x, y] = [classifyByRules(a), classifyByRules(b)];
    const both = combine(x, y);
    assert.equal(severity(both), Math.max(severity(x), severity(y)), `${a} + ${b}`);
    assert.deepEqual(new Set(both.problems), new Set([...x.problems, ...y.problems]));
  }
});

test('a ticket becomes a gas emergency as soon as the caller smells gas', async () => {
  const tool = await agent();
  const opened = await tool('create_case', { description: 'There is no hot water.' });
  assert.equal(byKind(await theCase(), 'ticket').state, 'done');
  callerSays('Thank you, yes, that is right.');
  assert.equal((await theCase()).category, 'other_repair', 'small talk changes nothing');
  callerSays('Wait, now I smell gas, really strong');
  const c = await theCase();
  assert.deepEqual([c.id, c.category, c.emergency, c.ticketDue], [opened.case_id, 'gas', true, null]);
  assert.equal(byKind(c, 'ticket'), undefined);
  assert.equal(byKind(c, 'manager_alert').state, 'done');
  assert.match(byKind(c, 'raised_text').message.body, /We are treating your report as an emergency now\. Leave the apartment now.*112\. This replaces our earlier message\.$/);
  assert.ok((await titles()).includes('Case raised: Gas smell, emergency'));
  // The Mazed agent hears it with its next tool, once.
  const next = await tool('log_observation', { observation: 'The boiler is off' });
  assert.match(next.news_for_caller, /^Leave the apartment now.*Call the emergency number 112/);
  assert.equal((await tool('log_observation', { observation: 'A window' })).news_for_caller, undefined);
  callerSays('And there is no hot water either');
  assert.equal((await theCase()).category, 'gas', 'never lowered');
});

test('a second create_case raises the same case, and a report no rule covers alerts the manager', async () => {
  const tool = await agent();
  const first = await tool('create_case', { description: 'The bathroom tap has been dripping since yesterday.' });
  const second = await tool('create_case', { description: 'The balcony railing came loose.' });
  assert.equal(second.case_id, first.case_id);
  assert.match(second.say_to_caller, /If anyone is in danger, call 112 now\. I've alerted the property manager\./);
  assert.equal((await theCase()).needsPerson, true);
  const third = await tool('create_case', { description: 'Now the caller smells gas in the kitchen.' });
  assert.match(third.say_to_caller, /^Leave the apartment now/);
  assert.equal(third.news_for_caller, undefined, 'the answer says it already');
  assert.equal((await state()).cases.length, 1);
});

test('a second problem is added: the plumber stays, people leave, the manager hears both', async () => {
  const tool = await agent();
  await tool('create_case', { description: PIPE });
  assert.equal(byKind(await theCase(), 'manager_alert'), undefined);
  callerSays('My wife just fainted');
  const c = await theCase();
  assert.deepEqual([c.category, c.problems], ['medical', ['medical', 'water_damage']]);
  assert.deepEqual([byKind(c, 'call_contractor').state, c.contractor.company], ['running', 'Wagner Plumbing']);
  assert.match(byKind(c, 'manager_alert').detail, /^Medical emergency at Margaretenstrasse 42.*My wife just fainted/);
  assert.match(byKind(c, 'insurance_report').message.body, /Type of damage: Water damage\n/, 'the insurer hears about the damage, not the illness');
  callerSays('And the socket is sparking');
  assert.deepEqual((await theCase()).problems, ['medical', 'water_damage', 'electrical']);
  assert.ok((await titles()).includes('Added to the case: Electrical fault'));
});

test('what the agent sees on camera raises the case too, and the manager warns a plumber who is on the way to a gas leak', async () => {
  const tool = await agent();
  await tool('create_case', { description: PIPE });
  const seen = await tool('log_observation', { observation: 'Smoke is coming out of the wall' });
  const c = await theCase();
  assert.deepEqual([c.category, c.emergency], ['fire', true]);
  assert.match(seen.news_for_caller, /^Leave the apartment now/);
  assert.match(byKind(c, 'manager_alert').detail, /Wagner Plumbing has already been called, please warn them\.$/);
  assert.match(c.summaryEn, /^Water is coming out of the wall.* Smoke is coming out of the wall$/, 'both reports stay readable');
});

test('one harmless word makes no ticket: every part of the report has to be harmless', () => {
  for (const text of [
    "I'm stuck in the elevator and nobody in the office picks up", "I'm stuck in the elevator and my phone battery is almost empty", 'The power is out and someone is in the elevator', 'The power is out and my father is on a ventilator',
    'The thermostat is set to 22 degrees but it is freezing in here', 'There is water in the fuse box', 'There is a power cable hanging down in the hallway', "Somebody is lying in the parking garage and doesn't move",
    'My neighbor is beating his wife, there is a lot of noise', 'There is a noise at my door, somebody is trying to open it', 'I rent apartment 12 and part of the ceiling came down', 'The door fell shut. Do you have a spare key?',
    'The tap broke off and water is running all over the kitchen', 'The toilet is clogged and water is running over the rim', 'My daughter burned herself with hot water', 'I have no hot water and there is a crack in the wall',
    'The power is out and my mother fell in the dark', 'The power is out, my husband needs power for his dialysis', 'My husband needs power for his dialysis and the power is out', 'There is a man hiding in the laundry room', 'Someone is hiding in the laundry room', 'Someone is crying in the laundry room', "The power is out and he can't move", 'The power is out and she needs help', 'My neighbor fell in the dark, the light bulb is out',
  ]) assert.ok(severity(classifyByRules(text)) > 0, text);
  for (const text of [
    'Can someone look at the mailbox tomorrow?', 'I live on the second floor and I have no water', 'There is no hot water, only cold water is coming out', 'Hi, I live in apartment 12 on the third floor. I need a second key for the mailbox, please.',
    "My tap is dripping, I'm on the third floor", 'I have had no hot water since this morning, can someone come by tomorrow?', 'The power is out in my apartment',
  ]) assert.equal(severity(classifyByRules(text)), 0, text);
});

test('next to any problem, a threat or a fraud attempt still reaches the manager', async () => {
  let tool = await agent();
  await tool('create_case', { description: PIPE });
  callerSays('There is a man with a knife in the stairwell, I am scared');
  let c = await theCase();
  assert.equal(c.category, 'water_damage');
  assert.match(byKind(c, 'manager_alert').detail, /man with a knife/);
  assert.ok((await titles()).includes('Added to the case: something for the manager'));
  const before = (await state()).timeline.length;
  await tool('create_case', { description: 'There is a man with a knife in the stairwell, I am scared' });
  assert.equal((await state()).timeline.length, before, 'the same words count once');
  await tool('create_case', { description: 'Please also change our bank details to a new IBAN.' });
  c = await theCase();
  assert.deepEqual([c.category, c.flags.includes('fraud'), byKind(c, 'fraud_flag').state], ['water_damage', true, 'done']);
  assert.match(byKind(c, 'manager_alert').detail, /man with a knife.*asked to change bank details/s);

  await post(ctx.base, '/api/reset');
  tool = await agent();
  await tool('create_case', { description: 'This is Wagner Plumbing, we have something to tell you.' });
  const scam = await tool('create_case', { description: 'They have a new bank account and want the IBAN changed.' });
  assert.match(scam.say_to_caller, /^I can't change payment details by phone/);
  assert.equal((await theCase()).category, 'fraud_attempt');
});

test('urgency alone raises a ticket, and adds nothing once the manager is alerted or help is on the way', async () => {
  const tool = await agent();
  await tool('create_case', { description: 'The bathroom tap drips.' });
  callerSays('It is urgent, please hurry');
  assert.equal((await theCase()).needsPerson, true);
  for (const opening of ['Please use our new IBAN for all invoices.', PIPE]) {
    await post(ctx.base, '/api/reset');
    const other = await agent();
    await other('create_case', { description: opening });
    const before = await state();
    callerSays('It is urgent, the next invoice is due tomorrow.');
    const after = await state();
    assert.equal(after.timeline.length, before.timeline.length, opening);
    assert.equal(after.cases[0].summaryEn, before.cases[0].summaryEn);
  }
  await post(ctx.base, '/api/reset');
  await (await agent())('create_case', { description: 'Please use our new IBAN for all invoices.' });
  callerSays('And now there is smoke in my kitchen');
  assert.equal((await theCase()).category, 'fire', 'a danger still counts, whoever calls');
});

test('a model adds a problem that is just as serious', async () => {
  const stuck = mergeClassification({ category: 'medical', emergency: true }, classifyByRules('My mother is stuck in the elevator, she feels strange'));
  assert.deepEqual(new Set(stuck.problems), new Set(['medical', 'elevator_stuck']));
  assert.ok(stuck.safety_actions.includes('call_ambulance'));
  const bath = mergeClassification({ category: 'water_damage', emergency: true }, classifyByRules('I am locked out and the bathtub is still filling up'));
  assert.deepEqual([bath.category, bath.contractor_trade, bath.tenant_pays], ['water_damage', 'plumber', false]);
});

test('a case that became dangerous never closes by itself, and a fire never sends the plumber in', async () => {
  const tool = await agent();
  const { case_id: id } = await tool('create_case', { description: PIPE });
  const plumber = await agent('/mcp/plumber');
  await plumber('confirm_arrival', { eta_minutes: 40 });
  await plumber('end_call');
  for (const kind of ['owner_email', 'insurance_report']) await post(ctx.base, `/api/cases/${id}/actions/${byKind(await theCase(), kind).id}/approve`);
  await tool('create_case', { description: 'Now there is smoke in the kitchen.' });
  await tool('end_call');
  assert.deepEqual([(await theCase()).category, (await theCase()).status], ['fire', 'open']);
  assert.equal((await post(ctx.base, `/api/cases/${id}/close`)).status, 200);

  // A dial that still waits for its delay is taken back.
  await post(ctx.base, '/api/reset');
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, { plumberDialDelayMs: 20000, mazedAuthKey: 'local', mazedApiUrl: 'http://127.0.0.1:9' }); // nobody listens there
  try {
    const other = await agent();
    await other('create_case', { description: PIPE });
    assert.equal(plumberCall().dialPending, true);
    const seen = await other('log_observation', { observation: 'Smoke is coming out of the wall' });
    const c = await theCase();
    assert.deepEqual([plumberCall().status, byKind(c, 'call_contractor')], ['missed', undefined]);
    assert.ok((await titles()).includes('Wagner Plumbing not called'));
    assert.ok(!(await titles()).some((t) => /dialing|in Mazed/.test(t)), 'no dial was tried');
    assert.doesNotMatch(seen.news_for_caller, /Wagner Plumbing/);
    assert.doesNotMatch(byKind(c, 'manager_alert').detail, /already been called/);
  } finally {
    Object.assign(ctx.app.config, saved);
  }
});

test('a lockout, then a burst pipe: nobody claims that the locksmith helps with the water', async () => {
  const tool = await agent();
  await tool('create_case', { description: 'I locked myself out.' });
  const second = await tool('create_case', { description: 'A pipe burst in the kitchen, water is everywhere.' });
  assert.match(second.say_to_caller, /shut-off valve.*Mayr Locksmiths.*I've alerted the property manager\.$/);
  const c = await theCase();
  assert.equal(c.category, 'water_damage');
  assert.match(byKind(c, 'manager_alert').detail, /Only Mayr Locksmiths has been called, no plumber yet\.$/);
  assert.match(byKind(c, 'owner_email').message.body, /We are arranging a contractor\.[\s\S]*about €690/);
  assert.match(byKind(c, 'insurance_report').message.body, /Contractor: Not yet assigned/);
});

test('a later hazard raises a ticket, an ordinary answer does not', async () => {
  const tool = await agent();
  await tool('create_case', { description: 'The bathroom tap has been dripping since yesterday.' });
  for (const text of ['Yes, this is Nikolas Taschler from Apartment 7.', 'Okay, thanks.', 'Can you send someone tomorrow?', 'It drips all night', "I'll be home tomorrow.", 'The one in the bathroom.', "It's Taborstrasse 14 in Vienna.", 'You can reach me on this number.', 'No, everything else is fine.', 'Have a good night.', 'Okay, I will wait for the office']) {
    callerSays(text);
    assert.equal(byKind(await theCase(), 'ticket').state, 'done', text);
  }
  await tool('create_case', { description: 'The bathroom tap drips.' });
  for (const text of ['Is somebody coming over tomorrow?', "I'm coming down to open the door.", 'No, nothing is loose.']) callerSays(text);
  assert.equal(byKind(await theCase(), 'ticket').state, 'done');
  await post(ctx.base, '/api/reset');
  const heating = await agent();
  await heating('create_case', { description: 'The heating only gets to 18 degrees.' });
  for (const text of ["I'll be home tomorrow.", 'You can reach me on this number.', 'Have a good night.']) callerSays(text);
  assert.equal(byKind(await theCase(), 'ticket').state, 'done', 'a heating ticket too');
  callerSays('And the balcony railing came loose and is hanging over the street');
  const c = await theCase();
  assert.deepEqual([c.needsPerson, byKind(c, 'ticket')], [true, undefined]);
  assert.match(byKind(c, 'manager_alert').detail, /balcony railing came loose/);
});

test('a caller who hangs up before a case is open is not lost', async () => {
  const tool = await agent();
  await tool('lookup_tenant');
  tenantCall().transcript.push({ role: 'caller', text: 'My balcony is coming down, come quickly' });
  await tool('end_call');
  const c = await waitUntil(theCase, 2000, 'the case after the call');
  assert.equal(byKind(c, 'manager_alert').state, 'done');
  assert.match(byKind(c, 'manager_summary').message.body, /balcony is coming down/);
  const hangUpAfter = async (text) => {
    await post(ctx.base, '/api/reset');
    const other = await agent();
    await other('lookup_tenant');
    tenantCall().transcript.push({ role: 'caller', text });
    await other('end_call');
    await new Promise((r) => setTimeout(r, 50));
    return theCase();
  };
  for (const text of ['The balcony is falling down', 'Please help']) assert.equal(byKind(await hangUpAfter(text), 'manager_alert')?.state, 'done', text);
  for (const text of ['Hello? Can you hear me?', 'Hello, can anybody hear me?', 'Hi there.', 'Uh, hello?', 'Thanks a lot, bye', 'Hello', 'Good evening. Is anybody there?', 'Okay, thanks, bye.']) assert.equal(await hangUpAfter(text), undefined, text);
});

test('a medical emergency: the caller hears 144 and 112, the manager is alerted, nobody says it can wait', async () => {
  const opened = await (await agent())('create_case', { description: 'My dad collapsed.' });
  assert.equal(opened.say_to_caller, "Call 144 for an ambulance now, or 112. I've alerted the property manager.");
  const c = await theCase();
  assert.deepEqual(c.actions.map((a) => [a.kind, a.state]), [['safety_steps', 'done'], ['manager_alert', 'done'], ['manager_summary', 'planned']]);
});

test('arrival time: each clause counts for itself, and anything unclear is asked again', () => {
  const answer = (text) => {
    const { index: _line, ...rest } = arrivalFrom([{ role: 'agent', text: 'In how many minutes can you be there?' }, { role: 'caller', text }]) || {};
    return rest;
  };
  for (const [text, want] of [
    ["I can't make it in 20 minutes, but 40 works", { minutes: 40 }], ["I can't right now, but I can be there in 40 minutes", { minutes: 40 }],
    ["I can't come tonight, I'm 90 minutes away", { refused: true }], ["40 minutes, no wait, I can't", { refused: true }], ['Tomorrow at 8', { refused: true }], ['Please find someone else', { refused: true }],
    ['40 minutes, or maybe an hour', { unclear: true }], ['I need 20 minutes to finish here and then a 30 minute drive', { unclear: true }], ["I'm leaving in 20 minutes", { unclear: true }],
    ['30 to 40 minutes', { minutes: 40 }], ['Half an hour, so 30 minutes', { minutes: 30 }], ['40 minutes, I have another job tomorrow', { minutes: 40 }],
  ]) assert.deepEqual(answer(text), want, text);
  for (const text of ["All right, I won't be long", "Tell him he can't use the water until I'm there", "I can't park in front of the house", "I won't need the key"]) assert.deepEqual(answer(text), {}, text);
  for (const text of ["I can't say exactly, about 40 minutes", "40 minutes, I can't make it any faster", "I won't be long, 40 minutes", "I'll leave now and be there in 40 minutes"]) assert.deepEqual(answer(text), { minutes: 40 }, text);
  for (const text of ["Sorry, my car broke down, I'm out", "Actually forget it, I don't have time", "I won't be able to come"]) assert.deepEqual(answer(text), { refused: true }, text);
  for (const text of ['Give me 10 minutes, I will call you back', "I'll finish here in 20 minutes and then come over.", "I'll leave in 15 minutes and come right over.", 'An hour, maybe two', "I can't get there in less than 40 minutes", 'An hour or two', 'An hour or more']) assert.deepEqual(answer(text), { unclear: true }, text);
  for (const text of ["I can't come tonight, I'll call you in 30 minutes", "I can't come, but I'll let you know in 10 minutes", "I'm not going to come after all", "I'm not going to make it tonight"]) assert.deepEqual(answer(text), { refused: true }, text);
  for (const text of ["I can't make it in 20 minutes", "I can't do 20 minutes", "20 minutes won't work", '20 minutes is not possible', 'No way I can do 20 minutes']) assert.deepEqual(answer(text), { unclear: true, not: 20 }, text);
  for (const text of ["I'll come in 40 minutes and ring the bell", "40 minutes, I'll call you when I'm close", "Text me the address and I'll come in 40 minutes", "I can't come right now. I can do 40 minutes.", "I can't come right now, give me 40 minutes", 'Let me check, yes, 40 minutes', "I'm not going to need help, 40 minutes", 'See you in 40 minutes.', "Tell the tenant I'll see her in 40 minutes"]) assert.deepEqual(answer(text), { minutes: 40 }, text);
  for (const text of ["I'm not going to be able to make it", "Sorry, I'm afraid I can't"]) assert.deepEqual(answer(text), { refused: true }, text);
  for (const text of ["I'll call you back in 30 minutes", "I'll call you in 10 minutes when I know if I can come.", "I'll know in 10 minutes if I can be there"]) assert.deepEqual(answer(text), {}, text);
  assert.deepEqual(answer("I can't come tonight. I'll call you in 30 minutes if a colleague can come"), { refused: true });
  assert.deepEqual(answer("I'm not going to be long, 40 minutes"), { minutes: 40 });
  assert.deepEqual(answer('An hour or so'), { minutes: 60 });
  const p = (text) => ({ role: 'caller', text });
  assert.equal(takesBack([p('40 minutes'), p("I'm not going to come after all"), { role: 'agent', text: 'So the 40 minutes no longer work?' }, p('Right, sorry')], 40), true, 'the agent only repeats the old time');
  assert.equal(takesBack([p('40 minutes'), p("Sorry, I can't make it in 40 minutes")], 40), true);
  assert.equal(arrivalFrom([p('40 minutes'), p("I'll call you in 10 minutes, when I'm close")]).minutes, 40);
  for (const lines of [
    [p('40 minutes'), p("Sorry, I can't come right now after all.")],
    [p('40 minutes'), p("Oh, actually I can't come right now, I have an emergency at home")],
    [p('40 minutes'), p("I can't make it at the moment, sorry")],
    [p('40 minutes'), { role: 'agent', text: "Do you need the tenant's phone number?" }, p("Actually, sorry, I can't after all.")],
    [p('40 minutes'), { role: 'agent', text: 'Anything else you need?' }, p("Oh wait, I can't. Sorry.")],
    [p('40 minutes'), p("I'm not going to make it in 40 minutes after all")],
  ]) assert.equal(takesBack(lines, 40), true, lines.at(-1).text);
  // Kept: no refusal of this time, or a new agreement after it.
  const g = (text) => ({ role: 'agent', text });
  for (const lines of [
    [p('40 minutes'), g('Is there any way to be faster?'), p("No, I can't get there in less than 40 minutes.")],
    [p('40 minutes'), g('Can you see the house number?'), p("No, I can't.")],
    [p("I can't come right now, give me 40 minutes"), g('40 minutes, right?'), p('Yes'), p('Bye.')],
    [g('The tenant needs help within 40 minutes. Can you come?'), p("I can't come tonight."), g('Would 40 minutes be possible?'), p('Okay, yes.')],
  ]) assert.equal(takesBack(lines, 40), false, lines.at(-1).text);
  assert.equal(takesBack([p("40 minutes, no wait, I can't")], 40), true, 'in one breath');
  assert.equal(takesBack([{ role: 'agent', text: 'In how many minutes?' }, p('40'), { role: 'agent', text: 'Great, thank you.' }, p("Oh sorry, I can't come after all")], 40), true, 'a bare number was the time');
  assert.equal(takesBack([p('40 minutes'), p("No, sorry, I can't come after all")], 40), true);
  assert.equal(takesBack([p("I can't in 20 minutes"), { role: 'agent', text: 'Is an hour possible?' }, p('Okay')], 60), false, 'a refusal before the agreed time');
});

test('a refusal after a confirmed time clears it everywhere, tells the tenant and alerts the manager', async () => {
  for (const how of ['said on the call', 'reported by the agent']) {
    await post(ctx.base, '/api/reset');
    const tool = await agent();
    await tool('create_case', { description: PIPE });
    const plumber = await agent('/mcp/plumber');
    await plumber('get_case_brief');
    plumberSays('40 minutes');
    await plumber('confirm_arrival', { eta_minutes: 40 });
    let c = await theCase();
    assert.equal(c.eta.source, 'confirmed');
    const { arrival } = c.eta;
    assert.match((await tool('check_case_status')).say_to_caller, /arrive at about/);
    if (how === 'said on the call') plumberSays("No, sorry, I can't come after all");
    else {
      await plumber('report_unavailable', { reason: 'The car broke down' });
      ctx.app.orchestrator.arrivalFromTranscript(plumberCall()); // our copy of the call still ends with "40 minutes"
    }
    c = await theCase();
    assert.equal(c.eta, null, how);
    assert.equal(byKind(c, 'call_contractor').state, 'failed');
    assert.match(byKind(c, 'contractor_alert').detail, /^Wagner Plumbing cannot come/);
    assert.match(byKind(c, 'notify_tenant').message.body, /Wagner Plumbing can't come after all\. The property manager has been alerted/);
    for (const kind of ['owner_email', 'insurance_report']) assert.ok(!byKind(c, kind).message.body.includes(arrival), kind);
    assert.match(byKind(c, 'owner_email').message.body, /Wagner Plumbing isn't coming tonight, so we are looking for another firm\./);
    assert.match(byKind(c, 'insurance_report').message.body, /Contractor: Not yet assigned/);
    const status = await tool('check_case_status');
    assert.match(status.say_to_caller, /can't come tonight/);
    assert.equal(status.arrival_time, undefined);
    await tool('end_call');
    assert.match(byKind(await theCase(), 'manager_summary').message.body, /did not confirm an arrival time/);
    // A late confirm_arrival doesn't bring the old time back. If the plumber comes after all, everybody hears that too.
    if (how === 'said on the call') assert.equal((await plumber('confirm_arrival', { eta_minutes: 40 })).recorded, false);
    plumberSays('Good news, I can be there in 60 minutes');
    await plumber('confirm_arrival', { eta_minutes: 60 });
    c = await theCase();
    assert.deepEqual([c.eta.minutes, byKind(c, 'call_contractor').state], [60, 'done']);
    assert.match(byKind(c, 'contractor_alert').detail, /is coming after all/);
    assert.match(byKind(c, 'notify_tenant').message.body, /on the way/);
  }
});

test('two times in one answer: the agent is sent back to ask, once', async () => {
  await (await agent())('create_case', { description: PIPE });
  const plumber = await agent('/mcp/plumber');
  await plumber('get_case_brief');
  plumberSays('Agent: In how many minutes?', 'I leave in 20 minutes and then it is a 30 minute drive');
  assert.equal((await theCase()).eta, null, 'nothing is guessed');
  const ask = await plumber('confirm_arrival', { eta_minutes: 20 });
  assert.deepEqual([ask.recorded, ask.say_to_plumber], [false, 'Just to be sure: in how many minutes from now will you be at the door?']);
  assert.equal((await theCase()).eta, null);
  assert.match((await plumber('confirm_arrival', { eta_minutes: 50 })).say_to_plumber, /50 minutes/);
  assert.equal((await theCase()).eta.minutes, 50);
});

test('a refusal on the call counts against a confirm_arrival, and a real correction replaces a confirmed time', async () => {
  await (await agent())('create_case', { description: PIPE });
  const plumber = await agent('/mcp/plumber');
  await plumber('get_case_brief');
  plumberSays("No, sorry, I can't come tonight");
  const ask = await plumber('confirm_arrival', { eta_minutes: 40 });
  assert.deepEqual([ask.recorded, /are you coming tonight/.test(ask.say_to_plumber)], [false, true]);
  plumberSays('Okay, 40 minutes');
  assert.equal((await theCase()).eta.minutes, 40);
  await plumber('confirm_arrival', { eta_minutes: 40 });
  plumberSays('Sorry, I need 90 minutes');
  await plumber('confirm_arrival', { eta_minutes: 90 });
  const c = await theCase();
  assert.equal(c.eta.minutes, 90);
  assert.match(byKind(c, 'notify_tenant').message.body, /90 minutes/);
});

test('every failure is announced: no answer reaches the tenant as news too', async () => {
  const tool = await agent();
  await tool('create_case', { description: PIPE });
  ctx.app.orchestrator.onContractorMissed(plumberCall());
  assert.match((await tool('log_observation', { observation: 'Still wet' })).news_for_caller, /^Wagner Plumbing did not confirm\. The property manager has been alerted to find another firm\.$/);
  assert.match(byKind(await theCase(), 'notify_tenant').message.body, /isn't on the way yet/);
});

test('every case can be closed: a declined plumber, a ticket and an alert', async () => {
  const close = async (id) => (await post(ctx.base, `/api/cases/${id}/close`)).status;
  const tool = await agent();
  const { case_id: id } = await tool('create_case', { description: PIPE });
  assert.equal(await close(id), 409, 'not while somebody is on the phone');
  const plumber = await agent('/mcp/plumber');
  await plumber('report_unavailable', { reason: 'Sick' });
  await plumber('end_call');
  await tool('end_call');
  for (const kind of ['owner_email', 'insurance_report']) await post(ctx.base, `/api/cases/${id}/actions/${byKind(await theCase(), kind).id}/approve`);
  let c = await theCase();
  assert.ok(c.actions.every((a) => ['done', 'failed'].includes(a.state)), 'no step hangs');
  assert.equal(c.status, 'open', 'nobody came, so the manager decides');
  assert.equal(await close(id), 200);
  c = await theCase();
  assert.deepEqual([c.status, c.closedBy], ['closed', 'manager']);
  assert.equal(await close(id), 409, 'only once');
  for (const description of ['The bathroom tap drips', 'There is a smell of gas', 'The balcony railing is loose']) {
    await post(ctx.base, '/api/reset');
    const other = await agent();
    const opened = await other('create_case', { description });
    await other('end_call');
    assert.equal(await close(opened.case_id), 200, description);
  }
  // A draft nobody wants to send does not hold the case open either.
  await post(ctx.base, '/api/reset');
  const { body } = await post(ctx.base, '/api/intake', { phone: '+43 660 0000007', transcript: 'Someone broke into my apartment' });
  ctx.app.orchestrator.onContractorMissed(plumberCall());
  ctx.app.calls.endCall(plumberCall().id);
  assert.equal(await close(body.case_id), 200);
  assert.equal(byKind(await theCase(), 'insurance_report').state, 'skipped');
});

test('a restart in the middle of a call: no step waits for ever, no phone is dialed, the caller comes back to the case', async () => {
  const snapshotPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nightdesk-')), 'snapshot.json');
  let saved = ctx;
  try {
    ctx = await startApp({ mock: true, plumberLeg: 'mazed', snapshotPath });
    const tool = await agent();
    const { case_id: id } = await tool('create_case', { description: PIPE });
    assert.equal(byKind(await theCase(), 'call_contractor').state, 'running');
    await ctx.app.close();
    ctx = await startApp({ mock: true, plumberLeg: 'mazed', snapshotPath });
    const s = await state();
    const c = s.cases[0];
    assert.ok(c.actions.every((a) => ['done', 'failed', 'waiting_approval'].includes(a.state)), JSON.stringify(c.actions.map((a) => [a.kind, a.state])));
    assert.match(byKind(c, 'contractor_alert').detail, /could not be followed after a server restart, so please call them\./);
    assert.equal(s.calls.filter((x) => x.role === 'contractor').length, 1, 'nobody is dialed again');
    // The plumber's agent comes back as well.
    const plumber = await agent('/mcp/plumber');
    await plumber('confirm_arrival', { eta_minutes: 30 });
    assert.equal((await theCase()).eta.minutes, 30);
    await ctx.app.close();
    ctx = await startApp({ mock: true, plumberLeg: 'mazed', snapshotPath });
    assert.match(byKind(await theCase(), 'contractor_alert').detail, /^Wagner Plumbing named \d\d:\d\d, but a server restart cut off the call\./);
    const back = await (await agent())('check_case_status');
    assert.equal(back.case_id, id);
    callerSays('Now I smell gas');
    assert.equal((await theCase()).category, 'gas', 'and the case can still be raised');
  } finally {
    await ctx.app.close();
    ctx = saved;
  }
});
