import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import { startApp, post, get, waitUntil, byKind } from './helpers.js';
import { TENANT_TOOLS, CONTRACTOR_TOOLS } from '../src/tool-defs.js';

// The live code path (mock off, key set) against local stand-ins for the xAI API.
// It proves headers, payload shapes and event handling as documented, not that the real server agrees.

const KEY = 'test-key-not-real';
const grokAnswer = {
  category: 'water_damage',
  emergency: true,
  urgency: 'immediate',
  caller_language: 'en',
  safety_actions: ['close_local_valve', 'close_main_valve', 'avoid_electrics', 'take_photos'],
  contractor_trade: 'plumber',
  notify: ['tenant_text', 'neighbor_below', 'owner_email', 'insurance_report'],
  affects_other_unit: true,
  estimated_cost_eur: 900,
  tenant_pays: false,
  summary_en: 'Water leaks from the wall under the kitchen sink into the apartment below',
  reasoning: 'Running water outside office hours',
};

let fakeHttp;
let httpRequests = [];
let delayMs = 0;
let grokSays = {}; // what a test changes in Grok's answer

before(async () => {
  fakeHttp = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    httpRequests.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
    await new Promise((r) => setTimeout(r, delayMs));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/v1/chat/completions') res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ ...grokAnswer, ...grokSays }) } }] }));
    else res.end(JSON.stringify({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({ ...grokAnswer, ...grokSays }) }] }] }));
  });
  await new Promise((r) => fakeHttp.listen(0, '127.0.0.1', r));
});
after(() => fakeHttp.close());

async function liveApp(overrides = {}) {
  const ctx = await startApp({
    mock: false,
    apiKey: KEY,
    baseUrl: `http://127.0.0.1:${fakeHttp.address().port}/v1`,
    fakeRealtime: true,
    fakeExpectKey: KEY,
    mockSpeed: 0.03,
    autoAnswerMs: 300,
    autopilotMs: 0,
    ...overrides,
  });
  ctx.config.realtimeUrl = `ws://127.0.0.1:${ctx.port}/mock-realtime`;
  return ctx;
}

test('live text call: realtime protocol, tool batching and Grok classification', async () => {
  httpRequests = [];
  const ctx = await liveApp();
  try {
    const { body } = await post(ctx.base, '/api/demo/run', { scenario: 'main_demo' });
    const state = await waitUntil(async () => {
      const { body: s } = await get(ctx.base, '/api/state');
      return s.calls.length === 2 && s.calls.every((c) => c.status === 'ended') ? s : null;
    }, 40000, 'the live main demo');
    const caseRecord = state.cases[0];
    assert.ok(body.call.id);

    // Grok text call: Responses API, strict structured output, key in the header
    const classify = httpRequests.find((r) => r.path === '/v1/responses');
    assert.ok(classify, 'POST /v1/responses was called');
    assert.equal(classify.auth, `Bearer ${KEY}`);
    assert.equal(classify.body.model, 'grok-4.7');
    assert.equal(classify.body.text.format.type, 'json_schema');
    assert.equal(classify.body.text.format.name, 'case_classification');
    assert.equal(classify.body.text.format.strict, true);
    assert.ok(classify.body.text.format.schema.required.includes('safety_actions'));
    assert.equal(caseRecord.classifiedBy.source, 'grok');
    assert.equal(caseRecord.estimate, 900, 'Grok estimate used');
    assert.equal(caseRecord.summaryEn, grokAnswer.summary_en, 'Grok summary used');

    // Voice: URL, auth and session.update per the docs
    const log = ctx.app.fake.log;
    const conns = log.filter((e) => e.type === 'connection');
    assert.equal(conns.length, 2, 'tenant leg and plumber leg');
    for (const c of conns) {
      assert.match(c.url, /model=grok-voice-latest/);
      assert.equal(c.auth, `Bearer ${KEY}`);
    }
    const [tenantConn, contractorConn] = conns.map((c) => c.conn);
    const events = (conn, type) => log.filter((e) => e.conn === conn && e.type === type);

    const tenantUpdate = events(tenantConn, 'session.update')[0].session;
    assert.equal(tenantUpdate.voice, 'eve');
    assert.equal(tenantUpdate.turn_detection, null, 'text calls use manual turns');
    assert.deepEqual(tenantUpdate.audio.input.format, { type: 'audio/pcm', rate: 24000 });
    assert.match(tenantUpdate.instructions, /^## Role & Persona/);
    assert.match(tenantUpdate.instructions, /caller ID is \+43 660 0000007/);
    assert.deepEqual(tenantUpdate.tools.map((t) => t.name), TENANT_TOOLS.map((t) => t.name));
    assert.ok(tenantUpdate.audio.input.transcription.keyterms.includes('Nikolas Taschler'));
    assert.equal(tenantUpdate.audio.input.transcription.model, undefined, 'the transcription model stays opt-in');
    for (const tool of tenantUpdate.tools) {
      assert.equal(tool.type, 'function');
      assert.equal(tool.parameters.type, 'object');
    }
    const contractorUpdate = events(contractorConn, 'session.update')[0].session;
    assert.deepEqual(contractorUpdate.tools.map((t) => t.name), CONTRACTOR_TOOLS.map((t) => t.name));
    assert.match(contractorUpdate.instructions, /Basement, door B/);

    // Each tool output goes back once, and one response.create follows per agent turn (9 scripted turns)
    const outputs = events(tenantConn, 'conversation.item.create').filter((e) => e.item.type === 'function_call_output');
    assert.equal(outputs.length, 6);
    assert.equal(new Set(outputs.map((o) => o.item.call_id)).size, 6);
    assert.ok(outputs.every((o) => typeof o.item.output === 'string' && JSON.parse(o.item.output)));
    assert.equal(events(tenantConn, 'response.create').length, 9, 'parallel tool calls get one response.create');
    const system = events(tenantConn, 'conversation.item.create').find((e) => e.item.role === 'system');
    assert.match(system.item.content[0].text, /confirmed arrival in about 40 minutes/);

    assert.equal(caseRecord.eta.minutes, 40);
    assert.equal(byKind(caseRecord, 'owner_email').state, 'waiting_approval');
    assert.match(byKind(caseRecord, 'owner_email').message.body, /about €900/);
    assert.equal(byKind(caseRecord, 'notify_neighbor').state, 'done');
  } finally {
    await ctx.app.close();
  }
});

test('live audio call: the phone WebSocket bridges PCM both ways', async () => {
  const ctx = await liveApp();
  try {
    const { body } = await post(ctx.base, '/api/calls', { mode: 'audio' });
    const phone = new WebSocket(`ws://127.0.0.1:${ctx.port}/ws/call/${body.call.id}?rate=16000`);
    const received = { binary: 0, transcripts: [] };
    phone.on('message', (data, isBinary) => {
      if (isBinary) received.binary += 1;
      else {
        const m = JSON.parse(data.toString());
        if (m.type === 'transcript') received.transcripts.push(m.text);
      }
    });
    await new Promise((r) => phone.on('open', r));
    const chunk = Buffer.alloc(3200, 7); // 100 ms at 16 kHz
    phone.send(chunk);
    await waitUntil(() => received.transcripts.length && received.binary, 10000, 'greeting audio and transcript');

    const log = ctx.app.fake.log;
    const update = log.find((e) => e.type === 'session.update').session;
    assert.deepEqual(update.turn_detection, { type: 'server_vad' });
    assert.equal(update.audio.input.format.rate, 16000);
    assert.equal(update.audio.output.format.rate, 16000);
    const append = await waitUntil(() => log.find((e) => e.type === 'input_audio_buffer.append'), 5000, 'audio append');
    assert.equal(append.audio, chunk.toString('base64'), 'mic audio forwarded as base64 PCM16');
    assert.match(received.transcripts[0], /Night Desk/);

    phone.send(JSON.stringify({ type: 'hangup' }));
    await waitUntil(async () => (await get(ctx.base, '/api/state')).body.calls[0].status === 'ended', 5000, 'hang-up');
    phone.close();
  } finally {
    await ctx.app.close();
  }
});

test('Grok too slow: the case still opens on the building rules', async () => {
  delayMs = 400;
  const ctx = await liveApp({ classifyTimeoutMs: 100 });
  try {
    const { body } = await post(ctx.base, '/api/intake', { phone: '+43 660 0000007', transcript: 'Water is coming through the ceiling from above.' });
    assert.equal(body.category, 'water_damage');
    const { body: state } = await get(ctx.base, '/api/state');
    assert.equal(state.cases[0].classifiedBy.source, 'rules');
    assert.match(state.cases[0].classifiedBy.note, /Grok took over 100 ms/);
  } finally {
    delayMs = 0;
    await ctx.app.close();
  }
});

test('background classification: the rules answer at once, Grok confirms afterwards', async () => {
  delayMs = 300;
  const ctx = await liveApp({ classifyMode: 'background' });
  try {
    const started = Date.now();
    const { body } = await post(ctx.base, '/api/intake', { phone: '+43 660 0000007', transcript: 'Water is coming out of the wall and into the apartment below.' });
    assert.ok(Date.now() - started < 250, 'no wait for Grok');
    assert.equal(body.category, 'water_damage');
    const state = await waitUntil(async () => {
      const { body: s } = await get(ctx.base, '/api/state');
      return s.cases[0]?.classifiedBy.source === 'grok' ? s : null;
    }, 5000, 'the Grok review');
    assert.ok(state.timeline.some((e) => e.title.startsWith('Grok confirmed: Water damage')));
    assert.match(state.cases[0].summaryEn, /kitchen sink/);
  } finally {
    delayMs = 0;
    await ctx.app.close();
  }
});

test('legacy Chat Completions variant sends response_format json_schema', async () => {
  httpRequests = [];
  const ctx = await liveApp({ textApi: 'chat' });
  try {
    await post(ctx.base, '/api/intake', { phone: '+43 660 0000007', summary: 'Burst pipe in the kitchen' });
    const req = httpRequests.find((r) => r.path === '/v1/chat/completions');
    assert.equal(req.body.response_format.type, 'json_schema');
    assert.equal(req.body.response_format.json_schema.name, 'case_classification');
    assert.equal(req.body.messages[0].role, 'system');
    assert.equal((await get(ctx.base, '/api/state')).body.cases[0].classifiedBy.source, 'grok');
  } finally {
    await ctx.app.close();
  }
});

test('a company rule overrules Grok too: a smell of gas stays an emergency, and the manager reviews it', async () => {
  const ctx = await liveApp();
  try {
    await post(ctx.base, '/api/intake', { phone: '+43 660 0000007', transcript: 'There is a strong smell of gas in the stairwell.' });
    const { body: state } = await get(ctx.base, '/api/state');
    const c = state.cases[0];
    assert.deepEqual([c.category, c.emergency, c.classifiedBy.source, c.classifiedBy.overruled], ['gas', true, 'rules', true]);
    assert.deepEqual(c.flags, ['review']);
    assert.ok(state.timeline.some((e) => e.title.startsWith('Rules overruled Grok') && e.reason === 'Grok said Water damage, emergency yes. The manager should review the plan'));
  } finally {
    await ctx.app.close();
  }
});

test('an emergency that Grok sees in a plain repair alerts the manager', async () => {
  for (const classifyMode of ['sync', 'background']) {
    grokSays = { category: 'other_repair', emergency: true, safety_actions: [], contractor_trade: 'none' };
    const ctx = await liveApp({ classifyMode });
    try {
      await post(ctx.base, '/api/intake', { phone: '+43 660 0000007', transcript: 'The bathroom tap drips.' });
      const c = await waitUntil(async () => {
        const one = (await get(ctx.base, '/api/state')).body.cases[0];
        return byKind(one, 'manager_alert')?.state === 'done' ? one : null;
      }, 3000, `the alert (${classifyMode})`);
      assert.deepEqual([c.needsPerson, byKind(c, 'ticket')], [true, undefined], classifyMode);
    } finally {
      grokSays = {};
      await ctx.app.close();
    }
  }
});

test('Grok cannot drop the safety steps, the contractor or the owner email of a company rule', async () => {
  grokSays = { safety_actions: [], contractor_trade: 'none', urgency: 'next_working_day', notify: [], tenant_pays: true, estimated_cost_eur: 50 };
  const ctx = await liveApp();
  try {
    await post(ctx.base, '/api/intake', { phone: '+43 660 0000007', transcript: 'A pipe burst and water is all over the floor.' });
    const c = (await get(ctx.base, '/api/state')).body.cases[0];
    assert.equal(c.classifiedBy.source, 'grok');
    assert.deepEqual(c.safetyCodes, ['close_local_valve', 'close_main_valve', 'avoid_electrics', 'take_photos']);
    assert.equal(c.contractor.company, 'Wagner Plumbing');
    assert.equal(c.tenantPays, false);
    assert.ok(c.estimate > c.ownerLimit, 'an estimate below the rates does not hide the cost from the owner');
    assert.ok(byKind(c, 'owner_email'));
  } finally {
    grokSays = {};
    await ctx.app.close();
  }
});
