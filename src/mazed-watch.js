import { classifyByRules, demoNow } from './rules.js';
import { mainWater } from './orchestrator.js';

// Watches the tenant agent's live Mazed sessions over Mazed's REST API, so the case never depends on the agent
// choosing the right tool: GET {MAZED_API_URL}/sessions?agent_id=<tenant agent>&status=active finds the calls,
// GET {MAZED_API_URL}/sessions/{id} reads each one's transcript while it runs. Read-only GETs, 5 s timeout each,
// only with MAZED_AUTH_KEY set. The key is never logged.

const OVER = new Set(['completed', 'abandoned', 'ended', 'failed']);
// What the agent says when the picture shows the problem: only a sentence that starts with "Yes, I can see",
// "I can see" or "I see" counts, and only that sentence is shown. "Turn on your camera so I can see" never counts.
const SEES = /^(?:yes,?\s+)?i (?:can )?see\b(?!,)/i;
export function seenSentence(text) {
  for (const sentence of String(text || '').split(/(?<=[.!?…])\s+/)) {
    const clean = sentence.trim();
    if (SEES.test(clean)) return clean;
  }
  return null;
}
// A caller sentence that names no known problem still opens the case after this long, if it has 6 words or more.
const LOOSE_AFTER_MS = 20000;
// The watchdog opens a case only within this long of the session start.
const OPEN_WITHIN_MS = 5 * 60000;

export function createMazedWatch({ config, store, calls, mcp, orchestrator, directory }) {
  const sessions = new Map(); // Mazed session id -> { callId, missing, startedAt, busy }
  let timer = null;
  let stopped = true;
  let ticking = false;

  const api = () => String(config.mazedApiUrl || '').replace(/\/+$/, '');
  async function getJson(path) {
    const res = await fetch(`${api()}${path}`, {
      headers: { Authorization: `Bearer ${config.mazedAuthKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    return res.ok ? res.json().catch(() => null) : null;
  }

  // Without a key it only checks the settings, often, so a key set at runtime starts the polls at once.
  // NIGHTDESK_MAZED_SESSION_POLL_MS=0 turns the watchdog off.
  const configured = () => Boolean(config.mazedAuthKey && config.mazedTenantAgent && Number(config.mazedSessionPollMs) !== 0);
  function schedule() {
    if (stopped) return;
    const every = Math.max(20, Number(config.mazedSessionPollMs) || 2000);
    timer = setTimeout(tick, configured() ? every : Math.min(every, 100));
    timer.unref?.();
  }

  async function tick() {
    if (stopped || ticking) return schedule();
    ticking = true;
    try {
      if (configured()) await poll();
    } catch {
      // A failed poll waits for the next one.
    } finally {
      ticking = false;
      schedule();
    }
  }

  async function poll() {
    let list = null;
    try {
      list = await getJson(`/sessions?agent_id=${encodeURIComponent(config.mazedTenantAgent)}&status=active`);
    } catch {
      list = null;
    }
    const active = Array.isArray(list?.data) ? list.data.filter((s) => s && typeof s.id === 'string' && (!s.status || s.status === 'active')) : null;
    if (active) {
      const ids = new Set(active.map((s) => s.id));
      for (const s of active) if (!sessions.has(s.id)) attach(s);
      // Gone from the active list for two polls in a row: the call is over.
      for (const [id, entry] of sessions) {
        if (ids.has(id)) entry.missing = 0;
        else if (++entry.missing >= 2) finish(id, 'gone');
      }
    }
    await Promise.all([...sessions.keys()].map((id) => follow(id)));
  }

  function attach(session) {
    const parsed = Date.parse(session.started_at ?? session.created_at);
    const startedAt = Number.isFinite(parsed) ? Math.min(parsed, Date.now()) : Date.now();
    const call = mcp.watchedCall(session.id, startedAt);
    sessions.set(session.id, { callId: call.id, missing: 0, startedAt, seen: new Set() });
  }

  function finish(id, status) {
    const entry = sessions.get(id);
    sessions.delete(id);
    const call = entry && store.getCall(entry.callId);
    if (call && !['ended', 'missed'].includes(call.status)) calls.endCall(call.id, `Mazed reports the call ${status === 'gone' ? 'over' : status}`);
  }

  async function follow(id) {
    const entry = sessions.get(id);
    if (!entry || entry.busy) return;
    const call = store.getCall(entry.callId);
    if (!call) return sessions.delete(id);
    entry.busy = true;
    try {
      const detail = await getJson(`/sessions/${encodeURIComponent(id)}`).catch(() => null);
      if (!detail || detail.id !== id) return;
      addLines(call, entry, detail.transcript);
      const status = String(detail.status || '').toLowerCase();
      if (OVER.has(status)) return finish(id, status);
      // While Mazed says the session runs, the call is not quiet, whatever the agent's tools do.
      if (!['ended', 'missed'].includes(call.status)) call.lastToolAt = Date.now();
      seenOnCamera(call);
      await openFromTranscript(call, entry);
    } finally {
      entry.busy = false;
    }
  }

  function addLines(call, entry, transcript) {
    if (!Array.isArray(transcript)) return;
    let added = false;
    for (const turn of transcript) {
      const role = turn?.role === 'end_user' ? 'caller' : turn?.role === 'agent' ? 'agent' : null;
      const text = typeof turn?.text === 'string' ? turn.text.trim() : '';
      if (!role || !text) continue;
      const key = `${turn.at}|${role}|${text}`;
      if (entry.seen.has(key)) continue;
      entry.seen.add(key);
      // A tool call may have fetched this line already, before the case opened.
      if (call.transcript.some((l) => l.source === 'mazed' && l.role === role && l.text === text)) continue;
      call.transcript.push({ role, text, at: demoNow().toISOString(), source: 'mazed' });
      added = true;
    }
    if (added) store.changed();
  }

  // One "Seen on camera" line per call from the agent's own words, unless the agent logged one itself.
  function seenOnCamera(call) {
    if (call.seenLogged || (call.tools || []).some((t) => t.name === 'log_observation')) return;
    const seen = call.transcript.filter((l) => l.role === 'agent' && l.source === 'mazed').map((l) => seenSentence(l.text)).find(Boolean);
    if (!seen) return;
    call.seenLogged = true;
    mcp.observe(call, seen);
  }

  async function openFromTranscript(call, entry) {
    if (call.caseId || ['ended', 'missed'].includes(call.status) || Date.now() - entry.startedAt > OPEN_WITHIN_MS) return;
    const said = call.transcript.filter((l) => l.role === 'caller').map((l) => l.text);
    if (!said.length) return;
    const text = said.join(' ');
    const tenant = directory.findTenantByPhone(call.from);
    const loose = Date.now() - entry.startedAt > LOOSE_AFTER_MS && said.some((t) => t.split(/\s+/).filter(Boolean).length >= 6);
    if (!classifyByRules(text, { language: tenant?.language }).matched && !mainWater(tenant, text, { demo: config.demoScenario }) && !loose) return;
    await mcp.openFromServer(call, text, 'Opened by the server from the call transcript');
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      schedule();
    },
    // Reset forgets the watched sessions: a session still active is picked up again as a new call.
    reset() {
      sessions.clear();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      sessions.clear();
    },
  };
}
