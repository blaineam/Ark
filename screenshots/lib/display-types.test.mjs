// node --test screenshots/lib/display-types.test.mjs   (no deps — node:test + node:assert)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DISPLAY_SIZES, typesForSize, resolveDisplayType, detectDisplayType, parseImageSize, readImageSize,
  platformFor, acceptedSizes, DisplayTypeError,
} from './display-types.mjs';

// Commonly rendered sizes + Apple's neighbours for each slot.
const TABLE = [
  [1320, 2868, 'APP_IPHONE_67'], [1290, 2796, 'APP_IPHONE_67'],
  [1284, 2778, 'APP_IPHONE_65'], [1242, 2688, 'APP_IPHONE_65'],
  [1242, 2208, 'APP_IPHONE_55'],
  [2064, 2752, 'APP_IPAD_PRO_3GEN_129'], [2048, 2732, 'APP_IPAD_PRO_3GEN_129'],
  [1668, 2388, 'APP_IPAD_PRO_3GEN_11'],
  [2880, 1800, 'APP_DESKTOP'], [2560, 1600, 'APP_DESKTOP'],
  [3840, 2160, 'APP_APPLE_TV'],
  [410, 502, 'APP_WATCH_ULTRA'], [416, 496, 'APP_WATCH_SERIES_10'], [396, 484, 'APP_WATCH_SERIES_7'],
];

test('mapping table: first candidate per size', () => {
  for (const [w, h, type] of TABLE) assert.equal(typesForSize(w, h)[0], type, `${w}×${h}`);
});

test('iPhone/iPad accept landscape; Mac/TV/Watch do not', () => {
  assert.equal(typesForSize(2868, 1320)[0], 'APP_IPHONE_67');
  assert.equal(typesForSize(2732, 2048)[0], 'APP_IPAD_PRO_3GEN_129');
  assert.deepEqual(typesForSize(1800, 2880), []);
  assert.deepEqual(typesForSize(502, 410), []);
});

test('iMessage slots share sizes and are chosen by label family', () => {
  assert.ok(typesForSize(1320, 2868).includes('IMESSAGE_APP_IPHONE_67'));
  assert.equal(resolveDisplayType('IMESSAGE_APP_IPHONE_65', 1320, 2868).type, 'IMESSAGE_APP_IPHONE_67');
  assert.equal(resolveDisplayType('APP_IPHONE_65', 1320, 2868).type, 'APP_IPHONE_67');
  assert.equal(resolveDisplayType('IMESSAGE_APP_IPAD_PRO_3GEN_129', 2048, 2732).action, 'keep');
});

test('keep the configured label when the size allows it (shared sizes too)', () => {
  assert.deepEqual(resolveDisplayType('APP_IPHONE_65', 1284, 2778), { type: 'APP_IPHONE_65', action: 'keep', candidates: ['APP_IPHONE_65', 'IMESSAGE_APP_IPHONE_65'] });
  assert.equal(resolveDisplayType('APP_IPAD_PRO_129', 2048, 2732).action, 'keep');   // 2nd-gen label kept
  assert.equal(resolveDisplayType('APP_APPLE_VISION_PRO', 3840, 2160).action, 'keep');
});

test('the native-canvas trap: 6.9-inch frame under a 6.5-inch label → override', () => {
  const r = resolveDisplayType('APP_IPHONE_65', 1320, 2868);
  assert.equal(r.type, 'APP_IPHONE_67');
  assert.equal(r.action, 'override');
});

test('unknown size resolves to nothing', () => {
  assert.deepEqual(resolveDisplayType('APP_IPHONE_65', 1300, 2800), { type: null, action: 'none', candidates: [] });
});

test('platform follows the final display type', () => {
  assert.equal(platformFor('APP_IPHONE_67'), 'IOS');
  assert.equal(platformFor('APP_WATCH_SERIES_10'), 'IOS');
  assert.equal(platformFor('APP_DESKTOP'), 'MAC_OS');
  assert.equal(platformFor('APP_APPLE_TV'), 'TV_OS');
  assert.match(acceptedSizes('APP_IPHONE_65'), /1284×2778 \/ 1242×2688/);
});

test('every table entry is a positive integer pair', () => {
  for (const [type, sizes] of Object.entries(DISPLAY_SIZES)) {
    for (const [w, h] of sizes) assert.ok(Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0, type);
  }
});

// Minimal headers — parsing never needs pixel data.
function pngHeader(w, h) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20);
  return b;
}
function jpegHeader(w, h) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof0 = Buffer.alloc(2 + 17);
  sof0[0] = 0xff; sof0[1] = 0xc0; sof0.writeUInt16BE(17, 2); sof0[4] = 8;
  sof0.writeUInt16BE(h, 5); sof0.writeUInt16BE(w, 7); sof0[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.from([0xff, 0xd9])]);
}

test('PNG IHDR and JPEG SOF parsing', () => {
  assert.deepEqual(parseImageSize(pngHeader(1320, 2868)), { format: 'png', width: 1320, height: 2868 });
  assert.deepEqual(parseImageSize(jpegHeader(1284, 2778)), { format: 'jpeg', width: 1284, height: 2778 });
  assert.equal(parseImageSize(Buffer.from('not an image')), null);
});

test('detectDisplayType over files: override, keep, mixed, unknown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dtypes-'));
  const a = join(dir, 'a.png'); const b = join(dir, 'b.png'); const c = join(dir, 'c.png'); const d = join(dir, 'd.png');
  await writeFile(a, pngHeader(1320, 2868));
  await writeFile(b, pngHeader(1290, 2796));
  await writeFile(c, pngHeader(1284, 2778));
  await writeFile(d, pngHeader(1300, 2800));
  assert.deepEqual(await readImageSize(a), { format: 'png', width: 1320, height: 2868 });

  const over = await detectDisplayType('APP_IPHONE_65', [a, b]);        // both 6.9″ sizes → one type
  assert.equal(over.type, 'APP_IPHONE_67'); assert.equal(over.action, 'override');
  assert.deepEqual(over.sizes, ['1320×2868', '1290×2796']);

  const keep = await detectDisplayType('APP_IPHONE_65', [c]);
  assert.equal(keep.type, 'APP_IPHONE_65'); assert.equal(keep.action, 'keep');

  await assert.rejects(detectDisplayType('APP_IPHONE_65', [a, c]), DisplayTypeError);   // 6.9″ + 6.5″ in one set
  await assert.rejects(detectDisplayType('APP_IPHONE_65', [d]), (e) => e instanceof DisplayTypeError && /1300×2800/.test(e.message) && /1284×2778/.test(e.message));
});
