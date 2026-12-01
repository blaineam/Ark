// Levi — secret handling: env var → macOS keychain → 0600 credentials file.
// Mirrors Knox's layered store. Nothing here is ever hardcoded, committed,
// printed raw, or logged; every read reports its SOURCE so `levi doctor` can
// say where a key came from without saying what it is.
import { readFile, writeFile, mkdir, chmod, stat, rename, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { CONFIG_DIR } from './config.mjs';

// One table so the env/keychain/file layers can never drift per secret.
export const SECRETS = {
  anthropic: { service: 'levi-anthropic-api', field: 'anthropicApiKey', env: 'ANTHROPIC_API_KEY' },
  ari:       { service: 'levi-ari-api',       field: 'ariApiToken',     env: 'LEVI_ARI_TOKEN' },
  grok:      { service: 'levi-grok-api',      field: 'grokApiKey',      env: 'XAI_API_KEY' },
};

// Courtesy fallbacks so one machine-wide credential serves the whole suite:
// the Anthropic key Knox already stored, and the token Ari's own app minted.
// Both are read-only conveniences — `levi setup` always writes Levi's own.
const ANTHROPIC_FALLBACK_SERVICES = ['knox-anthropic-api'];
const ARI_APP_SERVICE = process.env.LEVI_ARI_KEYCHAIN_SERVICE || 'ari-local-api';

export const CREDENTIALS_PATH = () => join(CONFIG_DIR, 'credentials.json');

export function mask(s) {
  if (!s) return '(unset)';
  const t = String(s);
  if (t.length <= 10) return '••••••';
  return `${t.slice(0, 4)}…••••••…${t.slice(-4)}`;
}

// ── keychain (macOS `security`; silently unavailable elsewhere) ────────────
function keychainGet(service, account = process.env.USER || 'levi') {
  try {
    for (const args of [
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      ['find-generic-password', '-s', service, '-w'],
    ]) {
      const r = spawnSync('security', args, { encoding: 'utf8' });
      if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
    }
  } catch { /* not macOS, or keychain locked */ }
  return null;
}

export function keychainSet(service, value, account = process.env.USER || 'levi') {
  const r = spawnSync('security', ['add-generic-password', '-U', '-s', service, '-a', account, '-w', value], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`keychain write failed: ${(r.stderr || '').trim() || `exit ${r.status}`}`);
}

// ── 0600 credentials file (merge-writes; two secrets can coexist) ──────────
async function fileGet(field) {
  try {
    const j = JSON.parse(await readFile(CREDENTIALS_PATH(), 'utf8'));
    return j[field] || null;
  } catch { return null; }
}

export async function fileSet(field, value) {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  let j = {};
  try { j = JSON.parse(await readFile(CREDENTIALS_PATH(), 'utf8')); } catch { /* fresh file */ }
  j[field] = value;
  // A new private file renamed into place: the secret is never in a file others can read,
  // whatever the old file's mode was.
  const tmp = `${CREDENTIALS_PATH()}.${process.pid}.tmp`;
  await rm(tmp, { force: true });
  await writeFile(tmp, JSON.stringify(j, null, 2), { mode: 0o600, flag: 'wx' });
  await chmod(tmp, 0o600);
  await rename(tmp, CREDENTIALS_PATH());
}

// Report the credentials file's mode so doctor/setup can warn when it drifts.
export async function credentialsFileMode() {
  const path = CREDENTIALS_PATH();
  if (!existsSync(path)) return { path, mode: null, secure: true };
  const s = await stat(path);
  const mode = s.mode & 0o777;
  return { path, mode, secure: mode === 0o600 };
}

// ── per-secret resolution (returns { key, source } — source is safe to print)
export async function getApiKey() {
  const def = SECRETS.anthropic;
  if (process.env.LEVI_AI_BIN) return { key: 'stub', source: 'stub' };
  if (process.env[def.env]) return { key: process.env[def.env], source: `env ${def.env}` };
  const own = keychainGet(def.service);
  if (own) return { key: own, source: 'keychain' };
  for (const svc of ANTHROPIC_FALLBACK_SERVICES) {
    const k = keychainGet(svc);
    if (k) return { key: k, source: `keychain (${svc})` };
  }
  const f = await fileGet(def.field);
  if (f) return { key: f, source: 'credentials file' };
  return { key: null, source: null };
}

export async function getAriToken() {
  const def = SECRETS.ari;
  if (process.env.LEVI_AI_BIN) return { key: 'stub', source: 'stub' };
  if (process.env[def.env]) return { key: process.env[def.env], source: `env ${def.env}` };
  // Ari's own keychain item first — the token the app minted is the real one.
  // Expect a one-time keychain consent prompt on the first cross-tool read.
  const app = keychainGet(ARI_APP_SERVICE);
  if (app) return { key: app, source: `keychain (${ARI_APP_SERVICE})` };
  const own = keychainGet(def.service);
  if (own) return { key: own, source: 'keychain' };
  const f = await fileGet(def.field);
  if (f) return { key: f, source: 'credentials file' };
  return { key: null, source: null };
}

export async function getGrokKey() {
  const def = SECRETS.grok;
  if (process.env.LEVI_AI_BIN) return { key: 'stub', source: 'stub' };
  if (process.env[def.env]) return { key: process.env[def.env], source: `env ${def.env}` };
  if (process.env.GROK_API_KEY) return { key: process.env.GROK_API_KEY, source: 'env GROK_API_KEY' };
  const own = keychainGet(def.service);
  if (own) return { key: own, source: 'keychain' };
  const f = await fileGet(def.field);
  if (f) return { key: f, source: 'credentials file' };
  return { key: null, source: null };
}

// Synchronous presence probe for detectProviders (no async in the detect path).
export function keySourceSync(name) {
  const def = SECRETS[name];
  if (!def) return null;
  if (process.env.LEVI_AI_BIN) return 'stub';
  if (process.env[def.env]) return `env ${def.env}`;
  if (name === 'grok' && process.env.GROK_API_KEY) return 'env GROK_API_KEY';
  if (keychainGet(def.service)) return 'keychain';
  if (name === 'anthropic') for (const svc of ANTHROPIC_FALLBACK_SERVICES) if (keychainGet(svc)) return `keychain (${svc})`;
  if (name === 'ari' && keychainGet(ARI_APP_SERVICE)) return `keychain (${ARI_APP_SERVICE})`;
  try {
    const j = JSON.parse(readFileSync(CREDENTIALS_PATH(), 'utf8'));
    if (j[def.field]) return 'credentials file';
  } catch { /* no file */ }
  return null;
}
