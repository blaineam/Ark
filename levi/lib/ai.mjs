// Levi — the AI provider layer. Four real backends behind one seam:
//
//   claude-code    the `claude` CLI, headless (no key handling — the CLI owns auth)
//   anthropic-api  api.anthropic.com Messages API (key: env → keychain → 0600 file)
//   ari            an OpenAI-compatible local/remote endpoint (Ari's loopback
//                  inference API, or anything speaking /v1/chat/completions)
//   grok           api.x.ai (cheap + fast; fine for bulk catalog strings)
//
// Translation is single-shot text-in/text-out — no tool loop. The batch
// protocol (JSON array in, JSON array out) lives with the callers; this file
// only moves prompts and parses envelopes. Mirrors Knox's ai.mjs shape:
// PROVIDERS order IS auto-detect priority, detectProviders() returns
// user-actionable detail strings, and LEVI_AI_BIN stubs every provider for
// tests (prompt on stdin, reply on stdout).
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getApiKey, getAriToken, getGrokKey, keySourceSync } from './secrets.mjs';

export const PROVIDERS = ['claude-code', 'anthropic-api', 'ari', 'grok', 'none'];

// Anthropic default: translation wants breadth over depth — Sonnet-class is
// the cost/quality sweet spot for it. Override per run with --model.
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5';
export const DEFAULT_GROK_MODEL = process.env.LEVI_GROK_MODEL || 'grok-4-1-fast-non-reasoning';
export const ARI_DEFAULT_URL = 'http://127.0.0.1:8765';

export function ariBaseUrl(prefs) {
  return (process.env.LEVI_ARI_URL || prefs?.ai?.ariUrl || ARI_DEFAULT_URL).replace(/\/+$/, '');
}

export function claudePath() {
  try {
    if (process.env.LEVI_AI_BIN) return `node ${process.env.LEVI_AI_BIN}`;
    const p = spawnSync('which', ['claude'], { encoding: 'utf8' }).stdout.trim();
    return p || null;
  } catch { return null; }
}

// The Ari token is read automatically from the keychain, so it only goes to this machine unless
// the user opts in, and never over plain HTTP to another one.
export function ariUrlProblem(url, env = process.env) {
  let u;
  try { u = new URL(url); } catch { return `not a valid URL: ${url}`; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `unsupported URL scheme: ${u.protocol}`;
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host)) return null;
  if (u.protocol !== 'https:') return `refusing to send the Ari token to ${host} over plain HTTP`;
  if (env.LEVI_ARI_ALLOW_REMOTE !== '1') return `${host} is not this machine; set LEVI_ARI_ALLOW_REMOTE=1 to send the Ari token to it`;
  return null;
}

// Synchronous Ari reachability probe (curl, so detection can stay sync).
function ariStatus(prefs) {
  if (process.env.LEVI_AI_BIN) return { available: true, detail: 'LEVI_AI_BIN stub' };
  const url = ariBaseUrl(prefs);
  const problem = ariUrlProblem(url);
  if (problem) return { available: false, detail: problem };
  const src = keySourceSync('ari');
  if (!src) return { available: false, detail: `no Ari token (enable Settings → Local Inference API in Ari, then \`levi setup\` — or set ${'LEVI_ARI_TOKEN'})` };
  try {
    // No shell (the URL is only ever one argument), and the token goes in on stdin, not argv.
    const r = spawnSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '3', '-H', '@-', `${url}/v1/health`],
      { encoding: 'utf8', input: `Authorization: Bearer ${(probeTokenSync() || '').trim()}\n` });
    const code = (r.stdout || '').trim();
    if (code === '200') return { available: true, detail: `Ari reachable at ${url} (token source: ${src})` };
    if (code === '401') return { available: false, detail: `Ari at ${url} rejected the token — regenerate it in Ari and re-run \`levi setup\`` };
    if (code === '000' || !code) return { available: false, detail: `no server at ${url} — is Ari running with Settings → Local Inference API enabled?` };
    return { available: false, detail: `Ari at ${url} returned HTTP ${code}` };
  } catch (e) {
    return { available: false, detail: `probe failed: ${e.message}` };
  }
}

// Sync token read for the probe only (async getAriToken serves real requests).
function probeTokenSync() {
  if (process.env.LEVI_ARI_TOKEN) return process.env.LEVI_ARI_TOKEN;
  try {
    for (const svc of [process.env.LEVI_ARI_KEYCHAIN_SERVICE || 'ari-local-api', 'levi-ari-api']) {
      const r = spawnSync('security', ['find-generic-password', '-s', svc, '-w'], { encoding: 'utf8' });
      if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
    }
  } catch { /* not macOS */ }
  return null;
}

export function detectProviders(prefs, { probeAri = true } = {}) {
  const cl = claudePath();
  const anthropicSrc = keySourceSync('anthropic');
  const grokSrc = keySourceSync('grok');
  return {
    'claude-code': cl
      ? { available: true, detail: process.env.LEVI_AI_BIN ? 'LEVI_AI_BIN stub' : cl }
      : { available: false, detail: 'the `claude` CLI is not on PATH' },
    'anthropic-api': anthropicSrc
      ? { available: true, detail: anthropicSrc === 'stub' ? 'LEVI_AI_BIN stub' : `API key present (source: ${anthropicSrc})` }
      : { available: false, detail: 'no API key (set ANTHROPIC_API_KEY, or run `levi setup`)' },
    ari: probeAri ? ariStatus(prefs) : { available: false, detail: 'not probed' },
    grok: grokSrc
      ? { available: true, detail: grokSrc === 'stub' ? 'LEVI_AI_BIN stub' : `API key present (source: ${grokSrc})` }
      : { available: false, detail: 'no xAI key (set XAI_API_KEY)' },
    none: { available: true, detail: 'always available (prints the prompt for manual use)' },
  };
}

export function resolveProvider(prefs, explicit) {
  const forced = explicit || process.env.LEVI_AI_PROVIDER || prefs?.ai?.provider;
  if (forced) {
    if (!PROVIDERS.includes(forced)) throw new Error(`unknown provider "${forced}" (expected ${PROVIDERS.join(' / ')})`);
    return forced;
  }
  // The Ari probe sends its token, so it runs only if nothing ahead of Ari is available.
  const det = detectProviders(prefs, { probeAri: false });
  for (const p of PROVIDERS) if (p !== 'none' && (p === 'ari' ? ariStatus(prefs) : det[p]).available) return p;
  return 'none';
}

// ── The single seam: complete({ … }) → { provider, model, text } ───────────
export async function complete({ prompt, instructions = '', provider, model, prefs, timeoutMs = 600_000, log = () => {} }) {
  if (!prompt || !prompt.trim()) throw new Error('empty prompt');
  switch (provider) {
    case 'claude-code': return runClaudeCode({ prompt, instructions, model, timeoutMs, log });
    case 'anthropic-api': return runAnthropicApi({ prompt, instructions, model, timeoutMs, log });
    case 'ari': return runAri({ prompt, instructions, model, prefs, timeoutMs, log });
    case 'grok': return runGrok({ prompt, instructions, model, timeoutMs, log });
    case 'none': throw new Error('provider "none" cannot translate — run `levi setup` or pass --provider');
    default: throw new Error(`unknown provider "${provider}"`);
  }
}

// Test seam shared by every provider: LEVI_AI_BIN gets the full prompt on
// stdin and answers on stdout. Detection reports 'stub' when it's set.
function stub(providerName, prompt, instructions) {
  const input = instructions ? `${instructions}\n\n---\n\n${prompt}` : prompt;
  const r = spawnSync('node', [process.env.LEVI_AI_BIN], { input, encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`LEVI_AI_BIN stub failed: ${(r.stderr || '').trim()}`);
  return { provider: providerName, model: 'stub', text: r.stdout.trim() };
}

// ── claude-code: the CLI, headless ─────────────────────────────────────────
// The text being translated is untrusted and a translation needs no tools: none are enabled, no
// settings, hooks, MCP servers or CLAUDE.md are loaded, and the CLI runs in an empty directory
// rather than whatever repo Levi was started in. A CLI too old for a flag errors (fails closed).
export function claudeArgs({ instructions, model }) {
  // The prompt goes in on stdin: argv is visible to every local process.
  const args = ['-p', '--output-format', 'json',
    '--tools', '', '--restricted', '--safe-mode', '--strict-mcp-config'];
  if (instructions) args.push('--append-system-prompt', instructions);
  if (model) args.push('--model', model);
  return args;
}

function runClaudeCode({ prompt, instructions, model, timeoutMs, log }) {
  return new Promise((res, rej) => {
    if (process.env.LEVI_AI_BIN) { try { return res(stub('claude-code', prompt, instructions)); } catch (e) { return rej(e); } }
    const args = claudeArgs({ instructions, model });
    log(`claude -p "<prompt>" --output-format json${model ? ` --model ${model}` : ''}`);
    const cwd = mkdtempSync(join(tmpdir(), 'levi-claude-'));
    const p = spawn('claude', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    p.stdin.on('error', () => { /* claude exited early; the close handler reports it */ });
    p.stdin.end(prompt);
    const cleanup = () => { try { rmSync(cwd, { recursive: true, force: true }); } catch { /* best effort */ } };
    p.on('close', cleanup); p.on('error', cleanup);
    let out = '', errOut = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); rej(new Error(`claude timed out after ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { errOut += d; });
    p.on('error', (e) => { clearTimeout(timer); rej(new Error(`could not run claude: ${e.message}`)); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return rej(new Error(`claude failed (exit ${code}): ${(errOut || out).trim().split('\n').slice(-4).join(' ')}`));
      // --output-format json wraps the answer: { type, subtype, result, … }.
      let text = out.trim();
      try {
        const env = JSON.parse(out);
        if (typeof env.result === 'string') text = env.result;
        else if (Array.isArray(env.content)) text = env.content.map((b) => b.text || '').join('');
        if (env.is_error) return rej(new Error(`claude reported an error: ${text.slice(0, 300)}`));
      } catch { /* not JSON-enveloped — use stdout as-is */ }
      res({ provider: 'claude-code', model: model || 'cli-default', text });
    });
  });
}

// ── anthropic-api: one Messages call, no tools ─────────────────────────────
async function runAnthropicApi({ prompt, instructions, model, timeoutMs, log }) {
  if (process.env.LEVI_AI_BIN) return stub('anthropic-api', prompt, instructions);
  const { key } = await getApiKey();
  if (!key) throw new Error('the anthropic-api provider needs an API key — run `levi setup`, or set ANTHROPIC_API_KEY');
  const useModel = model || DEFAULT_ANTHROPIC_MODEL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    log(`POST api.anthropic.com/v1/messages · ${useModel}`);
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: useModel, max_tokens: 8192,
        ...(instructions ? { system: instructions } : {}),
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      throw new Error(`Anthropic API ${resp.status}: ${t.slice(0, 300)}`);
    }
    const data = await resp.json();
    const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    return { provider: 'anthropic-api', model: useModel, text };
  } finally { clearTimeout(timer); }
}

// ── ari: OpenAI-shaped chat completion ─────────────────────────────────────
async function ariChatOnce({ url, token, model, messages, timeoutMs }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        // Ari closes the connection after every response — don't pool sockets.
        connection: 'close',
      },
      body: JSON.stringify({ ...(model ? { model } : {}), messages }),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      if (resp.status === 401) throw new Error('Ari rejected the token (401) — regenerate it in Ari → Settings → Local Inference API and re-run `levi setup`');
      const e = new Error(`Ari local API ${resp.status}: ${t.slice(0, 300)}`);
      e.httpStatus = resp.status;
      throw e;
    }
    return await resp.json();
  } finally { clearTimeout(timer); }
}

async function runAri({ prompt, instructions, model, prefs, timeoutMs, log }) {
  if (process.env.LEVI_AI_BIN) return stub('ari', prompt, instructions);
  const url = ariBaseUrl(prefs);
  const problem = ariUrlProblem(url);
  if (problem) throw new Error(problem);
  const { key: token } = await getAriToken();
  if (!token) throw new Error('the ari provider needs Ari\'s local API token — enable Settings → Local Inference API in Ari, then run `levi setup` (or set LEVI_ARI_TOKEN)');
  const useModel = model || prefs?.ai?.ariModel || '';
  log(`POST ${url}/v1/chat/completions${useModel ? ` · ${useModel}` : ' · Ari default model'}`);
  const messages = [
    ...(instructions ? [{ role: 'system', content: instructions }] : []),
    { role: 'user', content: prompt },
  ];
  // Retry transport failures only — an HTTP answer (or an abort) is final.
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const data = await ariChatOnce({ url, token, model: useModel, messages, timeoutMs });
      const text = String(data?.choices?.[0]?.message?.content || '').trim();
      return { provider: 'ari', model: data?.model || useModel || 'ari-default', text };
    } catch (e) {
      if (e.httpStatus || e.name === 'AbortError' || /rejected the token/.test(e.message)) throw e;
      lastErr = e;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw new Error(`could not reach Ari at ${url} after 3 attempts: ${lastErr?.message || 'unknown error'}`);
}

// ── grok: api.x.ai chat completion ─────────────────────────────────────────
async function runGrok({ prompt, instructions, model, timeoutMs, log }) {
  if (process.env.LEVI_AI_BIN) return stub('grok', prompt, instructions);
  const { key } = await getGrokKey();
  if (!key) throw new Error('the grok provider needs an xAI key — set XAI_API_KEY');
  const useModel = model || DEFAULT_GROK_MODEL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    log(`POST api.x.ai/v1/chat/completions · ${useModel}`);
    const resp = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: useModel, temperature: 0.2,
        messages: [
          ...(instructions ? [{ role: 'system', content: instructions }] : []),
          { role: 'user', content: prompt },
        ],
      }),
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      throw new Error(`xAI API ${resp.status}: ${t.slice(0, 300)}`);
    }
    const data = await resp.json();
    return { provider: 'grok', model: useModel, text: String(data?.choices?.[0]?.message?.content || '').trim() };
  } finally { clearTimeout(timer); }
}

// ── Response parsing ───────────────────────────────────────────────────────
// Batch replies are a JSON array, but models wrap them in fences and prose.
// Prefer a fenced block, then walk bracket depth from the first `[` so
// trailing commentary can't break the parse. (Knox's brace-walker, for arrays.)
export function parseJsonArray(raw) {
  if (!raw || !raw.trim()) throw new Error('the AI returned an empty response');
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const first = s.indexOf('[');
  if (first < 0) throw new Error('no JSON array found in the AI response');
  let depth = 0, end = -1, inStr = false, esc = false;
  for (let i = first; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '[') depth++;
    else if (ch === ']') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) throw new Error('unterminated JSON array in the AI response');
  return JSON.parse(s.slice(first, end + 1));
}
