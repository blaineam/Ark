// Brings the test runs GitHub did into ~/.soren, where every QA card reads from, so a green run there shows without
// anyone linking it. It looks at each app's own repository (found from its checkout) for finished runs of its test
// workflows, on any branch but the ones for trying things out, whatever the workflow is called.
//
//   • A run that uploads Soren's results (artifacts named soren-results-*) is taken suite by suite.
//   • A run without them counts job by job, as "GitHub: <job>", or as the suite named in qa.githubJobs.
//
// Only runs of the repository's own code count (a push, a schedule, one started by hand), never a pull request. A run
// that was cancelled says nothing. The files are data from a test run: known fields only, checked and trimmed.
// Off with "qa": { "github": false }.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { kvGet, kvSet } from '../db.mjs';
import { ghApi, remoteOf, needs as ghNeeds } from './security.mjs';
import { configuredSuites, sorenName } from './soren.mjs';

const exec = promisify(execFile);
export const meta = { name: 'github-qa', label: 'QA runs on GitHub', everyMinutes: 15 };
const DIR = process.env.SOREN_CONFIG_DIR || join(homedir(), '.soren');
export const needs = async () => (existsSync(DIR) ? ghNeeds() : 'Soren is not on this node (it runs on the Mac)');

const DAYS = 14, KEEP = 200;
const OWN = new Set(['push', 'schedule', 'workflow_dispatch']);
const TESTS = /(^|[/-])(tests?|qa|pipeline|unit|ui-tests?|full(-run)?|checks)([-.]|$)/i;
const TRYOUT = /^(claude|tmp|dependabot|probe)[/-]|(^|[/-])(probe|try|tmp)([/-]|$)/i;
const str = (v, n) => (typeof v === 'string' ? v.replace(/[\x00-\x1F]+/g, ' ').trim().slice(0, n) : null);
const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';

const fileOf = (run) => String(run.path || '').split('/').pop().split('@')[0];
/** A test run of the repository's own code, finished or not. */
export const isTestRun = (run, repo) => OWN.has(run.event) && String(run.head_repository?.full_name).toLowerCase() === repo.toLowerCase() && TESTS.test(fileOf(run)) && !TRYOUT.test(run.head_branch || '');
/** Is this a run whose results the cards should hold? */
export const counts = (run, repo) => isTestRun(run, repo) && run.status === 'completed' && ['success', 'failure', 'timed_out'].includes(run.conclusion);

function coverageOf(c) {
  const targets = (Array.isArray(c?.targets) ? c.targets : []).slice(0, 200).map((t) => ({ name: str(t?.name, 120), covered: num(t?.covered), executable: num(t?.executable) })).filter((t) => t.name && t.executable > 0 && t.covered <= t.executable);
  const covered = targets.reduce((a, t) => a + t.covered, 0), executable = targets.reduce((a, t) => a + t.executable, 0);
  return targets.length ? { percent: Math.round((covered / executable) * 1000) / 10, covered, executable, targets } : null;
}

/** Soren's own result files of one run → suites. A suite split over jobs passes only when every part is there and passed. */
export function fromFiles(files, defs = []) {
  const parts = new Map();
  for (const f of files) for (const s of (Array.isArray(f?.suites) ? f.suites : []).slice(0, 200)) {
    if (!/^[\w .:+-]{1,80}$/.test(s?.name || '')) continue;
    (parts.get(s.name) || parts.set(s.name, []).get(s.name)).push(s);
  }
  return [...parts].map(([name, l]) => {
    const of = Math.max(1, ...l.map((s) => num(s.shard?.of))), seen = new Set(l.map((s) => num(s.shard?.index)));
    const missing = of > 1 ? of - [...Array(of).keys()].filter((i) => seen.has(i + 1)).length : 0, bad = l.find((s) => s.ok !== true && s.skipped !== true);
    const sums = l.map((s) => /(\d+) tests, (\d+) failed/.exec(String(s.summary))), add = (i) => sums.reduce((a, m) => a + Number(m[i]), 0);
    const def = defs.find((d) => d.name === name), cov = of === 1 ? coverageOf(l[0].coverage) : null;
    return { name, type: def?.type || null, description: def?.description || null, destination: str(l[0].destination, 200), ok: !missing && !bad && l.some((s) => s.ok === true), skipped: l.every((s) => s.skipped === true),
      ms: l.reduce((a, s) => a + num(s.ms), 0), summary: `${missing ? `${missing} of ${of} parts have no result` : of > 1 && sums.every(Boolean) ? `${add(1)} tests, ${add(2)} failed` : str((bad || l[0]).summary, 300) || ''} (on GitHub)`, ...(cov ? { coverage: cov } : {}), ...(bad?.tail ? { tail: str(bad.tail, 2000) } : {}) };
  });
}

/** A run without result files: one line per job that ran. `map` = { "job name": "suite" }. */
export function fromJobs(jobs, map = {}) {
  return jobs.filter((j) => ['success', 'failure', 'timed_out'].includes(j.conclusion)).slice(0, 100).map((j) => {
    const name = str(j.name, 70), ok = j.conclusion === 'success', ms = Date.parse(j.completed_at) - Date.parse(j.started_at);
    return { name: (Object.hasOwn(map, name) && str(map[name], 80)) || `GitHub: ${name}`, type: null, description: null, destination: null, ok, skipped: false, ms: num(ms),
      summary: ok ? 'passed (on GitHub)' : `${j.conclusion === 'timed_out' ? 'ran out of time' : `failed at "${str((j.steps || []).find((s) => s.conclusion === 'failure')?.name, 80) || 'a step'}"`} (on GitHub)` };
  });
}

// A run started by hand can test another branch than the one it was started on: Soren's file says which commit it was. A
// workflow kept on a branch of its own (…-parallel) never tests that branch, so its commit says nothing.
const commitOf = (run, first) => (/^[0-9a-f]{40}$/.test(first.commit || '') ? first.commit : /(^|[-/])parallel$/.test(run.head_branch || '') ? null : str(run.head_sha, 40));
export const toRecord = (project, run, suites, first = {}) => ({ project, kind: 'github', ok: suites.every((s) => s.ok || s.skipped), startedAt: new Date(run.run_started_at || run.created_at).toISOString(), endedAt: new Date(run.updated_at).toISOString(),
  host: 'github', githubRun: run.id, branch: str(run.head_branch, 100), commit: commitOf(run, first), os: str(first.os, 20), osBuild: str(first.osBuild, 20), xcode: str(first.xcode, 40), suites });

export async function save(record, dir = DIR) {
  const s = slug(record.project), put = async (p, o) => { await mkdir(join(p, '..'), { recursive: true }); const t = `${p}.${process.pid}.tmp`; await writeFile(t, JSON.stringify(o, null, 2)); await rename(t, p); };
  await put(join(dir, 'runs', s, `${record.endedAt.replace(/[:.]/g, '-')}.json`), record);
  const latest = join(dir, 'latest', `${s}.json`), cur = await readFile(latest, 'utf8').then(JSON.parse).catch(() => null);
  if (!cur || String(cur.endedAt) < record.endedAt) await put(latest, record);
}

async function download(repo, id) {
  const tmp = await mkdtemp(join(tmpdir(), 'hopps-qa-'));
  try {
    await exec('gh', ['run', 'download', String(id), '-R', repo, '-D', tmp, '-p', 'soren-results-*'], { timeout: 180_000, maxBuffer: 1 << 24 });
    const files = [];
    for (const d of await readdir(tmp)) { const f = join(tmp, d, 'soren-results.json'); if ((await stat(f).catch(() => null))?.size < 20e6) files.push(await readFile(f, 'utf8').then(JSON.parse).catch(() => null)); }
    return files.filter(Boolean);
  } catch { throw new Error('its results could not be downloaded'); // gh's own message holds a signed address
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

export async function collect({ cfg, apps, api = ghApi, fetchFiles = download, dir = DIR, log = () => {}, repoOf = remoteOf, clock = Date.now }) {
  if (cfg.qa?.github === false) return 'off (qa.github)';
  let done = []; try { done = JSON.parse(kvGet('github-qa-seen') || '[]'); } catch { /* start over */ }
  const seen = new Set(done), since = new Date(clock() - DAYS * 86400_000).toISOString().slice(0, 10); let taken = 0, failed = 0, looked = 0;
  for (const a of apps.filter((x) => !x.ignore && !x.archived && x.name !== 'Archived')) {
    const project = await sorenName(a), repo = project && (await repoOf(a));
    if (!repo) continue;
    const r = await api(`repos/${repo}/actions/runs?status=completed&created=%3E%3D${since}&per_page=60`);
    if (r.status !== 200) { if (/rate limit/i.test(r.message || '')) { failed++; break; } continue; }
    looked++;
    // Oldest first: the newest result of each suite is the one that stays on the card. GitHub lists the newest first.
    const runs = (r.body.workflow_runs || []).filter((x) => counts(x, repo)), newest = new Map(runs.map((x) => [fileOf(x), x.id]).reverse());
    for (const run of runs.reverse()) {
      const key = `${run.id}.${run.run_attempt || 1}`;
      if (seen.has(key)) continue;
      try {
        const art = await api(`repos/${repo}/actions/runs/${Number(run.id)}/artifacts?per_page=100`);
        if (art.status !== 200) throw new Error('its files could not be listed');
        const has = (art.body.artifacts || []).some((x) => !x.expired && /^soren-results-/.test(x.name)), defs = (await configuredSuites(a).catch(() => null)) || [];
        const files = has ? await fetchFiles(repo, run.id) : [];
        let suites = fromFiles(files, defs);
        // Counted by job, only the newest run of each workflow speaks: a job that was renamed since would stay red for good.
        if (!suites.length && newest.get(fileOf(run)) !== run.id) { seen.add(key); done.push(key); continue; }
        if (!suites.length) { const j = await api(`repos/${repo}/actions/runs/${Number(run.id)}/jobs?per_page=100`); if (j.status !== 200) throw new Error('its jobs could not be read'); suites = fromJobs(j.body.jobs || [], cfg.qa?.githubJobs?.[a.name]); }
        if (suites.length) { await save(toRecord(project, run, suites, files.find((f) => f.xcode) || files.find((f) => f.commit)), dir); taken++; log(`${a.name}: GitHub run ${run.id}, ${suites.filter((s) => s.ok).length} of ${suites.length} passed`); }
        seen.add(key); done.push(key);
      } catch (e) { failed++; log(`${a.name}: GitHub run ${run.id}: ${e.message}, tried again next time`); }
    }
  }
  kvSet('github-qa-seen', JSON.stringify(done.slice(-KEEP * 10)));
  return `${looked} repositories · ${taken} new ${taken === 1 ? 'run' : 'runs'}${failed ? ` · ${failed} to try again` : ''}`;
}
