#!/usr/bin/env node
// 🦊 Knox — Fort Knox for code. A clever, watchful fox that runs an AI-driven,
// code-level SECURITY AUDIT of any of your codebases, on command.
//
//   knox setup                        pick an AI provider + store the API key SAFELY
//   knox doctor                       provider availability + config check
//   knox list                         projects Knox can audit
//   knox init <project>               scaffold a knox.config.mjs
//   knox trust <config> | --dir <d>   allow a config (it is code) to run
//   knox audit <project> [opts]       run a security audit → dated report
//   knox report <project>             show the latest report
//   knox diff <project>               latest vs previous (posture regression)
//
// Audit options:
//   --scope <a,b,c>     override the config's in-scope subsystems/paths
//   --focus <a,b>       weight focus areas (crypto, authz, …)
//   --provider <p>      claude-code | anthropic-api | none (default: auto)
//   --model <id>        Claude model (default: claude-opus-4-8)
//   --config <path>     load a specific knox.config.mjs
//   --root <path>       override the repo root the audit reads
//   --no-config         ignore the repo's knox.config.mjs (auditing code you don't trust)
//   --trust-config      trust the config's current contents, and remember them
//   --json              (report) print the JSON sidecar instead of Markdown
//
// Knox is provider-pluggable, project-pluggable, and self-contained.
// It NEVER hardcodes or logs an API key (see lib/secrets.mjs).

import { createInterface } from 'node:readline/promises';
import { relative } from 'node:path';
import { mascot, ok, info, warn, err, step, quip, quips, pick, c, paintSev } from './lib/brand.mjs';
import {
  loadPrefs, savePrefs, discoverProjects, loadProjectConfig, registerProject,
  initTemplate, projectConfigPath, CONFIG_PATH, CONFIG_DIR, REPORTS_DIR, relToApps,
  PROFILES_DIR,
} from './lib/config.mjs';
import { trustFile, trustDir, trustReason } from './lib/trust.mjs';
import { stripControl } from './lib/guard.mjs';
import { PROVIDERS, DEFAULT_MODEL, detectProviders, resolveProvider, claudePath, ARI_DEFAULT_URL, ariBaseUrl } from './lib/ai.mjs';
import { runAudit, METHODOLOGY } from './lib/audit.mjs';
import {
  getApiKey, setApiKey, clearApiKey, mask, keychainAvailable, credentialsFileMode, CREDENTIALS_PATH,
  getAriToken, setAriToken,
} from './lib/secrets.mjs';
import { writeReport, listReports, loadReport, diffReports, renderMarkdown } from './lib/report.mjs';
import { existsSync, statSync } from 'node:fs';
import { writeFile, mkdir } from 'node:fs/promises';

async function ask(q, def) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${c.slate('?')} ${q}${def ? c.dim(` [${def}]`) : ''} `)).trim();
  rl.close();
  return a || def || '';
}
// Prompt without echoing (best-effort — for the API key).
async function askSecret(q) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const stdout = process.stdout;
  const orig = rl._writeToOutput ? rl._writeToOutput.bind(rl) : null;
  const pending = rl.question(`${c.slate('?')} ${q} `);   // the prompt is written first, then output is muted
  rl._writeToOutput = (str) => { if (/\n|\r/.test(str)) stdout.write(str); else stdout.write('*'); };
  const a = (await pending).trim();
  if (orig) rl._writeToOutput = orig;
  rl.close();
  stdout.write('\n');
  return a;
}

// ---- setup ------------------------------------------------------------------

async function cmdSetup() {
  console.log(mascot());
  info("let's get you wired up. this is a one-timer.");
  const prefs = await loadPrefs();
  const det = detectProviders(prefs);
  console.log();
  info(`Knox needs an AI backend to read your code. Availability right now:`);
  info(`  ${c.bold('claude-code')}   (the ${c.bold('claude')} CLI, agentic): ${det['claude-code'].available ? c.green('available') : c.yellow(`unavailable — ${det['claude-code'].detail}`)}`);
  info(`  ${c.bold('anthropic-api')} (direct API + Knox tool loop): ${det['anthropic-api'].available ? c.green('available') : c.yellow(`unavailable — ${det['anthropic-api'].detail}`)}`);
  info(`  ${c.bold('ari')}           (Ari app's local API, any model Ari can reach): ${det.ari.available ? c.green('available') : c.yellow(`unavailable — ${det.ari.detail}`)}`);
  info(`  ${c.bold('none')}          (prints the mission to paste): ${c.green('always')}`);
  console.log();

  let prov = (await ask(`Preferred provider (${PROVIDERS.join('/')})`, prefs.ai?.provider || resolveProvider(prefs))).toLowerCase();
  if (!PROVIDERS.includes(prov)) { warn(`unknown provider "${prov}" — using auto`); prov = ''; }
  prefs.ai = { ...(prefs.ai || {}), provider: prov || undefined };

  // If they want the direct API, help them store a key SAFELY.
  if (prov === 'anthropic-api' || (!prov && !claudePath())) {
    const cur = await getApiKey(prefs);
    if (cur.key) {
      info(`an API key is already available (source: ${cur.source}) — ${mask(cur.key)}`);
      const change = (await ask('replace it?', 'n')).toLowerCase();
      if (change !== 'y' && change !== 'yes') prov && (prefs.ai.keySource = cur.source);
      else await promptStoreKey(prefs);
    } else {
      info('The direct API needs an Anthropic API key. Knox stores it safely — never in the committed config.');
      info(`  ${c.bold('env')}       set ${c.bold('ANTHROPIC_API_KEY')} in your shell (best for CI; Knox never persists it)`);
      info(`  ${c.bold('keychain')}  the macOS keychain${keychainAvailable() ? '' : c.dim(' (unavailable here)')} — most secure at rest`);
      info(`  ${c.bold('file')}      a ${c.bold('0600')} file at ${relative(process.env.HOME || '', CREDENTIALS_PATH)} — user-only, gitignored`);
      const store = (await ask('Store a key now? (keychain/file/skip)', keychainAvailable() ? 'keychain' : 'file')).toLowerCase();
      if (store === 'keychain' || store === 'file') await promptStoreKey(prefs, store);
      else info('skipped — set ANTHROPIC_API_KEY in your environment when you\'re ready.');
    }
  }

  // The ari provider needs Ari's local-API token (shown in Ari →
  // Settings → Local Inference API). Same hygiene as the Anthropic key.
  if (prov === 'ari') {
    const url = (await ask('Ari local API URL', prefs.ai?.ariUrl || ARI_DEFAULT_URL)).trim();
    prefs.ai.ariUrl = url && url !== ARI_DEFAULT_URL ? url : undefined;

    const cur = await getAriToken(prefs);
    if (cur.key) {
      info(`an Ari token is already available (source: ${cur.source}) — ${mask(cur.key)}`);
      const change = (await ask('replace it?', 'n')).toLowerCase();
      if (change === 'y' || change === 'yes') await promptStoreAriToken(prefs);
      else prefs.ai.ariTokenSource = cur.source;
    } else {
      info('Enable Ari → Settings → Local Inference API, then copy the access token it shows.');
      const store = (await ask('Store the Ari token now? (keychain/file/skip)', keychainAvailable() ? 'keychain' : 'file')).toLowerCase();
      if (store === 'keychain' || store === 'file') await promptStoreAriToken(prefs, store);
      else info('skipped — set KNOX_ARI_TOKEN in your environment when you\'re ready.');
    }

    const model = (await ask('Default Ari model (blank = let Ari choose)', prefs.ai?.ariModel || '')).trim();
    prefs.ai.ariModel = model || undefined;
    if (model) info(`note: tool-calling through Ari is prompt-based — ${c.bold('knox audit')} probes the model and refuses if it cannot call tools.`);
  }

  await savePrefs(prefs);
  console.log();
  ok(`saved prefs → ${CONFIG_PATH} ${c.dim('(no secrets stored here)')}`);
  const projs = await discoverProjects(prefs);
  if (projs.length) { info(`${projs.length} project(s) ready: ${projs.map((p) => p.name).join(', ')}`); }
  else info(`no projects yet — scaffold one: ${c.bold('knox init <project>')}`);
  quip(pick(quips.start));
}

async function promptStoreKey(prefs, backendHint) {
  const key = await askSecret('Paste your Anthropic API key (input hidden):');
  if (!key) { warn('no key entered — skipping'); return; }
  let backend = backendHint;
  if (!backend) backend = (await ask('Store in keychain or file?', keychainAvailable() ? 'keychain' : 'file')).toLowerCase();
  try {
    const src = await setApiKey(key, backend);
    prefs.ai = { ...(prefs.ai || {}), keySource: src };
    ok(`stored key in the ${src} — ${mask(key)}`);
    if (src === 'file') {
      const m = await credentialsFileMode();
      if (m && !m.secure) warn(`heads up: ${m.path} is not 0600 (mode ${m.mode.toString(8)}) — fix with: chmod 600 "${m.path}"`);
    }
  } catch (e) { err(`could not store the key: ${e.message}`); }
}

async function promptStoreAriToken(prefs, backendHint) {
  const token = await askSecret("Paste Ari's local API token (input hidden):");
  if (!token) { warn('no token entered — skipping'); return; }
  let backend = backendHint;
  if (!backend) backend = (await ask('Store in keychain or file?', keychainAvailable() ? 'keychain' : 'file')).toLowerCase();
  try {
    const src = await setAriToken(token, backend);
    prefs.ai = { ...(prefs.ai || {}), ariTokenSource: src };
    ok(`stored Ari token in the ${src} — ${mask(token)}`);
  } catch (e) { err(`could not store the Ari token: ${e.message}`); }
}

// ---- doctor -----------------------------------------------------------------

async function cmdDoctor() {
  console.log(mascot());
  step('provider availability');
  const prefs = await loadPrefs();
  const det = detectProviders(prefs);
  for (const p of PROVIDERS) {
    const d = det[p];
    console.log(`  ${d.available ? c.green('✓') : c.yellow('·')} ${c.bold(p.padEnd(14))} ${d.available ? c.green(d.detail) : c.dim(d.detail)}`);
  }
  const chosen = resolveProvider(prefs);
  info(`resolved provider: ${c.bold(chosen)} ${prefs.ai?.provider ? c.dim('(from prefs)') : c.dim('(auto)')}`);

  step('secrets');
  const { key, source } = await getApiKey(prefs);
  if (key) info(`API key: ${c.green('present')} ${c.dim(`(source: ${source})`)} ${mask(key)}`);
  else info(`API key: ${c.yellow('none')} ${c.dim('(env ANTHROPIC_API_KEY / keychain / 0600 file)')}`);
  info(`keychain: ${keychainAvailable() ? c.green('available') : c.dim('unavailable on this platform')}`);
  const m = await credentialsFileMode();
  if (m) info(`credentials file: ${m.path} ${m.secure ? c.green('(0600 ✓)') : c.red(`(mode ${m.mode.toString(8)} — run: chmod 600)`)}`);
  const ari = await getAriToken(prefs);
  if (ari.key) info(`Ari token: ${c.green('present')} ${c.dim(`(source: ${ari.source})`)} ${mask(ari.key)} ${c.dim(`→ ${ariBaseUrl(prefs)}`)}`);
  else info(`Ari token: ${c.yellow('none')} ${c.dim('(env KNOX_ARI_TOKEN / keychain / 0600 file)')}`);

  step('config');
  info(`prefs: ${existsSync(CONFIG_PATH) ? c.green(CONFIG_PATH) : c.dim(`${CONFIG_PATH} (not created yet — run knox setup)`)}`);
  const projs = await discoverProjects(prefs);
  info(`projects: ${projs.length ? projs.map((p) => `${p.name}${p.kind === 'profile' ? c.dim('(profile)') : ''}`).join(', ') : c.dim('none — knox init <project>')}`);
  info(`reports dir: ${REPORTS_DIR} ${c.dim('(gitignored — confidential)')}`);
  console.log();
  ok('doctor complete');
}

// ---- list -------------------------------------------------------------------

async function cmdList() {
  const prefs = await loadPrefs();
  const projs = await discoverProjects(prefs);
  console.log(c.fox(c.bold('\n🦊 projects Knox can audit\n')));
  if (!projs.length) { info(`none yet — scaffold one: ${c.bold('knox init <project>')}`); console.log(); return; }
  for (const p of projs) {
    const reports = await listReports(p.name);
    const last = reports[0] ? c.dim(`last audit ${reports[0].date}`) : c.dim('never audited');
    const kind = p.kind === 'registered' ? c.slate('[registered]') : p.kind === 'profile' ? c.dim('[profile]') : c.dim('[co-located]');
    console.log(`  ${c.bold(p.name.padEnd(16))} ${kind.padEnd(20)} ${last}`);
  }
  console.log();
}

// ---- init -------------------------------------------------------------------

async function cmdInit(name, { root } = {}) {
  if (!name) { err('usage: knox init <project> [--root <path>]'); process.exit(1); }
  // Prefer co-locating in an existing project dir; else register a path.
  let target = projectConfigPath(name);
  if (root) {
    const abs = (await import('node:path')).resolve(root);
    target = (await import('node:path')).join(abs, 'knox.config.mjs');
    // Registering a project trusts its config, so one that was already there (and may have come
    // with a cloned repo) must be trusted first.
    const trusted = !existsSync(target) || await trustReason(target, { configDir: CONFIG_DIR, profilesDir: PROFILES_DIR, prefs: await loadPrefs() });
    if (!trusted) { warn(`${target} already exists and is not trusted, so ${name} was not registered. Read it, then: knox trust "${target}"`); return; }
    await registerProject(name, { root: abs });
  }
  if (existsSync(target)) { warn(`${target} already exists`); return; }
  await mkdir((await import('node:path')).dirname(target), { recursive: true }).catch(() => {});
  await writeFile(target, initTemplate(name));
  await trustFile(CONFIG_DIR, target);   // Knox wrote it; after you edit it you'll be asked once
  ok(`scaffolded ${target}`);
  info(`fill in scope + threat model, then: ${c.bold(`knox audit ${name}`)}`);
}

// ---- trust ------------------------------------------------------------------

async function cmdTrust(path, { dir } = {}) {
  if (dir) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) { err(`not a directory: ${dir}`); process.exit(1); }
    ok(`every Knox config under ${await trustDir(CONFIG_DIR, dir)} may now run. Don't clone other people's repos into it.`);
    return;
  }
  if (!path || !existsSync(path) || !statSync(path).isFile()) { err('usage: knox trust <path/to/knox.config.mjs> | knox trust --dir <folder>'); process.exit(1); }
  await trustFile(CONFIG_DIR, path);
  ok(`trusted the current contents of ${path}`);
}

// ---- audit ------------------------------------------------------------------

function parseList(v) { return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined; }

async function cmdAudit(name, opts = {}) {
  const prefs = await loadPrefs();
  const confirm = process.stdin.isTTY && process.stdout.isTTY
    ? async (q) => /^y(es)?$/i.test(await ask(`${q} (y/N)`, 'N'))
    : undefined;
  const { name: project, path: cfgPath, kind, cfg } = await loadProjectConfig(name, {
    prefs, configPath: opts.config, root: opts.root, noConfig: opts.noConfig, trustConfig: opts.trustConfig, confirm,
  });
  const provider = resolveProvider(prefs, opts.provider);
  const model = opts.model || DEFAULT_MODEL;

  console.log(mascot());
  step(`audit ${project} ${c.dim(`(${kind})`)}`);
  info(`config: ${cfgPath || 'built-in defaults (--no-config)'}`);
  info(`root:   ${cfg.root}`);
  info(`scope:  ${(opts.scope || cfg.scope || []).length ? (opts.scope || cfg.scope).join(', ') : 'whole repo'}`);
  info(`provider: ${c.bold(provider)}${provider !== 'none' ? ` · model ${model}` : ''}`);
  if (provider === 'none') warn('no AI backend selected/available — Knox will print the mission for manual paste.');
  quip(pick(quips.scan));

  let result;
  try {
    result = await runAudit(cfg, { scope: opts.scope, focus: opts.focus, provider, model, prefs, log: (m) => info(c.dim(m)) });
  } catch (e) {
    err(`audit failed: ${e.message}`);
    process.exit(1);
  }

  if (result.provider === 'none') {
    step('mission (paste this into any capable model, with the repo open)');
    console.log('\n' + result.mission + '\n');
    step(`file manifest — ${result.manifest.length} in-scope source file(s)`);
    for (const f of result.manifest.slice(0, 400)) console.log(`  ${f.path} ${c.dim(`(${f.size}b)`)}`);
    if (result.manifest.length > 400) info(`…and ${result.manifest.length - 400} more`);
    console.log();
    warn('no report written (provider: none). Configure a backend with `knox setup` for automatic structured reports.');
    return;
  }

  // Structured result → dated report + JSON sidecar.
  const { mdPath, jsonPath } = await writeReport(result);
  step('findings');
  if (!result.findings.length) {
    ok('no findings in this scope.');
    quip(pick(quips.clean));
  } else {
    for (const f of result.findings) {
      console.log(`  ${paintSev(f.severity).padEnd(16)} ${c.bold(f.title)}  ${c.dim(f.location)}`);   // control characters already stripped
    }
    quip(pick(quips.found));
  }
  const cc = result.counts;
  console.log();
  info(`severity: ${['crit', 'high', 'med', 'low', 'info'].map((s) => `${paintSev(s)} ${cc[s]}`).join('  ')}`);
  if (result.problems?.length) warn(`${result.problems.length} schema note(s) — see the report`);
  ok(`report → ${mdPath}`);
  info(`json   → ${jsonPath} ${c.dim('(gitignored — confidential)')}`);
  const prior = (await listReports(project)).filter((r) => r.jsonPath !== jsonPath)[0];
  if (prior) info(`compare to ${prior.date}: ${c.bold(`knox diff ${project}`)}`);
  quip(pick(quips.done));
}

// ---- report -----------------------------------------------------------------

async function cmdReport(name, { json = false } = {}) {
  if (!name) { err('usage: knox report <project> [--json]'); process.exit(1); }
  const reports = await listReports(name);
  if (!reports.length) { err(`no reports for ${name} yet — run: ${c.bold(`knox audit ${name}`)}`); process.exit(1); }
  const latest = reports[0];
  const data = await loadReport(latest.jsonPath);
  if (json) { console.log(JSON.stringify(data, null, 2)); return; }
  console.log('\n' + renderMarkdown({ ...data, provider: data.provider, model: data.model }, { date: data.date }));
  info(`source: ${latest.mdPath}`);
}

// ---- diff -------------------------------------------------------------------

async function cmdDiff(name) {
  if (!name) { err('usage: knox diff <project>'); process.exit(1); }
  const reports = await listReports(name);
  if (reports.length < 2) { err(`need at least two audits of ${name} to diff (have ${reports.length}). Run another: ${c.bold(`knox audit ${name}`)}`); process.exit(1); }
  const [curr, prev] = [await loadReport(reports[0].jsonPath), await loadReport(reports[1].jsonPath)];
  const { added, removed, persisting } = diffReports(prev, curr);
  console.log(mascot());
  step(`posture diff ${name}: ${prev.date} → ${curr.date}`);
  console.log();
  console.log(`  ${c.red(c.bold('NEW'))}        ${added.length}   ${c.dim('appeared since the previous audit')}`);
  console.log(`  ${c.green(c.bold('FIXED'))}      ${removed.length}   ${c.dim('present before, gone now')}`);
  console.log(`  ${c.yellow(c.bold('PERSISTING'))} ${persisting.length}   ${c.dim('still open')}`);
  console.log();
  const dump = (label, arr, paint) => {
    if (!arr.length) return;
    step(label);
    for (const f of arr) console.log(`  ${paint(paintSev(f.severity))}  ${c.bold(stripControl(f.title))}  ${c.dim(stripControl(f.location))}`);
  };
  dump('New findings (regressions)', added, (s) => s);
  dump('Fixed findings (improvements)', removed, (s) => s);
  dump('Persisting findings', persisting, (s) => s);
  console.log();
  if (added.some((f) => ['crit', 'high'].includes(f.severity))) { warn('security posture REGRESSED — new critical/high finding(s). 🦊'); process.exitCode = 2; }
  else if (added.length) info('minor new findings — review before shipping.');
  else ok('no new findings versus the previous audit. 🦊');
}

// ---- usage ------------------------------------------------------------------

function usage() {
  console.log(mascot());
  console.log(`${c.bold('Usage')}: knox <command> [args]

  ${c.fox('setup')}                     one-time: pick an AI provider + store the API key safely
  ${c.fox('doctor')}                    provider availability + config + secrets check
  ${c.fox('list')}                      projects Knox can audit
  ${c.fox('init')} <project> [--root p]  scaffold a knox.config.mjs
  ${c.fox('trust')} <config> | --dir <d>  allow a config (it is code) to run
  ${c.fox('audit')} <project> [opts]     run a code-level security audit → dated report
  ${c.fox('report')} <project> [--json]  show the latest report
  ${c.fox('diff')} <project>             latest vs previous audit (posture regression)

  ${c.dim('audit options:')}
    ${c.dim('--scope a,b,c   in-scope subsystems/paths (override config)')}
    ${c.dim('--focus a,b     weight focus areas (crypto, authz, …)')}
    ${c.dim(`--provider p    ${PROVIDERS.join(' | ')} (default: auto-detect)`)}
    ${c.dim(`--model id      Claude model (default: ${DEFAULT_MODEL})`)}
    ${c.dim('--config path   load a specific knox.config.mjs')}
    ${c.dim('--root path     override the repo root the audit reads')}
    ${c.dim("--no-config     ignore the repo's config: use this for code you don't trust")}
    ${c.dim("--trust-config  trust the config's current contents and remember them")}

  ${c.dim('Knox is an AI-assisted FIRST-LINE audit — great for known vuln classes, secrets,')}
  ${c.dim('injection, authz gaps, and posture regressions. It does NOT replace a human expert')}
  ${c.dim('cryptographic review of NOVEL crypto. A green run is not a formal certification.')}
`);
}

// ---- main -------------------------------------------------------------------

const [cmd, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((x) => x.startsWith('--')));
const VALUE_FLAGS = new Set(['--root', '--dir', '--config', '--scope', '--focus', '--provider', '--model']);
const pos = rest.filter((x, i) => !x.startsWith('--') && !VALUE_FLAGS.has(rest[i - 1]));
const valOf = (flag) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined; };

try {
  switch (cmd) {
    case 'setup': await cmdSetup(); break;
    case 'doctor': await cmdDoctor(); break;
    case 'list': await cmdList(); break;
    case 'init': await cmdInit(pos[0], { root: valOf('--root') }); break;
    case 'trust': await cmdTrust(pos[0], { dir: valOf('--dir') }); break;
    case 'audit': await cmdAudit(pos[0], {
      noConfig: flags.has('--no-config'), trustConfig: flags.has('--trust-config'),
      scope: parseList(valOf('--scope')), focus: parseList(valOf('--focus')),
      provider: valOf('--provider'), model: valOf('--model'),
      config: valOf('--config'), root: valOf('--root'),
    }); break;
    case 'report': await cmdReport(pos[0], { json: flags.has('--json') }); break;
    case 'diff': await cmdDiff(pos[0]); break;
    case undefined: case 'help': case '--help': case '-h': usage(); break;
    default: err(`unknown command: ${cmd}`); usage(); process.exit(1);
  }
} catch (e) {
  err(e.message || String(e));
  process.exit(1);
}
