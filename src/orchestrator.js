import { classifyCase } from './classify.js';
import { CATEGORIES, buildPlan, categoryLabel, classifyByRules, clockTime, mergeClassification, demoNow, estimateCost, isOfficeOpen, nextOfficeOpening, nowMs, rulesNow, safetySteps, shortName } from './rules.js';
import * as text from './messages.js';
import { etaSystemMessage } from './prompts.js';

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

// What a Mazed case says when the agent gave no description at all.
const NO_DESCRIPTION = 'Caller reported a problem on the after-hours line';

const UNITS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const TEENS = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
// "twenty five minutes" -> "25 minutes". Only a spelled number right before "minutes" changes.
function spelledMinutes(text) {
  const unit = Object.keys(UNITS).join('|');
  const word = `(?:(${Object.keys(TENS).join('|')})(?:[\\s-]+(${unit}))?|(${Object.keys(TEENS).join('|')})|(${unit}))`;
  return String(text).replace(new RegExp(`\\b${word}(?=\\s*(?:minutes?|mins?|min\\b))`, 'g'), (m, tens, tensUnit, teen, single) => {
    if (tens) return String(TENS[tens] + (tensUnit ? UNITS[tensUnit] : 0));
    return String(teen ? TEENS[teen] : UNITS[single]);
  });
}

// The arrival minutes the plumber named in a call transcript: the plumber's (never the agent's) last statement with
// a number of minutes from 5 to 240. "40 minutes", "in 40 min", "half an hour" (30), "an hour" (60), a bare "45".
// Without a clear number, null.
const PLUMBER_ROLES = new Set(['caller', 'contractor', 'user', 'human', 'callee', 'customer', 'plumber']);
export function minutesFromTranscript(lines) {
  const said = (Array.isArray(lines) ? lines : []).filter((l) => PLUMBER_ROLES.has(String(l?.role || '').toLowerCase()) && typeof l.text === 'string');
  for (const line of [...said].reverse()) {
    const text = line.text.toLowerCase();
    let minutes = null;
    // Speech recognition writes "twenty minutes" as words: those count too, only right before "minutes".
    const counted = /(\d{1,3})\s*(?:minutes?|mins?|min\b)/.exec(spelledMinutes(text));
    if (counted) minutes = Number(counted[1]);
    else if (/\b(an hour and a half|one and a half hours?|hour and a half)\b/.test(text)) minutes = 90;
    else if (/\bhalf an hour\b/.test(text)) minutes = 30;
    else if (/\b(quarter of an hour|a quarter hour)\b/.test(text)) minutes = 15;
    else if (/\b(an|one) hour\b/.test(text)) minutes = 60;
    else {
      const numbers = text.match(/\b\d{1,3}\b/g) || [];
      if (numbers.length === 1 && !/\d\s*[:.]\s*\d/.test(text)) minutes = Number(numbers[0]);
    }
    if (minutes !== null && minutes >= 5 && minutes <= 240) return minutes;
  }
  return null;
}

// The backend's brain: opens cases, plans the actions from the classification and the company rules, runs them
// when the agent asks (or on autopilot), and logs every step with its time and reason.
export function createOrchestrator({ config, store, directory }) {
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

  // A case with drafts closes once the manager approved them and every other step is done, in whatever order.
  function closeIfDone(caseRecord) {
    if (!caseRecord || caseRecord.status === 'closed') return;
    if (!caseRecord.actions.some((a) => a.needsApproval)) return;
    if (!caseRecord.actions.every((a) => ['done', 'failed'].includes(a.state))) return;
    caseRecord.status = 'closed';
    log(caseRecord, { kind: 'closed', title: 'Case closed', reason: 'Every step done, the manager approved the drafts' });
  }

  // ---- Tools for the tenant call ------------------------------------------------------------

  function lookupTenant({ phone, name, address }, ctx) {
    const call = store.getCall(ctx.callId);
    const tenant = directory.findTenantByPhone(phone || call?.from) || (name ? directory.findTenantByName(name, address) : null);
    if (!tenant) {
      // Logged once per call, however often the agent asks again.
      if (!call?.notFoundLogged) store.log({ kind: 'case', title: 'Caller not in the tenant list', detail: phone || call?.from, callId: ctx.callId });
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

  // The agent's own classification from the call. The company rules win where they matched, every overrule goes
  // to the manager for review.
  const AGENT_FIELDS = ['category', 'emergency', 'urgency', 'safety_actions', 'contractor_trade', 'affects_other_unit'];
  function classifyByAgent(args, rules) {
    const raw = Object.fromEntries(AGENT_FIELDS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
    const result = mergeClassification(raw, rules);
    const kept = raw.category === result.category;
    if (kept && !rules.matched) {
      result.summary_en = String(args.description || '').trim().replace(/\.$/, '') || categoryLabel(result.category);
      result.reasoning = 'No company rule matched, so the agent judged it from the call.';
    }
    const overruled = !kept || (raw.emergency !== undefined && Boolean(raw.emergency) !== result.emergency);
    return { result, source: kept ? 'agent' : 'rules', ms: 0, note: kept ? null : OVERRULED, overruled, said: verdict(raw) };
  }

  const OVERRULED = "the agent's choice was overruled";
  const verdict = ({ category, emergency }) =>
    `${CATEGORIES.includes(category) ? categoryLabel(category) : 'an unknown category'}, emergency ${emergency === undefined ? 'not given' : emergency ? 'yes' : 'no'}`;

  // The same rule for the direct xAI path: where a company rule matched, its category, safety steps and trade stand.
  // Grok adds the words, and that another unit is affected. A different category or emergency goes to the manager.
  async function classifyByGrok(input, rules) {
    const classified = await classifyCase({ config, directory, ...input });
    const { source, result } = classified;
    if (source !== 'grok' || !rules.matched) return classified;
    const merged = mergeClassification(result, rules);
    if (result.category !== rules.category || result.emergency !== rules.emergency) {
      return { ...classified, result: merged, source: 'rules', note: OVERRULED, overruled: true, said: verdict(result) };
    }
    const { summary_en, reasoning, estimated_cost_eur, caller_language } = result;
    return { ...classified, result: { ...merged, summary_en, reasoning, estimated_cost_eur, caller_language } };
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

  // Everything about a case that depends on who called: building file, safety steps, contractor, neighbor and plan.
  function placeOf(c, { tenant, officeOpen, grok = false }) {
    const building = tenant ? directory.building(tenant.building) : null;
    const contractor = building ? directory.contractorFor(building.id, c.contractor_trade) : null;
    const neighbor = tenant ? directory.neighborBelow(tenant) : null;
    // Water damage above another apartment always warns the neighbor below, whether or not the caller said "below".
    if (c.category === 'water_damage' && neighbor) {
      c.affects_other_unit = true;
      if (!(c.notify || []).includes('neighbor_below')) c.notify = [...(c.notify || []), 'neighbor_below'];
    }
    // Grok may estimate more than the contractor's rates give, never less: the owner's limit must not be talked down.
    if (grok && c.estimated_cost_eur < estimateCost({ ...c, estimated_cost_eur: 0 }, contractor)) c.estimated_cost_eur = 0;
    const ownerLimit = building ? directory.ownerLimit(building.id) : 0;
    const plan = buildPlan({ classification: c, tenant, building, contractor, neighbor, ownerLimit, officeOpen });
    return {
      plan,
      tenantId: tenant?.id || null,
      tenant: tenant ? { name: tenant.name, unit: tenant.unit, phone: tenant.phone, language: tenant.language } : null,
      buildingId: building?.id || null,
      building: building
        ? {
            address: building.address,
            mainValve: building.main_water_valve,
            insurer: shortName(building.insurance.insurer),
            policy: building.insurance.policy,
            deductible: building.insurance.deductible_eur,
            owner: building.owner.name,
          }
        : null,
      safety: safetySteps(c.safety_actions, building),
      contractorId: contractor && plan.some((a) => a.kind === 'call_contractor') ? contractor.id : null,
      contractor: contractor ? { company: shortName(contractor.company), contact: contractor.contact || null, trade: contractor.trade, phone: contractor.phone, callout: contractor.callout_eur, hourly: contractor.hourly_eur } : null,
      estimate: estimateCost(c, contractor),
      ownerLimit,
      neighborId: neighbor?.id || null,
      neighborUnit: neighbor?.unit || null,
    };
  }

  // A case opened for an unknown caller has no building, so no valve location and no contractor. Once the agent has
  // found the caller by name and address, the case gets both, and the steps that were missing start.
  const unplaced = new Map(); // caseId -> { c: classification, grok }
  function placeCase(caseRecord, tenant, call) {
    const { c, grok } = unplaced.get(caseRecord.id) || {};
    if (!c || caseRecord.category === 'fraud_attempt') return false;
    unplaced.delete(caseRecord.id);
    const { plan, ...place } = placeOf(c, { tenant, officeOpen: caseRecord.officeOpen, grok });
    Object.assign(caseRecord, place);
    const safety = actionOf(caseRecord, 'safety_steps');
    if (safety) safety.detail = caseRecord.safety.join(' ');
    const added = plan.filter((a) => !actionOf(caseRecord, a.kind)).map((a) => newAction(a, call));
    const summary = caseRecord.actions.findIndex((a) => a.kind === 'manager_summary');
    caseRecord.actions.splice(summary < 0 ? caseRecord.actions.length : summary, 0, ...added);
    for (const action of added) log(caseRecord, { kind: 'plan', title: `Planned: ${action.label}`, reason: action.reason });
    store.changed();
    if (call?.channel === 'mazed') runRemaining(caseRecord, 'The caller is identified, the missing steps start', { by: 'agent', title: 'Plan started' });
    return true;
  }

  async function openCase(args, ctx) {
    const { description, caller_language: language } = args;
    const call = store.getCall(ctx.callId);
    const existing = caseOf(ctx);
    if (existing) return agentView(existing);
    // A Mazed call always gets its case: without a description the caller-ID tenant and the rules decide.
    const described = String(description ?? '').trim() || (call?.channel === 'mazed' && call.role === 'tenant' ? NO_DESCRIPTION : '');
    if (!described) return { status: 'need_description', message: 'Say in one sentence what the caller reported, then call create_case again.' };

    // create_case identifies the caller itself when nobody asked yet, so a Mazed agent needs one tool step, not two.
    if (call && !call.tenantId && !(call.tools || []).some((t) => t.name === 'lookup_tenant')) lookupTenant({ phone: args.phone }, ctx);
    const tenant = directory.tenant(call?.tenantId) || directory.findTenantByPhone(args.phone || ctx.phone || call?.from);
    const building = tenant ? directory.building(tenant.building) : null;
    const now = rulesNow(config);
    const officeOpen = isOfficeOpen(now);
    const fullText = [described, ...(call?.transcript || []).filter((l) => l.role === 'caller').map((l) => l.text)].join(' ');
    const background = config.classifyMode === 'background' && !config.mock && Boolean(config.apiKey);
    const byAgent = typeof args.category === 'string' && args.category !== '';
    const rules = classifyByRules(fullText, { language: tenant?.language });
    const classified = byAgent
      ? classifyByAgent(args, rules)
      : background
        ? { result: rules, source: 'rules', ms: 0, note: 'Rules first, Grok reviews in the background' }
        : await classifyByGrok({ description: fullText, tenant, building, officeOpen }, rules);
    const c = classified.result;
    if (language === 'de' || language === 'en') c.caller_language = language;
    // The card shows what this caller reported, not the generic rules sentence. Grok's own summary stays.
    const said = summaryOf(described);
    if (said && (classified.source !== 'grok' || !String(c.summary_en || '').trim())) c.summary_en = said;

    const { plan, ...place } = placeOf(c, { tenant, officeOpen, grok: classified.source === 'grok' });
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
      emergency: c.emergency,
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
      ticketDue: c.emergency ? null : nextOfficeOpening(now),
      eta: null,
      flags: c.category === 'fraud_attempt' ? ['fraud'] : [],
      callIds: call ? [call.id] : [],
      actions: plan.map((a) => newAction(a, call)),
    };
    store.state.cases.push(caseRecord);
    if (!tenant) unplaced.set(caseRecord.id, { c, grok: classified.source === 'grok' });
    if (call) call.caseId = caseRecord.id;
    store.changed();

    const how =
      classified.source === 'grok'
        ? `Grok (${config.textModel}) classified it in ${(classified.ms / 1000).toFixed(1)} s`
        : classified.source === 'agent'
          ? `Classified on the call by the agent (${config.reasoningModel} reasoning${caseRecord.classifiedBy.platform === 'mazed' ? ' on Mazed' : ''}), checked against company rules`
          : classified.note === OVERRULED
            ? `Classified by the company rules, ${OVERRULED}`
            : classified.note || '';
    const trimmedWhy = String(c.reasoning || '').trim();
    const why = !trimmedWhy ? '' : /[.!?]$/.test(trimmedWhy) ? trimmedWhy : `${trimmedWhy}.`;
    const howText = String(how || '').trim().replace(/[.]+$/, '');
    const classifiedReason = howText && why ? `${howText}. ${why}` : howText ? `${howText}.` : why;
    // A case the server opened because the agent skipped create_case says so first.
    const reason = ctx.openedBy ? `${ctx.openedBy}. ${classifiedReason}`.trim() : classifiedReason;
    if (ctx.openedBy) caseRecord.openedBy = 'server';
    log(caseRecord, { kind: 'case', actor: classified.source === 'agent' ? `${config.reasoningModel} on Mazed` : SERVER, title: `Case ${caseRecord.id}: ${caseRecord.categoryLabel}${c.emergency ? ', emergency' : ''}`, detail: c.summary_en, reason, callId: ctx.callId });
    if (classified.overruled) {
      caseRecord.flags.push('review');
      log(caseRecord, { kind: 'warn', title: `Rules overruled the agent: ${caseRecord.categoryLabel}, emergency ${c.emergency ? 'yes' : 'no'}`, reason: `The agent said ${classified.said}. The manager should review the plan`, callId: ctx.callId });
    }
    for (const action of caseRecord.actions) log(caseRecord, { kind: 'plan', title: `Planned: ${action.label}`, reason: action.reason });

    runImmediate(caseRecord, ctx);
    // Every tool step costs a Mazed agent about 20 s on the call, our server answers in under a second. So for a Mazed
    // call the whole plan runs now: plumber call, neighbor warning, cost warning or ticket text, and the drafts.
    if (call?.channel === 'mazed') runRemaining(caseRecord, 'Mazed call: the plan runs at once, the agent stays with the caller', { by: 'agent', title: 'Plan started' });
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
        if (result.category !== caseRecord.category || result.emergency !== caseRecord.emergency) {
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
    if (fraud) {
      const callText = store.getCall(ctx.callId)?.transcript.map((l) => l.text).join(' ') || '';
      const known = directory.contractorMentionedIn(`${callText} ${caseRecord.summaryEn}`);
      setAction(caseRecord, fraud, 'done', { detail: 'Bank details unchanged. Agent refused on the call.', by: 'system' });
      log(caseRecord, { kind: 'fraud', title: 'Suspected fraud flagged', detail: 'Caller asked to change bank details', reason: fraud.reason, callId: ctx.callId });
      const alert = actionOf(caseRecord, 'manager_alert');
      setAction(caseRecord, alert, 'done', { detail: text.fraudAlert({ caseRecord, knownContractor: known }), by: 'system' });
      log(caseRecord, { kind: 'action', title: 'Manager alerted', detail: alert.detail, reason: alert.reason });
      return;
    }
    // Gas, fire, a person stuck in the elevator, a break-in: the manager hears now, not in the morning.
    const alert = actionOf(caseRecord, 'manager_alert');
    if (alert) {
      const where = caseRecord.building ? `${caseRecord.building.address}${caseRecord.tenant ? `, ${caseRecord.tenant.unit}` : ''}` : 'address not known yet';
      const detail = `${caseRecord.categoryLabel} at ${where}. ${caseRecord.summaryEn}.`.replace(/\.\.$/, '.');
      setAction(caseRecord, alert, 'done', { detail, by: 'system' });
      log(caseRecord, { kind: 'action', title: 'Manager alerted', detail, reason: alert.reason, callId: ctx.callId });
    }
  }

  // What the voice agent hears back from create_case.
  function agentView(caseRecord) {
    const internal = ['safety_steps', 'ticket', 'fraud_flag', 'manager_alert', 'manager_summary'];
    const mazed = caseRecord.callIds.some((id) => store.getCall(id)?.channel === 'mazed' && store.getCall(id)?.role === 'tenant');
    const fraud = caseRecord.category === 'fraud_attempt';
    const steps = caseRecord.actions.filter((a) => !internal.includes(a.kind));
    // The arrival text goes out by itself once the contractor confirms, so it is never the agent's step.
    const open = steps.filter((a) => a.state === 'planned' && !(a.kind === 'notify_tenant' && caseRecord.emergency)).map((a) => a.kind);
    // A Mazed agent reads short flat answers best: what to say, the case id and one instruction. The plan already runs.
    if (mazed) {
      const unknown = !caseRecord.buildingId && !fraud;
      const say = fraud ? "I can't change payment details by phone. The property manager will call back on the number on file." : sayForMazed(caseRecord);
      return {
        say_to_caller: unknown ? `${say} Can you tell me your street and apartment number?`.trim() : say,
        case_id: caseRecord.id,
        next_step: unknown
          ? 'Read say_to_caller now. Then call lookup_tenant with the name and address the caller says.'
          : open.length ? `Read say_to_caller now. Then call ${open.join(', ')}.` : 'Read say_to_caller now.',
      };
    }
    return {
      // Spoken first: the voice model reads this out word for word, so the caller hears the steps from the building file.
      say_to_caller: fraud
        ? "I can't change payment details by phone. The property manager will call back on the number on file."
        : caseRecord.safety.slice(0, 2).join(' ') || (caseRecord.ticketDue ? `Our office will take care of it on ${caseRecord.ticketDue.en}.` : ''),
      case_id: caseRecord.id,
      category: caseRecord.category,
      emergency: caseRecord.emergency,
      urgency: caseRecord.urgency,
      safety_steps: caseRecord.safety,
      next_actions: steps.map((a) => a.kind),
      // For the agent, not to be read out: without a known building there is no valve location or contractor yet.
      ...(!caseRecord.buildingId && !fraud ? { agent_hint: 'Ask for the street and unit, then call lookup_tenant with name and address.' } : {}),
      contractor: caseRecord.contractorId ? caseRecord.contractor.company : null,
      cost_warning: caseRecord.tenantPays && caseRecord.contractor ? `Callout EUR ${caseRecord.contractor.callout} and EUR ${caseRecord.contractor.hourly} per hour, paid by the tenant` : null,
      ticket_due: caseRecord.ticketDue ? caseRecord.ticketDue.en : null,
      fraud: caseRecord.flags.includes('fraud') ? 'Refuse. Do not change any bank details. The manager calls back on the number on file.' : null,
    };
  }

  // One answer the Mazed agent reads out: the safety steps from the building file, then what is already under way.
  // At most three short sentences: the first safety steps (112 always among them), then what is under way.
  function sayForMazed(caseRecord) {
    let codes = caseRecord.safetyCodes.filter((code) => !['take_photos', 'avoid_electrics'].includes(code));
    if (codes.includes('call_112') && codes.indexOf('call_112') > 1) codes = [codes[0], 'call_112'];
    const state = (kind) => actionOf(caseRecord, kind)?.state;
    const calling = ['running', 'done'].includes(state('call_contractor'));
    const warned = state('notify_neighbor') === 'done';
    const after = [];
    if (calling) {
      after.push(`I'm calling ${caseRecord.contractor.company} now${warned ? " and I've warned your neighbor below" : ''}, you'll get a text with the arrival time.`);
      if (caseRecord.tenantPays) after.push(`The callout costs EUR ${caseRecord.contractor.callout} plus EUR ${caseRecord.contractor.hourly} per hour, which you pay yourself.`);
    } else if (!caseRecord.emergency && caseRecord.ticketDue) {
      after.push(`Our office will take care of it on ${caseRecord.ticketDue.en}, you'll get a text with the details.`);
    } else if (state('manager_alert') === 'done') after.push("I've alerted the property manager.");
    else if (warned) after.push("I've warned your neighbor below.");
    const safety = safetySteps(codes, directory.building(caseRecord.buildingId)).slice(0, Math.max(1, 3 - after.length));
    return [...safety, ...after].slice(0, 3).join(' ');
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

  function notifyTenant({ kind }, ctx, by = 'agent') {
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
      return sendText(action, text.tenantCostText({ contractor }), `Cost warning texted to ${tenant.name}`, action.reason);
    }
    const action = actionOf(caseRecord, 'notify_tenant');
    if (!action) return { status: 'not_needed' };
    if (action.state === 'done') return { status: 'already_done', message: 'The caller already has the text.', text: action.message.body };
    if (kind === 'ticket' || !caseRecord.emergency) {
      return sendText(action, text.tenantTicketText({ opening: caseRecord.ticketDue }), `${tenant.name} told when the office takes over`, action.reason);
    }
    if (!caseRecord.eta) return { status: 'pending', message: 'The text goes out by itself once the contractor confirms the arrival time.' };
    const body = text.tenantEtaText({ contractor, etaMinutes: caseRecord.eta.minutes, arrival: caseRecord.eta.arrival, building: directory.building(caseRecord.buildingId), water: caseRecord.category === 'water_damage' });
    return sendText(action, body, `Arrival time texted to ${tenant.name}`, 'Contractor confirmed');
  }

  function notifyNeighbor(args, ctx, by = 'agent') {
    const caseRecord = caseOf(ctx);
    const action = actionOf(caseRecord, 'notify_neighbor');
    if (!action) return { status: 'not_needed', message: 'No neighbor below to warn for this case.' };
    if (action.state === 'done') return { status: 'already_done', message: 'The neighbor below is already warned.' };
    const neighbor = directory.tenant(caseRecord.neighborId);
    const body = text.neighborWarningText({ neighbor, caller: directory.tenant(caseRecord.tenantId), now: demoNow(), plumberCalled: Boolean(actionOf(caseRecord, 'call_contractor')) });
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
      const why = kind === 'owner_email' ? `The estimate is not above the owner's limit of EUR ${caseRecord?.ownerLimit}.` : 'No insurance report is needed for this case.';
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
      caseRecord,
      building: directory.building(caseRecord.buildingId),
      tenant: directory.tenant(caseRecord.tenantId),
      contractor: directory.contractor(caseRecord.contractorId),
      estimate: caseRecord.estimate,
      ownerLimit: caseRecord.ownerLimit,
      // The report says only what was said on the tenant's call.
      lines: caseRecord.callIds.map((id) => store.getCall(id)).filter((c) => c?.role === 'tenant').flatMap((c) => c.transcript),
    };
    return kind === 'owner_email' ? text.ownerEmail(input) : text.insuranceReport(input);
  }

  // New words on the tenant's call: the waiting insurance report follows what was really said and done.
  function onTenantLines(call) {
    const caseRecord = call.role === 'tenant' && call.caseId ? store.getCase(call.caseId) : null;
    if (caseRecord) refreshDrafts(caseRecord);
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
    const body = text.managerSummary({ caseRecord, tenant: directory.tenant(caseRecord.tenantId), building: directory.building(caseRecord.buildingId), contractor: directory.contractor(caseRecord.contractorId) });
    const first = action.state !== 'done';
    setAction(caseRecord, action, 'done', { message: { to: directory.company.manager_email, body }, detail: `For ${directory.company.manager}`, by: 'system' });
    if (first) log(caseRecord, { kind: 'action', title: 'Morning summary written for the manager', detail: body, reason: action.reason });
  }

  // ---- Tools for the contractor call --------------------------------------------------------

  function confirmArrival({ eta_minutes: minutes, note }, ctx, { reason = 'Said on the outbound call, written back to the case' } = {}) {
    const call = store.getCall(ctx.callId);
    const caseRecord = store.getCase(call?.caseId);
    if (!caseRecord) return { recorded: false };
    // The first arrival a contractor call gives stays: a repeat on the same call changes nothing.
    if (caseRecord.eta && caseRecord.eta.callId === call.id) return { recorded: true, eta_minutes: caseRecord.eta.minutes, arrival: caseRecord.eta.arrival };
    const eta = Math.max(1, Math.round(Number(minutes) || 0));
    const arrival = clockTime(new Date(nowMs() + eta * 60000));
    caseRecord.eta = { minutes: eta, arrival, confirmedAt: demoNow().toISOString(), note: note || null, callId: call.id };
    const action = actionOf(caseRecord, 'call_contractor');
    if (action) setAction(caseRecord, action, 'done', { detail: `Arrives at about ${arrival}, in ${eta} minutes` });
    log(caseRecord, { kind: 'action', actor: contractorActor(call), title: `${who(caseRecord)} confirmed: ${arrival} (${eta} minutes)`, reason, callId: call.id });

    notifyTenant({ kind: 'eta' }, { caseId: caseRecord.id }, 'system');
    refreshDrafts(caseRecord);
    if (actionOf(caseRecord, 'manager_summary')?.state === 'done') managerSummary(caseRecord);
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
    const delay = config.mock ? Math.max(1, 8000 * config.mockSpeed) : 8000;
    etaAnnouncements.set(caseRecord.id, { run, timer: setTimeout(run, delay) });
  }

  function reportUnavailable({ reason }, ctx) {
    const call = store.getCall(ctx.callId);
    const caseRecord = store.getCase(call?.caseId);
    const action = actionOf(caseRecord, 'call_contractor');
    if (action) setAction(caseRecord, action, 'failed', { detail: `Cannot come: ${reason}` });
    log(caseRecord, { kind: 'warn', title: `${caseRecord?.contractor?.company} cannot come`, detail: reason, reason: 'The manager has to find another firm' });
    const tenantCall = caseRecord && calls.activeTenantCall(caseRecord.id);
    if (tenantCall) calls.injectSystem(tenantCall.id, `Update from the system: ${caseRecord.contractor.company} cannot come. The manager is alerted and will organize another firm. Tell the caller honestly and repeat the safety steps.`);
    return { recorded: true };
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
    if (!caseRecord) return;
    if (call.role === 'tenant') {
      runRemaining(caseRecord, 'Tenant call ended');
      managerSummary(caseRecord);
      refreshDrafts(caseRecord);
      return;
    }
    const action = actionOf(caseRecord, 'call_contractor');
    // The plumber agent may hang up without confirm_arrival: the minutes the plumber said in the call still count.
    if (!caseRecord.eta && action?.state === 'running') {
      const minutes = minutesFromTranscript(call.transcript);
      if (minutes) confirmArrival({ eta_minutes: minutes }, { callId: call.id }, { reason: 'Read from the plumber call transcript' });
    }
    etaAnnouncements.get(caseRecord.id)?.run();
    if (action?.state === 'running') {
      setAction(caseRecord, action, 'failed', { detail: 'Call ended without an arrival time' });
      log(caseRecord, { kind: 'warn', title: `No arrival time from ${caseRecord.contractor.company}`, reason: 'The manager has to follow up', callId: call.id });
    }
  }

  // Mazed's transcript can arrive after our side already ended the plumber call: its minutes still count.
  function arrivalFromTranscript(call) {
    const caseRecord = store.getCase(call?.caseId);
    if (!caseRecord || caseRecord.eta) return null;
    const minutes = minutesFromTranscript(call.transcript);
    return minutes ? confirmArrival({ eta_minutes: minutes }, { callId: call.id }, { reason: 'Read from the plumber call transcript' }) : null;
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
    const action = actionOf(caseRecord, 'call_contractor');
    if (action) setAction(caseRecord, action, 'failed', { detail: 'No answer' });
    log(caseRecord, { kind: 'warn', title: `${caseRecord.contractor.company} did not answer`, reason: 'The manager has to follow up' });
  }

  function approve(caseId, actionId) {
    const caseRecord = store.getCase(caseId);
    const action = caseRecord?.actions.find((a) => a.id === actionId);
    if (!action || action.state !== 'waiting_approval') return null;
    // Logged before the check, so "Approved" comes before "Case closed" on the timeline.
    Object.assign(action, { state: 'done', actor: directory.company.manager, approvedAt: demoNow().toISOString(), detail: `Approved, sent to ${action.message.to} (simulated)`, updatedAt: demoNow().toISOString() });
    log(caseRecord, { kind: 'approval', actor: directory.company.manager, title: `Approved: ${action.label}`, reason: 'One click by the manager' });
    closeIfDone(caseRecord);
    store.changed();
    return action;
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
    intake,
    onCallEnded,
    arrivalFromTranscript,
    onTenantLines,
    onContractorAnswered,
    onContractorMissed,
    clearTimers() {
      for (const timer of autopilotTimers.values()) clearTimeout(timer);
      autopilotTimers.clear();
      for (const { timer } of etaAnnouncements.values()) clearTimeout(timer);
      etaAnnouncements.clear();
      unplaced.clear();
    },
  };
}
