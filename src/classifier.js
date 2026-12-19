// Who classifies a case: the voice agent on the call or Grok, always under the company rules.
import { classifyCase } from './classify.js';
import { CATEGORIES, categoryLabel, mergeClassification, severity } from './rules.js';

export function createClassifier({ config, directory }) {
  // The agent's own classification from the call. It may raise the case over a company rule, never lower it. Every
  // disagreement goes to the manager for review.
  const AGENT_FIELDS = ['category', 'emergency', 'urgency', 'safety_actions', 'contractor_trade', 'affects_other_unit'];
  function byAgent(args, rules) {
    const raw = Object.fromEntries(AGENT_FIELDS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
    const result = mergeClassification(raw, rules);
    const kept = raw.category === result.category;
    if (kept && !rules.matched) {
      result.summary_en = String(args.description || '').trim().replace(/\.$/, '') || categoryLabel(result.category);
      result.reasoning = 'No company rule covers this report, so the agent judged it from the call.';
    }
    const raised = rules.matched && severity(result) > severity(rules);
    if (raised) result.reasoning = 'The agent judged it more serious than the company rules.';
    const overruled = !kept || (raw.emergency !== undefined && Boolean(raw.emergency) !== result.emergency);
    return { result, source: kept ? 'agent' : 'rules', ms: 0, note: kept ? null : OVERRULED, overruled, raised, said: verdict(raised ? rules : raw) };
  }

  const OVERRULED = "the agent's choice was overruled";
  const GROK_OVERRULED = "Grok's choice was overruled";
  const verdict = ({ category, emergency }) =>
    `${CATEGORIES.includes(category) ? categoryLabel(category) : 'an unknown category'}, emergency ${emergency === undefined ? 'not given' : emergency ? 'yes' : 'no'}`;

  // The same on the direct xAI path: Grok may raise a case, and adds the words and that another unit is affected. Where
  // it disagrees with a company rule, the rule's category, safety steps and trade stand and the manager reviews it.
  async function byGrok(input, rules) {
    const classified = await classifyCase({ config, directory, ...input });
    const { source, result } = classified;
    if (source !== 'grok') return classified;
    const merged = mergeClassification(result, rules);
    const { summary_en, reasoning, estimated_cost_eur, caller_language } = result;
    const words = { summary_en, reasoning, estimated_cost_eur, caller_language };
    if (!rules.matched) return { ...classified, result: { ...merged, ...words } };
    if (severity(merged) > severity(rules)) return { ...classified, result: { ...merged, ...words }, raised: true, by: 'Grok', said: verdict(rules) };
    if (result.category !== rules.category || result.emergency !== rules.emergency) {
      return { ...classified, result: merged, source: 'rules', note: GROK_OVERRULED, overruled: true, by: 'Grok', said: verdict(result) };
    }
    return { ...classified, result: { ...merged, ...words } };
  }

  // How the case was classified, for the timeline.
  function how({ source, ms, note }, caseRecord) {
    if (source === 'grok') return `Grok (${config.textModel}) classified it in ${(ms / 1000).toFixed(1)} s`;
    if (source === 'agent') return `Classified on the call by the agent (${config.reasoningModel} reasoning${caseRecord.classifiedBy.platform === 'mazed' ? ' on Mazed' : ''}), checked against company rules`;
    return [OVERRULED, GROK_OVERRULED].includes(note) ? `Classified by the company rules, ${note}` : note;
  }

  return { byAgent, byGrok, how };
}
