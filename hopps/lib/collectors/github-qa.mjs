// Brings the test runs GitHub did into ~/.soren, where every QA card reads from, so a green run there shows without
// anyone linking it. It looks at each app's own repository (found from its checkout) for finished runs of its test
// workflows, on any branch but the ones for trying things out, whatever the workflow is called.
//
//   • A run that uploads Soren's results (artifacts named soren-results…) is taken suite by suite.
//   • Every job that no such file covers counts as "GitHub: <job>", or as the suite named in qa.githubJobs.
//
// Only runs of the repository's own code count (a push, a schedule, one started by hand), never a pull request. A run
// that was stopped still counts for the jobs that had finished by then; the ones it cut off say nothing. The files are data from a test run: known fields only, checked and trimmed.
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

const DAYS = 14, KEEP = 200, AT_ONCE = 150, SEEN = 'github-qa-seen-2';
const OWN = new Set(['push', 'schedule', 'workflow_dispatch']);
const TESTS = /(^|[/-])(tests?|qa|pipeline|unit|ui-tests?|full(-run)?|checks)([-.]|$)/i;
const TRYOUT = /^(claude|tmp|dependabot|probe)[/-]|(^|[/-])(probe|try|tmp)([/-]|$)/i;
const str = (v, n) => (typeof v === 'string' ? v.replace(/[\x00-\x1F]+/g, ' ').trim().slice(0, n) : null);
const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';

const fileOf = (run) => String(run.path || '').split('/').pop().split('@')[0];
/** A test run of the repository's own code, finished or not. `named`: workflow files that count whatever they are called and
 *  on any branch (qa.githubWorkflows), for an app whose release tests run on branches of their own. */
export const isTestRun = (run, repo, named = []) => OWN.has(run.event) && String(run.head_repository?.full_name).toLowerCase() === repo.toLowerCase() && (named.includes(fileOf(run)) || (TESTS.test(fileOf(run)) && !TRYOUT.test(run.head_branch || '')));
export const namedFor = (cfg, app) => { const l = cfg?.qa?.githubWorkflows?.[app]; return Array.isArray(l) ? l : []; };
/** Is this a run whose results the cards should hold? */
export const counts = (run, repo, named) => isTestRun(run, repo, named) && run.status === 'completed' && ['success', 'failure', 'timed_out', 'cancelled'].includes(run.conclusion);

function coverageOf(c) {
  const targets = (Array.isArray(c?.targets) ? c.targets : []).slice(0, 200).map((t) => ({ name: str(t?.name, 120), covered: num(t?.covered), executable: num(t?.executable) })).filter((t) => t.name && t.executable > 0 && t.covered <= t.executable);
  const covered = targets.reduce((a, t) => a + t.covered, 0), executable = targets.reduce((a, t) => a + t.executable, 0);
  return targets.length ? { percent: Math.round((covered / executable) * 1000) / 10, covered, executable, targets } : null;
}

/** Soren's own result files of one run → suites. A suite split over jobs passes only when every part is there and passed.
 *  `cut`: the run was stopped, so a missing part or a suite that broke off without a failed test says nothing. */
export function fromFiles(files, defs = [], cut = false) {
  const parts = new Map();
  for (const f of files) for (const s of (Array.isArray(f?.suites) ? f.suites : []).slice(0, 200)) {
    if (!/^[\w .:+-]{1,80}$/.test(s?.name || '')) continue;
    (parts.get(s.name) || parts.set(s.name, []).get(s.name)).push({ ...s, at: f.at });
  }
  return [...parts].flatMap(([name, l]) => {
    const of = Math.max(1, ...l.map((s) => num(s.shard?.of))), seen = new Set(l.map((s) => num(s.shard?.index)));
    const missing = of > 1 ? of - [...Array(of).keys()].filter((i) => seen.has(i + 1)).length : 0, bad = l.find((s) => s.ok !== true && s.skipped !== true);
    if (cut && (missing || (bad && !/[1-9]\d* failed/.test(String(bad.summary))))) return [];
    const sums = l.map((s) => /(\d+) tests, (\d+) failed/.exec(String(s.summary))), add = (i) => sums.reduce((a, m) => a + Number(m[i]), 0);
    const def = defs.find((d) => d.name === name), cov = of === 1 ? coverageOf(l[0].coverage) : null;
    const at = l.map((s) => s.at).filter(Boolean).sort().pop();
    return { name, ...(at ? { endedAt: at } : {}), type: def?.type || null, description: def?.description || null, destination: str(l[0].destination, 200), ok: !missing && !bad && l.some((s) => s.ok === true), skipped: l.every((s) => s.skipped === true),
      ms: l.reduce((a, s) => a + num(s.ms), 0), summary: `${missing ? `${missing} of ${of} parts have no result` : of > 1 && sums.every(Boolean) ? `${add(1)} tests, ${add(2)} failed` : str((bad || l[0]).summary, 300) || ''} (on GitHub)`, ...(cov ? { coverage: cov } : {}), ...(bad?.tail ? { tail: str(bad.tail, 2000) } : {}) };
  });
}

/** Is this result file the one of that job? "soren-results-unit-app" is "app / unit / app"'s, a bare "soren-results" the job of Soren's own. */
const coversJob = (file, job) => { const f = file.replace(/^soren-results-?/, ''), j = slug(job); return f ? j === slug(f) || j.endsWith(`-${slug(f)}`) : /soren/i.test(job); };

/** A run without result files: one line per job that ran. `map` = { "job name": "suite" }. */
export function fromJobs(jobs, map = {}) {
  return jobs.filter((j) => ['success', 'failure', 'timed_out'].includes(j.conclusion)).slice(0, 100).map((j) => {
    const name = str(j.name, 70), ok = j.conclusion === 'success', ms = Date.parse(j.completed_at) - Date.parse(j.started_at);
    return { name: (Object.hasOwn(map, name) && str(map[name], 80)) || `GitHub: ${name}`, byJob: true, ...(Date.parse(j.completed_at) ? { endedAt: new Date(j.completed_at).toISOString() } : {}), type: null, description: null, destination: null, ok, skipped: false, ms: num(ms),
      summary: ok ? 'passed (on GitHub)' : `${j.conclusion === 'timed_out' ? 'ran out of time' : `failed at "${str((j.steps || []).find((s) => s.conclusion === 'failure')?.name, 80) || 'a step'}"`} (on GitHub)` };
  });
}

// A run started by hand can test another branch than the one it was started on: Soren's file says which commit it was. A
// workflow kept on a branch of its own (…-parallel) never tests that branch, so its commit says nothing.
const commitOf = (run, first) => (/^[0-9a-f]{40}$/.test(first.commit || '') ? first.commit : /(^|[-/])parallel$/.test(run.head_branch || '') ? null : str(run.head_sha, 40));
export const toRecord = (project, run, suites, first = {}) => ({ project, kind: 'github', ok: suites.every((s) => s.ok || s.skipped), startedAt: new Date(run.run_started_at || run.created_at).toISOString(), endedAt: new Date(run.updated_at).toISOString(),
  host: 'github', githubRun: run.id, workflow: str(fileOf(run), 100), branch: str(run.head_branch, 100), commit: commitOf(run, first), os: str(first.os, 20), osBuild: str(first.osBuild, 20), xcode: str(first.xcode, 40), suites });

export async function save(record, dir = DIR) {
  const s = slug(record.project), put = async (p, o) => { await mkdir(join(p, '..'), { recursive: true }); const t = `${p}.${process.pid}.tmp`; await writeFile(t, JSON.stringify(o, null, 2)); await rename(t, p); };
  await put(join(dir, 'runs', s, `${record.endedAt.replace(/[:.]/g, '-')}.json`), record);
  const latest = join(dir, 'latest', `${s}.json`), cur = await readFile(latest, 'utf8').then(JSON.parse).catch(() => null);
  if (!cur || String(cur.endedAt) < record.endedAt) await put(latest, record);
}

async function download(repo, id, times = {}) {
  const tmp = await mkdtemp(join(tmpdir(), 'hopps-qa-'));
  try {
    await exec('gh', ['run', 'download', String(id), '-R', repo, '-D', tmp, '-p', 'soren-results*'], { timeout: 180_000, maxBuffer: 1 << 24 });
    const files = [];
    for (const d of await readdir(tmp)) for (const n of ['soren-results.json', 'results.json']) { const f = join(tmp, d, n); if ((await stat(f).catch(() => null))?.size < 20e6) files.push(await readFile(f, 'utf8').then((t) => ({ ...JSON.parse(t), at: times[d] })).catch(() => null)); }
    return files.filter(Boolean);
  } catch { throw new Error('its results could not be downloaded'); // gh's own message holds a signed address
  } finally { await rm(tmp, { recursive: true, force: true }); }
}

export async function collect({ cfg, apps, api = ghApi, fetchFiles = download, dir = DIR, log = () => {}, repoOf = remoteOf, clock = Date.now }) {
  if (cfg.qa?.github === false) return 'off (qa.github)';
  let done = []; try { done = JSON.parse(kvGet(SEEN) || '[]'); } catch { /* start over */ }
  const seen = new Set(done), since = new Date(clock() - DAYS * 86400_000).toISOString().slice(0, 10), work = []; let taken = 0, failed = 0, looked = 0;
  for (const a of apps.filter((x) => !x.ignore && !x.archived && x.name !== 'Archived')) {
    const project = await sorenName(a), repo = project && (await repoOf(a));
    if (!repo) continue;
    for (let page = 1; page <= 3; page++) {
      const r = await api(`repos/${repo}/actions/runs?status=completed&created=%3E%3D${since}&per_page=100&page=${page}`);
      if (r.status !== 200) { if (/rate limit/i.test(r.message || '')) failed++; break; }
      if (page === 1) looked++;
      const l = r.body.workflow_runs || [];
      for (const run of l) if (counts(run, repo, namedFor(cfg, a.name)) && !seen.has(`${run.id}.${run.run_attempt || 1}`)) work.push({ a, project, repo, run });
      if (l.length < 100) break;
    }
    if (failed) break;
  }
  // The newest first: they say most about today, and a first pass over two weeks of runs can't ask GitHub for everything at once.
  work.sort((x, y) => String(y.run.updated_at).localeCompare(String(x.run.updated_at)));
  for (const { a, project, repo, run } of work.slice(0, AT_ONCE)) {
    const key = `${run.id}.${run.run_attempt || 1}`, cut = run.conclusion === 'cancelled';
    try {
      const art = await api(`repos/${repo}/actions/runs/${Number(run.id)}/artifacts?per_page=100`);
      if (art.status !== 200) throw new Error('its files could not be listed');
      const own = (art.body.artifacts || []).filter((x) => !x.expired && /^soren-results(-|$)/.test(x.name)), defs = (await configuredSuites(a).catch(() => null)) || [];
      const files = own.length ? await fetchFiles(repo, run.id, Object.fromEntries(own.map((x) => [x.name, x.created_at]))) : [];
      const j = await api(`repos/${repo}/actions/runs/${Number(run.id)}/jobs?per_page=100`); if (j.status !== 200) throw new Error('its jobs could not be read');
      // A job whose results came as a file is told by its suites, not a second time by its name.
      const suites = fromFiles(files, defs, cut), red = suites.some((s) => !s.ok);
      const told = (x) => files.length && (x.conclusion === 'success' || red) && own.some((f) => coversJob(f.name, x.name));
      suites.push(...fromJobs((j.body.jobs || []).filter((x) => !told(x)), cfg.qa?.githubJobs?.[a.name]));
      if (suites.length) { await save(toRecord(project, run, suites, files.find((f) => f.xcode) || files.find((f) => f.commit)), dir); taken++; log(`${a.name}: GitHub run ${run.id}, ${suites.filter((s) => s.ok).length} of ${suites.length} passed`); }
      done.push(key);
    } catch (e) { failed++; log(`${a.name}: GitHub run ${run.id}: ${e.message}, tried again next time`); if (/rate limit/i.test(e.message)) break; }
  }
  kvSet(SEEN, JSON.stringify(done.slice(-KEEP * 20)));
  const later = Math.max(0, work.length - AT_ONCE);
  return `${looked} repositories · ${taken} new ${taken === 1 ? 'run' : 'runs'}${later ? ` · ${later} more next time` : ''}${failed ? ` · ${failed} to try again` : ''}`;
}
