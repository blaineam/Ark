#!/usr/bin/env node
// The one release rule every app follows: the tag decides who gets a version.
//
//   v1.2.3          → production  everyone: stores, site, package managers, "latest"
//   v1.2.3-rc.1     → testers     TestFlight, Play test tracks, a GitHub pre-release; nothing public
//   v1.2.3-beta.1   → testers     the same
//   a branch, or no tag → none    builds and dry runs only
//   anything else that looks like a release tag → refused, so a typo can never ship
//
// Used by GitHub workflows (action.yml), by Rocket and Hopps on the Mac, and by rehearse/.
//
//   node channel.mjs --ref refs/tags/v1.2.3-rc.1 [--prefix v,android-v] [--version 1.2.3] [--counter]
//                    [--require production|testers]
//
// Prints key=value lines, and appends them to $GITHUB_OUTPUT when it is set. Exit 1: refused.
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const NUM = '(?:0|[1-9]\\d*)';
const SHAPE = new RegExp(`^(${NUM}\\.${NUM}\\.${NUM})(?:-(rc|beta)\\.([1-9]\\d*))?$`);
// Haven's web client counts its own releases of one app version: web-v2.4.4-3, web-v2.4.4-3-rc.1.
const COUNTED = new RegExp(`^(${NUM}\\.${NUM}\\.${NUM}-[1-9]\\d*)(?:-(rc|beta)\\.([1-9]\\d*))?$`);

const NONE = Object.freeze({ channel: 'none', tag: '', prefix: '', version: '', core: '', pre: '', n: 0 });

/** Read a git ref. Throws on a tag that is not exactly a release tag this app uses. */
export function channelOf(ref, { prefix = 'v', counter = false } = {}) {
  const s = String(ref ?? '');
  if (!s || s.startsWith('refs/heads/') || s.startsWith('refs/pull/')) return { ...NONE };
  const tag = s.replace(/^refs\/tags\//, '');
  const prefixes = (Array.isArray(prefix) ? prefix : String(prefix).split(',')).map((p) => p.trim()).filter(Boolean);
  // Longest first, so "android-direct-v" is never read as "android-".
  const p = [...prefixes].sort((a, b) => b.length - a.length).find((x) => tag.startsWith(x));
  const m = p && (counter ? COUNTED : SHAPE).exec(tag.slice(p.length));
  if (!m) {
    const c = counter ? '-N' : '';
    throw new Error(`"${tag}" is not a release tag. Use ${prefixes.map((x) => `${x}X.Y.Z${c}`).join(' or ')} for everyone, or add -rc.N for testers only.`);
  }
  const [, core, pre = '', n = '0'] = m;
  return { channel: pre ? 'testers' : 'production', tag, prefix: p, version: tag.slice(p.length), core, pre, n: Number(n) };
}

/** The flat outputs a workflow reads. Every one is a string, as GitHub passes them. */
export function outputs(c) {
  const production = c.channel === 'production';
  return {
    channel: c.channel,
    production: String(production),            // may reach everyone
    testers: String(c.channel === 'testers'),
    release: String(c.channel !== 'none'),     // a release tag of either kind
    prerelease: String(!production),           // for GitHub's pre-release flag
    latest: String(production),                // for GitHub's "Latest" label
    tag: c.tag, prefix: c.prefix, version: c.version, core: c.core,
  };
}

/** Order two versions the way stores must see them: beta < rc < final. */
export function compareVersions(a, b) {
  const key = (v) => {
    const c = channelOf(v, { prefix: 'v' });
    return [...c.core.split('.').map(Number), { beta: 0, rc: 1, '': 2 }[c.pre], c.n];
  };
  const x = key(`v${String(a).replace(/^v/, '')}`), y = key(`v${String(b).replace(/^v/, '')}`);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

export function main(argv, env = process.env) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--counter') a.counter = true;
    else if (['--ref', '--prefix', '--version', '--require'].includes(k)) a[k.slice(2)] = argv[++i] ?? '';
    else throw new Error(`unknown argument ${k}`);
  }
  const c = channelOf(a.ref ?? env.GITHUB_REF, { prefix: a.prefix || 'v', counter: a.counter });
  if (a.version && c.channel !== 'none') {
    const want = a.version.replace(/^v/, ''), have = a.counter ? c.core.replace(/-\d+$/, '') : c.core;
    if (want !== have) throw new Error(`tag ${c.tag} is for ${have}, but the project says ${want}. Bump the project or fix the tag.`);
  }
  if (a.require && c.channel !== a.require) throw new Error(`this step is for ${a.require} releases; ${c.tag || 'this run'} is ${c.channel}`);
  const lines = Object.entries(outputs(c)).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, lines);
  if (env.GITHUB_STEP_SUMMARY && c.channel !== 'none') {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `**${c.tag}** goes to ${c.channel === 'production' ? 'everyone' : 'testers only'}.\n`);
  }
  return lines;
}

const direct = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (direct) {
  try { process.stdout.write(main(process.argv.slice(2))); }
  catch (e) { console.error(`${process.env.GITHUB_ACTIONS ? '::error title=Release tag::' : ''}${e.message}`); process.exit(1); }
}
