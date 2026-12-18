// Places the plumber call as a real Mazed phone call: our backend asks Mazed's REST API to have the plumber agent
// dial the plumber (POST {MAZED_API_URL}/calls). The agent then reads the case over /mcp/plumber.

// E.164: a leading + stays, spaces, slashes, dashes, dots and brackets go, 00 becomes + and a national 0 becomes +43.
export function toE164(phone) {
  const raw = String(phone || '').trim();
  const digits = raw.replace(/[\s/\-().]/g, '');
  if (digits.startsWith('+')) return digits;
  if (digits.startsWith('00')) return `+${digits.slice(2)}`;
  if (digits.startsWith('0')) return `+43${digits.slice(1)}`;
  return digits;
}

// Guards for real phone calls: only the team's own plumber phone is dialed, and only so often.
export const ONLY_TEAM_PHONE = 'Only the team plumber phone is dialed in this demo';
export const DIAL_LIMIT = 'Dial limit reached, start the call in Mazed';
const E164 = /^\+[1-9]\d{6,15}$/;

// A missing or unreadable limit keeps the default, so a bad env value cannot turn the cap off.
function dialBudget(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// Mazed call states that mean the call is still going. Anything else is over.
const ACTIVE = new Set(['queued', 'pending', 'ringing', 'in_progress', 'in-progress', 'active', 'live', 'initiated', 'dialing', 'answered', 'connected']);
// Of those, the states that mean somebody picked up.
const PICKED_UP = new Set(['in_progress', 'in-progress', 'answered', 'active', 'live', 'connected']);

export function createMazedDialer({ config, store }) {
  const watchers = new Set();
  // Counted per server lifetime, across all cases: every real POST attempt, answered or not.
  const dials = { count: 0, lastAt: -Infinity };
  const callsUrl = () => `${String(config.mazedApiUrl || '').replace(/\/+$/, '')}/calls`;

  // The board is public. A Mazed error must not carry the auth key, even if the body echoes it.
  function forBoard(text) {
    const key = String(config.mazedAuthKey || '');
    let body = String(text || '').replace(/\s+/g, ' ').trim();
    if (key) body = body.split(key).join('');
    return body.slice(0, 150);
  }

  function fail(action, caseRecord, reason) {
    // A call Mazed already accepted must not be reported as a failure: that asks for a second real call.
    if (action?.mazedDial === 'queued') return { ok: true, callId: action.mazedCallId || null };
    if (action) action.mazedDial = 'failed';
    try {
      operatorHint(store, caseRecord, reason);
    } catch {
      // The hint is already on the action.
    }
    return { ok: false, error: reason };
  }

  // After a dial: GET {MAZED_API_URL}/calls/{id} every mazedPollMs (5 s timeout each) for at most mazedPollMaxMs,
  // until Mazed reports the call over or isOver() says our side already ended it. Never logs the key.
  function watch(callId, { isOver, onEnd, onPickedUp, onTranscript }) {
    if (!callId) return null;
    const w = { timer: null, stopped: false };
    const started = Date.now();
    const stop = () => {
      w.stopped = true;
      clearTimeout(w.timer);
      watchers.delete(w);
    };
    const get = async (url) => {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${config.mazedAuthKey}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      return res?.ok ? res.json().catch(() => null) : null;
    };
    // The call record carries only the session id: the words are in GET /sessions/{id}.
    const sessionOf = (reply) => {
      const id = reply && typeof reply === 'object' ? reply.session_id ?? reply.call?.session_id ?? reply.data?.session_id : null;
      return typeof id === 'string' && /^[\w-]{1,64}$/.test(id) ? id : null;
    };
    const readSession = async (sessionId) => (sessionId ? get(`${String(config.mazedApiUrl || '').replace(/\/+$/, '')}/sessions/${encodeURIComponent(sessionId)}`) : null);
    const tick = async () => {
      if (w.stopped) return;
      if (isOver() || Date.now() - started > config.mazedPollMaxMs) return stop();
      try {
        const reply = await get(`${callsUrl()}/${encodeURIComponent(callId)}`);
        const raw = reply && typeof reply === 'object' ? reply.status ?? reply.state ?? reply.call?.status ?? reply.data?.status : null;
        const status = String(raw ?? '').toLowerCase().replace(/[^\w-]/g, '').slice(0, 30);
        const sessionId = sessionOf(reply);
        const wantSession = sessionId && (onTranscript || (!w.pickedUp && onPickedUp && !PICKED_UP.has(status)));
        const session = wantSession ? await readSession(sessionId) : null;
        const transcript = Array.isArray(session?.transcript) ? session.transcript : null;
        if (transcript && onTranscript && !w.stopped) onTranscript(transcript);
        if (status && !ACTIVE.has(status) && !w.stopped && !isOver()) {
          stop();
          onEnd(status, transcript && !reply.transcript ? { ...reply, transcript } : reply);
          return;
        }
        if (!w.stopped && !w.pickedUp && onPickedUp) {
          // Picked up: the call state says so, or the plumber agent's session already has a transcript line.
          const picked = PICKED_UP.has(status) || Boolean(transcript?.length);
          if (picked && !w.stopped) {
            w.pickedUp = true;
            onPickedUp();
          }
        }
      } catch {
        // A failed poll waits for the next one.
      }
      if (!w.stopped) {
        w.timer = setTimeout(tick, config.mazedPollMs);
        w.timer.unref?.();
      }
    };
    w.timer = setTimeout(tick, config.mazedPollMs);
    w.timer.unref?.();
    watchers.add(w);
    return w;
  }

  return {
    watch,
    // Reset and server close stop every poll.
    stopAll() {
      for (const w of watchers) {
        w.stopped = true;
        clearTimeout(w.timer);
      }
      watchers.clear();
    },
    // For /api/health: how many real dials this server placed, the cap, and when the next one is allowed.
    budget() {
      const max = dialBudget(config.mazedDialMax, 6);
      const gap = dialBudget(config.mazedDialMinGapMs, 180000);
      return { used: dials.count, max, nextAllowedInMs: Math.max(0, Math.round(dials.lastAt + gap - Date.now())) };
    },
    get enabled() {
      return config.plumberLeg === 'mazed' && Boolean(config.mazedAuthKey);
    },
    async dial({ caseRecord, contractor }) {
      const action = caseRecord?.actions?.find((a) => a.kind === 'call_contractor');
      // A POST places a real call and is not idempotent: one dial per case, whatever calls this again.
      if (!action) return { ok: false, error: 'No plumber call is planned for this case' };
      if (action.mazedDial) return { ok: false, error: 'Mazed was already asked to dial for this case' };
      const agentId = config.mazedPlumberAgent || config.mazedPlumberProject || '';
      const to = toE164(contractor?.phone);
      // Refuse before the request: an empty agent or a number that is not E.164 must not become a real call.
      if (!agentId || !E164.test(to)) {
        const reason = !agentId ? 'No Mazed plumber agent is set' : 'The plumber number is not a phone number Mazed can dial';
        return fail(action, caseRecord, reason);
      }
      // The contractors in the demo data are invented: a real call only ever goes to the team's own phone.
      const team = toE164(config.livePlumberPhone);
      if (!E164.test(team) || to !== team) return fail(action, caseRecord, ONLY_TEAM_PHONE);
      const gapMs = dialBudget(config.mazedDialMinGapMs, 180000);
      const maxDials = dialBudget(config.mazedDialMax, 6);
      if (dials.count >= maxDials || Date.now() - dials.lastAt < gapMs) return fail(action, caseRecord, DIAL_LIMIT);
      dials.count += 1;
      dials.lastAt = Date.now();
      action.mazedDial = 'sending';
      try {
        const res = await fetch(callsUrl(), {
          method: 'POST',
          headers: { Authorization: `Bearer ${config.mazedAuthKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ agent_id: agentId, to: team }),
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
        });
        const text = await res.text().catch(() => '');
        if (res.ok) {
          let callId = null;
          try {
            const reply = JSON.parse(text);
            if (reply && typeof reply === 'object') callId = reply.id || reply.call_id || null;
          } catch {
            callId = null;
          }
          // Queued before the board update: a log error must not ask the operator to dial again.
          Object.assign(action, { mazedDial: 'queued', mazedCallId: callId });
          try {
            store.log({ kind: 'call', caseId: caseRecord.id, title: 'Mazed is dialing the plumber', detail: contractor.phone, reason: 'Mazed phone call, the plumber agent briefs the plumber' });
          } catch {
            // The call is already placed.
          }
          return { ok: true, callId: action.mazedCallId };
        }
        const body = forBoard(text);
        return fail(action, caseRecord, `Mazed answered ${res.status}${body ? `: ${body}` : ''}`);
      } catch (error) {
        if (action.mazedDial === 'queued') return { ok: true, callId: action.mazedCallId || null };
        const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError'
          ? 'Mazed did not answer within 10 s'
          : `Mazed could not be reached${error?.cause?.code ? ` (${error.cause.code})` : ''}`;
        return fail(action, caseRecord, reason);
      }
    },
  };
}

// The fallback: an orange hint on the plumber action until the Mazed plumber agent picks the call up.
export function operatorHint(store, caseRecord, reason) {
  const action = caseRecord?.actions?.find((a) => a.kind === 'call_contractor');
  // Named by the case's trade: "Start the locksmith call in Mazed", or "contractor" when the trade is unknown.
  const hint = `Start the ${caseRecord?.contractor?.trade || 'contractor'} call in Mazed`;
  if (action) {
    action.hint = hint;
    action.detail = 'Not dialed, start it in Mazed';
  }
  // The timeline renders reason, not detail, so the status has to be in the line the room can read.
  const status = String(reason || '').replace(/\s+/g, ' ').trim();
  store.log({
    kind: 'warn',
    caseId: caseRecord?.id,
    title: hint,
    detail: status,
    reason: status ? `${status}. Press "Start outbound session" in the Mazed console` : 'Mazed did not place the call, press "Start outbound session" in the Mazed console',
  });
}
