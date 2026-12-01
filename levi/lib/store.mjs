// Levi — the store-metadata surface: appstore-metadata.md + its 8 siblings.
//
// This is a faithful port of Rocket's `loc` machinery — same files, same
// `## field` sections, same source-hash provenance header — so Rocket's
// `meta --locale all` push and `loc status` drift check keep working on files
// Levi writes, and vice versa. Rocket delegates `loc translate` here; the
// store push itself stays Rocket's job (Levi writes files, never talks to a
// store API).
//
// The maintenance problem the hashes solve: en-US changes every release, and
// the eight translations quietly rot behind it. Every translated file records
// the SHA-256 of the en-US source each field was made from, so status can say
// "zh-Hans is 2 fields stale" instead of "zh-Hans exists".
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { localeName, localeEndonym, EXPANSION } from './locales.mjs';

// field → max chars (the ASC caps; what `levi` needs of Rocket's FIELDS map).
export const FIELD_MAX = {
  name: 30, subtitle: 30, description: 4000, keywords: 100,
  promotional_text: 170, whats_new: 4000,
  marketing_url: 255, support_url: 255, privacy_policy_url: 255,
};

// Fields worth translating. URLs and the review-contact block are not copy.
export const TRANSLATABLE = ['name', 'subtitle', 'description', 'keywords', 'promotional_text', 'whats_new'];

// Fields copied verbatim from en-US into every locale (same URL everywhere).
export const COPIED = ['marketing_url', 'support_url', 'privacy_policy_url'];

// Per-platform overrides of listing copy (Rocket's `description_ios` etc.):
// a universal app whose Mac copy describes a Mac-only feature gives iOS its
// own description. They translate like their base field and carry their own
// source hash, so drift is tracked per platform. Name and subtitle are
// app-level in ASC, the same on every platform, so they have no overrides.
export const PLATFORM_SUFFIXES = { ios: 'iPhone and iPad', macos: 'Mac', tvos: 'Apple TV', visionos: 'Apple Vision Pro' };
const PER_PLATFORM = new Set(['description', 'keywords', 'promotional_text', 'whats_new']);

// `description_ios` → { base: 'description', suffix: 'ios' }; null otherwise.
export function platformOverride(key) {
  const m = key.match(/^(.+)_([a-z]+)$/);
  if (!m || !PER_PLATFORM.has(m[1]) || !PLATFORM_SUFFIXES[m[2]]) return null;
  return { base: m[1], suffix: m[2] };
}

// The field whose rules (length cap, keyword/title handling) a key follows.
export const baseField = (key) => platformOverride(key)?.base ?? key;
export const fieldMax = (key) => FIELD_MAX[baseField(key)];
const isTranslatable = (key) => TRANSLATABLE.includes(key) || !!platformOverride(key);

// Every translatable field en-US actually has, base fields first in their
// canonical order, then its platform overrides.
export function translatableKeys(sourceFields) {
  const base = TRANSLATABLE.filter((k) => sourceFields[k]);
  const overrides = Object.keys(sourceFields).filter((k) => platformOverride(k) && sourceFields[k]).sort();
  return [...base, ...overrides];
}

export const sourceHash = (s) => createHash('sha256').update(s ?? '', 'utf8').digest('hex').slice(0, 12);

// Every `## key` section in the markdown → { key: body }. Keys are lower-cased.
export function sectionsOf(md) {
  const out = {};
  const re = /^##\s+([a-z0-9_]+)\s*$/gim;
  const parts = [];
  let m, last = null;
  while ((m = re.exec(md))) {
    if (last) parts.push({ key: last.key, start: last.end, end: m.index });
    last = { key: m[1].toLowerCase(), end: re.lastIndex };
  }
  if (last) parts.push({ key: last.key, start: last.end, end: md.length });
  for (const p of parts) out[p.key] = md.slice(p.start, p.end).trim();
  return out;
}

export function parseMetadata(md) {
  const out = {};
  for (const [key, body] of Object.entries(sectionsOf(md))) {
    if (isTranslatable(key) || COPIED.includes(key)) out[key] = body;
  }
  return out;
}

// ── File locations (Rocket's two-spot rule, ported) ────────────────────────
// The metadata file lives in the app dir — which for nested projects is not
// the repo root — so check both the registered dir and <appsRoot>/<Name>.
export function metadataPathFor({ dir, name, appsRoot }, locale) {
  const file = !locale || locale === 'en-US' ? 'appstore-metadata.md' : `appstore-metadata.${locale}.md`;
  for (const base of [dir, appsRoot ? join(appsRoot, name) : null].filter(Boolean)) {
    const p = join(base, file);
    if (existsSync(p)) return p;
  }
  return null;
}

export function metadataWritePathFor(app, locale) {
  const src = metadataPathFor(app, 'en-US');
  const base = src ? src.replace(/appstore-metadata\.md$/, '') : join(app.dir, '');
  return `${base}appstore-metadata.${locale}.md`;
}

export async function localesOnDisk(app) {
  const src = metadataPathFor(app, 'en-US');
  if (!src) return [];
  const dir = src.replace(/\/appstore-metadata\.md$/, '');
  const out = [];
  try {
    for (const f of await readdir(dir)) {
      const m = f.match(/^appstore-metadata\.([A-Za-z-]+)\.md$/);
      if (m) out.push(m[1]);
    }
  } catch { /* unreadable */ }
  return out.sort();
}

// ── Provenance + drift ─────────────────────────────────────────────────────
export function renderLocaleFile({ app, locale, fields, hashes, provider }) {
  let md = `# ${app} — App Store metadata (${localeName(locale)})\n\n`;
  md += `<!-- ${locale} · generated by: levi translate ${app} --surface store --locale ${locale}${provider ? ` (${provider})` : ''}\n`;
  md += `     Reviewed by a human before it ships. Re-run after en-US changes; levi status flags drift.\n`;
  md += `     source-hashes: ${Object.entries(hashes).map(([k, v]) => `${k}=${v}`).join(' ')} -->\n`;
  const overrides = Object.keys(fields).filter((k) => platformOverride(k)).sort();
  for (const key of [...TRANSLATABLE, ...overrides, ...COPIED]) {
    if (fields[key] != null && fields[key] !== '') md += `\n## ${key}\n${fields[key]}\n`;
  }
  return md;
}

export function parseSourceHashes(md) {
  const m = md.match(/source-hashes:\s*([^\n>]+)/);
  if (!m) return {};
  const out = {};
  for (const pair of m[1].trim().split(/\s+/)) {
    const [k, v] = pair.split('=');
    if (k && v) out[k] = v;
  }
  return out;
}

// Compare a translated file against the current en-US source.
// Returns { missing: [...], stale: [...], translated: [...] } by field.
export function localeDrift(sourceFields, localeMd) {
  const localeFields = parseMetadata(localeMd);
  const hashes = parseSourceHashes(localeMd);
  const missing = [], stale = [], translated = [];
  for (const key of translatableKeys(sourceFields)) {
    const src = sourceFields[key];
    if (src == null || src === '') continue;
    if (localeFields[key] == null || localeFields[key] === '') { missing.push(key); continue; }
    if (hashes[key] && hashes[key] !== sourceHash(src)) stale.push(key);
    else translated.push(key);
  }
  return { missing, stale, translated };
}

// Scan one app: what en-US says, and how far behind each locale file is.
export async function storeScan(app) {
  const srcPath = metadataPathFor(app, 'en-US');
  if (!srcPath) return null;
  const srcMd = await readFile(srcPath, 'utf8');
  const sourceFields = parseMetadata(srcMd);
  const locales = {};
  for (const l of await localesOnDisk(app)) {
    const md = await readFile(metadataPathFor(app, l), 'utf8');
    locales[l] = localeDrift(sourceFields, md);
  }
  return { srcPath, sourceFields, locales };
}

// ── Translation prompts ────────────────────────────────────────────────────
// One field at a time. Batching all six into one response saves tokens and
// costs accuracy: the model starts summarising the 4000-char description to
// "balance" the reply, and a single malformed delimiter loses every field.
export function buildStorePrompt({ app, locale, field: key, source, glossary, tone, priorTranslation }) {
  // An override follows its base field's rules; the prompt names the listing.
  const override = platformOverride(key);
  const field = baseField(key);
  const fieldLabel = override ? `${field} (the ${PLATFORM_SUFFIXES[override.suffix]} listing)` : field;
  const max = FIELD_MAX[field];
  const expansion = EXPANSION[locale];
  const preferred = Object.entries(glossary.prefer || {})
    .filter(([, m]) => m[locale])
    .map(([en, m]) => `  "${en}" → "${m[locale]}"`)
    .join('\n');

  const instructions = [
    `You are Levi, a professional App Store localizer translating into ${localeEndonym(locale)} (${localeName(locale)}).`,
    'You translate marketing copy for a real, shipping app — not documentation.',
    'Match the register a native speaker expects from a polished App Store listing in that language:',
    'natural, confident, and idiomatic. Never translate word-for-word, and never pad.',
    'Output ONLY the translated text. No preamble, no notes, no quotes around it, no markdown fences.',
  ].join(' ');

  const rules = [
    `- Translate into ${localeEndonym(locale)} only. Do not leave English sentences in.`,
    '- Keep these EXACTLY as written, untranslated (product and platform names):',
    `    ${glossary.neverTranslate.join(', ')}`,
    preferred ? `- Use these house translations:\n${preferred}` : null,
    tone ? `- ${tone}` : null,
    '- Preserve the original line structure: bullet characters (•), line breaks, and blank lines stay where they are.',
    '- Preserve any ALL-CAPS section headers as headers, translated.',
    max ? `- HARD LIMIT: ${max} characters. Count them. If the natural translation is longer, rewrite it shorter — do not get cut off mid-word.` : null,
    expansion && max && max <= 200 ? `- ${localeName(locale)} usually runs ~${Math.round((expansion - 1) * 100)}% longer than English, and this field is short. Be deliberately terse.` : null,
    field === 'keywords'
      ? '- These are App Store SEARCH KEYWORDS, comma-separated. Do not translate literally — output the terms a native speaker would actually TYPE to find this app. No spaces after commas. No duplicate terms. Do not repeat words already in the app name.'
      : null,
    field === 'name' || field === 'subtitle'
      ? '- This is a store title line. Punchy, no trailing period.'
      : null,
  ].filter(Boolean).join('\n');

  const prompt = [
    `App: ${app}`,
    `Field: ${fieldLabel}`,
    '',
    'English source:',
    '"""',
    source,
    '"""',
    '',
    priorTranslation ? `The previous ${localeName(locale)} translation of an older version of this field (match its terminology and voice):\n"""\n${priorTranslation}\n"""\n` : '',
    'Rules:',
    rules,
    '',
    `Now output the ${localeName(locale)} translation of the field above, and nothing else.`,
  ].filter((l) => l !== '').join('\n');

  return { instructions, prompt };
}

// A second, independent pass. The first model translates; this one reads only
// the result and reports whether it would embarrass you — which catches the
// stilted-but-grammatical output that a self-review never flags.
export function buildCritiquePrompt({ app, locale, field, source, translation, glossary }) {
  const instructions = [
    `You are a native ${localeEndonym(locale)} speaker reviewing an App Store listing before it goes live.`,
    'You are blunt. You are not here to be encouraging.',
    'Reply with a single line: VERDICT: ok | VERDICT: awkward | VERDICT: wrong, then one sentence of reason,',
    'then, if not ok, a corrected version on the following lines. Nothing else.',
  ].join(' ');
  const prompt = [
    `App: ${app} · Field: ${field}`,
    '',
    'English source:', '"""', source, '"""',
    '',
    `Proposed ${localeName(locale)} translation:`, '"""', translation, '"""',
    '',
    'Check for: unnatural phrasing a native speaker would never write, mistranslated technical terms,',
    `wrong register for a store listing, and product names that should have stayed in English (${glossary.neverTranslate.slice(0, 12).join(', ')}, …).`,
    fieldMax(field) ? `Also flag it if the translation exceeds ${fieldMax(field)} characters.` : '',
    '',
    'Verdict:',
  ].filter(Boolean).join('\n');
  return { instructions, prompt };
}
