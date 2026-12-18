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
  assert.equal(health.voiceLabel, 'Grok Voice on Mazed', 'without an xAI key the voice runs on Mazed');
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

test('access key protects the API when set', async () => {
  const locked = await startApp({ mock: true, accessKey: 'secret123' });
  try {
    assert.equal((await fetch(`${locked.base}/api/state`)).status, 401);
    assert.equal((await fetch(`${locked.base}/api/state?key=secret123`)).status, 200);
    assert.equal((await fetch(`${locked.base}/api/state`, { headers: { 'x-nightdesk-key': 'secret123' } })).status, 200);
    assert.equal((await fetch(`${locked.base}/`)).status, 200, 'pages stay public, the API is locked');
  } finally {
    await locked.app.close();
  }
});
