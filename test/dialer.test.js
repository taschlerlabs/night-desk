import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startApp, post, get, waitUntil, byKind } from './helpers.js';
import { toE164, createMazedDialer } from '../src/mazed-dialer.js';

// The plumber dial over Mazed's REST API: POST /v1/calls against a stand-in for Mazed, once per case.
const KEY = 'k';
const PIPE = 'Water is coming out of the wall under the kitchen sink, it is on the floor and dripping into the apartment below.';
const open = [];

after(async () => {
  for (const close of open.reverse()) await close();
});

// A stand-in for Mazed's REST API that answers every request with the given status and body.
async function fakeMazed(status, reply) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({ method: req.method, path: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body: raw ? JSON.parse(raw) : null });
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  open.push(() => new Promise((r) => server.close(r)));
  return { seen, url: `http://127.0.0.1:${server.address().port}/v1` };
}

async function app(mazedApiUrl, overrides = {}) {
  const ctx = await startApp({ mock: true, mockSpeed: 0.03, accessKey: KEY, plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedApiUrl, mazedPlumberProject: 'prj_plumber', mazedLogPath: '', ...overrides });
  open.push(() => ctx.app.close());
  return ctx;
}

// A minimal MCP client for the tenant's tools.
function client(base) {
  let session;
  const rpc = async (method, params, id = 1) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'x-nightdesk-key': KEY, ...(session ? { 'Mcp-Session-Id': session } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) }),
    });
    session = session || res.headers.get('mcp-session-id');
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  };
  return {
    async connect() {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      await rpc('notifications/initialized', undefined, null);
    },
    async tool(name, args = {}) {
      const body = await rpc('tools/call', { name, arguments: args });
      assert.equal(body.result.isError, false, `${name} failed: ${body.result.content[0].text}`);
      return body.result.structuredContent;
    },
  };
}

async function openCase(base) {
  const tenant = client(base);
  await tenant.connect();
  await tenant.tool('lookup_tenant', {});
  await tenant.tool('create_case', { description: PIPE });
  await tenant.tool('call_contractor', { trade: 'plumber' });
  return tenant;
}

const state = async (base) => (await get(base, `/api/state?key=${KEY}`)).body;

test('the plumber number goes out in E.164', () => {
  assert.equal(toE164('+43 660 0000201'), '+436600000201');
  assert.equal(toE164('0043 660/000-0201'), '+436600000201');
  assert.equal(toE164('0660 0000201'), '+436600000201');
  assert.equal(toE164(' +49 (30) 123-45 '), '+493012345');
});

test('call_contractor asks Mazed once to dial the plumber, with exactly agent_id and to', async () => {
  const mazed = await fakeMazed(201, { id: 'call_123', status: 'pending' });
  const { base } = await app(mazed.url, { autopilotMs: 200 });
  const tenant = await openCase(base);

  await waitUntil(async () => (await state(base)).timeline.some((e) => e.title === 'Mazed is dialing +43 660 0000201'), 5000, 'the dialing entry');
  assert.equal(mazed.seen.length, 1);
  const [request] = mazed.seen;
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/v1/calls');
  assert.equal(request.auth, 'Bearer mk-test');
  assert.equal(request.type, 'application/json');
  assert.deepEqual(request.body, { agent_id: 'prj_plumber', to: '+436600000201' });

  let s = await state(base);
  const entry = s.timeline.find((e) => e.title === 'Mazed is dialing +43 660 0000201');
  assert.equal(entry.reason, 'Mazed phone call, the plumber agent briefs the plumber');
  const action = byKind(s.cases[0], 'call_contractor');
  assert.equal(action.mazedCallId, 'call_123');
  assert.equal(action.state, 'running');
  assert.ok(!JSON.stringify(s).includes('mk-test'), 'the key never reaches the board');

  // A second call_contractor, the autopilot and the end of the call never dial again.
  const again = await tenant.tool('call_contractor', { trade: 'plumber' });
  assert.equal(again.status, 'already_done', 'the plan already rang the plumber');
  await new Promise((r) => setTimeout(r, 400));
  await tenant.tool('end_call', {});
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(mazed.seen.length, 1, 'exactly one POST per case');
  s = await state(base);
  assert.equal(s.calls.filter((c) => c.role === 'contractor').length, 1);
});

test('the dialer itself never posts twice for the same case, also while the first request runs', async () => {
  const mazed = await fakeMazed(201, { call_id: 'call_9' });
  const log = [];
  const config = { plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedApiUrl: `${mazed.url}/`, mazedPlumberAgent: 'agt_plumber', mazedPlumberProject: 'prj_plumber' };
  const dialer = createMazedDialer({ config, store: { log: (e) => log.push(e) } });
  const caseRecord = { id: 'ND-1', actions: [{ kind: 'call_contractor', state: 'running' }] };
  const contractor = { phone: '+43 660 0000201' };
  const results = await Promise.all([dialer.dial({ caseRecord, contractor }), dialer.dial({ caseRecord, contractor })]);
  assert.deepEqual(results.map((r) => r.ok), [true, false]);
  assert.equal((await dialer.dial({ caseRecord, contractor })).ok, false);
  assert.equal(mazed.seen.length, 1);
  assert.equal(mazed.seen[0].path, '/v1/calls');
  assert.deepEqual(mazed.seen[0].body, { agent_id: 'agt_plumber', to: '+436600000201' });
  assert.equal(caseRecord.actions[0].mazedCallId, 'call_9');
  assert.deepEqual(log.map((e) => e.title), ['Mazed is dialing +43 660 0000201']);
});

test('Mazed refusing the call shows the operator hint and the case keeps waiting', async () => {
  const mazed = await fakeMazed(422, { error: 'additional property "case_id" is not allowed' });
  const { base } = await app(mazed.url);
  await openCase(base);

  const s = await waitUntil(async () => {
    const now = await state(base);
    return byKind(now.cases[0], 'call_contractor')?.hint ? now : null;
  }, 5000, 'the operator hint');
  const action = byKind(s.cases[0], 'call_contractor');
  assert.equal(action.hint, 'Start the plumber call in Mazed');
  assert.equal(action.state, 'running');
  assert.equal(action.mazedCallId, undefined);
  const warn = s.timeline.find((e) => e.kind === 'warn' && e.title === 'Start the plumber call in Mazed');
  assert.match(warn.detail, /^Mazed answered 422: /);
  assert.ok(warn.detail.length <= 'Mazed answered 422: '.length + 150);
  assert.ok(!JSON.stringify(s).includes('mk-test'), 'the key never reaches the board');
  assert.ok(!s.timeline.some((e) => e.title.startsWith('Mazed is dialing')));
  assert.equal(mazed.seen.length, 1);
  assert.equal(s.calls.find((c) => c.role === 'contractor').status, 'ringing');
});

test('a missing plumber agent never places a call', async () => {
  const mazed = await fakeMazed(201, { id: 'call_x' });
  const log = [];
  const config = { plumberLeg: 'mazed', mazedAuthKey: 'mk-test', mazedApiUrl: mazed.url, mazedPlumberAgent: '', mazedPlumberProject: '' };
  const dialer = createMazedDialer({ config, store: { log: (e) => log.push(e) } });
  const caseRecord = { id: 'ND-1', actions: [{ kind: 'call_contractor', state: 'running' }] };
  const result = await dialer.dial({ caseRecord, contractor: { phone: '+43 660 0000201' } });
  assert.equal(result.ok, false);
  assert.equal(mazed.seen.length, 0);
  assert.equal(caseRecord.actions[0].mazedDial, 'failed');
  assert.equal(caseRecord.actions[0].hint, 'Start the plumber call in Mazed');
  assert.match(log[0].detail, /No Mazed plumber agent is set/);
  assert.match(log[0].reason, /No Mazed plumber agent is set/);
});

test('a Mazed error that echoes the key never reaches the board', async () => {
  const mazed = await fakeMazed(401, { error: 'bad token mk-test' });
  const { base } = await app(mazed.url);
  await openCase(base);
  const s = await waitUntil(async () => {
    const now = await state(base);
    return byKind(now.cases[0], 'call_contractor')?.hint ? now : null;
  }, 5000, 'the operator hint');
  assert.ok(!JSON.stringify(s).includes('mk-test'), 'the key never reaches the board');
  const warn = s.timeline.find((e) => e.kind === 'warn' && e.title === 'Start the plumber call in Mazed');
  assert.match(warn.detail, /^Mazed answered 401: /);
  assert.match(warn.reason, /Mazed answered 401: /);
  assert.equal(mazed.seen.length, 1);
});

test('an unreachable Mazed shows the operator hint within 11 s', { timeout: 15000 }, async () => {
  const { base } = await app('http://127.0.0.1:9/v1');
  const started = Date.now();
  await openCase(base);
  const s = await waitUntil(async () => {
    const now = await state(base);
    return byKind(now.cases[0], 'call_contractor')?.hint ? now : null;
  }, 11000, 'the operator hint');
  assert.ok(Date.now() - started < 11000);
  const action = byKind(s.cases[0], 'call_contractor');
  assert.equal(action.hint, 'Start the plumber call in Mazed');
  assert.equal(action.state, 'running');
  assert.match(s.timeline.find((e) => e.kind === 'warn').detail, /^Mazed (could not be reached|did not answer)/);
  await post(base, `/api/reset?key=${KEY}`);
});
