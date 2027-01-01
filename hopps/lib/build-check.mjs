// Did the code of a build pass its tests? A build is judged by the suites its app needs for a release
// (release.requireGreen in soren.config.mjs) and by stored results only, wherever each ran: this Mac, GitHub, a test VM.
// A result counts for the build when it tested the same app code (lib/same-code.mjs), and the newest such result speaks.
// Whatever has none is named. Nothing here turns green without a result behind it.
//
// Which commit a build was made from is written down by `soren build` (~/.soren/builds/<app>.json).
import { differing } from './same-code.mjs';

const ACTIVE = /WAITING_FOR_REVIEW|IN_REVIEW|PENDING_|PROCESSING/, LIVE = /READY_FOR_SALE|READY_FOR_DISTRIBUTION|ACCEPTED/;
const order = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
const is = (b, v) => b.version === v.version && (v.build == null || String(b.build) === String(v.build));

/** The build to judge: the one with the store, else the one on sale, else the newest written down. `next`: a newer one that
 *  hasn't gone to the store. `unknown`: the store has a build nobody wrote a commit down for. */
export function pick(builds = [], versions = []) {
  const l = [...builds].sort((a, b) => order(a.version, b.version) || order(a.build, b.build)), newest = l[l.length - 1] || null;
  for (const [at, re] of [['store', ACTIVE], ['live', LIVE]]) {
    const v = versions.filter((x) => re.test(x.state || '') && /IOS|MAC|TV|VISION/.test(x.platform || '')).sort((a, b) => order(b.version, a.version))[0];
    if (!v) continue;
    const b = l.filter((x) => versions.some((y) => re.test(y.state || '') && is(x, y))).pop();
    if (b) return { build: b, at, next: newest !== b ? newest : null, unknown: null };
    // On sale with nothing written down: normal for a version from before this existed.
    if (at === 'store') return { build: newest, at: null, next: null, unknown: { version: v.version, build: v.build } };
  }
  return { build: newest, at: null, next: null, unknown: null };
}

/** results: [{ name, state, commit, endedAt, host, summary }] → { state, checks: [{ name, state, … }], also }.
 *  state: pass | fail | error | missing. `also`: suites the release doesn't need that failed last on this very code. */
export async function check({ dir, commit, results, required, counts = {}, tests = [], diff = differing }) {
  const memo = new Map(), same = async (c) => { if (!memo.has(c)) memo.set(c, c ? await diff(dir, c, commit, tests) : null); return memo.get(c); };
  const newest = (l) => [...l].sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt))), ran = results.filter((r) => ['pass', 'fail', 'error'].includes(r.state));
  const own = async (names) => { const l = newest(ran.filter((r) => names.includes(r.name))); for (const r of l) if ((await same(r.commit))?.length === 0) return { hit: r }; return { last: l[0] || null }; };
  const show = (r) => ({ at: r.endedAt, commit: r.commit || null, host: r.host || null, summary: r.summary || '', as: r.name });
  const checks = [], used = new Set();
  for (const name of required) {
    const names = [name, ...(counts[name] || [])]; names.forEach((n) => used.add(n));
    const { hit, last } = await own(names);
    if (hit) checks.push({ name, state: hit.state, ...show(hit), ...(hit.tail ? { tail: hit.tail } : {}) });
    else { const files = last && (await same(last.commit)); checks.push({ name, state: 'missing', last: last ? { ...show(last), state: last.state, differs: files ? { n: files.length, files: files.slice(0, 3) } : null } : null }); }
  }
  const also = [];
  for (const name of new Set(ran.map((r) => r.name))) if (!used.has(name)) { const { hit } = await own([name]); if (hit && hit.state !== 'pass') also.push({ name, state: hit.state, ...show(hit) }); }
  const has = (k) => checks.some((c) => c.state === k);
  return { state: !checks.length ? 'missing' : has('fail') ? 'fail' : has('error') ? 'error' : has('missing') ? 'missing' : 'pass', checks, also };
}
