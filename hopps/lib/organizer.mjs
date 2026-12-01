// App Store production crashes, from Xcode Organizer's on-disk cache.
//
// Apple's API has no CRASHES diagnostic type, but Xcode Organizer downloads crash points (Apple's own
// grouping, with symbolicated sample logs) and leaves them on disk:
//   ~/Library/Developer/Xcode/Products/<bundleId>[ (macOS|tvOS|visionOS|watchOS)]/Crashes/
//     ListablePoints.json                       what Organizer last listed (its mtime ≈ the last list refresh)
//     Points/<pointId>.xccrashpoint/Filters/<filter>/
//       PointInfo.json          analyticsPointName ("MyApp: <symbol> + 12"), sourceFileName/LineNumber,
//                               hasFeedback, isAppClip, sometimes isBeta, and pointIdentifier
//                               {bundleIdentifier, adamIdentifier, analyticsPointIdentifier, platformSDKIdentifier}
//       DistributionInfo.json   header {bundleIdentifier, adamIdentifier, analyticsPointIdentifier, lastRefresh}
//                               body: appVersion/osVersion/deviceFamily/isBeta distributions and a time series,
//                               each for last24Hours / last14Days / last365Days (uniqueDeviceCount per period)
//       Logs/*.crash            sample crash logs (Logs/LocallySymbolicated/ when Xcode re-symbolicated them)
// A point can have several filters (Any-Any, or one per app version); they're merged into one row.
// Nothing here talks to Apple: Organizer has to be opened to refresh the cache, so its age is surfaced.
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { parseAppleCrashLog, appleTitle, topAppleFrame, maskSecrets, cmpVersion } from './crashes.mjs';

export const ORGANIZER_DIR = join(homedir(), 'Library/Developer/Xcode/Products');
const SUFFIX = { macos: 'macos', tvos: 'tvos', visionos: 'visionos', watchos: 'watchos', ios: 'ios' };
const SDK = { macosx: 'macos', iphoneos: 'ios', appletvos: 'tvos', xros: 'visionos', watchos: 'watchos' };

// "com.example.Viewer (macOS)" → { bundleId: 'com.example.Viewer', platform: 'macos' }.
export function organizerFolder(name) {
  const m = /^(.+?)(?:\s+\(([A-Za-z]+)\))?$/.exec(String(name || '').trim());
  if (!m) return null;
  return { bundleId: m[1], platform: m[2] ? SUFFIX[m[2].toLowerCase()] || m[2].toLowerCase() : 'ios' };
}
export const sdkPlatform = (sdk) => SDK[String(sdk || '').replace(/^com\.apple\.platform\./, '')] || null;

const uniq = (a) => [...new Set(a.filter((x) => x != null && x !== ''))];
const maxV = (l) => l.filter(Boolean).reduce((m, v) => (m == null || cmpVersion(v, m) > 0 ? v : m), null);
const minV = (l) => l.filter(Boolean).reduce((m, v) => (m == null || cmpVersion(v, m) < 0 ? v : m), null);
const readJSON = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const ls = (p) => { try { return readdirSync(p, { withFileTypes: true }); } catch { return []; } };

// "2026-07-01 17:59:18.5069 -0700" → ISO (UTC).
export function crashTime(s) {
  const m = /(\d{4}-\d{2}-\d{2})[ _T](\d{2})[:-](\d{2})[:-](\d{2})(?:\.(\d+))?\s*_?([+-]\d{2}):?(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${(m[5] || '0').padEnd(3, '0').slice(0, 3)}${m[6]}:${m[7]}`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Organizer logs carry a few things that identify a person or machine and help nobody fix a crash.
export function scrubLog(text) {
  return String(text || '')
    .replace(/^(Incident Identifier|Anonymous UUID|CrashReporter Key|Sleep\/Wake UUID|Beta Identifier|User ID|Crashed Thread Name|Hardware UUID|Boot Session UUID|Device Name|Computer Name):.*\n?/gm, '')
    .replace(/\/Users\/[^/\s]+/g, '/Users/[user]')
    .replace(/(\/(?:Containers|Application|Devices)\/)[0-9A-F]{8}-[0-9A-F-]{27}/gi, '$1[uuid]');
}
const osLabel = (s) => (s ? s.replace(/^iPhone OS/, 'iOS').replace(/\s*\([^)]*\)\s*$/, '').trim() : null);

// One point directory → its filters' JSON and every log (deduped by name, the locally re-symbolicated copy wins).
export function readPoint(dir, { maxLogs = 40 } = {}) {
  const filters = [];
  const logs = new Map();
  for (const f of ls(join(dir, 'Filters')).filter((e) => e.isDirectory())) {
    const fdir = join(dir, 'Filters', f.name);
    filters.push({ name: f.name, pointInfo: readJSON(join(fdir, 'PointInfo.json')), distribution: readJSON(join(fdir, 'DistributionInfo.json')) });
    for (const [sub, local] of [['Logs', false], ['Logs/LocallySymbolicated', true]]) {
      for (const e of ls(join(fdir, sub)).filter((x) => x.isFile() && x.name.endsWith('.crash'))) {
        if (logs.has(e.name) && !local) continue;
        logs.set(e.name, { name: e.name, path: join(fdir, sub, e.name) });
      }
    }
  }
  const newest = [...logs.values()].sort((a, b) => b.name.localeCompare(a.name)).slice(0, maxLogs);
  return {
    filters,
    logs: newest.map((l) => {
      try { return statSync(l.path).size > 4_000_000 ? null : { name: l.name, text: readFileSync(l.path, 'utf8') }; } catch { return null; }
    }).filter(Boolean),
  };
}

const period = (list, p) => (list || []).find((x) => x.timePeriod === p);
// One crash point (all of its filters + logs) → a crash row. `platform` is the folder's; the point's own
// platformSDKIdentifier wins (an iPad app crashing on a Mac lives in the iOS folder).
export function parsePoint({ app, bundleId, platform, pointId, filters, logs }) {
  const pis = filters.map((f) => f.pointInfo).filter(Boolean);
  const dis = filters.map((f) => f.distribution).filter(Boolean);
  const pi = pis[0] || {};
  const sel = pi.pointIdentifier?.selectableAnalyticsPointIdentifier || {};
  const plat = sdkPlatform(sel.platformSDKIdentifier) || platform || 'ios';
  const lastRefresh = dis.map((d) => d.header?.lastRefresh).filter(Boolean).sort().at(-1) || null;

  const parsed = logs.map((l) => {
    const text = scrubLog(l.text);
    const p0 = parseAppleCrashLog(text);
    // An unsymbolicated frame of the app ("0x102a38000 + 1234") is no top frame to fix.
    const frames = p0.frames.map((f) => (/^0x[0-9a-f]+$/i.test(f.symbol) ? { ...f, inApp: false } : f));
    const p = { ...p0, frames, top: topAppleFrame(frames) };
    const at = crashTime(p.at) || crashTime(l.name);
    const beta = /^Beta:\s+YES/m.test(text) || /^Distributor ID:\s+com\.apple\.TestFlight/m.test(text);
    return { ...p, at, beta, os: osLabel(p.os) };
  }).sort((a, b) => String(b.at).localeCompare(String(a.at)));

  // Distributions: versions, OS versions, events and devices from every filter (the widest filter wins counts).
  const dv = [], dos = [], fam = [];
  let events = 0, users = 0, beta = 0, prod = 0, seriesLast = null, seriesFirst = null;
  for (const d of dis) {
    const b = d.body || {};
    for (const m of b.appVersionDistribution?.appVersionAndBuildMetaDatas || []) for (const v of m.appVersionAndBuildDatas || []) if (!v.isOtherOverflowCategory && v.appVersion) dv.push(v.appBuild ? `${v.appVersion} (${v.appBuild})` : v.appVersion);
    for (const m of b.osVersionDistribution?.osVersionMetaDatas || []) for (const v of m.osVersionDatas || []) if (!v.isOtherOverflowCategory && v.osVersion) dos.push(v.osVersion);
    for (const m of b.deviceFamilyDistribution?.deviceFamilyMetaDatas || []) for (const v of m.deviceFamilyDatas || []) if (v.deviceFamily) fam.push(v.deviceFamily);
    const ts = period(b.timeSeriesDistribution?.timeDistributionMetaDatas, 'last365Days');
    events = Math.max(events, (ts?.timeDistributionDatas || []).reduce((t, x) => t + (Number(x.value) || 0), 0));
    users = Math.max(users, Number(ts?.uniqueDeviceCountForTimePeriod) || 0);
    const ib = period(b.isBetaDistribution?.isBetaMetaDatas, 'last365Days')?.isBetaDatas || [];
    beta = Math.max(beta, ib.filter((x) => x.isBeta).reduce((t, x) => t + (Number(x.value) || 0), 0));
    prod = Math.max(prod, ib.filter((x) => !x.isBeta).reduce((t, x) => t + (Number(x.value) || 0), 0));
    // Daily buckets (14 days / 24 hours) date the last event when the logs are older.
    for (const p of ['last14Days', 'last24Hours']) {
      for (const x of period(b.timeSeriesDistribution?.timeDistributionMetaDatas, p)?.timeDistributionDatas || []) {
        if (!(Number(x.value) > 0) || !x.startDate) continue;
        if (!seriesLast || x.startDate > seriesLast) seriesLast = x.startDate;
        if (!seriesFirst || x.startDate < seriesFirst) seriesFirst = x.startDate;
      }
    }
  }
  const logVersions = parsed.map((p) => p.version);
  const versions = uniq([...dv, ...logVersions]).sort(cmpVersion);
  const times = parsed.map((p) => p.at).filter(Boolean).sort();
  const lead = parsed.find((p) => p.top) || parsed[0] || null;
  const pointName = pi.analyticsPointName ? maskSecrets(pi.analyticsPointName) : null;
  const exceptionType = lead?.exceptionType || null;
  const hang = /EXC_RESOURCE|0x8badf00d|watchdog|FRONTBOARD/i.test(`${exceptionType} ${lead?.reason || ''}`);
  // Rust's per-build symbol hashes (::h0123…) make the same frame look different in every build.
  const title = (lead ? appleTitle(lead) : `Crash · ${pointName || pointId}`).replace(/::h[0-9a-f]{16}\b/g, '');
  const samples = parsed.slice(0, 3).map((p) => ({ at: p.at, version: p.version, os: p.os, device: p.device, beta: p.beta, text: p.text.slice(0, 12_000), topInApp: p.top ? p.top.symbol : null }));
  if (!events) events = parsed.length;
  return {
    id: `asc-org:${bundleId}:${pointId}`, store: 'appstore', platform: plat, app, kind: hang ? 'hang' : 'crash',
    title: maskSecrets(title).slice(0, 300),
    exception: exceptionType ? maskSecrets(`${exceptionType}${lead.reason ? ` · ${lead.reason}` : ''}`).slice(0, 300) : null,
    cause: pointName ? `Organizer: ${pointName}${pi.sourceFileName ? ` (${pi.sourceFileName}${pi.sourceFileLineNumber ? `:${pi.sourceFileLineNumber}` : ''})` : ''}`.slice(0, 500) : null,
    top_frame: lead?.top ? `${lead.top.symbol}${lead.top.where ? ` (${lead.top.where})` : ''}` : null,
    in_app: lead?.top ? 1 : 0, obfuscated: 0,
    first_version: minV(versions), last_version: maxV(versions), versions,
    os_versions: uniq([...dos, ...parsed.map((p) => p.os)]),
    devices: uniq([...parsed.map((p) => p.device), ...(parsed.some((p) => p.device) ? [] : fam)]),
    users, events: Math.max(events, parsed.length), weight: null,
    first_seen: [times[0], seriesFirst].filter(Boolean).sort()[0] || null,
    last_seen: [times.at(-1), seriesLast].filter(Boolean).sort().at(-1) || null,
    samples, store_url: null,
    extra: {
      source: 'xcode-organizer', pointId, pointName, lastRefresh, adamId: sel.adamIdentifier || dis[0]?.header?.adamIdentifier || null,
      beta: { testflight: beta || parsed.filter((p) => p.beta).length, appStore: prod || (beta ? 0 : parsed.filter((p) => !p.beta).length) },
      hasFeedback: pis.some((x) => x.hasFeedback), logs: parsed.length, filters: filters.length,
    },
  };
}

// Every point in the cache → rows (deduped by bundle + point id) + each app's cache age.
// appFor(bundleId) → app name or null (unmapped bundles are counted, not imported).
export function scanOrganizer(root = ORGANIZER_DIR, appFor = () => null) {
  const points = new Map(); // id → { app, bundleId, platform, pointId, filters, logs }
  const cache = {}; // app → { lastRefresh, points, platforms, listed }
  const unmapped = new Set();
  for (const e of ls(root).filter((x) => x.isDirectory())) {
    const folder = organizerFolder(e.name);
    const crashes = join(root, e.name, 'Crashes');
    if (!folder || !existsSync(crashes)) continue;
    const app = appFor(folder.bundleId);
    if (!app) { unmapped.add(folder.bundleId); continue; }
    const c = (cache[app] ||= { lastRefresh: null, points: 0, platforms: [], listed: null });
    try { const t = statSync(join(crashes, 'ListablePoints.json')).mtime.toISOString(); if (!c.listed || t > c.listed) c.listed = t; } catch { /* never listed */ }
    if (!c.platforms.includes(folder.platform)) c.platforms.push(folder.platform);
    for (const p of ls(join(crashes, 'Points')).filter((x) => x.isDirectory() && x.name.endsWith('.xccrashpoint'))) {
      const pointId = p.name.replace(/\.xccrashpoint$/, '');
      const id = `asc-org:${folder.bundleId}:${pointId}`;
      const r = readPoint(join(crashes, 'Points', p.name));
      const cur = points.get(id);
      if (cur) {
        cur.filters.push(...r.filters);
        const names = new Set(cur.logs.map((l) => l.name));
        cur.logs.push(...r.logs.filter((l) => !names.has(l.name)));
      } else points.set(id, { app, bundleId: folder.bundleId, platform: folder.platform, pointId, ...r });
    }
  }
  const rows = [...points.values()].map(parsePoint);
  for (const r of rows) {
    const c = cache[r.app];
    c.points++;
    if (r.extra.lastRefresh && (!c.lastRefresh || r.extra.lastRefresh > c.lastRefresh)) c.lastRefresh = r.extra.lastRefresh;
  }
  // An app with no crash points still has a listing date: that's when Organizer last looked.
  for (const c of Object.values(cache)) c.refreshed = [c.lastRefresh, c.listed].filter(Boolean).sort().at(-1) || null;
  return { rows, cache, unmapped: [...unmapped].sort() };
}

// Old crashes from versions the store has moved past: last seen before the live version shipped, and
// only in older versions. They're filed as fixed with that version as the fix, so the regression rule
// flags them only if they come back in the live version (or newer) after its release.
export function supersededBy(row, listing) {
  if (!listing?.version || !listing.released || !row.last_version || !row.last_seen) return null;
  if (cmpVersion(row.last_version, listing.version) >= 0) return null;
  if (row.last_seen >= listing.released) return null;
  return { version: listing.version, at: listing.released, note: `resolved (older version): last seen ${String(row.last_seen).slice(0, 10)} in ${row.last_version}; ${listing.version} has been live since ${String(listing.released).slice(0, 10)}` };
}

// ISO week ("2026-W41"): the stale-cache insight is keyed by it, so dismissing it holds for the week.
export function isoWeek(at = new Date()) {
  const d = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const dow = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dow);
  const y = d.getUTCFullYear();
  const wk = Math.ceil(((d - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7);
  return `${y}-W${String(wk).padStart(2, '0')}`;
}

// The organizer snapshot → a gentle weekly insight when the newest refresh is over `days` old.
export function staleInsight(meta, { at = new Date(), days = 7 } = {}) {
  const apps = Object.entries(meta?.apps || {}).filter(([, c]) => c.refreshed);
  if (!apps.length) return null;
  const newest = apps.map(([, c]) => c.refreshed).sort().at(-1);
  const age = Math.floor((at - Date.parse(newest)) / 864e5);
  if (age <= days) return null;
  const withPoints = apps.filter(([, c]) => c.points).sort((a, b) => String(a[1].refreshed).localeCompare(String(b[1].refreshed)));
  const list = (withPoints.length ? withPoints : apps).slice(0, 6).map(([n, c]) => `${n} ${Math.floor((at - Date.parse(c.refreshed)) / 864e5)}d`).join(', ');
  return {
    key: `organizer-stale:${isoWeek(at)}`, severity: 'info',
    title: `App Store crash cache is ${age} days old — the nightly Organizer sweep isn't refreshing it`,
    detail: `Hopps imports App Store production crashes from Xcode Organizer's cache and sweeps Organizer every night (and after Apple reports new crashes) to refresh it. It hasn't refreshed in ${age} days (oldest: ${list}): check the sweep's status on the Crashes page (it needs the Mac awake and unlocked at night; docs/ORGANIZER-SWEEP.md) or tap Sweep now there.`,
    action: { type: 'open', href: '#/crashes?store=appstore' },
  };
}
