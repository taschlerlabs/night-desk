import fs from 'node:fs';
import path from 'node:path';
import { demoNow } from './rules.js';

const empty = () => ({ counters: {}, cases: [], calls: [], timeline: [] });

// In-memory state with a debounced JSON snapshot, so a restart in the middle of the demo keeps the board.
export function createStore({ snapshotPath }) {
  let state = empty();
  const listeners = new Set();
  let saveTimer = null;

  if (snapshotPath && fs.existsSync(snapshotPath)) {
    try {
      state = { ...empty(), ...JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) };
    } catch {
      state = empty();
    }
  }

  const nextId = (prefix) => {
    state.counters[prefix] = (state.counters[prefix] || 0) + 1;
    return `${prefix}${state.counters[prefix]}`;
  };

  const write = () => {
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    fs.writeFileSync(snapshotPath, JSON.stringify(state, null, 2));
  };

  function save() {
    if (!snapshotPath) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(write, 300);
    saveTimer.unref?.();
  }

  function changed() {
    for (const listener of listeners) listener(state);
    save();
  }

  // Every step on the board: what happened, when (demo clock) and why.
  function log(entry) {
    const item = { id: nextId('E'), at: demoNow().toISOString(), ...entry };
    state.timeline.push(item);
    if (state.timeline.length > 500) state.timeline.shift();
    changed();
    return item;
  }

  return {
    get state() {
      return state;
    },
    nextId,
    changed,
    log,
    getCase: (id) => state.cases.find((c) => c.id === id) || null,
    getCall: (id) => state.calls.find((c) => c.id === id) || null,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset() {
      // Ids keep counting, so a timer or script left over from before the reset can never touch a new call.
      state = { ...empty(), counters: state.counters };
      changed();
    },
    flush() {
      clearTimeout(saveTimer);
      if (snapshotPath) write();
    },
  };
}

// Server-sent events: the full state on connect and after every change, at most one frame per 40 ms.
export function createEventStream(store) {
  const clients = new Set();
  let pending = null;

  store.subscribe(() => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      const frame = `event: state\ndata: ${JSON.stringify(store.state)}\n\n`;
      for (const res of clients) res.write(frame);
    }, 40);
  });

  return function handle(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 1500\nevent: state\ndata: ${JSON.stringify(store.state)}\n\n`);
    clients.add(res);
    // A named event every 2 s lets the page notice a proxy that holds the stream back, and switch to polling.
    const heartbeat = setInterval(() => res.write('event: ping\ndata: {}\n\n'), 2000);
    req.on('close', () => {
      clearInterval(heartbeat);
      clients.delete(res);
    });
  };
}
