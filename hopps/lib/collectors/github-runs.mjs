// What GitHub's test machines are doing for each app right now, for the QA cards: every test run that waits, runs or has
// just ended, test group by test group, with a link. Results of finished runs reach the cards' suites through github-qa.mjs;
// this only shows progress, so nothing here makes a card green or red.
import { kvGet, kvSet, putSnapshot } from '../db.mjs';
import { isTestRun, namedFor } from './github-qa.mjs';
import { ghApi, remoteOf, needs as ghNeeds } from './security.mjs';

export const meta = { name: 'github-runs', label: 'GitHub test progress', everyMinutes: 3 };
export const needs = ghNeeds;

const HOURS = 48, MAX = 6;
const str = (v, n) => (typeof v === 'string' ? v.replace(/[\x00-\x1F]+/g, ' ').trim().slice(0, n) : null);
const ACTIVE = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);

/** waiting | running | passed | failed | stopped | skipped */
export const stateOf = (x) => (x.status === 'in_progress' ? 'running' : x.status !== 'completed' ? 'waiting' : x.conclusion === 'success' ? 'passed' : x.conclusion === 'skipped' || x.conclusion === 'neutral' ? 'skipped' : x.conclusion === 'cancelled' ? 'stopped' : 'failed');

/** The runs worth showing: everything still going, and the newest finished run of each workflow in the last two days. */
export function pick(runs, repo, now = Date.now(), named = []) {
  const shown = new Set(), out = [];
  for (const r of runs.filter((x) => isTestRun(x, repo, named)).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))) {
    const live = ACTIVE.has(r.status);
    if (!live && (shown.has(r.path) || now - Date.parse(r.updated_at) > HOURS * 3600_000)) continue;
    shown.add(r.path); out.push(r);
  }
  return out.slice(0, MAX);
}

export function shape(run, jobs, repo) {
  const groups = jobs.slice(0, 60).map((j) => ({ name: str(j.name, 80), state: stateOf(j), mac: (j.labels || []).some((l) => /^(macos|xcode)/i.test(l)), id: Number(j.id) || null })).filter((j) => j.name && j.state !== 'skipped');
  let state = stateOf(run);
  // GitHub calls a run "in progress" once one job has started, also while all the others still wait.
  if (state === 'running' && groups.length && !groups.some((g) => g.state === 'running')) state = 'waiting';
  return { id: Number(run.id), name: str(run.name, 80), branch: str(run.head_branch, 80), commit: str(run.head_sha, 40), state, attempt: Number(run.run_attempt) || 1, startedAt: run.run_started_at || run.created_at, endedAt: run.status === 'completed' ? run.updated_at : null, url: `https://github.com/${repo}/actions/runs/${Number(run.id)}`, groups };
}

const before = () => { try { return JSON.parse(kvGet('github-runs') || '{}'); } catch { return {}; } };

export async function collect({ cfg, apps, api = ghApi, repoOf = remoteOf, clock = Date.now }) {
  if (cfg.qa?.github === false) return 'off (qa.github)';
  const old = before(), out = {}; let live = 0, looked = 0, problem = null;
  for (const a of apps.filter((x) => !x.ignore && !x.archived && x.name !== 'Archived')) {
    const repo = await repoOf(a);
    if (!repo) continue;
    try {
      if (problem) throw new Error(problem);
      const r = await api(`repos/${repo}/actions/runs?per_page=40&exclude_pull_requests=true`);
      if (r.status !== 200) { if (/rate limit/i.test(r.message || '')) throw new Error(problem = 'GitHub asked to slow down'); continue; }
      looked++;
      const runs = [];
      for (const run of pick(r.body.workflow_runs || [], repo, clock(), namedFor(cfg, a.name))) {
        const known = old.apps?.[a.name]?.runs?.find((x) => x.id === run.id && x.attempt === (run.run_attempt || 1));
        if (known?.endedAt && run.status === 'completed') { runs.push(known); continue; }   // it has ended: its groups don't change any more
        const j = await api(`repos/${repo}/actions/runs/${Number(run.id)}/jobs?per_page=60`);
        if (j.status !== 200) throw new Error(/rate limit/i.test(j.message || '') ? (problem = 'GitHub asked to slow down') : `GitHub answered ${j.status}`);
        runs.push(shape(run, j.body.jobs || [], repo));
      }
      live += runs.filter((x) => !x.endedAt).length;
      if (runs.length) out[a.name] = { at: new Date(clock()).toISOString(), runs };
    } catch { if (old.apps?.[a.name]) out[a.name] = old.apps[a.name]; }   // what was read last stays, with its time
  }
  const next = { apps: out };
  kvSet('github-runs', JSON.stringify(next)); putSnapshot('soren', '_qa', 'github', next);
  return `${looked} repositories · ${live} ${live === 1 ? 'run' : 'runs'} waiting or running${problem ? ` · ${problem}` : ''}`;
}
