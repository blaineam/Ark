// Knox — the audit engine. 🦊🔍
//
// Builds the security-audit MISSION from:
//   (a) a strong BUILT-IN methodology (threat-model first, then per-domain), and
//   (b) the project's config (scope, focus areas, threat model, accepted risks),
// then drives the AI (lib/ai.mjs) to return STRUCTURED findings, enforces the
// schema, and ranks by severity. For the "none" provider it also assembles a
// file MANIFEST so the mission can be pasted into any model by hand.

import { readFile, readdir } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { runMission } from './ai.mjs';
import { excluder, isInside, safeResolve, stripControl } from './guard.mjs';

export const SEVERITIES = ['crit', 'high', 'med', 'low', 'info'];
export const SEV_RANK = { crit: 0, high: 1, med: 2, low: 3, info: 4 };

// The built-in methodology. Domain-by-domain, threat-model first. This is the
// reproducible core of "audit my crypto / E2E / etc." — the same checklist a
// human reviewer walks, encoded so every run covers the same ground.
export const METHODOLOGY = [
  ['Threat model', 'Establish attacker capabilities, trust boundaries, and crown-jewel assets BEFORE reading code. Every finding must tie back to a concrete attacker + asset.'],
  ['Authentication', 'Identity proofs, session/token lifecycle, replay + downgrade resistance, credential rotation, multi-device auth, account recovery paths.'],
  ['Authorization', 'Access-control checks at every boundary, privilege escalation, IDOR/object-ownership, confused-deputy, missing server-side enforcement, revocation.'],
  ['Cryptography & key management', 'Primitive + mode choice, nonce/IV uniqueness, AEAD usage, KDF/salt, forward secrecy + post-compromise security, key generation/storage/rotation/destruction, constant-time comparisons, downgrade + confused-primitive attacks, custom-crypto correctness.'],
  ['Input validation & injection', 'Untrusted input at every entry point; SQL/command/path/template/deserialization injection; parser + length/bounds handling; canonicalization (Unicode/NFC-NFD, path traversal).'],
  ['Secrets & credential handling', 'Hard-coded keys/tokens, secrets in logs/errors/URLs/telemetry, secrets in source or fixtures, key material lingering in memory, env/keychain hygiene.'],
  ['Data at rest', 'Encryption of stored data, keychain/keystore usage, file permissions, backup exposure, plaintext caches, secure-erase.'],
  ['Data in transit', 'TLS/cert pinning, E2E encryption correctness, metadata leakage, relay/proxy blindness (a relay must never see plaintext or keys), MITM + replay.'],
  ['Memory & serialization safety', 'Buffer/bounds handling, unsafe blocks (Rust unsafe / FFI), integer overflow, use-after-free, unchecked deserialization, resource exhaustion / DoS.'],
  ['Dependency & supply chain', 'Vulnerable/outdated deps, unpinned versions, typosquat risk, build-script trust, transitive crypto libs, native/FFI boundary trust.'],
  ['Platform-specific', 'Mobile: keychain/keystore, permissions, app-group/entitlement leakage, IPC, pasteboard, secure enclave. Web: CSP, CORS, cookies, XSS. Native/FFI: memory ownership across the boundary, panic/exception safety.'],
  ['Business logic & abuse', 'State-machine flaws, race conditions/TOCTOU, absence-as-deletion + data-loss hazards, quota/rate abuse, spoofing of trusted roles, self-authenticating discovery integrity.'],
];

// The findings schema every audit must return. Enforced by validateFindings.
export const FINDINGS_SHAPE = {
  finding: { severity: 'crit|high|med|low|info', title: 'string', cwe: 'CWE-xxx? (optional)',
    location: 'file:line', description: 'string', exploit_scenario: 'string',
    remediation: 'string', confidence: 'high|medium|low' },
};

// System prompt: who Knox is + the honest-limitation guardrail baked in.
export function systemPrompt() {
  return [
    'You are Knox, a meticulous, adversarial application-security auditor — a clever fox guarding the henhouse.',
    'You perform a code-level security audit by reading and cross-referencing the actual source.',
    'Think like an attacker: for each area, ask "how would I break this?" and follow the code to prove or disprove it.',
    'Report ONLY issues you can substantiate from the code you read. Cite exact file:line locations.',
    'Do NOT invent findings to seem thorough; an empty findings array is a valid, honest result.',
    'You are an AI-assisted FIRST-LINE audit. You are NOT a substitute for a human expert cryptographic review of',
    'NOVEL cryptography — flag novel-crypto areas for specialist review rather than certifying them correct.',
  ].join(' ');
}

// Build a file manifest of the in-scope tree (paths + sizes), for the "none"
// provider and the report's "scope covered" section.
export async function buildManifest(cfg, scopeOverride) {
  const root = cfg.root;
  const scopes = (scopeOverride && scopeOverride.length ? scopeOverride : cfg.scope) || [];
  const roots = scopes.length ? scopes.map((s) => join(root, s)) : [root];
  const skip = new Set(['target', '.build', 'DerivedData', 'node_modules', '.git', '.swiftpm']);
  const SRC_RE = /\.(rs|swift|kt|kts|java|m|mm|c|h|cc|cpp|hpp|ts|tsx|js|mjs|go|py|rb|toml|gradle|plist|entitlements)$/;
  const files = [];
  const isExcluded = excluder(cfg.exclude);
  const addFile = (p) => {
    if (isExcluded(relative(root, p))) return;
    let size = 0; try { size = statSync(p).size; } catch { /* ignore */ }
    files.push({ path: relative(root, p), size });
  };
  const walk = async (dir) => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || skip.has(e.name) || e.isSymbolicLink()) continue;
      const p = join(dir, e.name);
      if (isExcluded(relative(root, p))) continue;
      if (e.isDirectory()) { await walk(p); continue; }
      if (!SRC_RE.test(e.name)) continue; // source-ish files only
      addFile(p);
    }
  };
  for (const r of roots) {
    if (!existsSync(r)) continue;
    // A scope entry may point at a single FILE, not just a directory.
    if (statSync(r).isFile()) addFile(r);
    else await walk(r);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

// Assemble the MISSION prompt: methodology + project context + scope + output
// contract. This is what a human "audit my crypto" request expands to.
export async function buildMission(cfg, { scope, focus } = {}) {
  const scopes = (scope && scope.length ? scope : cfg.scope) || [];
  const focuses = (focus && focus.length ? focus : cfg.focusAreas) || [];

  // Inline any context design docs (capped) so the model has the intended design.
  const docs = [];
  const isExcluded = excluder(cfg.exclude);
  for (const d of cfg.contextDocs || []) {
    if (!existsSync(d)) continue;
    try {
      // A doc inside the repo must stay there once symlinks are followed, and respects `exclude`.
      // One the (trusted) config points outside the repo was the author's explicit choice.
      const inRepo = isInside(resolve(cfg.root), resolve(d));
      let t = await readFile(inRepo ? safeResolve(cfg.root, relative(cfg.root, d), isExcluded) : d, 'utf8');
      if (t.length > 8000) t = t.slice(0, 8000) + '\n…(truncated — read the full file if needed)';
      docs.push(`### ${relative(cfg.root, d)}\n${t}`);
    } catch { /* ignore */ }
  }

  const methodology = METHODOLOGY.map(([k, v], i) => `  ${i + 1}. ${k}: ${v}`).join('\n');
  const accepted = (cfg.acceptedRisks || []).length
    ? (cfg.acceptedRisks).map((r) => `  - ${r.id ? `[${r.id}] ` : ''}${r.note || r}`).join('\n')
    : '  (none declared)';

  const schema = JSON.stringify({
    project: cfg.project,
    summary: '<2-4 sentence executive summary of the security posture>',
    findings: [{
      severity: 'crit|high|med|low|info',
      title: '<short title>',
      cwe: 'CWE-### (optional, omit if unsure)',
      location: '<relative/path.ext:line>',
      description: '<what the issue is, grounded in the code you read>',
      exploit_scenario: '<concrete steps an attacker takes to exploit it>',
      remediation: '<specific, actionable fix>',
      confidence: 'high|medium|low',
    }],
  }, null, 2);

  return [
    `# Security audit mission — ${cfg.project}`,
    '',
    'You are auditing this repository for security vulnerabilities at the code level.',
    'Read the actual source (you have tools to list, read, and grep). Work the methodology below',
    'domain by domain. Substantiate every finding from code you have read; cite file:line.',
    '',
    '## Repository',
    `Root: ${cfg.root}`,
    scopes.length ? `In-scope subsystems (concentrate here):\n${scopes.map((s) => `  - ${s}`).join('\n')}` : 'Scope: the whole repository.',
    focuses.length ? `\nFocus areas (weight heavily): ${focuses.join(', ')}` : '',
    '',
    '## Threat model',
    (cfg.threatModel || '').trim() || '(none supplied — infer a reasonable threat model and state it in your summary.)',
    '',
    '## Accepted / known risks — DO NOT re-report these (they are intentional):',
    accepted,
    '',
    '## Methodology — cover every domain:',
    methodology,
    '',
    (cfg.exclude || []).length ? `\n## Never read\nDo not open files matching: ${cfg.exclude.join(', ')}` : '',
    docs.length ? `## Design context (the INTENDED design — audit the code against it):\n\n${docs.join('\n\n')}\n` : '',
    '## Output contract',
    'When finished, output a SINGLE JSON object (and nothing else after it) with EXACTLY this shape:',
    '```json',
    schema,
    '```',
    'Rules:',
    `- "severity" ∈ {${SEVERITIES.join(', ')}}; "confidence" ∈ {high, medium, low}.`,
    '- "findings" ranked most-severe first. An empty array is valid and honest — do not pad it.',
    '- Every finding needs a real file:line location from code you actually read.',
    '- Suppress anything matching the accepted-risks list above.',
    '- Do NOT certify novel cryptography as correct; if you see custom crypto, note it needs specialist review.',
    process.env.KNOX_AI_PROVIDER === 'anthropic-api' || true ? '- If a `done` tool is available, call it once with the JSON as its `report` argument.' : '',
  ].filter((l) => l !== '' && l != null).join('\n');
}

// Robustly extract the findings object from a model's raw answer (handles code
// fences, leading prose, trailing chatter).
export function parseFindings(raw) {
  if (!raw || !raw.trim()) throw new Error('the AI returned an empty response');
  let s = raw.trim();
  // Prefer a fenced ```json block if present.
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first < 0 || last < first) throw new Error('no JSON object found in the AI response');
  // Walk brace depth from the first { to find its matching } (tolerates trailing text).
  let depth = 0, end = -1, inStr = false, esc = false;
  for (let i = first; i <= last; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  const slice = s.slice(first, end < 0 ? last + 1 : end + 1);
  return JSON.parse(slice);
}

// Enforce the schema; normalize + rank. Returns { project, summary, findings, problems }.
export function validateFindings(obj, cfg) {
  const problems = [];
  if (!obj || typeof obj !== 'object') return { project: cfg.project, summary: '', findings: [], problems: ['response is not a JSON object'] };
  const summary = typeof obj.summary === 'string' ? stripControl(obj.summary) : '';
  if (!summary) problems.push('missing "summary"');
  let findings = Array.isArray(obj.findings) ? obj.findings : [];
  if (!Array.isArray(obj.findings)) problems.push('"findings" is not an array (treated as empty)');
  findings = findings.map((f, i) => {
    const at = `findings[${i}]`;
    const sev = SEVERITIES.includes(f.severity) ? f.severity : 'info';
    if (!SEVERITIES.includes(f.severity)) problems.push(`${at}: bad/missing severity "${f.severity}" → info`);
    if (!f.title) problems.push(`${at}: missing title`);
    if (!f.location) problems.push(`${at}: missing location (file:line)`);
    const conf = ['high', 'medium', 'low'].includes(f.confidence) ? f.confidence : 'medium';
    return {
      severity: sev,
      title: stripControl(f.title || '(untitled)'),
      cwe: f.cwe ? stripControl(f.cwe) : null,
      location: stripControl(f.location || '(unknown)'),
      description: stripControl(f.description || ''),
      exploit_scenario: stripControl(f.exploit_scenario || ''),
      remediation: stripControl(f.remediation || ''),
      confidence: conf,
    };
  });
  findings.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || a.title.localeCompare(b.title));
  return { project: cfg.project || stripControl(obj.project), summary, findings, problems: problems.map(stripControl) };
}

export function severityCounts(findings) {
  const counts = { crit: 0, high: 0, med: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] || 0) + 1;
  return counts;
}

// Run a full audit: mission → AI → parse → validate. Returns a result object the
// report layer consumes. For provider "none" returns { provider:'none', mission,
// manifest } so the caller can print the pasteable package.
export async function runAudit(cfg, { scope, focus, provider, model, prefs, log = () => {} } = {}) {
  const mission = await buildMission(cfg, { scope, focus });
  const manifest = await buildManifest(cfg, scope);

  if (provider === 'none') return { provider: 'none', model: null, mission, manifest };

  const { raw, provider: usedProvider, model: usedModel, toolMode, toolCalls } = await runMission({
    mission, systemPrompt: systemPrompt(), root: cfg.root, provider, model, prefs, log,
    exclude: cfg.exclude, untrusted: !!cfg.untrusted,
  });
  let obj;
  try {
    obj = parseFindings(raw);
  } catch (e) {
    // Keep the model's raw answer so a parse failure is diagnosable instead of
    // just losing a long (and possibly expensive) run.
    let savedTo = null;
    try {
      const { writeFile, mkdir } = await import('node:fs/promises');
      const { join } = await import('node:path');
      const { REPORTS_DIR } = await import('./config.mjs');
      await mkdir(REPORTS_DIR, { recursive: true });
      savedTo = join(REPORTS_DIR, `raw-${Date.now()}.txt`);
      await writeFile(savedTo, String(raw ?? ''));
    } catch { /* best effort */ }
    e.message = `${e.message}${savedTo ? ` — raw model output saved to ${savedTo}` : ''}`;
    throw e;
  }
  const { project, summary, findings, problems } = validateFindings(obj, cfg);
  return {
    project, provider: usedProvider, model: usedModel, toolMode, toolCalls, mission, manifest,
    summary, findings, problems, counts: severityCounts(findings),
    scope: (scope && scope.length ? scope : cfg.scope) || [],
    focus: (focus && focus.length ? focus : cfg.focusAreas) || [],
  };
}
