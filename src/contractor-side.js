// The contractor's side of a case: the arrival time, a refusal, and what everybody hears about it.
import { clockTime, demoNow, nowMs } from './rules.js';
import * as text from './messages.js';
import { etaSystemMessage } from './prompts.js';
import { arrivalFrom, takesBack } from './transcript.js';

// steps: what the orchestrator shares, see createOrchestrator.
export function createContractorSide({ config, store, directory, steps }) {
  const { actionOf, addSteps, log, notifyTenant, refreshDrafts, setAction, updateSummary } = steps;
  const etaAnnouncements = new Map(); // caseId -> { timer, run }
  let calls = null;
  const contractorActor = (call) => (call.answeredBy === 'mazed' ? `${config.plumberModel} on Mazed` : call.channel === 'xai' && call.answeredBy === 'phone' ? config.voiceModel : 'Scripted replay');
  // The person on the phone, as the board names them: "Matthias Stadlinger of Wagner Plumbing".
  const who = (caseRecord) => (caseRecord.contractor.contact ? `${caseRecord.contractor.contact} of ${caseRecord.contractor.company}` : caseRecord.contractor.company);

  // source: confirmed when the agent reported it with the tool, read when our server took it from the transcript.
  function confirmArrival({ eta_minutes: minutes, note }, ctx, { source = 'confirmed', reason = 'Said on the outbound call, written back to the case' } = {}) {
    const call = store.getCall(ctx.callId);
    const caseRecord = store.getCase(call?.caseId);
    if (!caseRecord) return { recorded: false };
    // The call says something else than the agent: two different times, the time until the plumber leaves, or a refusal.
    // Then the agent asks once more.
    const heard = arrivalFrom(call.transcript);
    if (source === 'confirmed' && !call.askedAgain && (heard?.unclear || heard?.refused)) {
      call.askedAgain = true;
      return { recorded: false, say_to_plumber: heard.refused ? 'Just to be sure: are you coming tonight, and in how many minutes from now will you be at the door?' : 'Just to be sure: in how many minutes from now will you be at the door?', next_step: 'Ask this, then call confirm_arrival again with that one number.' };
    }
    const eta = Math.max(1, Math.round(Number(minutes) || 0));
    // A repeat on the same call changes nothing. Another time replaces one that was only read from the transcript, and a
    // confirmed one if the plumber really said it: the case, the tenant's text and the waiting drafts follow.
    const before = caseRecord.eta?.callId === call.id ? caseRecord.eta : null;
    if (before && (before.minutes === eta || (before.source === 'confirmed' && heard?.minutes !== eta))) {
      if (source === 'confirmed') before.source = source;
      return { recorded: true, eta_minutes: before.minutes, arrival: before.arrival };
    }
    const arrival = clockTime(new Date(nowMs() + eta * 60000));
    caseRecord.eta = { minutes: eta, arrival, confirmedAt: demoNow().toISOString(), note: note || null, callId: call.id, source };
    const action = actionOf(caseRecord, 'call_contractor');
    if (action) setAction(caseRecord, action, 'done', { detail: `Arrives at about ${arrival}, in ${eta} minutes` });
    log(caseRecord, { kind: 'action', actor: contractorActor(call), title: `${who(caseRecord)} ${before ? 'corrected' : 'confirmed'}: ${arrival} (${eta} minutes)`, reason, callId: call.id });

    if (before && caseRecord.newsTold) delete caseRecord.newsTold.eta;
    // The manager was told that nobody comes, so the manager hears this too.
    const alert = actionOf(caseRecord, 'contractor_alert');
    if (alert) {
      setAction(caseRecord, alert, 'done', { detail: `${caseRecord.contractor.company} is coming after all, at about ${arrival}.` });
      log(caseRecord, { kind: 'action', title: 'Manager told that help is coming', detail: alert.detail, reason: 'An earlier alert said that nobody was on the way' });
    }
    notifyTenant({ kind: 'eta', again: actionOf(caseRecord, 'notify_tenant')?.state === 'done' }, { caseId: caseRecord.id }, 'system');
    refreshDrafts(caseRecord);
    updateSummary(caseRecord);
    scheduleEtaAnnouncement(caseRecord, { eta, arrival });
    store.changed();
    return { recorded: true, eta_minutes: eta, arrival };
  }

  // The tenant hears the arrival time once the contractor call is over (or after 8 s), so the two agents never overlap.
  function scheduleEtaAnnouncement(caseRecord, { eta, arrival }) {
    const run = () => {
      clearTimeout(etaAnnouncements.get(caseRecord.id)?.timer);
      etaAnnouncements.delete(caseRecord.id);
      if (store.getCase(caseRecord.id) !== caseRecord) return;
      const tenantCall = calls.activeTenantCall(caseRecord.id);
      if (tenantCall) calls.injectSystem(tenantCall.id, etaSystemMessage({ contractor: directory.contractor(caseRecord.contractorId), etaMinutes: eta, arrival }));
      caseRecord.etaAnnouncedAt = demoNow().toISOString();
      store.changed();
    };
    clearTimeout(etaAnnouncements.get(caseRecord.id)?.timer);
    const delay = config.mock ? Math.max(1, 8000 * config.mockSpeed) : 8000;
    etaAnnouncements.set(caseRecord.id, { run, timer: setTimeout(run, delay) });
  }

  function reportUnavailable({ reason }, ctx) {
    const call = store.getCall(ctx.callId);
    const caseRecord = store.getCase(call?.caseId);
    if (!caseRecord) return { recorded: false };
    // The words behind it may reach our copy of the call later, so an older time in it no longer counts.
    call.refused = true;
    contractorFailed(caseRecord, { ...cannotCome(caseRecord, reason), callId: call.id });
    return { recorded: true };
  }
  const cannotCome = (caseRecord, reason) => ({
    detail: `Cannot come${reason ? `: ${reason}` : ''}`,
    title: `${caseRecord.contractor.company} cannot come`,
    problem: `cannot come${reason ? ` (${String(reason).trim().replace(/\.$/, '')})` : ''}`,
  });

  // "No, sorry, I can't come after all" on the call takes back an arrival time, whoever wrote it down.
  function onContractorLines(call) {
    const caseRecord = store.getCase(call?.caseId);
    if (caseRecord?.eta?.callId !== call.id || !takesBack(call.transcript, caseRecord.eta.minutes)) return false;
    contractorFailed(caseRecord, { ...cannotCome(caseRecord, 'said so later on the call'), callId: call.id });
    return true;
  }

  // Nobody is coming yet. An arrival time that was already given is gone everywhere, the tenant hears it, and the manager
  // hears it now, as a step of its own with its time and reason.
  function contractorFailed(caseRecord, { detail, title, problem, callId }) {
    const hadTime = Boolean(caseRecord.eta);
    Object.assign(caseRecord, { eta: null, status: 'open' });
    clearTimeout(etaAnnouncements.get(caseRecord.id)?.timer);
    etaAnnouncements.delete(caseRecord.id);
    const action = actionOf(caseRecord, 'call_contractor');
    const again = action?.state === 'failed' && !hadTime; // the tenant has heard it already
    if (caseRecord.newsTold && !again) Object.assign(caseRecord.newsTold, { eta: false, unavailable: false });
    if (action) setAction(caseRecord, action, 'failed', { detail });
    log(caseRecord, { kind: 'warn', title, reason: 'Nobody is on the way yet', callId });
    const approved = caseRecord.actions.filter((a) => a.approvedAt).length > 0;
    alertAboutContractor(caseRecord, text.contractorAlert({ caseRecord, problem, approved }), callId);
    const tenantText = actionOf(caseRecord, 'notify_tenant');
    if (tenantText && caseRecord.tenant && !again) {
      const message = { to: caseRecord.tenant.phone, body: text.tenantNoContractorText({ company: directory.company, contractor: directory.contractor(caseRecord.contractorId), hadTime }) };
      setAction(caseRecord, tenantText, 'done', { message, detail: `Text to ${caseRecord.tenant.name}`, by: 'system' });
      log(caseRecord, { kind: 'text', title: `Text to ${caseRecord.tenant.name}: nobody is on the way yet`, detail: message.body, reason: title });
    }
    refreshDrafts(caseRecord);
    updateSummary(caseRecord);
    const tenantCall = !again && calls.activeTenantCall(caseRecord.id);
    if (tenantCall) calls.injectSystem(tenantCall.id, `Update from the system: ${caseRecord.contractor.company} ${problem}. The manager has been alerted to find another firm. Tell the caller honestly and repeat the safety steps.`);
  }

  function alertAboutContractor(caseRecord, body, callId) {
    addSteps(caseRecord, [{ kind: 'contractor_alert', label: `Alert the manager: no ${caseRecord.contractor.trade} yet`, reason: 'The manager has to find another firm' }], null, { quiet: true });
    const alert = actionOf(caseRecord, 'contractor_alert');
    setAction(caseRecord, alert, 'done', { detail: body, by: 'system' });
    log(caseRecord, { kind: 'action', title: 'Manager alerted', detail: body, reason: alert.reason, callId });
  }

  function onEnded(caseRecord, call) {
    const action = actionOf(caseRecord, 'call_contractor');
    // The plumber agent may hang up without confirm_arrival: the minutes the plumber said in the call still count.
    const heard = arrivalFrom(call.transcript);
    if (!onContractorLines(call) && !caseRecord.eta && action?.state === 'running' && heard?.minutes) {
      confirmArrival({ eta_minutes: heard.minutes }, { callId: call.id }, { source: 'read', reason: 'Read from the plumber call transcript' });
    }
    etaAnnouncements.get(caseRecord.id)?.run();
    if (action?.state === 'running' && heard?.refused) contractorFailed(caseRecord, { ...cannotCome(caseRecord), callId: call.id });
    else if (action?.state === 'running') {
      contractorFailed(caseRecord, { detail: 'Call ended without an arrival time', title: `No arrival time from ${caseRecord.contractor.company}`, problem: 'gave no arrival time', callId: call.id });
    }
  }

  // Mazed's transcript can arrive after our side already ended the plumber call: its minutes still count.
  function arrivalFromTranscript(call) {
    const caseRecord = store.getCase(call?.caseId);
    if (!caseRecord || call.refused || onContractorLines(call) || caseRecord.eta?.source === 'confirmed') return null;
    const minutes = arrivalFrom(call.transcript)?.minutes;
    return minutes ? confirmArrival({ eta_minutes: minutes }, { callId: call.id }, { source: 'read', reason: 'Read from the plumber call transcript' }) : null;
  }

  function onContractorAnswered(call) {
    const caseRecord = store.getCase(call.caseId);
    const action = actionOf(caseRecord, 'call_contractor');
    if (action) delete action.hint;
    if (action?.state === 'running') setAction(caseRecord, action, 'running', { detail: `On the phone with ${caseRecord.contractor.company}` });
    // A script speaks the contractor's lines on auto-answer, and always without an xAI key: the board says so.
    const scripted = call.answeredBy === 'script' || (config.mock && call.answeredBy !== 'mazed');
    const reason = scripted ? `Scripted ${caseRecord.contractor.trade || 'contractor'} (replay)` : { phone: 'Answered on the phone', mazed: 'Mazed phone call, Grok Voice briefs the plumber' }[call.answeredBy] || 'Answered on the contractor line';
    const actor = contractorActor(call);
    if (action) action.actor = actor;
    log(caseRecord, { kind: 'call', actor, title: `${who(caseRecord)} picked up`, reason, callId: call.id });
  }

  function onContractorMissed(call) {
    const caseRecord = store.getCase(call.caseId);
    if (caseRecord) contractorFailed(caseRecord, { detail: 'No answer', title: `${caseRecord.contractor.company} did not answer`, problem: 'did not answer', callId: call.id });
  }

  return {
    attachCalls(manager) {
      calls = manager;
    },
    confirmArrival,
    reportUnavailable,
    contractorFailed,
    alertAboutContractor,
    arrivalFromTranscript,
    onContractorLines,
    onContractorAnswered,
    onContractorMissed,
    onEnded,
    clearTimers() {
      for (const { timer } of etaAnnouncements.values()) clearTimeout(timer);
      etaAnnouncements.clear();
    },
  };
}
