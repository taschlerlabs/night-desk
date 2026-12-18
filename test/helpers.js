import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';

// Starts the app on a free localhost port, without a snapshot file and without the shell's env.
export async function startApp(overrides = {}) {
  // No session watchdog unless a test turns it on: fake Mazed servers in other tests answer only their own paths.
  const config = loadConfig({ snapshotPath: '', port: 0, host: '127.0.0.1', mcpLog: false, mazedTenantAgent: '', demoScenario: true, ...overrides }, {});
  const app = createApp(config);
  const port = await app.listen(0, '127.0.0.1');
  return { app, base: `http://127.0.0.1:${port}`, port, config };
}

export async function post(base, path, body = {}) {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

export async function get(base, path) {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: await res.json() };
}

// Reads the server-sent event stream and keeps every state frame.
export function collectEvents(base, { headers = {}, path = '/api/events' } = {}) {
  const frames = [];
  const raw = [];
  const controller = new AbortController();
  const done = (async () => {
    const res = await fetch(`${base}${path}`, { signal: controller.signal, headers });
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = frame.split('\n').find((l) => l.startsWith('data: '));
        if (frame.includes('event: state') && data) {
          raw.push(data.slice(6));
          frames.push(JSON.parse(data.slice(6)));
        }
      }
    }
  })().catch(() => {});
  return {
    frames,
    raw,
    latest: () => frames.at(-1),
    stop: () => {
      controller.abort();
      return done;
    },
  };
}

export async function waitUntil(check, timeoutMs = 20000, label = 'condition') {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export const byKind = (caseRecord, kind) => caseRecord.actions.find((a) => a.kind === kind);
