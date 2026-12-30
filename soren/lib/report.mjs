// Soren report — aggregate suite results into a table + total, and (for CI) a
// JUnit XML file. A result is { name, ok, ms, summary, output, skipped? }.

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { c } from './brand.mjs';

const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);

// Human summary table → stdout. Returns { ok, passed, failed, skipped }.
export function printTable(results, { title = 'results' } = {}) {
  const passed = results.filter((r) => r.ok && !r.skipped).length;
  const skipped = results.filter((r) => r.skipped).length;
  const failed = results.filter((r) => !r.ok && !r.skipped).length;

  const nameW = Math.max(6, ...results.map((r) => r.name.length));
  const sumW = Math.max(7, ...results.map((r) => (r.summary || '').length));
  console.log(`\n${c.plume(c.bold(`🦉 ${title}`))}`);
  console.log(c.dim(`  ${'suite'.padEnd(nameW)}  status  ${'summary'.padEnd(sumW)}  time`));
  for (const r of results) {
    const badge = r.skipped ? c.gray('SKIP') : r.ok ? c.green('PASS') : c.red('FAIL');
    const line = `  ${r.name.padEnd(nameW)}  ${badge}    ${(r.summary || '').padEnd(sumW)}  ${c.dim(fmtMs(r.ms || 0))}${r.waitMs >= 60_000 ? c.dim(` (+${Math.round(r.waitMs / 60_000)} min waiting its turn)`) : ''}${r.carriedFrom ? c.dim(` (carried over from ${r.carriedFrom})`) : ''}`;
    console.log(line);
  }
  const totalMs = results.reduce((n, r) => n + (r.ms || 0), 0);
  const parts = [c.green(`${passed} passed`)];
  if (failed) parts.push(c.red(`${failed} failed`));
  if (skipped) parts.push(c.gray(`${skipped} skipped`));
  console.log(`\n  ${parts.join(c.dim(' · '))}  ${c.dim(`(${fmtMs(totalMs)})`)}\n`);
  return { ok: failed === 0, passed, failed, skipped };
}

const xmlEscape = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
  // strip control chars that make JUnit XML invalid
  .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');

// Test output inside CDATA: no control characters, and a `]]>` must not end the section early.
const cdata = (s) => String(s || '').slice(-8000)
  .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
  .replace(/]]>/g, ']]]]><![CDATA[>');

// Write a JUnit XML file CI can ingest. One <testsuite>, one <testcase>/suite.
export async function writeJUnit(path, results, { name = 'soren' } = {}) {
  const failures = results.filter((r) => !r.ok && !r.skipped).length;
  const skips = results.filter((r) => r.skipped).length;
  const totalSec = (results.reduce((n, r) => n + (r.ms || 0), 0) / 1000).toFixed(3);
  const cases = results.map((r) => {
    const sec = ((r.ms || 0) / 1000).toFixed(3);
    const inner = r.skipped
      ? `\n      <skipped message="${xmlEscape(r.summary)}"/>`
      : (!r.ok
        ? `\n      <failure message="${xmlEscape(r.summary)}"><![CDATA[${cdata(r.output)}]]></failure>`
        : '');
    return `    <testcase classname="${xmlEscape(name)}" name="${xmlEscape(r.name)}" time="${sec}">${inner}\n    </testcase>`;
  }).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="${xmlEscape(name)}" tests="${results.length}" failures="${failures}" skipped="${skips}" time="${totalSec}">
${cases}
  </testsuite>
</testsuites>
`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, xml);
  return path;
}

// Machine-readable snapshot for `soren ci`: soren-results.json, which `soren pull` turns into a run record on the Mac.
export function toJson(project, results, { tested = {}, mask = (s) => s } = {}) {
  return {
    project: project.name,
    ...tested,
    ok: results.every((r) => r.ok),
    suites: results.map((r) => ({ name: r.name, ok: r.ok, skipped: !!r.skipped, ms: r.ms || 0, summary: r.summary || '',
      ...(project.suites?.[r.name]?.destination ? { destination: project.suites[r.name].destination } : {}),
      ...(r.coverage ? { coverage: r.coverage } : {}),
      ...(r.shard ? { shard: r.shard } : {}),
      ...(r.ok || r.skipped || !r.output ? {} : { tail: mask(String(r.output)).slice(-2000) }) })),
  };
}
