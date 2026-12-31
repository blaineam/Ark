#!/usr/bin/env node
// What one Apple release has to do, from .release.json's "apple", said before a Mac is asked for.
//
//   "apple": {
//     "bundleId": "com.example.App",
//     "platforms": ["IOS", "MAC_OS"],            also TV_OS, VISION_OS
//     "builder": "xcode-cloud",                  Xcode Cloud builds every push, the release takes the build of the tagged commit
//     "builder": "github",                       GitHub's Macs archive, sign and upload it. Then also:
//       "project": "apple/App.xcodeproj",        or "workspace"
//       "scheme": "App",                         or { "IOS": "App", "MAC_OS": "AppMac" }
//       "prepare": "npm ci && npm run build",    run in the repository's root before the archive
//       "suite": true,                           needs the private suite registry, MILLER_SUITE_REGISTRY_B64
//       "cache": { "paths": ["build/cores"], "of": ["scripts/cores.lock"] },   what prepare builds, kept until one of these files changes
//     "storeText": "apple",                      the folder of appstore-metadata*.md, default the root
//     "manualRelease": true,                     an approved version waits for a person
//     "notInApp": ["android/"],                  folders no Apple app is made from
//     "githubRelease": true                      also a GitHub release with the changelog's notes
//   }
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../config.mjs';
import { currentVersion, main as version } from '../version.mjs';

export const RUNS = { IOS: 'ios', MAC_OS: 'macos', TV_OS: 'tvos', VISION_OS: 'visionos' };
const KEY = ['ASC_KEY_P8_BASE64', 'ASC_KEY_ID', 'ASC_ISSUER_ID'];

export function plan(cfg, { release = false, env = {} } = {}) {
  const a = cfg.apple;
  if (!a?.bundleId) throw new Error('.release.json has no "apple" with a "bundleId".');
  const platforms = a.platforms ?? ['IOS'];
  for (const p of platforms) if (!RUNS[p]) throw new Error(`unknown platform ${p}. They are ${Object.keys(RUNS).join(', ')}.`);
  if (!['xcode-cloud', 'github'].includes(a.builder)) throw new Error('"builder" is "xcode-cloud" or "github".');
  const github = a.builder === 'github';
  if (github && !a.project && !a.workspace) throw new Error('GitHub needs to know the "project" or "workspace" to build.');
  const scheme = (p) => (typeof a.scheme === 'string' ? a.scheme : a.scheme?.[p]);
  if (github) for (const p of platforms) if (!scheme(p)) throw new Error(`no "scheme" for ${p}`);
  const needs = [...KEY, ...(github ? ['APPLE_TEAM_ID'] : []), ...(github && a.suite ? ['MILLER_SUITE_REGISTRY_B64'] : [])];
  const missing = needs.filter((k) => !env[k]);
  if (release && missing.length) throw new Error(`Not released: this repository has no secret called ${missing.join(', ')}.`);
  return {
    builder: a.builder, missing: missing.join(' '), 'github-release': String(!!a.githubRelease),
    archives: JSON.stringify(github ? platforms.map((p) => ({ platform: p, name: RUNS[p], scheme: scheme(p) })) : []),
  };
}

/** Folders worth keeping between runs, and the name they are kept under. */
export function cacheOf(cfg, dir, platform) {
  const c = cfg.apple?.cache;
  if (!c) return { paths: '', key: '' };
  const files = spawnSync('git', ['-C', dir, 'ls-files', '-z', '--', ...c.of], { encoding: 'utf8' }).stdout.split('\0').filter(Boolean).sort();
  if (!files.length) throw new Error(`"cache": no file matches ${c.of.join(', ')}`);
  const h = createHash('sha256').update(JSON.stringify(cfg.apple.prepare ?? ''));
  for (const f of files) h.update(f).update(readFileSync(join(dir, f)));
  return { paths: c.paths.join('\n'), key: `apple-${platform}-${h.digest('hex').slice(0, 32)}` };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    if (process.argv[2] === 'cache') {
      const { paths, key } = cacheOf(readConfig('.', process.env.PREFIX), '.', process.env.PLATFORM);
      appendFileSync(process.env.GITHUB_OUTPUT, `key=${key}\npaths<<END\n${paths}\nEND\n`);
      process.exit(0);
    }
    const dir = process.argv[2] ?? '.', cfg = readConfig(dir, process.env.PREFIX), release = process.env.RELEASE === 'true';
    const out = plan(cfg, { release, env: process.env });
    // Xcode Cloud builds what the project says. Another number there would only show after the build.
    const says = cfg.versions?.length ? currentVersion(dir, cfg.versions) : null;
    if (release && out.builder === 'xcode-cloud' && says && says !== process.env.VERSION) throw new Error(`Not released: the project says ${says}, the tag says ${process.env.VERSION}. The cut-release button writes both.`);
    // Asked now, because the notes are needed after the version went to Apple.
    if (release && process.env.TESTERS !== 'true' && cfg.apple.githubRelease) version(['notes', process.env.VERSION, '--dir', dir, ...(process.env.PREFIX ? ['--prefix', process.env.PREFIX] : [])]);
    for (const [k, v] of Object.entries(out)) { console.log(`${k}=${v}`); if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); }
    if (out.missing) console.log(`::notice title=Dry run::no secret called ${out.missing.replaceAll(' ', ', ')}, so nothing is signed or sent`);
  } catch (e) { console.error(`${process.env.GITHUB_ACTIONS ? '::error title=App Store::' : ''}${e.message}`); process.exit(1); }
}
