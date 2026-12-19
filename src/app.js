// The HTTP server: puts the parts together, and decides who may read and who may change what.
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { ROOT } from './config.js';
import { loadDemoData } from './data.js';
import { createStore, createEventStream } from './store.js';
import { maskPhones, tidyPhone } from './privacy.js';
import { createOrchestrator } from './orchestrator.js';
import { createCallManager } from './calls.js';
import { createMcpServer } from './mcp.js';
import { createMazedWebhook } from './mazed-webhook.js';
import { createMazedWatch } from './mazed-watch.js';
import { createMazedDialer } from './mazed-dialer.js';
import { createFakeRealtime } from './mock/fake-realtime.js';
import { SCRIPTS, scenarioNames } from './mock/scripts.js';
import { runCallerScript } from './mock/driver.js';
import { demoNow, isOfficeOpen, nowMs, shortName, startDemoClock } from './rules.js';

const PUBLIC = path.join(ROOT, 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

export function createApp(config) {
  startDemoClock(config);
  const directory = loadDemoData(config);
  const store = createStore({ snapshotPath: config.snapshotPath, meta: { tenantModel: config.tenantModel, reasoningModel: config.reasoningModel, plumberModel: config.plumberModel } });
  const orchestrator = createOrchestrator({ config, store, directory });
  const dialer = createMazedDialer({ config, store });
  const calls = createCallManager({ config, store, directory, orchestrator, dialer });
  orchestrator.attachCalls(calls);
  const events = createEventStream(store, { maxClients: config.maxStreamClients });
  const mcp = createMcpServer({ config, store, orchestrator, calls, directory });
  const plumberMcp = createMcpServer({ config, store, orchestrator, calls, directory, role: 'contractor' });
  const mazedWebhook = createMazedWebhook({ config, store, calls, mcp, plumberMcp });
  const mazedWatch = createMazedWatch({ config, store, calls, mcp, orchestrator, directory });
  mazedWatch.start();
  const fake = config.mock || config.fakeRealtime ? createFakeRealtime({ speed: config.mockSpeed, expectKey: config.fakeExpectKey || '' }) : null;
  const phoneWss = new WebSocketServer({ noServer: true });

  // Calls that were live when the process stopped are over for us, and their cases must not wait for them. A Mazed
  // caller who is still on the line comes back to the case with the agent's next tool, as after a silence.
  for (const call of store.state.calls) {
    if (['ended', 'missed'].includes(call.status) && call.endedAt !== null) continue;
    Object.assign(call, { status: 'ended', endedAt: demoNow().toISOString(), ...(call.channel === 'mazed' && call.role === 'tenant' ? { idleEnded: true, idleEndedAt: Date.now() } : {}) });
  }
  orchestrator.recover();

  function runScenario(name) {
    const script = SCRIPTS[name];
    if (!script) return null;
    const from = script.from === 'LIVE_TENANT_PHONE' ? config.liveTenantPhone : script.from;
    const call = calls.startTenantCall({ from, mode: 'text', scenario: name, language: script.language });
    runCallerScript(calls, call, script.caller, { config, store }).catch((error) => {
      if (store.getCall(call.id) === call) store.log({ kind: 'warn', title: 'Scripted call stopped', detail: error.message, callId: call.id });
    });
    return call;
  }

  // mode stays 'mock' or 'live' for the pages. runMode and models say honestly what carries the calls.
  function health() {
    const xai = config.runMode === 'xai';
    return {
      ok: true,
      locked: Boolean(config.accessKey),
      tenantModel: config.tenantModel,
      reasoningModel: config.reasoningModel,
      plumberModel: config.plumberModel,
      room: config.mazedRoom,
      mode: config.mock ? 'mock' : 'live',
      runMode: config.runMode,
      dials: dialer.budget(),
      models: xai
        ? { tenant: config.voiceModel, plumber: config.voiceModel, reasoning: config.textModel }
        : { tenant: `${config.tenantModel} on Mazed`, plumber: `${config.plumberModel} on Mazed`, reasoning: config.reasoningModel },
      ...(xai ? { voiceModel: config.voiceModel, textModel: config.textModel } : {}),
      company: directory.company.name,
      manager: directory.company.manager,
      // Who is on call tonight and how much the directory holds. Never a phone number.
      onCall: directory.data.contractors.filter((c) => c.emergency).map((c) => ({ trade: c.trade, company: shortName(c.company), contact: c.contact || null })),
      directory: { buildings: directory.data.buildings.length, tenants: directory.data.tenants.length, contractors: directory.data.contractors.length },
    };
  }

  const routes = [
    ['GET', /^\/api\/health$/, () => health()],
    ['GET', /^\/api\/state$/, () => store.state],
    ['GET', /^\/api\/clock$/, () => ({ now: nowMs(), officeOpen: isOfficeOpen(demoNow()) })],
    ['GET', /^\/api\/scenarios$/, () => scenarioNames().map((id) => ({ id, title: SCRIPTS[id].title, language: SCRIPTS[id].language }))],
    ['POST', /^\/api\/calls$/, (body) => ({ call: calls.startTenantCall({ from: tidyPhone(body.from), mode: body.mode === 'text' ? 'text' : 'audio', language: 'en' }) })],
    ['POST', /^\/api\/calls\/([\w-]+)\/say$/, (body, [id]) => ({ ok: calls.say(id, String(body.text || '')) })],
    ['POST', /^\/api\/calls\/([\w-]+)\/answer$/, (body, [id]) => ({ call: calls.answer(id) })],
    ['POST', /^\/api\/calls\/([\w-]+)\/hangup$/, (body, [id]) => (calls.endCall(id, 'Hung up'), { ok: true })],
    ['POST', /^\/api\/demo\/run$/, (body) => {
      const call = runScenario(body.scenario || 'main_demo');
      return call ? { call } : { status: 404, error: 'Unknown scenario' };
    }],
    ['POST', /^\/api\/cases\/([\w-]+)\/actions\/([\w-]+)\/approve$/, (body, [caseId, actionId]) => {
      const action = orchestrator.approve(caseId, actionId);
      return action ? { action } : { status: 409, error: 'Nothing to approve' };
    }],
    ['POST', /^\/api\/cases\/([\w-]+)\/close$/, (body, [caseId]) => {
      const closed = orchestrator.close(caseId);
      return closed ? { closed: closed.id } : { status: 409, error: 'Nothing to close, or a call is still open' };
    }],
    ['POST', /^\/api\/intake$/, async (body) => (body.phone ? orchestrator.intake({ ...body, phone: tidyPhone(body.phone) }) : { status: 400, error: 'phone is required' })],
    // One tool for any voice platform's API call action. Context: call_id, or case_id, or phone.
    ['POST', /^\/api\/tools\/(\w+)$/, async (body, [name]) => {
      let callId = body.call_id;
      if (!callId) {
        const call = { id: store.nextId('C'), role: 'tenant', status: 'ended', channel: 'webhook', from: tidyPhone(body.phone) || null, startedAt: demoNow().toISOString(), transcript: [], tools: [] };
        store.state.calls.push(call);
        callId = call.id;
      }
      return { call_id: callId, result: await orchestrator.runTool(name, body.args || {}, { callId, caseId: body.case_id, phone: body.phone }) };
    }],
    ['POST', /^\/api\/reset$/, () => {
      calls.closeAll();
      orchestrator.clearTimers();
      mcp.reset();
      plumberMcp.reset();
      mazedWatch.reset();
      store.reset();
      startDemoClock(config);
      return { ok: true };
    }],
  ];

  // Compared in constant time, so the answer's timing gives nothing away.
  function isKey(value) {
    const given = Buffer.from(String(value ?? ''));
    const key = Buffer.from(config.accessKey);
    return given.length === key.length && timingSafeEqual(given, key);
  }

  function authorized(url, req) {
    if (!config.accessKey) return true;
    return isKey(url.searchParams.get('key')) || isKey(req.headers['x-nightdesk-key']);
  }

  // The board is public and read-only. Everything that changes state needs the key, except on the machine that
  // runs the server (a loopback request with no proxy in front).
  const READ_ONLY = new Set(['/api/state', '/api/events', '/api/health', '/api/clock', '/api/scenarios']);
  // A browser page from another site can reach localhost too, so its Origin has to be this machine as well.
  const localOrigin = (origin) => {
    if (origin === undefined) return true;
    try {
      return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(origin).hostname);
    } catch {
      return false;
    }
  };
  const PROXY_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded', 'via', 'cf-connecting-ip', 'cf-ray'];
  const local = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !PROXY_HEADERS.some((h) => req.headers[h]) && localOrigin(req.headers.origin);
  const mayChange = (url, req) => authorized(url, req) || (local(req) && !url.pathname.startsWith('/mcp'));
  // Phone numbers in full only for this machine and readers with the key. Without a key set, the public gets the masked copy.
  const fullReader = (url, req) => local(req) || (Boolean(config.accessKey) && authorized(url, req));

  const server = http.createServer(async (req, res) => {
    const url = parseUrl(req.url);
    if (!url) return send(res, 400, { error: 'Bad request' });
    try {
      // MCP endpoint for Mazed. The key also works as ?key=, for forms that only take a URL.
      if (url.pathname === '/mcp' || url.pathname === '/mcp/plumber') {
        if (config.mcpLog) logMcpTiming(req, res, url.pathname);
        if (!authorized(url, req)) return send(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Missing or wrong key' } });
        return await (url.pathname === '/mcp' ? mcp : plumberMcp).handle(req, res, url, readBody);
      }
      // Mazed drops query strings from webhook URLs, so the key may also be the last path segment:
      // POST /api/mazed/webhook/<NIGHTDESK_KEY>. A wrong segment gets 401. The URL is never logged.
      const hook = /^\/api\/mazed\/webhook\/([^/]+)$/.exec(url.pathname);
      if (hook) {
        if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' });
        let segment = '';
        try {
          segment = decodeURIComponent(hook[1]);
        } catch {
          segment = '';
        }
        if (config.accessKey && !isKey(segment)) return send(res, 401, { error: 'Missing or wrong key' });
        return send(res, 200, mazedWebhook.handle(await readRaw(req), req.headers));
      }
      // Without the key from outside, a Mazed webhook is only a hint that is checked with Mazed's API first.
      if (req.method === 'POST' && url.pathname === '/api/mazed/webhook' && !mayChange(url, req)) {
        return send(res, 200, await mazedWebhook.handleUnverified(await readRaw(req), req.headers));
      }
      if (url.pathname.startsWith('/api/')) {
        const readOnly = req.method === 'GET' && READ_ONLY.has(url.pathname);
        if (!readOnly && !mayChange(url, req)) return send(res, 401, { error: 'Missing or wrong key' });
        if (req.method === 'GET' && url.pathname === '/api/events') return events(req, res, { masked: !fullReader(url, req) });
        if (req.method === 'GET' && url.pathname === '/api/state' && !fullReader(url, req)) return sendJson(res, 200, maskPhones(JSON.stringify(store.state)));
        // Mazed webhook: the raw body is kept before anything reads it.
        if (req.method === 'POST' && url.pathname === '/api/mazed/webhook') return send(res, 200, mazedWebhook.handle(await readRaw(req), req.headers));
        const route = routes.find(([method, pattern]) => method === req.method && pattern.test(url.pathname));
        if (!route) return send(res, 404, { error: 'Not found' });
        const body = (req.method === 'POST' && (await readBody(req))) || {};
        const result = await route[2](body, route[1].exec(url.pathname).slice(1));
        const status = Number.isInteger(result?.status) ? result.status : 200;
        const json = JSON.stringify(result ?? {});
        return sendJson(res, status, fullReader(url, req) ? json : maskPhones(json));
      }
      return serveStatic(url.pathname, res);
    } catch (error) {
      if (!error.status) console.error(error);
      // A client that is still sending gets a moment to finish, or it sees a broken connection instead of the 413.
      if (error.status === 413) res.on('finish', () => setTimeout(() => req.complete || req.destroy(), 1000).unref());
      return send(res, error.status || 500, { error: error.status ? error.message : 'Something went wrong on the server' });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const url = parseUrl(req.url);
    if (!url) return socket.destroy();
    // The local voice stand-in is for our own server's sessions: this machine, or a client with the key.
    if (url.pathname === '/mock-realtime' && fake && mayChange(url, req)) return fake.handleUpgrade(req, socket, head);
    const match = /^\/ws\/call\/([\w-]+)$/.exec(url.pathname);
    if (match && mayChange(url, req)) {
      return phoneWss.handleUpgrade(req, socket, head, (ws) => calls.attachPhone(match[1], ws, { rate: Number(url.searchParams.get('rate')) || 0, masked: !fullReader(url, req) }));
    }
    socket.destroy();
  });

  return {
    config,
    store,
    calls,
    orchestrator,
    directory,
    mcp,
    fake,
    server,
    runScenario,
    listen(port = config.port, host = config.host) {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          config.runtimePort = server.address().port;
          resolve(config.runtimePort);
        });
      });
    },
    async close() {
      calls.closeAll();
      orchestrator.clearTimers();
      fake?.close();
      mcp.close();
      plumberMcp.close();
      mazedWatch.stop();
      for (const client of phoneWss.clients) client.terminate();
      store.flush();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// How long each Mazed tool call takes on our side, from the request arriving to the response finishing.
// Never the key, the query string or a body: only the path, the JSON-RPC method and the tool name.
function logMcpTiming(req, res, pathname) {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const at = new Date().toLocaleTimeString('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    console.log(`[mcp] ${at} ${pathname} ${res.mcpLabel || req.method} ${res.statusCode} ${ms.toFixed(1)} ms`);
  });
}

export function send(res, status, body) {
  sendJson(res, status, JSON.stringify(body ?? {}));
}

function sendJson(res, status, json) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(json);
}

// A request line such as "GET //" is no valid address. It must not take the server down.
function parseUrl(target) {
  try {
    return new URL(target, 'http://localhost');
  } catch {
    return null;
  }
}

const httpError = (status, message) => Object.assign(new Error(message), { status });

export async function readBody(req) {
  const raw = await readRaw(req);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw httpError(400, 'Invalid JSON');
  }
}

function readRaw(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      // Past the limit nothing more is kept. The connection closes soon after the 413.
      if (size > 1e6) {
        chunks = [];
        reject(httpError(413, 'Body too large'));
      } else chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

// Short paths for the phones: /phone is the tenant, /plumber the contractor on call.
const ALIASES = { '/': '/index.html', '/dashboard': '/index.html', '/phone': '/phone.html', '/call': '/phone.html', '/plumber': '/phone.html', '/intro': '/intro.html' };

function serveStatic(pathname, res) {
  const file = path.resolve(PUBLIC, `.${ALIASES[pathname] || pathname}`);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}
