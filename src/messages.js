import { categoryLabel, clockTime, shortName, viennaParts } from './rules.js';

// Every text the system writes, always in English. Facts come from the case and the building file, never from a model.

const SENDER = 'Danube View Property Management';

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

// What the caller was talked through on the phone, for the insurance report.
const SAFETY_DONE = {
  close_local_valve: 'closing the shut-off valve',
  close_main_valve: 'closing the main water valve',
  avoid_electrics: 'keeping clear of outlets',
  take_photos: 'taking photos',
  leave_building: 'leaving the apartment',
  call_112: 'calling 112',
  ventilate_no_flames: 'opening the windows with no open flame',
  stay_outside: 'waiting outside',
};
const listOf = (items) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : items[0] || '');
const sentence = (text) => {
  const t = String(text || '').trim();
  return t && !/[.!?]$/.test(t) ? `${t}.` : t;
};
const dayMonth = (date) => new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Vienna', month: 'long', day: 'numeric' }).format(date);
const dayMonthYear = (date) => new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Vienna', month: 'long', day: 'numeric', year: 'numeric' }).format(date);

export function tenantEtaText({ contractor, etaMinutes, arrival, building, water }) {
  const valve = water ? ` If water keeps coming, the main water valve is here: ${building.main_water_valve}.` : '';
  return `${SENDER}: ${shortName(contractor.company)} is on the way and will be with you at about ${arrival}, in around ${etaMinutes} minutes.${valve}`;
}

export function tenantCostText({ contractor }) {
  return `${SENDER}: We have called ${shortName(contractor.company)} for you. Please note that when they open your door, you pay the EUR ${contractor.callout_eur} callout fee and EUR ${contractor.hourly_eur} per hour of work yourself.`;
}

export function tenantTicketText({ opening }) {
  return `${SENDER}: We have logged your request. Because it is not an emergency, our office will take care of it on ${opening.en} and get back to you.`;
}

export function neighborWarningText({ neighbor, caller, now, plumberCalled }) {
  const help = plumberCalled ? ' A plumber has already been called.' : '';
  return `${SENDER}: ${greeting(now)}, ${formal(neighbor)}. Water is leaking in the apartment above you, ${unitShort(caller.unit)}. Please check your ceiling and walls for water coming through, and keep away from any wet outlets.${help} If water comes into your apartment, please call us back at this number.`;
}

export function ownerEmail({ caseRecord, building, tenant, contractor, estimate, ownerLimit }) {
  const owner = building.owner;
  const created = new Date(caseRecord.createdAt);
  const caller = tenant ? `our tenant ${tenant.name} called us from ${unitShort(tenant.unit)}` : 'a tenant called us';
  let firm = 'We are arranging a contractor.';
  if (contractor) {
    firm = caseRecord.eta
      ? `${shortName(contractor.company)} is on the way and will arrive at about ${caseRecord.eta.arrival}.`
      : `We have called ${shortName(contractor.company)}.`;
  }
  const body = [
    `Dear ${formal(owner)},`,
    '',
    `On ${dayMonth(created)} at ${clockTime(created)}, ${caller}. ${sentence(caseRecord.summaryEn)} ${firm}`,
    '',
    `Our first estimate is about EUR ${estimate}, which is over the EUR ${ownerLimit} threshold you set for updates. We are reporting the damage to ${shortName(building.insurance.insurer)} under policy ${building.insurance.policy}, which has a deductible of EUR ${building.insurance.deductible_eur}.`,
    '',
    `I will send you the exact costs as soon as we have ${reportOf(contractor)}.`,
    '',
    'Best regards,',
    'Eva Lindner',
    SENDER,
  ].join('\n');
  return {
    to: owner.email,
    subject: `${categoryLabel(caseRecord.category)} in ${tenant ? unitShort(tenant.unit) : 'your building'}, ${street(building.address)}`,
    body,
  };
}

export function insuranceReport({ caseRecord, building, tenant, contractor }) {
  const created = new Date(caseRecord.createdAt);
  const steps = (caseRecord.safetyCodes || []).map((code) => SAFETY_DONE[code]).filter(Boolean);
  const units = [tenant?.unit, caseRecord.neighborUnit].filter(Boolean).map(unitShort);
  const report = reportOf(contractor);
  const lines = [
    ['Insurer', shortName(building.insurance.insurer)],
    ['Policy number', building.insurance.policy],
    ['Reported by', `${SENDER}, on behalf of the owner`],
    ['Property', building.address],
    ['Affected units', units.length ? units.join(' and ') : 'Common areas'],
    ['Type of damage', caseRecord.category === 'other_repair' ? 'Other damage' : categoryLabel(caseRecord.category)],
    ['Discovered on', `${dayMonthYear(created)} at ${clockTime(created)}`],
    ['Discovered by', tenant ? `${tenant.name}, tenant` : 'Caller'],
    ['Description', sentence(caseRecord.summaryEn)],
    ['Immediate action', steps.length ? `By phone, we guided ${tenant ? 'the tenant' : 'the caller'} through ${listOf(steps)}.` : 'None'],
    ['Contractor', contractor ? `${shortName(contractor.company)}${caseRecord.eta ? `, on site from about ${caseRecord.eta.arrival}` : ''}` : 'Not yet assigned'],
    ['Deductible under the policy', `EUR ${building.insurance.deductible_eur}`],
    ['Documents', tenant ? `Photos from the tenant and ${report} to follow` : `${report[0].toUpperCase()}${report.slice(1)} to follow`],
  ];
  return {
    to: shortName(building.insurance.insurer),
    subject: `Damage report, policy ${building.insurance.policy}, ${street(building.address)}`,
    body: lines.map(([k, v]) => `${k}: ${v}`).join('\n'),
  };
}

export function managerSummary({ caseRecord, tenant, building, contractor }) {
  const where = building ? `${street(building.address)}${tenant ? `, ${unitShort(tenant.unit)} (${tenant.name})` : ''}` : 'an unknown address';
  return [
    `Good morning, Eva. ${categoryLabel(caseRecord.category)} at ${where}.`,
    sentence(caseRecord.summaryEn),
    contractor && caseRecord.eta ? `${shortName(contractor.company)} confirmed arrival at about ${caseRecord.eta.arrival}.` : '',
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
