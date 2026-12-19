// Reads facts out of what was said on a call: the summary for the case card, the plumber's arrival minutes, what the
// agent saw on camera and which safety steps were really given. Plain patterns, so every result can be tested.
import { withDigits } from './numbers.js';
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

// Every length of time in a text, in minutes: "40 minutes", "half an hour", "1 hour 30 minutes", "1.5 hours".
// "30 to 40 minutes" counts as 40: the tenant should not wait longer than told.
const DURATION = /\b(?:three|3) quarters of an hour\b|\bquarter (?:of an|an) hour\b|\bhalf (?:an|a) hour\b|\b(\d{1,2}(?:[.,]\d)?|an?)( and a half)? hours?\b( and a half)?(?:(?: and)? (\d{1,2})\s*(?:minutes?|mins?)\b)?|(?<![\d.,:])(\d{1,3})\s*(?:minutes?|mins?)\b/g;
function durationsIn(text) {
  return [...text.matchAll(DURATION)].map(([whole, hours, half, halfAfter, extra, minutes]) => {
    if (minutes) return Number(minutes);
    if (hours) return Math.round((/^an?$/.test(hours) ? 1 : Number(hours.replace(',', '.'))) * 60) + (half || halfAfter ? 30 : 0) + Number(extra || 0);
    return whole.startsWith('half') ? 30 : whole.startsWith('quarter') ? 15 : 45;
  });
}

// A refusal is about coming. "I can't park in front of the house" and "I can't make it any faster" are none.
const COMING = String.raw`(?:come|coming|make it|be there|get there|get to you|do it|do this|do that|help|take (?:it|the job|this)|drive|go there)`;
const REFUSAL = new RegExp([
  String.raw`\b(?:can't|cannot|can not|won't|will not|couldn't|(?:not|un)able to|no longer)\b(?:(?:\s+\w+){0,3}?\s+${COMING}|\s+(?:right now|tonight|today|any ?more))\b(?! (?:any |much )?(?:faster|sooner|earlier|quicker|before))`,
  String.raw`\bnot (?:going to|gonna)\b(?:\s+\w+){0,2}?\s+${COMING}\b(?! (?:any |much )?(?:faster|sooner|earlier|quicker|before))`,
  String.raw`\bi(?:'m| am) (?:out|not (?:coming|available|working|on duty))\b|\bnot coming\b|^(?:not available|unavailable|no chance|not tonight|not today)\b`,
  String.raw`^(?:(?:no|oh|sorry|actually|unfortunately|then|but)\s+)*(?:i|we) (?:really |just )?(?:can't|cannot|won't)(?: (?:sorry|after all|then|actually))*$`,
  String.raw`\b(?:have to|must|need to|got to) cancel\b|\bforget it\b|\b(?:don't|do not) have (?:the |any )?time\b|\bno time (?:tonight|today)\b`,
  String.raw`\b(?:car|van|truck) (?:broke|has broken|is broken|won't start)\b|\b(?:find|call|ask|try|get|need) (?:someone|somebody|another) (?:else|plumber|firm|company)\b`,
].join('|'));
// "I can come tomorrow" is a no for tonight. "I have another job tomorrow" says nothing.
const LATER = String.raw`(?:tomorrow|next week|(?:on )?(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b`;
const ANOTHER_DAY = new RegExp(String.raw`^(?:(?:yes|no|maybe|only|not before|actually|sorry)[\s,]+)*${LATER}|\b(?:come|coming|be there|make it|do it|earliest|not before|better)\b.{0,20}\b${LATER}`);
const ARRIVES = /\b(?:be there|be with you|be at|arrive|get there|at the door|at your)\b/;
// After "I can't" in the same breath, only a clause like this names a new time. Any other time there is unclear.
const OFFER = new RegExp(String.raw`${ARRIVES.source}|\b(?:come|make it|works?|possible)\b`);
// "I'll call you in 30 minutes" is no arrival.
const CALLBACK = /\b(?:call|ring|phone|text|message|let you know|get back to you)\b/;
const OPEN_END = /\bhours? or (?:\d|more|longer)\b/;
const NOT_THE_WAY = /\bago\b|\b(?:job|repair|work|fix)\b.*\btakes?\b/;
// Minutes until the plumber leaves, finishes or has driven are not the minutes until the arrival.
const ONE_LEG = /\b(?:leave|leaving|head out|set off|get going|start|drive|driving|finish\w*|done here|wrap up)\b/;
const ASKS_FOR_TIME = /\bhow (?:many minutes|soon|long|fast|quickly)\b|\bwhen (?:can|could|will) you\b|\barrival time\b/i;
const NOT_A_TIME = /\b(apartment|apt|unit|number|floor|door|street|o'clock)\b|stra(?:ss|ß)e|\bat \d|\d\s*[:.]\s*\d/;
const BARE_ANSWER = /^(?:(?:yes|yeah|okay|ok|sure|well|uh|um|about|around|maybe|probably|say|in)[\s,]+)*(\d{1,3})[.!]?$/;
const BARE_OFFER = /\b(\d{1,3}) (?:works|is (?:fine|okay|ok|possible)|would work)\b/;
const PLUMBER_ROLES = new Set(['caller', 'contractor', 'user', 'human', 'callee', 'customer', 'plumber']);

// What the plumber said about coming, from the last statement that says anything about it: { minutes } for a clear time
// of 5 to 240 minutes, { refused: true } or { unclear: true }, each with the index of the line. not is a time the plumber
// ruled out without naming another. null when nothing was said. Each clause counts for itself: "I can't make it in 20 minutes, but 40 works" is 40, and a refusal at the end wins.
export function arrivalFrom(lines) {
  const said = Array.isArray(lines) ? lines : [];
  for (let index = said.length - 1; index >= 0; index -= 1) {
    if (!PLUMBER_ROLES.has(String(said[index]?.role || '').toLowerCase()) || typeof said[index].text !== 'string') continue;
    const answer = answerIn(plainText(said[index].text), (bare) => answersForTime(said, index, bare));
    if (answer) return { ...answer, index };
  }
  return null;
}
export const minutesFromTranscript = (lines) => arrivalFrom(lines)?.minutes ?? null;

const plainText = (text) => withDigits(String(text).toLowerCase().replace(/[\u2018\u2019]/g, "'")).trim();

function answerIn(text, asked) {
  // A question is no promise, unless it offers the time: "Is 40 minutes okay?"
  const statements = text.split(/(?<=[.!?])\s+/).filter((t) => !NOT_THE_WAY.test(t) && (!t.includes('?') || /\b(ok|okay|fine|all ?right|good)\b/.test(t)));
  const clauses = statements.flatMap((t) => t.split(/[;.!?]+(?=\s|$)|,\s+|\s+(?=but\b)/)).map((t) => t.trim()).filter(Boolean);
  let refused = false;
  let not = null;
  let times = [];
  for (const clause of clauses) {
    const named = durationsIn(clause);
    const bare = BARE_OFFER.exec(clause)?.[1];
    if (!named.length && bare) named.push(Number(bare));
    const hasTime = named.length > 0;
    if (REFUSAL.test(clause) || ANOTHER_DAY.test(clause)) {
      // "I can't make it in 20 minutes" rules out that time only. Without a time, it takes back all of them.
      if (hasTime) not = named[0];
      else {
        refused = true;
        times = [];
      }
    } else if (hasTime && (ARRIVES.test(clause) || !CALLBACK.test(clause))) {
      const clear = (!refused || OFFER.test(clause)) && (!ONE_LEG.test(clause) || ARRIVES.test(clause)) && !OPEN_END.test(clause);
      // "I can't come tonight, I'm 90 minutes away" stays a refusal.
      if (refused && !clear && !clause.startsWith('but')) continue;
      refused = false;
      times.push(...(clear ? named : [NaN]));
    }
  }
  if (refused) return { refused: true };
  if (times.length) {
    const clear = new Set(times).size === 1 && times[0] >= 5 && times[0] <= 240;
    return clear ? { minutes: times[0] } : { unclear: true };
  }
  if (not !== null) return { unclear: true, not };
  if (durationsIn(text).length) return null;
  // A bare number only counts as the answer to a question for the time, so "Apartment 7, right?" is no arrival.
  if (NOT_A_TIME.test(text) || !asked(BARE_ANSWER.test(text))) return null;
  const numbers = statements.join(' ').match(/\b\d{1,3}\b/g) || [];
  if (!numbers.length) return null;
  return numbers.length === 1 && numbers[0] >= 5 && numbers[0] <= 240 ? { minutes: Number(numbers[0]) } : { unclear: true };
}

// The plumber took back the arrival time: a refusal in or after the first line, by either side, that names this time. A
// time that was named only after the refusal is a new agreement.
export function takesBack(lines, minutes) {
  const last = arrivalFrom(lines);
  if (last?.not === minutes) return true;
  if (!last?.refused) return false;
  const names = (line, i) => line?.role !== 'system' && typeof line?.text === 'string'
    && (durationsIn(plainText(line.text)).includes(minutes) || new RegExp(`^\\W*${minutes}\\b`).test(plainText(line.text)) || (({ index, minutes: m }) => index === i && m === minutes)(arrivalFrom(lines.slice(0, i + 1)) || {}));
  const named = lines.findIndex(names);
  return named >= 0 && named <= last.index;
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
  call_ambulance: instruction(String.raw`(?:call|dial) (?:144|one four four|an ambulance)\b`),
  power_off: instruction(String.raw`switch off the power\b`),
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
