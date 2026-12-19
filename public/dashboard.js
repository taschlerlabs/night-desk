// The board: renders the whole state on every push. The server says what happened, this file decides how it reads.
import { api, esc, hasKey, onState, time } from './common.js';

const $ = (id) => document.getElementById(id);
const euros = (amount) => `€${Number(amount).toLocaleString('en-US')}`;
const seenEntries = new Set();
const seenLines = new Set();
const detailsOpen = new Map(); // what somebody opened or closed by hand survives every re-render
const fullMessages = new Set();
let firstRender = true;
let manager = 'The manager';
// What runs the calls, from /api/health: the tenant's model, the plumber's model and the Mazed room.
let models = { tenant: 'Percept 1 on Mazed', plumber: 'Grok Voice on Mazed', reasoning: 'Grok' };
let room = '';
// The plumber call is under way (ringing or talking): it leads the board until the arrival is confirmed.
let plumberLive = false;
// Any call still open: drafts that already wait stay one row each until the calls end.
let callsLive = false;
let plumberChannel = '';
let onCall = [];
let directory = null;
let wasClosed = false;
let wasMorning = false;
// One-shot animations: the board re-renders on every push, so only what is new this render gets `fresh` or `changed`.
let lastCaseId = null;
let lastEta = '';
const lastActionState = new Map();
// The public board is read-only. Buttons show on the machine that runs the server, or with the key in the URL.
let canControl = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) || hasKey;

const STATE_LABEL = { planned: 'Planned', running: 'Running', waiting_approval: 'Approve?', done: 'Done', failed: 'Failed', skipped: 'Skipped' };
const ROLE_LABEL = { caller: 'Tenant', agent: 'Night Desk', contractor: 'Contractor', system: 'System' };
// Until a Mazed call has transcript lines, the board shows what the agent does with its tools as it happens.
const TOOL_LINE = {
  lookup_tenant: 'Looked up the caller',
  open_case_now: 'Opened the case',
  create_case: 'Opened the case',
  call_contractor: 'Is calling the plumber',
  notify_tenant: 'Texted the caller',
  notify_neighbor: 'Warned the neighbor below',
  draft_owner_email: 'Drafted the email to the owner',
  draft_insurance_report: 'Drafted the damage report',
  check_case_status: 'Checked when help arrives',
  log_observation: 'Described what it sees on camera',
  end_call: 'Said goodbye and hung up',
  get_case_brief: 'Read the case brief',
  confirm_arrival: 'Wrote the arrival time to the case',
  report_unavailable: 'Recorded that the plumber cannot come',
};
// Short names for the folded row of done steps.
const SHORT = { safety_steps: 'Safety steps', call_contractor: 'Plumber called', notify_tenant: 'Tenant texted', notify_neighbor: 'Neighbor warned', owner_email: 'Owner email', insurance_report: 'Insurance report', manager_summary: 'Briefing', ticket: 'Ticket', manager_alert: 'Manager alerted', contractor_alert: 'Manager alerted', raised_text: 'Tenant updated', cost_warning: 'Cost warning' };
const CALL_STATUS = { connecting: 'Connecting', answered: 'Connecting', live: 'Live', ended: 'Ended', missed: 'Missed' };

function classifiedLine(by) {
  if (by.source === 'grok') return `Classified by Grok (${esc(by.model)}) in ${(by.ms / 1000).toFixed(1)} s`;
  if (by.source === 'agent') return `Classified on the call by the agent (${esc(by.model || models.reasoning)} reasoning${by.platform === 'mazed' || !by.platform ? ' on Mazed' : ''}), checked against company rules`;
  return `Classified by the company rules${by.note ? `, ${esc(by.note)}` : ''}`;
}

// The news of the moment, right under the headline: calling, the arrival, or what waits for a click.
function renderNews(c, { kind, fresh, waitingDrafts, contractorCall }) {
  if (kind === 'waiting') {
    const names = waitingDrafts.map((a) => (a.kind === 'owner_email' ? 'Owner email' : a.kind === 'insurance_report' ? 'insurance report' : a.label));
    return `<div class="eta waiting ${fresh}">${waitingDrafts.length === 1 ? '1 draft waits' : `${waitingDrafts.length} drafts wait`} for your approval<small>${esc(names.join(' and '))}. Nothing is sent without a click.</small></div>`;
  }
  if (kind === 'arrived') return `<div class="eta ${fresh}">Arrives ${esc(c.eta.arrival)}<small>${esc(c.contractor.company)}, ${c.eta.minutes} minutes, confirmed on the phone</small></div>`;
  if (kind === 'calling') {
    const ringing = contractorCall.detail === 'Ringing';
    const hint = contractorCall.hint ? ` <span class="badge">${esc(contractorCall.hint)}</span>` : '';
    return `<div class="eta calling ${fresh}"><span class="live-dot"></span>${ringing ? `Calling ${esc(c.contractor.company)}` : esc(contractorCall.detail)}<small>${ringing ? `Waiting for ${esc(c.contractor.contact || 'the plumber')} to pick up` : 'Waiting for an arrival time'}${hint}</small></div>`;
  }
  return '';
}

function renderCase(c, state) {
  if (!c) {
    const live = state.calls.find((call) => call.status !== 'ended' && call.status !== 'missed');
    return `<div class="empty idle"><div class="listening ${live ? 'on-call' : ''}"><span class="pulse"></span>${live ? 'On a call' : 'Listening'}</div><strong>${live ? 'Call in progress' : 'Waiting for a call'}</strong><p>${
      live ? 'The case opens as soon as the agent knows what happened.' : 'The office is closed. Night Desk answers every call to the after-hours line.'
    }</p><div class="idle-foot">After-hours line · answered by Night Desk</div></div>`;
  }
  const b = c.building;
  // Three columns: short facts side by side, the valve and the estimate as the only full-width rows.
  const facts = [
    ...(c.tenant
      ? [['Tenant', c.tenant.name], ['Unit', c.tenant.unit]]
      : [['Caller', c.callerPhone || 'Number withheld'], ['Tenant list', 'Not on file']]),
    ...(b ? [['Owner', b.owner], ['Building', b.address, 'early'], ['Insurance', `${b.insurer}, ${b.policy}, ${euros(b.deductible)} deductible`, 'span2 early']] : []),
    ...(b && c.category === 'water_damage' ? [['Main water valve', b.mainValve, 'wide early']] : []),
    ...(c.estimate ? [['Estimate', `About ${euros(c.estimate)}, ${c.estimate > c.ownerLimit ? 'above' : 'within'} the owner's ${euros(c.ownerLimit)} limit`, 'wide early']] : []),
    ...(c.ticketDue ? [['Next step', `Office, ${c.ticketDue.en}`, 'wide']] : []),
  ];
  const contractorCall = c.actions.find((a) => a.kind === 'call_contractor');
  const closedNow = c.status === 'closed';
  // While the plumber call runs, it leads. The drafts step forward once it is over.
  const waitingDrafts = plumberLive && !c.eta ? [] : c.actions.filter((a) => a.state === 'waiting_approval');
  const draftsWaiting = waitingDrafts.length > 0;
  const etaKind = closedNow ? 'closed' : draftsWaiting ? 'waiting' : c.eta ? 'arrived' : contractorCall?.state === 'running' ? 'calling' : '';
  const etaFresh = !firstRender && etaKind && etaKind !== lastEta ? 'fresh' : '';
  lastEta = etaKind;
  const news = renderNews(c, { kind: etaKind, fresh: etaFresh, waitingDrafts, contractorCall });
  const nobodyComes = contractorCall?.state === 'failed';
  const arrivalLine = draftsWaiting && c.eta ? `<div class="arrival-line">${esc(c.contractor.company)} arrives ${esc(c.eta.arrival)}</div>`
    : nobodyComes && !closedNow ? `<div class="arrival-line none">${esc(c.contractor.company)} isn't on the way. The manager has been alerted.</div>` : '';
  // Once the plumber is booked and only drafts wait, orange belongs to the drafts: the emergency steps back to ink.
  const calm = !closedNow && c.eta && draftsWaiting ? 'calm' : '';
  const badge = c.emergency
    ? closedNow ? (nobodyComes ? '<span class="badge outline">Closed</span>' : '<span class="badge outline handled">Emergency handled</span>') : `<span class="badge${calm ? ' outline' : ''}">Emergency</span>`
    : c.flags.includes('fraud') ? '<span class="badge">Fraud alert</span>' : c.needsPerson ? '<span class="badge outline">Manager alerted</span>' : '<span class="badge outline">Not urgent</span>';
  const caseFresh = !firstRender && c.id !== lastCaseId ? 'fresh' : '';
  lastCaseId = c.id;
  // Once help is booked, the card keeps what the rest of the story needs: who, the owner and the estimate.
  const settled = c.eta || closedNow || ['running', 'done', 'failed'].includes(contractorCall?.state) ? 'settled' : '';
  // What the room agent reported seeing on the caller's camera. Only the server's observations, never filled in here.
  const seenText = (c.observations || []).slice(-2).map((o) => cut(o.text, 140)).join('. ');
  const seen = seenText ? `<p class="seen-line"><span>Seen on camera</span>${esc(seenText)}</p>` : '';
  // Under the morning briefing the case shrinks to its headline.
  const brief = closedNow && c.actions.some((a) => a.approvedAt) ? 'brief' : '';
  return `${closedNow ? briefing(c, etaFresh) : ''}<article class="case ${c.emergency || c.flags.length ? 'emergency' : ''} ${calm} ${closedNow ? 'closed' : ''} ${settled} ${brief} ${caseFresh}">
    <div class="case-id">Case ${esc(c.id)} · opened ${time(c.createdAt, false)}</div>
    <div class="case-head">
      <h1 class="case-title">${esc(c.categoryLabel)}</h1>
      ${badge}
      ${c.flags.includes('review') ? '<span class="badge outline review">Manager review</span>' : ''}
    </div>
    <div class="classified">${classifiedLine(c.classifiedBy || {})}</div>
    ${seen}
    ${arrivalLine}
    ${news}
    <p class="case-summary">${esc(c.summaryEn)}</p>
    <dl class="facts">${facts.map(([k, v, wide]) => `<div class="${wide || ''}"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
  </article>`;
}

// What the call's transcript shows about the safety steps, never what was only planned.
function safetyLine(c) {
  const { advised = [], closedLocal, closedMain } = c.safetyRecord || {};
  const who = esc(c.tenant?.name.split(' ')[0] || 'The caller');
  const valve = closedMain ? 'the main water valve' : closedLocal ? 'a shut-off valve' : '';
  return [advised.length && 'Safety steps given on the call', valve && `${who} reported closing ${valve}`].filter(Boolean).join('. ');
}

// The morning briefing: the manager's view of the night once the drafts are approved, built from the case itself.
function briefing(c, fresh) {
  const approved = c.actions.filter((a) => a.approvedAt);
  if (!approved.length) return '';
  const first = manager.split(' ')[0];
  const done = (kind) => c.actions.find((a) => a.kind === kind && a.state === 'done');
  const where = [c.building?.address?.split(',')[0], c.tenant?.unit?.split(',')[0]].filter(Boolean).join(', ');
  const failed = c.actions.some((a) => a.kind === 'call_contractor' && a.state === 'failed');
  const items = [
    `${esc(c.categoryLabel)}${where ? ` at ${esc(where)}` : ''}${c.tenant ? `, reported by ${esc(c.tenant.name)}` : ''}`,
    safetyLine(c),
    c.eta && `${esc(c.contractor.company)} confirmed for ${esc(c.eta.arrival)}`,
    failed && `${esc(c.contractor.company)} did not confirm an arrival time, please follow up`,
    c.eta && done('notify_tenant') && c.tenant && `${esc(c.tenant.name.split(' ')[0])} got the arrival time by text`,
    done('notify_neighbor') && esc(done('notify_neighbor').label.replace(/^Warn the neighbor below: (.*)$/, 'Neighbor below warned, $1')),
    approved.length > 1 ? 'You approved the owner email and the insurance report' : `You approved: ${esc(approved[0].label)}`,
  ].filter(Boolean);
  const lede = failed ? 'One emergency overnight. No contractor confirmed.' : c.emergency ? 'One emergency handled overnight.' : 'One case handled overnight.';
  return `<section class="briefing ${fresh}" aria-label="Morning briefing">
    <div class="briefing-kicker">Morning briefing for ${esc(manager)} · ${time(approved.map((a) => a.approvedAt).sort().at(-1), false)}</div>
    <h2 class="briefing-title">Good morning, ${esc(first)}.</h2>
    <p class="briefing-lede">${lede}</p>
    <ul class="briefing-list">${items.map((t) => `<li>${t}</li>`).join('')}</ul>
  </section>`;
}

// A waiting draft's preview starts with what it says, not with its greeting.
const lead = (body) => String(body).replace(/^(Dear|Hello|Hi|Good (morning|evening))[^\n]*\n+/i, '').trim();
// The preview of a waiting draft starts where the news starts. The report's insurer, policy and sender lines
// repeat the card's title and reason, so its preview starts at the property.
const previewOf = (a) => a.kind === 'insurance_report'
  ? String(a.message.body).split('\n').filter((l) => !/^(Insurer|Policy number|Reported by):/.test(l)).join('\n').trim()
  : lead(a.message.body);
// Card titles say who gets it: "Email to Dr. Thomas Berger", the owner role is in the reason.
const cardLabel = (a) => (a.kind === 'owner_email' ? a.label.replace(/^Email to owner /, 'Email to ') : a.label);
const cardWhy = (c, a) => {
  if (a.kind === 'call_contractor' && plumberChannel === 'mazed') return `Outbound call · ${models.plumber}`;
  if (a.kind === 'insurance_report' && c.building?.policy) return `Policy ${c.building.policy}, ${euros(c.building.deductible)} deductible`;
  if (a.kind === 'owner_email') return estimateWords(a.reason);
  return a.reason;
};
// "Estimate €690 is above the owner's limit of €500" in fewer words.
const estimateWords = (text) => String(text || '').replace(/Estimate (€[\d,]+) is above the owner's limit of (€[\d,]+)\.?/, "$1 is above the owner's $2 limit");

const cut = (text, n) => (String(text).length > n ? `${String(text).slice(0, n - 1).trimEnd()}…` : String(text));

function renderAction(c, a) {
  const waiting = a.state === 'waiting_approval';
  const key = `${a.id}:${waiting ? 'waiting' : 'other'}`;
  const open = detailsOpen.has(key) ? detailsOpen.get(key) : waiting;
  const preview = waiting && !fullMessages.has(a.id) ? 'preview' : '';
  // A waiting draft shows its preview directly: the title already names it.
  const message = a.message && waiting
    ? `<div class="message ${a.message.subject ? '' : 'sms'} ${preview}" data-message="${esc(a.id)}" data-full="${esc(a.message.body)}" ${preview ? 'title="Click to read all"' : ''}>${esc(preview ? previewOf(a) : a.message.body)}</div>`
    : a.message
    ? `<details data-key="${esc(key)}" ${open ? 'open' : ''}><summary>${a.message.subject ? esc(a.message.subject) : 'Text message'}</summary>
        <div class="message ${a.message.subject ? '' : 'sms'} ${preview}" data-message="${esc(a.id)}" data-full="${esc(a.message.body)}" ${preview ? 'title="Click to read all"' : ''}>${esc(preview ? lead(a.message.body) : a.message.body)}</div></details>`
    : '';
  const approve = waiting && canControl ? `<button data-approve="${esc(c.id)}/${esc(a.id)}">Approve</button>` : '';
  const steps = `<details data-key="${esc(key)}" ${detailsOpen.get(key) ? 'open' : ''}><summary>Safety steps for the caller</summary><div class="message">${esc(a.detail)}</div></details>`;
  const before = lastActionState.get(a.id);
  lastActionState.set(a.id, a.state);
  const changed = !firstRender && before !== undefined && before !== a.state ? 'changed' : '';
  const held = waiting && ((plumberLive && !c.eta) || callsLive) ? 'held' : '';
  return `<li class="action ${esc(a.state)} ${changed} ${held}">
    <span class="state">${STATE_LABEL[a.state] || esc(a.state)}</span>
    <span class="label">${esc(cardLabel(a))}</span>
    ${approve}
    <span class="why">${esc(cardWhy(c, a))}${a.hint && a.state === 'running' ? ` <span class="badge">${esc(a.hint)}</span>` : ''}</span>
    ${a.detail && a.kind !== 'safety_steps' && a.detail !== 'Ringing' ? `<span class="detail">${esc(a.detail)}</span>` : ''}
    ${waiting ? '<span class="by">Drafted by Night Desk</span>' : ''}
    ${a.kind === 'safety_steps' ? steps : message}
  </li>`;
}

// The plan arrives as one "Planned: ..." entry per step within a second. The timeline shows it as one line, since the
// action list on the left already shows every step with its state.
// The plan in plain words: "call plumber, warn neighbor, text tenant, 2 drafts, briefing".
// Short timeline titles; the long version moves to the subline.
function shortTitle(title, { reason, actor, policy } = {}) {
  title = String(title || '');
  const time = title.match(/\b(\d{1,2}:\d{2})\b/)?.[1];
  const rules = [
    // Only the contractor's arrival line. "Grok confirmed: …" is the triage check and must stay as written.
    [/ of .+ confirmed: /, () => `Plumber confirmed${time ? `: about ${time}` : ''}`, () => {
      const [, who, company] = title.match(/^(.+?) of (.+?) confirmed: /) || [];
      const mins = title.match(/\((\d+) minutes?\)/)?.[1];
      return [who && `${who}, ${company}`, mins && `on site in ${mins} minutes`].filter(Boolean).join(', ') || null;
    }],
    [/ picked up$/, () => 'Plumber picked up', () => title.replace(/ picked up$/, '').replace(/ of /, ', ')],
    [/^Mazed is dialing the plumber/, () => 'Night Desk phones the plumber', () => models.plumber],
    [/^Calling /, () => 'Night Desk phones the plumber', () => title.replace(/^Calling /, '')],
    [/^Seen on camera: /, () => 'Seen on camera', () => [title.replace(/^Seen on camera: /, ''), clean(reason)].filter(Boolean).join(' · ')],
    [/^Neighbor below warned: /, () => 'Neighbor warned', () => title.replace(/^Neighbor below warned: /, '')],
    [/^Case ND-\d+: /, () => `Case opened: ${title.replace(/^Case ND-\d+: /, '').toLowerCase()}`],
    [/^Draft ready: Email to owner/, () => 'Draft ready: owner email', () => estimateWords(clean(reason))],
    [/^Draft ready: Damage report/, () => 'Draft ready: insurance report', () => (policy ? `Policy ${policy}` : null)],
    [/^Approved: Email to owner/, () => 'Approved: owner email', () => `Approved by ${actor || manager}`],
    [/^Approved: Damage report/, () => 'Approved: insurance report', () => `Approved by ${actor || manager}`],
    [/^Arrival time texted to /, () => 'Arrival time texted', () => `To ${title.replace(/^Arrival time texted to /, '')}`],
    [/^Morning summary written/, () => `Briefing for ${manager.split(' ')[0]} drafted`],
  ];
  for (const [re, make, detail] of rules) if (re.test(title)) return { title: make(), detail: detail ? detail() : clean(reason) };
  return { title, detail: null };
}
// A subline drops the approval note the band already says.
const clean = (text) => String(text || '').replace(/\.? ?Waits for the manager's approval\.?$/, '').trim() || null;

function planWords(steps) {
  const words = [];
  let drafts = 0;
  for (const step of steps) {
    if (/^Safety steps/i.test(step)) words.push('safety steps');
    else if (/^Call /i.test(step)) words.push(`call ${step.match(/^Call (\w+)/i)[1].toLowerCase()}`);
    else if (/^Warn the neighbor/i.test(step)) words.push('warn neighbor');
    else if (/^Text /i.test(step)) words.push('text tenant');
    else if (/^(Email to owner|Damage report)/i.test(step)) drafts += 1;
    else if (/^Morning summary/i.test(step)) words.push('briefing');
    else if (/^Ticket/i.test(step)) words.push('ticket');
    else words.push(step.split(':')[0].toLowerCase());
  }
  if (drafts) words.splice(words.includes('briefing') ? words.indexOf('briefing') : words.length, 0, drafts === 1 ? '1 draft' : `${drafts} drafts`);
  return words.join(', ');
}

function groupPlans(entries) {
  const out = [];
  for (const e of entries) {
    const prev = out.at(-1);
    const isStep = e.kind === 'plan' && e.title.startsWith('Planned: ');
    if (isStep && prev?.steps && prev.caseId === e.caseId && Math.abs(new Date(e.at) - new Date(prev.at)) < 2000) prev.steps.push(e.title.slice(9));
    else out.push(isStep ? { ...e, steps: [e.title.slice(9)] } : e);
  }
  return out;
}

// Housekeeping steps read as compact one-liners, so the decisions stand out.
const HOUSEKEEPING = /^(Caller identified|Incoming |Mazed call resumed|.* picked up$|.* ended$|Mazed call finished$)/;

const since = (at, start) => {
  const s = Math.max(0, Math.round((new Date(at) - start) / 1000));
  return s < 60 ? `+${s} s` : `+${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function renderTimeline(entries, c) {
  const caseId = c?.id;
  const scoped = entries.filter((e) => !caseId || !e.caseId || e.caseId === caseId).slice(-80);
  const relevant = groupPlans(scoped).reverse();
  if (!relevant.length) {
    const d = directory ? `<span class="hint">Company rules and building files loaded: ${directory.buildings} buildings, ${directory.tenants} tenants, ${directory.contractors} contractors.</span>` : '';
    const ghosts = ['Identify the caller', 'Classify the emergency', 'Call the contractor'].map((t) => `<li class="entry ghost"><div class="time">--:--</div><div class="body"><div class="title">${t}</div></div></li>`).join('');
    return `${ghosts}<li class="timeline-empty">Every step Night Desk takes appears here, with its time and the reason.${d}</li>`;
  }
  const start = new Date(scoped[0].at);
  const morningFrom = scoped.find((e) => e.kind === 'clock')?.at;
  const shown = relevant.slice(0, 5);
  const folded = relevant.length - shown.length;
  const rows = shown
    .map((e, index) => {
      const fresh = !firstRender && !seenEntries.has(e.id);
      seenEntries.add(e.id);
      const when = `<div class="time">${time(e.at)}<span class="since">${morningFrom && e.at >= morningFrom ? 'next morning' : since(e.at, start)}</span></div>`;
      const plan = e.steps?.length > 1;
      const short = plan ? null : shortTitle(e.steps ? `Planned: ${e.steps[0]}` : e.title, { reason: e.reason, actor: e.actor, policy: c?.building?.policy });
      const title = plan ? `Plan ready: ${e.steps.length} steps` : short.title;
      const reason = plan ? planWords(e.steps) : short.detail || e.reason;
      const isPlan = plan ? 'plan' : '';
      // A shortened title keeps its long form on the subline, including housekeeping such as "picked up".
      const quiet = !plan && !short?.detail && HOUSEKEEPING.test(title);
      return `<li class="entry kind-${esc(e.kind)} ${quiet ? 'quiet' : ''} ${isPlan} ${index === 0 ? 'newest' : ''} ${fresh ? 'fresh' : ''}">${when}
        <div class="body"><div class="title">${esc(title)}</div>${reason && !quiet ? `<div class="reason">${esc(reason)}</div>` : ''}</div>
      </li>`;
    })
    .join('');
  return rows + (folded ? `<li class="entry folded"><div class="time"></div><div class="body"><div class="title">+${folded} earlier ${folded === 1 ? 'step' : 'steps'}</div></div></li>` : '');
}

const mmss = (ms) => {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
};
// A call still running gets data-start, so the 1 s tick below counts it up between server pushes.
const duration = (call) => {
  const start = new Date(call.startedAt || Date.now() + clockOffset).getTime();
  if (call.endedAt) return mmss(new Date(call.endedAt) - start);
  const live = call.startedAt ? ` data-start="${start}"` : '';
  return `<span class="elapsed"${live}>${mmss(Date.now() + clockOffset - start)}</span>`;
};

// A phone number as the public board shows it, in the form of src/privacy.js: prefix and the last two digits.
// A number that is already masked, or not a phone number, is left unchanged.
function maskPhone(n) {
  const value = String(n || '');
  if (!value || value.includes('•')) return value;
  return value.replace(/(?<![\w.:/+-])(?:\+\d|0\d)(?:[ /-]?\d){6,14}(?!\d)/g, (match) => {
    const digits = match.replace(/\D/g, '');
    const head = match.startsWith('+') ? `+${digits.slice(0, 2)} ${digits.slice(2, 5)}` : digits.slice(0, 4);
    return `${head} ••• •• ${digits.slice(-2)}`;
  });
}

function renderCallsAndMessages(calls, c) {
  const open = calls.filter((call) => ['live', 'ringing', 'connecting', 'answered'].includes(call.status));
  const waiting = c ? c.actions.filter((a) => a.state === 'waiting_approval') : [];
  // Once the calls have ended, the column becomes "what needs you and what was sent".
  const settled = c && !open.length;
  const needsYou = settled && waiting.length ? `<h3 class="group-title attention">Waiting for you</h3><ol class="actions in-calls">${waiting.map((a) => renderAction(c, a)).join('')}</ol>` : '';
  // Messages sent show once nothing waits any more: first what needs a click, then what went out.
  const sent = c && !(settled && waiting.length)
    ? c.actions
        // While calls are live, only the tenant's arrival text shows, cut to three lines; the rest once the calls end.
        .filter((a) => (open.length ? ['notify_tenant'] : ['notify_tenant', 'notify_neighbor']).includes(a.kind) && a.state === 'done' && a.message?.body)
        // The newest text shows in full (the valve location is the point of it); older ones are cut to three lines.
        .map((a, i, list) => ({ a, cutShort: open.length && i !== list.length - 1 }))
        .map(({ a, cutShort }) => `<div class="sent ${cutShort ? 'brief' : ''}"><div class="sent-head"><b>${esc(a.kind === 'notify_tenant' ? `Text to ${c.tenant?.name || 'the tenant'}` : a.label.replace(/^Warn the neighbor below: /, 'Text to the neighbor below, '))}</b><span>${time(a.updatedAt, false)}</span></div><p class="message sms ${cutShort ? 'preview' : ''}">${esc(a.message.body)}</p></div>`)
        .join('')
    : '';
  const callsHtml = renderCalls(calls, c);
  return needsYou + (sent || settled ? `${needsYou ? '<h3 class="group-title">Calls</h3>' : ''}${callsHtml}${sent ? `<h3 class="group-title">Messages sent</h3>${sent}` : ''}` : callsHtml);
}

function renderCalls(calls, c) {
  if (!calls.length) {
    const list = onCall.length
      ? `<span class="hint">On call tonight</span><ul class="oncall">${onCall.map((o) => `<li><b>${esc(o.contact || o.company)}</b>${o.contact ? `, ${esc(o.company)}` : ''}<span>${esc(o.trade ? o.trade[0].toUpperCase() + o.trade.slice(1) : '')}</span></li>`).join('')}</ul>`
      : '';
    const link = `meet.mazed.ai/${room}`;
    const way = room
      ? `<strong>Call the after-hours line</strong><a class="room-link" href="https://${esc(link)}" target="_blank" rel="noopener">${esc(link)}</a><p>A video call with the Night Desk agent, any time the office is closed.</p>`
      : `<strong>The line is open</strong><p>${canControl ? 'Choose a scenario at the top and click “Run scripted call”.' : 'Calls and texts appear here as they happen.'}</p>`;
    return `<div class="empty call-in"><span class="hint">No calls yet</span>${way}${list}</div>`;
  }
  const open = calls.filter((call) => ['live', 'ringing', 'connecting', 'answered'].includes(call.status));
  const plumberOpen = open.find((call) => call.role === 'contractor');
  // While the plumber is being called, that call leads at the top and the tenant's call keeps its last two lines.
  const ordered = plumberOpen ? [plumberOpen, ...calls.filter((call) => call !== plumberOpen)] : calls;
  return ordered
    .map((call) => {
      const tenantName = c?.tenant && call.caseId === c.id ? c.tenant.name : null;
      const contractor = c?.contractor;
      const name = call.role === 'tenant' ? tenantName || call.from || 'Unknown caller' : contractor?.contact || contractor?.company || call.to || 'Contractor';
      // The AI is named only on the call it carries: Percept 1 with Grok reasoning in the room, Grok Voice on the phone.
      const mazed = call.channel === 'mazed';
      const plain = (m) => String(m || '').replace(/ on Mazed$/, '');
      const voice = mazed ? (call.role === 'tenant' ? `${plain(models.tenant)} + ${plain(models.reasoning)}` : plain(models.plumber)) : '';
      const dir = call.role === 'tenant'
        ? `Tenant · incoming call${voice ? `, ${voice}` : ''}`
        : `Plumber${contractor?.contact ? `, ${contractor.company}` : ''} · outgoing call${voice ? `, ${voice}` : ''}`;
      const isOpen = open.includes(call);
      const ended = ['ended', 'missed'].includes(call.status);
      // A scripted plumber stays "answered" for the whole replay. It is the same replay as a live scripted call.
      const talking = call.status === 'live' || call.status === 'answered';
      const label = talking ? 'Live' : CALL_STATUS[call.status] || call.status;
      const status =
        call.status === 'ringing'
          ? '<span class="ringing">Ringing</span>'
          : `<span class="badge outline">${esc(label)}${talking || ended ? ` · ${duration(call)}` : ''}</span>`;
      const head = `<h3><span class="who">${esc(name)}</span><span class="dir">${esc(dir)}</span>${status}</h3>`;
      if (!isOpen) return `<div class="callbox summary ended">${head}</div>`;
      // Ringing and connecting have no conversation yet. A scripted or phone-page plumber stays "answered"
      // for the whole call, and that call still has lines to show.
      if (call.status !== 'live' && call.status !== 'answered') {
        const number = call.role === 'contractor' && call.to ? `<div class="dialing">${esc(maskPhone(call.to))}</div>` : '';
        return `<div class="callbox lead ${call.role === 'contractor' ? 'outbound' : ''}">${head}${number}</div>`;
      }
      const spoken = call.transcript.filter((l) => l.role !== 'system');
      const roomNote = call.channel === 'mazed' && call.role === 'tenant' && !spoken.length
        ? [{ role: 'system-note', text: `Video call in the Mazed room${room ? ` ${room}` : ''}, ${models.tenant.replace(/ on Mazed$/, '')} sees and speaks with the caller`, tool: true, speaker: 'Mazed' }]
        : [];
      // Repeats in a row (an agent polling for the arrival time) show once.
      const steps = call.channel === 'mazed' && !spoken.length ? (call.tools || []).filter((t, i, all) => t.name !== all[i - 1]?.name).map((t) => ({ role: 'agent', text: TOOL_LINE[t.name] || t.name, tool: true })) : [];
      const all = [...spoken, ...roomNote, ...steps];
      const side = plumberOpen && call !== plumberOpen;
      // The tenant's call keeps two lines while the plumber rings, one while the plumber talks.
      const shown = side ? all.slice(plumberOpen.status === 'ringing' ? -2 : -1) : all;
      const offset = all.length - shown.length;
      const lines = shown
        .map((l, j) => {
          const id = `${call.id}-${offset + j}`;
          const fresh = !firstRender && !seenLines.has(id);
          seenLines.add(id);
          // Mazed names the other side of every call "caller": on the plumber call that is the contractor.
          const speaker = l.role === 'contractor' || (l.role === 'caller' && call.role === 'contractor') ? contractor?.contact || contractor?.company || 'Contractor' : l.role === 'caller' ? tenantName || 'Caller' : ROLE_LABEL[l.role] || l.role;
          return `<p class="line ${esc(l.role)} ${l.tool ? 'tool' : ''} ${fresh ? 'fresh' : ''}"><span class="speaker">${esc(l.speaker || (l.tool ? 'Night Desk · tool' : speaker))}</span><span class="said">${esc(l.text)}</span></p>`;
        })
        .join('');
      return `<div class="callbox focus live ${side ? 'side' : ''} ${call === plumberOpen ? 'outbound' : ''}">${head}${lines ? `<div class="lines">${offset ? `<p class="earlier">${offset} earlier ${offset === 1 ? 'line' : 'lines'}</p>` : ''}${lines}</div>` : ''}</div>`;
    })
    .join('');
}

// Whole bubbles only: when a call's lines do not fit, the oldest ones give way to an "N earlier lines" note.
function fitLines(box) {
  if (!box.clientHeight) return;
  const lines = [...box.querySelectorAll(':scope > .line')];
  if (lines.length < 2 || box.scrollHeight <= box.clientHeight + 1) return;
  let note = box.querySelector(':scope > .earlier');
  const before = note ? Number((note.textContent.match(/\d+/) || [0])[0]) : 0;
  let hidden = 0;
  for (const line of lines.slice(0, -1)) {
    if (box.scrollHeight <= box.clientHeight + 1) break;
    if (!note) {
      note = document.createElement('p');
      note.className = 'earlier';
      box.prepend(note);
    }
    line.remove();
    hidden += 1;
    note.textContent = `${before + hidden} earlier ${before + hidden === 1 ? 'line' : 'lines'}`;
  }
}

function render(state) {
  const c = state.cases.at(-1) || null;
  const calls = c ? state.calls.filter((call) => call.caseId === c.id || c.callIds.includes(call.id)) : state.calls.slice(-1);
  // After the first approval the server's demo clock stands at the next morning (src/rules.js, skipToMorning).
  const morning = Boolean(c?.nextMorning);
  if (morning !== wasMorning) syncClock();
  wasMorning = morning;
  const scriptedRun = state.calls.some((call) => call.channel === 'scripted');
  $('sim').textContent = scriptedRun ? 'Scripted replay · texts simulated' : 'Texts simulated';
  $('sim').classList.toggle('hidden', !state.calls.length);
  plumberChannel = calls.find((call) => call.role === 'contractor')?.channel || '';
  callsLive = calls.some((call) => ['ringing', 'connecting', 'answered', 'live'].includes(call.status));
  plumberLive = calls.some((call) => call.role === 'contractor' && ['ringing', 'connecting', 'answered', 'live'].includes(call.status));
  document.body.classList.toggle('morning', morning);
  $('office').textContent = morning ? 'Next morning' : c ? (c.officeOpen ? 'Office open' : 'Office closed') : $('office').textContent;
  tick();
  $('case').innerHTML = renderCase(c, state);
  const doneSteps = c ? c.actions.filter((a) => a.state === 'done') : [];
  const ORDER = { done: 0, running: 1, waiting_approval: 2, failed: 3, planned: 4, skipped: 5 };
  const ordered = c ? c.actions.map((a, i) => [a, i]).sort(([a, i], [b, j]) => (ORDER[a.state] ?? 4) - (ORDER[b.state] ?? 4) || i - j).map(([a]) => a) : [];
  const doneRow = doneSteps.length > 1
    ? `<li class="action done done-group"><span class="state">Done</span><span class="label">${doneSteps.length} steps done</span><span class="why">${doneSteps.map((a) => esc(SHORT[a.kind] || a.label)).join(' · ')}</span></li>`
    : '';
  // Planned steps beyond the next two fold into one line, as in the timeline.
  const planned = ordered.filter((a) => a.state === 'planned');
  const laterPlanned = planned.length > 3 ? planned.slice(2) : [];
  const plannedRow = laterPlanned.length
    ? `<li class="action planned planned-group"><span class="state">Planned</span><span class="label">+${laterPlanned.length} more</span><span class="why">${laterPlanned.map((a) => esc(SHORT[a.kind] || a.label)).join(' · ')}</span></li>`
    : '';
  const callsOpen = calls.some((call) => ['live', 'ringing', 'connecting', 'answered'].includes(call.status));
  // A ticket, an alert or a night without a contractor has no draft that closes the case: the manager does.
  const closable = c && c.status !== 'closed' && !callsOpen && canControl && (!c.actions.some((a) => a.state === 'waiting_approval') || c.actions.some((a) => a.kind === 'call_contractor' && a.state === 'failed'));
  const closeRow = closable ? `<li class="close-case"><button class="ghost" data-close="${esc(c.id)}">Close case</button></li>` : '';
  const moved = (a) => a.state === 'waiting_approval' && !callsOpen;
  $('actions').innerHTML = c
    ? doneRow + ordered.filter((a) => (doneSteps.length < 2 || a.state !== 'done') && !laterPlanned.includes(a) && !moved(a)).map((a) => renderAction(c, a)).join('') + plannedRow + closeRow
    : '';
  $('actions-title').classList.toggle('hidden', !c);
  // The plan's progress at a glance: one segment per step.
  const doneCount = c ? c.actions.filter((a) => a.state === 'done').length : 0;
  $('progress').classList.toggle('hidden', !c);
  $('progress').innerHTML = c
    ? `<div class="segments">${ordered.map((a) => `<span class="seg ${esc(a.state)}"></span>`).join('')}</div><span class="count">${doneCount} of ${c.actions.length} done</span>`
    : '';
  // The last approval closes the case: back to the top, where the case card says so.
  const closed = c?.status === 'closed';
  if (closed && !wasClosed && !firstRender) $('case').parentElement.scrollTo({ top: 0, behavior: 'smooth' });
  wasClosed = closed;
  $('timeline').innerHTML = renderTimeline(state.timeline, c);
  $('transcript').innerHTML = renderCallsAndMessages(calls, c);
  document.querySelectorAll('#transcript .lines').forEach(fitLines);
  firstRender = false;
}

// Remember what somebody opens or closes by hand. The click comes before the details element toggles.
document.addEventListener('click', (event) => {
  const summary = event.target.closest('details[data-key] > summary');
  if (summary) detailsOpen.set(summary.parentElement.dataset.key, !summary.parentElement.open);
  const preview = event.target.closest('.message.preview');
  if (preview) {
    fullMessages.add(preview.dataset.message);
    preview.classList.remove('preview');
    preview.textContent = preview.dataset.full;
  }
});

document.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-approve]');
  if (!target) return;
  const [caseId, actionId] = target.dataset.approve.split('/');
  target.disabled = true;
  await api(`/api/cases/${caseId}/actions/${actionId}/approve`, {}).catch(() => (target.disabled = false));
});

document.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-close]');
  if (!target) return;
  target.disabled = true;
  await api(`/api/cases/${target.dataset.close}/close`, {}).catch(() => (target.disabled = false));
});

// Two clicks within three seconds, so nobody clears the board by accident.
let resetArmed = null;
const disarm = () => {
  clearTimeout(resetArmed);
  resetArmed = null;
  $('reset').classList.remove('armed');
  $('reset').textContent = 'Reset demo';
};
$('reset').addEventListener('click', async () => {
  if (!resetArmed) {
    $('reset').classList.add('armed');
    $('reset').textContent = 'Click again to reset';
    resetArmed = setTimeout(disarm, 3000);
    return;
  }
  disarm();
  for (const set of [seenEntries, seenLines, fullMessages]) set.clear();
  lastActionState.clear();
  lastCaseId = null;
  lastEta = '';
  detailsOpen.clear();
  $('case').parentElement.scrollTop = 0;
  await api('/api/reset', {});
  syncClock();
});

$('run').addEventListener('click', () => api('/api/demo/run', { scenario: $('scenario').value }).catch(() => {}));

// Presenter mode hides the demo controls (scenario, Run, Reset): ?present=1, or P to toggle.
// The public board never shows them. Approve stays, it is part of the story.
const presentParam = new URLSearchParams(location.search).get('present');
if (presentParam !== null) sessionStorage.setItem('nd-present', presentParam === '0' ? '0' : '1');
const setPresenting = (on) => {
  document.body.classList.toggle('presenting', on);
  sessionStorage.setItem('nd-present', on ? '1' : '0');
};
setPresenting(sessionStorage.getItem('nd-present') === '1');

// Light or dark in one keystroke, to match the screen on the spot.
$('theme').addEventListener('click', () => window.ndToggleTheme());
document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
  const k = event.key.toLowerCase();
  if (k === 't') window.ndToggleTheme();
  if (k === 'p') setPresenting(!document.body.classList.contains('presenting'));
});

async function init() {
  const health = await api('/api/health');
  if (health.models) models = { ...models, ...health.models };
  if (health.room) room = health.room;
  if (Array.isArray(health.onCall)) onCall = health.onCall;
  if (health.directory) directory = health.directory;
  $('mode').textContent =
    health.runMode === 'scripted'
      ? 'Local demo'
      : health.models?.reasoning
        ? `${models.reasoning} + ${models.tenant}`
        : models.tenant;
  $('company').textContent = health.company;
  if (health.manager) manager = health.manager;
  if (health.tenantModel && !health.models) models.tenant = `${health.tenantModel} on Mazed`;
  if (!health.locked) canControl = true;
  for (const id of ['scenario', 'run', 'reset']) $(id).classList.toggle('hidden', !canControl);
  const scenarios = await api('/api/scenarios').catch(() => []);
  $('scenario').innerHTML = scenarios.map((s) => `<option value="${esc(s.id)}">${esc(s.title)}</option>`).join('');
  onState((state) => {
    const c = state.cases.at(-1);
    $('office').dataset.fromCase = c ? '1' : '';
    render(state);
  });
}

// The clock follows the server's demo clock (the story's night), not the real time.
let clockOffset = 0;
const tick = () => {
  $('clock').textContent = new Date(Date.now() + clockOffset).toLocaleTimeString('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit' });
  for (const el of document.querySelectorAll('.elapsed[data-start]')) el.textContent = mmss(Date.now() + clockOffset - Number(el.dataset.start));
};
const syncClock = () =>
  api('/api/clock')
    .then((c) => {
      clockOffset = c.now - Date.now();
      tick();
      if (!$('office').dataset.fromCase) $('office').textContent = c.officeOpen ? 'Office open' : 'Office closed';
    })
    .catch(() => {});
syncClock();
setInterval(syncClock, 10000);
setInterval(tick, 1000);
init();
