// The Security page, with made-up apps, repositories and findings. No network, no gh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-posture-'));
const P = await import('./posture.mjs');
const { readRepo, collect, repoFromRemote, readAudit } = await import('./collectors/security.mjs');
const { get, exec, open } = await import('./db.mjs');
const notify = await import('./notify.mjs');

const NOW = Date.parse('2031-05-10T12:00:00Z'), ago = (d) => new Date(NOW - d * 86400_000).toISOString();
const ok = (d) => ({ r: 'ok', at: ago(d), note: '' });
const checks = (o = {}) => ({ secrets: ok(1), build: ok(1), audit: ok(1), privacy: ok(1), ...o });
const audit = (apps, findings = []) => P.parseAudit({ owner: 'example', audit: { last: ago(1) }, apps: apps.map((a) => ({ group: 'app', repos: [a.id], checks: checks(), ...a, name: a.name || a.id })), findings });
const repo = (o = {}) => ({ libs: { r: 'ok', n: 0, at: ago(0) }, code: { r: 'ok', n: 0, at: ago(3), tool: 'CodeQL' }, secrets: { r: 'ok', n: 0, at: ago(0) }, alerts: [], ...o });
const github = (repos) => ({ at: ago(0), repos: Object.fromEntries(Object.entries(repos).map(([k, v]) => [`example/${k}`, v])) });
const status = (o) => P.board({ now: NOW, ...o }).apps[0].status;
const finding = (o) => ({ id: 'f1', apps: ['kite'], title: 'A made-up problem', severity: 'high', state: 'handed over', ...o });

test('green needs every check, in time', () => {
  const a = audit([{ id: 'kite' }]);
  assert.equal(status({ audit: a, github: github({ kite: repo() }) }), 'green');
  assert.equal(status({ audit: a }), 'unknown', 'GitHub never read');
  assert.equal(status({ audit: a, github: github({ kite: repo({ libs: { r: 'none', at: null, note: 'off' } }) }) }), 'unknown', 'a scanner that is off');
  for (const [k, c] of Object.entries(P.CHECKS)) {
    const old = { r: 'ok', at: ago(c.days + 0.1), note: '' }, fromGithub = k === 'libs' || k === 'code';
    assert.equal(status({ audit: audit([{ id: 'kite', checks: checks(fromGithub ? {} : { [k]: old }) }]), github: github({ kite: repo(fromGithub ? { [k]: { ...old, n: 0 } } : {}) }) }), 'unknown', `${k} too old`);
  }
  assert.equal(status({ audit: audit([{ id: 'kite', checks: checks({ audit: { r: 'ok', at: null } }) }]), github: github({ kite: repo() }) }), 'unknown', 'a result without a date');
  assert.equal(status({ audit: audit([{ id: 'kite', checks: checks({ audit: { r: 'ok', at: ago(-30) } }) }]), github: github({ kite: repo() }) }), 'unknown', 'a date in the future');
});

test('an app nobody audited shows up as unknown, and is not listed twice', () => {
  const b = P.board({ now: NOW, audit: audit([{ id: 'kite', aliases: ['Neon Kite'] }]), github: github({ kite: repo(), drum: repo() }), known: [{ name: 'neon kite' }, { name: 'Other name', repo: 'Example/Kite' }, { name: 'Drum', repo: 'example/drum' }] });
  assert.deepEqual(b.apps.map((a) => [a.name, a.status]), [['Drum', 'unknown'], ['kite', 'green']]);
  assert.deepEqual(b.counts, { red: 0, yellow: 0, unknown: 1, green: 1 });
});

test('colors follow the worst open finding; fixed, accepted and not-yet-released ones do not count', () => {
  const g = github({ kite: repo() }), s = (...f) => status({ audit: audit([{ id: 'kite' }], f), github: g });
  assert.equal(s(finding()), 'red');
  assert.equal(s(finding({ severity: 'medium' })), 'yellow');
  assert.equal(s(finding({ severity: 'low' })), 'green');
  assert.equal(s(finding({ state: 'fixed' })), 'green');
  assert.equal(s(finding({ state: 'accepted' })), 'green');
  assert.equal(s(finding({ before: true })), 'green');
  assert.equal(s(finding({ severity: 'nonsense', state: 'whatever' })), 'red', 'an unknown word never makes it harmless');
});

test('the short text is used only while it speaks of the worst open problem', () => {
  const g = github({ kite: repo() }), worst = ['f1', 'Short words'];
  const text = (f) => P.board({ now: NOW, audit: audit([{ id: 'kite', worst }], f), github: g }).apps[0].worst?.text;
  assert.equal(text([finding()]), 'Short words');
  assert.equal(text([finding({ state: 'fixed' }), finding({ id: 'f2', title: 'Another', severity: 'medium' })]), 'Another');
  assert.equal(text([finding({ severity: 'medium' }), finding({ id: 'f2', title: 'Worse' })]), 'Worse');
  assert.equal(text([finding({ state: 'fixed' })]), undefined);
});

test('GitHub alerts: urgent when a fix exists, calmer without one or in a build tool, once when the audit has it', () => {
  const lib = (o) => ({ kind: 'library', number: 1, name: 'left-kite', severity: 'high', fixed: '2.0.0', build: false, at: ago(1), ...o });
  const s = (alert, f = []) => P.board({ now: NOW, audit: audit([{ id: 'kite' }], f), github: github({ kite: repo({ libs: { r: 'found', n: 1, at: ago(0) }, alerts: [alert] }) }) }).apps[0];
  assert.equal(s(lib()).status, 'red');
  assert.equal(s(lib({ fixed: null })).status, 'yellow');
  assert.equal(s(lib({ build: true })).status, 'yellow');
  assert.equal(s(lib(), [finding({ severity: 'medium', packages: ['left-kite'] })]).open.length, 1);
  const leak = P.board({ now: NOW, audit: audit([{ id: 'kite' }]), github: github({ kite: repo({ secrets: { r: 'found', n: 1, at: ago(0) }, alerts: [{ kind: 'secret', number: 4, name: 'Example token', severity: 'critical', at: ago(0) }] }) }) }).apps[0];
  assert.equal(leak.status, 'red');
  assert.equal(leak.checks.secrets.r, 'found');
});

test('two repositories: the one checked longest ago decides', () => {
  const a = audit([{ id: 'kite', repos: ['kite', 'kite-mac'] }]);
  const row = P.board({ now: NOW, audit: a, github: github({ kite: repo(), 'kite-mac': repo({ code: { r: 'ok', n: 0, at: ago(20), tool: 'CodeQL' } }) }) }).apps[0];
  assert.equal(row.checks.code.at, ago(20)); assert.equal(row.checks.code.stale, true); assert.equal(row.status, 'unknown');
  assert.equal(status({ audit: a, github: github({ kite: repo() }) }), 'unknown');
});

test('a broken audit file is refused; odd entries are dropped', () => {
  assert.throws(() => P.parseAudit('{'), /not valid JSON/);
  assert.throws(() => P.parseAudit('{"apps":[]}'), /needs/);
  const a = P.parseAudit({ owner: 'example', apps: [{ id: 'k', name: 'K', repos: ['../x', 'ok', 'a/b/c'] }], findings: [{ id: 'x', title: 'no app', apps: ['zz'] }, null] });
  assert.deepEqual(a.apps[0].repos, ['example/ok']); assert.equal(a.findings.length, 0);
});

// ---- the collector ------------------------------------------------------------------------------
const answers = (o = {}) => async (path) => {
  const p = path.replace(/^repos\/[^/]+\/[^/?]+/, '');
  for (const [k, v] of Object.entries({
    '/dependabot': { status: 200, body: [] }, '/actions/workflows?': { status: 200, body: { workflows: [{ id: 7, name: 'CodeQL', path: '.github/workflows/codeql.yml', state: 'active' }] } },
    '/actions/workflows/7/runs': { status: 200, body: { workflow_runs: [{ conclusion: 'success', updated_at: ago(2) }] } }, '/code-scanning': { status: 404, message: 'no analysis found' }, '/secret-scanning': { status: 404, message: 'disabled' }, ...o,
  })) if (p.startsWith(k)) { if (v instanceof Error) throw v; return v; }
  return { status: 200, body: { default_branch: 'main' } };
};

test('reading a repository: off is an answer, a failure keeps the last result with its old date', async () => {
  const r = await readRepo('example/kite', { api: answers(), at: ago(0) });
  assert.deepEqual([r.libs.r, r.code.r, r.code.at, r.secrets.r, r.error], ['ok', 'ok', ago(2), 'none', undefined]);
  assert.equal((await readRepo('example/kite', { api: answers({ '/dependabot': { status: 403, message: 'Dependabot alerts are disabled' } }) })).libs.r, 'none');
  const later = await readRepo('example/kite', { api: answers({ '/dependabot': new Error('GitHub answered 502') }), before: r, at: ago(-1) });
  assert.equal(later.libs.at, ago(0)); assert.match(later.error, /502/);
  assert.equal((await readRepo('example/kite', { api: answers({ '/dependabot': { status: 403, message: 'API rate limit exceeded' } }), before: r })).libs.r, 'ok', 'a rate limit is not "switched off"');
  const broken = await readRepo('example/kite', { api: answers({ '/actions/workflows/7/runs': { status: 200, body: { workflow_runs: [{ conclusion: 'failure', updated_at: ago(0) }, { conclusion: 'success', updated_at: ago(9) }] } } }) });
  assert.equal(broken.code.r, 'found'); assert.equal(broken.code.at, ago(9), 'a failing scan does not refresh the date');
  assert.equal((await readRepo('example/kite', { api: answers({ '/actions/workflows?': { status: 200, body: { workflows: [] } } }) })).code.r, 'none');
  // Semgrep gives an alert no security level, only "error": that still counts.
  const plain = await readRepo('example/kite', { api: answers({ '/code-scanning': { status: 200, body: [{ number: 1, rule: { id: 'a', severity: 'error' } }, { number: 2, rule: { id: 'b', severity: 'warning' } }, { number: 3, rule: { id: 'c', severity: 'error', security_severity_level: 'high' } }] } }) });
  assert.deepEqual(plain.alerts.map((a) => a.severity), ['medium', 'low', 'high']);
});

test('collecting: a leaked key buzzes once, its value is never kept, a bad audit file leaves the good one', async () => {
  open(':memory:');
  const heard = []; notify._setSink((n) => heard.push(n));
  const file = join(process.env.HOPPS_HOME, 'audit.json');
  writeFileSync(file, JSON.stringify({ owner: 'example', apps: [{ id: 'kite', name: 'Kite', group: 'app', repos: ['kite'], checks: checks() }], findings: [] }));
  const api = answers({ '/secret-scanning': { status: 200, body: [{ number: 3, secret_type_display_name: 'Example token', secret: 'NEVER-STORE-ME', created_at: ago(0) }] } });
  const cfg = { security: { audit: { file } } };
  await collect({ cfg, apps: [], api }); await collect({ cfg, apps: [], api });
  assert.equal(heard.length, 1); assert.equal(heard[0].type, 'security');
  assert.ok(!get("SELECT group_concat(json) j FROM snapshots WHERE source = 'security'").j.includes('NEVER-STORE-ME'));
  assert.equal(P.current().apps[0].status, 'red');
  writeFileSync(file, 'oops');
  assert.match(await collect({ cfg, apps: [], api }), /audit file/);
  assert.equal(P.current().apps.length, 1);
  notify._setSink(null); exec("DELETE FROM snapshots WHERE source = 'security'");
});

test('repository names come only from GitHub remotes; the audit path cannot climb out', async () => {
  for (const u of ['https://github.com/example/kite.git', 'git@github.com:example/kite.git', 'ssh://git@github.com/example/kite', 'https://user@github.com/example/kite']) assert.equal(repoFromRemote(u), 'example/kite', u);
  for (const u of ['https://github.com.evil.example/a/b', 'https://gitlab.com/a/b', 'file:///x/y', '', 'https://github.com/a/..']) assert.equal(repoFromRemote(u), null, u);
  let asked; await readAudit({ repo: 'example/private', path: '../../user/a b.json', ref: 'x&y' }, async (p) => { asked = p; return { status: 200, body: '{}' }; });
  assert.equal(asked, 'repos/example/private/contents/user/a%20b.json?ref=x%26y');
  await assert.rejects(readAudit({ repo: '-x', path: 'a' }), /needs/);
});

test('GitHub says "slow down": the pass stops, keeps what it read, and comes back only for the gaps', async () => {
  open(':memory:'); exec("DELETE FROM snapshots WHERE source = 'security'");
  const { retryAt } = await import('./collectors/security.mjs'), { isDue } = await import('./scheduler.mjs');
  const file = join(process.env.HOPPS_HOME, 'round.json'), names = ['a', 'b', 'c', 'd'];
  writeFileSync(file, JSON.stringify({ owner: 'example', apps: names.map((id) => ({ id, name: id, group: 'app', repos: [id], checks: checks() })), findings: [] }));
  let clock = NOW, budget = 8, busy = 0, most = 0; const asked = [];
  const base = answers();
  const api = async (path) => {
    if (path === 'rate_limit') return { status: 200, body: { resources: { core: { remaining: 4000, reset: NOW / 1000 } } } };
    most = Math.max(most, ++busy); await new Promise((r) => setTimeout(r, 1)); busy--;
    if (budget-- <= 0) return { status: 403, message: 'You have exceeded a secondary rate limit' };
    asked.push(path.split('/')[2].split('?')[0]); return base(path);
  };
  const go = () => collect({ cfg: { security: { audit: { file } } }, apps: [], api, pause: 0, clock: () => clock });
  const missing = () => P.current([], clock).apps.filter((x) => x.checks.libs.r !== 'ok' || x.checks.code.r !== 'ok').map((x) => x.name).sort();
  assert.match(await go(), /1 of 4 repositories read\. GitHub asked for a pause/);
  assert.equal(most, 1, 'one read at a time');
  assert.deepEqual(missing(), ['b', 'c', 'd']);
  assert.equal(retryAt(), new Date(NOW + 5 * 60_000).toISOString(), 'back in 5 minutes, not 3 hours');
  assert.ok(budget >= -2, 'it stops asking after the first refusal');
  // still limited: it waits longer, and nothing already read is lost
  clock += 5 * 60_000; budget = 0; await go();
  assert.equal(retryAt(), new Date(clock + 10 * 60_000).toISOString()); assert.deepEqual(missing(), ['b', 'c', 'd']);
  // the rest fits now; "a" isn't asked again
  clock += 10 * 60_000; budget = 1000; asked.length = 0; await go();
  assert.ok(!asked.includes('a')); assert.deepEqual(missing(), []); assert.equal(retryAt(), null);
  // the next round reads everything, and a cut-off round starts with the oldest
  clock += 3 * 3600_000; asked.length = 0; await go(); assert.deepEqual([...new Set(asked)].sort(), names);
  // the scheduler comes back at the named time
  exec("INSERT OR REPLACE INTO runs (source, status, last_start) VALUES ('security', 'ok', ?)", new Date(Date.now() - 10 * 60_000).toISOString());
  const c = (at) => ({ meta: { name: 'security', everyMinutes: 180 }, retryAt: () => at });
  assert.equal(isDue(c(new Date(Date.now() - 1000).toISOString())), true);
  assert.equal(isDue(c(new Date(Date.now() + 60_000).toISOString())), false);
  assert.equal(isDue(c(new Date(Date.now() - 20 * 60_000).toISOString())), false); assert.equal(isDue(c(null)), false);
});

test('with too little of the hour left it asks for nothing and waits for the reset', async () => {
  open(':memory:'); exec("DELETE FROM snapshots WHERE source = 'security'");
  const { retryAt } = await import('./collectors/security.mjs');
  const file = join(process.env.HOPPS_HOME, 'low.json'); writeFileSync(file, JSON.stringify({ owner: 'example', apps: [{ id: 'a', name: 'a', group: 'app', repos: ['a'], checks: checks() }], findings: [] }));
  let n = 0; const reset = NOW + 20 * 60_000;
  await collect({ cfg: { security: { audit: { file } } }, apps: [], pause: 0, clock: () => NOW, api: async (p) => { if (p === 'rate_limit') return { status: 200, body: { resources: { core: { remaining: 3, reset: reset / 1000 } } } }; n++; return { status: 200, body: [] }; } });
  assert.equal(n, 0); assert.equal(retryAt(), new Date(reset + 60_000).toISOString());
});
