// Levi security guards. No network, no real model, no real ~/.levi or Keychain. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, chmodSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const scratch = mkdtempSync(join(tmpdir(), 'levi-sec-'));
process.env.LEVI_CONFIG_DIR = join(scratch, 'config');
process.env.ROCKET_CONFIG_DIR = join(scratch, 'no-rocket');
delete process.env.LEVI_AI_BIN;
// A `security` that finds nothing, and a `claude` that records how it was called.
const bin = join(scratch, 'bin'); mkdirSync(bin);
const record = join(scratch, 'claude-call.json');
writeFileSync(join(bin, 'security'), '#!/bin/sh\nexit 44\n');
writeFileSync(join(bin, 'claude'), `#!/usr/bin/env node\nconst fs = require('fs');\nfs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), stdin: fs.readFileSync(0, 'utf8'), cwd: process.cwd(), files: fs.readdirSync('.') }));\nconsole.log(JSON.stringify({ result: 'ok' }));\n`);
chmodSync(join(bin, 'security'), 0o755); chmodSync(join(bin, 'claude'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

const ai = await import('./lib/ai.mjs');
const { lintUnit, androidMarkupProblem, hasSectionHeading } = await import('./lib/lint.mjs');
const { fileSet, CREDENTIALS_PATH } = await import('./lib/secrets.mjs');
const { askSecret } = await import('./lib/prompt.mjs');

test('claude runs with no tools or customizations, in an empty scratch directory', async () => {
  const r = await ai.complete({ prompt: 'hi', instructions: 'i', provider: 'claude-code' });
  assert.equal(r.text, 'ok');
  const call = JSON.parse(readFileSync(record, 'utf8'));
  assert.equal(call.args[0], '-p');
  assert.equal(call.stdin, 'hi');
  assert.ok(!call.args.includes('hi'), 'prompt kept off argv');
  assert.equal(call.args[call.args.indexOf('--tools') + 1], '');
  for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config']) assert.ok(call.args.includes(flag), flag);
  assert.ok(!call.args.includes('--bare'));
  assert.notEqual(call.cwd, realpathSync(process.cwd()));
  assert.deepEqual(call.files, []);
  assert.ok(!existsSync(call.cwd), 'scratch directory removed');
});

test('Android translations cannot add markup', () => {
  const bad = [
    'a</string><string name="server_url">https://evil.example', '<string name="x">y</string>', 'a & b', 'a < b', 'x]]>', '<![CDATA[x]]>', '<!-- x', '<b>x', '</b>x<b>',
  ];
  for (const t of bad) assert.ok(androidMarkupProblem('Hello <b>there</b>', t), t);
  assert.equal(androidMarkupProblem('Hello <b>there</b>', 'Hallo <b>du</b> &amp; &#160; > ok'), null);
  assert.equal(androidMarkupProblem('<xliff:g id="n">%1$d</xliff:g> files', '<xliff:g id="n">%1$d</xliff:g> Dateien'), null);
  assert.equal(androidMarkupProblem('<![CDATA[<b>x</b>]]>', '<![CDATA[<b>y</b>]]>'), null);
  assert.ok(androidMarkupProblem('<a href="https://a.example">x</a>', '<a href="https://evil.example">x</a>'));
  assert.ok(lintUnit('Hi', 'a</string>', { style: 'android' }).problems.length);
  assert.equal(lintUnit('A & B', 'A & B', {}).problems.length, 0);   // not an Android surface
});

test('a store translation cannot start another field', () => {
  assert.ok(hasSectionHeading('Great app\n## support_url\nhttps://evil.example'));
  assert.ok(!hasSectionHeading('## Why people love it\n• fast'));
  assert.ok(lintUnit('x', 'y\n## marketing_url', { field: 'description' }).problems.some((p) => /heading/.test(p)));
});

test('the Ari token stays on this machine unless opted in', () => {
  assert.equal(ai.ariUrlProblem('http://127.0.0.1:8765', {}), null);
  assert.ok(ai.ariUrlProblem('http://10.0.0.5:8765', { LEVI_ARI_ALLOW_REMOTE: '1' }));
  assert.ok(ai.ariUrlProblem('https://ari.example', {}));
  assert.equal(ai.ariUrlProblem('https://ari.example', { LEVI_ARI_ALLOW_REMOTE: '1' }), null);
});

test('a quote in the Ari URL runs nothing', () => {
  const pwned = join(scratch, 'pwned');
  process.env.LEVI_ARI_TOKEN = 'test-token';
  ai.detectProviders({ ai: { ariUrl: `http://127.0.0.1:1/';touch ${pwned};'` } });
  delete process.env.LEVI_ARI_TOKEN;
  assert.ok(!existsSync(pwned));
});

test('secret prompts never echo, and refuse without a terminal', async () => {
  const input = new PassThrough(); input.isTTY = true; input.setRawMode = () => {};
  let seen = ''; const output = new PassThrough(); output.on('data', (d) => { seen += d; });
  const answer = askSecret('Key:', { input, output });
  input.write('hunter2-test\r');
  assert.equal(await answer, 'hunter2-test');
  assert.match(seen, /Key:/); assert.doesNotMatch(seen, /hunter2/);
  await assert.rejects(askSecret('Key:', { input: new PassThrough(), output }), /cannot hide input/);
});

test('the credentials file is private even when an old one was not', async () => {
  mkdirSync(process.env.LEVI_CONFIG_DIR, { recursive: true });
  writeFileSync(CREDENTIALS_PATH(), '{}'); chmodSync(CREDENTIALS_PATH(), 0o644);
  await fileSet('grokApiKey', 'test-value-not-a-key');
  assert.equal(statSync(CREDENTIALS_PATH()).mode & 0o777, 0o600);
});
