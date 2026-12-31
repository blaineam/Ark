import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APPLE = join(dirname(fileURLToPath(import.meta.url)), '../apple');
const DEVICES = { result: { devices: [
  { identifier: 'P1', deviceProperties: { name: 'Phone' }, hardwareProperties: { platform: 'iOS' }, connectionProperties: { pairingState: 'paired', tunnelState: 'disconnected' } },
  { identifier: 'P2', deviceProperties: { name: 'In a drawer' }, hardwareProperties: { platform: 'iOS' }, connectionProperties: { pairingState: 'paired', tunnelState: 'unavailable' } },
  { identifier: 'T1', deviceProperties: { name: 'Living room' }, hardwareProperties: { platform: 'tvOS' }, connectionProperties: { pairingState: 'paired', tunnelState: 'connected' } },
  { identifier: 'W1', deviceProperties: { name: 'Watch' }, hardwareProperties: { platform: 'watchOS' }, connectionProperties: { pairingState: 'paired', tunnelState: 'connected' } }] } };

/** A Mac made of stand-ins that write down how they were called. */
function mac(apple, { failInstall = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'try-')), bin = join(dir, 'bin'), log = join(dir, 'log');
  mkdirSync(bin); writeFileSync(log, ''); writeFileSync(join(dir, 'devices.json'), JSON.stringify(DEVICES));
  writeFileSync(join(dir, '.release.json'), JSON.stringify({ apple }));
  const tool = (name, body) => { writeFileSync(join(bin, name), `#!/bin/bash\necho "${name} $*" >> "${log}"\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  tool('xcrun', `for a; do [ "$last" != --json-output ] || cp "${dir}/devices.json" "$a"; last=$a; done\ncase "$*" in *install*"--device ${failInstall || 'none'} "*) exit 1 ;; esac`);
  tool('xcodebuild', `while [ $# -gt 0 ]; do case "$1" in -derivedDataPath) o=$2 ;; -destination) d=$2 ;; esac; shift; done
case "$d" in *iOS) f=Debug-iphoneos ;; *tvOS) f=Debug-appletvos ;; *) f=Debug ;; esac
mkdir -p "$o/Build/Products/$f/App.app" "$o/Build/Products/$f/Tests-Runner.app"; echo x.y.z > "$o/Build/Products/$f/App.app/Info.plist"; echo x.y.z.tests > "$o/Build/Products/$f/Tests-Runner.app/Info.plist"`);
  tool('plutil', 'cat "${@: -1}"'); tool('open', ''); tool('osascript', ''); tool('xcodegen', '');
  const run = (...args) => {
    writeFileSync(log, '');
    const r = spawnSync(process.execPath, [join(APPLE, 'try.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, TRY_BUILDS: join(dir, 'builds') } });
    return { ...r, calls: readFileSync(log, 'utf8') };
  };
  return { dir, run };
}
const APP = { bundleId: 'x.y.z', platforms: ['IOS', 'MAC_OS'], project: 'App.xcodeproj', scheme: 'App' };

test('it goes to what is connected and to this Mac, and never near a store', () => {
  const r = mac(APP).run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls, /install app --quiet --device P1 .*App\.app/); assert.match(r.calls, /launch .*--device P1 x\.y\.z/); assert.match(r.calls, /open .*App\.app/);
  assert.doesNotMatch(r.calls, /P2|T1|W1|archive|altool|notarytool|exportArchive|-configuration Release/);
});

test('one kind, one device, or only the list', () => {
  const m = mac({ ...APP, platforms: ['IOS', 'MAC_OS', 'TV_OS'], scheme: { IOS: 'App', MAC_OS: 'App', TV_OS: 'AppTV' } });
  let r = m.run('tvos'); assert.match(r.calls, /-scheme AppTV .*generic\/platform=tvOS/); assert.doesNotMatch(r.calls, /iOS|open/);
  r = m.run('--device', 'Phone'); assert.doesNotMatch(r.calls, /tvOS|open/);
  r = m.run('--list'); assert.match(r.stdout, /Phone, Living room, this Mac/); assert.doesNotMatch(r.calls, /xcodebuild/);
  assert.equal(m.run('--device', 'In a drawer').status, 1);
});

test('the project is made first, by the app or by XcodeGen, and one failed device is said', () => {
  const made = mac({ ...APP, prepare: 'echo "$PLATFORM" >> made' }); made.run();
  assert.equal(readFileSync(join(made.dir, 'made'), 'utf8'), 'IOS\nMAC_OS\n');
  const gen = mac({ ...APP, platforms: ['IOS'] }, { failInstall: 'P1' }); writeFileSync(join(gen.dir, 'project.yml'), '');
  const r = gen.run(); assert.match(r.calls, /xcodegen generate/); assert.equal(r.status, 1); assert.match(r.stderr, /✗ Phone/);
});

test('secrets go from the file to GitHub, are never printed, and one that is there stays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secrets-')), key = join(dir, 'k.p8');
  writeFileSync(key, '-----BEGIN PRIVATE KEY-----\nSECRETPART\n-----END PRIVATE KEY-----\n'); writeFileSync(join(dir, 'reg.json'), '{"a":1}');
  writeFileSync(join(dir, 'gh'), `#!/bin/bash\nif [ "$2" = list ]; then printf 'ASC_KEY_ID\\t2026\\n'; else cat > "${dir}/$3"; fi\n`); chmodSync(join(dir, 'gh'), 0o755);
  const run = (...a) => spawnSync('bash', [join(APPLE, 'set-secrets.sh'), ...a], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, ASC_KEY_ID: 'K1', ASC_ISSUER_ID: 'I1', APPLE_TEAM_ID: 'T1' } });
  let r = run('--dry-run', 'me/app'); assert.match(r.stdout, /me\/app has no APPLE_TEAM_ID/); assert.equal(existsSync(join(dir, 'APPLE_TEAM_ID')), false);
  r = run('--key', key, '--registry', join(dir, 'reg.json'), 'me/app'); assert.equal(r.status, 0, r.stderr);
  assert.equal(Buffer.from(readFileSync(join(dir, 'ASC_KEY_P8_BASE64'), 'utf8'), 'base64').toString(), readFileSync(key, 'utf8'));
  assert.equal(readFileSync(join(dir, 'APPLE_TEAM_ID'), 'utf8'), 'T1'); assert.equal(existsSync(join(dir, 'ASC_KEY_ID')), false);
  assert.doesNotMatch(r.stdout + r.stderr, /T1|I1|SECRETPART/);
  assert.equal(run('--key', join(dir, 'reg.json'), 'me/app').status, 1);
});
