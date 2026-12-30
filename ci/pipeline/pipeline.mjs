#!/usr/bin/env node
// One pipeline for every app: lint, build, unit, qa, e2e, cross-device. What each stage runs is the app's own
// `.github/pipeline.json`; the tests are its soren suites. The same stages run on GitHub and on a Mac. See README.md.
//
//   node ../_shared/ci/pipeline/pipeline.mjs run [stage…] [--full | --skip-tests] [--base <commit>]   on a Mac, by hand
//   node …/pipeline.mjs plan                                                                          on GitHub, first job
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STAGES = ['lint', 'build', 'unit', 'qa', 'e2e', 'cross-device'];
export const TESTS = ['unit', 'qa', 'e2e', 'cross-device'];
export const SCOPES = ['changed', 'full', 'skip-tests'];
const NAME = /^[a-z0-9][a-z0-9-]*$/;

/// Read and check a pipeline file: a typo must stop the run, never leave a stage out in silence.
export function parsePipeline(raw) {
  const p = structuredClone(raw), wrong = [];
  const known = new Set(['app', 'siblings', 'simulators', 'xcodegen', 'changes', 'builds', ...STAGES.filter((s) => s !== 'build'), '$comment']);
  for (const k of Object.keys(p)) if (!known.has(k)) wrong.push(`unknown key "${k}"`);
  if (typeof p.app !== 'string' || !p.app) wrong.push('"app" is missing');
  p.builds ||= {};
  for (const [name, b] of Object.entries(p.builds)) if (!NAME.test(name) || typeof b?.suite !== 'string') wrong.push(`build "${name}" needs a plain name and a "suite"`);
  const all = new Set();
  for (const stage of STAGES.filter((s) => s !== 'build')) {
    if (typeof p[stage] === 'string' && p[stage].trim()) continue;   // the reason why the app has none
    if (!Array.isArray(p[stage]) || !p[stage].length) { wrong.push(`"${stage}" needs a list of jobs, or the reason there are none`); continue; }
    for (const j of p[stage]) {
      const id = `${stage}/${j?.name}`;
      if (!NAME.test(j?.name || '') || !Array.isArray(j.suites) || !j.suites.length) wrong.push(`${id} needs a plain name and "suites"`);
      if (j.build && !p.builds[j.build]) wrong.push(`${id} wants build "${j.build}", which isn't there`);
      if (j.on && !['mac', 'linux'].includes(j.on)) wrong.push(`${id}: "on" is mac or linux`);
      if (all.has(id)) wrong.push(`${id} is there twice`);
      all.add(id);
    }
  }
  p.changes ||= [];
  for (const c of p.changes) {
    if (!Array.isArray(c?.paths) || !Array.isArray(c?.jobs)) { wrong.push('each of "changes" needs "paths" and "jobs"'); continue; }
    for (const j of c.jobs) if (!all.has(j) && ![...all].some((a) => j.endsWith('/*') && a.startsWith(j.slice(0, -1)))) wrong.push(`changes: no job ${j}`);
  }
  for (const s of p.siblings || []) if (!/^[\w.-]+\/[\w.-]+$/.test(s?.repo || '') || !/^[0-9a-f]{40}$/.test(s?.ref || '') || ![s?.path || '', s?.from || 'all'].every((d) => /^\w[\w.-]*(\/\w[\w.-]*)*$/.test(d))) wrong.push('a sibling needs "repo", a full commit as "ref", and a plain folder as "path" (and "from")');
  if (wrong.length) throw new Error(`pipeline.json: ${wrong.join('; ')}`);
  return p;
}

/// `docs/**`, `*.md` (at any depth), `App/Store/*.swift` → a test for a changed path.
export function matcher(glob) {
  const g = glob.includes('/') ? glob : `**/${glob}`;
  const re = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/|\*\*|\*|\?/g, (m) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[m]);
  return (path) => new RegExp(`^${re}$`).test(path);
}

/// Which test jobs the changed files touch. The first matching rule of a file counts. A file no rule names runs everything.
export function touchedJobs(p, files) {
  if (!files) return { all: true, why: 'what changed is not known' };
  const rules = p.changes.map((c) => ({ test: c.paths.map(matcher), jobs: c.jobs }));
  const jobs = new Set();
  for (const f of files) {
    const rule = rules.find((r) => r.test.some((t) => t(f)));
    if (!rule) return { all: true, why: `${f} can affect everything` };
    rule.jobs.forEach((j) => jobs.add(j));
  }
  return { all: false, jobs: [...jobs], why: `${files.length} changed file${files.length === 1 ? '' : 's'}` };
}

/// The jobs of one run, stage by stage.
export function plan(p, { scope = 'changed', files = null } = {}) {
  if (!SCOPES.includes(scope)) throw new Error(`scope is one of ${SCOPES.join(', ')}`);
  const touched = scope === 'changed' ? touchedJobs(p, files) : { all: scope === 'full', jobs: [], why: '' };
  const wanted = (stage, j) => touched.all || touched.jobs.some((w) => w === `${stage}/${j.name}` || w === `${stage}/*`);
  const out = {};
  for (const stage of STAGES.filter((s) => s !== 'build')) {
    const jobs = Array.isArray(p[stage]) ? p[stage] : [];
    out[stage] = jobs.filter((j) => stage === 'lint' || wanted(stage, j))
      .map((j) => ({ name: j.name, suites: j.suites.join(' '), build: j.build || '', on: j.on || 'mac', timeout: j.timeout || 90 }));
  }
  // Everything is compiled on every push, also what no test of this run uses.
  out.build = Object.entries(p.builds).map(([name, b]) => ({ name, suite: b.suite, keep: TESTS.some((s) => out[s].some((j) => j.build === name)), timeout: b.timeout || 60 }));
  const every = TESTS.flatMap((s) => (Array.isArray(p[s]) ? p[s] : []).map((j) => `${s}/${j.name}`));
  const run = TESTS.flatMap((s) => out[s].map((j) => `${s}/${j.name}`));
  out.left = every.filter((j) => !run.includes(j));
  out.why = touched.why;
  return out;
}

const git = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 27 });
/// Files that differ from `base`, both names of a moved file, or null when that can't be told.
export function changedFiles(base, { head = 'HEAD', run = git } = {}) {
  if (!base || /^0+$/.test(base)) return null;
  try { return run(['diff', '--no-renames', '--name-only', '-z', `${base}...${head}`]).split('\0').filter(Boolean); } catch { return null; }
}

const load = (root) => parsePipeline(JSON.parse(readFileSync(join(root, '.github', 'pipeline.json'), 'utf8')));

function planCommand() {
  const p = load(process.cwd()), { SCOPE: scope = 'changed', BASE: base = '' } = process.env;
  const files = scope === 'changed' ? changedFiles(base) : null;
  const r = plan(p, { scope, files });
  const o = { app: p.app, xcodegen: String(!!p.xcodegen), siblings: JSON.stringify(p.siblings || []), simulators: JSON.stringify(p.simulators || []) };
  for (const s of STAGES) o[s.replace('-', '_')] = JSON.stringify(r[s]);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(o).map(([k, v]) => `${k}=${v}\n`).join(''));
  const title = { full: 'Full run', changed: r.left.length ? 'Changed parts only' : 'Every test', 'skip-tests': 'UNTESTED: lint and build only' }[scope];
  const lines = [`## ${title}`, '', r.why && `Why: ${r.why}.`, '', '| Stage | Jobs |', '|---|---|',
    ...STAGES.map((s) => `| ${s} | ${r[s].map((j) => j.name).join(', ') || (typeof p[s] === 'string' ? `none: ${p[s]}` : 'not in this run')} |`),
    '', r.left.length ? `**Not tested in this run:** ${r.left.join(', ')}. This is not a pass of the whole app.` : ''];
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.filter((l) => l !== false && l !== undefined).join('\n') + '\n');
  console.log(lines.join('\n'));
  // Travels with the results, so the QA page can tell a partial or untested run from a full one.
  if (process.env.PLAN_FILE) writeFileSync(process.env.PLAN_FILE, JSON.stringify({ scope, left: r.left, run: TESTS.flatMap((s) => r[s].map((j) => `${s}/${j.name}`)) }));
}

function runCommand(argv) {
  const root = process.cwd(), p = load(root);
  const flag = (f) => argv.includes(f);
  const at = argv.indexOf('--base');
  const only = argv.filter((a, i) => !a.startsWith('--') && (at < 0 || i !== at + 1));
  for (const s of only) if (!STAGES.includes(s)) throw new Error(`no stage "${s}": ${STAGES.join(', ')}`);
  const scope = flag('--full') ? 'full' : flag('--skip-tests') ? 'skip-tests' : 'changed';
  let files = null;
  if (scope === 'changed') {
    const base = at >= 0 ? argv[at + 1] : 'origin/main';
    files = changedFiles(base);
    // Also what isn't committed yet.
    if (files) files = [...new Set([...files, ...git(['diff', '--no-renames', '--name-only', '-z', 'HEAD']).split('\0'), ...git(['ls-files', '-o', '--exclude-standard', '-z']).split('\0')].filter(Boolean))];
  }
  const r = plan(p, { scope, files });
  const soren = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'soren', 'soren.mjs');
  if (!existsSync(soren)) throw new Error(`no soren at ${soren}`);
  if (r.left.length) console.log(`Not in this run: ${r.left.join(', ')}. ${scope === 'skip-tests' ? 'Untested.' : 'Partial, --full runs everything.'}`);
  for (const stage of STAGES) {
    if (only.length && !only.includes(stage)) continue;
    // A Mac has one test machine: soren compiles a build group once by itself, so `build` only stands alone when nothing tests it.
    const suites = stage === 'build' ? r.build.filter((b) => !b.keep || only.length).map((b) => b.suite) : r[stage].flatMap((j) => j.suites.split(' '));
    if (!suites.length) continue;
    console.log(`\n== ${stage}: ${suites.join(', ')}`);
    const env = stage === 'build' ? { ...process.env, SOREN_BUILD_FIRST: '1', SOREN_BUILD_ONLY: '1' } : process.env;
    const x = spawnSync(process.execPath, [soren, 'run', p.app, ...suites], { cwd: root, stdio: 'inherit', env });
    if (x.status !== 0) { console.log(`\n${stage} failed, the later stages did not run.`); process.exit(1); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'plan') planCommand();
    else if (cmd === 'run') runCommand(rest);
    else { console.error('usage: pipeline.mjs run [stage…] [--full | --skip-tests] [--base <commit>]'); process.exit(2); }
  } catch (e) { console.error(e.message); process.exit(1); }
}
