// What the voice agent hears back once a case is open. The caller hears it next, so every word comes from the case.
import { mustLeave, safetySteps } from './rules.js';

export function createAnswers({ store, directory }) {
  const actionOf = (caseRecord, kind) => caseRecord.actions.find((a) => a.kind === kind);

  // What the voice agent hears back from create_case.
  function agentView(caseRecord) {
    const internal = ['safety_steps', 'ticket', 'fraud_flag', 'manager_alert', 'contractor_alert', 'raised_text', 'manager_summary'];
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
        : firstSteps(caseRecord, 2).concat(alerted(caseRecord) ? ALERTED : []).join(' ') || (caseRecord.ticketDue ? `Our office will take care of it on ${caseRecord.ticketDue.en}.` : ''),
      case_id: caseRecord.id,
      category: caseRecord.category,
      emergency: caseRecord.emergency,
      urgency: caseRecord.urgency,
      safety_steps: caseRecord.safety,
      next_actions: steps.map((a) => a.kind),
      // For the agent, not to be read out: without a known building there is no valve location or contractor yet.
      ...(!caseRecord.buildingId && !fraud ? { agent_hint: 'Ask for the street and unit, then call lookup_tenant with name and address.' } : {}),
      contractor: caseRecord.contractorId ? caseRecord.contractor.company : null,
      cost_warning: caseRecord.tenantPays && caseRecord.contractor ? `Callout ${caseRecord.contractor.callout} euros and ${caseRecord.contractor.hourly} euros per hour, paid by the tenant` : null,
      ticket_due: caseRecord.ticketDue ? caseRecord.ticketDue.en : null,
      fraud: caseRecord.flags.includes('fraud') ? 'Refuse. Do not change any bank details. The manager calls back on the number on file.' : null,
    };
  }

  const ALERTED = "I've alerted the property manager.";
  const alerted = (caseRecord) => actionOf(caseRecord, 'manager_alert')?.state === 'done';

  // The safety steps to say first. The emergency number is always among them.
  function firstSteps(caseRecord, count) {
    let codes = caseRecord.safetyCodes.filter((code) => !['take_photos', 'avoid_electrics'].includes(code));
    const number = codes.findIndex((code) => ['call_112', 'call_ambulance'].includes(code));
    if (number >= count) codes = [...codes.slice(0, count - 1), codes[number]];
    return safetySteps(codes, directory.building(caseRecord.buildingId)).slice(0, count);
  }

  // One answer the Mazed agent reads out: the safety steps from the building file, then what is already under way.
  // At most three short sentences: the first safety steps (112 always among them), then what is under way.
  function sayForMazed(caseRecord) {
    const state = (kind) => actionOf(caseRecord, kind)?.state;
    const calling = ['running', 'done'].includes(state('call_contractor')) && !mustLeave(caseRecord.problems);
    const warned = state('notify_neighbor') === 'done';
    const after = [];
    if (calling) {
      after.push(`I'm calling ${caseRecord.contractor.company} now${warned ? " and I've warned your neighbor below" : ''}, you'll get a text with the arrival time.`);
      if (caseRecord.tenantPays) after.push(`The callout costs ${caseRecord.contractor.callout} euros plus ${caseRecord.contractor.hourly} euros per hour, which you pay yourself.`);
      // The firm on its way can't solve the worse problem.
      const needed = caseRecord.classification.contractor_trade;
      if (alerted(caseRecord) && needed !== 'none' && needed !== caseRecord.contractor.trade) after.push(ALERTED);
    } else if (!caseRecord.emergency && caseRecord.ticketDue) {
      after.push(`Our office will take care of it on ${caseRecord.ticketDue.en}, you'll get a text with the details.`);
    } else if (alerted(caseRecord)) after.push(ALERTED);
    else if (warned) after.push("I've warned your neighbor below.");
    return [...firstSteps(caseRecord, Math.max(1, 3 - after.length)), ...after].slice(0, 3).join(' ');
  }

  return { agentView };
}
