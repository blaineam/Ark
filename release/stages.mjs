#!/usr/bin/env node
// A release tag goes nowhere until every stage passed, in full, on exactly the tagged commit:
// lint, build, unit, qa, e2e, cross-device.
//
// .release.json says which workflow runs each stage:
//   "stages": {
//     "lint": [{ "workflow": "ci.yml", "jobs": "lint*", "always": true }],     a workflow that always tests everything
//     "qa":   [{ "workflow": "qa.yml", "jobs": "qa*" }],                       one that can also test only what changed
//     "e2e":  [{ "workflow": "fleet.yml", "inputs": {} }],                       one whose full run is asked for in its own words
//     "unit": [{ "inside": "release/build" }],     one that runs in the release's own run, before anything goes out
//     "cross-device": "why there is none yet"                                  said out loud in every release's summary
//   }
//
// A workflow that can run in part shows it in its title: only a run titled "Full run …" counts (run-name in the workflow).
// A partial run, a skipped stage, a cancelled one and one that is missing are not a pass. When the tagged commit has no
// full run yet, this starts one (workflow_dispatch, scope=full) and waits for it.
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { STAGES, forPrefix, stagesOf } from './config.mjs';

const glob = (p) => new RegExp(`^${String(p).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
const FULL = /^full run\b/i;

/** What one stage's checks say: 'pass', 'wait', 'none' (no full run yet) or a reason it failed. */
export function verdict(check, runs) {
  const mine = runs.filter((r) => r.path?.split('@')[0].endsWith(`/${check.workflow}`) && (check.always || FULL.test(r.display_title || r.name || '')))
    .sort((a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt);
  const run = mine[0];
  if (!run) return { state: 'none' };
  const re = glob(check.jobs ?? '*'), jobs = (run.jobs || []).filter((j) => re.test(j.name));
  const bad = jobs.find((j) => j.status === 'completed' && !['success', 'skipped', 'neutral'].includes(j.conclusion));
  if (bad) return { state: 'fail', why: `${bad.name} ${bad.conclusion}`, url: run.html_url };
  if (run.status !== 'completed' || jobs.some((j) => j.status !== 'completed')) return { state: 'wait', url: run.html_url };
  if (!jobs.length) return { state: 'fail', why: `no job like "${check.jobs ?? '*'}" ran`, url: run.html_url };
  const skipped = jobs.find((j) => j.conclusion !== 'success');
  if (skipped) return { state: 'fail', why: `${skipped.name} was skipped`, url: run.html_url };
  return { state: 'pass', url: run.html_url };
}

/** Several workflows may release one tag and all of them wait here. The oldest starts what is missing; the next steps in
 *  two minutes later if nothing started, and so on. `place` is this one's position in that line. */
export async function waitForStages({ stages, runsOf, start, sleep, say = () => {}, minutes = 330, every = 30, place = () => 0 }) {
  if (!stages) throw new Error('.release.json has no "stages", so nothing says what must pass before a release.');
  const unknown = Object.keys(stages).filter((s) => !STAGES.includes(s));
  if (unknown.length) throw new Error(`.release.json: unknown stage ${unknown.join(', ')}. They are ${STAGES.join(', ')}.`);
  const missing = STAGES.filter((s) => !stages[s] || Array.isArray(stages[s]) && !stages[s].length);
  if (missing.length) throw new Error(`.release.json says nothing about ${missing.join(', ')}. Name the workflow, or say why there is none.`);
  const absent = STAGES.filter((s) => typeof stages[s] === 'string').map((s) => ({ stage: s, why: stages[s] }));
  const all = STAGES.filter((s) => Array.isArray(stages[s])).flatMap((s) => stages[s].map((c) => ({ stage: s, ...c })));
  // The rehearsal proves for these that nothing goes out when their job fails.
  const inside = all.filter((c) => c.inside), checks = all.filter((c) => !c.inside);
  const started = new Set(), end = minutes * 60 / every;
  let last = '';
  for (let i = 0; ; i++) {
    const runs = await runsOf();
    const now = checks.map((c) => ({ ...c, ...verdict(c, runs) }));
    const failed = now.filter((c) => c.state === 'fail');
    if (failed.length) throw new Error(`Not released: ${failed.map((f) => `${f.stage} (${f.why})`).join(', ')}. ${failed[0].url ?? ''}`.trim());
    if (now.every((c) => c.state === 'pass')) return { passed: [...new Set(now.map((c) => c.stage))], absent, inside: [...new Set(inside.map((c) => c.stage))] };
    for (const c of now.filter((x) => x.state === 'none')) {
      if (started.has(c.workflow) || i * every < place(runs) * 120) continue;
      started.add(c.workflow);
      say(`${c.stage}: no full run on this commit yet, starting ${c.workflow}`);
      await start(c.workflow, c.always ? null : c.inputs ?? { scope: 'full' });
    }
    const line = now.filter((c) => c.state !== 'pass').map((c) => c.stage).filter((s, j, a) => a.indexOf(s) === j).join(', ');
    if (line !== last) { say(`waiting for ${line}`); last = line; }
    if (i >= end) throw new Error(`Not released: still waiting for ${line} after ${minutes} minutes.`);
    await sleep(every * 1000);
  }
}

export async function main(env = process.env, fetch = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const api = async (path, init) => {
    const r = await fetch(`${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}${path}`, { ...init,
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
    if (!r.ok) throw Object.assign(new Error(`GitHub ${init?.method ?? 'GET'} ${path.split('?')[0]}: ${r.status} ${(await r.text()).slice(0, 200)}`), { status: r.status });
    return r.status === 204 ? null : r.json();
  };
  const tag = env.TAG;
  // The commit under the tag, which is not always the one this run started from (a run by hand names its tag).
  const { sha } = await api(`/commits/${encodeURIComponent(`tags/${tag}`)}`).catch((e) => { throw e.status === 404 || e.status === 422 ? new Error(`there is no tag ${tag}`) : e; });
  const read = async (path) => {
    const file = await api(`/contents/${path}?ref=${sha}`).catch((e) => { if (e.status === 404) return null; throw e; });
    return file && JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
  };
  const cfg = forPrefix(await read('.release.json') ?? {}, env.PREFIX);
  cfg.stages = stagesOf(cfg, cfg.stages === 'pipeline' ? await read('.github/pipeline.json') : null);
  let line = [];
  const runsOf = async () => {
    for (let tries = 0; ; tries++) {
      try {
        const { workflow_runs: runs = [] } = await api(`/actions/runs?head_sha=${sha}&per_page=100`);
        const wanted = new Set(Object.values(cfg.stages ?? {}).filter(Array.isArray).flat().map((c) => c.workflow));
        line = runs.filter((r) => r.head_branch === tag && r.status !== 'completed' && !wanted.has(r.path?.split('@')[0].split('/').pop())).map((r) => Number(r.id)).sort((a, b) => a - b);
        const mine = runs.filter((r) => String(r.id) !== env.GITHUB_RUN_ID && wanted.has(r.path?.split('@')[0].split('/').pop()));
        return await Promise.all(mine.map(async (r) => {
          const jobs = [];
          for (let page = 1; ; page++) { const p = await api(`/actions/runs/${r.id}/jobs?per_page=100&page=${page}`); jobs.push(...p.jobs); if (p.jobs.length < 100) break; }
          return { ...r, jobs };
        }));
      } catch (e) { if (tries >= 4 || e.status && e.status < 500 && e.status !== 429) throw e; await sleep(10_000 * (tries + 1)); }
    }
  };
  const start = (workflow, inputs) => api(`/actions/workflows/${workflow}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: `refs/tags/${tag}`, ...(inputs ? { inputs } : {}) }) });
  const { passed, absent, inside } = await waitForStages({ stages: cfg.stages, runsOf, start, sleep, place: () => Math.max(0, line.indexOf(Number(env.GITHUB_RUN_ID))), say: (m) => console.log(m), minutes: Number(env.MINUTES || 330) });
  const lines = [`${tag} is ${sha.slice(0, 8)}.`, ...(passed.length ? [`Passed in full on it: ${passed.join(', ')}.`] : []),
    ...(inside.length ? [`Still to pass inside this release, before anything goes out: ${inside.join(', ')}.`] : []), ...absent.map((a) => `Not run, ${a.stage}: ${a.why}`)];
  console.log(lines.join('\n'));
  for (const a of absent) console.log(`::warning title=Stage not set up::${a.stage}: ${a.why}`);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, lines.map((l) => `- ${l}`).join('\n') + '\n');
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => { console.error(`::error title=Release stages::${e.message}`); process.exit(1); });
}
