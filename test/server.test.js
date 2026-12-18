import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, post, get, collectEvents, waitUntil } from './helpers.js';

let ctx;
before(async () => {
  ctx = await startApp({ mock: true });
});
after(async () => {
  await ctx.app.close();
});

test('health, empty state and the demo clock at Friday 18:40 with the office closed', async () => {
  const { body: health } = await get(ctx.base, '/api/health');
  assert.equal(health.mode, 'mock');
  assert.equal(health.company, 'Danube View Property Management');
  assert.equal(health.voiceLabel, 'Percept 1 on Mazed', 'without an xAI key the tenant call runs on Mazed');
  const { body: state } = await get(ctx.base, '/api/state');
  assert.deepEqual([state.cases.length, state.calls.length, state.timeline.length], [0, 0, 0]);
  const { body: clock } = await get(ctx.base, '/api/clock');
  assert.equal(clock.officeOpen, false);
  const vienna = new Date(clock.now).toLocaleTimeString('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit' });
  assert.equal(vienna, '18:40');
});

test('the event stream pushes every change, reset clears the board', async () => {
  const events = collectEvents(ctx.base);
  await waitUntil(() => events.frames.length >= 1, 3000, 'first frame');
  ctx.app.store.log({ kind: 'call', title: 'Incoming call', reason: 'test' });
  await waitUntil(() => events.latest()?.timeline.length === 1, 3000, 'pushed entry');
  assert.equal(events.latest().timeline[0].title, 'Incoming call');
  await post(ctx.base, '/api/reset');
  await waitUntil(() => events.latest()?.timeline.length === 0, 3000, 'reset pushed');
  await events.stop();
});

test('pages are served, under their short paths too', async () => {
  for (const path of ['/', '/dashboard', '/phone', '/call', '/plumber', '/style.css', '/dashboard.js', '/phone.js', '/audio.js']) {
    assert.equal((await fetch(`${ctx.base}${path}`)).status, 200, path);
  }
  assert.equal((await fetch(`${ctx.base}/../package.json`)).status, 404);
});

test('with a key: the board is public and read-only, every change needs the key, except on the laptop itself', async () => {
  const locked = await startApp({ mock: true, accessKey: 'secret123' });
  const remote = { 'cf-connecting-ip': '203.0.113.7' }; // what a request through the tunnel carries
  const postAs = (path, headers = {}) => fetch(`${locked.base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
  try {
    for (const path of ['/api/state', '/api/health', '/api/clock', '/api/scenarios', '/']) assert.equal((await fetch(`${locked.base}${path}`, { headers: remote })).status, 200, path);
    assert.equal((await fetch(`${locked.base}/api/health`, { headers: remote }).then((r) => r.json())).locked, true);
    for (const path of ['/api/reset', '/api/demo/run', '/api/tools/lookup_tenant', '/api/mazed/webhook', '/api/cases/ND-1/actions/A1/approve']) {
      assert.equal((await postAs(path, remote)).status, 401, `${path} refused without the key`);
    }
    assert.equal((await postAs('/mcp', remote)).status, 401);
    assert.equal((await postAs('/mcp')).status, 401, 'MCP always needs the key');
    assert.equal((await postAs('/api/reset?key=secret123', remote)).status, 200);
    assert.equal((await postAs('/api/reset', { ...remote, 'x-nightdesk-key': 'secret123' })).status, 200);
    assert.equal((await postAs('/api/reset')).status, 200, 'the presenting laptop needs no key');
  } finally {
    await locked.app.close();
  }
});
