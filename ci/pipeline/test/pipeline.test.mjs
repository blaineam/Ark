import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePipeline, matcher, touchedJobs, plan, changedFiles } from '../pipeline.mjs';

const app = () => ({
  app: 'Demo',
  builds: { ios: { suite: 'unit' } },
  lint: [{ name: 'strings', suites: ['l10n'], on: 'linux' }],
  unit: [{ name: 'iphone', suites: ['unit'], build: 'ios' }],
  qa: [{ name: 'coverage', suites: ['coverage'] }],
  e2e: [{ name: 'iphone', suites: ['ui'], build: 'ios' }, { name: 'ipad', suites: ['ui-ipad'], build: 'ios' }],
  'cross-device': 'one device at a time',
  changes: [
    { paths: ['*.md', 'docs/**'], jobs: [] },
    { paths: ['DemoUITests/**'], jobs: ['e2e/*'] },
    { paths: ['DemoTests/**'], jobs: ['unit/iphone', 'qa/coverage'] },
  ],
});
const p = parsePipeline(app());
const ran = (r) => ['unit', 'qa', 'e2e', 'cross-device'].flatMap((s) => r[s].map((j) => `${s}/${j.name}`));
const ALL = ['unit/iphone', 'qa/coverage', 'e2e/iphone', 'e2e/ipad'];

test('a full run leaves nothing out', () => {
  const r = plan(p, { scope: 'full', files: ['README.md'] });
  assert.deepEqual(ran(r), ALL); assert.deepEqual(r.left, []); assert.equal(r.build[0].keep, true);
});
test('skip-tests still lints and builds, and says what it left out', () => {
  const r = plan(p, { scope: 'skip-tests' });
  assert.deepEqual(ran(r), []); assert.deepEqual(r.left, ALL); assert.equal(r.lint.length, 1);
  assert.deepEqual(r.build.map((b) => [b.name, b.keep]), [['ios', false]]);
});
test('changed: only the tests the files touch', () => {
  const r = plan(p, { files: ['DemoUITests/HomeTests.swift', 'docs/a/b.png'] });
  assert.deepEqual(ran(r), ['e2e/iphone', 'e2e/ipad']); assert.deepEqual(r.left, ['unit/iphone', 'qa/coverage']);
  assert.deepEqual(ran(plan(p, { files: ['README.md', 'App/notes.md'] })), []);
});
test('changed: when in doubt, everything', () => {
  assert.deepEqual(ran(plan(p, { files: ['README.md', 'Demo/App.swift'] })), ALL);
  assert.deepEqual(ran(plan(p, { files: ['Demo.xcodeproj/project.pbxproj'] })), ALL);
  assert.deepEqual(ran(plan(p, { files: null })), ALL);
  assert.equal(touchedJobs(p, null).all, true);
});
test('what changed can not be told', () => {
  assert.equal(changedFiles(''), null); assert.equal(changedFiles('0000000000'), null);
  assert.equal(changedFiles('abc', { run: () => { throw new Error('bad object'); } }), null);
  assert.deepEqual(changedFiles('abc', { run: () => 'a b.swift\0c\0' }), ['a b.swift', 'c']);
});
test('globs', () => {
  assert.ok(matcher('*.md')('README.md') && matcher('*.md')('a/b/x.md') && !matcher('*.md')('x.mdx'));
  assert.ok(matcher('docs/**')('docs/a/b') && !matcher('docs/**')('App/docs/a'));
  assert.ok(matcher('App/*.swift')('App/A.swift') && !matcher('App/*.swift')('App/B/A.swift'));
});
test('mistakes in the file stop the run', () => {
  const bad = (f) => { const a = app(); f(a); return () => parsePipeline(a); };
  assert.throws(bad((a) => { delete a.e2e; }), /"e2e" needs a list/);
  assert.throws(bad((a) => { a['cross-device'] = ''; }), /cross-device/);
  assert.throws(bad((a) => { a.unit[0].build = 'mac'; }), /wants build "mac"/);
  assert.throws(bad((a) => { a.changes[1].jobs = ['e2e/watch']; }), /no job e2e\/watch/);
  assert.throws(bad((a) => { a.uint = []; }), /unknown key "uint"/);
  assert.throws(bad((a) => { a.siblings = [{ repo: 'o/r', ref: 'main', path: 'R' }]; }), /full commit/);
  assert.throws(bad((a) => { a.siblings = [{ repo: 'o/r', ref: 'a'.repeat(40), path: '../R' }]; }), /plain folder/);
  parsePipeline({ ...app(), siblings: [{ repo: 'o/r', ref: 'a'.repeat(40), path: '_shared/Kit', from: 'Kit' }] });
  assert.throws(() => plan(p, { scope: 'some' }), /scope is one of/);
});
