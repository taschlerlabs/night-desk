// MCP server over streamable HTTP (spec 2025-06-18), so a voice platform such as Mazed can use the tenant tools
// as a custom MCP integration. JSON responses only, no server-sent stream.
// Each MCP session is one tenant call on our side: the call record keeps the case between tool calls.
import { randomUUID } from 'node:crypto';
import { VERSION } from './config.js';
import { isSessionId, mazedGet } from './mazed-api.js';
import { tidyPhone } from './privacy.js';
import { demoNow } from './rules.js';
import { TENANT_TOOLS, CONTRACTOR_TOOLS } from './tool-defs.js';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

// A platform call cannot get the plumber's arrival time pushed into it, so the agent asks for it.
const STATUS_TOOL = {
  name: 'check_case_status',
  description: 'Get what to tell the caller about help: the arrival time once the contractor confirmed. Check when the caller asks when help arrives, or once after the plumber confirms. Read say_to_caller to the caller, never answer from memory. Results of every tool may carry news_for_caller: say it to the caller right away.',
  inputSchema: { type: 'object', properties: {}, required: [] },
};

// Opens the case from what the caller said so far (the watched Mazed transcript) and the caller ID. No arguments.
const OPEN_TOOL = {
  name: 'open_case_now',
  description: "Call this first, right after the caller's first sentence. It needs no arguments: it opens the case from what the caller said and returns say_to_caller. Read say_to_caller to the caller.",
  inputSchema: { type: 'object', properties: {}, required: [] },
};

// The agent hangs up itself: a web call in the Mazed room sends no webhook when it ends.
const END_TOOL = {
  name: 'end_call',
  description: 'Call this right after you said goodbye. It ends the call on the board and runs the steps that are still open.',
  inputSchema: { type: 'object', properties: {}, required: [] },
};

// What the agent sees on the caller's camera goes on the board: the proof that it sees and talks.
const SEEN_TOOL = {
  name: 'log_observation',
  description: "Record what you see on the caller's camera in one short sentence, for example 'water at the pipe under the sink, the valve wheel is red'. Use it whenever the picture shows something about the problem.",
  inputSchema: { type: 'object', properties: { observation: { type: 'string', description: 'One short sentence about what you see' } }, required: ['observation'] },
};

// A Mazed agent spends about 20 s per tool step, so create_case does the work and the rest is only a fallback.
const MCP_DESCRIPTIONS = {
  create_case: "Call this right away, after the caller's first sentence about the problem, without asking questions first. It identifies the caller, opens the case and starts the plumber call, the neighbor warning and the drafts. Call it again when the caller reports something new or worse: the same case is then raised. Read say_to_caller to the caller.",
  lookup_tenant: 'Only if create_case says the caller is unknown: find the caller by name and address.',
  call_contractor: 'Only if next_step names it: phone the contractor named in the case result now. Tell the caller they get a text with the arrival time.',
};

export function mcpTools() {
  return [
    OPEN_TOOL,
    ...TENANT_TOOLS.map((tool) => ({
      name: tool.name,
      description: MCP_DESCRIPTIONS[tool.name] || tool.description,
      inputSchema: tool.parameters,
    })),
    STATUS_TOOL,
    SEEN_TOOL,
    END_TOOL,
  ];
}

const INSTRUCTIONS = 'Night Desk tools for an after-hours tenant call. Call create_case once you know what happened: it identifies the caller and starts every step. Read say_to_caller, then follow next_step. Use check_case_status when the caller asks when help arrives, end_call after the goodbye. Read safety steps, prices and arrival times only from tool results. If a tool result includes news_for_caller, say that to the caller right away.';

// The plumber's side, for a Mazed agent that phones the contractor: read the brief, write back the arrival time.
const BRIEF_TOOL = {
  name: 'get_case_brief',
  description: 'Call this first, as soon as the contractor picks up. Returns say_to_plumber, two sentences with the address, the unit, the problem and for water the main valve, and next_step.',
  inputSchema: { type: 'object', properties: {}, required: [] },
};

export function plumberMcpTools() {
  return [BRIEF_TOOL, ...CONTRACTOR_TOOLS.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters })), END_TOOL];
}

const PLUMBER_INSTRUCTIONS = 'Night Desk tools for the outbound call to the contractor. Order: get_case_brief, brief the contractor, then confirm_arrival with the minutes they name, or report_unavailable.';

export function createMcpServer({ config, store, orchestrator, calls, directory, role = 'tenant' }) {
  const plumber = role === 'contractor';
  const sessions = new Map(); // MCP session id -> { callId, lastAt }
  const tools = plumber ? plumberMcpTools() : mcpTools();
  const toolNames = new Set(tools.map((t) => t.name));
  const liveMazedCalls = () => store.state.calls.filter((c) => c.channel === 'mazed' && c.role === role && !['ended', 'missed'].includes(c.status));

  // Fallback for calls that end without end_call or a webhook: after three quiet minutes the call counts as over.
  // A tenant call without a case waits 10 minutes, the caller may still be explaining. No call ends this way while
  // its plumber call is still open.
  // A Mazed plumber call ends after mazedPlumberIdleEndMs without tools.
  const idleTimer = setInterval(() => {
    for (const call of liveMazedCalls()) {
      const plumberCalls = role === 'tenant' && call.caseId ? store.state.calls.filter((c) => c.role === 'contractor' && c.caseId === call.caseId) : [];
      const limit = role === 'contractor' ? config.mazedPlumberIdleEndMs : !call.caseId ? config.mazedEmptyIdleEndMs : config.mazedIdleEndMs;
      const since = Math.max(call.lastToolAt || 0, ...plumberCalls.map((c) => c.endedAtMs || 0));
      if (Date.now() - since < limit) continue;
      // An open plumber call ends by its own timer first. The tenant's quiet time then counts from that end.
      if (plumberCalls.some((c) => !['ended', 'missed'].includes(c.status))) continue;
      call.idleEnded = true;
      call.idleEndedAt = Date.now();
      calls.endCall(call.id, `No activity for ${Math.round(limit / 1000)} s, treated as hung up`);
    }
  }, 250);
  idleTimer.unref?.();

  function newCall(sessionId, phone) {
    const call = { id: store.nextId('C'), role: 'tenant', status: 'live', channel: 'mazed', mcpSession: sessionId, from: phone || null, startedAt: demoNow().toISOString(), endedAt: null, transcript: [], tools: [], lastToolAt: Date.now() };
    store.state.calls.push(call);
    store.log({ kind: 'call', title: 'Incoming Mazed call', detail: call.from || undefined, reason: `${config.tenantModel} on Mazed, tools over MCP`, callId: call.id });
    return call;
  }

  // The contractor call behind a plumber session: the one ringing now, or the one a case still has planned.
  function contractorCallFor(sessionId) {
    const entry = sessions.get(sessionId) || { callId: null };
    sessions.set(sessionId, entry);
    let call = entry.callId ? store.getCall(entry.callId) : null;
    if (!call || ['ended', 'missed'].includes(call.status)) {
      call = liveMazedCalls().at(-1) || [...store.state.calls].reverse().find((c) => c.role === 'contractor' && c.status === 'ringing') || null;
      if (!call) {
        const waiting = [...store.state.cases].reverse().find((c) => c.actions.some((a) => a.kind === 'call_contractor' && a.state === 'planned'));
        if (waiting) {
          orchestrator.runTool('call_contractor', {}, { caseId: waiting.id });
          call = [...store.state.calls].reverse().find((c) => c.role === 'contractor' && c.caseId === waiting.id && c.status === 'ringing') || null;
        }
      }
      // The call goes on after a server restart.
      if (!call) {
        call = store.state.calls.findLast((c) => c.cutOff) || null;
        if (call) Object.assign(resume(call, 'The plumber agent used a tool again'), { cutOff: false });
      }
      if (!call) return null;
      if (call.status === 'ringing') calls.answer(call.id, { by: 'mazed' });
      call.channel = 'mazed';
      call.mcpSession = sessionId;
      call.lastToolAt = Date.now();
      entry.callId = call.id;
    }
    entry.lastAt = Date.now();
    return call;
  }

  // Short and flat for the plumber agent: two sentences to read out and one instruction. A repeat on the same call
  // within 5 minutes gets the same sentences and a nudge to ask for the arrival time.
  function caseBrief(call) {
    const caseRecord = store.getCase(call.caseId);
    const building = directory.building(caseRecord.buildingId);
    const tenant = directory.tenant(caseRecord.tenantId);
    const where = `${building.address.split(',')[0]}, ${tenant ? tenant.unit : 'the common area'}`;
    const problem = String(caseRecord.summaryEn || caseRecord.categoryLabel).replace(/[.\s]+$/, '');
    const valve = caseRecord.category === 'water_damage' && building.main_water_valve ? `, and the main water valve is here: ${building.main_water_valve.charAt(0).toLowerCase()}${building.main_water_valve.slice(1)}` : '';
    const say = `This is Night Desk for ${directory.company.name} with an emergency at ${where}: ${problem.charAt(0).toLowerCase()}${problem.slice(1)}${valve}. Can you go there tonight, and in how many minutes?`;
    const again = call.briefAt && Date.now() - call.briefAt < 5 * 60000;
    if (!again) call.briefAt = Date.now();
    return {
      say_to_plumber: say,
      next_step: again ? 'You already have the brief. Read say_to_plumber to the plumber now, then ask for the arrival time.' : 'Ask for the arrival time, then call confirm_arrival with eta_minutes.',
    };
  }

  // What the plumber agent says after confirm_arrival, flat like the brief.
  function arrivalAnswer(result) {
    if (!result?.recorded) return result;
    return { say_to_plumber: `Thank you, ${result.eta_minutes} minutes, about ${result.arrival}. I'll let the tenant know. Good night.`, next_step: 'Say it, then call end_call.' };
  }

  // Mazed may open a new MCP session for a later tool call of the same call, minutes after create_case. A new session
  // with the caller ID of a live Mazed call takes that call over, however long ago its last tool use was: the idle
  // end already ends stale calls. A call ended only for silence comes back within 10 minutes for the same caller ID.
  // Without a caller ID, only a call busy within the last mcpAdoptMs is taken over.
  // In a Mazed video room every caller has the same caller ID. So a new session whose first tool is create_case, while
  // that caller ID's call already has a case and was quiet for over mazedNewCallerAfterMs, is a new caller: the old
  // call ends like a hang-up (its open steps and the summary run) and a new call starts.
  function adoptableCall(phone, firstTool) {
    if (!phone) return liveMazedCalls().find((c) => Date.now() - c.lastToolAt < config.mcpAdoptMs) || null;
    const newCaller = (c) => firstTool === 'create_case' && c.caseId && Date.now() - (c.lastToolAt || 0) > config.mazedNewCallerAfterMs;
    const live = liveMazedCalls().filter((c) => c.from === phone).at(-1);
    if (live && newCaller(live)) {
      calls.endCall(live.id, 'A new caller in the Mazed room, the earlier caller left without hanging up');
      return null;
    }
    if (live) return live;
    const idle = [...store.state.calls].reverse().find((c) => c.channel === 'mazed' && c.role === 'tenant' && c.status === 'ended' && c.idleEnded && c.from === phone && Date.now() - (c.idleEndedAt || 0) < 10 * 60000);
    if (!idle || newCaller(idle)) return null;
    return resume(idle, 'A new session with the same caller ID');
  }

  // A call that ended only for silence or a server restart goes on, with its case.
  function resume(call, reason) {
    Object.assign(call, { status: 'live', endedAt: null, idleEnded: false, lastToolAt: Date.now() });
    store.log({ kind: 'call', title: 'Mazed call resumed', reason, callId: call.id, caseId: call.caseId });
    return call;
  }

  // The tenant call behind an MCP session. A new session while another Mazed call was busy a moment ago takes that
  // call over, so a reconnect in the middle of a call keeps its case.
  function callFor(sessionId, phone, firstTool) {
    const entry = sessions.get(sessionId) || { callId: null };
    sessions.set(sessionId, entry);
    let call = entry.callId ? store.getCall(entry.callId) : null;
    if (call && call.status !== 'ended' && Date.now() - call.lastToolAt > config.mcpIdleMs) {
      calls.endCall(call.id, 'No tool use for a while');
      call = null;
    }
    // A call ended only for silence comes back when its agent speaks up again, with its case.
    if (call?.status === 'ended' && call.idleEnded) resume(call, 'The agent used a tool again');
    if (!call || call.status === 'ended') {
      call = (entry.callId ? null : adoptableCall(phone, firstTool)) || newCall(sessionId, phone);
      entry.callId = call.id;
    }
    entry.lastAt = Date.now();
    return call;
  }

  const failedLine = (company, action) => (/^Cannot come/.test(action.detail || '')
    ? `${company} can't come tonight. The property manager has been alerted to find another firm.`
    : `${company} did not confirm. The property manager has been alerted to find another firm.`);

  // What the caller hears about the contractor right now, always from the case, never from the agent's memory.
  function arrivalLine(caseRecord) {
    const company = caseRecord.contractor?.company;
    const action = caseRecord.actions.find((a) => a.kind === 'call_contractor');
    if (caseRecord.eta) return `${company} confirmed: they arrive at about ${caseRecord.eta.arrival}, in about ${caseRecord.eta.minutes} minutes.`;
    if (action?.state === 'failed') return failedLine(company, action);
    if (action && ['planned', 'running'].includes(action.state)) return `I'm still waiting for ${company} to confirm. You'll get a text with the time.`;
    if (caseRecord.ticketDue) return `No one needs to come tonight. Our office takes care of it on ${caseRecord.ticketDue.en}.`;
    if (caseRecord.actions.some((a) => a.kind === 'manager_alert' && a.state === 'done')) return 'The property manager has been alerted about your case.';
    return 'Everything for your case is under way, and the property manager has the details.';
  }

  // Short and flat for the voice agent: no nested objects, no arrays, no nulls.
  function caseStatus(call) {
    const caseRecord = call.caseId ? store.getCase(call.caseId) : null;
    if (!caseRecord) return { ok: false, say_to_caller: 'Your case is not open yet. Tell me what happened, then I open it.', message: 'No case yet. Call create_case first.' };
    return {
      ok: true,
      say_to_caller: arrivalLine(caseRecord),
      case_id: caseRecord.id,
      ...(caseRecord.eta ? { arrival_time: caseRecord.eta.arrival, eta_minutes: caseRecord.eta.minutes } : {}),
    };
  }

  // News the caller has not heard yet: that the case got more serious, the arrival time, or that no contractor is on
  // the way. Each is said once.
  // The flags are set only when the line is actually put on a result, so a failed tool does not swallow it.
  function newsFor(call) {
    const caseRecord = call.caseId ? store.getCase(call.caseId) : null;
    if (!caseRecord) return null;
    const told = caseRecord.newsTold || {};
    const company = caseRecord.contractor?.company;
    const action = caseRecord.actions?.find((a) => a.kind === 'call_contractor');
    const parts = [];
    if (caseRecord.eta && !told.eta) parts.push(['eta', `${company} confirmed: they arrive at about ${caseRecord.eta.arrival}, in about ${caseRecord.eta.minutes} minutes. You'll get a text with the time.`]);
    if (action?.state === 'failed' && !told.unavailable) parts.push(['unavailable', failedLine(company, action)]);
    if (caseRecord.raisedNews) parts.unshift(['raised', orchestrator.answerFor(caseRecord).say_to_caller]);
    if (!parts.length) return null;
    return {
      text: parts.map(([, line]) => line).join(' '),
      commit() {
        const flags = (caseRecord.newsTold ||= {});
        for (const [key] of parts) if (key !== 'raised') flags[key] = true;
        caseRecord.raisedNews = false;
        store.changed();
      },
    };
  }

  function hangUp(call) {
    calls.endCall(call.id, 'The agent said goodbye and hung up');
    return { ok: true, ended: true };
  }

  function observe(call, observation) {
    const text = String(observation || '').trim().replace(/\.$/, '');
    if (!text) return { ok: false, logged: false, message: 'Say in one sentence what you see.' };
    const caseRecord = call.caseId ? store.getCase(call.caseId) : null;
    if (caseRecord) (caseRecord.observations ||= []).push({ text, at: demoNow().toISOString() });
    store.log({ kind: 'seen', actor: `${config.tenantModel} on Mazed`, title: `Seen on camera: ${text}`, reason: `${config.tenantModel} on the video call`, callId: call.id, caseId: call.caseId });
    if (caseRecord) orchestrator.onObservation(caseRecord, text, call);
    // What the agent sees is the cue for the plumber call, if it still waits for its delay.
    if (call.caseId) calls.dialNow(call.caseId);
    return { ok: true, logged: true };
  }

  async function callTool(name, args, sessionId, phone) {
    if (plumber) {
      const call = contractorCallFor(sessionId);
      if (!call) return { error: 'No emergency is waiting for a contractor right now.' };
      call.tools.push({ name, args, at: demoNow().toISOString() });
      call.lastToolAt = Date.now();
      store.changed();
      if (name === BRIEF_TOOL.name) return caseBrief(call);
      // An agent that skipped get_case_brief still gets the brief first, once, so the plumber hears the emergency.
      const brief = call.briefAt || !call.caseId ? null : caseBrief(call);
      const own = name === END_TOOL.name ? hangUp(call) : await orchestrator.runTool(name, args, { callId: call.id });
      const result = name === 'confirm_arrival' ? arrivalAnswer(own) : own;
      if (!brief || !result || typeof result !== 'object') return result;
      return { ...result, say_to_plumber: [brief.say_to_plumber, result.say_to_plumber].filter(Boolean).join(' ') };
    }
    const call = callFor(sessionId, phone, name);
    call.lastToolAt = Date.now();
    call.tools.push({ name, args, at: demoNow().toISOString() });
    store.changed();
    // Before a case opens, the caller's own words from Mazed join the agent's description.
    if (!call.caseId && name !== 'lookup_tenant') await callerWords(call);
    // The case must not depend on the agent choosing create_case: the first other tool opens it the same way.
    const opened = await openForAgent(call, name, args);
    const own = await tenantTool(call, name, args);
    const result = opened ? withOpening(opened, own, name) : own;
    // A Mazed call gets no message pushed into it, so news rides on the next tool result, whatever the tool.
    const news = newsFor(call);
    // Errors and already_done answers carry the news too, the agent reads them all. Only a missing result keeps it.
    if (!news || !result || typeof result !== 'object' || Array.isArray(result)) return result;
    news.commit();
    return { news_for_caller: news.text, ...result };
  }

  // The caller's lines of the live Mazed session: call.mazedSessionId, else the tenant agent's newest active session.
  // Read-only GETs, 3 s timeout each, never logs the key. Any failure leaves the call as it was.
  async function callerWords(call) {
    if (!config.mazedAuthKey || call.role !== 'tenant' || call.channel !== 'mazed') return;
    let id = call.mazedSessionId;
    if (!id && config.mazedTenantAgent) {
      const list = await mazedGet(config, `/sessions?agent_id=${encodeURIComponent(config.mazedTenantAgent)}&status=active`, 3000);
      const newest = (Array.isArray(list?.data) ? list.data : []).find((s) => isSessionId(s?.id));
      // Newest first. A session another call already has is not this call's.
      if (newest && !store.state.calls.some((c) => c !== call && c.mazedSessionId === newest.id)) {
        id = newest.id;
        call.mazedSessionId = id;
      }
    }
    if (!id) return;
    const session = await mazedGet(config, `/sessions/${encodeURIComponent(id)}`, 3000);
    let added = false;
    for (const turn of Array.isArray(session?.transcript) ? session.transcript : []) {
      const text = turn?.role === 'end_user' && typeof turn.text === 'string' ? turn.text.trim() : '';
      if (!text || call.transcript.some((l) => l.role === 'caller' && l.text === text)) continue;
      call.transcript.push({ role: 'caller', text, at: demoNow().toISOString(), source: 'mazed' });
      added = true;
    }
    if (added) store.changed();
  }

  // Tools that never open a case: create_case does it itself, end_call ends the call, and lookup_tenant comes before
  // the caller has said what happened, so a case opened then would carry no description.
  const NO_OPENING = new Set(['create_case', 'lookup_tenant', OPEN_TOOL.name, END_TOOL.name]);
  const NOT_TEXT = new Set(['phone', 'name', 'address', 'kind', 'trade', 'tenant_id', 'caller_language']);

  // What the case is about when the agent skipped create_case: the tool's own text, the caller's words, or the caller.
  function openingText(call, args) {
    const own = Object.entries(args || {}).filter(([k, v]) => !NOT_TEXT.has(k) && typeof v === 'string' && v.trim()).map(([, v]) => v.trim());
    if (own.length) return own.join('. ');
    const said = (call.transcript || []).filter((l) => l.role === 'caller' && String(l.text || '').trim()).map((l) => l.text.trim());
    if (said.length) return said.join(' ');
    // Empty: create_case opens it for the caller-ID tenant and lets the rules decide.
    return '';
  }

  // Opens the case through the same create_case path, so a parallel create_case gets the same case. Returns the
  // create_case answer, or null when the call has a case already or the tool never opens one.
  async function openForAgent(call, name, args) {
    if (call.caseId || NO_OPENING.has(name)) return null;
    return openFromServer(call, openingText(call, args), `Opened by the server: the agent used ${name} before create_case`);
  }

  async function openFromServer(call, description, reason) {
    if (call.caseId) return null;
    const opened = await orchestrator.runTool('create_case', { description }, { callId: call.id, phone: call.from, openedBy: reason });
    return opened?.case_id ? opened : null;
  }

  // The create_case answer is said first, then whatever the tool itself has to say.
  // check_case_status adds nothing then: right after the opening it could only say that the plumber is not confirmed yet.
  function withOpening(opened, own, name) {
    if (!own || typeof own !== 'object' || Array.isArray(own)) return opened;
    const { say_to_caller: ownSay, ...rest } = own;
    const say = [opened.say_to_caller, name === STATUS_TOOL.name ? null : ownSay].filter(Boolean).join(' ');
    return { say_to_caller: say, ...rest, case_id: opened.case_id, next_step: opened.next_step };
  }

  async function tenantTool(call, name, args) {
    if (name === END_TOOL.name) return hangUp(call);
    // With a case open already, create_case answers with that case and its say_to_caller.
    if (name === OPEN_TOOL.name) return orchestrator.runTool('create_case', { description: openingText(call, {}) }, { callId: call.id, phone: call.from, openedBy: 'Opened by the server: the agent used open_case_now' });
    if (name === SEEN_TOOL.name) return observe(call, args.observation);
    if (name === STATUS_TOOL.name) {
      // An agent that polls in a loop is told to wait, instead of getting the same answer forty times.
      const status = caseStatus(call);
      // The arrival in say_to_caller counts as told, so it is not repeated as news.
      // A reset can drop the case while this call still names it. That must not crash the tool.
      const record = call.caseId ? store.getCase(call.caseId) : null;
      const etaTold = Boolean(status.eta_minutes);
      const unavailableTold = /can't come tonight|did not confirm/.test(status.say_to_caller || '');
      if (record && (etaTold || unavailableTold)) {
        const told = (record.newsTold ||= {});
        if (etaTold) told.eta = true;
        if (unavailableTold) told.unavailable = true;
      }
      const same = JSON.stringify(status) === call.lastStatus && Date.now() - (call.lastStatusAt || 0) < 20000;
      call.lastStatus = JSON.stringify(status);
      if (!same) call.lastStatusAt = Date.now();
      return same ? { ...status, advice: 'No news yet. Tell the caller you will let them know as soon as the plumber confirms, then wait.' } : status;
    }
    // The same code path as the voice relay and POST /api/tools/:name.
    return orchestrator.runTool(name, args, { callId: call.id, phone: call.from });
  }

  async function dispatch(message, sessionId, phone) {
    const { id, method, params = {} } = message;
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: plumber ? 'night-desk-plumber' : 'night-desk', title: plumber ? 'Night Desk, plumber call' : 'Night Desk', version: VERSION },
          instructions: plumber ? PLUMBER_INSTRUCTIONS : INSTRUCTIONS,
        };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools };
      case 'tools/call': {
        if (!toolNames.has(params.name)) throw rpcError(-32602, `Unknown tool: ${params.name}`);
        try {
          const result = await callTool(params.name, params.arguments || {}, sessionId, phone);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: Boolean(result?.error) };
        } catch (error) {
          return { content: [{ type: 'text', text: `Tool failed: ${error.message}` }], isError: true };
        }
      }
      default:
        if (id === undefined) return undefined; // notifications need no answer
        throw rpcError(-32601, `Method not found: ${method}`);
    }
  }

  async function handle(req, res, url, readBody) {
    // The spec asks servers to check Origin against DNS rebinding. Server-to-server clients send none.
    if (req.headers.origin && !sameOrigin(req.headers.origin, req.headers.host)) return json(res, 403, rpcErrorBody(null, -32000, 'Origin not allowed'));
    const sessionHeader = req.headers['mcp-session-id'];
    if (req.method === 'DELETE') {
      // The call stays as it is: the webhook or the idle timer ends it, not the transport.
      if (sessionHeader) sessions.delete(sessionHeader);
      res.writeHead(204);
      return res.end();
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(rpcErrorBody(null, -32000, 'Use POST')));
    }

    let body;
    try {
      body = await readBody(req);
    } catch {
      return json(res, 400, rpcErrorBody(null, -32700, 'Parse error'));
    }
    const messages = Array.isArray(body) ? body : [body];
    // For the timing line in the server console: the method, and the tool name for tools/call. Nothing else.
    const clean = (value) => (typeof value === 'string' ? value.replace(/[^\w./-]/g, '').slice(0, 60) : '');
    res.mcpLabel = messages.map((m) => (m?.method === 'tools/call' ? `tools/call ${clean(m.params?.name)}` : clean(m?.method) || 'invalid')).join(', ');
    const isInit = messages.some((m) => m?.method === 'initialize');
    // Clients without sessions share one context. An unknown id (after a restart) is adopted, not refused.
    const sessionId = isInit ? randomUUID() : sessionHeader || 'default';
    const phone = url.searchParams.has('phone') ? tidyPhone(url.searchParams.get('phone')) || null : (config.mazedCallerPhone ?? config.liveTenantPhone);

    const replies = [];
    for (const message of messages) {
      if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
        replies.push(rpcErrorBody(message?.id ?? null, -32600, 'Invalid request'));
        continue;
      }
      try {
        const result = await dispatch(message, sessionId, phone);
        if (message.id !== undefined) replies.push({ jsonrpc: '2.0', id: message.id, result });
      } catch (error) {
        if (message.id !== undefined) replies.push(rpcErrorBody(message.id, error.code || -32603, error.message));
      }
    }

    const headers = isInit ? { 'Mcp-Session-Id': sessionId } : {};
    if (!replies.length) {
      res.writeHead(202, headers);
      return res.end();
    }
    return json(res, 200, Array.isArray(body) ? replies : replies[0], headers);
  }

  // The board call for a live Mazed session the watchdog found. A live call of the same caller ID that MCP opened a
  // moment ago without a session is this session's call, so the two never become two calls.
  // The call starts when the Mazed session started, on the demo clock, so the board's live timer counts from there.
  function watchedCall(mazedSessionId, startedAtMs = Date.now()) {
    const known = store.state.calls.find((c) => c.role === role && c.mazedSessionId === mazedSessionId);
    if (known) return known.idleEnded ? resume(known, 'The Mazed session is still active') : known;
    const phone = (config.mazedCallerPhone ?? config.liveTenantPhone) || null;
    const recent = liveMazedCalls().filter((c) => !c.mazedSessionId && (c.from || null) === phone && Date.now() - (c.lastToolAt || 0) < config.mcpAdoptMs).at(-1);
    const call = recent || newCall(null, phone);
    call.mazedSessionId = mazedSessionId;
    const elapsed = Math.max(0, Date.now() - startedAtMs);
    call.startedAt = new Date(demoNow().getTime() - elapsed).toISOString();
    store.changed();
    return call;
  }

  return {
    handle,
    watchedCall,
    observe,
    openFromServer,
    // The Mazed calls of this side that are not over, newest last, for the webhook.
    liveCalls: liveMazedCalls,
    reset: () => sessions.clear(),
    close: () => clearInterval(idleTimer),
  };
}

function sameOrigin(origin, host) {
  try {
    const { hostname, host: originHost } = new URL(origin);
    return originHost === host || ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  } catch {
    return false;
  }
}

const rpcError = (code, message) => Object.assign(new Error(message), { code });
const rpcErrorBody = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
