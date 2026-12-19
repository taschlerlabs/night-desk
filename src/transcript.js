// Reads facts out of what was said on a call: the summary for the case card, the plumber's arrival minutes, what the
// agent saw on camera and which safety steps were really given. Plain patterns, so every result can be tested.
import { demoNow } from './rules.js';

// Accepts a plain string or a list of turns in the usual shapes ({ role, text }, { speaker, content }, ...).
export function readTranscript(value) {
  const at = demoNow().toISOString();
  if (typeof value === 'string') return value.trim() ? [{ role: 'caller', text: value.trim(), at }] : [];
  if (!Array.isArray(value)) return [];
  return value
    .map((turn) => {
      if (typeof turn === 'string') return { role: 'caller', text: turn, at };
      const who = String(turn?.role || turn?.speaker || turn?.from || '').toLowerCase();
      const text = turn?.text || turn?.content || turn?.message || turn?.transcript;
      if (typeof text !== 'string' || !text.trim()) return null;
      const role = /agent|assistant|bot|ai/.test(who) ? 'agent' : /system|tool/.test(who) ? 'system' : 'caller';
      return { role, text: text.trim(), at };
    })
    .filter(Boolean);
}

// Periods inside these stay put, so "Mr. Taschler, Apt. 7" is not cut into two sentences.
const ABBREV = /\b(Mr|Mrs|Ms|Dr|Apt|St|No)\./g;

// One or two clean sentences from what the caller reported, without the trailing period, for the case card.
// Empty when the report has no words, so the caller keeps the rules sentence instead of a blank card.
export function summaryOf(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const marked = flat.replace(ABBREV, (m) => m.replaceAll('.', '\u0000'));
  const parts = marked.match(/[^.!?]+[.!?]*/g);
  let out = (parts || [marked]).slice(0, 2).join(' ').replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  out = out.replace(/\u0000/g, '.');
  if (out.length > 220) out = `${out.slice(0, 220).replace(/\s+\S*$/, '').replace(/[.\s]+$/, '')}…`;
  if (!out || !/[0-9A-Za-z]/.test(out)) return '';
  return out.charAt(0).toUpperCase() + out.slice(1);
}

const UNITS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
// "twenty five minutes" -> "25 minutes". Only a spelled number right before "minutes" changes.
function spelledMinutes(text) {
  const unit = Object.keys(UNITS).join('|');
  const word = `(?:(${Object.keys(TENS).join('|')})(?:[\\s-]+(${unit}))?|(${Object.keys(TEENS).join('|')})|(${unit}))`;
  return String(text).replace(new RegExp(`\\b${word}(?=\\s*(?:minutes?|mins?|min\\b))`, 'g'), (m, tens, tensUnit, teen, single) => {
    if (tens) return String(TENS[tens] + (tensUnit ? UNITS[tensUnit] : 0));
    return String(teen ? TEENS[teen] : UNITS[single]);
  });
}

// The arrival minutes the plumber named in a call transcript: the plumber's (never the agent's) last statement with
// a number of minutes from 5 to 240. "40 minutes", "in 40 min", "half an hour" (30), "an hour" (60), a bare "45".
// Without a clear number, null.
const PLUMBER_ROLES = new Set(['caller', 'contractor', 'user', 'human', 'callee', 'customer', 'plumber']);
export function minutesFromTranscript(lines) {
  const said = (Array.isArray(lines) ? lines : []).filter((l) => PLUMBER_ROLES.has(String(l?.role || '').toLowerCase()) && typeof l.text === 'string');
  for (const line of [...said].reverse()) {
    const text = line.text.toLowerCase();
    let minutes = null;
    // Speech recognition writes "twenty minutes" as words: those count too, only right before "minutes".
    const counted = /(\d{1,3})\s*(?:minutes?|mins?|min\b)/.exec(spelledMinutes(text));
    if (counted) minutes = Number(counted[1]);
    else if (/\b(an hour and a half|one and a half hours?|hour and a half)\b/.test(text)) minutes = 90;
    else if (/\bhalf an hour\b/.test(text)) minutes = 30;
    else if (/\b(quarter of an hour|a quarter hour)\b/.test(text)) minutes = 15;
    else if (/\b(an|one) hour\b/.test(text)) minutes = 60;
    else {
      const numbers = text.match(/\b\d{1,3}\b/g) || [];
      if (numbers.length === 1 && !/\d\s*[:.]\s*\d/.test(text)) minutes = Number(numbers[0]);
    }
    if (minutes !== null && minutes >= 5 && minutes <= 240) return minutes;
  }
  return null;
}

// What the agent says when the picture shows the problem: only a sentence that starts with "Yes, I can see",
// "I can see" or "I see" counts, and only that sentence is shown. "Turn on your camera so I can see" never counts.
const SEES = /^(?:yes,?\s+)?i (?:can )?see\b(?!,)/i;
export function seenSentence(text) {
  for (const sentence of String(text || '').split(/(?<=[.!?…])\s+/)) {
    const clean = sentence.trim();
    if (SEES.test(clean)) return clean;
  }
  return null;
}

// What the transcript shows about the safety steps: the advice the agent gave in its own words, and the valves the
// caller said were closed. A planned step, a question or a failed attempt never counts as done.
const ADVICE = {
  close_local_valve: /\b(close|shut|turn)\b.*\b(shut-?off valve|(valve|tap) under)/i,
  close_main_valve: /\bmain (water )?valve\b/i,
  avoid_electrics: /\b(outlets?|sockets?|electrical)\b/i,
  take_photos: /\b(photos?|pictures?)\b/i,
  leave_building: /\bleave the (apartment|building)\b/i,
  call_112: /\b(112|one one two)\b/i,
  ventilate_no_flames: /\bwindows?\b/i,
  stay_outside: /\b(wait|stay) outside\b/i,
};
const CLOSED = /\b(closed|shut|turned off)\b/i;
const NOT_CLOSED = /\b(not|never|cannot|if|should|shall|tried|trying|almost)\b|n't\b|\?/i;
export function recordedSafety(codes, lines) {
  const spoken = (role) => lines.filter((l) => l.role === role).flatMap((l) => String(l.text || '').split(/(?<=[.!?])\s+/));
  const agent = spoken('agent');
  const closed = spoken('caller').filter((t) => CLOSED.test(t) && /\bvalve\b/i.test(t) && !NOT_CLOSED.test(t));
  const isMain = (t) => /\b(main|basement|red wheel)\b/i.test(t);
  return {
    advised: (codes || []).filter((code) => ADVICE[code] && agent.some((t) => ADVICE[code].test(t))),
    closedLocal: closed.some((t) => !isMain(t)),
    closedMain: closed.some(isMain),
  };
}
