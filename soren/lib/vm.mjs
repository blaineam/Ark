// Soren VM mode — run a macOS xcodebuild-test suite in the UTM QA guest instead of on this Mac.
//
// Why: hosted macOS XCTest runs on the user's own Mac share bundle ids, App Group, keychain and iCloud
// KVS with the user's real apps (stuck copies, a wedged syncdefaultsd). The guest has none of that.
//
// Flow (see runXcodebuild in runners.mjs): the host runs `build-for-testing` (never runs a test), the
// products are rsynced to the SAME absolute path on the guest (so xccov resolves binaries on the host
// afterwards), the guest runs `test-without-building`, the .xcresult comes back to the path the host
// runner already reads coverage from. Suites from any app take turns on the single VM via a host lock.
//
// Everything here is either a pure function (unit-tested in test/vm.test.mjs) or a thin spawn wrapper.

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const EXIT_VM_UNREACHABLE = 75;   // EX_TEMPFAIL: infrastructure, not a test result
export const GUEST_DEVELOPER_DIR = '/Applications/Xcode.app/Contents/Developer';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;   // POSIX single-quote for the remote shell

// ---- config ---------------------------------------------------------------------------------------

// Per-user defaults, ~/.soren/vm.json: { "provider": "tart", "tartName": "soren", "user": "admin" }. They sit below a
// suite's own `vm` object and below the SOREN_VM_* env vars, so one file switches every `vm: true` suite at once.
function userVmDefaults(home) {
  try { const v = JSON.parse(readFileSync(join(home, '.soren', 'vm.json'), 'utf8')); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

/// Do iPhone/iPad simulator suites run in the guest? `"simulators": true` in ~/.soren/vm.json, or SOREN_VM_SIM=1 (=0 forces off).
export function simVmEnabled(env = process.env, home = homedir()) {
  if (env.SOREN_VM_SIM === '0') return false;
  return env.SOREN_VM_SIM === '1' || userVmDefaults(home).simulators === true;
}
/// Do macOS suites that don't say `vm` run in the guest? `"macos": true` in ~/.soren/vm.json, or SOREN_VM_MACOS=1 (=0 forces off).
export function macVmEnabled(env = process.env, home = homedir()) {
  if (env.SOREN_VM_MACOS === '0') return false;
  return env.SOREN_VM_MACOS === '1' || userVmDefaults(home).macos === true;
}
function hostSimById(udid) {
  try {
    const out = spawnSync('xcrun', ['simctl', 'list', 'devices', '--json'], { encoding: 'utf8', timeout: 20000 });
    const devs = Object.values(JSON.parse(out.stdout).devices).flat();
    const d = devs.find((x) => x.udid.toUpperCase() === udid.toUpperCase());
    return d ? { name: d.name, type: d.deviceTypeIdentifier } : null;
  } catch { return null; }
}
/// 'platform=iOS Simulator,name=Demo UI iPad Pro 13-inch (M5),OS=27.0' → { platform:'iOS', name, type:'iPad Pro 13-inch (M5)' }.
/// A per-app device is "<App> UI <device type>"; the guest creates it from the type. OS pins are dropped (the guest has one runtime).
/// Only iPhone and iPad simulators; watch/tv/vision are paired or special and stay local. Anything else → null.
export function parseSimDestination(destination, lookup = hostSimById) {
  const byId = /^platform=iOS Simulator,id=([0-9A-Fa-f-]{36})/.exec(String(destination || ''));
  if (byId) {
    // A UDID only means something on this Mac: read the device's name and type from the (read-only) device list, then
    // the guest creates its own device of that name and type.
    const d = lookup(byId[1]);
    if (!d || !/^(iPhone|iPad)/.test(d.name)) return d && /^.* UI (iPhone|iPad)/.test(d.name) ? { platform: 'iOS', name: d.name, type: d.type } : null;
    return { platform: 'iOS', name: d.name, type: d.type };
  }
  const m = /^platform=iOS Simulator,name=([^,]+)/.exec(String(destination || ''));
  if (!m) return null;
  const name = m[1].trim();
  const type = name.replace(/^.* UI (?=(iPhone|iPad))/, '');
  return /^(iPhone|iPad)/.test(type) ? { platform: 'iOS', name, type } : null;
}
// What the guest runs before the tests for a simulator destination: create the device when it isn't there, boot it, wait.
export const guestSimCleanup = () => 'RC=$?; xcrun simctl shutdown "$N" >/dev/null 2>&1; [ "$CREATED" = 1 ] && xcrun simctl delete "$N" >/dev/null 2>&1; exit $RC';
export function guestSimPrep({ name, type }) {
  // CREATED=1 marks a device this run made, so guestSimCleanup can delete it again: the guest disk is small and one
  // simulator per app adds up to gigabytes.
  return `N=${shq(name)}; T=${shq(type)}; CREATED=0; xcrun simctl list devices | grep -qF "    $N (" || { xcrun simctl create "$N" "$T" >/dev/null && CREATED=1; } || exit 70; xcrun simctl boot "$N" 2>/dev/null; xcrun simctl bootstatus "$N" -b >/dev/null || exit 71`;
}

// The guest's own disk is small, so a data volume (a second Tart disk, APFS, mounted at /Volumes/QA) holds the synced
// products: the same absolute path the host used still resolves, as a symlink into the volume. No volume → plain mkdir.
export const GUEST_DATA_VOLUME = '/Volumes/QA';
export const guestProductsPrep = (pr, vol = GUEST_DATA_VOLUME) =>
  `if [ -d ${shq(vol)} ]; then mkdir -p ${shq(vol + pr)} && mkdir -p "$(dirname ${shq(pr)})" && { [ -L ${shq(pr)} ] || rm -rf ${shq(pr)}; } && ln -sfn ${shq(vol + pr)} ${shq(pr)}; else mkdir -p ${shq(pr)}; fi && rsync`;
// Tests read files from the repo through #filePath (specs, goldens, docs), which is a host path: ship the source tree
// to the same absolute path in the guest. Build output, VCS data and big media stay behind.
export const GUEST_SOURCE_EXCLUDES = ['.git', 'build', '.build', 'DerivedData', 'node_modules', '*.xcresult', 'screenshots', 'appstore-creative', 'preview-review', '*.soren-dup', '.swiftpm', 'target'];
export const guestSourceRsyncArgs = (src, sshArg, prep, tgt) => ['-a', '--delete', '--max-size=8m', ...GUEST_SOURCE_EXCLUDES.map((e) => `--exclude=${e}`), '-e', sshArg, ...(prep ? ['--rsync-path', prep] : []), src + '/', tgt];
export const guestProductsDrop = (pr, vol = GUEST_DATA_VOLUME) => `rm -rf ${shq(vol + pr)} ${shq(pr)}`;

// suite.vm: true | { host, user, key, connectTimeoutS, timeoutMs, lockTimeoutMs, keepRuns, hostnameHint, bridge }.
// An explicit suite value wins over env, env wins over the default.
export function resolveVmConfig(vm, env = process.env, home = homedir()) {
  const o = vm && typeof vm === 'object' ? vm : {};
  const u = userVmDefaults(home);
  const provider = o.provider || env.SOREN_VM_PROVIDER || ((o.tartName || env.SOREN_VM_TART) ? 'tart' : (u.provider || (u.tartName ? 'tart' : 'utm')));
  return {
    host: o.host || env.SOREN_VM_HOST || '',                       // '' → autodiscover
    user: o.user || env.SOREN_VM_USER || u.user || (provider === 'tart' ? 'admin' : 'soren'),   // Tart's stock images use `admin`
    key: o.key || env.SOREN_VM_KEY || join(home, '.ssh', 'soren_vm_ed25519'),
    connectTimeoutS: o.connectTimeoutS || 10,
    timeoutMs: o.timeoutMs || 90 * 60_000,                         // whole guest test run
    lockTimeoutMs: o.lockTimeoutMs || 3 * 60 * 60_000,             // waiting for another suite's turn
    keepRuns: o.keepRuns ?? 3,
    hostnameHint: o.hostnameHint || 'soren',                       // preferred DHCP lease name when discovering
    bridge: o.bridge || 'bridge100',
    autoStart: o.autoStart !== false,                              // start the UTM guest when it's down
    provider,                                                      // 'utm' | 'tart'
    tartName: o.tartName || env.SOREN_VM_TART || u.tartName || 'soren',          // Tart VM name (tart list)
    utmName: o.utmName || env.SOREN_VM_UTM || '^(soren|macos)$',   // UTM VM name (regex, case-insensitive); the guest is called "macOS" in UTM
    bootTimeoutMs: o.bootTimeoutMs || 4 * 60_000,                  // start → SSH answering
    dismissDialogs: o.dismissDialogs !== false,   // press Allow on macOS permission prompts during a run (see watcherScript)
    dialogOwners: o.dialogOwners || DIALOG_OWNERS,
    dialogButtons: o.dialogButtons || DIALOG_BUTTONS,
    displayPoints: o.displayPoints === undefined ? [1920, 1200] : o.displayPoints,   // canonical guest display (pts @2x); null = leave alone
  };
}

export function sshBaseArgs(cfg, { connectTimeoutS = cfg.connectTimeoutS } = {}) {
  return ['-i', cfg.key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${connectTimeoutS}`, '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
    '-o', 'StrictHostKeyChecking=accept-new'];
}
export const target = (cfg) => `${cfg.user}@${cfg.host}`;

// ---- discovery ------------------------------------------------------------------------------------

// /var/db/dhcpd_leases text → [{ name, ip }]
export function parseLeases(text) {
  const out = [];
  for (const block of String(text).split('}')) {
    const name = /name=(.*)/.exec(block)?.[1]?.trim();
    const ip = /ip_address=([\d.]+)/.exec(block)?.[1];
    if (ip) out.push({ name: name || '', ip });
  }
  return out;
}
// `arp -an` text → ips on the given interface
export function parseArp(text, iface) {
  const out = [];
  for (const l of String(text).split('\n')) {
    const m = /\(([\d.]+)\) at (?!\(incomplete\))\S+ on (\S+)/.exec(l);
    if (m && m[2] === iface) out.push(m[1]);
  }
  return out;
}
// Candidate guest IPs, best first: leases whose name matches the hint, other leases (newest last in the
// file, so reversed), then ARP-only neighbours. Duplicates removed. The probe — not the name — decides.
export function orderCandidates(leases, arpIps, hint) {
  const re = new RegExp(hint, 'i');
  const ips = [...leases.filter((l) => re.test(l.name)).reverse().map((l) => l.ip),
    ...[...leases].reverse().map((l) => l.ip), ...arpIps];
  return [...new Set(ips)];
}
const SUBNET_OK = /^192\.168\.64\./;   // UTM shared network; never probe the LAN
export function candidateHosts(cfg, { readFile = (p) => readFileSync(p, 'utf8'), run = (c, a) => spawnSync(c, a, { encoding: 'utf8' }).stdout } = {}) {
  let leases = []; try { leases = parseLeases(readFile('/var/db/dhcpd_leases')); } catch { /* unreadable */ }
  let arpIps = []; try { arpIps = parseArp(run('arp', ['-an']), cfg.bridge); } catch { /* none */ }
  return orderCandidates(leases, arpIps, cfg.hostnameHint).filter((ip) => SUBNET_OK.test(ip));
}

const hostCache = () => join(process.env.SOREN_CONFIG_DIR || join(homedir(), '.soren'), 'vm-host');

// Quick reachability probe: `ssh … true` with a short connect timeout. Returns boolean.
export function probe(cfg, host, timeoutS = 4) {
  const r = spawnSync('ssh', [...sshBaseArgs(cfg, { connectTimeoutS: timeoutS }), `${cfg.user}@${host}`, 'true'],
    { encoding: 'utf8', timeout: (timeoutS + 4) * 1000 });
  return r.status === 0;
}

// Fill cfg.host: explicit → cached last-good → probe candidates. Returns { cfg, error? }.
export function ensureHost(cfg) {
  if (cfg.host) {
    return probe(cfg, cfg.host, cfg.connectTimeoutS) ? { cfg } : { cfg, error: unreachableMessage(cfg, [cfg.host]) };
  }
  const tried = [];
  let cached = ''; try { cached = readFileSync(hostCache(), 'utf8').trim(); } catch { /* none */ }
  const list = [...new Set([cached, ...candidateHosts(cfg)].filter(Boolean))];
  for (const h of list) {
    tried.push(h);
    if (probe(cfg, h)) {
      try { mkdirSync(join(hostCache(), '..'), { recursive: true }); writeFileSync(hostCache(), h + '\n'); } catch { /* best effort */ }
      return { cfg: { ...cfg, host: h } };
    }
  }
  return { cfg, error: unreachableMessage(cfg, tried) };
}

// ---- auto-start -----------------------------------------------------------------------------------

const DEFAULT_UTMCTL = '/Applications/UTM.app/Contents/MacOS/utmctl';

// ---- Tart provider --------------------------------------------------------------------------------
// Same SSH contract as the UTM guest; only "find it / start it / get its IP" differs. `tart run` keeps
// running for the life of the guest, so it is started detached and left running (like the UTM guest).

// `tart list --format json` text → [{ name, running }]
export function parseTartList(text) {
  try {
    return JSON.parse(text).map((v) => ({ name: v.Name, running: v.Running === true || v.State === 'running' }));
  } catch { return []; }
}

const defaultTartStart = (bin, name) => {
  const child = spawn(bin, ['run', '--no-graphics', name], { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
};

export async function ensureTartGuest(cfg, { log, tart = 'tart', run = (c, a, t = 30_000) => spawnSync(c, a, { encoding: 'utf8', timeout: t }),
  start = defaultTartStart, wait = sleep, now = Date.now, ensure = ensureHost } = {}) {
  // An explicit host is the user's choice. Otherwise the guest is the VM named tartName and no other:
  // network discovery takes whichever VM answers the key, and a clone of the guest does.
  const explicit = Boolean(cfg.host);
  if (explicit) {
    const first = ensure(cfg);
    if (!first.error || cfg.autoStart === false) return first;
  }
  const fail = (why) => ({ cfg, error: `Tart VM "${cfg.tartName}" is not reachable over SSH (${why})` });

  const listed = run(tart, ['list', '--format', 'json']);
  if (listed.status !== 0) {
    const why = listed.error?.code === 'ENOENT' ? 'tart is not installed (brew install cirruslabs/cli/tart)' : String(listed.stderr || listed.error || '').trim().split('\n')[0] || 'no output';
    return fail(`tart list failed: ${why}`);
  }
  const vm = parseTartList(listed.stdout).find((v) => v.name === cfg.tartName);
  if (!vm) return fail(`no Tart VM named "${cfg.tartName}"; see qa-vm/README.md, "Tart guest"`);

  // `tart ip` also answers for a stopped VM, from an old lease another VM may hold by now, so it is
  // only asked once the VM is running.
  const attempt = () => {
    const ip = explicit ? null : run(tart, ['ip', vm.name], 15_000);
    const host = explicit ? cfg.host : (ip.status === 0 ? String(ip.stdout).trim() : '');
    return host ? ensure({ ...cfg, host }) : null;
  };
  if (vm.running) {
    const r = attempt();
    if (r && !r.error) return r;
  }
  if (cfg.autoStart === false) return fail(vm.running ? 'SSH did not answer' : 'it is stopped and auto-start is off');

  if (!vm.running) {
    log?.(`QA VM ${vm.name} is stopped; starting it with tart`);
    try { start(tart, vm.name); } catch (e) { return fail(`auto-start failed: ${e.message}`); }
  } else {
    log?.(`QA VM ${vm.name} is running; waiting for SSH`);
  }

  const deadline = now() + cfg.bootTimeoutMs;
  while (now() < deadline) {
    await wait(5_000);
    const r = attempt();
    if (r && !r.error) { log?.(`QA VM up: ${target(r.cfg)}`); return r; }
  }
  return fail(`SSH never answered within ${Math.round(cfg.bootTimeoutMs / 1000)}s`);
}

// `utmctl list` text → [{ uuid, status, name }]
export function parseUtmList(text) {
  const rows = [];
  for (const line of String(text).split('\n')) {
    const m = /^([0-9A-Fa-f-]{36})\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (m) rows.push({ uuid: m[1], status: m[2], name: m[3] });
  }
  return rows;
}

// A down guest used to end the suite as "unverified". Start it instead: find the UTM VM by name, `utmctl
// start` it unless it's already starting/started, then poll SSH until it answers. Best effort — utmctl
// refuses (Apple Events, -1743) outside a logged-in GUI session, in which case the original "unreachable"
// message stands, with the reason appended. The guest is left running: other suites reuse it and an idle
// macOS guest is cheap, whereas a cold boot costs ~1-2 minutes per suite.
export async function ensureHostStartingVm(cfg, opts = {}) {
  return cfg.provider === 'tart' ? ensureTartGuest(cfg, opts) : ensureUtmGuest(cfg, opts);
}

async function ensureUtmGuest(cfg, { log, utmctl = DEFAULT_UTMCTL, run = (c, a) => spawnSync(c, a, { encoding: 'utf8', timeout: 30_000 }),
  wait = sleep, now = Date.now, ensure = ensureHost } = {}) {
  const first = ensure(cfg);
  if (!first.error || cfg.autoStart === false) return first;

  const listed = run(utmctl, ['list']);
  if (listed.status !== 0) return { ...first, error: `${first.error} (auto-start skipped: utmctl list failed — ${String(listed.stderr || listed.error || '').trim().split('\n')[0] || 'no output'})` };
  const re = new RegExp(cfg.utmName, 'i');
  const vm = parseUtmList(listed.stdout).find((r) => re.test(r.name));
  if (!vm) return { ...first, error: `${first.error} (auto-start skipped: no UTM VM named like "${cfg.utmName}")` };

  if (vm.status !== 'started' && vm.status !== 'starting') {
    log?.(`QA VM ${vm.name} is ${vm.status}; starting it`);
    const s = run(utmctl, ['start', vm.uuid]);
    // A concurrent suite may have started it between our list and start; that's fine.
    if (s.status !== 0 && run(utmctl, ['status', vm.uuid]).stdout?.trim() !== 'started') {
      return { ...first, error: `${first.error} (auto-start failed: utmctl start exit ${s.status} — ${String(s.stderr || '').trim().split('\n')[0]})` };
    }
  } else {
    log?.(`QA VM ${vm.name} is ${vm.status}; waiting for SSH`);
  }

  const deadline = now() + cfg.bootTimeoutMs;
  while (now() < deadline) {
    await wait(10_000);
    const r = ensure(cfg);
    if (!r.error) { log?.(`QA VM up: ${target(r.cfg)}`); return r; }
  }
  return { ...first, error: `${first.error} (started ${vm.name}, but SSH never answered within ${Math.round(cfg.bootTimeoutMs / 1000)}s)` };
}

export function unreachableMessage(cfg, tried) {
  return `QA VM unreachable (tried ${tried.length ? tried.join(', ') : 'no candidates on ' + cfg.bridge}; user ${cfg.user}, key ${cfg.key}). ` +
    `Start the ${cfg.provider === 'tart' ? `Tart "${cfg.tartName}"` : 'UTM "Soren"'} macOS VM and wait for the login screen to clear, or set SOREN_VM_HOST / SOREN_VM_USER / SOREN_VM_KEY. ` +
    `Setup: _shared/qa-vm/README.md`;
}

// ---- host-side lock -------------------------------------------------------------------------------

export const lockDir = () => join(tmpdir(), 'soren-vm.lock');
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// mkdir is atomic. The owner file records pid + start time + label; a lock whose pid is gone, or that is
// older than maxAgeMs (a reused pid / a hung run), is stale and taken over.
export function tryAcquire(dir, label, { now = Date.now(), pid = process.pid, maxAgeMs = 4 * 60 * 60_000, alive = pidAlive } = {}) {
  try { mkdirSync(dir); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let owner = null; try { owner = JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')); } catch { /* half-written */ }
    let age = 0; try { age = now - (owner?.at ?? statSync(dir).mtimeMs); } catch { /* vanished */ }
    const stale = owner ? (!alive(owner.pid) || age > maxAgeMs) : age > 10_000;   // ownerless dir: give its creator 10s to write the file
    if (!stale) return { ok: false, owner };
    rmSync(dir, { recursive: true, force: true });
    try { mkdirSync(dir); } catch { return { ok: false, owner }; }              // lost the takeover race
  }
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid, at: now, label }));
  return { ok: true };
}
export function release(dir, pid = process.pid) {
  try { if (JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')).pid !== pid) return; } catch { /* ownerless → ours to clear */ }
  rmSync(dir, { recursive: true, force: true });
}
export async function acquireLock(label, { dir = lockDir(), timeoutMs, log, pollMs = 5000 } = {}) {
  const t0 = Date.now(); let told = false;
  for (;;) {
    const r = tryAcquire(dir, label);
    if (r.ok) return { ok: true, release: () => release(dir) };
    if (Date.now() - t0 > timeoutMs) return { ok: false, owner: r.owner };
    if (!told) { log?.(`QA VM busy (${r.owner?.label || 'another suite'}, pid ${r.owner?.pid}) — waiting for my turn`); told = true; }
    await sleep(pollMs);
  }
}

// ---- paths & commands -----------------------------------------------------------------------------

// Products live at the same absolute path on both machines.
export const productsDir = (dd) => join(dd, 'Build', 'Products');
// Suites of one app often share a derived-data folder, so several schemes' .xctestrun files sit side by side: take the
// one build-for-testing just wrote for THIS scheme (named "<Scheme>_<sdk>.xctestrun"), newest first, else the newest of any.
export function findXctestrun(dd, scheme) {
  try {
    const dir = productsDir(dd);
    const all = readdirSync(dir).filter((f) => f.endsWith('.xctestrun')).map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t || a.f.localeCompare(b.f));
    const mine = scheme ? all.filter((x) => x.f.startsWith(`${scheme}_`)) : [];
    const pick = (mine[0] || all[0]);
    return pick ? join(dir, pick.f) : null;
  }
  catch { return null; }
}

// Host build: `build-for-testing` compiles the app and its tests but never launches a test.
export function hostBuildArgs({ projFlag, projPath, scheme, destination, signArgs, dd, coverage, extraArgs = [] }) {
  return ['build-for-testing', projFlag, projPath, '-scheme', scheme, '-destination', destination, ...signArgs,
    '-derivedDataPath', dd, ...(coverage ? ['-enableCodeCoverage', 'YES'] : []), ...extraArgs].filter(Boolean);
}
// Only test-selection flags travel to the guest; build settings and the like were for the host build.
const GUEST_FLAG = /^-(only-testing|skip-testing|only-test-configuration|skip-test-configuration)(:|$)/;
export function guestSelectionArgs(extraArgs = []) {
  const out = [];
  for (let i = 0; i < extraArgs.length; i++) {
    const a = extraArgs[i];
    if (GUEST_FLAG.test(a)) { out.push(a); if (!a.includes(':') && extraArgs[i + 1]) out.push(extraArgs[++i]); }
    else if (a === '-testPlan' && extraArgs[i + 1]) { out.push(a, extraArgs[++i]); }
  }
  return out;
}
export function guestTestCommand({ runDir, xctestrun, selection = [], diagMode = 'never', coverage = true, destination }) {
  const sim = parseSimDestination(destination);
  const args = ['test-without-building', '-xctestrun', xctestrun, '-destination', sim ? `platform=iOS Simulator,name=${sim.name}` : 'platform=macOS',
    '-resultBundlePath', `${runDir}/result.xcresult`, '-parallel-testing-enabled', 'NO',
    '-collect-test-diagnostics', diagMode, ...(coverage ? ['-enableCodeCoverage', 'YES'] : []), ...selection];
  // `exec` so xcodebuild is the process whose argv carries the run dir (the kill-by-marker below finds it).
  return `export DEVELOPER_DIR=${shq(GUEST_DEVELOPER_DIR)}; mkdir -p ${shq(runDir)} && cd ${shq(runDir)} && ${sim ? guestSimPrep(sim) + ' && ' : 'exec '}xcodebuild ${args.map(shq).join(' ')}${sim ? '; ' + guestSimCleanup() : ''}`;
}
// The dialog watcher runs in the guest's desktop session while tests run, because a permission prompt over the app
// swallows UI-test clicks. It presses the affirmative button on prompts from the permission agents below ("Don't Allow"
// is never pressed) and logs each press to dialog-watch.log, which Soren reports after the run. Whatever is under test
// gets those permissions, in a guest that keeps them: another reason the guest holds nothing of value.
// Left out on purpose: SecurityAgent (administrator and keychain authorisation) and universalAccessAuthWarn.
// `vm.dialogOwners` / `vm.dialogButtons` replace these regexes, and `vm.dismissDialogs: false` turns the watcher off.
export const DIALOG_BUTTONS = '^(Allow|Allow Once|Allow While Using( the)? App|Allow Full Access|OK|Continue|Not Now|Later|Ignore)$';
export const DIALOG_OWNERS = '^(UserNotificationCenter|CoreServicesUIAgent|ScreenCaptureApprovals|CoreLocationAgent|NotificationCenter|UIKitSystem)$';
// It ends by itself after `maxS` seconds, in case the stop below never reaches the guest.
export const watcherScript = (user, { buttons = DIALOG_BUTTONS, owners = DIALOG_OWNERS, maxS = 6000 } = {}) =>
  `# soren-dialog-watch\nL=/Users/${user}/qa/dialog-watch.log; : > $L\nwhile [ $SECONDS -lt ${Math.ceil(maxS)} ]; do R=$(/Users/${user}/qa/tools/vmprep ax-click ${shq(buttons)} 20 ${shq(owners)} 2>/dev/null) && echo "$(date +%T) $R" >> $L; sleep 1; done`;
// The watcher is started with sudo, so only sudo can stop it. Exits non-zero if it may still be running.
// The [w] / [v] keep these patterns from matching the command line that carries them.
export const guestGuiReset = 'defaults write com.apple.CrashReporter DialogType none; pkill -x Terminal; pkill -x "Problem Reporter"; pkill -x UserNotificationCenter; true';
export const stopWatcherCommand = "sudo -n pkill -f 'soren-dialog-[w]atch'; sudo -n pkill -f '/qa/tools/[v]mprep ax-click'; sleep 1; sudo -n true && ! sudo -n pgrep -f 'soren-dialog-[w]atch' >/dev/null";
export const guestKillCommand = (runDir) => `pkill -f ${shq(runDir + '/result.xcresult')} || true`;
export const guestPruneCommand = (qaDir, keep) =>
  `cd "$HOME/${qaDir}" 2>/dev/null && ls -1dt run-* 2>/dev/null | tail -n +${Number(keep) + 1} | xargs -I{} rm -rf {} ; true`;

export const rsyncSshArg = (cfg) => ['ssh', ...sshBaseArgs(cfg)].map(shq).join(' ');

// A green guest run that executed 0 tests (stale -only-testing filter) is a failure, not a pass.
export function failIfNoTests(code, out, counts) {
  if (code !== 0 || !counts || counts.total !== 0) return { code, out };
  return { code: 1, out: out.replace(/\*\* TEST SUCCEEDED \*\*/g, '** TEST FAILED **') + '\nsoren: the QA VM run executed 0 tests — check the -only-testing filter\n' };
}

// ---- execution ------------------------------------------------------------------------------------

function run(cmd, args, { timeoutMs, ctx, onChild } = {}) {
  return new Promise((res) => {
    let out = '', timedOut = false;
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    onChild?.(child);
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs) : null;
    const onData = (d) => {
      const s = d.toString(); out += s;
      if (ctx && !ctx.quiet && ctx.log) for (const line of s.split('\n')) if (line) ctx.log(line);
    };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    child.on('error', (e) => { out += `\n${cmd} error: ${e.message}\n`; });
    child.on('close', (code) => { if (timer) clearTimeout(timer); res({ code: code ?? 1, out, timedOut }); });
  });
}

// Sync products, run the guest test, pull the result bundle back to `resultBundle`.
// Resolves { code, out, unreachable? }. Host side effects are confined to the lock, rsync and ssh;
// nothing here launches an app on THIS Mac.
export async function runInGuest({ cfg, dd, sourceDir, xctestrun, selection, diagMode, destination, coverage, resultBundle, label, ctx }) {
  const found = await ensureHostStartingVm(cfg, { log: ctx.log });
  if (found.error) return { code: EXIT_VM_UNREACHABLE, out: found.error + '\n', unreachable: true };
  const c = found.cfg;
  ctx.log?.(`QA VM: ${target(c)}`);
  const tLock = Date.now();
  const lock = await acquireLock(label, { timeoutMs: c.lockTimeoutMs, log: ctx.log });
  const waitMs = Date.now() - tLock;   // another suite's turn is not this suite's test time
  if (!lock.ok) return { code: EXIT_VM_UNREACHABLE, out: `QA VM lock held by ${JSON.stringify(lock.owner)} for over ${Math.round(c.lockTimeoutMs / 60000)} min; giving up\n`, unreachable: true, waitMs };

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + process.pid;
  const runDir = `/Users/${c.user}/qa/run-${stamp}`;
  const sshT = [...sshBaseArgs(c), target(c)];
  let child = null;
  const killRemote = () => {
    try { child?.kill('SIGTERM'); } catch { /* gone */ }
    spawnSync('ssh', [...sshBaseArgs(c, { connectTimeoutS: 5 }), target(c), guestKillCommand(runDir) + '; ' + stopWatcherCommand], { timeout: 15000 });
  };
  // Cleanup must also run on 'exit': soren.mjs or another handler may call process.exit() from its own
  // SIGINT handler before ours is reached. killRemote and release are idempotent.
  let cleaned = false;
  const cleanup = () => { if (cleaned) return; cleaned = true; killRemote(); lock.release(); };
  const onSig = (code) => () => { cleanup(); process.exit(code); };
  const hInt = onSig(130), hTerm = onSig(143);
  process.on('SIGINT', hInt); process.on('SIGTERM', hTerm); process.on('exit', cleanup);
  try {
    const T = Date.now(), lap = (what) => ctx.log?.(`VM timing: ${what} ${Math.round((Date.now() - T) / 1000)}s into the VM phase`);
    const pr = productsDir(dd);
    ctx.log?.(`syncing products → ${c.host}:${pr}`);
    const sync = await run('rsync', ['-a', '--delete', '-e', rsyncSshArg(c), '--rsync-path', guestProductsPrep(pr), pr + '/', `${target(c)}:${pr}/`], { timeoutMs: 20 * 60_000, ctx });
    if (sync.code !== 0) return { code: sync.timedOut ? EXIT_VM_UNREACHABLE : 1, out: sync.out + `rsync to the QA VM failed (exit ${sync.code})\n`, unreachable: sync.timedOut, waitMs };

    lap('products synced');
    if (sourceDir && process.env.SOREN_VM_NO_SOURCES !== '1') {
      // The directory is made by its own ssh call: rsync splits --rsync-path on spaces, which breaks project folders with one.
      spawnSync('ssh', [...sshT, guestProductsPrep(sourceDir).replace(/ && rsync$/, '')], { timeout: 60000 });
      const ss = await run('rsync', guestSourceRsyncArgs(sourceDir, rsyncSshArg(c), null, `${target(c)}:${shq(sourceDir)}/`), { timeoutMs: 10 * 60_000, ctx });
      ctx.log?.(ss.code === 0 ? 'synced sources to the guest' : `could not sync sources (continuing): exit ${ss.code} ${(ss.out || "").trim().slice(-300)}`);
    }
    // Tests that render (glyph sharpness, window layout) depend on the display mode, and a capture run may have left the
    // guest at another one: put it at the canonical mode first. vmres ships from qa-vm/ and is compiled once in the guest.
    const tools = `/Users/${c.user}/qa/tools`;
    const shipTool = (name) => {
      // The guest tools live in hank/guest/macos now (they were qa-vm/ once): use whichever exists.
      const cands = [`../../hank/guest/macos/${name}.swift`, `../../qa-vm/${name}.swift`].map((r) => new URL(r, import.meta.url).pathname);
      const src = cands.find((f) => existsSync(f)) || cands[0];
      spawnSync('scp', ['-q', ...sshBaseArgs(c), src, `${target(c)}:${tools}/`], { timeout: 30000 });
      return `{ [ ${name} -nt ${name}.swift ] || DEVELOPER_DIR=${GUEST_DEVELOPER_DIR} xcrun swiftc -O ${name}.swift -o ${name}; }`;
    };
    spawnSync('ssh', [...sshT, `mkdir -p ${shq(tools)}`], { timeout: 20000 });
    // Tests that render (glyph sharpness, window layout) depend on the display mode, and a capture run may have left the
    // guest at another one: put it at the canonical mode first. vmres ships from qa-vm/ and is compiled once in the guest.
    if (c.displayPoints) {
      const dp = c.displayPoints;
      const r = spawnSync('ssh', [...sshT, `cd ${shq(tools)} && ${shipTool('vmres')} && sudo launchctl asuser $(id -u) ./vmres set ${dp[0]} ${dp[1]}`], { encoding: 'utf8', timeout: 180000 });
      ctx.log?.(r.status === 0 ? `guest display: ${dp[0]}x${dp[1]} @2x` : `could not set the guest display (continuing): ${(r.stdout || r.stderr || '').trim().slice(0, 120)}`);
    }
    // A macOS permission prompt (Automation / Screen Recording) over the app swallows UI-test clicks and greys its window
    // (e.g. "sshd-keygen-wrapper wants access to control System Events").
    // A watcher in the guest session presses Allow on system prompts only (owner UserNotificationCenter) while the tests run.
    if (c.dismissDialogs) {
      // One suite at a time holds the VM, so any watcher already there was left behind: end it first.
      spawnSync('ssh', [...sshT, stopWatcherCommand], { timeout: 15000 });
      const script = watcherScript(c.user, { buttons: c.dialogButtons, owners: c.dialogOwners, maxS: c.timeoutMs / 1000 + 300 });
      const r = spawnSync('ssh', [...sshT, `cd ${shq(tools)} && ${shipTool('vmprep')} && { nohup sudo launchctl asuser $(id -u) bash -c ${shq(script)} >/dev/null 2>&1 & }`], { encoding: 'utf8', timeout: 180000 });
      if (r.status !== 0) ctx.log?.(`could not start the guest dialog watcher (continuing): ${(r.stderr || '').trim().slice(0, 120)}`);
    }
    // Leftovers of earlier runs (Terminal windows, queued crash and permission dialogs) sit over the app under test and
    // swallow UI-test clicks: start every run from a clean desktop and stop new crash dialogs from appearing.
    spawnSync('ssh', [...sshT, guestGuiReset], { timeout: 60000 });
    ctx.log?.('running test-without-building in the guest');
    const t = await run('ssh', [...sshT, guestTestCommand({ runDir, xctestrun, selection, diagMode, coverage, destination })], { timeoutMs: c.timeoutMs, ctx, onChild: (ch) => { child = ch; } });
    const stopped = spawnSync('ssh', [...sshBaseArgs(c, { connectTimeoutS: 5 }), target(c), stopWatcherCommand], { timeout: 15000 });
    if (c.dismissDialogs && stopped.status !== 0) ctx.log?.('warning: could not confirm the guest dialog watcher stopped');
    let out = t.out, code = t.code;
    if (c.dismissDialogs) {
      const w = spawnSync('ssh', [...sshBaseArgs(c, { connectTimeoutS: 5 }), target(c), 'cat ~/qa/dialog-watch.log 2>/dev/null'], { encoding: 'utf8', timeout: 15000 }).stdout?.trim();
      if (w) { const note = `soren: dismissed ${w.split('\n').length} guest system prompt(s) during the run:\n${w}\n`; ctx.log?.(note.trim()); out += '\n' + note; }
    }
    if (t.timedOut) { killRemote(); out += `\nQA VM run exceeded ${Math.round(c.timeoutMs / 60000)} min; remote xcodebuild killed\n`; code = 124; }
    else if (code === 255 && !/TEST (SUCCEEDED|FAILED)/.test(out)) { out += `\nssh to the QA VM dropped mid-run (exit 255); remote xcodebuild killed\n`; killRemote(); }

    lap('guest tests finished');
    if (resultBundle) {
      rmSync(resultBundle, { recursive: true, force: true });
      mkdirSync(resultBundle, { recursive: true });
      const pull = await run('rsync', ['-a', '-e', rsyncSshArg(c), `${target(c)}:${runDir}/result.xcresult/`, resultBundle + '/'], { timeoutMs: 10 * 60_000 });
      if (pull.code !== 0) { ctx.log?.('could not pull the result bundle back; no coverage figure for this run'); rmSync(resultBundle, { recursive: true, force: true }); }
    }
    spawnSync('ssh', [...sshBaseArgs(c, { connectTimeoutS: 5 }), target(c), guestPruneCommand('qa', c.keepRuns)], { timeout: 30000 });
    // The guest disk is small (a 60 GB APFS container shared with the OS and the simulator runtime): the synced
    // products are ~1 GB per suite and the next run re-syncs them anyway, so drop them instead of letting them pile up.
    if (process.env.SOREN_VM_KEEP_PRODUCTS !== '1') spawnSync('ssh', [...sshBaseArgs(c, { connectTimeoutS: 5 }), target(c), guestProductsDrop(pr) + (sourceDir ? '; ' + guestProductsDrop(sourceDir) : '')], { timeout: 60000 });
    lap('result pulled, done');
    return { code, out, waitMs };
  } finally {
    process.off('SIGINT', hInt); process.off('SIGTERM', hTerm); process.off('exit', cleanup);
    cleaned = true; lock.release();
  }
}
