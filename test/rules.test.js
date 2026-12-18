import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { loadDemoData, normalizePhone } from '../src/data.js';
import { buildPlan, classifyByRules, estimateCost, isOfficeOpen, nextOfficeOpening, normalizeClassification } from '../src/rules.js';

const config = loadConfig({}, {});
const directory = loadDemoData(config);

test('a Mazed call waits 3 minutes of silence, and a blank setting keeps that default', () => {
  assert.equal(config.mazedIdleEndMs, 180000);
  assert.equal(loadConfig({}, { NIGHTDESK_MAZED_IDLE_END_MS: '' }).mazedIdleEndMs, 180000);
  assert.equal(loadConfig({}, { NIGHTDESK_MAZED_IDLE_END_MS: '90000' }).mazedIdleEndMs, 90000);
});

test('phone numbers match across formats', () => {
  assert.equal(normalizePhone('+43 660 0000004'), normalizePhone('0660 0000004'));
  assert.equal(normalizePhone('0043 660 0000004'), '436600000004');
  assert.equal(directory.findTenantByPhone('0660/0000004').name, 'Mehmet Yilmaz');
  assert.equal(directory.findTenantByPhone(config.liveTenantPhone).name, 'Nikolas Taschler');
  assert.equal(directory.findTenantByName('Nikolas Taschler', 'Margaretenstraße 42').id, 'T-MG42-07');
});

test('office hours and the next opening, in Vienna time', () => {
  assert.equal(isOfficeOpen(new Date('2026-12-18T18:40:00+01:00')), false, 'Friday 18:40 closed');
  assert.equal(isOfficeOpen(new Date('2026-12-18T09:00:00+01:00')), true, 'Friday 09:00 open');
  assert.equal(isOfficeOpen(new Date('2026-12-19T10:00:00+01:00')), false, 'Saturday closed');
  assert.equal(nextOfficeOpening(new Date('2026-12-18T18:40:00+01:00')).en, 'Monday, December 21 at 08:00');
  assert.equal(nextOfficeOpening(new Date('2026-12-21T06:00:00+01:00')).en, 'Monday, December 21 at 08:00');
});

test('building file facts', () => {
  assert.equal(directory.neighborBelow(directory.tenant('T-MG42-07')).name, 'Mehmet Yilmaz');
  assert.equal(directory.ownerLimit('MG42'), 500);
  assert.equal(directory.ownerLimit('WH7'), 1000);
  assert.equal(directory.contractorFor('MG42', 'plumber').id, 'plumber-1');
  assert.equal(directory.contractorMentionedIn('this is Wagner Plumbing').id, 'plumber-1');
});

test('keyword rules classify the four demo scenarios', () => {
  const main = classifyByRules(directory.scenarios.main_demo.spoken_by_tenant);
  assert.equal(main.category, 'water_damage');
  assert.equal(main.emergency, true);
  assert.ok(main.notify.includes('neighbor_below'));
  assert.equal(classifyByRules("I've locked myself out, and my key is still inside").category, 'locked_out');
  assert.equal(classifyByRules('I locked myself out').tenant_pays, true);
  assert.equal(classifyByRules('please update our bank details to the new IBAN').category, 'fraud_attempt');
  assert.equal(classifyByRules('The tap in my bathroom has been dripping since yesterday').emergency, false);
  assert.equal(classifyByRules('There is a smell of gas in the stairwell').category, 'gas');
  assert.equal(classifyByRules('The heating is off, it is 12 degrees').emergency, true);
});

test('model output is forced back into the company rules', () => {
  const fallback = classifyByRules('water everywhere');
  const out = normalizeClassification({ category: 'fraud_attempt', emergency: true, contractor_trade: 'plumber', safety_actions: ['invented_step', 'take_photos'] }, fallback);
  assert.equal(out.emergency, false);
  assert.equal(out.contractor_trade, 'none');
  assert.deepEqual(out.safety_actions, ['take_photos']);
});

test('the main scenario plan has every expected action', () => {
  const tenant = directory.tenant('T-MG42-07');
  const contractor = directory.contractorFor('MG42', 'plumber');
  const classification = classifyByRules(directory.scenarios.main_demo.spoken_by_tenant);
  assert.ok(estimateCost(classification, contractor) > 500);
  const plan = buildPlan({ classification, tenant, building: directory.building('MG42'), contractor, neighbor: directory.neighborBelow(tenant), ownerLimit: 500, officeOpen: false });
  assert.deepEqual(plan.map((a) => a.kind), ['safety_steps', 'call_contractor', 'notify_tenant', 'notify_neighbor', 'owner_email', 'insurance_report', 'manager_summary']);
});
