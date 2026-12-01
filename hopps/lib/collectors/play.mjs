// Google Play (service account; the same one Rocket uses, stored in Hopps' keychain).
//   • reviews (Play only exposes the last ~7 days with text, so Hopps keeps them)
//   • Android vitals via Play Developer Reporting API: crash + ANR rate
//   • monthly install/rating CSVs from your Play reports bucket:
//     installs, uninstalls, active devices by device / OS version / country,
//     daily + cumulative average rating
import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { getSecret } from '../config.mjs';
import { putFacts, rollup, exec, get, now, kvGet, kvSet, daysAgo } from '../db.mjs';
import { upsertReview } from '../review-store.mjs';
import { getJSON, fetchRetry, parseDelimited, slug } from '../http.mjs';

export const meta = { name: 'play', label: 'Google Play', everyMinutes: 360 };

const SCOPES = [
  'https://www.googleapis.com/auth/androidpublisher',
  'https://www.googleapis.com/auth/playdeveloperreporting',
  'https://www.googleapis.com/auth/devstorage.read_only',
].join(' ');

export async function needs({ apps }) {
  if (!apps.some((a) => a.play?.packageName)) return 'no app has play.packageName in ~/.hopps/config.json';
  if (!(await getSecret('play-service-account'))) return 'Play service account not in keychain (hopps setup play)';
  return null;
}

const b64 = (b) => Buffer.from(b).toString('base64url');
let tok = { t: null, at: 0 };
export async function playToken() {
  if (tok.t && Date.now() - tok.at < 50 * 60_000) return tok.t;
  const raw = (await getSecret('play-service-account')).trim();
  // A dragged-in path arrives quoted or with ~; accept inline JSON too.
  const path = raw.replace(/^['"]|['"]$/g, '').replace(/^~(?=\/)/, process.env.HOME);
  const sa = JSON.parse(raw.startsWith('{') ? raw : await readFile(path, 'utf8'));
  const iat = Math.floor(Date.now() / 1000);
  const input = `${b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64(JSON.stringify({ iss: sa.client_email, scope: SCOPES, aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600 }))}`;
  const s = createSign('RSA-SHA256'); s.update(input);
  const j = await getJSON(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${input}.${b64(s.sign(sa.private_key))}` }),
  });
  tok = { t: j.access_token, at: Date.now() };
  return tok.t;
}
const auth = async () => ({ authorization: `Bearer ${await playToken()}` });

async function reviews(a) {
  const pkg = a.play.packageName;
  let url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${pkg}/reviews?maxResults=100`;
  let added = 0;
  for (let i = 0; url && i < 10; i++) {
    const j = await getJSON(url, { headers: await auth() });
    for (const r of j.reviews || []) {
      const u = r.comments?.find((c) => c.userComment)?.userComment;
      const d = r.comments?.find((c) => c.developerComment)?.developerComment;
      if (!u) continue;
      const id = `play:${r.reviewId}`;
      const ts = (t) => (t?.seconds ? new Date(Number(t.seconds) * 1000).toISOString() : null);
      const res = upsertReview({ id, store: 'play', app: a.name, rating: u.starRating, title: null, body: u.text?.trim(), author: r.authorName || null,
        territory: u.reviewerLanguage || null, version: u.appVersionName || null, created: ts(u.lastModified), response: d?.text ?? null, responded_at: ts(d?.lastModified) });
      if (res === 'added') added++;
    }
    url = j.tokenPagination?.nextPageToken ? `${url.split('&token=')[0]}&token=${j.tokenPagination.nextPageToken}` : null;
  }
  return added;
}

const ymd = (iso) => { const [year, month, day] = iso.split('-').map(Number); return { year, month, day }; };

let vitalsNote = '';
async function vitals(a) {
  const pkg = a.play.packageName;
  const rows = [];
  for (const [set, metrics] of [
    ['crashRateMetricSet', ['crashRate', 'userPerceivedCrashRate', 'distinctUsers']],
    ['anrRateMetricSet', ['anrRate', 'userPerceivedAnrRate']],
  ]) {
    const body = {
      timelineSpec: { aggregationPeriod: 'DAILY', startTime: { ...ymd(daysAgo(30)), timeZone: { id: 'America/Los_Angeles' } }, endTime: { ...ymd(daysAgo(2)), timeZone: { id: 'America/Los_Angeles' } } },
      metrics, pageSize: 100,
    };
    const j = await getJSON(`https://playdeveloperreporting.googleapis.com/v1beta1/apps/${pkg}/${set}:query`, {
      method: 'POST', headers: { ...(await auth()), 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).catch((e) => { if (e.status === 403) vitalsNote = 'vitals off: enable "Google Play Developer Reporting API" in the service account\'s Cloud project'; return null; });
    for (const r of j?.rows || []) {
      const s = r.startTime;
      const date = `${s.year}-${String(s.month).padStart(2, '0')}-${String(s.day).padStart(2, '0')}`;
      for (const m of r.metrics || []) {
        const v = Number(m.decimalValue?.value);
        if (Number.isFinite(v)) rows.push({ source: 'play-vitals', app: a.name, date, metric: slug(m.metric), value: v });
      }
    }
  }
  putFacts(rows);
  return rows.length;
}

// Play's report CSVs are UTF-16LE with a BOM.
const decode = (buf) => (buf[0] === 0xff && buf[1] === 0xfe ? buf.subarray(2).toString('utf16le') : buf.toString('utf8'));

async function bucketCsv(bucket, object) {
  const r = await fetchRetry(`https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(object)}?alt=media`, { headers: await auth() });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`bucket ${object}: ${r.status}`);
  return parseDelimited(decode(Buffer.from(await r.arrayBuffer())), ',');
}

const DIMFILES = { overview: null, device: 'Device', os_version: 'Android OS Version', country: 'Country', app_version: 'App Version Code' };

async function reports(cfg, a) {
  const bucket = cfg.play?.bucket;
  if (!bucket) return 0;
  const pkg = a.play.packageName;
  let files = 0;
  const months = Array.from({ length: 13 }, (_, n) => n).map((n) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - n); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`; });
  for (const ym of months) {
    const done = kvGet(`play-rep:${pkg}:${ym}`);
    const isCurrent = ym === months[0];
    if (done && !isCurrent && ym !== months[1]) continue; // only the open months change
    for (const [kind, dimCol] of Object.entries(DIMFILES)) {
      const rows = await bucketCsv(bucket, `stats/installs/installs_${pkg}_${ym}_${kind}.csv`).catch(() => null);
      if (!rows) continue;
      const obs = [];
      for (const r of rows) {
        for (const [k, v] of Object.entries(r)) {
          if (['Date', 'Package Name', dimCol].includes(k) || v === '' || isNaN(Number(v))) continue;
          obs.push({ date: r.Date, metric: `play_${slug(k)}`, dims: dimCol ? { [slug(kind)]: r[dimCol] } : {}, value: Number(v) });
        }
      }
      // overview gives the totals; dimension files only add breakdown rows.
      const facts = rollup('play', a.name, obs).filter((f) => (kind === 'overview' ? f.dim === '' : f.dim !== ''));
      putFacts(facts);
      files++;
    }
    // Store listing performance: visitors + installs by traffic source, Play search term,
    // and utm_campaign (the referrer= on your website's tagged links); plus by country.
    // Play's headers vary in case ("Traffic source", "UTM campaign") — read them case-insensitively.
    const col = (row, name) => { const k = Object.keys(row).find((x) => x.toLowerCase() === name.toLowerCase()); return k ? row[k] : undefined; };
    const listingMetrics = (row, dims, date, obs) => {
      for (const [k, v] of Object.entries(row)) {
        if (!/acquisitions|visitors/i.test(k) || v === '' || isNaN(Number(v))) continue;
        obs.push({ date, metric: `play_${slug(k)}`, dims, value: Number(v) });
      }
    };
    const traffic = await bucketCsv(bucket, `stats/store_performance/store_performance_${pkg}_${ym}_traffic_source.csv`).catch(() => null);
    if (traffic?.length) {
      const obs = [];
      for (const r of traffic) listingMetrics(r, { traffic_source: col(r, 'Traffic source'), search_term: col(r, 'Search term'), utm_source: col(r, 'UTM source'), campaign: col(r, 'UTM campaign') }, col(r, 'Date'), obs);
      putFacts(rollup('play-traffic', a.name, obs));
      files++;
    }
    const byCountry = await bucketCsv(bucket, `stats/store_performance/store_performance_${pkg}_${ym}_country.csv`).catch(() => null);
    if (byCountry?.length) {
      const obs = [];
      for (const r of byCountry) listingMetrics(r, { country: col(r, 'Country/region') || col(r, 'Country') }, col(r, 'Date'), obs);
      putFacts(rollup('play-traffic', a.name, obs).filter((f) => f.dim !== '')); // totals come from the traffic file
      files++;
    }
    // Crash/ANR counts (available even when the vitals API is below its user threshold).
    const crashes = await bucketCsv(bucket, `stats/crashes/crashes_${pkg}_${ym}_overview.csv`).catch(() => null);
    for (const r of crashes || []) {
      const rows = [];
      for (const [k, v] of Object.entries(r)) if (/crash|anr/i.test(k) && v !== '' && !isNaN(Number(v))) rows.push({ source: 'play', app: a.name, date: col(r, 'Date'), metric: `play_${slug(k)}`, value: Number(v) });
      putFacts(rows);
    }
    if (crashes?.length) files++;
    const ratings = await bucketCsv(bucket, `stats/ratings/ratings_${pkg}_${ym}_overview.csv`).catch(() => null);
    for (const r of ratings || []) {
      const rows = [];
      if (r['Daily Average Rating'] && r['Daily Average Rating'] !== 'NA') rows.push({ source: 'play', app: a.name, date: r.Date, metric: 'rating_avg_daily', value: Number(r['Daily Average Rating']) });
      if (r['Total Average Rating'] && r['Total Average Rating'] !== 'NA') rows.push({ source: 'play', app: a.name, date: r.Date, metric: 'rating_avg', value: Number(r['Total Average Rating']) });
      putFacts(rows);
    }
    kvSet(`play-rep:${pkg}:${ym}`, '1');
  }
  return files;
}

export async function collect({ cfg, apps, log }) {
  const out = [];
  for (const a of apps.filter((x) => x.play?.packageName)) {
    try {
      const r = await reviews(a);
      const v = await vitals(a);
      const f = await reports(cfg, a);
      out.push(`${a.name}: +${r} reviews, ${v ? `${v} vitals pts` : 'no vitals yet (Play publishes them above a daily-user threshold)'}, ${f} report files`);
    } catch (e) { log(`${a.name}: ${e.message}`); out.push(`${a.name}: ${e.message.slice(0, 80)}`); }
  }
  if (vitalsNote) out.push(vitalsNote);
  return out.join(' · ');
}

export async function replyToReview(app, reviewId, text) {
  const pkg = app.play.packageName;
  return getJSON(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${pkg}/reviews/${reviewId.replace(/^play:/, '')}:reply`, {
    method: 'POST', headers: { ...(await auth()), 'content-type': 'application/json' }, body: JSON.stringify({ replyText: text.slice(0, 350) }),
  });
}
