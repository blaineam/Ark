// The dashboard server: static UI + a small JSON API, bound to 127.0.0.1 and
// published to your tailnet by `tailscale serve` (HTTPS, tailnet-only).
//
// Guards:
//   • Host allowlist, exact names (localhost, publicUrl, allowedHosts) — blocks DNS rebinding
//   • every non-GET needs `X-Hopps: 1` + JSON — a web page can't forge that cross-site
//   • GETs that do work, and cross-site API reads, are refused by Sec-Fetch-Site
//   • identity and forwarding headers count only from this machine / trustedProxies (lib/identity.mjs)
import { identified as isIdentified, ticketed, localTicket } from './identity.mjs';
import { guard, requestHost, publicHost, startupWarnings, ENROLL_POST } from './guard.mjs';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, get, exec, now, daysAgo, snapshots, archivedApps, setArchived } from './db.mjs';
import { loadConfig, apps as loadApps, HOME_DIR, siteDomain } from './config.mjs';
import { METRICS, total, series, breakdown, rawSeries, delta, rangeDelta } from './metrics.mjs';
import { resolveRange, PRESETS } from './ranges.mjs';
import { COLLECTORS } from './collectors/index.mjs';
import { runCollector } from './scheduler.mjs';
import * as jobs from './jobs.mjs';
import { evaluate } from './insights.mjs';
import { replyLength } from '../web/replies.js';
import { log } from './brand.mjs';

const WEB = fileURLToPath(new URL('../web/', import.meta.url));
const BOOT = Date.now().toString(36); // changes on every daemon start → dashboards reload
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

const routes = [];
// Stale-while-revalidate cache for the dashboard's read endpoints (see the dispatcher below).
const SWR_PATHS = /^\/api\/(overview|apps|app\/[^/]+|qa|targets|web|geo|reviews|social|review|crashes|insights|ranges|users|income)$/;
const SWR_TTL_MS = 45_000;
const SWR_KEEP_MS = 10 * 60_000;
const swrCache = new Map();
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), fn });

const listings = () => new Map(all("SELECT app, json FROM snapshots WHERE source = 'appstore' AND key = 'listing'").map((r) => [r.app, JSON.parse(r.json)]));
// Apps that aren't on the App Store (shipped from GitHub, say) take their icon from the website.
// Remembers the config once a route has loaded it, so an app's sitePath also names its icon.
let iconCfg = null;
const siteIcon = (name) => {
  const url = siteUrl(iconCfg, iconCfg?.apps?.[name], name);
  return url ? `${url}apple-touch-icon.png` : null;
};
const versionsOf = (app) => { const r = get("SELECT json FROM snapshots WHERE source='asc' AND key='versions' AND app = ?", app); return r ? JSON.parse(r.json).platforms : {}; };
const R = (q) => resolveRange(q.range || '30d', { from: q.from, to: q.to });
// The app's live page on the website (same mapping the Cloudflare collector uses); null without
// cloudflare.domain.
const siteUrl = (cfg, a, name) => {
  const domain = siteDomain(cfg);
  if (!domain) return null;
  const path = a?.sitePath || `${cfg?.cloudflare?.appsPathPrefix || '/apps/'}${String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}/`;
  return `https://${domain}${path}`;
};
const visibleApps = async () => (await loadApps(iconCfg = await loadConfig())).filter((a) => !a.ignore && a.name !== 'Archived');

function appRow(a, L, r = resolveRange('30d')) {
  const l = L.get(a.name) || {};
  const dl = rangeDelta(a.name, 'downloads', r);
  const pv = total(a.name, 'pageViews', r.from, r.to);
  // Best chart position in the selected range (Hopps keeps each day's best).
  // (Rank checks run all day; the range's end is yesterday because sales lag — include today.)
  const best = get(`SELECT chart, country, position, date FROM ranks WHERE app = ? AND date >= ? AND date <= max(?, date('now')) AND chart NOT LIKE 'search:%' AND position IS NOT NULL ORDER BY position, date DESC LIMIT 1`, a.name, r.from, r.to);
  // Where it stands right now: the best position in the most recent day Hopps checked charts.
  const current = get(`SELECT chart, country, position, date FROM ranks WHERE app = ? AND coalesce(source, '') = '' AND chart NOT LIKE 'search:%' AND position IS NOT NULL AND date = (SELECT max(date) FROM ranks WHERE coalesce(source, '') = '') ORDER BY position LIMIT 1`, a.name);
  const sp = series(a.name, 'downloads', r.from, r.to);
  return {
    name: a.name, icon: l.icon || siteIcon(a.name), version: l.version, released: l.released, price: l.formattedPrice, genre: l.genre, url: l.url,
    rating: l.ratingAvg, ratings: l.ratingCount, ratingCurrent: l.ratingAvgCurrent,
    downloads: dl.cur, downloadsPct: dl.pct, pageViews: pv, conversion: pv ? dl.cur / pv : null,
    proceeds: total(a.name, 'proceeds', r.from, r.to),
    web: total(a.name, 'webViews', r.from, r.to),
    reviewsIn: get(`SELECT count(*) n FROM reviews WHERE app = ? AND substr(created,1,10) BETWEEN ? AND ?`, a.name, r.from, r.to).n,
    bestRank: best || null, currentRank: current || null, archived: Boolean(a.archived),
    openTickets: get(`SELECT count(*) n FROM tickets WHERE app = ? AND status IN ('new','triaged','in_progress')`, a.name).n,
    unanswered: get(`SELECT count(*) n FROM reviews WHERE app = ? AND response IS NULL AND rating <= 3 AND created >= ?`, a.name, daysAgo(60)).n,
    versions: versionsOf(a.name),
    stores: { appstore: Boolean(l.trackId), play: Boolean(a.play?.packageName), ms: Boolean(a.ms?.appId) },
    spark: sp.length > 60 ? sp.filter((_, i) => i % Math.ceil(sp.length / 60) === 0).map((p) => p.value) : sp.map((p) => p.value),
  };
}

route('GET', '/api/ranges', async () => PRESETS.map(([key, label]) => ({ key, label, ...resolveRange(key) })));

route('GET', '/api/overview', async ({ q }) => {
  const r = R(q);
  const cfgNow = await loadConfig();
  const L = listings();
  let ws = 0, n = 0;
  for (const l of L.values()) if (l.ratingAvg && l.ratingCount) { ws += l.ratingAvg * l.ratingCount; n += l.ratingCount; }
  const k = (key) => rangeDelta(null, key, r);
  const followers = all(`SELECT f.source, f.value FROM facts f JOIN (SELECT source, max(date) d FROM facts WHERE app='_social' AND metric IN ('subscribers','followers') AND dim='' GROUP BY source) m ON f.source = m.source AND f.date = m.d WHERE f.app='_social' AND f.metric IN ('subscribers','followers') AND f.dim=''`);
  const site = (a, b) => get(`SELECT coalesce(sum(value),0) v FROM facts WHERE source='web' AND app='_site' AND metric='page_views' AND dim='' AND date BETWEEN ? AND ?`, a, b).v;
  const securityRed = (await securityBoard().catch(() => null))?.counts.red || 0;
  const siteCur = site(r.from, r.to), sitePrev = r.noPrev ? null : site(r.prevFrom, r.prevTo);
  return {
    range: r,
    kpis: {
      downloads: k('downloads'), pageViews: k('pageViews'), proceeds: k('proceeds'), sessions: k('sessions'), webViews: k('webViews'),
      siteViews: { cur: siteCur, prev: sitePrev, pct: sitePrev ? (siteCur - sitePrev) / sitePrev : null },
      rating: n ? ws / n : null, ratings: n,
      unanswered: get(`SELECT count(*) n FROM reviews WHERE response IS NULL AND rating <= 3 AND created >= ?`, daysAgo(60)).n,
      reviewsIn: get(`SELECT count(*) n FROM reviews WHERE substr(created,1,10) BETWEEN ? AND ?`, r.from, r.to).n,
      newReviews7: get(`SELECT count(*) n FROM reviews WHERE created >= ?`, daysAgo(7)).n,
      openTickets: get(`SELECT count(*) n FROM tickets WHERE status IN ('new','triaged','in_progress')`).n,
      awaiting: get(`SELECT count(*) n FROM jobs WHERE status IN ('awaiting_start','awaiting_approval')`).n,
      inReview: get(`SELECT count(*) n FROM review_cycles WHERE outcome = 'pending'`).n,
      rejected: get(`SELECT count(*) n FROM review_cycles r WHERE outcome = 'rejected' AND coalesce(action,'') NOT LIKE 'resubmitted%' AND submitted_at >= ?
        AND NOT EXISTS (SELECT 1 FROM review_cycles x WHERE x.app = r.app AND x.platform = r.platform AND x.store = r.store AND julianday(x.submitted_at) > julianday(r.submitted_at) AND x.outcome IN ('approved', 'pending'))`, daysAgo(30)).n,
      running: get(`SELECT count(*) n FROM jobs WHERE status IN ('queued','running') AND kind NOT IN ('triage','crash-triage')`).n,
      newCrashes: get(`SELECT count(*) n FROM crashes WHERE status IN ('new','regressed') AND last_seen >= ?`, daysAgo(30)).n,
      regressedCrashes: get(`SELECT count(*) n FROM crashes WHERE status = 'regressed'`).n,
      securityRed,
      adhocPending: get(`SELECT count(*) n FROM snapshots WHERE source = 'adhoc' AND app = '_device' AND json_extract(json, '$.status') = 'pending'`).n,
      followers: Object.fromEntries(followers.map((f) => [f.source, f.value])),
      qaFailing: (() => { const q = get("SELECT json FROM snapshots WHERE source = 'soren' AND app = '_qa' AND key = 'status'"); return q ? JSON.parse(q.json).projects.filter((p) => p.latest && (p.state ? p.state === 'fail' : p.latest.ok === false) && !p.running && !archivedApps().has(p.app)).length : 0; })(),
    },
    series: {
      downloads: series(null, 'downloads', r.from, r.to), pageViews: series(null, 'pageViews', r.from, r.to),
      webViews: series(null, 'webViews', r.from, r.to), site: rawSeries('web', '_site', 'page_views', r.from, r.to),
    },
    insights: all(`SELECT * FROM insights WHERE status = 'open' ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 WHEN 'opportunity' THEN 2 ELSE 3 END, updated DESC LIMIT 30`).map((i) => ({ ...i, action: JSON.parse(i.action || '{}') })),
    deviceMix: breakdown(null, 'downloads', 'device', r.from, r.to, 8),
    readyToRelease: (await Promise.all(all(`SELECT app, count(*) n, max(updated) last FROM jobs WHERE kind = 'fix' AND status = 'shipped' GROUP BY app`).filter((x) => !archivedApps().has(x.app)).map(async (x) => {
      const v = versionsOf(x.app);
      const lastVer = latestReleaseAt(v);
      const inflight = Object.values(v).flat().some((y) => /REVIEW|PENDING/.test(y.state));
      const shipped = all(`SELECT id, title, commit_sha, updated FROM jobs WHERE app = ? AND kind = 'fix' AND status = 'shipped'`, x.app).filter((f) => isoMs(f.updated) > lastVer);
      // …and not already in a tagged release (GitHub/notarized, Play, Windows).
      const pending = [];
      for (const f of shipped) if (!(await jobs.inReleaseTag(cfgNow, x.app, f.commit_sha).catch(() => null))) pending.push({ id: f.id, title: f.title });
      return pending.length && !inflight ? { app: x.app, fixes: pending } : null;
    }))).filter(Boolean),
    health: all('SELECT * FROM runs'),
  };
});


// ASC reports times with an offset (2026-10-08T15:02:02-07:00) while Hopps stores UTC (…Z): compare as
// instants, never as strings. A release counts from its build's upload time (falling back to when the
// version record was created), since that's when the shipped code was cut.
export const isoMs = (t) => { const n = Date.parse(t || ''); return Number.isFinite(n) ? n : 0; };
export const latestReleaseAt = (versions) => Math.max(0, ...Object.values(versions || {}).flat()
  .filter((y) => !/PREPARE_FOR_SUBMISSION|DEVELOPER_REJECTED|REJECTED|INVALID_BINARY/.test(y.state || ''))
  .map((y) => isoMs(y.built || y.created)));

route('GET', '/api/apps', async ({ q }) => {
  const L = listings(); const r = R(q);
  return (await visibleApps()).map((a) => appRow(a, L, r)).sort((x, y) => Number(x.archived) - Number(y.archived) || (y.downloads || 0) - (x.downloads || 0) || (y.ratings || 0) - (x.ratings || 0));
});

// Archive / unarchive an app (not maintained: still measured, never "failing" or "needs work").
route('POST', '/api/app/:name/archive', async ({ params, body }) => {
  const name = decodeURIComponent(params.name);
  setArchived(name, body.archived !== false);
  if (body.archived !== false) exec(`UPDATE insights SET status = 'dismissed', updated = ? WHERE app = ? AND status = 'open'`, now(), name);
  return { ok: true, archived: body.archived !== false };
});
// A ranking you saw yourself (Apple keeps no history to fetch): stored next to the collected ones.
route('POST', '/api/app/:name/ranks', async ({ params, body }) => {
  const name = decodeURIComponent(params.name);
  const date = String(body.date || '').slice(0, 10), country = String(body.country || 'us').toLowerCase().slice(0, 2), chart = String(body.chart || '');
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || date > new Date().toISOString().slice(0, 10)) throw Object.assign(new Error('pick a date (not in the future)'), { status: 400 });
  if (!/^[a-z]{2}$/.test(country)) throw Object.assign(new Error('country is a 2-letter code like us'), { status: 400 });
  if (!/^top(free|paid|grossing)(ipad|mac)?(applications|apps):\d+$/.test(chart)) throw Object.assign(new Error('pick a chart'), { status: 400 });
  // An update (not a DELETE) so the removal replicates across the mesh.
  if (body.delete) { exec(`UPDATE ranks SET position = NULL, source = 'removed', note = NULL WHERE app = ? AND date = ? AND country = ? AND chart = ? AND source = 'manual'`, name, date, country, chart); return { ok: true }; }
  const position = Number(body.position);
  if (!(position >= 1 && position <= 200)) throw Object.assign(new Error('position is 1–200'), { status: 400 });
  exec(`INSERT INTO ranks (date, app, country, chart, position, source, note) VALUES (?, ?, ?, ?, ?, 'manual', ?)
    ON CONFLICT (date, app, country, chart) DO UPDATE SET position = min(coalesce(ranks.position, 999), excluded.position), source = 'manual', note = excluded.note`,
  date, name, country, chart, position, String(body.note || '').slice(0, 200) || null);
  return { ok: true };
});
route('GET', '/api/app/:name', async ({ params, q }) => {
  const r = R(q);
  const cfgApp = await loadConfig();
  const name = decodeURIComponent(params.name);
  const a = (await visibleApps()).find((x) => x.name === name);
  if (!a) throw Object.assign(new Error('no such app'), { status: 404 });
  const L = listings();
  const S = (k) => series(name, k, r.from, r.to);
  const B = (k, dim) => breakdown(name, k, dim, r.from, r.to, 12);
  return {
    range: r, row: appRow(a, L, r), listing: L.get(name) || null,
    series: Object.fromEntries(Object.keys(METRICS).map((k) => [k, S(k)])),
    labels: Object.fromEntries(Object.entries(METRICS).map(([k, v]) => [k, v.label])),
    breakdown: {
      device: B('downloads', 'device'), country: B('downloads', 'country'),
      os: B('sessions', 'os'), source: B('pageViews', 'source'),
      version: B('sessions', 'version'), webReferrer: B('webViews', 'referrer'), webDevice: B('webViews', 'device'), webCountry: B('webViews', 'country'),
      webPage: B('webViews', 'page'), webBrowser: B('webViews', 'browser'), webOs: B('webViews', 'os'), webCrawler: B('webCrawlers', 'crawler'),
    },
    webTotals: { visits: total(name, 'webVisits', r.from, r.to), crawlers: total(name, 'webCrawlers', r.from, r.to) },
    ranks: all(`SELECT date, country, chart, position FROM ranks WHERE app = ? AND date >= ? ORDER BY date`, name, daysAgo(60)),
    // Whole history: each chart's best position per day (any storefront), the best placements ever,
    // and the ones entered by hand.
    rankHistory: all(`SELECT date, chart, min(position) position FROM ranks WHERE app = ? AND chart NOT LIKE 'search:%' AND position IS NOT NULL AND coalesce(source, '') != 'manual' GROUP BY date, chart ORDER BY date`, name),
    rankSince: get(`SELECT min(date) d FROM ranks WHERE coalesce(source, '') = ''`)?.d || null,
    bestEver: all(`SELECT date, country, chart, position, source, note FROM ranks WHERE app = ? AND chart NOT LIKE 'search:%' AND position IS NOT NULL ORDER BY position, date LIMIT 8`, name),
    manualRanks: all(`SELECT date, country, chart, position, note FROM ranks WHERE app = ? AND source = 'manual' ORDER BY date DESC`, name),
    reviews: all(`SELECT * FROM reviews WHERE app = ? ORDER BY created DESC LIMIT 60`, name),
    tickets: all(`SELECT id, kind, subject, status, severity, summary, received FROM tickets WHERE app = ? ORDER BY received DESC LIMIT 40`, name),
    insights: all(`SELECT * FROM insights WHERE app = ? AND status = 'open'`, name).map((i) => ({ ...i, action: JSON.parse(i.action || '{}') })),
    plans: all(`SELECT * FROM plans WHERE app = ? ORDER BY status, sort, id`, name),
    jobs: all(`SELECT id, kind, title, status, risk, commit_sha, updated FROM jobs WHERE app = ? AND kind IN ('fix','release') ORDER BY id DESC LIMIT 12`, name),
    social: (() => {
      const snap = Object.fromEntries(snapshots('social', '_social').map((x) => [x.key, x]));
      const camp = (src, metricLike) => all(`SELECT dval label, sum(value) value FROM facts WHERE source = ? AND app = ? AND metric LIKE ? AND dim = 'campaign' AND dval NOT IN ('', 'Other', '(not set)') AND date BETWEEN ? AND ? GROUP BY dval ORDER BY value DESC LIMIT 12`, src, name, metricLike, r.from, r.to);
      return {
        videos: (snap.youtube?.videos || []).filter((v) => v.app === name),
        launches: (snap.producthunt?.posts || []).filter((p) => p.app === name),
        campaigns: { appStore: camp('asc-analytics', 'd_%'), play: camp('play-traffic', '%visitors%'), playInstalls: camp('play-traffic', '%acquisitions%') },
        playSources: all(`SELECT dval label, sum(value) value FROM facts WHERE source='play-traffic' AND app = ? AND metric LIKE '%visitors%' AND dim='traffic_source' AND date BETWEEN ? AND ? GROUP BY dval ORDER BY value DESC LIMIT 8`, name, r.from, r.to),
        playSearch: all(`SELECT dval label, sum(value) value FROM facts WHERE source='play-traffic' AND app = ? AND metric LIKE '%visitors%' AND dim='search_term' AND dval NOT IN ('', 'Other') AND date BETWEEN ? AND ? GROUP BY dval ORDER BY value DESC LIMIT 8`, name, r.from, r.to),
        sitePath: a.sitePath || `/apps/${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}/`,
        siteUrl: siteUrl(cfgApp, a, name),
      };
    })(),
  };
});

route('GET', '/api/reviews', async ({ q }) => {
  const where = ['1=1']; const p = [];
  if (q.app) { where.push('app = ?'); p.push(q.app); }
  if (q.store) { where.push('store = ?'); p.push(q.store); }
  if (q.filter === 'unanswered') where.push('response IS NULL AND rating <= 3');
  if (q.filter === 'critical') where.push('rating <= 2');
  if (q.filter === 'praise') where.push('rating >= 4');
  return all(`SELECT * FROM reviews WHERE ${where.join(' AND ')} ORDER BY created DESC LIMIT 300`, ...p);
});
route('POST', '/api/reviews/:id/draft', async ({ params }) => {
  const rv = get('SELECT app FROM reviews WHERE id = ?', decodeURIComponent(params.id));
  return { job: jobs.enqueue('reply', { app: rv?.app, reviewId: decodeURIComponent(params.id), title: 'Draft review reply' }) };
});
// The address a Microsoft Store reply carries: the app's own, else its alias on your support domain.
function supportEmail(cfg, app) {
  const domain = cfg.imap?.supportDomains?.[0];
  const address = app.supportEmail || (domain ? `${app.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}@${domain}` : null);
  if (!address) throw Object.assign(new Error(`set apps.${app.name}.supportEmail or imap.supportDomains in config.json`), { status: 400 });
  return address;
}
route('POST', '/api/reviews/:id/post', async ({ params, body }) => {
  const id = decodeURIComponent(params.id);
  const rv = get('SELECT * FROM reviews WHERE id = ?', id);
  const text = String(body.text || '').trim();
  if (!rv || !text) throw Object.assign(new Error('missing review or text'), { status: 400 });
  // Say so rather than let a store cut or refuse it: a public reply goes out as written or not at all.
  const length = replyLength(rv.store, text);
  if (length.over) throw Object.assign(new Error(`too long for this store (${length.text})`), { status: 400 });
  const cfg = await loadConfig();
  const app = (await loadApps(cfg)).find((a) => a.name === rv.app);
  if (rv.store === 'appstore') await (await import('./collectors/asc.mjs')).respondToReview(id, text);
  else if (rv.store === 'play') await (await import('./collectors/play.mjs')).replyToReview(app, id, text);
  else if (rv.store === 'msstore') await (await import('./collectors/msstore.mjs')).replyToReview(cfg, app, id, text, supportEmail(cfg, app));
  exec('UPDATE reviews SET response = ?, responded_at = ?, draft_reply = NULL WHERE id = ?', text, now(), id);
  log('reviews', `replied to ${id}`);
  return { ok: true };
});

route('GET', '/api/tickets', async ({ q }) => all(`SELECT id, app, kind, subject, from_addr, received, status, severity, category, summary, fixable, app_version, device FROM tickets
  WHERE (? IS NULL OR app = ?) AND (? IS NULL AND status NOT IN ('spam','notice') OR status = ?) ORDER BY CASE WHEN status IN ('new','triaged','in_progress') THEN 0 ELSE 1 END, received DESC LIMIT 300`,
q.app ?? null, q.app ?? null, q.status ?? null, q.status ?? null));
route('GET', '/api/tickets/:id', async ({ params }) => {
  const t = get('SELECT * FROM tickets WHERE id = ?', params.id);
  if (!t) throw Object.assign(new Error('no such ticket'), { status: 404 });
  const cfgNow = await loadConfig();
  return {
    ...t,
    jobs: all('SELECT id, kind, status, risk, summary, commit_sha, error, updated FROM jobs WHERE ticket_id = ? ORDER BY id DESC', params.id),
    stage: await jobs.ticketStage(cfgNow, t).catch(() => null),
    redrafting: Boolean(get(`SELECT 1 FROM jobs WHERE ticket_id = ? AND kind = 'redraft' AND status IN ('queued','running')`, params.id)),
    handoff: await jobs.handoffFor(cfgNow, t).catch(() => null),
  };
});
// Rewrite the drafted reply with an instruction ("say it's fixed in the next update", "shorter").
route('POST', '/api/tickets/:id/redraft', async ({ params, body }) => {
  const t = get('SELECT id, app FROM tickets WHERE id = ?', params.id);
  if (!t) throw Object.assign(new Error('no such ticket'), { status: 404 });
  const instruction = String(body.instruction || '').trim().slice(0, 2000);
  if (!instruction) throw Object.assign(new Error('say how to change the reply'), { status: 400 });
  return { job: jobs.enqueue('redraft', { app: t.app, ticketId: t.id, title: `Revise reply for #${t.id}`, prompt: JSON.stringify({ instruction }) }) };
});
route('POST', '/api/tickets/:id/fix', async ({ params }) => {
  const t = get('SELECT * FROM tickets WHERE id = ?', params.id);
  exec(`UPDATE tickets SET status = 'in_progress', updated = ? WHERE id = ?`, now(), t.id);
  return { job: jobs.enqueue('fix', { app: t.app, ticketId: t.id, title: `${t.app}: ${t.summary || t.subject}`.slice(0, 120) }) };
});
route('POST', '/api/tickets/:id/triage', async ({ params }) => {
  const t = get('SELECT * FROM tickets WHERE id = ?', params.id);
  return { job: jobs.enqueue('triage', { app: t.app, ticketId: t.id, title: `Triage: ${t.subject}` }) };
});
route('POST', '/api/tickets/:id/status', async ({ params, body }) => {
  exec('UPDATE tickets SET status = ?, updated = ? WHERE id = ?', String(body.status), now(), params.id); return { ok: true };
});
route('POST', '/api/tickets/:id/plan', async ({ params }) => {
  const t = get('SELECT * FROM tickets WHERE id = ?', params.id);
  const r = exec(`INSERT INTO plans (app, title, notes, status, source, created, updated) VALUES (?, ?, ?, 'idea', ?, ?, ?)`,
    t.app, (t.summary || t.subject).slice(0, 140), `${t.plan || ''}\n\nFrom support ticket #${t.id}`.trim(), `ticket:${t.id}`, now(), now());
  return { plan: Number(r.lastInsertRowid) };
});

// ---- crashes (Play vitals + App Store Connect diagnostics / TestFlight) --------------------------
route('GET', '/api/crashes', async ({ q }) => {
  const cfg = await loadConfig();
  const crashes = await import('./crashes.mjs');
  const arch = archivedApps();
  const rows = crashes.listCrashes({ app: q.app || null, status: q.status || null, kind: q.kind || null, store: q.store || null }).filter((r) => q.app || !arch.has(r.app));
  return {
    rows, kinds: crashes.KINDS,
    apps: all('SELECT DISTINCT app FROM crashes ORDER BY app').map((r) => r.app),
    asc: JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'crashes' AND app = '_meta' AND key = 'asc'`)?.json || 'null'),
    organizer: JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'crashes' AND app = '_meta' AND key = 'organizer'`)?.json || 'null'),
    organizerRun: get(`SELECT status, last_ok, last_error, detail FROM runs WHERE source = 'asc-organizer'`) || null,
    sweep: (await import('./sweep-schedule.mjs')).status(),
    run: get(`SELECT status, last_ok, last_error, detail FROM runs WHERE source = 'crashes'`) || null,
    autoFix: { on: cfg.jobs.autoFixCrashes === true, perDay: cfg.jobs.autoFixCrashesPerDay ?? 3, today: crashes.autoFixedToday(), minConfidence: cfg.jobs.autoFixCrashesMinConfidence ?? 0.75 },
  };
});
route('GET', '/api/crashes/:id', async ({ params }) => {
  const crashes = await import('./crashes.mjs');
  const c = crashes.getCrash(decodeURIComponent(params.id));
  if (!c) throw Object.assign(new Error('no such crash'), { status: 404 });
  return {
    ...c, kindLabel: crashes.KINDS[c.kind] || c.kind, awaiting_release: crashes.awaitingRelease(c),
    jobs: all(`SELECT id, kind, status, risk, summary, commit_sha, error, updated FROM jobs WHERE crash_id = ? ORDER BY id DESC`, c.id),
    handoff: await jobs.crashHandoff(await loadConfig(), c).catch(() => null),
  };
});
route('POST', '/api/crashes/:id/fix', async ({ params }) => {
  const c = (await import('./crashes.mjs')).getCrash(decodeURIComponent(params.id));
  if (!c) throw Object.assign(new Error('no such crash'), { status: 404 });
  return { job: jobs.enqueueCrashFix(c) };
});
route('POST', '/api/crashes/:id/triage', async ({ params }) => {
  const c = (await import('./crashes.mjs')).getCrash(decodeURIComponent(params.id));
  if (!c) throw Object.assign(new Error('no such crash'), { status: 404 });
  return { job: jobs.enqueue('crash-triage', { app: c.app, crashId: c.id, title: `Triage crash: ${c.title}`.slice(0, 120) }) };
});
// ignored · new (reopen) · fixing (someone else is on it) · fixed (optionally with the commit)
route('POST', '/api/crashes/:id/status', async ({ params, body }) => {
  const crashes = await import('./crashes.mjs');
  const status = String(body.status || '');
  if (!['ignored', 'new', 'fixing', 'fixed'].includes(status)) throw Object.assign(new Error('status is ignored, new, fixing or fixed'), { status: 400 });
  const commit = body.commit ? String(body.commit).trim().slice(0, 40) : null;
  if (commit && !/^[0-9a-f]{6,40}$/i.test(commit)) throw Object.assign(new Error('commit is a git sha'), { status: 400 });
  const c = crashes.setStatus(decodeURIComponent(params.id), status, { commit, note: body.note ? String(body.note).slice(0, 300) : status === 'ignored' ? 'ignored from the dashboard' : null });
  return { ok: true, status: c.status };
});

route('GET', '/api/jobs', async () => all(`SELECT id, kind, app, title, status, risk, diffstat, commit_sha, error, created, updated, ticket_id, insight_id FROM jobs ORDER BY id DESC LIMIT 200`));
route('GET', '/api/jobs/:id', async ({ params }) => {
  const j = get('SELECT * FROM jobs WHERE id = ?', params.id);
  // A drafted fix is shown with the whole prompt it will send, to read before Start.
  return j?.kind === 'fix' && j.context ? { ...j, full_prompt: jobs.fixPrompt(await loadConfig(), j) } : j;
});
route('POST', '/api/jobs/:id/start', async ({ params }) => { jobs.start(Number(params.id)); return { ok: true }; });
route('POST', '/api/jobs/:id/approve', async ({ params }) => { await jobs.ship(Number(params.id)); return { ok: true }; });
route('POST', '/api/jobs/:id/reject', async ({ params }) => { await jobs.reject(Number(params.id)); return { ok: true }; });
route('POST', '/api/jobs/:id/retry', async ({ params, fromPeer }) => ({ job: jobs.retry(Number(params.id), { fromPeer }) }));
// owner: typed into this node's dashboard. A request forwarded by a mesh peer waits for Start instead.
route('POST', '/api/fix', async ({ body, fromPeer }) => {
  if (!body.app || !body.prompt) throw Object.assign(new Error('app and prompt required'), { status: 400 });
  return { job: jobs.enqueue('fix', { app: body.app, title: `${body.app}: ${String(body.prompt).slice(0, 90)}`, prompt: String(body.prompt), owner: !fromPeer }) };
});

// ---- releases: plan (read-only) → you confirm → release ------------------------------
route('POST', '/api/app/:name/release-plan', async ({ params }) => {
  const name = decodeURIComponent(params.name);
  const busy = get(`SELECT id FROM jobs WHERE app = ? AND kind = 'release' AND status IN ('queued','running')`, name);
  if (busy) throw Object.assign(new Error(`a release of ${name} is already running (job #${busy.id})`), { status: 409 });
  return { job: jobs.enqueue('release-plan', { app: name, title: `Plan ${name} release` }) };
});
route('POST', '/api/app/:name/release', async ({ params, body }) => {
  const name = decodeURIComponent(params.name);
  const planJob = get(`SELECT * FROM jobs WHERE id = ? AND kind = 'release-plan' AND status = 'done' AND app = ?`, Number(body.planJob), name);
  if (!planJob) throw Object.assign(new Error('plan this release first'), { status: 400 });
  const plan = JSON.parse(planJob.result);
  if (plan.blockers?.length) throw Object.assign(new Error(`blocked: ${plan.blockers[0]}`), { status: 409 });
  if (Date.now() - Date.parse(planJob.updated) > 6 * 3600_000) throw Object.assign(new Error('this plan is over 6 hours old — plan again'), { status: 409 });
  const version = String(body.version || '').trim();
  if (!/^\d+\.\d+(\.\d+)?$/.test(version)) throw Object.assign(new Error('version must look like 1.2.3'), { status: 400 });
  const useBuild = body.useExisting && plan.existingBuild ? plan.existingBuild.build : null;
  const build = useBuild || (plan.pipeline === 'xcodecloud' ? null : Number(body.build));
  if (!useBuild && plan.pipeline !== 'xcodecloud' && !(build > 0)) throw Object.assign(new Error('build number required'), { status: 400 });
  const notes = String(body.notes || '').trim();
  if (notes.length < 10 || notes.length > 4000) throw Object.assign(new Error('release notes must be 10–4000 characters'), { status: 400 });
  const busy = get(`SELECT id FROM jobs WHERE app = ? AND kind = 'release' AND status IN ('queued','running')`, name);
  if (busy) throw Object.assign(new Error(`a release of ${name} is already running (job #${busy.id})`), { status: 409 });
  const prompt = JSON.stringify({ app: name, version, build, useBuild, notes, changelog: String(body.changelog || plan.changelog || ''), appId: plan.appId, branch: plan.branch, platforms: plan.platforms, pipeline: plan.pipeline });
  log('release', `${name} ${version}${build ? ` (${build})` : ''} confirmed from the dashboard`);
  return { job: jobs.enqueue('release', { app: name, title: `Release ${name} ${version}${build ? ` (${build})` : ''}`, prompt }) };
});

// ---- App Review -----------------------------------------------------------------------------
route('GET', '/api/review', async () => (await import('./review.mjs')).reviewOverview());
route('POST', '/api/review/:id/reason', async ({ params, body }) => {
  const text = String(body.text || '').trim();
  if (text.length < 10) throw Object.assign(new Error('paste the full message from App Review'), { status: 400 });
  return { job: await (await import('./review.mjs')).attachReason(decodeURIComponent(params.id), text, 'pasted') };
});
route('POST', '/api/review/:id/resubmit', async ({ params }) => {
  const id = decodeURIComponent(params.id);
  const c = get('SELECT * FROM review_cycles WHERE id = ?', id);
  if (!c || c.outcome !== 'rejected' || c.store !== 'appstore') throw Object.assign(new Error('only a rejected App Store version can be resubmitted here'), { status: 400 });
  const busy = get(`SELECT id FROM jobs WHERE app = ? AND kind IN ('resubmit','release') AND status IN ('queued','running')`, c.app);
  if (busy) throw Object.assign(new Error(`job #${busy.id} for ${c.app} is already running`), { status: 409 });
  log('review', `${c.app} ${c.platform} ${c.version}: resubmit confirmed from the dashboard`);
  return { job: jobs.enqueue('resubmit', { app: c.app, title: `Resubmit ${c.app} ${c.platform} ${c.version}`, prompt: JSON.stringify({ cycle: id }) }) };
});

route('GET', '/api/insights', async ({ q }) => all(`SELECT * FROM insights WHERE status = ? ORDER BY updated DESC LIMIT 200`, q.status || 'open').map((i) => ({ ...i, action: JSON.parse(i.action || '{}') })));
route('POST', '/api/insights/:id/act', async ({ params, body }) => {
  const i = get('SELECT * FROM insights WHERE id = ?', params.id);
  const action = JSON.parse(i.action || '{}');
  if (body.dismiss) { exec(`UPDATE insights SET status = 'dismissed', updated = ? WHERE id = ?`, now(), i.id); return { ok: true }; }
  if (action.type === 'fix') {
    exec(`UPDATE insights SET status = 'queued', updated = ? WHERE id = ?`, now(), i.id);
    return { job: jobs.enqueue('fix', { app: i.app, insightId: i.id, title: `${i.app}: ${i.title}`.slice(0, 120), prompt: action.prompt }) };
  }
  if (action.type === 'plan') {
    exec(`INSERT INTO plans (app, title, notes, status, source, created, updated) VALUES (?, ?, ?, 'idea', ?, ?, ?)`, i.app, action.title || i.title, i.detail, `insight:${i.id}`, now(), now());
    exec(`UPDATE insights SET status = 'done', updated = ? WHERE id = ?`, now(), i.id);
    return { ok: true };
  }
  return { ok: true };
});
route('POST', '/api/digest', async () => ({ job: jobs.enqueue('digest', { title: 'Portfolio digest (on demand)' }) }));
route('POST', '/api/insights/refresh', async () => ({ n: evaluate(await visibleApps()) }));

route('GET', '/api/plans', async () => all('SELECT * FROM plans ORDER BY sort, id'));
// Everything a card can target: apps + non-app projects (website, libraries).
route('GET', '/api/targets', async () => {
  const cfg = await loadConfig();
  return [...(await visibleApps()).map((a) => ({ name: a.name, kind: 'app' })), ...Object.keys(cfg.projects || {}).map((name) => ({ name, kind: 'project' }))];
});
route('POST', '/api/plans', async ({ body }) => {
  const r = exec(`INSERT INTO plans (app, title, notes, status, target_version, source, created, updated) VALUES (?, ?, ?, ?, ?, 'manual', ?, ?)`,
    body.app || null, String(body.title || 'Untitled'), body.notes || '', body.status || 'idea', body.target_version || null, now(), now());
  return { id: Number(r.lastInsertRowid) };
});
route('POST', '/api/plans/:id', async ({ params, body }) => {
  if (body.delete) { exec('DELETE FROM plans WHERE id = ?', params.id); return { ok: true }; }
  const f = ['app', 'title', 'notes', 'status', 'target_version', 'sort'].filter((k) => k in body);
  exec(`UPDATE plans SET ${f.map((k) => `${k} = ?`).join(', ')}, updated = ? WHERE id = ?`, ...f.map((k) => body[k]), now(), params.id);
  return { ok: true };
});
route('POST', '/api/plans/:id/fix', async ({ params }) => {
  const p = get('SELECT * FROM plans WHERE id = ?', params.id);
  if (!p.app) throw Object.assign(new Error('pick which app or project this card is for first'), { status: 400 });
  exec(`UPDATE plans SET status = 'doing', updated = ? WHERE id = ?`, now(), p.id);
  return { job: jobs.enqueue('fix', { app: p.app, title: `${p.app}: ${p.title}`.slice(0, 120), prompt: `Implement this roadmap item for ${p.app}: ${p.title}\n\n${p.notes || ''}` }) };
});

route('GET', '/api/web', async ({ q }) => {
  const r = R(q);
  const cfgNow = await loadConfig();
  const appsNow = await visibleApps();
  const grp = (where, lim = 15) => all(`SELECT dval label, sum(value) value FROM facts WHERE source='web' AND ${where} AND date BETWEEN ? AND ? GROUP BY dval ORDER BY value DESC LIMIT ${lim}`, r.from, r.to);
  return {
    range: r,
    domain: siteDomain(cfgNow),
    site: rawSeries('web', '_site', 'page_views', r.from, r.to), uniques: rawSeries('web', '_site', 'uniques', r.from, r.to),
    countries: grp("app='_site' AND dim='country'", 12),
    pages: all(`SELECT app label, sum(value) value FROM facts WHERE source='web' AND app NOT LIKE '\\_%' ESCAPE '\\' AND metric='page_views' AND dim='' AND date BETWEEN ? AND ? GROUP BY app ORDER BY value DESC`, r.from, r.to)
      .map((p) => ({ ...p, url: siteUrl(cfgNow, appsNow.find((a) => a.name === p.label), p.label) })),
    referrers: grp("metric='page_views' AND dim='referrer'"),
    devices: grp("metric='page_views' AND dim='device' AND app NOT LIKE '\\_%' ESCAPE '\\'"),
    campaigns: {
      appStore: all(`SELECT dval label, sum(value) value FROM facts WHERE source='asc-analytics' AND metric IN ('d_page_view','d_store_downloads') AND dim='campaign' AND dval NOT IN ('', 'Other', '(not set)') AND date BETWEEN ? AND ? GROUP BY dval ORDER BY value DESC LIMIT 20`, r.from, r.to),
      appStoreDownloads: all(`SELECT dval label, sum(value) value FROM facts WHERE source='asc-analytics' AND metric='d_store_downloads' AND dim='campaign' AND dval NOT IN ('', 'Other', '(not set)') AND date BETWEEN ? AND ? GROUP BY dval ORDER BY value DESC LIMIT 20`, r.from, r.to),
      play: all(`SELECT dval label, sum(value) value FROM facts WHERE source='play-traffic' AND metric LIKE '%visitors%' AND dim='campaign' AND dval NOT IN ('', 'Other', '(not set)') AND date BETWEEN ? AND ? GROUP BY dval ORDER BY value DESC LIMIT 20`, r.from, r.to),
      playInstalls: all(`SELECT dval label, sum(value) value FROM facts WHERE source='play-traffic' AND metric LIKE '%acquisitions%' AND dim='campaign' AND dval NOT IN ('', 'Other', '(not set)') AND date BETWEEN ? AND ? GROUP BY dval ORDER BY value DESC LIMIT 20`, r.from, r.to),
    },
    storeWebRef: all(`SELECT date, sum(value) value FROM facts WHERE source='asc-analytics' AND metric='page_view' AND dim='source' AND dval LIKE '%eb%eferrer%' AND date BETWEEN ? AND ? GROUP BY date ORDER BY date`, r.from, r.to),
    ...webPulse(r, appsNow, cfgNow, grp),
  };
});

// The "situational awareness" layer of the Web page: period-over-period, today vs a usual day,
// per-page trends and the biggest movers.
const APP_PAGE = "app NOT LIKE '\\_%' ESCAPE '\\'";
function webPulse(r, appsNow, cfgNow, grp) {
  const sum = (where, a, b) => get(`SELECT coalesce(sum(value),0) v FROM facts WHERE source='web' AND ${where} AND date BETWEEN ? AND ?`, a, b).v;
  const cmp = (where) => { const cur = sum(where, r.from, r.to); const prev = r.noPrev ? null : sum(where, r.prevFrom, r.prevTo); return { cur, prev, pct: prev ? (cur - prev) / prev : null }; };
  const site = all(`SELECT date, value FROM facts WHERE source='web' AND app='_site' AND metric='page_views' AND dim='' ORDER BY date DESC LIMIT 15`);
  // Cloudflare days are UTC and today is partial, so the "usual day" comparison uses yesterday.
  const today = site[0] || null, yesterday = site[1] || null;
  const usual = site.slice(2).map((x) => x.value).sort((a, b) => a - b);
  const median = usual.length ? usual[Math.floor(usual.length / 2)] : null;
  const uniq = get(`SELECT avg(value) v FROM facts WHERE source='web' AND app='_site' AND metric='uniques' AND dim='' AND date BETWEEN ? AND ?`, r.from, r.to).v;
  const perPage = all(`SELECT app, date, sum(value) value FROM facts WHERE source='web' AND ${APP_PAGE} AND metric='page_views' AND dim='' AND date BETWEEN ? AND ? GROUP BY app, date ORDER BY date`, r.from, r.to);
  const prevPage = r.noPrev ? [] : all(`SELECT app, sum(value) v FROM facts WHERE source='web' AND ${APP_PAGE} AND metric='page_views' AND dim='' AND date BETWEEN ? AND ? GROUP BY app`, r.prevFrom, r.prevTo);
  const prevOf = Object.fromEntries(prevPage.map((x) => [x.app, x.v]));
  const byApp = {};
  for (const x of perPage) (byApp[x.app] ||= []).push(x.value);
  const pages = Object.entries(byApp).map(([app, vals]) => {
    const cur = vals.reduce((a, b) => a + b, 0), prev = prevOf[app] ?? null;
    return { app, cur, prev, pct: prev ? (cur - prev) / prev : null, spark: vals, url: siteUrl(cfgNow, appsNow.find((a) => a.name === app), app) };
  }).sort((a, b) => b.cur - a.cur);
  const movers = pages.filter((p) => p.prev != null && p.prev >= 25 && p.cur >= 10 && p.pct != null).sort((a, b) => Math.abs(b.cur - b.prev) - Math.abs(a.cur - a.prev)).slice(0, 4)
    .map(({ app, cur, prev, pct }) => ({ app, cur, prev, pct }));
  return {
    pulse: {
      pageViews: cmp("app='_site' AND metric='page_views' AND dim=''"),
      requests: cmp("app='_site' AND metric='requests' AND dim=''"),
      appViews: cmp(`${APP_PAGE} AND metric='page_views' AND dim=''`),
      avgUniques: uniq,
      today: today ? { date: today.date, value: today.value } : null,
      yesterday: yesterday && median ? { date: yesterday.date, value: yesterday.value, usual: median, ratio: yesterday.value / median } : null,
    },
    pagesDetail: pages,
    movers,
    browsers: grp(`metric='page_views' AND dim='browser' AND ${APP_PAGE} AND dval != 'Unknown'`, 8),
    oses: grp(`metric='page_views' AND dim='os' AND ${APP_PAGE} AND dval != 'Unknown'`, 8),
  };
}
// Per-country totals for the globe. Every layer is {COUNTRY: value}; installs also carry a
// per-store split for the tooltip. Social has no geography (public pages don't expose it).
route('GET', '/api/geo', async ({ q }) => {
  const r = R(q);
  const app = q.app || null;
  const by = (source, metrics, extra = '') => {
    const rows = all(`SELECT upper(dval) c, sum(value) v FROM facts WHERE source = ? AND metric IN (${metrics.map(() => '?').join(',')}) AND dim = 'country'
      AND dval NOT IN ('', 'Other', '(not set)') AND date BETWEEN ? AND ? ${app ? 'AND app = ?' : ''} ${extra} GROUP BY upper(dval)`, source, ...metrics, r.from, r.to, ...(app ? [app] : []));
    return Object.fromEntries(rows.filter((x) => /^[A-Z]{2}$/.test(x.c) && x.v > 0).map((x) => [x.c, x.v]));
  };
  const stores = { 'App Store': by('asc-sales', ['downloads']), 'Google Play': by('play', ['play_daily_user_installs']), 'Microsoft Store': by('msstore', ['downloads']) };
  const installs = {}, split = {};
  for (const [store, m] of Object.entries(stores)) for (const [c, v] of Object.entries(m)) { installs[c] = (installs[c] || 0) + v; (split[c] ||= {})[store] = v; }
  // Ratings are snapshots, not flows: the latest count per app + country, whatever the range.
  const ratingRows = all(`SELECT upper(f.dval) c, f.metric, f.value, f.app FROM facts f JOIN (SELECT app, dval, max(date) d FROM facts WHERE source='appstore' AND metric='rating_count' AND dim='country' GROUP BY app, dval) m
    ON f.app = m.app AND f.dval = m.dval AND f.date = m.d WHERE f.source='appstore' AND f.dim='country' AND f.metric IN ('rating_count','rating_avg') ${app ? 'AND f.app = ?' : ''}`, ...(app ? [app] : []));
  const ratings = {}, ratingAvg = {};
  const acc = {};
  for (const x of ratingRows) (acc[`${x.app}|${x.c}`] ||= { c: x.c })[x.metric] = x.value;
  for (const { c, rating_count: n, rating_avg: avg } of Object.values(acc)) {
    if (!n) continue;
    ratings[c] = (ratings[c] || 0) + n;
    ratingAvg[c] = (ratingAvg[c] || 0) + (avg || 0) * n;
  }
  for (const c of Object.keys(ratingAvg)) ratingAvg[c] /= ratings[c];
  // Per app per country, for "which app leads where" (all apps; the client picks the leaders).
  const perApp = (source, metrics, extra = '') => {
    const out = {};
    for (const x of all(`SELECT app, upper(dval) c, sum(value) v FROM facts WHERE source = ? AND metric IN (${metrics.map(() => '?').join(',')}) AND dim = 'country'
      AND app NOT LIKE '\\_%' ESCAPE '\\' AND date BETWEEN ? AND ? ${extra} GROUP BY app, upper(dval)`, source, ...metrics, r.from, r.to)) {
      if (!/^[A-Z]{2}$/.test(x.c) || !(x.v > 0)) continue;
      (out[x.app] ||= {})[x.c] = x.v;
    }
    return out;
  };
  const installsByApp = {};
  for (const m of [perApp('asc-sales', ['downloads']), perApp('play', ['play_daily_user_installs']), perApp('msstore', ['downloads'])])
    for (const [app, cs] of Object.entries(m)) for (const [c, v] of Object.entries(cs)) (installsByApp[app] ||= {})[c] = ((installsByApp[app] ||= {})[c] || 0) + v;
  const storeViews = by('asc-analytics', ['page_view', 'd_page_view']);
  return {
    range: r,
    apps: (await visibleApps()).map((a) => a.name),
    byApp: app ? null : { installs: installsByApp, visits: perApp('web', ['visits']) },
    layers: [
      { key: 'installs', label: 'Installs', note: 'First-time downloads across App Store, Google Play and Microsoft Store', values: installs, split },
      { key: 'visits', label: 'Site visits', note: 'Cloudflare visits to your app pages', values: by('web', ['visits']) },
      ...(app ? [] : [{ key: 'requests', label: 'Site traffic', note: 'All requests to the whole site, crawlers included', values: by('web', ['requests'], "AND app = '_site'") }]),
      ...(Object.keys(storeViews).length ? [{ key: 'storeViews', label: 'Store page views', note: 'App Store product page views (Apple Analytics Reports)', values: storeViews }] : []),
      { key: 'proceeds', label: 'Proceeds', note: 'App Store proceeds in USD', money: true, values: by('asc-sales', ['proceeds_usd']) },
      { key: 'updates', label: 'Updates', note: 'App Store updates installed — where your existing users are', values: by('asc-sales', ['updates']) },
      { key: 'ratings', label: 'Ratings', note: 'App Store rating count per storefront (latest, not range-bound)', values: ratings, avg: ratingAvg },
    ],
  };
});

// Soren QA: the latest run, anything running now, and recent history per app.
route('GET', '/api/qa', async () => {
  iconCfg = await loadConfig();
  const snap = get("SELECT json, updated FROM snapshots WHERE source = 'soren' AND app = '_qa' AND key = 'status'");
  const icons = Object.fromEntries([...listings()].map(([app, l]) => [app, l.icon || l.artworkUrl100 || null]));
  const cov = get("SELECT json FROM snapshots WHERE source = 'coverage' AND app = '_qa' AND key = 'census'");
  const iconOf = (app) => icons[app] || siteIcon(app);
  const covRows = Object.fromEntries((cov ? JSON.parse(cov.json).rows : []).map((r) => [r.app, { perK: r.perK, cases: r.cases, grade: r.grade }]));
  const status = snap ? JSON.parse(snap.json) : { projects: [] };
  const arch = archivedApps();
  const trend = Object.fromEntries(all(`SELECT app, min(date) d0, max(date) d1 FROM facts WHERE source = 'coverage' AND metric = 'test_cases' GROUP BY app`).map((x) => [x.app, all(`SELECT date, value FROM facts WHERE source = 'coverage' AND metric = 'test_cases' AND app = ? AND dim = '' ORDER BY date`, x.app).map((r) => r.value)]));
  const needs = JSON.parse(get("SELECT json FROM snapshots WHERE source = 'soren' AND app = '_qa' AND key = 'needs'")?.json || 'null');
  const onGithub = JSON.parse(get("SELECT json FROM snapshots WHERE source = 'soren' AND app = '_qa' AND key = 'github'")?.json || 'null')?.apps || {};
  const queued = new Map(all(`SELECT app, status, id FROM jobs WHERE kind = 'qa' AND status IN ('queued','running')`).map((x) => [x.app, x]));
  // The census (test counts, kLOC) is rebuilt every few hours, but the measured line coverage in it is
  // only a copy of the Soren status from that moment: a table that stayed hours behind every new run.
  // Lay the current Soren figures over the census rows on every read.
  const freshCov = new Map(status.projects.filter((p) => p.coverage).map((p) => [p.app, p.coverage]));
  const censusNow = cov ? JSON.parse(cov.json) : null;
  if (censusNow) {
    censusNow.rows = censusNow.rows.map((r) => {
      const m = freshCov.get(r.app);
      if (!m) return r;
      return { ...r, coverage: m, basis: 'measured', grade: r.suites === 0 ? 'none' : m.percent >= 60 ? 'good' : m.percent >= 35 ? 'fair' : 'thin' };
    }).sort((x, y) => (x.coverage?.percent ?? x.perK) - (y.coverage?.percent ?? y.perK));
  }
  return { coverage: censusNow ? { ...censusNow, trend } : null, updated: snap?.updated || null, toolchain: needs?.toolchain || null, toolchainChangedAt: needs?.toolchainChangedAt || null, projects: status.projects.map((p) => ({ ...p, needs: needs?.apps?.[p.app] || null, github: onGithub[p.app] || null, qaJob: queued.get(p.app) || null, archived: arch.has(p.app), icon: iconOf(p.app), cov: covRows[p.app] || null })) };
});
// Run QA for one app now (the dashboard's "Run QA" button). Worker-only; forwarded from other nodes.
route('POST', '/api/app/:name/qa', async ({ params }) => {
  const name = decodeURIComponent(params.name);
  const busy = get(`SELECT id FROM jobs WHERE app = ? AND kind = 'qa' AND status IN ('queued','running')`, name);
  return { job: busy?.id || jobs.enqueue('qa', { app: name, title: `QA ${name} (run by hand)` }) };
});
route('GET', '/api/social', async ({ q }) => {
  const r = R(q);
  return {
    snapshots: snapshots('social', '_social'),
    followers: all(`SELECT source, date, value FROM facts WHERE app='_social' AND metric IN ('subscribers','followers','views_total') AND dim='' AND date BETWEEN ? AND ? ORDER BY date`, r.from, r.to),
  };
});

route('GET', '/api/adhoc', async ({ req }) => {
  const cfg = await loadConfig();
  const adhoc = await import('./adhoc.mjs');
  return { ...(await adhoc.overview(cfg)), base: externalBase(req, cfg) };
});
route('POST', '/api/adhoc/device/:udid', async ({ params, body }) => (await import('./adhoc.mjs')).deviceAction(await loadConfig(), decodeURIComponent(params.udid), body));
route('GET', '/api/adhoc/apps', async () => (await import('./adhoc.mjs')).candidates(await loadConfig()));
route('POST', '/api/adhoc/apps', async ({ body }) => (await import('./adhoc.mjs')).setApp(await loadConfig(), body));
route('POST', '/api/adhoc/build/:app', async ({ params, body }) => ({ jobs: await (await import('./adhoc.mjs')).queueBuilds(await loadConfig(), [decodeURIComponent(params.app)], { reason: 'rebuild', clean: Boolean(body.clean) }) }));

// ---- notifications (Mac + Web Push + ntfy; lib/notify.mjs) -------------------------------------------
route('GET', '/api/push', async () => {
  const n = await import('./notify.mjs');
  const keys = n.vapidKeysNow(); // never waits on the keychain; loaded at boot
  return { publicKey: keys?.publicKey || null, types: n.TYPES, prefs: n.prefs(), devices: n.devices(), recent: n.recent(15), ntfy: n.ntfyInfo(await loadConfig()) };
});
route('POST', '/api/push/ntfy/test', async () => (await import('./notify.mjs')).sendNtfyTest());
// The phone's read-only ntfy login — only on an explicit tap ("Show phone login"), never in /api/push.
route('POST', '/api/push/ntfy/login', async () => (await import('./notify.mjs')).ntfyPhoneLogin(await loadConfig()));
route('POST', '/api/push/subscribe', async ({ body, req }) => (await import('./notify.mjs')).subscribe({ subscription: body.subscription, name: body.name, ua: req.headers['user-agent'] }));
route('POST', '/api/push/remove', async ({ body }) => ({ ok: (await import('./notify.mjs')).removeDevice(String(body.id || '')) }));
route('POST', '/api/push/prefs', async ({ body }) => ({ prefs: (await import('./notify.mjs')).setPrefs(body.prefs || {}) }));
route('POST', '/api/push/test', async ({ body }) => (await import('./notify.mjs')).sendTest({ id: body.id ? String(body.id) : null, empty: Boolean(body.empty), delaySeconds: Number(body.delay) || 0 }));

// ---- users & income ------------------------------------------------------------------------------
route('GET', '/api/users', async ({ q }) => (await import('./userbase.mjs')).userBase(await visibleApps(), R(q)));

route('GET', '/api/income', async ({ q }) => {
  const r = R(q);
  const apps = await visibleApps();
  const { forecast, EVENT_LABELS, lifetimeSwitches, lifetimeProducts } = await import('./subscriptions.mjs');
  const cfgIncome = await loadConfig();
  const meta = JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'asc-subs' AND app = '_meta' AND key = 'latest'`)?.json || 'null');
  const plans = [], events = [];
  for (const a of apps) {
    const snap = get(`SELECT json FROM snapshots WHERE source = 'asc-subs' AND app = ? AND key = 'plans'`, a.name);
    if (!snap) continue;
    for (const p of JSON.parse(snap.json).plans || []) plans.push({ ...p, app: a.name });
    for (const e of all(`SELECT date, metric, dval plan, value n FROM facts WHERE source = 'asc-subs' AND app = ? AND metric LIKE 'subev\\_%' ESCAPE '\\' AND dim = 'plan' AND date >= ?`, a.name, daysAgo(400))) events.push({ app: a.name, plan: e.plan, date: e.date, kind: e.metric.slice(6), n: e.n });
  }
  const f = forecast({ plans, events });
  const sumSeries = (metric) => all(`SELECT date, sum(value) value FROM facts WHERE source = 'asc-subs' AND metric = ? AND dim = '' AND date >= ? AND date <= ? GROUP BY date ORDER BY date`, metric, r.from, r.to);
  const mrrAt = (date) => get(`SELECT date, sum(value) v FROM facts WHERE source = 'asc-subs' AND metric = 'mrr_usd' AND dim = '' AND date <= ? GROUP BY date ORDER BY date DESC LIMIT 1`, date);
  const then = mrrAt(daysAgo(31)), now30 = mrrAt(daysAgo(0));
  const inRange = (metric) => get(`SELECT coalesce(sum(value), 0) v FROM facts WHERE source = 'asc-subs' AND metric = ? AND dim = '' AND date >= ? AND date <= ?`, metric, r.from, r.to).v;
  const eventTotals = Object.fromEntries(Object.keys(EVENT_LABELS).map((k) => [k, inRange(`subev_${k}`)]));
  // Cancellations that were really a switch to a lifetime purchase (same app, country, ±3 days).
  const switches = { switched: 0, churned: 0, byApp: {}, matches: [], windowDays: cfgIncome.subscriptions?.switchWindowDays ?? 3, products: {} };
  for (const a of apps) {
    const catalog = JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'asc' AND app = ? AND key = 'iaps'`, a.name)?.json || '{"products":[]}').products || [];
    const lifetime = lifetimeProducts(catalog, cfgIncome.subscriptions?.lifetimeProducts?.[a.name] || []);
    if (!lifetime.size) continue;
    const cancels = all(`SELECT date, metric, dval, value n FROM facts WHERE source = 'asc-subs' AND app = ? AND metric IN ('subev_cancel_paid', 'subev_cancel_trial') AND dim = 'plan_country' AND date >= ? AND date <= ?`, a.name, r.from, r.to)
      .map((x) => { const i = x.dval.lastIndexOf('|'); return { date: x.date, plan: x.dval.slice(0, i), country: x.dval.slice(i + 1), kind: x.metric.slice(6), n: x.n }; });
    const purchases = all(`SELECT date, dval, value n FROM facts WHERE source = 'asc-sales' AND app = ? AND metric = 'iap_units' AND dim = 'product_country' AND date >= ? AND date <= ?`, a.name, daysAgo(Math.round((Date.now() - Date.parse(r.from)) / 864e5) + switches.windowDays), daysAgo(0))
      .map((x) => { const i = x.dval.lastIndexOf('|'); return { date: x.date, product: x.dval.slice(0, i), country: x.dval.slice(i + 1), n: x.n }; }).filter((x) => lifetime.has(x.product));
    const s = lifetimeSwitches({ cancels, purchases, windowDays: switches.windowDays });
    const units = all(`SELECT dval product, sum(value) n FROM facts WHERE source = 'asc-sales' AND app = ? AND metric = 'iap_units' AND dim = 'product' AND date >= ? AND date <= ? GROUP BY dval`, a.name, r.from, r.to).filter((x) => lifetime.has(x.product));
    const proceeds = all(`SELECT dval product, sum(value) v FROM facts WHERE source = 'asc-sales' AND app = ? AND metric = 'proceeds_usd' AND dim = 'product' AND date >= ? AND date <= ? GROUP BY dval`, a.name, r.from, r.to).filter((x) => lifetime.has(x.product));
    switches.switched += s.switched; switches.churned += s.churned;
    switches.byApp[a.name] = { ...s, matches: undefined, lifetimeUnits: units.reduce((t, x) => t + x.n, 0), lifetimeProceeds: proceeds.reduce((t, x) => t + x.v, 0), products: [...lifetime] };
    switches.matches.push(...s.matches.map((m) => ({ ...m, app: a.name })));
    switches.products[a.name] = [...lifetime];
  }
  switches.matches = switches.matches.sort((x, y) => (x.date < y.date ? 1 : -1)).slice(0, 30);
  const perApp = [...new Set(plans.map((p) => p.app))].map((app) => ({
    app, mrr: plans.filter((p) => p.app === app).reduce((t, p) => t + (p.mrr || 0), 0),
    paid: plans.filter((p) => p.app === app).reduce((t, p) => t + (p.paid || 0), 0), trial: plans.filter((p) => p.app === app).reduce((t, p) => t + (p.trial || 0), 0),
    retry: plans.filter((p) => p.app === app).reduce((t, p) => t + (p.retry || 0), 0),
    next30: f.next30ByApp[app] || 0, expected12: f.byApp[app] || 0,
    plans: f.plans.filter((p) => p.app === app),
    proceeds: total(app, 'proceeds', r.from, r.to),
  })).sort((a, b) => b.mrr - a.mrr);
  return {
    range: r, asOf: meta?.date || null, forecast: f, perApp, eventLabels: EVENT_LABELS, events: eventTotals, switches,
    series: { mrr: sumSeries('mrr_usd'), paid: sumSeries('subs_paid'), trial: sumSeries('subs_trial') },
    mrrDelta: then?.v ? { then: then.v, thenDate: then.date, now: now30?.v ?? f.mrr, pct: ((now30?.v ?? f.mrr) - then.v) / then.v } : null,
    context: { proceeds: rangeDelta(null, 'proceeds', r), iap: total(null, 'iap', r.from, r.to) },
    playApps: apps.filter((a) => a.play?.packageName).map((a) => a.name),
    run: get(`SELECT status, last_ok, last_error, detail FROM runs WHERE source = 'asc-subs'`) || null,
  };
});

// ---- security ------------------------------------------------------------------------------------
// Findings that aren't fixed yet: behind the same sign-in as everything else, and never in a report or an AI prompt.
const securityBoard = async () => { const L = listings(); return (await import('./posture.mjs')).current((await visibleApps()).map((a) => ({ name: a.name, icon: L.get(a.name)?.icon || siteIcon(a.name), archived: a.archived }))); };
route('GET', '/api/security', async () => {
  const { CHECKS, STATES, STAGE_NAMES } = await import('./posture.mjs'), collector = COLLECTORS.find((c) => c.meta.name === 'security'), cfg = await loadConfig();
  return { ...(await securityBoard()), checkNames: CHECKS, states: STATES, stageNames: STAGE_NAMES, configured: Boolean(cfg.security?.audit), missing: await collector.needs(), run: get("SELECT status, last_ok, last_error, detail FROM runs WHERE source = 'security'") || null };
});

// ---- the sales loop --------------------------------------------------------------------------------
route('GET', '/api/growth', async () => {
  const g = await import('./growth.mjs'), cfg = await loadConfig(), apps = await visibleApps();
  return { enabled: cfg.growth.enabled === true, hold: cfg.growth.hold || null, steps: Object.fromEntries(Object.entries(g.STEPS).map(([k, v]) => [k, v.label])), baseline: g.baseline(apps), rank: g.rank(apps), tests: g.tests().map((t) => ({ ...t, blocked: t.state === 'proposed' ? g.blocked(t, { cfg }) : null })), work: g.work(cfg) };
});
// Not a mesh route: only you, on the Mac that runs the loop, can say you have seen something.
route('POST', '/api/growth/:id/seen', async ({ params }) => (await import('./growth.mjs')).seen(decodeURIComponent(params.id)));
route('POST', '/api/growth/:id/drop', async ({ params }) => (await import('./growth.mjs')).drop(decodeURIComponent(params.id), 'dropped on the dashboard'));

// ---- Organizer sweep (Xcode's crash cache) ---------------------------------------------------------
route('GET', '/api/organizer-sweep', async () => (await import('./sweep-schedule.mjs')).status());
route('POST', '/api/organizer-sweep', async ({ body }) => {
  const s = await import('./sweep-schedule.mjs');
  if (!s.canSweep()) throw Object.assign(new Error('Organizer sweeps run on the Mac that has Xcode'), { status: 400 });
  if (s.isRunning()) return { started: false, running: true };
  const cfg = await loadConfig();
  const apps = await loadApps(cfg);
  const only = Array.isArray(body.only) && body.only.length ? body.only.map((o) => ({ bundleId: String(o.bundleId || ''), platform: String(o.platform || 'ios') })) : null;
  s.runSweep(cfg, apps, { only, force: body.force !== false, reason: 'requested from the dashboard' }).catch((e) => log('organizer-sweep', e.message));
  return { started: true };
});

route('GET', '/api/health', async () => {
  const cfg = await loadConfig();
  const apps = await loadApps(cfg);
  const runs = new Map(all('SELECT * FROM runs').map((r) => [r.source, r]));
  return {
    collectors: await Promise.all(COLLECTORS.map(async (c) => ({ name: c.meta.name, label: c.meta.label, everyMinutes: c.meta.everyMinutes, missing: await c.needs({ cfg, apps }), ...runs.get(c.meta.name) }))),
    autoShip: cfg.jobs.autoShipLowRisk === true, execution: cfg.jobs.execution ?? 'none', version: `${(await import('./mesh.mjs')).VERSION}+${BOOT}`,
    mesh: cfg.mesh?.peers?.length ? { self: await (await import('./mesh.mjs')).status(cfg), peers: (await import('./mesh.mjs')).meshView(cfg) } : null,
  };
});
route('POST', '/api/collect/:name', async ({ params }) => { runCollector(params.name); return { started: true }; });

// ---- plumbing -----------------------------------------------------------------
async function readBody(req) {
  let s = '';
  for await (const ch of req) { s += ch; if (s.length > 1_000_000) throw Object.assign(new Error('body too large'), { status: 413 }); }
  try { return (s ? JSON.parse(s) : {}) ?? {}; } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}

// The https origin a device used to reach this node (manifest + enrollment URLs must match it).
function externalBase(req, cfg) {
  if (cfg.publicUrl) { try { return new URL(cfg.publicUrl).origin; } catch { /* fall through */ } }
  const host = requestHost(req, cfg);
  return `${['localhost', '127.0.0.1', '[::1]'].includes(host) ? 'http' : 'https'}://${host}`;
}
export async function serve() {
  const cfg = await loadConfig();
  for (const w of startupWarnings(cfg)) log('security', w);
  const siteOrigin = siteDomain(cfg) ? ` https://${siteDomain(cfg)}` : ''; // app icons from your site
  let printing = false; // one headless Chrome report at a time
  const server = http.createServer(async (req, res) => {
    // Error text can name paths and internals: only a visitor who is let in gets to read it.
    let trusted = false;
    const send = (code, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
        'content-security-policy': `default-src 'self'; img-src 'self' https://*.mzstatic.com${siteOrigin} data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'` });
      res.end(Buffer.isBuffer(body) || typeof body === 'string' && !type.startsWith('application/json') ? body : JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://x');
      const mesh = await import('./mesh.mjs');
      // A peer Hopps authenticates with the mesh token instead of the browser checks.
      const fromPeer = req.headers.authorization ? await mesh.meshTokenOk(req.headers.authorization) : false;
      // The token opens only what a peer needs: replication, and the actions a node forwards.
      if (fromPeer && !mesh.peerRouteAllowed(req.method, url.pathname)) return send(403, { error: 'the mesh token is not accepted for this route' });
      trusted = fromPeer;
      if (url.pathname.startsWith('/api/mesh/') && !fromPeer) return send(401, { error: 'mesh token required' });
      if (!fromPeer) {
        const cfgNow = await loadConfig();
        if (String(cfgNow.publicUrl || '').startsWith('https://') && requestHost(req, cfgNow) === publicHost(cfgNow)) res.setHeader('strict-transport-security', 'max-age=31536000');
        const bad = guard(req, cfgNow, url.pathname);
        if (bad) return send(403, { error: bad });
        // Who is this? Tailscale identity (via `tailscale serve`) or a direct local request is
        // enough, as before. Anything else — e.g. through a reverse proxy — needs a session.
        const auth = await import('./auth.mjs');
        const identified = isIdentified(req, cfgNow, auth.sessionValid(req)) || ticketed(req, url, HOME_DIR);
        trusted = identified;
        const PUBLIC = new Set(['/login', '/login.js', '/icon.svg', '/icon.png', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest', '/sw.js', '/api/login']);
        if (url.pathname === '/login') return send(200, auth.LOGIN_PAGE, TYPES['.html']);
        if (url.pathname === '/login.js') return send(200, auth.LOGIN_JS, TYPES['.js']);
        if (url.pathname === '/api/login' && req.method === 'POST') {
          if (!(await auth.hasPassword())) return send(403, { error: 'no dashboard password set — run `hopps password` on this node' });
          const cookie = await auth.login(req, cfgNow, (await readBody(req)).password);
          res.setHeader('set-cookie', cookie);
          return send(200, { ok: true });
        }
        if (url.pathname === '/api/logout' && req.method === 'POST') { res.setHeader('set-cookie', auth.logout(req)); return send(200, { ok: true }); }
        if (!identified && !PUBLIC.has(url.pathname)) {
          if (url.pathname.startsWith('/api/')) return send(401, { error: 'sign in required' });
          res.writeHead(302, { location: '/login', 'cache-control': 'no-store' });
          return res.end();
        }
      }
      if (url.pathname === '/api/mesh/status') return send(200, await mesh.status(await loadConfig()));
      // The shared Web Push key, for a peer that doesn't have it yet (mesh token only).
      if (url.pathname === '/api/mesh/vapid') return send(200, (await (await import('./notify.mjs')).vapidKeys({ localOnly: true })) || {});
      if (url.pathname === '/api/mesh/pull') return send(200, mesh.exportRows(url.searchParams.get('table'), url.searchParams.get('since'), url.searchParams.get('limit')));
      // Job work lives on a worker node (the Mac): forward it there from any other node.
      if (!fromPeer && !mesh.capabilities().worker && mesh.WORKER_ROUTES.some((re) => re.test(url.pathname))) {
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        return send(200, await mesh.forward(await loadConfig(), req.method, url.pathname + url.search, body));
      }
      // Ad-hoc installs (lib/adhoc.mjs): enrollment profile + callback, manifest, .ipa, mesh mirror.
      if (url.pathname.startsWith('/adhoc/') || url.pathname.startsWith('/api/mesh/adhoc/')) {
        const adhoc = await import('./adhoc.mjs');
        const cfgNow = await loadConfig();
        const base = externalBase(req, cfgNow);
        const m = url.pathname.match(/^\/(?:api\/mesh\/)?adhoc\/([^/]+)\/([^/]+)$/);
        if (url.pathname.startsWith('/api/mesh/') && m) {
          const p = adhoc.ipaPath(decodeURIComponent(m[1]), m[2]);
          return p ? adhoc.streamFile(res, p, 'application/octet-stream') : send(404, { error: 'no such build here' });
        }
        if (url.pathname === '/adhoc/enroll.mobileconfig' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/x-apple-aspen-config', 'content-disposition': 'attachment; filename="Hopps-register.mobileconfig"', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          return res.end(adhoc.enrollProfile(base));
        }
        if (req.method === 'POST' && ENROLL_POST.test(url.pathname)) {
          const chunks = []; let n = 0;
          for await (const c of req) { n += c.length; if (n > 256_000) return send(413, { error: 'too large' }); chunks.push(c); }
          const d = adhoc.acceptEnrollment(url.pathname.split('/').pop(), Buffer.concat(chunks));
          res.writeHead(301, { location: `${base}/#/adhoc?enrolled=${encodeURIComponent(d.udid)}`, 'cache-control': 'no-store' });
          return res.end();
        }
        if (m && req.method === 'GET' && m[2] === 'manifest.plist') return send(200, adhoc.manifest(cfgNow, decodeURIComponent(m[1]), base), 'text/xml; charset=utf-8');
        if (m && (req.method === 'GET' || req.method === 'HEAD') && m[2].endsWith('.ipa')) {
          const p = adhoc.ipaPath(decodeURIComponent(m[1]), m[2]);
          if (!p) return send(404, { error: 'that build isn\'t on this node (yet)' });
          return adhoc.streamFile(res, p, 'application/octet-stream', req.method === 'HEAD');
        }
        return send(404, { error: 'not found' });
      }
      if (url.pathname === '/report') {
        const { reportHtml } = await import('./report.mjs');
        return send(200, await reportHtml(url.searchParams.get('range') || 'lm', { from: url.searchParams.get('from'), to: url.searchParams.get('to') }), TYPES['.html']);
      }
      if (url.pathname === '/api/report.pdf') {
        const { writeReport } = await import('./report.mjs');
        const { resolveRange } = await import('./ranges.mjs');
        const r = resolveRange(url.searchParams.get('range') || '30d');
        if (printing) return send(429, { error: 'a report is already being printed — try again in a moment' });
        printing = true;
        let file;
        try { file = await writeReport(await loadConfig(), r.key); } finally { printing = false; }
        const pdf = await readFile(file);
        (await import('node:fs/promises')).rm(file, { force: true }).catch(() => {});
        res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="Hopps ${r.label.replace(/[^\w -]/g, '')} (${r.from} to ${r.to}).pdf"`, 'cache-control': 'no-store' });
        return res.end(pdf);
      }
      if (url.pathname.startsWith('/api/')) {
        for (const r of routes) {
          const m = r.method === req.method && r.re.exec(url.pathname);
          if (!m) continue;
          const body = req.method === 'POST' ? await readBody(req) : {};
          const params = { ...(m.groups || {}) };
          // Forwarded requests name rows by mesh-wide id (m:<msgid>, u:<uid>, k:<key>).
          const tbl = url.pathname.match(/^\/api\/(tickets|plans|insights)\//)?.[1];
          if (tbl && params.id && !/^\d+$/.test(params.id)) {
            const local = mesh.localId(tbl, params.id);
            if (local == null) return send(404, { error: `no such ${tbl.slice(0, -1)} on this node yet (it may still be syncing)` });
            params.id = String(local);
          }
          const call = () => r.fn({ params, q: Object.fromEntries(url.searchParams), body, req, fromPeer });
          if (req.method !== 'GET') swrCache.clear(); // a write must show on the next read
          // The dashboard's read endpoints run synchronous SQLite over a 250 MB database. On a loaded
          // machine each took seconds, and a page load fires a dozen of them, so the site went
          // unresponsive (and a request burst blocked the event loop for minutes). Serve the last answer
          // at once and refresh it in the background instead: one refresh per endpoint per interval,
          // not one per request.
          if (req.method === 'GET' && SWR_PATHS.test(url.pathname)) {
            const key = url.pathname + url.search;
            const now = Date.now();
            const hit = swrCache.get(key);
            if (hit) {
              hit.used = now;
              if (now - hit.at > SWR_TTL_MS && !hit.refreshing) {
                hit.refreshing = true;
                setImmediate(async () => {
                  try { hit.body = await call(); hit.at = Date.now(); } catch { /* keep serving the old answer */ } finally { hit.refreshing = false; }
                });
              }
              return send(200, hit.body);
            }
            const body = await call();
            swrCache.set(key, { body, at: Date.now(), used: now, refreshing: false });
            for (const [k, v] of swrCache) if (now - v.used > SWR_KEEP_MS) swrCache.delete(k);
            return send(200, body);
          }
          return send(200, await call());
        }
        return send(404, { error: 'not found' });
      }
      const rel = normalize(url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      if (rel.startsWith('..')) return send(400, { error: 'bad path' });
      const data = await readFile(join(WEB, rel)).catch(() => null);
      if (!data) return send(200, await readFile(join(WEB, 'index.html')), TYPES['.html']); // SPA fallback
      // The globe's outlines never change between versions: let the browser keep them.
      if (rel === 'world.json') { res.writeHead(200, { 'content-type': TYPES['.json'], 'cache-control': 'public, max-age=604800', 'x-content-type-options': 'nosniff' }); return res.end(data); }
      return send(200, data, TYPES[extname(rel)] || 'application/octet-stream');
    } catch (e) {
      log('http', `${req.method} ${String(req.url).replace(/([?&]ticket=)[^&]*/g, '$1…')} → ${e.message}`);
      const code = e.status || 500;
      return send(code, { error: trusted || code < 500 ? e.message : 'internal error' });
    }
  });
  await new Promise((r) => server.listen(cfg.port, cfg.host, r));
  log('http', `dashboard on http://${cfg.host}:${cfg.port}`);
  // Warm the read-endpoint cache with the dashboard's default view (30 days) so the first visit after a
  // restart is not the one that pays for the cold database. One request at a time, from the loopback.
  setTimeout(async () => {
    for (const path of ['/api/qa', '/api/apps?range=30d', '/api/overview?range=30d', '/api/geo?range=30d']) {
      try {
        const headers = { 'x-hopps-local': localTicket(HOME_DIR, `warm:${path.split('?')[0]}`) };
        await fetch(`http://127.0.0.1:${cfg.port}${path}`, { headers, signal: AbortSignal.timeout(180_000) }).then((r) => r.arrayBuffer());
      } catch { /* best effort */ }
    }
  }, 4000).unref();
  // The Web Push key, read once in the background (never on a request path).
  import('./notify.mjs').then((m) => m.warmVapid()).catch(() => {});
  return server;
}
