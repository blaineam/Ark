// Rocket — optional AI provider layer. 🦝🧠
//
// Rocket NEVER requires AI. Everything here is opt-in behind
// `ai.provider` in ~/.rocket/config.json:
//
//   "none"   (default) — AI features error out with a clear message
//   "apple"  — on-device Foundation Models via the bundled Swift shim
//              (ai/fm-shim; built on demand, runs fully offline)
//   "claude" — the `claude` CLI (`claude -p <prompt>`), if installed
//   "grok"   — xAI Grok via api.x.ai (XAI_API_KEY / GROK_API_KEY, or the
//              Grok Build CLI token at ~/.grok/auth.json)
//
// Every AI feature produces a DRAFT for human review — nothing generated
// here is ever pushed to App Store Connect automatically.
//
// Test seam: ROCKET_AI_BIN (mirrors the QA harness's QA_ROCKET_BIN) — when
// set, ALL providers spawn `node $ROCKET_AI_BIN` with the same contract as
// the fm-shim (prompt on stdin, optional --instructions flag, response on
// stdout). Tests never invoke a real model.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR } from './config.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
export const SHIM_DIR = join(__dir, '..', 'ai', 'fm-shim');
const SHIM_CACHE = () => join(CONFIG_DIR, 'fm-shim.json');
const SHIM_SCRATCH = () => join(CONFIG_DIR, 'fm-shim-build');

export const PROVIDERS = ['none', 'apple', 'claude', 'grok'];
const GROK_MODEL = process.env.ROCKET_GROK_MODEL || 'grok-4-1-fast-non-reasoning';

// Provider resolution order: explicit flag → ROCKET_AI_PROVIDER env →
// config `ai.provider` → 'none'.
export function resolveProvider(cfg, explicit) {
  const p = explicit || process.env.ROCKET_AI_PROVIDER || cfg?.ai?.provider || 'none';
  if (!PROVIDERS.includes(p)) throw new Error(`unknown AI provider "${p}" (expected ${PROVIDERS.join(' / ')})`);
  return p;
}

// ---- availability detection (used by `rocket setup`) -----------------------

export function macosMajor() {
  try {
    const v = spawnSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).stdout.trim();
    return parseInt(v, 10) || 0;
  } catch { return 0; }
}

export function claudePath() {
  try {
    const p = spawnSync('which', ['claude'], { encoding: 'utf8' }).stdout.trim();
    return p || null;
  } catch { return null; }
}

// Cheap checks only — never builds the shim or touches the model here.
export function detectProviders() {
  const major = macosMajor();
  const swiftOk = (() => {
    try { return spawnSync('xcrun', ['--find', 'swift'], { encoding: 'utf8' }).status === 0; }
    catch { return false; }
  })();
  const apple = major >= 26 && swiftOk
    ? { available: true, detail: `macOS ${major} + Swift toolchain (model availability checked on first use)` }
    : { available: false, detail: major < 26 ? `needs macOS 26+ (this is ${major || '?'})` : 'no Swift toolchain (xcrun --find swift failed)' };
  const cl = claudePath();
  const claude = cl ? { available: true, detail: cl } : { available: false, detail: 'claude CLI not on PATH' };
  let grok;
  try {
    loadGrokToken();
    grok = { available: true, detail: `api.x.ai · ${GROK_MODEL}` };
  } catch (e) {
    grok = { available: false, detail: e.message };
  }
  return { apple, claude, grok };
}

function loadGrokToken() {
  if (process.env.XAI_API_KEY) return process.env.XAI_API_KEY;
  if (process.env.GROK_API_KEY) return process.env.GROK_API_KEY;
  const authPath = join(homedir(), '.grok', 'auth.json');
  if (!existsSync(authPath)) throw new Error('no XAI_API_KEY / GROK_API_KEY and ~/.grok/auth.json missing');
  const auth = JSON.parse(readFileSync(authPath, 'utf8'));
  const entry = Object.values(auth).find((v) => v && typeof v === 'object' && v.key);
  if (!entry?.key) throw new Error('no usable token in ~/.grok/auth.json');
  return entry.key;
}

// Sync xAI chat completion (spawn node so we stay spawnSync-compatible).
function askGrok(prompt, instructions, timeoutMs) {
  const token = loadGrokToken();
  const messages = [];
  if (instructions) messages.push({ role: 'system', content: String(instructions) });
  messages.push({ role: 'user', content: String(prompt) });
  const payload = JSON.stringify({
    model: GROK_MODEL,
    temperature: 0.2,
    messages,
  });
  const script = `
const token = process.env.ROCKET_GROK_TOKEN;
const body = process.env.ROCKET_GROK_BODY;
const res = await fetch('https://api.x.ai/v1/chat/completions', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
  body,
});
const raw = await res.text();
if (!res.ok) { console.error(raw.slice(0, 500)); process.exit(1); }
let content;
try { content = JSON.parse(raw)?.choices?.[0]?.message?.content; } catch (e) {
  console.error('bad envelope: ' + raw.slice(0, 300)); process.exit(1);
}
if (typeof content !== 'string' || !content.trim()) {
  console.error('empty content: ' + raw.slice(0, 300)); process.exit(1);
}
process.stdout.write(content.trim());
`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 << 20,
    env: {
      ...process.env,
      ROCKET_GROK_TOKEN: token,
      ROCKET_GROK_BODY: payload,
    },
  });
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`grok timed out after ${Math.round(timeoutMs / 1000)}s`);
  if (r.error) throw new Error(`could not run grok: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`grok failed (exit ${r.status}): ${(r.stderr || r.stdout || '').trim().slice(0, 400)}`);
  return r.stdout.trim();
}

// ---- the apple shim ---------------------------------------------------------

function newestSourceMtime() {
  let newest = 0;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(swift)$/.test(e.name) || e.name === 'Package.swift') {
        const m = statSync(p).mtimeMs;
        if (m > newest) newest = m;
      }
    }
  };
  walk(SHIM_DIR);
  return newest;
}

// Build the fm-shim on demand (`swift build -c release`), caching the binary
// path in ~/.rocket/fm-shim.json. Rebuilds when any shim source is newer
// than the cached binary. Throws with the compiler tail on failure.
export function ensureShim({ quiet = false, log = () => {} } = {}) {
  const cacheFile = SHIM_CACHE();
  try {
    const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (cached.bin && existsSync(cached.bin) && statSync(cached.bin).mtimeMs >= newestSourceMtime()) return cached.bin;
  } catch { /* no cache yet */ }

  if (!quiet) log('building the on-device AI shim (first run / sources changed)…');
  mkdirSync(CONFIG_DIR, { recursive: true });
  const args = ['build', '-c', 'release', '--package-path', SHIM_DIR, '--scratch-path', SHIM_SCRATCH()];
  const r = spawnSync('swift', args, { encoding: 'utf8', timeout: 600_000 });
  if (r.status !== 0) {
    const tail = ((r.stderr || '') + (r.stdout || '')).trim().split('\n').slice(-12).join('\n');
    throw new Error(`fm-shim build failed — is Xcode 26+ installed?\n${tail}`);
  }
  const binDir = spawnSync('swift', [...args, '--show-bin-path'], { encoding: 'utf8' }).stdout.trim();
  const bin = join(binDir, 'fm-shim');
  if (!existsSync(bin)) throw new Error(`fm-shim build succeeded but ${bin} is missing`);
  writeFileSync(cacheFile, JSON.stringify({ bin, builtAt: new Date().toISOString() }, null, 2) + '\n');
  return bin;
}

// fm-shim exit codes → friendly messages (keep in sync with main.swift).
const SHIM_ERRORS = {
  2: 'the apple provider needs macOS 26 or newer',
  3: 'this device is not eligible for Apple Intelligence',
  4: 'Apple Intelligence is not enabled — turn it on in System Settings → Apple Intelligence & Siri',
  5: 'the on-device model is still downloading — try again in a few minutes',
  6: 'the on-device model is unavailable',
  64: 'fm-shim usage error',
};

// ---- one prompt → one response ----------------------------------------------

// Synchronous on purpose: every Rocket AI feature is one-shot.
// Returns the response text (trimmed). Throws a clear Error when the
// provider is unavailable or generation fails.
export function aiComplete(prompt, { instructions, provider = 'none', timeoutMs = 300_000, log = () => {} } = {}) {
  if (!prompt || !String(prompt).trim()) throw new Error('empty prompt');

  // Test seam — stub binary stands in for whichever provider is selected.
  if (process.env.ROCKET_AI_BIN) {
    if (provider === 'none') throw providerOff();
    return runShimLike('node', [process.env.ROCKET_AI_BIN], prompt, instructions, timeoutMs);
  }

  switch (provider) {
    case 'none':
      throw providerOff();
    case 'apple': {
      const bin = ensureShim({ log });
      return runShimLike(bin, [], prompt, instructions, timeoutMs);
    }
    case 'claude': {
      if (!claudePath()) throw new Error('the claude provider needs the `claude` CLI on PATH (https://claude.com/claude-code) — or switch providers via `rocket setup`');
      const full = instructions ? `${instructions}\n\n---\n\n${prompt}` : prompt;
      // Text in, text out: the prompt carries repo content (changelogs, listing copy), so no tools,
      // MCP servers or project/user customizations, and an empty cwd. stdin keeps it out of `ps`.
      const cwd = mkdtempSync(join(tmpdir(), 'rocket-ai-'));
      let r;
      try {
        r = spawnSync('claude', ['-p', '--tools=', '--strict-mcp-config', '--safe-mode', '--no-session-persistence'],
          { cwd, input: full, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 << 20 });
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
      if (r.error?.code === 'ETIMEDOUT') throw new Error(`claude timed out after ${Math.round(timeoutMs / 1000)}s`);
      if (r.status !== 0) throw new Error(`claude failed (exit ${r.status}): ${(r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' ')}`);
      return r.stdout.trim();
    }
    case 'grok':
      return askGrok(prompt, instructions, timeoutMs);
    default:
      throw new Error(`unknown AI provider "${provider}"`);
  }
}

function providerOff() {
  return new Error("AI is off (provider: none). Pick one with `rocket setup`, or set { \"ai\": { \"provider\": \"apple\" | \"claude\" | \"grok\" } } in ~/.rocket/config.json");
}

function runShimLike(cmd, baseArgs, prompt, instructions, timeoutMs) {
  const args = [...baseArgs, ...(instructions ? ['--instructions', instructions] : [])];
  const r = spawnSync(cmd, args, { input: prompt, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 << 20 });
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`AI generation timed out after ${Math.round(timeoutMs / 1000)}s`);
  if (r.error) throw new Error(`could not run ${cmd}: ${r.error.message}`);
  if (r.status !== 0) {
    const friendly = SHIM_ERRORS[r.status];
    const detail = (r.stderr || '').trim();
    throw new Error(friendly ? `${friendly}${detail ? ` (${detail})` : ''}` : `AI shim failed (exit ${r.status}): ${detail}`);
  }
  return r.stdout.trim();
}

// ---- prompt assembly ---------------------------------------------------------

// Inputs are capped so the on-device model (small context window) gets the
// newest, most relevant slice instead of a truncated tail.
const MAX_CHANGELOG_CHARS = 6000;
export const capText = (s, max = MAX_CHANGELOG_CHARS) =>
  s.length <= max ? s : s.slice(0, max) + '\n…(truncated)';

// Draft an App Store "What's New" from CHANGELOG entries, in the voice of the
// app's prior whats_new entries (style examples included verbatim).
export function buildWhatsNewPrompt({ app, changelog, examples = [] }) {
  const instructions = [
    'You write App Store "What\'s New" release notes.',
    'Voice: plain, user-facing, benefit-first. No marketing fluff, no internal jargon,',
    'no file names, no API names, no build numbers. Never invent features that are',
    'not in the changelog. App Store release notes are PLAIN TEXT: no markdown',
    'headings, no bold/italics, no code fences — simple bullet lines are fine.',
    'Output ONLY the release-note text — no preamble, no commentary.',
  ].join(' ');
  const ex = examples.filter(Boolean).slice(0, 2)
    .map((e, i) => `Style example ${i + 1} (a previous release's What's New for ${app}):\n${e}`)
    .join('\n\n');
  const prompt = [
    `App: ${app}`,
    '',
    'Changelog entries for the upcoming release:',
    capText(changelog),
    '',
    ex,
    '',
    `Write the App Store "What's New" for this ${app} release.`,
    'Hard rules:',
    '- at most 170 words total',
    '- 4-8 short bullets: features users care about first, fixes briefly at the end',
    '- REWRITE in your own words for end users — never copy changelog sentences verbatim',
    '- match the tone and bullet style of the style examples',
    '- plain text only (no headings, no bold)',
  ].filter((l) => l !== null).join('\n');
  return { instructions, prompt };
}

// Draft QA checklist items (the harness schema in docs/qa.md) from CHANGELOG
// entries. The model must answer with pure JSON; callers validate the shape.
export function buildQaChecklistPrompt({ app, version, changelog, idPrefix }) {
  const instructions = [
    'You author QA checklists for iOS/macOS app releases.',
    'Answer with PURE JSON only — no code fences, no commentary, no trailing text.',
    'Be concrete: steps a human tester can follow on a device, and an observable expected outcome.',
    'Never invent features that are not in the changelog.',
  ].join(' ');
  const prompt = [
    `App: ${app}${version ? ` — staging version ${version}` : ''}`,
    '',
    'Changelog entries to cover:',
    capText(changelog),
    '',
    'Produce a QA checklist as JSON with EXACTLY this shape:',
    '{',
    `  "app": ${JSON.stringify(app)},`,
    `  "version": ${JSON.stringify(version || 'TBD')},`,
    '  "sections": [',
    '    { "title": "<feature area>",',
    '      "items": [',
    `        { "id": "${idPrefix}.<area>.<slug>",`,
    '          "title": "<short imperative test name>",',
    '          "steps": ["<step 1>", "<step 2>"],',
    '          "expected": "<observable outcome>",',
    '          "tags": ["<optional filter tag>"] } ] } ]',
    '}',
    'Rules:',
    `- every item id starts with "${idPrefix}." and is a stable, unique, lowercase dot-slug`,
    '- group items into sections by feature area from the changelog',
    '- 1-3 focused items per changelog feature; one item per distinct fix',
    '- steps: 2-5 short device-level actions; expected: one sentence, observable',
    '- tags are optional one-word filters (e.g. "widgets", "watch", "shortcuts")',
    '- if a feature clearly needs a specific TestFlight build, you may add "minBuild": <number> to that item',
  ].join('\n');
  return { instructions, prompt };
}
