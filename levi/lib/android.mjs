// Levi — the Android resource surface: res/values-*/strings.xml.
//
// Conventions matched to how the suite's Android projects are actually laid
// out: 4-space indent, locale files carry ONLY translated entries (an app
// name stays untranslated by omission), comments live in the base file only,
// escape sequences (\n, \') and positional specifiers (%1$s) are preserved
// verbatim. Values are treated as raw resource text — Levi never unescapes
// and re-escapes, so what the model preserves is exactly what aapt compiles.
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { androidQualifier } from './locales.mjs';

const RES_CANDIDATES = ['android/app/src/main/res', 'app/src/main/res', 'android/res'];

export function resDirFor(appDir, appCfg = {}) {
  if (appCfg.android?.resDir) {
    const p = join(appDir, appCfg.android.resDir);
    return existsSync(join(p, 'values', 'strings.xml')) ? p : null;
  }
  for (const cand of RES_CANDIDATES) {
    const p = join(appDir, cand);
    if (existsSync(join(p, 'values', 'strings.xml'))) return p;
  }
  return null;
}

// Parse a strings.xml into ordered entries. Values are raw inner text.
//   { strings: [{ name, value, translatable }], plurals: [{ name }] }
export function parseStringsXml(text) {
  const strings = [];
  const re = /<string\s+name="([^"]+)"([^>]*)>([\s\S]*?)<\/string>/g;
  let m;
  while ((m = re.exec(text))) {
    strings.push({
      name: m[1],
      value: m[3],
      translatable: !/translatable\s*=\s*"false"/.test(m[2]),
    });
  }
  const plurals = [...text.matchAll(/<plurals\s+name="([^"]+)"/g)].map((p) => ({ name: p[1] }));
  return { strings, plurals };
}

export async function loadAndroid(resDir) {
  const basePath = join(resDir, 'values', 'strings.xml');
  const base = parseStringsXml(await readFile(basePath, 'utf8'));
  return { resDir, basePath, base };
}

export function targetPath(resDir, ascLocale) {
  return join(resDir, androidQualifier(ascLocale), 'strings.xml');
}

export async function loadTarget(resDir, ascLocale) {
  const p = targetPath(resDir, ascLocale);
  if (!existsSync(p)) return { path: p, entries: new Map() };
  const parsed = parseStringsXml(await readFile(p, 'utf8'));
  return { path: p, entries: new Map(parsed.strings.map((s) => [s.name, s.value])) };
}

// Gaps: translatable base entries with no translation in the target file.
export function androidGaps(base, targetEntries) {
  return base.strings.filter((s) => s.translatable && !targetEntries.has(s.name));
}

// Serialize a locale file: base order, translated entries only, no comments —
// exactly the shape the existing locale files use.
export function renderStringsXml(base, targetEntries) {
  const lines = ['<?xml version="1.0" encoding="utf-8"?>', '<resources>'];
  for (const s of base.strings) {
    if (!s.translatable) continue;
    const v = targetEntries.get(s.name);
    if (v == null) continue;
    lines.push(`    <string name="${s.name}">${v}</string>`);
  }
  lines.push('</resources>', '');
  return lines.join('\n');
}

export async function writeTarget(resDir, ascLocale, base, targetEntries) {
  const p = targetPath(resDir, ascLocale);
  const dir = join(resDir, androidQualifier(ascLocale));
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  await writeFile(p, renderStringsXml(base, targetEntries));
  return p;
}

// Per-locale coverage: { translated, missing, total } over translatable strings.
export async function androidCoverage(resDir, base, ascLocales) {
  const total = base.strings.filter((s) => s.translatable).length;
  const out = {};
  for (const l of ascLocales) {
    const t = await loadTarget(resDir, l);
    const missing = androidGaps(base, t.entries).length;
    out[l] = { translated: total - missing, missing, total };
  }
  return out;
}

export async function listResLocales(resDir) {
  const out = [];
  for (const e of await readdir(resDir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name.startsWith('values-') && existsSync(join(resDir, e.name, 'strings.xml'))) {
      out.push(e.name);
    }
  }
  return out.sort();
}
