// Knox config — central prefs (~/.knox/config.json) + per-project audit config.
//
// A PROJECT config is resolved, in order:
//   1. <Apps>/<Project>/knox.config.mjs          (lives WITH the project — preferred)
//   2. _shared/knox/profiles/<name>.config.mjs   (fallback profiles for repos that
//                                                  can't host their own config)
// The config is an ESM module default-exporting a plain object (schema below),
// so it can compute paths, read env, and stay comment-rich — like Rocket's
// per-app scripts but for the AUDIT surface instead of the release surface.

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertTrusted } from './trust.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
export const KNOX_DIR = join(__dir, '..');                 // the knox package dir
// Knox is a STANDALONE, installable CLI: it is not tied to the _shared/Apps
// layout. APPS_ROOT is only a FALLBACK default for co-located configs when Knox
// happens to live inside that tree; real resolution goes through the project
// registry (prefs.projects), explicit paths (--config / a path arg), or the cwd.
export const SHARED = join(KNOX_DIR, '..');
export const APPS_ROOT = process.env.KNOX_APPS_ROOT || join(SHARED, '..');
export const PROFILES_DIR = join(KNOX_DIR, 'profiles');
export const REPORTS_DIR = join(KNOX_DIR, 'reports');

// KNOX_CONFIG_DIR overrides ~/.knox — a test seam so self-tests never touch the
// real prefs (mirrors Rocket's ROCKET_CONFIG_DIR).
export const CONFIG_DIR = process.env.KNOX_CONFIG_DIR || join(homedir(), '.knox');
export const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

// Prefs are stored WITHOUT any secret material (see lib/secrets.mjs — API keys
// live in the OS keychain or a separate 0600 credentials file, never here).
export async function loadPrefs() {
  try { return JSON.parse(await readFile(CONFIG_PATH, 'utf8')); }
  catch { return {}; }
}
export async function savePrefs(cfg) {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n');
}

// Register a project so `knox audit <name>` resolves anywhere on disk — this is
// how Knox works as an installed CLI unbound from any particular repo layout.
export async function registerProject(name, { root, configPath } = {}) {
  const prefs = await loadPrefs();
  prefs.projects = prefs.projects || {};
  prefs.projects[name.toLowerCase()] = {
    name,
    root: root ? resolve(root) : undefined,
    configPath: configPath ? resolve(configPath) : undefined,
  };
  await savePrefs(prefs);
  return prefs.projects[name.toLowerCase()];
}

// Where a co-located config would live under the fallback Apps root.
export function projectConfigPath(name) {
  return join(APPS_ROOT, name, 'knox.config.mjs');
}
export function profileConfigPath(name) {
  return join(PROFILES_DIR, `${name.toLowerCase()}.config.mjs`);
}

// Discover every project Knox knows about: registered projects, then co-located
// configs under the fallback Apps root, then bundled profiles.
export async function discoverProjects(prefs) {
  prefs = prefs || (await loadPrefs());
  const out = new Map();
  for (const [key, p] of Object.entries(prefs.projects || {})) {
    const path = p.configPath || (p.root ? join(p.root, 'knox.config.mjs') : null);
    out.set(key, { name: p.name || key, path, kind: 'registered', root: p.root });
  }
  let entries = [];
  try { entries = await readdir(APPS_ROOT, { withFileTypes: true }); } catch { /* ignore */ }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === '_shared') continue;
    const p = projectConfigPath(e.name);
    if (existsSync(p) && !out.has(e.name.toLowerCase())) out.set(e.name.toLowerCase(), { name: e.name, path: p, kind: 'project' });
  }
  try {
    for (const f of await readdir(PROFILES_DIR)) {
      if (!f.endsWith('.config.mjs')) continue;
      const name = f.replace(/\.config\.mjs$/, '');
      if (!out.has(name.toLowerCase())) out.set(name.toLowerCase(), { name, path: join(PROFILES_DIR, f), kind: 'profile' });
    }
  } catch { /* no profiles dir yet */ }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Resolve + import a project's config. `name` may be:
//   - a registered project name (prefs.projects)
//   - a path to a knox.config.mjs file
//   - a path to a directory containing knox.config.mjs
//   - a bare name resolved against the fallback Apps root or bundled profiles
// `opts.configPath` (from --config) and `opts.root` (from --root) override.
// A config is code, so it is imported only when trusted (lib/trust.mjs); `opts.noConfig` skips it
// and audits with built-in defaults, which is the way to audit a repo you do not trust.
// Returns { name, path, kind, cfg }.
export async function loadProjectConfig(name, opts = {}) {
  const prefs = opts.prefs || (await loadPrefs());
  let path = null, kind = 'explicit';

  if (opts.noConfig) {
    const root = resolve(opts.root || name || '.');
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`--no-config needs a directory to audit (--root <path>): ${root}`);
    const norm = normalizeConfig({}, basename(root), join(root, 'knox.config.mjs'));
    norm.untrusted = true;
    return { name: norm.project, path: null, kind: 'no-config', cfg: norm };
  }

  if (opts.configPath) { path = resolve(opts.configPath); kind = 'explicit'; }
  else if (name) {
    const asPath = resolve(name);
    if (existsSync(asPath) && statSync(asPath).isFile() && asPath.endsWith('.mjs')) { path = asPath; kind = 'path'; }
    else if (existsSync(join(asPath, 'knox.config.mjs'))) { path = join(asPath, 'knox.config.mjs'); kind = 'path'; }
    else {
      const reg = (prefs.projects || {})[name.toLowerCase()];
      if (reg?.configPath && existsSync(reg.configPath)) { path = reg.configPath; kind = 'registered'; }
      else if (reg?.root && existsSync(join(reg.root, 'knox.config.mjs'))) { path = join(reg.root, 'knox.config.mjs'); kind = 'registered'; }
      else if (existsSync(projectConfigPath(name))) { path = projectConfigPath(name); kind = 'project'; }
      else if (existsSync(profileConfigPath(name))) { path = profileConfigPath(name); kind = 'profile'; }
    }
  }

  if (!path || !existsSync(path)) {
    throw new Error(
      `no Knox config for "${name || '(none given)'}".\n` +
      `  try one of:\n` +
      `    knox init ${name || '<project>'}            scaffold a config\n` +
      `    knox audit --config <path/to/knox.config.mjs>\n` +
      `    knox audit <path/to/project-dir>`,
    );
  }
  await assertTrusted(path, { configDir: CONFIG_DIR, profilesDir: PROFILES_DIR, prefs, trustConfig: opts.trustConfig, confirm: opts.confirm });
  const mod = await import(pathToFileURL(path).href + `?t=${Date.now()}`);
  const cfg = mod.default || mod.config || mod;
  const norm = normalizeConfig(cfg, basename(name || dirname(path)), path);
  if (opts.root) norm.root = resolve(opts.root);
  return { name: norm.project, path, kind, cfg: norm };
}

// Fill defaults + resolve the repo root to an absolute path. A config's `root`
// may be relative to the config file's own directory (the common case:
// "." means "the folder this config lives in").
export function normalizeConfig(raw, fallbackName, cfgPath) {
  const cfg = { ...(raw || {}) };
  cfg.project = cfg.project || fallbackName;
  const base = dirname(cfgPath);
  const root = cfg.root || '.';
  cfg.root = isAbsolute(root) ? root : join(base, root);
  cfg.scope = Array.isArray(cfg.scope) ? cfg.scope : (cfg.scope ? [cfg.scope] : []);
  cfg.focusAreas = cfg.focusAreas || [];
  cfg.threatModel = cfg.threatModel || '';
  cfg.acceptedRisks = cfg.acceptedRisks || [];
  cfg.contextDocs = (cfg.contextDocs || []).map((d) => (isAbsolute(d) ? d : join(cfg.root, d)));
  cfg.exclude = cfg.exclude || ['**/target/**', '**/.build/**', '**/DerivedData/**', '**/node_modules/**', '**/.git/**'];
  return cfg;
}

export const relToApps = (p) => (p.startsWith(APPS_ROOT) ? p.slice(APPS_ROOT.length + 1) : p);

// The scaffold `knox init <project>` writes. A commented, ready-to-fill config.
export function initTemplate(name) {
  return `// Knox 🦊 audit config for ${name}.
// Resolved by \`knox audit ${name}\`. Lives WITH the project so the audit
// surface travels with the code. Default-export a plain object (schema below).

export default {
  // Display name (defaults to the folder/profile name).
  project: '${name}',

  // Repo root the audit reads. Relative paths resolve against THIS file's dir.
  root: '.',

  // Scope: subsystems/paths the AI should concentrate on (relative to root).
  // Keep it tight — the tighter the scope, the deeper the read. \`--scope\`
  // on the CLI overrides this per run.
  scope: [
    // 'src',
  ],

  // Focus areas: named domains to weight heavily. Free-form, but these map to
  // Knox's built-in methodology: crypto, key-management, authn, authz,
  // input-validation, injection, secrets, data-at-rest, data-in-transit,
  // memory-safety, serialization, dependencies, supply-chain, platform, abuse.
  focusAreas: [
    // 'crypto', 'authz',
  ],

  // A short prose threat model: who the attacker is, what they can reach, what
  // must never leak. This anchors the AI's reasoning.
  threatModel: \`
    Attacker: ...
    Trust boundaries: ...
    Crown jewels: ...
  \`,

  // Known + ACCEPTED risks. Knox suppresses findings that match these so audits
  // don't re-report intentional design decisions. Be specific.
  acceptedRisks: [
    // { id: 'accepted.example', note: 'X is trusted by design because ...' },
  ],

  // Design docs the AI should read for context before auditing (relative to root).
  contextDocs: [
    // 'docs/DESIGN.md',
  ],

  // Globs the audit tools and manifest never read (setting this replaces the defaults, which
  // cover build output and vendored deps).
  // exclude: ['**/target/**', '**/node_modules/**'],
};
`;
}
