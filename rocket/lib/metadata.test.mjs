// review_notes comment stripping (no network).
//   node --test lib/metadata.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMetadata, splitPlatformKey, stripHtmlComments, TEMPLATE, toAscAttrs, withPrivateReviewContact } from './metadata.mjs';

const md = (notes) => `# App\n\n## description\nHello\n\n## review_notes\n${notes}\n\n## whats_new\nFixes\n`;

test('a comment block above the notes never reaches ASC', () => {
  const f = parseMetadata(md('<!-- applied by rocket meta.\n     keep version-specific notes in ASC. -->\nLine one.\nLine two.'));
  assert.equal(f.review_notes, 'Line one.\nLine two.');
  assert.equal(toAscAttrs(f).review.notes, 'Line one.\nLine two.');
});

test('a comment between lines leaves no blank line; paragraph breaks survive', () => {
  assert.equal(stripHtmlComments('A\n<!-- x -->\nB\n\nC'), 'A\nB\n\nC');
});

test('inline comments are cut in place', () => {
  assert.equal(stripHtmlComments('Use the demo <!-- rotate monthly --> account.'), 'Use the demo  account.');
});

test('several comments, including indented and multi-line ones', () => {
  assert.equal(stripHtmlComments('  <!-- a -->\nX\n<!--\nb\n-->\nY <!-- c -->'), 'X\nY');
});

test('an unclosed comment is left as written', () => {
  assert.equal(stripHtmlComments('X <!-- oops'), 'X <!-- oops');
});

test('a section that is only a comment is omitted, not pushed empty', () => {
  const f = parseMetadata(md('<!-- nothing yet -->'));
  assert.equal('review_notes' in f, false);
  assert.equal('notes' in toAscAttrs(f).review, false);
});

test('other fields are untouched', () => {
  const f = parseMetadata('## description\nA <!-- kept --> B\n');
  assert.equal(f.description, 'A <!-- kept --> B');
});

// ── Per-platform overrides (Blip: one universal app, Mac vs iOS copy) ───────

const universal = `## name
Blip
## description
Mac copy, with the Blip Helper.
## description_ios
iOS copy.
## review_notes_ios
<!-- set via API -->
iOS reviewer notes.
## subtitle_ios
Not allowed
`;

test('platform keys split only for real fields and known platforms', () => {
  assert.deepEqual(splitPlatformKey('review_notes_ios'), { base: 'review_notes', platform: 'IOS' });
  assert.deepEqual(splitPlatformKey('description_macos'), { base: 'description', platform: 'MAC_OS' });
  assert.equal(splitPlatformKey('description_android'), null);
  assert.equal(splitPlatformKey('review_notes'), null);
  assert.equal(splitPlatformKey('whatever_ios'), null);
});

test('the iOS version gets the iOS description and notes, comments stripped', () => {
  const a = toAscAttrs(parseMetadata(universal), { platform: 'IOS' });
  assert.equal(a.version.description, 'iOS copy.');
  assert.equal(a.review.notes, 'iOS reviewer notes.');
  assert.deepEqual(a.overrides.sort(), ['description_ios', 'review_notes_ios']);
});

test('the Mac version keeps the base copy and gets no iOS notes', () => {
  const a = toAscAttrs(parseMetadata(universal), { platform: 'MAC_OS' });
  assert.equal(a.version.description, 'Mac copy, with the Blip Helper.');
  assert.equal('notes' in a.review, false);
  assert.deepEqual(a.overrides, []);
});

test('without a platform, overrides are ignored', () => {
  const a = toAscAttrs(parseMetadata(universal));
  assert.equal(a.version.description, 'Mac copy, with the Blip Helper.');
  assert.equal('notes' in a.review, false);
});

test('app-level fields cannot vary by platform', () => {
  const a = toAscAttrs(parseMetadata(universal), { platform: 'IOS' });
  assert.equal(a.appInfo.subtitle, undefined);
  assert.ok(a.warnings.some((w) => /subtitle_ios ignored/.test(w)));
});

test('an override is length-checked under its own name', () => {
  const a = toAscAttrs(parseMetadata(`## promotional_text\nshort\n## promotional_text_ios\n${'x'.repeat(200)}\n`), { platform: 'IOS' });
  assert.equal(a.version.promotionalText.length, 170);
  assert.ok(a.warnings.some((w) => w.startsWith('promotional_text_ios is 200 chars')));
});

test('translated files never push review overrides', () => {
  const a = toAscAttrs(parseMetadata(universal), { platform: 'IOS', locale: 'de-DE' });
  assert.equal('notes' in a.review, false);
  assert.equal(a.version.description, 'iOS copy.');
  assert.deepEqual(a.overrides, ['description_ios']);
});

test('the review phone and email come from the environment, then the private config', () => {
  const cfg = { reviewContact: { phone: '+10000000001', email: 'cfg@example.com' } };
  const env = { ROCKET_REVIEW_PHONE: '+10000000002' };
  const f = withPrivateReviewContact({ review_first_name: 'A' }, cfg, env);
  assert.deepEqual(toAscAttrs(f).review, { contactFirstName: 'A', contactPhone: '+10000000002', contactEmail: 'cfg@example.com' });
});

test('a review contact written in the file wins over the private one', () => {
  const f = withPrivateReviewContact({ review_phone: '+10000000003' }, { reviewContact: { phone: '+10000000001' } }, {});
  assert.equal(f.review_phone, '+10000000003');
});

test('with no review contact anywhere the fields are not sent, so ASC keeps its own', () => {
  assert.deepEqual(withPrivateReviewContact({ name: 'X' }, null, {}), { name: 'X' });
});

test('the template asks for no phone or email, and its note never reaches ASC', () => {
  const f = parseMetadata(TEMPLATE);
  assert.equal('review_phone' in f || 'review_email' in f, false);
  assert.equal(/<!--/.test(f.review_notes), false);
});
