import { api, esc, hasKey, onState, time } from './common.js';

const $ = (id) => document.getElementById(id);
const seenEntries = new Set();
const seenLines = new Set();
const detailsOpen = new Map(); // what the presenter opened or closed by hand survives every re-render
const fullMessages = new Set();
let firstRender = true;
let manager = 'The manager';
// What runs the calls, from /api/health: the tenant's model, the plumber's model and the Mazed room.
let models = { tenant: 'Percept 1 on Mazed', plumber: 'Grok Voice on Mazed', reasoning: 'Grok' };
let room = 'night-desk-vision';
// The story's morning: once the manager has approved, the board reads as the next morning (display only).
let morning = false;
let onCall = [];
let directory = null;
let wasClosed = false;
// One-shot animations: the board re-renders on every push, so only what is new this render gets `fresh` or `changed`.
let lastCaseId = null;
let lastEta = '';
const lastActionState = new Map();
// Judges watch the public board read-only. Buttons show on the presenting laptop, or with the key in the URL.
let canControl = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) || hasKey;

const STATE_LABEL = { planned: 'Planned', running: 'Running', waiting_approval: 'Approve?', done: 'Done', failed: 'Failed' };
const ROLE_LABEL = { caller: 'Tenant', agent: 'Night Desk', contractor: 'Contractor', system: 'System' };
// A Mazed call streams no transcript to us, so the board shows what the agent does with its tools as it happens.
const TOOL_LINE = {
  lookup_tenant: 'Looked up the caller',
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
const SHORT = { safety_steps: 'Safety steps', call_contractor: 'Plumber called', notify_tenant: 'Tenant texted', notify_neighbor: 'Neighbor warned', owner_email: 'Owner email', insurance_report: 'Insurance report', manager_summary: 'Briefing', ticket: 'Ticket', manager_alert: 'Manager alerted', cost_warning: 'Cost warning' };
const CALL_STATUS = { connecting: 'Connecting', answered: 'Connecting', live: 'Live', ended: 'Ended', missed: 'Missed' };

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
    ...(b ? [['Owner', b.owner], ['Building', b.address, 'early'], ['Insurance', `${b.insurer}, ${b.policy}, EUR ${b.deductible} deductible`, 'span2 early']] : []),
    ...(b && c.category === 'water_damage' ? [['Main water valve', b.mainValve, 'wide early']] : []),
    ...(c.estimate ? [['Estimate', `About EUR ${c.estimate}, ${c.estimate > c.ownerLimit ? 'above' : 'within'} the owner's EUR ${c.ownerLimit} limit`, 'wide early']] : []),
    ...(c.ticketDue ? [['Next step', `Office, ${c.ticketDue.en}`, 'wide']] : []),
    ...(c.observations?.length ? [['Seen on camera', c.observations.slice(-2).map((o) => cut(o.text, 120)).join(' '), 'wide seen']] : []),
  ];
  const by = c.classifiedBy || {};
  const how =
    by.source === 'grok'
      ? `Classified by Grok (${esc(by.model)}) in ${(by.ms / 1000).toFixed(1)} s`
      : by.source === 'agent'
        ? `Classified on the call by the agent (${esc(by.model || models.reasoning)} reasoning${by.platform === 'mazed' || !by.platform ? ' on Mazed' : ''}), checked against company rules`
        : by.overruled
          ? "Classified by the company rules, the agent's choice was overruled"
          : `Classified by the company rules${by.note ? `, ${esc(by.note)}` : ''}`;
  const contractorCall = c.actions.find((a) => a.kind === 'call_contractor');
  const closedNow = c.status === 'closed';
  // The news of the moment sits right under the headline: calling, arrival, or closed.
  const draftsWaiting = c.actions.some((a) => a.state === 'waiting_approval');
  const etaKind = closedNow ? 'closed' : draftsWaiting ? 'waiting' : c.eta ? 'arrived' : contractorCall?.state === 'running' ? 'calling' : '';
  const etaFresh = !firstRender && etaKind && etaKind !== lastEta ? 'fresh' : '';
  lastEta = etaKind;
  let news = '';
  if (closedNow && c.actions.some((a) => a.approvedAt)) news = '';
  else if (closedNow) {
    const approvals = c.actions.map((a) => a.approvedAt).filter(Boolean);
    news = `<div class="resolved ${etaFresh}"><span class="resolved-mark" aria-hidden="true"></span><div><strong>Case closed</strong><small>${
      approvals.length ? `${esc(manager)} approved ${approvals.length === 1 ? 'the draft' : 'both drafts'} with one click.${c.eta ? ` ${esc(c.contractor.company)} arrives ${esc(c.eta.arrival)}.` : ''}` : 'Every step is done.'
    }</small></div></div>`;
  }
  const waitingDrafts = c.actions.filter((a) => a.state === 'waiting_approval');
  let arrivalLine = '';
  if (!closedNow && waitingDrafts.length) {
    const names = waitingDrafts.map((a) => (a.kind === 'owner_email' ? 'Owner email' : a.kind === 'insurance_report' ? 'insurance report' : a.label));
    news = `<div class="eta waiting ${etaFresh}">${waitingDrafts.length === 1 ? '1 draft waits' : `${waitingDrafts.length} drafts wait`} for your approval<small>${esc(names.join(' and '))}. Nothing is sent without a click.</small></div>`;
    if (c.eta) arrivalLine = `<div class="arrival-line">${esc(c.contractor.company)} arrives ${esc(c.eta.arrival)}</div>`;
  } else if (closedNow) {
    // handled above
  } else if (c.eta) news = `<div class="eta ${etaFresh}">Arrives ${esc(c.eta.arrival)}<small>${esc(c.contractor.company)}, ${c.eta.minutes} minutes, confirmed on the phone</small></div>`;
  else if (contractorCall?.state === 'running') {
    const ringing = contractorCall.detail === 'Ringing';
    const hint = contractorCall.hint ? ` <span class="badge">${esc(contractorCall.hint)}</span>` : '';
    news = `<div class="eta calling ${etaFresh}"><span class="live-dot"></span>${ringing ? `Calling ${esc(c.contractor.company)}` : esc(contractorCall.detail)}<small>${ringing ? `Waiting for ${esc(c.contractor.contact || 'the plumber')} to pick up` : 'Waiting for an arrival time'}${hint}</small></div>`;
  }
  const badge = c.emergency
    ? closedNow ? '<span class="badge outline handled">Emergency handled</span>' : '<span class="badge">Emergency</span>'
    : c.flags.includes('fraud') ? '<span class="badge">Fraud alert</span>' : '<span class="badge outline">Not urgent</span>';
  const caseFresh = !firstRender && c.id !== lastCaseId ? 'fresh' : '';
  lastCaseId = c.id;
  // Once help is booked, the card keeps what the rest of the story needs: who, the owner and the estimate.
  const settled = c.eta || closedNow || ['running', 'done', 'failed'].includes(contractorCall?.state) ? 'settled' : '';
  // Under the morning briefing the case shrinks to its headline.
  const brief = closedNow && c.actions.some((a) => a.approvedAt) ? 'brief' : '';
  return `${closedNow ? briefing(c, etaFresh) : ''}<article class="case ${c.emergency || c.flags.length ? 'emergency' : ''} ${closedNow ? 'closed' : ''} ${settled} ${brief} ${caseFresh}">
    <div class="case-id">Case ${esc(c.id)} · opened ${time(c.createdAt, false)}</div>
    <div class="case-head">
      <h1 class="case-title">${esc(c.categoryLabel)}</h1>
      ${badge}
      ${c.flags.includes('review') ? '<span class="badge outline review">Manager review</span>' : ''}
    </div>
    <div class="classified">${how}</div>
    ${arrivalLine}
    ${news}
    <p class="case-summary">${esc(c.summaryEn)}</p>
    <dl class="facts">${facts.map(([k, v, wide]) => `<div class="${wide || ''}"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
  </article>`;
}

// The morning briefing: the manager's view of the night once the drafts are approved, built from the case itself.
function briefing(c, fresh) {
  const approved = c.actions.filter((a) => a.approvedAt);
  if (!approved.length) return '';
  const first = manager.split(' ')[0];
  const done = (kind) => c.actions.find((a) => a.kind === kind && a.state === 'done');
  const where = [c.building?.address?.split(',')[0], c.tenant?.unit?.split(',')[0]].filter(Boolean).join(', ');
  const items = [
    `${esc(c.categoryLabel)}${where ? ` at ${esc(where)}` : ''}${c.tenant ? `, reported by ${esc(c.tenant.name)}` : ''}`,
    done('safety_steps') && 'Safety steps read to the caller on the phone',
    c.eta && `${esc(c.contractor.company)} confirmed for ${esc(c.eta.arrival)}`,
    done('notify_tenant') && c.tenant && `${esc(c.tenant.name.split(' ')[0])} got the arrival time by text`,
    done('notify_neighbor') && esc(done('notify_neighbor').label.replace(/^Warn the neighbor below: (.*)$/, 'Neighbor below warned, $1')),
    approved.length > 1 ? 'Owner email and insurance report approved' : `${esc(approved[0].label)} approved`,
  ].filter(Boolean);
  const lede = c.emergency ? 'One emergency handled overnight.' : 'One case handled overnight.';
  return `<section class="briefing ${fresh}" aria-label="Morning briefing">
    <div class="briefing-kicker">Morning briefing for ${esc(manager)} · 07:30</div>
    <h2 class="briefing-title">Good morning, ${esc(first)}.</h2>
    <p class="briefing-lede">${lede}</p>
    <ul class="briefing-list">${items.map((t) => `<li>${t}</li>`).join('')}</ul>
  </section>`;
}

// A waiting draft's preview starts with what it says, not with its greeting.
const lead = (body) => String(body).replace(/^(Dear|Hello|Hi|Good (morning|evening))[^\n]*\n+/i, '').trim();

const cut = (text, n) => (String(text).length > n ? `${String(text).slice(0, n - 1).trimEnd()}…` : String(text));

function renderAction(c, a) {
  const waiting = a.state === 'waiting_approval';
  const key = `${a.id}:${waiting ? 'waiting' : 'other'}`;
  const open = detailsOpen.has(key) ? detailsOpen.get(key) : waiting;
  const preview = waiting && !fullMessages.has(a.id) ? 'preview' : '';
  // A waiting draft shows its preview directly: the title already names it.
  const message = a.message && waiting
    ? `<div class="message ${a.message.subject ? '' : 'sms'} ${preview}" data-message="${esc(a.id)}" data-full="${esc(a.message.body)}" ${preview ? 'title="Click to read all"' : ''}>${esc(preview ? lead(a.message.body) : a.message.body)}</div>`
    : a.message
    ? `<details data-key="${esc(key)}" ${open ? 'open' : ''}><summary>${a.message.subject ? esc(a.message.subject) : 'Text message'}</summary>
        <div class="message ${a.message.subject ? '' : 'sms'} ${preview}" data-message="${esc(a.id)}" data-full="${esc(a.message.body)}" ${preview ? 'title="Click to read all"' : ''}>${esc(preview ? lead(a.message.body) : a.message.body)}</div></details>`
    : '';
  const approve = waiting && canControl ? `<button data-approve="${esc(c.id)}/${esc(a.id)}">Approve</button>` : '';
  const steps = `<details data-key="${esc(key)}" ${detailsOpen.get(key) ? 'open' : ''}><summary>Steps read to the caller</summary><div class="message">${esc(a.detail)}</div></details>`;
  const before = lastActionState.get(a.id);
  lastActionState.set(a.id, a.state);
  const changed = !firstRender && before !== undefined && before !== a.state ? 'changed' : '';
  return `<li class="action ${esc(a.state)} ${changed}">
    <span class="state">${STATE_LABEL[a.state] || esc(a.state)}</span>
    <span class="label">${esc(a.label)}</span>
    ${approve}
    <span class="why">${esc(a.reason)}${a.hint && a.state === 'running' ? ` <span class="badge">${esc(a.hint)}</span>` : ''}</span>
    ${a.detail && a.kind !== 'safety_steps' && a.detail !== 'Ringing' ? `<span class="detail">${esc(a.detail)}</span>` : ''}
    ${waiting ? '<span class="by">Drafted by Night Desk</span>' : ''}
    ${waiting && a.kind === 'insurance_report' && c.building ? `<span class="policy">${esc(c.building.insurer)}, policy ${esc(c.building.policy)}, EUR ${esc(c.building.deductible)} deductible</span>` : ''}
    ${a.kind === 'safety_steps' ? steps : message}
  </li>`;
}

// The plan arrives as one "Planned: ..." entry per step within a second. The timeline shows it as one line, since the
// action list on the left already shows every step with its state.
// The plan in words a judge understands: "call plumber, warn neighbor, text tenant, 2 drafts, briefing".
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
const HOUSEKEEPING = /^(Caller identified|Incoming |Mazed call resumed|.* picked up$|.* ended$|Call to .* ended$|Tenant call ended$|Mazed call finished$)/;

const since = (at, start) => {
  const s = Math.max(0, Math.round((new Date(at) - start) / 1000));
  return s < 60 ? `+${s} s` : `+${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function renderTimeline(entries, caseId) {
  const scoped = entries.filter((e) => !caseId || !e.caseId || e.caseId === caseId).slice(-80);
  const relevant = groupPlans(scoped).reverse();
  if (!relevant.length) {
    const d = directory ? `<span class="hint">Company rules and building files loaded: ${directory.buildings} buildings, ${directory.tenants} tenants, ${directory.contractors} contractors.</span>` : '';
    const ghosts = ['Identify the caller', 'Classify the emergency', 'Call the contractor'].map((t) => `<li class="entry ghost"><div class="time">--:--</div><div class="body"><div class="title">${t}</div></div></li>`).join('');
    return `${ghosts}<li class="timeline-empty">Every step Night Desk takes appears here, with its time and the reason.${d}</li>`;
  }
  const start = new Date(scoped[0].at);
  const morningTimes = new Map(scoped.filter((e) => ['approval', 'closed'].includes(e.kind)).map((e, i, all) => [e.id, `07:${String(30 - all.length + i).padStart(2, '0')}`]));
  const shown = relevant.slice(0, 5);
  const folded = relevant.length - shown.length;
  const rows = shown
    .map((e, index) => {
      const fresh = !firstRender && !seenEntries.has(e.id);
      seenEntries.add(e.id);
      // The story's morning: the approvals read as minutes before the 07:30 briefing (display only).
      const morningAt = morning && ['approval', 'closed'].includes(e.kind) ? morningTimes.get(e.id) : null;
      const when = morningAt
        ? `<div class="time">${morningAt}<span class="since">next morning</span></div>`
        : `<div class="time">${time(e.at)}<span class="since">${since(e.at, start)}</span></div>`;
      const plan = e.steps?.length > 1;
      const title = plan ? `Plan: ${planWords(e.steps)}` : e.steps ? `Planned: ${e.steps[0]}` : e.title;
      const reason = plan ? 'From the company rules and the building file' : e.reason;
      const isPlan = plan ? 'plan' : '';
      const quiet = !plan && HOUSEKEEPING.test(title);
      return `<li class="entry kind-${esc(e.kind)} ${quiet ? 'quiet' : ''} ${isPlan} ${index === 0 ? 'newest' : ''} ${fresh ? 'fresh' : ''}">${when}
        <div class="body"><div class="title">${esc(title)}</div>${reason && !quiet ? `<div class="reason">${esc(reason)}</div>` : ''}</div>
      </li>`;
    })
    .join('');
  return rows + (folded ? `<li class="entry folded"><div class="time"></div><div class="body"><div class="title">+${folded} earlier ${folded === 1 ? 'step' : 'steps'}</div></div></li>` : '');
}

const CHANNEL = { scripted: 'Scripted replay' };

const duration = (call) => {
  const ms = new Date(call.endedAt || Date.now() + clockOffset) - new Date(call.startedAt || Date.now());
  const sec = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
};

function renderCalls(calls, names, c) {
  if (!calls.length) {
    const list = onCall.length
      ? `<span class="hint">On call tonight</span><ul class="oncall">${onCall.map((o) => `<li><b>${esc(o.company)}</b>${o.contact ? `, ${esc(o.contact)}` : ''}<span>${esc(o.trade)}</span></li>`).join('')}</ul>`
      : '';
    const link = `meet.mazed.ai/${room}`;
    return `<div class="empty call-in"><span class="hint">No calls yet</span><strong>Call the after-hours line</strong><a class="room-link" href="https://${esc(link)}" target="_blank" rel="noopener">${esc(link)}</a><p>A video call with the Night Desk agent, any time the office is closed.</p>${list}</div>`;
  }
  // One call in focus: the newest live one (else the newest that is ringing or connecting). It scrolls inside its card
  // under a pinned header. Every other call is a one-line summary.
  const open = calls.filter((call) => ['live', 'ringing', 'connecting', 'answered'].includes(call.status));
  const latest = (list) => list.reduce((a, b) => (new Date(b.startedAt || 0) > new Date(a.startedAt || 0) ? b : a));
  const liveOnes = open.filter((call) => call.status === 'live');
  const focus = liveOnes.length ? latest(liveOnes) : open.length ? latest(open) : null;
  return calls
    .map((call) => {
      const tenantName = c?.tenant && call.caseId === c.id ? c.tenant.name : null;
      const scripted = call.channel === 'scripted';
      const via = scripted ? CHANNEL.scripted : call.channel === 'mazed' ? (call.role === 'tenant' ? models.tenant : models.plumber) : '';
      const who =
        call.role === 'tenant'
          ? `<span class="who">${esc(tenantName || call.from || 'Unknown caller')}</span><span class="dir">calls Night Desk${via ? ` · ${esc(via)}` : ''}</span>`
          : `<span class="who">${esc(names[call.contractorId] || call.to || 'Contractor')}</span><span class="dir">Night Desk calls${via ? ` · ${esc(via)}` : ''}</span>`;
      const label = call.status === 'live' && scripted ? 'Replay' : CALL_STATUS[call.status] || call.status;
      const ended = ['ended', 'missed'].includes(call.status);
      const status =
        call.status === 'ringing'
          ? '<span class="ringing">Ringing</span>'
          : `<span class="badge outline">${esc(label)}${call.status === 'live' && call === focus ? ` · ${duration(call)}` : ''}</span>`;
      const whoTimed = ended || call.status === 'live' ? who.replace(/<\/span>$/, ` · ${duration(call)}</span>`) : who;
      if (call !== focus) return `<div class="callbox summary ${ended ? 'ended' : ''} ${call.status === 'live' ? 'live' : ''}"><h3>${whoTimed}${status}</h3></div>`;
      const spoken = call.transcript.filter((l) => l.role !== 'system');
      const roomNote = call.channel === 'mazed' && call.role === 'tenant' && !spoken.length
        ? [{ role: 'system-note', text: `Video call in the Mazed room ${room}, ${models.tenant.replace(/ on Mazed$/, '')} sees and speaks with the caller`, tool: true, speaker: 'Mazed' }]
        : [];
      // Repeats in a row (an agent polling for the arrival time) show once.
      const steps = call.channel === 'mazed' && !spoken.length ? (call.tools || []).filter((t, i, all) => t.name !== all[i - 1]?.name).map((t) => ({ role: 'agent', text: TOOL_LINE[t.name] || t.name, tool: true })) : [];
      const lines = [...spoken, ...roomNote, ...steps]
        .map((l, j) => {
          const id = `${call.id}-${j}`;
          const fresh = !firstRender && !seenLines.has(id);
          seenLines.add(id);
          const speaker =
            l.role === 'contractor' && names[call.contractorId] ? names[call.contractorId] : l.role === 'caller' ? tenantName || 'Caller' : ROLE_LABEL[l.role] || l.role;
          return `<p class="line ${esc(l.role)} ${l.tool ? 'tool' : ''} ${fresh ? 'fresh' : ''}"><span class="speaker">${esc(l.speaker || (l.tool ? 'Night Desk · tool' : speaker))}</span>${esc(l.text)}</p>`;
        })
        .join('');
      return `<div class="callbox focus ${call.status === 'live' ? 'live' : ''}"><h3>${who}${status}</h3>${lines ? `<div class="lines">${lines}</div>` : ''}</div>`;
    })
    .join('');
}

function render(state) {
  const c = state.cases.at(-1) || null;
  const calls = c ? state.calls.filter((call) => call.caseId === c.id || c.callIds.includes(call.id)) : state.calls.slice(-1);
  const names = Object.fromEntries(state.cases.filter((x) => x.contractor).map((x) => [x.contractorId, x.contractor.contact ? `${x.contractor.contact}, ${x.contractor.company}` : x.contractor.company]));
  morning = Boolean(c && c.status === 'closed' && c.actions.some((a) => a.approvedAt));
  document.body.classList.toggle('morning', morning);
  $('office').textContent = morning ? 'Next morning · Office open' : c ? (c.officeOpen ? 'Office open' : 'Office closed') : $('office').textContent;
  tick();
  $('case').innerHTML = renderCase(c, state);
  const doneSteps = c ? c.actions.filter((a) => a.state === 'done') : [];
  const ORDER = { done: 0, running: 1, waiting_approval: 2, failed: 3, planned: 4 };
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
  $('actions').innerHTML = c
    ? doneRow + ordered.filter((a) => (doneSteps.length < 2 || a.state !== 'done') && !laterPlanned.includes(a)).map((a) => renderAction(c, a)).join('') + plannedRow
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
  $('timeline').innerHTML = renderTimeline(state.timeline, c?.id);
  $('transcript').innerHTML = renderCalls(calls, names, c);
  const lines = document.querySelector('#transcript .callbox.focus .lines');
  if (lines) lines.scrollTo({ top: lines.scrollHeight, behavior: firstRender ? 'instant' : 'smooth' });
  firstRender = false;
}

// Remember what the presenter opens or closes by hand. The click comes before the details element toggles.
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

// Two clicks within three seconds, so nobody clears the board by accident on stage.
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

// Presenter mode hides the demo controls (scenario, Run, Reset) for the stage and the video: ?present=1, or P to toggle.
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
      ? 'Scripted replay'
      : health.models?.reasoning
        ? `${models.tenant.replace(/ on Mazed$/, '')} + ${models.reasoning} on Mazed`
        : health.voiceLabel || models.tenant;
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

// The clock follows the server's demo clock (the story's evening), not the real time on stage.
let clockOffset = 0;
const tick = () => ($('clock').textContent = morning ? '07:30' : new Date(Date.now() + clockOffset).toLocaleTimeString('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit' }));
const syncClock = () =>
  api('/api/clock')
    .then((c) => {
      clockOffset = c.now - Date.now();
      tick();
      if (!$('office').dataset.fromCase && !morning) $('office').textContent = c.officeOpen ? 'Office open' : 'Office closed';
    })
    .catch(() => {});
syncClock();
setInterval(syncClock, 10000);
setInterval(tick, 1000);
init();
