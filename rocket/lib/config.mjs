// Rocket config — ~/.rocket/config.json + per-app discovery.
import { readFile, writeFile, mkdir, readdir, stat, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';

// ROCKET_CONFIG_DIR overrides ~/.rocket — a test seam (like QA_ROCKET_BIN)
// so self-tests never read or write the real config.
export const CONFIG_DIR = process.env.ROCKET_CONFIG_DIR || join(homedir(), '.rocket');
export const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

export async function loadConfig() {
  try { return JSON.parse(await readFile(CONFIG_PATH, 'utf8')); }
  catch { return null; }
}

export async function saveConfig(cfg) {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  // The config holds per-user identifiers (and could hold a path to a key) —
  // lock it to the owner (0600) so it's never world/group-readable.
  await chmod(CONFIG_PATH, 0o600).catch(() => {});
}

// Resolve the App Store Connect API key path from config or the conventional dir.
export function resolveKeyPath(cfg) {
  if (cfg?.ascKeyPath && existsSync(cfg.ascKeyPath)) return cfg.ascKeyPath;
  const dir = join(homedir(), '.appstoreconnect', 'private_keys');
  if (cfg?.ascKeyId) {
    const p = join(dir, `AuthKey_${cfg.ascKeyId}.p8`);
    if (existsSync(p)) return p;
  }
  return null;
}

// ── Multi-store credentials (Google Play + Microsoft Store) ────────────────
// SECRET HYGIENE: every store secret comes ONLY from an environment variable or
// a gitignored per-user config value (a PATH to a key file, never the key
// bytes). Nothing here is ever hardcoded, printed, or committed. The config
// holds non-secret identifiers (packageName, storeId, product/app id) plus an
// optional PATH to the Play service-account JSON; the actual secrets live in
// the env vars documented below.
//
// Google Play  → per-app: app.play = { packageName, serviceAccountPath? }
//                env:      PLAY_SERVICE_ACCOUNT_JSON  (path to SA JSON, or inline JSON)
// Microsoft    → per-app: app.ms   = { appId (Store ID), sellerId? }
//                env:      MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET
//                          (Haven's docs call these STORE_TENANT_ID/…; those are
//                           accepted as fallbacks so existing setups just work.)

// Return { packageName, serviceAccount } for Google Play, or a { missing } note
// (never throws — callers surface a friendly message). serviceAccount is a PATH
// or inline-JSON string; the bytes are never stored in config.
export function resolvePlayCreds(cfg, app) {
  const play = app?.play || {};
  const packageName = play.packageName || app?.bundleId || null;
  // env wins (CI + the documented setup); else a per-user config path.
  const serviceAccount = process.env.PLAY_SERVICE_ACCOUNT_JSON
    || (play.serviceAccountPath && existsSync(play.serviceAccountPath) ? play.serviceAccountPath : null);
  const missing = [];
  if (!packageName) missing.push('packageName (config app.play.packageName)');
  if (!serviceAccount) missing.push('PLAY_SERVICE_ACCOUNT_JSON (env: path to service-account JSON, or inline JSON)');
  return { packageName, serviceAccount, missing };
}

// Return { tenantId, clientId, clientSecret, appId } for the Microsoft Store, or
// a { missing } note. Secrets are env-only; appId (Store ID) is a non-secret
// config identifier.
export function resolveMsCreds(cfg, app) {
  const ms = app?.ms || {};
  const tenantId = process.env.MS_TENANT_ID || process.env.STORE_TENANT_ID || null;
  const clientId = process.env.MS_CLIENT_ID || process.env.STORE_CLIENT_ID || null;
  const clientSecret = process.env.MS_CLIENT_SECRET || process.env.STORE_CLIENT_SECRET || null;
  const appId = ms.appId || process.env.MS_APP_ID || process.env.STORE_APP_ID || null;
  const missing = [];
  if (!tenantId) missing.push('MS_TENANT_ID');
  if (!clientId) missing.push('MS_CLIENT_ID');
  if (!clientSecret) missing.push('MS_CLIENT_SECRET');
  if (!appId) missing.push('appId / Store ID (config app.ms.appId or env MS_APP_ID)');
  return { tenantId, clientId, clientSecret, appId, missing };
}

// Mask a secret for any diagnostic echo (never print raw). "abcd…wxyz" style.
export function maskSecret(s) {
  if (!s) return '(unset)';
  const t = String(s);
  if (t.length <= 8) return '••••';
  return `${t.slice(0, 3)}…${t.slice(-3)} (${t.length} chars)`;
}

// An "app" entry: { name, dir, bundleId, platforms, schemes }.
// Discovered by scanning the Apps tree for .xcodeproj + reading the bundle id.
export async function discoverApps(appsRoot) {
  const out = [];
  let entries;
  try { entries = await readdir(appsRoot, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === '_shared') continue;
    const dir = join(appsRoot, e.name);
    const proj = await findXcodeproj(dir);
    if (!proj) continue;
    out.push({ name: e.name, dir: proj.dir, xcodeproj: proj.path });
  }
  return out;
}

// Find the canonical .xcodeproj (skipping "* N.xcodeproj" iCloud conflict copies),
// searching up to 2 levels deep (projects are often nested under the app name twice).
export async function findXcodeproj(root, depth = 0) {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { return null; }
  const projs = entries.filter((e) => e.name.endsWith('.xcodeproj') && !/ \d+\.xcodeproj$/.test(e.name));
  if (projs.length) {
    // prefer the one whose name matches the folder, else the first
    const folder = basename(root);
    const match = projs.find((p) => p.name === `${folder}.xcodeproj`) || projs[0];
    return { dir: root, path: join(root, match.name) };
  }
  if (depth >= 2) return null;
  for (const e of entries) {
    if (e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('build')) {
      const found = await findXcodeproj(join(root, e.name), depth + 1);
      if (found) return found;
    }
  }
  return null;
}

export async function isDir(p) { try { return (await stat(p)).isDirectory(); } catch { return false; } }
