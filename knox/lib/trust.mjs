// Knox — which config files may run. A knox.config.mjs is JavaScript: importing it runs it with
// the user's full rights, and Knox's whole job is to read code that may be hostile. So a config is
// imported only when the user has trusted it:
//
//   • it is a bundled profile (ships with Knox)
//   • its project is in the user's registry (`knox init <project> --root <path>`)
//   • its exact contents were trusted before (SHA-256, remembered on first use)
//   • it is under a folder the user trusted (`knox trust --dir <folder>`)
//   • this run opted in: --trust-config (remembered), or KNOX_TRUST_CONFIG=1 (CI; not remembered)

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { isInside } from './guard.mjs';

const storePath = (configDir) => join(configDir, 'trusted-configs.json');
const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
const hashOf = async (p) => createHash('sha256').update(await readFile(p)).digest('hex');

export async function loadTrust(configDir) {
  try {
    const j = JSON.parse(await readFile(storePath(configDir), 'utf8'));
    return { files: j.files || {}, dirs: j.dirs || [] };
  } catch { return { files: {}, dirs: [] }; }
}

async function saveTrust(configDir, store) {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const tmp = `${storePath(configDir)}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, storePath(configDir));
}

export async function trustFile(configDir, path) {
  const store = await loadTrust(configDir);
  store.files[real(path)] = await hashOf(path);
  await saveTrust(configDir, store);
}

export async function trustDir(configDir, dir) {
  const store = await loadTrust(configDir);
  const d = real(dir);
  if (!store.dirs.includes(d)) store.dirs.push(d);
  await saveTrust(configDir, store);
  return d;
}

// Why this config may run, or null when it may not (yet).
export async function trustReason(path, { configDir, profilesDir, prefs = {} }) {
  const file = real(path);
  if (isInside(real(profilesDir), file)) return 'bundled profile';
  for (const p of Object.values(prefs.projects || {})) {
    const registered = p.configPath || (p.root ? join(p.root, 'knox.config.mjs') : null);
    if (registered && real(registered) === file) return 'registered project';
  }
  const store = await loadTrust(configDir);
  if (store.files[file] && store.files[file] === await hashOf(file)) return 'trusted contents';
  if (store.dirs.some((d) => isInside(d, file))) return 'trusted folder';
  return null;
}

// Throw unless `path` may be imported. `confirm(question)` is given only on an interactive terminal.
export async function assertTrusted(path, { configDir, profilesDir, prefs, trustConfig = false, confirm, env = process.env }) {
  if (await trustReason(path, { configDir, profilesDir, prefs })) return;
  if (trustConfig) { await trustFile(configDir, path); return; }
  if (env.KNOX_TRUST_CONFIG === '1') return;
  const changed = !!(await loadTrust(configDir)).files[real(path)];
  if (confirm) {
    const yes = await confirm(`${real(path)} ${changed ? 'has CHANGED since you trusted it' : 'is not trusted yet'}. It is code, and runs with your full rights. Trust it?`);
    if (yes) { await trustFile(configDir, path); return; }
  }
  throw new Error(
    `untrusted config${changed ? ' (changed since you trusted it)' : ''}: ${real(path)}\n` +
    '  A knox.config.mjs is code that runs with your full rights. Read it first, then:\n' +
    '    knox trust <that file>            trust these exact contents\n' +
    '    knox trust --dir <folder>         trust every config under a folder of your own repos\n' +
    '    knox audit … --trust-config       trust it for this and later runs (CI: KNOX_TRUST_CONFIG=1)\n' +
    '  To audit code you do NOT trust, skip its config: knox audit --no-config --root <repo>',
  );
}
