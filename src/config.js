// Every setting, read from the environment once, with the defaults in .env.example.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tidyPhone } from './privacy.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const num = (value, fallback) => (value === undefined || value === '' ? fallback : Number(value));
// A blank or unreadable dial limit keeps the default. It must not turn the cap off.
const dialNum = (value, fallback) => {
  const n = num(value, fallback);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
// A blank, zero or unreadable viewer cap keeps the default. It must not turn the live board off.
const streamCap = (value, fallback) => {
  const n = Math.floor(num(value, fallback));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
};

// Every setting in one place. Tests pass overrides and an empty env instead of touching process.env.
export function loadConfig(overrides = {}, env = process.env) {
  const apiKey = env.XAI_API_KEY || '';
  const mockFlag = env.NIGHTDESK_MOCK;
  // Without an xAI key nothing calls the API: the voice legs run against the local stand-in.
  const mock = mockFlag === '1' ? true : mockFlag === '0' ? false : !apiKey;

  return {
    // How the calls run: xai (live with a key), mazed (no xAI key, Mazed carries the calls), scripted (NIGHTDESK_MOCK=1).
    runMode: !mock ? 'xai' : mockFlag === '1' ? 'scripted' : 'mazed',
    port: num(env.PORT, 3000),
    host: env.HOST || '127.0.0.1',
    mock,
    apiKey,
    accessKey: env.NIGHTDESK_KEY || '',
    baseUrl: (env.XAI_BASE_URL || 'https://api.x.ai/v1').replace(/\/$/, ''),
    realtimeUrl: env.XAI_REALTIME_URL || 'wss://api.x.ai/v1/realtime',
    voiceModel: env.XAI_VOICE_MODEL || 'grok-voice-latest',
    voice: env.XAI_VOICE || 'eve',
    textModel: env.XAI_TEXT_MODEL || 'grok-4.7',
    textApi: env.XAI_TEXT_API || 'responses',
    classifyTimeoutMs: num(env.NIGHTDESK_CLASSIFY_TIMEOUT_MS, 5000),
    // wait: Grok decides before the agent goes on. background: the building rules answer at once, Grok reviews.
    classifyMode: env.NIGHTDESK_CLASSIFY === 'background' ? 'background' : 'wait',
    inputTranscriptionModel: env.XAI_INPUT_TRANSCRIPTION || '',
    // The story's time: 02:40 in the night to Friday, the office opens at 08:00. Empty means real time.
    clock: env.NIGHTDESK_CLOCK ?? '2026-12-18T02:40:00+01:00',
    mockSpeed: num(env.NIGHTDESK_MOCK_SPEED, 1),
    // The plumber leg is answered on the phone page, or by the scripted plumber after this delay.
    autoAnswerMs: num(env.NIGHTDESK_AUTO_ANSWER_MS, mock ? 4000 : 0),
    ringTimeoutMs: num(env.NIGHTDESK_RING_TIMEOUT_MS, 60000),
    // script: our page and the scripted plumber. mazed: a Mazed agent phones the plumber and reports over /mcp/plumber.
    // NIGHTDESK_MOCK=1 always means script: a scripted server never places a real call.
    plumberLeg: env.NIGHTDESK_PLUMBER === 'mazed' && mockFlag !== '1' ? 'mazed' : 'script',
    // The live model that takes the tenant's video call in Mazed, as the board names it.
    tenantModel: env.NIGHTDESK_TENANT_MODEL || 'Percept 1',
    // The voice model of the Mazed agent that phones the plumber, as the board names it.
    plumberModel: env.NIGHTDESK_PLUMBER_MODEL || 'Grok Voice 3.0',
    // The Mazed room the tenant's video call runs in. With a room set, the waiting board links to it.
    mazedRoom: env.NIGHTDESK_MAZED_ROOM || '',
    // The reasoning model behind the Mazed agent, which classifies the case on the call.
    reasoningModel: env.NIGHTDESK_REASONING_MODEL || 'Grok 4.5',
    // A Mazed call with no tool call and no event for this long is ended, as if the caller hung up. Never before a case is open.
    mazedIdleEndMs: num(env.NIGHTDESK_MAZED_IDLE_END_MS, 180000),
    // A Mazed tenant call that never got a case ends after this long without tools, so no stray call stays live.
    mazedEmptyIdleEndMs: num(env.NIGHTDESK_MAZED_EMPTY_IDLE_END_MS, 600000),
    // A Mazed plumber call with no tool use for this long is over, Mazed sends no end for it.
    mazedPlumberIdleEndMs: num(env.NIGHTDESK_MAZED_PLUMBER_IDLE_END_MS, 75000),
    // After a dial, GET {MAZED_API_URL}/calls/{id} this often, for at most this long, until Mazed reports the call over.
    // At most 5 s, so the arrival read from the ended call's transcript lands within 10 s of the hang-up.
    mazedPollMs: Math.min(num(env.NIGHTDESK_MAZED_POLL_MS, 2000) || 2000, 5000),
    mazedPollMaxMs: num(env.NIGHTDESK_MAZED_POLL_MAX_MS, 15 * 60000),
    // A new MCP session that starts with create_case after this long of quiet on the caller ID's call is a new caller.
    mazedNewCallerAfterMs: num(env.NIGHTDESK_MAZED_NEW_CALLER_AFTER_MS, 60000),
    // Mazed's REST API, used to place the plumber call when plumberLeg is mazed and a key is set.
    mazedApiUrl: (env.MAZED_API_URL || 'https://api.mazed.ai/v1').replace(/\/$/, ''),
    mazedAuthKey: mockFlag === '1' ? '' : env.MAZED_AUTH_KEY || '',
    mazedPlumberProject: env.MAZED_PLUMBER_PROJECT || '',
    mazedPlumberAgent: env.MAZED_PLUMBER_AGENT || '',
    // The Mazed agent that takes the tenant's video call: a webhook without our key is checked against it.
    mazedTenantAgent: env.MAZED_TENANT_AGENT || '',
    // With MAZED_AUTH_KEY and the tenant agent set, the tenant agent's active sessions and their transcripts are read this often.
    mazedSessionPollMs: num(env.NIGHTDESK_MAZED_SESSION_POLL_MS, 2000),
    // Real calls are rationed: at most one dial per gap and this many per server lifetime.
    mazedDialMinGapMs: dialNum(env.NIGHTDESK_DIAL_MIN_GAP_MS, 180000),
    mazedDialMax: dialNum(env.NIGHTDESK_DIAL_MAX, 6),
    // A Mazed tenant call's plumber dial waits this long (at most 30 s), or until the agent reports what it sees.
    plumberDialDelayMs: Math.min(dialNum(env.NIGHTDESK_PLUMBER_DIAL_DELAY_MS, 0), 30000),
    // Safety net: planned steps the agent did not trigger run this long after the case opened.
    autopilotMs: num(env.NIGHTDESK_AUTOPILOT_MS, mock ? 0 : 30000),
    maxCallSeconds: num(env.NIGHTDESK_MAX_CALL_SECONDS, 300),
    dataPath: env.NIGHTDESK_DATA || path.join(ROOT, 'demo-data.json'),
    snapshotPath: env.NIGHTDESK_SNAPSHOT ?? path.join(ROOT, 'data', 'snapshot.json'),
    liveTenantPhone: tidyPhone(env.LIVE_TENANT_PHONE) || '+43 660 0000007',
    livePlumberPhone: tidyPhone(env.LIVE_PLUMBER_PHONE) || '+43 660 0000201',
    // Mazed: caller ID for video room calls (empty: none, the agent asks; unset: LIVE_TENANT_PHONE),
    // the raw webhook log, and when an MCP session counts as a new call.
    mazedCallerPhone: env.NIGHTDESK_MAZED_CALLER === undefined ? undefined : tidyPhone(env.NIGHTDESK_MAZED_CALLER),
    mazedLogPath: env.NIGHTDESK_MAZED_LOG ?? path.join(ROOT, 'data', 'mazed-webhooks.jsonl'),
    mcpIdleMs: num(env.NIGHTDESK_MCP_IDLE_MS, 10 * 60000),
    mcpAdoptMs: num(env.NIGHTDESK_MCP_ADOPT_MS, 90000),
    // Live board viewers at once (server-sent event streams). More get 503.
    maxStreamClients: streamCap(env.NIGHTDESK_MAX_STREAMS, 200),
    // One console line per MCP request: time, path, method or tool, status and server time. 0 turns it off.
    mcpLog: env.NIGHTDESK_MCP_LOG !== '0',
    ...overrides,
  };
}
