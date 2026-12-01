import { test } from 'node:test';
import assert from 'node:assert/strict';
import { periodDays, periodMonths, planKey, snapshotRow, plansFrom, eventKind, rateOf, PRIORS, forecast } from './subscriptions.mjs';
import { optInEstimate } from './userbase.mjs';

test('periods parse Apple\'s duration strings', () => {
  assert.equal(periodDays('1 Month'), 30.4375);
  assert.equal(periodDays('7 Days'), 7);
  assert.equal(periodDays('1 Year'), 365.25);
  assert.equal(periodDays('2 Months'), 60.875);
  assert.equal(periodDays('garbage'), 30.4375); assert.equal(periodMonths('1 Month'), 1);
  assert.equal(periodMonths('1 Year'), 12);
  assert.equal(planKey(' Yearly ', '1 Year'), 'Yearly · 1 Year');
});

const row = (over = {}) => ({
  'App Name': 'MyApp', 'App Apple ID': '123', 'Subscription Name': 'Yearly', 'Standard Subscription Duration': '1 Year',
  'Customer Price': '29.99', 'Customer Currency': 'USD', 'Developer Proceeds': '25.49', 'Proceeds Currency': 'USD', Country: 'US', Device: 'iPhone',
  'Active Standard Price Subscriptions': '3', 'Active Free Trial Introductory Offer Subscriptions': '2', 'Billing Retry': '1', 'Grace Period': '0', Subscribers: '6', ...over,
});

test('a snapshot row counts paid vs trial and normalizes proceeds to a month', () => {
  const s = snapshotRow(row(), { USD: 1 });
  assert.equal(s.paid, 3); assert.equal(s.trial, 2); assert.equal(s.retry, 1); assert.equal(s.subscribers, 6);
  assert.equal(s.proceedsUsd, 25.49);
  assert.ok(Math.abs(s.mrr - 3 * 25.49 / 12) < 1e-9);
  const eur = snapshotRow(row({ 'Proceeds Currency': 'EUR', 'Developer Proceeds': '20' }), { USD: 1, EUR: 0.8 });
  assert.equal(eur.proceedsUsd, 25);
  // intro offers that are paid count as paid
  const payg = snapshotRow(row({ 'Active Standard Price Subscriptions': '0', 'Active Pay As You Go Introductory Offer Subscriptions': '4' }), { USD: 1 });
  assert.equal(payg.paid, 4);
});

test('plansFrom aggregates rows per plan with a paid-weighted price and a trial-only fallback', () => {
  const rows = [
    snapshotRow(row(), { USD: 1 }),
    snapshotRow(row({ Country: 'DE', 'Developer Proceeds': '20', 'Active Standard Price Subscriptions': '1', 'Active Free Trial Introductory Offer Subscriptions': '0', Subscribers: '1' }), { USD: 1 }),
    snapshotRow(row({ 'Subscription Name': 'Monthly', 'Standard Subscription Duration': '1 Month', 'Active Standard Price Subscriptions': '0', 'Developer Proceeds': '0', 'Customer Price': '4.99', 'Active Free Trial Introductory Offer Subscriptions': '5', Subscribers: '5' }), { USD: 1 }),
  ];
  const plans = plansFrom(rows);
  assert.equal(plans.length, 2);
  const yearly = plans.find((p) => p.name === 'Yearly');
  assert.equal(yearly.paid, 4); assert.equal(yearly.trial, 2); assert.equal(yearly.countries, 2);
  assert.ok(Math.abs(yearly.proceedsUsd - (3 * 25.49 + 20) / 4) < 1e-9);
  assert.equal(yearly.priceKnown, true);
  const monthly = plans.find((p) => p.name === 'Monthly');
  assert.equal(monthly.paid, 0); assert.equal(monthly.trial, 5);
  assert.ok(Math.abs(monthly.proceedsUsd - 4.99 * 0.85) < 1e-9, 'falls back to 85% of the customer price');
  assert.equal(monthly.priceKnown, false);
  assert.equal(plans[0].name, 'Yearly', 'sorted by MRR');
});

test('eventKind maps Apple\'s event vocabulary', () => {
  const k = (Event, extra = {}) => eventKind({ Event, ...extra });
  assert.equal(k('Renew'), 'renew');
  assert.equal(k('Renewal from Billing Retry'), 'renew');
  assert.equal(k('Paid Subscription from Introductory Offer'), 'convert');
  assert.equal(k('Start Introductory Offer', { 'Subscription Offer Type': 'Free Trial' }), 'trial_start');
  assert.equal(k('Start Introductory Offer', { 'Subscription Offer Type': 'Pay As You Go' }), 'subscribe');
  assert.equal(k('Subscribe'), 'subscribe');
  assert.equal(k('Cancel', { 'Consecutive Paid Periods': '0' }), 'cancel_trial');
  assert.equal(k('Cancel', { 'Consecutive Paid Periods': '2' }), 'cancel_paid');
  assert.equal(k('Reactivate'), 'reactivate');
  assert.equal(k('Billing Retry from Paid Subscription'), 'billing_retry');
  assert.equal(k('Refund'), 'refund');
  assert.equal(k('Upgrade'), 'change');
  assert.equal(k('Something New'), 'other');
});

test('rates shrink towards the prior with few observations and follow the data with many', () => {
  assert.equal(rateOf(0, 0, 0.65), 0.65);
  assert.ok(rateOf(1, 0, 0.65) > 0.65 && rateOf(1, 0, 0.65) < 0.7);
  assert.ok(Math.abs(rateOf(900, 100, 0.65) - 0.9) < 0.01);
  assert.equal(PRIORS.renewal(12), 0.65); assert.equal(PRIORS.renewal(1), 0.85);
});

const today = new Date('2026-10-23T12:00:00Z');

test('forecast: a monthly subscriber seen renewing renews on the anniversary, decaying by the renewal rate', () => {
  const f = forecast({
    plans: [{ app: 'A', plan: 'Monthly · 1 Month', duration: '1 Month', months: 1, paid: 1, trial: 0, retry: 0, proceedsUsd: 10, mrr: 10 }],
    events: [{ app: 'A', plan: 'Monthly · 1 Month', date: '2026-10-10', kind: 'renew', n: 1 }],
    today,
  });
  assert.equal(f.months.length, 12);
  assert.equal(f.months[0].month, '2026-10');
  assert.equal(f.mrr, 10); assert.equal(f.arr, 120);
  const r = f.plans[0].renewal.rate;
  // first renewal ~2026-11-09 with probability r, the next with r², …
  assert.ok(Math.abs(f.months[1].expected - 10 * r) < 1e-9, `November = price × r (${f.months[1].expected})`);
  assert.ok(Math.abs(f.months[2].expected - 10 * r * r) < 1e-9);
  assert.ok(f.total < 120 && f.total > 0);
  assert.equal(f.months[0].expected, 0, 'already paid this period');
  assert.ok(f.next30 > 0);
  assert.equal(f.plans[0].known, 1);
});

test('forecast: subscribers whose start was never seen are spread evenly over the next period', () => {
  const f = forecast({
    plans: [{ app: 'A', plan: 'Yearly · 1 Year', duration: '1 Year', months: 12, paid: 12, trial: 0, retry: 0, proceedsUsd: 24, mrr: 24 }],
    events: [], today,
  });
  const r = PRIORS.renewal(12);
  // 12 subscribers × $24 × r spread across the next 365 days ≈ one per month
  const total = f.months.reduce((t, m) => t + m.expected, 0);
  assert.ok(Math.abs(total - 12 * 24 * r) < 24 * r + 1e-6, `≈ ${12 * 24 * r} over the year (${total})`);
  for (const m of f.months.slice(1, 11)) assert.ok(m.expected > 10 && m.expected < 30, `${m.month}: ${m.expected}`);
  assert.equal(f.plans[0].renewal.rate, r, 'no observations → the prior');
});

test('forecast: trials convert at the end of the trial with the conversion rate, then renew', () => {
  const f = forecast({
    plans: [{ app: 'A', plan: 'Monthly · 1 Month', duration: '1 Month', months: 1, paid: 0, trial: 2, retry: 0, proceedsUsd: 10, mrr: 0, trialDays: 7 }],
    events: [{ app: 'A', plan: 'Monthly · 1 Month', date: '2026-10-20', kind: 'trial_start', n: 2 }],
    today,
  });
  const c = f.plans[0].conversion.rate, r = f.plans[0].renewal.rate;
  assert.ok(Math.abs(f.months[0].expected - 2 * c * 10) < 1e-9, 'both convert on Oct 27');
  assert.ok(Math.abs(f.months[1].expected - 2 * c * r * 10) < 1e-9, 'first renewal in November');
  assert.equal(f.plans[0].knownTrials, 2);
});

test('forecast: billing retries recover at half, per-app totals add up', () => {
  const f = forecast({
    plans: [
      { app: 'A', plan: 'Monthly · 1 Month', duration: '1 Month', months: 1, paid: 0, trial: 0, retry: 2, proceedsUsd: 10, mrr: 0 },
      { app: 'B', plan: 'Monthly · 1 Month', duration: '1 Month', months: 1, paid: 1, trial: 0, retry: 0, proceedsUsd: 5, mrr: 5 },
    ],
    events: [], today,
  });
  assert.ok(f.byApp.A > 0 && f.byApp.B > 0);
  assert.ok(Math.abs(f.byApp.A + f.byApp.B - f.total) < 1e-9);
  assert.ok(Math.abs(f.months[1].expected - (f.months[1].byApp.A + f.months[1].byApp.B)) < 1e-9);
  assert.ok(f.next30 <= f.next90 && f.next90 <= f.total);
});

test('optInEstimate needs enough downloads and stays within 1–100%', () => {
  assert.equal(optInEstimate({ installs: 5, downloads: 10 }), null);
  assert.equal(optInEstimate({ installs: 25, downloads: 100 }), 0.25);
  assert.equal(optInEstimate({ installs: 500, downloads: 100 }), 1);
  assert.equal(optInEstimate({ installs: 0, downloads: 100 }), 0.01);
});

test('lifetimeSwitches pairs a cancellation with a lifetime purchase in the same country within the window', async () => {
  const { lifetimeSwitches, lifetimeProducts } = await import('./subscriptions.mjs');
  const r = lifetimeSwitches({
    cancels: [
      { date: '2026-10-10', plan: 'Monthly · 1 Month', country: 'US', n: 2 },
      { date: '2026-10-12', plan: 'Yearly · 1 Year', country: 'DE', n: 1 },
      { date: '2026-10-20', plan: 'Monthly · 1 Month', country: 'US', n: 1 },
    ],
    purchases: [
      { date: '2026-10-11', country: 'US', product: 'lifetime', n: 1 }, // explains one of the two US cancels on the 10th
      { date: '2026-10-18', country: 'DE', product: 'lifetime', n: 1 }, // DE cancel on the 12th is 6 days away: churn
      { date: '2026-10-30', country: 'US', product: 'lifetime', n: 1 }, // too late for the 20th
    ],
    windowDays: 3,
  });
  assert.equal(r.switched, 1);
  assert.equal(r.churned, 3);
  assert.deepEqual(r.byPlan, { 'Monthly · 1 Month': { switched: 1, churned: 2 }, 'Yearly · 1 Year': { switched: 0, churned: 1 } });
  assert.equal(r.matches.length, 1);
  assert.equal(r.matches[0].purchased, '2026-10-11');
  // a purchase explains at most one cancellation
  const r2 = lifetimeSwitches({ cancels: [{ date: '2026-10-10', plan: 'P', country: 'FR', n: 1 }, { date: '2026-10-11', plan: 'P', country: 'FR', n: 1 }], purchases: [{ date: '2026-10-10', country: 'FR', product: 'x', n: 1 }] });
  assert.equal(r2.switched, 1); assert.equal(r2.churned, 1);
  assert.deepEqual([...lifetimeProducts([{ productId: 'app.sub.monthly', type: 'AUTO_RENEWABLE' }, { productId: 'app.lifetime', name: 'Lifetime', type: 'NON_CONSUMABLE' }, { productId: 'app.tip', name: 'Tip jar', type: 'CONSUMABLE' }], ['manual.sku'])].sort(), ['app.lifetime', 'manual.sku']);
});
