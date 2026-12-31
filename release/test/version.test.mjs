import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bump, main, nextBuild, nextVersion, notesFor, stepOf, writeVersion } from '../version.mjs';
import { pick } from '../cut.mjs';
import { parts, problems } from '../store-text.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const project = (files) => { const d = mkdtempSync(join(tmpdir(), 'ver-')); for (const [f, t] of Object.entries(files)) { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), t); } return d; };
const sh = (cwd, cmd, env = {}) => { const r = spawnSync('bash', ['-ec', cmd], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x', ...env } }); return { ok: r.status === 0, out: r.stdout + r.stderr }; };
const CONFIG = JSON.stringify({ versions: [{ file: 'project.yml', match: 'MARKETING_VERSION: "([\\d.]+)"' }, { file: 'app/tauri.json', match: '"version": "([\\d.]+)"' }], workflows: ['release.yml'] });
const app = (v, log, extra = {}) => project({ 'project.yml': `a:\n  MARKETING_VERSION: "${v}"\nb:\n  MARKETING_VERSION: "${v}"\n`, 'app/tauri.json': `{ "version": "${v}" }`, 'CHANGELOG.md': log, '.release.json': CONFIG, '.github/workflows/release.yml': 'on: push\n', ...extra });

test('the size of the step comes from what changed', () => {
  assert.equal(stepOf('- Fixed a crash when opening a photo\n- No longer loses the cursor'), 'patch');
  assert.equal(stepOf('- Fixed a crash\n- Folders can now be shared'), 'minor');
  assert.equal(stepOf('### Fixed\n- Folders open again'), 'patch');
  assert.equal(stepOf('### Added\n- Folders\n### Fixed\n- a crash'), 'minor');
  assert.equal(stepOf('**Bug fixes**\n- Anything here'), 'patch');
  assert.equal(stepOf('### Fixed\n- BREAKING: old backups must be made again'), 'major');
  assert.equal(stepOf('### Breaking changes\n- needs macOS 26'), 'major');
  assert.equal(stepOf('<!-- nothing yet -->\n'), null);
});

test('the next version counts every change since the last release, and nothing older', () => {
  const log = '# Changelog\n\n## Unreleased\n- Fixed sync\n\n## v1.3.1 (2026-12-01)\n### Added\n- Tags\n\n## 1.3.0\n### Added\n- Folders\n';
  assert.deepEqual(nextVersion(log, '1.3.1'), { version: '1.3.2', step: 'patch', noted: true });
  assert.equal(nextVersion(log, '1.3.0').version, '1.4.0');
  assert.deepEqual(nextVersion('', '1.3.0'), { version: '1.3.1', step: 'patch', noted: false });
  assert.equal(nextVersion('v2.0\n----\n- BREAKING new format\n\nv1.9\n----\n- x', '1.9').version, '2.0.0');
  assert.equal(nextVersion(log.replace('- Fixed sync', '- BREAKING'), '1.3.1').version, '2.0.0');
  assert.equal(nextVersion('# Changelog\n\n## Android: folders\n- **Folders:** new\n\n## 1.3.1\n- x\n', '1.3.1').version, '1.4.0');
  assert.equal(bump('1.9.9', 'minor'), '1.10.0');
  assert.throws(() => bump('1.9', 'patch'));
});

test('the tag has the last word: every file gets its number, and all of them or none', () => {
  const d = app('1.4.1', '');
  const specs = JSON.parse(CONFIG).versions;
  assert.deepEqual(writeVersion(d, specs, '1.5.0'), ['project.yml', 'app/tauri.json']);
  assert.equal(readFileSync(join(d, 'project.yml'), 'utf8').match(/1\.5\.0/g).length, 2);
  assert.equal(main(['get', '--dir', d]), '1.5.0');
  assert.throws(() => writeVersion(d, [...specs, { file: 'CHANGELOG.md', match: 'v([\\d.]+)' }], '1.6.0'), /nothing matches/);
  assert.equal(main(['get', '--dir', d]), '1.5.0');
  assert.throws(() => writeVersion(d, specs, '1.6.0-rc.1'));
});

test('a stamp on a tag, nothing on a branch, refused on a mistyped tag', () => {
  const stamp = (d, ref) => sh(d, `node ${join(HERE, '../stamp.mjs')}`, { REF: ref, PREFIX: 'v' });
  const d = app('1.4.1', '');
  assert.ok(stamp(d, 'refs/heads/main').ok); assert.equal(main(['get', '--dir', d]), '1.4.1');
  assert.ok(stamp(d, 'refs/tags/v1.5.0-rc.2').ok); assert.equal(main(['get', '--dir', d]), '1.5.0');
  assert.equal(stamp(d, 'refs/tags/v1.6.0-rc2').ok, false); assert.equal(main(['get', '--dir', d]), '1.5.0');
});

test('files that disagree are named, not guessed', () => {
  const d = app('1.4.1', ''); writeFileSync(join(d, 'app/tauri.json'), '{ "version": "1.4.0" }');
  assert.throws(() => main(['get', '--dir', d]), /disagree.*tauri\.json 1\.4\.0/);
});

test('a build number is never used twice, whatever failed before', () => {
  assert.equal(nextBuild([]), 1);
  assert.equal(nextBuild([740, '745', 12]), 746);
  assert.equal(nextBuild([746, 746]), 747);                          // a second build of the same version
  assert.throws(() => nextBuild(['7.1']));
});

test('notes come from the changelog, also before the version has a heading', () => {
  const log = '## Unreleased\n- New thing\n\n## 1.3.0\n- Old thing\n';
  assert.equal(notesFor(log, '1.3.0'), '- Old thing');
  assert.equal(notesFor(log, '1.4.0'), '- New thing');
  assert.throws(() => main(['notes', '1.4.0', '--dir', app('1.4.0', '## 1.3.0\n- Old')]), /says nothing about 1\.4\.0/);
});

test('which tag comes next', () => {
  const tags = ['v1.3.0', 'v1.4.0-rc.1', 'v1.4.0-rc.9', 'v1.4.0-rc.10', 'v1.4.0-finish.1', 'android-v9.0.0', 'nightly'];
  const p = (o) => pick({ prefix: 'v', tags, next: '1.4.0', ...o }).tag;
  assert.equal(p({ kind: 'rc' }), 'v1.4.0-rc.11');
  assert.equal(p({ kind: 'release' }), 'v1.4.0');
  assert.equal(p({ kind: 'rc', files: '1.5.0' }), 'v1.5.0-rc.1');     // the project is already further
  assert.equal(p({ kind: 'rc', files: '1.3.1' }), 'v1.4.0-rc.11');    // a feature came in after the last step
  assert.equal(p({ kind: 'release', asked: '2.0.0' }), 'v2.0.0');
  assert.throws(() => p({ kind: 'release', asked: '1.3.0' }), /already out/);
  for (const asked of ['1.4', '1.4.0-rc.3', 'v1.4.0', '1.4.0 ']) assert.throws(() => p({ kind: 'rc', asked }), undefined, asked);
  assert.throws(() => p({ kind: 'beta' }));
});

const published = (v, log, extra) => {
  const d = app(v, log, extra), bare = mkdtempSync(join(tmpdir(), 'origin-'));
  sh(d, `git init -q -b main . && git add -A && git commit -qm x && git init -q --bare -b main ${bare} && git remote add origin ${bare} && git push -q origin main`);
  mkdirSync(join(d, '.git/bin')); writeFileSync(join(d, '.git/bin/gh'), '#!/bin/sh\necho "$@" >> "$HOME/.git/gh.log"\n', { mode: 0o755 });
  return { d, bare, env: { PATH: `${d}/.git/bin:${process.env.PATH}` } };
};

test('cutting a release: number, tag and pipelines; a dry run changes nothing', () => {
  const { d, bare, env } = published('1.3.1', '## Unreleased\n### Added\n- Folders\n');
  sh(d, 'git tag v1.3.0 && git push -q origin v1.3.0 && git commit -q --allow-empty -m next');
  const cut = (...a) => sh(d, `node ${join(HERE, '../cut.mjs')} ${a.join(' ')}`, env);
  assert.match(cut('rc', '--dry-run').out, /Would cut v1\.4\.0-rc\.1: for testers only/);
  assert.equal(sh(bare, 'git tag').out, 'v1.3.0\n');
  assert.ok(cut('rc').ok); assert.ok(cut('rc').ok); assert.ok(cut('release').ok);
  assert.equal(sh(bare, 'git tag').out, 'v1.3.0\nv1.4.0\nv1.4.0-rc.1\nv1.4.0-rc.2\n');
  assert.match(sh(bare, 'git show main:project.yml').out, /1\.4\.0/);
  assert.match(readFileSync(join(d, '.git/gh.log'), 'utf8'), /workflow run release\.yml --ref refs\/tags\/v1\.4\.0\n$/);
  assert.match(cut('release').out, /already out as v1\.4\.0/);
  assert.equal(sh(d, `node ${join(HERE, '../cut.mjs')} rc`, { ...env, GITHUB_REF: 'refs/heads/feature' }).ok, false);
});

test('one cut gives every product of an app the same number', () => {
  const cfg = { together: ['v', 'android-v'], workflows: ['release.yml'], versions: JSON.parse(CONFIG).versions, products: { 'android-v': { versions: [], workflows: ['android.yml'] } } };
  const { d, bare, env } = published('1.3.1', '## Unreleased\n- Fixed sync\n', { '.release.json': JSON.stringify(cfg), '.github/workflows/android.yml': 'on: push\n' });
  sh(d, 'git tag v1.3.0; git tag android-v1.3.4; git tag android-v1.3.5-rc.2; git push -q origin --tags; git commit -q --allow-empty -m next');
  assert.match(sh(d, `node ${join(HERE, '../cut.mjs')} rc --dry-run`, env).out, /Would cut v1\.3\.5-rc\.1:/);      // the number the other one already uses
  const r = sh(d, `node ${join(HERE, '../cut.mjs')} rc --prefix all`, env); assert.ok(r.ok, r.out);
  assert.match(sh(bare, 'git tag').out, /android-v1\.3\.5-rc\.3\n[^]*\nv1\.3\.5-rc\.3\n/);
  assert.equal(readFileSync(join(d, '.git/gh.log'), 'utf8'), 'workflow run release.yml --ref refs/tags/v1.3.5-rc.3\nworkflow run android.yml --ref refs/tags/android-v1.3.5-rc.3\n');
});

test('cutting stops on store text that names another platform', () => {
  const cfg = { ...JSON.parse(CONFIG), storeText: { apple: ['appstore-metadata*.md'] } };
  const { d, bare, env } = published('1.3.1', '## Unreleased\n- Folders\n', { '.release.json': JSON.stringify(cfg), 'appstore-metadata.md': '## whats_new\nNow also on Android.\n' });
  const r = sh(d, `node ${join(HERE, '../cut.mjs')} release`, env);
  assert.equal(r.ok, false); assert.match(r.out, /names another platform/); assert.equal(sh(bare, 'git tag').out, '');
});

test('after a plain release main moves on once, never back, and the changelog gets the number', () => {
  const { d, bare } = published('1.4.0', '# Changelog\n\n## Unreleased\n- Folders\n');
  const next = (v) => sh(d, `bash ${join(HERE, '../next.sh')}`, { VERSION: v, PREFIX: 'v', BRANCH: 'main', NOTE: '' });
  const main1 = next('1.4.0'); assert.ok(main1.ok, main1.out);
  assert.match(sh(bare, 'git show main:project.yml').out, /1\.4\.1/);
  assert.match(sh(bare, 'git show main:CHANGELOG.md').out, /^## 1\.4\.0$/m);
  assert.match(sh(d, 'git show HEAD:project.yml').out, /1\.4\.0/);    // the released checkout is untouched
  assert.equal(sh(bare, 'git log --format=%s main').out.split('\n').length, 3);
  assert.match(next('1.4.0').out, /already past/); assert.match(next('1.2.0').out, /already past/);
  assert.equal(sh(bare, 'git log --format=%s main').out.split('\n').length, 3);
});

test('a changelog without the word Unreleased gets a heading above its news, once', () => {
  const { d, bare } = published('1.4.0', '# Changelog\n\n## Android: folders\n\n- **Folders:** new\n\n## 1.3.0\n- Old\n');
  sh(d, `bash ${join(HERE, '../next.sh')}`, { VERSION: '1.4.0', PREFIX: 'v', BRANCH: 'main', NOTE: '' });
  const log = sh(bare, 'git show main:CHANGELOG.md').out;
  assert.match(log, /^# Changelog\n\n## 1\.4\.0\n\n## Android: folders\n/);
  assert.deepEqual(nextVersion(log, '1.4.0'), { version: '1.4.1', step: 'patch', noted: false });
});

test('the version commit starts nothing: only the run\'s own token pushes it', () => {
  const y = readFileSync(join(HERE, '../next/action.yml'), 'utf8') + readFileSync(join(HERE, '../next.sh'), 'utf8');
  assert.doesNotMatch(y, /secrets\.|PAT\b|deploy.key|git tag/i);
});

test('Apple text names no other platform; Play text names nothing paid when the app is free there', () => {
  const apple = (t) => problems({ apple: { 'appstore-metadata.md': t } }).length;
  assert.equal(apple('## description\nOpen your windows and enjoy.\n## review_notes\nThe Android app is separate.\n## whats_new_windows\nFor Windows.\n'), 0);
  for (const t of ['on Android', 'from Google Play', 'and Windows', 'and Linux', 'your Chromebook']) assert.equal(apple(`## whats_new\nNow ${t}.\n`), 1, t);
  const play = (t, playIsFree = true) => problems({ play: { 'play-metadata.md': t }, playIsFree }).length;
  for (const t of ['Get the Pro version', 'Unlock with a purchase', 'No subscription needed', 'The free version has']) assert.equal(play(`## full_description\n${t}\n`), 1, t);
  assert.equal(play('## full_description\nPlay all the music you own.\n'), 0);
  assert.equal(play('## full_description\nGo premium\n', false), 0);
  assert.equal(parts('a.txt', 'x')[0].part, '');
});

test('an app that never had a tag starts from its changelog, never below its files', () => {
  const next = (now, log) => {
    const d = mkdtempSync(join(tmpdir(), 'untagged-'));
    writeFileSync(join(d, '.release.json'), JSON.stringify({ versions: [{ file: 'v.txt', match: '^([\\d.]+)' }] }));
    writeFileSync(join(d, 'v.txt'), now); if (log) writeFileSync(join(d, 'CHANGELOG.md'), log);
    return main(['next', '--dir', d]);
  };
  assert.equal(next('1.4.2', '## Unreleased\n### Fixed\n- a\n\n## 1.3.3\n- b\n'), '1.4.2');
  assert.equal(next('1.4.2', '## Unreleased\n### Added\n- a\n\n## 1.4.2\n- b\n'), '1.5.0');
  assert.equal(next('1.1.0', null), '1.1.0');
});
