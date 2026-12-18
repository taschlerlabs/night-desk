import { randomUUID } from 'node:crypto';
import { TENANT_TOOLS } from './tool-defs.js';
import { demoNow } from './rules.js';

// MCP server over streamable HTTP (spec 2025-06-18), so a voice platform such as Mazed can use the tenant tools
// as a custom MCP integration. JSON responses only, no server-sent stream.
// Each MCP session is one tenant call on our side: the call record keeps the case between tool calls.

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

// A platform call cannot get the plumber's arrival time pushed into it, so the agent asks for it.
const STATUS_TOOL = {
  name: 'check_case_status',
  description: 'Get the current state of the case: arrival time of the contractor once confirmed, and which steps are done. Call it a minute after call_contractor, and whenever the caller asks when help arrives.',
  inputSchema: { type: 'object', properties: {}, required: [] },
};

export function mcpTools() {
  return [
    ...TENANT_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.name === 'call_contractor' ? 'Phone the contractor named in the case result now. Call check_case_status a minute later to get the arrival time.' : tool.description,
      inputSchema: tool.parameters,
    })),
    STATUS_TOOL,
  ];
}

const INSTRUCTIONS = 'Night Desk tools for an after-hours tenant call. Order: lookup_tenant, create_case, then the steps in next_actions. Read safety steps, prices and arrival times only from tool results.';

export function createMcpServer({ config, store, orchestrator, calls }) {
  const sessions = new Map(); // MCP session id -> { callId, lastAt }
  const toolNames = new Set(mcpTools().map((t) => t.name));
  const liveMazedCalls = () => store.state.calls.filter((c) => c.channel === 'mazed' && c.status !== 'ended');

  function newCall(sessionId, phone) {
    const call = { id: store.nextId('C'), role: 'tenant', status: 'live', channel: 'mazed', mcpSession: sessionId, from: phone || null, startedAt: demoNow().toISOString(), endedAt: null, transcript: [], tools: [], lastToolAt: Date.now() };
    store.state.calls.push(call);
    store.log({ kind: 'call', title: `Incoming Mazed call${call.from ? ` from ${call.from}` : ''}`, reason: 'Grok Voice on Mazed, tools over MCP', callId: call.id });
    return call;
  }

  // The tenant call behind an MCP session. A new session while another Mazed call was busy a moment ago takes that
  // call over, so a reconnect in the middle of a call keeps its case.
  function callFor(sessionId, phone) {
    const entry = sessions.get(sessionId) || { callId: null };
    sessions.set(sessionId, entry);
    let call = entry.callId ? store.getCall(entry.callId) : null;
    if (call && call.status !== 'ended' && Date.now() - call.lastToolAt > config.mcpIdleMs) {
      calls.endCall(call.id, 'No tool use for a while');
      call = null;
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

  async function callTool(name, args, sessionId, phone) {
    const call = callFor(sessionId, phone);
    call.lastToolAt = Date.now();
    call.tools.push({ name, args, at: demoNow().toISOString() });
    store.changed();
    if (name === STATUS_TOOL.name) return caseStatus(call);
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
          serverInfo: { name: 'night-desk', title: 'Night Desk', version: '0.1.0' },
          instructions: INSTRUCTIONS,
        };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: mcpTools() };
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
    // The newest Mazed call that is not over, for the webhook.
    liveCall: (mazedSessionId) => {
      const live = liveMazedCalls();
      return live.find((c) => mazedSessionId && c.mazedSessionId === mazedSessionId) || live.at(-1) || null;
    },
    reset: () => sessions.clear(),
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
