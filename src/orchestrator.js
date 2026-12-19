// The life of a case: opens it, plans the steps, runs them, holds the drafts for approval and logs the reasons.
import { createAnswers } from './agent-answers.js';
import { factsFor } from './case-facts.js';
import { createClassifier } from './classifier.js';
import { classifyCase } from './classify.js';
import { categoryLabel, classifyByRules, clockTime, combine, demoNow, euros, isOfficeOpen, mergeClassification, mustLeave, nextOfficeOpening, nowMs, rulesNow, severity, skipToMorning } from './rules.js';
import * as text from './messages.js';
import { tidyPhone } from './privacy.js';
import { etaSystemMessage } from './prompts.js';
import { arrivalFrom, recordedSafety, summaryOf, takesBack } from './transcript.js';

// What a Mazed case says when the agent gave no description at all.
const NO_DESCRIPTION = 'Caller reported a problem on the after-hours line';

const asSentence = (value) => {
  const t = String(value || '').trim();
  return !t || /[.!?]$/.test(t) ? t : `${t}.`;
};

// The backend's brain: opens cases, plans the actions from the classification and the company rules, runs them
// when the agent asks (or on autopilot), and logs every step with its time and reason.
export function createOrchestrator({ config, store, directory }) {
  const classifier = createClassifier({ config, directory });
  const { agentView } = createAnswers({ store, directory });
  let calls = null;
  const autopilotTimers = new Map();
  const etaAnnouncements = new Map(); // caseId -> { timer, run }

  const caseOf = (ctx) => {
    if (ctx.caseId) return store.getCase(ctx.caseId);
    const call = store.getCall(ctx.callId);
    return call?.caseId ? store.getCase(call.caseId) : null;
  };
  const actionOf = (caseRecord, kind) => caseRecord?.actions.find((a) => a.kind === kind) || null;
  // Who did a step, as the board names it: the voice agent on the call, the scripted replay, our server or the manager.
  const SERVER = 'Night Desk server';
  const voiceActor = (channel) => ({ mazed: `${config.tenantModel} on Mazed`, scripted: 'Scripted replay', xai: config.voiceModel })[channel] || SERVER;
  const contractorActor = (call) => (call.answeredBy === 'mazed' ? `${config.plumberModel} on Mazed` : call.channel === 'xai' && call.answeredBy === 'phone' ? config.voiceModel : 'Scripted replay');
  // Timeline entries of our server carry its name. Calls and observations name their actor where they are logged.
  const log = (caseRecord, entry) => store.log({ caseId: caseRecord?.id, ...(entry.kind === 'call' ? {} : { actor: SERVER }), ...entry });
  // The person on the phone, as the board names them: "Matthias Stadlinger of Wagner Plumbing".
  const who = (caseRecord) => (caseRecord.contractor.contact ? `${caseRecord.contractor.contact} of ${caseRecord.contractor.company}` : caseRecord.contractor.company);

  function setAction(caseRecord, action, state, fields = {}) {
    Object.assign(action, fields, { state, updatedAt: demoNow().toISOString() });
    if (['done', 'failed'].includes(state)) closeIfDone(caseRecord);
    store.changed();
    return action;
  }

  // A case with drafts closes once the manager approved them and every other step is done, in whatever order. Every other
  // case is closed by the manager: a ticket, a case with an alert, or a night on which no contractor came.
  function closeIfDone(caseRecord) {
    if (!caseRecord || caseRecord.status === 'closed') return;
    if (!caseRecord.actions.some((a) => a.needsApproval) || actionOf(caseRecord, 'manager_alert')) return;
    if (!caseRecord.actions.every((a) => a.state === 'done')) return;
    caseRecord.status = 'closed';
    log(caseRecord, { kind: 'closed', title: 'Case closed', reason: 'Every step done, the manager approved the drafts' });
  }

  // The manager closes a case by hand. Whatever is still open then is marked as skipped, so no step stays in between.
  function close(caseId) {
    const caseRecord = store.getCase(caseId);
    if (!caseRecord || caseRecord.status === 'closed' || callsOpen((c) => c.caseId === caseId)) return null;
    morningComes(caseRecord);
    const open = caseRecord.actions.filter((a) => !['done', 'failed'].includes(a.state));
    for (const action of open) Object.assign(action, { state: 'skipped', detail: 'Not done, the manager closed the case', updatedAt: demoNow().toISOString() });
    Object.assign(caseRecord, { status: 'closed', closedBy: 'manager' });
    const rest = open.length ? `, ${open.length} open step${open.length > 1 ? 's' : ''} skipped` : '';
    log(caseRecord, { kind: 'closed', actor: directory.company.manager, title: 'Case closed', reason: `Closed by the manager${rest}` });
    return caseRecord;
  }

  const callsOpen = (which = () => true) => store.state.calls.some((c) => !['ended', 'missed'].includes(c.status) && which(c));

  // The manager acts in the morning. In the demo, the story's clock skips the rest of the night for it, once every call
  // is over, and the log says so. With the real clock nothing skips.
  function morningComes(caseRecord) {
    if (caseRecord.officeOpen || caseRecord.nextMorning || callsOpen() || !skipToMorning(config)) return;
    caseRecord.nextMorning = true;
    log(caseRecord, { kind: 'clock', title: 'The next morning', reason: 'The demo clock skips the rest of the night' });
  }

  // ---- Tools for the tenant call ------------------------------------------------------------

  function lookupTenant({ phone, name, address }, ctx) {
    const call = store.getCall(ctx.callId);
    const tenant = directory.findTenantByPhone(phone || call?.from) || (name ? directory.findTenantByName(name, address) : null);
    if (!tenant) {
      // Logged once per call, however often the agent asks again.
      if (!call?.notFoundLogged) store.log({ kind: 'case', title: 'Caller not in the tenant list', detail: tidyPhone(phone || call?.from), callId: ctx.callId });
      if (call) call.notFoundLogged = true;
      const byName = Boolean(name || address);
      return { found: false, message: byName ? 'No tenant with that name and address. Ask again, or go on without.' : 'No tenant with this number. Ask for name and address, then call lookup_tenant again.' };
    }
    if (call) {
      call.tenantId = tenant.id;
      store.changed();
    }
    const building = directory.building(tenant.building);
    store.log({ kind: 'case', title: `Caller identified: ${tenant.name}`, detail: `${tenant.unit}, ${building.address}`, reason: phone || call?.from ? 'Caller ID matched' : 'Name matched', callId: ctx.callId });
    const found = { found: true, tenant_id: tenant.id, name: tenant.name, unit: tenant.unit, address: building.address, language: tenant.language };
    const open = call?.caseId ? store.getCase(call.caseId) : null;
    return open && placeCase(open, tenant, call) ? { ...found, ...agentView(open) } : found;
  }

  // One case per call, also when the agent sends create_case twice in the same second: the second request waits
  // for the first and gets the same answer.
  const creating = new Map(); // callId -> promise of the first create_case
  async function createCase(args, ctx) {
    const key = ctx.callId;
    if (key && creating.has(key)) {
      await creating.get(key).catch(() => {});
      const opened = caseOf(ctx);
      if (opened) return agentView(opened);
    }
    const run = openCase(args, ctx);
    if (key) creating.set(key, run);
    try {
      return await run;
    } finally {
      if (creating.get(key) === run) creating.delete(key);
    }
  }

  const newAction = (a, call) => ({ id: store.nextId('A'), state: 'planned', detail: '', message: null, actor: a.kind === 'safety_steps' ? voiceActor(call?.channel) : SERVER, ...a, updatedAt: demoNow().toISOString() });

  // A case opened for an unknown caller has no building, so no valve location and no contractor. Once the agent has
  // found the caller by name and address, the case gets both, and the steps that were missing start.
  function placeCase(caseRecord, tenant, call) {
    if (caseRecord.buildingId || caseRecord.category === 'fraud_attempt') return false;
    const { plan, ...place } = factsFor(directory, caseRecord.classification, { tenant, officeOpen: caseRecord.officeOpen, grok: caseRecord.classifiedBy.source === 'grok' });
    Object.assign(caseRecord, place);
    const safety = actionOf(caseRecord, 'safety_steps');
    if (safety) safety.detail = caseRecord.safety.join(' ');
    alertManager(caseRecord, call?.id, { title: 'Manager alerted with the address' });
    addSteps(caseRecord, plan, call);
    store.changed();
    if (call?.channel === 'mazed') runRemaining(caseRecord, 'The caller is identified, the missing steps start', { by: 'agent', title: 'Plan started' });
    return true;
  }

  // Steps the case does not have yet join its plan, before the morning summary.
  function addSteps(caseRecord, plan, call, { quiet = false } = {}) {
    const added = plan.filter((a) => !actionOf(caseRecord, a.kind)).map((a) => newAction(a, call));
    const summary = caseRecord.actions.findIndex((a) => a.kind === 'manager_summary');
    caseRecord.actions.splice(summary < 0 ? caseRecord.actions.length : summary, 0, ...added);
    if (!quiet) for (const action of added) log(caseRecord, { kind: 'plan', title: `Planned: ${action.label}`, reason: action.reason });
    return added;
  }

  // ---- A case is only ever raised ------------------------------------------------------------

  // What the caller says later, or a second create_case, can make a case more serious or add a problem, never less.
  // The steps that were missing start at once, and the manager hears about every danger and every added problem.
  function raise(caseRecord, found, { words, call, by = 'the caller', tell = true, alone = true }) {
    const before = caseRecord.classification;
    const next = combine(before, found);
    const added = next.problems.filter((p) => !before.problems.includes(p));
    const level = severity(next);
    const summary = summaryOf(words);
    const known = !summary || caseRecord.summaryEn.includes(summary);
    // A fraud attempt, or one more thing that only a person can judge, counts next to any other problem.
    const fraud = found.category === 'fraud_attempt' && !caseRecord.flags.includes('fraud');
    const doubt = alone && found.needs_person && !known;
    if (level === severity(before) && !added.length && !fraud && !doubt) return false;
    // An unclear report turns out to be a fraud attempt.
    if (fraud && !next.emergency) Object.assign(next, { category: found.category, reasoning: found.reasoning, safety_actions: [], contractor_trade: 'none' });

    next.summary_en = known ? caseRecord.summaryEn : `${asSentence(caseRecord.summaryEn)} ${summary}`.trim();
    const { plan, ...place } = factsFor(directory, next, { tenant: directory.tenant(caseRecord.tenantId), officeOpen: caseRecord.officeOpen, grok: true });
    // A contractor who was already called stays with the case. Nobody is sent to a place everybody has to leave.
    const visit = actionOf(caseRecord, 'call_contractor');
    if (visit && mustLeave(next.problems) && (visit.state === 'planned' || calls.cancelDial(caseRecord.id))) {
      caseRecord.actions = caseRecord.actions.filter((a) => a !== visit && (a.kind !== 'notify_tenant' || a.state === 'done'));
      log(caseRecord, { kind: 'plan', title: `${caseRecord.contractor.company} not called`, reason: 'Everybody has to leave, so nobody is sent in' });
    }
    if (actionOf(caseRecord, 'call_contractor')) for (const key of ['contractorId', 'contractor']) delete place[key];
    place.estimate = Math.max(place.estimate, caseRecord.estimate || 0);
    Object.assign(caseRecord, place, {
      status: 'open',
      category: next.category,
      categoryLabel: categoryLabel(next.category),
      problems: next.problems,
      emergency: next.emergency,
      needsPerson: next.needs_person,
      urgency: next.urgency,
      summaryEn: next.summary_en,
      reasoning: next.reasoning,
      safetyCodes: next.safety_actions,
      tenantPays: next.tenant_pays,
      ticketDue: null,
      raisedNews: true,
      sourceText: `${caseRecord.sourceText} ${words}`.replace(/\s+/g, ' ').trim().slice(0, 1000),
    });
    const title = level > severity(before) ? `Case raised: ${caseRecord.categoryLabel}${next.emergency ? ', emergency' : ''}`
      : `Added to the case: ${added.length ? added.map(categoryLabel).join(', ') : fraud ? categoryLabel('fraud_attempt') : 'something for the manager'}`;
    log(caseRecord, { kind: 'warn', title, detail: words, reason: `Reported later by ${by}. ${added.length || fraud || doubt ? found.reasoning : next.reasoning}`, callId: call?.id });

    // The ticket and its text are overtaken. The text with the arrival time is a new step.
    const ticket = actionOf(caseRecord, 'ticket');
    const texted = actionOf(caseRecord, 'notify_tenant');
    if (ticket) {
      caseRecord.actions = caseRecord.actions.filter((a) => a !== ticket && a !== texted);
      log(caseRecord, { kind: 'plan', title: 'Ticket withdrawn', reason: 'The case is more serious than first reported' });
    }
    if (level === severity(before)) plan.push({ kind: 'manager_alert', label: 'Alert the manager now', reason: 'The case got more serious during the call' });
    if (fraud) {
      caseRecord.flags.push('fraud');
      plan.push({ kind: 'fraud_flag', label: 'Flag suspected fraud', reason: 'Bank details are never changed by phone' });
    }
    addSteps(caseRecord, plan.filter((a, i) => plan.findIndex((b) => b.kind === a.kind) === i), call);
    runImmediate(caseRecord, { callId: call?.id });
    if (caseRecord.tenant && (added.length || (ticket && texted))) {
      const body = text.tenantRaisedText({ company: directory.company, caseRecord, replaces: Boolean(ticket && texted) });
      const action = actionOf(caseRecord, 'raised_text') || addSteps(caseRecord, [{ kind: 'raised_text', label: `Text ${caseRecord.tenant.name} that the case changed`, reason: 'The tenant has to know what counts now' }], call, { quiet: true })[0];
      setAction(caseRecord, action, 'done', { message: { to: caseRecord.tenant.phone, body }, detail: `Text to ${caseRecord.tenant.name}`, by: 'system' });
      log(caseRecord, { kind: 'text', title: `Text to ${caseRecord.tenant.name}: the case changed`, detail: body, reason: action.reason });
    }
    runRemaining(caseRecord, 'The case got more serious, the missing steps start', { by: 'system', title: 'Plan started' });
    refreshDrafts(caseRecord);
    updateSummary(caseRecord);
    // An agent on our own line hears it now. A Mazed agent gets it with its next tool result.
    const live = tell && calls.activeTenantCall(caseRecord.id);
    if (live && calls.injectSystem(live.id, `Update from the system: the case is now "${caseRecord.categoryLabel}". Tell the caller now: ${agentView(caseRecord).say_to_caller}`)) caseRecord.raisedNews = false;
    store.changed();
    return true;
  }

  // Every new line of the caller, alone and together with everything before it. Only a company rule raises the case here:
  // "thank you" matches none, and is no reason to wake the manager.
  function hearCaller(caseRecord, call) {
    const lines = call.transcript.filter((l) => l.role === 'caller').map((l) => l.text);
    const fresh = lines.slice(call.heard || 0);
    call.heard = lines.length;
    for (const [i, words] of fresh.entries()) {
      const all = lines.slice(0, lines.length - fresh.length + i + 1).join(' ');
      for (const [found, alone] of [[classifyByRules(words), true], [classifyByRules(all), false]]) {
        if (found.matched) raise(caseRecord, found, { words, call, alone });
      }
    }
  }

  // What the agent sees on camera counts like the caller's words.
  function onObservation(caseRecord, words, call) {
    const found = classifyByRules(words);
    if (found.matched) raise(caseRecord, found, { words, call, by: 'the agent, from the picture' });
  }

  // A second create_case: the agent has heard something new. Here a report that no rule covers counts as well.
  function reviewAgain(caseRecord, args, call) {
    const words = String(args.description ?? '').trim();
    if (words) {
      const rules = classifyByRules(words);
      const byAgent = typeof args.category === 'string' && args.category !== '';
      raise(caseRecord, byAgent ? classifier.byAgent(args, rules).result : rules, { words, call, by: 'the agent', tell: false });
    }
    caseRecord.raisedNews = false;
    return agentView(caseRecord);
  }

  async function openCase(args, ctx) {
    const { description, caller_language: language } = args;
    const call = store.getCall(ctx.callId);
    const existing = caseOf(ctx);
    if (existing) return reviewAgain(existing, args, call);
    // A Mazed call always gets its case: without a description the caller-ID tenant and the rules decide.
    const described = String(description ?? '').trim() || (call?.channel === 'mazed' && call.role === 'tenant' ? NO_DESCRIPTION : '');
    if (!described) return { status: 'need_description', message: 'Say in one sentence what the caller reported, then call create_case again.' };

    // create_case identifies the caller itself when nobody asked yet, so a Mazed agent needs one tool step, not two.
    if (call && !call.tenantId && !(call.tools || []).some((t) => t.name === 'lookup_tenant')) lookupTenant({ phone: args.phone }, ctx);
    const tenant = directory.tenant(call?.tenantId) || directory.findTenantByPhone(args.phone || ctx.phone || call?.from);
    const building = tenant ? directory.building(tenant.building) : null;
    const now = rulesNow(config);
    const officeOpen = isOfficeOpen(now);
    const heard = (call?.transcript || []).filter((l) => l.role === 'caller').map((l) => l.text);
    const fullText = [described, ...heard].join(' ');
    const background = config.classifyMode === 'background' && !config.mock && Boolean(config.apiKey);
    const byAgent = typeof args.category === 'string' && args.category !== '';
    const rules = classifyByRules(fullText, { language: tenant?.language });
    const classified = byAgent
      ? classifier.byAgent(args, rules)
      : background
        ? { result: rules, source: 'rules', ms: 0, note: 'Rules first, Grok reviews in the background' }
        : await classifier.byGrok({ description: fullText, tenant, building, officeOpen }, rules);
    const c = { ...classified.result };
    if (language === 'de' || language === 'en') c.caller_language = language;
    // The card shows what this caller reported, not the generic rules sentence. Grok's own summary stays.
    const said = summaryOf(described);
    if (said && (classified.source !== 'grok' || !String(c.summary_en || '').trim())) c.summary_en = said;

    const { plan, ...place } = factsFor(directory, c, { tenant, officeOpen, grok: classified.source === 'grok' });
    const caseRecord = {
      id: `ND-${1000 + store.state.cases.length + 1}`,
      createdAt: demoNow().toISOString(),
      status: 'open',
      scenario: call?.scenario || null,
      scripted: call?.mode === 'text',
      callerPhone: call?.from || ctx.phone || null,
      ...place,
      category: c.category,
      categoryLabel: categoryLabel(c.category),
      problems: c.problems,
      emergency: c.emergency,
      needsPerson: c.needs_person,
      urgency: c.urgency,
      language: c.caller_language,
      summaryEn: c.summary_en,
      // The words the case was classified from: the agent's description and the caller's own lines.
      sourceText: fullText.replace(/\s+/g, ' ').trim().slice(0, 500),
      reasoning: c.reasoning,
      classifiedBy: {
        source: classified.source,
        ms: classified.ms,
        note: classified.note || null,
        model: classified.source === 'grok' ? config.textModel : classified.source === 'agent' ? config.reasoningModel : null,
        platform: classified.source === 'agent' && call?.channel === 'mazed' ? 'mazed' : null,
        overruled: Boolean(classified.overruled),
      },
      officeOpen,
      safetyCodes: c.safety_actions,
      tenantPays: c.tenant_pays,
      ticketDue: c.emergency || c.needs_person ? null : nextOfficeOpening(now),
      eta: null,
      flags: c.category === 'fraud_attempt' ? ['fraud'] : [],
      callIds: call ? [call.id] : [],
      actions: plan.map((a) => newAction(a, call)),
    };
    store.state.cases.push(caseRecord);
    if (call) Object.assign(call, { caseId: caseRecord.id, heard: heard.length });
    recordSafety(caseRecord);
    store.changed();

    const reason = [ctx.openedBy, classifier.how(classified, caseRecord), c.reasoning].map(asSentence).filter(Boolean).join(' ');
    if (ctx.openedBy) caseRecord.openedBy = 'server';
    log(caseRecord, { kind: 'case', actor: classified.source === 'agent' ? `${config.reasoningModel} on Mazed` : SERVER, title: `Case ${caseRecord.id}: ${caseRecord.categoryLabel}${c.emergency ? ', emergency' : ''}`, detail: c.summary_en, reason, callId: ctx.callId });
    if (classified.overruled) {
      caseRecord.flags.push('review');
      log(caseRecord, { kind: 'warn', title: `Rules overruled ${classified.by || 'the agent'}: ${caseRecord.categoryLabel}, emergency ${c.emergency ? 'yes' : 'no'}`, reason: `${classified.by || 'The agent'} said ${classified.said}. The manager should review the plan`, callId: ctx.callId });
    }
    if (classified.raised) {
      caseRecord.flags.push('review');
      log(caseRecord, { kind: 'warn', title: `${classified.by || 'The agent'} raised the case: ${caseRecord.categoryLabel}, emergency ${c.emergency ? 'yes' : 'no'}`, reason: `The company rules said ${classified.said}. The manager should review the plan`, callId: ctx.callId });
    }
    for (const action of caseRecord.actions) log(caseRecord, { kind: 'plan', title: `Planned: ${action.label}`, reason: action.reason });

    runImmediate(caseRecord, ctx);
    // Every tool step costs a Mazed agent about 20 s on the call, our server answers in under a second. So for a Mazed
    // call the whole plan runs now: plumber call, neighbor warning, cost warning or ticket text, and the drafts.
    if (call?.channel === 'mazed') runRemaining(caseRecord, 'Mazed call: the plan runs at once, the agent stays with the caller', { by: 'agent', title: 'Plan started' });
    // What the caller said while Grok was still classifying.
    if (call) hearCaller(caseRecord, call);
    if (background) reviewInBackground(caseRecord, { description: fullText, tenant, building, officeOpen });
    if (config.autopilotMs > 0 && caseRecord.actions.some((a) => a.state === 'planned')) {
      autopilotTimers.set(caseRecord.id, setTimeout(() => runRemaining(caseRecord, 'Autopilot: the agent had not done it yet'), config.autopilotMs));
    }
    return agentView(caseRecord);
  }

  // Background mode: Grok's verdict comes after the plan. Agreement is logged, disagreement goes to the manager.
  function reviewInBackground(caseRecord, input) {
    classifyCase({ config, directory, ...input, timeoutMs: 20000 })
      .then(({ result, source, ms, note }) => {
        if (store.getCase(caseRecord.id) !== caseRecord) return;
        if (source !== 'grok') return log(caseRecord, { kind: 'warn', title: 'Grok review unavailable', reason: note });
        caseRecord.classifiedBy = { source: 'grok', ms, model: config.textModel, note: 'Reviewed after the rules plan' };
        caseRecord.summaryEn = result.summary_en;
        caseRecord.reasoning = result.reasoning;
        if (severity(result) > severity(caseRecord.classification)) {
          caseRecord.flags.push('review');
          raise(caseRecord, mergeClassification(result, caseRecord.classification), { words: result.summary_en, by: 'Grok after its review' });
        } else if (result.category !== caseRecord.category || result.emergency !== caseRecord.emergency) {
          caseRecord.flags.push('review');
          log(caseRecord, { kind: 'warn', title: `Grok disagrees: ${categoryLabel(result.category)}, emergency ${result.emergency ? 'yes' : 'no'}`, reason: `${result.reasoning}. The manager should review the plan` });
        } else {
          log(caseRecord, { kind: 'case', title: `Grok confirmed: ${caseRecord.categoryLabel}${caseRecord.emergency ? ', emergency' : ''}`, reason: `${config.textModel} in ${(ms / 1000).toFixed(1)} s. ${result.reasoning}` });
        }
        refreshDrafts(caseRecord);
        store.changed();
      })
      .catch((error) => console.error('Grok review failed', error));
  }

  // Steps that need no decision run at once: safety steps are read on the call, tickets and fraud flags are written.
  function runImmediate(caseRecord, ctx) {
    const safety = actionOf(caseRecord, 'safety_steps');
    if (safety) setAction(caseRecord, safety, 'done', { detail: caseRecord.safety.join(' '), by: 'agent' });
    const ticket = actionOf(caseRecord, 'ticket');
    if (ticket) {
      setAction(caseRecord, ticket, 'done', { detail: `Due ${caseRecord.ticketDue.en}`, by: 'system' });
      log(caseRecord, { kind: 'action', title: `Ticket for ${caseRecord.ticketDue.en}`, reason: ticket.reason, callId: ctx.callId });
    }
    const fraud = actionOf(caseRecord, 'fraud_flag');
    if (fraud?.state === 'planned') {
      setAction(caseRecord, fraud, 'done', { detail: 'Bank details unchanged. Agent refused on the call.', by: 'system' });
      log(caseRecord, { kind: 'fraud', title: 'Suspected fraud flagged', detail: 'Caller asked to change bank details', reason: fraud.reason, callId: ctx.callId });
    }
    alertManager(caseRecord, ctx.callId);
  }

  // Danger to people, an unclear report or nobody to call: the manager hears now, not in the morning.
  function alertManager(caseRecord, callId, { title = 'Manager alerted' } = {}) {
    const alert = actionOf(caseRecord, 'manager_alert');
    if (!alert) return;
    const where = caseRecord.building ? `${caseRecord.building.address}${caseRecord.tenant ? `, ${caseRecord.tenant.unit}` : ''}` : 'address not known yet';
    const parts = [];
    if (caseRecord.category !== 'fraud_attempt') parts.push(`${caseRecord.categoryLabel} at ${where}.`, asSentence(caseRecord.summaryEn));
    if (caseRecord.flags.includes('fraud')) {
      const callText = store.getCall(callId)?.transcript.map((l) => l.text).join(' ') || '';
      parts.push(text.fraudAlert({ caseRecord, knownContractor: directory.contractorMentionedIn(`${callText} ${caseRecord.summaryEn}`) }));
    }
    if (['running', 'done'].includes(actionOf(caseRecord, 'call_contractor')?.state)) {
      if (mustLeave(caseRecord.problems)) parts.push(`${caseRecord.contractor.company} has already been called, please warn them.`);
      else if (!fittingContractor(caseRecord)) parts.push(`Only ${caseRecord.contractor.company} has been called, no ${caseRecord.classification.contractor_trade} yet.`);
    }
    const detail = parts.join(' ');
    setAction(caseRecord, alert, 'done', { detail, by: 'system' });
    log(caseRecord, { kind: 'action', title, detail, reason: alert.reason, callId });
  }

  // The case's contractor, if the trade fits what the case needs now. A locksmith is no help with a burst pipe.
  function fittingContractor(caseRecord) {
    const needed = caseRecord.classification.contractor_trade;
    const contractor = directory.contractor(caseRecord.contractorId);
    return contractor && (needed === 'none' || contractor.trade === needed) ? contractor : null;
  }

  function callContractor(args, ctx, by = 'agent') {
    const caseRecord = caseOf(ctx);
    const action = actionOf(caseRecord, 'call_contractor');
    if (!action) return { status: 'not_needed', message: 'No contractor call is planned for this case.' };
    if (['running', 'done'].includes(action.state)) return { status: 'already_done', message: `${caseRecord.contractor.company} is already called: ${action.detail || action.state}.` };
    if (action.state !== 'planned') return { status: action.state, contractor: caseRecord.contractor.company, detail: action.detail };
    const call = calls.ringContractor({ caseId: caseRecord.id, contractorId: caseRecord.contractorId, scenario: caseRecord.scenario, scripted: caseRecord.scripted });
    caseRecord.callIds.push(call.id);
    setAction(caseRecord, action, 'running', { detail: action.hint ? 'Not dialed, start it in Mazed' : call.dialPending ? `Calling ${caseRecord.contractor.company} in a moment` : 'Ringing', callId: call.id, by });
    const cost = actionOf(caseRecord, 'cost_warning');
    if (cost?.state === 'planned') notifyTenant({ kind: 'cost_warning' }, { caseId: caseRecord.id }, by);
    return {
      status: 'calling',
      contractor: caseRecord.contractor.company,
      message: `Calling ${caseRecord.contractor.company} now. The caller gets a text with the arrival time as soon as they confirm.`,
    };
  }

  function notifyTenant({ kind, again = false }, ctx, by = 'agent') {
    const caseRecord = caseOf(ctx);
    if (!caseRecord?.tenant) return { status: 'not_possible', message: 'No known tenant to text.' };
    const tenant = directory.tenant(caseRecord.tenantId);
    const contractor = directory.contractor(caseRecord.contractorId);
    const sendText = (action, body, title, reason) => {
      setAction(caseRecord, action, 'done', { message: { to: tenant.phone, body }, detail: `Text to ${tenant.name}`, by });
      log(caseRecord, { kind: 'text', title, detail: body, reason });
      return { status: 'sent', text: body };
    };

    if (kind === 'cost_warning') {
      const action = actionOf(caseRecord, 'cost_warning');
      if (!action || !contractor) return { status: 'not_needed' };
      if (action.state === 'done') return { status: 'already_done', message: 'The cost warning is already texted.', text: action.message.body };
      return sendText(action, text.tenantCostText({ company: directory.company, contractor }), `Cost warning texted to ${tenant.name}`, action.reason);
    }
    const action = actionOf(caseRecord, 'notify_tenant');
    if (!action) return { status: 'not_needed' };
    if (action.state === 'done' && !again) return { status: 'already_done', message: 'The caller already has the text.', text: action.message.body };
    if (kind === 'ticket' || !caseRecord.emergency) {
      return sendText(action, text.tenantTicketText({ company: directory.company, opening: caseRecord.ticketDue }), `${tenant.name} told when the office takes over`, action.reason);
    }
    if (!caseRecord.eta) return { status: 'pending', message: 'The text goes out by itself once the contractor confirms the arrival time.' };
    const body = text.tenantEtaText({ company: directory.company, contractor, etaMinutes: caseRecord.eta.minutes, arrival: caseRecord.eta.arrival, building: directory.building(caseRecord.buildingId), water: caseRecord.category === 'water_damage' });
    return sendText(action, body, `${again ? 'New arrival' : 'Arrival'} time texted to ${tenant.name}`, again ? 'The contractor named another time' : 'Contractor confirmed');
  }

  function notifyNeighbor(args, ctx, by = 'agent') {
    const caseRecord = caseOf(ctx);
    const action = actionOf(caseRecord, 'notify_neighbor');
    if (!action) return { status: 'not_needed', message: 'No neighbor below to warn for this case.' };
    if (action.state === 'done') return { status: 'already_done', message: 'The neighbor below is already warned.' };
    const neighbor = directory.tenant(caseRecord.neighborId);
    const body = text.neighborWarningText({ company: directory.company, neighbor, caller: directory.tenant(caseRecord.tenantId), now: demoNow(), plumberCalled: Boolean(actionOf(caseRecord, 'call_contractor')) });
    const unit = neighbor.unit.split(',')[0];
    setAction(caseRecord, action, 'done', { message: { to: neighbor.phone, body }, detail: `Text to ${neighbor.name}, ${neighbor.unit}`, by });
    log(caseRecord, { kind: 'text', title: `Neighbor below warned: ${neighbor.name}, ${unit}`, detail: body, reason: action.reason });
    return { status: 'sent', neighbor: unit };
  }

  function draft(kind, ctx, by = 'agent') {
    const caseRecord = caseOf(ctx);
    if (!caseRecord?.buildingId) return { status: 'not_needed', message: 'The caller is not on file, so there is no building, owner or insurer to write to yet.' };
    const action = actionOf(caseRecord, kind);
    if (!action) {
      const why = kind === 'owner_email' ? `The estimate is not above the owner's limit of ${euros(caseRecord?.ownerLimit)}.` : 'No insurance report is needed for this case.';
      return { status: 'not_needed', message: why };
    }
    if (action.state === 'done') return { status: 'already_done', message: 'Already approved by the manager.' };
    if (action.state === 'waiting_approval') return { status: 'already_done', message: 'Already drafted. It waits for the manager\'s approval.' };
    const message = composeDraft(caseRecord, kind);
    const first = action.state === 'planned';
    setAction(caseRecord, action, 'waiting_approval', { message, detail: `To ${message.to}`, by });
    if (first) log(caseRecord, { kind: 'draft', title: `Draft ready: ${action.label}`, detail: message.subject, reason: `${action.reason.replace(/\.$/, '')}. Waits for the manager's approval` });
    return { status: 'waiting_for_approval', message: 'Drafted. The manager approves it in the morning, nothing is sent before that.' };
  }

  function composeDraft(caseRecord, kind) {
    const input = {
      company: directory.company,
      caseRecord,
      building: directory.building(caseRecord.buildingId),
      tenant: directory.tenant(caseRecord.tenantId),
      contractor: fittingContractor(caseRecord),
      estimate: caseRecord.estimate,
      ownerLimit: caseRecord.ownerLimit,
    };
    return kind === 'owner_email' ? text.ownerEmail(input) : text.insuranceReport(input);
  }

  // New words on the tenant's call: the case keeps which safety steps were really given and done, and the waiting
  // insurance report follows.
  function recordSafety(caseRecord) {
    const lines = caseRecord.callIds.map((id) => store.getCall(id)).filter((c) => c?.role === 'tenant').flatMap((c) => c.transcript);
    caseRecord.safetyRecord = recordedSafety(caseRecord.safetyCodes, lines);
    refreshDrafts(caseRecord);
  }
  function onTenantLines(call) {
    const caseRecord = call.role === 'tenant' && call.caseId ? store.getCase(call.caseId) : null;
    if (!caseRecord) return;
    hearCaller(caseRecord, call);
    recordSafety(caseRecord);
  }

  // Waiting drafts follow the case: the arrival time, Grok's summary and the call go into them before anyone approves.
  function refreshDrafts(caseRecord) {
    for (const kind of ['owner_email', 'insurance_report']) {
      const d = actionOf(caseRecord, kind);
      if (d?.state === 'waiting_approval') d.message = composeDraft(caseRecord, kind);
    }
  }

  function managerSummary(caseRecord) {
    const action = actionOf(caseRecord, 'manager_summary');
    if (!action) return;
    const body = text.managerSummary({ company: directory.company, caseRecord, tenant: directory.tenant(caseRecord.tenantId), building: directory.building(caseRecord.buildingId), contractor: directory.contractor(caseRecord.contractorId) });
    const first = action.state !== 'done';
    setAction(caseRecord, action, 'done', { message: { to: directory.company.manager_email, body }, detail: `For ${directory.company.manager}`, by: 'system' });
    if (first) log(caseRecord, { kind: 'action', title: 'Morning summary written for the manager', detail: body, reason: action.reason });
  }

  // The summary is written when the tenant's call ends. What the contractor says later still has to reach it.
  function updateSummary(caseRecord) {
    if (actionOf(caseRecord, 'manager_summary')?.state === 'done') managerSummary(caseRecord);
  }

  // ---- Tools for the contractor call --------------------------------------------------------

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
    contractorFailed(caseRecord, { ...CANNOT_COME(caseRecord, reason), callId: call.id });
    return { recorded: true };
  }
  const CANNOT_COME = (caseRecord, reason) => ({
    detail: `Cannot come${reason ? `: ${reason}` : ''}`,
    title: `${caseRecord.contractor.company} cannot come`,
    problem: `cannot come${reason ? ` (${String(reason).trim().replace(/\.$/, '')})` : ''}`,
  });

  // "No, sorry, I can't come after all" on the call takes back an arrival time, whoever wrote it down.
  function onContractorLines(call) {
    const caseRecord = store.getCase(call?.caseId);
    if (caseRecord?.eta?.callId !== call.id || !takesBack(call.transcript, caseRecord.eta.minutes)) return false;
    contractorFailed(caseRecord, { ...CANNOT_COME(caseRecord, 'said so later on the call'), callId: call.id });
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

  // ---- Lifecycle ----------------------------------------------------------------------------

  const TOOLS = {
    lookup_tenant: lookupTenant,
    create_case: createCase,
    call_contractor: callContractor,
    notify_tenant: notifyTenant,
    notify_neighbor: notifyNeighbor,
    draft_owner_email: (args, ctx) => draft('owner_email', ctx),
    draft_insurance_report: (args, ctx) => draft('insurance_report', ctx),
    confirm_arrival: confirmArrival,
    report_unavailable: reportUnavailable,
  };

  async function runTool(name, args = {}, ctx = {}) {
    const tool = TOOLS[name];
    if (!tool) return { error: `Unknown tool ${name}` };
    // A platform agent may call tools out of order. It gets told what to do instead of a crash.
    if (!['lookup_tenant', 'create_case'].includes(name) && !caseOf(ctx)) return { status: 'no_case', message: 'No case yet. Call create_case first.' };
    return tool(args || {}, ctx);
  }

  // Safety net: whatever the agent did not trigger still happens, in a fixed order. A Mazed call runs it at once.
  function runRemaining(caseRecord, reason, { by = 'autopilot', title = null } = {}) {
    clearTimeout(autopilotTimers.get(caseRecord.id));
    const ctx = { caseId: caseRecord.id };
    const pending = (kind) => actionOf(caseRecord, kind)?.state === 'planned';
    const open = ['call_contractor', 'cost_warning', 'notify_neighbor', 'owner_email', 'insurance_report'].filter(pending);
    if (pending('notify_tenant') && !caseRecord.emergency) open.push('notify_tenant');
    if (!open.length) return;
    const n = `${open.length} ${title ? '' : 'remaining '}step${open.length > 1 ? 's' : ''}`;
    log(caseRecord, { kind: 'plan', title: title ? `${title}: ${n}` : `Autopilot runs ${n}`, reason });
    if (pending('call_contractor')) callContractor({}, ctx, by);
    if (pending('cost_warning')) notifyTenant({ kind: 'cost_warning' }, ctx, by);
    if (pending('notify_neighbor')) notifyNeighbor({}, ctx, by);
    if (pending('notify_tenant') && !caseRecord.emergency) notifyTenant({ kind: 'ticket' }, ctx, by);
    if (pending('owner_email')) draft('owner_email', ctx, by);
    if (pending('insurance_report')) draft('insurance_report', ctx, by);
  }

  function onCallEnded(call) {
    const caseRecord = store.getCase(call.caseId);
    if (!caseRecord) return call.role === 'tenant' ? openAfterCall(call) : undefined;
    if (call.role === 'tenant') {
      hearCaller(caseRecord, call);
      runRemaining(caseRecord, caseRecord.tenantId ? 'Tenant call ended' : 'Call ended');
      managerSummary(caseRecord);
      recordSafety(caseRecord);
      return;
    }
    const action = actionOf(caseRecord, 'call_contractor');
    // The plumber agent may hang up without confirm_arrival: the minutes the plumber said in the call still count.
    const heard = arrivalFrom(call.transcript);
    if (!onContractorLines(call) && !caseRecord.eta && action?.state === 'running' && heard?.minutes) {
      confirmArrival({ eta_minutes: heard.minutes }, { callId: call.id }, { source: 'read', reason: 'Read from the plumber call transcript' });
    }
    etaAnnouncements.get(caseRecord.id)?.run();
    if (action?.state === 'running' && heard?.refused) contractorFailed(caseRecord, { ...CANNOT_COME(caseRecord), callId: call.id });
    else if (action?.state === 'running') {
      contractorFailed(caseRecord, { detail: 'Call ended without an arrival time', title: `No arrival time from ${caseRecord.contractor.company}`, problem: 'gave no arrival time', callId: call.id });
    }
  }

  // The caller hung up before a case was open. What was said still counts, unless it was only a greeting.
  function openAfterCall(call) {
    const said = call.transcript.filter((l) => l.role === 'caller').map((l) => l.text).join(' ').trim();
    if (!said || (!classifyByRules(said).matched && said.split(/\s+/).length < 6)) return;
    createCase({ description: said }, { callId: call.id, phone: call.from, openedBy: 'Opened by the server: the call ended before a case was open' })
      .then(() => call.caseId && onCallEnded(call))
      .catch((error) => console.error('No case after the call', error));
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

  function approve(caseId, actionId) {
    const caseRecord = store.getCase(caseId);
    const action = caseRecord?.actions.find((a) => a.id === actionId);
    if (!action || action.state !== 'waiting_approval') return null;
    morningComes(caseRecord);
    // Logged before the check, so "Approved" comes before "Case closed" on the timeline.
    Object.assign(action, { state: 'done', actor: directory.company.manager, approvedAt: demoNow().toISOString(), detail: `Approved for ${action.message.to}. Simulated, nothing was sent`, updatedAt: demoNow().toISOString() });
    log(caseRecord, { kind: 'approval', actor: directory.company.manager, title: `Approved: ${action.label}`, reason: 'One click by the manager' });
    closeIfDone(caseRecord);
    store.changed();
    return action;
  }

  // After a restart nobody follows the calls of the old process any more. Every open case gets its exit: the manager
  // hears about a contractor call that was cut off, and the steps that need no call run now. No phone is dialed for it.
  function recover() {
    // A Mazed caller who is still on the line comes back to the case with the agent's next tool, as after a silence. So
    // does a plumber call.
    const cut = store.state.calls.filter((c) => !['ended', 'missed'].includes(c.status) || c.endedAt === null);
    for (const call of cut) {
      Object.assign(call, { status: 'ended', endedAt: demoNow().toISOString() });
      if (call.role === 'contractor') call.cutOff = true;
      else if (call.channel === 'mazed') Object.assign(call, { idleEnded: true, idleEndedAt: Date.now() });
    }
    for (const caseRecord of store.state.cases.filter((c) => c.status === 'open')) {
      // A snapshot of an older version has no classification to raise from.
      caseRecord.classification ||= classifyByRules(caseRecord.sourceText || caseRecord.summaryEn);
      const call = actionOf(caseRecord, 'call_contractor');
      if (['planned', 'running'].includes(call?.state)) {
        contractorFailed(caseRecord, { detail: 'Cut off by a server restart', title: `The call to ${caseRecord.contractor.company} was cut off`, problem: 'could not be followed after a server restart, so please call them', callId: call.callId });
      }
      if (caseRecord.eta && cut.some((c) => c.id === caseRecord.eta.callId)) {
        alertAboutContractor(caseRecord, `${caseRecord.contractor.company} named ${caseRecord.eta.arrival}, but a server restart cut off the call. Please call them to make sure.`);
      }
      runRemaining(caseRecord, 'The server restarted during the call');
      if (actionOf(caseRecord, 'manager_summary')?.state === 'planned') managerSummary(caseRecord);
    }
  }

  // Entry point for any voice platform's webhook or API call action: phone number plus what was said.
  async function intake({ phone, transcript, summary, language, call_id: externalId }) {
    const at = demoNow().toISOString();
    const call = { id: store.nextId('C'), role: 'tenant', status: 'ended', channel: 'webhook', externalId: externalId || null, from: phone, startedAt: at, endedAt: at, transcript: transcript ? [{ role: 'caller', text: transcript, at }] : [], tools: [] };
    store.state.calls.push(call);
    store.log({ kind: 'call', title: 'Call report from a voice platform', detail: phone, reason: 'Webhook /api/intake', callId: call.id });
    const who = lookupTenant({ phone }, { callId: call.id });
    const result = await createCase({ description: summary || transcript || '', caller_language: language }, { callId: call.id });
    const caseRecord = store.getCase(result.case_id);
    if (!caseRecord) return { ...result, tenant: who.found ? who : null };
    runRemaining(caseRecord, 'Reported by webhook, nobody on our line');
    managerSummary(caseRecord);
    return { ...result, tenant: who.found ? who : null };
  }

  return {
    attachCalls(manager) {
      calls = manager;
    },
    runTool,
    approve,
    close,
    answerFor: agentView,
    intake,
    recover,
    onCallEnded,
    arrivalFromTranscript,
    onTenantLines,
    onObservation,
    onContractorLines,
    onContractorAnswered,
    onContractorMissed,
    clearTimers() {
      for (const timer of autopilotTimers.values()) clearTimeout(timer);
      autopilotTimers.clear();
      for (const { timer } of etaAnnouncements.values()) clearTimeout(timer);
      etaAnnouncements.clear();
    },
  };
}
