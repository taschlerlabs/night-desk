// Company rules that never depend on a model: the demo clock, office hours, emergencies, safety steps, the plan.
import { withDigits } from './numbers.js';

// Wall-clock parts in Vienna for any instant.
export function viennaParts(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Vienna',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return { ...parts, hour: Number(parts.hour) % 24, minute: Number(parts.minute) };
}

export const clockTime = (date) => {
  const p = viennaParts(date);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
};

// Demo clock. With config.clock set, the app's time starts there at server start and at every reset, then ticks.
// The board, the timeline, the drafts, the agent and the office-hours rule all show the story's night instead
// of the real time. Durations still use Date.now().
let clockOffset = 0;
let clockStarted = false;
export function startDemoClock(config) {
  clockOffset = config && config.clock ? new Date(config.clock).getTime() - Date.now() : 0;
  clockStarted = true;
}
// The story's clock can skip the rest of the night: to 07:25 on the next morning. Real time never skips.
export function skipToMorning(config) {
  if (!config.clock || !clockStarted) return false;
  const { hour, minute } = viennaParts(demoNow());
  const minutesUntil = (7 * 60 + 25 - (hour * 60 + minute) + 24 * 60) % (24 * 60);
  if (minutesUntil > 14 * 60) return false;
  clockOffset += minutesUntil * 60000;
  return true;
}
export const nowMs = () => Date.now() + clockOffset;
export const demoNow = () => new Date(nowMs());

export function rulesNow(config) {
  if (!config.clock) return new Date();
  return clockStarted ? demoNow() : new Date(config.clock);
}

// Mon to Fri 08:00 to 16:00, Vienna time. Public holidays are not modeled.
export function isOfficeOpen(date) {
  const p = viennaParts(date);
  return !['Sat', 'Sun'].includes(p.weekday) && p.hour >= 8 && p.hour < 16;
}

// The day the office next opens at 08:00, as English text such as "Monday, December 21 at 08:00".
export function nextOfficeOpening(date) {
  const DAY = 24 * 60 * 60 * 1000;
  let day = viennaParts(date).hour < 8 ? date : new Date(date.getTime() + DAY);
  while (['Sat', 'Sun'].includes(viennaParts(day).weekday)) day = new Date(day.getTime() + DAY);
  const label = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Vienna', weekday: 'long', day: 'numeric', month: 'long' }).format(day);
  return { en: `${label} at 08:00` };
}

// The categories: the trade that fits, the safety steps for an emergency, and what the category means for the plan.
// emergency: may be handled tonight. danger: people are at risk, so the manager hears at once. evacuate: everybody leaves,
// and no contractor is sent in. always: an emergency even when a model says otherwise. insured: the building insurance
// covers the damage.
const CATEGORY = {
  water_damage: { label: 'Water damage', trade: 'plumber', safety: ['close_local_valve', 'close_main_valve', 'avoid_electrics', 'take_photos'], emergency: true, insured: true },
  gas: { label: 'Gas smell', safety: ['leave_building', 'ventilate_no_flames', 'call_112'], emergency: true, danger: true, evacuate: true, always: true },
  carbon_monoxide: { label: 'Carbon monoxide alarm', safety: ['leave_building', 'ventilate_no_flames', 'call_112'], emergency: true, danger: true, evacuate: true, always: true },
  fire: { label: 'Fire or smoke', safety: ['leave_building', 'call_112'], emergency: true, danger: true, evacuate: true, always: true, insured: true },
  medical: { label: 'Medical emergency', safety: ['call_ambulance'], emergency: true, danger: true, always: true },
  elevator_stuck: { label: 'Person stuck in elevator', safety: ['call_112', 'stay_calm'], emergency: true, danger: true },
  heating_failure: { label: 'Heating failure', trade: 'plumber', emergency: true },
  break_in: { label: 'Break-in', trade: 'locksmith', safety: ['stay_outside', 'call_112', 'take_photos'], emergency: true, danger: true, insured: true },
  locked_out: { label: 'Locked out', trade: 'locksmith', emergency: true },
  electrical: { label: 'Electrical fault', trade: 'electrician', safety: ['power_off', 'call_112_if_danger'], emergency: true, danger: true },
  fraud_attempt: { label: 'Suspected fraud' },
  other_repair: { label: 'Repair' },
  general_question: { label: 'Question' },
  unclear: { label: 'Unclear report' },
};
export const CATEGORIES = Object.keys(CATEGORY);
export const SAFETY_CODES = ['close_local_valve', 'close_main_valve', 'avoid_electrics', 'take_photos', 'leave_building', 'call_112', 'call_ambulance', 'call_112_if_danger', 'ventilate_no_flames', 'power_off', 'stay_outside', 'stay_calm'];
export const TRADES = ['plumber', 'electrician', 'locksmith', 'none'];
export const URGENCIES = ['immediate', 'today', 'next_working_day'];

const isInsured = (category) => Boolean(CATEGORY[category]?.insured);
export const insuredDamage = (problems) => problems.filter(isInsured).map(categoryLabel);
export const categoryLabel = (category) => CATEGORY[category]?.label || 'Case';
export const euros = (amount) => `€${Number(amount).toLocaleString('en-US')}`;
export const shortName = (name) => String(name || '').replace(/\s*\(invented\)/i, '');

const has = (text, pattern) => pattern.test(text);
const union = (...lists) => [...new Set(lists.flat())];

// A caller who speaks German is still understood. Everything the system writes is English.
export function detectLanguage(text, fallback = 'en') {
  const lower = String(text).toLowerCase();
  if ((lower.match(/\b(ich|und|nicht|bitte|wohnung|der|die|das|bei|mir|ist|habe|hier|aus)\b/g) || []).length >= 2) return 'de';
  return (lower.match(/\b(i|the|and|my|is|it|this|from|please)\b/g) || []).length >= 2 ? 'en' : fallback;
}

// ---- What a report says ---------------------------------------------------------------------
// Plain patterns on lower-case text. Emergencies are looked for first, then fraud, then the reasons to wait.
// Whatever none of them covers goes to a person.

// "There is no smoke" and "nobody is hurt" name a danger to rule it out.
const withoutDenials = (text) => text
  .replace(/\bno (?:smell of |sign of |visible |more )?(?:gas|smoke|fire|flames?|sparks?|burning)(?: smell)?\b/g, ' ')
  .replace(/\b(?:don't|do not|doesn't|does not|can't|cannot|didn't) (?:smell|see|notice) (?:any |the |a )?(?:gas|smoke|fire|flames?|sparks?|burning)\b/g, ' ')
  .replace(/\b(?:nobody|no one|not) (?:is |was |are |got )?(?:hurt|injured|bleeding|trapped|stuck|unconscious|on fire|burning|smoking|in danger)\b/g, ' ')
  .replace(/\b(?:not|no) (?:really |actually )?(?:an? )?(?:emergency|urgent)\b/g, ' ');

const PERSON = String.raw`(?:i|he|she|someone|somebody|person|man|woman|boy|girl|baby|child|kid|son|daughter|dad|father|mom|mum|mother|husband|wife|partner|grandma|grandpa|grandmother|grandfather|brother|sister|friend|neighbou?r|tenant|vater|mutter|mann|frau|kind|nachbar\w*)`;
const SMELLS = /(smell|smelt|leak|hiss|odou?r|stink|geruch|riecht|strömt)/;

// A question about the gas bill and a dead gas heater are no alarm, unless something smells or leaks as well.
const isGas = (text) => has(text, /gasgeruch|\brotten eggs?\b|\bsmell\w* (?:like|of) (?:rotten )?eggs?\b|\bsulph?ur\b/)
  || (has(text, /\bgas\b/) && (has(text, SMELLS) || !has(text, /\b(?:bill|invoice|meter reading|contract|supplier|rechnung)\b|\bgas (?:station|heater|heating|boiler|stove|cooker|oven|fireplace)\b/)));
const isCarbonMonoxide = (text) => has(text, /\bcarbon monoxide\b|\bkohlenmonoxid\b|\bco[ -]?(?:alarm|detector|warner|melder)\b/);

// Smoke or fire. A detector that only beeps for a new battery is no fire, and the word battery must not hide a real one
// ("fire in the battery room", "smoke, and the alarm is beeping").
function isFire(text) {
  if (has(text, /\b(?:smoke|fire) (?:alarms?|detectors?) (?:is |are |has |have |keeps? )?(?:going off|gone off|went off|ringing|sounding)\b/) && !has(text, /\bbatter/)) return true;
  const rest = text
    .replace(/\b(?:smoke|fire)\s*(?:detectors?|alarms?)\b/g, ' ')
    .replace(/\bfire\s*(?:extinguishers?|escapes?|doors?|drills?|exits?|inspections?|safety|insurance|department|brigade|service|fighters?|trucks?)\b/g, ' ')
    .replace(/\b(?:neighbou?rs?|someone|somebody|people|tenants?|he|she|they)\b.{0,20}\bsmoking\b|\bsmoking (?:on|in) (?:the|my|his|her|their) (?:balcony|stairwell|hallway|entrance)\b/g, ' ')
    .replace(/\b(?:rauchmelder|brandmelder|feueralarm)\b/g, ' ');
  return has(rest, /\b(?:fire|smoke|smoky|smoking|flames|burning|explosion|exploded|rauch|feuer|brennt)\b|\bsmell\w* (?:like |of )?(?:something )?(?:burn\w*|scorch\w*)\b|\bburnt? (?:smell|plastic)\b/);
}

const isMedical = (text) => has(text, /\b(?:unconscious|passed out|fainted|(?:not|isn't|stopped) breathing|can't breathe|cannot breathe|heart attack|having a stroke|seizure|overdose|chest pains?|bleeding|ambulance|choking|allergic reaction|trouble breathing|ventilator|burn(?:ed|t) (?:myself|himself|herself|themselves)|suicid\w*|kill (?:myself|himself|herself)|electrocuted|bewusstlos|herzinfarkt|verletzt)\b/)
  || has(text, new RegExp(String.raw`\b${PERSON}\b.{0,25}\b(?:collapsed|injured|unresponsive|not responding|lying (?:on|in)\b.{0,30}\b(?:not|doesn't|isn't) mov\w*|won't wake up|isn't waking up|badly hurt|is hurt|got hurt|zusammengebrochen)\b`))
  || has(text, new RegExp(String.raw`\b${PERSON}\b.{0,12}\b(?:fell|has fallen)\b.{0,40}\b(?:stairs|ladder|hurt|can't get up|cannot get up|can't move|not moving)\b`));

// A person in the cabin. "The elevator is stuck, nobody is inside" is a repair, "give me a lift" is neither.
const EMPTY_CABIN = /\b(?:nobody|no one)(?:'s| is| was)? (?:in (?:it|there|the (?:elevator|lift|cabin))|inside)\b|\b(?:elevator|lift|cabin) (?:is|was) empty\b|\bniemand (?:ist )?(?:drin|im)\b/;
function isStuckInElevator(text) {
  if (!has(text, /\b(?:elevator|aufzug|fahrstuhl)\b|\b(?:in|inside|of) (?:the |a |this )?lift\b|\b(?:the|our) lift (?:is|has|got|stopped|broke|won't|doesn't)\b/)) return false;
  if (has(text, /\b(?:trapped|eingeschlossen|eingesperrt)\b/)) return true;
  if (has(text, EMPTY_CABIN)) return false;
  const halted = has(text, /\b(?:stuck|stopped|stops|halted|caught|not moving|won't move|doesn't move|won't (?:open|go)|doesn't open|don't open|between (?:the )?(?:\w+ )?floors|broke down|can't get out|cannot get out|get (?:me|us|him|her|them) out|steckt?|stecken)\b/);
  const somebody = has(text, new RegExp(String.raw`\b(?:${PERSON}|we|us|me|people|children|kids|them|jemand|ich|wir)\b|\bi'm\b|\bwe're\b|\binside\b|\bin it\b`));
  return halted && somebody;
}

// Somebody broke in, is trying to or is inside. "The window is broken in the kitchen" is none of these.
const BREAK_IN = new RegExp([
  String.raw`\b(?:a|an attempted|the) break[- ]in\b(?! (?:the|my|our)\b)|\bbreak-in\b|\b(?:break|breaking|breaks|broke|broken) into\b`,
  String.raw`\b(?:someone|somebody|they|he|she|burglars?|men|man|people|thieves|who)\b.{0,25}\b(?:break|breaking|broke|broken) in\b`,
  String.raw`burglar|intruder|crowbar|einbruch|einbrecher|eingebrochen`,
  String.raw`\b(?:forced|kicked|smashed|pried|picked) (?:in |open |down )?(?:my|the|our) (?:\w+ )?(?:door|lock)\b`,
  String.raw`\b(?:door|lock)\b.{0,15}\b(?:kicked|forced|smashed|pried|picked|broken) (?:in|open|down)\b|\bkicked[- ]in\b`,
  String.raw`\b(?:strangers?|someone|somebody|unknown (?:man|person|people))\b.{0,20}\b(?:in|inside|at|entered) (?:my|our) (?:apartment|flat|home|bedroom|bathroom|kitchen|living room|hallway|door)\b`,
  String.raw`\btrying to (?:get|come|break) in(?:to)?\b`,
].join('|'));

// Sparks, a shock or a hot socket. A dead socket alone is a repair.
const isElectricalDanger = (text) => has(text, /\bspark(?:s|ing|ed)?\b|\belectric(?:al)? shock|\b(?:got|get|gave me|gives me|getting) (?:a )?(?:shock|shocked|zapped)\b|\belectrocuted\b|\bfunken\b|\bstromschlag\b|\b(?:sockets?|outlets?|plugs?|switch(?:es)?|cables?|wires?|wiring|fuse box)\b.{0,25}\b(?:hot|melt\w*|buzzing|crackling|scorched|burnt|hanging|exposed)\b|\b(?:water|wet|buzzing|crackling)\b.{0,25}\b(?:fuse box|fuses?|sockets?|outlets?)\b/);

const LEAK = /\bleak|\bburst|\bflood|drip|\bpipe|everywhere|pouring|gushing|spraying|overflow|tropf|geplatzt|undicht|überschwemm|rohr|running (?:all )?(?:over|down|through|into|onto)\b/;
const ACTIVE_LEAK = new RegExp(String.raw`${LEAK.source}|coming out|running out|keeps coming|überall`);
const WET_PLACE = /floor|boden|wall|wand|ceiling|decke|under (?:the|my|our) (?:sink|kitchen)/;
const STRONG_LEAK = /break in the (?:water )?pipe|\bleak|\bburst|\bflood(?:ing|ed|s)?\b|overflow|rohrbruch|undicht|geplatzt|überschwemm/;
const WET_CEILING = /\bceiling\b.{0,30}\b(?:drip\w*|wet|soaked|bulging|pouring)\b|\b(?:drip\w*|pouring|raining)\b.{0,20}\b(?:ceiling|walls?|roof|lamp)\b|\braining in(?:side|to)?\b/;
const NO_WATER = /\b(?:no|without any) (?:running |cold |tap )?water\b|\bwater (?:isn't|is not|doesn't|does not|won't|stopped) (?:com|run|flow|work)\w*|\bkein wasser\b/;
const NO_HOT_WATER = /\b(?:no|without|any) (?:hot|warm) water\b|\b(?:hot|warm) water (?:is|isn't|doesn't|does not|stopped|went|has|won't|supply|boiler)\b|\b(?:only|just) (?:cold|lukewarm) water\b|\bwater\b.{0,15}\b(?:cold|lukewarm)\b|\bkein warm\w*\b/;
const BILL = /\b(?:bills?|invoices?)\b|rechnung/;
const BELOW = /below|downstairs|flat under|apartment under|unten|darunter|unter mir|nachbar/;
// "I live on the third floor" is an address, not a wet floor.
const withoutAddress = (text) => text
  .replace(/\b(?:live|living|am|i'm|we're|apartment|apt|flat|unit)\b[^.;!?]{0,20}?\b(?:ground|top|\w+(?:st|nd|rd|th)) floor\b/g, ' ')
  .replace(/\bfloor \d+\b/g, ' ');

function isDrippingTap(report) {
  const text = withoutAddress(report);
  const spreads = has(text, /floor|boden|wall|wand|ceiling|decke|running (?:all )?(?:over|down|through|into|onto)\b|\bbroke/) || has(text, STRONG_LEAK) || has(text, BELOW);
  return has(text, /tap|faucet|wasserhahn|hahn|toilet|wc|spülung/) && has(text, /drip|tropf|runs|running|rinnt/) && !spreads;
}

// Running water. A bill, no hot water, a dry tap and a dripping one are not: a floor or a wall in such a sentence is a
// place, not a leak. Any sign of a leak in the same report still counts.
function isWaterDamage(report) {
  const text = withoutAddress(report);
  if (has(text, STRONG_LEAK) || has(text, WET_CEILING)) return true;
  if (!has(text, /water|wasser/) || isDrippingTap(text)) return false;
  if (has(text, BILL) && !has(text, ACTIVE_LEAK)) return false;
  if (has(text, NO_HOT_WATER) && !has(text, LEAK)) return false;
  if (has(text, NO_WATER) && !has(text, LEAK) && !has(text, WET_PLACE)) return false;
  return has(text, ACTIVE_LEAK) || has(text, WET_PLACE);
}

// The lowest room temperature a report names, null without one: "20 degrees yesterday and now it's 11" is 11.
function lowestDegrees(text) {
  const t = withDigits(text)
    .replace(/\bset (?:to|at) \d{1,2}(?:[.,]\d+)?\s*(?:°c?|degrees?)?/g, ' ')
    .replace(/\bby \d{1,2}(?:[.,]\d+)?\s*(?:°|degrees?)/g, ' ')
    .replace(/\d{1,2}(?:[.,]\d+)?\s*(?:°c?|degrees?) (?:outside|outdoors|warmer|colder|higher|lower)\b/g, ' ');
  if (!has(t, /°|\bgrad\b|\bdegrees?\b/)) return null;
  const named = t.matchAll(/(?<![\d.,:])(\d{1,2}(?:[.,]\d+)?)\s*(?:°|grad\b|degrees?\b)/g);
  const bare = t.matchAll(/\b(?:it's|it is|now|only|at|down to|dropped to|just|about|around)\s+(\d{1,2}(?:[.,]\d+)?)(?![\d:]|[.,]\d|\s*(?:o'clock|am\b|pm\b|minutes?|hours?|days?|euros?|%))/g);
  const all = [...named, ...bare].map((m) => Number(m[1].replace(',', '.')));
  return all.length ? Math.min(...all) : null;
}
const COLD_BELOW = 15;
const HEATING = /heating|\bheaters?\b|no heat\b|heizung|radiator|heizkörper/;
const isCold = (text) => has(text, /\bfreezing\b|\bice[- ]cold\b|eiskalt|\bno heat\b/) || (lowestDegrees(text) ?? COLD_BELOW) < COLD_BELOW;

const isLockedOut = (text) => has(text, /locked out|lock(?:ed)? (?:myself|herself|himself|themselves|ourselves) out|locked myself|lost my keys?|keys? (?:is|are) (?:still )?inside|\bkey (?:broke|snapped)\b|can't get (?:back )?into my (?:apartment|flat|home)|left my keys? (?:in|inside|at)\b|door (?:fell|slammed|blew) shut|ausgesperrt|schlüssel|schluessel/);

// The emergencies of the company rules, dangers to people first: the first one names the case.
const EMERGENCIES = [
  ['gas', isGas, 'Smell of gas in the apartment', 'A smell of gas is always an emergency under the company rules.'],
  ['carbon_monoxide', isCarbonMonoxide, 'Carbon monoxide alarm in the apartment', 'A carbon monoxide alarm is always an emergency under the company rules.'],
  ['fire', isFire, 'Smoke or fire in the building', 'Fire and smoke are always an emergency under the company rules.'],
  ['medical', isMedical, 'A person needs medical help', 'A person in medical danger is always an emergency under the company rules.'],
  ['elevator_stuck', isStuckInElevator, 'A person is stuck in the elevator', 'A person trapped in the elevator is an emergency under the company rules.'],
  ['break_in', (text) => has(text, BREAK_IN), 'Break-in at the apartment', 'A break-in is an emergency under the company rules.'],
  ['electrical', isElectricalDanger, 'Dangerous electrical fault', 'Sparks, a shock or a hot socket are an emergency under the company rules.'],
  ['water_damage', isWaterDamage, 'Water is leaking in the apartment', 'Running water outside office hours is an emergency under the company rules.'],
  ['heating_failure', isCold, 'Heating failure', 'A heating failure below 15 C is an emergency under the company rules.'],
  ['locked_out', isLockedOut, 'Tenant locked out of the apartment', 'Being locked out is an emergency under the company rules, and the tenant pays the locksmith.'],
];

const FRAUD = /iban|\bbank (?:details|data|account|transfer)|\bchang\w*\b.{0,20}\bbanks?\b|\bnew bank\b|\bbank\b.{0,20}\bchang|account (?:details|number)|konto\b|bankverbindung|bankdaten|ueberweis|überweis|payment details/;

// The clear reasons to wait for the office: what they match, the words that belong to them, and the ticket.
const TICKETS = [
  { test: (text) => has(text, BILL), topic: BILL, ticket: { category: 'general_question', summary_en: 'Question about a bill', reasoning: 'A billing question waits for the office on the next working day.' } },
  { test: isDrippingTap, topic: /drip|tap|faucet|toilet|hahn/, ticket: { contractor_trade: 'plumber', summary_en: 'Dripping tap, no damage', reasoning: 'A dripping tap without spreading water waits for the next working day under the company rules.' } },
  { test: (text) => has(text, NO_HOT_WATER), topic: /\b(?:hot|warm|cold|lukewarm) water\b|shower|boiler/, ticket: { contractor_trade: 'plumber', summary_en: 'No hot water', reasoning: 'No hot water is a repair for the next working day under the company rules.' } },
  { test: (text) => has(text, NO_WATER), topic: /water|wasser|\btap\b/, ticket: { contractor_trade: 'plumber', summary_en: 'No running water', reasoning: 'No running water is a repair for the next working day under the company rules.' } },
  { test: (text) => has(text, HEATING) && lowestDegrees(text) !== null, topic: /heat|radiator|heiz|degrees?|°/, ticket: { category: 'heating_failure', contractor_trade: 'plumber', summary_en: 'Heating failure', reasoning: 'A heating problem above 15 C waits for the next working day.' } },
  { test: (text) => has(text, /\b(?:smoke|fire) (?:detectors?|alarms?)\b/) && has(text, /\bbatter/), topic: /detector|alarm|batter|beep/, ticket: { summary_en: 'Detector needs a battery', reasoning: 'A new battery waits for the next working day.' } },
  { test: (text) => has(text, /\b(?:elevator|lift|aufzug)\b/) && has(text, EMPTY_CABIN), topic: /elevator|lift|aufzug|inside|\bin it\b|niemand/, ticket: { summary_en: 'Elevator out of order, nobody inside', reasoning: 'An empty elevator waits for the next working day.' } },
  { test: (text) => has(text, /\b(?:power|electricity|strom) (?:is |went |has gone )?(?:out|off|cut|weg)\b|\bno (?:power|electricity)\b|\bkein strom\b|\bstromausfall\b|\bpower (?:cut|outage)\b|\bfuse (?:blew|tripped|is out)\b|\b(?:sockets?|outlets?|light switch|steckdose)\b.{0,20}\b(?:doesn't|don't|isn't|not|stopped|dead|broken|geht nicht)\b/), topic: /power|electric|strom|fuse|socket|outlet|switch|steckdose|\bdark\b|\blights?\b/, ticket: { category: 'electrical', contractor_trade: 'electrician', summary_en: 'Electrical fault', reasoning: 'An electrical fault without danger waits for the office on the next working day.' } },
  ...[/\b(?:second|spare|extra|another) keys?\b|\bmailbox\b|\bparking (?:space|spot|permit|place)\b|\bmeter reading\b|\b(?:my|the) (?:rent|lease|deposit)\b|\bmou?ld\b/, /\blight ?bulb\b|\b(?:garbage|trash|recycling|internet|wi-?fi|doorbell|appointment|inspection|laundry room)\b|\bloud music\b|\btoo loud\b|\bsmoking on\b/]
    .map((topic) => ({ test: (text) => has(text, topic), topic, ticket: { summary_en: 'Request for the office', reasoning: 'This request waits for the office on the next working day.' } })),
];

// A greeting, a name, an address, thanks or a plain question around the report.
const SMALL_TALK = /^(?:(?:and|so|well|yes|no|okay|ok|oh|sorry|but)\s+)*(?:hi|hello|hey|good (?:morning|evening|night|day)|this is|my name|i'm calling|i am calling|i live|i'm (?:in|from|the) (?:apartment|apt|tenant|unit)|(?:apartment|apt|unit) \d|the tenant in|thanks?|please|can (?:you|i|somebody|someone)|could (?:you|i|somebody|someone)|when (?:can|could|will|do|does|is|are)|where|what|how|who (?:can|do|is)|since|i have a question|i wanted|that's|it's (?:been|not|only|just)|hallo|guten|ich bin|mein name|danke|bitte)\b/;

// A report waits for the office only if every part of it is harmless. "The power is out and my father is on oxygen" has
// a part that no reason to wait covers, so a person looks at it.
function ticketFor(text) {
  const reasons = TICKETS.filter(({ test }) => test(text));
  const report = text.replace(/\b(?:can|could|will|would|send|have) (?:someone|somebody)\b/g, ' ');
  if (!reasons.length || [DISTRESS, URGENCY, ANOTHER_PERSON].some((worry) => has(report, worry))) return null;
  const parts = withoutAddress(text).split(/[.,;:!?]+(?=\s|$)|\s+(?:and|but|because|und|aber)\s+/).map((p) => p.trim()).filter((p) => p.split(/\s+/).length > 3);
  return parts.every((part) => has(part, SMALL_TALK) || reasons.some(({ topic }) => has(part, topic))) ? reasons[0].ticket : null;
}

// Nothing but a greeting or a goodbye: the one thing a caller can say that needs no case.
const GREETING = /^(?:(?:hi|hello|hey|hallo|good (?:morning|afternoon|evening|night|day)|guten \w+|uh|um|there|thanks|thank you|a lot|so much|very much|danke|bye|goodbye|okay|ok|yes|no|sorry|(?:is )?(?:anybody|anyone|somebody|someone) there|can (?:you|anybody|anyone|somebody|someone) hear me|are you there|wrong number)\b[\s,.!?-]*)+$/;
export const isGreeting = (text) => has(String(text).trim().toLowerCase(), GREETING);

// Words that turn any report into one for a person, whatever else it says.
const DISTRESS = /\b(?:danger\w*|hurt|injur\w*|afraid|scared|threat\w*|attack\w*|knife|gun|weapon|scream\w*|violent|hitting|beating|trapped|oxygen|dialysis|insulin|breath\w*|fell|fallen|falling|hiding|lying|crying|sick|dizzy|pregnant|(?<!nothing is |not )loose|crack\w*|(?:is|are|it's) coming (?:down|off)(?! (?:the|my|to))|came (?:down|off)|hanging (?:over|down|off)|broke off|locked in(?:side)?|collapsed|hilfe|gefahr)\b/;
// Somebody else in the report: "My mother is alone in the dark" is more than a power cut.
const ANOTHER_PERSON = /\b(?:m[ao]n|wom[ae]n|boys?|girls?|bab(?:y|ies)|child(?:ren)?|kids?|son|daughter|dad|father|mom|mum|mother|husband|wife|partner|grand\w+|brother|sister|friend|person|people|someone|somebody|vater|mutter|mann)\b|\b(?:he|she) (?:can't|cannot|needs|won't|isn't|is not)\b/;
// How fast, not what is wrong. It keeps a report from waiting, but it is no problem of its own.
const URGENCY = /\b(?:emergency|urgent\w*|quick(?:ly)?|notfall|dringend)\b/;

// Keyword classifier: the company rules for what a caller reports. matched says that a rule covers the report.
// needs_person says that the manager is alerted tonight, although it is no known emergency.
export function classifyByRules(description, { language } = {}) {
  const text = withoutDenials(String(description || '').toLowerCase().replace(/[\u2018\u2019]/g, "'"));
  const base = {
    category: 'other_repair',
    problems: [],
    emergency: false,
    needs_person: false,
    urgency: 'next_working_day',
    caller_language: detectLanguage(text, language || 'en'),
    safety_actions: [],
    contractor_trade: 'none',
    notify: ['tenant_text'],
    affects_other_unit: false,
    estimated_cost_eur: 0,
    tenant_pays: false,
    matched: true,
  };
  const found = EMERGENCIES.filter(([, test]) => test(text)).map(([category, , summary_en, reasoning]) => {
    const hit = asEmergency({ ...base, category, summary_en, reasoning });
    if (category !== 'water_damage' || !has(text, BELOW)) return hit;
    return { ...hit, affects_other_unit: true, notify: [...hit.notify, 'neighbor_below'], summary_en: 'Water is leaking in the apartment and is probably reaching the apartment below' };
  });
  if (found.length) return found.reduce(combine);
  if (has(text, FRAUD)) {
    return { ...base, category: 'fraud_attempt', urgency: 'immediate', notify: ['manager_alert'], summary_en: 'Caller asked to change bank or payment details', reasoning: 'Requests to change bank details by phone are a known fraud pattern, so they are never changed on a call.' };
  }
  const ticket = ticketFor(text);
  if (ticket) return { ...base, ...ticket };
  if (has(text, HEATING)) return forPerson({ ...base, category: 'heating_failure', contractor_trade: 'plumber', summary_en: 'Heating failure', reasoning: 'Nobody said how cold it is, so the manager decides whether it can wait.' });
  if (has(text, DISTRESS)) return forPerson({ ...base, category: 'unclear', summary_en: 'Unclear report, the caller sounds in trouble', reasoning: 'The caller sounds in trouble, so the manager is alerted now.' });
  if (has(text, URGENCY)) return forPerson({ ...base, category: 'unclear', only_urgent: true, summary_en: 'Unclear report, the caller says it is urgent', reasoning: 'The caller says it is urgent, so the manager is alerted now.' });
  return forPerson({ ...base, category: 'unclear', matched: false, summary_en: 'Unclear report', reasoning: 'No company rule covers this report, so the manager is alerted now.' });
}

// An emergency with everything the company rules want for its category.
function asEmergency(c) {
  const own = CATEGORY[c.category];
  return {
    ...c,
    problems: [c.category],
    emergency: true,
    needs_person: false,
    urgency: 'immediate',
    safety_actions: [...(own.safety || [])],
    contractor_trade: own.trade || 'none',
    notify: union('tenant_text', own.danger ? ['manager_alert'] : []),
    tenant_pays: c.category === 'locked_out',
  };
}
const forPerson = (c) => ({ ...c, emergency: false, needs_person: true, urgency: 'immediate', safety_actions: ['call_112_if_danger'], notify: ['manager_alert'] });

// How serious: 3 danger to people, 2 any other emergency, 1 the manager is needed tonight, 0 the office can wait.
export function severity(c) {
  if (c.emergency) return CATEGORY[c.category]?.danger ? 3 : 2;
  return c.needs_person || c.category === 'fraud_attempt' ? 1 : 0;
}

export const mustLeave = (problems) => problems.some((p) => CATEGORY[p].evacuate);
const EVACUATION_STEPS = new Set(['leave_building', 'ventilate_no_flames', 'call_112', 'call_ambulance']);
const TRADE_ORDER = ['plumber', 'locksmith', 'electrician'];

// Two findings about one case. The more serious one names it, and nothing the other one found is lost. So a case is
// only ever raised. Where everybody has to leave, the other steps and the contractor give way.
export function combine(a, b) {
  const order = (c) => EMERGENCIES.findIndex(([category]) => category === c.category);
  const above = severity(b) - severity(a) || (b.emergency ? order(a) - order(b) : 0);
  const [top, other] = above > 0 ? [b, a] : [a, b];
  const problems = union(top.problems, other.problems);
  const evacuate = mustLeave(problems);
  const trades = problems.map((p) => CATEGORY[p].trade);
  const safety = union(top.safety_actions, other.safety_actions).filter((code) => !evacuate || EVACUATION_STEPS.has(code));
  return {
    ...top,
    problems,
    needs_person: !top.emergency && (top.needs_person || other.needs_person),
    safety_actions: safety.includes('call_112') || safety.includes('call_ambulance') ? safety.filter((code) => code !== 'call_112_if_danger') : safety,
    contractor_trade: !problems.length ? top.contractor_trade : evacuate ? 'none' : TRADE_ORDER.find((t) => trades.includes(t)) || 'none',
    notify: union(top.notify, other.notify),
    affects_other_unit: top.affects_other_unit || other.affects_other_unit,
    estimated_cost_eur: Math.max(top.estimated_cost_eur || 0, other.estimated_cost_eur || 0),
    tenant_pays: problems.length ? problems.every((p) => p === 'locked_out') : top.tenant_pays,
  };
}

// Forces whatever a model returned back into the enums and the company rules.
export function normalizeClassification(raw, fallback) {
  const pick = (value, allowed, def) => (allowed.includes(value) ? value : def);
  const out = { ...fallback, ...(raw || {}) };
  out.category = pick(out.category, CATEGORIES, fallback.category);
  out.urgency = pick(out.urgency, URGENCIES, fallback.urgency);
  out.contractor_trade = pick(out.contractor_trade, TRADES, fallback.contractor_trade);
  out.safety_actions = (Array.isArray(out.safety_actions) ? out.safety_actions : []).filter((c) => SAFETY_CODES.includes(c));
  out.notify = Array.isArray(out.notify) ? out.notify : fallback.notify;
  out.caller_language = out.caller_language === 'de' ? 'de' : out.caller_language || 'en';
  out.estimated_cost_eur = Math.max(0, Number(out.estimated_cost_eur) || 0);
  const own = CATEGORY[out.category];
  const urgent = Boolean(out.emergency);
  out.emergency = Boolean(own.always || (urgent && own.emergency));
  // An emergency in a category that has none: a person decides.
  out.needs_person = !out.emergency && (out.category === 'unclear' || ((urgent || raw?.needs_person === true) && out.category !== 'fraud_attempt'));
  out.problems = out.emergency ? [out.category] : [];
  if (out.category === 'fraud_attempt') out.contractor_trade = 'none';
  return out;
}

// A model's classification against the company rules: it may raise a case over a rule or add a problem that is just as
// serious, never lower it. Where no rule covers the report, its category stands, and the manager is alerted all the same.
export function mergeClassification(given, rules) {
  const own = normalizeClassification(given, rules);
  let out = { ...rules, safety_actions: [...rules.safety_actions], notify: [...rules.notify] };
  if (severity(own) > severity(rules)) out = own.emergency ? asEmergency(own) : forPerson(own);
  else if (!rules.matched) out = own.category === 'fraud_attempt' ? { ...own, notify: ['manager_alert'], urgency: 'immediate', safety_actions: [] } : forPerson({ ...own, contractor_trade: 'none' });
  else if (own.emergency && severity(own) === severity(rules)) out = combine(out, asEmergency(own));
  if (given?.affects_other_unit === true) out.affects_other_unit = true;
  if (out.affects_other_unit && out.problems.includes('water_damage')) out.notify = union(out.notify, 'neighbor_below');
  return out;
}

const SAFETY_TEXT = {
  close_local_valve: () => 'Close the shut-off valve under the sink if you can reach it safely.',
  close_main_valve: (b) => `If the water keeps coming, close the main water valve. It is here: ${b.main_water_valve}.`,
  avoid_electrics: () => 'Stay away from outlets and electrical devices near the water.',
  take_photos: () => 'Take a few photos of the damage for the insurance claim.',
  leave_building: () => 'Leave the apartment now and do not use any light switches.',
  ventilate_no_flames: () => 'Open the windows on your way out and do not use any flame.',
  call_112: () => 'Call the emergency number 112.',
  call_ambulance: () => 'Call 144 for an ambulance now, or 112.',
  call_112_if_danger: () => 'If anyone is in danger, call 112 now.',
  power_off: () => "Don't touch it. If you can do it safely, switch off the power at the fuse box.",
  stay_outside: () => 'Wait outside until help arrives and touch nothing.',
  stay_calm: () => 'Stay calm and do not try to open the elevator doors yourself.',
};

// Safety steps only ever come from this table and the building file, never from a model.
// Without a known building there is no valve location, so that step is left out instead of guessed.
export function safetySteps(codes, building) {
  return codes
    .filter((code) => SAFETY_TEXT[code] && (code !== 'close_main_valve' || building?.main_water_valve))
    .map((code) => SAFETY_TEXT[code](building));
}

// The rough cost the owner sees, from the contractor's own rates. Shown as an estimate everywhere.
export function estimateCost(classification, contractor) {
  if (classification.tenant_pays) return 0;
  if (classification.estimated_cost_eur > 0) return classification.estimated_cost_eur;
  if (!contractor) return 0;
  return contractor.callout_eur + 2 * contractor.hourly_eur + (classification.affects_other_unit ? 400 : 0);
}

// Turns a classification into the actions the dashboard shows as planned.
export function buildPlan({ classification: c, tenant, building, contractor, neighbor, ownerLimit, officeOpen }) {
  const actions = [];
  const add = (kind, label, reason, extra = {}) => actions.push({ kind, label, reason, ...extra });

  if (c.category === 'fraud_attempt') {
    add('fraud_flag', 'Flag suspected fraud', 'Bank details are never changed by phone');
    add('manager_alert', 'Alert the manager to call back on the known number', 'Company rule for payment changes');
    return actions;
  }
  if (c.safety_actions.length) add('safety_steps', 'Safety steps on the call', 'From the building file');

  // Only a contractor with an emergency service is called at night.
  const help = c.emergency && contractor && (officeOpen || contractor.emergency) ? contractor : null;
  if (help) {
    add('call_contractor', `Call ${c.contractor_trade}: ${shortName(contractor.company)}`, 'Emergency outside office hours', { contractorId: contractor.id });
    if (c.tenant_pays && tenant) add('cost_warning', `Tell ${tenant.name} the callout cost`, `${shortName(contractor.company)} charges ${euros(contractor.callout_eur)}, paid by the tenant`);
    if (tenant) add('notify_tenant', `Text ${tenant.name} the arrival time`, 'Tenant waits for help');
  } else if (!c.emergency && !c.needs_person) {
    add('ticket', 'Ticket for the next working day', officeOpen ? 'Office is open' : 'Not an emergency, office closed');
    if (tenant) add('notify_tenant', `Text ${tenant.name} when the office handles it`, 'Tenant knows what happens next');
  }
  if (neighbor && c.affects_other_unit && c.notify.includes('neighbor_below')) {
    add('notify_neighbor', `Warn the neighbor below: ${neighbor.name}, ${neighbor.unit.split(',')[0]}`, 'Water may reach the apartment below');
  }
  const estimate = estimateCost(c, contractor);
  if (building && estimate > ownerLimit) {
    add('owner_email', `Email to owner ${building.owner.name}`, `Estimate ${euros(estimate)} is above the owner's limit of ${euros(ownerLimit)}`, { needsApproval: true });
  }
  if (building && c.problems.some(isInsured)) {
    const why = c.problems.includes('water_damage') ? building.insurance.rule : 'Insured damage, the insurer wants an early report';
    add('insurance_report', `Damage report to ${shortName(building.insurance.insurer)}`, why, { needsApproval: true });
  }
  if (severity(c) === 3) add('manager_alert', 'Alert the manager now', 'Danger to people, the manager hears at once');
  else if (c.needs_person) add('manager_alert', 'Alert the manager now', 'Not clearly harmless, so a person decides');
  else if (c.emergency && !help) add('manager_alert', 'Alert the manager now', 'No contractor can be called yet');
  if (c.emergency || c.notify.includes('manager_alert')) add('manager_summary', 'Morning summary for the manager', 'Company rule for after-hours cases');
  return actions;
}
