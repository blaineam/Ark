// Rocket — find and slice an app's CHANGELOG.
//
// Two conventions are understood:
//   · Markdown ATX:               "## v1.5.0" / "## 1.5.0 (build 8)" / "## Unreleased"
//   · Setext text:                     "v4.0.0 (2026-03-05)" over a ---- underline
//     (with a doc title over a ==== underline above everything)
//
// Files live either in the app dir (rocket config `dir`) or the outer app
// folder — same two-spot lookup appstore-metadata.md uses. CHANGELOG.md is
// preferred over changelog.txt; matching is case-insensitive.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// Locate the changelog for an app. `dirs` = candidate folders, first hit wins.
export function findChangelog(dirs) {
  for (const dir of dirs.filter(Boolean)) {
    if (!existsSync(dir)) continue;
    let names;
    try { names = readdirSync(dir); } catch { continue; }
    for (const want of ['changelog.md', 'changelog.txt']) {
      const hit = names.find((n) => n.toLowerCase() === want);
      if (hit) return join(dir, hit);
    }
  }
  return null;
}

// Parse a changelog into entries: [{ heading, version, body }] newest-first
// (document order — these files are newest-at-top by convention).
export function parseChangelog(text) {
  const lines = text.split('\n');
  const entries = [];
  let cur = null;
  const push = () => { if (cur) { cur.body = cur.body.join('\n').trim(); entries.push(cur); cur = null; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const atx = /^##\s+(.+?)\s*$/.exec(line);                       // "## v1.5.0 (build 8)"
    const setext = lines[i + 1] !== undefined && /^\s*-{3,}\s*$/.test(lines[i + 1]) && line.trim() !== '';
    if (atx && !/^#{3,}/.test(line)) {
      push();
      cur = { heading: atx[1], version: versionOf(atx[1]), body: [] };
      continue;
    }
    if (setext) {
      push();
      cur = { heading: line.trim(), version: versionOf(line), body: [] };
      i++; // skip the ---- underline
      continue;
    }
    if (/^\s*={3,}\s*$/.test(lines[i + 1] ?? '')) { i++; continue; } // doc title over ====
    if (cur) cur.body.push(line);
  }
  push();
  return entries;
}

// "v1.5.0 (build 8) — 2026-06-11" → "1.5.0"; "Unreleased" → "unreleased"
export function versionOf(heading) {
  if (/unreleased/i.test(heading)) return 'unreleased';
  const m = /v?(\d+(?:\.\d+){0,3})/.exec(heading);
  return m ? m[1] : heading.trim().toLowerCase();
}

// The newest release's entries: the Unreleased section if present, else every
// leading entry that shares the newest version (some changelogs keep one
// "## 1.5.0 (build N)" entry per TestFlight build — all the same release).
export function latestEntries(entries) {
  if (!entries.length) return [];
  const unreleased = entries.filter((e) => e.version === 'unreleased');
  if (unreleased.length && unreleased[0] === entries[0]) return unreleased;
  const v = entries[0].version;
  const out = [];
  for (const e of entries) {
    if (e.version !== v) break;
    out.push(e);
  }
  return out;
}

// One call: read + parse + slice. Returns { path, version, text } or throws.
export function latestChangelog(dirs) {
  const path = findChangelog(dirs);
  if (!path) throw new Error(`no CHANGELOG.md / changelog.txt found in: ${dirs.filter(Boolean).join(', ')}`);
  const entries = latestEntries(parseChangelog(readFileSync(path, 'utf8')));
  if (!entries.length) throw new Error(`${path}: no changelog entries found (expected "## <version>" or setext headings)`);
  const text = entries.map((e) => `${e.heading}\n${e.body}`).join('\n\n').trim();
  return { path, version: entries[0].version, text };
}
