// Function tools in the flat format of xAI's speech-to-speech guide: { type: "function", name, description, parameters }.
// The same list is served to Mazed over MCP (src/mcp.js).
import { CATEGORIES, SAFETY_CODES, TRADES, URGENCIES } from './rules.js';

const fn = (name, description, properties = {}, required = []) => ({
  type: 'function',
  name,
  description,
  parameters: { type: 'object', properties, required },
});

export const TENANT_TOOLS = [
  fn(
    'lookup_tenant',
    'Call first, without arguments: identifies the caller by caller ID. If not found, call again with the name and address the caller says.',
    {
      phone: { type: 'string', description: 'Caller phone number' },
      name: { type: 'string', description: 'Name the caller gave, if any' },
      address: { type: 'string', description: 'Street the caller gave, if any' },
    },
    [],
  ),
  fn(
    'create_case',
    'Open a case for what the caller reported. Call it again when the caller reports something new or worse: the same case is then raised. Classify it yourself with the optional fields, the company rules check your choice. Returns category, emergency, safety_steps to read out and next_actions.',
    {
      description: { type: 'string', description: 'One sentence: what the caller reported' },
      caller_language: { type: 'string', enum: ['en', 'de', 'other'] },
      phone: { type: 'string', description: 'Caller phone number, only if the caller says a different one than the caller ID' },
      category: { type: 'string', enum: CATEGORIES, description: 'Your classification of the case' },
      emergency: { type: 'boolean', description: 'True if it must be handled tonight' },
      urgency: { type: 'string', enum: URGENCIES },
      safety_actions: { type: 'array', items: { type: 'string', enum: SAFETY_CODES }, description: 'Safety steps for the caller, codes only' },
      contractor_trade: { type: 'string', enum: TRADES },
      affects_other_unit: { type: 'boolean', description: 'True if the damage may reach another apartment' },
    },
    ['description'],
  ),
  fn('call_contractor', 'Phone the contractor named in the case result now. The arrival time comes back later as a system message.', {
    trade: { type: 'string', enum: ['plumber', 'electrician', 'locksmith'] },
  }),
  fn('notify_tenant', 'Send the caller a text message. The text is written by the system from the case facts.', { kind: { type: 'string', enum: ['eta', 'ticket', 'cost_warning'] } }, ['kind']),
  fn('notify_neighbor', 'Warn the tenant in the apartment below by text message.'),
  fn('draft_owner_email', 'Prepare the email to the building owner. It waits for the manager to approve.'),
  fn('draft_insurance_report', 'Prepare the damage report for the building insurance. It waits for the manager to approve.'),
];

export const CONTRACTOR_TOOLS = [
  fn(
    'confirm_arrival',
    'Record the arrival time the contractor just promised.',
    {
      eta_minutes: { type: 'integer', minimum: 1, maximum: 600, description: 'Minutes until arrival' },
      note: { type: 'string', description: 'Anything else the contractor said, optional' },
    },
    ['eta_minutes'],
  ),
  fn('report_unavailable', 'The contractor cannot come. Record why.', { reason: { type: 'string' } }, ['reason']),
];
