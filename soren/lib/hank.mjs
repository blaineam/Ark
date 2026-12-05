// `hank` suite type: replay a Hank flow (JSON steps against devices, simulators, emulators or
// browsers) and gate on its exit code. Hank does its own admission control, so many suites can
// ask for devices at once without overloading the host. See ../hank/README.md.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import http from 'node:http';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const abs = (root, p) => (!p ? root : isAbsolute(p) ? p : join(root, p));

export function hankBin(suite = {}, env = process.env) {
  if (suite.bin) return existsSync(suite.bin) ? suite.bin : null; // an explicit path never falls back
  const candidates = [ env.HANK_BIN, join(HERE, '..', '..', 'hank', 'target', 'release', 'hank'), join(HERE, '..', '..', 'hank', 'target', 'debug', 'hank')];
  return candidates.find((p) => p && existsSync(p)) || null;
}

/// A free local TCP port.
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

const fill = (v, vars) => String(v).replace(/\{(port|url)\}|\$\{(SERVE_PORT|SERVE_URL)\}/g, (_, a, b) => vars[(a || b).toLowerCase().replace('serve_', '')]);

/// Poll `url` until it answers with a status below 500, or give up after `timeoutMs`.
export async function waitForUrl(url, timeoutMs, probe = (u) => new Promise((res) => { http.get(u, (r) => { r.resume(); res(r.statusCode < 500); }).on('error', () => res(false)); })) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (await probe(url)) return true; await new Promise((r) => setTimeout(r, 300)); }
  return false;
}

/// `serve: { cmd, args, cwd, env, url, readyTimeoutMs }`: the project's own server, started on a free port for the length of the flow.
/// `{port}` and `{url}` (or `${SERVE_PORT}` / `${SERVE_URL}`) are filled into args, env, url and the flow file, so a flow can say
/// `"url": "${SERVE_URL}/index.html"`. The server is always stopped afterwards.
export async function startServe(serve, root, baseEnv = {}) {
  const port = serve.port && serve.port !== 'auto' ? Number(serve.port) : await freePort();
  const vars = { port, url: '' };
  vars.url = String(serve.url ? fill(serve.url, { port, url: '' }) : `http://127.0.0.1:${port}`).replace(/\/$/, '');
  const env = { ...process.env, ...baseEnv, PORT: String(port), SERVE_PORT: String(port), SERVE_URL: vars.url };
  for (const [k, v] of Object.entries(serve.env || {})) env[k] = fill(v, vars);
  // `static: 'dir'` serves that folder with Soren's own static server; otherwise `cmd`/`args` is the project's server
  const [cmd, args] = serve.static ? [process.execPath, [join(HERE, 'static-serve.mjs'), abs(root, serve.static), String(port)]] : [serve.cmd, (serve.args || []).map((a) => fill(a, vars))];
  const child = spawn(cmd, args, { cwd: abs(root, serve.cwd), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  const take = (d) => { log += String(d); if (log.length > 20000) log = log.slice(-20000); };
  child.stdout.on('data', take); child.stderr.on('data', take);
  let exited = false;
  child.on('exit', () => { exited = true; });
  child.on('error', () => { exited = true; });
  const ok = await Promise.race([waitForUrl(vars.url + (serve.ready || '/'), serve.readyTimeoutMs || 60_000), new Promise((r) => { const t = setInterval(() => { if (exited) { clearInterval(t); r(false); } }, 200); })]);
  const stop = () => new Promise((resolve) => { if (exited) return resolve(); child.once('exit', resolve); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000); });
  return { ok, url: vars.url, port, vars, log: () => log, stop };
}

export function configError(suite, root) {
  if (!suite.flow) return 'no `flow` set (path to a Hank flow .json)';
  if (!existsSync(abs(root, suite.flow))) return `flow not found: ${suite.flow}`;
  try {
    const f = JSON.parse(readFileSync(abs(root, suite.flow), 'utf8'));
    if (!Array.isArray(f.steps)) return 'flow has no `steps` array';
  } catch (e) { return `flow is not valid JSON: ${e.message}`; }
  return null;
}

/// Arguments for the hank binary. `cluster: true` (or an object) sends the flow to whichever node in
/// ~/.hank/cluster.json has room instead of running it on this machine:
///   cluster: { needs: 'sim', labels: { os: 'macos' }, waitSecs: 1800 }
export function buildArgs(suite, root, outDir) {
  const flow = abs(root, suite.flow);
  if (!suite.cluster) return ['run', flow, '--out', outDir];
  const c = suite.cluster === true ? {} : suite.cluster;
  const args = ['cluster', 'run', flow, '--out', outDir];
  if (c.needs) args.push('--needs', String(c.needs));
  for (const [k, v] of Object.entries(c.labels || {})) args.push('--label', `${k}=${v}`);
  if (c.waitSecs) args.push('--wait', String(c.waitSecs));
  return args;
}

export async function runHank(suite, ctx) {
  const t0 = Date.now();
  const done = (ok, summary, output = '') => ({ name: suite.name, ok, ms: Date.now() - t0, summary, output });
  const bad = configError(suite, ctx.root);
  if (bad) return done(false, bad);
  const bin = hankBin(suite, ctx.env || process.env);
  if (!bin) return done(false, 'hank binary not found: build it with `cargo build --release` in _shared/hank, or set HANK_BIN');
  const outDir = abs(ctx.root, suite.out || join('soren-artifacts', String(suite.name).replace(/[^a-z0-9]+/gi, '-')));
  mkdirSync(outDir, { recursive: true });
  let server = null;
  let runSuite = suite;
  if (suite.serve) {
    server = await startServe(suite.serve, ctx.root, ctx.env || {});
    if (!server.ok) { const log = server.log(); await server.stop(); return done(false, `server did not come up at ${server.url}`, log); }
    ctx.log?.(`serving at ${server.url}`);
    const flowText = fill(readFileSync(abs(ctx.root, suite.flow), 'utf8'), server.vars);
    const flowOut = join(outDir, '.flow.json');
    writeFileSync(flowOut, flowText);
    runSuite = { ...suite, flow: flowOut };
  }
  const args = buildArgs(runSuite, ctx.root, outDir);
  const result = await new Promise((resolve) => {
    let out = '';
    const child = spawn(bin, args, { cwd: abs(ctx.root, suite.cwd), env: { ...process.env, ...(ctx.env || {}), ...(suite.env || {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), suite.timeoutMs || 20 * 60_000);
    const take = (d) => { const s = String(d); out += s; for (const l of s.split('\n')) if (l.trim()) ctx.log?.(l); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (e) => { clearTimeout(timer); resolve(done(false, `cannot start hank: ${e.message}`, out)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const steps = (out.match(/^(ok  |FAIL) /gm) || []).length;
      const node = (out.match(/^node: (\S+)/m) || [])[1];
      const where = node ? ` on ${node}` : '';
      resolve(done(code === 0, code === 0 ? `${steps} step(s) ok${where}` : code === 75 ? `no capacity${where || ' (cluster busy)'}` : `exit ${code}${where}`, out));
    });
  });
  if (server) await server.stop();
  return result;
}
runHank.ready = (suite = {}) => {
  const bin = hankBin(suite);
  return bin ? { ok: true, detail: bin } : { ok: false, detail: 'hank binary not built (cargo build --release in _shared/hank)' };
};
