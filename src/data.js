// The directory behind the rules: buildings, tenants and contractors from demo-data.json, and how to find a caller.
import fs from 'node:fs';

// Digits only, with Austrian national numbers in international form.
export function normalizePhone(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = `43${digits.slice(1)}`;
  return digits;
}

const plain = (text) =>
  String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ß/g, 'ss')
    .replace(/strasse/g, 'str')
    .replace(/[^a-z0-9 ]/g, ' ');

// Loads demo-data.json and puts the two phones from the environment in place of the placeholders.
export function loadDemoData(config) {
  const raw = fs
    .readFileSync(config.dataPath, 'utf8')
    .replaceAll('LIVE_TENANT_PHONE', config.liveTenantPhone)
    .replaceAll('LIVE_PLUMBER_PHONE', config.livePlumberPhone);
  return createDirectory(JSON.parse(raw));
}

export function createDirectory(data) {
  const building = (id) => data.buildings.find((b) => b.id === id) || null;
  const contractor = (id) => data.contractors.find((c) => c.id === id) || null;
  const tenant = (id) => data.tenants.find((t) => t.id === id) || null;

  function findTenantByPhone(phone) {
    const wanted = normalizePhone(phone);
    if (wanted.length < 6) return null;
    return data.tenants.find((t) => normalizePhone(t.phone) === wanted) || null;
  }

  // When the caller ID is unknown: match the spoken name, and the street if two tenants share a name.
  function findTenantByName(name, address = '') {
    const words = plain(name).split(/\s+/).filter((w) => w.length > 2);
    if (!words.length) return null;
    const candidates = data.tenants.filter((t) => words.some((w) => plain(t.name).split(' ').includes(w)));
    if (candidates.length <= 1 || !address) return candidates[0] || null;
    const street = plain(address);
    return candidates.find((t) => street.includes(plain(building(t.building)?.address).split(' ')[0])) || candidates[0];
  }

  // The building's own contractor for a trade, the one with an emergency service first.
  function contractorFor(buildingId, trade) {
    const own = (building(buildingId)?.contractors || []).map(contractor).filter(Boolean);
    const matches = own.filter((c) => c.trade === trade);
    return matches.find((c) => c.emergency) || matches[0] || null;
  }

  // "Unit directly above Apt 4" in the caller's note points to the neighbor below.
  function neighborBelow(caller) {
    const match = /above ((?:apt|top) \d+)/i.exec(caller?.note || '');
    if (!match) return null;
    const unit = match[1].toLowerCase();
    return data.tenants.find((t) => t.building === caller.building && t.id !== caller.id && t.unit.toLowerCase().startsWith(unit)) || null;
  }

  // "an update on every repair over €500" or "costs above €1,000 need board approval"
  function ownerLimit(buildingId) {
    const match = /(?:€|EUR)\s*([\d.,]+)/i.exec(building(buildingId)?.owner?.wants || '');
    return match ? Number(match[1].replace(/[.,]/g, '')) : 500;
  }

  // A scam caller names a real firm. Its number on file is the one to call back.
  function contractorMentionedIn(text) {
    const words = plain(text);
    return (
      data.contractors.find((c) =>
        plain(c.company.replace(/\(invented\)/i, ''))
          .split(/\s+/)
          .filter((w) => w.length > 4)
          .some((w) => words.includes(w)),
      ) || null
    );
  }

  return {
    data,
    company: data.company,
    scenarios: data.scenarios,
    building,
    contractor,
    tenant,
    findTenantByPhone,
    findTenantByName,
    contractorFor,
    neighborBelow,
    ownerLimit,
    contractorMentionedIn,
  };
}
