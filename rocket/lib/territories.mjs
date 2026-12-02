// Rocket — App Store territory availability (ASC v2 appAvailabilities) + the
// named territory sets the availability policy is written in.
//
// Why this exists: two regulatory lines cut across every app you ship and
// neither is per-app judgement — they are policy.
//   • EU Digital Services Act — Apple shows "trader" contact details on every
//     EU product page of a developer who monetises there, and removes the apps
//     of a non-trader that charge money. A developer who declines trader
//     status keeps its FREE apps in the EU and pulls its PAID ones.
//   • Encryption export — France wants its own declaration (ANSSI) for apps
//     shipping non-standard crypto; China requires an ICP filing number for any
//     app at all. Both are "don't distribute there" for a one-person shop.
// The policy lives in each app's appstore-metadata.md (`## availability`) so
// it is reviewable, diffable and idempotent — see docs/compliance.md.

// ISO 3166-1 alpha-3, the ids App Store Connect uses for territories.
export const EU27 = [
  'AUT', 'BEL', 'BGR', 'HRV', 'CYP', 'CZE', 'DNK', 'EST', 'FIN', 'FRA', 'DEU', 'GRC',
  'HUN', 'IRL', 'ITA', 'LVA', 'LTU', 'LUX', 'MLT', 'NLD', 'POL', 'PRT', 'ROU', 'SVK',
  'SVN', 'ESP', 'SWE',
];

// Named sets accepted wherever a territory list is written (policy file or
// --exclude/--include). Names are case-insensitive; raw 3-letter codes are
// accepted alongside them, so `eu, china, KOR` is fine.
export const SETS = {
  eu:          EU27,
  eea:         [...EU27, 'ISL', 'LIE', 'NOR'],   // EU + the EFTA members of the single market
  france:      ['FRA'],
  china:       ['CHN'],                          // mainland only — HKG / MAC / TWN are separate territories
  uk:          ['GBR'],
  switzerland: ['CHE'],
  russia:      ['RUS'],
};

const NAME_OF = Object.fromEntries(Object.keys(SETS).map((k) => [k, k]));

// "eu, france, china" | "eu,KOR" | ["eu","CHN"] → Set of territory codes.
// Unknown names throw: a typo in a policy must never silently mean "nothing".
export function expandTerritories(spec) {
  const parts = Array.isArray(spec) ? spec : String(spec || '').split(/[,\s]+/);
  const out = new Set();
  for (const raw of parts) {
    const p = raw.trim();
    if (!p) continue;
    const name = NAME_OF[p.toLowerCase()];
    if (name) { for (const t of SETS[name]) out.add(t); continue; }
    if (/^[A-Za-z]{3}$/.test(p)) { out.add(p.toUpperCase()); continue; }
    throw new Error(`unknown territory or set "${p}" — use a 3-letter ISO code or one of: ${Object.keys(SETS).join(', ')}`);
  }
  return out;
}

// Which named sets (fully) cover a list of codes — for human-readable output
// ("EU·27, CHN" instead of 28 codes).
export function describeTerritories(codes) {
  const left = new Set(codes);
  const parts = [];
  for (const [name, members] of Object.entries(SETS)) {
    if (name === 'eea' && !members.every((m) => left.has(m))) continue;   // prefer the tighter name
    if (members.length > 1 && members.every((m) => left.has(m))) {
      parts.push(`${name.toUpperCase()}·${members.length}`);
      for (const m of members) left.delete(m);
    }
  }
  return [...parts, ...[...left].sort()].join(', ') || '—';
}

// ── policy (`## availability` in appstore-metadata.md) ─────────────────────
// Body lines are `key: value`:
//   exclude: eu, france, china        territories that must be unavailable
//   new_territories: yes|no           availableInNewTerritories (optional)
// Anything else is ignored, so a comment line is harmless.
export const stripComments = (s) => {
  let out = String(s || '');
  for (let prev; prev !== out;) { prev = out; out = out.replace(/<!--[\s\S]*?-->/g, ''); }
  return out;
};

export function parseAvailabilityPolicy(body) {
  const pol = { exclude: null, newTerritories: null };
  for (const line of stripComments(body).split('\n')) {
    const m = line.match(/^\s*([a-z_]+)\s*:\s*(.*?)\s*$/i);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2];
    if (key === 'exclude') pol.exclude = expandTerritories(val);
    else if (key === 'new_territories') pol.newTerritories = /^(yes|true|on)$/i.test(val) ? true : /^(no|false|off)$/i.test(val) ? false : null;
  }
  return pol;
}

// Apple's own list — ids only, so callers can validate policies against what
// actually exists (LIE is in the EEA set but may not be a storefront).
export async function listTerritories(api) {
  const out = [];
  let next = '/v1/territories?limit=200';
  while (next) {
    const r = await api.get(next);
    out.push(...(r.data || []).map((t) => t.id));
    next = r.links?.next ? r.links.next.replace(/^https:\/\/api\.appstoreconnect\.apple\.com/, '') : null;
  }
  return out;
}

// Current availability: { id, availableInNewTerritories, territories: [{code, available, statuses}] }.
// NB the territoryAvailabilities resource ids are opaque — the territory code
// lives in the `territory` relationship, hence include=territory.
export async function readAvailability(api, appId) {
  let av;
  try {
    av = await api.get(`/v1/apps/${appId}/appAvailabilityV2?fields[appAvailabilities]=availableInNewTerritories`);
  } catch (e) {
    if (!/\b404\b/.test(String(e?.message))) throw e;
    av = null;
  }
  const id = av?.data?.id;
  if (!id) {
    // A brand-new app has no availability record at all (404). Describe every storefront as
    // unavailable with no record id; applyAvailability then CREATEs the record.
    const codes = await listTerritories(api);
    return { id: null, availableInNewTerritories: false, territories: codes.map((code) => ({ id: null, code, available: false, statuses: [] })) };
  }
  const territories = [];
  let next = `/v2/appAvailabilities/${id}/territoryAvailabilities?limit=200&include=territory` +
             `&fields[territoryAvailabilities]=available,contentStatuses,territory`;
  while (next) {
    const r = await api.get(next);
    for (const t of r.data || []) {
      territories.push({
        id: t.id,                                   // opaque; needed to PATCH this territory
        code: t.relationships?.territory?.data?.id,
        available: !!t.attributes?.available,
        statuses: t.attributes?.contentStatuses || [],
      });
    }
    next = r.links?.next ? r.links.next.replace(/^https:\/\/api\.appstoreconnect\.apple\.com/, '') : null;
  }
  return { id, availableInNewTerritories: !!av.data.attributes?.availableInNewTerritories, territories };
}

// Write availability.
//
// Two shapes exist in the v2 API and they are NOT interchangeable:
//   • POST /v2/appAvailabilities — CREATE, for an app that has no availability
//     record yet (every territory, placeholder `${n}` ids). On an app that
//     already has one it 409s "already exists" (seen on a live app).
//   • PATCH /v1/territoryAvailabilities/{id} — flip ONE territory on an
//     existing record. This is the normal path; Rocket patches only the
//     territories the plan changes, so a hand-made exclusion in ASC survives.
// `availableInNewTerritories` has no documented writable endpoint on an
// existing record; Rocket reports the drift rather than pretending.
export async function applyAvailability(api, appId, current, plan) {
  const changes = plan.desired.filter((d, i) => d.available !== current.territories[i].available);
  if (!current.id) {
    const included = plan.desired.map((t) => ({
      type: 'territoryAvailabilities',
      // Local ids must be `${ta-<CODE>}` placeholders (plain `${n}` ids were rejected).
      id: `\${ta-${t.code}}`,
      attributes: { available: !!t.available },
      relationships: { territory: { data: { type: 'territories', id: t.code } } },
    }));
    await api.post('/v2/appAvailabilities', {
      data: {
        type: 'appAvailabilities',
        attributes: { availableInNewTerritories: !!plan.availableInNewTerritories },
        relationships: {
          app: { data: { type: 'apps', id: appId } },
          territoryAvailabilities: { data: included.map((x) => ({ type: 'territoryAvailabilities', id: x.id })) },
        },
      },
      included,
    });
    return { patched: changes.length, created: true };
  }
  for (const d of changes) {
    const cur = current.territories.find((t) => t.code === d.code);
    await api.patch(`/v1/territoryAvailabilities/${cur.id}`, {
      data: { type: 'territoryAvailabilities', id: cur.id, attributes: { available: !!d.available } },
    });
  }
  return { patched: changes.length, created: false };
}

// Plan the change for a policy against the current state. Subtractive by
// default: `exclude` turns territories off and nothing else moves, so an
// exclusion somebody made by hand in ASC survives. With
// `reset: true` every territory NOT excluded is turned on. `include` re-enables
// a named set explicitly (the undo for a previous exclude).
export function planAvailability(current, { exclude = new Set(), include = new Set(), reset = false, newTerritories = null } = {}) {
  const desired = current.territories.map((t) => {
    let available = t.available;
    if (reset) available = true;
    if (include.has(t.code)) available = true;
    if (exclude.has(t.code)) available = false;
    return { code: t.code, available, statuses: t.statuses };
  });
  const turnOff = desired.filter((d, i) => current.territories[i].available && !d.available).map((d) => d.code);
  const turnOn = desired.filter((d, i) => !current.territories[i].available && d.available).map((d) => d.code);
  const nextNew = newTerritories == null ? current.availableInNewTerritories : !!newTerritories;
  const changed = turnOff.length > 0 || turnOn.length > 0 || nextNew !== current.availableInNewTerritories;
  return { desired, turnOff, turnOn, availableInNewTerritories: nextNew, changed };
}
