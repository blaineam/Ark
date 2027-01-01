// `soren add`: take in the result of a test run that Soren didn't start itself (in a test VM, from a script of one's
// own), from the log the run left. The log decides, never the caller: the counts are read from it, a log without a test
// result is refused, a failing one is stored as a failure. A copy of the log is kept with its checksum, so every pass on a
// dashboard leads back to what the machine printed.
//   ~/.soren/runs/<project>/<iso>.json       the record, kind "added", like any other run
//   ~/.soren/evidence/<project>/<sha>.log.gz the log it was read from
// `soren build`: which commit a build was made from, so a dashboard can ask "did THIS build's code pass?"
//   ~/.soren/builds/<project>.json           { builds: [{ version, build, commit }], tests: [], counts: {}, required: [] }
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { CONFIG_DIR } from './config.mjs';
import { parseTables } from './import-history.mjs';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
const SHA = /^[0-9a-f]{7,40}$/i, NAME = /^[\w .:+()/-]{1,80}$/;
const put = (path, data) => { mkdirSync(dirname(path), { recursive: true }); const t = `${path}.${process.pid}.tmp`; writeFileSync(t, data); renameSync(t, path); };
const json = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const sum = (text, re) => { let n = 0, seen = false; for (const m of text.matchAll(re)) { n += Number(m[1]); seen = true; } return seen ? n : null; };
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const verdict = (passed, failed, skipped, more = {}) => ({ passed, failed, skipped, ok: failed === 0 && passed > 0, ...more });

/** What a log says about its tests → { passed, failed, skipped, ok } or null when it says nothing. `line` names one line of
 *  a log that lists many runs; `suite` finds its row in one of Soren's own tables; `build`: a suite that only builds. */
export function readLog(text, { line, suite, build } = {}) {
  const t = String(text).replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '');
  if (line) {
    // "Name exit=0 passed/failed/skipped 35/0/1", "name rc=0 … commit=…". The last one is the newest.
    const l = t.split('\n').filter((x) => new RegExp(`^[=#\\s]*${escape(line)}(?=\\s).*\\b(?:exit|rc)=\\d+`).test(x)).pop();
    if (!l) return null;
    const code = Number(/\b(?:exit|rc)=(\d+)/.exec(l)[1]), n = /\b(\d+)\/(\d+)\/(\d+)\b/.exec(l), commit = /\bcommit=([0-9a-f]{7,40})\b/i.exec(l)?.[1];
    return { ...(n ? verdict(+n[1], +n[2], +n[3]) : { passed: null, failed: null, skipped: null, ok: true }), ...(code ? { ok: false, code } : {}), ...(commit ? { commit } : {}) };
  }
  const row = suite && parseTables(t).flatMap((x) => x.suites).filter((x) => x.name === suite).pop();
  if (row) return row.skipped ? null : { passed: null, failed: null, skipped: null, ok: row.ok, summary: row.summary, ms: row.ms };
  // Xcode: a test that was tried again counts by its last try.
  const last = new Map();
  for (const m of t.matchAll(/Test [Cc]ase '([^']+)' (passed|failed|skipped)/g)) last.set(m[1], m[2]);
  for (const m of t.matchAll(/^[^\w\n]*Test (?:case )?("[^"\n]+"|\w+\([^)\n]*\)) (passed|failed|skipped)\b/gm)) last.set(m[1], m[2]);
  const ends = [...t.matchAll(/\*\* TEST (?:EXECUTE )?(SUCCEEDED|FAILED) \*\*/g)].map((m) => m[1]), end = ends[ends.length - 1];
  const swift = [...t.matchAll(/Test run with (\d+) tests?[^\n]*? (passed|failed)/g)];
  if (last.size || end || swift.length || /Executed \d+ tests?, with/.test(t)) {
    let c = (k) => [...last.values()].filter((v) => v === k).length, [p, f, s] = [c('passed'), c('failed'), c('skipped')];
    if (!last.size) { const e = [...t.matchAll(/Executed (\d+) tests?, with (?:(\d+) tests? skipped and )?(\d+) failures?/g)].pop(); p = e ? e[1] - e[3] - (e[2] || 0) : swift.reduce((a, m) => a + Number(m[1]), 0); f = e ? +e[3] : 0; s = e ? +(e[2] || 0) : 0; }
    const bad = end === 'FAILED' || swift.some((m) => m[2] === 'failed') && !end;
    return { ...verdict(p, f, s), ...(bad ? { ok: false } : {}) };
  }
  if (/^test result: /m.test(t)) { const f = sum(t, /^test result: .*?(\d+) failed/gm) || 0; return { ...verdict(sum(t, /^test result: .*?(\d+) passed/gm) || 0, f, sum(t, /^test result: .*?(\d+) ignored/gm) || 0), ...(/^test result: FAILED/m.test(t) ? { ok: false } : {}) }; }
  if (/^# pass \d+/m.test(t)) return verdict(sum(t, /^# pass (\d+)/gm), sum(t, /^# fail (\d+)/gm) || 0, sum(t, /^# skipped (\d+)/gm) || 0);
  if (/^\s*\d+ passed \(/m.test(t)) return verdict(sum(t, /^\s*(\d+) passed \(/gm), sum(t, /^\s*(\d+) failed$/gm) || 0, sum(t, /^\s*(\d+) skipped$/gm) || 0);
  const built = build && [...t.matchAll(/\*\* BUILD (SUCCEEDED|FAILED) \*\*/g)].pop();
  return built ? { passed: null, failed: null, skipped: null, ok: built[1] === 'SUCCEEDED', summary: built[1] === 'SUCCEEDED' ? 'built' : 'did not build' } : null;
}

const words = (r, host) => `${r.passed != null ? `${r.passed + r.failed} tests, ${r.failed} failed${r.skipped ? `, ${r.skipped} skipped` : ''}` : r.summary || (r.code ? `ended with ${r.code}` : 'ended without an error')}${host ? ` (in ${host})` : ''}`;
// "~" and one "*" in the last part of a path; the newest match wins.
export function findLog(path) {
  const p = String(path).replace(/^~(?=\/)/, homedir()), b = basename(p);
  if (!b.includes('*')) return existsSync(p) && statSync(p).isFile() ? p : null;
  const re = new RegExp(`^${b.split('*').map(escape).join('.*')}$`), d = dirname(p);
  return (existsSync(d) ? readdirSync(d) : []).filter((f) => re.test(f)).map((f) => join(d, f)).filter((f) => statSync(f).isFile()).sort((a, x) => statSync(x).mtimeMs - statSync(a).mtimeMs)[0] || null;
}
const full = (root, c) => { try { return execFileSync('git', ['rev-parse', '--verify', '--quiet', `${c}^{commit}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || c; } catch { return c; } };

/** One result from its log. project = { name, root, suites } → what was stored, or an Error that says why not. */
export function addResult(project, { suite, commit, log, line, host, at, expect }, { dir = CONFIG_DIR, dry = false, now = Date.now() } = {}) {
  if (!NAME.test(suite || '')) throw new Error('name the suite');
  const file = log && findLog(log);
  if (!file) throw new Error(`no log at ${log}`);
  const s = slug(project.name), def = project.suites?.[suite] || {}, raw = readFileSync(file), r = readLog(raw.toString('utf8'), { line, suite, build: def.action === 'build' });
  if (!r) throw new Error(`${basename(file)} holds no test result${line ? ` for "${line}"` : ''}`);
  if (r.commit && commit && !r.commit.startsWith(commit) && !commit.startsWith(r.commit)) throw new Error(`${basename(file)} says it tested ${r.commit}, not ${commit}`);
  commit = commit || r.commit;
  if (!SHA.test(commit || '')) throw new Error('say which commit was tested (--commit)');
  const counts = r.passed == null ? null : [r.passed, r.failed, r.skipped];
  if (expect && (!counts || String(expect).split('/').some((n, i) => n !== '' && Number(n) !== counts[i]))) throw new Error(`${basename(file)} says ${counts ? counts.join('/') : 'no counts'}, not ${expect}`);
  const ended = at ? Date.parse(at) : Math.round(statSync(file).mtimeMs);
  if (!(ended <= now + 60_000)) throw new Error('that time is not in the past');
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const runs = join(dir, 'runs', s), seen = (existsSync(runs) ? readdirSync(runs) : []).map((f) => json(join(runs, f))).some((x) => x?.kind === 'added' && x.suites?.some((y) => y.name === suite && y.evidence?.sha256 === sha256 && y.evidence?.line === (line || undefined)));
  const endedAt = new Date(ended).toISOString(), summary = words(r, host);
  const record = { project: project.name, kind: 'added', ok: r.ok, startedAt: new Date(ended - (r.ms || 0)).toISOString(), endedAt, addedAt: new Date(now).toISOString(), host: host || null, commit: full(project.root, commit), os: null, osBuild: null, xcode: null,
    suites: [{ name: suite, type: def.type || null, description: def.description || null, destination: def.destination || null, ok: r.ok, skipped: false, ms: r.ms || 0, summary, evidence: { file: basename(file), sha256, bytes: raw.length, ...(line ? { line } : {}) } }] };
  if (!dry && !seen) {
    put(join(dir, 'evidence', s, `${sha256}.log.gz`), gzipSync(raw));
    // Two results can carry the same time (one file, many lines): each gets a file of its own.
    let f = endedAt.replace(/[:.]/g, '-'), n = 0; while (existsSync(join(runs, `${f}${n ? `-${n}` : ''}.json`))) n++;
    put(join(runs, `${f}${n ? `-${n}` : ''}.json`), JSON.stringify(record, null, 2));
    const latest = join(dir, 'latest', `${s}.json`); if (!(String(json(latest)?.endedAt || '') >= endedAt)) put(latest, JSON.stringify(record, null, 2));
  }
  return { ok: r.ok, summary, commit: record.commit, seen };
}

/** Remember which commit a build was made from. `tests`: folders that hold only tests, besides the usual ones. `counts`:
 *  { suite: [other names its result can come under] }.
 *  `required`: the suites this build's release needs, when the config in the checkout is another one. */
export function addBuild(project, { version, build, commit, tests, counts, required }, { dir = CONFIG_DIR, dry = false, now = Date.now() } = {}) {
  if (!/^\d+(\.\d+)*$/.test(version || '') || !/^\d+(\.\d+)*$/.test(String(build || '')) || !SHA.test(commit || '')) throw new Error('a build needs its version, build number and commit');
  const list = (v) => (Array.isArray(v) ? v : []).filter((x) => typeof x === 'string' && x.length > 0 && x.length < 200), path = join(dir, 'builds', `${slug(project.name)}.json`), had = json(path) || {};
  const same = (b) => b.version === version && String(b.build) === String(build), old = (had.builds || []).find(same), entry = { version, build: String(build), commit: full(project.root, commit), at: old?.at || new Date(now).toISOString() };
  const out = { project: project.name, builds: old ? had.builds.map((b) => (same(b) ? entry : b)) : [...(had.builds || []), entry].slice(-30), tests: tests ? list(tests) : had.tests || [], counts: counts ? Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, list(v)])) : had.counts || {}, required: required ? list(required) : had.required || [] };
  if (!dry) put(path, JSON.stringify(out, null, 2));
  return entry;
}

/** A file that lists many: { builds: [{ app, version, build, commit, tests, counts }], results: [{ app, suite, commit, log, … }] }. */
export async function addAll(file, { find, dry = false, say = () => {}, dir = CONFIG_DIR, now = Date.now() }) {
  const j = json(file); if (!j) throw new Error(`${file} can't be read`);
  let added = 0, left = 0;
  for (const [kind, list, run] of [['build', j.builds, addBuild], ['result', j.results, addResult]]) for (const x of Array.isArray(list) ? list : []) {
    const what = `${x.app} ${kind === 'build' ? `${x.version} (${x.build})` : x.suite}`;
    try { const r = run(await find(x.app), x, { dir, dry, now }); if (r.seen) say(`= ${what}: already there`); else { added++; say(`${r.ok === false ? '✕' : '✓'} ${what}: ${kind === 'build' ? r.commit.slice(0, 9) : `${r.summary} on ${r.commit.slice(0, 9)}`}`); } }
    catch (e) { left++; say(`– ${what}: NOT added, ${e.message}`); }
  }
  return { added, left };
}
