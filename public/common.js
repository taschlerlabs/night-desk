// Shared by the dashboard and the phone pages.

const params = new URLSearchParams(location.search);
// The access key goes into this device's storage and out of the address bar at once, so it never shows on the
// projector, in a screenshot or in the browser history. Every other parameter stays.
if (params.has('key')) {
  if (params.get('key')) localStorage.setItem('nightdesk-key', params.get('key'));
  params.delete('key');
  history.replaceState(null, '', location.pathname + (params.toString() ? `?${params}` : '') + location.hash);
}
const key = localStorage.getItem('nightdesk-key') || '';

export const query = params;
export const hasKey = Boolean(key);

export function withKey(path) {
  if (!key) return path;
  return `${path}${path.includes('?') ? '&' : '?'}key=${encodeURIComponent(key)}`;
}

export async function api(path, body) {
  const res = await fetch(withKey(path), {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// The full state on every change, as server-sent events. Some tunnels hold SSE back, so trycloudflare hosts poll,
// and every page falls back to polling when the stream stays silent for 5 s.
export function onState(callback) {
  let polling = null;
  let last = '';
  const fetchState = () =>
    api('/api/state')
      .then((state) => {
        const json = JSON.stringify(state);
        if (json !== last) callback(state);
        last = json;
      })
      .catch(() => {});
  const poll = () => {
    if (polling) return;
    polling = setInterval(fetchState, 700);
    fetchState();
  };
  if (location.hostname.endsWith('.trycloudflare.com') || params.get('poll') === '1') return poll();

  const source = new EventSource(withKey('/api/events'));
  let lastEvent = Date.now();
  source.addEventListener('state', (event) => {
    lastEvent = Date.now();
    if (!polling) callback(JSON.parse(event.data));
  });
  source.addEventListener('ping', () => (lastEvent = Date.now()));
  const watchdog = setInterval(() => {
    if (Date.now() - lastEvent > 5000) {
      clearInterval(watchdog);
      source.close();
      poll();
    }
  }, 1000);
}

export function wsUrl(path) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${withKey(path)}`;
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

// 24-hour clock, as on every screen in Vienna.
export const time = (iso, seconds = true) =>
  new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) });
