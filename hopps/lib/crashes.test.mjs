// Crash parsing, dedupe, lifecycle and the auto-fix policy, against synthetic store responses
// (lib/fixtures) and a throwaway database.
//   node --test lib/
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-crash-test-'));
const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}.json`, import.meta.url), 'utf8'));
let C, db, collector, jobs;
before(async () => {
  db = await import('./db.mjs');
  db.open();
  C = await import('./crashes.mjs');
  collector = await import('./collectors/crashes.mjs');
  jobs = await import('./jobs.mjs');
});

const playIssue = (name) => { const f = fx(name); const issue = f.issues.errorIssues[0]; return { issue, reports: f.reports[issue.name.split('/').pop()].errorReports }; };

// ---- parsing ------------------------------------------------------------------------------------
test('Play crash with only framework frames (foreground-service timeout)', () => {
  const { issue, reports } = playIssue('play-framework-crash');
  const r = C.parsePlayIssue({ issue, reports, app: 'MyApp', pkg: 'com.example.myapp' });
  assert.equal(r.id, 'play:com.example.myapp:11111111111111111111111111111111');
  assert.equal(r.kind, 'crash');
  assert.equal(r.platform, 'android');
  assert.match(r.exception, /ForegroundServiceDidNotStopInTimeException$/);
  assert.match(r.title, /^RemoteServiceException\$ForegroundServiceDidNotStopInTimeException|ForegroundServiceDidNotStopInTimeException/);
  assert.equal(r.in_app, 0);
  assert.equal(r.top_frame, null);
  assert.equal(r.users, 4);
  assert.equal(r.events, 7);
  assert.deepEqual(r.versions, ['1200']);
  assert.deepEqual(r.devices, ['Example Phone 1']);
  assert.deepEqual(r.os_versions, ['Android API 35']);
  assert.equal(r.samples.length, 1);
  assert.match(r.samples[0].text, /generateForegroundServiceDidNotStopInTimeException/);
  assert.match(r.store_url, /^https:\/\/play\.google\.com\/console\//);
  assert.equal(r.obfuscated, 0);
});

test('Play ANR with an in-app frame', () => {
  const { issue, reports } = playIssue('play-anr');
  const r = C.parsePlayIssue({ issue, reports, app: 'Example Notes', pkg: 'com.example.notes' });
  assert.equal(r.kind, 'anr');
  assert.equal(r.top_frame, 'com.example.notes.ui.listen.PlayerController.stopOutput');
  assert.equal(r.in_app, 1);
  assert.equal(r.title, 'ANR in PlayerController.stopOutput');
  assert.equal(r.cause, 'Input dispatching timed out');
  assert.deepEqual(r.devices, ['Example Phone 2']);
  assert.equal(r.last_seen, '2026-10-06T00:00:00Z');
});

test('obfuscated frames are noticed', () => {
  const text = 'Exception java.lang.NullPointerException:\n  at a.b.c.a (SourceFile:12)\n  at a.b.d.b (SourceFile:40)\n  at p0.e.run (Unknown Source:2)\n  at android.os.Handler.handleCallback (Handler.java:959)';
  assert.equal(C.looksObfuscated(text), true);
  assert.equal(C.looksObfuscated(playIssue('play-anr').reports[0].reportText), false);
});

test('TestFlight crash log: version, exception and the top in-app frame', () => {
  const log = fx('asc-testflight-crash').crashLog.data.attributes.logText;
  const p = C.parseAppleCrashLog(log);
  assert.equal(p.processName, 'MyApp');
  assert.equal(p.version, '1.2.0 (100)');
  assert.equal(p.exceptionType, 'EXC_CRASH (SIGABRT)');
  assert.equal(p.top.symbol, 'AudioBridge.startAudio()');
  assert.equal(p.top.where, 'AudioBridge.swift:40');
  assert.match(p.text, /AudioBridge\.activate\(remote:sessionId:me:localVideoTrack:\)/, 'masking must not eat Swift selectors');
  assert.doesNotMatch(p.text, /^Thread 1:/m, 'a thread with no app or SQLite frame is left out');
});

// A made-up watchdog kill: the triggered thread is the idle run loop, the culprit is elsewhere.
const appleFrame = (n, image, symbol) => `${n}   ${image.padEnd(30)}\t0x${(0x100000000 + n * 4).toString(16).padStart(16, '0')} ${symbol} + ${8 + n}`;
const appleThread = (n, frames, { crashed = false, name = null } = {}) => [
  ...(name ? [`Thread ${n} name:   ${name}`] : []), `Thread ${n}${crashed ? ' Crashed' : ''}:`, ...frames.map(([image, symbol], i) => appleFrame(i, image, symbol)),
].join('\n');
const watchdogLog = (threads) => `Incident Identifier: 00000000-0000-0000-0000-000000000000
Process:             Sample [100]
Version:             1.0 (1)
OS Version:          iPhone OS 26.0 (23A1)

Exception Type:  EXC_CRASH (SIGKILL)
Termination Reason: RUNNINGBOARD 0xdead10cc

Triggered by Thread:  0

${threads.join('\n\n')}

Thread 0 crashed with ARM Thread State (64-bit):
    x0: 0x0000000000000000

Binary Images:
0x100000000 - 0x100ffffff Sample arm64 <00000000000000000000000000000000> /private/var/containers/Sample.app/Sample
`;
const idleMain = appleThread(0, [['libsystem_kernel.dylib', 'mach_msg2_trap'], ['CoreFoundation', '__CFRunLoopRun'], ['Sample', 'main']], { crashed: true });
const systemOnly = appleThread(1, [['libsystem_kernel.dylib', '__workq_kernreturn']]);
const sqliteOnly = appleThread(3, [['libsystem_kernel.dylib', 'fsync'], ['libsqlite3.dylib', 'sqlite3_step']]);
const appOnly = appleThread(4, [['libsystem_kernel.dylib', '__psynch_cvwait'], ['Sample', 'Worker.wait()']], { name: 'worker' });
const writer = appleThread(5, [['libsystem_kernel.dylib', 'pwrite'], ['libsqlite3.dylib', 'sqlite3_step'], ['Sample', 'Store.write(owner:) tester@example.com']]);

test('TestFlight watchdog kill: other threads in the app or SQLite are kept and masked', () => {
  const p = C.parseAppleCrashLog(watchdogLog([idleMain, systemOnly, appOnly, sqliteOnly, writer]));
  assert.match(p.text, /^Thread 0 Crashed:/m);
  assert.equal(p.text.match(/^Thread 0 Crashed:/gm).length, 1, 'the triggered thread is not repeated');
  assert.match(p.text, /^Thread 3:/m);
  assert.match(p.text, /^Thread 4 name: {3}worker\nThread 4:/m, 'the thread keeps its name');
  assert.match(p.text, /^Thread 5:[\s\S]*Store\.write\(owner:\) \[email\]/m);
  assert.doesNotMatch(p.text, /^Thread 1:/m);
  assert.doesNotMatch(p.text, /tester@example\.com|ARM Thread State|Binary Images/);
});

test('TestFlight watchdog kill: the extra threads leave the grouping signature alone', () => {
  const alone = C.parseAppleCrashLog(watchdogLog([idleMain]));
  const full = C.parseAppleCrashLog(watchdogLog([idleMain, appOnly, writer]));
  assert.equal(full.signature, alone.signature);
  assert.equal(full.signature, 'EXC_CRASH|__CFRunLoopRun|main');
  assert.equal(full.top, null);
  assert.deepEqual(full.frames, alone.frames);
});

test('TestFlight watchdog kill: within the size cap, SQLite threads come first', () => {
  const filler = Array.from({ length: 40 }, (_, i) => appleThread(10 + i, [['libsystem_kernel.dylib', '__psynch_cvwait'], ...Array.from({ length: 6 }, (_, j) => ['Sample', `Pool.worker${j}()`])]));
  const p = C.parseAppleCrashLog(watchdogLog([idleMain, ...filler, writer]));
  assert.ok(p.text.length <= 14_000);
  assert.match(p.text, /Store\.write/);
  assert.ok(p.text.indexOf('Thread 5:') < p.text.indexOf('Thread 10:'));
});

test('the top Apple frame skips the entry point and linked runtimes', () => {
  const f = (symbol, where = null) => ({ inApp: true, symbol, where });
  assert.equal(C.topAppleFrame([f('main'), f('static MyGameApp.$main()', 'MyGameApp.swift:0')]), null);
  assert.equal(C.topAppleFrame([f('_RNvNtNtNtCsgi3HV2in2Hc_3std3sys3pal4unix14abort_internal', 'mod.rs:305'), f('myapp_core::sync::apply', 'sync.rs:88')]).symbol, 'myapp_core::sync::apply');
  assert.equal(C.topAppleFrame([f('specialized EnvironmentObject.wrappedValue.getter', '/<compiler-generated>:0'), f('ContentView.body.getter', 'ContentView.swift:42')]).symbol, 'ContentView.body.getter');
});

test('diagnostic logs: the heaviest path and its blame frame', () => {
  const d = fx('asc-diagnostics');
  const [s] = C.parseDiagnosticLogs(d.logs, 'ExampleNotes');
  assert.equal(s.topInApp, 'PlayerController.stopOutput()');
  assert.equal(s.version, '2.3.0 (45)');
  assert.match(s.text, /PlayerController\.stopOutput\(\).*← blame/);
  assert.doesNotMatch(s.text, /UIApplication _run/, 'lighter branches are left out');
  const row = C.mergeDiagnostic(null, { app: 'Example Notes', bundleId: 'com.example.Notes', platform: 'ios', type: 'HANGS', signature: d.signatures.data[0], build: { version: '2.3.0 (45)', uploaded: '2026-10-01T00:00:00Z' }, logs: [s] });
  assert.equal(row.kind, 'hang');
  assert.equal(row.in_app, 1);
  assert.equal(row.weight, 40.5);
  assert.match(row.id, /^asc-diag:com\.example\.Notes:hang:/);
});

test('masking: secrets and emails go, stack frames stay', () => {
  const s = C.maskSecrets('user bob@example.com Authorization: Bearer abcdefghijklmnop1234 token=s3cr3tvalue1 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U AKIAABCDEFGHIJKLMNOP\n  at com.x.Session.open (Session.kt:12)\n  at com.x.Auth.token (Auth.kt:3)'); // gitleaks:allow (made-up secrets the masker must remove)
  assert.doesNotMatch(s, /bob@example\.com|abcdefghijklmnop1234|s3cr3tvalue1|eyJhbGci|AKIAABCDEFGHIJKLMNOP/); // gitleaks:allow (made-up secrets the masker must remove)
  assert.match(s, /at com\.x\.Session\.open \(Session\.kt:12\)/);
  assert.match(s, /at com\.x\.Auth\.token \(Auth\.kt:3\)/);
  const path = 'Path: /private/var/containers/Bundle/Application/A1B2C3D4-0000-4000-8000-ABCDEF012345/Example Notes.app/Example Notes';
  assert.equal(C.maskSecrets(path), path, 'file paths survive');
});

test('versions compare numerically', () => {
  assert.equal(C.cmpVersion('1.1.10 (5)', '1.1.9 (900)'), 1);
  assert.equal(C.cmpVersion('1318', '1319'), -1);
  assert.equal(C.cmpVersion('2.0', '2.0.0'), 0);
});

// ---- dedupe + lifecycle ------------------------------------------------------------------------------
const base = () => C.parsePlayIssue({ ...playIssue('play-anr'), app: 'Example Notes', pkg: 'com.example.notes' });

test('upsert writes on change only and keeps the lifecycle columns', () => {
  const r = { ...base(), id: 'play:test:one' };
  assert.equal(C.upsertCrash(r), 'new');
  const mu1 = db.get('SELECT mu FROM crashes WHERE id = ?', r.id).mu;
  assert.equal(C.upsertCrash(r), 'unchanged');
  assert.equal(db.get('SELECT mu FROM crashes WHERE id = ?', r.id).mu, mu1, 'an unchanged issue must not re-replicate');
  C.setStatus(r.id, 'fixing', { note: 'another session' });
  assert.equal(C.upsertCrash({ ...r, events: 7, users: 4 }), 'updated');
  const c = C.getCrash(r.id);
  assert.equal(c.status, 'fixing');
  assert.equal(c.events, 7);
  assert.equal(db.get(`SELECT count(*) n FROM crashes WHERE id = ?`, r.id).n, 1);
});

test('a fixed crash regresses only in a version newer than every version seen before the fix', () => {
  const r = { ...base(), id: 'play:test:regress', last_version: '14', versions: ['14'], last_seen: '2026-10-01T00:00:00Z' };
  C.upsertCrash(r);
  C.setStatus(r.id, 'fixed', { commit: 'abc1234', at: '2026-10-02T00:00:00Z' });
  assert.equal(C.getCrash(r.id).fixed_floor, '14');
  // Old installs still crashing after the fix: not a regression.
  assert.equal(C.upsertCrash({ ...r, events: 3, last_seen: '2026-10-04T00:00:00Z' }), 'updated');
  assert.equal(C.getCrash(r.id).status, 'fixed');
  // 15 and a Wear build exist, but no release with the fix is live (still in review): not a regression.
  const early = { ...r, events: 4, last_version: '15', versions: ['14', '15'], last_seen: '2026-10-04T12:00:00Z' };
  assert.equal(C.upsertCrash(early), 'updated');
  const cycle = (id, code, outcome, submitted, resolved) => db.exec(`INSERT INTO review_cycles (id, store, app, platform, version, version_id, state, outcome, submitted_at, resolved_at, first_seen, updated)
    VALUES (?, 'play', ?, 'ANDROID', '1.0.1', ?, ?, ?, ?, ?, ?, ?)`, id, r.app, code, outcome === 'approved' ? 'LIVE' : 'IN_REVIEW', outcome, submitted, resolved, submitted, submitted);
  cycle('t:15', '15', 'approved', '2026-09-30T00:00:00Z', '2026-10-01T00:00:00Z'); // submitted before the fix: doesn't carry it
  cycle('t:16', '16', 'pending', '2026-10-03T00:00:00Z', null);
  assert.equal(C.awaitingRelease(C.getCrash(r.id)), true);
  assert.equal(C.upsertCrash({ ...early, events: 5, last_version: '1000016', versions: ['14', '15', '1000016'] }), 'updated');
  // 16 goes live. Reports from before that, or from older builds, still don't count.
  db.exec(`UPDATE review_cycles SET outcome = 'approved', state = 'LIVE', resolved_at = '2026-10-04T18:00:00.000Z' WHERE id = 't:16'`);
  assert.equal(C.awaitingRelease(C.getCrash(r.id)), false);
  assert.equal(C.upsertCrash({ ...early, events: 6, last_seen: '2026-10-05T00:00:00Z' }), 'updated');
  assert.equal(C.upsertCrash({ ...early, events: 7, last_version: '1000015', versions: ['14', '1000015'], last_seen: '2026-10-05T00:00:00Z' }), 'updated');
  assert.equal(C.getCrash(r.id).status, 'fixed');
  // Seen in 16 after it went live: regressed, and triage starts over.
  assert.equal(C.upsertCrash({ ...r, events: 8, last_version: '16', versions: ['14', '16'], last_seen: '2026-10-05T00:00:00Z' }), 'regressed');
  const c = C.getCrash(r.id);
  assert.equal(c.status, 'regressed');
  assert.match(c.status_note, /seen again in 16/);
  assert.equal(c.triage, null);
});

test('a fix job moves its crash: shipped → fixed, failed → new', () => {
  const r = { ...base(), id: 'play:test:job' };
  C.upsertCrash(r);
  C.setStatus(r.id, 'fixing', { job: 41 });
  C.onJobEnd({ id: 41, crash_id: r.id }, 'failed', { note: 'fix job #41 failed' });
  assert.equal(C.getCrash(r.id).status, 'new');
  C.setStatus(r.id, 'fixing', { job: 42 });
  C.onJobEnd({ id: 41, crash_id: r.id }, 'shipped', { sha: 'deadbee' }); // a stale job doesn't move it
  assert.equal(C.getCrash(r.id).status, 'fixing');
  C.onJobEnd({ id: 42, crash_id: r.id }, 'shipped', { sha: 'deadbee' });
  const c = C.getCrash(r.id);
  assert.equal(c.status, 'fixed');
  assert.equal(c.fixed_commit, 'deadbee');
});

test('TestFlight reports fold into one row per signature, each submission once', () => {
  const f = fx('asc-testflight-crash');
  const sub = f.submissions.data[0];
  const log = f.crashLog.data.attributes.logText;
  const args = (s) => ({ app: 'MyApp', bundleId: 'com.example.myapp', platform: 'ios', submission: s, log });
  let row = C.mergeTestflight(null, args(sub));
  row = C.mergeTestflight(row, args(sub));
  assert.equal(row.events, 1, 'the same submission twice counts once');
  row = C.mergeTestflight(row, args({ ...sub, id: 'other', attributes: { ...sub.attributes, email: 'someone@example.org', createdDate: '2026-08-01T00:00:00Z' } }));
  assert.equal(row.events, 2);
  assert.equal(row.users, 2);
  assert.equal(row.kind, 'testflight-crash');
  assert.equal(row.top_frame, 'AudioBridge.startAudio() (AudioBridge.swift:40)');
  assert.equal(row.last_seen, '2026-08-01T00:00:00Z');
  assert.doesNotMatch(JSON.stringify(row), /@example\.(org|com)/, 'tester emails are hashed, never stored');
});

// ---- auto-fix policy -----------------------------------------------------------------------------------
test('auto-fix: simple + confident + in-app + recent, at most N a day', () => {
  const cfg = { jobs: { autoFixCrashes: true, autoFixCrashesPerDay: 3 } };
  const c = { status: 'new', in_app: 1, top_frame: 'a.B.c', obfuscated: 0, last_seen: new Date().toISOString() };
  const v = { simple: true, confidence: 0.9, deterministic: true };
  assert.equal(C.autoFixDecision(c, v, { cfg, todayCount: 0 }).ok, true);
  assert.equal(C.autoFixDecision(c, v, { cfg, todayCount: 3 }).ok, false);
  assert.match(C.autoFixDecision(c, v, { cfg, todayCount: 3 }).why, /daily cap/);
  assert.equal(C.autoFixDecision(c, { ...v, simple: false }, { cfg, todayCount: 0 }).ok, false);
  assert.equal(C.autoFixDecision(c, { ...v, confidence: 0.5 }, { cfg, todayCount: 0 }).ok, false);
  assert.equal(C.autoFixDecision({ ...c, in_app: 0, top_frame: null }, v, { cfg, todayCount: 0 }).ok, false);
  assert.equal(C.autoFixDecision({ ...c, status: 'fixing' }, v, { cfg, todayCount: 0 }).ok, false, 'being fixed elsewhere');
  assert.equal(C.autoFixDecision({ ...c, status: 'fixed' }, v, { cfg, todayCount: 0 }).ok, false);
  assert.equal(C.autoFixDecision({ ...c, last_seen: '2026-01-01T00:00:00Z' }, v, { cfg, todayCount: 0 }).ok, false);
  assert.equal(C.autoFixDecision(c, v, { cfg: { jobs: { autoFixCrashes: false } }, todayCount: 0 }).ok, false);
});

test('the daily cap counts crashes auto-fixed today', () => {
  const day = new Date().toISOString().slice(0, 10);
  const before = C.autoFixedToday(day);
  for (const n of [1, 2, 3]) {
    const id = `play:test:cap${n}`;
    C.upsertCrash({ ...base(), id });
    db.exec('UPDATE crashes SET auto_fix_at = ? WHERE id = ?', new Date().toISOString(), id);
  }
  assert.equal(C.autoFixedToday(day), before + 3);
  const cfg = { jobs: { autoFixCrashesPerDay: 3 } };
  const c = { status: 'new', in_app: 1, top_frame: 'a.B.c', last_seen: new Date().toISOString() };
  assert.equal(C.autoFixDecision(c, { simple: true, confidence: 1 }, { cfg, todayCount: C.autoFixedToday(day) }).ok, false);
});

test('fix-commit search terms: specific exception names and the in-app frame, never generic ones', () => {
  const framework = C.parsePlayIssue({ ...playIssue('play-framework-crash'), app: 'MyApp', pkg: 'com.example.myapp' });
  assert.deepEqual(jobs.crashSearchTerms(framework), ['ForegroundServiceDidNotStopInTimeException']);
  assert.deepEqual(jobs.crashSearchTerms(base()), ['PlayerController.stopOutput']);
  assert.deepEqual(jobs.crashSearchTerms({ exception: 'java.lang.NullPointerException', top_frame: null }), []);
});

// ---- collectors against canned responses --------------------------------------------------------------
test('Play collector: issues + samples into the table, and nothing refetched when unchanged', async () => {
  const f = fx('play-framework-crash');
  const calls = [];
  const http = { get: async (url) => { calls.push(url); return url.includes('errorIssues:search') ? f.issues : f.reports[Object.keys(f.reports)[0]]; } };
  const app = { name: 'MyApp', play: { packageName: 'com.example.myapp' } };
  const one = await collector.playApp(app, http);
  assert.deepEqual([one.crash, one.anr, one.new], [1, 0, 1]);
  assert.equal(calls.filter((u) => u.includes('errorReports:search')).length, 1);
  assert.match(calls[0], /interval\.startTime\.year=\d{4}.*interval\.endTime\.day=\d+/, 'an explicit 28-day window (the default is a day)');
  calls.length = 0;
  const two = await collector.playApp(app, http);
  assert.equal(two.new, 0);
  assert.equal(calls.filter((u) => u.includes('errorReports:search')).length, 0, 'same counts → reuse the stored samples');
  assert.equal(C.getCrash('play:com.example.myapp:11111111111111111111111111111111').samples.length, 1);
});

test('ASC collector: diagnostics + TestFlight logs, and the CRASHES probe', async () => {
  const d = fx('asc-diagnostics');
  const tf = fx('asc-testflight-crash');
  const recent = new Date(Date.now() - 2 * 864e5).toISOString();
  tf.submissions.data[0].attributes.createdDate = recent;
  const err = (status, message) => Object.assign(new Error(message), { status });
  const A = { get: async (p) => {
    if (p.startsWith('/v1/builds?')) return { data: [{ id: 'b1', attributes: { version: '45', uploadedDate: recent }, relationships: { preReleaseVersion: { data: { id: 'pv1' } } } }], included: [{ type: 'preReleaseVersions', id: 'pv1', attributes: { version: '2.3.0', platform: 'IOS' } }] };
    if (p.includes('diagnosticType]=CRASHES')) throw err(400, d.crashesTypeError);
    if (p.includes('diagnosticType]=HANGS')) return d.signatures;
    if (p.includes('diagnosticSignatures?')) throw err(404, 'no diagnostics');
    if (p.includes('/logs')) return d.logs;
    if (p.includes('betaFeedbackCrashSubmissions?')) return tf.submissions;
    if (p.endsWith('/crashLog')) return tf.crashLog;
    throw new Error(`unexpected ${p}`);
  } };
  const app = { name: 'Example Notes', bundleId: 'com.example.Notes', processName: 'ExampleNotes' };
  const c = await collector.ascApp(app, 'app1', A);
  assert.equal(c.hang, 1);
  assert.equal(c['testflight-crash'], 1);
  assert.equal(c.new, 2);
  const again = await collector.ascApp(app, 'app1', A);
  assert.equal(again.new, 0, 'a known submission is never folded in twice');
  const rows = db.all(`SELECT kind, events FROM crashes WHERE app = 'Example Notes' AND store = 'appstore' ORDER BY kind`);
  assert.deepEqual(rows.map((r) => r.kind), ['hang', 'testflight-crash']);
  assert.equal(rows.find((r) => r.kind === 'testflight-crash').events, 1);
  const probe = await collector.probeCrashesType(A, 'b1');
  assert.equal(probe.crashesType, false);
  assert.match(probe.detail, /CRASHES' is not a valid filter value/);
});

test('prompts wrap the store text as untrusted', () => {
  const c = { ...base(), status: 'new', triage: null };
  const p = C.triagePrompt(c, 'RULES');
  assert.match(p, /RULES/);
  assert.match(p, /<(untrusted-[0-9a-f]{16}) source="crash-report" app="Example Notes">[\s\S]*PlayerController[\s\S]*<\/\1>/);
  const fix = C.fixContext(c, { sorenCmd: 'node soren.mjs run x unit' });
  assert.match(fix, /failing test/);
  assert.match(fix, /node soren\.mjs run x unit/);
  assert.match(fix, /\[ci skip\]/);
});
