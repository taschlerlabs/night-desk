// Both phone legs, the tenant's call in and the call out to the contractor, on our phone pages or through Mazed.
import { RealtimeSession, buildSession } from './realtime/session.js';
import { TENANT_TOOLS, CONTRACTOR_TOOLS } from './tool-defs.js';
import { tenantInstructions, TENANT_GREETING, contractorInstructions, CONTRACTOR_OPENER } from './prompts.js';
import { demoNow, isOfficeOpen, rulesNow, shortName } from './rules.js';
import { contractorLines } from './mock/scripts.js';
import { runCallerScript } from './mock/driver.js';
import { operatorHint } from './mazed-dialer.js';
import { readTranscript } from './transcript.js';
import { maskPhones } from './privacy.js';

export function createCallManager({ config, store, directory, orchestrator, dialer }) {
  const sessions = new Map(); // callId -> RealtimeSession
  const phones = new Map(); // callId -> phone page WebSocket
  const timers = new Map();
  const pendingDials = new Map(); // caseId -> places the delayed plumber dial now
  const scaled = (ms) => Math.max(1, Math.round(ms * (config.mock ? config.mockSpeed : 1)));

  function newCall(fields) {
    const call = { id: store.nextId('C'), startedAt: demoNow().toISOString(), endedAt: null, transcript: [], tools: [], ...fields };
    store.state.calls.push(call);
    store.changed();
    return call;
  }

  function setStatus(call, status) {
    call.status = status;
    if (status === 'ended' || status === 'missed') {
      call.endedAt = demoNow().toISOString();
      call.endedAtMs = Date.now();
    }
    store.changed();
    sendToPhone(call.id, { type: 'status', status });
  }

  function addLine(call, role, text) {
    call.transcript.push({ role, text, at: demoNow().toISOString() });
    orchestrator.onTenantLines(call);
    if (call.role === 'contractor') orchestrator.onContractorLines(call);
    store.changed();
    sendToPhone(call.id, { type: 'transcript', role, text });
  }

  function sendToPhone(callId, message) {
    const ws = phones.get(callId);
    if (ws?.readyState === 1) ws.send(JSON.stringify(message));
  }

  function realtimeUrl(call) {
    if (config.mock) {
      const params = new URLSearchParams({ scenario: call.scenario || 'main_demo', role: call.role, caller: call.from || '', speed: String(config.mockSpeed) });
      return `ws://127.0.0.1:${config.runtimePort}/mock-realtime?${params}`;
    }
    const url = new URL(config.realtimeUrl);
    url.searchParams.set('model', config.voiceModel);
    return url.toString();
  }

  // Names the speech recognizer should expect, from the demo data.
  const keyterms = [
    directory.company.name,
    'Night Desk',
    ...directory.data.buildings.map((b) => b.address.split(',')[0]),
    ...directory.data.tenants.map((t) => t.name),
    ...directory.data.contractors.map((c) => shortName(c.company)),
  ].filter((t) => t.length <= 50);

  function sessionFor(call, mode, rate) {
    const common = { voice: config.voice, mode, rate, keyterms, transcriptionModel: config.inputTranscriptionModel };
    if (call.role === 'tenant') {
      return buildSession({ ...common, tools: TENANT_TOOLS, instructions: tenantInstructions({ company: directory.company, callerPhone: call.from, officeOpen: isOfficeOpen(rulesNow(config)) }) });
    }
    const caseRecord = store.getCase(call.caseId);
    const instructions = contractorInstructions({
      company: directory.company,
      contractor: directory.contractor(call.contractorId),
      caseRecord,
      building: directory.building(caseRecord.buildingId),
      tenant: directory.tenant(caseRecord.tenantId),
    });
    return buildSession({ ...common, tools: CONTRACTOR_TOOLS, instructions });
  }

  function startSession(call, { mode, rate = 24000 }) {
    if (sessions.has(call.id)) return sessions.get(call.id);
    call.mode = mode;
    const kickoff = call.role === 'tenant' ? `The call is connected. Greet the caller with exactly this sentence: "${TENANT_GREETING}"` : CONTRACTOR_OPENER;
    const session = new RealtimeSession({
      url: realtimeUrl(call),
      apiKey: config.mock ? '' : config.apiKey,
      session: sessionFor(call, mode, rate),
      kickoff,
      audioSink: mode === 'audio',
      onTool: async (name, args) => {
        call.tools.push({ name, args, at: demoNow().toISOString() });
        return orchestrator.runTool(name, args, { callId: call.id });
      },
    });
    sessions.set(call.id, session);
    session.on('ready', () => setStatus(call, 'live'));
    session.on('transcript', ({ role, text }) => addLine(call, role, text));
    session.on('audio', (buffer) => {
      const ws = phones.get(call.id);
      if (ws?.readyState === 1) ws.send(buffer, { binary: true });
    });
    session.on('speech_started', () => sendToPhone(call.id, { type: 'clear' }));
    session.on('xai_error', (error) => {
      if (store.getCall(call.id) !== call) return;
      store.log({ kind: 'warn', title: 'Voice API error', detail: error.message || JSON.stringify(error), callId: call.id, caseId: call.caseId });
    });
    session.on('closed', () => {
      sessions.delete(call.id);
      if (call.status !== 'ended') endCall(call.id, 'Voice session closed');
    });
    session.connect();
    timers.set(call.id, setTimeout(() => endCall(call.id, 'Maximum call length reached'), config.maxCallSeconds * 1000));
    return session;
  }

  function endCall(callId, reason = 'Hung up') {
    const call = store.getCall(callId);
    if (!call || call.status === 'ended') return;
    clearTimeout(timers.get(callId));
    setStatus(call, 'ended');
    sessions.get(callId)?.close();
    sessions.delete(callId);
    phones.get(callId)?.close();
    phones.delete(callId);
    const known = call.tenantId || store.getCase(call.caseId)?.tenantId;
    const who = call.role === 'tenant' ? (known ? 'Tenant call' : 'Call') : `Call to ${shortName(directory.contractor(call.contractorId)?.company)}`;
    store.log({ kind: 'call', title: `${who} ended`, reason, callId, caseId: call.caseId });
    orchestrator.onCallEnded(call);
  }

  function placeMazedDial(call, contractor) {
    const { caseId } = call;
    const stepOf = () => store.getCase(caseId)?.actions?.find((a) => a.kind === 'call_contractor');
    clearTimeout(timers.get(`dial-${call.id}`));
    timers.delete(`dial-${call.id}`);
    pendingDials.delete(caseId);
    if (store.getCall(call.id) !== call || call.status !== 'ringing') return;
    if (call.dialPending && stepOf()?.state === 'running') {
      stepOf().detail = 'Ringing';
      store.changed();
    }
    call.dialPending = false;
    dialer
      .dial({ caseRecord: store.getCase(caseId), contractor })
      .then((result) => {
        if (result?.ok && result.callId) followMazedCall(call, result.callId);
      })
      .catch(() => {
        if (stepOf()?.mazedDial === 'queued' || stepOf()?.hint) return;
        operatorHint(store, store.getCase(caseId), 'Mazed could not be reached');
      });
  }

  // Mazed sends no event when the plumber call ends, so its REST API is asked until the call is over.
  function followMazedCall(call, mazedCallId) {
    const current = () => store.getCall(call.id) === call;
    dialer.watch(mazedCallId, {
      // A call our side ended first (end_call, quiet time) is still watched while the case has no arrival time,
      // so the minutes in Mazed's transcript count once Mazed reports the call over.
      isOver: () => !current() || call.status === 'missed' || (call.status === 'ended' && Boolean(store.getCase(call.caseId)?.eta)),
      // Mazed says the plumber picked up: the board shows it now, not only at the agent's first tool.
      onPickedUp: () => {
        if (!current() || call.status !== 'ringing') return;
        manager.answer(call.id, { by: 'mazed' });
        call.channel = 'mazed';
        call.lastToolAt = Date.now();
        store.changed();
      },
      // The plumber's words stream onto the board, and the minutes they name count at once, mid-call.
      onTranscript: (transcript) => {
        if (!current()) return;
        const isNew = (line) => line.role !== 'system' && !call.transcript.some((l) => l.role === line.role && l.text === line.text);
        const before = call.transcript.length;
        for (const line of readTranscript(transcript)) if (isNew(line)) call.transcript.push({ ...line, source: 'mazed' });
        if (call.transcript.length === before) return;
        store.changed();
        orchestrator.arrivalFromTranscript(call);
      },
      onEnd: (status, reply) => {
        // The ended call's transcript, so the arrival minutes the plumber said can still be read.
        const lines = readTranscript(reply?.transcript ?? reply?.messages ?? reply?.call?.transcript ?? reply?.data?.transcript);
        if (lines.length && !call.transcript.length) call.transcript.push(...lines);
        if (call.status === 'ended') orchestrator.arrivalFromTranscript(call);
        else endCall(call.id, `Mazed reports the plumber call ${status}`);
      },
    });
  }

  const manager = {
    session: (callId) => sessions.get(callId),
    endCall,

    startTenantCall({ from, mode = 'audio', scenario, language = 'en' }) {
      // Without the live xAI voice the phone and the demo button play a script, and the board says so.
      const channel = scenario || config.mock ? 'scripted' : 'xai';
      const call = newCall({ role: 'tenant', status: 'connecting', channel, from: from || config.liveTenantPhone, scenario, language });
      store.log({ kind: 'call', title: 'Incoming call', detail: call.from, reason: 'After-hours line', callId: call.id });
      // An audio call starts its voice session when the phone page connects with its sample rate.
      if (mode === 'text') startSession(call, { mode: 'text' });
      return call;
    },

    // Phone page WebSocket: binary PCM16 both ways, JSON for status and transcript.
    attachPhone(callId, ws, { rate, masked = false }) {
      // A broken frame closes this phone, it must not stop the server.
      ws.on('error', () => ws.terminate());
      const call = store.getCall(callId);
      if (!call) return ws.close(4404, 'Unknown call');
      phones.set(callId, ws);
      const hello = JSON.stringify({ type: 'hello', call });
      ws.send(masked ? maskPhones(hello) : hello);
      if (call.mode !== 'text' && !config.mock && ['connecting', 'answered'].includes(call.status)) startSession(call, { mode: 'audio', rate: rate || 24000 });
      ws.on('message', (data, isBinary) => {
        if (isBinary) return sessions.get(callId)?.appendAudio(Buffer.from(data));
        let message;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (message?.type === 'hangup') endCall(callId, 'Hung up on the phone');
        if (message?.type === 'say' && message.text) manager.say(callId, String(message.text));
      });
      ws.on('close', () => {
        if (phones.get(callId) === ws) phones.delete(callId);
        if (call.mode === 'audio' && call.status !== 'ended') endCall(callId, 'Phone page closed');
      });
    },

    // A typed or scripted turn. Logged here, because the voice server only transcribes audio.
    say(callId, text) {
      const call = store.getCall(callId);
      const session = sessions.get(callId);
      if (!call || !session) return false;
      addLine(call, call.role === 'tenant' ? 'caller' : 'contractor', text);
      session.sendText(text, 'user');
      return true;
    },

    injectSystem(callId, text) {
      const call = store.getCall(callId);
      const session = sessions.get(callId);
      if (!call || !session || call.status === 'ended') return false;
      call.transcript.push({ role: 'system', text, at: demoNow().toISOString() });
      store.changed();
      session.sendText(text, 'system');
      return true;
    },

    // The outbound leg: the plumber page rings. A scripted plumber answers if nobody does in time.
    ringContractor({ caseId, contractorId, scenario, scripted = false }) {
      const contractor = directory.contractor(contractorId);
      // With the Mazed plumber leg, a real phone call is placed and the Mazed agent reports back. Scripted demo calls keep their script.
      const viaMazed = config.plumberLeg === 'mazed' && !scripted;
      // A Mazed plumber call gets its channel when the Mazed agent picks it up (src/mcp.js), so the idle end never
      // counts the ringing time as silence.
      const channel = viaMazed ? undefined : scripted || config.mock ? 'scripted' : 'xai';
      const call = newCall({ role: 'contractor', status: 'ringing', ...(channel ? { channel } : {}), to: contractor.phone, caseId, contractorId, scenario });
      store.log({ kind: 'call', title: `Calling ${shortName(contractor.company)}`, detail: contractor.phone, reason: viaMazed ? 'Outbound phone call by the Mazed agent' : 'Outbound call by the agent', caseId, callId: call.id });
      const autoMs = viaMazed ? 0 : config.autoAnswerMs > 0 ? config.autoAnswerMs : scripted ? 8000 : 0;
      if (autoMs > 0) timers.set(`auto-${call.id}`, setTimeout(() => manager.answer(call.id, { auto: true }), scaled(autoMs)));
      timers.set(`ring-${call.id}`, setTimeout(() => {
        if (call.status !== 'ringing') return;
        setStatus(call, 'missed');
        orchestrator.onContractorMissed(call);
      }, viaMazed ? Math.max(config.ringTimeoutMs, 180000) : config.ringTimeoutMs));
      const placeDial = () => placeMazedDial(call, contractor);
      // The real dial goes out at once, or for a Mazed tenant call after plumberDialDelayMs, or as soon as the agent
      // reports what it sees on camera, whichever comes first. One dial per case, the dialer guards that too.
      const delay = Math.min(Math.max(Number(config.plumberDialDelayMs) || 0, 0), 30000);
      const mazedCaller = (store.getCase(caseId)?.callIds || []).some((id) => store.getCall(id)?.channel === 'mazed' && store.getCall(id)?.role === 'tenant');
      if (viaMazed && dialer?.enabled && delay > 0 && mazedCaller) {
        call.dialPending = true;
        timers.set(`dial-${call.id}`, setTimeout(placeDial, delay));
        pendingDials.set(caseId, placeDial);
      } else if (viaMazed && dialer?.enabled) placeDial();
      else if (viaMazed) operatorHint(store, store.getCase(caseId), 'No Mazed auth key is set');
      return call;
    },

    answer(callId, { auto = false, by } = {}) {
      const call = store.getCall(callId);
      if (!call || call.status !== 'ringing') return null;
      clearTimeout(timers.get(`auto-${callId}`));
      clearTimeout(timers.get(`ring-${callId}`));
      call.answeredBy = by || (auto ? 'script' : 'phone');
      setStatus(call, by === 'mazed' ? 'live' : 'answered');
      orchestrator.onContractorAnswered(call);
      if (by === 'mazed') return call; // the Mazed agent talks to the plumber, nothing runs here
      // In mock mode and on auto-answer, the plumber's lines are scripted text turns. A person on the page speaks instead.
      if (auto || config.mock) {
        startSession(call, { mode: 'text' });
        runCallerScript(manager, call, contractorLines(directory.contractor(call.contractorId)), { config, store }).catch(() => {});
      }
      return call;
    },

    activeTenantCall(caseId) {
      return store.state.calls.find((c) => c.role === 'tenant' && c.caseId === caseId && c.status !== 'ended') || null;
    },

    // The agent saw the problem on camera: a delayed plumber dial goes out now.
    dialNow(caseId) {
      pendingDials.get(caseId)?.();
    },
    // A plumber call that still waits for its delay is taken back before anybody is dialed.
    cancelDial(caseId) {
      const call = pendingDials.has(caseId) && store.state.calls.find((c) => c.role === 'contractor' && c.caseId === caseId && c.dialPending);
      if (!call) return false;
      pendingDials.delete(caseId);
      for (const key of [`dial-${call.id}`, `ring-${call.id}`]) clearTimeout(timers.get(key));
      call.dialPending = false;
      setStatus(call, 'missed');
      return true;
    },
    closeAll() {
      dialer?.stopAll?.();
      pendingDials.clear();
      for (const call of store.state.calls) if (!['ended', 'missed'].includes(call.status)) call.status = 'ended';
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const session of sessions.values()) session.close();
      sessions.clear();
      for (const ws of phones.values()) ws.close();
      phones.clear();
    },
  };
  return manager;
}
