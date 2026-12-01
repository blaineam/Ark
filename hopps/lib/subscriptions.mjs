// Subscription economics, from Apple's Sales & Trends subscription reports (collectors/subs.mjs):
//   • the daily SUBSCRIPTION snapshot — how many subscriptions are in each state today, per plan, country
//     and device, with the developer proceeds one renewal brings in
//   • the daily SUBSCRIPTION_EVENT report — what happened: trial starts, conversions, renewals, cancels…
// From those: MRR and ARR now, observed renewal and trial-conversion rates, and a month-by-month cash
// forecast (developer proceeds, after Apple's commission, in USD). Pure functions; the collector stores
// facts and a per-app plan snapshot, the API calls forecast() over them.

// ---- periods ----------------------------------------------------------------------------------
const MONTH_DAYS = 30.4375; // 365.25 / 12
const UNIT_DAYS = { day: 1, week: 7, month: MONTH_DAYS, year: 365.25 };
const parse = (duration) => { const m = /(\d+)\s*(day|week|month|year)/i.exec(String(duration || '')); return m ? [Number(m[1]), m[2].toLowerCase()] : [1, 'month']; };
// "1 Month" → 30.4375, "7 Days" → 7, "1 Year" → 365.25. Unknown → a month.
export function periodDays(duration) { const [n, unit] = parse(duration); return n * UNIT_DAYS[unit]; }
// Exact for months and years (a year is 12 months, not 11.99), so MRR adds up.
export function periodMonths(duration) { const [n, unit] = parse(duration); return unit === 'month' ? n : unit === 'year' ? n * 12 : (n * UNIT_DAYS[unit]) / MONTH_DAYS; }
export const planKey = (name, duration) => `${String(name || '').trim()} · ${String(duration || '').trim()}`;

// ---- the daily snapshot -------------------------------------------------------------------------
const PAID_COLS = ['Active Standard Price Subscriptions', 'Active Pay Up Front Introductory Offer Subscriptions', 'Active Pay As You Go Introductory Offer Subscriptions',
  'Pay Up Front Promotional Offer Subscriptions', 'Pay As You Go Promotional Offer Subscriptions', 'Pay Up Front Offer Code Subscriptions', 'Pay As You Go Offer Code Subscriptions',
  'Pay Up Front Win-back Offers', 'Pay As You Go Win-back Offers'];
const TRIAL_COLS = ['Active Free Trial Introductory Offer Subscriptions', 'Free Trial Promotional Offer Subscriptions', 'Free Trial Offer Code Subscriptions', 'Free Trial Win-back Offers'];
const num = (v) => { const n = Number(String(v ?? '').replace(/[, ]/g, '')); return Number.isFinite(n) ? n : 0; };
const sumCols = (row, cols) => cols.reduce((t, c) => t + num(row[c]), 0);

// One SUBSCRIPTION report row → counts + proceeds in USD. `rates` is USD → currency (fxRates()).
export function snapshotRow(row, rates = { USD: 1 }) {
  const cur = (row['Proceeds Currency'] || 'USD').trim();
  const proceedsUsd = num(row['Developer Proceeds']) / (rates[cur] || 1);
  const customerUsd = num(row['Customer Price']) / (rates[(row['Customer Currency'] || 'USD').trim()] || 1);
  const duration = String(row['Standard Subscription Duration'] || '').trim();
  const paid = sumCols(row, PAID_COLS);
  return {
    appAdam: String(row['App Apple ID'] || '').trim(), appName: String(row['App Name'] || '').trim(),
    name: String(row['Subscription Name'] || '').trim(), duration, plan: planKey(row['Subscription Name'], duration),
    country: String(row.Country || '').trim(), device: String(row.Device || '').trim(),
    paid, trial: sumCols(row, TRIAL_COLS), retry: num(row['Billing Retry']), grace: num(row['Grace Period']), subscribers: num(row.Subscribers),
    proceedsUsd, customerUsd, mrr: paid * proceedsUsd / periodMonths(duration),
  };
}

// Rows of one app on one day → one entry per plan. Proceeds per period = paid-weighted average; a plan with
// only trials so far falls back to the best proceeds any row shows, then to 85% of the customer price.
export function plansFrom(rows) {
  const by = new Map();
  for (const r of rows) {
    const p = by.get(r.plan) || by.set(r.plan, { plan: r.plan, name: r.name, duration: r.duration, months: periodMonths(r.duration), paid: 0, trial: 0, retry: 0, grace: 0, subscribers: 0, mrr: 0, weighted: 0, maxProceeds: 0, maxCustomer: 0, countries: new Set() }).get(r.plan);
    p.paid += r.paid; p.trial += r.trial; p.retry += r.retry; p.grace += r.grace; p.subscribers += r.subscribers; p.mrr += r.mrr;
    p.weighted += r.paid * r.proceedsUsd;
    p.maxProceeds = Math.max(p.maxProceeds, r.proceedsUsd); p.maxCustomer = Math.max(p.maxCustomer, r.customerUsd);
    if (r.country) p.countries.add(r.country);
  }
  return [...by.values()].map(({ weighted, maxProceeds, maxCustomer, countries, ...p }) => ({
    ...p,
    proceedsUsd: p.paid ? weighted / p.paid : maxProceeds || (maxCustomer ? maxCustomer * 0.85 : 0),
    priceKnown: Boolean(p.paid || maxProceeds),
    countries: countries.size,
  })).sort((a, b) => b.mrr - a.mrr || a.plan.localeCompare(b.plan));
}

// ---- events -------------------------------------------------------------------------------------
// Apple's event names → what the forecast needs to know. Cancel = auto-renew turned off: a paid churn once
// the subscriber has paid at least once, a trial churn before that.
export function eventKind(row) {
  const ev = String(row.Event || '').trim();
  const offer = String(row['Subscription Offer Type'] || '');
  const paidPeriods = num(row['Consecutive Paid Periods']);
  if (/^renew|renewal from billing retry/i.test(ev)) return 'renew';
  if (/^paid subscription from/i.test(ev)) return 'convert';
  if (/^start (introductory|promotional|win-back) offer|^start offer code/i.test(ev)) return /free trial/i.test(offer) ? 'trial_start' : 'subscribe';
  if (/^subscribe/i.test(ev)) return 'subscribe';
  if (/^cancel/i.test(ev)) return paidPeriods >= 1 ? 'cancel_paid' : 'cancel_trial';
  if (/^reactivate/i.test(ev)) return 'reactivate';
  if (/billing retry/i.test(ev)) return 'billing_retry';
  if (/^refund/i.test(ev)) return 'refund';
  if (/crossgrade|upgrade|downgrade/i.test(ev)) return 'change';
  return 'other';
}
export const EVENT_LABELS = { renew: 'Renewals', convert: 'Trial conversions', subscribe: 'New paid subscriptions', trial_start: 'Trial starts', cancel_paid: 'Paid cancellations', cancel_trial: 'Trial cancellations', reactivate: 'Reactivations', billing_retry: 'Billing retries', refund: 'Refunds', change: 'Plan changes', other: 'Other' };

// ---- rates --------------------------------------------------------------------------------------
// Small apps see a handful of events a month, so an observed rate is shrunk towards a conservative prior
// (10 pseudo-observations): with no data the prior stands, with lots of data the observation wins.
export const PRIORS = { renewal: (months) => (months >= 12 ? 0.65 : months >= 3 ? 0.75 : 0.85), trialConversion: 0.35, retryRecovery: 0.5, weight: 10 };
export function rateOf(successes, failures, prior, weight = PRIORS.weight) {
  const s = Math.max(0, successes || 0), f = Math.max(0, failures || 0);
  return (s + prior * weight) / (s + f + weight);
}

// ---- forecast -----------------------------------------------------------------------------------
const DAY = 864e5;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const ym = (ms) => ymd(ms).slice(0, 7);

// plans: [{ app, plan, duration, paid, trial, retry, proceedsUsd, mrr, trialDays? }]
// events: [{ app, plan, date: 'YYYY-MM-DD', kind, n }] — any window; only the recent part matters.
// Returns developer proceeds expected per calendar month for `horizonMonths`, per app, with the rates used.
export function forecast({ plans, events, today = new Date(), horizonMonths = 12 }) {
  const t0 = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const end = Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + horizonMonths, 1); // first day after the horizon
  const months = [];
  for (let i = 0; i < horizonMonths; i++) months.push(ym(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + i, 1)));
  const bucket = new Map(months.map((m) => [m, { month: m, expected: 0, byApp: {} }]));
  const totals = { next30: 0, next90: 0, byApp: {}, next30ByApp: {} };
  const add = (ms, amount, app) => {
    if (!(amount > 0) || ms < t0 || ms >= end) return;
    const b = bucket.get(ym(ms)); if (!b) return;
    b.expected += amount; b.byApp[app] = (b.byApp[app] || 0) + amount;
    if (ms < t0 + 30 * DAY) { totals.next30 += amount; totals.next30ByApp[app] = (totals.next30ByApp[app] || 0) + amount; }
    if (ms < t0 + 90 * DAY) totals.next90 += amount;
    totals.byApp[app] = (totals.byApp[app] || 0) + amount;
  };
  const evFor = (app, plan) => events.filter((e) => e.app === app && e.plan === plan);
  const since = events.map((e) => e.date).sort()[0] || null;
  const out = [];
  for (const p of plans) {
    const pd = periodDays(p.duration), periodMs = pd * DAY;
    const ev = evFor(p.app, p.plan);
    const count = (kind, fromMs = -Infinity) => ev.filter((e) => e.kind === kind && Date.parse(`${e.date}T00:00:00Z`) >= fromMs).reduce((t, e) => t + (e.n || 0), 0);
    const observed = { renew: count('renew'), cancelPaid: count('cancel_paid'), convert: count('convert'), cancelTrial: count('cancel_trial'), trialStart: count('trial_start') };
    const renewal = rateOf(observed.renew, observed.cancelPaid, PRIORS.renewal(p.months ?? periodMonths(p.duration)));
    const conversion = rateOf(observed.convert, observed.cancelTrial, PRIORS.trialConversion);
    const price = p.proceedsUsd || 0;
    // A subscriber whose period starts at `startMs` pays at every renewal after it, as long as they keep renewing.
    const renewalsFrom = (startMs, n, firstProb, app) => {
      for (let k = 1; ; k++) {
        const due = startMs + k * periodMs;
        if (due >= end) break;
        add(due, n * firstProb * renewal ** (k - 1) * price, app);
      }
    };
    // Paid subscribers: the ones whose current period we saw start (an event within one period) renew on its
    // anniversary; the rest (older, or started before Hopps' history) are spread evenly over the next period.
    let known = 0;
    for (const e of ev) {
      if (!['renew', 'convert', 'subscribe', 'reactivate'].includes(e.kind)) continue;
      const ms = Date.parse(`${e.date}T00:00:00Z`);
      if (ms <= t0 - periodMs || ms > t0) continue;
      known += e.n; renewalsFrom(ms, e.n, renewal, p.app);
    }
    const unknown = Math.max(0, (p.paid || 0) - known);
    if (unknown > 0) { const days = Math.max(1, Math.round(pd)); for (let d = 0; d < days; d++) renewalsFrom(t0 + d * DAY - periodMs, unknown / days, renewal, p.app); }
    // Free trials convert at the end of the trial, then renew like everyone else.
    const td = p.trialDays || 7, trialMs = td * DAY;
    let knownTrials = 0;
    for (const e of ev) {
      if (e.kind !== 'trial_start') continue;
      const ms = Date.parse(`${e.date}T00:00:00Z`);
      if (ms <= t0 - trialMs || ms > t0) continue;
      knownTrials += e.n;
      add(ms + trialMs, e.n * conversion * price, p.app); renewalsFrom(ms + trialMs, e.n, conversion * renewal, p.app);
    }
    const unknownTrials = Math.max(0, (p.trial || 0) - knownTrials);
    if (unknownTrials > 0) for (let d = 1; d <= td; d++) { const n = unknownTrials / td; add(t0 + d * DAY, n * conversion * price, p.app); renewalsFrom(t0 + d * DAY, n, conversion * renewal, p.app); }
    // Billing retry: Apple keeps retrying for up to 60 days; about half come back.
    if (p.retry > 0) { add(t0 + 15 * DAY, p.retry * PRIORS.retryRecovery * price, p.app); renewalsFrom(t0 + 15 * DAY, p.retry, PRIORS.retryRecovery * renewal, p.app); }
    out.push({ ...p, price, renewal: { rate: renewal, observed: { renew: observed.renew, cancel: observed.cancelPaid } }, conversion: { rate: conversion, observed: { convert: observed.convert, cancel: observed.cancelTrial, starts: observed.trialStart } }, known, knownTrials });
  }
  const mrr = plans.reduce((t, p) => t + (p.mrr || 0), 0);
  const series = [...bucket.values()];
  return {
    asOf: ymd(t0), since, horizonMonths, months: series,
    total: series.reduce((t, m) => t + m.expected, 0), next30: totals.next30, next90: totals.next90, byApp: totals.byApp, next30ByApp: totals.next30ByApp,
    mrr, arr: mrr * 12, plans: out,
    method: 'Developer proceeds (after Apple\'s commission), USD at today\'s rates. Each paid subscription renews on its anniversary with the plan\'s renewal rate (observed renewals vs. paid cancellations, shrunk towards a conservative prior with few observations); subscriptions whose start Hopps never saw are spread evenly over the next period. Free trials convert at the trial\'s end with the observed conversion rate, then renew. Half of billing retries recover. Nothing is assumed about new subscribers who haven\'t shown up yet.',
  };
}

// ---- cancellations that were really a switch to a lifetime purchase -----------------------------
// Apple reports nothing that ties a cancelled subscription to a later one-time purchase, but both carry a
// country and a day. A cancellation (or trial cancellation) matched by a lifetime purchase in the same app
// and country within `windowDays` either side is counted as a switch, not churn — greedily, each purchase
// explaining at most one cancellation. With one purchase and two cancellations in a country that week,
// one is a switch and one is churn; that is as far as the data goes.
//   cancels:   [{ date, plan, country, n }]   purchases: [{ date, country, product, n }]
export function lifetimeSwitches({ cancels, purchases, windowDays = 3 }) {
  const DAYMS = 864e5;
  const left = new Map(); // country → [{ ms, n, product }]
  for (const p of purchases) { if (!(p.n > 0) || !p.country) continue; (left.get(p.country) || left.set(p.country, []).get(p.country)).push({ ms: Date.parse(`${p.date}T00:00:00Z`), n: p.n, product: p.product }); }
  for (const l of left.values()) l.sort((a, b) => a.ms - b.ms);
  const matches = [];
  let switched = 0, churned = 0;
  const byPlan = {};
  for (const c of [...cancels].sort((a, b) => (a.date < b.date ? -1 : 1))) {
    const ms = Date.parse(`${c.date}T00:00:00Z`);
    let n = c.n || 0;
    const pool = left.get(c.country) || [];
    for (const p of pool) {
      if (n <= 0) break;
      if (p.n <= 0 || Math.abs(p.ms - ms) > windowDays * DAYMS) continue;
      const take = Math.min(n, p.n);
      n -= take; p.n -= take; switched += take;
      matches.push({ date: c.date, plan: c.plan, country: c.country, product: p.product, purchased: new Date(p.ms).toISOString().slice(0, 10), n: take });
      (byPlan[c.plan] ||= { switched: 0, churned: 0 }).switched += take;
    }
    churned += n;
    (byPlan[c.plan] ||= { switched: 0, churned: 0 }).churned += n;
  }
  return { switched, churned, byPlan, matches, windowDays };
}

// Products that count as "lifetime": non-consumables from the catalog, or a name that says so.
export function lifetimeProducts(catalog = [], extra = []) {
  const ids = new Set(extra.map(String));
  for (const p of catalog) if (p.type === 'NON_CONSUMABLE' || /lifetime|forever|supporter|unlock/i.test(`${p.name || ''} ${p.productId || ''}`)) ids.add(String(p.productId || p.name));
  return ids;
}
