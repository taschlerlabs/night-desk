import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startApp, post, get, waitUntil, byKind } from './helpers.js';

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
  assert.deepEqual(body.result.tools.map((t) => t.name), ['lookup_tenant', 'create_case', 'call_contractor', 'notify_tenant', 'notify_neighbor', 'draft_owner_email', 'draft_insurance_report', 'check_case_status', 'log_observation', 'end_call']);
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
  assert.equal(who.found, true);
  assert.equal(who.name, 'Nikolas Taschler');

  const opened = await tool(session, 'create_case', { description: PIPE });
  assert.equal(opened.category, 'water_damage');
  assert.equal(opened.emergency, true);
  assert.ok(opened.safety_steps.some((s) => s.includes('Basement, door B, red wheel')), 'valve location from the building file');
  assert.ok(opened.next_actions.includes('call_contractor'));

  const again = await tool(session, 'create_case', { description: 'Still water everywhere.' });
  assert.equal(again.case_id, opened.case_id, 'the same session keeps the same case');
  assert.equal((await tool(session, 'check_case_status')).arrival, null);

  await tool(session, 'call_contractor', { trade: 'plumber' });
  await tool(session, 'notify_neighbor');
  const status = await waitUntil(async () => {
    const s = await tool(session, 'check_case_status');
    return s.arrival ? s : null;
  }, 30000, 'arrival time');
  assert.equal(status.case_id, opened.case_id);
  assert.equal(status.arrival.eta_minutes, 40);
  assert.equal(status.steps.call_contractor, 'done');
  assert.equal(status.steps.notify_neighbor, 'done');

  const s = await state();
  const mazedCall = s.calls.find((c) => c.channel === 'mazed');
  assert.equal(mazedCall.status, 'live');
  assert.equal(mazedCall.caseId, opened.case_id);
  assert.deepEqual(mazedCall.tools.map((t) => t.name).slice(0, 3), ['lookup_tenant', 'create_case', 'create_case']);
  assert.ok(s.timeline.some((e) => e.title === 'Incoming Mazed call from +43 660 0000007'));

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
  assert.ok((await state()).timeline.some((e) => e.title === 'Mazed event: report.generated'));

  const odd = await fetch(`${ctx.base}/api/mazed/webhook?key=${KEY}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'not json at all' });
  assert.equal(odd.status, 200);
  assert.equal((await odd.json()).call_id, null, 'no live call, nothing ended');
  const remote = await fetch(`${ctx.base}/api/mazed/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7' }, body: '{"type":"session.completed"}' });
  assert.equal(remote.status, 401, 'the webhook needs the key from outside');
  assert.equal(JSON.parse(fs.readFileSync(logPath, 'utf8').trim().split('\n').at(-1)).body, 'not json at all');
});

test('Mazed plumber leg: our backend dials through Mazed, the plumber agent reads the brief and writes the arrival time back', async () => {
  // A stand-in for Mazed's own MCP server, which places the outbound call.
  const seen = [];
  const mazed = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const msg = JSON.parse(raw);
    seen.push({ auth: req.headers.authorization, session: req.headers['mcp-session-id'], msg });
    const reply = (result) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'mz-1' });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
    };
    if (msg.method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mazed' } });
    if (msg.method === 'tools/list') return reply({ tools: [{ name: 'deploy_project', inputSchema: { type: 'object' } }, { name: 'start_session', inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, to_number: { type: 'string' }, variables: { type: 'object' } } } }] });
    if (msg.method === 'tools/call') return reply({ content: [{ type: 'text', text: '{"session_id":"ses_out"}' }], isError: false });
    res.writeHead(202);
    res.end();
  });
  await new Promise((r) => mazed.listen(0, '127.0.0.1', r));
  Object.assign(ctx.app.config, { plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedMcpUrl: `http://127.0.0.1:${mazed.address().port}/mcp`, mazedPlumberProject: 'prj_plumber' });
  try {
    const tenant = await connect();
    await tool(tenant.session, 'lookup_tenant', {});
    await tool(tenant.session, 'create_case', { description: PIPE });
    await tool(tenant.session, 'call_contractor', { trade: 'plumber' });
    await new Promise((r) => setTimeout(r, 400));
    let ringing = (await state()).calls.find((c) => c.role === 'contractor');
    assert.equal(ringing.status, 'ringing', 'no scripted plumber answers on the Mazed leg');
    const start = await waitUntil(() => seen.find((x) => x.msg.method === 'tools/call'), 5000, 'start_session');
    assert.equal(start.auth, 'Bearer mk-test');
    assert.equal(start.session, 'mz-1');
    assert.equal(start.msg.params.name, 'start_session');
    assert.deepEqual(start.msg.params.arguments.project_id, 'prj_plumber');
    assert.equal(start.msg.params.arguments.to_number, '+43 660 0000201');
    assert.match(start.msg.params.arguments.variables.case_id, /^ND-/);
    assert.ok((await state()).timeline.some((e) => e.title === 'Mazed is dialing +43 660 0000201'));

    const plumber = await connect('', '/mcp/plumber');
    const { body } = await rpc('tools/list', {}, { session: plumber.session, path: '/mcp/plumber' });
    assert.deepEqual(body.result.tools.map((t) => t.name), ['get_case_brief', 'confirm_arrival', 'report_unavailable', 'end_call']);
    const brief = await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
    assert.equal(brief.you_are_calling, 'Matthias Stadlinger of Wagner Plumbing');
    assert.equal(brief.address, 'Margaretenstrasse 42, 1050 Vienna');
    assert.equal(brief.main_water_valve, 'Basement, door B, red wheel left of the meters');
    ringing = (await state()).calls.find((c) => c.role === 'contractor');
    assert.deepEqual([ringing.status, ringing.answeredBy, ringing.channel], ['live', 'mazed', 'mazed']);

    const confirmed = await tool(plumber.session, 'confirm_arrival', { eta_minutes: 35 }, '', '/mcp/plumber');
    assert.equal(confirmed.eta_minutes, 35);
    const status = await tool(tenant.session, 'check_case_status');
    assert.equal(status.arrival.eta_minutes, 35);
    assert.equal(status.steps.notify_tenant, 'done');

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
    mazed.close();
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
  await waitUntil(async () => (await tool(session, 'check_case_status')).arrival, 30000, 'arrival');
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
    assert.ok((await state()).timeline.some((e) => e.title === 'Start the plumber call in Mazed'));
    const plumber = await connect('', '/mcp/plumber');
    await tool(plumber.session, 'get_case_brief', {}, '', '/mcp/plumber');
    c = (await state()).cases[0];
    assert.equal(byKind(c, 'call_contractor').hint, undefined, 'the hint goes once the plumber agent picks up');
  } finally {
    ctx.app.config.plumberLeg = 'script';
  }
});

test('the agent logs what it sees, and end_call hangs up and runs the open steps', async () => {
  const { session } = await connect();
  await tool(session, 'lookup_tenant', {});
  const opened = await tool(session, 'create_case', { description: PIPE });
  assert.deepEqual(await tool(session, 'log_observation', { observation: 'Water at the pipe under the sink, the valve wheel is red.' }), { logged: true });
  let s = await state();
  assert.ok(s.timeline.some((e) => e.title === 'Seen on camera: Water at the pipe under the sink, the valve wheel is red' && e.caseId === opened.case_id));
  assert.equal(s.cases[0].observations.length, 1);
  assert.deepEqual(await tool(session, 'end_call'), { ended: true });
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
  assert.equal(opened.category, 'water_damage');
  assert.equal(opened.emergency, true);
  assert.ok(opened.next_actions.includes('call_contractor'));
  assert.ok(opened.next_actions.includes('notify_neighbor'));
  assert.equal(opened.safety_steps.length, 2, 'only the safety steps the agent chose');
  const s = await state();
  const c = s.cases[0];
  assert.deepEqual([c.classifiedBy.source, c.classifiedBy.model, c.classifiedBy.platform], ['agent', 'Grok 4.5', 'mazed']);
  assert.deepEqual(c.flags, [], 'rules agree, no review');
  const entry = s.timeline.find((e) => e.title.startsWith(`Case ${c.id}`));
  assert.match(entry.reason, /^Classified on the call by the agent \(Grok 4\.5 reasoning on Mazed\), checked against company rules\./);
});

test('agent classification: the rules clamp a fraud emergency, and a disagreement flags the case for review', async () => {
  const a = await connect();
  const fraud = await tool(a.session, 'create_case', { description: 'Caller wants the bank details changed to a new IBAN.', category: 'fraud_attempt', emergency: true, contractor_trade: 'plumber' });
  assert.equal(fraud.category, 'fraud_attempt');
  assert.equal(fraud.emergency, false, 'fraud is never an emergency');
  assert.equal(fraud.contractor, null);

  await post(ctx.base, `/api/reset?key=${KEY}`);
  const b = await connect();
  await tool(b.session, 'lookup_tenant', {});
  const opened = await tool(b.session, 'create_case', { description: 'The tap in the bathroom drips a little.', category: 'water_damage', emergency: true, contractor_trade: 'plumber' });
  assert.equal(opened.emergency, true, 'the agent decides, within the company rules');
  const s = await state();
  assert.ok(s.cases[0].flags.includes('review'));
  const warn = s.timeline.find((e) => e.kind === 'warn' && e.title.startsWith('Rules disagree'));
  assert.equal(warn.title, 'Rules disagree: Repair, emergency no');
  assert.equal(warn.reason, 'The manager should review the plan');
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

test('a Mazed call without a case never ends for silence: the caller may still be explaining', async () => {
  const idle = ctx.app.config.mazedIdleEndMs;
  ctx.app.config.mazedIdleEndMs = 300;
  try {
    const { session } = await connect();
    await tool(session, 'lookup_tenant', {});
    await new Promise((r) => setTimeout(r, 900));
    const call = (await state()).calls.find((c) => c.role === 'tenant');
    assert.equal(call.status, 'live');
    assert.equal(call.caseId ?? null, null);
  } finally {
    ctx.app.config.mazedIdleEndMs = idle;
  }
});
