// Knox — the AI backend. 🦊🧠
//
// Provider-pluggable, auto-detected, in priority order:
//
//   1. "claude-code"   — shell out to the `claude` CLI in headless mode
//        (`claude -p "<mission>" --output-format json`) run with the TARGET
//        REPO as cwd, so the model AGENTICALLY reads/greps/follows the whole
//        codebase itself. This is the "full code-level analysis" path.
//        Detected by `which claude`.
//
//   2. "anthropic-api" — direct Anthropic Messages API (ANTHROPIC_API_KEY)
//        with a file-read/grep tool loop Knox implements itself, so a real
//        code-level audit still works without the CLI installed.
//        Detected by a non-empty ANTHROPIC_API_KEY.
//
//   3. "ari"           — the Ari app's loopback inference API (token-auth'd,
//        127.0.0.1). Dispatches to ANY model Ari can reach, including on-device
//        MLX models that are private and free. Runs the same read/grep tool
//        loop. CAVEAT: Ari has no native tool-calling — it prompts for tools and
//        parses them out of text — so tool-calling reliability varies by model.
//        Knox probes the model first and REFUSES rather than silently degrading.
//        Detected by a successful authenticated GET /v1/health.
//
//   4. "none"          — no backend. The caller assembles the mission + a file
//        manifest and prints it for manual paste. Graceful degradation.
//
// `resolveProvider` picks the best AVAILABLE backend; `--provider` overrides.
// Model defaults to a current capable Claude model; `--model` overrides.
//
// Test seam: KNOX_AI_BIN — when set, the claude-code + anthropic-api providers
// both spawn `node $KNOX_AI_BIN` (prompt on argv/stdin, JSON on stdout) so
// self-tests never invoke a real model or hit the network.

import { spawn, spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { ariUrlProblem, escapingSymlinks, excluder, safeResolve } from './guard.mjs';
import { getApiKey, getAriToken, ariTokenSource, ariTokenFromKeychain, keychainAvailable, CREDENTIALS_PATH } from './secrets.mjs';

// 'ari' sits after the two first-party paths in auto-detect priority: it is
// opt-in plumbing that requires the Ari app to be running with its local API
// switched on, so it should never silently win over a working claude-code.
export const PROVIDERS = ['claude-code', 'anthropic-api', 'ari', 'none'];
export const DEFAULT_MODEL = 'claude-opus-4-8';

// The Ari local inference API (see Ari/LocalAPI/LocalInferenceServer.swift).
export const ARI_DEFAULT_URL = 'http://127.0.0.1:8765';
export function ariBaseUrl(prefs) {
  return (process.env.KNOX_ARI_URL || prefs?.ai?.ariUrl || ARI_DEFAULT_URL).replace(/\/+$/, '');
}

// ---- availability detection (used by `knox doctor`) ------------------------

export function claudePath() {
  try {
    if (process.env.KNOX_AI_BIN) return `node ${process.env.KNOX_AI_BIN}`;
    const p = spawnSync('which', ['claude'], { encoding: 'utf8' }).stdout.trim();
    return p || null;
  } catch { return null; }
}

// Broad, synchronous availability check across all safe key sources (env →
// keychain → 0600 file). Never reads or returns the key value itself.
export function keySource() {
  if (process.env.KNOX_AI_BIN) return 'stub';
  if ((process.env.ANTHROPIC_API_KEY || '').trim()) return 'env';
  if (keychainAvailable()) {
    try {
      const r = spawnSync('security', ['find-generic-password', '-s', 'knox-anthropic-api', '-a', process.env.USER || 'knox', '-w'], { encoding: 'utf8' });
      if (r.status === 0 && (r.stdout || '').trim()) return 'keychain';
    } catch { /* ignore */ }
  }
  try { if (JSON.parse(readFileSync(CREDENTIALS_PATH, 'utf8')).anthropicApiKey) return 'file'; } catch { /* ignore */ }
  return null;
}
export function hasApiKey() { return keySource() !== null; }

// Synchronous reachability probe for the Ari local API. detectProviders() is
// sync (knox doctor + resolveProvider depend on that), so this shells out to
// curl with a short timeout rather than using async fetch.
// Returns { available, detail }.
export function ariStatus(prefs) {
  if (process.env.KNOX_AI_BIN) return { available: true, detail: 'KNOX_AI_BIN stub' };
  const url = ariBaseUrl(prefs);
  const problem = ariUrlProblem(url);
  if (problem) return { available: false, detail: problem };
  const src = ariTokenSource();
  if (!src) {
    return { available: false, detail: `no Ari API token (enable Settings → Local Inference API in Ari, then run \`knox setup\`, or set KNOX_ARI_TOKEN)` };
  }
  let token = (process.env.KNOX_ARI_TOKEN || '').trim();
  if (!token) { const pub = ariTokenFromKeychain(); if (pub) token = pub.key; }
  if (!token) {
    // Pull from the same stores getAriToken uses, synchronously.
    if (keychainAvailable()) {
      try {
        const r = spawnSync('security', ['find-generic-password', '-s', 'knox-ari-api', '-a', process.env.USER || 'knox', '-w'], { encoding: 'utf8' });
        if (r.status === 0) token = (r.stdout || '').trim();
      } catch { /* ignore */ }
    }
    if (!token) {
      try { token = JSON.parse(readFileSync(CREDENTIALS_PATH, 'utf8')).ariApiToken || ''; } catch { /* ignore */ }
    }
    if (!token) { const pub = ariTokenFromKeychain(); if (pub) token = pub.key; }
  }
  if (!token) return { available: false, detail: `Ari API token could not be read (source: ${src})` };

  try {
    // The header goes in on stdin: a token in curl's arguments would show in `ps`.
    const r = spawnSync('curl', [
      '-s', '-o', '/dev/null', '-w', '%{http_code}',
      '--max-time', '3',
      '-H', '@-',
      `${url}/v1/health`,
    ], { encoding: 'utf8', input: `Authorization: Bearer ${token.trim()}\n` });
    const code = (r.stdout || '').trim();
    if (code === '200') return { available: true, detail: `Ari reachable at ${url} (token source: ${src})` };
    if (code === '401') return { available: false, detail: `Ari at ${url} rejected the token — regenerate it in Ari and re-run \`knox setup\`` };
    if (code === '000' || !code) return { available: false, detail: `no Ari at ${url} — is Ari running with Settings → Local Inference API enabled?` };
    return { available: false, detail: `Ari at ${url} returned HTTP ${code}` };
  } catch (e) {
    return { available: false, detail: `could not probe ${url}: ${e.message}` };
  }
}

// { 'claude-code': {available, detail}, 'anthropic-api': {...}, ari: {...}, none: {...} }
export function detectProviders(prefs, { probeAri = true } = {}) {
  const cl = claudePath();
  const src = keySource();
  return {
    ari: probeAri ? ariStatus(prefs) : { available: false, detail: 'not probed' },
    'claude-code': cl
      ? { available: true, detail: process.env.KNOX_AI_BIN ? 'KNOX_AI_BIN stub' : cl }
      : { available: false, detail: 'the `claude` CLI is not on PATH' },
    'anthropic-api': src
      ? { available: true, detail: src === 'stub' ? 'KNOX_AI_BIN stub' : `API key present (source: ${src})` }
      : { available: false, detail: 'no API key (set ANTHROPIC_API_KEY, or run `knox setup`)' },
    none: { available: true, detail: 'always available (prints the mission for manual paste)' },
  };
}

// Best available, in priority order — unless an explicit provider is forced.
// Resolution: explicit flag → KNOX_AI_PROVIDER env → prefs.ai.provider → auto.
export function resolveProvider(prefs, explicit) {
  const forced = explicit || process.env.KNOX_AI_PROVIDER || prefs?.ai?.provider;
  if (forced) {
    if (!PROVIDERS.includes(forced)) throw new Error(`unknown provider "${forced}" (expected ${PROVIDERS.join(' / ')})`);
    return forced;
  }
  // The Ari probe sends its token, so it runs only if nothing ahead of Ari is available.
  const det = detectProviders(prefs, { probeAri: false });
  for (const p of PROVIDERS) if (p !== 'none' && (p === 'ari' ? ariStatus(prefs) : det[p]).available) return p;
  return 'none';
}

// ---- running an audit mission ----------------------------------------------

// runMission drives the selected provider and returns { provider, model, raw,
// manifest? }. `raw` is the model's answer text (expected to contain the
// findings JSON — audit.mjs parses + validates it). For "none", raw is null and
// the caller prints mission + manifest.
export async function runMission({ mission, systemPrompt, root, provider, model = DEFAULT_MODEL, prefs, timeoutMs = 1_800_000, log = () => {}, exclude = [], untrusted = false } = {}) {
  if (!mission || !mission.trim()) throw new Error('empty audit mission');
  switch (provider) {
    case 'claude-code': return runClaudeCode({ mission, systemPrompt, root, model, timeoutMs, log, exclude, untrusted });
    case 'anthropic-api': return runAnthropicApi({ mission, systemPrompt, root, model, prefs, timeoutMs, log, exclude });
    case 'ari': return runAri({ mission, systemPrompt, root, model, prefs, timeoutMs, log, exclude });
    case 'none': return { provider: 'none', model: null, raw: null };
    default: throw new Error(`unknown provider "${provider}"`);
  }
}

// --- provider 1: the claude CLI, agentic, cwd = repo -------------------------

// The repo is the thing under suspicion, and `claude -p` skips the workspace trust prompt. So:
//   --restricted         no command or code tools; user, project and local settings ignored;
//                        file tools confined to the working directory
//   --safe-mode          no CLAUDE.md, hooks, plugins, MCP servers, skills or custom commands
//   --strict-mcp-config  no MCP server from any config file
//   --tools=…            only the three read-only tools
// A CLI too old to know one of these exits with an error, so the audit fails closed. The `=` form
// matters: --tools takes several values and would swallow what follows it.
export function claudeAuditArgs({ mission, model, systemPrompt, deny = [] }) {
  const args = ['-p', mission, '--output-format', 'json', '--model', model,
    '--restricted', '--safe-mode', '--strict-mcp-config', '--tools=Read,Grep,Glob'];
  if (deny.length) args.push('--settings', JSON.stringify({ permissions: { deny } }));
  if (systemPrompt) args.push('--append-system-prompt', systemPrompt);
  return args;
}

function runClaudeCode({ mission, systemPrompt, root, model, timeoutMs, log, exclude = [], untrusted = false }) {
  return new Promise((res, rej) => {
    // Test seam: KNOX_AI_BIN stub takes the mission on stdin and prints findings JSON.
    if (process.env.KNOX_AI_BIN) {
      const r = spawnSync('node', [process.env.KNOX_AI_BIN], { input: mission, cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
      if (r.status !== 0) return rej(new Error(`KNOX_AI_BIN stub failed: ${(r.stderr || '').trim()}`));
      return res({ provider: 'claude-code', model: 'stub', raw: r.stdout.trim() });
    }
    let links;
    // For your own repo, build output is not walked (it can hold millions of files).
    try { links = escapingSymlinks(root, untrusted ? {} : { skip: ['target', '.build', 'DerivedData', 'node_modules'] }); } catch (e) { return rej(e); }
    // Knox's own tools follow symlinks and refuse the ones that leave the repo. The CLI's are its
    // own, so an untrusted repo holding such a link is not handed to it at all.
    if (links.length && untrusted) {
      return rej(new Error(`${links.length} symlink(s) point outside the repo (${links.slice(0, 5).join(', ')}). Remove them from your copy, or use --provider anthropic-api.`));
    }
    if (links.length) log(`  warning: denying ${links.length} symlink(s) that point outside the repo: ${links.slice(0, 5).join(', ')}`);
    const deny = [...exclude.map((g) => `Read(${g})`), ...links.flatMap((l) => [`Read(./${l})`, `Read(./${l}/**)`])];
    const args = claudeAuditArgs({ mission, model, systemPrompt, deny });
    log(`claude -p "<mission>" --output-format json --model ${model} --restricted --safe-mode --strict-mcp-config --tools=Read,Grep,Glob`);
    log(`  (agentic read/grep over ${root} — this can take several minutes)`);
    const p = spawn('claude', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', errOut = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); rej(new Error(`claude timed out after ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { errOut += d; });
    p.on('error', (e) => { clearTimeout(timer); rej(new Error(`could not run claude: ${e.message}`)); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return rej(new Error(`claude failed (exit ${code}): ${(errOut || out).trim().split('\n').slice(-4).join(' ')}`));
      // --output-format json wraps the answer: { type, subtype, result, ... }.
      let raw = out.trim();
      try {
        const env = JSON.parse(out);
        if (typeof env.result === 'string') raw = env.result;
        else if (Array.isArray(env.content)) raw = env.content.map((b) => b.text || '').join('');
        if (env.is_error) return rej(new Error(`claude reported an error: ${raw.slice(0, 300)}`));
      } catch { /* not JSON-enveloped — use stdout as-is */ }
      res({ provider: 'claude-code', model, raw });
    });
  });
}

// --- provider 2: the Anthropic Messages API + a file-read/grep tool loop -----

const API_URL = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2023-06-01';
const MAX_TURNS = 40;

// The tools Knox exposes to the model. All read-only, all sandboxed to `root`.
function auditTools() {
  return [
    { name: 'list_dir', description: 'List files and subdirectories at a path (relative to the repo root).',
      input_schema: { type: 'object', properties: { path: { type: 'string', description: 'directory path relative to repo root; "." for root' } }, required: ['path'] } },
    { name: 'read_file', description: 'Read a UTF-8 text file (relative to the repo root). Returns up to ~60KB with 1-based line numbers.',
      input_schema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer', description: 'first line (1-based)' }, limit: { type: 'integer', description: 'max lines' } }, required: ['path'] } },
    { name: 'grep', description: 'Search file contents with a JS regular expression. Returns matching file:line lines.',
      input_schema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string', description: 'subtree to search, relative to root; "." for all' }, glob: { type: 'string', description: 'optional filename filter, e.g. "*.rs"' }, max: { type: 'integer' } }, required: ['pattern'] } },
    { name: 'done', description: 'Call this exactly once when the audit is complete, passing the final findings report as a JSON string.',
      input_schema: { type: 'object', properties: { report: { type: 'string', description: 'the complete findings JSON as a string' } }, required: ['report'] } },
  ];
}

async function toolListDir(root, { path = '.' }, isExcluded) {
  const { readdir } = await import('node:fs/promises');
  const abs = safeResolve(root, path, isExcluded);
  const entries = await readdir(abs, { withFileTypes: true });
  return entries
    .filter((e) => !['target', '.build', 'DerivedData', 'node_modules', '.git'].includes(e.name))
    .filter((e) => !isExcluded(join(relative(resolve(root), resolve(root, path)), e.name)))
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort().join('\n') || '(empty)';
}

async function toolReadFile(root, { path, offset = 1, limit = 1200 }, isExcluded) {
  const abs = safeResolve(root, path, isExcluded);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`not a file: ${path}`);
  let text = await readFile(abs, 'utf8');
  if (text.length > 60_000) text = text.slice(0, 60_000) + '\n…(truncated)';
  const lines = text.split('\n');
  const start = Math.max(1, offset);
  const slice = lines.slice(start - 1, start - 1 + limit);
  return slice.map((l, i) => `${start + i}\t${l}`).join('\n');
}

async function toolGrep(root, { pattern, path = '.', glob, max = 200 }, isExcluded) {
  safeResolve(root, path, isExcluded);
  const abs = resolve(root, path);
  const re = new RegExp(pattern);
  const globRe = glob ? new RegExp('^' + glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$') : null;
  const skip = new Set(['target', '.build', 'DerivedData', 'node_modules', '.git']);
  const hits = [];
  const { readdir } = await import('node:fs/promises');
  const walk = async (dir) => {
    if (hits.length >= max) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (hits.length >= max) return;
      if (e.name.startsWith('.') && e.name !== '.') continue;
      if (skip.has(e.name) || e.isSymbolicLink()) continue;
      const p = join(dir, e.name);
      if (isExcluded(relative(resolve(root), p))) continue;
      if (e.isDirectory()) { await walk(p); continue; }
      if (globRe && !globRe.test(e.name)) continue;
      let content;
      try { content = await readFile(p, 'utf8'); } catch { continue; }
      const rel = relative(resolve(root), p);
      content.split('\n').forEach((line, i) => {
        if (hits.length >= max) return;
        if (re.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`);
      });
    }
  };
  await walk(abs);   // `path` itself was checked above, symlinks included
  return hits.length ? hits.join('\n') : '(no matches)';
}

export async function runTool(root, name, input, isExcluded = () => false) {
  switch (name) {
    case 'list_dir': return toolListDir(root, input, isExcluded);
    case 'read_file': return toolReadFile(root, input, isExcluded);
    case 'grep': return toolGrep(root, input, isExcluded);
    default: throw new Error(`unknown tool ${name}`);
  }
}

async function runAnthropicApi({ mission, systemPrompt, root, model, prefs, timeoutMs, log, exclude = [] }) {
  const isExcluded = excluder(exclude);
  // Test seam.
  if (process.env.KNOX_AI_BIN) {
    const r = spawnSync('node', [process.env.KNOX_AI_BIN], { input: mission, cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status !== 0) throw new Error(`KNOX_AI_BIN stub failed: ${(r.stderr || '').trim()}`);
    return { provider: 'anthropic-api', model: 'stub', raw: r.stdout.trim() };
  }
  // Key resolved via lib/secrets (env → keychain → 0600 file). Never logged.
  const { key } = await getApiKey(prefs);
  if (!key) throw new Error('the anthropic-api provider needs an API key — run `knox setup`, or set ANTHROPIC_API_KEY');
  if (typeof fetch !== 'function') throw new Error('global fetch unavailable — Knox needs Node 18+ for the anthropic-api provider');

  const tools = auditTools();
  const messages = [{ role: 'user', content: mission }];
  const deadline = Date.now() + timeoutMs;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    if (Date.now() > deadline) throw new Error(`anthropic-api audit timed out after ${Math.round(timeoutMs / 1000)}s`);
    const body = {
      model, max_tokens: 8192, tools,
      system: systemPrompt || 'You are Knox, a meticulous application-security auditor.',
      messages,
    };
    const resp = await fetch(API_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': API_VERSION },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      throw new Error(`Anthropic API ${resp.status}: ${t.slice(0, 300)}`);
    }
    const data = await resp.json();
    messages.push({ role: 'assistant', content: data.content });
    const toolUses = (data.content || []).filter((b) => b.type === 'tool_use');
    if (!toolUses.length) {
      // Model answered in prose — return the text (audit.mjs extracts the JSON).
      const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      return { provider: 'anthropic-api', model, raw: text };
    }
    // If the model signalled completion via the `done` tool, harvest the report.
    const done = toolUses.find((t) => t.name === 'done');
    if (done) return { provider: 'anthropic-api', model, raw: String(done.input?.report ?? '') };

    const results = [];
    for (const use of toolUses) {
      if (use.name === 'done') continue;
      let content, isError = false;
      try { content = await runTool(root, use.name, use.input || {}, isExcluded); }
      catch (e) { content = `error: ${e.message}`; isError = true; }
      log(`  ${use.name}(${JSON.stringify(use.input).slice(0, 80)}) → ${isError ? 'error' : `${String(content).length}b`}`);
      results.push({ type: 'tool_result', tool_use_id: use.id, content: String(content).slice(0, 60_000), is_error: isError });
    }
    messages.push({ role: 'user', content: results });
  }
  throw new Error(`anthropic-api audit exceeded ${MAX_TURNS} turns without finishing`);
}

// --- provider 3: Ari's local inference API + the same read/grep tool loop -----
//
// Ari (the user's multi-provider chat app) exposes a loopback, token-auth'd
// OpenAI-shaped endpoint that can dispatch to ANY model Ari can reach —
// including on-device MLX models, which are private and free.
//
// THE IMPORTANT CAVEAT, stated plainly: Ari has NO native provider
// tool-calling. It renders tool schemas into the system prompt and parses tool
// calls back out of the model's text (Ari's `tool_mode: "prompted"`). That
// works on every backend, but whether a GIVEN model can actually follow the
// protocol is an empirical question — small local models frequently cannot.
//
// Knox's audit quality depends entirely on the tool loop actually running. So
// this provider PROBES the model's ability to emit a tool call before starting,
// and REFUSES to run rather than silently producing a single-shot audit that
// looks identical to a real one. A degraded single-shot mode exists but must be
// opted into explicitly, and it labels itself in the report.

const ARI_MAX_TURNS = 40;

// Knox's audit tools in OpenAI function shape (Ari speaks OpenAI-compatible).
function auditToolsOpenAI() {
  return auditTools().map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

async function ariChatOnce({ url, token, model, messages, tools, timeoutMs }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        // Ari closes the connection after every response, so don't let the
        // client pool a socket the server is already tearing down.
        connection: 'close',
      },
      body: JSON.stringify({ model, messages, ...(tools && tools.length ? { tools } : {}) }),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      if (resp.status === 401) throw new Error('Ari rejected the token (401) — regenerate it in Ari → Settings → Local Inference API and re-run `knox setup`');
      const e = new Error(`Ari local API ${resp.status}: ${t.slice(0, 300)}`);
      e.httpStatus = resp.status;
      throw e;
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

// Retry transport-level failures only. On-device models can take tens of
// seconds per turn, which is long enough for an idle socket to be reaped —
// that surfaces as a bare "fetch failed" and should not kill a long audit.
// HTTP errors (401, 404, 502) are real answers and are never retried.
async function ariChat(opts) {
  const { timeoutMs = 300_000 } = opts;
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await ariChatOnce({ ...opts, timeoutMs });
    } catch (e) {
      if (e.httpStatus || e.name === 'AbortError') throw e;
      lastErr = e;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw new Error(`could not reach Ari at ${opts.url} after 3 attempts: ${lastErr?.message || 'unknown error'}`);
}

// Ask the model to make one trivial tool call. Returns true if it emitted a
// parseable call. This is the honesty gate: a model that fails here cannot
// drive a real audit, and we say so instead of degrading silently.
async function ariProbeToolCalling({ url, token, model, log }) {
  const probeTool = [{
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List files and subdirectories at a path (relative to the repo root).',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  }];
  try {
    const data = await ariChat({
      url, token, model, tools: probeTool, timeoutMs: 120_000,
      messages: [{
        role: 'user',
        content: 'Call the list_dir tool on the repository root (path "."). Emit ONLY the tool call, nothing else.',
      }],
    });
    const calls = data?.choices?.[0]?.message?.tool_calls || [];
    const ok = calls.some((c) => c?.function?.name === 'list_dir');
    log(`  tool-calling probe: ${ok ? 'PASS' : 'FAIL'} (${model})`);
    return ok;
  } catch (e) {
    log(`  tool-calling probe: FAIL (${e.message})`);
    return false;
  }
}

async function runAri({ mission, systemPrompt, root, model, prefs, timeoutMs, log, exclude = [] }) {
  const isExcluded = excluder(exclude);
  // Test seam — same contract as the other providers.
  if (process.env.KNOX_AI_BIN) {
    const r = spawnSync('node', [process.env.KNOX_AI_BIN], { input: mission, cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status !== 0) throw new Error(`KNOX_AI_BIN stub failed: ${(r.stderr || '').trim()}`);
    return { provider: 'ari', model: 'stub', raw: r.stdout.trim(), toolMode: 'stub' };
  }
  if (typeof fetch !== 'function') throw new Error('global fetch unavailable — Knox needs Node 18+ for the ari provider');

  const url = ariBaseUrl(prefs);
  const problem = ariUrlProblem(url);
  if (problem) throw new Error(problem);
  const { key: token } = await getAriToken(prefs);
  if (!token) throw new Error('the ari provider needs Ari\'s local API token — enable Settings → Local Inference API in Ari, then run `knox setup` (or set KNOX_ARI_TOKEN)');

  // Model selection: --model, else the stored preference, else let Ari pick its
  // default. Knox's global DEFAULT_MODEL is an Anthropic id and is meaningless
  // to Ari, so treat it as "unset".
  let useModel = model && model !== DEFAULT_MODEL ? model : (prefs?.ai?.ariModel || '');
  if (!useModel) {
    log('  no --model given; asking Ari for its default');
    useModel = '';
  }

  const allowDegraded = process.env.KNOX_ARI_ALLOW_DEGRADED === '1';

  log(`  ari endpoint ${url}${useModel ? ` · model ${useModel}` : ' · Ari default model'}`);
  const canToolCall = await ariProbeToolCalling({ url, token, model: useModel, log });

  if (!canToolCall && !allowDegraded) {
    throw new Error(
      `model "${useModel || '(Ari default)'}" could not produce a tool call through Ari's prompted tool protocol.\n` +
      '  Knox audits depend on the model iteratively reading the repo (list_dir/read_file/grep);\n' +
      '  a single-shot answer would look like a real audit while being far weaker, so Knox refuses.\n' +
      '  Options: pick a stronger model with --model (see `knox doctor` for Ari\'s catalog),\n' +
      '  or set KNOX_ARI_ALLOW_DEGRADED=1 to accept an explicitly-labelled single-shot report.'
    );
  }

  // Single-shot fallback, used when the caller has explicitly opted in — either
  // because the probe failed up front, or because the loop collapsed mid-run.
  const runDegraded = async (why) => {
    log(`  ⚠️  DEGRADED MODE (${why}): single-shot, no repo exploration`);
    const data = await ariChat({
      url, token, model: useModel, timeoutMs,
      messages: [
        { role: 'system', content: systemPrompt || 'You are Knox, a meticulous application-security auditor.' },
        { role: 'user', content: mission },
      ],
    });
    const raw = data?.choices?.[0]?.message?.content || '';
    return {
      provider: 'ari', model: `${data?.model || useModel || 'ari-default'}`,
      raw: String(raw),
      toolMode: 'degraded-single-shot',
    };
  };

  if (!canToolCall && allowDegraded) return runDegraded('model failed the tool-calling probe');

  // --- the real tool loop ---------------------------------------------------
  const tools = auditToolsOpenAI();
  const messages = [
    { role: 'system', content: systemPrompt || 'You are Knox, a meticulous application-security auditor.' },
    { role: 'user', content: mission },
  ];
  const deadline = Date.now() + timeoutMs;
  let toolCallsMade = 0;
  let resolvedModel = useModel;

  for (let turn = 0; turn < ARI_MAX_TURNS; turn++) {
    if (Date.now() > deadline) throw new Error(`ari audit timed out after ${Math.round(timeoutMs / 1000)}s`);

    const data = await ariChat({ url, token, model: useModel, messages, tools, timeoutMs: 600_000 });
    resolvedModel = data?.model || resolvedModel;
    const msg = data?.choices?.[0]?.message || {};
    const calls = msg.tool_calls || [];

    // Echo the assistant turn back verbatim so the model sees its own calls.
    messages.push({
      role: 'assistant',
      content: msg.content == null ? '' : String(msg.content),
      ...(calls.length ? { tool_calls: calls } : {}),
    });

    if (!calls.length) {
      const text = String(msg.content || '').trim();
      // The model stopped calling tools. That's only legitimate if it actually
      // explored the repo AND is now handing back a findings object. A model
      // that explored barely anything, or answered with prose, has fallen out
      // of the prompted tool protocol — a very common failure for small local
      // models, which narrate ("I will now list...") instead of emitting a
      // call. Say so plainly instead of surfacing a generic JSON parse error.
      const looksLikeFindings = text.includes('{') && text.includes('}');
      if (!looksLikeFindings || toolCallsMade < 2) {
        if (allowDegraded) {
          return runDegraded(`model fell out of the tool protocol after ${toolCallsMade} call(s)`);
        }
        throw new Error(
          `model "${resolvedModel || useModel || '(Ari default)'}" fell out of Ari's prompted tool protocol after ${toolCallsMade} tool call(s).\n` +
          '  It stopped emitting tool calls and replied with prose, so nothing here is a real audit.\n' +
          '  This is the expected outcome for small on-device models: they can emit one tool call on a\n' +
          '  trivial prompt (which is why the probe passed) but cannot sustain a multi-turn agentic loop.\n' +
          '  Use a stronger model with --model (see `knox doctor`), or set KNOX_ARI_ALLOW_DEGRADED=1\n' +
          '  to accept an explicitly-labelled single-shot report.'
        );
      }
      return { provider: 'ari', model: resolvedModel, raw: text, toolMode: 'prompted', toolCalls: toolCallsMade };
    }

    // `done` short-circuits with the final report.
    const done = calls.find((c) => c?.function?.name === 'done');
    if (done) {
      let report = '';
      try { report = JSON.parse(done.function.arguments || '{}').report ?? ''; }
      catch { report = done.function.arguments || ''; }
      return { provider: 'ari', model: resolvedModel, raw: String(report), toolMode: 'prompted', toolCalls: toolCallsMade };
    }

    for (const call of calls) {
      const name = call?.function?.name;
      if (name === 'done') continue;
      let input = {};
      try { input = JSON.parse(call.function.arguments || '{}'); } catch { /* malformed args */ }
      let content, isError = false;
      try { content = await runTool(root, name, input, isExcluded); }
      catch (e) { content = `error: ${e.message}`; isError = true; }
      toolCallsMade++;
      log(`  ${name}(${JSON.stringify(input).slice(0, 80)}) → ${isError ? 'error' : `${String(content).length}b`}`);
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name,
        content: String(content).slice(0, 60_000),
      });
    }
  }
  throw new Error(`ari audit exceeded ${ARI_MAX_TURNS} turns without finishing`);
}
