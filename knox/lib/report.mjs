// Knox — reporting. 🦊📄
//
// Writes a dated Markdown report + a machine-readable JSON sidecar to
// reports/<project>-<YYYY-MM-DD>.{md,json}, and diffs the latest report against
// the previous one (new / fixed / persisting findings — a posture-regression
// signal). Reports live in a gitignored, sensitive directory: they may quote
// source that includes secrets or PII, so they are treated as confidential and
// NEVER contain credential material themselves.

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPORTS_DIR } from './config.mjs';
import { SEV_RANK, SEVERITIES } from './audit.mjs';
import { safeMarkdown, stripControl } from './guard.mjs';

const today = () => new Date().toISOString().slice(0, 10);
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

// The honest-limitation banner — baked into EVERY report header.
export const LIMITATION = [
  '> **Honest limitation.** Knox is an AI-assisted **first-line**, on-demand security audit.',
  '> It is excellent at catching known vulnerability classes, leaked secrets, injection, authz',
  '> gaps, and posture regressions across a whole codebase — but it does **not** replace a human',
  '> expert cryptographic audit for **novel** cryptography. A green Knox run is **not** a formal',
  '> crypto certification; treat custom-crypto areas as needing specialist review.',
].join('\n');

// A stable identity for a finding, so diffs can match across runs even when line
// numbers shift slightly: severity + title + file (path without :line).
export function findingKey(f) {
  const file = String(f.location || '').split(':')[0];
  return `${f.severity}::${slug(f.title)}::${file}`;
}

function counts(findings) {
  const c = { crit: 0, high: 0, med: 0, low: 0, info: 0 };
  for (const f of findings) c[f.severity] = (c[f.severity] || 0) + 1;
  return c;
}

const SEV_LABEL = { crit: 'CRITICAL', high: 'HIGH', med: 'MEDIUM', low: 'LOW', info: 'INFO' };

// Render the Markdown report body.
export function renderMarkdown(result, { date = today() } = {}) {
  // Everything below may have come from a model reading hostile code.
  const md = safeMarkdown;
  const { project, provider, model, toolMode, toolCalls, summary, findings = [], problems = [], scope = [], focus = [] } = result;
  const c = counts(findings);
  const badge = SEVERITIES.map((s) => `${SEV_LABEL[s]} ${c[s]}`).join(' · ');
  const lines = [];
  lines.push(`# 🦊 Knox security audit — ${project}`);
  lines.push('');
  lines.push(`**Date:** ${date}  ·  **Provider:** ${provider}${model ? ` (${model})` : ''}  ·  **Findings:** ${findings.length}`);
  lines.push('');
  lines.push(LIMITATION);
  lines.push('');
  // A degraded run must never be mistakable for a real one.
  if (toolMode === 'degraded-single-shot') {
    lines.push('> ⚠️ **DEGRADED RUN — NOT A FULL AUDIT.** The selected model could not use Knox\'s');
    lines.push('> repo-exploration tools, so this report was produced in a single pass WITHOUT');
    lines.push('> reading the codebase. Treat it as a prompt-level sanity check only, and re-run');
    lines.push('> with a tool-capable model before relying on it.');
    lines.push('');
  } else if (toolMode === 'prompted' && typeof toolCalls === 'number') {
    lines.push(`_Tool loop: ${toolCalls} repo-exploration calls (prompted tool protocol)._`);
    lines.push('');
  }
  lines.push(`**Severity:** ${badge}`);
  lines.push('');
  lines.push('## Executive summary');
  lines.push('');
  lines.push(md(summary) || '_No summary provided._');
  lines.push('');
  lines.push('## Scope covered');
  lines.push('');
  lines.push(scope.length ? scope.map((s) => `- \`${s}\``).join('\n') : '- Whole repository');
  if (focus.length) { lines.push(''); lines.push(`**Focus areas:** ${focus.join(', ')}`); }
  lines.push('');
  lines.push('## Findings');
  lines.push('');
  if (!findings.length) {
    lines.push('_No findings. Knox found nothing to report in this scope — stay sharp; this is a first-line audit, not a certification._');
  } else {
    findings.forEach((f, i) => {
      lines.push(`### ${i + 1}. [${SEV_LABEL[f.severity]}] ${md(f.title)}`);
      lines.push('');
      const meta = [`**Location:** \`${stripControl(f.location).replace(/[`\n]/g, '')}\``, `**Confidence:** ${md(f.confidence)}`];
      if (f.cwe) meta.push(`**${md(f.cwe)}**`);
      lines.push(meta.join('  ·  '));
      lines.push('');
      if (f.description) { lines.push(`**What:** ${md(f.description)}`); lines.push(''); }
      if (f.exploit_scenario) { lines.push(`**Exploit scenario:** ${md(f.exploit_scenario)}`); lines.push(''); }
      if (f.remediation) { lines.push(`**Remediation:** ${md(f.remediation)}`); lines.push(''); }
    });
  }
  lines.push('## Methodology');
  lines.push('');
  lines.push('Knox works a fixed methodology every run — threat model first, then per domain:');
  lines.push('authentication, authorization, cryptography & key management, input validation & injection,');
  lines.push('secrets & credential handling, data at rest, data in transit, memory & serialization safety,');
  lines.push('dependency & supply chain, platform-specific, and business-logic & abuse.');
  if (problems.length) {
    lines.push('');
    lines.push('## Schema notes');
    lines.push('');
    lines.push('_Knox normalized the following issues in the AI response:_');
    problems.forEach((p) => lines.push(`- ${md(p)}`));
  }
  lines.push('');
  lines.push('---');
  lines.push('_Generated by 🦊 Knox. Report is CONFIDENTIAL — it may quote source containing secrets or PII._');
  lines.push('');
  return lines.join('\n');
}

// Persist both the Markdown and JSON sidecar. Returns { mdPath, jsonPath }.
export async function writeReport(result, { date = today() } = {}) {
  await mkdir(REPORTS_DIR, { recursive: true });
  const base = `${slug(result.project)}-${date}`;
  const mdPath = join(REPORTS_DIR, `${base}.md`);
  const jsonPath = join(REPORTS_DIR, `${base}.json`);
  const md = renderMarkdown(result, { date });
  const json = {
    project: result.project, date, provider: result.provider, model: result.model,
    toolMode: result.toolMode, toolCalls: result.toolCalls,
    summary: result.summary, scope: result.scope, focus: result.focus,
    counts: counts(result.findings || []), findings: result.findings || [], problems: result.problems || [],
  };
  await writeFile(mdPath, md);
  await writeFile(jsonPath, JSON.stringify(json, null, 2) + '\n');
  return { mdPath, jsonPath };
}

// List JSON reports for a project, newest first: [{ date, jsonPath, mdPath }].
export async function listReports(project) {
  if (!existsSync(REPORTS_DIR)) return [];
  const pre = `${slug(project)}-`;
  const files = (await readdir(REPORTS_DIR)).filter((f) => f.startsWith(pre) && f.endsWith('.json'));
  return files
    .map((f) => ({ date: f.slice(pre.length, -5), jsonPath: join(REPORTS_DIR, f), mdPath: join(REPORTS_DIR, f.replace(/\.json$/, '.md')) }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

export async function loadReport(jsonPath) {
  return JSON.parse(await readFile(jsonPath, 'utf8'));
}

// Diff two report JSONs by finding identity. Returns { added, removed, persisting }.
export function diffReports(prev, curr) {
  const prevMap = new Map((prev.findings || []).map((f) => [findingKey(f), f]));
  const currMap = new Map((curr.findings || []).map((f) => [findingKey(f), f]));
  const added = [], removed = [], persisting = [];
  for (const [k, f] of currMap) (prevMap.has(k) ? persisting : added).push(f);
  for (const [k, f] of prevMap) if (!currMap.has(k)) removed.push(f);
  const bySev = (a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity];
  return { added: added.sort(bySev), removed: removed.sort(bySev), persisting: persisting.sort(bySev) };
}
