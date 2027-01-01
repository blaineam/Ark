// App Store Connect (authenticated, reusing Rocket's ASC API key).
//   • versions per platform (what's live / in review / in prep)
//   • customer reviews + your responses
//   • Sales & Trends daily SUMMARY: downloads/updates/redownloads/IAP/proceeds
//     by device (iPhone/iPad/Desktop/TV/Watch), country and version
//   • Analytics Reports API (ONGOING request per app): impressions, product-page
//     views, downloads, sessions, active devices, installs/deletions, crashes —
//     by device, OS version, territory, source type; plus the share of downloaders
//     who opt in to analytics, purchases/paying users, subscription states + events,
//     and the all-crashes count (App Crashes Expanded)
//   • Subscription snapshots and events (Sales & Trends) live in collectors/subs.mjs
// Everything here is what Apple reports to you; no SDK in any app.
import { gunzipSync } from 'node:zlib';
import { makeToken, asc } from '../../../rocket/lib/asc.mjs';
import { loadRocket, rocketKeyPath } from '../config.mjs';
import { putFacts, rollup, putSnapshot, snapshots, exec, get, kvGet, kvSet, daysAgo, now } from '../db.mjs';
import { upsertReview } from '../review-store.mjs';
import { fetchRetry, getJSON, parseDelimited, slug, sleep } from '../http.mjs';

export const meta = { name: 'asc', label: 'App Store Connect', everyMinutes: 180 };

export async function needs() {
  const rc = await loadRocket();
  if (!rc.ascKeyId || !rc.ascIssuerId || !rocketKeyPath(rc)) return 'ASC API key not configured in Rocket (run `rocket setup`)';
  return null;
}

let tokenCache = { t: null, at: 0 };
export async function ascToken() {
  if (tokenCache.t && Date.now() - tokenCache.at < 15 * 60_000) return tokenCache.t;
  const rc = await loadRocket();
  tokenCache = { t: await makeToken({ keyPath: rocketKeyPath(rc), keyId: rc.ascKeyId, issuerId: rc.ascIssuerId }), at: Date.now() };
  return tokenCache.t;
}
export const api = async () => asc(await ascToken());

export async function appId(a, A) {
  const k = `asc-app:${a.bundleId}`;
  let id = kvGet(k);
  if (id) return id === 'none' ? null : id;
  const r = await A.get(`/v1/apps?filter[bundleId]=${encodeURIComponent(a.bundleId)}&fields[apps]=name,bundleId`);
  id = r.data?.[0]?.id || 'none';
  kvSet(k, id);
  return id === 'none' ? null : id;
}

// ---- versions -------------------------------------------------------------
export async function versions(a, id, A) {
  const byPlatform = {};
  for (const platform of ['IOS', 'MAC_OS', 'TV_OS', 'VISION_OS']) {
    // `built` = when the attached build was uploaded. A version record can be created days before the
    // build that ships in it, so "is this fix in a release?" must compare against the build, not the record.
    const r = await A.get(`/v1/apps/${id}/appStoreVersions?filter[platform]=${platform}&limit=3&fields[appStoreVersions]=versionString,appStoreState,platform,createdDate,build&include=build&fields[builds]=uploadedDate,version`).catch(() => ({ data: [] }));
    const builds = new Map((r.included || []).filter((x) => x.type === 'builds').map((b) => [b.id, b.attributes]));
    const list = (r.data || []).map((v) => {
      const b = builds.get(v.relationships?.build?.data?.id);
      return { id: v.id, version: v.attributes.versionString, state: v.attributes.appStoreState, created: v.attributes.createdDate, built: b?.uploadedDate || null, buildNumber: b?.version || null };
    });
    if (list.length) byPlatform[platform] = list;
  }
  putSnapshot('asc', a.name, 'versions', { appId: id, platforms: byPlatform });
}

// ---- in-app purchase catalog ---------------------------------------------------------------
// Which products are one-time (non-consumable): the "lifetime" purchases a subscriber may switch to.
async function iaps(a, id, A) {
  const r = await A.get(`/v1/apps/${id}/inAppPurchasesV2?fields[inAppPurchases]=name,productId,inAppPurchaseType,state&limit=200`).catch(() => null);
  if (!r?.data) return;
  putSnapshot('asc', a.name, 'iaps', { products: r.data.map((x) => ({ id: x.id, name: x.attributes?.name, productId: x.attributes?.productId, type: x.attributes?.inAppPurchaseType, state: x.attributes?.state })) });
}

// ---- reviews --------------------------------------------------------------
async function reviews(a, id, A) {
  let path = `/v1/apps/${id}/customerReviews?sort=-createdDate&limit=200&include=response&fields[customerReviewResponses]=responseBody,lastModifiedDate,state`;
  let added = 0, edited = 0, pages = 0;
  while (path && pages < 10) {
    const r = await A.get(path);
    const resp = new Map((r.included || []).filter((x) => x.type === 'customerReviewResponses').map((x) => [x.id, x.attributes]));
    let known = 0;
    for (const rv of r.data || []) {
      const rid = `asc:${rv.id}`;
      const ra = resp.get(rv.relationships?.response?.data?.id);
      const x = rv.attributes;
      const res = upsertReview({ id: rid, store: 'appstore', app: a.name, rating: x.rating, title: x.title, body: x.body, author: x.reviewerNickname,
        territory: x.territory, created: x.createdDate, response: ra?.responseBody ?? null, responded_at: ra?.lastModifiedDate ?? null });
      if (res === 'added') added++; else known++;
      if (res === 'edited') edited++;
    }
    pages++;
    if (known >= 20) break; // caught up with what we have (the newest 200 are re-read every run, so edits to them are picked up)
    path = r.links?.next ? r.links.next.replace('https://api.appstoreconnect.apple.com', '') : null;
  }
  return added;
}

// ---- Sales & Trends ---------------------------------------------------------
// Auto-renewable subscriptions (IAY rows, or any row Apple marks with a Subscription event) are `sub_units`;
// every other in-app purchase (consumables, non-consumables, non-renewing) is `iap_units`.
function kindOf(pt, row = {}) {
  if (/^IAY/.test(pt) || (row.Subscription && String(row.Subscription).trim())) return 'sub_units';
  if (/^(IA|FI)/.test(pt)) return 'iap_units';
  if (/^(7|F7)/.test(pt)) return 'updates';
  if (/^(3|F3)/.test(pt)) return 'redownloads';
  if (/^(1|F1)/.test(pt)) return 'downloads';
  return null;
}

export async function fxRates() {
  const cached = kvGet('fx-usd');
  if (cached) { const j = JSON.parse(cached); if (Date.now() - j.at < 86400_000 * 3) return j.rates; }
  try {
    const j = await getJSON('https://open.er-api.com/v6/latest/USD');
    kvSet('fx-usd', JSON.stringify({ at: Date.now(), rates: j.rates }));
    return j.rates;
  } catch { return cached ? JSON.parse(cached).rates : { USD: 1 }; }
}

async function sales(cfg, apps, log) {
  const vendor = cfg.asc?.vendorNumber;
  if (!vendor) return 'sales skipped (set asc.vendorNumber — ASC → Payments and Financial Reports)';
  const byTrack = new Map();
  for (const s of snapshots('appstore')) if (s.key === 'listing' && s.trackId) byTrack.set(String(s.trackId), s.app || null);
  // snapshots() drops app name — rebuild with it.
  const listings = (await import('../db.mjs')).all("SELECT app, json FROM snapshots WHERE source='appstore' AND key='listing'");
  for (const l of listings) byTrack.set(String(JSON.parse(l.json).trackId), l.app);
  const skuToApp = new Map(JSON.parse(kvGet('asc-sku-map') || '[]'));
  const rates = await fxRates();
  let daysDone = 0;
  const back = cfg.asc?.backfillDays || 90;
  // Schema 2 (0.15.0): IAP rows carry product + product|country, subscriptions are sub_units — read every day again once.
  if (kvGet('asc-sales-schema') !== '2') {
    exec(`DELETE FROM kv WHERE k LIKE 'asc-sales:%'`);
    exec(`DELETE FROM facts WHERE source = 'asc-sales' AND metric IN ('iap_units', 'sub_units')`);
    kvSet('asc-sales-schema', '2');
    log('sales: re-reading every day for per-product in-app purchase rows (one-time)');
  }
  for (let d = back; d >= 1; d--) {
    const date = daysAgo(d);
    const k = `asc-sales:${date}`;
    if (kvGet(k)) continue;
    const url = `https://api.appstoreconnect.apple.com/v1/salesReports?filter[frequency]=DAILY&filter[reportType]=SALES&filter[reportSubType]=SUMMARY&filter[vendorNumber]=${vendor}&filter[reportDate]=${date}&filter[version]=1_1`;
    const r = await fetchRetry(url, { headers: { authorization: `Bearer ${await ascToken()}`, accept: 'application/a-gzip' } });
    if (r.status === 404) { if (d > 2) kvSet(k, 'empty'); continue; } // no sales that day / not ready yet
    if (!r.ok) { log(`sales ${date}: ${r.status}`); if (r.status === 401 || r.status === 403) return `sales: ${r.status} — key needs Sales/Finance access`; continue; }
    let buf = Buffer.from(await r.arrayBuffer());
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
    const rows = parseDelimited(buf.toString('utf8'), '\t');
    // First pass: learn SKU → app from app rows so IAP rows (Parent Identifier = app SKU) attribute.
    for (const row of rows) {
      const app = byTrack.get(row['Apple Identifier']);
      if (app && row.SKU) skuToApp.set(row.SKU, app);
    }
    const obs = new Map();
    for (const row of rows) {
      const kind = kindOf(row['Product Type Identifier'] || '', row);
      const app = byTrack.get(row['Apple Identifier']) || skuToApp.get(row['Parent Identifier']) || null;
      if (!app || !kind) continue;
      const units = Number(row.Units) || 0;
      const inApp = kind === 'iap_units' || kind === 'sub_units';
      const cc = row['Country Code'];
      // One-time purchases keep their product and product|country so a subscription cancelled in a country
      // can be matched with a lifetime purchase made there the same days (lib/subscriptions.mjs lifetimeSwitches).
      const dims = { device: row.Device, country: cc, version: inApp ? null : row.Version, product: inApp ? row.SKU : null, product_country: inApp && row.SKU && cc ? `${row.SKU}|${cc}` : null };
      (obs.get(app) || obs.set(app, []).get(app)).push({ date, metric: kind, dims, value: units });
      const proceeds = (Number(row['Developer Proceeds']) || 0) * units;
      const cur = row['Currency of Proceeds'] || 'USD';
      if (proceeds) obs.get(app).push({ date, metric: 'proceeds_usd', dims: { country: cc, device: row.Device, product: inApp ? row.SKU : null }, value: proceeds / (rates[cur] || 1) });
    }
    for (const [app, o] of obs) putFacts(rollup('asc-sales', app, o));
    kvSet(k, 'done');
    daysDone++;
    await sleep(400);
  }
  kvSet('asc-sku-map', JSON.stringify([...skuToApp]));
  return `sales +${daysDone}d`;
}

// ---- Analytics Reports --------------------------------------------------------
const REPORTS = {
  'App Store Discovery and Engagement Standard': { event: 'Event', counts: { Counts: '', 'Unique Counts': '_unique' } },
  'App Downloads Standard': { fixed: 'store_downloads', counts: { Counts: '' } },
  'App Store Installation and Deletion Standard': { event: 'Event', counts: { Counts: '' } },
  'App Sessions Standard': { cols: { Sessions: 'sessions', 'Total Session Duration': 'session_seconds', 'Unique Devices': 'active_devices' } },
  'App Crashes': { cols: { Crashes: 'crashes', 'Unique Devices': 'crash_devices' } },
  // Every crash on device, not only the ones that produced a crash log (PERFORMANCE category, iOS/iPadOS).
  'App Crashes Expanded': { cols: { Count: 'crashes_expanded', 'Unique Devices': 'crash_devices_expanded' } },
  // How many first-time downloaders agreed to share analytics: the denominator every opt-in metric needs.
  'App Opt In': { cols: { 'Downloading Users': 'optin_downloaders', 'Users Opting-In': 'optin_users' } },
  // In-app purchases and subscriptions bought, with the people who paid (not opt-in gated).
  'App Store Purchases Standard': { cols: { Purchases: 'purchases', 'Proceeds in USD': 'purchase_proceeds_usd', 'Paying Users': 'paying_users' } },
  // Subscriptions by state (full price, free trial, billing retry, voluntary/involuntary churn…) and what
  // happened to them (trial start, conversion, renewal, churn) — Apple's own grouping, by plan and offer.
  'App Store Subscription State Report Standard': { event: 'State Metric', counts: { Counts: '' }, prefix: 'substate_' },
  'App Store Subscription Event Report Standard': { event: 'Event Name', counts: { Counts: '' }, prefix: 'subevent_' },
  // The Detailed variant adds campaign/referrer columns — that's where ct= campaign links land.
  // Its metrics are prefixed so they never double-count the Standard report's totals.
  'App Store Discovery and Engagement Detailed': { event: 'Event', counts: { Counts: '' }, prefix: 'd_' },
  'App Downloads Detailed': { fixed: 'store_downloads', counts: { Counts: '' }, prefix: 'd_' },
};
const DIMS = {
  Device: 'device', 'Platform Version': 'os', Territory: 'country', 'Source Type': 'source',
  'Download Type': 'download_type', 'App Version': 'version', 'Page Type': 'page_type', 'Page Title': 'page',
  Campaign: 'campaign', 'Source Info': 'source_info', 'App Referrer': 'app_referrer', 'Web Referrer': 'web_referrer',
  Platform: 'os', Build: 'build', 'Release Type': 'release_type',
  'Content Name': 'content', 'Purchase Type': 'purchase_type',
  'Subscription Name': 'subscription', 'Offer Type': 'offer_type', 'Event Group': 'event_group', 'Cancellation Reason': 'cancel_reason', 'Original Purchase Device': 'device',
};

async function analytics(cfg, a, id, A, log) {
  let reqId = kvGet(`asc-arr:${id}`);
  if (!reqId) {
    const r = await A.get(`/v1/apps/${id}/analyticsReportRequests?filter[accessType]=ONGOING`).catch((e) => ({ error: e }));
    if (r.error) return `analytics: ${r.error.message.slice(0, 120)}`;
    reqId = r.data?.find((x) => !x.attributes?.stoppedDueToInactivity)?.id;
    if (!reqId && cfg.asc?.analyticsAutoRequest) {
      const c = await A.post('/v1/analyticsReportRequests', { data: { type: 'analyticsReportRequests', attributes: { accessType: 'ONGOING' }, relationships: { app: { data: { type: 'apps', id } } } } });
      reqId = c.data?.id;
      log(`${a.name}: requested ONGOING analytics reports (first data in ~1–2 days)`);
    }
    if (!reqId) return 'analytics: no report request (run `hopps setup asc`)';
    kvSet(`asc-arr:${id}`, reqId);
  }
  // ONGOING only reports from the day it was requested. A ONE_TIME_SNAPSHOT request backfills the
  // history Apple already has (impressions, product page views, campaigns…) — ask once per app.
  let snapId = kvGet(`asc-snap:${id}`);
  if (!snapId && cfg.asc?.analyticsAutoRequest) {
    const existing = await A.get(`/v1/apps/${id}/analyticsReportRequests?filter[accessType]=ONE_TIME_SNAPSHOT`).catch(() => ({ data: [] }));
    snapId = existing.data?.[0]?.id;
    if (!snapId) {
      const c = await A.post('/v1/analyticsReportRequests', { data: { type: 'analyticsReportRequests', attributes: { accessType: 'ONE_TIME_SNAPSHOT' }, relationships: { app: { data: { type: 'apps', id } } } } }).catch((e) => { log(`${a.name}: snapshot request failed: ${e.message.slice(0, 120)}`); return null; });
      snapId = c?.data?.id;
      if (snapId) log(`${a.name}: requested a ONE_TIME_SNAPSHOT of historical analytics (Apple takes a day or two)`);
    }
    if (snapId) kvSet(`asc-snap:${id}`, snapId);
  }
  let segs = 0;
  // Apple sends the last days again, more complete each time, and the newest processing date is the one to
  // keep. So history goes first and instances are read oldest to newest: the last write wins in facts.
  for (const rid of [snapId, reqId].filter(Boolean)) for (const cat of ['APP_STORE_ENGAGEMENT', 'COMMERCE', 'APP_USAGE', 'PERFORMANCE']) {
    const reps = await A.get(`/v1/analyticsReportRequests/${rid}/reports?filter[category]=${cat}&limit=200`).catch(() => ({ data: [] }));
    for (const rep of reps.data || []) {
      const spec = REPORTS[rep.attributes?.name];
      if (!spec) continue;
      const inst = await A.get(`/v1/analyticsReports/${rep.id}/instances?filter[granularity]=DAILY&limit=200`).catch(() => ({ data: [] }));
      const byProcessed = [...(inst.data || [])].sort((x, y) => String(x.attributes?.processingDate || '').localeCompare(String(y.attributes?.processingDate || '')));
      for (const ins of byProcessed) {
        const dk = `asc-ari:${ins.id}`;
        if (kvGet(dk)) continue;
        const date = ins.attributes?.processingDate;
        const sg = await A.get(`/v1/analyticsReportInstances/${ins.id}/segments`).catch(() => ({ data: [] }));
        const obs = [];
        for (const s of sg.data || []) {
          const r = await fetchRetry(s.attributes.url);
          if (!r.ok) continue;
          let buf = Buffer.from(await r.arrayBuffer());
          if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
          for (const row of parseDelimited(buf.toString('utf8'), '\t')) {
            const d = row.Date || date;
            const dims = {};
            for (const [col, dim] of Object.entries(DIMS)) if (row[col]) dims[dim] = row[col];
            if (spec.cols) for (const [col, m] of Object.entries(spec.cols)) { if (row[col] !== undefined) obs.push({ date: d, metric: m, dims, value: row[col] }); }
            else for (const [col, suf] of Object.entries(spec.counts)) {
              if (row[col] === undefined) continue;
              const base = spec.event ? slug(row[spec.event] || 'event') : spec.fixed;
              obs.push({ date: d, metric: (spec.prefix || '') + base + suf, dims, value: row[col] });
            }
          }
          segs++;
        }
        putFacts(rollup('asc-analytics', a.name, obs));
        kvSet(dk, '1');
      }
    }
  }
  return segs ? `analytics +${segs} segments` : '';
}

export async function collect({ cfg, apps, log }) {
  const A = await api();
  const list = apps.filter((a) => !a.ignore && a.name !== 'Archived' && a.bundleId);
  let rev = 0;
  const notes = [];
  for (const a of list) {
    try {
      const id = await appId(a, A);
      if (!id) continue;
      await versions(a, id, A);
      await iaps(a, id, A);
      rev += await reviews(a, id, A);
      const an = await analytics(cfg, a, id, A, log);
      if (an && !notes.includes(an) && an.startsWith('analytics:')) notes.push(an);
    } catch (e) {
      log(`${a.name}: ${e.message}`);
      if (/401|NOT_AUTHORIZED/.test(e.message)) tokenCache = { t: null, at: 0 };
    }
  }
  notes.push(await sales(cfg, apps, log));
  return [`${rev} new reviews`, ...notes].filter(Boolean).join(' · ');
}

// ---- writes (only ever triggered by your tap in the dashboard) -------------------
export async function respondToReview(reviewId, body) {
  const A = await api();
  const id = reviewId.replace(/^asc:/, '');
  const create = (text) => A.post('/v1/customerReviewResponses', {
    data: { type: 'customerReviewResponses', attributes: { responseBody: text }, relationships: { review: { data: { type: 'customerReviews', id } } } },
  });
  try { return await create(body); } catch (e) {
    // A review holds ONE response. Editing = replace it: remove the existing one, post the new text, and put the
    // old text back if the new post fails so a failed edit never leaves the review without its reply.
    if (!/409|already|exist/i.test(String(e.message))) throw e;
  }
  const cur = await A.get(`/v1/customerReviews/${id}/response?fields[customerReviewResponses]=responseBody`);
  const old = cur?.data;
  if (old?.id) await A.del(`/v1/customerReviewResponses/${old.id}`);
  try { return await create(body); } catch (e) {
    if (old?.attributes?.responseBody) await create(old.attributes.responseBody).catch(() => {});
    throw e;
  }
}
