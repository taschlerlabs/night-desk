import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

// One server-side connection to the Grok Voice Agent API (wss://api.x.ai/v1/realtime), per docs.grok.com
// "Speech to Speech": the server holds the socket with the key, bridges audio from the phone page and runs the tools.
//
// Emits: ready, audio (Buffer PCM16), transcript ({ role, text }), speech_started, tool_call, xai_error, closed.
export class RealtimeSession extends EventEmitter {
  constructor({ url, apiKey, session, onTool, kickoff, audioSink = false }) {
    super();
    Object.assign(this, { url, apiKey, session, onTool, kickoff, audioSink });
    this.rate = session.audio?.output?.format?.rate || 24000;
    this.configured = false;
    this.responseActive = false;
    this.awaitingResponse = false;
    this.wantResponse = false;
    this.outputsPending = 0;
    this.inflight = 0;
    this.seenCalls = new Set();
    this.earlyAudio = [];
    this.playbackEndsAt = 0;
    this.agentText = '';
    this.closed = false;
  }

  connect() {
    this.ws = new WebSocket(this.url, { headers: this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {} });
    // Configure on session.created, or after a short wait if the server sends nothing first.
    this.ws.on('open', () => (this.configTimer = setTimeout(() => this.sendSessionUpdate(), 800)));
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) return this.onAudio(Buffer.from(data));
      let event;
      try {
        event = JSON.parse(data.toString());
      } catch {
        return;
      }
      this.handle(event);
    });
    this.ws.on('error', (error) => {
      if (!this.closed) this.emit('xai_error', { message: error.message });
    });
    this.ws.on('close', (code, reason) => {
      this.closed = true;
      clearTimeout(this.configTimer);
      this.emit('closed', { code, reason: reason.toString() });
    });
    return this;
  }

  send(event) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event));
  }

  sendSessionUpdate() {
    if (this.sessionUpdateSent) return;
    this.sessionUpdateSent = true;
    clearTimeout(this.configTimer);
    this.send({ type: 'session.update', session: this.session });
  }

  handle(event) {
    switch (event.type) {
      case 'session.created':
      case 'conversation.created':
        this.sendSessionUpdate();
        break;
      case 'session.updated':
        if (this.configured) break;
        this.configured = true;
        for (const chunk of this.earlyAudio) this.appendAudio(chunk);
        this.earlyAudio = [];
        this.emit('ready');
        if (this.kickoff) this.sendText(this.kickoff, 'user');
        break;
      case 'response.created':
        this.responseActive = true;
        this.awaitingResponse = false;
        this.agentText = '';
        break;
      case 'response.output_audio.delta':
      case 'response.audio.delta':
        if (event.delta) this.onAudio(Buffer.from(event.delta, 'base64'));
        break;
      case 'response.output_audio_transcript.delta':
      case 'response.text.delta':
      case 'response.output_text.delta':
        this.agentText += event.delta || '';
        break;
      case 'response.output_audio_transcript.done':
      case 'response.text.done':
      case 'response.output_text.done': {
        const text = (event.transcript ?? event.text ?? this.agentText).trim();
        this.agentText = '';
        if (text) this.emit('transcript', { role: 'agent', text });
        break;
      }
      case 'conversation.item.input_audio_transcription.completed':
        if (event.transcript?.trim()) this.emit('transcript', { role: 'caller', text: event.transcript.trim() });
        break;
      case 'input_audio_buffer.speech_started':
        this.playbackEndsAt = 0;
        this.emit('speech_started');
        break;
      case 'response.function_call_arguments.done':
        this.runTool(event.call_id, event.name, event.arguments);
        break;
      case 'response.output_item.done':
        // The docs read tool calls from the event above, the cookbook's phone example from this one. Each runs once.
        if (event.item?.type === 'function_call') this.runTool(event.item.call_id, event.item.name, event.item.arguments);
        break;
      case 'response.done':
        this.responseActive = false;
        this.scheduleContinue();
        break;
      case 'error':
        this.emit('xai_error', event.error || event);
        this.awaitingResponse = false;
        break;
      default:
        break;
    }
  }

  onAudio(buffer) {
    if (this.audioSink) this.playbackEndsAt = Math.max(Date.now(), this.playbackEndsAt) + (buffer.length / 2 / this.rate) * 1000;
    this.emit('audio', buffer);
  }

  async runTool(callId, name, rawArgs) {
    if (!callId || this.seenCalls.has(callId)) return;
    this.seenCalls.add(callId);
    this.inflight += 1;
    let args = {};
    try {
      args = rawArgs ? JSON.parse(rawArgs) : {};
    } catch {
      args = {};
    }
    let output;
    try {
      this.emit('tool_call', { name, args });
      output = await this.onTool(name, args);
    } catch (error) {
      output = { error: error.message };
    }
    this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: JSON.stringify(output ?? {}) } });
    this.inflight -= 1;
    this.outputsPending += 1;
    this.scheduleContinue();
  }

  // One response.create once every output of a turn is in and the agent's audio has finished (docs, parallel tools).
  scheduleContinue() {
    clearTimeout(this.continueTimer);
    this.continueTimer = setTimeout(() => this.maybeContinue(), 150);
  }

  maybeContinue() {
    if (this.closed || this.inflight > 0 || this.responseActive || this.awaitingResponse) return;
    if (!this.outputsPending && !this.wantResponse) return;
    const wait = this.playbackEndsAt - Date.now();
    if (wait > 50) {
      this.continueTimer = setTimeout(() => this.maybeContinue(), Math.min(wait, 1000));
      return;
    }
    this.outputsPending = 0;
    this.wantResponse = false;
    this.awaitingResponse = true;
    this.send({ type: 'response.create' });
  }

  sendText(text, role = 'user') {
    this.send({ type: 'conversation.item.create', item: { type: 'message', role, content: [{ type: 'input_text', text }] } });
    this.wantResponse = true;
    this.scheduleContinue();
  }

  appendAudio(buffer) {
    if (!this.configured) {
      this.earlyAudio.push(buffer);
      if (this.earlyAudio.length > 40) this.earlyAudio.shift();
      return;
    }
    this.send({ type: 'input_audio_buffer.append', audio: buffer.toString('base64') });
  }

  get idle() {
    return this.configured && !this.responseActive && !this.awaitingResponse && this.inflight === 0 && !this.outputsPending && !this.wantResponse;
  }

  // Resolves once the conversation has been quiet for settleMs. Scripted callers wait on it before each line.
  waitIdle(settleMs = 300, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      let quietSince = 0;
      const started = Date.now();
      const timer = setInterval(() => {
        if (this.closed) {
          clearInterval(timer);
          return resolve(false);
        }
        if (this.idle && Date.now() >= this.playbackEndsAt) {
          quietSince ||= Date.now();
          if (Date.now() - quietSince >= settleMs) {
            clearInterval(timer);
            resolve(true);
          }
        } else quietSince = 0;
        if (Date.now() - started > timeoutMs) {
          clearInterval(timer);
          reject(new Error('Timed out waiting for the agent'));
        }
      }, 20);
    });
  }

  close() {
    this.closed = true;
    clearTimeout(this.continueTimer);
    clearTimeout(this.configTimer);
    this.ws?.close();
  }
}

// session.update payload: voice, prompt, server VAD for audio calls, manual turns for text calls.
export function buildSession({ voice, instructions, tools, rate = 24000, mode = 'audio', keyterms = [], transcriptionModel = '' }) {
  const format = { type: 'audio/pcm', rate };
  const transcription = {};
  if (keyterms.length) transcription.keyterms = keyterms.slice(0, 100);
  if (transcriptionModel) transcription.model = transcriptionModel;
  const session = { voice, instructions, turn_detection: mode === 'audio' ? { type: 'server_vad' } : null, audio: { input: { format }, output: { format } }, tools };
  if (Object.keys(transcription).length) session.audio.input.transcription = transcription;
  return session;
}
