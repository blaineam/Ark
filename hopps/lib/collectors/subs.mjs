// App Store subscriptions (Sales & Trends, Rocket's ASC key — the same vendor number the sales collector uses).
//   • daily SUBSCRIPTION snapshot: paid / free-trial / billing-retry / grace-period subscriptions and the
//     developer proceeds one renewal brings, per plan, country and device → facts (source asc-subs):
//     subs_paid, subs_trial, subs_retry, subs_grace, subscribers, mrr_usd (normalized monthly proceeds)
//   • daily SUBSCRIPTION_EVENT report: trial starts, conversions, renewals, cancels… → subev_<kind>
//   • a per-app `plans` snapshot of the newest day (what the Income page forecasts from)
// Apple keeps these daily reports for a few months (410 Gone beyond that); the backfill stops there.
import { gunzipSync } from 'node:zlib';
import { loadRocket, rocketKeyPath } from '../config.mjs';
import { putFacts, rollup, putSnapshot, get, all, exec, kvGet, kvSet, daysAgo } from '../db.mjs';
import { fetchRetry, parseDelimited, sleep } from '../http.mjs';
import { ascToken, fxRates } from './asc.mjs';
import { snapshotRow, plansFrom, eventKind, planKey, periodDays } from '../subscriptions.mjs';

export const meta = { name: 'asc-subs', label: 'App Store subscriptions', everyMinutes: 360 };

export async function needs({ cfg }) {
  const rc = await loadRocket();
  if (!rc.ascKeyId || !rc.ascIssuerId || !rocketKeyPath(rc)) return 'ASC API key not configured in Rocket (run `rocket setup`)';
  if (!cfg.asc?.vendorNumber) return 'set asc.vendorNumber (ASC → Payments and Financial Reports)';
  return null;
}

// App Apple ID → app name, from the App Store listing snapshots (trackId); App Name as a fallback.
export function appResolver(apps, listingRows = all("SELECT app, json FROM snapshots WHERE source = 'appstore' AND key = 'listing'")) {
  const byAdam = new Map(), byName = new Map();
  for (const r of listingRows) { try { const j = JSON.parse(r.json); if (j.trackId) byAdam.set(String(j.trackId), r.app); } catch { /* skip */ } }
  for (const a of apps) if (a.name) byName.set(a.name.toLowerCase(), a.name);
  return (row) => byAdam.get(String(row.appAdam)) || byName.get(String(row.appName || '').toLowerCase()) || null;
}

async function report(type, date, vendor) {
  const url = `https://api.appstoreconnect.apple.com/v1/salesReports?filter[frequency]=DAILY&filter[reportType]=${type}&filter[reportSubType]=SUMMARY&filter[vendorNumber]=${vendor}&filter[reportDate]=${date}&filter[version]=1_4`;
  const r = await fetchRetry(url, { headers: { authorization: `Bearer ${await ascToken()}`, accept: 'application/a-gzip' } });
  if (!r.ok) return { status: r.status, rows: null };
  let buf = Buffer.from(await r.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
  return { status: r.status, rows: parseDelimited(buf.toString('utf8'), '\t') };
}

export async function collect({ cfg, apps, log }) {
  const vendor = cfg.asc.vendorNumber;
  const rates = await fxRates();
  const resolve = appResolver(apps);
  const back = cfg.asc?.subsBackfillDays || cfg.asc?.backfillDays || 365;
  const trialDays = JSON.parse(kvGet('asc-subs-trial-days') || '{}');
  // Schema 2 (0.15.0): events carry plan|country — read the event days again once.
  if (kvGet('asc-subs-schema') !== '2') { exec(`DELETE FROM kv WHERE k LIKE 'asc-subs:SUBSCRIPTION_EVENT:%'`); kvSet('asc-subs-schema', '2'); }
  let fetched = 0, latest = null, unmapped = new Set();
  for (const type of ['SUBSCRIPTION', 'SUBSCRIPTION_EVENT']) {
    let gone = false;
    for (let d = 1; d <= back; d++) {
      const date = daysAgo(d);
      const k = `asc-subs:${type}:${date}`;
      if (gone) { if (!kvGet(k)) kvSet(k, 'gone'); continue; }
      const mark = kvGet(k);
      if (mark === 'done' || mark === 'gone' || (mark === 'empty' && d > 3)) continue;
      const { status, rows } = await report(type, date, vendor);
      if (status === 410) { gone = true; kvSet(k, 'gone'); continue; } // Apple no longer serves days this old
      if (status === 404) { if (d > 3) kvSet(k, 'empty'); continue; } // not published yet (or nothing that day)
      if (!rows) { log(`${type} ${date}: ${status}`); if (status === 401 || status === 403) return `${status} — the key needs Sales/Finance access`; continue; }
      const perApp = new Map();
      const push = (app, o) => (perApp.get(app) || perApp.set(app, []).get(app)).push(o);
      if (type === 'SUBSCRIPTION') {
        const parsed = [];
        for (const row of rows) {
          const s = snapshotRow(row, rates);
          const app = resolve(s);
          if (!app) { unmapped.add(s.appName || s.appAdam); continue; }
          parsed.push({ ...s, app });
          const dims = { plan: s.plan, country: s.country, device: s.device };
          for (const [metric, value] of [['subs_paid', s.paid], ['subs_trial', s.trial], ['subs_retry', s.retry], ['subs_grace', s.grace], ['subscribers', s.subscribers], ['mrr_usd', s.mrr]]) push(app, { date, metric, dims, value });
        }
        if (!latest || date > latest.date) latest = { date, rows: parsed };
      } else {
        for (const row of rows) {
          const s = { appAdam: String(row['App Apple ID'] || '').trim(), appName: String(row['App Name'] || '').trim() };
          const app = resolve(s);
          if (!app) { unmapped.add(s.appName || s.appAdam); continue; }
          const kind = eventKind(row);
          const plan = planKey(row['Subscription Name'], row['Standard Subscription Duration']);
          const when = /^\d{4}-\d{2}-\d{2}$/.test(String(row['Event Date'] || '')) ? row['Event Date'] : date;
          const n = Number(row.Quantity) || 1;
          const country = String(row.Country || '').trim();
          push(app, { date: when, metric: `subev_${kind}`, dims: { plan, country, plan_country: country ? `${plan}|${country}` : null }, value: n });
          if (kind === 'trial_start' && row['Subscription Offer Duration']) trialDays[`${app}|${plan}`] = periodDays(row['Subscription Offer Duration']);
        }
      }
      for (const [app, obs] of perApp) putFacts(rollup('asc-subs', app, obs));
      kvSet(k, 'done');
      fetched++;
      await sleep(350);
    }
  }
  kvSet('asc-subs-trial-days', JSON.stringify(trialDays));
  // The plans snapshot follows the newest day seen — never an older day fetched late.
  const stored = JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'asc-subs' AND app = '_meta' AND key = 'latest'`)?.json || 'null');
  if (latest && (!stored?.date || latest.date >= stored.date)) {
    const byApp = new Map();
    for (const r of latest.rows) (byApp.get(r.app) || byApp.set(r.app, []).get(r.app)).push(r);
    const appsWithPlans = [];
    for (const [app, rows] of byApp) {
      const plans = plansFrom(rows).map((p) => ({ ...p, trialDays: trialDays[`${app}|${p.plan}`] || 7 }));
      putSnapshot('asc-subs', app, 'plans', { date: latest.date, plans });
      appsWithPlans.push(app);
    }
    putSnapshot('asc-subs', '_meta', 'latest', { date: latest.date, apps: appsWithPlans, unmapped: [...unmapped] });
  }
  if (unmapped.size) log(`subscriptions for apps Hopps can't place: ${[...unmapped].join(', ')}`);
  const snap = JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'asc-subs' AND app = '_meta' AND key = 'latest'`)?.json || 'null');
  return `+${fetched} report days · snapshot ${snap?.date || 'none yet'}${snap?.apps?.length ? ` (${snap.apps.join(', ')})` : ''}`;
}
