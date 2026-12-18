import fs from 'node:fs';
import path from 'node:path';
import { demoNow } from './rules.js';

// Mazed posts JSON for session.completed, transfer.requested, report.generated and deployment.updated.
// The payload fields are not documented yet, so every body is kept as it came and read with care.

const FINISHED = /complet|finish|ended|end$|hangup|hung_up/i;

export function createMazedWebhook({ config, store, calls, mcp, plumberMcp }) {
  // A finished plumber call ends before the tenant's: the demo plays it that way, so it is matched first.
  function liveCall(sessionId) {
    const live = [...(plumberMcp?.liveCalls() || []), ...mcp.liveCalls()];
    return live.find((c) => sessionId && c.mazedSessionId === sessionId) || plumberMcp?.liveCalls().at(-1) || mcp.liveCalls().at(-1) || null;
  }

  function keepRaw(raw, headers) {
    if (!config.mazedLogPath) return;
    fs.mkdirSync(path.dirname(config.mazedLogPath), { recursive: true });
    fs.appendFileSync(config.mazedLogPath, `${JSON.stringify({ receivedAt: new Date().toISOString(), contentType: headers['content-type'] || null, body: raw })}\n`);
  }

  function handle(raw, headers = {}) {
    keepRaw(raw, headers);
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const data = body && typeof body === 'object' ? { ...body, ...(isObject(body.data) ? body.data : {}), ...(isObject(body.session) ? body.session : {}) } : {};
    const type = String(first(body?.type, body?.event, body?.event_type, body?.name, data.type) || '');
    const sessionId = first(data.session_id, data.sessionId, body?.session?.id, body?.data?.id, data.id) || null;
    const transcript = readTranscript(first(data.transcript, data.messages, data.conversation));
    const finished = type ? FINISHED.test(type) : Boolean(transcript.length) || !body;

    if (!finished) {
      store.log({ kind: 'call', title: `Mazed event: ${type || 'unknown'}`, reason: 'Webhook /api/mazed/webhook' });
      return { ok: true, event: type || null, finished: false };
    }

    const call = liveCall(sessionId);
    const seconds = Number(first(data.duration_seconds, data.durationSeconds, data.duration));
    if (call) {
      if (sessionId) call.mazedSessionId = sessionId;
      if (transcript.length && !call.transcript.length) call.transcript.push(...transcript);
    }
    store.log({
      kind: 'call',
      title: 'Mazed call finished',
      detail: [Number.isFinite(seconds) && seconds > 0 ? `${Math.round(seconds)} s` : null, transcript.length ? `${transcript.length} transcript lines` : null].filter(Boolean).join(', ') || null,
      reason: `Webhook ${type || 'without event type'}`,
      callId: call?.id,
      caseId: call?.caseId,
    });
    // Ending the call runs what the agent skipped and writes the manager's summary, as a hang-up does.
    if (call) calls.endCall(call.id, 'Mazed reported the call finished');
    else store.changed();
    return { ok: true, event: type || null, finished: true, call_id: call?.id || null };
  }

  return { handle };
}

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const first = (...values) => values.find((v) => v !== undefined && v !== null && v !== '');

// Accepts a plain string or a list of turns in the usual shapes ({ role, text }, { speaker, content }, ...).
function readTranscript(value) {
  const at = demoNow().toISOString();
  if (typeof value === 'string') return value.trim() ? [{ role: 'caller', text: value.trim(), at }] : [];
  if (!Array.isArray(value)) return [];
  return value
    .map((turn) => {
      if (typeof turn === 'string') return { role: 'caller', text: turn, at };
      const who = String(first(turn?.role, turn?.speaker, turn?.from) || '').toLowerCase();
      const text = first(turn?.text, turn?.content, turn?.message, turn?.transcript);
      if (typeof text !== 'string' || !text.trim()) return null;
      const role = /agent|assistant|bot|ai/.test(who) ? 'agent' : /system|tool/.test(who) ? 'system' : 'caller';
      return { role, text: text.trim(), at };
    })
    .filter(Boolean);
}
