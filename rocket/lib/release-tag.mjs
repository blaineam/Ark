// The release tag decides who gets a version, from the Mac as on GitHub (release/README.md):
//
//   v1.2.3        → everyone: App Review, Google Play production, the Microsoft Store
//   v1.2.3-rc.1   → testers:  TestFlight and the Play test tracks, never a public place
//
// Rocket asks here before anything public, so a version without its plain tag can't leave by hand either.
//
// An app whose tags don't start with a plain "v" names its own in .release.json, in its folder or any folder up to
// the top of its repository: { "tagPrefix": "apple-v" }.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { channelOf } from '../../release/channel.mjs';

const git = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return r.status === 0 ? r.stdout.trim() : null;
};

export function tagPrefix(appDir) {
  const top = git(appDir, 'rev-parse', '--show-toplevel') || appDir;
  for (let d = appDir; ; d = dirname(d)) {
    const f = join(d, '.release.json');
    if (existsSync(f)) {
      const p = JSON.parse(readFileSync(f, 'utf8')).tagPrefix;
      if (typeof p !== 'string' || !/^[A-Za-z][\w-]*$/.test(p)) throw new Error(`${f}: tagPrefix must be a word like "v" or "apple-v"`);
      return p;
    }
    if (d === top || d === dirname(d)) return 'v';
  }
}

const read = (tag, prefix) => { try { return channelOf(`refs/tags/${tag}`, { prefix }); } catch { return null; } };

/** The release tag on the commit that is checked out. A plain tag wins over an rc on the same commit. */
export function tagAtHead(appDir) {
  const prefix = tagPrefix(appDir);
  const tags = (git(appDir, 'tag', '--points-at', 'HEAD') || '').split('\n').filter(Boolean)
    .map((t) => read(t, prefix)).filter(Boolean);
  return tags.find((t) => t.channel === 'production') || tags.sort((a, b) => b.n - a.n)[0] || null;
}

/** Is `version` cleared for everyone? Looks in the clone, then on origin (a tag cut on GitHub may not be fetched yet). */
export function clearedForEveryone(appDir, version) {
  if (!git(appDir, 'rev-parse', '--git-dir')) return { ok: false, why: `${appDir} is not a git repository, so no tag can say who ${version} is for.` };
  const prefix = tagPrefix(appDir), tag = `${prefix}${version}`;
  if (read(tag, prefix)?.channel !== 'production') return { ok: false, tag, why: `"${version}" is not a plain X.Y.Z version, so it is not for everyone.` };
  if (git(appDir, 'rev-parse', '-q', '--verify', `refs/tags/${tag}`) || git(appDir, 'ls-remote', '--exit-code', '--tags', 'origin', `refs/tags/${tag}`)) return { ok: true, tag };
  return { ok: false, tag, why: `${version} has no ${tag} tag, so it is still for testers only.` };
}

/** The workflows of this repository that a pushed tag would start. Then GitHub does the release, not the Mac. */
export function workflowsOnTag(appDir, tag) {
  const top = git(appDir, 'rev-parse', '--show-toplevel') || appDir, dir = join(top, '.github', 'workflows');
  if (!existsSync(dir)) return [];
  const glob = (p) => new RegExp(`^${p.replace(/[.\\^$(){}|]/g, '\\$&').replace(/\*+/g, '.*')}$`);
  return readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).filter((f) => {
    const m = /^\s+tags:[ \t]*(\[[^\]]*\]|(?:\s*\n\s+(?:-|#).*)+)/m.exec(readFileSync(join(dir, f), 'utf8'));
    const pats = (m?.[1] ?? '').replace(/#.*$/gm, '').replace(/^\[|\]$/g, '').split(/,|\n/).map((s) => s.trim().replace(/^-\s*/, '').replace(/^(['"])(.*)\1$/, '$2')).filter(Boolean);
    return pats.some((p) => !p.startsWith('!') && glob(p).test(tag));
  });
}
