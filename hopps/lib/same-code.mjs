// Was a passing suite run on the code the app has now? Results of different machines and days count together only when
// they tested the same version. The version that counts is the newest commit anything was tested on. An older commit still
// counts when nothing but notes, pictures, tests or the test setup changed since; a commit this checkout doesn't know doesn't.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const SHA = /^[0-9a-f]{7,40}$/i;
const ASIDE = /(^|\/)(\.github|docs?|marketing|screenshots?|fastlane|[^/]*tests?|__tests__)\/|\.(md|txt|png|jpe?g|gif|webp|mp4|mov)$|(^|\/)(soren|rocket)\.config\.[a-z]+$|(^|\/)(LICENSE|\.gitignore)$/i;
const git = (dir) => async (...args) => (await exec('git', args, { cwd: dir, timeout: 20_000, maxBuffer: 1 << 24 })).stdout;
const cache = new Map();
const once = async (key, make) => { if (!cache.has(key)) { if (cache.size > 5000) cache.clear(); const v = await make().catch(() => undefined); if (v === undefined) return undefined; cache.set(key, v); } return cache.get(key); };

/** Has the app's code moved on since `suite` failed (or gave no result)? Then the result is an older one, and says nothing
 *  about the code of today. True when a test run is waiting or running on other code, or a branch went on from that commit
 *  with changes to the app itself. A run that repeats the same code changes nothing: that failure stands.
 *  live: [{ commit, branch, startedAt }], newest: the newest commit anything was tested on → { older, waiting } */
export async function movedOn(dir, suite, live = [], newest = null, run = dir && git(dir)) {
  const c = SHA.test(suite.commit || '') ? suite.commit : null, differs = async (a, b) => once(`${dir} d ${a} ${b}`, async () => (await run('diff', '--name-only', a, b, '--')).split('\n').filter(Boolean).every((f) => ASIDE.test(f))).then((same) => same !== true);
  for (const r of live) {
    if (!(Date.parse(r.startedAt) > Date.parse(suite.endedAt))) continue;
    // A workflow on a branch of its own (…-parallel) tests another branch than it names.
    const rc = SHA.test(r.commit || '') && !/(^|[-/])parallel$/.test(r.branch || '') ? r.commit : null;
    if (!c || !rc || (c !== rc && (!run || (await differs(c, rc))))) return { older: true, waiting: true };
  }
  if (!c || !run) return { older: false, waiting: false };
  // Branches of tools and try-outs go on from every commit; only real work counts.
  const tips = (await run('for-each-ref', `--contains=${c}`, '--sort=-committerdate', '--count=40', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes').catch(() => '')).split('\n')
    .map((l) => l.split(' ')).filter(([x, ref]) => SHA.test(x) && !/(^|\/)(dependabot|claude|tmp|probe|try)[-/]|\/HEAD$/.test(ref || '')).map(([x]) => x);
  for (const t of new Set([newest, ...tips].filter((x) => x && x !== c))) if (await differs(c, t)) return { older: true, waiting: false };
  return { older: false, waiting: false };
}

/** suites: [{ name, state, commit, endedAt }] → { commit, older: [names of passing suites that tested other code] } */
export async function olderPasses(dir, suites, run = dir && git(dir)) {
  const known = suites.filter((s) => SHA.test(s.commit || ''));
  if (!run || new Set(known.map((s) => s.commit)).size < 2) return { commit: known[0]?.commit || null, older: [] };
  const time = {};
  for (const c of new Set(known.map((s) => s.commit))) time[c] = await once(`${dir} t ${c}`, async () => Number(await run('log', '-1', '--format=%ct', c, '--')));
  // Nothing to order by: the newest result names the version.
  const dated = known.filter((s) => time[s.commit]), newest = (dated.length ? dated.reduce((a, b) => (time[b.commit] > time[a.commit] ? b : a)) : known.reduce((a, b) => (b.endedAt > a.endedAt ? b : a))).commit;
  const older = [];
  for (const s of known.filter((x) => x.state === 'pass' && x.commit !== newest)) {
    const same = await once(`${dir} d ${s.commit} ${newest}`, async () => (await run('diff', '--name-only', s.commit, newest, '--')).split('\n').filter(Boolean).every((f) => ASIDE.test(f)));
    if (same !== true) older.push(s.name);
  }
  return { commit: newest, older };
}

// A commit this checkout hasn't seen (its branch is gone, or was pushed from elsewhere) is asked for twice a day, a
// few at a time. It only adds to the checkout's store: no branch, no tag and no file moves.
const asked = new Map(), AGAIN = 12 * 3600_000, FEW = 12;
async function has(dir, c, run) {
  const there = () => run('cat-file', '-e', `${c}^{commit}`).then(() => true, () => false);
  if (await there()) return true;
  const t = Date.now(), key = `${dir} ${c}`;
  if (c.length < 40 || t - (asked.get(key) || 0) < AGAIN || [...asked].filter(([k, at]) => k.startsWith(`${dir} `) && t - at < 1800_000).length >= FEW) return false;
  asked.set(key, t);
  await run('fetch', '--quiet', '--no-tags', '--no-write-fetch-head', 'origin', c).catch(() => {});
  return there();
}
/** Which files of the app itself differ between two commits → [] when the app's code is the same, null when it can't be
 *  told. `tests`: paths of this app that hold only tests or test tools, besides the usual ones. */
export async function differing(dir, a, b, tests = [], run = dir && git(dir)) {
  if (!SHA.test(a || '') || !SHA.test(b || '')) return null;
  if (a === b) return [];
  if (!run || !(await has(dir, a, run)) || !(await has(dir, b, run))) return null;
  const files = await once(`${dir} f ${a} ${b}`, async () => (await run('diff', '--name-only', a, b, '--')).split('\n').filter(Boolean));
  return files ? files.filter((f) => !ASIDE.test(f) && !tests.some((t) => f === t || f.startsWith(t.endsWith('/') ? t : `${t}/`))) : null;
}
