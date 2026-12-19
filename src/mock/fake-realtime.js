// A local stand-in for wss://api.x.ai/v1/realtime that speaks the documented event protocol and plays a script.
// Mock mode runs the real session client against it, so the protocol path is exercised without any credit.
import { WebSocketServer } from 'ws';
import { SCRIPTS, contractorScript } from './scripts.js';

export function createFakeRealtime({ speed = 1, expectKey = '' } = {}) {
  const wss = new WebSocketServer({ noServer: true });
  const log = []; // every client event with its connection, for tests
  let connections = 0;

  wss.on('connection', (ws, req) => {
    ws.on('error', () => ws.terminate());
    const url = new URL(req.url, 'http://localhost');
    const auth = req.headers.authorization || '';
    const conn = (connections += 1);
    log.push({ type: 'connection', conn, url: req.url, auth });
    if (expectKey && auth !== `Bearer ${expectKey}`) return ws.close(4401, 'Unauthorized');

    const pace = Number(url.searchParams.get('speed') || speed);
    const state = { scenario: url.searchParams.get('scenario') || 'main_demo', role: url.searchParams.get('role') || '', caller: url.searchParams.get('caller') || '', turns: null, busy: Promise.resolve(), ids: 0 };
    const id = (prefix) => `${prefix}_${(state.ids += 1)}`;
    const send = (event) => ws.readyState === 1 && ws.send(JSON.stringify({ event_id: id('evt'), ...event }));
    const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(1, ms * pace)));

    send({ type: 'session.created', session: { model: url.searchParams.get('model') || 'grok-voice-latest' } });
    send({ type: 'conversation.created', conversation: { id: id('conv') } });

    ws.on('message', (data) => {
      let event;
      try {
        event = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;
      log.push({ ...event, conn, auth });
      if (event.type === 'session.update') {
        configure(state, event.session || {});
        send({ type: 'session.updated', session: event.session });
      } else if (event.type === 'conversation.item.create') {
        send({ type: 'conversation.item.added', item: { id: id('item'), ...event.item } });
      } else if (event.type === 'response.create') {
        state.busy = state.busy.then(() => playTurn(state.turns?.shift(), { send, sleep, id, state }));
      }
    });
  });

  return {
    wss,
    log,
    handleUpgrade(req, socket, head) {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    },
    close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}

function configure(state, session) {
  const tools = (session.tools || []).map((t) => t.name);
  if (!state.role) state.role = tools.includes('confirm_arrival') ? 'contractor' : 'tenant';
  if (!state.caller) state.caller = /caller ID is ([+\d][\d ]+\d)/.exec(session.instructions || '')?.[1] || '';
  if (state.turns) return;
  if (state.role === 'contractor') {
    const trade = /a (plumber|locksmith|electrician) the company/.exec(session.instructions || '')?.[1] || 'plumber';
    state.turns = [...contractorScript({ trade }).agent];
  } else {
    state.turns = [...(SCRIPTS[state.scenario] || SCRIPTS.main_demo).agent];
  }
}

async function playTurn(turn, { send, sleep, id, state }) {
  const responseId = id('resp');
  send({ type: 'response.created', response: { id: responseId, status: 'in_progress' } });
  if (turn?.say) {
    const itemId = id('item');
    send({ type: 'response.output_item.added', response_id: responseId, item: { id: itemId, type: 'message', role: 'assistant' } });
    const words = turn.say.split(' ');
    for (let i = 0; i < words.length; i += 4) {
      await sleep(4 * 330); // about the pace of speech
      send({ type: 'response.output_audio_transcript.delta', response_id: responseId, item_id: itemId, delta: `${i ? ' ' : ''}${words.slice(i, i + 4).join(' ')}` });
    }
    // 20 ms of silence at 24 kHz, so the audio path runs too.
    send({ type: 'response.output_audio.delta', response_id: responseId, item_id: itemId, delta: Buffer.alloc(960).toString('base64') });
    send({ type: 'response.output_audio_transcript.done', response_id: responseId, item_id: itemId, transcript: turn.say });
    send({ type: 'response.output_audio.done', response_id: responseId, item_id: itemId });
  }
  for (const call of turn?.calls || []) {
    await sleep(300);
    const callId = id('call');
    const args = JSON.stringify(call.args).replaceAll('{caller}', state.caller);
    send({ type: 'response.output_item.added', response_id: responseId, item: { id: callId, type: 'function_call', call_id: callId, name: call.name } });
    send({ type: 'response.function_call_arguments.done', response_id: responseId, item_id: callId, call_id: callId, name: call.name, arguments: args });
    // The docs and the cookbook read calls from different events. Both are sent, the client runs each call once.
    send({ type: 'response.output_item.done', response_id: responseId, item: { id: callId, type: 'function_call', call_id: callId, name: call.name, arguments: args } });
  }
  send({ type: 'response.done', response: { id: responseId, status: 'completed' } });
}
