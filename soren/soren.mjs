#!/usr/bin/env node
// 🦉 Soren — a watchful owl that runs your projects' test suites and gates releases.
// The QA counterpart to Rocket: Rocket ships apps, Soren makes sure they're worth shipping.
//
//   soren setup [project]         guided wizard: register a project + credential env vars
//   soren doctor [project]        probe the environment + per-suite readiness + creds
//   soren run <project> [suite…]  run all suites (or named ones), aggregate, exit code
//   soren migrate <project>       run the migration/regression suite(s)
//   soren ci <project>            CI entrypoint: JSON + JUnit + strict exit code
//   soren list                    projects that have a soren config
//   soren init <project>          scaffold a starter soren.config.mjs
//
import { spawnSync } from 'node:child_process';
import { writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { mascot, ok, info, warn, err, step, skip, quip, quips, pick, c } from './lib/brand.mjs';
import {
  loadProject, discoverProjects, selectSuites, migrationSuites, findConfigPath,
  loadRegistry, saveRegistry, loadCredentials, saveCredentials, hydrateCredentials, declaredSecrets, keychainSecret,
  APPS_ROOT, SOREN_DIR, TEMPLATE, CONFIG_PATH, CREDENTIALS_PATH,
} from './lib/config.mjs';
import {
  getRunner, RUNNERS, simAvailable, runningEmulator, cargoEnv, maskText,
  androidHomeOf, javaHomeOf, javaBin, adbPath, emulatorPath, listAvds, utmctlOf, utmList,
} from './lib/runners.mjs';
import { printTable, writeJUnit, toJson } from './lib/report.mjs';
import { withHankLease } from './lib/hanklease.mjs';
import { startRun, finishRun, waitTurn, testedOn } from './lib/history.mjs';
import { treeState, suiteState, carriedPasses, openCheckpoint, notePass, closeCheckpoint } from './lib/checkpoint.mjs';
import { pull } from './lib/pull.mjs';
import { parseShard, sharded } from './lib/split.mjs';
import { importHistory } from './lib/import-history.mjs';
import { askSecret } from './lib/prompt.mjs';

// Secret env-var values loaded this run (from a 0600 credentials file and/or the
// environment). Every runner masks these out of its output; nothing here ever
// prints a value. Populated lazily by ensureSecrets().
const MASK = [];
let secretsHydrated = false;
async function ensureSecrets(project) {
  if (secretsHydrated) return;
  secretsHydrated = true;
  // Collect the VALUES of every env var any suite declared as a secret, so they
  // can be masked. Names come from the (non-secret) config; values never print.
  const names = declaredSecrets(project, await loadRegistry());
  await hydrateCredentials(process.env, names);   // only these saved creds → env (env wins)
  for (const nm of names) {
    if (!process.env[nm]) { const k = keychainSecret(nm); if (k) process.env[nm] = k; }   // env > file > keychain
    const v = process.env[nm]; if (v) MASK.push(v);
  }
}

async function ask(q, def) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${c.night('?')} ${q}${def ? c.dim(` [${def}]`) : ''} `)).trim();
  rl.close();
  return a || def || '';
}

// ---- suite execution -------------------------------------------------------

async function runSuite(project, suiteName, { quiet = false } = {}) {
  let suite = project.suites[suiteName];
  if (!suite) return { name: suiteName, ok: false, ms: 0, summary: 'no such suite', output: '' };
  // One share of a suite that several machines run together (lib/split.mjs).
  const part = sharded({ name: suiteName, ...suite }, SHARD);
  if (part.skip) { if (!quiet) skip(`${suiteName}: ${part.skip}`); return { name: suiteName, ok: true, skipped: true, ms: 0, summary: part.skip, output: '' }; }
  if (part.empty) return { name: suiteName, ok: true, ms: 0, summary: `nothing left for share ${SHARD.index} of ${SHARD.of}`, output: '', shard: part.shard };
  if (part.shard) suite = part.suite;
  const runner = getRunner(suite.type);
  await ensureSecrets(project);
  // Warn (never fail loudly with values) when a declared secret env var is absent.
  for (const nm of (suite.secrets || suite.envFrom || [])) {
    if (!process.env[nm]) warn(`${suiteName}: env ${nm} is not set (suite may skip or fail) — see \`soren setup\``);
  }
  const ctx = { root: project.root, project: project.name, env: process.env, quiet, mask: MASK, log: (m) => console.log(`   ${c.dim('│')} ${maskText(m, MASK)}`) };
  if (!quiet) step(`${suiteName} ${c.dim(`(${suite.type}${suite.description ? ' · ' + suite.description : ''})`)}`);
  try {
    // `lease: 'web'` (or sim, emu, vm, build): hold a Hank capacity slot of that class while the suite runs
    const r = suite.lease ? await withHankLease(String(suite.lease), { log: ctx.log }, () => runner(suite, ctx)) : await runner(suite, ctx);
    if (part.shard) Object.assign(r, { shard: part.shard, summary: `${r.summary} (share ${part.shard.index} of ${part.shard.of})` });
    if (!quiet) (r.skipped ? skip : r.ok ? ok : err)(`${suiteName}: ${r.summary}`);
    return r;
  } catch (e) {
    if (!quiet) err(`${suiteName}: ${e.message}`);
    return { name: suiteName, ok: false, ms: 0, summary: `ERROR: ${e.message.split('\n')[0]}`, output: e.stack || '' };
  }
}

async function runMany(project, names, { quiet = false, banner = true, kind = 'run' } = {}) {
  if (banner) { quip(pick(quips.run)); }
  const handle = startRun(project, names, kind);
  await waitTurn(handle, { log: (m) => warn(m) });
  // An interrupted run picks up where it stopped (lib/checkpoint.mjs). CI starts clean every time.
  const state = kind === 'ci' ? null : treeState(project.root);
  const { os, osBuild, xcode } = state ? testedOn(null) : {};
  const suiteKey = (n) => suiteState(project.suites[n], [os, osBuild, xcode, SHARD ? `${SHARD.index}/${SHARD.of}` : ''].join(' '));
  const fresh = flags.has('--fresh') || process.env.SOREN_FRESH === '1';
  const carried = Object.fromEntries(Object.entries(carriedPasses(project.name, state, { resume: flags.has('--resume'), fresh }))
    .filter(([n, s]) => project.suites[n] && s.suite === suiteKey(n)));
  openCheckpoint(project.name, state, carried);
  const results = [];
  for (const n of names) {
    if (carried[n]) {
      if (!quiet) ok(`${n}: already passed at ${carried[n].endedAt} on this exact code, in a run that didn't finish — carried over (--fresh runs it again)`);
      results.push({ ...carried[n].result, name: n, carriedFrom: carried[n].endedAt });
      continue;
    }
    const r = await runSuite(project, n, { quiet });
    results.push(r);
    // Only a pass of the code the run started with counts: someone may have edited the checkout meanwhile.
    if (state && r.ok && !r.skipped && treeState(project.root) === state) notePass(project.name, state, n, suiteKey(n), r);
  }
  // The test machine being down says nothing about the code: such a run still counts as interrupted.
  if (state && !results.some((r) => r.vmUnreachable)) closeCheckpoint(project.name, results.every((r) => r.ok || r.skipped));
  finishRun(handle, project, results, { mask: (t) => maskText(t, MASK) });
  return results;
}

// ---- verbs -----------------------------------------------------------------

async function cmdList() {
  const projects = await discoverProjects();
  console.log(c.plume(c.bold('\n🦉 projects with a soren config\n')));
  if (!projects.length) { info('none yet — scaffold one with `soren init <Project>`'); console.log(); return; }
  for (const p of projects) {
    let n = '?';
    try { const proj = await loadProject(p.name); n = `${Object.keys(proj.suites).length} suite(s)`; } catch { n = c.red('config error'); }
    console.log(`  ${c.bold(p.name.padEnd(16))} ${c.dim(n.padEnd(12))} ${c.gray(p.kind)}  ${c.dim(p.path)}`);
  }
  console.log();
}

// Every project's suites, one after another: `soren all [--tag regression] [--project A,B] [--skip A,B]`.
// Default selection is the suites tagged `regression` (the ones a release depends on); `--tag screenshots` or any other
// tag picks those instead, `--tag all` runs every suite. Capacity is shared through Hank leases, so this is safe to leave running.
async function cmdAll({ tags = ['regression'], only = [], skip = [] } = {}) {
  const lower = (a) => a.map((x) => x.toLowerCase());
  const want = lower(only), drop = lower(skip);
  const projects = (await discoverProjects()).filter((p) => (!want.length || want.includes(p.name.toLowerCase())) && !drop.includes(p.name.toLowerCase()));
  console.log(c.plume(c.bold(`\n🦉 running ${projects.length} project(s) · tag ${tags.join(',')}\n`)));
  const rows = [];
  for (const p of projects) {
    let project;
    try { project = await loadProject(p.name); } catch (e) { rows.push({ project: p.name, suite: '(config)', ok: false, summary: e.message.split('\n')[0] }); continue; }
    const names = Object.entries(project.suites).filter(([, s]) => tags.includes('all') || (s.tags || []).some((t) => tags.includes(t))).map(([n]) => n);
    if (!names.length) { rows.push({ project: p.name, suite: '(none tagged)', ok: true, skipped: true, summary: `no suite tagged ${tags.join(',')}` }); continue; }
    step(`${project.name} ${c.dim(`(${names.join(', ')})`)}`);
    const results = await runMany(project, names, { quiet: false, banner: false, kind: 'all' });
    for (const r of results) rows.push({ project: project.name, suite: r.name, ok: r.ok, skipped: r.skipped, summary: r.summary });
  }
  console.log(c.plume(c.bold('\n🦉 all projects\n')));
  for (const r of rows) console.log(`  ${(r.ok ? (r.skipped ? c.dim('SKIP') : c.green('PASS')) : c.red('FAIL'))}  ${c.bold(r.project.padEnd(18))} ${String(r.suite).padEnd(20)} ${c.dim(String(r.summary || '').slice(0, 70))}`);
  const failed = rows.filter((r) => !r.ok);
  console.log(`\n  ${rows.filter((r) => r.ok && !r.skipped).length} passed · ${failed.length} failed · ${rows.filter((r) => r.skipped).length} skipped\n`);
  if (failed.length) process.exit(1);
}

async function cmdInit(name) {
  if (!name) { err('usage: soren init <Project>'); process.exit(1); }
  const dir = join(APPS_ROOT, name);
  const target = existsSync(dir)
    ? join(dir, 'soren.config.mjs')
    : join(SOREN_DIR, 'projects', `${name.toLowerCase()}.config.mjs`);
  if (existsSync(target)) { warn(`${target} already exists`); return; }
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, TEMPLATE.replaceAll('{{NAME}}', name));
  ok(`scaffolded ${target}`);
  info(`edit it, then: ${c.bold(`soren run ${name}`)}`);
}

// Guided wizard: register a project + declare which env-var credentials its
// suites need, safely. Mirrors `rocket setup`. NEVER prints secret values; it
// stores env-var NAMES in the registry and (only if you opt in) VALUES in a
// 0600 credentials file that is git-ignored and masked from all output.
async function cmdSetup(name) {
  console.log(mascot());
  info("let's get you wired up. this is a one-timer per project.");
  const reg = await loadRegistry();
  reg.projects = reg.projects || {};
  reg.prefs = reg.prefs || {};

  const projName = name || await ask('Project name', undefined);
  if (!projName) { err('a project name is required'); process.exit(1); }

  // Find or scaffold the config.
  let found = await findConfigPath(projName);
  if (found) {
    ok(`found config: ${found.path}`);
  } else {
    const where = await ask(`No soren.config.mjs for ${projName}. Path to the project root (blank = scaffold a bundled config)`, '');
    if (where && existsSync(where)) {
      const target = join(where, 'soren.config.mjs');
      await writeFile(target, TEMPLATE.replaceAll('{{NAME}}', projName));
      ok(`scaffolded ${target}`);
      found = { path: target, kind: 'project', root: where };
    } else {
      await cmdInit(projName);
      found = await findConfigPath(projName);
    }
  }

  // Register the pointer (non-secret) so `soren` finds it from anywhere.
  const requiredEnv = (await ask('Credential ENV VAR NAMES any suite needs (comma-sep, e.g. PLAY_SERVICE_ACCOUNT_JSON) — values stay in your environment, never stored here', (reg.projects[projName]?.requiredEnv || []).join(',')))
    .split(',').map((s) => s.trim()).filter(Boolean);
  reg.projects[projName] = { name: projName, path: found?.path, root: found?.root, requiredEnv };
  const regPath = await saveRegistry(reg);
  ok(`registered ${projName} → ${regPath}`);

  // Optional: persist credential VALUES to the 0600 file (opt-in; prefer env).
  if (requiredEnv.length) {
    console.log();
    info(`Soren reads credentials from ${c.bold('environment variables')} at run time — the safest option is to export them in your shell / CI secrets and store nothing here.`);
    const save = (await ask(`Store any of [${requiredEnv.join(', ')}] in a 0600 file at ${CREDENTIALS_PATH}? (y/N)`, 'N')).toLowerCase();
    if (save === 'y' || save === 'yes') {
      const creds = await loadCredentials();
      for (const nm of requiredEnv) {
        const v = await askSecret(`  value for ${nm} (hidden; blank = skip)`);
        if (v) creds[nm] = v;    // stored to a 0600 file; masked from all output
      }
      const p = await saveCredentials(creds);
      ok(`saved ${Object.keys(creds).length} credential(s) → ${p} ${c.dim('(chmod 0600, git-ignored, masked in output)')}`);
    } else {
      info('nothing stored — export them as env vars before running Soren. `soren doctor` will show which are set.');
    }
  }

  console.log();
  quip(pick(quips.done));
  info(`next: ${c.bold(`soren doctor ${projName}`)}, then ${c.bold(`soren run ${projName}`)}`);
}

async function cmdDoctor(name) {
  console.log(mascot());
  quip(pick(quips.doctor));
  step('environment');
  const probe = (label, cmd, args, pick2 = (o) => o.split('\n')[0]) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', env: cmd === 'cargo' ? cargoEnv(process.env) : process.env });
    const out = ((r.stdout || '') + (r.stderr || '')).trim();
    if (r.status === 0 && out) ok(`${label.padEnd(11)} ${c.dim(pick2(out))}`);
    else warn(`${label.padEnd(11)} ${c.dim('not found')}`);
  };
  probe('node', 'node', ['--version']);
  probe('cargo', 'cargo', ['--version']);
  probe('rustup', 'rustup', ['--version']);
  probe('xcodebuild', 'xcodebuild', ['-version']);
  const sim = simAvailable();
  (sim.ok ? ok : warn)(`${'simulators'.padEnd(11)} ${c.dim(sim.detail)}`);

  // --- Android toolchain: resolve JAVA_HOME + ANDROID_HOME even when the shell
  //     env vars are unset, and don't trust macOS's /usr/bin/java stub. ---
  const jhome = javaHomeOf();
  const jout = spawnSync(javaBin(jhome), ['-version'], { encoding: 'utf8' });
  const jline = ((jout.stderr || '') + (jout.stdout || '')).split('\n')[0].trim();
  const jok = jout.status === 0 && /version/i.test(jline) && !/Unable to locate/i.test(jline);
  (jok ? ok : warn)(`${'java'.padEnd(11)} ${c.dim(jok ? `${jline}${jhome ? `  (JAVA_HOME=${jhome})` : ''}` : 'no JDK found (set JAVA_HOME to /opt/homebrew/opt/openjdk@17)')}`);

  const ahome = androidHomeOf();
  (ahome ? ok : warn)(`${'android-sdk'.padEnd(11)} ${c.dim(ahome ? `ANDROID_HOME=${ahome}` : 'not found (set ANDROID_HOME)')}`);
  const adbOut = spawnSync(adbPath(ahome), ['--version'], { encoding: 'utf8' });
  const adbLine = (adbOut.stdout || '').split('\n')[0].trim();
  (adbOut.status === 0 ? ok : warn)(`${'adb'.padEnd(11)} ${c.dim(adbOut.status === 0 ? adbLine : 'not found')}`);
  const avds = ahome ? listAvds(ahome) : [];
  (avds.length ? ok : warn)(`${'avds'.padEnd(11)} ${c.dim(avds.length ? avds.join(', ') : 'none (create one with avdmanager)')}`);
  const emu = runningEmulator(ahome);
  (emu ? ok : skip)(`${'emulator'.padEnd(11)} ${c.dim(emu ? `running: ${emu}` : 'none running (connected tests boot one on demand)')}`);

  // --- UTM VMs (for the vm-* suites). ---
  const utmctl = utmctlOf();
  const vms = existsSync('/Applications/UTM.app') ? utmList(utmctl) : null;
  if (vms) ok(`${'utm'.padEnd(11)} ${c.dim(`${utmctl} · ${vms.length} VM(s): ${vms.map((v) => `${v.name} [${v.status}]`).join(', ')}`)}`);
  else warn(`${'utm'.padEnd(11)} ${c.dim('UTM not installed / utmctl unavailable (vm suites will skip)')}`);

  probe('xcodegen', 'xcodegen', ['--version']);

  if (!name) { info('\npass a project to audit its suites, e.g. `soren doctor MyApp`'); return; }
  let project;
  try { project = await loadProject(name); } catch (e) { err(e.message); process.exit(1); }
  step(`${project.name} suites ${c.dim(`(${project._configPath})`)}`);
  for (const [sn, suite] of Object.entries(project.suites)) {
    const runner = RUNNERS[suite.type];
    if (!runner) { err(`${sn.padEnd(10)} ${c.red(`unknown type "${suite.type}"`)}`); continue; }
    let rd = { ok: true, detail: `${suite.type}` };
    if (runner.ready) { try { rd = runner.ready(suite, { root: project.root, project: project.name }); } catch (e) { rd = { ok: false, detail: e.message }; } }
    const tag = (suite.tags || []).length ? c.dim(` [${suite.tags.join(',')}]`) : '';
    (rd.ok ? ok : warn)(`${sn.padEnd(10)} ${c.dim(`${suite.type} — ${rd.detail}`)}${tag}`);
  }

  // Credentials: report PRESENCE only — never a value. Names come from suite
  // `secrets`/`envFrom` + the registry's requiredEnv.
  const reg = await loadRegistry();
  const credNames = new Set([...(reg.projects?.[project.name]?.requiredEnv || [])]);
  for (const s of Object.values(project.suites)) for (const nm of (s.secrets || s.envFrom || [])) credNames.add(nm);
  const savedNames = Object.keys(await loadCredentials());
  if (credNames.size) {
    step('credentials (presence only — values never shown)');
    for (const nm of credNames) {
      const inEnv = !!process.env[nm];
      const inFile = savedNames.includes(nm);
      const inKeychain = !inEnv && !inFile && !!keychainSecret(nm);
      const where = inEnv ? 'env' : inFile ? `${CREDENTIALS_PATH} (0600)` : inKeychain ? 'macOS keychain' : 'MISSING';
      (inEnv || inFile || inKeychain ? ok : warn)(`${nm.padEnd(28)} ${c.dim(where)}`);
    }
  }
  console.log();
}

// A QA-VM outage is infrastructure, not a red test: its own exit code (75) when nothing else failed.
const exitFor = (results) => (results.some((r) => r.vmUnreachable) && !results.some((r) => !r.ok && !r.skipped && !r.vmUnreachable) ? 75 : 1);

async function cmdRun(name, suiteNames, { quiet = false } = {}) {
  let project;
  try { project = await loadProject(name); } catch (e) { err(e.message); process.exit(1); }
  let names;
  try { names = selectSuites(project, suiteNames); } catch (e) { err(e.message); process.exit(1); }
  if (!names.length) { warn(`${project.name} declares no suites`); process.exit(1); }
  if (!quiet) { console.log(mascot()); info(`running ${c.bold(project.name)} · ${names.join(', ')}`); quip(pick(quips.start)); }
  const results = await runMany(project, names, { quiet });
  const totals = printTable(results, { title: `${project.name} — ${names.join(', ')}` });
  quip(pick(totals.ok ? quips.pass : quips.fail));
  process.exit(totals.ok ? 0 : exitFor(results));
}

async function cmdMigrate(name) {
  let project;
  try { project = await loadProject(name); } catch (e) { err(e.message); process.exit(1); }
  const names = migrationSuites(project);
  if (!names.length) {
    err(`${project.name} has no migration suites. Add a \`migration: [...]\` list or tag a suite with tags:['migration'].`);
    process.exit(1);
  }
  console.log(mascot());
  info(`migration / regression watch · ${c.bold(project.name)} · ${names.join(', ')}`);
  quip(pick(quips.start));
  const results = await runMany(project, names, { kind: 'migrate' });
  const totals = printTable(results, { title: `${project.name} — migration` });
  quip(pick(totals.ok ? quips.pass : quips.fail));
  process.exit(totals.ok ? 0 : exitFor(results));
}

// CI entrypoint: quiet-ish run, JUnit + JSON, strict exit code.
async function cmdCi(name, suiteNames, { junit, json = true } = {}) {
  let project;
  try { project = await loadProject(name); } catch (e) { err(e.message); process.exit(1); }
  const names = selectSuites(project, suiteNames);
  info(`soren ci · ${project.name} · ${names.join(', ')}`);
  const results = await runMany(project, names, { quiet: false, banner: false, kind: 'ci' });
  const totals = printTable(results, { title: `${project.name} — ci` });
  const junitPath = junit || process.env.SOREN_JUNIT || join(process.cwd(), 'soren-junit.xml');
  await writeJUnit(junitPath, results, { name: project.name });
  info(`JUnit → ${junitPath}`);
  if (json) {
    const jsonPath = process.env.SOREN_JSON || join(process.cwd(), 'soren-results.json');
    await writeFile(jsonPath, JSON.stringify(toJson(project, results, { tested: testedOn(project.root), mask: (t) => maskText(t, MASK) }), null, 2));
    info(`JSON  → ${jsonPath}`);
  }
  // GitHub Actions step summary, when available.
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map((r) => `| ${r.name} | ${r.skipped ? 'SKIP' : r.ok ? '✅ PASS' : '❌ FAIL'} | ${r.summary || ''} |`).join('\n');
    await writeFile(process.env.GITHUB_STEP_SUMMARY, `### 🦉 Soren — ${project.name}\n\n| suite | status | summary |\n|---|---|---|\n${rows}\n`, { flag: 'a' }).catch(() => {});
  }
  process.exit(totals.ok ? 0 : exitFor(results));
}

function usage() {
  console.log(mascot());
  console.log(`${c.bold('Usage')}: soren <command> [args]

  ${c.plume('setup')} [project]            guided wizard: register a project + declare credential env vars safely
  ${c.plume('doctor')} [project]           probe environment (node/cargo/xcodebuild/sims/adb/java) + per-suite readiness + creds
  ${c.plume('run')} <project> [suite…]     run all suites (or named ones), aggregate, exit non-zero on any fail
  ${c.plume('migrate')} <project>          run the migration/regression suite(s) only
  ${c.plume('ci')} <project> [suite…]      CI entrypoint: table + JUnit XML + JSON + strict exit code
  ${c.plume('list')}                       projects that have a soren config
  ${c.plume('pull')} [project…]          fetch the results of the project's GitHub QA workflow (config: github: { repo, workflow })
  ${c.plume('import-history')}             rebuild ~/.soren run history from transcripts, logs, ci snapshots and Xcode results
  ${c.plume('init')} <project>             scaffold a starter soren.config.mjs

  ${c.dim('flags:')}  --quiet (suppress child output)   --junit <path> (ci)   --shard K/N (one share of the suites that can be split)   --fresh (carry nothing over)   --resume (also carry a red run's passes)

  ${c.dim('config lives WITH each project: <Apps>/<Project>/soren.config.mjs (or _shared/soren/projects/<name>.config.mjs).')}
  ${c.dim('suite types: ' + Object.keys(RUNNERS).join(', ') + ' — see _shared/soren/docs/config.md')}
`);
}

// ---- main ------------------------------------------------------------------
const [cmd, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((x) => x.startsWith('--')));
const valOf = (flag) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined; };
// Flags that take a value — their following token is NOT a positional suite name.
const VALUE_FLAGS = new Set(['--junit', '--shard']);
const consumed = new Set();
rest.forEach((x, i) => { if (VALUE_FLAGS.has(x)) consumed.add(i + 1); });
const pos = rest.filter((x, i) => !x.startsWith('--') && !consumed.has(i));
const quiet = flags.has('--quiet');
let SHARD = null;

try {
  SHARD = parseShard(valOf('--shard') ?? process.env.SOREN_SHARD);
  switch (cmd) {
    case 'setup': await cmdSetup(pos[0]); break;
    case 'doctor': await cmdDoctor(pos[0]); break;
    case 'run': await cmdRun(pos[0], pos.slice(1), { quiet }); break;
    case 'migrate': await cmdMigrate(pos[0]); break;
    case 'ci': await cmdCi(pos[0], pos.slice(1), { junit: valOf('--junit') }); break;
    case 'list': await cmdList(); break;
    case 'all': await cmdAll({ tags: (valOf('--tag') || 'regression').split(','), only: (valOf('--project') || '').split(',').filter(Boolean), skip: (valOf('--skip') || '').split(',').filter(Boolean) }); break;
    case 'pull': {
      const names = pos.length ? pos : (await discoverProjects()).map((p) => p.name);
      for (const n of names) {
        let project; try { project = await loadProject(n); } catch (e) { if (pos.length) throw e; continue; }
        if (!project.github && !pos.length) continue;
        const r = pull(project, { log: (m) => info(`${project.name}: ${m}`) });
        info(`${project.name}: ${r.reason || `${r.imported} new GitHub run(s)`}`);
      }
      break;
    }
    case 'import-history': {
      const names = (await discoverProjects()).map((p) => p.name);
      await importHistory({ appsRoot: APPS_ROOT, projectNames: names, log: (m) => info(m) });
      break;
    }
    case 'init': await cmdInit(pos[0]); break;
    case undefined: case 'help': case '--help': case '-h': usage(); break;
    default: err(`unknown command: ${cmd}`); usage(); process.exit(1);
  }
} catch (e) {
  err(e.message || String(e));
  process.exit(1);
}
