// Crash details from both stores, every ~3 hours on the leader (lib/crashes.mjs has the parsing,
// storage and lifecycle).
//   • Google Play (Developer Reporting API, the vitals scope Hopps already asks for):
//     errorIssues:search over the last 28 days (CRASH + ANR), and for each issue whose counts changed,
//     up to 3 errorReports:search samples with the full stack, device, Android and app version.
//   • App Store Connect: diagnostic signatures (HANGS / DISK_WRITES / LAUNCHES) for each app's recent
//     builds with the heaviest call stack from their logs, and TestFlight crash feedback with each
//     tester's crash log, grouped by signature. Apple's API has no CRASHES diagnostic type (probed
//     every run): App Store production crashes come from Xcode Organizer's cache (collectors/organizer.mjs).
import { getSecret, loadRocket, rocketKeyPath } from '../config.mjs';
import { kvGet, kvSet, putSnapshot } from '../db.mjs';
import { getJSON, sleep } from '../http.mjs';
import { all } from '../db.mjs';
import { parsePlayIssue, playInterval, inAppPrefixes, mergeTestflight, parseDiagnosticLogs, mergeDiagnostic, upsertCrash, getCrash, cmpVersion, alertFresh } from '../crashes.mjs';

export const meta = { name: 'crashes', label: 'Crashes', everyMinutes: 180 };

export async function needs({ apps }) {
  const play = apps.some((a) => a.play?.packageName) && (await getSecret('play-service-account'));
  const rc = await loadRocket();
  const asc = rc.ascKeyId && rc.ascIssuerId && rocketKeyPath(rc);
  if (!play && !asc) return 'needs the Play service account (hopps setup play) or Rocket\'s ASC API key';
  return null;
}

const REPORTING = 'https://playdeveloperreporting.googleapis.com/v1beta1';

// Keep what the store can't tell us again: the earliest first-seen and every version ever seen.
function carry(existing, row) {
  if (!existing) return row;
  const versions = [...new Set([...(existing.versions || []), ...(row.versions || [])])].sort(cmpVersion);
  return {
    ...row, versions,
    first_version: versions[0] || row.first_version, last_version: versions.at(-1) || row.last_version,
    first_seen: [existing.first_seen, row.first_seen].filter(Boolean).sort()[0] || null,
    os_versions: [...new Set([...(row.os_versions || []), ...(existing.os_versions || [])])],
    devices: [...new Set([...(row.devices || []), ...(existing.devices || [])])],
  };
}

// ---- Google Play ----------------------------------------------------------------------------
// http.get(url) → JSON. Injected so tests can replay recorded responses.
export async function playApp(a, http, { prefixes } = {}) {
  const pkg = a.play.packageName;
  const iv = playInterval(28);
  const counts = { crash: 0, anr: 0, new: 0, regressed: 0, obfuscated: 0 };
  let token = '';
  for (let page = 0; page < 10; page++) {
    const j = await http.get(`${REPORTING}/apps/${pkg}/errorIssues:search?pageSize=50&${iv.query}${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`);
    for (const issue of j?.errorIssues || []) {
      if (!/CRASH|NOT_RESPONDING|ANR/.test(issue.type || '')) continue;
      const issueId = String(issue.name).split('/').pop();
      const existing = getCrash(`play:${pkg}:${issueId}`);
      const same = existing && existing.samples?.length && Number(existing.events) === Number(issue.errorReportCount) && existing.last_seen === issue.lastErrorReportTime;
      let reports = [];
      if (!same) {
        const r = await http.get(`${REPORTING}/apps/${pkg}/errorReports:search?pageSize=3&${iv.query}&filter=${encodeURIComponent(`errorIssueId = ${issueId}`)}`).catch(() => null);
        reports = r?.errorReports || [];
      }
      let row = parsePlayIssue({ issue, reports, app: a.name, pkg, prefixes: prefixes || inAppPrefixes(pkg, a.crashes?.inAppPrefixes) });
      if (same || (!reports.length && existing?.samples?.length)) {
        row = { ...row, samples: existing.samples, top_frame: existing.top_frame || row.top_frame, in_app: existing.in_app ?? row.in_app, obfuscated: existing.obfuscated ?? row.obfuscated, title: existing.title || row.title };
      }
      row = carry(existing, row);
      const res = upsertCrash(row);
      counts[row.kind]++;
      if (res === 'new' || res === 'regressed') counts[res]++;
      if (row.obfuscated) counts.obfuscated++;
    }
    token = j?.nextPageToken;
    if (!token) break;
  }
  return counts;
}

// ---- App Store Connect ------------------------------------------------------------------------
const DIAG_TYPES = ['HANGS', 'DISK_WRITES', 'LAUNCHES'];
const platformOf = (p) => (/MAC/.test(p || '') ? 'macos' : /TV/.test(p || '') ? 'tvos' : /VISION/.test(p || '') ? 'visionos' : 'ios');
const nf404 = (e) => { if (e?.status === 404) return null; throw e; };

// Does the API take diagnosticType=CRASHES yet? Asked of one real build each run.
export async function probeCrashesType(A, buildId) {
  try {
    await A.get(`/v1/builds/${buildId}/diagnosticSignatures?filter[diagnosticType]=CRASHES&limit=1`);
    return { crashesType: true, detail: 'App Store Connect accepts diagnosticType=CRASHES' };
  } catch (e) {
    if (e.status === 404) return { crashesType: null, detail: 'probe build had no diagnostics (404) — try again next run' };
    return { crashesType: false, detail: String(e.message).replace(/^ASC GET \S+ → /, '').slice(0, 300) };
  }
}

export async function ascApp(a, id, A, { types = DIAG_TYPES, log = () => {} } = {}) {
  const counts = { hang: 0, launch: 0, 'disk-write': 0, crash: 0, 'testflight-crash': 0, new: 0, regressed: 0, pendingLogs: 0, builds: [] };
  const processName = a.processName || a.name.replace(/\s+/g, '');
  // Diagnostic signatures for the newest builds (both platforms).
  const b = await A.get(`/v1/builds?filter[app]=${id}&sort=-uploadedDate&limit=6&fields[builds]=version,uploadedDate,expired,preReleaseVersion&include=preReleaseVersion&fields[preReleaseVersions]=version,platform`).catch(nf404);
  const prv = new Map((b?.included || []).filter((x) => x.type === 'preReleaseVersions').map((x) => [x.id, x.attributes]));
  for (const build of b?.data || []) {
    if (Date.now() - Date.parse(build.attributes?.uploadedDate || 0) > 180 * 864e5) continue;
    const pv = prv.get(build.relationships?.preReleaseVersion?.data?.id) || {};
    const info = { id: build.id, version: pv.version ? `${pv.version} (${build.attributes.version})` : build.attributes.version, uploaded: build.attributes.uploadedDate, platform: platformOf(pv.platform) };
    counts.builds.push(info);
    for (const type of types) {
      const s = await A.get(`/v1/builds/${build.id}/diagnosticSignatures?filter[diagnosticType]=${type}&limit=50`).catch(nf404);
      for (const sig of s?.data || []) {
        const pre = mergeDiagnostic(null, { app: a.name, bundleId: a.bundleId, platform: info.platform, type, signature: sig, build: info, logs: [] });
        const existing = getCrash(pre.id);
        const known = existing && (existing.extra?.builds || []).includes(info.version) && existing.samples?.length;
        const logs = known ? null : parseDiagnosticLogs(await A.get(`/v1/diagnosticSignatures/${sig.id}/logs?limit=3`).catch(() => null), processName);
        const row = carry(existing, mergeDiagnostic(existing, { app: a.name, bundleId: a.bundleId, platform: info.platform, type, signature: sig, build: info, logs: logs || existing?.samples }));
        const res = upsertCrash(row);
        counts[row.kind] = (counts[row.kind] || 0) + 1;
        if (res === 'new' || res === 'regressed') counts[res]++;
      }
    }
  }
  // TestFlight crash feedback: fetch each submission's log once, fold it into its signature's row.
  let path = `/v1/apps/${id}/betaFeedbackCrashSubmissions?limit=50`;
  const touched = new Set();
  for (let page = 0; path && page < 3; page++) {
    const fb = await A.get(path).catch(nf404);
    for (const sub of fb?.data || []) {
      const created = Date.parse(sub.attributes?.createdDate || 0);
      if (Date.now() - created > 90 * 864e5) { path = null; continue; }
      const k = `asc-tfcrash:${sub.id}`;
      if (kvGet(k)) continue;
      const logJ = await A.get(`/v1/betaFeedbackCrashSubmissions/${sub.id}/crashLog`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
      const text = logJ?.data?.attributes?.logText;
      if (!text) {
        // Apple attaches the log some time after the report; give up after a week.
        if (Date.now() - created > 7 * 864e5) kvSet(k, 'nolog'); else counts.pendingLogs++;
        continue;
      }
      const platform = platformOf(sub.attributes?.appPlatform);
      const probe = mergeTestflight(null, { app: a.name, bundleId: a.bundleId, platform, submission: { ...sub, id: '_probe' }, log: text });
      const existing = getCrash(probe.id);
      const row = mergeTestflight(existing, { app: a.name, bundleId: a.bundleId, platform, submission: sub, log: text });
      const res = upsertCrash(row);
      touched.add(row.id);
      if (res === 'new' || res === 'regressed') counts[res]++;
      kvSet(k, 'done');
      await sleep(150);
    }
    path = path && fb?.links?.next ? fb.links.next.replace('https://api.appstoreconnect.apple.com', '') : null;
  }
  counts['testflight-crash'] = touched.size;
  return counts;
}

export async function collect({ cfg, apps, log }) {
  const since = new Date().toISOString();
  try { return await collectAll({ cfg, apps, log }); } finally { alertFresh(since); }
}

async function collectAll({ cfg, apps, log }) {
  const out = [];
  const live = apps.filter((a) => !a.ignore && a.name !== 'Archived');
  // Play
  if (await getSecret('play-service-account')) {
    const { playToken } = await import('./play.mjs');
    const http = { get: async (url) => getJSON(url, { headers: { authorization: `Bearer ${await playToken()}` } }) };
    for (const a of live.filter((x) => x.play?.packageName)) {
      try {
        const c = await playApp(a, http, { prefixes: cfg.crashes?.inAppPrefixes?.[a.name] ? inAppPrefixes(a.play.packageName, cfg.crashes.inAppPrefixes[a.name]) : undefined });
        out.push(`${a.name} Play: ${c.crash} crash${c.crash === 1 ? '' : 'es'}, ${c.anr} ANR${c.anr === 1 ? '' : 's'}${c.new ? ` (${c.new} new)` : ''}${c.regressed ? `, ${c.regressed} regressed` : ''}${c.obfuscated ? `, ${c.obfuscated} obfuscated` : ''}`);
      } catch (e) { log(`${a.name} play: ${e.message}`); out.push(`${a.name} Play: ${e.message.slice(0, 80)}`); }
    }
  }
  // App Store Connect
  const rc = await loadRocket();
  if (rc.ascKeyId && rc.ascIssuerId && rocketKeyPath(rc)) {
    const { api, appId } = await import('./asc.mjs');
    const A = await api();
    let probe = null;
    const tot = { hang: 0, launch: 0, 'disk-write': 0, crash: 0, 'testflight-crash': 0, new: 0, pendingLogs: 0 };
    for (const a of live.filter((x) => x.bundleId)) {
      try {
        const id = await appId(a, A);
        if (!id) continue;
        const c = await ascApp(a, id, A, { log, types: probe?.crashesType ? [...DIAG_TYPES, 'CRASHES'] : DIAG_TYPES });
        if (!probe || probe.crashesType === null) { const bid = c.builds[0]?.id; if (bid) probe = await probeCrashesType(A, bid); }
        for (const k of Object.keys(tot)) tot[k] += c[k] || 0;
      } catch (e) { log(`${a.name} asc: ${e.message}`); }
    }
    if (probe) putSnapshot('crashes', '_meta', 'asc', { ...probe, checkedAt: new Date().toISOString() });
    // What's on file per app (a TestFlight signature's log is fetched once, so count rows, not this run's fetches).
    const rows = all(`SELECT app, kind, count(*) n FROM crashes WHERE store = 'appstore' GROUP BY app, kind ORDER BY app`);
    const byApp = {};
    for (const r of rows) (byApp[r.app] ||= []).push(`${r.n} ${r.kind === 'testflight-crash' ? 'TestFlight' : r.kind}`);
    out.push(`ASC: ${Object.entries(byApp).map(([app, l]) => `${app} ${l.join('/')}`).join(', ') || 'no diagnostics or TestFlight crashes'}${tot.new ? ` (${tot.new} new)` : ''}${tot.pendingLogs ? `, ${tot.pendingLogs} TestFlight logs not attached yet` : ''}`);
    if (probe && probe.crashesType === false) out.push('App Store production crashes: not in the API (imported from Xcode Organizer instead)');
  }
  return out.join(' · ');
}

export { carry };
