#!/usr/bin/env node
// test-rc.mjs — self-test for the RC-detection + submit gate. Zero deps.
//
//   node test-rc.mjs [--port 4499]
//
// Creates a throwaway round (0000-rc-selftest — sorts FIRST so latestRound()
// still picks the real round for a bare `rocket qa`), boots qa.mjs on a dev
// port, and asserts the /api/submit contract over HTTP:
//   - RC detection (all-pass vs retest vs blocked)
//   - 403 when not RC, 409 when no release staged / preflight fails
//   - the REAL submit path runs only after preflight passes (QA_ROCKET_BIN
//     stub seam — nothing here ever talks to App Store Connect)
//   - audit persistence in state/<round>.json + duplicate-submit rejection
//   - GET /api/submit-preview: shape, 60s per-app cache, error paths
//     (QA_PREVIEW_STUB module seam — same idea as QA_ROCKET_BIN)
// Cleans up the round, state, and stubs on exit. NEVER submits anything real.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { imageAssetUrl } from '../lib/preview.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const QA = path.join(ROOT, 'qa.mjs');
const ROUND = '0000-rc-selftest';
const ROUND_DIR = path.join(ROOT, 'checklists', ROUND);
const STATE_FILE = path.join(ROOT, 'state', `${ROUND}.json`);
const PORT = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : 4499);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token-for-the-rc-selftest-only-000';

const STUB = path.join(os.tmpdir(), `qa-rocket-stub-${process.pid}.mjs`);
const MARKER = path.join(os.tmpdir(), `qa-rocket-stub-${process.pid}.submits.log`);

// Fake rocket: `status <app> --json` answers from the app name; `submit`
// appends to MARKER so tests can prove whether the real-submit path ran.
const STUB_SRC = `#!/usr/bin/env node
import fs from 'node:fs';
const [cmd, app, ...rest] = process.argv.slice(2);
if (cmd === 'status' && rest.includes('--json')) {
  if (app === 'StubFail') { console.error('stub: unknown app'); process.exit(1); }
  const build = app === 'StubNoBuild' ? null : '42';
  console.log(JSON.stringify({ app, bundleId: 'com.test.stub', ascName: app, platforms: {
    IOS: [{ versionString: '9.9.9', appStoreState: 'PREPARE_FOR_SUBMISSION', editable: true, build }],
  } }));
} else if (cmd === 'submit') {
  fs.appendFileSync(${JSON.stringify(MARKER)}, app + ' ' + rest[0] + '\\n');
  console.log('stub: submitted ' + app + ' ' + rest[0]);
} else { console.error('stub: bad invocation ' + cmd); process.exit(1); }
`;

// Fake preview fetcher (QA_PREVIEW_STUB): logs every invocation to PLOG so
// cache behavior is provable; throws for StubNoBuild to drive the error path.
const PSTUB = path.join(os.tmpdir(), `qa-preview-stub-${process.pid}.mjs`);
const PLOG = path.join(os.tmpdir(), `qa-preview-stub-${process.pid}.calls.log`);
const PSTUB_SRC = `import fs from 'node:fs';
export default async function preview({ app, rocketApp, releaseVersion }) {
  fs.appendFileSync(${JSON.stringify(PLOG)}, rocketApp + ' ' + releaseVersion + '\\n');
  if (rocketApp === 'StubNoBuild') throw new Error('stub preview boom');
  return {
    ascName: 'Stub ' + rocketApp, bundleId: 'com.test.stub',
    platforms: [{ platform: 'IOS', appStoreState: 'PREPARE_FOR_SUBMISSION', build: '42',
      locales: [{ locale: 'en-US', whatsNew: 'Shiny new things', description: 'A long description',
        keywords: 'alpha,beta', promotionalText: 'Promo line',
        supportUrl: 'https://example.com/support', marketingUrl: null,
        screenshotSets: [{ displayType: 'APP_IPHONE_67', deviceName: 'iPhone 6.7\\u2033', count: 2, screenshots: [
          { fileName: '01.png', width: 1290, height: 2796, thumbUrl: 'https://cdn.test/a/92x200bb.png', fullUrl: 'https://cdn.test/a/1290x2796bb.png' },
          { fileName: '02.png', width: 1290, height: 2796, thumbUrl: 'https://cdn.test/b/92x200bb.png', fullUrl: 'https://cdn.test/b/1290x2796bb.png' },
        ] }] }] }],
    warnings: [],
  };
}
`;

const item = (id) => ({ id, title: id, steps: ['noop'], expected: 'noop' });
const checklist = (app, extra, items) => JSON.stringify({ app, version: '9.9.9', ...extra, sections: [{ title: 'T', items }] }, null, 2);

const CHECKLISTS = {
  't1-good.json': checklist('T1 Good', { rocketApp: 'StubGood', releaseVersion: '9.9.9' }, [item('t1.a'), item('t1.b')]),
  't2-retest.json': checklist('T2 Retest', { rocketApp: 'StubGood', releaseVersion: '9.9.9' }, [item('t2.a'), item('t2.b')]),
  't3-norelease.json': checklist('T3 NoRelease', {}, [item('t3.a')]),
  't4-nobuild.json': checklist('T4 NoBuild', { rocketApp: 'StubNoBuild', releaseVersion: '9.9.9' }, [item('t4.a')]),
  't5-wrongver.json': checklist('T5 WrongVer', { rocketApp: 'StubGood', releaseVersion: '1.0.0' }, [item('t5.a')]),
  't6-fakerocket.json': checklist('T6 FakeRocket', { rocketApp: 'NoSuchRocketAppQA', releaseVersion: '9.9.9' }, [item('t6.a')]),
  't7-blocked.json': checklist('T7 Blocked', { rocketApp: 'StubGood', releaseVersion: '9.9.9' },
    [item('t7.a'), { ...item('t7.b'), blocked: 'build pending' }]),
  // t8: ALL items pass, but t8.b's minBuild (7) is newer than currentBuild (5)
  // → RC must still be ready (minBuild never gates RC, only display).
  't8-minbuild.json': checklist('T8 MinBuild', { currentBuild: 5 },
    [item('t8.a'), { ...item('t8.b'), minBuild: 7 }, { ...item('t8.c'), minBuild: 3 }]),
  // t9: untested items — t9.b awaits build 4 (currentBuild 2), t9.a doesn't.
  't9-awaiting.json': checklist('T9 Awaiting', { currentBuild: 2 },
    [item('t9.a'), { ...item('t9.b'), minBuild: 4 }]),
};

// every item passes except: t2.b retest, t7.b blocked (no state override),
// t9.* untested (awaiting-build display cases)
const STATE = {
  round: ROUND,
  items: Object.fromEntries(
    ['t1.a', 't1.b', 't2.a', 't3.a', 't4.a', 't5.a', 't6.a', 't7.a', 't8.a', 't8.b', 't8.c']
      .map((id) => [id, { status: 'pass', note: '', updatedAt: new Date().toISOString() }])
      .concat([['t2.b', { status: 'retest', note: 'fix shipped', updatedAt: new Date().toISOString() }]]),
  ),
};

let passes = 0, fails = 0;
function check(name, cond, detail) {
  if (cond) { passes++; console.log(`  ok    ${name}`); }
  else { fails++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}

async function req(method, pathname, body) {
  const r = await fetch(BASE + pathname, {
    method,
    headers: { 'X-QA-Token': TOKEN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
}

async function startServer(env) {
  const child = spawn('node', [QA, 'serve', '--port', String(PORT), '--round', ROUND],
    { env: { ...process.env, QA_TOKEN: TOKEN, ...env }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE + '/api/round'); return child; }
    catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  child.kill();
  throw new Error(`server did not come up on :${PORT}`);
}

function cleanup() {
  fs.rmSync(ROUND_DIR, { recursive: true, force: true });
  for (const f of fs.existsSync(path.join(ROOT, 'state')) ? fs.readdirSync(path.join(ROOT, 'state')) : []) {
    if (f.startsWith(ROUND)) fs.rmSync(path.join(ROOT, 'state', f), { force: true });
  }
  fs.rmSync(STUB, { force: true });
  fs.rmSync(MARKER, { force: true });
  fs.rmSync(PSTUB, { force: true });
  fs.rmSync(PLOG, { force: true });
}

// ---------------------------------------------------------------- run

cleanup();
fs.mkdirSync(ROUND_DIR, { recursive: true });
for (const [f, src] of Object.entries(CHECKLISTS)) fs.writeFileSync(path.join(ROUND_DIR, f), src + '\n');
fs.mkdirSync(path.join(ROOT, 'state'), { recursive: true });
fs.writeFileSync(STATE_FILE, JSON.stringify(STATE, null, 2) + '\n');
fs.writeFileSync(STUB, STUB_SRC);
fs.writeFileSync(PSTUB, PSTUB_SRC);

let server = null;
try {
  // ---- phase 1: REAL rocket bin — fake rocketApp must die in preflight
  console.log('phase 1: real rocket.mjs (fake app → safe 409, nothing submitted)');
  server = await startServer({});

  for (const [method, p] of [['GET', '/api/round'], ['GET', '/api/submit-preview?app=x'], ['POST', '/api/state'], ['POST', '/api/submit']]) {
    const bare = await fetch(BASE + p, { method });
    check(`no token → 401 (${method} ${p})`, bare.status === 401, `got ${bare.status}`);
  }
  const wrong = await fetch(BASE + '/api/round', { headers: { 'X-QA-Token': 'nope' } });
  check('wrong token → 401', wrong.status === 401, `got ${wrong.status}`);
  const huge = await req('POST', '/api/state', { id: 't1.a', note: 'x'.repeat(70 * 1024) }).catch(() => ({ status: 413 }));
  check('oversized body rejected (413)', huge.status === 413, `got ${huge.status}`);
  const proto = await req('POST', '/api/state', { id: '__proto__', status: 'pass' });
  check('unknown/prototype item id rejected', proto.status === 400 && /unknown item id/.test(proto.json.error), `got ${proto.status}`);
  const page = await (await fetch(BASE + '/')).text();
  check('page does not embed the token', !page.includes(TOKEN));
  const script = page.slice(page.indexOf('<script>') + 8, page.lastIndexOf('</script>'));
  let syntaxError = null;
  try { new Function(script); } catch (e) { syntaxError = e.message; }
  check('served UI script parses', !syntaxError, syntaxError);

  const round = (await req('GET', '/api/round')).json;
  check('rc map exposed', !!round.rc);
  check('all-pass app is RC', round.rc['T1 Good']?.ready === true);
  check('retest blocks RC', round.rc['T2 Retest']?.ready === false);
  check('blocked blocks RC', round.rc['T7 Blocked']?.ready === false);
  check('RC carries rocketApp/releaseVersion', round.rc['T1 Good']?.rocketApp === 'StubGood' && round.rc['T1 Good']?.releaseVersion === '9.9.9');
  check('no-release app still flagged RC', round.rc['T3 NoRelease']?.ready === true && round.rc['T3 NoRelease']?.rocketApp === null);

  let r = await req('POST', '/api/submit', { app: 'T2 Retest' });
  check('submit rejected when not RC (403)', r.status === 403, `got ${r.status}: ${r.json.error}`);
  r = await req('POST', '/api/submit', { app: 'T3 NoRelease' });
  check('submit rejected with no release staged (409)', r.status === 409 && /no release staged/.test(r.json.error), `got ${r.status}: ${r.json.error}`);
  r = await req('POST', '/api/submit', { app: 'T6 FakeRocket' });
  check('preflight 409 on unknown rocket app', r.status === 409 && /rocket status/.test(r.json.error), `got ${r.status}: ${r.json.error}`);
  r = await req('POST', '/api/submit', { app: 'No Such App' });
  check('unknown checklist app → 404', r.status === 404);
  check('no audit entries after rejected submits', !(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).submissions ?? []).length);

  // un-stubbed preview path (lib/preview.mjs): a fake rocketApp must fail
  // safe with a structured {error} before any network call could happen
  r = await req('GET', '/api/submit-preview?app=' + encodeURIComponent('T6 FakeRocket'));
  check('live preview path fails safe (502 structured {error})', r.status === 502 && !!r.json.error, `got ${r.status}: ${JSON.stringify(r.json)}`);

  server.kill();

  // ---- phase 2: stubbed rocket bin — prove submit runs ONLY after preflight
  console.log('phase 2: QA_ROCKET_BIN stub (preflight gating + audit)');
  server = await startServer({ QA_ROCKET_BIN: STUB, QA_PREVIEW_STUB: PSTUB });

  r = await req('POST', '/api/submit', { app: 'T4 NoBuild' });
  check('preflight 409 when no build attached', r.status === 409 && /no build attached/.test(r.json.error), `got ${r.status}: ${r.json.error}`);
  r = await req('POST', '/api/submit', { app: 'T5 WrongVer' });
  check('preflight 409 on version mismatch', r.status === 409 && /expected 1\.0\.0/.test(r.json.error), `got ${r.status}: ${r.json.error}`);
  check('real-submit path NOT reached on preflight failures', !fs.existsSync(MARKER));

  r = await req('POST', '/api/submit', { app: 'T1 Good' });
  check('submit succeeds when RC + preflight pass (200)', r.status === 200 && r.json.ok, `got ${r.status}: ${r.json.error}`);
  check('real-submit path reached exactly once, after preflight',
    fs.existsSync(MARKER) && fs.readFileSync(MARKER, 'utf8') === 'StubGood 9.9.9\n', fs.existsSync(MARKER) ? fs.readFileSync(MARKER, 'utf8') : 'no marker');
  const subs = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).submissions ?? [];
  check('audit entry persisted in state file',
    subs.length === 1 && subs[0].app === 'T1 Good' && subs[0].version === '9.9.9' && subs[0].result === 'submitted');

  const round2 = (await req('GET', '/api/round')).json;
  check('rc map reports submitted', round2.rc['T1 Good']?.submitted?.version === '9.9.9');
  r = await req('POST', '/api/submit', { app: 'T1 Good' });
  check('duplicate submit rejected (409)', r.status === 409 && /already submitted/.test(r.json.error), `got ${r.status}: ${r.json.error}`);

  const rcOut = spawnSync('node', [QA, 'rc-status', '--round', ROUND], { encoding: 'utf8' }).stdout;
  check('rc-status CLI shows SUBMITTED', /T1 Good\s+SUBMITTED ✓ 9\.9\.9/.test(rcOut));
  check('rc-status CLI shows not-RC detail', /T2 Retest\s+not RC — .*retest/.test(rcOut));

  // ---- phase 3: minBuild / currentBuild (same server)
  console.log('phase 3: minBuild / currentBuild (awaiting-build data, PATCH forms, RC unaffected)');

  let round3 = (await req('GET', '/api/round')).json;
  const t8app = round3.apps.find((a) => a.app === 'T8 MinBuild');
  check('apps payload carries currentBuild + per-item minBuild',
    t8app?.currentBuild === 5 && t8app.sections[0].items[1].minBuild === 7);
  check('rc map carries currentBuild + awaitingBuild count',
    round3.rc['T8 MinBuild']?.currentBuild === 5 && round3.rc['T8 MinBuild']?.awaitingBuild === 1);
  check('RC unaffected by awaiting-build items (all pass → ready)',
    round3.rc['T8 MinBuild']?.ready === true);
  check('untested item awaiting a build counted in rc map',
    round3.rc['T9 Awaiting']?.awaitingBuild === 1 && round3.rc['T9 Awaiting']?.ready === false);

  const rcOut3 = spawnSync('node', [QA, 'rc-status', '--round', ROUND], { encoding: 'utf8' }).stdout;
  check('rc-status CLI shows awaiting-build distinctly',
    /T9 Awaiting\s+not RC — .*1 untested, 1 awaiting-build of 2/.test(rcOut3), rcOut3.split('\n').find((l) => l.startsWith('T9')));
  check('rc-status CLI shows currentBuild', /T9 Awaiting.*\[build 2\]/.test(rcOut3));
  const sumOut = spawnSync('node', [QA, 'summary', '--round', ROUND], { encoding: 'utf8' }).stdout;
  check('summary CLI has awaiting-build column', /awaiting-build/.test(sumOut.split('\n')[2] ?? ''));
  check('summary CLI counts T9 awaiting-build=1 untested=1',
    /^T9 Awaiting\s+1\s+0\s+0\s+0\s+0\s+0\s+1\s+2$/m.test(sumOut), sumOut.split('\n').find((l) => l.startsWith('T9')));

  // PATCH form: {app, currentBuild}
  r = await req('POST', '/api/state', { app: 'T9 Awaiting', currentBuild: 4 });
  check('PATCH {app, currentBuild} accepted', r.status === 200 && r.json.ok && r.json.currentBuild === 4, JSON.stringify(r.json));
  check('PATCH currentBuild clears awaiting in returned rc', r.json.rc?.['T9 Awaiting']?.awaitingBuild === 0);
  check('PATCH currentBuild persisted to checklist file',
    JSON.parse(fs.readFileSync(path.join(ROUND_DIR, 't9-awaiting.json'), 'utf8')).currentBuild === 4);

  // PATCH form: {id, minBuild}
  r = await req('POST', '/api/state', { id: 't9.a', minBuild: 9 });
  check('PATCH {id, minBuild} accepted', r.status === 200 && r.json.ok && r.json.rc?.['T9 Awaiting']?.awaitingBuild === 1, JSON.stringify(r.json));
  check('PATCH minBuild persisted to checklist file',
    JSON.parse(fs.readFileSync(path.join(ROUND_DIR, 't9-awaiting.json'), 'utf8')).sections[0].items[0].minBuild === 9);
  r = await req('POST', '/api/state', { id: 't9.a', minBuild: null });
  check('PATCH minBuild:null clears it', r.status === 200
    && JSON.parse(fs.readFileSync(path.join(ROUND_DIR, 't9-awaiting.json'), 'utf8')).sections[0].items[0].minBuild === undefined);

  // numeric comparison when both numeric-coercible (lexically '9' > '10')
  await req('POST', '/api/state', { app: 'T9 Awaiting', currentBuild: '9' });
  r = await req('POST', '/api/state', { id: 't9.b', minBuild: 10 });
  check('build compare is numeric ("9" < 10 → awaiting)', r.json.rc?.['T9 Awaiting']?.awaitingBuild === 1, JSON.stringify(r.json.rc?.['T9 Awaiting']));

  // backward compatibility + validation
  r = await req('POST', '/api/state', { id: 't9.a', status: 'pass', note: 'compat' });
  check('classic {id, status, note} form still works', r.status === 200 && r.json.item?.status === 'pass' && r.json.item?.note === 'compat');
  r = await req('POST', '/api/state', { id: 'no.such.item', minBuild: 3 });
  check('PATCH minBuild on unknown id rejected', r.status === 400 && /unknown item id/.test(r.json.error));
  r = await req('POST', '/api/state', { app: 'No Such App', currentBuild: 1 });
  check('PATCH currentBuild on unknown app rejected', r.status === 400 && /unknown app/.test(r.json.error));
  r = await req('POST', '/api/state', { app: 'T9 Awaiting', currentBuild: {} });
  check('non-scalar currentBuild rejected', r.status === 400 && /must be a string, number/.test(r.json.error));
  r = await req('POST', '/api/state', { note: 'orphan' });
  check('payload without id or app still rejected', r.status === 400 && /id required/.test(r.json.error));

  // ---- phase 4: submit-preview (QA_PREVIEW_STUB seam, shape, cache, errors)
  console.log('phase 4: GET /api/submit-preview (stubbed fetcher: shape, 60s cache, error paths)');

  r = await req('GET', '/api/submit-preview');
  check('preview without app → 400 {error}', r.status === 400 && !!r.json.error);
  r = await req('GET', '/api/submit-preview?app=' + encodeURIComponent('No Such App'));
  check('preview unknown app → 404 {error}', r.status === 404 && /unknown app/.test(r.json.error));
  r = await req('GET', '/api/submit-preview?app=' + encodeURIComponent('T3 NoRelease'));
  check('preview with no release staged → 409', r.status === 409 && /no release staged/.test(r.json.error));
  check('rejected previews never hit the fetcher', !fs.existsSync(PLOG));

  r = await req('GET', '/api/submit-preview?app=' + encodeURIComponent('T2 Retest'));
  check('preview works for non-RC app (read-only, no RC gate)', r.status === 200 && r.json.app === 'T2 Retest', `got ${r.status}: ${JSON.stringify(r.json).slice(0, 200)}`);
  check('preview carries rocketApp + releaseVersion', r.json.rocketApp === 'StubGood' && r.json.releaseVersion === '9.9.9');
  check('preview carries ascName + bundleId', r.json.ascName === 'Stub StubGood' && r.json.bundleId === 'com.test.stub');
  check('fresh preview: cached=false + fetchedAt stamp', r.json.cached === false && typeof r.json.fetchedAt === 'string');
  check('preview warnings array present (empty here)', Array.isArray(r.json.warnings) && r.json.warnings.length === 0);
  const plat = r.json.platforms?.[0];
  check('platform entry: platform/state/attached build', plat?.platform === 'IOS' && plat?.appStoreState === 'PREPARE_FOR_SUBMISSION' && plat?.build === '42');
  const loc = plat?.locales?.[0];
  check('locale metadata: whatsNew + description', loc?.locale === 'en-US' && loc?.whatsNew === 'Shiny new things' && loc?.description === 'A long description');
  check('locale metadata: keywords/promo/supportUrl', loc?.keywords === 'alpha,beta' && loc?.promotionalText === 'Promo line' && loc?.supportUrl === 'https://example.com/support');
  const sset = loc?.screenshotSets?.[0];
  check('screenshot set: displayType/deviceName/count', sset?.displayType === 'APP_IPHONE_67' && sset?.deviceName === 'iPhone 6.7″' && sset?.count === 2);
  check('screenshots carry CDN thumb + full URLs', sset?.screenshots?.length === 2
    && /\/92x200bb\.png$/.test(sset.screenshots[0].thumbUrl) && /\/1290x2796bb\.png$/.test(sset.screenshots[0].fullUrl));

  const r2 = await req('GET', '/api/submit-preview?app=' + encodeURIComponent('T2 Retest'));
  check('second preview within 60s → cached=true', r2.status === 200 && r2.json.cached === true);
  check('cache: fetcher invoked exactly once for the app', fs.readFileSync(PLOG, 'utf8') === 'StubGood 9.9.9\n', fs.existsSync(PLOG) ? fs.readFileSync(PLOG, 'utf8') : 'no log');
  check('cached payload identical to fresh (minus cached flag)', JSON.stringify({ ...r2.json, cached: false }) === JSON.stringify(r.json));

  const r3 = await req('GET', '/api/submit-preview?app=' + encodeURIComponent('T5 WrongVer'));
  check('cache is per app (other app → fresh fetch)', r3.status === 200 && r3.json.cached === false && r3.json.releaseVersion === '1.0.0');
  check('per-app fetch logged separately', fs.readFileSync(PLOG, 'utf8') === 'StubGood 9.9.9\nStubGood 1.0.0\n');

  r = await req('GET', '/api/submit-preview?app=' + encodeURIComponent('T4 NoBuild'));
  check('fetcher failure → 502 structured {error}', r.status === 502 && /stub preview boom/.test(r.json.error), `got ${r.status}: ${JSON.stringify(r.json)}`);
  r = await req('GET', '/api/submit-preview?app=' + encodeURIComponent('T4 NoBuild'));
  check('errors are never cached (retry refetches)', r.status === 502
    && fs.readFileSync(PLOG, 'utf8').split('\n').filter((l) => l.startsWith('StubNoBuild')).length === 2);

  // preview is read-only: the audit log still holds exactly the phase-2 submit
  check('preview writes no audit entries', (JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).submissions ?? []).length === 1);
  r = await req('POST', '/api/submit', { app: 'T1 Good' });
  check('submit flow unchanged after previews (duplicate still 409)', r.status === 409 && /already submitted/.test(r.json.error));

  // imageAssetUrl: the {w}x{h}bb.{f} substitution used for the live thumbs
  check('imageAssetUrl scales thumbs aspect-correct',
    imageAssetUrl({ templateUrl: 'https://cdn/a/{w}x{h}bb.{f}', width: 1290, height: 2796 }, { maxDim: 200 }) === 'https://cdn/a/92x200bb.png');
  check('imageAssetUrl full size + null safety',
    imageAssetUrl({ templateUrl: 'https://cdn/a/{w}x{h}bb.{f}', width: 1290, height: 2796 }) === 'https://cdn/a/1290x2796bb.png'
    && imageAssetUrl(null) === null && imageAssetUrl({}) === null);
} finally {
  if (server) server.kill();
  cleanup();
}

console.log('');
console.log(`${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
