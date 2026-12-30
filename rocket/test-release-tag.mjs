// The Mac follows the same rule as GitHub: the tag decides who gets a version. Real Rocket, pretend stores, real git.
// node --test test-release-tag.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { clearedForEveryone, tagAtHead, tagPrefix, workflowsOnTag } from './lib/release-tag.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function setup(t, { release } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'rocket-tag-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const app = join(tmp, 'repo', 'app'), cfg = join(tmp, 'cfg'), bin = join(tmp, 'bin'), log = join(tmp, 'log');
  for (const d of [join(app, 'Scripts'), cfg, bin]) mkdirSync(d, { recursive: true });
  const git = (...a) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', '-c', 'commit.gpgsign=false', '-C', join(tmp, 'repo'), ...a], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  if (release) writeFileSync(join(app, '.release.json'), JSON.stringify(release));
  writeFileSync(join(app, 'Scripts', 'asc-upload.sh'), '');
  git('add', '-A'); git('commit', '-qm', 'app');
  // `rocket build` runs the app's upload script with zsh.
  writeFileSync(join(bin, 'zsh'), '#!/bin/sh\necho "UPLOAD TestFlight" >> "$FAKE_LOG"\n'); chmodSync(join(bin, 'zsh'), 0o755);
  const key = join(tmp, 'key.p8'), pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  writeFileSync(key, pem);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  writeFileSync(join(cfg, 'config.json'), JSON.stringify({ ascKeyId: 'K', ascIssuerId: 'I', ascKeyPath: key,
    apps: [{ name: 'Pretend', dir: app, bundleId: 'com.example.pretend', play: { packageName: 'com.example.pretend' }, ms: { appId: 'MS1' } }] }));
  const aab = join(tmp, 'app.aab'); writeFileSync(aab, 'aab');
  const rocket = (...args) => {
    rmSync(log, { force: true });
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(join(HERE, 'test-fake-stores.mjs')).href, join(HERE, 'rocket.mjs'), ...args], {
      encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, ROCKET_CONFIG_DIR: cfg, FAKE_LOG: log, FAKE_VERSION: '1.2.3',
        PLAY_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'x@example.com', private_key: rsa }), MS_TENANT_ID: 't', MS_CLIENT_ID: 'c', MS_CLIENT_SECRET: 's' } });
    return { code: r.status, out: r.stdout + r.stderr, sent: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  };
  return { app, git, rocket, aab, tmp };
}
const REVIEW = /reviewSubmission/, PLAY_PRODUCTION = /tracks\/production/, PLAY_CLOSED = /tracks\/alpha/, STORE = /devcenter\.microsoft\.com.*commit/;

test('an rc goes to TestFlight and the closed test, and nowhere public', (t) => {
  const s = setup(t); s.git('tag', 'v1.2.3-rc.1');
  const r = s.rocket('ship', 'Pretend', '--aab', s.aab, '--zip', s.aab);
  assert.equal(r.code, 0, r.out);
  assert.match(r.sent, /UPLOAD TestFlight/); assert.match(r.sent, PLAY_CLOSED);
  assert.doesNotMatch(r.sent, REVIEW); assert.doesNotMatch(r.sent, PLAY_PRODUCTION); assert.doesNotMatch(r.sent, /microsoft/);
});

test('a plain tag goes to App Review and Play production', (t) => {
  const s = setup(t); s.git('tag', 'v1.2.3');
  const r = s.rocket('ship', 'Pretend', '--aab', s.aab);
  assert.equal(r.code, 0, r.out);
  assert.match(r.sent, REVIEW); assert.match(r.sent, PLAY_PRODUCTION); assert.doesNotMatch(r.sent, PLAY_CLOSED);
});

test('a plain tag never changes the price or how the version is released after approval', (t) => {
  const s = setup(t); s.git('tag', 'v1.2.3');
  const { sent } = s.rocket('ship', 'Pretend');
  assert.match(sent, REVIEW);
  assert.doesNotMatch(sent, /releaseType|earliestReleaseDate|[Pp]rice|releaseRequests|phasedRelease/);
});

test('submitting by hand needs the plain tag, for every public store', (t) => {
  const s = setup(t); s.git('tag', 'v1.2.3-rc.1');
  for (const args of [['submit', 'Pretend', '1.2.3'], ['submit', 'Pretend', '1.2.3-rc.1'],
    ['submit', 'Pretend', '1.2.3', '--store', 'play', '--track', 'production', '--aab', s.aab],
    ['submit', 'Pretend', '1.2.3', '--store', 'ms', '--no-wait'], ['submit', 'Pretend', '--store', 'ms', '--no-wait']]) {
    const r = s.rocket(...args);
    assert.notEqual(r.code, 0, args.join(' ')); assert.equal(r.sent, '', args.join(' '));
  }
  assert.match(s.rocket('submit', 'Pretend', '1.2.3').out, /git tag v1\.2\.3 && git push origin v1\.2\.3/);
  s.git('tag', 'v1.2.3');
  assert.match(s.rocket('submit', 'Pretend', '1.2.3').sent, REVIEW);
  assert.match(s.rocket('submit', 'Pretend', '1.2.3', '--store', 'play', '--track', 'production', '--aab', s.aab).sent, PLAY_PRODUCTION);
  assert.match(s.rocket('submit', 'Pretend', '1.2.3', '--store', 'ms', '--no-wait').sent, STORE);
});

test('what only testers see needs no plain tag', (t) => {
  const s = setup(t);
  const attach = s.rocket('submit', 'Pretend', '1.2.3', '--attach-only');
  assert.equal(attach.code, 0, attach.out); assert.match(attach.sent, /PATCH .*appStoreVersions\/V1/); assert.doesNotMatch(attach.sent, REVIEW);
  assert.match(s.rocket('submit', 'Pretend', '1.2.3', '--store', 'play', '--track', 'alpha', '--aab', s.aab).sent, PLAY_CLOSED);
});

test('no tag, a mistyped tag and a dry run send nothing', (t) => {
  const s = setup(t);
  assert.deepEqual([s.rocket('ship', 'Pretend')].map((r) => [r.code, r.sent]), [[1, '']]);
  s.git('tag', 'v1.2.3-rc1'); s.git('tag', 'v1.2.3-finish.1');
  assert.deepEqual([s.rocket('ship', 'Pretend')].map((r) => [r.code, r.sent]), [[1, '']]);
  s.git('tag', 'v1.2.3');
  const dry = s.rocket('ship', 'Pretend', '--dry-run');
  assert.equal(dry.code, 0); assert.equal(dry.sent, ''); assert.match(dry.out, /everyone: App Review/);
});

test('a plain tag wins over the rc on the same commit; an app may name its own prefix', (t) => {
  const s = setup(t, { release: { tagPrefix: 'apple-v' } });
  assert.equal(tagPrefix(s.app), 'apple-v');
  s.git('tag', 'v9.0.0'); assert.equal(tagAtHead(s.app), null);   // another product's tag in the same repository
  s.git('tag', 'apple-v1.2.3-rc.2'); assert.equal(tagAtHead(s.app).channel, 'testers');
  assert.equal(clearedForEveryone(s.app, '1.2.3').ok, false);
  s.git('tag', 'apple-v1.2.3'); assert.equal(tagAtHead(s.app).channel, 'production');
  assert.equal(clearedForEveryone(s.app, '1.2.3').ok, true);
});

test('a tag cut on GitHub counts before it is fetched', (t) => {
  const s = setup(t), origin = join(s.tmp, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', origin]); s.git('remote', 'add', 'origin', origin); s.git('push', '-q', 'origin', 'main');
  assert.equal(clearedForEveryone(s.app, '1.2.3').ok, false);
  execFileSync('git', ['-C', origin, 'tag', 'v1.2.3', 'main']);
  assert.equal(clearedForEveryone(s.app, '1.2.3').ok, true);
});

test('knows when a tag starts a release on GitHub', (t) => {
  const s = setup(t), dir = join(s.tmp, 'repo', '.github', 'workflows'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.yml'), 'on:\n  push:\n    tags: ["v*"]\n');
  writeFileSync(join(dir, 'b.yml'), "on:\n  push:\n    tags:\n      - 'android-v*'   # Play\n      # more\n      - 'web-v*'\njobs:\n  - x\n");
  writeFileSync(join(dir, 'c.yml'), 'on:\n  push:\n    branches: [main]\n');
  assert.deepEqual(workflowsOnTag(s.app, 'v1.2.3'), ['a.yml']);
  assert.deepEqual(workflowsOnTag(s.app, 'web-v1.2.3'), ['b.yml']);
  assert.deepEqual(workflowsOnTag(s.app, 'apple-v1.2.3'), []);
});
