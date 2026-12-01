#!/usr/bin/env node
// Knox security guards. No network, no real model, no real ~/.knox or Keychain.
//   node test-security.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, statSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scratch = mkdtempSync(join(tmpdir(), 'knox-sec-'));
process.env.KNOX_CONFIG_DIR = join(scratch, 'config');
delete process.env.KNOX_TRUST_CONFIG;
// A `security` that finds nothing, so no test can reach the real Keychain.
mkdirSync(join(scratch, 'bin'));
writeFileSync(join(scratch, 'bin', 'security'), '#!/bin/sh\nexit 44\n'); chmodSync(join(scratch, 'bin', 'security'), 0o755);
process.env.PATH = `${join(scratch, 'bin')}:${process.env.PATH}`;

const guard = await import('./lib/guard.mjs');
const { loadProjectConfig, CONFIG_DIR } = await import('./lib/config.mjs');
const { trustDir } = await import('./lib/trust.mjs');
const { runTool, claudeAuditArgs } = await import('./lib/ai.mjs');
const { buildManifest, buildMission, validateFindings } = await import('./lib/audit.mjs');
const { renderMarkdown } = await import('./lib/report.mjs');
const { setApiKey, CREDENTIALS_PATH } = await import('./lib/secrets.mjs');

const outside = join(scratch, 'outside'); mkdirSync(outside);
writeFileSync(join(outside, 'secret.txt'), 'TOPSECRET\n');
const repo = join(scratch, 'repo'); mkdirSync(join(repo, 'src'), { recursive: true }); mkdirSync(join(repo, 'secrets'));
writeFileSync(join(repo, 'src', 'a.js'), 'const x = 1; // NEEDLE\n');
writeFileSync(join(repo, 'secrets', 'k.js'), 'NEEDLE hidden\n');
symlinkSync(join(outside, 'secret.txt'), join(repo, 'src', 'leak.js'));
symlinkSync(outside, join(repo, 'src', 'leakdir'));
symlinkSync(join(repo, 'secrets'), join(repo, 'src', 'alias'));
const marker = join(scratch, 'config-ran');
const config = join(repo, 'knox.config.mjs');
const writeConfig = (n) => writeFileSync(config, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '${n}');\nexport default { project: 'repo' };\n`);

test('an untrusted config is never imported; trust follows its contents', async () => {
  writeConfig(1);
  await assert.rejects(loadProjectConfig(repo, { prefs: {} }), /untrusted config/);
  await assert.rejects(loadProjectConfig(null, { prefs: {}, configPath: config }), /untrusted config/);
  assert.ok(!existsSync(marker));
  await loadProjectConfig(repo, { prefs: {}, trustConfig: true });
  assert.ok(existsSync(marker));
  await loadProjectConfig(repo, { prefs: {} });                      // remembered
  writeConfig(2);
  await assert.rejects(loadProjectConfig(repo, { prefs: {} }), /changed since you trusted it/);
  await loadProjectConfig(repo, { prefs: {}, confirm: async () => true });
});

test('registered projects, trusted folders and KNOX_TRUST_CONFIG still work', async () => {
  writeConfig(3);
  await loadProjectConfig('repo', { prefs: { projects: { repo: { name: 'repo', root: repo } } } });
  writeConfig(4);
  process.env.KNOX_TRUST_CONFIG = '1';
  await loadProjectConfig(repo, { prefs: {} });
  delete process.env.KNOX_TRUST_CONFIG;
  await assert.rejects(loadProjectConfig(repo, { prefs: {} }), /untrusted/);   // not remembered
  await trustDir(CONFIG_DIR, scratch);
  await loadProjectConfig(repo, { prefs: {} });
});

test('--no-config audits with defaults and imports nothing', async () => {
  const { kind, cfg, path } = await loadProjectConfig(undefined, { prefs: {}, noConfig: true, root: repo });
  assert.equal(kind, 'no-config'); assert.equal(path, null); assert.equal(cfg.root, repo); assert.ok(cfg.untrusted);
});

test('tools cannot leave the repo, through .. or through a symlink', async () => {
  for (const path of ['../outside/secret.txt', 'src/leak.js', 'src/leakdir/secret.txt', join(outside, 'secret.txt')]) {
    await assert.rejects(runTool(repo, 'read_file', { path }), /escapes repo root/, path);
  }
  await assert.rejects(runTool(repo, 'list_dir', { path: 'src/leakdir' }), /escapes/);
  await assert.rejects(runTool(repo, 'grep', { pattern: 'TOPSECRET', path: 'src/leakdir' }), /escapes/);
  assert.equal(await runTool(repo, 'grep', { pattern: 'TOPSECRET' }), '(no matches)');
  assert.match(await runTool(repo, 'read_file', { path: 'src/a.js' }), /NEEDLE/);
  assert.deepEqual(guard.escapingSymlinks(repo).sort(), ['src/leak.js', 'src/leakdir']);
});

test('exclude is enforced by every tool, the manifest and context docs', async () => {
  const x = guard.excluder(['secrets/**']);
  for (const path of ['secrets/k.js', 'Secrets/k.js', 'src/alias/k.js']) await assert.rejects(runTool(repo, 'read_file', { path }, x), /excluded|no such path/, path);
  assert.doesNotMatch(await runTool(repo, 'list_dir', { path: '.' }, x), /secrets/);
  assert.doesNotMatch(await runTool(repo, 'grep', { pattern: 'NEEDLE' }, x), /hidden/);
  const cfg = { root: repo, project: 'repo', exclude: ['secrets/**'], contextDocs: [join(repo, 'secrets', 'k.js'), join(repo, 'src', 'leak.js'), join(repo, 'src', 'a.js')] };
  assert.deepEqual((await buildManifest(cfg)).map((f) => f.path).filter((p) => p.endsWith('.js')), ['src/a.js']);
  const mission = await buildMission(cfg);
  assert.match(mission, /const x = 1/); assert.doesNotMatch(mission, /TOPSECRET|NEEDLE hidden/);
  const d = guard.excluder(['**/node_modules/**', '*.pem']);
  assert.ok(d('node_modules') && d('a/node_modules/b.js') && d('a/b/key.PEM') && !d('src/a.js'));
});

test('the claude CLI runs restricted, with read-only tools and deny rules', () => {
  const args = claudeAuditArgs({ mission: 'm', model: 'x', deny: ['Read(secrets/**)'] });
  assert.deepEqual(args.slice(0, 2), ['-p', 'm']);
  for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config', '--tools=Read,Grep,Glob']) assert.ok(args.includes(flag), flag);
  assert.ok(!args.includes('--bare'));
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), { permissions: { deny: ['Read(secrets/**)'] } });
});

test('the Ari token stays on this machine unless opted in, and never over plain HTTP', () => {
  for (const ok of ['http://127.0.0.1:8765', 'http://localhost:1', 'http://[::1]:2']) assert.equal(guard.ariUrlProblem(ok, {}), null, ok);
  for (const bad of ['http://10.0.0.5:8765', 'http://127.0.0.1.evil.example', 'http://localhost@evil.example', 'file:///etc/passwd', "x'; id"]) {
    assert.ok(guard.ariUrlProblem(bad, { KNOX_ARI_ALLOW_REMOTE: '1' }), bad);
  }
  assert.ok(guard.ariUrlProblem('https://ari.example', {}));
  assert.equal(guard.ariUrlProblem('https://ari.example', { KNOX_ARI_ALLOW_REMOTE: '1' }), null);
});

test('AI output cannot drive the terminal, fetch images or rename the report', () => {
  const r = validateFindings({ project: 'someone-else', summary: 's\u001b[2J', findings: [{ severity: 'low', title: '\u001b]0;x\u0007t ![a](http://e/?k=1) <img src=x>', location: 'a`\n![b](c):1' }] }, { project: 'repo' });
  assert.equal(r.project, 'repo');
  assert.doesNotMatch(r.summary + r.findings[0].title, /[\u001b\u0007]/);
  const md = renderMarkdown({ ...r, provider: 'none' });
  assert.doesNotMatch(md, /(^|[^\\])!\[a\]/); assert.doesNotMatch(md, /<img/);
  assert.match(md, /\*\*Location:\*\* `a!\[b\]\(c\):1`/);   // inert inside the code span
});

test('the credentials file is private even when an old one was not', async () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CREDENTIALS_PATH, '{"ariApiToken":"keep"}'); chmodSync(CREDENTIALS_PATH, 0o644);
  await setApiKey('test-value-not-a-key', 'file');
  assert.equal(statSync(CREDENTIALS_PATH).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(CREDENTIALS_PATH, 'utf8')).ariApiToken, 'keep');
});

test('CLI: untrusted config is refused; --no-config works', () => {
  const home = mkdtempSync(join(tmpdir(), 'knox-sec-cli-'));
  const run = (...a) => spawnSync('node', [fileURLToPath(new URL('./knox.mjs', import.meta.url)), ...a], { encoding: 'utf8', env: { ...process.env, KNOX_CONFIG_DIR: home } });
  const refused = run('audit', repo, '--provider', 'none');
  assert.equal(refused.status, 1); assert.match(refused.stdout + refused.stderr, /untrusted config/);
  const ok = run('audit', '--no-config', '--root', repo, '--provider', 'none');
  assert.equal(ok.status, 0, ok.stderr + ok.stdout); assert.match(ok.stdout, /built-in defaults/);
  const init = run('init', 'repo', '--root', repo);
  assert.match(init.stdout + init.stderr, /not registered/);
  assert.equal(run('trust', config).status, 0);
  assert.equal(run('audit', repo, '--provider', 'none').status, 0);
});
