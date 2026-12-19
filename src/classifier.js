// Who classifies a case: the voice agent on the call or Grok, always under the company rules.
import { classifyCase } from './classify.js';
import { CATEGORIES, categoryLabel, mergeClassification } from './rules.js';

export function createClassifier({ config, directory }) {
  // The agent's own classification from the call. The company rules win where they matched, every overrule goes
  // to the manager for review.
  const AGENT_FIELDS = ['category', 'emergency', 'urgency', 'safety_actions', 'contractor_trade', 'affects_other_unit'];
  function byAgent(args, rules) {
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
  const GROK_OVERRULED = "Grok's choice was overruled";
  const verdict = ({ category, emergency }) =>
    `${CATEGORIES.includes(category) ? categoryLabel(category) : 'an unknown category'}, emergency ${emergency === undefined ? 'not given' : emergency ? 'yes' : 'no'}`;

  // The same rule for the direct xAI path: where a company rule matched, its category, safety steps and trade stand.
  // Grok adds the words, and that another unit is affected. A different category or emergency goes to the manager.
  async function byGrok(input, rules) {
    const classified = await classifyCase({ config, directory, ...input });
    const { source, result } = classified;
    if (source !== 'grok' || !rules.matched) return classified;
    const merged = mergeClassification(result, rules);
    if (result.category !== rules.category || result.emergency !== rules.emergency) {
      return { ...classified, result: merged, source: 'rules', note: GROK_OVERRULED, overruled: true, by: 'Grok', said: verdict(result) };
    }
    const { summary_en, reasoning, estimated_cost_eur, caller_language } = result;
    return { ...classified, result: { ...merged, summary_en, reasoning, estimated_cost_eur, caller_language } };
  }

  // How the case was classified, for the timeline.
  function how({ source, ms, note }, caseRecord) {
    if (source === 'grok') return `Grok (${config.textModel}) classified it in ${(ms / 1000).toFixed(1)} s`;
    if (source === 'agent') return `Classified on the call by the agent (${config.reasoningModel} reasoning${caseRecord.classifiedBy.platform === 'mazed' ? ' on Mazed' : ''}), checked against company rules`;
    return [OVERRULED, GROK_OVERRULED].includes(note) ? `Classified by the company rules, ${note}` : note;
  }

  return { byAgent, byGrok, how };
}
