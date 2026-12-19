// The phone pages for the direct xAI path: the tenant's phone and the contractor's.
import { api, esc, onState, query, wsUrl } from './common.js';
import { createAudioContext, createPlayer, startMic, startRingtone } from './audio.js';

const $ = (id) => document.getElementById(id);
// /plumber, or ?role=contractor, is the contractor's phone. Everything else is the tenant's.
const role = location.pathname.startsWith('/plumber') || ['contractor', 'plumber'].includes(query.get('role')) ? 'contractor' : 'tenant';
const show = (id, on = true) => $(id).classList.toggle('hidden', !on);
const setState = (text) => ($('state').textContent = text);

let mode = 'mock';
let ctx = null;
let current = null; // { id, ws, stopMic, player }
let stopRing = null;
let muted = false;
let watching = false;
const textsShown = new Set();

function addLine(who, text, cls) {
  const p = document.createElement('p');
  p.className = `line ${cls} fresh`;
  p.innerHTML = `<span class="speaker">${esc(who)}</span>${esc(text)}`;
  $('lines').append(p);
  p.scrollIntoView({ block: 'end', behavior: 'smooth' });
}

// Without a live voice model the agent's lines are read by the browser's own voice.
function speak(text) {
  if (mode !== 'mock' || !$('tts').checked || !window.speechSynthesis) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'en-US';
  speechSynthesis.speak(utterance);
}

const statusText = (status) => ({ connecting: 'Connecting…', answered: 'Connecting…', live: 'Connected', ended: 'Call ended', ringing: 'Ringing…' })[status] || status;

async function openCall(callId, { audio }) {
  const ws = new WebSocket(wsUrl(`/ws/call/${callId}?rate=${ctx?.sampleRate || 24000}`));
  ws.binaryType = 'arraybuffer';
  current = { id: callId, ws, stopMic: null, player: audio ? createPlayer(ctx) : null };
  muted = false;
  $('mute').textContent = 'Mute';
  show('mute', audio);
  $('lines').innerHTML = '';
  textsShown.clear();
  show('incall');
  $('level').parentElement.classList.toggle('hidden', !audio);
  show('say-row', audio);
  show('tenant', false);
  show('contractor', false);

  // Microphone and socket start together. The server buffers audio that arrives before the session is ready.
  if (audio) {
    startMic(ctx, (buffer, peak) => {
      $('level').style.width = muted ? '0%' : `${Math.min(100, peak * 160)}%`;
      if (!muted && ws.readyState === 1) ws.send(buffer);
    })
      .then((stop) => (current ? (current.stopMic = stop) : stop()))
      .catch((error) => setState(`Microphone blocked: ${error.message}. Type instead.`));
  }

  ws.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer) return current?.player?.play(event.data);
    const message = JSON.parse(event.data);
    if (message.type === 'hello') {
      if (message.call.status) setState(statusText(message.call.status));
      for (const line of message.call.transcript.filter((l) => l.role !== 'system')) addLine(line.role === 'agent' ? 'Night Desk' : 'You', line.text, line.role === 'agent' ? 'agent' : 'caller');
    }
    if (message.type === 'status') setState(statusText(message.status));
    if (message.type === 'clear') current?.player?.clear();
    if (message.type === 'transcript') {
      addLine(message.role === 'agent' ? 'Night Desk' : 'You', message.text, message.role === 'agent' ? 'agent' : 'caller');
      if (message.role === 'agent') speak(message.text);
    }
    if (message.type === 'status' && message.status === 'ended') finish();
  };
  ws.onclose = () => finish();
}

function finish() {
  if (!current) return;
  current.stopMic?.();
  current.player?.clear();
  if (current.ws.readyState <= 1) current.ws.close();
  current = null;
  setState('Call ended');
  show('incall', false);
  show(role === 'tenant' ? 'tenant' : 'contractor');
  if (role === 'contractor') show('answer', false);
}

// One person can play both roles: mute the tenant phone while talking to the agent on the plumber phone.
$('mute').addEventListener('click', () => {
  muted = !muted;
  $('mute').textContent = muted ? 'Unmute' : 'Mute';
  setState(muted ? 'Muted, the agent cannot hear you' : 'Connected');
});

$('hangup').addEventListener('click', () => {
  if (!current) return;
  if (current.ws.readyState === 1) current.ws.send(JSON.stringify({ type: 'hangup' }));
  api(`/api/calls/${current.id}/hangup`, {}).catch(() => {});
  finish();
});

const sendTyped = () => {
  const text = $('say').value.trim();
  if (!text || !current || current.ws.readyState !== 1) return;
  current.ws.send(JSON.stringify({ type: 'say', text }));
  $('say').value = '';
};
$('send').addEventListener('click', sendTyped);
$('say').addEventListener('keydown', (e) => e.key === 'Enter' && sendTyped());

// ---- Tenant ----------------------------------------------------------------------------------

// Texts the system sends to this tenant appear on the phone as they would on a real one.
function watchTexts(tenantPhone) {
  if (watching) return;
  watching = true;
  onState((state) => {
    const c = state.cases.at(-1);
    for (const a of c?.actions || []) {
      if (!a.message || a.message.subject || a.message.to !== tenantPhone || textsShown.has(a.id)) continue;
      textsShown.add(a.id);
      addLine('Text message', a.message.body, 'agent sms');
    }
  });
}

async function setupTenant() {
  $('title').textContent = 'After-hours line';
  $('sub').textContent = 'Nikolas Taschler · Margaretenstrasse 42, Apt 7';
  show('tenant');
  show('scenario-row', mode === 'mock');
  if (mode === 'mock') {
    const scenarios = await api('/api/scenarios');
    $('scenario').innerHTML = scenarios.map((s) => `<option value="${esc(s.id)}">${esc(s.title)}</option>`).join('');
  }
  $('call').addEventListener('click', async () => {
    $('call').disabled = true;
    try {
      setState('Calling…');
      if (mode === 'mock') {
        const { call } = await api('/api/demo/run', { scenario: $('scenario').value });
        await openCall(call.id, { audio: false });
        watchTexts(call.from);
      } else {
        ctx = ctx || createAudioContext();
        await ctx.resume();
        const { call } = await api('/api/calls', { mode: 'audio', from: query.get('from') || undefined });
        await openCall(call.id, { audio: true });
        watchTexts(call.from);
      }
    } catch (error) {
      setState(`Could not call: ${error.message}`);
    } finally {
      $('call').disabled = false;
    }
  });
}

// ---- Contractor ------------------------------------------------------------------------------

function setupContractor() {
  const only = query.get('id'); // optional contractor id, for example plumber-1
  $('title').textContent = 'Plumber on call';
  $('sub').textContent = 'Matthias Stadlinger, Wagner Plumbing · rings when Night Desk calls';
  show('contractor');
  let ringingId = null;

  // The tap unlocks audio, which browsers only allow after a gesture. Then the page waits for a call.
  $('arm').addEventListener('click', async () => {
    ctx = ctx || createAudioContext();
    await ctx.resume();
    show('arm', false);
    setState('Waiting for Night Desk to call');
    onState((state) => {
      if (current) return;
      const ringing = state.calls.find((c) => c.role === 'contractor' && c.status === 'ringing' && (!only || c.contractorId === only));
      if (ringing && ringing.id !== ringingId) {
        ringingId = ringing.id;
        setState('Night Desk is calling…');
        show('answer');
        stopRing?.();
        stopRing = startRingtone(ctx);
      } else if (!ringing && ringingId) {
        ringingId = null;
        stopRing?.();
        stopRing = null;
        show('answer', false);
        setState('Waiting for Night Desk to call');
      }
    });
  });

  $('answer').addEventListener('click', async () => {
    if (!ringingId) return;
    const id = ringingId;
    ringingId = null;
    stopRing?.();
    stopRing = null;
    show('answer', false);
    const { call } = await api(`/api/calls/${id}/answer`, {});
    if (!call) return setState('The call was already taken');
    await openCall(id, { audio: mode !== 'mock' });
  });
}

const health = await api('/api/health');
mode = health.mode;
show('tts-row', mode === 'mock');
if (role === 'tenant') setupTenant();
else setupContractor();
