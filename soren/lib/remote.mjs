// Run a suite's command on a Hank cluster node instead of this machine (see ../hank/README.md,
// "Remote commands"). The project folder is synced to the node (only changed files), the command
// runs there in a private workspace, and the output comes back as if it had run here.
//
//   remote: true
//   remote: { labels: { os: 'linux' }, tools: ['cargo'], collect: ['target/nextest'], collectBack: true,
//             exclude: ['build'], include: ['scripts', 'l10n'], maxFileKb: 1024,
//             fallback: 'local' | 'fail', waitSecs: 1800 }
// Only files git considers part of the project, and no single file over maxFileKb (default 1024), are
// synced; `include` narrows that to the folders the suite really reads.
//
// A suite should only opt in when its command works on a Linux box: no Xcode, no absolute Mac paths.
// If no node is reachable (or none has room before waitSecs), the suite runs locally unless
// `fallback: 'fail'`. SOREN_NO_REMOTE=1 turns remote execution off everywhere.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import { hankBin } from './hank.mjs';

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
const KNOWN_TOOLS = new Set(['cargo', 'node', 'npm', 'python3', 'git', 'make', 'gradle', 'java']);

// Exit codes the hank binary reserves for itself (a job's own exit codes are 1..63).
export const INFRA = 74;
export const BUSY = 75;

/// Which suites run remotely. A suite's own `remote:` wins (`false` forces local). Otherwise the
/// per-user file ~/.soren/remote.json decides, so enabling a suite never means editing a project
/// (and project names stay out of shared repositories):
///   { "projects": { "Blip": { "l10n": true, "core": { "labels": { "os": "linux" } } } } }
export function remoteOptions(suite, ctx = {}, env = process.env, home = homedir()) {
  if (env.SOREN_NO_REMOTE) return null;
  let r = suite && suite.remote;
  if (r === undefined) r = userOverride(ctx.project, suite && suite.name, home);
  if (!r) return null;
  return r === true ? {} : r;
}

function userOverride(project, suiteName, home) {
  if (!project || !suiteName) return undefined;
  try {
    const cfg = JSON.parse(readFileSync(join(home, '.soren', 'remote.json'), 'utf8'));
    const want = slug(project);
    for (const [name, suites] of Object.entries(cfg.projects || {})) {
      if (slug(name) === want && suites && Object.hasOwn(suites, suiteName)) return suites[suiteName];
    }
  } catch { /* no file, or not valid JSON: nothing is remote */ }
  return undefined;
}

export function clusterConfigured(home = homedir()) {
  return existsSync(join(home, '.hank', 'cluster.json'));
}

/// The `hank cluster exec` argument list for one command. Pure, so it can be tested.
export function execArgs({ project, root, cwd, cmd, args = [], opts = {}, env = {}, timeoutMs, outDir }) {
  const rel = relative(root, cwd);
  const a = ['cluster', 'exec', '--project', project, '--root', root];
  if (rel) a.push('--cwd', rel.split('\\').join('/'));
  a.push('--timeout', String(Math.max(1, Math.round((timeoutMs || 30 * 60_000) / 1000))));
  a.push('--wait', String(opts.waitSecs || 1800));
  const tools = opts.tools || (KNOWN_TOOLS.has(basename(cmd)) ? [basename(cmd)] : []);
  for (const t of tools) a.push('--tool', t);
  for (const [k, v] of Object.entries(opts.labels || {})) a.push('--label', `${k}=${v}`);
  for (const c of opts.collect || []) a.push('--collect', c);
  for (const x of opts.exclude || []) a.push('--exclude', x);
  for (const x of opts.include || []) a.push('--include', x);
  if (opts.maxFileKb) a.push('--max-file-kb', String(opts.maxFileKb));
  for (const [k, v] of Object.entries(env)) a.push('--env', `${k}=${v}`);
  a.push('--out', outDir, '--', cmd, ...args);
  return a;
}

/// Same contract as `capture()` in runners.mjs: resolves { code, out }, plus `remoteNode` when it ran remotely.
export function remoteCapture(cmd, args, { cwd }, ctx, suite, local, opts = remoteOptions(suite, ctx) || {}) {
  const fallback = () => { ctx.log?.('[remote] running locally instead'); return local(); };
  const bin = hankBin({}, ctx.env || process.env);
  const rel = relative(ctx.root, cwd);
  if (!bin) return ctx.log?.('[remote] hank binary not built (cargo build --release in _shared/hank)'), fallback();
  if (!clusterConfigured()) return ctx.log?.('[remote] no ~/.hank/cluster.json (hank cluster add ...)'), fallback();
  if (rel.startsWith('..') || isAbsolute(rel)) return ctx.log?.('[remote] working directory is outside the project'), fallback();
  const project = `${slug(ctx.project || basename(ctx.root))}${ctx.checkoutTag ? '-' + slug(ctx.checkoutTag) : ''}`.slice(0, 60);
  const outDir = opts.collectBack ? ctx.root : join(tmpdir(), `soren-remote-${project}-${slug(suite.name)}`);
  const argv = execArgs({ project, root: ctx.root, cwd, cmd, args, opts, env: suite.env || {}, timeoutMs: suite.timeoutMs, outDir });
  return new Promise((resolve) => {
    let out = '', info = '';
    const child = spawn(bin, argv, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const feed = (stream, isInfo) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, '');
          buf = buf.slice(i + 1);
          if (isInfo) info += line + '\n'; else out += line + '\n';
          if (!ctx.quiet && line.trim()) ctx.log?.(line);
        }
      });
      stream.on('end', () => { if (buf) { if (isInfo) info += buf; else out += buf; } });
    };
    feed(child.stdout, false);
    feed(child.stderr, true);
    child.on('error', (e) => { ctx.log?.(`[remote] cannot start hank: ${e.message}`); resolve(fallback()); });
    child.on('close', async (code) => {
      const node = (info.match(/ran on (\S+) in/) || [])[1];
      if (code === INFRA || code === BUSY) {
        const why = code === BUSY ? 'no node had room' : (info.match(/hank cluster exec: (.*)/) || [])[1] || 'cluster error';
        if (opts.fallback === 'fail') return resolve({ code: -1, out: `${out}${info}`, remoteNode: node, infra: why });
        ctx.log?.(`[remote] ${why}`);
        return resolve(await fallback());
      }
      resolve({ code: code ?? -1, out, remoteNode: node });
    });
  });
}
