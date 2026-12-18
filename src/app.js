import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ROOT } from './config.js';
import { loadDemoData } from './data.js';
import { createStore, createEventStream } from './store.js';
import { demoNow, isOfficeOpen, nowMs, startDemoClock } from './rules.js';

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
  const store = createStore({ snapshotPath: config.snapshotPath });
  const events = createEventStream(store);

  const routes = [
    ['GET', /^\/api\/health$/, () => ({ ok: true, mode: config.mock ? 'mock' : 'live', voiceModel: config.voiceModel, textModel: config.textModel, company: directory.company.name, manager: directory.company.manager })],
    ['GET', /^\/api\/state$/, () => store.state],
    ['GET', /^\/api\/clock$/, () => ({ now: nowMs(), officeOpen: isOfficeOpen(demoNow()) })],
    ['POST', /^\/api\/reset$/, () => {
      store.reset();
      startDemoClock(config);
      return { ok: true };
    }],
  ];

  function authorized(url, req) {
    if (!config.accessKey) return true;
    return url.searchParams.get('key') === config.accessKey || req.headers['x-nightdesk-key'] === config.accessKey;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) {
        if (!authorized(url, req)) return send(res, 401, { error: 'Missing or wrong key' });
        if (req.method === 'GET' && url.pathname === '/api/events') return events(req, res);
        const route = routes.find(([method, pattern]) => method === req.method && pattern.test(url.pathname));
        if (!route) return send(res, 404, { error: 'Not found' });
        const body = req.method === 'POST' ? await readBody(req) : {};
        const result = await route[2](body, route[1].exec(url.pathname).slice(1));
        return send(res, result?.status || 200, result);
      }
      return serveStatic(url.pathname, res);
    } catch (error) {
      console.error(error);
      return send(res, 500, { error: error.message });
    }
  });

  return {
    config,
    store,
    directory,
    server,
    listen(port = config.port, host = config.host) {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          config.runtimePort = server.address().port;
          resolve(config.runtimePort);
        });
      });
    },
    async close() {
      store.flush();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body ?? {}));
}

export async function readBody(req) {
  const raw = await readRaw(req);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error('Invalid JSON');
  }
}

export function readRaw(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1e6) {
        reject(new Error('Body too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

// Short paths for the phones: /phone is the tenant, /plumber the contractor on call.
const ALIASES = { '/': '/index.html', '/dashboard': '/index.html', '/phone': '/phone.html', '/call': '/phone.html', '/plumber': '/phone.html' };

function serveStatic(pathname, res) {
  const file = path.resolve(PUBLIC, `.${ALIASES[pathname] || pathname}`);
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}
