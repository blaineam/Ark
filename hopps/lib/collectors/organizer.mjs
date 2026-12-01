// App Store production crashes from Xcode Organizer's on-disk cache (lib/organizer.mjs parses it), hourly on
// the leader — but only on the Mac that has the cache. Rows feed the same lifecycle as the Play and
// TestFlight sources (status, regression, triage, auto-fix). Points last seen before the live version shipped,
// only in older versions, are filed as "resolved (older version)" so they never look new or get auto-fixed;
// they regress only if they come back in the live version or later.
import { existsSync } from 'node:fs';
import { get, all, putSnapshot } from '../db.mjs';
import { scanOrganizer, supersededBy, ORGANIZER_DIR } from '../organizer.mjs';
import { upsertCrash, getCrash, setStatus, cmpVersion, alertFresh } from '../crashes.mjs';

export const meta = { name: 'asc-organizer', label: 'App Store crashes (Xcode Organizer)', everyMinutes: 60 };

const dirOf = (cfg) => (cfg.crashes?.organizerDir || ORGANIZER_DIR).replace(/^~(?=\/)/, process.env.HOME);

export async function needs({ cfg }) {
  if (process.platform !== 'darwin') return 'Xcode Organizer\'s crash cache lives on a Mac';
  if (!existsSync(dirOf(cfg))) return `no Xcode Organizer cache at ${dirOf(cfg)}`;
  return null;
}

// bundle id → app name: Rocket's registry, plus crashes.organizerBundles for bundles it doesn't know.
export function bundleMap(apps, cfg = {}) {
  const m = new Map();
  for (const a of apps) if (a.bundleId && !a.ignore && a.name !== 'Archived') m.set(a.bundleId.toLowerCase(), a.name);
  for (const [b, name] of Object.entries(cfg.crashes?.organizerBundles || {})) m.set(b.toLowerCase(), name);
  return (b) => m.get(String(b).toLowerCase()) || null;
}

// Keep what an older cache can't tell us again (versions, the earliest first-seen).
function carry(existing, row) {
  if (!existing) return row;
  const versions = [...new Set([...(existing.versions || []), ...(row.versions || [])])].sort(cmpVersion);
  return {
    ...row, versions, first_version: versions[0] || row.first_version, last_version: versions.at(-1) || row.last_version,
    first_seen: [existing.first_seen, row.first_seen].filter(Boolean).sort()[0] || null,
    last_seen: [existing.last_seen, row.last_seen].filter(Boolean).sort().at(-1) || null,
    events: Math.max(Number(existing.events) || 0, Number(row.events) || 0),
    users: Math.max(Number(existing.users) || 0, Number(row.users) || 0),
  };
}

// Import one scan. listingFor(app) → { version, released } of the live App Store version (or null).
export function importRows(rows, { listingFor = () => null } = {}) {
  const counts = { points: 0, new: 0, updated: 0, regressed: 0, superseded: 0, byApp: {} };
  for (const r of rows) {
    const existing = getCrash(r.id);
    const row = carry(existing, r);
    const res = upsertCrash(row);
    counts.points++;
    (counts.byApp[row.app] ||= { points: 0, new: 0, superseded: 0 }).points++;
    if (res === 'new') { counts.new++; counts.byApp[row.app].new++; } else if (res === 'updated') counts.updated++; else if (res === 'regressed') counts.regressed++;
    // Only rows nobody has touched: still 'new', no fix job, no triage yet.
    const cur = getCrash(row.id);
    if (cur.status !== 'new' || cur.fix_job != null || cur.triage) continue;
    const s = supersededBy(row, listingFor(row.app));
    if (!s) continue;
    setStatus(row.id, 'fixed', { version: s.version, at: s.at, note: s.note });
    counts.superseded++;
    counts.byApp[row.app].superseded++;
    if (res === 'new') { counts.new--; counts.byApp[row.app].new--; }
  }
  return counts;
}

const listingFor = (app) => {
  const r = get(`SELECT json FROM snapshots WHERE source = 'appstore' AND app = ? AND key = 'listing'`, app);
  try { return r ? JSON.parse(r.json) : null; } catch { return null; }
};

export async function collect({ cfg, apps, log }) {
  const since = new Date().toISOString();
  try { return await collectAll({ cfg, apps, log }); } finally { alertFresh(since); }
}

async function collectAll({ cfg, apps, log }) {
  const scan = scanOrganizer(dirOf(cfg), bundleMap(apps, cfg));
  const c = importRows(scan.rows, { listingFor });
  putSnapshot('crashes', '_meta', 'organizer', { checkedAt: new Date().toISOString(), apps: scan.cache, unmapped: scan.unmapped });
  if (scan.unmapped.length) log(`unmapped bundles (crashes.organizerBundles): ${scan.unmapped.join(', ')}`);
  const per = Object.entries(c.byApp).map(([a, x]) => `${a} ${x.points}`).join(', ');
  const newest = Object.values(scan.cache).map((x) => x.refreshed).filter(Boolean).sort().at(-1);
  const age = newest ? Math.floor((Date.now() - Date.parse(newest)) / 864e5) : null;
  const open = all(`SELECT count(*) n FROM crashes WHERE id LIKE 'asc-org:%' AND status IN ('new','regressed')`)[0].n;
  return `${c.points} crash point${c.points === 1 ? '' : 's'}${per ? ` (${per})` : ''}${c.new ? `, ${c.new} new` : ''}${c.regressed ? `, ${c.regressed} regressed` : ''}${c.superseded ? `, ${c.superseded} resolved (older version)` : ''} · ${open} open · cache ${age == null ? 'never refreshed' : `refreshed ${age}d ago`}`;
}
