// The state in memory, its snapshot on disk and the live stream to the board.
import fs from 'node:fs';
import path from 'node:path';
import { demoNow } from './rules.js';
import { maskPhones } from './privacy.js';

const empty = () => ({ counters: {}, cases: [], calls: [], timeline: [] });

// In-memory state with a debounced JSON snapshot, so a restart keeps the board.
// meta: fixed facts every reader of the state gets, such as the model names. They survive snapshots and resets.
export function createStore({ snapshotPath, meta = {} }) {
  let state = { ...empty(), ...meta };
  const listeners = new Set();
  let saveTimer = null;

  if (snapshotPath && fs.existsSync(snapshotPath)) {
    try {
      state = { ...empty(), ...JSON.parse(fs.readFileSync(snapshotPath, 'utf8')), ...meta };
    } catch {
      state = { ...empty(), ...meta };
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
      state = { ...empty(), ...meta, counters: state.counters };
      changed();
    },
    flush() {
      clearTimeout(saveTimer);
      if (snapshotPath) write();
    },
  };
}

// Server-sent events: the full state on connect and after every change, at most one frame per 40 ms.
// Each client is full or masked from the moment it connects: public readers never get a phone number.
export function createEventStream(store, { maxClients = 200 } = {}) {
  const clients = new Map();
  let pending = null;

  const frames = () => {
    const full = JSON.stringify(store.state);
    return { full: `event: state\ndata: ${full}\n\n`, masked: `event: state\ndata: ${maskPhones(full)}\n\n` };
  };

  store.subscribe(() => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      if (!clients.size) return;
      const frame = frames();
      for (const [res, masked] of clients) {
        try {
          res.write(masked ? frame.masked : frame.full);
        } catch {
          clients.delete(res);
        }
      }
    }, 40);
  });

  return function handle(req, res, { masked = true } = {}) {
    // Every viewer holds a connection and gets every frame: past the cap, new viewers are turned away.
    // A zero, negative or unreadable cap would turn the live board off, so it stays at the default.
    const cap = Number.isFinite(maxClients) && maxClients >= 1 ? maxClients : 200;
    if (clients.size >= cap) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '10' });
      return res.end(JSON.stringify({ error: 'Too many viewers' }));
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const frame = frames();
    res.write(`retry: 1500\n${masked ? frame.masked : frame.full}`);
    clients.set(res, masked);
    // A named event every 2 s lets the page notice a proxy that holds the stream back, and switch to polling.
    let heartbeat;
    const drop = () => {
      clearInterval(heartbeat);
      clients.delete(res);
    };
    heartbeat = setInterval(() => {
      try {
        res.write('event: ping\ndata: {}\n\n');
      } catch {
        drop();
      }
    }, 2000);
    req.on('close', drop);
    res.on('error', drop);
  };
}
