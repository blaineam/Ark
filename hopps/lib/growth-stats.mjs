// The arithmetic behind the sales loop (lib/growth.mjs). Pure functions, no database.
//
// Small apps have small numbers, so everything here is built to say "this proves nothing" easily:
//   • a test's length is fixed before it starts, from how much traffic the app really gets
//   • the variance is inflated by how much the app's daily rate already swings on its own
//   • a before/after result is corrected by what the other apps did in the same weeks
//   • only the planned end decides; before that a test can be stopped for harm, never called a win

export const Z90 = 1.6449;      // 90% interval, the level Apple's own page tests use
const Z_POWER = 0.8416;         // 80% chance of seeing the change if it is real
export const HARM_Z = -3;       // stop early only on this
export const MIN_SUCCESSES = 20; // per side: fewer and no verdict is given
export const MAX_WEEKS = 13;    // Apple ends a page test after 90 days

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const logit = (s, n) => Math.log((s + 0.5) / (n - s + 0.5));
const cellVar = (s, n) => 1 / (s + 0.5) + 1 / (n - s + 0.5);
// Purchases can outnumber the downloads of the same weeks, and a rate can't pass 1.
const cell = ({ s = 0, n = 0 } = {}) => { const N = Math.max(0, n); return { s: clamp(s, 0, N), n: N }; };

// A rate pulled towards what the other apps do; `weight` = how many visitors that guess is worth.
export const shrink = (s, n, prior, weight = 200) => (Math.max(0, s) + prior * weight) / (Math.max(0, n) + weight);

// How much more the daily rate moves than pure chance would (Pearson chi-square / df), 1 to 10.
export function dispersion(days) {
  const d = days.map(cell).filter((x) => x.n > 0);
  const n = d.reduce((t, x) => t + x.n, 0), s = d.reduce((t, x) => t + x.s, 0);
  if (d.length < 7 || !s || s === n) return 1;
  const p = s / n;
  const chi = d.reduce((t, x) => t + (x.s - x.n * p) ** 2 / (x.n * p * (1 - p)), 0);
  return clamp(chi / (d.length - 1), 1, 10);
}

// Visitors needed on each side to see `rate` become `rate * (1 + lift)`.
export function visitorsNeeded(rate, lift, phi = 1) {
  const p1 = clamp(rate, 1e-6, 0.999), p2 = clamp(rate * (1 + lift), 1e-6, 0.999);
  if (p1 === p2) return Infinity;
  return Math.ceil(phi * (Z90 + Z_POWER) ** 2 * (p1 * (1 - p1) + p2 * (1 - p2)) / (p2 - p1) ** 2);
}

// Whole weeks a test has to run (weekdays and weekends differ), at least two. `share` = the part of the
// visitors each side gets: 1 for before/after, 0.5 for Apple's page test with one alternative.
export function weeksNeeded({ rate, lift, visitorsPerDay, phi = 1, share = 1 }) {
  if (!(visitorsPerDay > 0) || !(rate > 0)) return Infinity;
  const days = visitorsNeeded(rate, lift, phi) / (visitorsPerDay * share);
  // Few visitors but a high rate still needs enough successes for a verdict.
  const forSuccesses = MIN_SUCCESSES / (visitorsPerDay * share * rate);
  return Math.max(2, Math.ceil(Math.max(days, forSuccesses) / 7));
}

// The smallest rise that `weeks` of this traffic could show. null = not even a doubling.
export function detectableLift({ rate, visitorsPerDay, phi = 1, share = 1, weeks = MAX_WEEKS }) {
  for (let lift = 0.05; lift <= 1.0001; lift += 0.05) if (weeksNeeded({ rate, lift, visitorsPerDay, phi, share }) <= weeks) return Number(lift.toFixed(2));
  return null;
}

// Compare after with before, minus what the control apps did. Each side is { s, n }.
//   lift = how much the rate changed, interval90 = where the true change probably lies.
export function compare({ before, after, controlBefore = null, controlAfter = null, phi = 1, controlPhi = 1 }) {
  const b = cell(before), a = cell(after);
  if (!b.n || !a.n) return { enough: false, reason: 'no visitors on one side' };
  let d = logit(a.s, a.n) - logit(b.s, b.n);
  let v = phi * (cellVar(a.s, a.n) + cellVar(b.s, b.n));
  const cb = cell(controlBefore || {}), ca = cell(controlAfter || {});
  const controlled = cb.s >= MIN_SUCCESSES && ca.s >= MIN_SUCCESSES;
  if (controlled) {
    d -= logit(ca.s, ca.n) - logit(cb.s, cb.n);
    v += controlPhi * (cellVar(ca.s, ca.n) + cellVar(cb.s, cb.n));
  }
  const se = Math.sqrt(v), base = b.s / b.n;
  const toLift = (x) => { const o = (b.s + 0.5) / (b.n - b.s + 0.5) * Math.exp(x); return (o / (1 + o)) / ((b.s + 0.5) / (b.n + 1)) - 1; };
  return {
    enough: b.s >= MIN_SUCCESSES && a.s >= MIN_SUCCESSES,
    reason: b.s >= MIN_SUCCESSES && a.s >= MIN_SUCCESSES ? null : `fewer than ${MIN_SUCCESSES} on one side`,
    controlled, z: d / se, before: base, after: a.s / a.n,
    lift: toLift(d), interval90: [toLift(d - Z90 * se), toLift(d + Z90 * se)],
  };
}

// keep | put_back | no_proof | running | stop. Without proof the original comes back, so changes that did
// nothing never pile up.
export function verdict(c, { ended, guard = null } = {}) {
  if (guard?.stop) return { verdict: 'stop', why: guard.why };
  if (!ended) return c.enough && c.z <= HARM_Z ? { verdict: 'stop', why: 'clearly worse before the planned end' } : { verdict: 'running', why: 'the planned end decides' };
  if (!c.enough) return { verdict: 'no_proof', why: `too few people to tell: ${c.reason}` };
  if (c.interval90[0] > 0) return { verdict: 'keep', why: 'better, and unlikely to be chance' };
  if (c.interval90[1] < 0) return { verdict: 'put_back', why: 'worse, and unlikely to be chance' };
  return { verdict: 'no_proof', why: 'the difference could be chance' };
}
