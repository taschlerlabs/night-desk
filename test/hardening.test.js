import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import WebSocket from 'ws';
import { startApp, collectEvents, waitUntil } from './helpers.js';
import { loadConfig } from '../src/config.js';

// The server facing the public internet: the voice stand-in, the viewer cap and the local exemption.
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

test('the voice stand-in takes only the machine itself or a client with the key', async () => {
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

test('the local exemption needs no Origin or a local one, so a page from another site cannot use it', async () => {
  const reset = (headers) => fetch(`${ctx.base}/api/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
  assert.equal((await reset({})).status, 200, 'no Origin, as from curl or our own scripts');
  assert.equal((await reset({ Origin: 'http://localhost:3000' })).status, 200, 'the board on this machine');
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

// Sends raw bytes, for requests fetch refuses to build. Resolves with the status line.
function raw(text) {
  return new Promise((resolve, reject) => {
    let answer = '';
    const socket = net.connect(ctx.port, '127.0.0.1', () => socket.write(text));
    socket.on('data', (chunk) => (answer += chunk));
    socket.on('close', () => resolve(answer.split('\r\n')[0]));
    socket.on('error', reject);
  });
}

test('a malformed request gets an error and the server stays up', async () => {
  assert.match(await raw('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 400/);
  assert.equal(await raw('GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'), '', 'a malformed upgrade is dropped');
  const json = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
  assert.equal((await fetch(`${ctx.base}/api/reset`, { ...json, body: '{not json' })).status, 400);
  assert.equal((await fetch(`${ctx.base}/api/demo/run`, { ...json, body: 'null' })).status, 200, 'no body means the main scenario');
  assert.equal((await fetch(`${ctx.base}/api/reset`, { ...json, body: JSON.stringify({ pad: 'x'.repeat(1.1e6) }) })).status, 413);
  assert.equal((await fetch(`${ctx.base}/api/intake`, { ...json, body: JSON.stringify({ phone: '+43 660 0000007' }) })).status, 200, 'a call without words is answered, not a crash');
  assert.equal((await fetch(`${ctx.base}/api/health`)).status, 200);
});

test('a client that is still sending an oversized body reads the 413, and one that never stops is cut off', async () => {
  const send = (rest) => new Promise((resolve, reject) => {
    let answer = '';
    const socket = net.connect(ctx.port, '127.0.0.1', () => {
      socket.write('POST /api/reset HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 3000000\r\n\r\n');
      socket.write('x'.repeat(1.5e6));
    });
    socket.on('data', (chunk) => {
      if (!answer && rest) setTimeout(() => socket.end('x'.repeat(rest)), 100);
      answer += chunk;
    });
    socket.on('close', () => resolve(answer.split('\r\n')[0]));
    socket.on('error', reject);
  });
  assert.match(await send(1.5e6), /^HTTP\/1\.1 413/, 'the rest of the body goes through');
  assert.match(await send(0), /^HTTP\/1\.1 413/, 'the connection closes without the rest');
});

test('without a key, broken MCP and phone messages cannot stop the server, and remote answers mask phone numbers', async () => {
  const open = await startApp({ mock: true });
  const post = (path, body) => fetch(`${open.base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...REMOTE }, body: JSON.stringify(body) });
  try {
    assert.equal((await (await post('/mcp', { jsonrpc: '2.0', id: 1, method: { toString: null } })).json()).error.code, -32600);
    const { call } = await (await post('/api/calls', {})).json();
    assert.equal(call.from, '+43 660 ••• •• 07');
    const ws = new WebSocket(`ws://127.0.0.1:${open.port}/ws/call/${call.id}`, { headers: REMOTE });
    const hello = JSON.parse(await new Promise((resolve) => ws.on('message', (data) => resolve(data.toString()))));
    assert.equal(hello.call.from, '+43 660 ••• •• 07');
    ws.send('null');
    ws.on('error', () => {});
    ws._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff])); // no valid WebSocket frame
    await new Promise((resolve) => ws.on('close', resolve));
    assert.equal((await fetch(`${open.base}/api/health`)).status, 200);
  } finally {
    await open.app.close();
  }
});

test('a request through a proxy never counts as this machine', async () => {
  for (const header of ['x-forwarded-for', 'x-real-ip', 'forwarded', 'via', 'cf-connecting-ip']) {
    assert.equal((await fetch(`${ctx.base}/api/reset`, { method: 'POST', headers: { [header]: '203.0.113.7' } })).status, 401, header);
  }
});
