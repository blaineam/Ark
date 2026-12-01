// Soren security guards. No VM, no real suites, no real ~/.soren or Keychain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const scratch = mkdtempSync(join(tmpdir(), 'soren-sec-'));
process.env.SOREN_CONFIG_DIR = join(scratch, 'config');

const config = await import('../lib/config.mjs');
const { streamMasker, ensurePrivateDir, getRunner } = await import('../lib/runners.mjs');
const { writeJUnit } = await import('../lib/report.mjs');
const vm = await import('../lib/vm.mjs');

test('only the credentials a project declares are loaded; the file is private', async () => {
  mkdirSync(config.CONFIG_DIR, { recursive: true });
  writeFileSync(config.CREDENTIALS_PATH, '{}'); chmodSync(config.CREDENTIALS_PATH, 0o644);
  await config.saveCredentials({ MINE: 'value-mine', SETUP_ONLY: 'value-setup', OTHER_APP: 'value-other' });
  assert.equal(statSync(config.CREDENTIALS_PATH).mode & 0o777, 0o600);
  const names = config.declaredSecrets({ name: 'MyApp', suites: { a: { secrets: ['MINE'] } } },
    { projects: { myapp: { requiredEnv: ['SETUP_ONLY'] }, Other: { requiredEnv: ['OTHER_APP'] } } });
  assert.deepEqual([...names].sort(), ['MINE', 'SETUP_ONLY']);
  const env = { MINE: 'from-env' };
  assert.deepEqual(await config.hydrateCredentials(env, names), ['SETUP_ONLY']);
  assert.deepEqual(env, { MINE: 'from-env', SETUP_ONLY: 'value-setup' });
});

test('a secret split across chunks never gets out', () => {
  for (const secret of ['s3cr3t-value', 'line-one\nline-two\nline-three']) {
    const text = `before\nkey=${secret} after\ntail`;
    for (let cut = 1; cut < text.length; cut++) {
      const m = streamMasker([secret]);
      const first = m.push(text.slice(0, cut));
      const all = first + m.push(text.slice(cut)) + m.flush();
      assert.equal(all, text.replace(secret, '••••••'), `cut at ${cut}`);
    }
    const m = streamMasker([secret]);
    let out = '';
    for (const ch of text) out += m.push(ch);
    assert.equal(out + m.flush(), text.replace(secret, '••••••'));
  }
  assert.equal(streamMasker([]).push('as is'), 'as is');
});

test('a cmd suite masks a secret its child writes in two pieces', async () => {
  const logged = [];
  const r = await getRunner('cmd')({ name: 'c', cmd: process.execPath, args: ['-e', "process.stdout.write('k=s3cr3t-'); setTimeout(() => process.stdout.write('value\\n'), 100)"] },
    { root: scratch, project: 'p', env: process.env, mask: ['s3cr3t-value'], log: (l) => logged.push(l) });
  assert.ok(r.ok);
  assert.doesNotMatch(r.output + logged.join('\n'), /s3cr3t|value/);
});

test('build folders must be ours and not writable by others', () => {
  const good = join(scratch, 'dd');
  ensurePrivateDir(good); ensurePrivateDir(good);
  assert.equal(statSync(good).mode & 0o777, 0o700);
  const link = join(scratch, 'dd-link'); symlinkSync(good, link);
  assert.throws(() => ensurePrivateDir(link), /refusing/);
  const open = join(scratch, 'dd-open'); mkdirSync(open); chmodSync(open, 0o777);
  assert.throws(() => ensurePrivateDir(open), /refusing/);
});

test('test output cannot break out of the JUnit CDATA', async () => {
  const path = join(scratch, 'j.xml');
  await writeJUnit(path, [{ name: 's', ok: false, ms: 1, summary: 'x', output: 'a\u0001]]></failure><testcase name="forged"/><![CDATA[' }]);
  const xml = readFileSync(path, 'utf8');
  const outsideCdata = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  assert.doesNotMatch(outsideCdata, /forged/);
  assert.doesNotMatch(xml, /\u0001/);
});

test('dialog watcher: valid shell, self-expiring, narrowed, and stopped as root', () => {
  const script = vm.watcherScript('soren', { maxS: 90.4 });
  assert.equal(spawnSync('bash', ['-n', '-c', script]).status, 0);
  assert.match(script, /\$SECONDS -lt 91/);
  assert.doesNotMatch(script, /SecurityAgent|universalAccessAuthWarn/);
  const buttons = new RegExp(vm.DIALOG_BUTTONS, 'i');
  for (const b of ['Allow', 'OK', 'Continue', 'Allow While Using App']) assert.ok(buttons.test(b), b);
  for (const b of ['Don’t Allow', "Don't Allow", 'Always Allow', 'OK and Delete', 'Continue to Erase']) assert.ok(!buttons.test(b), b);
  assert.ok(new RegExp(vm.DIALOG_OWNERS).test('UserNotificationCenter'));
  const kills = vm.stopWatcherCommand.match(/pkill/g).length;
  assert.equal(vm.stopWatcherCommand.match(/sudo -n pkill/g).length, kills);
  assert.equal(spawnSync('sh', ['-n', '-c', vm.stopWatcherCommand]).status, 0);
  assert.ok(new RegExp('soren-dialog-[w]atch').test(script));
  assert.equal(vm.resolveVmConfig(true, {}, '/h').dismissDialogs, true);   // still on by default
  assert.equal(vm.resolveVmConfig({ dialogOwners: 'X' }, {}, '/h').dialogOwners, 'X');
});
