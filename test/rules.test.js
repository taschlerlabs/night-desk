import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { loadDemoData, normalizePhone } from '../src/data.js';
import { minutesFromTranscript, recordedSafety, summaryOf } from '../src/transcript.js';
import { insuranceReport, managerSummary } from '../src/messages.js';
import { buildPlan, skipToMorning, classifyByRules, estimateCost, euros, isOfficeOpen, nextOfficeOpening, normalizeClassification, safetySteps } from '../src/rules.js';

const config = loadConfig({}, {});
const directory = loadDemoData(config);

test('a Mazed call waits 3 minutes of silence, and a blank setting keeps that default', () => {
  assert.equal(config.mazedIdleEndMs, 180000);
  assert.equal(loadConfig({}, { NIGHTDESK_MAZED_IDLE_END_MS: '' }).mazedIdleEndMs, 180000);
  assert.equal(loadConfig({}, { NIGHTDESK_MAZED_IDLE_END_MS: '90000' }).mazedIdleEndMs, 90000);
});

test('amounts read as €1,250, and the owner limit comes from the building file', () => {
  assert.equal(euros(1250), '€1,250');
  assert.equal(directory.ownerLimit('MG42'), 500);
  assert.equal(directory.ownerLimit('WH7'), 1000);
});

test('phone numbers match across formats', () => {
  assert.equal(normalizePhone('+43 660 0000004'), normalizePhone('0660 0000004'));
  assert.equal(normalizePhone('0043 660 0000004'), '436600000004');
  assert.equal(directory.findTenantByPhone('0660/0000004').name, 'Mehmet Yilmaz');
  assert.equal(directory.findTenantByPhone(config.liveTenantPhone).name, 'Nikolas Taschler');
  assert.equal(directory.findTenantByName('Nikolas Taschler', 'Margaretenstraße 42').id, 'T-MG42-07');
});

test('office hours and the next opening, in Vienna time', () => {
  assert.equal(isOfficeOpen(new Date('2026-12-18T18:40:00+01:00')), false, 'Friday 18:40 closed');
  assert.equal(isOfficeOpen(new Date('2026-12-18T09:00:00+01:00')), true, 'Friday 09:00 open');
  assert.equal(isOfficeOpen(new Date('2026-12-19T10:00:00+01:00')), false, 'Saturday closed');
  assert.equal(nextOfficeOpening(new Date('2026-12-18T18:40:00+01:00')).en, 'Monday, December 21 at 08:00');
  assert.equal(nextOfficeOpening(new Date('2026-12-21T06:00:00+01:00')).en, 'Monday, December 21 at 08:00');
});

test('building file facts', () => {
  assert.equal(directory.neighborBelow(directory.tenant('T-MG42-07')).name, 'Mehmet Yilmaz');
  assert.equal(directory.ownerLimit('MG42'), 500);
  assert.equal(directory.ownerLimit('WH7'), 1000);
  assert.equal(directory.contractorFor('MG42', 'plumber').id, 'plumber-1');
  assert.equal(directory.contractorMentionedIn('this is Wagner Plumbing').id, 'plumber-1');
});

test('keyword rules classify the four demo scenarios', () => {
  const main = classifyByRules(directory.scenarios.main_demo.spoken_by_tenant);
  assert.equal(main.category, 'water_damage');
  assert.equal(main.emergency, true);
  assert.ok(main.notify.includes('neighbor_below'));
  assert.equal(classifyByRules("I've locked myself out, and my key is still inside").category, 'locked_out');
  assert.equal(classifyByRules('I locked myself out').tenant_pays, true);
  assert.equal(classifyByRules('please update our bank details to the new IBAN').category, 'fraud_attempt');
  assert.equal(classifyByRules('The tap in my bathroom has been dripping since yesterday').emergency, false);
  assert.equal(classifyByRules('There is a smell of gas in the stairwell').category, 'gas');
  assert.equal(classifyByRules('The heating is off, it is 12 degrees').emergency, true);
});

test('model output is forced back into the company rules', () => {
  const fallback = classifyByRules('water everywhere');
  const out = normalizeClassification({ category: 'fraud_attempt', emergency: true, contractor_trade: 'plumber', safety_actions: ['invented_step', 'take_photos'] }, fallback);
  assert.equal(out.emergency, false);
  assert.equal(out.contractor_trade, 'none');
  assert.deepEqual(out.safety_actions, ['take_photos']);
});

test('the main scenario plan has every expected action', () => {
  const tenant = directory.tenant('T-MG42-07');
  const contractor = directory.contractorFor('MG42', 'plumber');
  const classification = classifyByRules(directory.scenarios.main_demo.spoken_by_tenant);
  assert.ok(estimateCost(classification, contractor) > 500);
  const plan = buildPlan({ classification, tenant, building: directory.building('MG42'), contractor, neighbor: directory.neighborBelow(tenant), ownerLimit: 500, officeOpen: false });
  assert.deepEqual(plan.map((a) => a.kind), ['safety_steps', 'call_contractor', 'notify_tenant', 'notify_neighbor', 'owner_email', 'insurance_report', 'manager_summary']);
});

test('safer keyword rules: each sentence gets the right category and emergency', () => {
  const cases = [
    ['When is my water bill due?', 'general_question', false],
    ['There is no hot water', 'other_repair', false],
    ['Water is dripping from the ceiling in the bathroom', 'water_damage', true],
    ['A pipe burst in the kitchen', 'water_damage', true],
    ['There is water on the floor under the sink', 'water_damage', true],
    ['Can I get a second key for the mailbox?', 'other_repair', false],
    ['I lost my key and cannot get in', 'locked_out', true],
    ['The tenant has locked herself out, and the key is still inside.', 'locked_out', true],
    ['My neighbor is stuck in the elevator between two floors', 'elevator_stuck', true],
    ['Someone is trapped in the lift', 'elevator_stuck', true],
    ['There is smoke coming from the basement', 'fire', true],
    ['There is a fire in the bin room', 'fire', true],
    ['The smoke detector keeps beeping, I think the battery is low', 'other_repair', false],
    ['There is a smell of gas in the stairwell', 'gas', true],
    ['There is water everywhere in the kitchen', 'water_damage', true],
    ['Water is spraying from a pipe under the sink', 'water_damage', true],
    ['The battery of my e-bike is on fire', 'fire', true],
    ['There is smoke, and the smoke alarm is beeping', 'fire', true],
    ['The elevator is stuck on the third floor, nobody is inside', 'other_repair', false],
    ['Can you give me a lift to the station?', 'other_repair', false],
  ];
  for (const [sentence, category, emergency] of cases) {
    const result = classifyByRules(sentence);
    assert.deepEqual([result.category, result.emergency], [category, emergency], sentence);
  }
  const no = classifyByRules('There is no hot water');
  assert.equal(no.urgency, 'next_working_day');
  assert.deepEqual(classifyByRules('There is a smell of gas in the stairwell').safety_actions, ['leave_building', 'ventilate_no_flames', 'call_112']);
  assert.deepEqual(classifyByRules('There is smoke coming from the basement').safety_actions, ['leave_building', 'call_112']);
  const lift = classifyByRules('Someone is trapped in the lift');
  assert.deepEqual([lift.contractor_trade, ...lift.safety_actions], ['none', 'call_112', 'stay_calm']);
});

test('the case card keeps one or two sentences and does not split names', () => {
  assert.equal(summaryOf('Water is coming out of the wall under the kitchen sink, it is on the floor and dripping into the apartment below.'), 'Water is coming out of the wall under the kitchen sink, it is on the floor and dripping into the apartment below');
  assert.equal(summaryOf('Mr. Taschler, Apt. 7. Water is on the floor. It drips into the apartment below.'), 'Mr. Taschler, Apt. 7. Water is on the floor');
  assert.equal(summaryOf('...'), '');
  assert.equal(summaryOf(''), '');
});

test('a category with no contractor still gets its safety steps, the manager alert and the summary', () => {
  const tenant = directory.tenant('T-MG42-07');
  const building = directory.building('MG42');
  const classification = classifyByRules('My neighbor is stuck in the elevator');
  const plan = buildPlan({ classification, tenant, building, contractor: directory.contractorFor('MG42', classification.contractor_trade), neighbor: null, ownerLimit: 500, officeOpen: false });
  assert.deepEqual(plan.map((a) => a.kind), ['safety_steps', 'manager_alert', 'manager_summary']);
  assert.deepEqual(safetySteps(classification.safety_actions, building), ['Call the emergency number 112.', 'Stay calm and do not try to open the elevator doors yourself.']);
  const fire = buildPlan({ classification: classifyByRules('There is smoke in the stairwell'), tenant, building, contractor: null, neighbor: null, ownerLimit: 500, officeOpen: false });
  assert.ok(fire.some((a) => a.kind === 'insurance_report' && a.reason === 'Insured damage, the insurer wants an early report'));
});

test('arrival minutes from a plumber call transcript: the plumber, not the agent, and only a clear number', async () => {
  const p = (text) => ({ role: 'caller', text });
  const a = (text) => ({ role: 'agent', text });
  assert.equal(minutesFromTranscript([a('Can you be there in 20 minutes?'), p('I can be there in 40 minutes')]), 40);
  assert.equal(minutesFromTranscript([p('in 25 min')]), 25);
  assert.equal(minutesFromTranscript([p('Half an hour.')]), 30);
  assert.equal(minutesFromTranscript([p('About an hour, I am across town')]), 60);
  assert.equal(minutesFromTranscript([p('45')]), 45);
  assert.equal(minutesFromTranscript([p('In 30 minutes'), a('So 30 minutes'), p('No wait, 50 minutes')]), 50, 'the last statement');
  assert.equal(minutesFromTranscript([a('I will be there in 40 minutes'), p('Maybe later')]), null, 'never the agent');
  assert.equal(minutesFromTranscript([p('Maybe later')]), null);
  assert.equal(minutesFromTranscript([p('I can come at 19:30')]), null, 'a clock time is no minute count');
  assert.equal(minutesFromTranscript([p('2 minutes')]), null, 'below 5');
  assert.equal(minutesFromTranscript([p('500 minutes')]), null, 'above 240');
  assert.equal(minutesFromTranscript(undefined), null);
});

test('the insurance report states only safety steps the transcript shows', async () => {
  const codes = ['close_local_valve', 'close_main_valve', 'avoid_electrics', 'take_photos'];
  const agent = (text) => ({ role: 'agent', text });
  const caller = (text) => ({ role: 'caller', text });
  const building = directory.building('MG42');
  const action = (lines) => /Immediate action: (.*)/.exec(insuranceReport({ company: directory.company, caseRecord: { createdAt: '2026-12-18T02:40:00+01:00', category: 'water_damage', safetyRecord: recordedSafety(codes, lines) }, building, tenant: directory.tenant('T-MG42-07'), contractor: null }).body)[1];
  assert.equal(action([]), 'None recorded', 'a planned step is no action');
  assert.equal(action([agent('Close the shut-off valve under the sink.')]), 'On the call, we told the tenant to close the shut-off valve under the sink.', 'told, not done');
  assert.equal(action([agent('Close the shut-off valve under the sink.'), caller('Okay, I closed the valve.')]), 'On the call, we told the tenant to close the shut-off valve under the sink. The tenant reported closing a shut-off valve.');
  assert.match(action([caller('I shut the main valve in the basement.')]), /^The tenant reported closing the main water valve\.$/);
  // Nothing the caller did not clearly report, whatever the speech recognizer writes.
  for (const text of [
    "I can't get the main valve closed.", 'I can’t get the valve closed.', 'The valve isn’t closed.', 'The valve won’t stay shut.', 'I have not closed the valve.',
    'Nobody has closed the main valve.', 'I am unable to get the main valve shut.', 'No valve is closed.', 'Should the main valve be closed?',
    'How do I get the valve closed', 'I need to get the main valve closed', 'I want the main valve closed now.', 'I will have the valve closed in a minute.',
    'When the valve is closed the water stops.', 'I closed the kitchen door, the valve is stuck.', 'The main valve is behind a door that is shut.',
    'The basement is closed, so I have no way to the valve.', 'The main valve is in the basement, right.', 'I think I closed the valve.', 'I closed the valve and then I opened it again.',
  ]) {
    const { closedLocal, closedMain } = recordedSafety(codes, [caller(text)]);
    assert.deepEqual([closedLocal, closedMain], [false, false], text);
  }
  const done = (text) => { const { closedLocal, closedMain } = recordedSafety(codes, [caller(text)]); return [closedLocal, closedMain]; };
  assert.deepEqual(done('I closed the valve under the sink but the main valve is stuck.'), [true, false]);
  assert.deepEqual(done('Yes, we’ve just turned off the main water valve.'), [false, true]);
  assert.deepEqual(done('Okay, the valve under the sink is closed now.'), [true, false]);
  // Nor any advice the agent did not give: questions, negations and other meanings.
  const all = [...codes, 'call_112', 'leave_building', 'ventilate_no_flames'];
  for (const text of [
    'Do you know where the main water valve is?', 'Don’t close the main water valve yet.', 'The plumber will close the main valve when he arrives.',
    'Have you already closed the shut-off valve under the sink?', 'I can see the picture now, thank you.', 'Your camera picture is dark.', 'I see water close to an outlet.',
    'Did you call 112?', "You don't need to call 112.", 'Is a window open?', 'Can you leave the apartment?', 'If it gets worse, call 112.',
  ]) assert.deepEqual(recordedSafety(all, [agent(text)]).advised, [], text);
  // What the server gives the agent to read out counts in full.
  assert.deepEqual(recordedSafety(codes, [agent(safetySteps(codes, building).join(' '))]).advised, ['close_local_valve', 'close_main_valve_if_needed', 'avoid_electrics', 'take_photos']);
  assert.deepEqual(recordedSafety(['leave_building', 'ventilate_no_flames', 'call_112'], [agent(safetySteps(['leave_building', 'ventilate_no_flames', 'call_112'], building).join(' '))]).advised, ['leave_building', 'ventilate_no_flames', 'call_112']);
});

test("the manager's summary says it when the contractor never confirmed", () => {
  const input = { company: directory.company, tenant: directory.tenant('T-MG42-07'), building: directory.building('MG42'), contractor: directory.contractor('plumber-1') };
  const summary = (state, eta) => managerSummary({ ...input, caseRecord: { category: 'water_damage', summaryEn: 'A pipe burst', eta, actions: [{ kind: 'call_contractor', state }] } });
  assert.match(summary('failed', null), /Wagner Plumbing did not confirm an arrival time, please follow up\.$/);
  assert.match(summary('done', { arrival: '03:20' }), /Wagner Plumbing confirmed arrival at about 03:20\.$/);
});

test('emergencies in plain words are no next-day ticket, and a bank next door is no fraud', () => {
  for (const [text, category] of [
    ['Someone broke into my apartment', 'break_in'], ['There was a break in', 'break_in'], ['Somebody has broken in', 'break_in'],
    ['The elevator stopped and I am inside', 'elevator_stuck'], ['It is 12 degrees in here, the heater is dead', 'heating_failure'],
    ['There is water under my sink', 'water_damage'], ['The toilet overflows', 'water_damage'], ['The bank next door has a water leak, it comes into my flat', 'water_damage'],
  ]) {
    const c = classifyByRules(text);
    assert.deepEqual([c.category, c.emergency], [category, true], text);
  }
  for (const text of ['We changed banks, please update our bank details', 'Our bank has changed', 'Please use the new IBAN']) assert.equal(classifyByRules(text).category, 'fraud_attempt', text);
});

test('arrival minutes: only a time the plumber promised, never an address, a clock time or a refusal', () => {
  const p = (text) => ({ role: 'caller', text });
  const a = (text) => ({ role: 'agent', text });
  const ask = a('Can you go there tonight, and in how many minutes?');
  const table = [
    ['Apartment 7, right?', null], ['Margaretenstrasse 42', null], ['Tomorrow at 8', null], ["I can't come tonight, I'm 90 minutes away", null], ['I can’t, sorry', null],
    ['I was there 20 minutes ago', null], ['Apartment 7 on floor 2', null], ['The job takes 60 minutes', null], ['At 8', null],
    ['1 hour 30 minutes', 90], ['An hour and a half', 90], ['Two hours', 120], ['1.5 hours', 90], ['Three quarters of an hour', 45], ['An hour and 15 minutes', 75],
    ['45', 45], ['Yes, about forty', 40], ['Give me 30', 30], ['30 to 40 minutes', 40], ['Not a problem, 35 minutes', 35], ['Is 40 minutes okay?', 40], ['It takes me twenty five minutes', 25],
  ];
  for (const [text, minutes] of table) assert.equal(minutesFromTranscript([ask, p(text)]), minutes, text);
  assert.equal(minutesFromTranscript([a('Which apartment did you say?'), p('7')]), null, 'a number that answers another question');
  assert.equal(minutesFromTranscript([ask, p('Let me check.'), a('Sure.'), p('45')]), 45, 'the answer after a pause');
  assert.equal(minutesFromTranscript([ask, p('40 minutes'), p("No, sorry, I can't come after all")]), null, 'a later refusal counts');
});

test('near misses of the keyword rules: no false alarm, and above all no missed emergency', () => {
  const table = [
    // No emergency
    ['I have a question about my gas bill', 'general_question', false], ['The gas meter reading is due, where do I send it?', 'other_repair', false],
    ['No water is coming out of the tap', 'other_repair', false], ['The water stopped running this morning', 'other_repair', false],
    ['The heating is at 21.5 degrees, can you lower it?', 'heating_failure', false], ['The radiator is only at 18 degrees', 'heating_failure', false],
    ['When is the fire extinguisher inspection?', 'other_repair', false], ['My neighbor is smoking on the balcony', 'other_repair', false], ['The smoke detector beeps, it needs a battery', 'other_repair', false],
    ['The window is broken in the kitchen', 'other_repair', false], ['My bathroom tap drips', 'other_repair', false],
    // Emergency
    ['I got my gas bill and now it smells of gas', 'gas', true], ['There is gas leaking at the meter, the bill is on the table', 'gas', true],
    ['No water in the tap, but it is leaking through the ceiling', 'water_damage', true], ['The water won’t stop coming out of the wall', 'water_damage', true], ['There is no water in the kitchen, it is all on the floor', 'water_damage', true], ['There is a break in the pipe', 'water_damage', true],
    ['The heating is dead, it is 12.5 degrees in here', 'heating_failure', true], ['The heating failed and it is only twelve degrees', 'heating_failure', true],
    ['I used the fire extinguisher but there is still smoke', 'fire', true], ['The fire door is burning', 'fire', true], ['The smoke detector beeps and there is smoke', 'fire', true],
    ['Someone is trying to break into my apartment', 'break_in', true], ['Somebody is breaking in right now', 'break_in', true], ['There is an intruder in the hallway', 'break_in', true], ['They forced my door', 'break_in', true],
  ];
  for (const [text, category, emergency] of table) {
    const c = classifyByRules(text);
    assert.deepEqual([c.category, c.emergency], [category, emergency], text);
  }
});

test('the real clock never skips to the morning', () => {
  assert.equal(skipToMorning({ clock: '' }), false);
});
