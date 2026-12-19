import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, post, get, collectEvents, waitUntil, byKind } from './helpers.js';

// Mock mode end to end through the public HTTP and SSE API, against the local voice server stand-in.
let ctx;
before(async () => {
  ctx = await startApp({ mock: true, mockSpeed: 0.03 });
});
after(async () => {
  await ctx.app.close();
});

async function runScenario(scenario) {
  await post(ctx.base, '/api/reset');
  const { status, body } = await post(ctx.base, '/api/demo/run', { scenario });
  assert.equal(status, 200);
  const state = await waitUntil(async () => {
    const { body: s } = await get(ctx.base, '/api/state');
    return s.calls.length && s.calls.every((c) => ['ended', 'missed'].includes(c.status)) ? s : null;
  }, 30000, `${scenario} to finish`);
  return { state, caseRecord: state.cases.at(-1), tenantCall: state.calls.find((c) => c.id === body.call.id) };
}

test('main demo: the burst pipe runs end to end with live board updates', async () => {
  const events = collectEvents(ctx.base);
  const { state, caseRecord, tenantCall } = await runScenario('main_demo');
  await new Promise((r) => setTimeout(r, 150));
  await events.stop();

  // Case card, all facts from the building file
  assert.equal(caseRecord.category, 'water_damage');
  assert.equal(caseRecord.emergency, true);
  assert.equal(caseRecord.officeOpen, false);
  assert.equal(caseRecord.tenant.name, 'Nikolas Taschler');
  assert.equal(caseRecord.contractor.contact, 'Matthias Stadlinger');
  assert.equal(caseRecord.tenant.unit, 'Apt 7, 2nd floor');
  assert.equal(caseRecord.building.address, 'Margaretenstrasse 42, 1050 Vienna');
  assert.equal(caseRecord.building.policy, 'WH-2291-0042');
  assert.equal(caseRecord.building.deductible, 300);
  assert.equal(caseRecord.building.mainValve, 'Basement, door B, red wheel left of the meters');
  assert.ok(caseRecord.safety.some((s) => s.includes('Basement, door B, red wheel')));

  // The outbound plumber call wrote the arrival time back
  assert.equal(caseRecord.eta.minutes, 40);
  const plumberCall = state.calls.find((c) => c.role === 'contractor');
  assert.equal(plumberCall.contractorId, 'plumber-1');
  assert.ok(plumberCall.transcript.some((l) => l.role === 'contractor' && l.text.includes('40 minutes')));
  assert.deepEqual(plumberCall.tools.map((t) => t.name), ['confirm_arrival']);
  assert.deepEqual([tenantCall.channel, plumberCall.channel], ['scripted', 'scripted'], 'scripted replays say so');
  // Who did each step
  assert.equal(byKind(caseRecord, 'safety_steps').actor, 'Scripted replay');
  assert.equal(byKind(caseRecord, 'call_contractor').actor, 'Scripted replay');
  for (const kind of ['notify_tenant', 'notify_neighbor', 'owner_email', 'insurance_report', 'manager_summary']) assert.equal(byKind(caseRecord, kind).actor, 'Night Desk server', kind);
  assert.equal(state.timeline.find((e) => e.kind === 'text').actor, 'Night Desk server');
  assert.equal(state.tenantModel, 'Percept 1');
  assert.equal(state.reasoningModel, 'Grok 4.5');
  assert.equal(state.plumberModel, 'Grok Voice 3.0');
  assert.ok(state.timeline.some((e) => e.reason === 'Scripted plumber (replay)'));
  assert.ok(!state.timeline.some((e) => e.reason === 'Answered on the plumber line'));
  assert.ok(state.timeline.some((e) => e.title === 'Tenant call ended'));

  // Actions and their states
  assert.equal(byKind(caseRecord, 'call_contractor').state, 'done');
  assert.match(byKind(caseRecord, 'call_contractor').detail, /^Arrives at about \d\d:\d\d, in 40 minutes$/);
  assert.equal(byKind(caseRecord, 'notify_tenant').state, 'done');
  assert.match(byKind(caseRecord, 'notify_tenant').message.body, /40 minutes/);
  const neighbor = byKind(caseRecord, 'notify_neighbor');
  assert.equal(neighbor.state, 'done');
  assert.equal(neighbor.message.to, '+43 660 0000004');
  assert.match(neighbor.message.body, /Mr\. Yilmaz\. Water is leaking in the apartment above you, Apt 7\./);
  assert.equal(byKind(caseRecord, 'owner_email').state, 'waiting_approval');
  assert.match(byKind(caseRecord, 'owner_email').message.body, /^Dear Dr\. Berger,\n\nOn December 18 at \d\d:\d\d, our tenant Nikolas Taschler called us from Apt 7\./);
  assert.equal(byKind(caseRecord, 'insurance_report').state, 'waiting_approval');
  const report = byKind(caseRecord, 'insurance_report').message.body;
  assert.match(report, /Policy number: WH-2291-0042/);
  // The tenant closed the valve under the sink and never the main one, so the report says exactly that.
  assert.match(report, /Immediate action: On the call, we told the tenant to close the shut-off valve under the sink, to close the main water valve if the water kept coming, .*\. The tenant reported closing a shut-off valve\.\n/);
  assert.doesNotMatch(report, /reported closing .*main/);
  assert.match(report, /Deductible under the policy: €300/);
  assert.match(byKind(caseRecord, 'owner_email').reason, /^Estimate €[\d,]+ is above the owner's limit of €500$/);
  assert.deepEqual(caseRecord.safetyRecord, { advised: ['close_local_valve', 'close_main_valve_if_needed', 'avoid_electrics', 'take_photos'], closedLocal: true, closedMain: false });
  assert.match(report, /Documents: Photos from the tenant and the plumber's report to follow/);
  assert.equal(byKind(caseRecord, 'manager_summary').state, 'done');

  // Each tool ran once, although the stand-in sends every call in both documented event forms
  assert.deepEqual(tenantCall.tools.map((t) => t.name), ['lookup_tenant', 'create_case', 'call_contractor', 'notify_neighbor', 'draft_owner_email', 'draft_insurance_report']);

  // Transcript: tenant, agent and the arrival time pushed into the live call
  const agentLines = tenantCall.transcript.filter((l) => l.role === 'agent').map((l) => l.text);
  assert.ok(tenantCall.transcript.some((l) => l.role === 'caller' && l.text.includes('Water is coming out of the wall')));
  assert.ok(agentLines.some((t) => t.includes('main valve is in the basement')));
  assert.ok(agentLines.some((t) => t.includes('confirmed')));
  assert.ok(tenantCall.transcript.some((l) => l.role === 'system' && l.text.includes('40 minutes')));

  // The timeline logs time and reason for every step, in plain sentences
  assert.ok(state.timeline.some((e) => /^Matthias Stadlinger of Wagner Plumbing confirmed: \d\d:\d\d \(40 minutes\)$/.test(e.title)));
  assert.equal(state.timeline.find((e) => e.title.startsWith('Case ND-1001')).reason, 'Running water outside office hours is an emergency under the company rules.');
  assert.equal(caseRecord.summaryEn, 'Water is coming out of the wall under the kitchen sink, it is on the floor and dripping into the apartment below');
  assert.equal(state.timeline.find((e) => e.title.startsWith('Incoming call')).reason, 'After-hours line');
  assert.doesNotMatch(JSON.stringify(state), /\d min\b/, 'always minutes, never min');
  const titles = state.timeline.map((e) => e.title);
  for (const expected of ['Caller identified: Nikolas Taschler', 'Case ND-1001: Water damage, emergency', 'Calling Wagner Plumbing', 'Matthias Stadlinger of Wagner Plumbing confirmed: ', 'Arrival time texted to Nikolas Taschler', 'Neighbor below warned: Mehmet Yilmaz, Apt 4']) {
    assert.ok(titles.some((t) => t.startsWith(expected)), `timeline has "${expected}"`);
  }
  assert.ok(state.timeline.every((e) => e.at && e.title));
  assert.ok(state.timeline.filter((e) => e.kind !== 'call').every((e) => e.reason || e.kind === 'case'), 'steps carry a reason');

  // The event stream showed the plumber call planned or running before it was done
  assert.ok(events.frames.length >= 5, `frames: ${events.frames.length}`);
  const states = events.frames.map((f) => f.cases.at(-1)).filter(Boolean).map((c) => byKind(c, 'call_contractor')?.state);
  assert.ok(states.includes('planned') || states.includes('running'));
  assert.equal(states.at(-1), 'done');

  // One click each approves the drafts, a second click is refused, and the case closes
  for (const kind of ['owner_email', 'insurance_report']) {
    const { status, body } = await post(ctx.base, `/api/cases/${caseRecord.id}/actions/${byKind(caseRecord, kind).id}/approve`);
    assert.equal(status, 200);
    assert.equal(body.action.state, 'done');
    assert.ok(body.action.approvedAt);
  }
  assert.equal((await post(ctx.base, `/api/cases/${caseRecord.id}/actions/${byKind(caseRecord, 'owner_email').id}/approve`)).status, 409);
  const { body: closed } = await get(ctx.base, '/api/state');
  assert.equal(closed.cases.at(-1).status, 'closed');
  assert.equal(byKind(closed.cases.at(-1), 'owner_email').actor, 'Eva Lindner');
  assert.equal(closed.timeline.find((e) => e.kind === 'approval').actor, 'Eva Lindner');
  assert.equal(closed.tenantModel, 'Percept 1', 'the model names survive');
  assert.equal(closed.timeline.at(-1).title, 'Case closed');
  // The manager approves in the morning: the demo clock skips the night, and the log says so with the same clock.
  const vienna = (at) => new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit' });
  const skip = closed.timeline.filter((e) => e.kind === 'clock');
  assert.deepEqual(skip.map((e) => [e.title, vienna(e.at)]), [['The next morning', '07:25']]);
  for (const e of closed.timeline.filter((x) => ['approval', 'closed'].includes(x.kind))) assert.equal(vienna(e.at), '07:25', e.title);

  // Everything the board, the phones and the drafts show is English
  assert.doesNotMatch(JSON.stringify(closed), /[äöüßÄÖÜ]|\bTop \d|Hausverwaltung|Installateur|Versicherung|Sehr geehrte|\bUhr\b|\bGerman\b/);
});

test('backup: locked out calls the locksmith and warns about the cost', async () => {
  const { caseRecord, tenantCall } = await runScenario('locked_out');
  assert.equal(caseRecord.category, 'locked_out');
  assert.equal(caseRecord.contractorId, 'locksmith-1');
  assert.equal(caseRecord.eta.minutes, 25);
  assert.match(byKind(caseRecord, 'cost_warning').message.body, /We have called Mayr Locksmiths for you\..*€180 callout fee/);
  assert.match(byKind(caseRecord, 'notify_tenant').message.body, /will be with you at about \d\d:\d\d, in around 25 minutes/);
  assert.equal(byKind(caseRecord, 'owner_email'), undefined, 'no owner email, the tenant pays');
  assert.ok(tenantCall.transcript.some((l) => l.role === 'agent' && l.text.startsWith('Night Desk for Danube View')));
  const { body: after } = await get(ctx.base, '/api/state');
  assert.ok(after.timeline.some((e) => e.reason === 'Scripted locksmith (replay)'), 'the scripted contractor is named by its trade');
});

test('backup: the scam call is refused and flagged, nothing is called or sent', async () => {
  const { state, caseRecord } = await runScenario('scam_call');
  assert.equal(caseRecord.category, 'fraud_attempt');
  assert.deepEqual(caseRecord.flags, ['fraud']);
  assert.equal(caseRecord.tenant, null);
  assert.equal(state.calls.filter((c) => c.role === 'contractor').length, 0);
  assert.match(byKind(caseRecord, 'manager_alert').detail, /Wagner Plumbing back on the number on file, \+43 660 0000201/);
  assert.ok(state.timeline.some((e) => e.kind === 'fraud'));
  // Pressure is part of the scam ("It is urgent"): still one flag, one alert and the first report.
  assert.equal(state.timeline.filter((e) => e.title === 'Manager alerted').length, 1);
  assert.ok(!state.timeline.some((e) => /^(Added to the case|Case raised)/.test(e.title)));
  assert.doesNotMatch(caseRecord.summaryEn, /urgent/);
  // The caller is not on file, so the log doesn't call them a tenant.
  assert.ok(state.timeline.some((e) => e.title === 'Call ended'));
  assert.ok(!state.timeline.some((e) => /Tenant call ended/.test(`${e.title} ${e.reason}`)));
});

test('backup: a dripping tap becomes a ticket for the morning, no night call', async () => {
  const { state, caseRecord } = await runScenario('dripping_tap');
  assert.equal(caseRecord.emergency, false);
  assert.equal(state.calls.filter((c) => c.role === 'contractor').length, 0);
  assert.equal(byKind(caseRecord, 'ticket').state, 'done');
  assert.match(byKind(caseRecord, 'notify_tenant').message.body, /on Friday, December 18 at 08:00/);
});

test('voice platform webhook: phone number plus transcript runs the whole case', async () => {
  await post(ctx.base, '/api/reset');
  const { status, body } = await post(ctx.base, '/api/intake', { phone: ctx.config.liveTenantPhone, transcript: 'Water is coming out of the wall under my kitchen sink and dripping into the apartment below.' });
  assert.equal(status, 200);
  assert.equal(body.category, 'water_damage');
  assert.ok(body.safety_steps.length >= 3);
  assert.equal(body.tenant.name, 'Nikolas Taschler');
  const state = await waitUntil(async () => {
    const { body: s } = await get(ctx.base, '/api/state');
    return s.cases[0]?.eta ? s : null;
  }, 20000, 'an arrival time');
  const caseRecord = state.cases[0];
  assert.equal(byKind(caseRecord, 'notify_neighbor').state, 'done');
  assert.equal(byKind(caseRecord, 'owner_email').state, 'waiting_approval');
  assert.equal(byKind(caseRecord, 'notify_tenant').state, 'done');
});

test('the generic tool endpoint runs one tool, and tools out of order get a hint', async () => {
  await post(ctx.base, '/api/reset');
  const { body } = await post(ctx.base, '/api/tools/lookup_tenant', { args: { phone: '+43 660 0000012' } });
  assert.equal(body.result.found, true);
  assert.equal(body.result.name, 'Lena Novak');
  const early = await post(ctx.base, '/api/tools/call_contractor', { args: {} });
  assert.equal(early.body.result.status, 'no_case');
});

test('reset clears the board', async () => {
  await post(ctx.base, '/api/demo/run', { scenario: 'dripping_tap' });
  await post(ctx.base, '/api/reset');
  const { body } = await get(ctx.base, '/api/state');
  assert.deepEqual([body.cases.length, body.calls.length, body.timeline.length], [0, 0, 0]);
});
