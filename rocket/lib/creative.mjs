// OS 27 App Store Creative Assets — spec constants, per-app status, API probe.
// The renderer lives in _shared/creative-assets/ (render.mjs + template.html);
// this module is what `rocket assets` uses to validate and report.

import { open, readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

// Canvas + ART SAFE AREA rects, measured from Apple's official Photoshop
// templates (creative_assets-*-static.psd, developer.apple.com, 2026-08-31).
// The universal safe area is deliberately high of vertical center.
export const CREATIVE_SPECS = {
  universal: { w: 5244, h: 2950, safe: { x: 1921, y: 660, w: 1402, h: 962 } },
  header:    { w: 3840, h: 1646, safe: { x: 1097, y: 493, w: 1646, h: 660 } },
  search:    { w: 3840, h: 2560, safe: { x: 836,  y: 765, w: 2168, h: 1030 } },
};

// Apps with no App Store product page (retired / direct-download) or shelved
// from the Creative Assets wave are skipped by `rocket assets --all`. The list
// is per-user data, not tool logic — it lives in ~/.rocket/config.json:
//   "creative": { "skip": ["SomeApp", "AnotherApp"] }
export const creativeSkip = (cfg) => new Set(cfg?.creative?.skip ?? []);

async function pngDims(path) {
  let fh;
  try {
    fh = await open(path, 'r');
    const buf = Buffer.alloc(24);
    await fh.read(buf, 0, 24, 0);
    if (buf.readUInt32BE(12) !== 0x49484452) return null; // 'IHDR'
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  } catch { return null; } finally { await fh?.close(); }
}

// Per-app asset status: for each kind — missing | ok | wrong-size.
export async function creativeStatus(app, locale) {
  const root = join(app.dir, 'appstore-creative');
  const dir = !locale || locale === 'en-US' ? root : join(root, locale);
  const kinds = {};
  for (const [kind, spec] of Object.entries(CREATIVE_SPECS)) {
    const p = join(dir, `${kind}.png`);
    if (!existsSync(p)) { kinds[kind] = { state: 'missing' }; continue; }
    const d = await pngDims(p);
    kinds[kind] = d && d.w === spec.w && d.h === spec.h
      ? { state: 'ok', ...d }
      : { state: 'wrong-size', ...(d || {}), want: { w: spec.w, h: spec.h } };
  }
  // localized variants: appstore-creative/<locale>/ subdirs with a full set
  let locales = 0;
  try {
    for (const e of await readdir(root)) {
      if (/^[a-z]{2,3}(-[A-Za-z]+)?$/.test(e) && e !== 'en-US'
        && Object.keys(CREATIVE_SPECS).every((k) => existsSync(join(root, e, `${k}.png`)))) locales++;
    }
  } catch { /* no asset dir yet */ }
  return { dir, kinds, locales, conf: existsSync(join(root, 'creative.json')) };
}

// ---- ASC API probe --------------------------------------------------------
// Apple announced Asset Library upload/submit via the App Store Connect API
// (WWDC26 session 205) but the published OpenAPI spec 4.4.1 (2026-07-15) has
// no such endpoints yet. This probe downloads the current spec and scans for
// them, so we know the day they ship. When it hits: implement upload here
// (reserve → PUT → commit, like asc-screenshots.mjs) and unstub
// `rocket assets --upload`.
const SPEC_URL = 'https://developer.apple.com/sample-code/app-store-connect/app-store-connect-openapi-specification.zip';

function unzipFirstJson(buf) {
  // find End Of Central Directory, walk the central directory, inflate the
  // first .json entry (the spec zip holds exactly one file)
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 65558; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip (no EOCD)');
  let off = buf.readUInt32LE(eocd + 16);
  const count = buf.readUInt16LE(eocd + 10);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('bad central directory');
    const method = buf.readUInt16LE(off + 10);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    if (name.endsWith('.json')) {
      const lnl = buf.readUInt16LE(localOff + 26), lel = buf.readUInt16LE(localOff + 28);
      const start = localOff + 30 + lnl + lel;
      const compSize = buf.readUInt32LE(off + 20);
      const data = buf.subarray(start, start + compSize);
      return method === 8 ? inflateRawSync(data) : data;
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error('no .json entry in spec zip');
}

export async function probeAssetLibrary() {
  const res = await fetch(SPEC_URL);
  if (!res.ok) throw new Error(`spec download failed: HTTP ${res.status}`);
  const spec = JSON.parse(unzipFirstJson(Buffer.from(await res.arrayBuffer())).toString('utf8'));
  const version = spec.info?.version || '?';
  const needles = /creativeasset|assetlibrary|productpageheader|searchresultasset/i;
  const hits = Object.keys(spec.paths || {}).filter((p) => needles.test(p));
  return { version, hits, pathCount: Object.keys(spec.paths || {}).length };
}


// ---- ASC Asset Library upload (API 4.5.1+) --------------------------------
// reserve (POST appAssetLibraryImages) → PUT parts → PATCH uploaded → placement
// (POST appAssetLibraryPlacements) on the version localization. Placements are
// capped at 1 per type per group per localization (appAssetLibraryRefData).
export const PLACEMENT_TYPES = {
  header: 'PRODUCT_PAGE_HEADER_ASSET',
  search: 'APP_STORE_SEARCH_RESULTS_ASSET',
};
const PLACEMENT_GROUP = 'DEFAULT_PROFILE';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Upload one PNG to the app's library; returns the image id. Idempotent per
// content: appstore-creative/.uploaded.json maps md5 → image id.
async function uploadImage(api, libraryId, path, referenceName, ledger, { dryRun, log }) {
  const buf = await readFile(path);
  const md5 = createHash('md5').update(buf).digest('hex');
  if (ledger[md5]) { log(`    = ${referenceName} already in library (${ledger[md5]})`); return ledger[md5]; }
  if (dryRun) { log(`    [dry-run] upload ${referenceName} (${buf.length}B)`); return null; }
  // Reference names are unique across the library and live on after a replacement, so new art needs its own.
  const uniqueName = `${referenceName} ${md5.slice(0, 6)}`;
  const res = (await api.post('/v1/appAssetLibraryImages', {
    data: {
      type: 'appAssetLibraryImages',
      attributes: { category: 'CREATIVE_ASSETS', fileName: path.split('/').slice(-2).join('-'), fileSize: buf.length, referenceName: uniqueName },
      relationships: { assetLibrary: { data: { type: 'appAssetLibraries', id: libraryId } } },
    },
  })).data;
  for (const op of res.attributes.uploadOperations || []) {
    const headers = Object.fromEntries((op.requestHeaders || []).map((h) => [h.name, h.value]));
    const r = await fetch(op.url, { method: op.method, headers, body: buf.subarray(op.offset, op.offset + op.length) });
    if (!r.ok) throw new Error(`upload PUT ${referenceName} → ${r.status}`);
  }
  await api.patch(`/v1/appAssetLibraryImages/${res.id}`, {
    data: { type: 'appAssetLibraryImages', id: res.id, attributes: { uploaded: true } },
  });
  // wait for processing so the placement doesn't race it
  for (let i = 0; i < 40; i++) {
    const st = (await api.get(`/v1/appAssetLibraryImages/${res.id}`)).data.attributes.state;
    if (st === 'FAILED') throw new Error(`${referenceName}: ASC failed to process the image`);
    if (!['AWAITING_UPLOAD', 'UPLOAD_COMPLETE'].includes(st)) break;
    await sleep(1500);
  }
  ledger[md5] = res.id;
  return res.id;
}

// Upload header + search for each locale dir that has a matching version
// localization, and place them. `locMap` = { locale: appStoreVersionLocalizationId }.
export async function uploadCreative(api, app, appId, locMap, { locales, kinds = ['header', 'search'], dryRun, log = () => {} } = {}) {
  const root = join(app.dir, 'appstore-creative');
  const ledgerPath = join(root, '.uploaded.json');
  let ledger = {};
  try { ledger = JSON.parse(await readFile(ledgerPath, 'utf8')); } catch { /* first run */ }
  const lib = (await api.get(`/v1/apps/${appId}/assetLibrary`)).data;
  const results = [];
  for (const locale of locales) {
    const locId = locMap[locale];
    const dir = locale === 'en-US' ? root : join(root, locale);
    if (!locId) { results.push({ locale, skipped: 'no version localization' }); continue; }
    for (const kind of kinds) {
      const file = join(dir, `${kind}.png`);
      if (!existsSync(file)) { results.push({ locale, kind, skipped: 'no file' }); continue; }
      const imageId = await uploadImage(api, lib.id, file, `${app.name} ${kind} ${locale}`, ledger, { dryRun, log });
      if (!imageId) continue;
      try {
        const pl = await api.post('/v1/appAssetLibraryPlacements', {
          data: {
            type: 'appAssetLibraryPlacements',
            attributes: { placementType: PLACEMENT_TYPES[kind], placementGroup: PLACEMENT_GROUP },
            relationships: {
              image: { data: { type: 'appAssetLibraryImages', id: imageId } },
              appStoreVersionLocalization: { data: { type: 'appStoreVersionLocalizations', id: locId } },
            },
          },
        });
        results.push({ locale, kind, imageId, placementId: pl.data.id });
        log(`    ✓ ${locale} ${kind} placed`);
      } catch (e) {
        results.push({ locale, kind, imageId, error: e.message });
        log(`    ✗ ${locale} ${kind}: ${e.message}`);
      }
    }
  }
  if (!dryRun) await writeFile(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
  return results;
}
