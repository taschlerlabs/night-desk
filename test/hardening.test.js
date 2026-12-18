import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startApp, collectEvents, waitUntil } from './helpers.js';
import { loadConfig } from '../src/config.js';

// The server facing the public tunnel: the voice stand-in, the viewer cap and the laptop's own exemption.
const KEY = 'secret123';
const REMOTE = { 'cf-connecting-ip': '203.0.113.7' };
let ctx;

before(async () => {
  ctx = await startApp({ mock: true, accessKey: KEY, maxStreamClients: 2 });
});
after(async () => {
  await ctx.app.close();
});

// Resolves 'open' when the WebSocket upgrade is accepted, 'refused' when the server drops it.
function upgrade(path, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}${path}`, { headers });
    ws.on('open', () => {
      ws.close();
      resolve('open');
    });
    ws.on('error', () => resolve('refused'));
    ws.on('unexpected-response', () => resolve('refused'));
  });
}

test('the voice stand-in takes only the laptop itself or a client with the key', async () => {
  assert.equal(await upgrade('/mock-realtime'), 'open', 'our own server connects over loopback');
  assert.equal(await upgrade('/mock-realtime', REMOTE), 'refused', 'nobody through the tunnel without the key');
  assert.equal(await upgrade('/mock-realtime?key=wrong', REMOTE), 'refused');
  assert.equal(await upgrade('/mock-realtime', { Origin: 'https://evil.example' }), 'refused', 'no page from another site');
  assert.equal(await upgrade(`/mock-realtime?key=${KEY}`, REMOTE), 'open');
  assert.equal(await upgrade('/mock-realtime', { ...REMOTE, 'x-nightdesk-key': KEY }), 'open');
});

test('the live board takes a limited number of viewers, and frees a place when one leaves', async () => {
  assert.equal(loadConfig({}, {}).maxStreamClients, 200);
  assert.equal(loadConfig({}, { NIGHTDESK_MAX_STREAMS: '50' }).maxStreamClients, 50);
  assert.equal(loadConfig({}, { NIGHTDESK_MAX_STREAMS: '0' }).maxStreamClients, 200);
  assert.equal(loadConfig({}, { NIGHTDESK_MAX_STREAMS: '-5' }).maxStreamClients, 200);
  assert.equal(loadConfig({}, { NIGHTDESK_MAX_STREAMS: 'nope' }).maxStreamClients, 200);
  const first = collectEvents(ctx.base, { headers: REMOTE });
  const second = collectEvents(ctx.base, { headers: REMOTE });
  await waitUntil(() => first.raw.length && second.raw.length, 3000, 'two viewers');
  const refused = await fetch(`${ctx.base}/api/events`, { headers: REMOTE });
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: 'Too many viewers' });
  assert.equal((await fetch(`${ctx.base}/api/state`, { headers: REMOTE })).status, 200, 'polling still works');
  await first.stop();
  // The server notices the closed stream a moment later. Then the place is free again.
  await waitUntil(async () => {
    const controller = new AbortController();
    const res = await fetch(`${ctx.base}/api/events`, { headers: REMOTE, signal: controller.signal });
    controller.abort();
    return res.status === 200;
  }, 3000, 'a viewer after one left');
  await second.stop();
});

test('the laptop exemption needs no Origin or a local one, so a page from another site cannot use it', async () => {
  const reset = (headers) => fetch(`${ctx.base}/api/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
  assert.equal((await reset({})).status, 200, 'no Origin, as from curl or our own scripts');
  assert.equal((await reset({ Origin: 'http://localhost:3000' })).status, 200, 'the board on the laptop');
  assert.equal((await reset({ Origin: 'http://127.0.0.1:3000' })).status, 200);
  assert.equal((await reset({ Origin: 'http://[::1]:3000' })).status, 200);
  for (const origin of ['https://evil.example', 'http://localhost.evil.example', 'null', 'not a url']) {
    assert.equal((await reset({ Origin: origin })).status, 401, origin);
  }
  assert.equal((await reset({ Origin: 'https://evil.example', 'x-nightdesk-key': KEY })).status, 200, 'the key still works from anywhere');
  // A page from another site also reads only the masked board.
  await fetch(`${ctx.base}/api/intake`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '+43 660 0000007', transcript: 'A pipe burst.' }) });
  const foreign = await (await fetch(`${ctx.base}/api/state`, { headers: { Origin: 'https://evil.example' } })).text();
  assert.ok(!foreign.includes('0000007'));
  assert.ok((await (await fetch(`${ctx.base}/api/state`)).text()).includes('+43 660 0000007'));
});
