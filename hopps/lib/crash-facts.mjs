// Crash facts: what an unattended session may be told about a crash.
//
// A stranger can write into a crash report: exception messages, tester comments, device names, even class
// names in a modified app. So a session that can run code never sees the report. It gets facts that
// were rebuilt here: numbers, dates, words from fixed lists, and places in the app's own code that
// exist in its checkout. Anything else is left out, not quoted. With no such place, there is nothing to
// work from and the crash waits for the owner.
//
// Off until the owner sets jobs.unattendedCrashFixes: true. This file never starts, commits or ships anything.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename } from 'node:path';
import { all, kvGet, kvSet } from './db.mjs';
import { KINDS, STATUSES, decode } from './crashes.mjs';

const git = async (cwd, ...args) => (await promisify(execFile)('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd, maxBuffer: 64 << 20 })).stdout;
/** A crash's short name: safe to type into a shell, unlike its id. */
export const refOf = (id) => createHash('sha256').update(String(id)).digest('hex').slice(0, 10);

const VERSION = /^\d{1,9}(\.\d{1,9}){0,3}( \(\d{1,9}(\.\d{1,9}){0,3}\))?$/;
const DATE = /^\d{4}-\d{2}-\d{2}/;
const PLATFORMS = ['ios', 'macos', 'tvos', 'visionos', 'watchos', 'android', 'windows', 'linux'];
const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : null);
const date = (v) => DATE.exec(String(v || ''))?.[0] || null;

// The kinds of failure worth telling apart. Matched as whole words, reported as written here.
const FAILURES = [
  'EXC_BAD_ACCESS', 'EXC_BREAKPOINT', 'EXC_CRASH', 'EXC_RESOURCE', 'EXC_GUARD', 'EXC_BAD_INSTRUCTION', 'EXC_ARITHMETIC',
  'SIGTRAP', 'SIGABRT', 'SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGFPE', 'SIGKILL',
  'NullPointerException', 'IndexOutOfBoundsException', 'ArrayIndexOutOfBoundsException', 'StringIndexOutOfBoundsException',
  'IllegalStateException', 'IllegalArgumentException', 'ClassCastException', 'NumberFormatException', 'ArithmeticException',
  'ConcurrentModificationException', 'NoSuchElementException', 'UnsupportedOperationException', 'SecurityException',
  'OutOfMemoryError', 'StackOverflowError', 'NoSuchMethodError', 'NoClassDefFoundError', 'ClassNotFoundException',
  'UnsatisfiedLinkError', 'ActivityNotFoundException', 'BadTokenException', 'DeadObjectException', 'TransactionTooLargeException',
  'ForegroundServiceDidNotStartInTimeException', 'ForegroundServiceDidNotStopInTimeException', 'ForegroundServiceStartNotAllowedException',
  'SQLiteException', 'SQLiteFullException', 'SQLiteDatabaseLockedException', 'IOException', 'FileNotFoundException',
  'AEADBadTagException', 'KeyStoreException', 'UninitializedPropertyAccessException', 'CancellationException',
];
const failure = (s) => { const words = new Set(String(s || '').match(/[A-Za-z_]+/g)); return FAILURES.find((f) => words.has(f)) || null; };

// Fixing these alone could lose data, lock someone out or touch money.
const SENSITIVE = /purchas|paywall|storekit|billing|subscri|entitle|licen[cs]e|receipt|auth|sign-?in|login|account|passw|keychain|key-?store|vault|crypt|cipher|sealed|secret|token|migrat|schema|database|persist|backup|restore|delet|eras|wipe/i;

// ---- places in the checkout ---------------------------------------------------------------------
const SOURCE = /\.(swift|m|mm|h|c|cc|cpp|kt|java|rs|go|js|mjs|ts|cs)$/;
/** path list of the default branch's source files, by file name */
export async function sourceIndex(repo, ref) {
  const byName = new Map();
  for (const p of (await git(repo, 'ls-tree', '-r', '--name-only', '-z', ref)).split('\0')) {
    if (!SOURCE.test(p)) continue;
    const n = basename(p);
    byName.set(n, [...(byName.get(n) || []), p]);
  }
  return byName;
}

const IDENT = /[A-Za-z_][A-Za-z0-9_]{2,59}/g;
// "Transport.swift:112" or Java's "ContentKeyVault.java:109" (R8 says .java for Kotlin files too).
const WHERE = /\(([A-Za-z0-9_+-]{1,80})\.(swift|m|mm|c|cc|cpp|kt|java|rs|go):(\d{1,6})\)/;
const EXT = { java: ['java', 'kt'], kt: ['kt', 'java'] };

/** The app's own frames as places that exist: file, line, and the names in the frame that the file also contains. */
export function places(text, index, read) {
  const out = [];
  for (const line of String(text || '').split('\n').slice(0, 400)) {
    const m = WHERE.exec(line);
    if (!m) continue;
    const paths = (EXT[m[2]] || [m[2]]).flatMap((e) => index.get(`${m[1]}.${e}`) || []);
    if (paths.length !== 1) continue; // unknown, or two files with that name: not a place
    const source = read(paths[0]);
    if (source == null) continue;
    const have = new Set(source.match(IDENT));
    const names = [...new Set(line.slice(0, m.index).match(IDENT) || [])].filter((w) => have.has(w)).slice(-3);
    const lineNo = Number(m[3]);
    if (!names.length || !lineNo) continue;
    const place = { file: paths[0], line: lineNo <= source.split('\n').length + 1 ? lineNo : null, names };
    if (!out.some((p) => p.file === place.file && p.line === place.line)) out.push(place);
    if (out.length >= 12) break;
  }
  return out;
}

// ---- one crash ----------------------------------------------------------------------------------
export const attempts = (id) => Number(kvGet(`crash-attempts:${id}`) || 0);
export const recordAttempt = (id) => { const n = attempts(id) + 1; kvSet(`crash-attempts:${id}`, n); return n; };

/** @returns facts, with `route`: "fix" (an unattended session may try), "owner" (theirs to decide) or "wait" (not enough yet). */
export function facts(c, { app, index, read, at = new Date() }) {
  const versions = (c.versions || []).filter((v) => VERSION.test(v)).slice(-6);
  const base = {
    ref: refOf(c.id), app, store: c.store === 'play' ? 'play' : 'appstore',
    platform: PLATFORMS.includes(c.platform) ? c.platform : null,
    kind: KINDS[c.kind] ? c.kind : 'crash', status: STATUSES.includes(c.status) ? c.status : 'new',
    failure: failure(`${c.exception || ''} ${c.cause || ''}`), versions, lastVersion: VERSION.test(c.last_version || '') ? c.last_version : null,
    users: num(c.users), events: num(c.events), firstSeen: date(c.first_seen), lastSeen: date(c.last_seen),
    attempts: attempts(c.id),
    places: (c.samples || []).slice(0, 3).map((s) => places(s?.text, index, read)).sort((a, b) => b.length - a.length)[0] || [],
  };
  const route = (to, why) => ({ ...base, route: to, why });
  if (!['new', 'regressed'].includes(base.status)) return route('wait', `status is ${base.status}`);
  if (!base.lastSeen || at - Date.parse(base.lastSeen) > 30 * 864e5) return route('wait', 'not seen in the last 30 days');
  if (base.attempts >= 2) return route('owner', 'two fixes did not work');
  if (c.obfuscated) return route('wait', 'the stack has no readable names: the release needs its mapping file');
  if (!base.places.length) return route('wait', 'no frame points at a place in the app’s code');
  if (base.places.slice(0, 4).some((p) => SENSITIVE.test(p.file) || p.names.some((n) => SENSITIVE.test(n)))) return route('owner', 'touches purchases, sign-in, encryption or saved data');
  return route('fix', 'points at a place in the app’s code');
}

// ---- the list -----------------------------------------------------------------------------------
/**
 * @param {{cfg: object, apps: {name: string, archived?: boolean}[], repoFor: (app: string) => Promise<string>,
 *   branch: (repo: string) => Promise<string>}} o
 */
export async function crashFacts({ cfg, apps, repoFor, branch }) {
  if (cfg?.jobs?.unattendedCrashFixes !== true) return { on: false, crashes: [] };
  const out = [];
  for (const a of apps) {
    if (a.archived) continue;
    const rows = all(`SELECT * FROM crashes WHERE app = ? AND status IN ('new','regressed') ORDER BY last_seen DESC LIMIT 40`, a.name).map(decode);
    if (!rows.length) continue;
    const repo = await repoFor(a.name).catch(() => null); // no checkout on this node: nothing to compare with
    const ref = repo && `origin/${await branch(repo)}`;
    const index = repo ? await sourceIndex(repo, ref) : new Map();
    const cache = new Map();
    for (const c of rows) {
      const wanted = new Set((c.samples || []).flatMap((s) => [...String(s?.text || '').matchAll(new RegExp(WHERE, 'g'))].flatMap((m) => (EXT[m[2]] || [m[2]]).flatMap((e) => index.get(`${m[1]}.${e}`) || []))));
      for (const p of [...wanted].slice(0, 60)) if (!cache.has(p)) cache.set(p, await git(repo, 'show', `${ref}:${p}`).catch(() => null));
      out.push(facts(c, { app: a.name, index, read: (p) => cache.get(p) ?? null }));
    }
  }
  const rank = { fix: 0, owner: 1, wait: 2 };
  return { on: true, crashes: out.sort((x, y) => rank[x.route] - rank[y.route] || (y.users || 0) - (x.users || 0) || String(y.lastSeen).localeCompare(String(x.lastSeen))) };
}

/** Counts one unattended try, so the third goes to the owner. */
export function attempt(ref) {
  const row = all(`SELECT id FROM crashes WHERE status IN ('new','regressed','fixing','fixed')`).find((r) => refOf(r.id) === ref);
  if (!row) throw Object.assign(new Error('no such crash'), { status: 404 });
  return recordAttempt(row.id);
}
