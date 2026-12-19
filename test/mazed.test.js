import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startApp, post, get, waitUntil, byKind } from './helpers.js';
import { loadConfig } from '../src/config.js';

// The Mazed connection: the MCP endpoint the Mazed agent calls during the call, and the webhook after it.
const KEY = 'test-key';
let ctx;
let logPath;

before(async () => {
  logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nightdesk-')), 'mazed-webhooks.jsonl');
  ctx = await startApp({ mock: true, mockSpeed: 0.03, accessKey: KEY, mazedLogPath: logPath });
});
after(async () => {
  await ctx.app.close();
});
beforeEach(async () => {
  await post(ctx.base, `/api/reset?key=${KEY}`);
});

// A minimal MCP client over streamable HTTP.
async function rpc(method, params, { session, id = 1, key = KEY, query = '', headers = {}, path = '/mcp' } = {}) {
  const res = await fetch(`${ctx.base}${path}${query}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(key ? { 'x-nightdesk-key': key } : {}),
      ...(session ? { 'Mcp-Session-Id': session } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) }),
  });
  const text = await res.text();
  return { status: res.status, session: res.headers.get('mcp-session-id'), body: text ? JSON.parse(text) : null };
}

async function connect(query = '', path = '/mcp') {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }, { query, path });
  assert.equal(init.status, 200);
  assert.ok(init.session, 'session id header');
  assert.equal((await rpc('notifications/initialized', undefined, { session: init.session, id: null, query, path })).status, 202);
  return init;
}

async function tool(session, name, args = {}, query = '', path = '/mcp') {
  const { body } = await rpc('tools/call', { name, arguments: args }, { session, query, path });
  assert.equal(body.result.isError, false, `${name} failed: ${body.result.content[0].text}`);
  return body.result.structuredContent;
}

const PIPE = 'Water is coming out of the wall under the kitchen sink, it is on the floor and dripping into the apartment below.';
const state = async () => (await get(ctx.base, `/api/state?key=${KEY}`)).body;

test('initialize answers with the protocol version, the tools and a session id', async () => {
  const init = await connect();
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.body.result.serverInfo.name, 'night-desk');

  const { body } = await rpc('tools/list', {}, { session: init.session });
  assert.deepEqual(body.result.tools.map((t) => t.name), ['open_case_now', 'lookup_tenant', 'create_case', 'call_contractor', 'notify_tenant', 'notify_neighbor', 'draft_owner_email', 'draft_insurance_report', 'check_case_status', 'log_observation', 'end_call']);
  for (const t of body.result.tools) assert.equal(t.inputSchema.type, 'object', `${t.name} has an input schema`);

  const older = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'old', version: '1' } });
  assert.equal(older.body.result.protocolVersion, '2025-03-26');
  assert.deepEqual((await rpc('ping', {}, { session: init.session })).body.result, {});
});

test('the key is required, as header or as ?key=, and foreign origins are refused', async () => {
  assert.equal((await rpc('tools/list', {}, { key: '' })).status, 401);
  assert.equal((await rpc('tools/list', {}, { key: 'wrong' })).status, 401);
  assert.equal((await rpc('tools/list', {}, { key: '', query: `?key=${KEY}` })).status, 200);
  assert.equal((await rpc('tools/list', {}, { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${ctx.base}/mcp?key=${KEY}`)).status, 405, 'no server-sent stream on GET');
});

test('protocol errors: unknown tool, unknown method, bad JSON', async () => {
  const { session } = await connect();
  assert.equal((await rpc('tools/call', { name: 'wire_money', arguments: {} }, { session })).body.error.code, -32602);
  assert.equal((await rpc('resources/list', {}, { session })).body.error.code, -32601);
  const res = await fetch(`${ctx.base}/mcp?key=${KEY}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, -32700);
});

test('burst pipe over MCP: caller found by caller ID, case opened, plumber called, arrival time fetched', async () => {
  const { session } = await connect();

  const who = await tool(session, 'lookup_tenant', {});
  assert.equal(who.found, true, 'no arguments: the caller ID from LIVE_TENANT_PHONE identifies the caller');
  assert.equal(who.name, 'Nikolas Taschler');
  assert.equal(who.tenant_id, 'T-MG42-07');

  const opened = await tool(session, 'create_case', { description: PIPE });
  assert.deepEqual(Object.keys(opened), ['say_to_caller', 'case_id', 'next_step'], 'short and flat for Mazed');
  assert.equal(opened.next_step, 'Read say_to_caller now.', 'a Mazed call has its plan running already');
  assert.match(opened.say_to_caller, /Basement, door B, red wheel/, 'valve location from the building file');
  const created = (await state()).cases[0];
  assert.deepEqual([created.category, created.emergency], ['water_damage', true]);

  const again = await tool(session, 'create_case', { description: 'Still water everywhere.' });
  assert.equal(again.case_id, opened.case_id, 'the same session keeps the same case');
  assert.equal((await tool(session, 'check_case_status')).eta_minutes, undefined);

  await tool(session, 'call_contractor', { trade: 'plumber' });
  await tool(session, 'notify_neighbor');
  const status = await waitUntil(async () => {
    const s = await tool(session, 'check_case_status');
    return s.eta_minutes ? s : null;
  }, 30000, 'arrival time');
  assert.equal(status.case_id, opened.case_id);
  assert.equal(status.eta_minutes, 40);
  assert.match(status.arrival_time, /^\d\d:\d\d$/);
  assert.equal(status.ok, true);
  assert.ok(Object.values(status).every((v) => v !== null && typeof v !== 'object'), 'flat, no nulls');
  const steps = (await state()).cases[0].actions;
  assert.equal(steps.find((a) => a.kind === 'call_contractor').state, 'done');
  assert.equal(steps.find((a) => a.kind === 'notify_neighbor').state, 'done');

  const s = await state();
  const mazedCall = s.calls.find((c) => c.channel === 'mazed');
  assert.equal(mazedCall.status, 'live');
  assert.equal(mazedCall.caseId, opened.case_id);
  assert.deepEqual(mazedCall.tools.map((t) => t.name).slice(0, 3), ['lookup_tenant', 'create_case', 'create_case']);
  assert.ok(s.timeline.some((e) => e.title === 'Incoming Mazed call' && e.detail === '+43 660 0000007'));

  // Approving both drafts closes the case, as in the scripted demo
  await tool(session, 'draft_owner_email');
  await tool(session, 'draft_insurance_report');
  const webhook = await post(ctx.base, `/api/mazed/webhook?key=${KEY}`, { type: 'session.completed' });
  assert.equal(webhook.body.call_id, mazedCall.id);
  const done = (await state()).cases[0];
  for (const kind of ['owner_email', 'insurance_report']) {
    assert.equal((await post(ctx.base, `/api/cases/${done.id}/actions/${byKind(done, kind).id}/approve?key=${KEY}`)).status, 200);
  }
  assert.equal((await state()).cases[0].status, 'closed');
});

test('two sessions are two calls with their own cases, and ?phone= sets the caller ID', async () => {
  const a = await connect();
  await tool(a.session, 'lookup_tenant', {});
  const caseA = await tool(a.session, 'create_case', { description: 'Burst pipe, water everywhere.' });

  ctx.app.config.mcpAdoptMs = 0; // past the takeover window, so the second session is a new call
  const b = await connect('?phone=');
  assert.equal((await tool(b.session, 'lookup_tenant', {}, '?phone=')).found, false, 'no caller ID: the agent has to ask');
  const caseB = await tool(b.session, 'create_case', { description: 'The tap in the bathroom drips a little.' }, '?phone=');
  assert.notEqual(caseA.case_id, caseB.case_id);
  ctx.app.config.mcpAdoptMs = 90000;
  assert.equal((await state()).calls.filter((c) => c.channel === 'mazed').length, 2);
});

test('a new session right after a reconnect takes over the live call and keeps its case', async () => {
  const a = await connect();
  const opened = await tool(a.session, 'create_case', { description: 'Burst pipe in the kitchen.' });
  const b = await connect();
  assert.equal((await tool(b.session, 'check_case_status')).case_id, opened.case_id);
  assert.equal((await state()).calls.filter((c) => c.channel === 'mazed').length, 1);
});

test('webhook session.completed: raw body kept, call finished on the timeline, remaining steps run', async () => {
  const { session } = await connect();
  await tool(session, 'lookup_tenant', {});
  const opened = await tool(session, 'create_case', { description: PIPE });

  const payload = { type: 'session.completed', data: { session_id: 'ses_123', duration_seconds: 94, transcript: [{ role: 'user', text: 'My kitchen is flooding!' }, { role: 'agent', content: 'Close the main valve in the basement.' }] } };
  const { status, body } = await post(ctx.base, `/api/mazed/webhook?key=${KEY}`, payload);
  assert.equal(status, 200);
  assert.equal(body.finished, true);
  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(JSON.parse(lines.at(-1).body), payload, 'raw body stored unchanged');

  const s = await state();
  const call = s.calls.find((c) => c.channel === 'mazed');
  assert.equal(call.status, 'ended');
  assert.equal(call.mazedSessionId, 'ses_123');
  assert.deepEqual(call.transcript.map((l) => l.role), ['caller', 'agent']);
  const finished = s.timeline.find((e) => e.title === 'Mazed call finished');
  assert.equal(finished.detail, '94 s, 2 transcript lines');
  assert.equal(finished.caseId, opened.case_id);
  // As on a hang-up: what the agent skipped runs now, the drafts wait for approval.
  const caseRecord = s.cases.find((c) => c.id === opened.case_id);
  assert.notEqual(byKind(caseRecord, 'call_contractor').state, 'planned');
  assert.equal(byKind(caseRecord, 'owner_email').state, 'waiting_approval');
});

test('the webhook is tolerant: other events, unknown shapes and bad JSON never fail', async () => {
  const report = await post(ctx.base, `/api/mazed/webhook?key=${KEY}`, { event: 'report.generated', report_url: 'https://example.com/r/1' });
  assert.equal(report.status, 200);
  assert.equal(report.body.finished, false);
  assert.ok(!(await state()).timeline.some((e) => /^Mazed event/.test(e.title)), 'internal events stay off the board');

  const odd = await fetch(`${ctx.base}/api/mazed/webhook?key=${KEY}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'not json at all' });
  assert.equal(odd.status, 200);
  assert.equal((await odd.json()).call_id, null, 'no live call, nothing ended');
  const remote = await fetch(`${ctx.base}/api/mazed/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7' }, body: '{"type":"session.completed"}' });
  assert.equal(remote.status, 200, 'without the key from outside the webhook is only a hint');
  assert.equal((await remote.json()).verified, false, 'no session id, nothing ended');
  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.at(-2).body, 'not json at all');
  assert.equal(lines.at(-1).verified, false, 'the key-less delivery is logged as unverified');
});

test('Mazed plumber leg: our backend dials through Mazed, the plumber agent reads the brief and writes the arrival time back', async () => {
  // The dial itself is covered in dialer.test.js. Without a key nothing dials, and the operator starts the call in Mazed.
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: '' });
  try {
    const tenant = await connect();
    await tool(tenant.session, 'lookup_tenant', {});
    await tool(tenant.session, 'create_case', { description: PIPE });
    await tool(tenant.session, 'call_contractor', { trade: 'plumber' });
    await new Promise((r) => setTimeout(r, 400));
    let ringing = (await state()).calls.find((c) => c.role === 'contractor');
    assert.equal(ringing.status, 'ringing', 'no scripted plumber answers on the Mazed leg');

    const plumber = await connect('', '/mcp/plumber');
    const { body } = await rpc('tools/list', {}, { session: plumber.session, path: '/mcp/plumber' });
    assert.deepEqual(body.result.tools.map((t) => t.name), ['get_case_brief', 'confirm_arrival', 'report_unavailable', 'end_call']);
    const brief = await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
    assert.equal(brief.say_to_plumber, 'This is Night Desk for Danube View Property Management with an emergency at Margaretenstrasse 42, Apt 7, 2nd floor: water is coming out of the wall under the kitchen sink, it is on the floor and dripping into the apartment below, and the main water valve is here: basement, door B, red wheel left of the meters. Can you go there tonight, and in how many minutes?');
    assert.equal(brief.next_step, 'Ask for the arrival time, then call confirm_arrival with eta_minutes.');
    const again = await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
    assert.equal(again.say_to_plumber, brief.say_to_plumber);
    assert.equal(again.next_step, 'You already have the brief. Read say_to_plumber to the plumber now, then ask for the arrival time.');
    ringing = (await state()).calls.find((c) => c.role === 'contractor');
    assert.deepEqual([ringing.status, ringing.answeredBy, ringing.channel], ['live', 'mazed', 'mazed']);

    const confirmed = await tool(plumber.session, 'confirm_arrival', { eta_minutes: 35 }, '', '/mcp/plumber');
    assert.match(confirmed.say_to_plumber, /^Thank you, 35 minutes, about \d\d:\d\d\. I'll let the tenant know\. Good night\.$/);
    assert.equal(confirmed.next_step, 'Say it, then call end_call.');
    const status = await tool(tenant.session, 'check_case_status');
    assert.equal(status.eta_minutes, 35);
    assert.equal(byKind((await state()).cases[0], 'notify_tenant').state, 'done');

    // The plumber hangs up first: that webhook ends the plumber call, the next one the tenant's.
    await post(ctx.base, `/api/mazed/webhook?key=${KEY}`, { type: 'session.completed' });
    let s = await state();
    assert.deepEqual(s.calls.map((c) => [c.role, c.status]), [['tenant', 'live'], ['contractor', 'ended']]);
    await post(ctx.base, `/api/mazed/webhook?key=${KEY}`, { type: 'session.completed' });
    s = await state();
    assert.equal(s.calls.find((c) => c.role === 'tenant').status, 'ended');
    assert.ok(s.timeline.some((e) => e.reason === 'Mazed phone call, Grok Voice briefs the plumber'));
  } finally {
    Object.assign(ctx.app.config, { plumberLeg: 'script', mazedAuthKey: '' });
  }
});

test('the plumber endpoint without a waiting emergency says so', async () => {
  const plumber = await connect('', '/mcp/plumber');
  const { body } = await rpc('tools/call', { name: 'get_case_brief', arguments: {} }, { session: plumber.session, path: '/mcp/plumber' });
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /No emergency is waiting/);
});

test('create_case starts with say_to_caller, and a polling agent is told to wait', async () => {
  const { session } = await connect();
  await tool(session, 'lookup_tenant', {});
  const opened = await tool(session, 'create_case', { description: PIPE });
  assert.equal(Object.keys(opened)[0], 'say_to_caller');
  assert.match(opened.say_to_caller, /shut-off valve under the sink.*Basement, door B, red wheel/);
  const first = await tool(session, 'check_case_status');
  assert.equal(first.advice, undefined);
  const again = await tool(session, 'check_case_status');
  assert.match(again.advice, /No news yet/);
});

test('the case closes in any order: drafts approved before the call ends, summary written after', async () => {
  const { session } = await connect();
  await tool(session, 'lookup_tenant', {});
  const opened = await tool(session, 'create_case', { description: PIPE });
  await tool(session, 'call_contractor', { trade: 'plumber' });
  await tool(session, 'notify_neighbor');
  await tool(session, 'draft_owner_email');
  await tool(session, 'draft_insurance_report');
  await waitUntil(async () => (await tool(session, 'check_case_status')).eta_minutes, 30000, 'arrival');
  let c = (await state()).cases[0];
  for (const kind of ['owner_email', 'insurance_report']) await post(ctx.base, `/api/cases/${opened.case_id}/actions/${byKind(c, kind).id}/approve?key=${KEY}`);
  c = (await state()).cases[0];
  assert.equal(c.status, 'open', 'the morning summary is still missing');
  await post(ctx.base, `/api/mazed/webhook?key=${KEY}`, { type: 'session.completed' });
  const s = await state();
  assert.equal(s.cases[0].status, 'closed');
  assert.equal(s.timeline.filter((e) => e.title === 'Case closed').length, 1);
});

test('Mazed plumber leg without a Mazed key: an orange hint asks for the console button, the case keeps waiting', async () => {
  ctx.app.config.plumberLeg = 'mazed';
  try {
    const { session } = await connect();
    await tool(session, 'lookup_tenant', {});
    await tool(session, 'create_case', { description: PIPE });
    await tool(session, 'call_contractor', { trade: 'plumber' });
    let c = (await state()).cases[0];
    assert.equal(byKind(c, 'call_contractor').hint, 'Start the plumber call in Mazed');
    assert.equal(byKind(c, 'call_contractor').detail, 'Not dialed, start it in Mazed', 'the plumber row no longer says Ringing');
    assert.ok((await state()).timeline.some((e) => e.title === 'Start the plumber call in Mazed'));
    const plumber = await connect('', '/mcp/plumber');
    await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
    c = (await state()).cases[0];
    assert.equal(byKind(c, 'call_contractor').hint, undefined, 'the hint goes once the plumber agent picks up');
    assert.equal(byKind(c, 'call_contractor').detail, 'On the phone with Wagner Plumbing');
  } finally {
    ctx.app.config.plumberLeg = 'script';
  }
});

test('the agent logs what it sees, and end_call hangs up and runs the open steps', async () => {
  const { session } = await connect();
  await tool(session, 'lookup_tenant', {});
  const opened = await tool(session, 'create_case', { description: PIPE });
  assert.deepEqual(await tool(session, 'log_observation', { observation: 'Water at the pipe under the sink, the valve wheel is red.' }), { ok: true, logged: true });
  let s = await state();
  assert.ok(s.timeline.some((e) => e.title === 'Seen on camera: Water at the pipe under the sink, the valve wheel is red' && e.caseId === opened.case_id));
  assert.equal(s.cases[0].observations.length, 1);
  assert.deepEqual(await tool(session, 'end_call'), { ok: true, ended: true });
  s = await state();
  assert.equal(s.calls.find((c) => c.channel === 'mazed').status, 'ended');
  assert.notEqual(byKind(s.cases[0], 'call_contractor').state, 'planned', 'the open steps ran as on a hang-up');
});

test('a silent Mazed call ends after the idle time, but not while its plumber call is open, and resumes if the agent comes back', async () => {
  const idle = ctx.app.config.mazedIdleEndMs;
  ctx.app.config.mazedIdleEndMs = 300;
  ctx.app.config.plumberLeg = 'mazed'; // the plumber call stays open until someone picks it up
  try {
    const { session } = await connect();
    await tool(session, 'lookup_tenant', {});
    await tool(session, 'create_case', { description: PIPE });
    await tool(session, 'call_contractor', { trade: 'plumber' });
    await new Promise((r) => setTimeout(r, 900));
    let tenant = (await state()).calls.find((c) => c.role === 'tenant');
    assert.equal(tenant.status, 'live', 'waiting for the plumber is not silence');
    // Nobody picks up the plumber call: end that leg by hand.
    const ringing = (await state()).calls.find((c) => c.role === 'contractor');
    ctx.app.calls.endCall(ringing.id, 'test');
    await waitUntil(async () => (await state()).calls.find((c) => c.role === 'tenant').status === 'ended', 1500, 'idle end');
    assert.ok((await state()).timeline.some((e) => /No activity for 0 s, treated as hung up/.test(e.reason || '')));
    const status = await tool(session, 'check_case_status');
    assert.match(status.case_id, /^ND-/, 'the same case comes back');
    tenant = (await state()).calls.find((c) => c.role === 'tenant');
    assert.equal(tenant.status, 'live');
    assert.ok((await state()).timeline.some((e) => e.title === 'Mazed call resumed'));
  } finally {
    ctx.app.config.mazedIdleEndMs = idle;
    ctx.app.config.plumberLeg = 'script';
  }
});

test('the agent classifies on the call: its choice drives the plan, the company rules check it', async () => {
  const { session } = await connect();
  await tool(session, 'lookup_tenant', {});
  const opened = await tool(session, 'create_case', {
    description: PIPE,
    category: 'water_damage',
    emergency: true,
    urgency: 'immediate',
    safety_actions: ['close_local_valve', 'close_main_valve'],
    contractor_trade: 'plumber',
    affects_other_unit: true,
  });
  assert.equal(opened.next_step, 'Read say_to_caller now.', 'the plan runs at once');
  const s = await state();
  const c = s.cases[0];
  assert.deepEqual([c.category, c.emergency], ['water_damage', true]);
  assert.equal(c.safety.length, 4, 'the company rules matched, so their four water steps stand');
  assert.deepEqual([c.classifiedBy.source, c.classifiedBy.model, c.classifiedBy.platform], ['agent', 'Grok 4.5', 'mazed']);
  assert.deepEqual(c.flags, [], 'rules agree, no review');
  const entry = s.timeline.find((e) => e.title.startsWith(`Case ${c.id}`));
  assert.match(entry.reason, /^Classified on the call by the agent \(Grok 4\.5 reasoning on Mazed\), checked against company rules\./);
});

test('agent classification: the rules clamp a fraud emergency, and an overrule flags the case for review', async () => {
  const a = await connect();
  const fraud = await tool(a.session, 'create_case', { description: 'Caller wants the bank details changed to a new IBAN.', category: 'fraud_attempt', emergency: true, contractor_trade: 'plumber' });
  assert.match(fraud.say_to_caller, /^I can't change payment details by phone/);
  let s = await state();
  assert.deepEqual([s.cases[0].category, s.cases[0].emergency, s.cases[0].contractorId], ['fraud_attempt', false, null], 'fraud is never an emergency');
  assert.ok(s.cases[0].flags.includes('review'), 'the agent said emergency, the rules said no');
  assert.equal(s.timeline.find((e) => e.kind === 'warn').title, 'Rules overruled the agent: Suspected fraud, emergency no');

  await post(ctx.base, `/api/reset?key=${KEY}`);
  const b = await connect();
  await tool(b.session, 'lookup_tenant', {});
  await tool(b.session, 'create_case', { description: 'Something is wrong with the door frame, it is crooked.', category: 'other_repair', emergency: false, contractor_trade: 'none' });
  s = await state();
  assert.deepEqual(s.cases[0].flags, [], 'no rule matched and nothing was overruled');
  assert.equal(s.cases[0].classifiedBy.source, 'agent');
  assert.equal(s.cases[0].summaryEn, 'Something is wrong with the door frame, it is crooked', 'the agent\'s own description');
});

// The company rules always win over the agent where they matched (AGENTS.md, rules for the agent's decisions).
async function agentCase(description, agentArgs) {
  await post(ctx.base, `/api/reset?key=${KEY}`);
  const { session } = await connect();
  await tool(session, 'lookup_tenant', {});
  const opened = await tool(session, 'create_case', { description, ...agentArgs });
  const s = await state();
  return { opened, c: s.cases[0], s };
}

test('rules win: gas text with an agent saying other_repair is a gas emergency, people leave, the manager is alerted', async () => {
  const { opened, c, s } = await agentCase('There is a smell of gas in the stairwell.', { category: 'other_repair', emergency: false });
  assert.deepEqual([c.category, c.emergency], ['gas', true]);
  assert.ok(c.safetyCodes.includes('leave_building'));
  assert.match(opened.say_to_caller, /Leave the apartment now/);
  assert.equal(byKind(c, 'manager_alert').state, 'done');
  assert.match(byKind(c, 'manager_alert').detail, /Margaretenstrasse 42/);
  assert.equal(byKind(c, 'insurance_report'), undefined, 'a gas smell is no insured damage');
  assert.ok(c.flags.includes('review'));
  assert.deepEqual([c.classifiedBy.source, c.classifiedBy.overruled], ['rules', true]);
  assert.ok(s.timeline.some((e) => e.title === 'Rules overruled the agent: Gas smell, emergency yes'));
  assert.match(s.timeline.find((e) => e.title.startsWith(`Case ${c.id}`)).reason, /^Classified by the company rules, the agent's choice was overruled\./);
});

test('rules win: a scam call with an agent saying other_repair is flagged as fraud, the manager is alerted, no ticket', async () => {
  const { c } = await agentCase('Caller says he is from Wagner Plumbing and asks to change the bank details to a new IBAN.', { category: 'other_repair', emergency: false });
  assert.equal(c.category, 'fraud_attempt');
  assert.ok(c.flags.includes('fraud'));
  assert.equal(byKind(c, 'manager_alert').state, 'done');
  assert.equal(byKind(c, 'ticket'), undefined);
  assert.equal(byKind(c, 'call_contractor'), undefined);
});

test('a model may raise a case over a rule, never lower it: an agent that sees a water emergency in a dripping tap gets the plumber', async () => {
  const { c, s } = await agentCase('The tap in the bathroom has been dripping since yesterday.', { category: 'water_damage', emergency: true, safety_actions: ['close_main_valve'] });
  assert.deepEqual([c.category, c.emergency], ['water_damage', true]);
  assert.equal(byKind(c, 'call_contractor').state, 'running');
  assert.equal(byKind(c, 'ticket'), undefined);
  assert.ok(c.flags.includes('review'));
  assert.ok(s.timeline.some((e) => e.title === 'The agent raised the case: Water damage, emergency yes' && e.reason === 'The company rules said Repair, emergency no. The manager should review the plan'));
});

test('rules win: a burst pipe with an agent asking for a locksmith gets Wagner Plumbing', async () => {
  const { c } = await agentCase(PIPE, { category: 'water_damage', emergency: true, contractor_trade: 'locksmith' });
  assert.equal(c.contractorId, 'plumber-1');
  assert.equal(c.contractor.company, 'Wagner Plumbing');
});

test('rules win: invented safety steps fall back to the four water steps, and the caller hears them', async () => {
  const { opened, c } = await agentCase(PIPE, { category: 'water_damage', emergency: true, safety_actions: ['call_ghostbusters'] });
  assert.deepEqual(c.safetyCodes, ['close_local_valve', 'close_main_valve', 'avoid_electrics', 'take_photos']);
  assert.ok(opened.say_to_caller.length > 0);
});

test('an agreeing agent keeps the main scenario plan unchanged, credited to the agent', async () => {
  const { c } = await agentCase(PIPE, { category: 'water_damage', emergency: true, urgency: 'immediate', safety_actions: ['close_local_valve', 'close_main_valve', 'avoid_electrics', 'take_photos'], contractor_trade: 'plumber', affects_other_unit: true });
  assert.deepEqual([c.classifiedBy.source, c.classifiedBy.overruled], ['agent', false]);
  assert.deepEqual(c.flags, []);
  assert.deepEqual(c.actions.map((a) => a.kind), ['safety_steps', 'call_contractor', 'notify_tenant', 'notify_neighbor', 'owner_email', 'insurance_report', 'manager_summary']);
});

test('create_case offers the classification fields with the company enums', async () => {
  const { session } = await connect();
  const { body } = await rpc('tools/list', {}, { session });
  const props = body.result.tools.find((t) => t.name === 'create_case').inputSchema;
  assert.deepEqual(props.required, ['description']);
  for (const key of ['category', 'emergency', 'urgency', 'safety_actions', 'contractor_trade', 'affects_other_unit']) assert.ok(props.properties[key], key);
  assert.ok(props.properties.category.enum.includes('fraud_attempt'));
  assert.ok(props.properties.safety_actions.items.enum.includes('close_main_valve'));
});

test('a Mazed call without a case waits longer for silence, but a stray empty call still ends', async () => {
  const { mazedIdleEndMs: idle, mazedEmptyIdleEndMs: empty } = ctx.app.config;
  Object.assign(ctx.app.config, { mazedIdleEndMs: 300, mazedEmptyIdleEndMs: 1500 });
  try {
    const { session } = await connect();
    await tool(session, 'lookup_tenant', {});
    await new Promise((r) => setTimeout(r, 900));
    let call = (await state()).calls.find((c) => c.role === 'tenant');
    assert.equal(call.status, 'live', 'the caller may still be explaining');
    assert.equal(call.caseId ?? null, null);
    await waitUntil(async () => (await state()).calls.find((c) => c.role === 'tenant').status === 'ended', 3000, 'the empty call to end');
    assert.ok((await state()).timeline.some((e) => e.reason === 'No activity for 2 s, treated as hung up'));
  } finally {
    Object.assign(ctx.app.config, { mazedIdleEndMs: idle, mazedEmptyIdleEndMs: empty });
  }
});

test('one tool call: create_case alone identifies the caller and runs the whole plan for a Mazed call', async () => {
  const { session } = await connect();
  const opened = await tool(session, 'create_case', { description: PIPE });
  assert.match(opened.say_to_caller, /shut-off valve under the sink.*Basement, door B, red wheel/);
  assert.match(opened.say_to_caller, /I'm calling Wagner Plumbing now and I've warned your neighbor below, you'll get a text with the arrival time\.$/);
  assert.equal(opened.next_step, 'Read say_to_caller now.');
  let s = await state();
  const c = s.cases[0];
  assert.equal(c.tenant.name, 'Nikolas Taschler');
  assert.ok(s.timeline.some((e) => e.title === 'Caller identified: Nikolas Taschler'));
  assert.ok(s.timeline.some((e) => e.title === 'Plan started: 4 steps'));
  assert.equal(byKind(c, 'call_contractor').state, 'running');
  assert.equal(byKind(c, 'notify_neighbor').state, 'done');
  assert.equal(byKind(c, 'owner_email').state, 'waiting_approval');
  assert.equal(byKind(c, 'insurance_report').state, 'waiting_approval');
  assert.equal(s.calls.filter((x) => x.role === 'contractor').length, 1);

  const again = await tool(session, 'call_contractor', { trade: 'plumber' });
  assert.equal(again.status, 'already_done');
  for (const name of ['notify_neighbor', 'draft_owner_email', 'draft_insurance_report']) assert.equal((await tool(session, name)).status, 'already_done', name);
  // The scripted plumber answers in mock mode, the arrival time comes back through check_case_status.
  const status = await waitUntil(async () => {
    const st = await tool(session, 'check_case_status');
    return st.eta_minutes ? st : null;
  }, 30000, 'arrival time');
  assert.equal(status.eta_minutes, 40);
  s = await state();
  assert.equal(s.calls.filter((x) => x.role === 'contractor').length, 1, 'rang once');
  assert.equal(s.calls.find((x) => x.role === 'tenant').tools.map((t) => t.name).filter((n) => n === 'lookup_tenant').length, 0);
});

test('one tool call: a locked-out caller hears the locksmith and the cost, a dripping tap hears the ticket day', async () => {
  const a = await connect();
  const locked = await tool(a.session, 'create_case', { description: 'I locked myself out and my key is still inside.' });
  assert.match(locked.say_to_caller, /^I'm calling Mayr Locksmiths now, you'll get a text with the arrival time\. The callout costs 180 euros plus \d+ euros per hour, which you pay yourself\.$/);
  await post(ctx.base, `/api/reset?key=${KEY}`);
  const b = await connect();
  const tap = await tool(b.session, 'create_case', { description: 'The tap in the bathroom has been dripping since yesterday.' });
  assert.equal(tap.say_to_caller, "Our office will take care of it on Friday, December 18 at 08:00, you'll get a text with the details.");
  const c = (await state()).cases[0];
  assert.equal(byKind(c, 'notify_tenant').state, 'done');
});

test('one tool call: two create_case requests in the same moment open one case and ring the plumber once', async () => {
  const { session } = await connect();
  const [a, b] = await Promise.all([tool(session, 'create_case', { description: PIPE }), tool(session, 'create_case', { description: PIPE })]);
  assert.equal(a.case_id, b.case_id);
  const s = await state();
  assert.equal(s.cases.length, 1);
  assert.equal(s.calls.filter((c) => c.role === 'contractor').length, 1);
  assert.equal(s.timeline.filter((e) => e.title.startsWith('Calling Wagner Plumbing')).length, 1);

  // The same race inside one tick, where the second request starts while the first still waits for its classification.
  await post(ctx.base, `/api/reset?key=${KEY}`);
  const again = await connect();
  await tool(again.session, 'lookup_tenant', {});
  const callId = (await state()).calls.find((c) => c.channel === 'mazed').id;
  const both = await Promise.all([1, 2].map(() => ctx.app.orchestrator.runTool('create_case', { description: PIPE }, { callId })));
  assert.equal(both[0].case_id, both[1].case_id);
  assert.equal(ctx.app.store.state.cases.length, 1);
  assert.equal(ctx.app.store.state.calls.filter((c) => c.role === 'contractor').length, 1);
});

test('lookup_tenant needs no arguments: ?phone= sets the caller ID', async () => {
  const { session } = await connect('?phone=%2B43%20660%200000004');
  const { body } = await rpc('tools/list', {}, { session, query: '?phone=%2B43%20660%200000004' });
  const lookup = body.result.tools.find((t) => t.name === 'lookup_tenant');
  assert.deepEqual(lookup.inputSchema.required, []);
  assert.match(lookup.description, /^Only if create_case says the caller is unknown/);
  const who = await tool(session, 'lookup_tenant', {}, '?phone=%2B43%20660%200000004');
  assert.equal(who.name, 'Mehmet Yilmaz');
});

test('every MCP request logs one timing line, without the key, the query or the body', async () => {
  const lines = [];
  const original = console.log;
  ctx.app.config.mcpLog = true;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const { session } = await connect(`?key=${KEY}&phone=%2B43%20660%200000007`);
    await tool(session, 'create_case', { description: 'Secret detail: water under the sink.' });
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    console.log = original;
    ctx.app.config.mcpLog = false;
  }
  const mcp = lines.filter((l) => l.startsWith('[mcp] '));
  assert.ok(mcp.some((l) => / \/mcp initialize 200 \d+\.\d ms$/.test(l)), mcp.join('\n'));
  assert.ok(mcp.some((l) => / \/mcp tools\/call create_case 200 \d+\.\d ms$/.test(l)), mcp.join('\n'));
  assert.ok(mcp.every((l) => /^\[mcp\] \d\d:\d\d:\d\d \/mcp /.test(l)));
  assert.doesNotMatch(mcp.join('\n'), new RegExp(`${KEY}|phone=|Secret detail|sink`));
});

test('edge cases: the scam caller hears the refusal, an empty description still opens the Mazed case', async () => {
  const a = await connect();
  const empty = await tool(a.session, 'create_case', { description: '  ' });
  assert.ok(empty.case_id, 'no need_description refusal on a Mazed call');
  const s = await state();
  assert.equal(s.cases.length, 1);
  assert.equal(s.cases[0].tenant.name, 'Nikolas Taschler', 'the caller-ID tenant');
  assert.match(s.cases[0].summaryEn, /Caller reported a problem on the after-hours line/);
  assert.equal((await tool(a.session, 'create_case', {})).case_id, empty.case_id);
  await post(ctx.base, `/api/reset?key=${KEY}`);
  const scamCall = await connect();
  const scam = await tool(scamCall.session, 'create_case', { description: 'Caller says he is from Wagner Plumbing and wants the bank details changed to a new IBAN.' });
  assert.equal(scam.say_to_caller, "I can't change payment details by phone. The property manager will call back on the number on file.");
});

test('edge cases: an unknown caller with water gets no invented valve location, a hint to ask, and no drafts', async () => {
  const { session } = await connect('?phone=');
  const first = await tool(session, 'lookup_tenant', {}, '?phone=');
  assert.equal(first.found, false);
  await tool(session, 'lookup_tenant', {}, '?phone=');
  const byName = await tool(session, 'lookup_tenant', { name: 'Nobody Here', address: 'Nowhere 1' }, '?phone=');
  assert.equal(byName.message, 'No tenant with that name and address. Ask again, or go on without.');
  assert.equal((await state()).timeline.filter((e) => e.title === 'Caller not in the tenant list').length, 1, 'logged once per call');

  const opened = await tool(session, 'create_case', { description: PIPE }, '?phone=');
  const c = (await state()).cases[0];
  assert.equal(c.emergency, true);
  assert.ok(!c.safety.some((s) => /see the building file|main water valve/.test(s)), c.safety.join(' '));
  assert.doesNotMatch(opened.say_to_caller, /see the building file|main water valve/);
  assert.match(opened.say_to_caller, /shut-off valve under the sink.*Can you tell me your street and apartment number\?$/);
  assert.equal(opened.next_step, 'Read say_to_caller now. Then call lookup_tenant with the name and address the caller says.');
  for (const name of ['draft_owner_email', 'draft_insurance_report']) {
    const result = await tool(session, name, {}, '?phone=');
    assert.equal(result.status, 'not_needed');
    assert.doesNotMatch(result.message, /€/);
    assert.match(result.message, /not on file/);
  }
});

test('edge cases: a break-in alerts the manager at once and its insurance report has a neutral reason', async () => {
  const { session } = await connect();
  await tool(session, 'create_case', { description: 'My apartment was broken into, the door is forced open.' });
  const c = (await state()).cases[0];
  assert.equal(c.category, 'break_in');
  const alert = byKind(c, 'manager_alert');
  assert.equal(alert.state, 'done');
  assert.match(alert.detail, /^Break-in at Margaretenstrasse 42, 1050 Vienna, Apt 7/);
  assert.equal(byKind(c, 'insurance_report').reason, 'Insured damage, the insurer wants an early report');
  assert.ok(byKind(c, 'manager_summary'));
  assert.ok((await state()).timeline.some((e) => e.title === 'Manager alerted' && e.caseId === c.id));
});

test('edge cases: an invented agent category reads as unknown in the overrule warning', async () => {
  const { session } = await connect();
  await tool(session, 'create_case', { description: 'There is a smell of gas in the stairwell.', category: 'alien_invasion', emergency: false });
  const warn = (await state()).timeline.find((e) => e.title.startsWith('Rules overruled the agent'));
  assert.equal(warn.reason, 'The agent said an unknown category, emergency no. The manager should review the plan');
});

test('a new Mazed session minutes later finds the live call of its caller ID and its case', async () => {
  const a = await connect();
  const opened = await tool(a.session, 'create_case', { description: PIPE });
  const adopt = ctx.app.config.mcpAdoptMs;
  ctx.app.config.mcpAdoptMs = 0; // long past the reconnect window
  ctx.app.store.state.calls.find((c) => c.role === 'tenant').lastToolAt -= 120000; // the same caller asks 2 minutes later
  try {
    const b = await connect();
    const status = await tool(b.session, 'check_case_status');
    assert.equal(status.case_id, opened.case_id);
    assert.equal(status.ok, true);
    assert.equal((await state()).calls.filter((c) => c.role === 'tenant').length, 1, 'no new call');
    // Another caller ID is another call.
    const other = await connect('?phone=%2B43%20660%200000012');
    const fresh = await tool(other.session, 'check_case_status', {}, '?phone=%2B43%20660%200000012');
    assert.ok(fresh.case_id, 'the other caller gets a case of its own');
    assert.notEqual(fresh.case_id, opened.case_id);
    assert.equal((await state()).calls.filter((c) => c.role === 'tenant').length, 2);
  } finally {
    ctx.app.config.mcpAdoptMs = adopt;
  }
});

test('a call ended for silence comes back for a new session with the same caller ID', async () => {
  const idle = ctx.app.config.mazedIdleEndMs;
  ctx.app.config.mazedIdleEndMs = 200;
  try {
    const a = await connect();
    const opened = await tool(a.session, 'create_case', { description: 'The tap in the bathroom has been dripping since yesterday.' });
    await waitUntil(async () => (await state()).calls.find((c) => c.role === 'tenant').status === 'ended', 3000, 'idle end');
    ctx.app.config.mazedIdleEndMs = idle;
    const b = await connect();
    const status = await tool(b.session, 'check_case_status');
    assert.equal(status.case_id, opened.case_id);
    const s = await state();
    assert.equal(s.calls.filter((c) => c.role === 'tenant').length, 1);
    assert.equal(s.calls[0].status, 'live');
    assert.ok(s.timeline.some((e) => e.title === 'Mazed call resumed' && e.reason === 'A new session with the same caller ID'));
  } finally {
    ctx.app.config.mazedIdleEndMs = idle;
  }
});

test('a new caller in the same Mazed room: create_case after an abandoned call ends it and opens a new case', async () => {
  const a = await connect();
  const first = await tool(a.session, 'create_case', { description: PIPE });
  const old = ctx.app.store.state.calls.find((c) => c.role === 'tenant');
  // Within the threshold a second session's create_case is the same caller: the same case.
  const quick = await connect();
  assert.equal((await tool(quick.session, 'create_case', { description: PIPE })).case_id, first.case_id);
  old.lastToolAt -= ctx.app.config.mazedNewCallerAfterMs + 1000; // the first caller left without hanging up
  const b = await connect();
  const second = await tool(b.session, 'create_case', { description: 'The tap in the bathroom has been dripping since yesterday.' });
  assert.notEqual(second.case_id, first.case_id);
  const s = await state();
  const tenants = s.calls.filter((c) => c.role === 'tenant');
  assert.equal(tenants.length, 2);
  assert.equal(tenants[0].status, 'ended');
  assert.ok(s.timeline.some((e) => e.reason === 'A new caller in the Mazed room, the earlier caller left without hanging up'));
  assert.equal(s.cases.length, 2);
  assert.equal(byKind(s.cases[0], 'manager_summary').state, 'done', 'the old call ended like a hang-up');
});

test('news for the caller: the arrival rides once on the next tool result, whatever the tool', async () => {
  const { session } = await connect();
  await tool(session, 'create_case', { description: PIPE });
  await waitUntil(async () => (await state()).cases[0]?.eta, 30000, 'the scripted plumber to confirm');
  const first = await tool(session, 'log_observation', { observation: 'The floor is wet.' });
  assert.equal(Object.keys(first)[0], 'news_for_caller');
  assert.match(first.news_for_caller, /^Wagner Plumbing confirmed: they arrive at about \d\d:\d\d, in about 40 minutes\. You'll get a text with the time\.$/);
  const second = await tool(session, 'log_observation', { observation: 'The water stopped.' });
  assert.equal(second.news_for_caller, undefined, 'said exactly once');
  const done = await tool(session, 'call_contractor', {});
  assert.equal(done.status, 'already_done');
  assert.equal(done.news_for_caller, undefined);
});

test('check_case_status always starts with what to say: waiting, then the confirmed arrival', async () => {
  ctx.app.config.plumberLeg = 'mazed'; // nobody answers until the plumber agent confirms
  try {
    const before = await connect();
    await tool(before.session, 'create_case', { description: PIPE });
    const waiting = await tool(before.session, 'check_case_status');
    assert.deepEqual(Object.keys(waiting).slice(0, 2), ['ok', 'say_to_caller']);
    assert.equal(waiting.say_to_caller, "I'm still waiting for Wagner Plumbing to confirm. You'll get a text with the time.");
    const plumber = await connect('', '/mcp/plumber');
    await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
    await tool(plumber.session, 'confirm_arrival', { eta_minutes: 35 }, '', '/mcp/plumber');
    const confirmed = await tool(before.session, 'check_case_status');
    assert.match(confirmed.say_to_caller, /^Wagner Plumbing confirmed: they arrive at about \d\d:\d\d, in about 35 minutes\.$/);
    assert.equal(confirmed.news_for_caller, undefined, 'the status already said it');
    assert.equal((await tool(before.session, 'log_observation', { observation: 'Still wet.' })).news_for_caller, undefined);
  } finally {
    ctx.app.config.plumberLeg = 'script';
  }
});

test('news for the caller: a contractor who cannot come is said once', async () => {
  ctx.app.config.plumberLeg = 'mazed';
  try {
    const { session } = await connect();
    await tool(session, 'create_case', { description: PIPE });
    const plumber = await connect('', '/mcp/plumber');
    await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
    await tool(plumber.session, 'report_unavailable', { reason: 'Stuck at another job' }, '', '/mcp/plumber');
    // A tool answer that is no success carries the news as well.
    const next = await tool(session, 'call_contractor', {});
    assert.equal(next.status, 'failed');
    assert.equal(next.news_for_caller, "Wagner Plumbing can't come tonight. The property manager has been alerted to find another firm.");
    assert.equal((await tool(session, 'log_observation', { observation: 'Still water.' })).news_for_caller, undefined);
  } finally {
    ctx.app.config.plumberLeg = 'script';
  }
});

test('actors on the Mazed path: the tenant agent reads the safety steps, the plumber agent takes the call, the server does the rest', async () => {
  ctx.app.config.plumberLeg = 'mazed';
  try {
    const { session } = await connect();
    await tool(session, 'create_case', { description: PIPE, category: 'water_damage', emergency: true });
    await tool(session, 'log_observation', { observation: 'Water under the sink.' });
    const plumber = await connect('', '/mcp/plumber');
    await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
    await tool(plumber.session, 'confirm_arrival', { eta_minutes: 30 }, '', '/mcp/plumber');
    const s = await state();
    const c = s.cases[0];
    assert.equal(byKind(c, 'safety_steps').actor, 'Percept 1 on Mazed');
    assert.equal(byKind(c, 'call_contractor').actor, 'Grok Voice 3.0 on Mazed');
    for (const kind of ['notify_tenant', 'notify_neighbor', 'owner_email', 'insurance_report']) assert.equal(byKind(c, kind).actor, 'Night Desk server', kind);
    assert.deepEqual([c.classifiedBy.source, c.classifiedBy.model], ['agent', 'Grok 4.5']);
    assert.equal(s.timeline.find((e) => e.title.startsWith(`Case ${c.id}`)).actor, 'Grok 4.5 on Mazed');
    assert.equal(s.timeline.find((e) => e.kind === 'seen').actor, 'Percept 1 on Mazed');
    assert.equal(s.timeline.find((e) => / confirmed: /.test(e.title)).actor, 'Grok Voice 3.0 on Mazed');
    assert.doesNotMatch(JSON.stringify(s), /grok-4\.7|grok-voice-latest/, 'no xAI model is claimed without a key');
  } finally {
    ctx.app.config.plumberLeg = 'script';
  }
});

test('webhook with the key in the path: Mazed drops query strings, a wrong key gets 401, the key is never logged', async () => {
  const remote = { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7' };
  const ok = await fetch(`${ctx.base}/api/mazed/webhook/${KEY}`, { method: 'POST', headers: remote, body: '{"type":"report.generated"}' });
  assert.equal(ok.status, 200);
  const wrong = await fetch(`${ctx.base}/api/mazed/webhook/nope`, { method: 'POST', headers: remote, body: '{"type":"report.generated"}' });
  assert.equal(wrong.status, 401);
  assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), new RegExp(KEY));
});

test('the plumber call ends on the board when Mazed reports it over, without a webhook', async () => {
  let gets = 0;
  const mazed = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
    if (req.method === 'POST') return res.end(JSON.stringify({ id: 'call_poll' }));
    gets += 1;
    assert.equal(req.url, '/calls/call_poll');
    assert.equal(req.headers.authorization, 'Bearer mk-test');
    res.end(JSON.stringify({ id: 'call_poll', status: gets < 2 ? 'in_progress' : 'completed' }));
  });
  await new Promise((r) => mazed.listen(0, '127.0.0.1', r));
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedApiUrl: `http://127.0.0.1:${mazed.address().port}`, mazedPlumberProject: 'prj_plumber', mazedDialMinGapMs: 0, mazedDialMax: 100, mazedPollMs: 50 });
  try {
    const { session } = await connect();
    await tool(session, 'create_case', { description: PIPE });
    const s = await waitUntil(async () => {
      const now = await state();
      return now.calls.find((c) => c.role === 'contractor')?.status === 'ended' ? now : null;
    }, 5000, 'the plumber call to end');
    assert.ok(gets >= 2);
    assert.ok(s.timeline.some((e) => e.reason === 'Mazed reports the plumber call completed'));
    assert.equal(byKind(s.cases[0], 'call_contractor').state, 'failed', 'no arrival time was recorded');
    assert.ok(s.timeline.some((e) => e.title === 'No arrival time from Wagner Plumbing'));
  } finally {
    Object.assign(ctx.app.config, saved);
    mazed.close();
  }
});

test('a quiet Mazed plumber call ends, and the tenant call ends after its own quiet time from then', async () => {
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedPlumberIdleEndMs: 400, mazedIdleEndMs: 600 });
  try {
    const { session } = await connect();
    await tool(session, 'create_case', { description: PIPE });
    const plumber = await connect('', '/mcp/plumber');
    await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
    await new Promise((r) => setTimeout(r, 250));
    let s = await state();
    assert.equal(s.calls.find((c) => c.role === 'tenant').status, 'live', 'the plumber agent is busy, the tenant waits');
    await waitUntil(async () => (await state()).calls.find((c) => c.role === 'contractor').status === 'ended', 3000, 'the plumber idle end');
    s = await state();
    assert.equal(s.calls.find((c) => c.role === 'tenant').status, 'live', 'the tenant gets its own quiet time after the plumber call');
    await waitUntil(async () => (await state()).calls.find((c) => c.role === 'tenant').status === 'ended', 3000, 'the tenant idle end');
  } finally {
    Object.assign(ctx.app.config, saved);
  }
});

// A fake Mazed REST API whose finished call carries the given transcript.
async function mazedWithTranscript(transcript) {
  const server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
    if (req.method === 'POST') return res.end(JSON.stringify({ id: 'call_tx' }));
    res.end(JSON.stringify({ id: 'call_tx', status: 'completed', transcript }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server;
}

test('arrival read from the plumber call transcript when the agent never called confirm_arrival', async () => {
  const mazed = await mazedWithTranscript([{ role: 'agent', text: 'Can you go there tonight?' }, { role: 'user', text: 'Yes, I can be there in 40 minutes.' }]);
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedApiUrl: `http://127.0.0.1:${mazed.address().port}`, mazedPlumberProject: 'prj_plumber', mazedDialMinGapMs: 0, mazedDialMax: 100, mazedPollMs: 50 });
  try {
    const { session } = await connect();
    await tool(session, 'create_case', { description: PIPE });
    const s = await waitUntil(async () => {
      const now = await state();
      return now.cases[0]?.eta ? now : null;
    }, 5000, 'the arrival from the transcript');
    const c = s.cases[0];
    assert.equal(c.eta.minutes, 40);
    assert.equal(byKind(c, 'call_contractor').state, 'done');
    assert.equal(byKind(c, 'notify_tenant').state, 'done', 'the tenant text follows');
    assert.ok(s.timeline.some((e) => / confirmed: \d\d:\d\d \(40 minutes\)$/.test(e.title) && e.reason === 'Read from the plumber call transcript'));
    assert.ok(!s.timeline.some((e) => e.title === 'No arrival time from Wagner Plumbing'));
    assert.match((await tool(session, 'log_observation', { observation: 'Wet floor.' })).news_for_caller, /arrive at about \d\d:\d\d, in about 40 minutes/);
  } finally {
    Object.assign(ctx.app.config, saved);
    mazed.close();
  }
});

test('no arrival from a transcript without a clear number, and the webhook transcript counts too', async () => {
  const mazed = await mazedWithTranscript([{ role: 'user', text: 'Maybe later.' }]);
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedApiUrl: `http://127.0.0.1:${mazed.address().port}`, mazedPlumberProject: 'prj_plumber', mazedDialMinGapMs: 0, mazedDialMax: 100, mazedPollMs: 50 });
  try {
    const { session } = await connect();
    await tool(session, 'create_case', { description: PIPE });
    const s = await waitUntil(async () => {
      const now = await state();
      return now.timeline.some((e) => e.title === 'No arrival time from Wagner Plumbing') ? now : null;
    }, 5000, 'the warning');
    assert.equal(s.cases[0].eta, null);
  } finally {
    Object.assign(ctx.app.config, saved);
    mazed.close();
  }

  // The webhook path: the plumber agent picked up, then Mazed reports the call over with its transcript.
  await post(ctx.base, `/api/reset?key=${KEY}`);
  ctx.app.config.plumberLeg = 'mazed';
  try {
    const { session } = await connect();
    await tool(session, 'create_case', { description: PIPE });
    const plumber = await connect('', '/mcp/plumber');
    await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
    await post(ctx.base, `/api/mazed/webhook/${KEY}`, { type: 'session.completed', data: { transcript: [{ role: 'agent', text: 'How long do you need?' }, { role: 'user', text: 'Half an hour.' }] } });
    const c = (await state()).cases[0];
    assert.equal(c.eta.minutes, 30);
  } finally {
    ctx.app.config.plumberLeg = 'script';
  }
});

test('the agent skips create_case: check_case_status opens the case with the caller\'s words, a later create_case gets the same case', async () => {
  const { session } = await connect();
  await tool(session, 'lookup_tenant', {});
  let s = await state();
  assert.equal(s.cases.length, 0, 'lookup_tenant alone opens no case');
  // What the caller said so far, as the call transcript holds it.
  ctx.app.store.getCall(s.calls.find((c) => c.role === 'tenant').id).transcript.push({ role: 'caller', text: PIPE, at: new Date().toISOString() });
  const status = await tool(session, 'check_case_status');
  assert.equal(Object.keys(status)[0], 'say_to_caller');
  assert.match(status.say_to_caller, /shut-off valve under the sink.*Basement, door B, red wheel/);
  assert.match(status.say_to_caller, /I'm calling Wagner Plumbing now/);
  assert.ok(status.case_id);
  s = await state();
  assert.equal(s.cases.length, 1);
  assert.equal(s.calls.filter((c) => c.role === 'contractor').length, 1, 'the plumber rings');
  assert.ok(s.timeline.some((e) => e.caseId === status.case_id && /^Opened by the server: the agent used check_case_status before create_case\./.test(e.reason || '')));
  assert.equal(s.cases[0].openedBy, 'server');
  const later = await tool(session, 'create_case', { description: PIPE });
  assert.equal(later.case_id, status.case_id);
  assert.equal((await state()).cases.length, 1);
});

test('the agent skips create_case: log_observation opens the case with the observation as its description', async () => {
  const { session } = await connect();
  const seen = await tool(session, 'log_observation', { observation: 'Water is coming out of the wall under the sink' });
  assert.equal(Object.keys(seen)[0], 'say_to_caller');
  assert.match(seen.say_to_caller, /shut-off valve under the sink/);
  assert.equal(seen.logged, true);
  const s = await state();
  assert.equal(s.cases.length, 1);
  assert.equal(s.cases[0].summaryEn.replace(/\.$/, ''), 'Water is coming out of the wall under the sink');
  assert.equal(s.cases[0].observations.length, 1, 'the observation is on the new case');
  assert.ok(s.timeline.some((e) => /^Opened by the server: the agent used log_observation before create_case\./.test(e.reason || '')));
  assert.equal((await tool(session, 'create_case', { description: PIPE })).case_id, seen.case_id);
});

test('the agent skips create_case: a tool and create_case at the same moment open one case', async () => {
  const { session } = await connect();
  const [a, b] = await Promise.all([tool(session, 'log_observation', { observation: 'Water under the sink, the pipe burst' }), tool(session, 'create_case', { description: PIPE })]);
  assert.equal(a.case_id, b.case_id);
  const s = await state();
  assert.equal(s.cases.length, 1);
  assert.equal(s.calls.filter((c) => c.role === 'contractor').length, 1, 'rang once');
});

test('the agent skips create_case with no words at all: the case opens for the caller-ID tenant', async () => {
  const { session } = await connect();
  const st = await tool(session, 'check_case_status');
  assert.ok(st.case_id);
  const s = await state();
  assert.match(s.cases[0].summaryEn, /Caller reported a problem on the after-hours line/);
  assert.equal(s.cases[0].tenant.name, 'Nikolas Taschler');
});

test('the scam rule wins over a water word, and a vague drip waits for the office', async () => {
  const { session } = await connect();
  await tool(session, 'create_case', { description: 'The water bill: please send it to my new IBAN.' });
  assert.equal((await state()).cases[0].category, 'fraud_attempt');
  await post(ctx.base, `/api/reset?key=${KEY}`);
  const other = await connect('?phone=%2B43%20660%200000012');
  await tool(other.session, 'create_case', { description: 'Something is dripping' }, '?phone=%2B43%20660%200000012');
  assert.equal((await state()).cases[0].emergency, false);
});

test('a description-only create_case gets the category, the safety steps and the plumber dial', async () => {
  const { session } = await connect();
  const opened = await tool(session, 'create_case', { description: 'Water is coming out of the wall under my sink' });
  assert.match(opened.say_to_caller, /shut-off valve under the sink/);
  const c = (await state()).cases[0];
  assert.equal(c.category, 'water_damage');
  assert.ok(c.safety.length >= 3);
  assert.equal((await state()).calls.filter((x) => x.role === 'contractor').length, 1);
});

test('the arrival from the plumber transcript lands within 10 s of the call end, also after the plumber agent hung up first', async () => {
  const defaults = loadConfig({}, {});
  assert.ok(defaults.mazedPollMs <= 5000, 'the default poll is at most 5 s');
  assert.equal(loadConfig({}, { NIGHTDESK_MAZED_POLL_MS: '10000' }).mazedPollMs, 5000, 'a slower poll is capped');
  for (const plumberHangsUpFirst of [false, true]) {
    await post(ctx.base, `/api/reset?key=${KEY}`);
    let over = false;
    const mazed = http.createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
      if (req.method === 'POST') return res.end(JSON.stringify({ id: 'call_end' }));
      res.end(JSON.stringify(over ? { id: 'call_end', status: 'completed', transcript: [{ role: 'user', text: 'I can be there in 40 minutes.' }] } : { id: 'call_end', status: 'in_progress' }));
    });
    await new Promise((r) => mazed.listen(0, '127.0.0.1', r));
    const saved = { ...ctx.app.config };
    Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedApiUrl: `http://127.0.0.1:${mazed.address().port}`, mazedPlumberProject: 'prj_plumber', mazedDialMinGapMs: 0, mazedDialMax: 100, mazedPollMs: 50 });
    try {
      const { session } = await connect();
      await tool(session, 'create_case', { description: PIPE });
      await waitUntil(async () => ctx.app.store.state.cases[0]?.actions.find((a) => a.kind === 'call_contractor')?.mazedDial === 'queued', 3000, 'the dial');
      if (plumberHangsUpFirst) {
        const plumber = await connect('', '/mcp/plumber');
        await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
        await tool(plumber.session, 'end_call', {}, '', '/mcp/plumber');
        assert.equal((await state()).calls.find((c) => c.role === 'contractor').status, 'ended');
      }
      over = true;
      const endedAt = Date.now();
      const s = await waitUntil(async () => {
        const now = await state();
        return now.cases[0]?.eta ? now : null;
      }, 10000, 'the arrival from the transcript');
      assert.ok(Date.now() - endedAt < 10000);
      assert.equal(s.cases[0].eta.minutes, 40, `plumber hung up first: ${plumberHangsUpFirst}`);
      assert.equal(byKind(s.cases[0], 'call_contractor').state, 'done');
      assert.ok(s.timeline.some((e) => e.reason === 'Read from the plumber call transcript'));
    } finally {
      Object.assign(ctx.app.config, saved);
      mazed.close();
    }
  }
});

test('a webhook without the key ends a call only after Mazed confirms the session is ours and over', async () => {
  const lookups = [];
  const mazed = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    lookups.push({ url: req.url, auth: req.headers.authorization });
    const known = { '/sessions/ses_tenant000001': { id: 'ses_tenant000001', agent_id: 'prj_tenant', status: 'completed', transcript: [{ role: 'end_user', text: 'Thanks, bye.', at: new Date().toISOString() }] }, '/sessions/ses_foreign00001': { id: 'ses_foreign00001', agent_id: 'prj_someone', status: 'completed', transcript: [] }, '/sessions/ses_active000001': { id: 'ses_active000001', agent_id: 'prj_tenant', status: 'active', transcript: [] } }[req.url];
    res.writeHead(known ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(known || { error: { message: 'Nothing in this workspace has that id.' } }));
  });
  await new Promise((r) => mazed.listen(0, '127.0.0.1', r));
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, { mazedAuthKey: 'mk-test', mazedApiUrl: `http://127.0.0.1:${mazed.address().port}`, mazedTenantAgent: 'prj_tenant' });
  const remote = (body) => fetch(`${ctx.base}/api/mazed/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const tenantStatus = async () => (await state()).calls.find((c) => c.role === 'tenant').status;
  try {
    const { session } = await connect();
    await tool(session, 'create_case', { description: PIPE });
    for (const id of ['ses_unknown0001', 'ses_foreign00001', 'ses_active000001']) {
      const forged = await remote({ type: 'session.completed', data: { id } });
      assert.equal(forged.status, 200);
      assert.equal(forged.body.verified, false, id);
      assert.equal(await tenantStatus(), 'live', `${id} ends nothing`);
    }
    assert.ok(!(await state()).timeline.some((e) => /^Mazed event/.test(e.title)), 'rejected events stay off the board');
    const logged = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.verified === false);
    assert.ok(logged.length >= 3, 'key-less deliveries are logged, marked unverified');
    assert.deepEqual(lookups.filter((l) => l.url.startsWith('/sessions/')).map((l) => l.auth), ['Bearer mk-test', 'Bearer mk-test', 'Bearer mk-test']);
    const real = await remote({ type: 'session.completed', data: { id: 'ses_tenant000001' } });
    assert.equal(real.body.verified, true);
    assert.equal(await tenantStatus(), 'ended');
    assert.ok((await state()).timeline.some((e) => e.reason === 'Mazed reported the call finished'));
  } finally {
    Object.assign(ctx.app.config, saved);
    mazed.close();
  }
});

const MAIN_PLAN = ['safety_steps', 'call_contractor', 'notify_tenant', 'notify_neighbor', 'owner_email', 'insurance_report', 'manager_summary'];

test('a garbled sentence about water still gets all seven steps, the neighbor and the owner email', async () => {
  for (const extra of [{}, { category: 'water_damage', emergency: true, affects_other_unit: false, safety_actions: ['take_photos'] }]) {
    await post(ctx.base, `/api/reset?key=${KEY}`);
    const { session } = await connect();
    await tool(session, 'create_case', { description: 'uh water uh kitchen sink pipe hello can you hear', ...extra });
    const c = (await state()).cases[0];
    assert.deepEqual(c.actions.map((a) => a.kind), MAIN_PLAN, JSON.stringify(extra));
    assert.equal(c.contractor.company, 'Wagner Plumbing');
    assert.match(byKind(c, 'notify_neighbor').label, /Mehmet Yilmaz, Apt 4/);
    assert.ok(c.estimate > c.ownerLimit);
  }
});

test('the plumber agent: a skipped brief comes first once, and a second confirm_arrival changes nothing', async () => {
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: '' });
  try {
    const tenant = await connect();
    await tool(tenant.session, 'create_case', { description: PIPE });
    const plumber = await connect('', '/mcp/plumber');
    const first = await tool(plumber.session, 'confirm_arrival', { eta_minutes: 35 }, '', '/mcp/plumber');
    assert.match(first.say_to_plumber, /^This is Night Desk for Danube View Property Management with an emergency at Margaretenstrasse 42.*Thank you, 35 minutes, about \d\d:\d\d\. I'll let the tenant know\. Good night\.$/);
    const before = await state();
    const second = await tool(plumber.session, 'confirm_arrival', { eta_minutes: 50 }, '', '/mcp/plumber');
    assert.equal(second.say_to_plumber, first.say_to_plumber.replace(/^.*\?\s/, ''), 'the same answer, without the brief again');
    assert.equal(second.next_step, first.next_step);
    const after = await state();
    assert.equal(after.cases[0].eta.minutes, 35, 'the first arrival stays');
    assert.equal(after.timeline.length, before.timeline.length, 'nothing new on the timeline');
  } finally {
    Object.assign(ctx.app.config, { plumberLeg: 'script', mazedAuthKey: '' });
  }
});

// A fake Mazed REST API with one tenant session whose transcript and status the test changes.
async function mazedSessions() {
  const fake = { sessions: [], requests: [] };
  fake.server = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    fake.requests.push({ url: req.url, auth: req.headers.authorization, method: req.method });
    const url = new URL(req.url, 'http://x');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.pathname === '/sessions') {
      const data = fake.sessions.filter((s) => s.status === 'active' && url.searchParams.get('agent_id') === s.agent_id && url.searchParams.get('status') === 'active');
      return res.end(JSON.stringify({ object: 'list', data: data.map(({ transcript, ...rest }) => rest), has_more: false, next_cursor: null }));
    }
    const one = fake.sessions.find((s) => url.pathname === `/sessions/${s.id}`);
    if (!one) {
      res.statusCode = 404;
      return res.end('{}');
    }
    res.end(JSON.stringify(one));
  });
  await new Promise((r) => fake.server.listen(0, '127.0.0.1', r));
  fake.config = { mazedAuthKey: 'mk-test', mazedApiUrl: `http://127.0.0.1:${fake.server.address().port}`, mazedTenantAgent: 'prj_tenant', mazedSessionPollMs: 50 };
  fake.add = (id) => {
    const session = { id, object: 'session', agent_id: 'prj_tenant', channel: 'video', status: 'active', started_at: new Date().toISOString(), transcript: [] };
    fake.sessions.push(session);
    return session;
  };
  fake.say = (session, role, text) => session.transcript.push({ role, text, at: new Date(Date.now() + session.transcript.length).toISOString() });
  return fake;
}

test('session watchdog: a live Mazed session is a call at once, its transcript streams in, a clear sentence opens the case, the end ends the call', async () => {
  const fake = await mazedSessions();
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, fake.config);
  try {
    const session = fake.add('ses_watch000001');
    session.started_at = new Date(Date.now() - 30000).toISOString();
    const t0 = Date.now();
    const card = await waitUntil(async () => (await state()).calls.find((c) => c.role === 'tenant' && c.mazedSessionId === session.id), 2000, 'the call card');
    assert.ok(Date.now() - t0 < 500, 'the call is on the board within a few polls');
    assert.equal(card.channel, 'mazed');
    const clock = (await get(ctx.base, '/api/clock')).body;
    const now = Number(clock.now);
    const age = now - Date.parse(card.startedAt);
    assert.ok(age >= 29000 && age < 40000, `the call counts from the session start (${age} ms)`);
    assert.ok((await state()).timeline.some((e) => e.title === 'Incoming Mazed call' && e.callId === card.id));
    fake.say(session, 'agent', 'Night Desk, how can I help?');
    fake.say(session, 'end_user', 'Hello, can you hear me?');
    await waitUntil(async () => (await state()).calls.find((c) => c.id === card.id).transcript.length === 2, 2000, 'the transcript lines');
    assert.equal((await state()).cases.length, 0, 'no problem said yet');
    fake.say(session, 'end_user', 'Water is coming out of the wall under my sink');
    fake.say(session, 'agent', 'Please turn on your camera so I can see the damage.');
    fake.say(session, 'agent', 'Yes, I can see the water under your sink on your camera. I am calling our plumber now.');
    const s = await waitUntil(async () => {
      const now = await state();
      return now.cases.length ? now : null;
    }, 1500, 'the case from the transcript');
    const c = s.cases[0];
    assert.deepEqual(c.actions.map((a) => a.kind), MAIN_PLAN);
    assert.equal(c.callIds[0], card.id);
    assert.ok(s.timeline.some((e) => e.caseId === c.id && /^Opened by the server from the call transcript\./.test(e.reason || '')));
    await waitUntil(async () => (await state()).timeline.some((e) => e.title === 'Seen on camera: Yes, I can see the water under your sink on your camera'), 1500, 'the observation');
    // The agent's later tools land on the same call and the same case.
    const { session: mcpSession } = await connect();
    const later = await tool(mcpSession, 'create_case', { description: PIPE });
    assert.equal(later.case_id, c.id);
    assert.match(later.say_to_caller, /shut-off valve under the sink/);
    assert.equal((await state()).calls.filter((x) => x.role === 'tenant').length, 1, 'one call');
    assert.ok(fake.requests.every((r) => r.method === 'GET' && r.auth === 'Bearer mk-test'));
    session.status = 'completed';
    await waitUntil(async () => (await state()).calls.find((x) => x.id === card.id).status === 'ended', 2000, 'the call to end');
  } finally {
    Object.assign(ctx.app.config, saved);
    fake.server.close();
  }
});

test('session watchdog: open_case_now opens the case from the watched transcript, check_case_status too, and a vanished session ends', async () => {
  const fake = await mazedSessions();
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, fake.config);
  try {
    for (const name of ['open_case_now', 'check_case_status']) {
      await post(ctx.base, `/api/reset?key=${KEY}`);
      fake.sessions.length = 0;
      const session = fake.add(name === 'open_case_now' ? 'ses_open0000001' : 'ses_stat0000001');
      fake.say(session, 'end_user', 'Hi, it is about my apartment');
      await waitUntil(async () => (await state()).calls.find((c) => c.mazedSessionId === session.id)?.transcript.length, 2000, 'the line');
      assert.equal((await state()).cases.length, 0);
      const { session: mcpSession } = await connect();
      const opened = await tool(mcpSession, name);
      assert.ok(opened.case_id, name);
      const s = await state();
      assert.match(s.cases[0].sourceText, /about my apartment/i, `${name}: the case reads the caller's words`);
      assert.equal(s.cases[0].tenant.name, 'Nikolas Taschler', `${name}: the caller ID names the tenant`);
      assert.equal(s.calls.filter((c) => c.role === 'tenant').length, 1);
      assert.equal(s.cases[0].callIds[0], s.calls.find((c) => c.mazedSessionId === session.id).id);
    }
    fake.sessions.length = 0;
    await waitUntil(async () => (await state()).calls.find((c) => c.role === 'tenant').status === 'ended', 2000, 'the vanished session to end');
  } finally {
    Object.assign(ctx.app.config, saved);
    fake.server.close();
  }
});

test('plumber dial delay: the real dial waits, goes at once on a camera observation, and a reset cancels it', async () => {
  const posts = [];
  const mazed = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    if (req.method === 'POST') posts.push(Date.now());
    res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.method === 'POST' ? { id: `call_${posts.length}` } : { status: 'in_progress' }));
  });
  await new Promise((r) => mazed.listen(0, '127.0.0.1', r));
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedApiUrl: `http://127.0.0.1:${mazed.address().port}`, mazedPlumberProject: 'prj_plumber', mazedDialMinGapMs: 0, mazedDialMax: 100, mazedPollMs: 60000, plumberDialDelayMs: 200 });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    // The delay: nothing before 200 ms, one dial after.
    let { session } = await connect();
    let t0 = Date.now();
    await tool(session, 'create_case', { description: PIPE });
    assert.equal(byKind((await state()).cases[0], 'call_contractor').detail, 'Calling Wagner Plumbing in a moment');
    await sleep(120);
    assert.equal(posts.length, 0, 'no dial before the delay');
    await waitUntil(async () => posts.length === 1, 2000, 'the delayed dial');
    assert.ok(posts[0] - t0 >= 190);
    await sleep(250);
    assert.equal(posts.length, 1, 'one dial per case');
    const health = (await get(ctx.base, '/api/health')).body;
    assert.deepEqual(Object.keys(health.dials), ['used', 'max', 'nextAllowedInMs']);
    assert.ok(health.dials.used >= 1);

    // A camera observation at 50 ms dials right then.
    await post(ctx.base, `/api/reset?key=${KEY}`);
    posts.length = 0;
    Object.assign(ctx.app.config, { plumberDialDelayMs: 5000 });
    ({ session } = await connect());
    await tool(session, 'create_case', { description: PIPE });
    await sleep(50);
    t0 = Date.now();
    await tool(session, 'log_observation', { observation: 'Water at the pipe under the sink' });
    await waitUntil(async () => posts.length === 1, 1000, 'the dial on the observation');
    assert.ok(posts[0] - t0 < 500);

    // A reset during the delay: no dial.
    await post(ctx.base, `/api/reset?key=${KEY}`);
    posts.length = 0;
    Object.assign(ctx.app.config, { plumberDialDelayMs: 150 });
    ({ session } = await connect());
    await tool(session, 'create_case', { description: PIPE });
    await post(ctx.base, `/api/reset?key=${KEY}`);
    await sleep(300);
    assert.equal(posts.length, 0, 'the reset cancelled the dial');
  } finally {
    Object.assign(ctx.app.config, saved);
    mazed.close();
  }
});

test('the plumber call shows picked up as soon as Mazed reports it in progress or its session talks, before any tool call', async () => {
  for (const signal of ['status', 'transcript']) {
    await post(ctx.base, `/api/reset?key=${KEY}`);
    let status = 'ringing';
    const transcript = [];
    const mazed = http.createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
      if (req.method === 'POST') return res.end(JSON.stringify({ id: 'call_pick' }));
      if (req.url === '/sessions/ses_plumb000001') return res.end(JSON.stringify({ id: 'ses_plumb000001', status: 'active', transcript }));
      res.end(JSON.stringify({ id: 'call_pick', status, session_id: 'ses_plumb000001' }));
    });
    await new Promise((r) => mazed.listen(0, '127.0.0.1', r));
    const saved = { ...ctx.app.config };
    Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedApiUrl: `http://127.0.0.1:${mazed.address().port}`, mazedPlumberProject: 'prj_plumber', mazedDialMinGapMs: 0, mazedDialMax: 100, mazedPollMs: 50 });
    try {
      const { session } = await connect();
      await tool(session, 'create_case', { description: PIPE });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal((await state()).calls.find((c) => c.role === 'contractor').status, 'ringing', 'still ringing while Mazed says so');
      if (signal === 'status') status = 'in_progress';
      else transcript.push({ role: 'agent', text: 'Hello, this is Night Desk.', at: new Date().toISOString() });
      const s = await waitUntil(async () => {
        const now = await state();
        return now.calls.find((c) => c.role === 'contractor').status === 'live' ? now : null;
      }, 2000, `the pick-up from the ${signal}`);
      const plumber = s.calls.find((c) => c.role === 'contractor');
      assert.equal(plumber.answeredBy, 'mazed');
      assert.equal(plumber.tools.length, 0, 'no tool call yet');
      assert.ok(s.timeline.some((e) => / picked up$/.test(e.title) && e.callId === plumber.id));
      // The agent's first tool still works on the same call.
      const p = await connect('', '/mcp/plumber');
      assert.match((await tool(p.session, 'get_case_brief', {}, '', '/mcp/plumber')).say_to_plumber, /^This is Night Desk/);
      assert.equal((await state()).calls.filter((c) => c.role === 'contractor').length, 1);
    } finally {
      Object.assign(ctx.app.config, saved);
      mazed.close();
    }
  }
});

test('Mazed webhook without the key, in the real Mazed shape: session.completed and session.failed by project id, no live call needed', async () => {
  const sessions = {
    '/sessions/ses_real00000001': { id: 'ses_real00000001', object: 'session', agent_id: null, project_id: 'prj_tenant', status: 'completed', transcript: [] },
    '/sessions/ses_fail00000001': { id: 'ses_fail00000001', object: 'session', agent_id: 'prj_tenant', status: 'failed', transcript: [] },
  };
  const mazed = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    const known = sessions[req.url];
    res.writeHead(known ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(known || {}));
  });
  await new Promise((r) => mazed.listen(0, '127.0.0.1', r));
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, { mazedAuthKey: 'mk-test', mazedApiUrl: `http://127.0.0.1:${mazed.address().port}`, mazedTenantAgent: 'prj_tenant' });
  const remote = (body) => fetch(`${ctx.base}/api/mazed/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7' }, body: JSON.stringify(body) }).then((r) => r.json());
  try {
    const { session } = await connect();
    await tool(session, 'create_case', { description: PIPE });
    const done = await remote({ event: 'session.completed', session_id: 'ses_real00000001', project_id: 'prj_tenant', duration_seconds: 214, outcome: 'resolved', sentiment: 'positive' });
    assert.equal(done.verified, true);
    assert.equal((await state()).calls.find((c) => c.role === 'tenant').status, 'ended');
    // Ours and over, but no live call left: still verified, and the board says the call finished.
    const failed = await remote({ event: 'session.failed', session_id: 'ses_fail00000001', project_id: 'prj_tenant' });
    assert.equal(failed.verified, true);
    assert.equal(failed.call_id, null);
    assert.ok((await state()).timeline.filter((e) => e.title === 'Mazed call finished').length >= 2);
    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.at(-1).verified === true && JSON.parse(lines.at(-1).body).event === 'session.failed');
    // A huge forged body is cut to 2 KB in the log.
    await remote({ event: 'session.completed', session_id: 'ses_nope', pad: 'x'.repeat(5000) });
    assert.ok(fs.readFileSync(logPath, 'utf8').trim().split('\n').at(-1).length < 2400);
  } finally {
    Object.assign(ctx.app.config, saved);
    mazed.close();
  }
});

test("the caller's own words: check_case_status with no arguments classifies from the Mazed transcript (real call 5)", async () => {
  for (const lines of [['Hi. I\'m Nicholas.', 'Yeah. I\'m still there.', 'Hot burst in my kitchen.', 'It\'s an emergency.', 'What to do now?'], ['my kitchen pipe burst, water everywhere']]) {
    await post(ctx.base, `/api/reset?key=${KEY}`);
    const fake = await mazedSessions();
    const saved = { ...ctx.app.config };
    // The watchdog stays off here: the tool call itself reads the words.
    Object.assign(ctx.app.config, fake.config, { mazedSessionPollMs: 0 });
    try {
      const session = fake.add('ses_call5000001');
      fake.say(session, 'agent', 'Night Desk, how can I help?');
      for (const line of lines) fake.say(session, 'end_user', line);
      const { session: mcpSession } = await connect();
      const st = await tool(mcpSession, 'check_case_status');
      assert.match(st.say_to_caller, /shut-off valve under the sink/);
      const c = (await state()).cases[0];
      assert.equal(c.category, 'water_damage');
      assert.deepEqual(c.actions.map((a) => a.kind), MAIN_PLAN);
      assert.ok(c.sourceText.includes(lines.at(-1)), 'the caller lines are the case text');
      assert.ok(c.sourceText.length <= 500);
      assert.equal((await state()).calls.find((x) => x.role === 'tenant').mazedSessionId, session.id);
    } finally {
      Object.assign(ctx.app.config, saved);
      fake.server.close();
    }
  }
});

test('the plumber minutes in the Mazed session count mid-call, spelled out, with no tool call (real call 6 shape)', async () => {
  await post(ctx.base, `/api/reset?key=${KEY}`);
  // As in call 6: GET /calls/{id} carries only status and session_id, the words are in GET /sessions/{id}.
  let status = 'in_progress';
  const transcript = [
    { role: 'system', text: 'call started via trigger.outbound', at: new Date().toISOString() },
    { role: 'agent', text: 'Hi Mr. Stadlinger, this is Night Desk for Danube View Property Management, calling about an emergency.', at: new Date().toISOString() },
    { role: 'tool', text: 'mcp_1 -> get_case_brief (ok)', at: new Date().toISOString() },
  ];
  const mazed = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.writeHead(req.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
    if (req.method === 'POST') return res.end(JSON.stringify({ id: 'call_six' }));
    if (req.url === '/sessions/ses_six000000001') return res.end(JSON.stringify({ id: 'ses_six000000001', status: status === 'in_progress' ? 'active' : 'abandoned', transcript }));
    res.end(JSON.stringify({ id: 'call_six', object: 'call', agent_id: 'prj_plumber', status, session_id: 'ses_six000000001' }));
  });
  await new Promise((r) => mazed.listen(0, '127.0.0.1', r));
  const saved = { ...ctx.app.config };
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedApiUrl: `http://127.0.0.1:${mazed.address().port}`, mazedPlumberProject: 'prj_plumber', mazedDialMinGapMs: 0, mazedDialMax: 100, mazedPollMs: 50 });
  try {
    const { session } = await connect();
    await tool(session, 'create_case', { description: PIPE });
    await waitUntil(async () => (await state()).calls.find((c) => c.role === 'contractor')?.transcript.some((l) => /Mr\. Stadlinger/.test(l.text)), 3000, 'the agent line on the board');
    transcript.push({ role: 'end_user', text: 'Yeah, I can be there in twenty five minutes.', at: new Date().toISOString() });
    const s = await waitUntil(async () => {
      const now = await state();
      return now.cases[0]?.eta ? now : null;
    }, 3000, 'the arrival while the call still runs');
    assert.equal(s.cases[0].eta.minutes, 25);
    assert.equal(byKind(s.cases[0], 'call_contractor').state, 'done');
    const plumber = s.calls.find((c) => c.role === 'contractor');
    assert.equal(plumber.status, 'live', 'counted mid-call');
    assert.ok(!plumber.transcript.some((l) => /trigger\.outbound|get_case_brief/.test(l.text)), 'no system or tool lines on the board');
    assert.equal(plumber.transcript.filter((l) => /twenty five/.test(l.text)).length, 1, 'each line once');
    status = 'failed';
    await waitUntil(async () => (await state()).calls.find((c) => c.role === 'contractor').status === 'ended', 3000, 'the end from Mazed');
    assert.equal((await state()).cases[0].eta.minutes, 25, 'the first arrival stays');
  } finally {
    Object.assign(ctx.app.config, saved);
    mazed.close();
  }
});

test('Seen on camera takes only a sentence that starts with I can see, never the request to turn on the camera', async () => {
  const { seenSentence } = await import('../src/transcript.js');
  assert.equal(seenSentence("I'm calling Wagner Plumbing now and I've warned your neighbor below, you'll get a text with the arrival time. If you can, turn on your camera and show me where the water comes from."), null);
  assert.equal(seenSentence('Please turn on your camera so I can see the damage.'), null);
  assert.equal(seenSentence("Yes, I can see water spraying from the pipe. I'm calling our plumber now…"), 'Yes, I can see water spraying from the pipe.');
  assert.equal(seenSentence('Thank you. I can see the valve under the sink.'), 'I can see the valve under the sink.');
  assert.equal(seenSentence('I see, that sounds bad.'), null);
  assert.equal(seenSentence('I see water on the floor'), 'I see water on the floor');
});

test('an unknown caller who gives name and address later gets the building file, the plumber and the drafts', async () => {
  const { session } = await connect('?phone=');
  const opened = await tool(session, 'create_case', { description: PIPE }, '?phone=');
  assert.match(opened.say_to_caller, /Can you tell me your street and apartment number\?$/);
  const found = await tool(session, 'lookup_tenant', { name: 'Nikolas Taschler', address: 'Margaretenstrasse 42' }, '?phone=');
  assert.equal(found.case_id, opened.case_id, 'the same case');
  assert.match(found.say_to_caller, /Basement, door B, red wheel.*I'm calling Wagner Plumbing now/);
  const s = await state();
  assert.equal(s.cases.length, 1);
  const c = s.cases[0];
  // Nobody could be called without an address, so the manager was alerted first.
  const plan = MAIN_PLAN.filter((k) => k !== 'manager_summary');
  assert.deepEqual(c.actions.map((a) => a.kind).sort(), [...plan, 'manager_alert', 'manager_summary'].sort());
  assert.equal(c.tenant.name, 'Nikolas Taschler');
  assert.equal(byKind(c, 'call_contractor').state, 'running');
  assert.equal(byKind(c, 'notify_neighbor').state, 'done');
  assert.equal(byKind(c, 'owner_email').state, 'waiting_approval');
  // Asking again changes nothing.
  await tool(session, 'lookup_tenant', { name: 'Nikolas Taschler', address: 'Margaretenstrasse 42' }, '?phone=');
  assert.equal((await state()).cases[0].actions.length, MAIN_PLAN.length + 1);
});

test('a gas alert gets its address as soon as the caller is identified', async () => {
  const { session } = await connect('?phone=');
  await tool(session, 'create_case', { description: 'There is a strong smell of gas' }, '?phone=');
  assert.match(byKind((await state()).cases[0], 'manager_alert').detail, /address not known yet/);
  await tool(session, 'lookup_tenant', { name: 'Nikolas Taschler', address: 'Margaretenstrasse 42' }, '?phone=');
  const s = await state();
  assert.match(byKind(s.cases[0], 'manager_alert').detail, /^Gas smell at Margaretenstrasse 42, 1050 Vienna, Apt 7/);
  assert.ok(s.timeline.some((e) => e.title === 'Manager alerted with the address'));
});

async function plumberOnThePhone() {
  const tenant = await connect();
  await tool(tenant.session, 'create_case', { description: PIPE });
  const plumber = await connect('', '/mcp/plumber');
  await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
  return { tenant: tenant.session, plumber: plumber.session };
}

test('a plumber who declines, does not answer or gives no time: the tenant hears the manager is alerted, and the manager is', async () => {
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: '' });
  try {
    const { tenant, plumber } = await plumberOnThePhone();
    await tool(plumber, 'report_unavailable', { reason: 'I am on another job.' }, '', '/mcp/plumber');
    let s = await state();
    const alert = byKind(s.cases[0], 'contractor_alert');
    assert.equal(alert.state, 'done');
    assert.equal(alert.detail, 'Wagner Plumbing cannot come (I am on another job). Water damage at Margaretenstrasse 42, 1050 Vienna, Apt 7, 2nd floor. Please find another firm.');
    assert.ok(s.timeline.some((e) => e.title === 'Manager alerted' && e.detail === alert.detail && e.at && e.reason));
    assert.match((await tool(tenant, 'check_case_status')).say_to_caller, /can't come tonight\. The property manager has been alerted/);

    await post(ctx.base, `/api/reset?key=${KEY}`);
    const silent = await plumberOnThePhone();
    await tool(silent.plumber, 'end_call', {}, '', '/mcp/plumber');
    s = await state();
    assert.match(byKind(s.cases[0], 'contractor_alert').detail, /^Wagner Plumbing gave no arrival time\./);
    assert.match((await tool(silent.tenant, 'check_case_status')).say_to_caller, /did not confirm\. The property manager has been alerted/);

    await post(ctx.base, `/api/reset?key=${KEY}`);
    const third = await connect();
    await tool(third.session, 'create_case', { description: PIPE });
    const ringing = ctx.app.store.state.calls.find((c) => c.role === 'contractor');
    ctx.app.orchestrator.onContractorMissed(ringing);
    assert.match(byKind((await state()).cases[0], 'contractor_alert').detail, /^Wagner Plumbing did not answer\./);
  } finally {
    Object.assign(ctx.app.config, { plumberLeg: 'script', mazedAuthKey: '' });
  }
});

test('a confirmed arrival replaces one read from the transcript, in the case, the text and the drafts', async () => {
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: '' });
  try {
    const { tenant, plumber } = await plumberOnThePhone();
    const call = ctx.app.store.state.calls.find((c) => c.role === 'contractor');
    call.transcript.push({ role: 'agent', text: 'In how many minutes?' }, { role: 'caller', text: 'Maybe 20 minutes' });
    ctx.app.orchestrator.arrivalFromTranscript(call);
    assert.equal((await state()).cases[0].eta.minutes, 20);
    assert.match((await tool(tenant, 'check_case_status')).say_to_caller, /in about 20 minutes/);
    const answer = await tool(plumber, 'confirm_arrival', { eta_minutes: 40 }, '', '/mcp/plumber');
    assert.match(answer.say_to_plumber, /40 minutes/);
    const s = await state();
    const c = s.cases[0];
    assert.deepEqual([c.eta.minutes, c.eta.source], [40, 'confirmed']);
    assert.match(byKind(c, 'notify_tenant').message.body, /in around 40 minutes/);
    assert.ok(byKind(c, 'owner_email').message.body.includes(c.eta.arrival));
    assert.ok(byKind(c, 'insurance_report').message.body.includes(c.eta.arrival));
    assert.ok(s.timeline.some((e) => e.title === 'New arrival time texted to Nikolas Taschler'));
    assert.match((await tool(tenant, 'log_observation', { observation: 'Water on the floor' })).news_for_caller, /in about 40 minutes/, 'the tenant hears the new time');
    await tool(plumber, 'confirm_arrival', { eta_minutes: 55 }, '', '/mcp/plumber');
    assert.equal((await state()).cases[0].eta.minutes, 40, 'a confirmed time stays');
  } finally {
    Object.assign(ctx.app.config, { plumberLeg: 'script', mazedAuthKey: '' });
  }
});
