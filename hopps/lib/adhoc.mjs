// Ad-hoc installs: apps that never go through the App Store or TestFlight (configured under
// `adhoc.apps`), installed over the air from Hopps on your own iPhones and iPads.
//
//   • Enroll — open Hopps → Ad hoc on the device, tap "Register this device", install the small
//     profile it offers. iOS posts the device's UDID back (Apple's "Profile Service" flow) and the
//     profile removes itself. The device then waits in Pending until you approve it.
//   • Allow / remove — approving registers the UDID with your developer account (if it isn't
//     already) and adds it to Hopps' allow-list; removing takes it off the list. Either way every
//     app is re-signed. Devices registered for development aren't on the list until you allow them.
//   • Build (job kind `adhoc-build`, runs on the Mac) — archive (reused while the repo hasn't
//     changed), then an Ad Hoc profile per bundle with exactly the allowed devices, created through
//     the App Store Connect API with Rocket's key, then export → .ipa.
//   • Install — Hopps serves the itms-services manifest + .ipa. Only tailnet devices can reach it;
//     a NAS node mirrors the latest .ipa from the Mac so installs work while the Mac sleeps.
//
// Apple's limits: 100 devices per class (iPhone, iPad…) per membership year. Removing a device
// from the list does NOT free its slot, and a copy already installed keeps launching until its
// profile expires (a year from the build); later builds won't install on it.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile, readdir, rm, stat, rename, copyFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { all, get, exec, putSnapshot, now } from './db.mjs';
import { HOME_DIR, ROCKET_CONFIG, loadRocket, rocketKeyPath } from './config.mjs';
import { api as ascApi } from './collectors/asc.mjs';
import { log } from './brand.mjs';
import { safeIpaName } from './ipa-name.mjs';

const pexec = promisify(execFile);
export const DIR = join(HOME_DIR, 'adhoc');
const CACHE = join(homedir(), 'Library', 'Caches', 'Hopps', 'adhoc'); // in Caches, never a cloud-synced folder: codesign rejects their xattrs
const PROFILE_DIRS = [
  join(homedir(), 'Library', 'MobileDevice', 'Provisioning Profiles'),
  join(homedir(), 'Library', 'Developer', 'Xcode', 'UserData', 'Provisioning Profiles'),
];
const CLASSES = new Set(['IPHONE', 'IPAD', 'IPOD']);
const home = (p) => String(p || '').replace(/^~(?=\/|$)/, homedir());
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const xmlEsc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

// Apps on offer: added from the dashboard (adhoc/_meta/apps, replicated) plus any in adhoc.apps in config.
const listed = () => { const r = get(`SELECT json FROM snapshots WHERE source = 'adhoc' AND app = '_meta' AND key = 'apps'`); return r ? JSON.parse(r.json) : []; };
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
// Building a project runs its build scripts, so which project gets built comes only from files on this
// machine: adhoc.apps in config.json, else Rocket's app registry. A path in the stored list (sent by a
// browser, or replicated from a peer) is never used, nor is anything else that changes how it's signed.
function localProjects(cfg) {
  const out = new Map();
  try { for (const a of JSON.parse(readFileSync(ROCKET_CONFIG, 'utf8')).apps || []) if (a.xcodeproj) out.set(a.name, a.xcodeproj); } catch { /* no registry on this node */ }
  for (const a of cfg.adhoc?.apps || []) if (a.project) out.set(a.name, home(a.project));
  return out;
}
export const appsOf = (cfg) => {
  const local = localProjects(cfg);
  const out = new Map(listed().map((a) => [a.name, {
    name: a.name, scheme: a.scheme, removed: a.removed, project: local.get(a.name),
    ...(BUNDLE_ID.test(a.bundleId || '') ? { bundleId: a.bundleId } : {}),
    ...(/^[\w .-]+$/.test(a.configuration || '') ? { configuration: a.configuration } : {}),
  }]));
  for (const a of cfg.adhoc?.apps || []) if (!out.has(a.name)) out.set(a.name, { ...a, project: local.get(a.name), fromConfig: true });
  return [...out.values()].filter((a) => a.name && a.project && a.scheme && !a.removed);
};
// What to list/serve: configured apps (the Mac) plus any app with a build (a node that only mirrors).
export const appNames = (cfg) => { const gone = new Set(listed().filter((a) => a.removed).map((a) => a.name)); return [...new Set([...appsOf(cfg).map((a) => a.name), ...all(`SELECT app FROM snapshots WHERE source = 'adhoc' AND key = 'build'`).map((r) => r.app)])].filter((n) => !gone.has(n)); };

// Shared schemes, read from the project (fast — no package resolution). Prefer an iOS-looking one.
async function schemesOf(project) {
  const dir = join(project, 'xcshareddata', 'xcschemes');
  const names = existsSync(dir) ? (await readdir(dir)).filter((f) => f.endsWith('.xcscheme')).map((f) => f.slice(0, -9)) : [];
  return names;
}
function pickScheme(names, appName) {
  const n = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  return names.find((s) => /ios/i.test(s) && n(s).includes(n(appName))) || names.find((s) => n(s) === n(appName)) || names.find((s) => n(s).includes(n(appName)) && !/test|watch|widget|extension|mac|tv/i.test(s)) || names[0] || null;
}

// Rocket's apps (and their Xcode projects) that could be offered, for the "Add an app" picker.
export async function candidates(cfg) {
  const rc = await loadRocket();
  const have = new Set(appsOf(cfg).map((a) => a.name));
  const out = [];
  for (const a of rc.apps || []) {
    if (a.name === 'Archived' || have.has(a.name) || !a.xcodeproj || !existsSync(a.xcodeproj)) continue;
    const schemes = await schemesOf(a.xcodeproj);
    out.push({ name: a.name, project: a.xcodeproj, schemes, scheme: a.scheme || pickScheme(schemes, a.name) });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

export async function setApp(cfg, body) {
  const name = String(body.name || '').trim().slice(0, 60);
  if (!name || /[\/]/.test(name)) throw Object.assign(new Error('give the app a name'), { status: 400 });
  const list = listed().filter((a) => a.name !== name);
  if (body.remove) {
    putSnapshot('adhoc', '_meta', 'apps', [...list, { name, removed: true }]);
    return { ok: true };
  }
  const project = localProjects(cfg).get(name);
  if (!project) throw Object.assign(new Error(`${name} has no project on this Mac — add it to Rocket's registry or to adhoc.apps in ~/.hopps/config.json`), { status: 400 });
  if (body.project && home(String(body.project).trim()) !== project) throw Object.assign(new Error('the project path comes from this Mac\'s config, not from the request — edit adhoc.apps in ~/.hopps/config.json'), { status: 400 });
  if (!/\.xc(odeproj|workspace)$/.test(project) || !existsSync(project)) throw Object.assign(new Error(`no Xcode project at ${project}`), { status: 400 });
  const schemes = await schemesOf(project);
  const scheme = String(body.scheme || '').trim() || pickScheme(schemes, name);
  if (!scheme) throw Object.assign(new Error('no shared scheme found — name the scheme'), { status: 400 });
  const bundleId = String(body.bundleId || '').trim();
  if (bundleId && !BUNDLE_ID.test(bundleId)) throw Object.assign(new Error('bundle ID looks like com.example.app'), { status: 400 });
  putSnapshot('adhoc', '_meta', 'apps', [...list, { name, project, scheme, ...(bundleId ? { bundleId } : {}), ...(body.configuration ? { configuration: String(body.configuration) } : {}), addedAt: now() }]);
  return { ok: true, scheme, jobs: await queueBuilds(cfg, [name], { reason: 'added' }) };
}
const appCfg = (cfg, name) => {
  const a = appsOf(cfg).find((x) => x.name === name);
  if (!a) throw Object.assign(new Error(`${name} isn't an ad-hoc app (adhoc.apps in ~/.hopps/config.json)`), { status: 404 });
  return a;
};

// ---- state (replicated snapshots, so every node shows the same list) --------------------------
//   adhoc/_device/<udid> → { udid, name, product, version, serial, status, enrolledAt, ... }
//       status: pending (enrolled, waiting for you) | allowed | removed | rejected
//   adhoc/<App>/build    → the latest .ipa: version, build, file, size, sha256, node, devices…
const snap = (app, key) => { const r = get(`SELECT json, updated FROM snapshots WHERE source = 'adhoc' AND app = ? AND key = ?`, app, key); return r ? { ...JSON.parse(r.json), updated: r.updated } : null; };
export const deviceRows = () => all(`SELECT key, json FROM snapshots WHERE source = 'adhoc' AND app = '_device'`).map((r) => JSON.parse(r.json));
const putDevice = (d) => putSnapshot('adhoc', '_device', d.udid, { ...d, changed: now() });
export const buildOf = (name) => snap(name, 'build');
const classOf = (product) => (/^iPad/i.test(product || '') ? 'IPAD' : /^iPod/i.test(product || '') ? 'IPOD' : 'IPHONE');

// ---- App Store Connect -------------------------------------------------------------------------
let devCache = { at: 0, list: null };
export async function ascDevices({ fresh = false } = {}) {
  if (!fresh && devCache.list && Date.now() - devCache.at < 5 * 60_000) return devCache.list;
  const A = await ascApi();
  const out = [];
  let path = '/v1/devices?limit=200&filter[platform]=IOS&fields[devices]=name,udid,deviceClass,status,model,addedDate';
  for (let i = 0; path && i < 10; i++) {
    const r = await A.get(path);
    out.push(...(r.data || []).map((d) => ({ id: d.id, ...d.attributes })));
    path = r.links?.next ? r.links.next.replace(/^https:\/\/api\.appstoreconnect\.apple\.com/, '') : null;
  }
  devCache = { at: Date.now(), list: out.filter((d) => CLASSES.has(d.deviceClass)) };
  return devCache.list;
}

async function registerDevice(d) {
  const A = await ascApi();
  const existing = (await ascDevices({ fresh: true })).find((x) => x.udid.toLowerCase() === d.udid.toLowerCase());
  if (existing) {
    if (existing.status !== 'ENABLED') await A.patch(`/v1/devices/${existing.id}`, { data: { type: 'devices', id: existing.id, attributes: { status: 'ENABLED' } } });
    devCache.at = 0;
    return existing;
  }
  const name = String(d.name || d.product || 'iOS device').replace(/[^\p{L}\p{N} '’._-]/gu, '').slice(0, 50) || 'iOS device';
  const r = await A.post('/v1/devices', { data: { type: 'devices', attributes: { name, udid: d.udid, platform: 'IOS' } } });
  devCache.at = 0;
  log('adhoc', `registered ${name} (${d.udid}) with the developer account`);
  return { id: r.data.id, ...r.data.attributes };
}

// The Apple Distribution certificate whose private key is in this Mac's keychain.
async function distributionCert(A) {
  const { stdout } = await pexec('security', ['find-identity', '-v', '-p', 'codesigning']);
  const local = new Set([...stdout.matchAll(/\b([0-9A-F]{40})\b/g)].map((m) => m[1]));
  const r = await A.get('/v1/certificates?limit=200&fields[certificates]=name,certificateType,certificateContent,expirationDate,displayName');
  const certs = (r.data || []).filter((c) => ['DISTRIBUTION', 'IOS_DISTRIBUTION'].includes(c.attributes.certificateType) && Date.parse(c.attributes.expirationDate) > Date.now())
    .map((c) => ({ id: c.id, sha1: createHash('sha1').update(Buffer.from(c.attributes.certificateContent, 'base64')).digest('hex').toUpperCase(), name: c.attributes.name, expires: c.attributes.expirationDate }))
    .filter((c) => local.has(c.sha1))
    .sort((a, b) => b.expires.localeCompare(a.expires));
  if (!certs.length) throw new Error('no Apple Distribution certificate with its private key in this Mac\'s keychain');
  return certs[0];
}

async function bundleIdResource(A, identifier) {
  const r = await A.get(`/v1/bundleIds?filter[identifier]=${encodeURIComponent(identifier)}&limit=50&fields[bundleIds]=identifier,platform,name`);
  const hit = (r.data || []).find((b) => b.attributes.identifier === identifier);
  if (hit) return hit.id;
  // The archive step's automatic signing normally registers it; this is the fallback.
  const c = await A.post('/v1/bundleIds', { data: { type: 'bundleIds', attributes: { identifier, name: `Hopps ${identifier}`.replace(/[^A-Za-z0-9 ]/g, ' ').slice(0, 60), platform: 'IOS' } } })
    .catch((e) => { throw e.status === 409 ? new Error(`the App ID ${identifier} belongs to another developer team — set a Bundle ID override for this app (e.g. com.yourname.${identifier.split('.').pop()})`) : e; });
  log('adhoc', `registered App ID ${identifier}`);
  return c.data.id;
}

// One Ad Hoc profile per bundle, named so Hopps owns it. Reused while its devices, certificate and
// state still match and it has a month left; otherwise replaced. Installed where Xcode looks.
async function adhocProfile(A, { identifier, cert, deviceIds, append }) {
  const name = `Hopps Ad Hoc ${identifier}`;
  const r = await A.get(`/v1/profiles?filter[name]=${encodeURIComponent(name)}&filter[profileType]=IOS_APP_ADHOC&limit=20&fields[profiles]=name,profileState,expirationDate,uuid,profileContent`);
  const want = [...deviceIds].sort().join(',');
  // Relationships fetched on their own: `include` caps related devices at 50 per profile.
  const ids = async (path) => { const out = []; for (let next = path, i = 0; next && i < 10; i++) { const j = await A.get(next); out.push(...(j.data || []).map((x) => x.id)); next = j.links?.next?.replace(/^https:\/\/api\.appstoreconnect\.apple\.com/, ''); } return out; };
  for (const p of r.data || []) {
    const devs = (await ids(`/v1/profiles/${p.id}/devices?limit=200&fields[devices]=udid`)).sort().join(',');
    const certs = await ids(`/v1/profiles/${p.id}/certificates?limit=50&fields[certificates]=name`);
    const ok = p.attributes.name === name && p.attributes.profileState === 'ACTIVE' && devs === want && certs.includes(cert.id)
      && Date.parse(p.attributes.expirationDate) - Date.now() > 30 * 864e5;
    if (ok) return install(p.attributes);
    await A.del(`/v1/profiles/${p.id}`);
    append(`replaced profile ${name} (${p.attributes.profileState}, devices or certificate changed)\n`);
  }
  const bid = await bundleIdResource(A, identifier);
  const c = await A.post('/v1/profiles', { data: { type: 'profiles', attributes: { name, profileType: 'IOS_APP_ADHOC' }, relationships: {
    bundleId: { data: { type: 'bundleIds', id: bid } },
    certificates: { data: [{ type: 'certificates', id: cert.id }] },
    devices: { data: deviceIds.map((id) => ({ type: 'devices', id })) },
  } } });
  append(`created profile ${name} for ${deviceIds.length} device(s)\n`);
  return install(c.data.attributes);

  async function install(attrs) {
    const buf = Buffer.from(attrs.profileContent, 'base64');
    for (const d of PROFILE_DIRS) { await mkdir(d, { recursive: true }); await writeFile(join(d, `${attrs.uuid}.mobileprovision`), buf); }
    return { uuid: attrs.uuid, expires: attrs.expirationDate };
  }
}

// ---- build job ---------------------------------------------------------------------------------
// Skipping Xcode's trust checks lets any package's macros and plugins run during a build, so it's
// opt-in, from this Mac's config only: adhoc.skipPackageValidation, or the same on an adhoc.apps entry.
export function validationFlags(cfg, name) {
  const own = (cfg.adhoc?.apps || []).find((x) => x.name === name);
  return cfg.adhoc?.skipPackageValidation === true || own?.skipPackageValidation === true ? ['-skipMacroValidation', '-skipPackagePluginValidation'] : [];
}

function runLogged(cmd, args, { cwd, append, timeoutMs = 90 * 60_000 }) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, NSUnbufferedIO: 'YES' } });
    let tail = '';
    const keep = (b) => { tail = (tail + b.toString()).slice(-20_000); };
    p.stdout.on('data', keep); p.stderr.on('data', keep);
    const t = setTimeout(() => p.kill('SIGTERM'), timeoutMs);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => {
      clearTimeout(t);
      // xcodebuild is chatty; keep the errors and the verdict.
      const notable = tail.split('\n').filter((l) => /error:|warning: .*(sign|profile)|\*\* .* (SUCCEEDED|FAILED) \*\*|Exported|requires a provisioning profile/i.test(l)).slice(-40).join('\n');
      append(`$ ${basename(cmd)} ${args.find((a) => /^-?(archive|exportArchive)$/.test(a)) || ''} → exit ${code}\n${notable ? `${notable}\n` : ''}`);
      if (code === 0) resolve(tail); else reject(new Error(`${basename(cmd)} exited ${code}:\n${tail.split('\n').slice(-25).join('\n')}`));
    });
  });
}

async function plistValue(file, key) {
  const { stdout } = await pexec('plutil', ['-extract', key, 'raw', '-o', '-', file]).catch(() => ({ stdout: '' }));
  return stdout.trim();
}

// Every bundle in the archive that needs a profile: the app plus its extensions.
async function bundlesIn(appPath) {
  const out = [{ path: appPath, id: await plistValue(join(appPath, 'Info.plist'), 'CFBundleIdentifier') }];
  for (const sub of ['PlugIns', 'Extensions']) {
    const dir = join(appPath, sub);
    if (!existsSync(dir)) continue;
    for (const f of await readdir(dir)) if (f.endsWith('.appex')) out.push({ path: join(dir, f), id: await plistValue(join(dir, f, 'Info.plist'), 'CFBundleIdentifier') });
  }
  // An embedded Watch app (Watch/*.app) and its own extensions are signed bundles too: exporting without a
  // profile for each fails ("MyAppWatch.app requires a provisioning profile").
  const watch = join(appPath, 'Watch');
  if (existsSync(watch)) for (const f of await readdir(watch)) if (f.endsWith('.app')) out.push(...(await bundlesIn(join(watch, f))));
  return out.filter((b) => b.id);
}

async function repoState(dir) {
  const git = async (...a) => (await pexec('git', a, { cwd: dir, maxBuffer: 64 << 20 })).stdout.trim();
  const head = await git('rev-parse', 'HEAD').catch(() => 'nogit');
  const dirty = await git('status', '--porcelain', '--untracked-files=no').catch(() => '');
  const diff = dirty ? await git('diff', 'HEAD').catch(() => dirty) : '';
  return { head, dirty: Boolean(dirty), key: `${head}:${createHash('sha256').update(diff).digest('hex').slice(0, 16)}` };
}

export async function buildJob(cfg, job, { setStatus, append }) {
  const a = appCfg(cfg, job.app);
  const opts = JSON.parse(job.prompt || '{}');
  const rc = await loadRocket();
  const keyPath = rocketKeyPath(rc);
  const own = (cfg.adhoc?.apps || []).find((x) => x.name === a.name); // this Mac's config.json only
  const team = own?.team || cfg.adhoc?.teamId;
  if (!team) throw new Error('set adhoc.teamId (your Apple team ID) in ~/.hopps/config.json');
  const project = home(a.project);
  if (!existsSync(project)) throw new Error(`no project at ${project}`);
  const repoDir = (await pexec('git', ['rev-parse', '--show-toplevel'], { cwd: join(project, '..') }).catch(() => ({ stdout: join(project, '..') }))).stdout.trim();
  const work = join(CACHE, slug(a.name));
  await mkdir(work, { recursive: true });
  const archive = join(work, `${slug(a.name)}.xcarchive`);
  const auth = keyPath && rc.ascKeyId && rc.ascIssuerId ? ['-authenticationKeyPath', keyPath, '-authenticationKeyID', rc.ascKeyId, '-authenticationKeyIssuerID', rc.ascIssuerId] : [];

  // 1. Who may install: the allow-list, each registered with the developer account.
  const allowed = deviceRows().filter((d) => d.status === 'allowed');
  if (!allowed.length) throw new Error('no devices are allowed yet — enroll or allow one under Ad hoc');
  const regs = [];
  for (const d of allowed) regs.push(await registerDevice(d));
  append(`devices: ${allowed.map((d) => d.name || d.udid).join(', ')}\n`);

  // 2. Archive — skipped when the checkout hasn't changed since the last one (a device change
  //    only needs a re-sign).
  const state = await repoState(repoDir);
  // A bundle-ID override (the project's own ID belongs to another team, say) changes what's built.
  if (a.bundleId) state.key += `:${a.bundleId}`;
  const metaFile = join(work, 'archive.json');
  const prev = existsSync(metaFile) ? JSON.parse(await readFile(metaFile, 'utf8')) : null;
  if (opts.clean || !prev || prev.key !== state.key || !existsSync(archive)) {
    setStatus({ summary: `Archiving ${a.name}…` });
    await rm(archive, { recursive: true, force: true });
    await runLogged('xcodebuild', [project.endsWith('.xcworkspace') ? '-workspace' : '-project', project, '-scheme', a.scheme, '-configuration', a.configuration || 'Release',
      '-destination', 'generic/platform=iOS', '-archivePath', archive, '-derivedDataPath', join(work, 'DerivedData'),
      '-allowProvisioningUpdates', ...auth, ...validationFlags(cfg, a.name),
      `DEVELOPMENT_TEAM=${team}`, 'CODE_SIGN_STYLE=Automatic', ...(a.bundleId ? [`PRODUCT_BUNDLE_IDENTIFIER=${a.bundleId}`] : []), 'archive'], { cwd: repoDir, append });
    await writeFile(metaFile, JSON.stringify({ ...state, at: now() }));
  } else append(`archive reused (${state.head.slice(0, 7)}${state.dirty ? ' + local changes' : ''} unchanged)\n`);

  const appsDir = join(archive, 'Products', 'Applications');
  const appName = (await readdir(appsDir)).find((f) => f.endsWith('.app'));
  if (!appName) throw new Error('the archive has no .app (wrong scheme?)');
  const appPath = join(appsDir, appName);
  const bundles = await bundlesIn(appPath);

  // 3. Profiles with exactly the allowed devices.
  setStatus({ summary: `Signing ${a.name} for ${allowed.length} device(s)…` });
  const A = await ascApi();
  const cert = await distributionCert(A);
  const profiles = {};
  let expires = null;
  for (const b of bundles) {
    const p = await adhocProfile(A, { identifier: b.id, cert, deviceIds: regs.map((r) => r.id), append });
    profiles[b.id] = p.uuid;
    if (!expires || p.expires < expires) expires = p.expires;
  }

  // 4. Export.
  const exportDir = join(work, 'export');
  await rm(exportDir, { recursive: true, force: true });
  const optsPlist = join(work, 'ExportOptions.plist');
  await writeFile(optsPlist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>release-testing</string>
  <key>teamID</key><string>${xmlEsc(team)}</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>${cert.sha1}</string>
  <key>provisioningProfiles</key><dict>${Object.entries(profiles).map(([id, uuid]) => `<key>${xmlEsc(id)}</key><string>${uuid}</string>`).join('')}</dict>
  <key>thinning</key><string>&lt;none&gt;</string>
  <key>compileBitcode</key><false/>
  <key>stripSwiftSymbols</key><true/>
</dict></plist>
`);
  setStatus({ summary: `Exporting ${a.name}…` });
  await runLogged('xcodebuild', ['-exportArchive', '-archivePath', archive, '-exportOptionsPlist', optsPlist, '-exportPath', exportDir], { cwd: work, append });
  const ipa = (await readdir(exportDir)).find((f) => f.endsWith('.ipa'));
  if (!ipa) throw new Error('export produced no .ipa');

  // 5. Publish.
  const info = join(appPath, 'Info.plist');
  const version = await plistValue(info, 'CFBundleShortVersionString');
  const build = await plistValue(info, 'CFBundleVersion');
  const title = (await plistValue(info, 'CFBundleDisplayName')) || (await plistValue(info, 'CFBundleName')) || a.name;
  const outDir = join(DIR, slug(a.name));
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  const file = `${slug(a.name)}-${version}-${build}-${Date.now().toString(36)}.ipa`.replace(/[^\w.-]/g, '_');
  await copyFile(join(exportDir, ipa), join(outDir, file));
  const { size } = await stat(join(outDir, file));
  const sha256 = await hashFile(join(outDir, file));
  await prune(outDir, file);
  const rec = {
    app: a.name, title, bundleId: bundles[0].id, version, build, file, size, sha256, node: cfg.mesh?.node || null,
    builtAt: now(), commit: state.head, dirty: state.dirty, profileExpires: expires,
    devices: allowed.map((d) => d.udid), deviceNames: allowed.map((d) => d.name || d.product || d.udid),
  };
  putSnapshot('adhoc', a.name, 'build', rec);
  append(`published ${file} (${(size / 1048576).toFixed(1)} MB) — ${title} ${version} (${build})\n`);
  setStatus({ status: 'done', summary: `${title} ${version} (${build}) ready to install on ${allowed.length} device(s)` });
  (await import('./notify.mjs')).notify({ type: 'adhoc', title: `${title} ${version} is ready`, body: `Ad-hoc build for ${allowed.length} device(s) — install from Hopps → Ad hoc`, url: '/#/adhoc', key: `adhoc-build:${a.name}:${version}:${build}:${sha256.slice(0, 12)}` });
}

async function hashFile(p) {
  const h = createHash('sha256');
  await pipeline(createReadStream(p), h);
  return h.digest('hex');
}
async function prune(dir, keep) {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.ipa') && f !== keep);
  // Keep one previous build so an install that's mid-download when a new one lands still finishes.
  const withTime = await Promise.all(files.map(async (f) => ({ f, t: (await stat(join(dir, f))).mtimeMs })));
  for (const { f } of withTime.sort((a, b) => b.t - a.t).slice(1)) await rm(join(dir, f), { force: true });
}

// Queue a build for every app (or one), skipping apps that already have one waiting.
export async function queueBuilds(cfg, names, { reason = '', clean = false } = {}) {
  const { enqueue } = await import('./jobs.mjs');
  const ids = [];
  for (const n of names || appsOf(cfg).map((a) => a.name)) {
    appCfg(cfg, n);
    // Idempotent: one build per app in flight. A re-request (a rebuild tap, an agent re-POSTing)
    // while one is queued or running returns that job. A device change can still queue ONE build
    // behind a running one, since the running build signed for the old device list.
    const deviceChange = / (allowed|removed)$/.test(reason);
    const waiting = get(`SELECT id FROM jobs WHERE kind = 'adhoc-build' AND app = ? AND status IN (${deviceChange ? "'queued'" : "'queued','running'"}) ORDER BY id DESC LIMIT 1`, n);
    if (waiting && !deviceChange) log('adhoc', `${n}: build #${waiting.id} already in flight — not queuing another (${reason || 'request'})`);
    ids.push(waiting ? waiting.id : enqueue('adhoc-build', { app: n, title: `Ad-hoc build: ${n}${reason ? ` — ${reason}` : ''}`, prompt: JSON.stringify({ clean }) }));
  }
  return ids;
}

// ---- dashboard API ----------------------------------------------------------------------------
export async function overview(cfg) {
  let asc = null, ascError = null;
  try { asc = await ascDevices(); } catch (e) { ascError = e.message; }
  const rows = deviceRows();
  const byUdid = new Map(rows.map((d) => [d.udid.toLowerCase(), d]));
  const devices = rows.filter((d) => d.status !== 'rejected').map((d) => {
    const reg = asc?.find((x) => x.udid.toLowerCase() === d.udid.toLowerCase());
    return { ...d, registered: reg ? reg.status : null, deviceClass: reg?.deviceClass || classOf(d.product), model: reg?.model || d.product, ascName: reg?.name || null };
  });
  // Registered with the developer account but never put on Hopps' list.
  for (const r of asc || []) if (!byUdid.has(r.udid.toLowerCase())) devices.push({ udid: r.udid, name: r.name, status: 'available', registered: r.status, deviceClass: r.deviceClass, model: r.model, addedDate: r.addedDate });
  const order = { pending: 0, allowed: 1, available: 2, removed: 3 };
  devices.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || String(a.name).localeCompare(String(b.name)));
  const used = (cls) => (asc || []).filter((d) => d.deviceClass === cls).length;
  const allowedSet = new Set(rows.filter((d) => d.status === 'allowed').map((d) => d.udid));
  return {
    apps: appNames(cfg).map((name) => ({ name })).map((a) => {
      const b = buildOf(a.name);
      const stale = b ? [...allowedSet].some((u) => !b.devices.includes(u)) || b.devices.some((u) => !allowedSet.has(u)) : false;
      const job = get(`SELECT id, status, summary, error, updated FROM jobs WHERE kind = 'adhoc-build' AND app = ? ORDER BY id DESC LIMIT 1`, a.name);
      const conf = appsOf(cfg).find((x) => x.name === a.name);
      return { name: a.name, scheme: conf?.scheme || null, bundleIdOverride: conf?.bundleId || null, project: conf?.project || null, fromConfig: Boolean(conf?.fromConfig), build: b, local: b && safeIpaName(b.file) ? existsSync(join(DIR, slug(a.name), b.file)) : false, stale, job };
    }),
    devices, ascError,
    slots: { IPHONE: used('IPHONE'), IPAD: used('IPAD'), limit: 100 },
  };
}

export async function deviceAction(cfg, udid, body) {
  udid = String(udid || '').trim();
  if (!/^[0-9A-Fa-f-]{24,40}$/.test(udid)) throw Object.assign(new Error('not a UDID'), { status: 400 });
  const cur = deviceRows().find((d) => d.udid.toLowerCase() === udid.toLowerCase());
  const base = cur || { udid, name: body.name || null, product: body.product || null, enrolledAt: null };
  const name = String(body.name ?? base.name ?? '').trim().slice(0, 50) || base.name;
  if (body.action === 'allow') {
    const reg = await registerDevice({ ...base, name });
    putDevice({ ...base, name: name || reg.name, status: 'allowed', allowedAt: now() });
    return { ok: true, jobs: await queueBuilds(cfg, null, { reason: `${name || 'a device'} allowed` }) };
  }
  if (body.action === 'remove') {
    putDevice({ ...base, status: 'removed', removedAt: now() });
    return { ok: true, jobs: cur?.status === 'allowed' ? await queueBuilds(cfg, null, { reason: `${name || 'a device'} removed` }) : [] };
  }
  if (body.action === 'reject') { putDevice({ ...base, status: 'rejected' }); return { ok: true }; }
  if (body.action === 'rename') {
    if (!cur) throw Object.assign(new Error('unknown device'), { status: 404 });
    putDevice({ ...cur, name });
    return { ok: true };
  }
  throw Object.assign(new Error('action is allow, remove, reject or rename'), { status: 400 });
}

// ---- enrollment (Apple's Profile Service) -------------------------------------------------------
const challenges = new Map(); // challenge → expiry (this node only: the device posts back to the same host)

export function enrollProfile(base) {
  for (const [k, t] of challenges) if (t < Date.now()) challenges.delete(k);
  while (challenges.size >= 100) challenges.delete(challenges.keys().next().value); // oldest first
  const ch = randomBytes(16).toString('hex');
  challenges.set(ch, Date.now() + 60 * 60_000);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>PayloadContent</key><dict>
    <key>URL</key><string>${xmlEsc(`${base}/adhoc/enroll/${ch}`)}</string>
    <key>DeviceAttributes</key><array><string>UDID</string><string>PRODUCT</string><string>VERSION</string><string>SERIAL</string><string>DEVICE_NAME</string></array>
    <key>Challenge</key><string>${ch}</string>
  </dict>
  <key>PayloadOrganization</key><string>Hopps</string>
  <key>PayloadDisplayName</key><string>Hopps device registration</string>
  <key>PayloadDescription</key><string>Sends this device's identifier to your Hopps so it can be allowed to install your ad-hoc apps. Nothing stays installed.</string>
  <key>PayloadVersion</key><integer>1</integer>
  <key>PayloadUUID</key><string>${randomUUID().toUpperCase()}</string>
  <key>PayloadIdentifier</key><string>dev.ark.hopps.enroll</string>
  <key>PayloadType</key><string>Profile Service</string>
</dict></plist>
`;
}

// iOS posts a CMS-signed (not encrypted) plist; the XML sits verbatim inside the DER.
export function parseEnrollment(buf) {
  const s = buf.toString('latin1');
  const start = s.indexOf('<?xml'), end = s.indexOf('</plist>');
  if (start < 0 || end < 0) throw Object.assign(new Error('no device attributes in the request'), { status: 400 });
  const xml = Buffer.from(s.slice(start, end + 8), 'latin1').toString('utf8');
  const out = {};
  for (const m of xml.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)) out[m[1]] = m[2].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  return out;
}

export function acceptEnrollment(challenge, buf) {
  const exp = challenges.get(challenge);
  if (!exp || exp < Date.now()) throw Object.assign(new Error('this registration link expired — download the profile again'), { status: 410 });
  const a = parseEnrollment(buf);
  if (a.CHALLENGE && a.CHALLENGE !== challenge) throw Object.assign(new Error('challenge mismatch'), { status: 400 });
  if (!/^[0-9A-Fa-f-]{24,40}$/.test(a.UDID || '')) throw Object.assign(new Error('no UDID'), { status: 400 });
  challenges.delete(challenge);
  const cur = deviceRows().find((d) => d.udid.toLowerCase() === a.UDID.toLowerCase());
  const d = { ...(cur || {}), udid: a.UDID, name: cur?.name || a.DEVICE_NAME || a.PRODUCT, product: a.PRODUCT, version: a.VERSION, serial: a.SERIAL || null, enrolledAt: now(),
    status: cur?.status === 'allowed' ? 'allowed' : 'pending' };
  putDevice(d);
  log('adhoc', `enrollment: ${d.name} ${d.product} iOS ${d.version} → ${d.status}`);
  if (d.status === 'pending') import('./notify.mjs').then((m) => m.notify({ type: 'adhoc', title: 'Device wants ad-hoc installs', body: `${d.name} (${d.product}) — approve it in Hopps → Ad hoc`, url: '/#/adhoc', key: `adhoc-device:${d.udid}:${Date.now()}` })).catch(() => {});
  return d;
}

// ---- serving ------------------------------------------------------------------------------------
export function manifest(cfg, name, base) {
  const b = buildOf(name);
  if (!b) throw Object.assign(new Error('no build yet'), { status: 404 });
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
  <key>assets</key><array><dict>
    <key>kind</key><string>software-package</string>
    <key>url</key><string>${xmlEsc(`${base}/adhoc/${encodeURIComponent(name)}/${b.file}`)}</string>
  </dict></array>
  <key>metadata</key><dict>
    <key>bundle-identifier</key><string>${xmlEsc(b.bundleId)}</string>
    <key>bundle-version</key><string>${xmlEsc(b.version)}</string>
    <key>kind</key><string>software</string>
    <key>title</key><string>${xmlEsc(b.title)}</string>
  </dict>
</dict></array></dict></plist>
`;
}

// The current build's .ipa or the one kept before it — a bare file name, never a path.
export function ipaPath(name, file) {
  if (!safeIpaName(file)) return null;
  const p = join(DIR, slug(name), file);
  return existsSync(p) ? p : null;
}

// ---- mesh mirror: a node without Xcode keeps a copy of each latest .ipa ------------------------
let syncing = false;
export async function mirror(cfg, download) {
  if (syncing) return;
  syncing = true;
  try {
    for (const a of appNames(cfg).map((name) => ({ name }))) {
      const b = buildOf(a.name);
      if (!b || !b.node || b.node === cfg.mesh?.node) continue;
      // The name comes from a peer: never a path. And only a configured peer is asked for it.
      if (!safeIpaName(b.file) || !(cfg.mesh?.peers || []).some((p) => p.name === b.node)) { log('adhoc', `${a.name}: ignored a build record with a bad file name or unknown node`); continue; }
      const dir = join(DIR, slug(a.name));
      const dest = join(dir, b.file);
      if (existsSync(dest)) continue;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = `${dest}.part`;
      await download(b.node, `/api/mesh/adhoc/${encodeURIComponent(a.name)}/${b.file}`, tmp);
      if (await hashFile(tmp) !== b.sha256) { await rm(tmp, { force: true }); throw new Error(`${a.name}: mirrored .ipa failed its checksum`); }
      await rename(tmp, dest);
      await prune(dir, b.file);
      log('adhoc', `mirrored ${b.file} from ${b.node}`);
    }
  } finally { syncing = false; }
}

export async function streamFile(res, path, type, headOnly = false) {
  const { size } = await stat(path);
  res.writeHead(200, { 'content-type': type, 'content-length': size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  if (headOnly) return res.end();
  await pipeline(createReadStream(path), res);
}
