// Levi — the Xcode String Catalog (.xcstrings) surface.
//
// An .xcstrings file is JSON, but not everyone's JSON: Xcode writes ` : `
// separators and ICU-collated keys; older hand tools in the wild wrote plain
// `: ` and code-unit order. Levi therefore never re-sorts or re-styles a
// catalog. It parses order-preserving (objects become Maps), detects the
// file's separator style, and reserializes byte-identically — the only diffs
// a translation pass produces are the translations themselves. New keys
// (locale codes, `stringUnit`) are sort-inserted among their siblings, where
// every comparator in play agrees.
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join, basename } from 'node:path';

// ── Order-preserving JSON ──────────────────────────────────────────────────
// A tiny recursive-descent parser: objects → Map (insertion order preserved,
// numeric-like keys included — plain JS objects would hoist those), arrays →
// Array, scalars as-is.
export function parseOrdered(text) {
  let i = 0;
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const fail = (msg) => { throw new Error(`xcstrings parse error at offset ${i}: ${msg}`); };
  function value() {
    ws();
    const ch = text[i];
    if (ch === '{') return object();
    if (ch === '[') return array();
    if (ch === '"') return string();
    if (ch === 't') { expect('true'); return true; }
    if (ch === 'f') { expect('false'); return false; }
    if (ch === 'n') { expect('null'); return null; }
    return number();
  }
  function expect(word) {
    if (text.slice(i, i + word.length) !== word) fail(`expected ${word}`);
    i += word.length;
  }
  function object() {
    i++; // {
    const m = new Map();
    ws();
    if (text[i] === '}') { i++; return m; }
    for (;;) {
      ws();
      const k = string();
      ws();
      if (text[i] !== ':') fail('expected :');
      i++;
      m.set(k, value());
      ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '}') { i++; return m; }
      fail('expected , or }');
    }
  }
  function array() {
    i++; // [
    const a = [];
    ws();
    if (text[i] === ']') { i++; return a; }
    for (;;) {
      a.push(value());
      ws();
      if (text[i] === ',') { i++; continue; }
      if (text[i] === ']') { i++; return a; }
      fail('expected , or ]');
    }
  }
  function string() {
    if (text[i] !== '"') fail('expected string');
    const start = i;
    i++;
    while (i < text.length) {
      if (text[i] === '\\') i += 2;
      else if (text[i] === '"') { i++; return JSON.parse(text.slice(start, i)); }
      else i++;
    }
    fail('unterminated string');
  }
  function number() {
    const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (!m) fail('expected value');
    i += m[0].length;
    return Number(m[0]);
  }
  const root = value();
  ws();
  if (i !== text.length) fail('trailing content');
  return root;
}

// Xcode style: `"key" : value`, empty object `{\n\n<indent>}`, trailing
// newline. Compact style (older hand-written files): `"key": value`, empty
// object `{}`, and sometimes no final newline — all preserved as found.
export function detectStyle(text) {
  return {
    sep: /"sourceLanguage" : /.test(text) || /" : [{["tfn\d-]/.test(text) ? ' : ' : ': ',
    finalNewline: text.endsWith('\n'),
    // Xcode has written empty dicts both ways over time: `{}` and `{\n\n  }`.
    // Follow whichever the file already uses (compact when it has neither).
    emptyExpanded: /: \{\n\n *\}/.test(text),
  };
}

function stringifyOrdered(value, indent, style) {
  if (value instanceof Map) {
    if (!value.size) return style.emptyExpanded ? `{\n\n${indent}}` : '{}';
    const inner = [...value.entries()].map(([k, v]) =>
      `${indent}  ${JSON.stringify(k)}${style.sep}${stringifyOrdered(v, indent + '  ', style)}`);
    return `{\n${inner.join(',\n')}\n${indent}}`;
  }
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    const inner = value.map((v) => `${indent}  ${stringifyOrdered(v, indent + '  ', style)}`);
    return `[\n${inner.join(',\n')}\n${indent}]`;
  }
  return JSON.stringify(value);
}

export function serializeOrdered(root, style = { sep: ' : ', finalNewline: true }) {
  return stringifyOrdered(root, '', style) + (style.finalNewline === false ? '' : '\n');
}

// Insert a key into a Map in sorted position among existing keys (code-unit
// compare — the regimes only disagree about punctuation/case, and the keys
// Levi ever inserts are locale codes and member names where they agree).
export function osetSorted(map, key, value) {
  if (map.has(key)) { map.set(key, value); return; }
  const entries = [...map.entries()];
  let at = entries.length;
  for (let idx = 0; idx < entries.length; idx++) {
    if (String(entries[idx][0]) > String(key)) { at = idx; break; }
  }
  entries.splice(at, 0, [key, value]);
  map.clear();
  for (const [k, v] of entries) map.set(k, v);
}

// ── Catalog load/save ──────────────────────────────────────────────────────
export async function parseCatalog(path) {
  const text = await readFile(path, 'utf8');
  const style = detectStyle(text);
  const root = parseOrdered(text);
  return { path, root, style, roundTrips: serializeOrdered(root, style) === text };
}

export async function writeCatalog(catalog) {
  await writeFile(catalog.path, serializeOrdered(catalog.root, catalog.style));
}

// ── Discovery ──────────────────────────────────────────────────────────────
const SKIP_DIRS = new Set(['build', 'DerivedData', 'node_modules', 'Pods', '.build', '.git', 'worktrees', 'vendor', 'Carthage', 'target', 'dist']);

// Every .xcstrings under an app dir, skipping build products and worktrees.
export async function findCatalogs(dir, { extra = [] } = {}) {
  const found = [];
  async function walk(d, depth) {
    if (depth > 6) return;
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.name.endsWith('.xcstrings')) found.push(p);
    }
  }
  await walk(dir, 0);
  for (const p of extra) { const abs = join(dir, p); if (!found.includes(abs)) found.push(abs); }
  return found.sort();
}

// ── Units ──────────────────────────────────────────────────────────────────
// A "unit" is one translatable leaf: a plain string, or one branch of a
// variation tree (plural/device). Variations mirror the source's branch set —
// per-language CLDR plural-category expansion is deliberately out of scope
// (Apple's runtime falls back to `other` for absent categories).
//
//   { key, path, source, comment, plural }   path = [] | ['plural','one'] | …

const g = (m, k) => (m instanceof Map ? m.get(k) : m?.[k]);

function leafUnits(node, path = []) {
  if (!node) return [];
  const su = g(node, 'stringUnit');
  if (su) return [{ path, value: g(su, 'value') ?? '', state: g(su, 'state') }];
  const variations = g(node, 'variations');
  if (variations) {
    const out = [];
    for (const [axis, branches] of variations.entries()) {
      for (const [branch, sub] of branches.entries()) {
        out.push(...leafUnits(sub, [...path, axis, branch]));
      }
    }
    return out;
  }
  return [];
}

function nodeAtPath(localeNode, path) {
  let cur = localeNode;
  for (let i = 0; i < path.length; i += 2) {
    cur = g(g(g(cur, 'variations'), path[i]), path[i + 1]);
    if (!cur) return null;
  }
  return cur;
}

// All translatable units of a catalog, from the source language's viewpoint.
// A key with no explicit source localization IS its own source string (the
// normal case for extracted catalogs).
export function unitsOf(root) {
  const src = g(root, 'sourceLanguage') || 'en';
  const units = [];
  const skipped = { doNotTranslate: 0, stale: 0 };
  const strings = g(root, 'strings') || new Map();
  for (const [key, entry] of strings.entries()) {
    if (g(entry, 'shouldTranslate') === false) { skipped.doNotTranslate++; continue; }
    if (g(entry, 'extractionState') === 'stale') { skipped.stale++; continue; }
    const srcNode = g(g(entry, 'localizations'), src);
    const leaves = srcNode ? leafUnits(srcNode) : [];
    if (!leaves.length) leaves.push({ path: [], value: key, state: 'translated' });
    for (const leaf of leaves) {
      units.push({
        key,
        path: leaf.path,
        source: leaf.value !== '' ? leaf.value : key,
        comment: g(entry, 'comment') || null,
        plural: leaf.path[0] === 'plural' ? leaf.path[1] : null,
      });
    }
  }
  return { sourceLanguage: src, units, skipped };
}

// The target-locale status of one unit: 'translated' | 'needs_review' | 'new' | 'missing'.
export function unitStatus(root, unit, xcodeLocale) {
  const locNode = g(g(g(g(root, 'strings'), unit.key), 'localizations'), xcodeLocale);
  if (!locNode) return 'missing';
  const node = unit.path.length ? nodeAtPath(locNode, unit.path) : locNode;
  const su = g(node, 'stringUnit');
  const value = g(su, 'value');
  if (!su || value == null || value === '') return 'missing';
  const state = g(su, 'state');
  if (state === 'needs_review') return 'needs_review';
  if (state === 'new') return 'new';
  return 'translated';
}

export function unitValue(root, unit, xcodeLocale) {
  const locNode = g(g(g(g(root, 'strings'), unit.key), 'localizations'), xcodeLocale);
  if (!locNode) return null;
  const node = unit.path.length ? nodeAtPath(locNode, unit.path) : locNode;
  return g(g(node, 'stringUnit'), 'value') ?? null;
}

// Write one translated unit into the catalog (sorted-inserting new keys).
export function applyTranslation(catalog, unit, xcodeLocale, text, { state = 'translated' } = {}) {
  const root = catalog.root;
  const strings = g(root, 'strings');
  const entry = g(strings, unit.key);
  if (!entry) throw new Error(`key not in catalog: ${unit.key}`);
  let locs = g(entry, 'localizations');
  if (!locs) { locs = new Map(); osetSorted(entry, 'localizations', locs); }
  let node = g(locs, xcodeLocale);
  if (!node) { node = new Map(); osetSorted(locs, xcodeLocale, node); }
  for (let i = 0; i < unit.path.length; i += 2) {
    let variations = g(node, 'variations');
    if (!variations) { variations = new Map(); osetSorted(node, 'variations', variations); }
    let axis = g(variations, unit.path[i]);
    if (!axis) { axis = new Map(); osetSorted(variations, unit.path[i], axis); }
    let branch = g(axis, unit.path[i + 1]);
    if (!branch) { branch = new Map(); osetSorted(axis, unit.path[i + 1], branch); }
    node = branch;
  }
  const su = new Map([['state', state], ['value', text]]);
  osetSorted(node, 'stringUnit', su);
}

// Locales present anywhere in the catalog (xcode codes), source included.
export function catalogLocales(root) {
  const set = new Set([g(root, 'sourceLanguage') || 'en']);
  const strings = g(root, 'strings') || new Map();
  for (const entry of strings.values()) {
    const locs = g(entry, 'localizations');
    if (locs) for (const l of locs.keys()) set.add(l);
  }
  return [...set].sort();
}

// Per-locale coverage counts for a catalog: { translated, needsReview, missing, total }.
export function coverage(root, xcodeLocales) {
  const { units } = unitsOf(root);
  const out = {};
  for (const l of xcodeLocales) {
    const c = { translated: 0, needsReview: 0, missing: 0, total: units.length };
    for (const u of units) {
      const s = unitStatus(root, u, l);
      if (s === 'translated') c.translated++;
      else if (s === 'needs_review') c.needsReview++;
      else c.missing++;
    }
    out[l] = c;
  }
  return out;
}

export const catalogName = (path) => basename(path, '.xcstrings');
