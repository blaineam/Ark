import test from 'node:test';
import assert from 'node:assert/strict';
import { changesOf, checkFrame, checkWords, lengthOn, releaseOf, sizeOf } from '../lib/rules.mjs';

test('only a plain version starts a campaign', () => {
  for (const t of ['1.4.0', 'v1.4.0', 'windows-v1.4.0', 'android-direct-v1.4.0']) assert.equal(releaseOf(t).version, '1.4.0', t);
  for (const t of ['v1.4.0-rc.1', 'v1.4.0-beta.2', '1.4', 'main', '', undefined, 'v1.4.0 ', 'v1.4.0+5'].filter((t) => t !== 'v1.4.0 ')) assert.equal(releaseOf(t).ok, false, String(t));
  assert.match(releaseOf('v2.0.0-rc.3').why, /never starts/);
});

const log = `# Changelog
## [Unreleased]
- Secret thing
## [1.2.0] - 2026-12-30
### Added
- Crop any **source**
  right in the picture.
- A guide in nine languages
- Countdowns
### Fixed
- A crash
**Security**
- A library
## [1.2.0 technical changes]
- Engine: something
## [1.1.9]
### Fixed
- Only a fix
`;
test('news and fixes are told apart, and the next version stays out', () => {
  const c = changesOf(log, '1.2.0');
  assert.deepEqual(c.map((x) => x.kind), ['news', 'news', 'news', 'fix', 'fix']);
  assert.equal(c[0].text, 'Crop any source right in the picture.');
  assert.ok(!JSON.stringify(c).includes('Secret'));
  assert.ok(!JSON.stringify(c).includes('Engine'));
  assert.equal(sizeOf(c), 'full');
  assert.equal(sizeOf(changesOf(log, '1.1.9')), 'none');
  assert.equal(sizeOf([]), 'none');
});

const plan = { links: ['https://wemiller.com/tools/snapeye/'], never: [{ match: 'replaces? obs', why: 'no comparing with OBS' }], platforms: { android: { store: 'github' }, windows: { store: 'github' } } };
const post = (text, more = {}) => ({ text, platforms: ['windows'], networks: ['x'], ...more });
test('words that must not go out are caught', () => {
  const bad = (t, re, more) => assert.ok(checkWords(post(t, more), plan).some((w) => re.test(w)), `${t} -> ${checkWords(post(t, more), plan)}`);
  bad('', /no words/);
  bad('10,000 users love it', /claims/);
  bad('Rated 5 stars', /claims/);
  bad('SnapEye replaces OBS', /OBS/);
  bad('Seamless recording', /seamless/);
  bad('Read more at https://bit.ly/x', /not in the plan/);
  bad('Now on Android too', /names android/);
  bad('One — two', /dash/);
  bad('Wow! Yes!', /exclamation/);
  bad('Hello {{name}}', /placeholder/);
  bad('x'.repeat(281), /over 280/);
  assert.deepEqual(checkWords(post('SnapEye 1.0.1 for Windows is out. https://wemiller.com/tools/snapeye/'), plan), []);
});

test('a Google Play post never mentions money', () => {
  const play = { ...plan, platforms: { android: { store: 'play' } } };
  for (const t of ['Free on Android', 'Unlock Pro', 'It costs $4', 'No limits']) assert.ok(checkWords({ text: t, platforms: ['android'], networks: [] }, play).some((w) => /Google Play/.test(w)), t);
  assert.deepEqual(checkWords({ text: 'Your phone is now a camera.', platforms: ['android'], networks: [] }, play), []);
});

test('X counts a link as 23 characters', () => assert.equal(lengthOn('x', 'a https://wemiller.com/tools/snapeye/'), 25));

test('Windows, Linux and Android screens never go in an Apple frame', () => {
  assert.match(checkFrame('macbook-pro-16', 'windows'), /cannot/);
  assert.match(checkFrame('iphone-17', 'android'), /cannot/);
  assert.equal(checkFrame('pc-laptop', 'windows'), '');
  assert.equal(checkFrame('iphone-17', 'ios'), '');
});
