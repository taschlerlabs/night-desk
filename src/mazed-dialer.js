// Places the plumber call as a real Mazed phone call: our backend asks Mazed's own MCP server to start an outbound
// session of the plumber agent. Mazed's REST API has no docs yet, so the start tool's input schema is read at run
// time, and MAZED_START_ARGS can set the exact arguments once they are known.

export function createMazedDialer({ config, store }) {
  let sessionId = null;
  let nextId = 1;

  async function rpc(method, params) {
    const res = await fetch(config.mazedMcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${config.mazedAuthKey}`,
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
      signal: AbortSignal.timeout(10000),
    });
    sessionId = res.headers.get('mcp-session-id') || sessionId;
    const text = await res.text();
    if (!res.ok) throw new Error(`Mazed ${res.status}: ${text.slice(0, 200)}`);
    // A streamable HTTP server may answer as one JSON body or as server-sent events.
    const json = res.headers.get('content-type')?.includes('text/event-stream')
      ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean).at(-1))
      : JSON.parse(text);
    if (json.error) throw new Error(`Mazed: ${json.error.message}`);
    return json.result;
  }

  async function connect() {
    sessionId = null;
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'night-desk', version: '0.1.0' } });
    await fetch(config.mazedMcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.mazedAuthKey}`, ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }).catch(() => {});
    const { tools } = await rpc('tools/list', {});
    const start = tools.find((t) => t.name === config.mazedStartTool) || tools.find((t) => /start.*session|outbound|call/i.test(t.name));
    if (!start) throw new Error(`Mazed has no tool to start a call (tools: ${tools.map((t) => t.name).join(', ')})`);
    return start;
  }

  // Fills the start tool's arguments from its schema, or from the MAZED_START_ARGS template.
  function argumentsFor(tool, facts) {
    const fill = (value) => (typeof value === 'string' ? value.replace(/\{(\w+)\}/g, (m, k) => facts[k] ?? m) : value);
    if (config.mazedStartArgs) {
      const template = JSON.parse(config.mazedStartArgs);
      return JSON.parse(JSON.stringify(template), (k, v) => fill(v));
    }
    const args = {};
    for (const [name, spec] of Object.entries(tool.inputSchema?.properties || {})) {
      if (/project/i.test(name)) args[name] = config.mazedPlumberProject;
      else if (/agent/i.test(name)) args[name] = config.mazedPlumberAgent || config.mazedPlumberProject;
      else if (/from|caller_?id|number_id/i.test(name)) args[name] = config.mazedFromNumber;
      else if (/phone|^to$|callee|destination|number/i.test(name)) args[name] = facts.to;
      else if (/direction/i.test(name)) args[name] = 'outbound';
      else if (/confirm/i.test(name)) args[name] = true;
      else if (spec?.type === 'object' && /var|context|meta|data/i.test(name)) args[name] = { case_id: facts.case_id, brief: facts.brief };
    }
    for (const key of Object.keys(args)) if (args[key] === undefined || args[key] === '') delete args[key];
    return args;
  }

  return {
    get enabled() {
      return config.plumberLeg === 'mazed' && Boolean(config.mazedAuthKey);
    },
    async dial({ caseRecord, contractor }) {
      const facts = { to: contractor.phone, case_id: caseRecord.id, brief: `${caseRecord.summaryEn} at ${caseRecord.building?.address}` };
      try {
        const tool = await connect();
        const args = argumentsFor(tool, facts);
        const result = await rpc('tools/call', { name: tool.name, arguments: args });
        if (result?.isError) throw new Error(result.content?.[0]?.text || 'start failed');
        store.log({ kind: 'call', caseId: caseRecord.id, title: `Mazed is dialing ${contractor.phone}`, reason: `${tool.name} on Mazed, the plumber agent briefs the plumber` });
        return { ok: true };
      } catch (error) {
        operatorHint(store, caseRecord, error.message);
        return { ok: false, error: error.message };
      }
    },
  };
}

// The fallback: an orange hint on the plumber action until the Mazed plumber agent picks the call up.
export function operatorHint(store, caseRecord, reason) {
  const action = caseRecord?.actions.find((a) => a.kind === 'call_contractor');
  if (action) action.hint = 'Start the plumber call in Mazed';
  store.log({ kind: 'warn', caseId: caseRecord?.id, title: 'Start the plumber call in Mazed', detail: reason, reason: 'Mazed did not place the call, press "Start outbound session" in the Mazed console' });
}
