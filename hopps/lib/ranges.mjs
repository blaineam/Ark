// Date-range presets shared by the API, dashboard and reports.
// Rolling ranges end YESTERDAY (store data for today is never complete).
// Each range carries the comparable previous period for deltas.
const iso = (d) => d.toISOString().slice(0, 10);
const utc = (y, m, d) => new Date(Date.UTC(y, m, d));
const addDays = (d, n) => new Date(d.getTime() + n * 86400_000);

export const PRESETS = [
  ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['90d', 'Last 90 days'], ['6m', 'Last 6 months'], ['1y', 'Last 12 months'],
  ['mtd', 'This month'], ['lm', 'Last month'], ['qtd', 'This quarter'], ['lq', 'Last quarter'], ['ytd', 'Year to date'], ['ly', 'Last year'], ['all', 'All time'],
];

export function resolveRange(key = '30d', { from, to, now = new Date() } = {}) {
  const today = utc(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const yest = addDays(today, -1);
  const Y = yest.getUTCFullYear(), M = yest.getUTCMonth();
  let a, b = yest, label = PRESETS.find((p) => p[0] === key)?.[1];
  const rolling = { '7d': 7, '30d': 30, '90d': 90, '6m': 182, '1y': 365 }[key];
  if (from && to) { a = new Date(`${from}T00:00:00Z`); b = new Date(`${to}T00:00:00Z`); label = `${from} – ${to}`; key = 'custom'; }
  else if (rolling) a = addDays(yest, -(rolling - 1));
  else if (key === 'mtd') { a = utc(Y, M, 1); }
  else if (key === 'lm') { a = utc(Y, M - (today.getUTCDate() === 1 ? 0 : 1), 1); b = addDays(utc(a.getUTCFullYear(), a.getUTCMonth() + 1, 1), -1); }
  else if (key === 'qtd') { a = utc(Y, Math.floor(M / 3) * 3, 1); }
  else if (key === 'lq') {
    const q = Math.floor(today.getUTCMonth() / 3) * 3;
    a = utc(today.getUTCFullYear(), q - 3, 1); b = addDays(utc(today.getUTCFullYear(), q, 1), -1);
  }
  else if (key === 'ytd') { a = utc(Y, 0, 1); }
  else if (key === 'ly') { a = utc(today.getUTCFullYear() - 1, 0, 1); b = utc(today.getUTCFullYear() - 1, 11, 31); }
  else if (key === 'all') { a = utc(2015, 0, 1); }
  else return resolveRange('30d', { now });
  if (b < a) b = a;
  const days = Math.round((b - a) / 86400_000) + 1;
  // Calendar periods compare to the previous calendar period; rolling ones to the preceding window.
  let pa, pb;
  if (key === 'lm' || key === 'mtd') { pa = utc(a.getUTCFullYear(), a.getUTCMonth() - 1, 1); pb = key === 'lm' ? addDays(a, -1) : addDays(pa, days - 1); }
  else if (key === 'lq' || key === 'qtd') { pa = utc(a.getUTCFullYear(), a.getUTCMonth() - 3, 1); pb = key === 'lq' ? addDays(a, -1) : addDays(pa, days - 1); }
  else if (key === 'ly') { pa = utc(a.getUTCFullYear() - 1, 0, 1); pb = utc(a.getUTCFullYear() - 1, 11, 31); }
  else if (key === 'ytd') { pa = utc(a.getUTCFullYear() - 1, 0, 1); pb = addDays(pa, days - 1); }
  else { pb = addDays(a, -1); pa = addDays(pb, -(days - 1)); }
  if (key === 'lm') label = a.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  if (key === 'lq') label = `Q${Math.floor(a.getUTCMonth() / 3) + 1} ${a.getUTCFullYear()}`;
  if (key === 'ly') label = String(a.getUTCFullYear());
  return { key, label, from: iso(a), to: iso(b), days, prevFrom: iso(pa), prevTo: iso(pb), noPrev: key === 'all' };
}
