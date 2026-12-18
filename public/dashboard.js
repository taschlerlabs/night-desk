import { api, esc, hasKey, onState, time } from './common.js';

const $ = (id) => document.getElementById(id);
const seenEntries = new Set();
const seenLines = new Set();
const shownApprovals = new Set();
const detailsOpen = new Map(); // what the presenter opened or closed by hand survives every re-render
const fullMessages = new Set();
let firstRender = true;
let manager = 'The manager';
let tenantModel = 'Percept 1';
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
const CALL_STATUS = { connecting: 'Connecting', answered: 'Connecting', live: 'Live', ended: 'Ended', missed: 'Missed' };

function renderCase(c, state) {
  if (!c) {
    const live = state.calls.find((call) => call.status !== 'ended' && call.status !== 'missed');
    return `<div class="empty"><strong>${live ? 'Call in progress' : 'Waiting for a call'}</strong>${
      live ? 'The case opens as soon as the agent knows what happened.' : 'The office is closed. Night Desk answers every call to the after-hours line.'
    }</div>`;
  }
  const b = c.building;
  const facts = [
    ...(c.tenant
      ? [['Tenant', c.tenant.name], ['Unit', c.tenant.unit]]
      : [['Caller', c.callerPhone || 'Number withheld'], ['Tenant list', 'Not on file']]),
    ...(b
      ? [
          ['Building', b.address, 'wide'],
          ['Insurance', `${b.insurer}, ${b.policy}`, 'wide'],
          ['Deductible', `EUR ${b.deductible}`],
          ['Owner', b.owner],
          ...(c.category === 'water_damage' ? [['Main water valve', b.mainValve, 'wide']] : []),
        ]
      : []),
    ...(c.estimate ? [['Estimate', `about EUR ${c.estimate}, ${c.estimate > c.ownerLimit ? 'above' : 'within'} the owner's EUR ${c.ownerLimit} limit`, 'wide']] : []),
    ...(c.ticketDue ? [['Next step', `Office, ${c.ticketDue.en}`, 'wide']] : []),
    ...(c.observations?.length ? [['Seen on camera', c.observations.map((o) => o.text).join('. '), 'wide seen']] : []),
  ];
  const how =
    c.classifiedBy?.source === 'grok'
      ? `Classified by Grok (${esc(c.classifiedBy.model)}) in ${(c.classifiedBy.ms / 1000).toFixed(1)} s`
      : c.classifiedBy?.source === 'agent'
        ? `Classified on the call by the agent (${esc(c.classifiedBy.model || 'Grok')} reasoning${c.classifiedBy.platform === 'mazed' ? ' on Mazed' : ''}), checked against company rules`
        : `Classified by the company rules${c.classifiedBy?.note ? `, ${esc(c.classifiedBy.note)}` : ''}`;
  const contractorCall = c.actions.find((a) => a.kind === 'call_contractor');
  let eta = '';
  const etaKind = c.eta ? 'arrived' : contractorCall?.state === 'running' ? 'calling' : '';
  const etaFresh = !firstRender && etaKind && etaKind !== lastEta ? 'fresh' : '';
  lastEta = etaKind;
  if (c.eta) eta = `<div class="eta ${etaFresh}">${esc(c.contractor.company)} arrives ${esc(c.eta.arrival)}<small>${c.eta.minutes} minutes, confirmed on the phone</small></div>`;
  else if (contractorCall?.state === 'running') {
    const ringing = contractorCall.detail === 'Ringing';
    const hint = contractorCall.hint ? ` <span class="badge">${esc(contractorCall.hint)}</span>` : '';
    eta = `<div class="eta calling ${etaFresh}"><span class="live-dot"></span>${ringing ? `Calling ${esc(c.contractor.company)}` : esc(contractorCall.detail)}<small>${ringing ? 'Ringing' : 'Waiting for an arrival time'}${hint}</small></div>`;
  }
  const approvals = c.actions.map((a) => a.approvedAt).filter(Boolean);
  const closed =
    c.status === 'closed'
      ? `<div class="resolved ${!wasClosed && !firstRender ? 'fresh' : ''}"><span class="resolved-mark" aria-hidden="true"></span><div><strong>Case closed</strong><small>${
          approvals.length ? `${esc(manager)} approved ${approvals.length === 1 ? 'the draft' : 'both drafts'} with one click. Every step is done.` : 'Every step is done.'
        }</small></div></div>`
      : '';
  const fraud = c.flags.includes('fraud') ? '<span class="badge">Fraud alert</span>' : '';
  const caseFresh = !firstRender && c.id !== lastCaseId ? 'fresh' : '';
  lastCaseId = c.id;
  return `<article class="case ${c.emergency || c.flags.length ? 'emergency' : ''} ${c.status === 'closed' ? 'closed' : ''} ${caseFresh}">
    ${closed}
    <div class="case-id">Case ${esc(c.id)} · opened ${time(c.createdAt, false)}</div>
    <div class="case-head">
      <h1 class="case-title">${esc(c.categoryLabel)}</h1>
      ${c.emergency ? '<span class="badge">Emergency</span>' : fraud || '<span class="badge outline">Not urgent</span>'}
      ${c.flags.includes('review') ? '<span class="badge outline">Manager review</span>' : ''}
    </div>
    <p class="case-summary">${esc(c.summaryEn)}</p>
    <dl class="facts">${facts.map(([k, v, wide]) => `<div class="${wide || ''}"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
    ${eta}
    <div class="classified">${how}</div>
  </article>`;
}

function renderAction(c, a) {
  const waiting = a.state === 'waiting_approval';
  const key = `${a.id}:${waiting ? 'waiting' : 'other'}`;
  const open = detailsOpen.has(key) ? detailsOpen.get(key) : waiting;
  const preview = waiting && !fullMessages.has(a.id) ? 'preview' : '';
  const message = a.message
    ? `<details data-key="${esc(key)}" ${open ? 'open' : ''}><summary>${a.message.subject ? esc(a.message.subject) : 'Text message'}</summary>
        <div class="message ${a.message.subject ? '' : 'sms'} ${preview}" data-message="${esc(a.id)}" ${preview ? 'title="Click to read all"' : ''}>${esc(a.message.body)}</div></details>`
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
    <span class="why">${esc(a.reason)}${a.by ? ` · by ${esc(a.by)}` : ''}${a.hint && a.state === 'running' ? ` <span class="badge">${esc(a.hint)}</span>` : ''}</span>
    ${a.detail && a.kind !== 'safety_steps' ? `<span class="detail">${esc(a.detail)}</span>` : ''}
    ${a.kind === 'safety_steps' ? steps : message}
  </li>`;
}

// The plan arrives as one "Planned: ..." entry per step within a second. The timeline shows them as one entry with
// the steps listed, so the story stays readable and every decision stays visible.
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

function renderTimeline(entries, caseId) {
  const relevant = groupPlans(entries.filter((e) => !caseId || !e.caseId || e.caseId === caseId).slice(-80)).reverse();
  if (!relevant.length) return '<li class="timeline-empty">Every step Night Desk takes appears here, with its time and the reason.</li>';
  return relevant
    .map((e) => {
      const fresh = !firstRender && !seenEntries.has(e.id);
      seenEntries.add(e.id);
      if (e.steps?.length > 1) {
        return `<li class="entry kind-plan-group ${fresh ? 'fresh' : ''}">
        <div class="time">${time(e.at)}</div>
        <div class="title">Plan: ${e.steps.length} steps</div>
        <div class="reason">From the company rules and the building file</div>
        <ol class="plan-steps">${e.steps.map((step) => `<li>${esc(step)}</li>`).join('')}</ol>
      </li>`;
      }
      const title = e.steps ? `Planned: ${e.steps[0]}` : e.title;
      return `<li class="entry kind-${esc(e.kind)} ${fresh ? 'fresh' : ''}">
        <div class="time">${time(e.at)}</div>
        <div class="title">${esc(title)}</div>
        ${e.reason ? `<div class="reason">${esc(e.reason)}</div>` : ''}
      </li>`;
    })
    .join('');
}

function renderCalls(calls, names, c) {
  if (!calls.length) return '<div class="empty">No calls yet</div>';
  return calls
    .map((call) => {
      const tenantName = c?.tenant && call.caseId === c.id ? c.tenant.name : null;
      const who =
        call.role === 'tenant'
          ? `<span class="who">${esc(tenantName || call.from || 'Unknown caller')}</span><span class="dir">calls Night Desk</span>`
          : `<span class="who">${esc(names[call.contractorId] || call.to || 'Contractor')}</span><span class="dir">Night Desk calls</span>`;
      const status = call.status === 'ringing' ? '<span class="ringing">Ringing</span>' : `<span class="badge outline">${esc(CALL_STATUS[call.status] || call.status)}</span>`;
      const spoken = call.transcript.filter((l) => l.role !== 'system');
      // Repeats in a row (an agent polling for the arrival time) show once.
      const room = call.channel === 'mazed' && call.role === 'tenant' && !spoken.length ? [{ role: 'system-note', text: `Video call in the Mazed room night-desk, ${tenantModel} sees and speaks with the caller`, tool: true, speaker: 'Mazed' }] : [];
      const steps = call.channel === 'mazed' && !spoken.length ? (call.tools || []).filter((t, i, all) => t.name !== all[i - 1]?.name).map((t) => ({ role: 'agent', text: TOOL_LINE[t.name] || t.name, tool: true })) : [];
      const lines = [...spoken, ...room, ...steps]
        .map((l, i) => {
          const id = `${call.id}-${i}`;
          const fresh = !firstRender && !seenLines.has(id);
          seenLines.add(id);
          const speaker =
            l.role === 'contractor' && names[call.contractorId] ? names[call.contractorId] : l.role === 'caller' ? tenantName || 'Caller' : ROLE_LABEL[l.role] || l.role;
          return `<p class="line ${esc(l.role)} ${l.tool ? 'tool' : ''} ${fresh ? 'fresh' : ''}"><span class="speaker">${esc(l.speaker || (l.tool ? 'Night Desk · tool' : speaker))}</span>${esc(l.text)}</p>`;
        })
        .join('');
      return `<div class="callbox ${call.status === 'live' ? 'live' : ''}"><h3>${who}${status}</h3>${lines}</div>`;
    })
    .join('');
}

function render(state) {
  const c = state.cases.at(-1) || null;
  const calls = c ? state.calls.filter((call) => call.caseId === c.id || c.callIds.includes(call.id)) : state.calls.slice(-1);
  const names = Object.fromEntries(state.cases.filter((x) => x.contractor).map((x) => [x.contractorId, x.contractor.contact ? `${x.contractor.contact}, ${x.contractor.company}` : x.contractor.company]));
  $('case').innerHTML = renderCase(c, state);
  $('actions').innerHTML = c ? c.actions.map((a) => renderAction(c, a)).join('') : '';
  $('actions-title').classList.toggle('hidden', !c);
  // A draft that starts waiting for approval scrolls to the top of its column, so both Approve buttons are on screen.
  const waiting = c ? c.actions.filter((a) => a.state === 'waiting_approval') : [];
  const newWaiting = waiting.filter((a) => !shownApprovals.has(a.id));
  if (newWaiting.length && !firstRender) document.querySelector(`[data-approve="${c.id}/${waiting[0].id}"]`)?.closest('li')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  for (const a of newWaiting) shownApprovals.add(a.id);
  // The last approval closes the case: back to the top, where the case card says so.
  const closed = c?.status === 'closed';
  if (closed && !wasClosed && !firstRender) $('case').parentElement.scrollTo({ top: 0, behavior: 'smooth' });
  wasClosed = closed;
  $('timeline').innerHTML = renderTimeline(state.timeline, c?.id);
  $('transcript').innerHTML = renderCalls(calls, names, c);
  const box = $('transcript').parentElement;
  box.scrollTo({ top: box.scrollHeight, behavior: firstRender ? 'instant' : 'smooth' });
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
  for (const set of [seenEntries, seenLines, shownApprovals, fullMessages]) set.clear();
  lastActionState.clear();
  lastCaseId = null;
  lastEta = '';
  detailsOpen.clear();
  $('case').parentElement.scrollTop = 0;
  await api('/api/reset', {});
  syncClock();
});

$('run').addEventListener('click', () => api('/api/demo/run', { scenario: $('scenario').value }).catch(() => {}));

// Light or dark in one keystroke, to match the screen on the spot.
$('theme').addEventListener('click', () => window.ndToggleTheme());
document.addEventListener('keydown', (event) => {
  if (event.key.toLowerCase() === 't' && !event.metaKey && !event.ctrlKey && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName)) window.ndToggleTheme();
});

async function init() {
  const health = await api('/api/health');
  $('mode').textContent = health.voiceLabel || (health.mode === 'mock' ? 'Mock mode' : 'Live · Grok Voice');
  $('company').textContent = health.company;
  if (health.manager) manager = health.manager;
  if (health.tenantModel) tenantModel = health.tenantModel;
  if (!health.locked) canControl = true;
  for (const id of ['scenario', 'run', 'reset']) $(id).classList.toggle('hidden', !canControl);
  const scenarios = await api('/api/scenarios').catch(() => []);
  $('scenario').innerHTML = scenarios.map((s) => `<option value="${esc(s.id)}">${esc(s.title)}</option>`).join('');
  onState((state) => {
    const c = state.cases.at(-1);
    if (c) $('office').textContent = c.officeOpen ? 'Office open' : 'Office closed';
    $('office').dataset.fromCase = c ? '1' : '';
    render(state);
  });
}

// The clock follows the server's demo clock (the story's evening), not the real time on stage.
let clockOffset = 0;
const syncClock = () =>
  api('/api/clock')
    .then((c) => {
      clockOffset = c.now - Date.now();
      if (!$('office').dataset.fromCase) $('office').textContent = c.officeOpen ? 'Office open' : 'Office closed';
    })
    .catch(() => {});
syncClock();
setInterval(syncClock, 10000);
setInterval(() => ($('clock').textContent = new Date(Date.now() + clockOffset).toLocaleTimeString('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit', minute: '2-digit' })), 1000);
init();
