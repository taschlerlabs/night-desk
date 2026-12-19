import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, post, collectEvents, waitUntil } from './helpers.js';
import { maskPhones, tidyPhone } from '../src/privacy.js';

// The board is public: readers without the key and not on the server's own machine never see a full phone number.
const KEY = 'secret123';
const REMOTE = { 'cf-connecting-ip': '203.0.113.7' }; // what a request through the tunnel carries
const PHONE = '+43 660 0000007';
let ctx;

before(async () => {
  ctx = await startApp({ mock: true, mockSpeed: 0.03, accessKey: KEY });
  // A case from the server's own machine, with the tenant's phone on the call, the case and the timeline.
  const res = await post(ctx.base, '/api/tools/create_case', { phone: PHONE, args: { description: 'A pipe burst under the kitchen sink, water is running onto the floor.' } });
  assert.equal(res.status, 200);
  await post(ctx.base, '/api/intake', { phone: PHONE, transcript: 'Water is coming through the ceiling.' });
});
after(async () => {
  await ctx.app.close();
});

const stateText = async (path, headers = {}) => {
  const res = await fetch(`${ctx.base}${path}`, { headers });
  assert.equal(res.status, 200);
  return res.text();
};

test('maskPhones keeps the first part and the last two digits, and nothing else changes', () => {
  assert.equal(maskPhones('+43 660 000 00 10'), '+43 660 ••• •• 10');
  assert.equal(maskPhones('+4366000000048'), '+43 660 ••• •• 48');
  assert.equal(maskPhones('0660 0000004'), '0660 ••• •• 04');
  assert.equal(maskPhones('Call 0660-0000067 now'), 'Call 0660 ••• •• 67 now');
  for (const keep of ['2026-12-18T18:40:00.000Z', 'WH-2291-0042', 'EUR 300', '€300', '€1,250.00', '19:20', 'ND-12', 'C14', 'E123', '{"lastToolAt":1766079600000,"speed":0.03}', '2026-12-18T18:40:00+01:00', 'Apt 7, 2nd floor', '1050 Vienna']) {
    assert.equal(maskPhones(keep), keep, keep);
  }
  const json = JSON.stringify({ from: PHONE, to: '+436600000201', note: 'tenant 0660 0000004' });
  assert.deepEqual(JSON.parse(maskPhones(json)), { from: '+43 660 ••• •• 07', to: '+43 660 ••• •• 01', note: 'tenant 0660 ••• •• 04' });
});

test('a public reader gets the masked state, timestamps and amounts unchanged', async () => {
  const full = await stateText('/api/state');
  const masked = await stateText('/api/state', REMOTE);
  assert.ok(full.includes(PHONE), 'the case carries the phone number');
  assert.ok(!masked.includes('0000007'), 'no digits of the number for the public');
  assert.ok(!masked.includes(PHONE));
  assert.ok(masked.includes('+43 660 ••• •• 07'));
  const state = JSON.parse(masked);
  const original = JSON.parse(full);
  assert.equal(state.cases[0].createdAt, original.cases[0].createdAt);
  assert.deepEqual(state.timeline.map((e) => e.at), original.timeline.map((e) => e.at));
  for (const keep of ['WH-2291-0042', '€300']) {
    assert.ok(full.includes(keep), `${keep} is on the board`);
    assert.ok(masked.includes(keep), `${keep} stays readable`);
  }
});

test('the key and this machine get the full number', async () => {
  assert.ok((await stateText(`/api/state?key=${KEY}`, REMOTE)).includes(PHONE));
  assert.ok((await stateText('/api/state', { ...REMOTE, 'x-nightdesk-key': KEY })).includes(PHONE));
  assert.ok((await stateText('/api/state')).includes(PHONE));
  assert.ok(!(await stateText('/api/state?key=wrong', REMOTE)).includes(PHONE));
});

test('timeline titles carry no phone number', async () => {
  const { timeline } = JSON.parse(await stateText('/api/state'));
  assert.ok(timeline.some((e) => e.title === 'Call report from a voice platform' && e.detail === PHONE));
  for (const entry of timeline) assert.equal(maskPhones(entry.title), entry.title, entry.title);
});

test('the event stream is masked for public readers and full with the key', async () => {
  const publicEvents = collectEvents(ctx.base, { headers: REMOTE });
  const keyEvents = collectEvents(ctx.base, { headers: REMOTE, path: `/api/events?key=${KEY}` });
  await waitUntil(() => publicEvents.raw.length >= 1 && keyEvents.raw.length >= 1, 3000, 'first frames');
  // A push after connecting is masked the same way.
  ctx.app.store.log({ kind: 'call', title: 'Test entry', detail: '0660 0000004' });
  await waitUntil(() => publicEvents.raw.at(-1)?.includes('Test entry') && keyEvents.raw.at(-1)?.includes('Test entry'), 3000, 'pushed frames');
  for (const frame of publicEvents.raw) {
    assert.ok(!frame.includes('0000007') && !frame.includes('0000004'), 'no full number in a public frame');
    assert.ok(frame.includes('+43 660 ••• •• 07'));
  }
  assert.ok(publicEvents.raw.at(-1).includes('0660 ••• •• 04'));
  assert.ok(keyEvents.raw.every((frame) => frame.includes(PHONE)));
  assert.ok(keyEvents.raw.at(-1).includes('0660 0000004'));
  await publicEvents.stop();
  await keyEvents.stop();
});

test('without a key set, remote readers still get the masked copy', async () => {
  const open = await startApp({ mock: true });
  try {
    await post(open.base, '/api/intake', { phone: PHONE, transcript: 'The heating is off.' });
    const text = await (await fetch(`${open.base}/api/state`, { headers: REMOTE })).text();
    assert.ok(!text.includes('0000007'));
    assert.ok((await (await fetch(`${open.base}/api/state`)).text()).includes(PHONE));
  } finally {
    await open.app.close();
  }
});

test('a phone number from the settings is tidied into a form that gets masked', () => {
  for (const [raw, tidy] of [['+43 (660) 0000007', '+43 660 0000007'], ['+43.660.0000007', '+43 660 0000007'], ['436600000007', '+436600000007'], ['+43 (0) 660 0000007', '+43 660 0000007'], ['0660 0000007', '0660 0000007'], ['', ''], [undefined, '']]) {
    assert.equal(tidyPhone(raw), tidy);
    if (tidy) assert.match(maskPhones(tidy), /••• •• 07$/);
  }
});

test('numbers in other forms are masked too, and no foreign country code is guessed', () => {
  for (const raw of ['436600000007', '(0660) 000 00 07', '0660.000.0007']) {
    for (const json of [JSON.stringify({ detail: raw }), JSON.stringify({ text: `Call me on ${raw} please` })]) {
      assert.match(maskPhones(json), /660 ••• •• 07/, json);
      assert.ok(!maskPhones(json).includes(raw));
    }
  }
  for (const raw of ['6600000007', '660 0000007', '4155550123']) assert.equal(tidyPhone(raw), raw, 'never dialed abroad by a guess');
  for (const keep of ['{"date":"2026-12-18"}', '{"at":1766079600000}', '{"ms":0.0431234567}', '{"time":"03:20"}', '{"cost":"EUR 4.600"}']) assert.equal(maskPhones(keep), keep);
});

test('international numbers with brackets are masked', () => {
  for (const [raw, rest] of [['+1 (415) 555-0171', '555-0171'], ['(+43) 660 0000007', '0000007'], ['+43 (0)660 0000007', '0000007'], ['+1.415.555.0171', '555.0171']]) {
    for (const text of [raw, `Call ${raw} now`, JSON.stringify({ detail: raw })]) {
      const out = maskPhones(text);
      assert.ok(out.includes('•••') && !out.includes(rest), `${text} -> ${out}`);
    }
  }
  for (const keep of ['+28 s', '+1:05', 'EUR 120 + 85', '(40 minutes)', '2026-12-18T02:40:00+01:00']) assert.equal(maskPhones(keep), keep);
});
