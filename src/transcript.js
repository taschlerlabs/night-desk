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
const NO_FASTER = String.raw`(?! (?:any |much )?(?:faster|sooner|earlier|quicker|before))`;
const REFUSAL = new RegExp([
  String.raw`\b(?:can't|cannot|can not|won't|will not|couldn't|(?:not|un)able to|no longer)\b(?:(?:\s+(?!need|want)\w+){0,3}?\s+${COMING}|\s+(?:tonight|today|any ?more))\b${NO_FASTER}`,
  String.raw`\bnot (?:going to|gonna)\b(?:\s+(?!need|want)\w+){0,4}?\s+${COMING}\b${NO_FASTER}`,
  String.raw`\bi(?:'m| am) (?:out|not (?:coming|available|working|on duty))\b|\bnot coming\b|^(?:not available|unavailable|no chance|not tonight|not today)\b`,
  String.raw`\b(?:have to|must|need to|got to) cancel\b|\bforget it\b|\b(?:don't|do not) have (?:the |any )?time\b|\bno time (?:tonight|today)\b`,
  String.raw`\b(?:car|van|truck) (?:broke|has broken|is broken|won't start)\b|\b(?:find|call|ask|try|get|need) (?:someone|somebody|another) (?:else|plumber|firm|company)\b`,
].join('|'));
// "I can't." alone answers the question before it. "I can't right now" leaves open when, as long as no time was named.
const BARE_NO = /\b(?:i|we) (?:really |just )?(?:can't|cannot|won't)(?: (?:sorry|after all|then|actually))*$/;
const CHANGED_MIND = /\b(?:after all|actually|(?:oh|no|but) wait)\b/;
const NOT_NOW = /\b(?:right now|just now|at the moment|immediately|just yet|yet)\b/;
// "I can come tomorrow" is a no for tonight. "I have another job tomorrow" says nothing.
const LATER = String.raw`(?:tomorrow|next week|(?:on )?(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b`;
const ANOTHER_DAY = new RegExp(String.raw`^(?:(?:yes|no|maybe|only|not before|actually|sorry)[\s,]+)*${LATER}|\b(?:come|coming|be there|make it|do it|earliest|not before|better)\b.{0,20}\b${LATER}`);
const NOT_THE_WAY = /\bago\b|\b(?:job|repair|work|fix)\b.*\btakes?\b/;

// When a clause with a time in it is no clear arrival time.
const ARRIVES = /\b(?:be there|i'm there|be with you|be at|arrive|get there|at the door|at your|(?:come|coming)(?: over| by)? (?:in|within)|see (?:you|him|her|them) in)\b/;
const NEGATED = /n't\b|\b(?:cannot|not|never|no way|unable|impossible|no longer)\b/;
const RULED_OUT = /\b(?:can't|cannot|won't|not able to|not going to(?: be able to)?|no way (?:i|we) can) (?:do|make|manage|be there|get there|come)\b(?: it| there)?(?: in)?(?: the| those)? \d|\d+ (?:minutes?|mins?|hours?) (?:won't|doesn't|don't|isn't|aren't|is not|are not|is no longer|no longer)\b/;
// Minutes until the plumber leaves, finishes or has driven are not the minutes until the arrival.
const ONE_LEG = /\b(?:leave|leaving|head out|set off|get going|start|drive|driving|finish\w*|done here|wrap up)\b/;
const OPEN_END = /\bhours? or (?:\d|more|longer)\b|^(?:or|maybe|perhaps|could be|even) (?:\d+|more|longer)$/;
// "I'll call you in 30 minutes" and "I'll know in 10" are no arrival. "I'll call you when I'm close" changes nothing.
const CALLBACK = /\b(?:call|ring|text|phone|message) (?:you|him|her|them|back)\b|\btell you\b|\bget back to\b|\blet you know\b/;
const NOT_YET_SURE = /\b(?:know|check|ask)\b/;
const COURTESY = /\b(?:when|once|before|if)\b/;
// After "I can't come" in the same breath, only a clause like this names a new time.
const OFFER = new RegExp(String.raw`${ARRIVES.source}|\b(?:i can|i could|we can|make it|works?|possible)\b`);

const ASKS_FOR_TIME = /\bhow (?:many minutes|soon|long|fast|quickly)\b|\bwhen (?:can|could|will) you\b|\barrival time\b/i;
const NOT_A_TIME = /\b(apartment|apt|unit|number|floor|door|street|o'clock)\b|stra(?:ss|ß)e|\bat \d|\d\s*[:.]\s*\d/;
const BARE_ANSWER = /^(?:(?:yes|yeah|okay|ok|sure|well|uh|um|about|around|maybe|probably|say|in)[\s,]+)*(\d{1,3})[.!]?$/;
const BARE_OFFER = /\b(\d{1,3}) (?:works|is (?:fine|okay|ok|possible)|would work)\b/;
const PLUMBER_ROLES = new Set(['caller', 'contractor', 'user', 'human', 'callee', 'customer', 'plumber']);

// What the plumber said about coming, from the last statement that says anything about it: { minutes } for a clear time
// of 5 to 240 minutes, { refused: true } or { unclear: true }, each with the index of the line. not is a time the plumber
// ruled out without naming another. null when nothing was said. Each clause counts for itself: "I can't make it in 20
// minutes, but 40 works" is 40, and a refusal at the end wins. Whatever isn't clearly an arrival time is unclear.
export function arrivalFrom(lines) {
  const said = Array.isArray(lines) ? lines : [];
  for (let index = said.length - 1; index >= 0; index -= 1) {
    if (!isPlumber(said[index])) continue;
    const answer = answerIn(plainText(said[index].text), said, index);
    if (answer) return { ...answer, index };
  }
  return null;
}
export const minutesFromTranscript = (lines) => arrivalFrom(lines)?.minutes ?? null;

const isPlumber = (line) => PLUMBER_ROLES.has(String(line?.role || '').toLowerCase()) && typeof line.text === 'string';
const plainText = (text) => withDigits(String(text).toLowerCase().replace(/[\u2018\u2019]/g, "'")).replace(/\b(?:no|not a) problem\b/g, 'okay').trim();

function answerIn(text, said, index) {
  // A question is no promise, unless it offers the time: "Is 40 minutes okay?"
  const statements = text.split(/(?<=[.!?])\s+/).filter((t) => !NOT_THE_WAY.test(t) && (!t.includes('?') || /\b(ok|okay|fine|all ?right|good)\b/.test(t)));
  const clauses = statements.flatMap((t) => t.split(/[;.!?]+(?=\s|$)|,\s+|\s+(?=but\b)|\s+and (?=i'll (?:call|text|ring|phone)\b)/)).map((t) => t.trim()).filter(Boolean);
  const callsBack = clauses.some((c) => CALLBACK.test(c) && !COURTESY.test(c) && !ARRIVES.test(c));
  const arriving = (clause) => ARRIVES.test(clause) && !/\b(?:if|whether)\b/.test(clause);
  const changed = CHANGED_MIND.test(text) || said.slice(0, index).some((l) => isPlumber(l) && (durationsIn(plainText(l.text)).length || BARE_ANSWER.test(plainText(l.text))));
  let refused = false;
  let unclear = false;
  let not = null;
  let times = [];
  for (const clause of clauses) {
    const named = durationsIn(clause);
    const bare = BARE_OFFER.exec(clause)?.[1];
    if (!named.length && bare) named.push(Number(bare));
    if (!named.length) {
      if (OPEN_END.test(clause) && times.length) unclear = true;
      const no = REFUSAL.test(clause) || ANOTHER_DAY.test(clause) || (BARE_NO.test(clause) && (CHANGED_MIND.test(text) || answersAboutComing(said, index)));
      if (no && (changed || !NOT_NOW.test(clause))) {
        refused = true;
        unclear = false;
        times = [];
      }
      continue;
    }
    const arrives = arriving(clause);
    if (NEGATED.test(clause)) {
      if (RULED_OUT.test(clause)) [not] = named;
      else unclear = true;
    } else if ((CALLBACK.test(clause) || NOT_YET_SURE.test(clause)) && !arrives) continue;
    else if (refused && !OFFER.test(clause)) continue;
    else {
      refused = false;
      if (OPEN_END.test(clause) || (ONE_LEG.test(clause) && !arrives) || (callsBack && !arrives)) unclear = true;
      times.push(...named);
    }
  }
  if (refused) return { refused: true };
  if (times.length) {
    const clear = !unclear && new Set(times).size === 1 && times[0] >= 5 && times[0] <= 240;
    return clear ? { minutes: times[0] } : { unclear: true };
  }
  if (not !== null) return { unclear: true, not };
  if (unclear) return { unclear: true };
  if (durationsIn(text).length) return null;
  // A bare number only counts as the answer to a question for the time, so "Apartment 7, right?" is no arrival.
  if (NOT_A_TIME.test(text) || !answersForTime(said, index, BARE_ANSWER.test(text))) return null;
  const numbers = statements.join(' ').match(/\b\d{1,3}\b/g) || [];
  if (!numbers.length) return null;
  return numbers.length === 1 && numbers[0] >= 5 && numbers[0] <= 240 ? { minutes: Number(numbers[0]) } : { unclear: true };
}

// "I can't" after "Can you see the house number?" is about the number, not about coming.
function answersAboutComing(said, index) {
  const asked = said.slice(0, index).findLast((l) => l?.role === 'agent')?.text || '';
  return !asked.includes('?') || /\b(?:come|coming|go there|be there|make it|get there|minutes|tonight|still|how soon)\b/i.test(asked);
}

// The plumber took back the arrival time: a refusal in or after the first line, by either side, that names this time. It
// stands unless the agent then asks for this time again and the plumber agrees.
const AGREES = /^(?:yes|yeah|okay|ok|sure|fine|all ?right|that works|deal|good)\b/;
export function takesBack(lines, minutes) {
  const last = arrivalFrom(lines);
  if (!last?.refused && last?.not !== minutes) return false;
  const names = (line) => line?.role !== 'system' && typeof line?.text === 'string' && (durationsIn(plainText(line.text)).includes(minutes) || BARE_ANSWER.exec(plainText(line.text))?.[1] === String(minutes));
  const named = lines.findIndex(names);
  if (named < 0 || named > last.index) return false;
  return !lines.some((line, i) => {
    if (i <= last.index || line.role !== 'agent' || !names(line) || NEGATED.test(plainText(line.text))) return false;
    const reply = plainText(lines.slice(i + 1).find(isPlumber)?.text || '');
    return AGREES.test(reply) && !NEGATED.test(reply) && !/\bsorry\b/.test(reply);
  });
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
