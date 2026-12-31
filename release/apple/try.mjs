#!/usr/bin/env node
// Puts what is on this Mac right now on your own devices, for trying a change without waiting for the pipeline.
//
//   try.mjs                     every connected iPhone, iPad, Apple TV and Vision Pro, and this Mac, as far as the app runs there
//   try.mjs ios                 one or more of ios, macos, tvos, visionos
//   try.mjs --device "My iPad"  one device, by its name
//   try.mjs --list              which devices it would use
//
// Run it in the app's folder. It reads "apple" in .release.json: project, scheme, prepare. It makes a development build (Debug) and
// knows nothing about the store: no archive, no distribution signing, no upload, no tag. Releases are made by a tag, on GitHub.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const KIND = { ios: ['IOS', 'iOS', 'Debug-iphoneos'], macos: ['MAC_OS', 'macOS', 'Debug'], tvos: ['TV_OS', 'tvOS', 'Debug-appletvos'], visionos: ['VISION_OS', 'visionOS', 'Debug-xros'] };

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error || r.status !== 0) throw new Error(`${cmd} ${args[0]} did not work${r.error ? `: ${r.error.message}` : ''}`);
  return r.stdout;
};

function connected() {
  const dir = mkdtempSync(join(tmpdir(), 'devices-'));
  try {
    run('xcrun', ['devicectl', 'list', 'devices', '--quiet', '--json-output', join(dir, 'd.json')], { stdio: ['ignore', 'ignore', 'inherit'] });
    return JSON.parse(readFileSync(join(dir, 'd.json'), 'utf8')).result.devices
      .filter((d) => d.connectionProperties?.pairingState === 'paired' && d.connectionProperties?.tunnelState !== 'unavailable')
      .map((d) => ({ id: d.identifier, name: d.deviceProperties?.name ?? d.identifier, kind: { iOS: 'ios', iPadOS: 'ios', tvOS: 'tvos', visionOS: 'visionos', xrOS: 'visionos' }[d.hardwareProperties?.platform] }))
      .filter((d) => d.kind);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function suiteEnv() {
  const root = join(HERE, '../../MillerSuite'), tmp = mkdtempSync(join(tmpdir(), 'suite-'));
  const env = { MILLER_SUITE_PATH: resolve(root), MILLER_SUITE_REGISTRY: process.env.MILLER_SUITE_REGISTRY, MILLER_SUITE_ROOT_CERT: process.env.MILLER_SUITE_ROOT_CERT };
  if (!env.MILLER_SUITE_REGISTRY) {
    env.MILLER_SUITE_REGISTRY = join(tmp, 'registry.json'); writeFileSync(env.MILLER_SUITE_REGISTRY, '{}');
    console.log('No suite plans in this build: MILLER_SUITE_REGISTRY is not set to the private registry file.');
  }
  if (!env.MILLER_SUITE_ROOT_CERT) {
    run('bash', [join(root, 'Scripts/fetch-apple-root.sh')], { stdio: ['ignore', 'ignore', 'inherit'] });
    env.MILLER_SUITE_ROOT_CERT = join(root, 'Sources/MillerSuite/Resources/AppleRootCA-G3.cer');
  }
  return { env, done: () => rmSync(tmp, { recursive: true, force: true }) };
}

const of = (v, platform) => (v && typeof v === 'object' ? v[platform] : v);

/** The app among everything a build leaves behind, and what it calls itself. */
function built(products, bundleId) {
  const found = readdirSync(products).filter((f) => f.endsWith('.app')).map((f) => {
    const path = join(products, f), plist = [join(path, 'Info.plist'), join(path, 'Contents/Info.plist')].find(existsSync);
    return { path, id: spawnSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist ?? ''], { encoding: 'utf8' }).stdout.trim() };
  });
  const app = found.find((a) => a.id === bundleId) ?? found.find((a) => a.id.startsWith(bundleId) && !a.path.endsWith('-Runner.app'));
  if (!app) throw new Error(`the build made no app called ${bundleId} in ${products}`);
  return app;
}

export function main(argv, dir = process.cwd()) {
  const opt = { kinds: [], launch: true };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--list') opt.list = true;
    else if (argv[i] === '--no-launch') opt.launch = false;
    else if (argv[i] === '--device') opt.device = argv[++i];
    else if (argv[i] === '--prefix') opt.prefix = argv[++i];
    else if (KIND[argv[i]]) opt.kinds.push(argv[i]);
    else throw new Error(`usage: try.mjs [${Object.keys(KIND).join('|')}] [--device NAME] [--no-launch] [--list]`);
  }
  const app = readConfig(dir, opt.prefix).apple;
  if (!app?.project && !app?.workspace) throw new Error('.release.json has no "apple" with a "project" here.');
  const runsOn = Object.keys(KIND).filter((k) => (app.platforms ?? ['IOS']).includes(KIND[k][0]));
  const wanted = (k) => runsOn.includes(k) && (!opt.kinds.length || opt.kinds.includes(k));
  let targets = [...connected(), { id: 'mac', name: 'this Mac', kind: 'macos' }].filter((t) => wanted(t.kind) && (!opt.device || t.name === opt.device));
  if (!targets.length) throw new Error(`nothing to put it on: connect a device (${runsOn.join(', ')}), unlock it and trust this Mac.`);
  console.log(`For ${targets.map((t) => t.name).join(', ')}`);
  if (opt.list) return;

  const suite = app.suite ? suiteEnv() : null;
  try {
    for (const kind of [...new Set(targets.map((t) => t.kind))]) {
      const [platform, os, folder] = KIND[kind], project = of(app.project, platform), scheme = of(app.scheme, platform);
      const env = { ...process.env, ...suite?.env, PLATFORM: platform };
      if (of(app.prepare, platform)) run('bash', ['-euo', 'pipefail', '-c', of(app.prepare, platform)], { cwd: dir, env });
      // A project that isn't in git comes from project.yml, so it is made again: a new file would be missing otherwise.
      else if (project && existsSync(join(dir, dirname(project), 'project.yml')) && !spawnSync('git', ['-C', dir, 'ls-files', '--', `${project}/project.pbxproj`], { encoding: 'utf8' }).stdout) run('xcodegen', ['generate', '--quiet'], { cwd: join(dir, dirname(project)), env });
      const out = join(process.env.TRY_BUILDS ?? join(homedir(), 'Library/Caches/ark-try'), `${app.bundleId}-${kind}`);
      run('xcodebuild', [...(app.workspace ? ['-workspace', app.workspace] : ['-project', project]), '-scheme', scheme, '-configuration', 'Debug',
        '-destination', kind === 'macos' ? 'platform=macOS' : `generic/platform=${os}`, '-derivedDataPath', out, '-quiet', '-allowProvisioningUpdates',
        '-skipPackagePluginValidation', '-skipMacroValidation', 'build'], { cwd: dir, env });
      const { path, id } = built(join(out, 'Build/Products', folder), app.bundleId);
      for (const t of targets.filter((x) => x.kind === kind)) {
        try {
          if (kind === 'macos') {
            if (opt.launch) { spawnSync('osascript', ['-e', `if application id "${id}" is running then quit application id "${id}"`], { stdio: 'ignore' }); run('open', [path]); }
          } else {
            run('xcrun', ['devicectl', 'device', 'install', 'app', '--quiet', '--device', t.id, path]);
            if (opt.launch && spawnSync('xcrun', ['devicectl', 'device', 'process', 'launch', '--quiet', '--terminate-existing', '--device', t.id, id], { stdio: 'inherit' }).status !== 0) console.log(`${t.name}: installed, but it could not be opened. Is it locked?`);
          }
          console.log(`✓ ${t.name}`);
        } catch (e) { t.failed = true; console.error(`✗ ${t.name}: ${e.message}`); }
      }
    }
  } finally { suite?.done(); }
  if (targets.some((t) => t.failed)) throw new Error('not on every device');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(1); }
}
