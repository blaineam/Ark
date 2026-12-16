import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vm from '../lib/vm.mjs';

test('config: suite > env > default', () => {
  const env = { SOREN_VM_HOST: '1.2.3.4', SOREN_VM_USER: 'envuser' };
  const c = vm.resolveVmConfig(true, env, '/h');
  assert.equal(c.host, '1.2.3.4'); assert.equal(c.user, 'envuser'); assert.equal(c.key, '/h/.ssh/soren_vm_ed25519');
  const d = vm.resolveVmConfig({ host: '9.9.9.9', user: 'u', key: '/k' }, env, '/h');
  assert.deepEqual([d.host, d.user, d.key], ['9.9.9.9', 'u', '/k']);
  assert.equal(vm.resolveVmConfig(true, {}, '/h').host, '');
});

test('ssh args are non-interactive and key-pinned', () => {
  const a = vm.sshBaseArgs(vm.resolveVmConfig(true, {}, '/h'));
  assert.ok(a.includes('BatchMode=yes') && a.includes('IdentitiesOnly=yes') && a.includes('ConnectTimeout=10'));
});

const LEASES = `{\n\tname=ubuntu\n\tip_address=192.168.64.2\n}\n{\n\tname=SorensVlMachine\n\tip_address=192.168.64.4\n}\n{\n\tname=WIN\n\tip_address=192.168.64.3\n}\n`;
test('discovery: leases, arp, ordering, subnet filter', () => {
  const leases = vm.parseLeases(LEASES);
  assert.equal(leases.length, 3);
  const arp = vm.parseArp('? (192.168.64.9) at 1:2:3 on bridge100 ifscope [bridge]\n? (10.0.0.1) at a:b on en0\n? (192.168.64.8) at (incomplete) on bridge100\n', 'bridge100');
  assert.deepEqual(arp, ['192.168.64.9']);
  const ord = vm.orderCandidates(leases, arp, 'soren');
  assert.equal(ord[0], '192.168.64.4'); assert.equal(ord.at(-1), '192.168.64.9');
  const cfg = vm.resolveVmConfig(true, {}, '/h');
  const c = vm.candidateHosts(cfg, { readFile: () => LEASES + '{\n\tname=lan\n\tip_address=10.0.0.5\n}', run: () => '' });
  assert.ok(!c.includes('10.0.0.5')); assert.equal(c[0], '192.168.64.4');
});

test('lock: acquire, contention, stale pid, stale age, release by owner only', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'lk-')), 'l');
  assert.ok(vm.tryAcquire(dir, 'a', { pid: 111, alive: () => true }).ok);
  const busy = vm.tryAcquire(dir, 'b', { pid: 222, alive: () => true });
  assert.equal(busy.ok, false); assert.equal(busy.owner.label, 'a');
  assert.ok(vm.tryAcquire(dir, 'c', { pid: 333, alive: () => false }).ok, 'dead owner → takeover');
  assert.ok(vm.tryAcquire(dir, 'd', { pid: 444, alive: () => true, now: Date.now() + 5 * 3600_000 }).ok, 'too old → takeover');
  vm.release(dir, 999); assert.ok(existsSync(dir), 'not the owner → untouched');
  vm.release(dir, 444); assert.ok(!existsSync(dir));
});

test('lock: ownerless fresh dir is respected, old one is stale', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'lk-')), 'l');
  mkdirSync(dir);
  assert.equal(vm.tryAcquire(dir, 'x', {}).ok, false);
  assert.ok(vm.tryAcquire(dir, 'x', { now: Date.now() + 60_000 }).ok);
});

test('paths, xctestrun lookup', () => {
  const dd = mkdtempSync(join(tmpdir(), 'dd-'));
  assert.equal(vm.findXctestrun(dd), null);
  mkdirSync(vm.productsDir(dd), { recursive: true });
  writeFileSync(join(vm.productsDir(dd), 'App_macosx.xctestrun'), '');
  assert.equal(vm.findXctestrun(dd), join(dd, 'Build/Products/App_macosx.xctestrun'));
});

test('host build args: build-for-testing, coverage, no result bundle', () => {
  const a = vm.hostBuildArgs({ projFlag: '-project', projPath: '/p/A.xcodeproj', scheme: 'A', destination: 'platform=macOS', signArgs: ['CODE_SIGNING_ALLOWED=NO'], dd: '/tmp/dd', coverage: true, extraArgs: ['-only-testing:T'] });
  assert.equal(a[0], 'build-for-testing');
  assert.ok(a.includes('CODE_SIGNING_ALLOWED=NO') && a.includes('-enableCodeCoverage') && a.includes('-only-testing:T'));
  assert.ok(!a.includes('-resultBundlePath'));
});

test('guest selection keeps only test-selection flags', () => {
  assert.deepEqual(vm.guestSelectionArgs(['-only-testing:A/B', 'FOO=1', '-skip-testing', 'C', '-testPlan', 'P', '-quiet']),
    ['-only-testing:A/B', '-skip-testing', 'C', '-testPlan', 'P']);
});

test('guest command: DEVELOPER_DIR, result bundle, serial, no host app paths', () => {
  const c = vm.guestTestCommand({ runDir: '/Users/soren/qa/run-1', xctestrun: '/tmp/dd/Build/Products/A.xctestrun', selection: ['-only-testing:T'] });
  assert.match(c, /DEVELOPER_DIR='\/Applications\/Xcode.app\/Contents\/Developer'/);
  assert.match(c, /'-resultBundlePath' '\/Users\/soren\/qa\/run-1\/result.xcresult'/);
  assert.match(c, /'-parallel-testing-enabled' 'NO'/);
  assert.match(c, /exec xcodebuild 'test-without-building'/);
  assert.match(vm.guestKillCommand('/Users/soren/qa/run-1'), /pkill -f '\/Users\/soren\/qa\/run-1\/result.xcresult'/);
  assert.match(vm.guestPruneCommand('qa', 3), /tail -n \+4/);
});

test('unreachable message is actionable', () => {
  const m = vm.unreachableMessage(vm.resolveVmConfig(true, {}, '/h'), ['192.168.64.4']);
  assert.match(m, /SOREN_VM_HOST/); assert.match(m, /192\.168\.64\.4/);
  assert.equal(vm.EXIT_VM_UNREACHABLE, 75);
});

test('unreachable explicit host fails fast with the distinct code', async () => {
  const cfg = { ...vm.resolveVmConfig({ host: '192.0.2.1', connectTimeoutS: 1, autoStart: false }, {}, '/h'), key: '/nonexistent' };
  const r = await vm.runInGuest({ cfg, dd: '/tmp/x', xctestrun: 'x', resultBundle: null, label: 't', ctx: {} });
  assert.equal(r.code, 75); assert.ok(r.unreachable);
});

test('a green run that executed 0 tests becomes a failure', () => {
  const ok = '** TEST SUCCEEDED **\n';
  assert.equal(vm.failIfNoTests(0, ok, { total: 0, failed: 0 }).code, 1);
  assert.match(vm.failIfNoTests(0, ok, { total: 0, failed: 0 }).out, /TEST FAILED/);
  assert.equal(vm.failIfNoTests(0, ok, { total: 3, failed: 0 }).code, 0);
  assert.equal(vm.failIfNoTests(0, ok, null).code, 0);
  assert.equal(vm.failIfNoTests(1, ok, { total: 0 }).code, 1);
});

const UTM_LIST = `UUID                                 Status   Name\nAAAAAAAA-1111-2222-3333-444444444444 stopped  Soren\nBBBBBBBB-1111-2222-3333-444444444444 started  Win11\n`;
test('auto-start: parses utmctl list', () => {
  const rows = vm.parseUtmList(UTM_LIST);
  assert.deepEqual(rows.map((r) => [r.status, r.name]), [['stopped', 'Soren'], ['started', 'Win11']]);
});

test('auto-start: reachable guest is never touched', async () => {
  const cfg = vm.resolveVmConfig(true, {}, '/h');
  const calls = [];
  const r = await vm.ensureHostStartingVm(cfg, { ensure: () => ({ cfg }), run: (c, a) => { calls.push(a); return { status: 0 }; } });
  assert.equal(r.error, undefined); assert.equal(calls.length, 0);
});

test('auto-start: stopped guest is started, then SSH is awaited', async () => {
  const cfg = vm.resolveVmConfig(true, {}, '/h');
  const calls = []; let probes = 0;
  const run = (c, a) => { calls.push(a.join(' ')); return a[0] === 'list' ? { status: 0, stdout: UTM_LIST } : { status: 0, stdout: '' }; };
  const ensure = () => (++probes < 3 ? { cfg, error: 'down' } : { cfg: { ...cfg, host: '192.168.64.4' } });
  const r = await vm.ensureHostStartingVm(cfg, { ensure, run, wait: async () => {}, now: () => 0 });
  assert.equal(r.error, undefined); assert.equal(r.cfg.host, '192.168.64.4');
  assert.ok(calls.includes('start AAAAAAAA-1111-2222-3333-444444444444'));
  assert.ok(!calls.some((c) => c.includes('BBBBBBBB')), 'only the Soren VM is started');
});

test('auto-start: utmctl refused / no such VM / SSH never answers → original error stays, with the reason', async () => {
  const cfg = vm.resolveVmConfig(true, {}, '/h');
  const down = () => ({ cfg, error: 'QA VM unreachable' });
  let r = await vm.ensureHostStartingVm(cfg, { ensure: down, run: () => ({ status: 1, stderr: 'Error -1743' }) });
  assert.match(r.error, /^QA VM unreachable.*utmctl list failed.*-1743/);
  r = await vm.ensureHostStartingVm(cfg, { ensure: down, run: () => ({ status: 0, stdout: 'UUID Status Name\n' }) });
  assert.match(r.error, /no UTM VM named like/);
  let t = 0;
  r = await vm.ensureHostStartingVm(cfg, { ensure: down, run: (c, a) => (a[0] === 'list' ? { status: 0, stdout: UTM_LIST } : { status: 0 }), wait: async () => {}, now: () => (t += 100_000) });
  assert.match(r.error, /SSH never answered/);
  r = await vm.ensureHostStartingVm({ ...cfg, autoStart: false }, { ensure: down, run: () => { throw new Error('must not run'); } });
  assert.equal(r.error, 'QA VM unreachable');
});

test('auto-start: default name matches "macOS" and "Soren" but not other VMs', async () => {
  const cfg = vm.resolveVmConfig(true, {}, '/h');
  const list = 'UUID Status Name\nAAAAAAAA-1111-2222-3333-444444444444 stopped  haven-linux\nCCCCCCCC-1111-2222-3333-444444444444 stopped  macOS\n';
  const calls = [];
  await vm.ensureHostStartingVm(cfg, { ensure: () => ({ cfg, error: 'down' }), run: (c, a) => { calls.push(a.join(' ')); return { status: 0, stdout: list }; }, wait: async () => {}, now: (() => { let t = 0; return () => (t += 1e6); })() });
  assert.ok(calls.includes('start CCCCCCCC-1111-2222-3333-444444444444')); assert.ok(!calls.some((c) => c.includes('AAAAAAAA')));
  assert.equal(vm.resolveVmConfig({ utmName: 'qa' }, {}, '/h').utmName, 'qa');
  assert.equal(vm.resolveVmConfig(true, { SOREN_VM_UTM: 'x' }, '/h').utmName, 'x');
});

import { parseSimDestination, guestProductsPrep, guestProductsDrop, guestTestCommand, simVmEnabled, guestSimPrep } from '../lib/vm.mjs';
import { test as t2 } from 'node:test';
import assert2 from 'node:assert/strict';
t2('simulator destinations: per-app names map to a device type, OS pins are dropped, non-iPhone/iPad stay local', () => {
  assert2.deepEqual(parseSimDestination('platform=iOS Simulator,name=Demo UI iPad Pro 13-inch (M5),OS=27.0'), { platform: 'iOS', name: 'Demo UI iPad Pro 13-inch (M5)', type: 'iPad Pro 13-inch (M5)' });
  assert2.equal(parseSimDestination('platform=iOS Simulator,name=iPhone 17 Pro').type, 'iPhone 17 Pro');
  assert2.equal(parseSimDestination('platform=watchOS Simulator,name=Apple Watch Series 11'), null);
  assert2.equal(parseSimDestination('platform=macOS'), null);
});
t2('guest test command: macOS unchanged, simulator creates+boots the device first and runs against it by name', () => {
  const mac = guestTestCommand({ runDir: '/r', xctestrun: '/x.xctestrun' });
  assert2.match(mac, /platform=macOS/); assert2.doesNotMatch(mac, /simctl/);
  const sim = guestTestCommand({ runDir: '/r', xctestrun: '/x.xctestrun', destination: 'platform=iOS Simulator,name=Blip UI iPhone 17 Pro,OS=27.0' });
  assert2.match(sim, /simctl create/); assert2.match(sim, /xcodebuild/); assert2.match(sim, /simctl delete/); assert2.match(sim, /platform=iOS Simulator,name=Blip UI iPhone 17 Pro'/); assert2.doesNotMatch(sim, /OS=/);
});
t2('simVmEnabled reads the env switch', () => {
  assert2.equal(simVmEnabled({ SOREN_VM_SIM: '1' }, '/nonexistent'), true);
  assert2.equal(simVmEnabled({ SOREN_VM_SIM: '0' }, '/nonexistent'), false);
  assert2.equal(simVmEnabled({}, '/nonexistent'), false);
});

import { macVmEnabled } from '../lib/vm.mjs';
t2('macVmEnabled reads the env switch', () => {
  assert2.equal(macVmEnabled({ SOREN_VM_MACOS: '1' }, '/nonexistent'), true);
  assert2.equal(macVmEnabled({ SOREN_VM_MACOS: '0' }, '/nonexistent'), false);
  assert2.equal(macVmEnabled({}, '/nonexistent'), false);
});

test('parseSimDestination resolves id= destinations through the host device list', () => {
  const lookup = (u) => (u === '5EC4996F-B4D7-4D1B-8909-665CB6F0F4F3' ? { name: 'iPad Pro 13-inch (M5)', type: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5-12GB' } : null);
  assert.deepEqual(parseSimDestination('platform=iOS Simulator,id=5EC4996F-B4D7-4D1B-8909-665CB6F0F4F3', lookup), { platform: 'iOS', name: 'iPad Pro 13-inch (M5)', type: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5-12GB' });
  assert.equal(parseSimDestination('platform=iOS Simulator,id=00000000-0000-0000-0000-000000000000', lookup), null);
});

test('guest products: land on the data volume behind a symlink, with a plain mkdir fallback and a full drop', () => {
  const pr = '/private/tmp/soren-dd-demo-ui/Build/Products';
  const prep = vm.guestProductsPrep(pr, '/Volumes/QA');
  assert.match(prep, /\[ -d '\/Volumes\/QA' \]/);
  assert.match(prep, /ln -sfn '\/Volumes\/QA\/private\/tmp\/soren-dd-demo-ui\/Build\/Products' '\/private\/tmp\/soren-dd-demo-ui\/Build\/Products'/);
  assert.match(prep, /else mkdir -p '\/private\/tmp\/soren-dd-demo-ui\/Build\/Products'; fi && rsync$/);
  assert.equal(vm.guestProductsDrop(pr, '/Volumes/QA'), "rm -rf '/Volumes/QA/private/tmp/soren-dd-demo-ui/Build/Products' '/private/tmp/soren-dd-demo-ui/Build/Products'");
});

test('findXctestrun picks the scheme\'s own file when several share a derived-data folder', () => {
  const dd = mkdtempSync(join(tmpdir(), 'xtr-'));
  const p = join(dd, 'Build', 'Products'); mkdirSync(p, { recursive: true });
  writeFileSync(join(p, 'DemoUITests_iphonesimulator27.2-arm64.xctestrun'), '');
  writeFileSync(join(p, 'Demo_iphonesimulator27.2-arm64.xctestrun'), '');
  assert.match(vm.findXctestrun(dd, 'Demo'), /\/Demo_iphonesimulator/);
  assert.match(vm.findXctestrun(dd, 'DemoUITests'), /DemoUITests_iphonesimulator/);
  assert.ok(vm.findXctestrun(dd));
});

test('guestSourceRsyncArgs: ships sources to the same path, skipping build output and big files', () => {
  const a = vm.guestSourceRsyncArgs('/w/App', 'ssh x', 'PREP', 'u@h:/w/App/');
  assert.ok(a.includes('--exclude=.git') && a.includes('--exclude=build') && a.includes('--max-size=8m'));
  assert.equal(a.at(-2), '/w/App/'); assert.equal(a.at(-1), 'u@h:/w/App/'); assert.equal(a[a.indexOf('--rsync-path') + 1], 'PREP');
});

test('guest GUI reset quits Terminal and queued dialogs, and the watcher also presses Ignore on crash dialogs', () => {
  assert.match(vm.guestGuiReset, /pkill -x Terminal/); assert.match(vm.guestGuiReset, /DialogType none/);
  assert.ok(new RegExp(vm.DIALOG_BUTTONS).test('Ignore')); assert.ok(!new RegExp(vm.DIALOG_BUTTONS).test("Don't Allow"));
});
