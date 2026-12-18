import fs from 'node:fs';
import path from 'node:path';
import { demoNow } from './rules.js';

// Mazed posts JSON for session.completed, transfer.requested, report.generated and deployment.updated.
// The payload fields are not documented yet, so every body is kept as it came and read with care.

const FINISHED = /complet|finish|ended|end$|hangup|hung_up|fail/i;
// Session states that mean the call is over.
const OVER = ['completed', 'abandoned', 'ended', 'failed', 'error', 'timeout'];

export function createMazedWebhook({ config, store, calls, mcp, plumberMcp }) {
  // A finished plumber call ends before the tenant's: the demo plays it that way, so it is matched first.
  function liveCall(sessionId) {
    const live = [...(plumberMcp?.liveCalls() || []), ...mcp.liveCalls()];
    return live.find((c) => sessionId && c.mazedSessionId === sessionId) || plumberMcp?.liveCalls().at(-1) || mcp.liveCalls().at(-1) || null;
  }

  function keepRaw(raw, headers, extra = {}) {
    if (!config.mazedLogPath) return;
    fs.mkdirSync(path.dirname(config.mazedLogPath), { recursive: true });
    fs.appendFileSync(config.mazedLogPath, `${JSON.stringify({ receivedAt: new Date().toISOString(), contentType: headers['content-type'] || null, ...extra, body: raw })}\n`);
  }

  // Deliveries without the key are logged too, but at most 30 lines a minute and 2 KB each, so a flood cannot fill the disk.
  const unkeyedLines = [];
  function keepUnkeyed(raw, headers, verified) {
    while (unkeyedLines.length && Date.now() - unkeyedLines[0] > 60000) unkeyedLines.shift();
    if (unkeyedLines.length >= 30) return;
    unkeyedLines.push(Date.now());
    try {
      keepRaw(String(raw || '').slice(0, 2048), headers, { verified });
    } catch {
      // The log is a record, not a step: the webhook answers anyway.
    }
  }

  function parse(raw) {
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const data = body && typeof body === 'object' ? { ...body, ...(isObject(body.data) ? body.data : {}), ...(isObject(body.session) ? body.session : {}) } : {};
    const type = String(first(body?.type, body?.event, body?.event_type, body?.name, data.type) || '');
    const sessionId = first(data.session_id, data.sessionId, body?.session?.id, body?.data?.id, data.id) || null;
    return { body, data, type, sessionId };
  }

  // A request with the key: trusted as it is.
  function handle(raw, headers = {}) {
    keepRaw(raw, headers);
    const { body, data, type, sessionId } = parse(raw);
    const transcript = readTranscript(first(data.transcript, data.messages, data.conversation));
    const finished = type ? FINISHED.test(type) : Boolean(transcript.length) || !body;

    if (!finished) {
      // Not an outcome: the server console only, never the board.
      console.log(`Mazed event: ${clean(type) || 'unknown'}`);
      return { ok: true, event: type || null, finished: false };
    }
    return finish({ call: liveCall(sessionId), sessionId, transcript, data, type });
  }

  // Mazed's webhook form cannot hold our key. A request without it is only a hint: its session id is checked with
  // GET {MAZED_API_URL}/sessions/{id}, and only a finished session of one of our agents ends a call. Never logs the key.
  const verifying = new Set();
  const recent = []; // times of verification requests in the last minute
  const ignoredLines = [];
  function ignored(why) {
    // The server console only, at most five lines a minute. A rejected event never reaches the board.
    while (ignoredLines.length && Date.now() - ignoredLines[0] > 60000) ignoredLines.shift();
    if (ignoredLines.length < 5) {
      ignoredLines.push(Date.now());
      console.log(`Mazed event ignored: could not verify (${why})`);
    }
    return { ok: true, verified: false };
  }

  async function handleUnverified(raw, headers = {}) {
    let result;
    try {
      result = await verifyAndFinish(raw);
    } catch {
      result = ignored('The check failed');
    }
    keepUnkeyed(raw, headers, Boolean(result?.verified));
    return result;
  }

  async function verifyAndFinish(raw) {
    const { body, sessionId } = parse(raw);
    const id = typeof sessionId === 'string' && /^[\w-]{1,64}$/.test(sessionId) ? sessionId : null;
    if (!id) return ignored('The event names no session');
    if (!config.mazedAuthKey) return ignored('No Mazed key is set to check the session');
    while (recent.length && Date.now() - recent[0] > 60000) recent.shift();
    if (verifying.has(id) || recent.length >= 30) return ignored('Too many unverified events');
    verifying.add(id);
    recent.push(Date.now());
    let session = null;
    try {
      const res = await fetch(`${String(config.mazedApiUrl || '').replace(/\/+$/, '')}/sessions/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${config.mazedAuthKey}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      session = res.ok ? await res.json().catch(() => null) : null;
    } catch {
      session = null;
    } finally {
      verifying.delete(id);
    }
    if (!isObject(session) || session.id !== id) return ignored('Mazed does not know this session');
    const status = String(session.status || '').toLowerCase();
    if (!OVER.includes(status)) return ignored(`The session is ${clean(status) || 'not over'}`);
    // The session is confirmed by Mazed, so its agent or project, or the event's project, names whose call it was.
    const owners = [session.agent_id, session.project_id, isObject(body) ? body.project_id : null].filter((v) => typeof v === 'string' && v);
    const tenantAgent = Boolean(config.mazedTenantAgent) && owners.includes(config.mazedTenantAgent);
    const plumberAgent = !tenantAgent && [config.mazedPlumberAgent, config.mazedPlumberProject].some((id) => id && owners.includes(id));
    if (!tenantAgent && !plumberAgent) return ignored('The session belongs to another agent');
    const live = tenantAgent ? mcp.liveCalls() : plumberMcp?.liveCalls() || [];
    const call = live.find((c) => c.mazedSessionId === id) || live.filter((c) => !c.mazedSessionId).at(-1) || null;
    const transcript = readTranscript(first(session.transcript, session.messages));
    return { ...finish({ call, sessionId: id, transcript, data: session, type: `session.${status}` }), verified: true };
  }

  function finish({ call, sessionId, transcript, data, type }) {
    const seconds = Number(first(data.duration_seconds, data.durationSeconds, data.duration));
    if (call) {
      if (sessionId) call.mazedSessionId = sessionId;
      if (transcript.length && !call.transcript.length) call.transcript.push(...transcript);
    }
    store.log({
      kind: 'call',
      title: 'Mazed call finished',
      detail: [Number.isFinite(seconds) && seconds > 0 ? `${Math.round(seconds)} s` : null, transcript.length ? `${transcript.length} transcript lines` : null].filter(Boolean).join(', ') || null,
      reason: 'Call ended in Mazed',
      callId: call?.id,
      caseId: call?.caseId,
    });
    // Ending the call runs what the agent skipped and writes the manager's summary, as a hang-up does.
    if (call) calls.endCall(call.id, 'Mazed reported the call finished');
    else store.changed();
    return { ok: true, event: type || null, finished: true, call_id: call?.id || null };
  }

  return { handle, handleUnverified };
}

const clean = (value) => String(value ?? '').replace(/[^\w.-]/g, '').slice(0, 40);
const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const first = (...values) => values.find((v) => v !== undefined && v !== null && v !== '');

// Accepts a plain string or a list of turns in the usual shapes ({ role, text }, { speaker, content }, ...).
export function readTranscript(value) {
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
