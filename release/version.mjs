#!/usr/bin/env node
// Version numbers that look after themselves, always X.Y.Z (semver):
//
//   version.mjs next                what the changelog says comes next: fixes → patch, a feature → minor, a break → major
//   version.mjs get                 what the project's files say now
//   version.mjs set 1.4.0           write it into every file .release.json names
//   version.mjs after 1.4.0         after 1.4.0 is out: move the files on to 1.4.1, never back
//   version.mjs notes 1.4.0         what the changelog says about 1.4.0 (or, before it has a heading, the unreleased part)
//   version.mjs build 57 61         the next build number: one above every number given
//
// Options: --dir <repo> --prefix <tag prefix> --since <last released X.Y.Z>. The tag always has the last word: next only suggests.
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { channelOf, compareVersions } from './channel.mjs';
import { readConfig } from './config.mjs';

const PLAIN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const plain = (v) => { if (!PLAIN.test(v)) throw new Error(`"${v}" is not a X.Y.Z version`); return v; };
/** 1.4 and 1 are written as 1.4.0 and 1.0.0. */
const full = (v) => { const p = String(v).split('.'); while (p.length < 3) p.push('0'); return p.join('.'); };

export function bump(version, step) {
  const [a, b, c] = plain(version).split('.').map(Number);
  if (step === 'major') return `${a + 1}.0.0`;
  if (step === 'minor') return `${a}.${b + 1}.0`;
  if (step === 'patch') return `${a}.${b}.${c + 1}`;
  throw new Error(`unknown step ${step}`);
}

const HEADINGS = [
  ['major', /^(breaking( changes?)?|removed)\b/i],
  ['minor', /^(added|new|features?|what'?s new|changed|improved|deprecated)\b/i],
  ['patch', /^(fix(e[sd])?|bug ?fixes|security|performance|docs|internal|maintenance)\b/i],
];
const BREAK = /\bBREAKING\b|\bbreaking change\b/;
const FIX = /^(\*\*)?(fix(e[sd]|ing)?\b|bug\b|correct(s|ed)?\b|repair|no longer\b|crash|security\b|typo|stop(s|ped)?\b|prevent)/i;

/** How big a step the text of a changelog section is. Null when it says nothing. */
export function stepOf(text) {
  let found = null, under = null;
  const raise = (s) => { if (!found || ['patch', 'minor', 'major'].indexOf(s) > ['patch', 'minor', 'major'].indexOf(found)) found = s; };
  for (const line of String(text ?? '').replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    const heading = /^\s*(?:#{2,6}\s+|\*\*)([^*#]+?)(?:\*\*)?:?\s*$/.exec(line);
    if (heading) { under = HEADINGS.find(([, re]) => re.test(heading[1].trim()))?.[0] ?? null; continue; }
    const item = /^\s*(?:[-*+•]|\d+\.)\s+(.*)$/.exec(line)?.[1] ?? (under === null && line.trim() ? line.trim() : null);
    if (!item) continue;
    if (BREAK.test(item)) raise('major');
    else raise(under ?? (FIX.test(item) ? 'patch' : 'minor'));
  }
  return found;
}

/** The changelog's sections, newest first: { version: '1.2.3' | null for unreleased work, body }. */
export function sections(md) {
  const out = [];
  let cur = null;
  const lines = String(md ?? '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const under = /^(-{4,}|={4,})\s*$/.test(lines[i + 1] ?? '') && lines[i].trim();
    const head = /^##?\s+(.*)$/.exec(lines[i])?.[1] ?? (under || null);
    const m = head && (/^\[?v?(\d+(?:\.\d+){1,2})(?![\d.])/.exec(head) || (/^\[?unreleased\b/i.test(head) ? [null, null] : null));
    if (!m && !cur && head && !/^#\s/.test(lines[i]) && !/^=/.test(lines[i + 1] ?? '')) {       // news above the first version, without the word
      cur = { version: null, body: '' }; out.push(cur);
    }
    if (m) { cur = { version: m[1] ? full(m[1]) : null, body: '' }; out.push(cur); if (under) i++; continue; }
    if (cur) cur.body += lines[i] + '\n';
  }
  return out;
}

/** The next version: the changes since `since`, read from the changelog. No changes noted: a patch. */
export function nextVersion(changelog, since) {
  const last = plain(full(since));
  const fresh = sections(changelog).filter((s) => s.version === null || compareVersions(s.version, last) > 0);
  const steps = fresh.map((s) => stepOf(s.body)).filter(Boolean);
  const step = steps.includes('major') ? 'major' : steps.includes('minor') ? 'minor' : 'patch';
  return { version: bump(last, step), step, noted: steps.length > 0 };
}

/** What changed in one version, for GitHub's release notes and the stores' What's New. */
export function notesFor(changelog, version) {
  const all = sections(changelog), core = plain(full(version));
  const of = (v) => all.filter((s) => s.version === v).map((s) => s.body.trim()).filter(Boolean).join('\n\n');
  return of(core) || of(null);
}

/** A store refuses a build number it has seen, also from a failed or replaced build: one above everything known. */
export function nextBuild(known) {
  const all = known.map(Number);
  if (all.some((n) => !Number.isSafeInteger(n) || n < 0)) throw new Error(`build numbers are whole numbers, got ${known.join(', ')}`);
  return Math.max(0, ...all) + 1;
}

const re = (spec) => new RegExp(spec.match, 'gm' + (spec.flags ?? ''));
export function readVersions(dir, specs) {
  return specs.flatMap((s) => {
    const all = [...readFileSync(join(dir, s.file), 'utf8').matchAll(re(s))].map((m) => ({ file: s.file, version: m[1] }));
    if (!all.length) throw new Error(`${s.file}: nothing matches ${s.match}`);
    return all;
  });
}
export function currentVersion(dir, specs) {
  const all = readVersions(dir, specs), set = [...new Set(all.map((v) => full(v.version)))];
  if (set.length !== 1) throw new Error(`the project's files disagree: ${all.map((v) => `${v.file} ${v.version}`).join(', ')}`);
  return set[0];
}
export function writeVersion(dir, specs, version) {
  plain(version);
  readVersions(dir, specs);                       // all of them match before any is written
  const changed = [];
  for (const s of specs) {
    const f = join(dir, s.file), before = readFileSync(f, 'utf8');
    const after = before.replace(re(s), (whole, old) => { const i = whole.lastIndexOf(old); return whole.slice(0, i) + version + whole.slice(i + old.length); });
    if (after !== before) { writeFileSync(f, after); changed.push(s.file); }
  }
  return changed;
}

/** The newest plain tag in the clone, without its prefix. */
export function lastReleased(dir, prefix) {
  const r = spawnSync('git', ['-C', dir, 'tag', '--list', `${prefix}*`], { encoding: 'utf8' });
  return (r.stdout || '').split('\n').filter(Boolean)
    .map((t) => { try { const c = channelOf(`refs/tags/${t}`, { prefix }); return c.channel === 'production' ? c.core : null; } catch { return null; } })
    .filter(Boolean).sort(compareVersions).pop() ?? null;
}

function changelogOf(dir, cfg) {
  const f = cfg.changelog ?? readdirSync(dir).find((x) => /^changelog\.(md|txt)$/i.test(x));
  return f && existsSync(join(dir, f)) ? join(dir, f) : null;
}

/** The unreleased part went out as `version`: give it that heading. Left alone when main has gained other notes since. */
export function nameUnreleased(file, releasedFile, version) {
  if (!file || !releasedFile) return false;
  const now = readFileSync(file, 'utf8'), open = (t) => sections(t).find((s) => s.version === null)?.body.trim();
  if (!open(now) || open(now) !== open(readFileSync(releasedFile, 'utf8')) || sections(now).some((s) => s.version === version)) return false;
  const named = now.replace(/^(##?\s+)\[?unreleased\b.*$/im, (_, hash) => `${hash}${version}`);
  writeFileSync(file, named !== now ? named : now.replace(/^##\s/m, (h) => `## ${version}\n\n${h}`));       // a changelog that never says "Unreleased"
  return true;
}

export function main(argv) {
  const [cmd, ...rest] = argv, a = { dir: '.' }, pos = [];
  for (let i = 0; i < rest.length; i++) if (['--dir', '--prefix', '--since', '--released-from'].includes(rest[i])) a[rest[i].slice(2)] = rest[++i]; else pos.push(rest[i]);
  const cfg = readConfig(a.dir, a.prefix), specs = cfg.versions ?? [];
  if (cmd === 'get') return currentVersion(a.dir, specs);
  if (cmd === 'set') return writeVersion(a.dir, specs, pos[0]).join('\n');
  if (cmd === 'build') return String(nextBuild(pos));
  if (cmd === 'notes') {
    const file = changelogOf(a.dir, cfg), text = file ? notesFor(readFileSync(file, 'utf8'), pos[0]) : '';
    if (!text) throw new Error(`the changelog says nothing about ${pos[0]}. Add a section "## ${pos[0]}" or "## Unreleased".`);
    return text;
  }
  if (cmd === 'after') {
    const out = plain(pos[0]), next = bump(out, 'patch'), now = specs.length ? currentVersion(a.dir, specs) : null;
    nameUnreleased(changelogOf(a.dir, cfg), a['released-from'] && changelogOf(a['released-from'], cfg), out);
    if (!now || compareVersions(now, next) >= 0) return '';              // already past it
    writeVersion(a.dir, specs, next);
    return next;
  }
  if (cmd === 'next') {
    const file = changelogOf(a.dir, cfg);
    const text = file ? readFileSync(file, 'utf8') : '', now = specs.length ? currentVersion(a.dir, specs) : null;
    const since = a.since ?? lastReleased(a.dir, cfg.tagPrefix);
    if (since || !now) return nextVersion(text, since ?? '0.0.0').version;
    // Never released with a tag: the changelog's newest numbered part is what is out, and the files may be ahead of it already.
    const noted = sections(text).map((s) => s.version).filter((v) => v && compareVersions(v, now) <= 0).sort(compareVersions).pop();
    if (!noted) return now;
    const next = nextVersion(text, noted).version;
    return compareVersions(now, next) > 0 ? now : next;
  }
  throw new Error('usage: version.mjs next | get | set X.Y.Z | after X.Y.Z | notes X.Y.Z | build N...  [--dir D] [--prefix P] [--since X.Y.Z]');
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { const out = main(process.argv.slice(2)); if (out) console.log(out); }
  catch (e) { console.error(`${process.env.GITHUB_ACTIONS ? '::error title=Version::' : ''}${e.message}`); process.exit(1); }
}
