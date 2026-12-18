import { randomUUID } from 'node:crypto';
import { TENANT_TOOLS, CONTRACTOR_TOOLS } from './tool-defs.js';
import { shortName } from './rules.js';
import { demoNow } from './rules.js';

// MCP server over streamable HTTP (spec 2025-06-18), so a voice platform such as Mazed can use the tenant tools
// as a custom MCP integration. JSON responses only, no server-sent stream.
// Each MCP session is one tenant call on our side: the call record keeps the case between tool calls.

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

// A platform call cannot get the plumber's arrival time pushed into it, so the agent asks for it.
const STATUS_TOOL = {
  name: 'check_case_status',
  description: 'Get the arrival time of the contractor and the state of each step. Check only when the caller asks when help arrives, or once after the plumber confirms.',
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
  create_case: 'Call this once you know what happened. It identifies the caller, opens the case and starts the plumber call, the neighbor warning and the drafts. Read say_to_caller to the caller.',
  lookup_tenant: 'Only if create_case says the caller is unknown: find the caller by name and address.',
  call_contractor: 'Only if next_actions lists it: phone the contractor named in the case result now. Tell the caller they get a text with the arrival time.',
};

export function mcpTools() {
  return [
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

const INSTRUCTIONS = 'Night Desk tools for an after-hours tenant call. Call create_case once you know what happened: it identifies the caller and starts every step. Read say_to_caller, then only the steps still in next_actions. Use check_case_status when the caller asks when help arrives, end_call after the goodbye. Read safety steps, prices and arrival times only from tool results.';

// The plumber's side, for a Mazed agent that phones the contractor: read the brief, write back the arrival time.
const BRIEF_TOOL = {
  name: 'get_case_brief',
  description: 'Call this first, as soon as the contractor picks up. Returns the emergency to brief them on: address, unit, problem, tenant, main valve and the agreed rates.',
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
  // A tenant call never ends this way before its case is open, nor while its plumber call is still open.
  const idleTimer = setInterval(() => {
    for (const call of liveMazedCalls()) {
      if (Date.now() - (call.lastToolAt || 0) < config.mazedIdleEndMs) continue;
      if (role === 'tenant' && !call.caseId) continue;
      if (role === 'tenant' && store.state.calls.some((c) => c.role === 'contractor' && c.caseId && c.caseId === call.caseId && !['ended', 'missed'].includes(c.status))) continue;
      call.idleEnded = true;
      calls.endCall(call.id, `No activity for ${Math.round(config.mazedIdleEndMs / 1000)} s, treated as hung up`);
    }
  }, 250);
  idleTimer.unref?.();

  function newCall(sessionId, phone) {
    const call = { id: store.nextId('C'), role: 'tenant', status: 'live', channel: 'mazed', mcpSession: sessionId, from: phone || null, startedAt: demoNow().toISOString(), endedAt: null, transcript: [], tools: [], lastToolAt: Date.now() };
    store.state.calls.push(call);
    store.log({ kind: 'call', title: `Incoming Mazed call${call.from ? ` from ${call.from}` : ''}`, reason: `${config.tenantModel} on Mazed, tools over MCP`, callId: call.id });
    return call;
  }

  // The tenant call behind an MCP session. A new session while another Mazed call was busy a moment ago takes that
  // call over, so a reconnect in the middle of a call keeps its case.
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

  function caseBrief(call) {
    const caseRecord = store.getCase(call.caseId);
    const contractor = directory.contractor(call.contractorId);
    const building = directory.building(caseRecord.buildingId);
    const tenant = directory.tenant(caseRecord.tenantId);
    return {
      case_id: caseRecord.id,
      you_are_calling: contractor.contact ? `${contractor.contact} of ${shortName(contractor.company)}` : shortName(contractor.company),
      company: directory.company.name,
      address: building.address,
      unit: tenant ? tenant.unit : 'common area',
      problem: caseRecord.summaryEn,
      tenant: tenant ? `${tenant.name}, phone ${tenant.phone}` : 'unknown',
      main_water_valve: caseRecord.category === 'water_damage' ? building.main_water_valve : null,
      agreed_rates: `Callout EUR ${contractor.callout_eur}, EUR ${contractor.hourly_eur} per hour`,
      ask: 'Can they go there now, and in how many minutes? Then call confirm_arrival with eta_minutes.',
    };
  }

  function callFor(sessionId, phone) {
    const entry = sessions.get(sessionId) || { callId: null };
    sessions.set(sessionId, entry);
    let call = entry.callId ? store.getCall(entry.callId) : null;
    if (call && call.status !== 'ended' && Date.now() - call.lastToolAt > config.mcpIdleMs) {
      calls.endCall(call.id, 'No tool use for a while');
      call = null;
    }
    // A call ended only for silence comes back when its agent speaks up again, with its case.
    if (call?.status === 'ended' && call.idleEnded) {
      call.status = 'live';
      call.endedAt = null;
      call.idleEnded = false;
      store.log({ kind: 'call', title: 'Mazed call resumed', reason: 'The agent used a tool again', callId: call.id, caseId: call.caseId });
    }
    if (!call || call.status === 'ended') {
      const recent = entry.callId ? null : liveMazedCalls().find((c) => Date.now() - c.lastToolAt < config.mcpAdoptMs);
      call = recent || newCall(sessionId, phone);
      entry.callId = call.id;
    }
    entry.lastAt = Date.now();
    return call;
  }

  function caseStatus(call) {
    const caseRecord = call.caseId ? store.getCase(call.caseId) : null;
    if (!caseRecord) return { case_id: null, message: 'No case yet. Call create_case first.' };
    return {
      case_id: caseRecord.id,
      contractor: caseRecord.contractorId ? caseRecord.contractor.company : null,
      arrival: caseRecord.eta ? { eta_minutes: caseRecord.eta.minutes, arrival_time: caseRecord.eta.arrival } : null,
      steps: Object.fromEntries(caseRecord.actions.map((a) => [a.kind, a.state])),
    };
  }

  function hangUp(call) {
    calls.endCall(call.id, 'The agent said goodbye and hung up');
    return { ended: true };
  }

  function observe(call, observation) {
    const text = String(observation || '').trim().replace(/\.$/, '');
    if (!text) return { logged: false, message: 'Say in one sentence what you see.' };
    const caseRecord = call.caseId ? store.getCase(call.caseId) : null;
    if (caseRecord) (caseRecord.observations ||= []).push({ text, at: demoNow().toISOString() });
    store.log({ kind: 'seen', title: `Seen on camera: ${text}`, reason: `${config.tenantModel} on the video call`, callId: call.id, caseId: call.caseId });
    return { logged: true };
  }

  async function callTool(name, args, sessionId, phone) {
    if (plumber) {
      const call = contractorCallFor(sessionId);
      if (!call) return { error: 'No emergency is waiting for a contractor right now.' };
      call.tools.push({ name, args, at: demoNow().toISOString() });
      call.lastToolAt = Date.now();
      store.changed();
      if (name === END_TOOL.name) return hangUp(call);
      if (name === BRIEF_TOOL.name) return caseBrief(call);
      return orchestrator.runTool(name, args, { callId: call.id });
    }
    const call = callFor(sessionId, phone);
    call.lastToolAt = Date.now();
    call.tools.push({ name, args, at: demoNow().toISOString() });
    store.changed();
    if (name === END_TOOL.name) return hangUp(call);
    if (name === SEEN_TOOL.name) return observe(call, args.observation);
    if (name === STATUS_TOOL.name) {
      // An agent that polls in a loop is told to wait, instead of getting the same answer forty times.
      const status = caseStatus(call);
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
          serverInfo: { name: plumber ? 'night-desk-plumber' : 'night-desk', title: plumber ? 'Night Desk, plumber call' : 'Night Desk', version: '0.1.0' },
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
    const clean = (value) => String(value ?? '').replace(/[^\w./-]/g, '').slice(0, 60);
    res.mcpLabel = messages.map((m) => (m?.method === 'tools/call' ? `tools/call ${clean(m.params?.name)}` : clean(m?.method) || 'invalid')).join(', ');
    const isInit = messages.some((m) => m?.method === 'initialize');
    // Clients without sessions share one context. An unknown id (after a restart) is adopted, not refused.
    const sessionId = isInit ? randomUUID() : sessionHeader || 'default';
    const phone = url.searchParams.has('phone') ? url.searchParams.get('phone') || null : (config.mazedCallerPhone ?? config.liveTenantPhone);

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

  return {
    handle,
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
