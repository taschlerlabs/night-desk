import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startApp, post, get, collectEvents, waitUntil } from './helpers.js';

let ctx;
before(async () => {
  ctx = await startApp({ mock: true });
});
after(async () => {
  await ctx.app.close();
});

test('health, empty state and the demo clock at 02:40 with the office closed', async () => {
  const { body: health } = await get(ctx.base, '/api/health');
  assert.equal(health.mode, 'mock', 'the pages still read mode');
  assert.equal(health.runMode, 'mazed');
  assert.deepEqual(health.models, { tenant: 'Percept 1 on Mazed', plumber: 'Grok Voice 3.0 on Mazed', reasoning: 'Grok 4.5' });
  assert.equal(health.room, '', 'no room link unless one is set');
  assert.doesNotMatch(JSON.stringify(health), /grok-4\.7|grok-voice-latest/, 'no model that does not run');
  assert.equal(health.reasoningModel, 'Grok 4.5');
  assert.equal(health.plumberModel, 'Grok Voice 3.0');
  assert.deepEqual(health.onCall, [
    { trade: 'plumber', company: 'Wagner Plumbing', contact: 'Matthias Stadlinger' },
    { trade: 'plumber', company: 'Gruber Pipe Express', contact: null },
    { trade: 'locksmith', company: 'Mayr Locksmiths', contact: null },
  ]);
  assert.deepEqual(health.directory, { buildings: 2, tenants: 3, contractors: 4 });
  assert.doesNotMatch(JSON.stringify(health), /\+43|\d{6}/, 'no phone numbers');
  assert.equal(health.company, 'Danube View Property Management');
  const { body: state } = await get(ctx.base, '/api/state');
  assert.deepEqual([state.cases.length, state.calls.length, state.timeline.length], [0, 0, 0]);
  const { body: clock } = await get(ctx.base, '/api/clock');
  assert.equal(clock.officeOpen, false);
  const vienna = new Date(clock.now).toLocaleTimeString('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit' });
  assert.equal(vienna, '02:40');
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

test('with a key: the board is public and read-only, every change needs the key, except on the machine itself', async () => {
  const locked = await startApp({ mock: true, accessKey: 'secret123' });
  const remote = { 'cf-connecting-ip': '203.0.113.7' }; // what a request through the tunnel carries
  const postAs = (path, headers = {}) => fetch(`${locked.base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });
  try {
    for (const path of ['/api/state', '/api/health', '/api/clock', '/api/scenarios', '/']) assert.equal((await fetch(`${locked.base}${path}`, { headers: remote })).status, 200, path);
    assert.equal((await fetch(`${locked.base}/api/health`, { headers: remote }).then((r) => r.json())).locked, true);
    for (const path of ['/api/reset', '/api/demo/run', '/api/tools/lookup_tenant', '/api/cases/ND-1/actions/A1/approve']) {
      assert.equal((await postAs(path, remote)).status, 401, `${path} refused without the key`);
    }
    // The Mazed webhook without the key is only a hint that Mazed's API has to confirm: nothing happens here.
    assert.equal(await postAs('/api/mazed/webhook', remote).then((r) => r.json()).then((b) => b.verified), false);
    assert.equal((await postAs('/mcp', remote)).status, 401);
    assert.equal((await postAs('/mcp')).status, 401, 'MCP always needs the key');
    assert.equal((await postAs('/api/reset?key=secret123', remote)).status, 200);
    assert.equal((await postAs('/api/reset', { ...remote, 'x-nightdesk-key': 'secret123' })).status, 200);
    assert.equal((await postAs('/api/reset')).status, 200, 'the machine itself needs no key');
  } finally {
    await locked.app.close();
  }
});

test('the npm scripts work in every terminal, and start:mock never dials', async () => {
  const { scripts } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  // Windows can't set a variable in front of a command.
  for (const [name, command] of Object.entries(scripts)) assert.match(command, /^node /, `npm run ${name} starts with node`);
  assert.match(scripts['start:mock'], / --mock$/);
  // Even with live keys and a real plumber call set up, --mock keeps the server scripted.
  const env = { ...process.env, PORT: '0', NIGHTDESK_SNAPSHOT: '', NIGHTDESK_MOCK: '0', NIGHTDESK_PLUMBER: 'mazed', MAZED_AUTH_KEY: 'k', XAI_API_KEY: 'k' };
  const server = spawn(process.execPath, ['src/server.js', '--mock'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env });
  try {
    let out = '';
    for await (const chunk of server.stdout) {
      out += chunk;
      if (out.includes('\n')) break;
    }
    assert.match(out, /SCRIPTED mode/);
  } finally {
    server.kill();
  }
});

test('runMode: mazed without a key, scripted with NIGHTDESK_MOCK=1, xai live with a key', async () => {
  const { loadConfig } = await import('../src/config.js');
  assert.equal(loadConfig({}, {}).runMode, 'mazed');
  assert.equal(loadConfig({}, { NIGHTDESK_MOCK: '1' }).runMode, 'scripted');
  assert.equal(loadConfig({}, { XAI_API_KEY: 'k', NIGHTDESK_MOCK: '1' }).runMode, 'scripted');
  assert.equal(loadConfig({}, { XAI_API_KEY: 'k' }).runMode, 'xai');
  const scripted = loadConfig({}, { NIGHTDESK_MOCK: '1', NIGHTDESK_PLUMBER: 'mazed', MAZED_AUTH_KEY: 'k' });
  assert.deepEqual([scripted.plumberLeg, scripted.mazedAuthKey], ['script', ''], 'a scripted server never places a real call');
  assert.equal(loadConfig({}, { NIGHTDESK_PLUMBER: 'mazed', MAZED_AUTH_KEY: 'k' }).plumberLeg, 'mazed');
});
