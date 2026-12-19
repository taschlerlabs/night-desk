// Classification by Grok on the direct xAI path, with the keyword rules as the fallback.
import { grokJson } from './xai.js';
import { CATEGORIES, SAFETY_CODES, TRADES, URGENCIES, classifyByRules, normalizeClassification } from './rules.js';

export const CLASSIFICATION_SCHEMA = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: CATEGORIES },
    emergency: { type: 'boolean' },
    urgency: { type: 'string', enum: URGENCIES },
    caller_language: { type: 'string', enum: ['en', 'de', 'other'] },
    safety_actions: { type: 'array', items: { type: 'string', enum: SAFETY_CODES } },
    contractor_trade: { type: 'string', enum: TRADES },
    notify: { type: 'array', items: { type: 'string', enum: ['tenant_text', 'neighbor_below', 'owner_email', 'insurance_report', 'manager_alert'] } },
    affects_other_unit: { type: 'boolean' },
    estimated_cost_eur: { type: 'integer', minimum: 0 },
    tenant_pays: { type: 'boolean' },
    summary_en: { type: 'string', description: 'One short sentence in English, no trailing period' },
    reasoning: { type: 'string', description: 'One sentence on why' },
  },
  required: ['category', 'emergency', 'urgency', 'caller_language', 'safety_actions', 'contractor_trade', 'notify', 'affects_other_unit', 'estimated_cost_eur', 'tenant_pays', 'summary_en', 'reasoning'],
  additionalProperties: false,
};

function systemPrompt({ company, building, contractors, officeOpen }) {
  return [
    `You triage tenant calls for ${company.name}, a property manager in Vienna.`,
    `Office hours: ${company.hours}. The office is ${officeOpen ? 'OPEN' : 'CLOSED'} right now.`,
    `Rule: ${company.emergency_rule}`,
    'Heating counts as an emergency only below 15 C. A tenant who is locked out pays the locksmith.',
    'Requests to change bank or payment details are fraud_attempt, never an emergency, no contractor.',
    'Danger to people comes before anything else the caller mentions. Use unclear when no other category fits or you are not sure.',
    'Pick safety_actions only from the enum. Never invent locations, prices or promises.',
    'Estimate the repair cost in euros from the contractor rates below, including damage to other units. Use 0 if unknown.',
    building ? `Building file: ${JSON.stringify(building)}` : 'The caller is not a known tenant.',
    `Contractors: ${JSON.stringify(contractors)}`,
  ].join('\n');
}

// Grok decides category, urgency and whom to notify, inside the fixed lists. The orchestrator keeps the company rules on top.
// Without a key (mock mode, or Grok carried by Mazed), the building rules decide.
export async function classifyCase({ config, directory, description, tenant, building, officeOpen, timeoutMs = config.classifyTimeoutMs }) {
  const fallback = classifyByRules(description, { language: tenant?.language });
  if (config.mock || !config.apiKey) return { result: fallback, source: 'rules', ms: 0, note: null };
  const started = Date.now();
  try {
    const contractors = (building?.contractors || []).map(directory.contractor).filter(Boolean);
    const raw = await grokJson({
      config,
      name: 'case_classification',
      schema: CLASSIFICATION_SCHEMA,
      timeoutMs,
      system: systemPrompt({ company: directory.company, building, contractors, officeOpen }),
      user: `Caller: ${tenant ? `${tenant.name}, ${tenant.unit}, note: ${tenant.note}` : 'unknown'}\nWhat the caller said: ${description}`,
    });
    return { result: normalizeClassification(raw, fallback), source: 'grok', ms: Date.now() - started };
  } catch (error) {
    const reason = error.name === 'AbortError' ? `Grok took over ${timeoutMs} ms` : error.message;
    return { result: fallback, source: 'rules', ms: Date.now() - started, note: `${reason}, used building rules` };
  }
}
