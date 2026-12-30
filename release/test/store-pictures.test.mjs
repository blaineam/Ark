import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { approved, check, hash } from '../store-pictures.mjs';

const PNG = Buffer.from('89504e470d0a1a0a00', 'hex');
const folder = (names) => {
  const d = mkdtempSync(join(tmpdir(), 'pics-'));
  for (const [n, b] of Object.entries(names)) { mkdirSync(dirname(join(d, n)), { recursive: true }); writeFileSync(join(d, n), b); }
  return d;
};

test('only the exact approved pictures go up', () => {
  const d = folder({ 'apple/en-US/iphone-6.9/01.png': PNG });
  assert.equal(approved(d), false);
  writeFileSync(join(d, 'pictures.json'), JSON.stringify({ approved: '' }));
  assert.equal(approved(d), false);
  writeFileSync(join(d, 'pictures.json'), JSON.stringify({ approved: hash(d) }));
  assert.equal(approved(d), true);
  writeFileSync(join(d, 'apple/en-US/iphone-6.9/02.png'), PNG);
  assert.equal(approved(d), false);
});

test('a picture no store reads, or one that is no PNG, is named', () => {
  assert.deepEqual(check(folder({ 'apple/en-US/iphone-6.9/01.png': PNG, 'play/pt-BR/feature-graphic.png': PNG })), []);
  assert.equal(check(folder({ 'apple/en-US/iphone/1.png': PNG })).length, 1);
  assert.equal(check(folder({ 'site/01.png': Buffer.from('GIF89a') })).length, 1);
});
