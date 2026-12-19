// Everything about a case that depends on who called: building file, safety steps, contractor, neighbor and plan.
import { buildPlan, estimateCost, safetySteps, shortName } from './rules.js';

export function factsFor(directory, classification, { tenant, officeOpen, grok = false }) {
  const c = { ...classification };
  const building = tenant ? directory.building(tenant.building) : null;
  const contractor = building ? directory.contractorFor(building.id, c.contractor_trade) : null;
  const neighbor = tenant ? directory.neighborBelow(tenant) : null;
  // Water damage above another apartment always warns the neighbor below, whether or not the caller said "below".
  if (c.problems.includes('water_damage') && neighbor) {
    c.affects_other_unit = true;
    if (!(c.notify || []).includes('neighbor_below')) c.notify = [...(c.notify || []), 'neighbor_below'];
  }
  // Grok may estimate more than the contractor's rates give, never less: the owner's limit must not be talked down.
  if (grok && c.estimated_cost_eur < estimateCost({ ...c, estimated_cost_eur: 0 }, contractor)) c.estimated_cost_eur = 0;
  const ownerLimit = building ? directory.ownerLimit(building.id) : 0;
  const plan = buildPlan({ classification: c, tenant, building, contractor, neighbor, ownerLimit, officeOpen });
  return {
    plan,
    classification: c,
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
