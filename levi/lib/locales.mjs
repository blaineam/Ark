// Levi — the language registry. THE canonical copy for the whole suite:
// anything pertaining to language starts here. Rocket keeps a mirrored
// store-facing subset in rocket/lib/locales.mjs (it needs the ASC/Play/MS
// codes to push listings without depending on Levi being installed) — if you
// touch a locale here, keep that mirror in step.

// The suite's committed language set — "the Big 8". Everything else in
// LOCALES is supported but not swept by `--locale big8`.
export const BIG8 = ['zh-Hans', 'ja', 'de-DE', 'fr-FR', 'es-ES', 'ko', 'pt-BR', 'it'];

// The source of truth every translation derives from.
export const SOURCE_LOCALE = 'en-US';

// asc → { name, endonym, play, ms, xcode, android }
//   name    English name, for CLI output
//   endonym native name, used in translation prompts (models respond better
//           to "translate into 日本語" than "translate into Japanese")
//   play    Google Play listing language code
//   ms      Microsoft Store listing language code
//   xcode   the language code an Xcode String Catalog / .lproj uses
//           (also the code the website/JSON i18n surfaces use)
//   android the res/ values qualifier (note the legacy spellings: Indonesian
//           is `values-in`, and regional codes need `-r` or BCP-47 `b+` form)
export const LOCALES = {
  'en-US':   { name: 'English (U.S.)',        endonym: 'English',    play: 'en-US', ms: 'en-us', xcode: 'en',      android: 'values' },
  'zh-Hans': { name: 'Chinese (Simplified)',  endonym: '简体中文',    play: 'zh-CN', ms: 'zh-cn', xcode: 'zh-Hans', android: 'values-zh-rCN' },
  'zh-Hant': { name: 'Chinese (Traditional)', endonym: '繁體中文',    play: 'zh-TW', ms: 'zh-tw', xcode: 'zh-Hant', android: 'values-zh-rTW' },
  'ja':      { name: 'Japanese',              endonym: '日本語',      play: 'ja-JP', ms: 'ja',    xcode: 'ja',      android: 'values-ja' },
  'ko':      { name: 'Korean',                endonym: '한국어',      play: 'ko-KR', ms: 'ko',    xcode: 'ko',      android: 'values-ko' },
  'de-DE':   { name: 'German',                endonym: 'Deutsch',    play: 'de-DE', ms: 'de',    xcode: 'de',      android: 'values-de' },
  'fr-FR':   { name: 'French',                endonym: 'Français',   play: 'fr-FR', ms: 'fr',    xcode: 'fr',      android: 'values-fr' },
  'es-ES':   { name: 'Spanish (Spain)',       endonym: 'Español',    play: 'es-ES', ms: 'es',    xcode: 'es',      android: 'values-es' },
  'es-MX':   { name: 'Spanish (Mexico)',      endonym: 'Español (México)', play: 'es-419', ms: 'es-mx', xcode: 'es-MX', android: 'values-es-rMX' },
  'pt-BR':   { name: 'Portuguese (Brazil)',   endonym: 'Português (Brasil)', play: 'pt-BR', ms: 'pt-br', xcode: 'pt-BR', android: 'values-b+pt+BR' },
  'it':      { name: 'Italian',               endonym: 'Italiano',   play: 'it-IT', ms: 'it',    xcode: 'it',      android: 'values-it' },
  'nl-NL':   { name: 'Dutch',                 endonym: 'Nederlands', play: 'nl-NL', ms: 'nl',    xcode: 'nl',      android: 'values-nl' },
  'ru':      { name: 'Russian',               endonym: 'Русский',    play: 'ru-RU', ms: 'ru',    xcode: 'ru',      android: 'values-ru' },
  'tr':      { name: 'Turkish',               endonym: 'Türkçe',     play: 'tr-TR', ms: 'tr',    xcode: 'tr',      android: 'values-tr' },
  'pl':      { name: 'Polish',                endonym: 'Polski',     play: 'pl-PL', ms: 'pl',    xcode: 'pl',      android: 'values-pl' },
  'sv':      { name: 'Swedish',               endonym: 'Svenska',    play: 'sv-SE', ms: 'sv',    xcode: 'sv',      android: 'values-sv' },
  'id':      { name: 'Indonesian',            endonym: 'Bahasa Indonesia', play: 'id', ms: 'id', xcode: 'id',      android: 'values-in' },
  'th':      { name: 'Thai',                  endonym: 'ไทย',        play: 'th',    ms: 'th',    xcode: 'th',      android: 'values-th' },
  'vi':      { name: 'Vietnamese',            endonym: 'Tiếng Việt', play: 'vi',    ms: 'vi',    xcode: 'vi',      android: 'values-vi' },
  'ar-SA':   { name: 'Arabic',                endonym: 'العربية',    play: 'ar',    ms: 'ar',    xcode: 'ar',      android: 'values-ar' },
  'hi':      { name: 'Hindi',                 endonym: 'हिन्दी',      play: 'hi-IN', ms: 'hi',    xcode: 'hi',      android: 'values-hi' },
};

export const isKnownLocale = (l) => Object.hasOwn(LOCALES, l);
export const localeName = (l) => LOCALES[l]?.name || l;
export const localeEndonym = (l) => LOCALES[l]?.endonym || l;
export const playCode = (l) => LOCALES[l]?.play || l;
export const msCode = (l) => LOCALES[l]?.ms || l.toLowerCase();
export const xcodeCode = (l) => LOCALES[l]?.xcode || l;
export const androidQualifier = (l) => LOCALES[l]?.android || `values-${xcodeCode(l)}`;

// Reverse lookups: a surface file names its locale in surface-local codes
// (`de.lproj`, `values-de`, `fr.json`) — map those back to the ASC key that
// everything else in Levi speaks.
export function fromXcode(code) {
  for (const [asc, def] of Object.entries(LOCALES)) if (def.xcode === code) return asc;
  return isKnownLocale(code) ? code : null;
}
export function fromAndroid(qualifier) {
  for (const [asc, def] of Object.entries(LOCALES)) if (def.android === qualifier) return asc;
  return null;
}

// Languages that run notably longer than English and therefore break layouts
// and blow the tighter store caps (subtitle 30, promotional_text 170) first.
// Lint weights its warnings by this.
export const EXPANSION = { 'de-DE': 1.35, 'fr-FR': 1.25, 'es-ES': 1.25, 'es-MX': 1.25, 'pt-BR': 1.25, 'it': 1.2, 'ru': 1.2, 'nl-NL': 1.2 };

// House tone per language, matching what already shipped: consumer-app German
// is du-form, French is vous. A per-app loc-glossary.json `tone` map overrides.
export const DEFAULT_TONE = {
  'de-DE': 'Use informal address (du-form) — the register of a consumer app, not enterprise software.',
  'fr-FR': 'Use formal address (vous).',
};

// Resolve a `--locale` value: a single locale, a comma list, `big8`, or `all`.
// `all` means "every locale that already exists on this surface" — the caller
// passes those in as `present`, because sweeping all 21 known locales would
// create translations nobody asked for.
export function resolveLocales(value, { present = [] } = {}) {
  if (!value || value === SOURCE_LOCALE) return [SOURCE_LOCALE];
  if (value === 'big8') return [...BIG8];
  if (value === 'all') return [SOURCE_LOCALE, ...present.filter((l) => l !== SOURCE_LOCALE)];
  const out = value.split(',').map((s) => s.trim()).filter(Boolean);
  const bad = out.filter((l) => !isKnownLocale(l));
  if (bad.length) throw new Error(`unknown locale(s): ${bad.join(', ')} — known: ${Object.keys(LOCALES).join(', ')}`);
  return out;
}
