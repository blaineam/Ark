import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan } from '../apple/plan.mjs';
import { chooseNotes, main, notesProblems } from '../apple/submit.mjs';
import { stagesOf } from '../config.mjs';

process.env.SUBMIT_NO_WAIT = '1';
process.env.ASC_KEY_ID = 'KEY'; process.env.ASC_ISSUER_ID = 'ISSUER';
process.env.ASC_KEY_P8_BASE64 = Buffer.from(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64');
delete process.env.GITHUB_STEP_SUMMARY;

const SHA = 'a'.repeat(40);
/** A small App Store Connect: one app, its versions, its builds, one language each. */
function store({ versions = [], builds = [], subs = [], runs = null } = {}) {
  const st = { calls: [], versions, builds, subs, items: [], n: 0 };
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  const ver = (v) => ({ type: 'appStoreVersions', id: v.id, attributes: { versionString: v.version, appStoreState: v.state, releaseType: v.releaseType ?? 'AFTER_APPROVAL' } });
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url), p = u.pathname, m = init.method ?? 'GET', q = (k) => u.searchParams.get(k), body = init.body ? JSON.parse(init.body).data : null;
    if (m !== 'GET') st.calls.push(`${m} ${p}`);
    let r;
    if (p === '/v1/apps') return J({ data: [{ type: 'apps', id: 'A0', attributes: { bundleId: 'x.y.z.other', name: 'Other' } }, { type: 'apps', id: 'A1', attributes: { bundleId: 'x.y.z', name: 'App' } }] });
    if (p === '/v1/ciProducts') return J({ data: runs ? [{ type: 'ciProducts', id: 'C', attributes: {}, relationships: { app: { data: { id: 'A1' } } } }] : [] });
    if (p === '/v1/ciProducts/C/workflows') return J({ data: [{ id: 'W', attributes: { name: 'Main', isEnabled: true, actions: [{ actionType: 'ARCHIVE' }] } }] });
    if (p === '/v1/ciProducts/C/buildRuns') return J({ data: runs });
    if ((r = /^\/v1\/ciBuildRuns\/(\w+)$/.exec(p))) return J({ data: runs.find((x) => x.id === r[1]) });
    if (/^\/v1\/ciBuildRuns\/\w+\/builds$/.test(p)) return J({ data: st.builds.map((b) => ({ id: b.id })) });
    if (p === '/v1/builds') {
      const hit = st.builds.filter((b) => (!q('filter[version]') || b.number === q('filter[version]')) && (!q('filter[preReleaseVersion.version]') || b.version === q('filter[preReleaseVersion.version]')));
      return J({ data: hit.map((b) => ({ type: 'builds', id: b.id, attributes: { version: b.number, processingState: 'VALID', usesNonExemptEncryption: false }, relationships: { preReleaseVersion: { data: { id: `P${b.id}` } } } })),
        included: hit.map((b) => ({ type: 'preReleaseVersions', id: `P${b.id}`, attributes: { platform: b.platform, version: b.version } })) });
    }
    if ((r = /^\/v1\/builds\/(\w+)$/.exec(p))) { const b = st.builds.find((x) => x.id === r[1]); return J({ data: { id: b.id, attributes: { version: b.number, processingState: b.state ?? 'VALID', usesNonExemptEncryption: false } }, included: [{ type: 'preReleaseVersions', attributes: { platform: b.platform, version: b.version } }] }); }
    if (p === '/v1/apps/A1/appStoreVersions') return J({ data: st.versions.filter((v) => v.platform === q('filter[platform]') && (!q('filter[appStoreState]') || v.state === q('filter[appStoreState]'))).map(ver) });
    if (p === '/v1/appStoreVersions' && m === 'POST') { const v = { id: `V${++st.n}`, version: body.attributes.versionString, platform: body.attributes.platform, state: 'PREPARE_FOR_SUBMISSION', releaseType: body.attributes.releaseType, notes: '' }; st.versions.push(v); return J({ data: ver(v) }, 201); }
    if ((r = /^\/v1\/appStoreVersions\/(\w+)$/.exec(p))) { const v = st.versions.find((x) => x.id === r[1]); if (m === 'PATCH') { if (body.attributes.versionString) v.version = body.attributes.versionString; if (body.attributes.releaseType) v.releaseType = body.attributes.releaseType; } return J({ data: ver(v) }); }
    if ((r = /^\/v1\/appStoreVersions\/(\w+)\/appStoreVersionLocalizations$/.exec(p))) { const v = st.versions.find((x) => x.id === r[1]); return J({ data: [{ id: `L${v.id}`, attributes: { locale: 'en-US', whatsNew: v.notes ?? '' } }, { id: `D${v.id}`, attributes: { locale: 'de-DE', whatsNew: v.de ?? '' } }] }); }
    if ((r = /^\/v1\/appStoreVersionLocalizations\/([LD])(\w+)$/.exec(p))) { const v = st.versions.find((x) => x.id === r[2]); v[r[1] === 'L' ? 'notes' : 'de'] = body.attributes.whatsNew; return J({ data: {} }); }
    if ((r = /^\/v1\/appStoreVersions\/(\w+)\/build$/.exec(p))) { const v = st.versions.find((x) => x.id === r[1]); return J({ data: v.build ? { id: v.build, attributes: {} } : null }); }
    if ((r = /^\/v1\/appStoreVersions\/(\w+)\/relationships\/build$/.exec(p))) { st.versions.find((x) => x.id === r[1]).build = body.id; return new Response(null, { status: 204 }); }
    if (p === '/v1/reviewSubmissions' && m === 'GET') return J({ data: st.subs.filter((s) => s.platform === q('filter[platform]') && q('filter[state]').split(',').includes(s.state)).map((s) => ({ id: s.id, attributes: { state: s.state } })) });
    if (p === '/v1/reviewSubmissions') { const s = { id: `S${++st.n}`, platform: body.attributes.platform, state: 'READY_FOR_REVIEW' }; st.subs.push(s); return J({ data: { id: s.id, attributes: { state: s.state } } }, 201); }
    if ((r = /^\/v1\/reviewSubmissions\/(\w+)$/.exec(p))) {
      const s = st.subs.find((x) => x.id === r[1]);
      if (body?.attributes.submitted) s.state = 'WAITING_FOR_REVIEW';
      if (body?.attributes.canceled) { s.state = 'COMPLETE'; for (const v of st.versions) if (v.platform === s.platform && v.state === 'WAITING_FOR_REVIEW') v.state = 'DEVELOPER_REJECTED'; }
      return J({ data: { id: s.id, attributes: { state: s.state } } });
    }
    if (/^\/v1\/reviewSubmissions\/\w+\/items$/.test(p)) return J({ data: [], included: st.items.map((id) => ({ type: 'appStoreVersions', id })) });
    if (p === '/v1/reviewSubmissionItems') { st.items.push(body.relationships.appStoreVersion.data.id); return J({ data: {} }, 201); }
    return J({ data: m === 'GET' ? [] : {} });
  };
  return st;
}

const repo = (apple, files = {}) => {
  const d = mkdtempSync(join(tmpdir(), 'apple-'));
  writeFileSync(join(d, '.release.json'), JSON.stringify({ apple: { bundleId: 'x.y.z', builder: 'github', project: 'A.xcodeproj', scheme: 'A', ...apple } }));
  for (const [f, t] of Object.entries({ 'appstore-metadata.md': '## whats_new\nBetter sound.\n\n## promotional_text\nHear more.\n', ...files })) writeFileSync(join(d, f), t);
  return d;
};
const quiet = async (fn) => { const { log } = console, out = []; console.log = (m) => out.push(m); try { await fn(); } finally { console.log = log; } return out.join('\n'); };
const live = { id: 'OLD', version: '1.0.0', platform: 'IOS', state: 'READY_FOR_SALE', notes: 'First words.' };
const build = { id: 'B1', number: '12', version: '1.1.0', platform: 'IOS' };
beforeEach(() => { delete globalThis.fetch; });

test('an rc ends on TestFlight: App Store Connect is only read', async () => {
  const st = store({ versions: [live], builds: [build] });
  const out = await quiet(() => main(['ship', '--dir', repo(), '--version', '1.1.0', '--commit', SHA, '--build-number', '12', '--testflight-only']));
  assert.match(out, /is on TestFlight/);
  assert.deepEqual(st.calls, []);
});

test('a plain tag sends the tagged build to App Review with its text', async () => {
  const st = store({ versions: [{ ...live }], builds: [build] });
  await quiet(() => main(['ship', '--dir', repo(), '--version', '1.1.0', '--commit', SHA, '--build-number', '12']));
  const v = st.versions.find((x) => x.version === '1.1.0');
  assert.equal(v.build, 'B1'); assert.equal(v.notes, 'Better sound.'); assert.equal(v.de, 'Better sound.'); assert.equal(v.releaseType, 'AFTER_APPROVAL');
  assert.deepEqual(st.items, [v.id]); assert.equal(st.subs[0].state, 'WAITING_FOR_REVIEW');
});

test('a manual release stays manual', async () => {
  let st = store({ versions: [{ ...live, releaseType: 'MANUAL' }], builds: [build] });
  await quiet(() => main(['ship', '--dir', repo(), '--version', '1.1.0', '--commit', SHA, '--build-number', '12']));
  assert.equal(st.versions[1].releaseType, 'MANUAL');
  st = store({ versions: [{ ...live }], builds: [build] });
  await quiet(() => main(['ship', '--dir', repo({ manualRelease: true }), '--version', '1.1.0', '--commit', SHA, '--build-number', '12']));
  assert.equal(st.versions[1].releaseType, 'MANUAL');
});

test('an older version that still waits for review is replaced, one under rejection is not', async () => {
  const st = store({ versions: [{ ...live }, { id: 'Q', version: '1.0.5', platform: 'IOS', state: 'WAITING_FOR_REVIEW', releaseType: 'MANUAL' }], builds: [build], subs: [{ id: 'S0', platform: 'IOS', state: 'WAITING_FOR_REVIEW' }] });
  await quiet(() => main(['ship', '--dir', repo(), '--version', '1.1.0', '--commit', SHA, '--build-number', '12']));
  const v = st.versions.find((x) => x.id === 'Q');
  assert.equal(v.version, '1.1.0'); assert.equal(v.releaseType, 'MANUAL'); assert.equal(v.build, 'B1');
  store({ versions: [live], subs: [{ id: 'S0', platform: 'IOS', state: 'UNRESOLVED_ISSUES' }] });
  await assert.rejects(quiet(() => main(['check', '--dir', repo(), '--version', '1.1.0'])), /Answer it first/);
});

test('the check refuses before anything is built', async () => {
  const go = (st, files, v = '1.1.0', more = []) => { store(st); return quiet(() => main(['check', '--dir', repo({}, files), '--version', v, ...more])); };
  await go({ versions: [live] });
  await assert.rejects(go({ versions: [{ ...live, notes: 'Better sound.' }] }), /still the text of the version on sale/);
  await go({ versions: [{ ...live, notes: 'Better sound.' }] }, {}, '1.1.0', ['--testflight-only']);
  await assert.rejects(go({ versions: [live] }, { 'appstore-metadata.md': '## whats_new\nNow also on Android.\n' }), /names another platform/);
  await assert.rejects(go({ versions: [live] }, { 'appstore-metadata.md': '## description\nx\n' }), /there is none/);
  await assert.rejects(go({ versions: [{ ...live, version: '2.0.0' }] }), /newer/);
  await assert.rejects(go({ versions: [live] }, {}, '1.0.0'), /on sale already/);
});

test('the build number is one above everything, on every platform', async () => {
  store({ builds: [{ ...build, number: '40.3' }, { ...build, id: 'B2', platform: 'MAC_OS', number: '41' }] });
  assert.equal(await quiet(() => main(['number', '--dir', repo()])), '42');
  store();
  assert.equal(await quiet(() => main(['number', '--dir', repo()])), '1');
});

test('Xcode Cloud: only the build of the tagged commit counts', async () => {
  const run = (sha, s = 'SUCCEEDED') => [{ id: 'R1', attributes: { number: 5, sourceCommit: { commitSha: sha }, executionProgress: 'COMPLETE', completionStatus: s } }];
  const args = (d) => ['ship', '--dir', d, '--version', '1.1.0', '--commit', SHA, '--testflight-only'];
  store({ versions: [live], builds: [build], runs: run(SHA) });
  assert.match(await quiet(() => main(args(repo({ builder: 'xcode-cloud' })))), /is on TestFlight/);
  store({ versions: [live], builds: [{ ...build, version: '1.0.9' }], runs: run(SHA) });
  await assert.rejects(quiet(() => main(args(repo({ builder: 'xcode-cloud' })))), /disagree/);
  store({ versions: [live], builds: [build], runs: run('b'.repeat(40)) });
  await assert.rejects(quiet(() => main(args(repo({ builder: 'xcode-cloud' })))));
  store({ versions: [live], builds: [build] });
  await assert.rejects(quiet(() => main(args(repo({ builder: 'xcode-cloud' })))), /does not build this app/);
});

test('a missing platform stops all of them', async () => {
  const st = store({ versions: [live], builds: [build] });
  await assert.rejects(quiet(() => main(['ship', '--dir', repo({ platforms: ['IOS', 'MAC_OS'] }), '--version', '1.1.0', '--commit', SHA, '--build-number', '12'])), /no MAC_OS build/);
  assert.deepEqual(st.calls, []);
});

test('a language without its own new text gets the English one', () => {
  const notes = { 'en-US': 'New.', 'de-DE': 'Neu.', 'fr-FR': '1.0.0: vieux' };
  assert.equal(chooseNotes(notes, 'de-DE', '1.1.0').text, 'Neu.');
  assert.equal(chooseNotes(notes, 'de-DE', '1.1.0', 'Neu.').text, 'New.');
  assert.equal(chooseNotes(notes, 'fr-FR', '1.1.0').text, 'New.');
  assert.equal(chooseNotes(notes, 'ja', '1.1.0').text, 'New.');
  assert.match(notesProblems({ 'en-US': 'x'.repeat(4001) }, '1.1.0')[0], /4001 characters/);
  assert.equal(notesProblems({ 'en-US': 'Now free' }, '1.1.0').length, 0);
  assert.equal(notesProblems({ 'en-US': 'Now free' }, '1.1.0', { noPriceWords: true }).length, 1);
});

test('the plan names missing secrets, and only stops a release for them', () => {
  const cfg = { apple: { bundleId: 'x', builder: 'github', project: 'A.xcodeproj', scheme: { IOS: 'A', MAC_OS: 'AMac' }, platforms: ['IOS', 'MAC_OS'], suite: true } };
  assert.match(plan(cfg).missing, /APPLE_TEAM_ID MILLER_SUITE_REGISTRY_B64/);
  assert.throws(() => plan(cfg, { release: true, env: { ASC_KEY_ID: 'x' } }), /no secret called ASC_KEY_P8_BASE64, ASC_ISSUER_ID, APPLE_TEAM_ID, MILLER_SUITE_REGISTRY_B64/);
  assert.deepEqual(JSON.parse(plan(cfg).archives).map((a) => a.scheme), ['A', 'AMac']);
  assert.equal(plan({ apple: { bundleId: 'x', builder: 'xcode-cloud' } }).archives, '[]');
  assert.throws(() => plan({ apple: { bundleId: 'x', builder: 'github', project: 'A', scheme: { IOS: 'A' }, platforms: ['MAC_OS'] } }), /no "scheme" for MAC_OS/);
});

test('stages can come from the app pipeline', () => {
  assert.throws(() => stagesOf({ stages: 'pipeline' }, null), /no test pipeline yet/);
  const s = stagesOf({ stages: 'pipeline' }, { builds: { ios: {} }, lint: [], unit: [{ name: 'iphone' }], 'cross-device': 'one device' });
  assert.deepEqual(s.build, [{ workflow: 'pipeline.yml', jobs: '* / build / *' }]);
  assert.equal(s.lint, null); assert.equal(s['cross-device'], 'one device');
});
