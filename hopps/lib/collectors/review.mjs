// App Review monitor. Every 15 minutes:
//   App Store Connect — every reviewSubmission (submittedDate, state) joined to its
//     appStoreVersion state, turned into review cycles: waiting → in review → approved /
//     rejected / canceled, with the time Hopps first saw each transition (so "time in
//     review" is accurate to the poll interval, measured from Apple's submittedDate).
//   Microsoft Store — the pending submission's status (and every one still open, since the
//     pending slot empties on publish); certification failures carry their reasons, which
//     become the rejection reason directly.
//   Google Play — the production track's newest release vs. the version on the public listing.
// A new rejection raises a critical insight + a Mac notification and starts handling
// (lib/review.mjs).
import { all, exec, get, now, kvGet, kvSet } from '../db.mjs';
import { api as ascApi, versions as ascVersions } from './asc.mjs';
import { onRejection, alertCycle, isLiveState, closeAnsweredRejections } from '../review.mjs';

export const meta = { name: 'review', label: 'App Review', everyMinutes: 15 };
// (Exact transition times + outcomes also arrive from App Store Connect's emails — see the mail collector.)
export const needs = async () => null;

const VERSION_OUTCOME = {
  READY_FOR_SALE: 'approved', READY_FOR_DISTRIBUTION: 'approved', PENDING_DEVELOPER_RELEASE: 'approved', PENDING_APPLE_RELEASE: 'approved',
  PROCESSING_FOR_APP_STORE: 'approved', ACCEPTED: 'approved', REPLACED_WITH_NEW_VERSION: 'approved',
  REJECTED: 'rejected', METADATA_REJECTED: 'rejected', INVALID_BINARY: 'rejected',
  DEVELOPER_REJECTED: 'canceled', REMOVED_FROM_SALE: 'approved', DEVELOPER_REMOVED_FROM_SALE: 'approved',
};

// One ASC response (an app's reviewSubmissions + their versions) → review_cycles rows + alerts.
// Exported for the tests.
export async function applyAscSubmissions(a, r, log = () => {}) {
  let n = 0;
  const versions = new Map((r.included || []).filter((x) => x.type === 'appStoreVersions').map((x) => [x.id, x.attributes]));
  const subs = (r.data || []).filter((s) => s.attributes?.submittedDate); // READY_FOR_REVIEW = never submitted
  // App Store Connect reuses one version record across a pull + resubmit (and across a rename,
  // 7.1.0 → 7.1.1), so every submission of it reports the version's CURRENT state. Only the newest
  // submission of a version record follows that state; older ones were superseded.
  const newestFor = new Map();
  for (const sub of subs) {
    const vid = sub.relationships?.appStoreVersionForReview?.data?.id;
    if (!vid) continue;
    const cur = newestFor.get(vid);
    if (!cur || Date.parse(sub.attributes.submittedDate) > Date.parse(cur.attributes.submittedDate)) newestFor.set(vid, sub);
  }
  for (const sub of subs) {
    const at = sub.attributes;
    const vid = sub.relationships?.appStoreVersionForReview?.data?.id;
    const v = versions.get(vid) || {};
    const id = `asc:${sub.id}`;
    const prev = get('SELECT * FROM review_cycles WHERE id = ?', id);
    // Superseded stays superseded: its version's state is someone else's now.
    if (prev?.state === 'SUPERSEDED') continue;
    // Submission state wins for in-flight/unresolved; the version state decides the outcome.
    let state = v.appStoreState || at.state;
    let outcome = 'pending';
    if (at.state === 'UNRESOLVED_ISSUES') { outcome = 'rejected'; state = v.appStoreState && /REJECT|INVALID/.test(v.appStoreState) ? v.appStoreState : 'UNRESOLVED_ISSUES'; }
    else if (at.state === 'CANCELING' || (at.state === 'COMPLETE' && v.appStoreState === 'DEVELOPER_REJECTED')) outcome = 'canceled';
    else if (at.state === 'COMPLETE' || VERSION_OUTCOME[v.appStoreState]) outcome = VERSION_OUTCOME[v.appStoreState] || (at.state === 'COMPLETE' ? 'approved' : 'pending');
    if (['WAITING_FOR_REVIEW', 'IN_REVIEW'].includes(v.appStoreState) && at.state !== 'UNRESOLVED_ISSUES') outcome = 'pending';
    const t = now();
    const shadowed = vid && newestFor.get(vid) !== sub;
    if (shadowed && at.state !== 'UNRESOLVED_ISSUES') {
      // An older submission of a version record that has a newer submission.
      if (prev && prev.outcome !== 'pending') continue; // resolved before it was superseded: keep that history
      if (!prev) {
        exec(`INSERT INTO review_cycles (id, store, app, platform, version, version_id, state, outcome, submitted_at, in_review_at, resolved_at, first_seen, notified, notified_state, action, updated)
          VALUES (?, 'appstore', ?, ?, ?, ?, 'SUPERSEDED', 'canceled', ?, NULL, NULL, ?, 1, 'superseded', 'pulled — superseded by a newer submission', ?)`,
        id, a.name, at.platform, v.versionString || null, vid || null, at.submittedDate, t, t);
      } else {
        exec(`UPDATE review_cycles SET state = 'SUPERSEDED', outcome = 'canceled', resolved_at = coalesce(resolved_at, ?), action = coalesce(action, 'pulled — superseded by a newer submission'), updated = ? WHERE id = ?`, t, t, id);
        log(`${a.name} ${at.platform} ${prev.version || ''}: ${prev.state} → SUPERSEDED (resubmitted as ${newestFor.get(vid).id})`);
      }
      n++;
      continue;
    }
    if (!prev) {
      // First sight of an old, finished cycle: we don't know when it ended — leave resolved_at empty
      // so it doesn't pollute duration stats.
      const historic = outcome !== 'pending';
      exec(`INSERT INTO review_cycles (id, store, app, platform, version, version_id, state, outcome, submitted_at, in_review_at, resolved_at, first_seen, notified, notified_state, updated)
        VALUES (?, 'appstore', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      id, a.name, at.platform, v.versionString || null, vid || null, state, outcome, at.submittedDate,
      state === 'IN_REVIEW' ? t : null, t, historic ? 1 : 0, historic ? (outcome === 'approved' ? (isLiveState(state) ? 'live' : 'approved') : outcome) : null, t);
      if (state === 'IN_REVIEW' && !historic) alertCycle(id, 'in_review');
      n++;
      continue;
    }
    // The version string follows a rename of the version record (7.1.0 → 7.1.1).
    const version = v.versionString || prev.version;
    if (prev.state === state && prev.outcome === outcome && prev.version === version) continue;
    const inReview = prev.in_review_at || (state === 'IN_REVIEW' || (prev.outcome === 'pending' && outcome !== 'pending' && prev.state === 'IN_REVIEW') ? t : null);
    const resolved = outcome !== 'pending' && prev.outcome === 'pending' ? t : prev.resolved_at;
    exec(`UPDATE review_cycles SET state = ?, outcome = ?, version = ?, in_review_at = ?, resolved_at = ?, updated = ? WHERE id = ?`, state, outcome, version, inReview, resolved, t, id);
    if (prev.state !== state) log(`${a.name} ${at.platform} ${version}: ${prev.state} → ${state}`);
    if (state === 'IN_REVIEW' && outcome === 'pending') alertCycle(id, 'in_review');
    if (outcome === 'approved') alertCycle(id, isLiveState(state) ? 'live' : 'approved');
    if (prev.outcome !== 'rejected' && outcome === 'rejected') await onRejection(id);
    n++;
  }
  return n;
}

async function ascCycles(apps, log, A) {
  A ||= await ascApi();
  let n = 0;
  for (const a of apps.filter((x) => x.bundleId && x.name !== 'Archived' && !x.ignore)) {
    const appRow = await A.get(`/v1/apps?filter[bundleId]=${encodeURIComponent(a.bundleId)}&fields[apps]=name`).catch(() => null);
    const appId = appRow?.data?.[0]?.id;
    if (!appId) continue;
    const r = await A.get(`/v1/reviewSubmissions?filter[app]=${appId}&limit=12&include=appStoreVersionForReview&fields[appStoreVersions]=versionString,appStoreState`).catch((e) => { log(`${a.name}: ${e.message}`); return null; });
    if (!r) continue;
    const changed = await applyAscSubmissions(a, r, log);
    // Something moved: read the versions again now, so "which build is with Apple" doesn't wait for the 3-hour pass.
    if (changed) await ascVersions(a, appId, A).catch((e) => log(`${a.name}: versions: ${e.message}`));
    n += changed;
  }
  return n;
}

async function msCycles(cfg, apps, log) {
  const withMs = apps.filter((a) => a.ms?.appId);
  if (!withMs.length || !cfg.ms?.tenantId) return 0;
  const { makeMsToken, msstore, getApp, getSubmissionStatus } = await import('../../../rocket/lib/msstore.mjs');
  const { getSecret } = await import('../config.mjs');
  const secret = await getSecret('ms-client-secret');
  if (!secret) return 0;
  const api = msstore(await makeMsToken({ tenantId: cfg.ms.tenantId, clientId: cfg.ms.clientId, clientSecret: secret }));
  let n = 0;
  for (const a of withMs) {
    const app = await getApp(api, a.ms.appId).catch((e) => { log(`${a.name} MS: ${e.message}`); return null; });
    if (!app) continue;
    // The pending slot empties the moment a submission publishes (it becomes the last published
    // one), so following only `pendingApplicationSubmission` misses every approval.
    // So also follow every submission Hopps still has open.
    const ids = new Set([app.pendingApplicationSubmission?.id,
      ...all(`SELECT id FROM review_cycles WHERE store = 'msstore' AND app = ? AND outcome = 'pending'`, a.name).map((r) => r.id.replace(/^ms:/, ''))].filter(Boolean));
    for (const subId of ids) {
    const pending = { id: subId };
    const st = await getSubmissionStatus(api, a.ms.appId, pending.id).catch(() => null);
    if (!st) continue;
    const status = st.status || 'Pending';
    const map = { CommitStarted: 'pending', PreProcessing: 'pending', Certification: 'pending', Release: 'approved', Publishing: 'approved', Published: 'approved',
      CommitFailed: 'rejected', PreProcessingFailed: 'rejected', CertificationFailed: 'rejected', ReleaseFailed: 'rejected', PublishFailed: 'rejected', Canceled: 'canceled' };
    if (status === 'PendingCommit') continue; // a draft, not submitted
    // CommitFailed = the submission API refused the draft BEFORE it reached certification (e.g. an expired
    // sale price makes every API commit bounce with InvalidPricingAvailabilitySettings). No reviewer saw it, so it is
    // not a rejection: no review row, no triage job, no alert.
    if (status === 'CommitFailed') continue;
    const outcome = map[status] || 'pending';
    const d = st.statusDetails || {};
    const reason = [...(d.errors || []), ...(d.warnings || [])].map((x) => `${x.code || ''}: ${x.details || ''}`).join('\n')
      + (d.certificationReports?.length ? `\nCertification report: ${d.certificationReports.map((r) => r.reportUrl).join(' ')}` : '');
    const id = `ms:${pending.id}`;
    const prev = get('SELECT * FROM review_cycles WHERE id = ?', id);
    const t = now();
    if (!prev) {
      exec(`INSERT INTO review_cycles (id, store, app, platform, version, state, outcome, submitted_at, in_review_at, first_seen, reason, reason_source, updated)
        VALUES (?, 'msstore', ?, 'WINDOWS', NULL, ?, ?, ?, ?, ?, ?, ?, ?)`, id, a.name, status, outcome, t, status === 'Certification' ? t : null, t, reason.trim() || null, reason.trim() ? 'Microsoft certification' : null, t);
      if (outcome === 'rejected') await onRejection(id);
      if (status === 'Certification') alertCycle(id, 'in_review');
      if (outcome === 'approved') alertCycle(id, status === 'Published' ? 'live' : 'approved');
      n++;
      continue;
    }
    if (prev.state === 'SUPERSEDED' || prev.state === status) continue;
    exec(`UPDATE review_cycles SET state = ?, outcome = ?, in_review_at = coalesce(in_review_at, ?), resolved_at = CASE WHEN ? != 'pending' AND resolved_at IS NULL THEN ? ELSE resolved_at END,
      reason = coalesce(?, reason), reason_source = coalesce(?, reason_source), updated = ? WHERE id = ?`,
    status, outcome, status === 'Certification' ? t : null, outcome, t, reason.trim() || null, reason.trim() ? 'Microsoft certification' : null, t, id);
    log(`${a.name} MS ${prev.state} → ${status}`);
    if (prev.outcome !== 'rejected' && outcome === 'rejected') await onRejection(id);
    if (status === 'Certification') alertCycle(id, 'in_review');
    if (outcome === 'approved') alertCycle(id, status === 'Published' ? 'live' : 'approved');
    n++;
    }
  }
  return n;
}

// Google Play has no review-status API: a release on the production track reads "completed"
// while it is still in review. What's public is the truth — the Play listing's current version.
// A production release whose version isn't on the listing yet is in review; once the listing
// shows it, it passed. (Wait and in-review aren't separable on Play; both count as in review.)
export async function playListingVersion(pkg, fetchImpl = fetch) {
  const r = await fetchImpl(`https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}&hl=en_US&gl=US`, { headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130 Safari/537.36' } });
  // 404 = no public listing yet (a first production release still in review): say so, so the
  // caller can show it as in review instead of skipping it. Any other failure is "unknown".
  if (r.status === 404) return 'unpublished';
  if (!r.ok) return null;
  return (await r.text()).match(/\[\[\["(\d+(?:\.\d+){1,3})"\]\]/)?.[1] || null;
}

async function playProduction(pkg) {
  const { playToken } = await import('./play.mjs');
  const h = { authorization: `Bearer ${await playToken()}` };
  const base = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${pkg}/edits`;
  const edit = await (await fetch(base, { method: 'POST', headers: h })).json();
  if (!edit.id) throw new Error(edit.error?.message || 'no edit');
  try {
    const t = await (await fetch(`${base}/${edit.id}/tracks/production`, { headers: h })).json();
    const rel = (t.releases || []).filter((x) => x.versionCodes?.length && x.status !== 'draft')
      .sort((x, y) => Math.max(...y.versionCodes.map(Number)) - Math.max(...x.versionCodes.map(Number)))[0];
    if (!rel) return null;
    return { versionCode: String(Math.max(...rel.versionCodes.map(Number))), version: (rel.name || '').match(/\d+\.\d+(?:\.\d+)?/)?.[0] || null, status: rel.status };
  } finally { await fetch(`${base}/${edit.id}`, { method: 'DELETE', headers: h }).catch(() => {}); }
}

async function playCycles(apps, log) {
  let n = 0;
  for (const a of apps.filter((x) => x.play?.packageName && !x.ignore)) {
    const pkg = a.play.packageName;
    const rel = await playProduction(pkg).catch((e) => { log(`${a.name} Play: ${e.message}`); return null; });
    if (!rel?.version) continue;
    const live = await playListingVersion(pkg).catch(() => null);
    if (!live) continue;
    const id = `play:${pkg}:${rel.versionCode}`;
    const passed = live !== 'unpublished' && live === rel.version;
    const state = rel.status === 'halted' ? 'HALTED' : passed ? 'LIVE' : 'IN_REVIEW';
    const outcome = rel.status === 'halted' ? 'canceled' : passed ? 'approved' : 'pending';
    const prev = get('SELECT * FROM review_cycles WHERE id = ?', id);
    const t = now();
    if (!prev) {
      // Already live when first seen: history, no timing.
      exec(`INSERT INTO review_cycles (id, store, app, platform, version, version_id, state, outcome, submitted_at, in_review_at, resolved_at, first_seen, notified, updated)
        VALUES (?, 'play', ?, 'ANDROID', ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`, id, a.name, rel.version, rel.versionCode, state, outcome, t, outcome === 'pending' ? t : null, t, outcome === 'pending' ? 0 : 1, t);
      if (outcome === 'pending') alertCycle(id, 'in_review');
      n++;
      continue;
    }
    if (prev.state === 'SUPERSEDED' || prev.state === state) continue;
    exec(`UPDATE review_cycles SET state = ?, outcome = ?, resolved_at = CASE WHEN ? != 'pending' AND resolved_at IS NULL THEN ? ELSE resolved_at END, updated = ? WHERE id = ?`, state, outcome, outcome, t, t, id);
    // Play has no separate "approved" step: the listing showing the version IS approval + going live.
    if (outcome === 'approved') alertCycle(id, 'live');
    log(`${a.name} Play ${rel.version}: ${prev.state} → ${state}`);
    n++;
  }
  return n;
}

// Pulled and resubmitted: only the newest submission per store + app + platform can be open, so an
// older one still pending is superseded. Never the newest itself: "newer" means a later submission
// that isn't superseded (compared as times — the stores' timestamps differ in fraction digits).
export function supersede() {
  return exec(`UPDATE review_cycles SET outcome = 'canceled', state = 'SUPERSEDED', resolved_at = coalesce(resolved_at, ?),
      action = coalesce(action, 'pulled — superseded by a newer submission'), updated = ?
    WHERE outcome = 'pending' AND coalesce(state, '') != 'SUPERSEDED' AND EXISTS (SELECT 1 FROM review_cycles n WHERE n.store = review_cycles.store AND n.app = review_cycles.app
      AND n.platform IS review_cycles.platform AND n.id != review_cycles.id AND coalesce(n.state, '') != 'SUPERSEDED'
      AND julianday(n.submitted_at) > julianday(review_cycles.submitted_at))`, now(), now()).changes;
}

// One-time repair for databases written before the fix above: there, older submissions of a reused version record
// followed its state — they flapped SUPERSEDED ⇄ IN_REVIEW every 15 minutes (alerting each time)
// or ended up "approved" alongside the real submission. A version record is approved once: every
// older submission of it that isn't a recorded rejection was pulled and superseded.
export function repairSiblings() {
  if (kvGet('migration:review-siblings-v1')) return 0;
  const n = exec(`UPDATE review_cycles SET state = 'SUPERSEDED', outcome = 'canceled', notified_state = coalesce(notified_state, 'superseded'),
      action = coalesce(action, 'pulled — superseded by a newer submission'), updated = ?
    WHERE store = 'appstore' AND version_id IS NOT NULL AND coalesce(state, '') != 'SUPERSEDED' AND outcome IN ('pending', 'approved')
      AND EXISTS (SELECT 1 FROM review_cycles n WHERE n.store = 'appstore' AND n.version_id = review_cycles.version_id AND n.id != review_cycles.id
        AND julianday(n.submitted_at) > julianday(review_cycles.submitted_at))`, now()).changes;
  kvSet('migration:review-siblings-v1', now());
  return n;
}

export async function collect({ cfg, apps, log, asc }) {
  const fixed = repairSiblings();
  if (fixed) log(`repaired ${fixed} superseded submission${fixed === 1 ? '' : 's'} of reused version records`);
  const a = await ascCycles(apps, log, asc);
  const m = asc ? 0 : await msCycles(cfg, apps, log).catch((e) => { log(`MS: ${e.message}`); return 0; });
  const p = asc ? 0 : await playCycles(apps, log).catch((e) => { log(`Play: ${e.message}`); return 0; });
  supersede();
  closeAnsweredRejections();
  const open = get(`SELECT count(*) n FROM review_cycles WHERE outcome = 'pending'`).n;
  return `${a + m + p} changes · ${open} in review`;
}
