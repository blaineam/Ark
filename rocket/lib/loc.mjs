// Rocket — localization: translate store metadata, then keep it honest.
//
// The maintenance problem this solves: en-US changes every release, and the
// eight translations quietly rot behind it. Every translated file therefore
// records the SHA-256 of the en-US source it was made from, so `loc status`
// can say "zh-Hans is 2 fields stale" instead of "zh-Hans exists" — which is
// all a file-presence check can ever tell you.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { FIELDS, parseMetadata } from './metadata.mjs';
import { loadConfig } from './config.mjs';
import { localeName, localeEndonym, EXPANSION, SOURCE_LOCALE } from './locales.mjs';

// Fields worth translating. URLs and the review-contact block are not copy.
export const TRANSLATABLE = ['name', 'subtitle', 'description', 'keywords', 'promotional_text', 'whats_new'];

// Fields copied verbatim from en-US into every locale (same URL everywhere).
export const COPIED = ['marketing_url', 'support_url', 'privacy_policy_url'];

export const sourceHash = (s) => createHash('sha256').update(s ?? '', 'utf8').digest('hex').slice(0, 12);

// ── Glossary ───────────────────────────────────────────────────────────────
// Terms that must survive translation untouched: product names, storage
// backends, and anything a user would type into a search box. A model that
// "helpfully" translates a feature's brand name breaks the connection
// between the listing and the UI the user actually sees.
export const DEFAULT_GLOSSARY = {
  // Generic technology + platform vocabulary only. PRODUCT names are never
  // hardcoded here: every registered app's name (from ~/.rocket/config.json)
  // is protected automatically, your own extras live in that config's
  // `loc.neverTranslate` and `loc.prefer`, and app feature-brand names belong
  // in the app's own loc-glossary.json.
  neverTranslate: [
    'rclone', 'WebDAV', 'SFTP', 'SMB', 'Samba', 'FTP', 'S3', 'FSKit',
    'Dropbox', 'Google Drive', 'OneDrive', 'pCloud', 'Box', 'Mega', 'Backblaze B2',
    'Azure Files', 'Azure Blob Storage', 'Google Cloud Storage', 'Nextcloud', 'Seafile',
    'iPhone', 'iPad', 'Mac', 'Apple TV', 'Apple Watch', 'Apple Silicon', 'Finder',
    'Files', 'Spotlight', 'Time Machine', 'Family Sharing', 'Game Center', 'iCloud Keychain',
    'App Store', 'Shortcuts', 'App Intents', 'QuickLook', 'Face ID', 'Touch ID',
  ],
  // Terms with a house translation, so the same concept reads the same way in
  // every app. `{ "<en>": { "<locale>": "<translation>" } }`. These depend on
  // what your apps do, so there are none built in: set `loc.prefer`.
  prefer: {},
};

// A per-app `loc-glossary.json` (in the app dir) is merged over the default:
// `neverTranslate` concatenates, `prefer` shallow-merges per term.
export async function loadGlossary(appDir) {
  const cfg = await loadLocConfig(appDir);
  return cfg.glossary;
}

/// Per-app localization config. Same `loc-glossary.json` file, because an app's
/// language rules belong in one place:
///
///   {
///     "neverTranslate": ["Circle", "Relay"],
///     "prefer": { "post": { "de-DE": "Beitrag" } },
///     "excludeLocales": ["fr-FR", "zh-Hans"],
///     "excludeReason": "post-quantum crypto export compliance"
///   }
///
/// `excludeLocales` is the one that matters for correctness rather than
/// quality: if an app can't ship into a storefront, translating its listing
/// for it advertises an app those users can't get.
/// Encoding it here means `loc translate`, `loc status` and `meta --locale all`
/// all skip them, instead of the rule living in one person's memory.
export async function loadLocConfig(appDir) {
  // Product-name protection is derived, not hardcoded: every registered app's
  // name plus the per-user `loc.neverTranslate` list from ~/.rocket/config.json.
  const cfg = await loadConfig();
  const base = {
    neverTranslate: [...new Set([
      ...DEFAULT_GLOSSARY.neverTranslate,
      ...(cfg?.apps || []).map((a) => a.name),
      ...(cfg?.loc?.neverTranslate || []),
    ])],
    prefer: { ...DEFAULT_GLOSSARY.prefer, ...(cfg?.loc?.prefer || {}) },
  };
  const path = join(appDir, 'loc-glossary.json');
  const empty = { glossary: base, excludeLocales: [], excludeReason: null };
  if (!existsSync(path)) return empty;
  try {
    const extra = JSON.parse(await readFile(path, 'utf8'));
    return {
      glossary: {
        neverTranslate: [...new Set([...base.neverTranslate, ...(extra.neverTranslate || [])])],
        prefer: { ...base.prefer, ...(extra.prefer || {}) },
      },
      excludeLocales: extra.excludeLocales || [],
      excludeReason: extra.excludeReason || null,
    };
  } catch {
    return empty;
  }
}

// ── Translation prompt ─────────────────────────────────────────────────────
// One field at a time. Batching all six into one response saves tokens and
// costs accuracy: the model starts summarising the 4000-char description to
// "balance" the reply, and a single malformed delimiter loses every field.
export function buildTranslatePrompt({ app, locale, field, source, glossary, priorTranslation }) {
  const max = FIELDS[field]?.max;
  const expansion = EXPANSION[locale];
  const preferred = Object.entries(glossary.prefer || {})
    .filter(([, m]) => m[locale])
    .map(([en, m]) => `  "${en}" → "${m[locale]}"`)
    .join('\n');

  const instructions = [
    `You are a professional App Store localizer translating into ${localeEndonym(locale)} (${localeName(locale)}).`,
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
    `Field: ${field}`,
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
    FIELDS[field]?.max ? `Also flag it if the translation exceeds ${FIELDS[field].max} characters.` : '',
    '',
    'Verdict:',
  ].filter(Boolean).join('\n');
  return { instructions, prompt };
}

// ── Translated-file rendering + staleness ──────────────────────────────────
// The header carries the provenance: which en-US hash each field was made from.
// It is a comment block, so `parseMetadata` ignores it entirely.
export function renderLocaleFile({ app, locale, fields, hashes, provider }) {
  let md = `# ${app} — App Store metadata (${localeName(locale)})\n\n`;
  md += `<!-- ${locale} · generated by: rocket loc translate ${app} --locale ${locale}${provider ? ` (${provider})` : ''}\n`;
  md += `     Reviewed by a human before it ships. Re-run after en-US changes; rocket loc status flags drift.\n`;
  md += `     source-hashes: ${Object.entries(hashes).map(([k, v]) => `${k}=${v}`).join(' ')} -->\n`;
  for (const key of [...TRANSLATABLE, ...COPIED]) {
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
  for (const key of TRANSLATABLE) {
    const src = sourceFields[key];
    if (src == null || src === '') continue;
    if (localeFields[key] == null || localeFields[key] === '') { missing.push(key); continue; }
    if (hashes[key] && hashes[key] !== sourceHash(src)) stale.push(key);
    else translated.push(key);
  }
  return { missing, stale, translated };
}

// Placeholder/structure sanity between source and translation. Mismatched
// format specifiers are the one localization bug that crashes rather than
// merely reads badly, so this is checked even though store metadata rarely
// has them — the same helper serves the in-app catalogs later.
export function lintTranslation(source, translation, { field, glossary } = {}) {
  const problems = [];
  const specs = (s) => (s.match(/%(?:\d+\$)?[@dsfl]|%(?:lld|llu|ld)/g) || []).sort();
  const a = specs(source), b = specs(translation);
  if (a.join(',') !== b.join(',')) problems.push(`format specifiers differ: source [${a.join(' ')}] vs translation [${b.join(' ')}]`);
  const bullets = (s) => (s.match(/^\s*•/gm) || []).length;
  if (bullets(source) !== bullets(translation)) problems.push(`bullet count differs: ${bullets(source)} vs ${bullets(translation)}`);
  // An untouched string usually means the model no-op'd — except for the fields
  // that are SUPPOSED to come back unchanged: the app name is a brand, and a
  // glossary term standing alone has no translation by design.
  const brandExempt = field === 'name'
    || (glossary?.neverTranslate || []).some((t) => t.toLowerCase() === source.trim().toLowerCase());
  if (!brandExempt && translation.trim() === source.trim()) problems.push('translation is identical to the English source');
  return problems;
}

export { SOURCE_LOCALE };
