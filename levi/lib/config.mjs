// Levi config — ~/.levi/config.json, app resolution, per-app config, glossary.
//
// Levi deliberately borrows Rocket's app registry (~/.rocket/config.json) when
// its own has none: one registry, every tool, zero extra wiring. Nothing
// breaks when Rocket is absent — Levi falls back to scanning an apps root, and
// both are only defaults behind explicit paths.
import { readFile, writeFile, mkdir, chmod, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename, resolve, isAbsolute } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));

// LEVI_CONFIG_DIR overrides ~/.levi — a test seam (like LEVI_AI_BIN) so
// self-tests never read or write the real config.
export const CONFIG_DIR = process.env.LEVI_CONFIG_DIR || join(homedir(), '.levi');
export const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

export async function loadConfig() {
  try { return JSON.parse(await readFile(CONFIG_PATH, 'utf8')); }
  catch { return null; }
}

export async function saveConfig(cfg) {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  // Holds per-user paths and app names — owner-only, like every suite config.
  await chmod(CONFIG_PATH, 0o600).catch(() => {});
}

// ── Rocket's registry (borrowed, read-only) ────────────────────────────────
const ROCKET_CONFIG_PATH = join(process.env.ROCKET_CONFIG_DIR || join(homedir(), '.rocket'), 'config.json');

export async function loadRocketRegistry() {
  try { return JSON.parse(await readFile(ROCKET_CONFIG_PATH, 'utf8')); }
  catch { return null; }
}

// ── Apps root + app resolution ─────────────────────────────────────────────
// Default apps root: the folder above _shared (Levi lives at Apps/_shared/levi).
// A convenient fallback, never a requirement — LEVI_APPS_ROOT or config wins.
export async function appsRoot(cfg, rocket) {
  return process.env.LEVI_APPS_ROOT
    || cfg?.appsRoot
    || rocket?.appsRoot
    || join(__dir, '..', '..', '..');
}

// Merged registry: Levi's own apps win by name; Rocket's fill the rest.
export async function registeredApps(cfg, rocket) {
  const own = cfg?.apps || [];
  const names = new Set(own.map((a) => a.name.toLowerCase()));
  const borrowed = (rocket?.apps || []).filter((a) => !names.has(a.name.toLowerCase()));
  return [...own, ...borrowed].map((a) => ({ name: a.name, dir: a.dir, xcodeproj: a.xcodeproj }));
}

// Resolve an app argument to { name, dir, xcodeproj?, source }:
//   1. a path (dir or levi.config.mjs file), absolute or cwd-relative
//   2. the cwd itself (`.` / empty / matches basename)
//   3. Levi's registry, then Rocket's (case-insensitive)
//   4. <appsRoot>/<Name> (case-insensitive directory match)
export async function resolveApp(nameOrPath, { cfg, rocket } = {}) {
  cfg = cfg ?? await loadConfig();
  rocket = rocket ?? await loadRocketRegistry();
  const arg = nameOrPath || '.';

  const asPath = isAbsolute(arg) ? arg : resolve(process.cwd(), arg);
  if ((arg.includes('/') || arg === '.' || existsSync(join(asPath, 'levi.config.mjs'))) && existsSync(asPath)) {
    const dir = asPath.endsWith('.mjs') ? dirname(asPath) : asPath;
    if (arg !== '.' || existsSync(join(dir, 'levi.config.mjs')) || arg.includes('/')) {
      return { name: basename(dir), dir, source: 'path' };
    }
  }
  if ((arg === '.' || arg === '' || arg.toLowerCase() === basename(process.cwd()).toLowerCase())) {
    const dir = process.cwd();
    return { name: basename(dir), dir, source: 'cwd' };
  }

  const apps = await registeredApps(cfg, rocket);
  const hit = apps.find((a) => a.name.toLowerCase() === arg.toLowerCase());
  if (hit) return { ...hit, source: cfg?.apps?.some((a) => a.name === hit.name) ? 'levi registry' : 'rocket registry' };

  const root = await appsRoot(cfg, rocket);
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const dirHit = entries.find((e) => e.isDirectory() && e.name.toLowerCase() === arg.toLowerCase());
    if (dirHit) return { name: dirHit.name, dir: join(root, dirHit.name), source: 'apps root' };
  } catch { /* root unreadable */ }

  throw new Error(`app not found: "${arg}" — not a path, not in the registry, not under ${root}.\n  Register it (levi setup), or pass its directory.`);
}

// ── Per-app config: levi.config.mjs (optional) ─────────────────────────────
// Auto-discovery covers xcstrings + store metadata + Android res; this file
// exists for the surfaces that can't be guessed (web JSON dirs), for build
// settings the deep audit needs, and for overrides.
export async function loadAppConfig(dir) {
  const path = join(dir, 'levi.config.mjs');
  if (!existsSync(path)) return {};
  // Cache-buster so a long-lived process always sees the current file.
  const mod = await import(pathToFileURL(path).href + `?t=${Date.now()}`);
  return mod.default || mod.config || {};
}

export const APP_TEMPLATE = `// levi.config.mjs — localization surfaces for {{NAME}}.
//
// Optional: Levi auto-discovers .xcstrings catalogs, appstore-metadata.md and
// Android res/values-* without this file. Declare only what it can't guess.
// Run locally:   node ../_shared/levi/levi.mjs status {{NAME}}
export default {
  name: '{{NAME}}',

  // Web/JSON i18n (no auto-discovery — the pattern varies per project):
  // web: { dir: 'website/i18n', pattern: '{page}.{lang}.json', source: 'en' },

  // Deep audit (levi audit {{NAME}} --deep) build settings:
  // audit: { project: '{{NAME}}.xcodeproj', scheme: '{{NAME}}', destination: 'generic/platform=iOS Simulator' },

  // Extra catalogs or ones outside the auto-scan:
  // catalogs: ['{{NAME}}/Resources/Localizable.xcstrings'],
};
`;

// ── Glossary ───────────────────────────────────────────────────────────────
// Terms that must survive translation untouched. The DEFAULT list is generic
// technology and platform vocabulary only; product names come from the user
// config (`neverTranslate`, house translations in `prefer`), from the registry
// (every registered app's name), and from the app's own loc-glossary.json —
// never from code.
export const DEFAULT_GLOSSARY = {
  neverTranslate: [
    'rclone', 'WebDAV', 'SFTP', 'SMB', 'Samba', 'FTP', 'S3', 'FSKit',
    'Dropbox', 'Google Drive', 'OneDrive', 'pCloud', 'Box', 'Mega', 'Backblaze B2',
    'Azure Files', 'Azure Blob Storage', 'Google Cloud Storage', 'Nextcloud', 'Seafile',
    'iPhone', 'iPad', 'Mac', 'Apple TV', 'Apple Watch', 'Apple Silicon', 'Finder',
    'Spotlight', 'Time Machine', 'Family Sharing', 'Game Center', 'iCloud Keychain',
    'App Store', 'App Intents', 'QuickLook', 'Face ID', 'Touch ID',
  ],
  // Terms with a house translation, so the same concept reads the same way in
  // every app. `{ "<en>": { "<locale>": "<translation>" } }`.
  prefer: {
    // Apple ships these two apps under a translated name, so "never translate"
    // was wrong for them: it left "从 Files 打开" on a Chinese iPhone whose home
    // screen says 文件. These are Apple's own names, as the system shows them.
    Files: { 'zh-Hans': '文件', 'ja': 'ファイル', 'de-DE': 'Dateien', 'fr-FR': 'Fichiers', 'es-ES': 'Archivos', 'ko': '파일', 'pt-BR': 'Arquivos', 'it': 'File' },
    Shortcuts: { 'zh-Hans': '快捷指令', 'ja': 'ショートカット', 'de-DE': 'Kurzbefehle', 'fr-FR': 'Raccourcis', 'es-ES': 'Atajos', 'ko': '단축어', 'pt-BR': 'Atalhos', 'it': 'Comandi rapidi' },
  },
};

/// Per-app `loc-glossary.json` (in the app dir) — the same file Rocket reads,
/// because an app's language rules belong in one place:
///
///   {
///     "neverTranslate": ["Circle", "Relay"],
///     "prefer": { "post": { "de-DE": "Beitrag" } },
///     "tone": { "de-DE": "informal (du)" },
///     "excludeLocales": ["fr-FR", "zh-Hans"],
///     "excludeReason": "post-quantum crypto export compliance"
///   }
///
/// `excludeLocales` matters for correctness, not just quality: an app that
/// can't ship into a storefront shouldn't advertise itself there.
export async function loadLocConfig(appDir, { appName, cfg, rocket } = {}) {
  cfg = cfg ?? await loadConfig();
  rocket = rocket ?? await loadRocketRegistry();
  const registryNames = (await registeredApps(cfg, rocket)).map((a) => a.name);
  const userNever = cfg?.neverTranslate || [];

  const base = {
    neverTranslate: [...new Set([
      ...DEFAULT_GLOSSARY.neverTranslate,
      ...registryNames,
      ...(appName ? [appName] : []),
      ...userNever,
    ])],
    prefer: { ...DEFAULT_GLOSSARY.prefer, ...(cfg?.prefer || {}) },
  };
  const empty = { glossary: base, tone: { ...(cfg?.tone || {}) }, excludeLocales: [], excludeReason: null };

  const path = join(appDir, 'loc-glossary.json');
  if (!existsSync(path)) return empty;
  try {
    const extra = JSON.parse(await readFile(path, 'utf8'));
    return {
      glossary: {
        neverTranslate: [...new Set([...base.neverTranslate, ...(extra.neverTranslate || [])])],
        prefer: { ...base.prefer, ...(extra.prefer || {}) },
      },
      tone: { ...(cfg?.tone || {}), ...(extra.tone || {}) },
      excludeLocales: extra.excludeLocales || [],
      excludeReason: extra.excludeReason || null,
    };
  } catch {
    return empty;
  }
}
