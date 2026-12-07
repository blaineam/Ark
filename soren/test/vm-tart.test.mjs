import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { ensureHostStartingVm, parseTartList, resolveVmConfig, unreachableMessage } from '../lib/vm.mjs';

const cfgFor = (extra = {}) => resolveVmConfig({ tartName: 'soren', bootTimeoutMs: 60_000, ...extra }, {}, '/home/x');
const LIST = (vms) => JSON.stringify(vms);

// An ensure() that fails until `upAfter` calls, like SSH not answering yet; records the host it was given.
function fakeEnsure(upAfter, seen = []) {
  let n = 0;
  return Object.assign((cfg) => { seen.push(cfg.host); return ++n >= upAfter ? { cfg } : { cfg, error: 'QA VM unreachable (tried x)' }; }, { seen });
}
const clock = () => { let t = 0; return { now: () => t, wait: async (ms) => { t += ms; } }; };

test('a tartName selects the tart provider; utm stays the default', () => {
  assert.equal(resolveVmConfig(true, {}, '/h').provider, 'utm');
  assert.equal(resolveVmConfig({ tartName: 'q' }, {}, '/h').provider, 'tart');
  assert.equal(resolveVmConfig(true, { SOREN_VM_TART: 'q' }, '/h').provider, 'tart');
  assert.equal(resolveVmConfig(true, { SOREN_VM_PROVIDER: 'tart' }, '/h').tartName, 'soren');
  assert.match(unreachableMessage(cfgFor(), []), /Tart "soren"/);
  assert.equal(resolveVmConfig({ tartName: 'q' }, {}, '/h').user, 'admin', 'Tart stock images use admin');
  assert.equal(resolveVmConfig(true, {}, '/h').user, 'soren', 'UTM guest keeps soren');
  assert.equal(resolveVmConfig({ tartName: 'q', user: 'me' }, {}, '/h').user, 'me', 'an explicit user wins');
});

test('tart list output is parsed, junk is tolerated', () => {
  assert.deepEqual(parseTartList(LIST([{ Name: 'a', Running: true }, { Name: 'b', Running: false }])), [{ name: 'a', running: true }, { name: 'b', running: false }]);
  assert.deepEqual(parseTartList('not json'), []);
});

test('a reachable explicit host is used without touching tart', async () => {
  let ran = 0;
  const r = await ensureHostStartingVm(cfgFor({ host: '192.168.64.42' }), { run: () => { ran++; return { status: 0, stdout: '[]' }; }, ensure: fakeEnsure(1) });
  assert.equal(r.error, undefined); assert.equal(ran, 0);
});

test('a running guest is addressed by its own name, never by network discovery', async () => {
  const seen = []; const started = [];
  const run = (cmd, args) => args[0] === 'list'
    ? { status: 0, stdout: LIST([{ Name: 'other-ci', Running: true }, { Name: 'soren', Running: true }]) }
    : { status: 0, stdout: args[1] === 'soren' ? '192.168.64.6' : '192.168.64.9' };
  const r = await ensureHostStartingVm(cfgFor(), { run, start: (b, n) => started.push(n), ensure: fakeEnsure(1, seen), ...clock() });
  assert.equal(r.cfg.host, '192.168.64.6');
  assert.deepEqual(seen, ['192.168.64.6'], 'discovery (an empty host) is never asked');
  assert.deepEqual(started, []);
});

test('a stopped guest is started, its IP is taken from `tart ip`, then SSH is awaited', async () => {
  const calls = [], started = []; const c = clock(); const seen = [];
  const run = (cmd, args) => { calls.push(args.join(' ')); return args[0] === 'list' ? { status: 0, stdout: LIST([{ Name: 'soren', Running: false }]) } : { status: 0, stdout: '192.168.64.9\n' }; };
  const r = await ensureHostStartingVm(cfgFor(), { run, start: (bin, name) => started.push(name), ensure: fakeEnsure(3, seen), ...c });
  assert.equal(r.error, undefined); assert.deepEqual(started, ['soren']);
  assert.ok(calls.some((x) => x === 'ip soren'));
  assert.equal(seen.at(-1), '192.168.64.9', 'ssh is probed at the address tart reports');
});

test('an already running guest is not started again', async () => {
  const started = []; const c = clock();
  const run = (cmd, args) => args[0] === 'list' ? { status: 0, stdout: LIST([{ Name: 'soren', Running: true }]) } : { status: 0, stdout: '192.168.64.2' };
  const r = await ensureHostStartingVm(cfgFor(), { run, start: (b, n) => started.push(n), ensure: fakeEnsure(2), ...c });
  assert.equal(r.error, undefined); assert.deepEqual(started, []);
});

test('missing tart, missing VM and a guest that never answers give actionable errors', async () => {
  const c = clock();
  let r = await ensureHostStartingVm(cfgFor(), { run: () => ({ status: null, error: { code: 'ENOENT' } }), ensure: fakeEnsure(99), ...c });
  assert.match(r.error, /tart is not installed/);
  r = await ensureHostStartingVm(cfgFor(), { run: () => ({ status: 0, stdout: LIST([{ Name: 'other', Running: true }]) }), ensure: fakeEnsure(99), ...c });
  assert.match(r.error, /no Tart VM named "soren"/);
  const run = (cmd, args) => args[0] === 'list' ? { status: 0, stdout: LIST([{ Name: 'soren', Running: true }]) } : { status: 1, stdout: '' };
  r = await ensureHostStartingVm(cfgFor({ bootTimeoutMs: 20_000 }), { run, ensure: fakeEnsure(99), ...clock() });
  assert.match(r.error, /SSH never answered within 20s/);
});

test('autoStart:false never starts a VM, and a stopped guest is an error rather than another VM', async () => {
  const started = [], seen = [];
  const run = (cmd, args) => args[0] === 'list' ? { status: 0, stdout: LIST([{ Name: 'soren', Running: false }]) } : { status: 0, stdout: '192.168.64.6' };
  const r = await ensureHostStartingVm(cfgFor({ autoStart: false }), { run, start: (b, n) => started.push(n), ensure: fakeEnsure(1, seen) });
  assert.match(r.error, /auto-start is off/);
  assert.deepEqual(started, []); assert.deepEqual(seen, [], 'a stale lease address is not probed');
});

test('~/.soren/vm.json switches every vm suite to Tart, below env and the suite itself', () => {
  const home = mkdtempSync(join(tmpdir(), 'soren-vmjson-')); mkdirSync(join(home, '.soren'));
  writeFileSync(join(home, '.soren', 'vm.json'), JSON.stringify({ provider: 'tart', tartName: 'qa-guest' }));
  const c = resolveVmConfig(true, {}, home);
  assert.equal(c.provider, 'tart'); assert.equal(c.tartName, 'qa-guest'); assert.equal(c.user, 'admin');
  assert.equal(resolveVmConfig({ provider: 'utm' }, {}, home).provider, 'utm', 'the suite wins');
  assert.equal(resolveVmConfig(true, { SOREN_VM_TART: 'other' }, home).tartName, 'other', 'env wins over the file');
  writeFileSync(join(home, '.soren', 'vm.json'), '{broken');
  assert.equal(resolveVmConfig(true, {}, home).provider, 'utm', 'a broken file changes nothing');
});
