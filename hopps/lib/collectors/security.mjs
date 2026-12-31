// What GitHub's scanners have open for every repository behind an app, read with the `gh` CLI's own sign-in
// (Hopps never sees the token), plus your private audit file. Read only: it changes no alert and no repo.
// lib/posture.mjs turns it into the Security page.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { homedir } from 'node:os';
import { get, putSnapshot, now } from '../db.mjs';
import { parseAudit, isRepo } from '../posture.mjs';
import { notify } from '../notify.mjs';

const run = promisify(execFile);
export const meta = { name: 'security', label: 'Security: GitHub alerts + audit file', everyMinutes: 180 };
const onPath = (bin) => (process.env.PATH || '').split(delimiter).some((d) => d && existsSync(join(d, bin)));
export const needs = async () => (onPath('gh') ? null : 'the GitHub CLI (gh), signed in, on the node that collects');

// GitHub answers "that scanner is off here" with 403 or 404. That is an answer. Anything else is a failure.
export async function ghApi(path, { raw = false } = {}) {
  try {
    const { stdout } = await run('gh', ['api', '-H', `Accept: application/vnd.github${raw ? '.raw' : ''}+json`, path], { timeout: 60_000, maxBuffer: 32 << 20 });
    return { status: 200, body: raw ? stdout : JSON.parse(stdout) };
  } catch (e) {
    const status = Number(/HTTP (\d{3})/.exec(e.stderr || '')?.[1]);
    if (status === 403 || status === 404) return { status, message: String(e.stderr).slice(0, 300) };
    throw new Error(status ? `GitHub answered ${status}` : /auth login|not logged/i.test(e.stderr || '') ? 'gh is not signed in: run "gh auth login"' : `gh failed: ${String(e.stderr || e.message).split('\n')[0].slice(0, 160)}`);
  }
}

const SEVERITY = { critical: 'critical', high: 'high', medium: 'medium', moderate: 'medium', low: 'low' };
const word = (v, max = 120) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
const iso = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const SCAN = /codeql|code-scanning|semgrep/i;
const limited = (r) => r.status === 403 && /rate limit|abuse/i.test(r.message);

/** One repository. `api` is swapped out by tests. A check that couldn't be read keeps its last result and date. */
export async function readRepo(repo, { api = ghApi, before = null, at = now() } = {}) {
  const out = { alerts: [] }, errors = [];
  const check = async (key, kind, fn) => {
    try { const r = await fn(); if (!r) return; const { alerts = [], ...c } = r; out[key] = c; out.alerts.push(...alerts); } catch (e) {
      errors.push(e.message);
      if (before?.[key]) out[key] = before[key];
      out.alerts.push(...(before?.alerts || []).filter((a) => a.kind === kind));
    }
  };
  const ask = async (path) => { const r = await api(`repos/${repo}${path}`); if (limited(r)) throw new Error('GitHub asked Hopps to slow down'); return r; };
  await check('libs', 'library', async () => {
    const r = await ask('/dependabot/alerts?state=open&per_page=100');
    if (r.status !== 200) return { r: 'none', at, note: /disabled/i.test(r.message) ? 'Library alerts are switched off for this repository' : "GitHub doesn't let Hopps read the library alerts" };
    const alerts = r.body.map((a) => ({ kind: 'library', number: a.number, name: word(a.dependency?.package?.name), severity: SEVERITY[a.security_advisory?.severity] || 'high', build: a.dependency?.scope === 'development', fixed: word(a.security_vulnerability?.first_patched_version?.identifier, 40) || null, at: iso(a.created_at) }));
    return { r: alerts.length ? 'found' : 'ok', n: alerts.length, at, alerts };
  });
  await check('code', 'code', async () => {
    const w = await ask('/actions/workflows?per_page=100');
    if (w.status !== 200) return { r: 'none', at: null, note: "GitHub doesn't let Hopps see the scans" };
    const scans = w.body.workflows.filter((x) => SCAN.test(`${x.path} ${x.name}`));
    const on = scans.filter((x) => x.state === 'active');
    if (!on.length) return { r: 'none', at: null, note: scans.length ? 'The code scan is switched off' : 'No code scan is set up' };
    const main = (await ask('')).body?.default_branch;
    const runs = (await Promise.all(on.map(async (x) => {
      const r = await ask(`/actions/workflows/${Number(x.id)}/runs?branch=${encodeURIComponent(main)}&status=completed&per_page=20`);
      const done = r.status === 200 ? r.body.workflow_runs.filter((y) => ['success', 'failure', 'timed_out', 'startup_failure'].includes(y.conclusion)) : [];
      // The date is the last scan that finished well: a failing scan checks nothing.
      const good = done.find((y) => y.conclusion === 'success');
      return done.length ? { at: iso(good?.updated_at), failed: done[0].conclusion !== 'success', tool: /semgrep/i.test(`${x.path} ${x.name}`) ? 'Semgrep' : 'CodeQL' } : null;
    }))).filter(Boolean);
    if (!runs.length) return { r: 'none', at: null, note: 'The code scan has never run' };
    const a = await ask('/code-scanning/alerts?state=open&per_page=100'); // off on a private repo without that plan: then the scan's own result is all there is
    const alerts = a.status === 200 ? a.body.map((x) => ({ kind: 'code', number: x.number, name: word(x.rule?.description || x.rule?.id, 160), severity: SEVERITY[x.rule?.security_severity_level] || 'low', at: iso(x.created_at) })) : [];
    const failed = runs.some((x) => x.failed), oldest = runs.map((x) => x.at || '').sort()[0] || null;
    return { r: failed || alerts.length ? 'found' : 'ok', n: alerts.length, failed, at: oldest, tool: [...new Set(runs.map((x) => x.tool))].sort().join(' and '), alerts };
  });
  await check('secrets', 'secret', async () => {
    const r = await ask('/secret-scanning/alerts?state=open&per_page=100&hide_secret=true');
    if (r.status !== 200) return { r: 'none', at, note: "GitHub's leak alarm is off" };
    // Only what kind of key it is, never the key.
    const alerts = r.body.map((x) => ({ kind: 'secret', number: x.number, name: word(x.secret_type_display_name || x.secret_type, 80), severity: 'critical', at: iso(x.created_at) }));
    return { r: alerts.length ? 'found' : 'ok', n: alerts.length, at, alerts };
  });
  return { ...out, readAt: errors.length ? before?.readAt || null : at, ...(errors.length ? { error: errors[0] } : {}) };
}

export const repoFromRemote = (url) => { const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(String(url || '').trim()); return m && isRepo(m[1]) ? m[1] : null; };
async function remoteOf(app) {
  for (const dir of [app.repoDir, app.dir].filter(Boolean)) {
    try { const r = repoFromRemote((await run('git', ['-C', dir, 'remote', 'get-url', 'origin'], { timeout: 10_000 })).stdout); if (r) return r; } catch { /* no checkout here */ }
  }
  return null;
}

/** Your audit file: a path on this Mac, or a file in a private repository read through gh. */
export async function readAudit(where, api = ghApi) {
  if (!where) return null;
  if (where.file) return readFile(where.file.replace(/^~(?=\/)/, homedir()), 'utf8');
  if (!isRepo(where.repo) || !where.path) throw new Error('security.audit needs { repo: "owner/name", path } or { file }');
  const path = where.path.split('/').filter((p) => p && p !== '.' && p !== '..').map(encodeURIComponent).join('/');
  const r = await api(`repos/${where.repo}/contents/${path}${where.ref ? `?ref=${encodeURIComponent(where.ref)}` : ''}`, { raw: true });
  if (r.status !== 200) throw new Error(`${where.repo} has no ${where.path} that gh can read`);
  return r.body;
}

const stored = (key) => { try { return JSON.parse(get("SELECT json FROM snapshots WHERE source = 'security' AND app = '_board' AND key = ?", key)?.json || 'null'); } catch { return null; } };

export async function collect({ cfg, apps, api = ghApi, log = () => {} }) {
  const at = now(), problems = [];
  // A file that can't be read or isn't an audit leaves the last good one in place. Its checks age by themselves.
  try {
    const file = await readAudit(cfg.security?.audit, api);
    if (file) { parseAudit(file); putSnapshot('security', '_board', 'audit', { file, readAt: at }); }
  } catch (e) { problems.push(`audit file: ${e.message}`); log(`audit file: ${e.message}`); }
  let audited = [];
  try { const s = stored('audit'); audited = s ? parseAudit(s.file).apps.flatMap((a) => a.repos) : []; } catch { /* none */ }

  const remotes = [];
  for (const a of apps.filter((x) => !x.ignore && !x.archived && x.name !== 'Archived')) { const repo = await remoteOf(a); if (repo) remotes.push({ app: a.name, repo }); }
  const seen = new Map();
  for (const r of [...audited, ...remotes.map((x) => x.repo)]) if (!seen.has(r.toLowerCase())) seen.set(r.toLowerCase(), r);
  const queue = [...seen.values()], before = stored('github')?.repos || {}, repos = {};
  // Four at a time: a few hundred small reads, far below GitHub's hourly limit.
  await Promise.all(Array.from({ length: 4 }, async () => { for (let r; (r = queue.shift());) repos[r] = await readRepo(r, { api, before: before[r], at }); }));
  // An app's own checkout may spell the repo's name differently from the audit file.
  const spelled = remotes.map((x) => ({ ...x, repo: seen.get(x.repo.toLowerCase()) }));
  const failed = Object.values(repos).filter((r) => r.error), total = Object.keys(repos).length;
  if (failed.length) problems.push(`${failed.length} of ${total} repositories couldn't be read fully: ${failed[0].error}`);
  putSnapshot('security', '_board', 'github', { at: total && failed.length === total ? stored('github')?.at || null : at, repos, remotes: spelled, problem: problems[0] || null });
  // The one thing worth a buzz: a key someone else can read. Once per key.
  for (const [repo, r] of Object.entries(repos)) for (const a of r.alerts.filter((x) => x.kind === 'secret')) notify({ type: 'security', title: 'Leaked key', body: `GitHub found one in ${repo}: ${a.name}. Change it first.`, key: `security:secret:${repo}:${a.number}` });
  if (total && failed.length === total) throw new Error(failed[0].error);
  const open = Object.values(repos).reduce((n, r) => n + r.alerts.length, 0);
  return `${total} repositories · ${open} open ${open === 1 ? 'alert' : 'alerts'}${problems.length ? ` · ${problems[0]}` : ''}`;
}
