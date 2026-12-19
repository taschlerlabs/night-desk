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

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const TENS = 'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';
// "twenty five minutes" -> "25 minutes", "two hours" -> "2 hours". Speech recognition writes both forms.
const withDigits = (text) => text
  .replace(new RegExp(String.raw`\b(${TENS})[\s-]+(one|two|three|four|five|six|seven|eight|nine)\b`, 'g'), (m, tens, unit) => String(NUMBER_WORDS[tens] + NUMBER_WORDS[unit]))
  .replace(new RegExp(String.raw`\b(${Object.keys(NUMBER_WORDS).join('|')})\b`, 'g'), (word) => String(NUMBER_WORDS[word]));

// A length of time in minutes: "40 minutes", "half an hour", "1 hour 30 minutes", "1.5 hours". null without one.
function durationIn(text) {
  if (/\b(three|3) quarters of an hour\b/.test(text)) return 45;
  if (/\bquarter (of an|an) hour\b/.test(text)) return 15;
  if (/\bhalf (an|a) hour\b/.test(text) && !/\bhour and (a )?half\b/.test(text)) return 30;
  const hours = /\b(\d{1,2}(?:[.,]\d)?|an?)( and a half)? hours?\b( and a half)?(?:(?: and)? (\d{1,2})\s*(?:minutes?|mins?)\b)?/.exec(text);
  if (hours) return Math.round((/^an?$/.test(hours[1]) ? 1 : Number(hours[1].replace(',', '.'))) * 60) + (hours[2] || hours[3] ? 30 : 0) + Number(hours[4] || 0);
  // "30 to 40 minutes" counts as 40: the tenant should not wait longer than told.
  const minutes = /(?<![\d.,:])(\d{1,3})\s*(?:minutes?|mins?)\b/.exec(text);
  return minutes ? Number(minutes[1]) : null;
}

const REFUSAL = /\b(can't|cannot|can not|won't|unable|not able|not available|no chance|not tonight|not today|tomorrow|next week|(?:on )?(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/;
const NOT_THE_WAY = /\bago\b|\b(job|repair|work|fix)\b.*\btakes?\b/;
const ASKS_FOR_TIME = /\bhow (?:many minutes|soon|long|fast|quickly)\b|\bwhen (?:can|could|will) you\b|\barrival time\b/i;
const NOT_A_TIME = /\b(apartment|apt|unit|number|floor|door|street|o'clock)\b|stra(?:ss|ß)e|\bat \d|\d\s*[:.]\s*\d/;
const BARE_ANSWER = /^(?:(?:yes|yeah|okay|ok|sure|well|uh|um|about|around|maybe|probably|say|in)[\s,]+)*(\d{1,3})[.!]?$/;

// The arrival minutes the plumber named in a call transcript, 5 to 240, from the plumber's last statement that gives a
// time or turns the job down. A bare number only counts as the answer to a question for the time, so "Apartment 7,
// right?" is no arrival. Anything unclear gives null: then the call counts as unconfirmed and the manager is alerted.
const PLUMBER_ROLES = new Set(['caller', 'contractor', 'user', 'human', 'callee', 'customer', 'plumber']);
export function minutesFromTranscript(lines) {
  const said = (Array.isArray(lines) ? lines : []).filter((l) => typeof l?.text === 'string');
  for (let i = said.length - 1; i >= 0; i -= 1) {
    if (!PLUMBER_ROLES.has(String(said[i].role || '').toLowerCase())) continue;
    const text = withDigits(said[i].text.toLowerCase().replace(/[\u2018\u2019]/g, "'")).trim();
    if (REFUSAL.test(text)) return null;
    // A question is no promise, unless it offers the time: "Is 40 minutes okay?"
    const statements = text.split(/(?<=[.!?])\s+/).filter((t) => !NOT_THE_WAY.test(t) && (!t.includes('?') || /\b(ok|okay|fine|all ?right|good)\b/.test(t)));
    let minutes = statements.map(durationIn).filter((m) => m !== null).at(-1) ?? null;
    if (minutes === null && answersForTime(said, i, BARE_ANSWER.test(text)) && !NOT_A_TIME.test(text)) {
      const numbers = statements.join(' ').match(/\b\d{1,3}\b/g) || [];
      if (numbers.length === 1) minutes = Number(numbers[0]);
    }
    if (minutes !== null) return minutes >= 5 && minutes <= 240 ? minutes : null;
  }
  return null;
}

// Whether the line at `index` answers a question for the arrival time. A line that is nothing but a number may also
// come a little later, as long as the agent has not asked for anything else since.
function answersForTime(said, index, bare) {
  const agent = said.slice(0, index).filter((l) => l.role === 'agent').map((l) => l.text);
  if (!agent.length) return bare;
  if (ASKS_FOR_TIME.test(agent.at(-1))) return true;
  return bare && !agent.at(-1).includes('?') && agent.some((t) => ASKS_FOR_TIME.test(t));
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

// What the transcript shows about the safety steps: the advice the agent gave, and the valves the caller closed.
// An insurer reads the result, so only a clear statement counts: an instruction from the agent ("Close the valve under
// the sink"), a report from the caller ("I closed the main valve"). A question, a negation, a plan or anything unclear
// is left out, because a missing line does less harm than a false one.
const LEAD_IN = String.raw`^(?:(?:okay|ok|yes|yeah|good|alright|right|so|and|then|first|now|next|also|please)\s+)*`;
const INSTRUCTION = String.raw`${LEAD_IN}(?:you (?:should|must|need to|have to)\s+|i need you to\s+|make sure (?:to|you)\s+|remember to\s+)?(?:please\s+)?`;
const instruction = (words) => new RegExp(INSTRUCTION + words, 'i');
const ADVICE = {
  close_local_valve: instruction(String.raw`(?:close|shut|turn off) the (?:[\w-]+ ){0,3}valve under (?:the|your) sink\b`),
  close_main_valve: instruction(String.raw`(?:close|shut|turn off) the main (?:water )?valve\b`),
  avoid_electrics: instruction(String.raw`(?:stay|keep) (?:well )?(?:away from|clear of) .*\b(?:outlets?|sockets?|electric\w*)\b`),
  take_photos: instruction(String.raw`take (?:a |some |a few |a couple of )?(?:photos?|pictures?)\b`),
  leave_building: instruction(String.raw`leave the (?:apartment|building)\b`),
  call_112: instruction(String.raw`(?:call|dial) (?:the emergency number )?(?:112|one one two)\b`),
  ventilate_no_flames: instruction(String.raw`open (?:the|all the|your) windows?\b`),
  stay_outside: instruction(String.raw`(?:wait|stay) outside\b`),
};
const MAIN_VALVE_PLACE = /^the main (?:water )?valve is (?:here|in|at|behind)\b/i;
const IF_WATER = /\bif (?:the )?water\b/i;
const I_CLOSED = new RegExp(String.raw`${LEAD_IN}(?:i|we)(?:'ve| have)?(?: just| now| already)? (?:closed|shut|turned off) (?:the|that|this) (?:[\w-]+ ){0,3}valve\b`, 'i');
const IS_CLOSED = new RegExp(String.raw`${LEAD_IN}the (?:[\w-]+ ){0,3}valve(?: under the sink| in the basement)? is (?:now |already )?(?:closed|shut)(?: now| already)?$`, 'i');
const OPENED = /\b(?:re-?)?open(?:ed)?\b/i;
const UNCLEAR = /\b(?:not|never|no|nobody|cannot|almost|nearly|half\w*|part\w*|wrong|try|tried|trying|think|maybe|if|when|until|later|yesterday)\b|n't\b/i;

// Sentences without a question mark, each with its clauses.
function statements(lines, role) {
  return lines
    .filter((l) => l.role === role)
    .flatMap((l) => String(l.text || '').replace(/[\u2018\u2019]/g, "'").split(/(?<=[.!?])\s+/))
    .filter((sentence) => !sentence.includes('?'))
    .map((sentence) => ({ sentence, clauses: sentence.split(/[,;:.!]+|\s+but\s+|\s+and\s+(?=(?:then |i |we |close|shut|turn|stay|keep|take|leave|call|dial|open|wait))/i).map((c) => c.trim()).filter(Boolean) }));
}

export function recordedSafety(codes, lines) {
  const advised = new Set();
  for (const { sentence, clauses } of statements(lines, 'agent')) {
    // "If the water keeps coming, close the main valve" is advice with a condition. Any other condition is unclear.
    const ifWater = IF_WATER.test(sentence);
    const conditional = /\bif\b(?! you can)/i.test(sentence);
    for (const clause of clauses) {
      if (ADVICE.close_main_valve.test(clause) || (ifWater && MAIN_VALVE_PLACE.test(clause))) {
        if (ifWater) advised.add('close_main_valve_if_needed');
        else if (!conditional) advised.add('close_main_valve');
      }
      if (conditional) continue;
      for (const [code, pattern] of Object.entries(ADVICE)) if (code !== 'close_main_valve' && pattern.test(clause)) advised.add(code);
    }
  }
  let closedLocal = false;
  let closedMain = false;
  for (const { clauses } of statements(lines, 'caller')) {
    for (const clause of clauses) {
      if (OPENED.test(clause)) closedLocal = closedMain = false;
      else if ((I_CLOSED.test(clause) || IS_CLOSED.test(clause)) && !UNCLEAR.test(clause)) {
        if (/\b(?:main|basement|red wheel)\b/i.test(clause)) closedMain = true;
        else closedLocal = true;
      }
    }
  }
  const planned = (codes || []).flatMap((code) => (code === 'close_main_valve' ? ['close_main_valve', 'close_main_valve_if_needed'] : [code]));
  return { advised: planned.filter((code) => advised.has(code)), closedLocal, closedMain };
}
