// Microsoft Store analytics (Partner Center, the same Entra app Rocket uses).
//   acquisitions by device type / OS / market, ratings, reviews, failure hits.
import { getSecret } from '../config.mjs';
import { putFacts, rollup, exec, get, now, daysAgo } from '../db.mjs';
import { upsertReview } from '../review-store.mjs';
import { getJSON, slug } from '../http.mjs';

export const meta = { name: 'msstore', label: 'Microsoft Store', everyMinutes: 720 };
const BASE = 'https://manage.devcenter.microsoft.com/v1.0/my';

export async function needs({ cfg, apps }) {
  if (!apps.some((a) => a.ms?.appId)) return 'no app has ms.appId in ~/.hopps/config.json';
  if (!cfg.ms?.tenantId || !cfg.ms?.clientId) return 'ms.tenantId / ms.clientId not set';
  if (!(await getSecret('ms-client-secret'))) return 'MS client secret not in keychain (hopps setup ms)';
  return null;
}

let tok = { t: null, at: 0 };
async function msToken(cfg) {
  if (tok.t && Date.now() - tok.at < 50 * 60_000) return tok.t;
  const j = await getJSON(`https://login.microsoftonline.com/${encodeURIComponent(cfg.ms.tenantId)}/oauth2/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.ms.clientId, client_secret: await getSecret('ms-client-secret'), resource: 'https://manage.devcenter.microsoft.com' }),
  });
  tok = { t: j.access_token, at: Date.now() };
  return tok.t;
}

async function pages(cfg, url) {
  const out = [];
  for (let i = 0; url && i < 20; i++) {
    const j = await getJSON(url, { headers: { authorization: `Bearer ${await msToken(cfg)}` } });
    out.push(...(j.Value || j.value || []));
    url = j['@nextLink'] ? (j['@nextLink'].startsWith('http') ? j['@nextLink'] : `${BASE}/${j['@nextLink'].replace(/^\//, '')}`) : null;
  }
  return out;
}

const D = (s) => String(s).slice(0, 10);

export async function collect({ cfg, apps, log }) {
  const out = [];
  const start = daysAgo(90), end = daysAgo(1);
  for (const a of apps.filter((x) => x.ms?.appId)) {
    try {
      const id = encodeURIComponent(a.ms.appId);
      const acq = await pages(cfg, `${BASE}/analytics/appacquisitions?applicationId=${id}&startDate=${start}&endDate=${end}&aggregationLevel=day&groupby=date,deviceType,osVersion,market&top=10000`);
      putFacts(rollup('msstore', a.name, acq.map((r) => ({
        date: D(r.date), metric: 'downloads', value: r.acquisitionQuantity,
        dims: { device: r.deviceType, os: r.osVersion, country: r.market },
      }))));
      const rat = await pages(cfg, `${BASE}/analytics/ratings?applicationId=${id}&startDate=${start}&endDate=${end}&aggregationLevel=day&top=10000`);
      const rows = [];
      for (const r of rat) {
        const n = (r.oneStar || 0) + (r.twoStars || 0) + (r.threeStars || 0) + (r.fourStars || 0) + (r.fiveStars || 0);
        if (n) rows.push({ source: 'msstore', app: a.name, date: D(r.date), metric: 'ratings_new', value: n });
        if (r.averageRating) rows.push({ source: 'msstore', app: a.name, date: D(r.date), metric: 'rating_avg', value: r.averageRating });
      }
      putFacts(rows);
      const fails = await pages(cfg, `${BASE}/analytics/failurehits?applicationId=${id}&startDate=${start}&endDate=${end}&aggregationLevel=day&groupby=date,deviceType,osVersion&top=10000`).catch(() => []);
      putFacts(rollup('msstore', a.name, fails.map((r) => ({ date: D(r.date), metric: 'crashes', value: r.eventCount, dims: { device: r.deviceType, os: r.osVersion } }))));
      const revs = await pages(cfg, `${BASE}/analytics/reviews?applicationId=${id}&startDate=${daysAgo(365)}&endDate=${end}&top=500&orderby=date desc`).catch(() => []);
      let added = 0;
      for (const r of revs) {
        const rid = `ms:${r.reviewId || r.ReviewId || `${r.date}-${slug(r.reviewerName || '')}`}`;
        const prior = get('SELECT response, responded_at FROM reviews WHERE id = ?', rid);
        const res = upsertReview({ id: rid, store: 'msstore', app: a.name, rating: r.rating, title: r.reviewTitle || null, body: r.reviewText || null,
          author: r.reviewerName || null, territory: r.market || null, version: r.packageVersion || null, created: r.date,
          response: prior?.response ?? null, responded_at: prior?.responded_at ?? null });
        if (res === 'added') added++;
      }
      out.push(`${a.name}: ${acq.length} acq rows, +${added} reviews`);
    } catch (e) { log(`${a.name}: ${e.message}`); out.push(`${a.name}: ${e.message.slice(0, 80)}`); }
  }
  return out.join(' · ');
}

export async function replyToReview(cfg, app, reviewId, text, supportEmail) {
  return getJSON(`${BASE}/reviews/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${await msToken(cfg)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ Responses: [{ ApplicationId: app.ms.appId, ReviewId: reviewId.replace(/^ms:/, ''), ResponseText: text, SupportEmail: supportEmail, IsPublic: true }] }),
  });
}
