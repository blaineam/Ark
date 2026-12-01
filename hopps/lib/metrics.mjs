// Canonical cross-store metrics on top of the facts table.
import { all, get, daysAgo } from './db.mjs';

// metric → [[source, factMetric], …]; summed across stores.
export const METRICS = {
  downloads: { label: 'Downloads', parts: [['asc-sales', 'downloads'], ['play', 'play_daily_user_installs'], ['msstore', 'downloads']] },
  redownloads: { label: 'Re-downloads', parts: [['asc-sales', 'redownloads']] },
  updates: { label: 'Updates', parts: [['asc-sales', 'updates']] },
  iap: { label: 'One-time purchases', parts: [['asc-sales', 'iap_units']] },
  subscriptionsSold: { label: 'Subscription starts + renewals', parts: [['asc-sales', 'sub_units']] },
  proceeds: { label: 'Proceeds (USD≈)', parts: [['asc-sales', 'proceeds_usd']], money: true },
  impressions: { label: 'Store impressions', parts: [['asc-analytics', 'impression']] },
  pageViews: { label: 'Product page views', parts: [['asc-analytics', 'page_view'], ['play-traffic', 'play_store_listing_visitors']] },
  sessions: { label: 'Sessions', parts: [['asc-analytics', 'sessions']] },
  activeDevices: { label: 'Active devices', parts: [['asc-analytics', 'active_devices'], ['play', 'play_active_device_installs']] },
  deletions: { label: 'Deletions', parts: [['asc-analytics', 'delete'], ['play', 'play_daily_user_uninstalls']] },
  crashes: { label: 'Crashes', parts: [['asc-analytics', 'crashes'], ['msstore', 'crashes'], ['play', 'play_daily_crashes']] },
  webViews: { label: 'Website page views', parts: [['web', 'page_views']] },
  webVisits: { label: 'Website visits', parts: [['web', 'visits']] },
  webCrawlers: { label: 'Crawler views', parts: [['web', 'crawler_views']] },
};

const partsSQL = (parts) => `(${parts.map(() => '(source = ? AND metric = ?)').join(' OR ')})`;
const flat = (parts) => parts.flat();

// One indexed lookup per store part (facts_part: app, source, metric, dim, dval, date) — an OR of
// (source, metric) pairs made SQLite scan every fact of the app, seconds per page on a big database.
export function total(app, key, from, to = daysAgo(0), dim = '', dval = '') {
  const m = METRICS[key];
  let v = 0;
  for (const [source, metric] of m.parts) {
    v += get(`SELECT coalesce(sum(value), 0) v FROM facts WHERE source = ? AND metric = ? AND dim = ? AND dval = ? AND date >= ? AND date <= ?
      ${app ? 'AND app = ?' : "AND app NOT LIKE '\\_%' ESCAPE '\\'"}`, source, metric, dim, dval, from, to, ...(app ? [app] : [])).v;
  }
  return v;
}

// Daily series between two dates (inclusive). `days` form kept for old callers.
export function series(app, key, daysOrFrom = 90, to) {
  const m = METRICS[key];
  const from = typeof daysOrFrom === 'number' ? daysAgo(daysOrFrom) : daysOrFrom;
  const end = to || daysAgo(1);
  const byDate = new Map();
  for (const [source, metric] of m.parts) {
    for (const r of all(`SELECT date, sum(value) v FROM facts WHERE source = ? AND metric = ? AND dim = '' AND date >= ? AND date <= ?
      ${app ? 'AND app = ?' : "AND app NOT LIKE '\\_%' ESCAPE '\\'"} GROUP BY date`, source, metric, from, end, ...(app ? [app] : []))) byDate.set(r.date, (byDate.get(r.date) || 0) + r.v);
  }
  const rows = [...byDate].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, v]) => ({ date, v }));
  const map = byDate;
  // "all time" starts at the first day we actually have, not 2015
  let start = from;
  if (rows.length && Date.parse(rows[0].date) - Date.parse(from) > 60 * 86400_000) start = rows[0].date;
  const out = [];
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86400_000) {
    const k = new Date(t).toISOString().slice(0, 10);
    out.push({ date: k, value: map.get(k) ?? null });
  }
  return out;
}

export function breakdown(app, key, dim, daysOrFrom = 28, limitOrTo = 12, maybeLimit) {
  const m = METRICS[key];
  const ranged = typeof daysOrFrom === 'string';
  const from = ranged ? daysOrFrom : daysAgo(daysOrFrom);
  const to = ranged ? limitOrTo : daysAgo(0);
  const limit = ranged ? (maybeLimit || 12) : limitOrTo;
  return all(`SELECT source, dval label, sum(value) v FROM facts WHERE ${partsSQL(m.parts)} AND date >= ? AND date <= ? AND dim = ?
    ${app ? 'AND app = ?' : "AND app NOT LIKE '\\_%' ESCAPE '\\'"} GROUP BY source, dval ORDER BY v DESC LIMIT ?`,
  ...flat(m.parts), from, to, dim, ...(app ? [app] : []), limit * 3)
    .reduce((acc, r) => { (acc[r.source] ||= []).length < limit && acc[r.source].push({ label: r.label, value: r.v }); return acc; }, {});
}

// Raw single-source series, for things like site totals and social follower curves.
export function rawSeries(source, app, metric, daysOrFrom = 90, to = daysAgo(0)) {
  const from = typeof daysOrFrom === 'number' ? daysAgo(daysOrFrom) : daysOrFrom;
  return all(`SELECT date, value FROM facts WHERE source = ? AND app = ? AND metric = ? AND dim = '' AND date >= ? AND date <= ? ORDER BY date`,
    source, app, metric, from, to);
}

// Current vs comparable previous period for a resolved range.
export function rangeDelta(app, key, r) {
  const cur = total(app, key, r.from, r.to);
  const prev = r.noPrev ? null : total(app, key, r.prevFrom, r.prevTo);
  return { cur, prev, pct: prev ? (cur - prev) / prev : null };
}

export function delta(app, key, days = 7) {
  const cur = total(app, key, daysAgo(days), daysAgo(1));
  const prev = total(app, key, daysAgo(days * 2), daysAgo(days + 1));
  return { cur, prev, pct: prev ? (cur - prev) / prev : null };
}
