#!/usr/bin/env node
// test-ai.mjs — self-test for the optional AI provider layer. Zero deps.
//
//   node test-ai.mjs
//
// Covers, WITHOUT ever invoking a real model (ROCKET_AI_BIN stub seam, same
// idea as the QA harness's QA_ROCKET_BIN; ROCKET_CONFIG_DIR keeps the real
// ~/.rocket out of reach):
//   - CHANGELOG discovery + extraction (md ATX, txt setext, Unreleased,
//     multi-build same-version, outer-folder fallback)
//   - provider selection (config / env / flag) + fallback errors
//   - prompt assembly (what's-new style examples, QA schema + id prefix)
//   - aiComplete: stub transport, shim exit-code mapping, claude-CLI
//     detection on PATH, provider "none" always errors
//   - rocket ai passthrough
//   - rocket meta <app> --draft-whatsnew: draft + diff, file untouched
//     without --write, --write replaces ONLY whats_new
//   - rocket qa author: <app>.draft.json written, the real checklist is
//     never touched, the harness ignores *.draft.json, invalid AI JSON fails
// Cleans up everything (temp dir + throwaway QA round) on exit.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ROCKET = path.join(ROOT, 'rocket.mjs');
const QA = path.join(ROOT, 'qa', 'qa.mjs');
const ROUND = '0000-ai-selftest';
const ROUND_DIR = path.join(ROOT, 'qa', 'checklists', ROUND);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rocket-ai-test-'));
const CFG_DIR = path.join(TMP, 'config');
const APP_DIR = path.join(TMP, 'Stubby');
const STUB = path.join(TMP, 'ai-stub.mjs');
const CALLS = path.join(TMP, 'ai-calls.log');

let passes = 0, fails = 0;
function check(name, cond, detail) {
  if (cond) { passes++; console.log(`  ok    ${name}`); }
  else { fails++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

// ---- fixtures ---------------------------------------------------------------

fs.mkdirSync(CFG_DIR, { recursive: true });
fs.mkdirSync(APP_DIR, { recursive: true });
fs.writeFileSync(path.join(CFG_DIR, 'config.json'), JSON.stringify({
  ascIssuerId: 'test', ascKeyId: 'test',
  apps: [{ name: 'Stubby', dir: APP_DIR, xcodeproj: path.join(APP_DIR, 'S.xcodeproj'), bundleId: 'com.test.stubby' }],
}, null, 2));

const CHANGELOG = `# Changelog

## 2.1.0 (build 9) — 2026-06-11

### Added
- Night mode for the dashboard
- Export reports as CSV

## 2.1.0 (build 8) — 2026-06-10

### Fixed
- Crash when the device rotates mid-sync

## 2.0.0

### Added
- Old stuff that must not leak into the prompt
`;
fs.writeFileSync(path.join(APP_DIR, 'CHANGELOG.md'), CHANGELOG);

const METADATA = `# Stubby — App Store metadata

## name
Stubby

## description
Stubby does stub things, beautifully.

## whats_new
+ Old release note line one
+ Old release note line two

## support_url
https://example.com/support
`;
fs.writeFileSync(path.join(APP_DIR, 'appstore-metadata.md'), METADATA);

// The stub AI "model": logs {instructions, prompt} per call, replies with
// ai-reply.txt (or a default), or fails per ai-exit.json — all file-driven.
fs.writeFileSync(STUB, `import fs from 'node:fs';
const dir = process.env.AI_STUB_DIR;
let instructions = null;
const a = process.argv.slice(2);
const i = a.indexOf('--instructions');
if (i >= 0) instructions = a[i + 1];
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(dir + '/ai-calls.log', JSON.stringify({ instructions, prompt }) + '\\n');
const exitFile = dir + '/ai-exit.json';
if (fs.existsSync(exitFile)) {
  const { code, stderr } = JSON.parse(fs.readFileSync(exitFile, 'utf8'));
  if (stderr) process.stderr.write(stderr);
  process.exit(code);
}
const reply = dir + '/ai-reply.txt';
process.stdout.write(fs.existsSync(reply) ? fs.readFileSync(reply, 'utf8') : 'stub reply');
`);

const ENV = {
  ...process.env,
  ROCKET_CONFIG_DIR: CFG_DIR,
  ROCKET_AI_BIN: STUB,
  ROCKET_AI_PROVIDER: 'apple',
  AI_STUB_DIR: TMP,
};
const rocket = (args, env = {}) =>
  spawnSync('node', [ROCKET, ...args], { encoding: 'utf8', env: { ...ENV, ...env }, maxBuffer: 16 << 20 });
const lastCall = () => {
  const lines = fs.readFileSync(CALLS, 'utf8').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
};
const setReply = (s) => fs.writeFileSync(path.join(TMP, 'ai-reply.txt'), s);
const clearExit = () => fs.rmSync(path.join(TMP, 'ai-exit.json'), { force: true });

// in-process imports AFTER env is pinned (config.mjs reads it at module load)
process.env.ROCKET_CONFIG_DIR = CFG_DIR;
process.env.AI_STUB_DIR = TMP;
const { parseChangelog, latestEntries, findChangelog, latestChangelog, versionOf } = await import('./lib/changelog.mjs');
const ai = await import('./lib/ai.mjs');

try {
  // ---- phase 1: changelog extraction -----------------------------------------
  console.log('phase 1: CHANGELOG discovery + extraction');

  const entries = parseChangelog(CHANGELOG);
  check('md: all entries parsed', entries.length === 3, `got ${entries.length}`);
  check('md: heading + version parsed', entries[0].version === '2.1.0' && /build 9/.test(entries[0].heading));
  const latest = latestEntries(entries);
  check('md: multi-build same-version entries grouped', latest.length === 2 && latest.every((e) => e.version === '2.1.0'));
  check('md: older release excluded', !latest.some((e) => /Old stuff/.test(e.body)));
  check('md: subheadings stay in the body', /### Added/.test(latest[0].body) && /Night mode/.test(latest[0].body));

  const unreleased = latestEntries(parseChangelog('# C\n\n## Unreleased\n- new thing\n\n## 1.0.0\n- old\n'));
  check('md: Unreleased preferred when newest', unreleased.length === 1 && unreleased[0].version === 'unreleased' && /new thing/.test(unreleased[0].body));

  const setext = parseChangelog(`Appy Changelog\n=============\n\nv4.0.0 (2026-03-05)\n--------------------\n+ Feature A\n+ Feature B\n\nv3.9.0\n------\n+ Older\n`);
  check('txt: setext sections parsed, doc title skipped', setext.length === 2 && setext[0].version === '4.0.0' && /Feature A/.test(setext[0].body));
  check('txt: latest slice is newest only', latestEntries(setext).length === 1);

  check('versionOf strips v/build/date noise', versionOf('v1.5.0 (build 8) — 2026-06-11') === '1.5.0' && versionOf('Unreleased') === 'unreleased');

  const txtDir = path.join(TMP, 'txtapp'); fs.mkdirSync(txtDir);
  fs.writeFileSync(path.join(txtDir, 'changelog.txt'), 'T\n===\n\nv1.0 (x)\n----\n+ hi\n');
  check('finds changelog.txt case-insensitively', findChangelog([txtDir]) === path.join(txtDir, 'changelog.txt'));
  check('CHANGELOG.md preferred over changelog.txt', findChangelog([APP_DIR, txtDir]).endsWith('CHANGELOG.md'));
  const outer = path.join(TMP, 'outer'); fs.mkdirSync(path.join(outer, 'inner'), { recursive: true });
  fs.writeFileSync(path.join(outer, 'CHANGELOG.md'), '## 1.0\n- via outer\n');
  check('outer-folder fallback works', /via outer/.test(latestChangelog([path.join(outer, 'inner'), outer]).text));
  let threw = null;
  try { latestChangelog([path.join(TMP, 'nope')]); } catch (e) { threw = e.message; }
  check('missing changelog throws a clear error', /no CHANGELOG\.md/.test(threw || ''));

  // ---- phase 2: provider selection + aiComplete -------------------------------
  console.log('phase 2: provider selection + aiComplete (stub transport)');

  delete process.env.ROCKET_AI_PROVIDER;
  check('default provider is none', ai.resolveProvider({}) === 'none');
  check('config ai.provider wins over default', ai.resolveProvider({ ai: { provider: 'apple' } }) === 'apple');
  process.env.ROCKET_AI_PROVIDER = 'claude';
  check('env overrides config', ai.resolveProvider({ ai: { provider: 'apple' } }) === 'claude');
  check('explicit flag overrides env', ai.resolveProvider({ ai: { provider: 'apple' } }, 'none') === 'none');
  delete process.env.ROCKET_AI_PROVIDER;
  threw = null; try { ai.resolveProvider({}, 'gpt'); } catch (e) { threw = e.message; }
  check('unknown provider rejected', /unknown AI provider "gpt"/.test(threw || ''));

  threw = null; try { ai.aiComplete('hi', { provider: 'none' }); } catch (e) { threw = e.message; }
  check('provider none always errors (even with stub set)', /AI is off/.test(threw || ''), threw);

  process.env.ROCKET_AI_BIN = STUB;
  setReply('hello from the stub');
  const out = ai.aiComplete('test prompt', { provider: 'apple', instructions: 'be testy' });
  check('stub transport returns reply', out === 'hello from the stub');
  let call = lastCall();
  check('prompt + instructions reach the model', call.prompt.trim() === 'test prompt' && call.instructions === 'be testy');

  fs.writeFileSync(path.join(TMP, 'ai-exit.json'), JSON.stringify({ code: 4, stderr: 'fm-shim: Apple Intelligence is not enabled' }));
  threw = null; try { ai.aiComplete('hi', { provider: 'apple' }); } catch (e) { threw = e.message; }
  check('shim exit 4 → friendly Apple Intelligence error', /Apple Intelligence is not enabled — turn it on/.test(threw || ''), threw);
  fs.writeFileSync(path.join(TMP, 'ai-exit.json'), JSON.stringify({ code: 5 }));
  threw = null; try { ai.aiComplete('hi', { provider: 'apple' }); } catch (e) { threw = e.message; }
  check('shim exit 5 → model-downloading error', /still downloading/.test(threw || ''), threw);
  clearExit();

  // claude provider: real PATH detection (stub seam bypassed)
  delete process.env.ROCKET_AI_BIN;
  const oldPath = process.env.PATH;
  process.env.PATH = path.join(TMP, 'definitely-empty');
  threw = null; try { ai.aiComplete('hi', { provider: 'claude' }); } catch (e) { threw = e.message; }
  check('claude provider without CLI → clear error', /claude provider needs the `claude` CLI/.test(threw || ''), threw);
  const binDir = path.join(TMP, 'bin'); fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\necho "args: $*"\necho "cwd: $PWD"\nprintf "stdin: "\ncat\n');
  fs.chmodSync(path.join(binDir, 'claude'), 0o755);
  process.env.PATH = `${binDir}:/usr/bin:/bin`;
  const cl = ai.aiComplete('the prompt', { provider: 'claude', instructions: 'sys' });
  check('claude CLI runs with no tools, MCP or customizations', /^args: -p --tools= --strict-mcp-config --safe-mode/.test(cl), JSON.stringify(cl));
  check('claude CLI runs in a scratch directory', /\ncwd: .*rocket-ai-/.test(cl), JSON.stringify(cl));
  check('instructions folded into the prompt, sent on stdin', /\nstdin: sys\n\n---\n\nthe prompt$/.test(cl), JSON.stringify(cl));
  process.env.PATH = oldPath;
  process.env.ROCKET_AI_BIN = STUB;

  // prompt assembly
  const wp = ai.buildWhatsNewPrompt({ app: 'Stubby', changelog: 'CHANGES', examples: ['ex one', 'ex two', 'ex three'] });
  check('whats-new prompt carries changelog + app', /CHANGES/.test(wp.prompt) && /Stubby/.test(wp.prompt));
  check('whats-new prompt keeps at most 2 style examples', /ex one/.test(wp.prompt) && /ex two/.test(wp.prompt) && !/ex three/.test(wp.prompt));
  check('whats-new instructions forbid invention + markdown', /Never invent/.test(wp.instructions) && /PLAIN TEXT/.test(wp.instructions));
  const qp = ai.buildQaChecklistPrompt({ app: 'Stubby', version: '2.1.0', changelog: 'CHANGES', idPrefix: 'stubby' });
  check('qa prompt demands pure JSON + harness schema', /PURE JSON/.test(qp.instructions) && /"sections"/.test(qp.prompt) && /"expected"/.test(qp.prompt));
  check('qa prompt pins the id prefix', /"stubby\.<area>\.<slug>"/.test(qp.prompt) && /starts with "stubby\."/.test(qp.prompt));
  check('capText truncates long input', ai.capText('x'.repeat(7000)).length < 7000 && /truncated/.test(ai.capText('x'.repeat(7000))));

  // ---- phase 3: rocket ai passthrough -----------------------------------------
  console.log('phase 3: rocket ai passthrough');

  setReply('passthrough reply');
  let r = rocket(['ai', 'ping', '--instructions', 'pong']);
  check('rocket ai prints the response on stdout', r.status === 0 && r.stdout.trim() === 'passthrough reply', r.stderr);
  call = lastCall();
  check('rocket ai forwards prompt + instructions', call.prompt.trim() === 'ping' && call.instructions === 'pong');
  r = rocket(['ai', 'ping'], { ROCKET_AI_PROVIDER: '' });
  check('rocket ai with provider none → helpful error', r.status === 1 && /AI is off/.test(r.stderr + r.stdout), r.stderr);
  r = rocket(['ai']);
  check('rocket ai without a prompt → usage', r.status === 1 && /usage: rocket ai/.test(r.stderr + r.stdout));

  // ---- phase 4: rocket meta --draft-whatsnew -----------------------------------
  console.log('phase 4: rocket meta <app> --draft-whatsnew');

  const DRAFT = '+ Night mode everywhere\n+ CSV report export\n* Fixed the rotation crash';
  setReply(DRAFT);
  r = rocket(['meta', 'Stubby', '--draft-whatsnew']);
  check('draft-whatsnew succeeds', r.status === 0, r.stderr || r.stdout);
  check('prints the draft', r.stdout.includes('+ Night mode everywhere'));
  check('prints a unified diff vs current whats_new', /-\+ Old release note line one/.test(r.stdout) && /\+\+ Night mode everywhere/.test(r.stdout.replace(/\n/g, ' ')) === false || /^\+\+ Night mode/m.test(r.stdout));
  check('diff labels both sides', /whats_new \(current\)/.test(r.stdout) && /whats_new \(draft\)/.test(r.stdout));
  call = lastCall();
  check('prompt carries the newest changelog entries', /Night mode for the dashboard/.test(call.prompt) && /rotates mid-sync/.test(call.prompt));
  check('prompt excludes older releases', !/Old stuff that must not leak/.test(call.prompt));
  check('prompt includes the current whats_new as a style example', /Old release note line one/.test(call.prompt));
  check('file untouched without --write', fs.readFileSync(path.join(APP_DIR, 'appstore-metadata.md'), 'utf8') === METADATA);
  check('no ASC credentials consulted (works offline)', !/not set up|p8/.test(r.stdout + r.stderr));

  r = rocket(['meta', 'Stubby', '--draft-whatsnew', '--write']);
  const md2 = fs.readFileSync(path.join(APP_DIR, 'appstore-metadata.md'), 'utf8');
  check('--write replaces whats_new', r.status === 0 && md2.includes('+ Night mode everywhere') && !md2.includes('Old release note line one'), r.stderr);
  check('--write leaves every other section intact',
    md2.includes('## name\nStubby') && md2.includes('Stubby does stub things, beautifully.') && md2.includes('https://example.com/support'));
  check('--write still tells the user to review + push via rocket meta', /rocket meta Stubby/.test(r.stdout));
  fs.writeFileSync(path.join(APP_DIR, 'appstore-metadata.md'), METADATA); // restore

  r = rocket(['meta', 'Stubby', '--draft-whatsnew'], { ROCKET_AI_PROVIDER: '' });
  check('draft-whatsnew with provider none → helpful error, file untouched',
    r.status === 1 && /AI is off/.test(r.stderr + r.stdout) && fs.readFileSync(path.join(APP_DIR, 'appstore-metadata.md'), 'utf8') === METADATA);

  // ---- phase 5: rocket qa author -------------------------------------------------
  console.log('phase 5: rocket qa author (draft file only, harness ignores it)');

  fs.mkdirSync(ROUND_DIR, { recursive: true });
  const realChecklist = JSON.stringify({ app: 'Stubby', version: '2.0.0', sections: [{ title: 'T', items: [{ id: 'stubby.t.old', title: 'old', steps: ['x'], expected: 'y' }] }] }, null, 2) + '\n';
  fs.writeFileSync(path.join(ROUND_DIR, 'stubby.json'), realChecklist);

  const VALID = {
    app: 'Stubby', version: '2.1.0',
    sections: [{
      title: 'Night mode',
      items: [
        { id: 'stubby.night.dashboard', title: 'Dashboard goes dark', steps: ['Open dashboard', 'Enable night mode'], expected: 'Dark palette everywhere.', tags: ['ui'] },
        { id: 'stubby.export.csv', title: 'CSV export', steps: ['Open reports', 'Tap export'], expected: 'A CSV file is produced.', minBuild: 9 },
      ],
    }],
  };
  setReply('```json\n' + JSON.stringify(VALID, null, 2) + '\n```');
  r = rocket(['qa', 'author', 'Stubby', '--round', ROUND]);
  check('qa author succeeds (fenced JSON tolerated)', r.status === 0, r.stderr || r.stdout);
  const draftPath = path.join(ROUND_DIR, 'stubby.draft.json');
  check('writes <app>.draft.json next to the round', fs.existsSync(draftPath));
  const draftJson = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
  check('draft matches the harness schema', draftJson.sections[0].items[1].minBuild === 9 && draftJson.sections[0].items[0].id === 'stubby.night.dashboard');
  check('draft printed to stdout', r.stdout.includes('stubby.night.dashboard'));
  check('the REAL checklist is untouched', fs.readFileSync(path.join(ROUND_DIR, 'stubby.json'), 'utf8') === realChecklist);
  check('output says draft + merge-by-hand', /DRAFT/.test(r.stdout) && /stubby\.json/.test(r.stdout));
  call = lastCall();
  check('qa prompt carried the changelog + id prefix', /Night mode for the dashboard/.test(call.prompt) && /stubby\./.test(call.prompt));

  const sum = spawnSync('node', [QA, 'summary', '--round', ROUND], { encoding: 'utf8' });
  check('qa harness ignores *.draft.json', sum.status === 0 && sum.stdout.includes('Stubby') && !/2\.1\.0/.test(sum.stdout), sum.stdout);

  setReply('I think you should test the new features! No JSON for you.');
  r = rocket(['qa', 'author', 'Stubby', '--round', ROUND]);
  check('non-JSON AI reply → non-zero + raw response shown', r.status === 1 && /did not return valid JSON/.test(r.stderr + r.stdout) && /No JSON for you/.test(r.stderr + r.stdout));

  setReply(JSON.stringify({ app: 'Stubby', sections: [{ title: 'T', items: [{ id: 'a', title: 't', steps: [], expected: '' }] }] }));
  r = rocket(['qa', 'author', 'Stubby', '--round', ROUND]);
  check('schema-invalid draft → non-zero with the problems listed', r.status === 1 && /steps/.test(r.stderr + r.stdout) && /expected/.test(r.stderr + r.stdout));

  r = rocket(['qa', 'author', 'Stubby', '--round', 'no-such-round-xyz']);
  check('unknown round → clear error', r.status === 1 && /no such round/.test(r.stderr + r.stdout));
} finally {
  fs.rmSync(ROUND_DIR, { recursive: true, force: true });
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log('');
console.log(`${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
