// Soren config — project discovery + a central registry.
//
// A PROJECT config is a JS module that default-exports:
//   {
//     name:   'MyApp',                    // display name
//     root:   '/abs/path/to/project',     // optional; defaults to the config file's dir
//     suites: { <name>: <suiteCfg>, ... } // see lib/runners.mjs for each type's shape
//     migration?: ['core'],               // suite names to run for `soren migrate`
//                                          // (or tag a suite with tags:['migration'])
//     release?: { requireGreen: [...] }   // suites that must pass before a release cut
//   }
//
// Resolution order for `soren <verb> <Project>`:
//   1. <APPS_ROOT>/<Project>/soren.config.mjs      (lives WITH the project — preferred)
//   2. _shared/soren/projects/<name>.config.mjs     (lives with the tool — for projects
//                                                     that can't carry their own file)
//
// The central registry (~/.soren/config.json, override with SOREN_CONFIG_DIR) holds
// known-project pointers + global prefs. It is optional — discovery works without it.

import { spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir, readdir, chmod, rename, rm } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));      // _shared/soren/lib
export const SOREN_DIR = join(__dir, '..');                 // _shared/soren
export const SHARED = join(__dir, '..', '..');              // _shared
export const APPS_ROOT = process.env.SOREN_APPS_ROOT || join(__dir, '..', '..', '..'); // Apps

// SOREN_CONFIG_DIR overrides ~/.soren — a test seam so self-tests never touch the
// real registry. Falls back to a repo-local .soren.json (GITIGNORED) if no home
// registry exists. The registry holds NON-SECRET project pointers + prefs only.
export const CONFIG_DIR = process.env.SOREN_CONFIG_DIR || join(homedir(), '.soren');
export const CONFIG_PATH = join(CONFIG_DIR, 'config.json');
// Per-user credentials file — 0600, NEVER committed, NEVER logged. Prefer plain
// env vars; this file exists only for users who want persistence. It stores env
// var VALUES the user opted to save; Soren reads them into the environment at
// runtime and masks them out of all output.
export const CREDENTIALS_PATH = join(CONFIG_DIR, 'credentials.json');
const REPO_REGISTRY = join(SOREN_DIR, '.soren.json');

export async function loadRegistry() {
  for (const p of [CONFIG_PATH, REPO_REGISTRY]) {
    try { return { path: p, ...JSON.parse(await readFile(p, 'utf8')) }; } catch { /* try next */ }
  }
  return { path: CONFIG_PATH, projects: {}, prefs: {} };
}

export async function saveRegistry(reg) {
  await mkdir(CONFIG_DIR, { recursive: true });
  const { path, ...rest } = reg;
  await writeFile(CONFIG_PATH, JSON.stringify(rest, null, 2));
  return CONFIG_PATH;
}

// ---- credentials (per-user, 0600, never logged) ----------------------------

export async function loadCredentials() {
  try { return JSON.parse(await readFile(CREDENTIALS_PATH, 'utf8')); } catch { return {}; }
}

// Persist a { NAME: value } map of env vars the user chose to save, with 0600
// perms. The caller must never echo the values.
export async function saveCredentials(creds) {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  // A new private file renamed into place: the secrets are never in a file others can read.
  const tmp = `${CREDENTIALS_PATH}.${process.pid}.tmp`;
  await rm(tmp, { force: true });
  await writeFile(tmp, JSON.stringify(creds, null, 2), { mode: 0o600, flag: 'wx' });
  await chmod(tmp, 0o600);
  await rename(tmp, CREDENTIALS_PATH);
  return CREDENTIALS_PATH;
}

// The credential env-var NAMES a project asks for: its suites' `secrets`/`envFrom`, plus what the
// user gave `soren setup` for it (the registry key is whatever they typed, so match any case).
export function declaredSecrets(project, registry = {}) {
  const names = new Set();
  for (const s of Object.values(project.suites || {})) for (const nm of (s.secrets || s.envFrom || [])) names.add(nm);
  const want = String(project.name).toLowerCase();
  for (const [key, meta] of Object.entries(registry.projects || {})) {
    if (key.toLowerCase() === want) for (const nm of meta.requiredEnv || []) names.add(nm);
  }
  return names;
}

// Merge the saved credentials named in `names` into env WITHOUT overwriting values the
// user already exported (env always wins). Other projects' saved credentials stay out. Returns the
// list of names loaded. Values are never returned/printed.
export async function hydrateCredentials(env, names) {
  const creds = await loadCredentials();
  const loaded = [];
  for (const [k, v] of Object.entries(creds)) {
    if (!names.has(k)) continue;
    if (env[k] == null || env[k] === '') { env[k] = String(v); loaded.push(k); }
  }
  return loaded;
}

// macOS keychain fallback for a declared secret: a generic password whose SERVICE is the env-var
// name (`security add-generic-password -s NAME -w …`). Lets a secret that must never sit in a file
// (say, a signing or content-key seed) reach a suite without being copied anywhere. Read via
// `security` so no Keychain prompt fires for items `security` itself created. Never returns a value
// to print — callers inject it into env and mask it.
export function keychainSecret(name) {
  if (process.platform !== 'darwin') return null;
  const r = spawnSync('security', ['find-generic-password', '-s', name, '-w'], { encoding: 'utf8', timeout: 5000 });
  const v = r.status === 0 ? (r.stdout || '').replace(/\n$/, '') : '';
  return v || null;
}

// Case-insensitively resolve a project name to its Apps dir, if one exists.
async function appsDirFor(name) {
  const want = (name || '').toLowerCase();
  let entries;
  try { entries = await readdir(APPS_ROOT, { withFileTypes: true }); } catch { return null; }
  const hit = entries.find((e) => e.isDirectory() && e.name.toLowerCase() === want);
  return hit ? join(APPS_ROOT, hit.name) : null;
}

const isDirSync = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFileSync = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

// Find a project's config FILE without importing it (used by `list`/`load`).
//
// Resolution — designed so Soren works as an installed CLI pointed at ANY
// project, with the _shared/Apps layout only as a convenient DEFAULT fallback:
//   1. `name` is a direct path — a *.mjs config file, or a directory holding
//      soren.config.mjs (absolute, or relative to the current working dir).
//   2. The current working dir itself holds soren.config.mjs (`name` = '.' or
//      the cwd's folder name) — run from inside a project with no args.
//   3. The registry names it with an explicit path.
//   4. <APPS_ROOT>/<Name>/soren.config.mjs  (default fallback layout).
//   5. _shared/soren/projects/<name>.config.mjs  (bundled plug-in).
export async function findConfigPath(name) {
  const n = String(name || '');
  const asFile = (p, kind) => ({ path: p, kind, root: dirname(p) });

  // 1. direct path
  if (n) {
    const cands = [n, resolve(process.cwd(), n)];
    for (const cand of cands) {
      if (isFileSync(cand) && cand.endsWith('.mjs')) return asFile(cand, 'path');
      if (isDirSync(cand)) {
        const p = join(cand, 'soren.config.mjs');
        if (isFileSync(p)) return { path: p, kind: 'path', root: cand };
      }
    }
  }
  // 2. cwd project
  if (n === '.' || n === '' || n.toLowerCase() === basename(process.cwd()).toLowerCase()) {
    const p = join(process.cwd(), 'soren.config.mjs');
    if (isFileSync(p)) return { path: p, kind: 'cwd', root: process.cwd() };
  }
  // 3. registry pointer
  const reg = await loadRegistry();
  const regHit = (reg.projects || {})[n] || (reg.projects || {})[n.toLowerCase()];
  if (regHit?.path && isFileSync(regHit.path)) return { path: regHit.path, kind: 'registry', root: regHit.root || dirname(regHit.path) };

  // 4. default Apps layout
  const dir = await appsDirFor(n);
  if (dir) {
    const p = join(dir, 'soren.config.mjs');
    if (existsSync(p)) return { path: p, kind: 'project', root: dir };
  }
  // 5. bundled plug-in
  const bundled = join(SOREN_DIR, 'projects', `${n.toLowerCase()}.config.mjs`);
  if (existsSync(bundled)) return { path: bundled, kind: 'bundled', root: dir || process.cwd() };
  return null;
}

// Resolve + IMPORT a project config, normalizing defaults. Throws a clear error
// when nothing matches. The returned object always has an absolute `.root`.
export async function loadProject(name) {
  if (!name) throw new Error('no project given — try: soren list');
  const found = await findConfigPath(name);
  if (!found) {
    throw new Error(
      `no soren config for "${name}". Looked for:\n` +
      `  • <Apps>/${name}/soren.config.mjs\n` +
      `  • ${join(SOREN_DIR, 'projects', `${name.toLowerCase()}.config.mjs`)}\n` +
      `Scaffold one with: soren init ${name}`,
    );
  }
  const mod = await import(pathToFileURL(found.path).href + `?t=${Date.now()}`);
  const cfg = mod.default || mod.config || mod;
  if (!cfg || typeof cfg !== 'object') throw new Error(`${found.path} does not default-export a config object`);
  const root = cfg.root || found.root || dirname(found.path);
  const suites = cfg.suites || {};
  // Stamp each suite with its own name so runners/report can reference it.
  for (const [k, s] of Object.entries(suites)) if (s && typeof s === 'object') s.name = s.name || k;
  return {
    name: cfg.name || name,
    root,
    suites,
    migration: cfg.migration || null,
    release: cfg.release || null,
    github: cfg.github || null,
    _configPath: found.path,
    _kind: found.kind,
  };
}

// Which suites satisfy a selection? Empty selection = all. Names are matched
// case-sensitively against the suite keys.
export function selectSuites(project, names) {
  const all = Object.keys(project.suites);
  if (!names || !names.length) return all;
  const missing = names.filter((n) => !all.includes(n));
  if (missing.length) throw new Error(`unknown suite(s): ${missing.join(', ')}. Available: ${all.join(', ')}`);
  return names;
}

// Suites tagged for migration/regression: an explicit `migration: [...]` list
// wins; else any suite with tags including 'migration' or 'regression'.
export function migrationSuites(project) {
  if (Array.isArray(project.migration) && project.migration.length) return project.migration;
  return Object.entries(project.suites)
    .filter(([, s]) => (s.tags || []).some((t) => t === 'migration' || t === 'regression'))
    .map(([k]) => k);
}

// Enumerate every project that has a soren config: Apps/*/soren.config.mjs +
// bundled projects/*.config.mjs + anything named in the registry.
export async function discoverProjects() {
  const out = new Map();
  try {
    for (const e of await readdir(APPS_ROOT, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === '_shared') continue;
      const p = join(APPS_ROOT, e.name, 'soren.config.mjs');
      if (existsSync(p)) out.set(e.name.toLowerCase(), { name: e.name, path: p, kind: 'project' });
    }
  } catch { /* no Apps dir */ }
  const bundledDir = join(SOREN_DIR, 'projects');
  try {
    for (const f of await readdir(bundledDir)) {
      if (!f.endsWith('.config.mjs')) continue;
      const key = basename(f, '.config.mjs').toLowerCase();
      if (!out.has(key)) out.set(key, { name: basename(f, '.config.mjs'), path: join(bundledDir, f), kind: 'bundled' });
    }
  } catch { /* no bundled dir */ }
  const reg = await loadRegistry();
  for (const [key, meta] of Object.entries(reg.projects || {})) {
    if (!out.has(key.toLowerCase())) out.set(key.toLowerCase(), { name: meta.name || key, path: meta.path, kind: 'registry' });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// A starter project config, written by `soren init`.
export const TEMPLATE = `// soren.config.mjs — QA suites for {{NAME}} (run with: soren run {{NAME}})
// See _shared/soren/docs/config.md for every suite type + field.
export default {
  name: '{{NAME}}',
  // root defaults to this file's directory; set it only if the config lives elsewhere.
  suites: {
    // A raw-shell suite is the escape hatch that works for any project:
    unit: {
      type: 'cmd',
      cmd: 'echo',
      args: ['replace me with your real test command'],
      description: 'unit tests',
    },

    // A Rust workspace (Homebrew-rustup PATH fix + iCloud conflict-copy sweep baked in):
    // core: { type: 'cargo', cwd: 'core', args: ['test', '--workspace'], tags: ['migration'] },

    // An iOS simulator test run:
    // ios: { type: 'xcodebuild-test', project: 'apple/{{NAME}}.xcodeproj', scheme: '{{NAME}}',
    //        destination: 'platform=iOS Simulator,name=iPhone 17 Pro' },

    // A macOS scheme:
    // macos: { type: 'xcodebuild-test', platform: 'macos', project: 'apple/{{NAME}}.xcodeproj', scheme: '{{NAME}}Mac' },

    // An Android Gradle module:
    // android: { type: 'gradle', cwd: 'android', unit: 'testDebugUnitTest', connected: 'connectedDebugAndroidTest',
    //            javaHome: '/opt/homebrew/opt/openjdk@17' },

    // A JS syntax gate:
    // ui: { type: 'node-check', files: ['ui/app.js'] },
  },
  // Suites to run for \`soren migrate {{NAME}}\` (regression harness). You can also
  // tag a suite with tags:['migration'] instead of listing it here.
  migration: [/* 'core' */],
};
`;
