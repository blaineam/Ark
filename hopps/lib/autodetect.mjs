// Fill in everything Hopps can learn on its own, so `hopps setup` only asks for
// what's genuinely missing. Never overwrites a value you set; never prints secrets.
//   • ASC key, app registry          ← ~/.rocket/config.json (used in place, not copied)
//   • search keywords                ← each app's appstore-metadata.md "## keywords" (Rocket's file)
//   • Play package names             ← android/app/build.gradle(.kts) applicationId, or Rocket's app.play
//   • Microsoft Store IDs            ← Rocket's app.ms.appId
//   • name aliases                   ← the aliasSources folders ("MyApp Helper" → MyApp)
//   • Play/MS/Cloudflare secrets     ← the env vars Rocket and CI already use, when present
import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadRocket, getSecret, setSecret } from './config.mjs';

const run = promisify(execFile);

async function repoRoot(dir) {
  try { return (await run('git', ['rev-parse', '--show-toplevel'], { cwd: dir })).stdout.trim(); } catch { return dir; }
}

async function keywordsFor(dir) {
  for (const f of ['appstore-metadata.md', 'appstore-metadata.en-US.md']) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    const m = (await readFile(p, 'utf8')).match(/^## keywords\s*\n([^\n#]+)/m);
    if (m) return m[1].split(',').map((x) => x.trim()).filter(Boolean);
  }
  return [];
}

async function playPackage(dir) {
  const root = await repoRoot(dir);
  for (const base of [dir, root, dirname(dir)]) {
    for (const f of ['android/app/build.gradle.kts', 'android/app/build.gradle', 'app/build.gradle.kts']) {
      const p = join(base, f);
      if (!existsSync(p)) continue;
      const m = (await readFile(p, 'utf8')).match(/applicationId\s*=?\s*"([\w.]+)"/);
      if (m) return m[1];
    }
  }
  return null;
}

// Every `name: "…"` in the .swift files of the configured aliasSources folders.
export async function aliasNames(sources, appsRoot) {
  const names = new Set();
  for (const s of sources || []) {
    const dir = resolve(appsRoot || homedir(), String(s).replace(/^~(?=\/|$)/, homedir()));
    if (!existsSync(dir)) continue;
    for (const f of await readdir(dir)) {
      if (!f.endsWith('.swift')) continue;
      for (const m of (await readFile(join(dir, f), 'utf8')).matchAll(/name:\s*"([^"]+)"/g)) names.add(m[1]);
    }
  }
  return [...names];
}

export async function autodetect(cfg, { log = () => {} } = {}) {
  const rc = await loadRocket();
  const found = [];
  const appsRoot = rc.appsRoot || (rc.apps?.[0]?.dir ? dirname(dirname(rc.apps[0].dir)) : null);
  const listed = await aliasNames(cfg.aliasSources, appsRoot);
  for (const a of rc.apps || []) {
    if (a.name === 'Archived') continue;
    const x = (cfg.apps[a.name] ||= {});
    if (!x.keywords?.length && a.dir) {
      const kw = await keywordsFor(a.dir);
      // App Store keyword fields are ~15 terms; each search costs a paced request, so take the lead terms.
      if (kw.length) { x.keywords = kw.slice(0, cfg.keywordLimit || 5); found.push(`${a.name}: ${x.keywords.length} keywords`); }
    }
    if (!x.play?.packageName) {
      const pkg = a.play?.packageName || (a.dir ? await playPackage(a.dir) : null);
      if (pkg) { x.play = { packageName: pkg }; found.push(`${a.name}: Play ${pkg}`); }
    }
    if (!x.ms?.appId && a.ms?.appId) { x.ms = { appId: a.ms.appId }; found.push(`${a.name}: MS ${a.ms.appId}`); }
    const alias = listed.filter((n) => n !== a.name && n.toLowerCase() !== a.name.toLowerCase() && n.toLowerCase().startsWith(a.name.toLowerCase()));
    if (alias.length && !x.aliases?.length) { x.aliases = alias; found.push(`${a.name}: alias ${alias.join(', ')}`); }
    if (!x.play?.serviceAccountPath && a.play?.serviceAccountPath) cfg.play.serviceAccountPath = a.play.serviceAccountPath;
  }
  // Secrets from the environment Rocket/CI use, only when the keychain is empty.
  const env = process.env;
  const fromEnv = [
    ['play-service-account', env.PLAY_SERVICE_ACCOUNT_JSON || cfg.play?.serviceAccountPath],
    ['ms-client-secret', env.MS_CLIENT_SECRET || env.STORE_CLIENT_SECRET],
    ['cloudflare-token', env.CLOUDFLARE_API_TOKEN || env.CF_API_TOKEN],
  ];
  for (const [acct, v] of fromEnv) {
    if (v && !(await getSecret(acct))) { await setSecret(acct, v); found.push(`keychain ← ${acct} (from environment)`); }
  }
  if (!cfg.ms.tenantId && (env.MS_TENANT_ID || env.STORE_TENANT_ID)) { cfg.ms.tenantId = env.MS_TENANT_ID || env.STORE_TENANT_ID; found.push('MS tenant (env)'); }
  if (!cfg.ms.clientId && (env.MS_CLIENT_ID || env.STORE_CLIENT_ID)) { cfg.ms.clientId = env.MS_CLIENT_ID || env.STORE_CLIENT_ID; found.push('MS client (env)'); }
  for (const f of found) log(f);
  return found;
}
