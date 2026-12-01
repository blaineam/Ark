// Knox — secret handling. 🦊🔒
//
// Knox holds the most sensitive secret of all: an AI-provider API key. This
// module is the ONLY place keys are read or written, and it follows a strict
// hygiene contract:
//
//   • A key is NEVER hardcoded, NEVER committed, NEVER printed or logged.
//   • It comes ONLY from, in priority order:
//       1. the environment  (ANTHROPIC_API_KEY)                 — CI / ephemeral
//       2. the OS keychain   (macOS `security`, opt-in)          — most secure at rest
//       3. a 0600 credentials file  (~/.knox/credentials.json)   — gitignored, user-only
//   • When a key must be shown to a human, it is MASKED (first 4 + last 4).
//   • The main prefs file (config.json) NEVER contains key material.
//
// Everything here is best-effort and degrades gracefully: no keychain, no
// problem — the file store and env var still work everywhere.

import { readFile, writeFile, mkdir, chmod, stat, rename, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { CONFIG_DIR } from './config.mjs';

export const CREDENTIALS_PATH = join(CONFIG_DIR, 'credentials.json');
const KEYCHAIN_ACCOUNT = process.env.USER || 'knox';

// Knox holds more than one secret now (the Anthropic key, and the Ari local-API
// token). Each gets its own keychain service and its own field in the 0600
// credentials file, described in one place so the two stores can never drift.
export const SECRETS = {
  anthropic: { service: 'knox-anthropic-api', field: 'anthropicApiKey', env: 'ANTHROPIC_API_KEY' },
  ari: { service: 'knox-ari-api', field: 'ariApiToken', env: 'KNOX_ARI_TOKEN' },
};

// The keychain service Ari itself publishes its local-API token under, as a
// generic password in the LOGIN keychain — the same shape as Knox's own
// `knox-anthropic-api` item, so no new mechanism is needed to read it.
// Overridable for tests / non-standard setups.
export const ARI_KEYCHAIN_SERVICE = process.env.KNOX_ARI_KEYCHAIN_SERVICE || 'ari-local-api';
const KEYCHAIN_SERVICE = SECRETS.anthropic.service;

// Mask a secret for display: keep the shape, hide the value. Never returns the
// full key. `sk-ant-…` → `sk-a………dead`.
export function mask(secret) {
  if (!secret) return '(none)';
  const s = String(secret);
  if (s.length <= 10) return '••••••';
  return `${s.slice(0, 4)}…${'•'.repeat(6)}…${s.slice(-4)}`;
}

// ---- keychain (macOS) -------------------------------------------------------

export function keychainAvailable() {
  if (process.platform !== 'darwin') return false;
  try { return spawnSync('which', ['security'], { encoding: 'utf8' }).status === 0; }
  catch { return false; }
}

function keychainGet(service = KEYCHAIN_SERVICE) {
  try {
    const r = spawnSync('security', ['find-generic-password', '-s', service, '-a', KEYCHAIN_ACCOUNT, '-w'], { encoding: 'utf8' });
    if (r.status === 0) return (r.stdout || '').replace(/\n$/, '') || null;
  } catch { /* not found */ }
  return null;
}

function keychainSet(secret, service = KEYCHAIN_SERVICE) {
  // -U updates if present. NOTE: `security` takes the value on argv; this is the
  // standard interface. The value is never echoed by Knox itself.
  const r = spawnSync('security', ['add-generic-password', '-U', '-s', service, '-a', KEYCHAIN_ACCOUNT, '-w', secret], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`keychain write failed: ${(r.stderr || '').trim()}`);
}

// ---- 0600 credentials file --------------------------------------------------

async function fileGet(field = SECRETS.anthropic.field) {
  try {
    const data = JSON.parse(await readFile(CREDENTIALS_PATH, 'utf8'));
    return data[field] || null;
  } catch { return null; }
}

async function fileSet(secret, field = SECRETS.anthropic.field) {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  // MERGE, never clobber: the file holds several independent secrets, so
  // writing one must not delete the others.
  let existing = {};
  try { existing = JSON.parse(await readFile(CREDENTIALS_PATH, 'utf8')) || {}; } catch { /* first write */ }
  existing[field] = secret;
  // A new private file renamed into place: the secret is never in a file others can read,
  // whatever the old file's mode was.
  const tmp = `${CREDENTIALS_PATH}.${process.pid}.tmp`;
  await rm(tmp, { force: true });
  await writeFile(tmp, JSON.stringify(existing, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await chmod(tmp, 0o600);
  await rename(tmp, CREDENTIALS_PATH);
}

// Warn (return a message) if the credentials file is group/world-readable.
export async function credentialsFileMode() {
  try {
    const s = await stat(CREDENTIALS_PATH);
    const mode = s.mode & 0o777;
    return { path: CREDENTIALS_PATH, mode, secure: mode === 0o600 };
  } catch { return null; }
}

// ---- the public surface -----------------------------------------------------

// Resolve the Anthropic API key from the safe sources, in priority order.
// Returns { key, source } or { key: null, source: null }. NEVER logs the value.
export async function getApiKey(prefs) {
  const env = (process.env.ANTHROPIC_API_KEY || '').trim();
  if (env) return { key: env, source: 'env' };
  const pref = prefs?.ai?.keySource;
  // Honor an explicit stored preference first, then try both stores.
  if (pref === 'keychain' && keychainAvailable()) { const k = keychainGet(); if (k) return { key: k, source: 'keychain' }; }
  if (keychainAvailable()) { const k = keychainGet(); if (k) return { key: k, source: 'keychain' }; }
  const f = await fileGet();
  if (f) return { key: f, source: 'file' };
  return { key: null, source: null };
}

// Store the key in the chosen backend ('keychain' | 'file'). Returns the source.
export async function setApiKey(secret, backend) {
  if (!secret || !secret.trim()) throw new Error('empty API key');
  if (backend === 'keychain') {
    if (!keychainAvailable()) throw new Error('the OS keychain is not available on this platform');
    keychainSet(secret.trim());
    return 'keychain';
  }
  await fileSet(secret.trim());
  return 'file';
}

// ---- the Ari local-API token ------------------------------------------------
//
// Same hygiene contract as the Anthropic key: env → keychain → 0600 file, never
// printed. This one is not a paid-provider key, but it authorizes spending the
// user's paid keys through Ari, so it gets identical handling.

// Read the token Ari publishes into the macOS login keychain. Ari writes it as
// a generic password under `ari-local-api`, so this is the same
// `security find-generic-password` call Knox already makes for its own key.
//
// NOTE ON THE PROMPT: the item is created by Ari with the default ACL, so the
// FIRST read from another program makes macOS ask the user to allow access.
// That prompt is deliberate — it is a per-client consent gate. Choosing
// "Always Allow" persists it. A non-zero exit here usually means the user
// dismissed the prompt, not that the token is missing.
export function ariTokenFromKeychain() {
  if (!keychainAvailable()) return null;
  const attempts = [
    ['-s', ARI_KEYCHAIN_SERVICE, '-a', process.env.USER || '', '-w'],
    ['-s', ARI_KEYCHAIN_SERVICE, '-w'], // account may differ from $USER
  ];
  for (const args of attempts) {
    try {
      const r = spawnSync('security', ['find-generic-password', ...args], { encoding: 'utf8' });
      const v = (r.stdout || '').replace(/\n$/, '').trim();
      if (r.status === 0 && v) return { key: v, service: ARI_KEYCHAIN_SERVICE };
    } catch { /* try the next shape */ }
  }
  return null;
}

export async function getAriToken(prefs) {
  const env = (process.env[SECRETS.ari.env] || '').trim();
  if (env) return { key: env, source: 'env' };
  // Preferred: read Ari's own login-keychain item directly. Nothing to copy,
  // nothing on disk, and it always reflects a regenerated token.
  const published = ariTokenFromKeychain();
  if (published) return { key: published.key, source: `ari keychain (${published.service})` };
  // A user-stored copy, if they chose to keep one.
  if (keychainAvailable()) {
    const k = keychainGet(SECRETS.ari.service);
    if (k) return { key: k, source: 'keychain' };
  }
  const f = await fileGet(SECRETS.ari.field);
  if (f) return { key: f, source: 'file' };
  return { key: null, source: null };
}

export async function setAriToken(secret, backend) {
  if (!secret || !secret.trim()) throw new Error('empty Ari API token');
  if (backend === 'keychain') {
    if (!keychainAvailable()) throw new Error('the OS keychain is not available on this platform');
    keychainSet(secret.trim(), SECRETS.ari.service);
    return 'keychain';
  }
  await fileSet(secret.trim(), SECRETS.ari.field);
  return 'file';
}

// Synchronous availability probe for the Ari token — mirrors keySource() in
// ai.mjs so `knox doctor` stays synchronous. Never returns the value.
export function ariTokenSource() {
  if (process.env.KNOX_AI_BIN) return 'stub';
  if ((process.env[SECRETS.ari.env] || '').trim()) return 'env';
  if (ariTokenFromKeychain()) return 'ari-keychain';
  if (keychainAvailable()) {
    try {
      const r = spawnSync('security', ['find-generic-password', '-s', SECRETS.ari.service, '-a', KEYCHAIN_ACCOUNT, '-w'], { encoding: 'utf8' });
      if (r.status === 0 && (r.stdout || '').trim()) return 'keychain';
    } catch { /* ignore */ }
  }
  try { if (JSON.parse(readFileSync(CREDENTIALS_PATH, 'utf8'))[SECRETS.ari.field]) return 'file'; } catch { /* ignore */ }
  return null;
}

// Clear stored keys from both backends (env is untouched — Knox does not own it).
export async function clearApiKey() {
  const cleared = [];
  if (keychainAvailable()) {
    const r = spawnSync('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT], { encoding: 'utf8' });
    if (r.status === 0) cleared.push('keychain');
  }
  try { const { rm } = await import('node:fs/promises'); await rm(CREDENTIALS_PATH, { force: true }); cleared.push('file'); } catch { /* ignore */ }
  return cleared;
}
