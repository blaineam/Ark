// `soren pull <Project>`: bring the results of a project's GitHub QA workflow into ~/.soren, so Hopps shows them like
// any other run. Opt in from soren.config.mjs:   github: { repo: 'owner/name', workflow: 'qa.yml' }
//
// Only runs of the repository's own code are read (a push, a schedule or a run started by hand). A pull request, from a
// fork or not, never changes the board. The files are still data from a test run: known fields only, checked and trimmed,
// and only suites the project defines. Needs the `gh` CLI, signed in.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_DIR } from './config.mjs';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
const OWN_EVENTS = new Set(['push', 'schedule', 'workflow_dispatch']);
const str = (v, n) => (typeof v === 'string' ? v.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').slice(0, n) : null);
const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
const gh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, maxBuffer: 1 << 27 });

export const isOwnRun = (run, repo) => OWN_EVENTS.has(run.event) && String(run.head_repository?.full_name).toLowerCase() === repo.toLowerCase();

function coverageOf(c) {
  if (!c || !Array.isArray(c.targets)) return null;
  const targets = c.targets.slice(0, 200).map((t) => ({ name: str(t?.name, 120), covered: num(t?.covered), executable: num(t?.executable) }))
    .filter((t) => t.name && t.executable > 0 && t.covered <= t.executable);
  if (!targets.length) return null;
  const covered = targets.reduce((a, t) => a + t.covered, 0), executable = targets.reduce((a, t) => a + t.executable, 0);
  return { percent: Math.round((covered / executable) * 1000) / 10, covered, executable, targets };
}

/// Several jobs' soren-results.json → one run record, or null. A suite split over jobs (`shard`) counts once: it passes
/// only when every part is there and passed.
export function toRecord({ project, defs, run, files }) {
  const parts = new Map();
  for (const f of files) for (const s of Array.isArray(f?.suites) ? f.suites : []) {
    if (!Object.hasOwn(defs, s?.name)) continue;
    if (!parts.has(s.name)) parts.set(s.name, []);
    parts.get(s.name).push(s);
  }
  if (!parts.size) return null;
  const suites = [...parts].map(([name, list]) => {
    const def = defs[name] || {};
    const of = Math.max(1, ...list.map((s) => num(s.shard?.of)));
    const seen = new Set(list.map((s) => num(s.shard?.index)));
    const missing = of > 1 ? of - [...Array(of).keys()].filter((i) => seen.has(i + 1)).length : 0;
    const bad = list.filter((s) => s.ok !== true && s.skipped !== true);
    const counts = list.map((s) => /(\d+) tests, (\d+) failed/.exec(String(s.summary)));
    const joined = of > 1 && counts.every(Boolean)
      ? `${counts.reduce((a, m) => a + Number(m[1]), 0)} tests, ${counts.reduce((a, m) => a + Number(m[2]), 0)} failed` : null;
    const summary = missing ? `${missing} of ${of} parts have no result` : joined || str((bad[0] || list[0]).summary, 300) || '';
    const coverage = of > 1 ? null : coverageOf(list[0].coverage);
    const tail = bad.map((s) => str(s.tail, 2000)).find(Boolean);
    return { name, type: def.type || null, description: def.description || null, destination: str(list[0].destination, 200),
      ok: !missing && list.every((s) => s.ok === true), skipped: list.every((s) => s.skipped === true),
      ms: list.reduce((a, s) => a + num(s.ms), 0), summary: `${summary} (on GitHub)`,
      ...(coverage ? { coverage } : {}), ...(tail ? { tail } : {}) };
  });
  const first = files.find((f) => f?.xcode) || {};
  return { project, kind: 'github', ok: suites.every((s) => s.ok), startedAt: new Date(run.run_started_at || run.created_at).toISOString(),
    endedAt: new Date(run.updated_at).toISOString(), host: 'github', githubRun: run.id, commit: str(run.head_sha, 40),
    os: str(first.os, 20), osBuild: str(first.osBuild, 20), xcode: str(first.xcode, 40), suites };
}

export function saveRecord(record, dir = CONFIG_DIR) {
  const s = slug(record.project);
  const file = join(dir, 'runs', s, `${record.endedAt.replace(/[:.]/g, '-')}.json`);
  const put = (p, o) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(`${p}.${process.pid}.tmp`, JSON.stringify(o, null, 2)); renameSync(`${p}.${process.pid}.tmp`, p); };
  put(file, record);
  const latest = join(dir, 'latest', `${s}.json`);
  let cur = null; try { cur = JSON.parse(readFileSync(latest, 'utf8')); } catch { /* none yet */ }
  if (!cur || cur.endedAt < record.endedAt) put(latest, record);
}

const seenFile = (dir) => join(dir, 'github-runs.json');
const readSeen = (dir) => { try { return JSON.parse(readFileSync(seenFile(dir), 'utf8')); } catch { return {}; } };

export function pull(project, { log = () => {}, run = gh, dir = CONFIG_DIR, limit = 10 } = {}) {
  const cfg = project.github;
  if (!cfg?.repo) return { imported: 0, reason: 'no `github` in soren.config.mjs' };
  if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repo) || !/^[\w.-]+$/.test(cfg.workflow || 'qa.yml')) throw new Error('github: { repo, workflow } is not a repository and a workflow file');
  const list = JSON.parse(run(['api', `repos/${cfg.repo}/actions/workflows/${cfg.workflow || 'qa.yml'}/runs?status=completed&per_page=${limit}`])).workflow_runs || [];
  const seen = readSeen(dir);
  const key = (r) => `${r.id}.${r.run_attempt || 1}`;
  const done = new Set(seen[cfg.repo] || []);
  let imported = 0, failed = 0;
  for (const r of list.filter((x) => isOwnRun(x, cfg.repo)).reverse()) {
    if (done.has(key(r))) continue;
    const tmp = mkdtempSync(join(tmpdir(), 'soren-pull-'));
    try {
      let got = true;
      try { run(['run', 'download', String(r.id), '-R', cfg.repo, '-D', tmp, '-p', 'soren-results-*']); } catch (e) {
        if (!/no (valid )?artifacts|no artifact matches/i.test(`${e.stderr || ''}${e.message}`)) {
          // Tried again at the next pull. The message is not printed: it holds a signed download address.
          log(`GitHub run ${r.id}: could not download its results, will try again`);
          failed++;
          continue;
        }
        got = false;   // cancelled before any suite finished, or expired
      }
      const files = !got ? [] : readdirSync(tmp).map((d) => join(tmp, d, 'soren-results.json')).filter((f) => existsSync(f) && statSync(f).size < 20e6)
        .map((f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } }).filter(Boolean);
      const record = toRecord({ project: project.name, defs: project.suites, run: r, files });
      if (record) { saveRecord(record, dir); imported++; log(`GitHub run ${r.id}: ${record.suites.map((s) => `${s.name} ${s.ok ? 'PASS' : s.skipped ? 'SKIP' : 'FAIL'}`).join(', ')}`); }
      done.add(key(r));
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  seen[cfg.repo] = [...done].slice(-100);
  mkdirSync(dir, { recursive: true });
  writeFileSync(seenFile(dir), JSON.stringify(seen, null, 2));
  return { imported, failed };
}
