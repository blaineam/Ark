// Who uses the apps — the user base per store, with the opt-in gap made explicit.
//
// Apple's App Analytics (sessions, active devices, installs, deletions, crashes) only counts people who
// agreed to share analytics with developers; Sales & Trends (downloads, subscriptions) counts everyone.
// The App Opt In report gives the share directly once an app has enough downloaders; until then Hopps
// estimates it as opted-in installs ÷ store downloads over the same days. Google Play's install and
// active-device numbers cover everyone; only Android vitals (crash rates) are opt-in.
import { all, get } from './db.mjs';

const sumOf = (source, app, metric, from, to, dim = '', dval = '') =>
  get(`SELECT coalesce(sum(value), 0) v FROM facts WHERE source = ? AND app = ? AND metric = ? AND dim = ? AND dval = ? AND date >= ? AND date <= ?`, source, app, metric, dim, dval, from, to).v;
const avgOf = (source, app, metric, from, to) =>
  get(`SELECT avg(value) v, count(*) n FROM facts WHERE source = ? AND app = ? AND metric = ? AND dim = '' AND date >= ? AND date <= ?`, source, app, metric, from, to);
const lastOf = (source, app, metric, to) =>
  get(`SELECT date, value FROM facts WHERE source = ? AND app = ? AND metric = ? AND dim = '' AND date <= ? ORDER BY date DESC LIMIT 1`, source, app, metric, to) || null;

// Opted-in installs over store downloads, clipped to something sane; null when there's too little to say.
export function optInEstimate({ installs, downloads }) {
  if (!(downloads >= 20) || !(installs >= 0)) return null;
  return Math.min(1, Math.max(0.01, installs / downloads));
}

export function appStoreUsers(app, r) {
  const active = avgOf('asc-analytics', app, 'active_devices', r.from, r.to);
  const activeLast = lastOf('asc-analytics', app, 'active_devices', r.to);
  const sessions = sumOf('asc-analytics', app, 'sessions', r.from, r.to);
  const deviceDays = get(`SELECT coalesce(sum(value), 0) v FROM facts WHERE source = 'asc-analytics' AND app = ? AND metric = 'active_devices' AND dim = '' AND date >= ? AND date <= ?`, app, r.from, r.to).v;
  const downloads = sumOf('asc-sales', app, 'downloads', r.from, r.to);
  const redownloads = sumOf('asc-sales', app, 'redownloads', r.from, r.to);
  const updates = sumOf('asc-sales', app, 'updates', r.from, r.to);
  const installs = sumOf('asc-analytics', app, 'install', r.from, r.to, 'download_type', 'First-time download') + sumOf('asc-analytics', app, 'install', r.from, r.to, 'download_type', 'Redownload');
  const deletions = sumOf('asc-analytics', app, 'delete', r.from, r.to);
  const downloaders = sumOf('asc-analytics', app, 'optin_downloaders', r.from, r.to);
  const optedIn = sumOf('asc-analytics', app, 'optin_users', r.from, r.to);
  let optIn = null;
  if (downloaders > 0) optIn = { rate: optedIn / downloaders, source: 'report', downloaders, optedIn };
  else {
    // Apple's analytics land days late (and skip days under its privacy threshold), sales don't: compare
    // installs with downloads only over the days analytics has reached, or the share comes out too low.
    const reached = get(`SELECT max(date) d FROM facts WHERE source = 'asc-analytics' AND app = ? AND metric IN ('install', 'sessions') AND dim = ''`, app)?.d;
    const to = reached && reached < r.to ? reached : r.to;
    if (to >= r.from) {
      const inst = sumOf('asc-analytics', app, 'install', r.from, to, 'download_type', 'First-time download') + sumOf('asc-analytics', app, 'install', r.from, to, 'download_type', 'Redownload');
      const dl = sumOf('asc-sales', app, 'downloads', r.from, to) + sumOf('asc-sales', app, 'redownloads', r.from, to);
      const est = optInEstimate({ installs: inst, downloads: dl });
      if (est != null) optIn = { rate: est, source: 'estimate', installs: inst, downloads: dl, through: to };
    }
  }
  const present = Boolean(active?.n || downloads || updates);
  return present ? {
    activeAvg: active?.n ? active.v : null, activeDays: active?.n || 0, activeLast,
    sessions, sessionsPerDevice: deviceDays ? sessions / deviceDays : null,
    downloads, redownloads, updates, installs, deletions,
    optIn, estimatedActive: optIn && activeLast ? activeLast.value / optIn.rate : null,
  } : null;
}

export function playUsers(app, r) {
  const activeLast = lastOf('play', app, 'play_active_device_installs', r.to);
  const activeAvg = avgOf('play', app, 'play_active_device_installs', r.from, r.to);
  if (!activeLast && !activeAvg?.n) return null;
  const installs = sumOf('play', app, 'play_daily_user_installs', r.from, r.to);
  const uninstalls = sumOf('play', app, 'play_daily_user_uninstalls', r.from, r.to);
  const totalUsers = lastOf('play', app, 'play_total_user_installs', r.to);
  const vitalsUsers = avgOf('play-vitals', app, 'distinctusers', r.from, r.to);
  const optIn = vitalsUsers?.n && activeLast?.value ? { rate: Math.min(1, vitalsUsers.v / activeLast.value), source: 'vitals' } : null;
  return { activeLast, activeAvg: activeAvg?.n ? activeAvg.v : null, installs, uninstalls, totalUsers, optIn };
}

export function paying(app, r) {
  // The newest snapshot day (event rows can be dated after the last snapshot Apple published).
  const latest = get(`SELECT max(date) d FROM facts WHERE source = 'asc-subs' AND app = ? AND metric = 'subscribers' AND dim = ''`, app)?.d;
  const at = (m) => (latest ? get(`SELECT coalesce(sum(value), 0) v FROM facts WHERE source = 'asc-subs' AND app = ? AND metric = ? AND dim = '' AND date = ?`, app, m, latest).v : 0);
  return {
    asOf: latest || null, subscribers: at('subscribers'), paid: at('subs_paid'), trial: at('subs_trial'), mrr: at('mrr_usd'),
    payingUsers: sumOf('asc-analytics', app, 'paying_users', r.from, r.to), purchases: sumOf('asc-analytics', app, 'purchases', r.from, r.to),
    iapUnits: sumOf('asc-sales', app, 'iap_units', r.from, r.to),
  };
}

export function userBase(apps, r) {
  const rows = apps.map((a) => {
    const appstore = appStoreUsers(a.name, r);
    const play = a.play?.packageName ? playUsers(a.name, r) : null;
    const ms = a.ms?.appId ? { downloads: sumOf('msstore', a.name, 'downloads', r.from, r.to) } : null;
    return { name: a.name, archived: Boolean(a.archived), appstore, play, ms, paying: paying(a.name, r) };
  }).filter((x) => x.appstore || x.play || x.ms);
  // Apple drops analytics rows for days under its privacy threshold, so an estimate built on a handful of
  // opted-in installs runs low (and the ≈ all-users figure high). Apps with fewer than 10 opted-in installs in
  // the range borrow the portfolio's download-weighted rate instead — from apps with Apple's own report first.
  const MIN_INSTALLS = 10;
  const own = rows.filter((x) => x.appstore?.optIn && (x.appstore.optIn.source === 'report' || x.appstore.optIn.installs >= MIN_INSTALLS));
  const reported = own.filter((x) => x.appstore.optIn.source === 'report');
  const basis = reported.length ? reported : own;
  const weight = (x) => (x.appstore.optIn.source === 'report' ? x.appstore.optIn.downloaders : x.appstore.optIn.downloads) || 1;
  const portfolioRate = basis.length ? basis.reduce((t, x) => t + x.appstore.optIn.rate * weight(x), 0) / basis.reduce((t, x) => t + weight(x), 0) : null;
  for (const x of rows) {
    const s = x.appstore; if (!s) continue;
    if (s.optIn?.source === 'estimate' && s.optIn.installs < MIN_INSTALLS && portfolioRate) s.optIn = { rate: portfolioRate, source: 'portfolio', installs: s.optIn.installs, downloads: s.optIn.downloads };
    else if (!s.optIn && portfolioRate && s.activeLast) s.optIn = { rate: portfolioRate, source: 'portfolio' };
    s.estimatedActive = s.optIn && s.activeLast ? s.activeLast.value / s.optIn.rate : null;
  }
  const sum = (f) => rows.reduce((t, x) => t + (f(x) || 0), 0);
  const optInApps = rows.filter((x) => x.appstore?.optIn && x.appstore.optIn.source !== 'portfolio');
  const totals = {
    activeAppStore: sum((x) => x.appstore?.activeLast?.value), estimatedAppStore: sum((x) => x.appstore?.estimatedActive),
    activePlay: sum((x) => x.play?.activeLast?.value),
    downloads: sum((x) => x.appstore?.downloads) + sum((x) => x.play?.installs) + sum((x) => x.ms?.downloads),
    deletions: sum((x) => x.appstore?.deletions) + sum((x) => x.play?.uninstalls),
    sessions: sum((x) => x.appstore?.sessions),
    subscribers: sum((x) => x.paying?.subscribers), paid: sum((x) => x.paying?.paid), trial: sum((x) => x.paying?.trial), payingUsers: sum((x) => x.paying?.payingUsers),
    // Download-weighted opt-in share across the apps that have one.
    optIn: portfolioRate ?? (optInApps.length ? optInApps.reduce((t, x) => t + x.appstore.optIn.rate * (x.appstore.downloads + 1), 0) / optInApps.reduce((t, x) => t + x.appstore.downloads + 1, 0) : null),
    optInReported: rows.filter((x) => x.appstore?.optIn?.source === 'report').length,
  };
  const series = {
    activeAppStore: all(`SELECT date, sum(value) value FROM facts WHERE source = 'asc-analytics' AND metric = 'active_devices' AND dim = '' AND date >= ? AND date <= ? AND app NOT LIKE '\\_%' ESCAPE '\\' GROUP BY date ORDER BY date`, r.from, r.to),
    activePlay: all(`SELECT date, sum(value) value FROM facts WHERE source = 'play' AND metric = 'play_active_device_installs' AND dim = '' AND date >= ? AND date <= ? GROUP BY date ORDER BY date`, r.from, r.to),
    sessions: all(`SELECT date, sum(value) value FROM facts WHERE source = 'asc-analytics' AND metric = 'sessions' AND dim = '' AND date >= ? AND date <= ? AND app NOT LIKE '\\_%' ESCAPE '\\' GROUP BY date ORDER BY date`, r.from, r.to),
  };
  return { range: r, apps: rows.sort((x, y) => Number(x.archived) - Number(y.archived) || ((y.appstore?.activeLast?.value || 0) + (y.play?.activeLast?.value || 0)) - ((x.appstore?.activeLast?.value || 0) + (x.play?.activeLast?.value || 0))), totals, series };
}
