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
