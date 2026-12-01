#!/usr/bin/env node
// Levi — store-metadata unit tests (platform overrides). No network.
import assert from 'node:assert/strict';
import * as store from './lib/store.mjs';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.message}`); }
}

const src = store.parseMetadata(`## name
Blip Stats
## description
Mac copy.
## description_ios
iOS copy.
## review_notes_ios
Reviewer text, not translated.
## subtitle_ios
Not a thing.
## support_url
https://example.com
`);

test('description_ios is translatable; review notes and app-level overrides are not', () => {
  assert.deepEqual(store.translatableKeys(src), ['name', 'description', 'description_ios']);
  assert.equal('review_notes_ios' in src, false);
  assert.equal('subtitle_ios' in src, false);
});

test('an override follows its base field', () => {
  assert.equal(store.baseField('description_ios'), 'description');
  assert.equal(store.fieldMax('description_ios'), 4000);
  assert.equal(store.fieldMax('keywords_macos'), 100);
  assert.equal(store.platformOverride('description_android'), null);
});

test('a locale file missing the override reports it missing', () => {
  const de = `<!-- source-hashes: name=${store.sourceHash('Blip Stats')} description=${store.sourceHash('Mac copy.')} -->\n## name\nBlip Stats\n## description\nMac-Text.\n`;
  assert.deepEqual(store.localeDrift(src, de), { missing: ['description_ios'], stale: [], translated: ['name', 'description'] });
});

test('an override goes stale on its own hash', () => {
  const de = `<!-- source-hashes: name=${store.sourceHash('Blip Stats')} description=${store.sourceHash('Mac copy.')} description_ios=${store.sourceHash('old iOS copy')} -->\n## name\nBlip Stats\n## description\nMac-Text.\n## description_ios\nAlter iOS-Text.\n`;
  assert.deepEqual(store.localeDrift(src, de).stale, ['description_ios']);
});

test('rendered locale files keep the override, after base copy and before URLs', () => {
  const md = store.renderLocaleFile({ app: 'Blip', locale: 'de-DE', fields: { name: 'Blip Stats', description: 'Mac-Text.', description_ios: 'iOS-Text.', support_url: 'https://example.com' }, hashes: {} });
  const order = [...md.matchAll(/^## (\S+)/gm)].map((m) => m[1]);
  assert.deepEqual(order, ['name', 'description', 'description_ios', 'support_url']);
  assert.equal(store.parseMetadata(md).description_ios, 'iOS-Text.');
});

test('the prompt names the listing and uses the base field rules', () => {
  const { prompt } = store.buildStorePrompt({ app: 'Blip', locale: 'de-DE', field: 'description_ios', source: 'iOS copy.', glossary: { neverTranslate: ['Blip'], prefer: {} } });
  assert.match(prompt, /Field: description \(the iPhone and iPad listing\)/);
  assert.match(prompt, /HARD LIMIT: 4000 characters/);
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
