// Company rules that never depend on a model: the demo clock, office hours, emergencies, safety steps, the plan.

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

export const CATEGORIES = ['water_damage', 'gas', 'fire', 'elevator_stuck', 'heating_failure', 'break_in', 'locked_out', 'electrical', 'fraud_attempt', 'other_repair', 'general_question'];
export const SAFETY_CODES = ['close_local_valve', 'close_main_valve', 'avoid_electrics', 'take_photos', 'leave_building', 'call_112', 'ventilate_no_flames', 'stay_outside', 'stay_calm'];
export const TRADES = ['plumber', 'electrician', 'locksmith', 'none'];
export const URGENCIES = ['immediate', 'today', 'next_working_day'];

// What each category needs, whoever classified it: the trade that fits and the safety steps for an emergency.
const CATEGORY_TRADE = { water_damage: 'plumber', heating_failure: 'plumber', locked_out: 'locksmith', break_in: 'locksmith', electrical: 'electrician', gas: 'none', fire: 'none', elevator_stuck: 'none', fraud_attempt: 'none' };
const CATEGORY_SAFETY = {
  water_damage: ['close_local_valve', 'close_main_valve', 'avoid_electrics', 'take_photos'],
  gas: ['leave_building', 'ventilate_no_flames', 'call_112'],
  fire: ['leave_building', 'call_112'],
  elevator_stuck: ['call_112', 'stay_calm'],
  break_in: ['stay_outside', 'call_112', 'take_photos'],
  electrical: ['avoid_electrics'],
};
// Always an emergency with its safety steps, however weak the match.
const ALWAYS_EMERGENCY = new Set(['gas', 'fire']);

const EMERGENCY_CATEGORIES = new Set(['water_damage', 'gas', 'fire', 'elevator_stuck', 'heating_failure', 'break_in', 'locked_out']);
// Damage the building insurance covers. A gas smell alone is no damage.
const INSURED_CATEGORIES = new Set(['water_damage', 'break_in', 'fire']);
// Danger to people: the manager hears at once, not only in the morning summary.
const ALERT_CATEGORIES = new Set(['gas', 'fire', 'elevator_stuck', 'break_in']);

const LABELS = {
  water_damage: 'Water damage',
  gas: 'Gas smell',
  fire: 'Fire or smoke',
  elevator_stuck: 'Person stuck in elevator',
  heating_failure: 'Heating failure',
  break_in: 'Break-in',
  locked_out: 'Locked out',
  electrical: 'Electrical fault',
  fraud_attempt: 'Suspected fraud',
  other_repair: 'Repair',
  general_question: 'Question',
};
export const categoryLabel = (category) => LABELS[category] || 'Case';
export const euros = (amount) => `€${Number(amount).toLocaleString('en-US')}`;
export const shortName = (name) => String(name || '').replace(/\s*\(invented\)/i, '');

const has = (text, pattern) => pattern.test(text);

// A caller who speaks German is still understood. Everything the system writes is English.
export function detectLanguage(text, fallback = 'en') {
  const lower = String(text).toLowerCase();
  if ((lower.match(/\b(ich|und|nicht|bitte|wohnung|der|die|das|bei|mir|ist|habe|hier|aus)\b/g) || []).length >= 2) return 'de';
  return (lower.match(/\b(i|the|and|my|is|it|this|from|please)\b/g) || []).length >= 2 ? 'en' : fallback;
}

// Somebody broke in, is trying to or is inside. "The window is broken in the kitchen" is none of these.
const BREAK_IN = /\b(a|an attempted|the) break[- ]in\b(?! (the|my|our)\b)|\bbreak-in\b|\b(break|breaking|breaks|broke|broken) into\b|\b(someone|somebody|they|he|she|burglars?|men|man|people|thieves|who)\b.{0,25}\b(break|breaking|broke|broken) in\b|burglar|intruder|crowbar|\bforced (my|the|our) (door|window|lock)\b|einbruch|einbrecher|eingebrochen/;

// Keyword classifier: used in mock mode and whenever Grok is unavailable or too slow.
export function classifyByRules(description, { language } = {}) {
  const text = String(description || '').toLowerCase();
  const affectsBelow = has(text, /(below|downstairs|flat under|apartment under|unten|darunter|unter mir|nachbar)/);
  const base = {
    category: 'other_repair',
    emergency: false,
    urgency: 'next_working_day',
    caller_language: detectLanguage(text, language || 'en'),
    safety_actions: [],
    contractor_trade: 'none',
    notify: ['tenant_text'],
    affects_other_unit: false,
    estimated_cost_eur: 0,
    tenant_pays: false,
    summary_en: 'Repair request',
    reasoning: 'No company rule matched, so the office looks at it on the next working day.',
    matched: false,
  };
  // Every specific branch below is a real match. Only the plain fallback leaves the decision open.
  const hit = (fields) => ({ ...base, ...fields, safety_actions: [...(fields.safety_actions || [])], matched: true });

  if (has(text, /(iban|\bbank (details|data|account|transfer)|\bchang\w*\b.{0,20}\bbanks?\b|\bnew bank\b|\bbank\b.{0,20}\bchang|account (details|number)|konto\b|bankverbindung|bankdaten|ueberweis|überweis|payment details)/)) {
    return hit({ category: 'fraud_attempt', urgency: 'immediate', notify: ['manager_alert'], summary_en: 'Caller asked to change bank or payment details', reasoning: 'Requests to change bank details by phone are a known fraud pattern, so they are never changed on a call.' });
  }
  // A question about the gas bill is no alarm, unless something smells or leaks as well.
  const gasPaperwork = has(text, /(\bbill|invoice|meter reading|contract|supplier|gas station|rechnung)/) && !has(text, /(smell|smelt|leak|hiss|odou?r|stink|geruch|riecht|strömt)/);
  if (has(text, /(\bgas\b|gasgeruch|smell of gas)/) && !gasPaperwork) {
    return hit({ category: 'gas', emergency: true, urgency: 'immediate', safety_actions: CATEGORY_SAFETY.gas, notify: ['tenant_text', 'manager_alert'], summary_en: 'Smell of gas in the apartment', reasoning: 'A smell of gas is always an emergency under the company rules.' });
  }
  // Smoke or fire. A detector that only beeps for a new battery is not a fire, and the word battery
  // must not hide a real one ("fire in the battery room", "smoke, and the alarm is beeping").
  const withoutAlarm = text
    .replace(/\b(smoke|fire)\s*(detectors?|alarms?)\b/g, ' ')
    .replace(/\bfire\s*(extinguishers?|escapes?|doors?|drills?|exits?|inspections?|safety|insurance)\b/g, ' ')
    .replace(/\b(neighbou?rs?|someone|somebody|people|tenants?|he|she|they)\b.{0,20}\bsmoking\b|\bsmoking (on|in) (the|my|his|her|their) (balcony|stairwell|hallway|entrance)\b/g, ' ')
    .replace(/\b(rauchmelder|brandmelder|feueralarm)\b/g, ' ');
  if (has(withoutAlarm, /\b(fire|smoke|smoking|flames|burning|rauch|feuer|brennt)\b/)) {
    return hit({ category: 'fire', emergency: true, urgency: 'immediate', safety_actions: CATEGORY_SAFETY.fire, notify: ['tenant_text', 'manager_alert'], summary_en: 'Smoke or fire in the building', reasoning: 'Fire and smoke are always an emergency under the company rules.' });
  }
  // A person trapped in the cabin. "The elevator is stuck" with nobody in it, and "give me a lift", are not this.
  const inElevator = /(elevator|aufzug|\b(in|inside) (the |a )?lift\b)/;
  const personTrapped = /(trapped|eingeschlossen|eingesperrt)/.test(text)
    || (/\b(stuck|stecke|stecken|steckt)\b/.test(text)
      && /\b(someone|somebody|person|people|neighbor|neighbour|child|children|jemand|nachbar\w*|i am stuck|i'm stuck|we are stuck|we're stuck|ich stecke|wir stecken)\b/.test(text));
  const insideStopped = /\b(i am|i'm|we are|we're|(someone|somebody) is|people are)\b.{0,20}\binside\b/.test(text) && /\b(stopped|stuck|broken|not moving|won't (move|open))\b/.test(text);
  if (has(text, inElevator) && (personTrapped || insideStopped)) {
    return hit({ category: 'elevator_stuck', emergency: true, urgency: 'immediate', safety_actions: CATEGORY_SAFETY.elevator_stuck, notify: ['tenant_text', 'manager_alert'], summary_en: 'A person is stuck in the elevator', reasoning: 'A person trapped in the elevator is an emergency under the company rules.' });
  }
  const tap = has(text, /(tap|faucet|wasserhahn|hahn|toilet|wc|spülung)/) && has(text, /(drip|tropf|runs|rinnt)/);
  const spreading = has(text, /(floor|boden|wall|wand|ceiling|decke|burst|geplatzt|flood|überschwemm)/) || affectsBelow;
  if (tap && !spreading) {
    return hit({ contractor_trade: 'plumber', summary_en: 'Dripping tap, no damage', reasoning: 'A dripping tap without spreading water waits for the next working day under the company rules.' });
  }
  // A bill or no hot water is not water damage. A floor or a wall in that sentence is a place, not a leak.
  const activeLeak = /(\bleak|\bburst|\bflood(?:ing|ed|s)?\b|drip|\bpipe|everywhere|pouring|gushing|spraying|coming out|running out|keeps coming|overflow|tropf|geplatzt|undicht|überall|überschwemm|rohr)/;
  const wetPlace = /(floor|boden|wall|wand|ceiling|decke|under (the|my|our) (sink|kitchen))/;
  if (has(text, /(bill|invoice|rechnung|abrechnung)/) && !has(text, activeLeak)) {
    return hit({ category: 'general_question', summary_en: 'Question about a bill', reasoning: 'A billing question waits for the office on the next working day.' });
  }
  if (has(text, /(hot water|warm water|warmwasser|warmes wasser)/) && !has(text, activeLeak)) {
    return hit({ contractor_trade: 'plumber', summary_en: 'No hot water', reasoning: 'No hot water is a repair for the next working day under the company rules.' });
  }
  // No water at all is a repair. Any sign of a leak or of wet floors in the same report still makes it an emergency.
  const noWater = /\b(no|without any) (running |cold |tap )?water\b|\bwater (isn't|is not|doesn't|does not|won't|stopped) (com|run|flow|work)\w*|\bkein wasser\b/;
  const realLeak = /(\bleak|\bburst|\bflood|drip|\bpipe|everywhere|pouring|gushing|spraying|overflow|tropf|geplatzt|undicht|rohr)/;
  if (has(text, noWater) && !has(text, realLeak) && !has(text, wetPlace)) {
    return hit({ contractor_trade: 'plumber', summary_en: 'No running water', reasoning: 'No running water is a repair for the next working day under the company rules.' });
  }
  const strongLeak = has(text, /(burst pipe|break in the (water )?pipe|pipe (has )?burst|pipe is leaking|leaking pipe|\bleak|\bburst|\bflood(?:ing|ed|s)?\b|overflow|rohrbruch|undicht|geplatzt|überschwemm)/);
  if ((has(text, /(water|wasser)/) && (has(text, activeLeak) || has(text, wetPlace))) || strongLeak) {
    return hit({
      category: 'water_damage',
      emergency: true,
      urgency: 'immediate',
      safety_actions: CATEGORY_SAFETY.water_damage,
      contractor_trade: 'plumber',
      notify: ['tenant_text', ...(affectsBelow ? ['neighbor_below'] : []), 'insurance_report', 'owner_email'],
      affects_other_unit: affectsBelow,
      summary_en: affectsBelow ? 'Water is leaking in the apartment and is probably reaching the apartment below' : 'Water is leaking in the apartment',
      reasoning: 'Running water outside office hours is an emergency under the company rules.',
    });
  }
  if (has(text, BREAK_IN)) {
    return hit({ category: 'break_in', emergency: true, urgency: 'immediate', safety_actions: CATEGORY_SAFETY.break_in, contractor_trade: 'locksmith', notify: ['tenant_text', 'insurance_report', 'manager_alert'], summary_en: 'Break-in at the apartment', reasoning: 'A break-in is an emergency under the company rules.' });
  }
  if (has(text, /(locked out|lock(ed)? (myself|herself|himself|themselves|ourselves) out|locked myself|lost my keys?|keys? (is|are) (still )?inside|ausgesperrt|schlüssel|schluessel)/)) {
    return hit({ category: 'locked_out', emergency: true, urgency: 'immediate', contractor_trade: 'locksmith', tenant_pays: true, summary_en: 'Tenant locked out of the apartment', reasoning: 'Being locked out is an emergency under the company rules, and the tenant pays the locksmith.' });
  }
  if (has(text, /(heating|\bheater|no heat\b|heizung|radiator|heizkörper)/)) {
    const degrees = /(?<![\d.,])(\d{1,2}(?:[.,]\d+)?)\s*(°|grad|degrees)/.exec(text);
    const spelledCold = /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen) degrees\b/.test(text) && !/\b(twenty|thirty)[ -]\w+ degrees\b/.test(text);
    const cold = (degrees && Number(degrees[1].replace(',', '.')) < 15) || spelledCold || has(text, /(freezing|eiskalt|no heat)/);
    return hit({ category: 'heating_failure', emergency: Boolean(cold), urgency: cold ? 'immediate' : 'next_working_day', contractor_trade: 'plumber', summary_en: 'Heating failure', reasoning: cold ? 'A heating failure below 15 C is an emergency under the company rules.' : 'A heating problem above 15 C waits for the next working day.' });
  }
  if (has(text, /(power|strom|socket|steckdose|electric|sparks|funken|fuse|sicherung)/)) {
    return hit({ category: 'electrical', safety_actions: CATEGORY_SAFETY.electrical, contractor_trade: 'electrician', summary_en: 'Electrical fault', reasoning: 'An electrical fault without danger waits for the office on the next working day.' });
  }
  return base;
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
  out.emergency = ALWAYS_EMERGENCY.has(out.category) || (Boolean(out.emergency) && EMERGENCY_CATEGORIES.has(out.category));
  if (out.category === 'fraud_attempt') {
    out.emergency = false;
    out.contractor_trade = 'none';
  }
  return out;
}

// The agent's classification from the call against the company rules. The rules always win where they matched:
// the agent may only add that another unit is affected. Where no rule matched, the agent decides within the checks.
export function mergeClassification(agent, rules) {
  const given = agent || {};
  let out;
  if (rules.matched) {
    out = { ...rules, safety_actions: [...rules.safety_actions], notify: [...rules.notify] };
  } else {
    out = normalizeClassification(given, rules);
    if (CATEGORY_TRADE[out.category]) out.contractor_trade = CATEGORY_TRADE[out.category];
    if (out.emergency && !out.safety_actions.length) out.safety_actions = [...(CATEGORY_SAFETY[out.category] || [])];
    if (out.category === 'locked_out') out.tenant_pays = true;
    if (out.category !== rules.category) out.notify = ['tenant_text'];
  }
  if (given.affects_other_unit === true) out.affects_other_unit = true;
  if (ALWAYS_EMERGENCY.has(out.category)) {
    out.emergency = true;
    out.urgency = 'immediate';
    out.contractor_trade = 'none';
    out.safety_actions = [...new Set([...CATEGORY_SAFETY[out.category], ...out.safety_actions])];
  }
  if (out.affects_other_unit && out.category === 'water_damage' && !out.notify.includes('neighbor_below')) out.notify = [...out.notify, 'neighbor_below'];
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

  const handleNow = c.emergency && (!officeOpen || c.urgency === 'immediate');
  if (handleNow && contractor) {
    add('call_contractor', `Call ${c.contractor_trade}: ${shortName(contractor.company)}`, 'Emergency outside office hours', { contractorId: contractor.id });
    if (c.tenant_pays && tenant) add('cost_warning', `Tell ${tenant.name} the callout cost`, `${shortName(contractor.company)} charges ${euros(contractor.callout_eur)}, paid by the tenant`);
    if (tenant) add('notify_tenant', `Text ${tenant.name} the arrival time`, 'Tenant waits for help');
  } else if (!c.emergency) {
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
  if (building && INSURED_CATEGORIES.has(c.category)) {
    const why = c.category === 'water_damage' ? building.insurance.rule : 'Insured damage, the insurer wants an early report';
    add('insurance_report', `Damage report to ${shortName(building.insurance.insurer)}`, why, { needsApproval: true });
  }
  if (c.emergency && ALERT_CATEGORIES.has(c.category)) add('manager_alert', 'Alert the manager now', 'Danger to people, the manager hears at once');
  if (c.emergency || c.notify.includes('manager_alert')) add('manager_summary', 'Morning summary for the manager', 'Company rule for after-hours cases');
  return actions;
}
