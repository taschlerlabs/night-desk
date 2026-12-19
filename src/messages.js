// Every text the system writes, always in English. Facts come from the case and the building file, never from a model.
import { categoryLabel, clockTime, euros, insuredDamage, shortName, viennaParts } from './rules.js';

// The demo data has no gender field, so titles come from the invented first names.
const TITLES = { nikolas: 'Mr.', matthias: 'Mr.', lena: 'Ms.', eva: 'Ms.', mehmet: 'Mr.', thomas: 'Mr.' };
const surname = (person) => person.name.split(' ').slice(-1)[0];
const formal = (person) => {
  if (person.name.startsWith('Dr.')) return `Dr. ${surname(person)}`;
  const title = TITLES[person.name.split(' ')[0].toLowerCase()];
  return title ? `${title} ${surname(person)}` : person.name;
};
const unitShort = (unit) => String(unit || '').split(',')[0];
const street = (address) => address.split(',')[0];

const greeting = (date) => {
  const { hour } = viennaParts(date);
  if (hour >= 5 && hour < 12) return 'Good morning';
  if (hour >= 12 && hour < 18) return 'Good afternoon';
  // The middle of the night is not an evening.
  if (hour >= 18) return 'Good evening';
  return 'Hello';
};

const REPORT_OF = { plumber: "the plumber's report", locksmith: "the locksmith's report", electrician: "the electrician's report" };
const reportOf = (contractor) => REPORT_OF[contractor?.trade] || "the contractor's report";

// The safety steps as the insurance report names them.
const SAFETY_ADVICE = {
  close_local_valve: 'to close the shut-off valve under the sink',
  close_main_valve: 'to close the main water valve',
  close_main_valve_if_needed: 'to close the main water valve if the water kept coming',
  avoid_electrics: 'to stay away from anything electrical near the water',
  take_photos: 'to take photos',
  leave_building: 'to leave the apartment',
  call_112: 'to call 112',
  call_ambulance: 'to call an ambulance',
  power_off: 'to switch off the power if it was safe',
  ventilate_no_flames: 'to open the windows',
  stay_outside: 'to wait outside',
};

// The report says only what the transcript shows (recordedSafety in transcript.js), never what was planned.
function immediateAction({ advised = [], closedLocal, closedMain } = {}, who) {
  const valves = [closedLocal && 'a shut-off valve', closedMain && 'the main water valve'].filter(Boolean);
  return [
    advised.length ? `On the call, we told ${who} ${listOf(advised.map((code) => SAFETY_ADVICE[code]))}.` : '',
    valves.length ? `${who[0].toUpperCase()}${who.slice(1)} reported closing ${listOf(valves)}.` : '',
  ].filter(Boolean).join(' ') || 'None recorded';
}
const listOf = (items) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0] || '');
const sentence = (text) => {
  const t = String(text || '').trim();
  return t && !/[.!?]$/.test(t) ? `${t}.` : t;
};
const dayMonth = (date) => new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Vienna', month: 'long', day: 'numeric' }).format(date);
const dayMonthYear = (date) => new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Vienna', month: 'long', day: 'numeric', year: 'numeric' }).format(date);

export function tenantEtaText({ company, contractor, etaMinutes, arrival, building, water }) {
  const valve = water ? ` If water keeps coming, the main water valve is here: ${building.main_water_valve}.` : '';
  return `${company.name}: ${shortName(contractor.company)} is on the way and will be with you at about ${arrival}, in around ${etaMinutes} minutes.${valve}`;
}

export function tenantCostText({ company, contractor }) {
  return `${company.name}: We have called ${shortName(contractor.company)} for you. Please note that when they open your door, you pay the ${euros(contractor.callout_eur)} callout fee and ${euros(contractor.hourly_eur)} per hour of work yourself.`;
}

// After a refusal, no answer or a call without a time, in place of the arrival time.
export function tenantNoContractorText({ company, contractor, hadTime }) {
  const news = hadTime ? "can't come after all" : "isn't on the way yet";
  return `${company.name}: ${shortName(contractor.company)} ${news}. The property manager has been alerted to find another firm.`;
}

// The case got more serious during the call, so an earlier text may be wrong.
export function tenantRaisedText({ company, caseRecord, replaces }) {
  const what = caseRecord.emergency ? 'We are treating your report as an emergency now.' : 'We have alerted the property manager about your report.';
  return [`${company.name}: ${what}`, caseRecord.safety.join(' '), replaces ? 'This replaces our earlier message.' : ''].filter(Boolean).join(' ');
}

export function tenantTicketText({ company, opening }) {
  return `${company.name}: We have logged your request. Because it is not an emergency, our office will take care of it on ${opening.en} and get back to you.`;
}

export function neighborWarningText({ company, neighbor, caller, now, plumberCalled }) {
  const help = plumberCalled ? ' A plumber has already been called.' : '';
  return `${company.name}: ${greeting(now)}, ${formal(neighbor)}. Water is leaking in the apartment above you, ${unitShort(caller.unit)}. Please check your ceiling and walls for water coming through, and keep away from any wet outlets.${help} If water comes into your apartment, please call us back at this number.`;
}

// The contractor declined, did not answer or gave no time.
const noContractor = (caseRecord) => Boolean(caseRecord.actions?.some((a) => a.kind === 'call_contractor' && a.state === 'failed'));

export function ownerEmail({ company, caseRecord, building, tenant, contractor, estimate, ownerLimit }) {
  const owner = building.owner;
  const created = new Date(caseRecord.createdAt);
  const caller = tenant ? `our tenant ${tenant.name} called us from ${unitShort(tenant.unit)}` : 'a tenant called us';
  let firm = 'We are arranging a contractor.';
  if (contractor) {
    const name = shortName(contractor.company);
    if (caseRecord.eta) firm = `${name} is on the way and will arrive at about ${caseRecord.eta.arrival}.`;
    else firm = noContractor(caseRecord) ? `${name} isn't coming tonight, so we are looking for another firm.` : `We have called ${name}.`;
  }
  const body = [
    `Dear ${formal(owner)},`,
    '',
    `On ${dayMonth(created)} at ${clockTime(created)}, ${caller}. ${sentence(caseRecord.summaryEn)} ${firm}`,
    '',
    `Our first estimate is about ${euros(estimate)}, which is over the ${euros(ownerLimit)} threshold you set for updates. We are reporting the damage to ${shortName(building.insurance.insurer)} under policy ${building.insurance.policy}, which has a deductible of ${euros(building.insurance.deductible_eur)}.`,
    '',
    `I will send you the exact costs as soon as we have ${reportOf(contractor)}.`,
    '',
    'Best regards,',
    company.manager,
    company.name,
  ].join('\n');
  return {
    to: owner.email,
    subject: `${categoryLabel(caseRecord.category)} in ${tenant ? unitShort(tenant.unit) : 'your building'}, ${street(building.address)}`,
    body,
  };
}

export function insuranceReport({ company, caseRecord, building, tenant, contractor }) {
  const created = new Date(caseRecord.createdAt);
  const units = [tenant?.unit, caseRecord.neighborUnit].filter(Boolean).map(unitShort);
  const report = reportOf(contractor);
  const lines = [
    ['Insurer', shortName(building.insurance.insurer)],
    ['Policy number', building.insurance.policy],
    ['Reported by', `${company.name}, on behalf of the owner`],
    ['Property', building.address],
    ['Affected units', units.length ? units.join(' and ') : 'Common areas'],
    ['Type of damage', insuredDamage(caseRecord.problems || [caseRecord.category]).join(' and ') || 'Other damage'],
    ['Discovered on', `${dayMonthYear(created)} at ${clockTime(created)}`],
    ['Discovered by', tenant ? `${tenant.name}, tenant` : 'Caller'],
    ['Description', sentence(caseRecord.summaryEn)],
    ['Immediate action', immediateAction(caseRecord.safetyRecord, tenant ? 'the tenant' : 'the caller')],
    ['Contractor', contractor && !noContractor(caseRecord) ? `${shortName(contractor.company)}${caseRecord.eta ? `, on site from about ${caseRecord.eta.arrival}` : ''}` : 'Not yet assigned'],
    ['Deductible under the policy', euros(building.insurance.deductible_eur)],
    ['Documents', tenant && caseRecord.safetyRecord?.advised.includes('take_photos') ? `Photos from the tenant and ${report} to follow` : `${report[0].toUpperCase()}${report.slice(1)} to follow`],
  ];
  return {
    to: shortName(building.insurance.insurer),
    subject: `Damage report, policy ${building.insurance.policy}, ${street(building.address)}`,
    body: lines.map(([k, v]) => `${k}: ${v}`).join('\n'),
  };
}

export function managerSummary({ company, caseRecord, tenant, building, contractor }) {
  const where = building ? `${street(building.address)}${tenant ? `, ${unitShort(tenant.unit)} (${tenant.name})` : ''}` : 'an unknown address';
  return [
    `Good morning, ${company.manager.split(' ')[0]}. ${categoryLabel(caseRecord.category)} at ${where}.`,
    sentence(caseRecord.summaryEn),
    contractor && caseRecord.eta ? `${shortName(contractor.company)} confirmed arrival at about ${caseRecord.eta.arrival}.` : '',
    contractor && !caseRecord.eta && noContractor(caseRecord) ? `${shortName(contractor.company)} did not confirm an arrival time, please follow up.` : '',
    caseRecord.actions.some((a) => a.state === 'waiting_approval') ? 'Drafts are waiting for your approval.' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

export function fraudAlert({ caseRecord, knownContractor }) {
  const callback = knownContractor
    ? `Call ${shortName(knownContractor.company)} back on the number on file, ${knownContractor.phone}, before changing anything.`
    : 'Call the company back on the number on file before changing anything.';
  return `A caller on ${caseRecord.callerPhone || 'an unknown number'} asked to change bank details. Nothing was changed. ${callback}`;
}

// The contractor declined, did not answer or gave no time: what the manager has to know at once.
export function contractorAlert({ caseRecord, problem, approved = false }) {
  const where = [caseRecord.building?.address, caseRecord.tenant?.unit].filter(Boolean).join(', ');
  return `${caseRecord.contractor.company} ${problem}. ${caseRecord.categoryLabel} at ${where}. Please find another firm.${approved ? ' A draft you already approved may still name this firm.' : ''}`;
}
