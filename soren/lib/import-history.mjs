// `soren import-history`: rebuild run history from what earlier runs left behind, for runs made
// before Soren recorded them itself:
//   • Claude Code transcripts (~/.claude/projects/**/*.jsonl) — every `soren run` table an agent saw,
//     with the time it was printed
//   • Soren output saved to log files (/tmp, /private/tmp)
//   • soren-results.json snapshots from `soren ci` (file time)
//   • Xcode result bundles in Soren's build folders (/tmp/soren-dd-<project>-<suite>)
// Each becomes a normal record in ~/.soren/runs (same run seen twice is merged) and latest/ is
// refreshed. Read-only everywhere else.
import { createReadStream, existsSync, readdirSync, statSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { CONFIG_DIR } from './config.mjs';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// "🦉 MyApp — unit\n  suite  status  summary  time\n  unit  PASS  ok  114.4s\n"
export function parseTables(text) {
  const out = [];
  const re = /🦉 ([^\n—]+?) — ([^\n]*)\n\s*suite\s+status\s+summary\s+time\s*\n((?:[ \t]+\S[^\n]*\n?)+)/g;
  for (const m of strip(text).matchAll(re)) {
    const suites = [];
    for (const line of m[3].split('\n')) {
      const parts = line.trim().split(/\s{2,}/);
      if (parts.length < 3 || !/^(PASS|FAIL|SKIP)$/.test(parts[1])) continue;
      const time = parts[parts.length - 1];
      const secs = /^([\d.]+)s$/.exec(time);
      suites.push({ name: parts[0], ok: parts[1] !== 'FAIL', skipped: parts[1] === 'SKIP', ms: secs ? Math.round(Number(secs[1]) * 1000) : 0,
        summary: (secs ? parts.slice(2, -1) : parts.slice(2)).join(' ') });
    }
    if (suites.length) out.push({ project: m[1].trim(), title: m[2].trim(), suites });
  }
  return out;
}

const texts = (content) => (typeof content === 'string' ? [content] : Array.isArray(content) ? content.flatMap((c) => (c?.type === 'text' ? [c.text] : c?.type === 'tool_result' ? texts(c.content) : [])) : []);

async function fromTranscripts(add) {
  const root = join(homedir(), '.claude', 'projects');
  if (!existsSync(root)) return 0;
  let n = 0;
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.jsonl') ? [join(d, e.name)] : []));
  for (const file of walk(root)) {
    const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.includes('status  summary')) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const when = rec.timestamp;
      for (const t of texts(rec.message?.content).concat(typeof rec.toolUseResult?.stdout === 'string' ? [rec.toolUseResult.stdout] : [])) {
        for (const run of parseTables(t)) { add({ ...run, endedAt: when, source: 'transcript' }); n++; }
      }
    }
  }
  return n;
}

function fromLogs(add) {
  let n = 0;
  const dirs = ['/tmp', '/private/tmp', join('/private/tmp', `claude-${process.getuid?.() ?? 501}`)];
  const walk = (d, depth) => { try { return readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() && depth > 0 ? walk(join(d, e.name), depth - 1) : e.isFile() && /\.(log|txt|out(put)?)$/.test(e.name) ? [join(d, e.name)] : [])); } catch { return []; } };
  for (const f of [...new Set(dirs.flatMap((d) => walk(d, 2)))]) {
    let st; try { st = statSync(f); } catch { continue; }
    if (st.size > 20e6) continue;
    const text = readFileSync(f, 'utf8');
    if (!text.includes('status  summary')) continue;
    for (const run of parseTables(text)) { add({ ...run, endedAt: st.mtime.toISOString(), source: 'log' }); n++; }
  }
  return n;
}

function fromCiSnapshots(add, appsRoot) {
  let n = 0;
  const cands = [join(appsRoot, 'soren-results.json'), ...readdirSync(appsRoot).map((d) => join(appsRoot, d, 'soren-results.json'))];
  for (const f of cands) {
    if (!existsSync(f)) continue;
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'));
      add({ project: j.project, suites: j.suites.map((x) => ({ ...x })), endedAt: statSync(f).mtime.toISOString(), kind: 'ci', source: 'soren-results.json' });
      n++;
    } catch { /* not ours */ }
  }
  return n;
}

function fromXcresults(add, projectNames) {
  let n = 0;
  for (const base of ['/private/tmp']) {
    let dirs = [];
    try { dirs = readdirSync(base).filter((d) => d.startsWith('soren-dd-')); } catch { continue; }
    for (const d of dirs) {
      const rest = d.slice('soren-dd-'.length);
      const project = projectNames.find((p) => rest.startsWith(`${slug(p)}-`));
      if (!project) continue;
      const suite = rest.slice(slug(project).length + 1);
      const testDir = join(base, d, 'Logs', 'Test');
      let bundles = [];
      try { bundles = readdirSync(testDir).filter((b) => b.endsWith('.xcresult')); } catch { continue; }
      for (const b of bundles) {
        const r = spawnSync('xcrun', ['xcresulttool', 'get', 'test-results', 'summary', '--path', join(testDir, b)], { encoding: 'utf8', timeout: 60_000 });
        let j; try { j = JSON.parse(r.stdout); } catch { continue; }
        const passed = j.passedTests ?? 0, failed = j.failedTests ?? 0, skipped = j.skippedTests ?? 0;
        const start = j.startTime ? new Date(j.startTime * 1000) : statSync(join(testDir, b)).mtime;
        const end = j.finishTime ? new Date(j.finishTime * 1000) : start;
        add({ project, suites: [{ name: suite, ok: failed === 0 && j.result !== 'Failed', skipped: false, ms: end - start, summary: `${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}` }],
          startedAt: start.toISOString(), endedAt: end.toISOString(), source: 'xcresult' });
        n++;
      }
    }
  }
  return n;
}

export async function importHistory({ appsRoot, projectNames, log = console.log }) {
  const runs = new Map();
  const add = (r) => {
    if (!r.project || !r.endedAt) return;
    const key = `${slug(r.project)}|${r.suites.map((s) => `${s.name}:${s.ok ? 1 : 0}`).join(',')}|${r.endedAt.slice(0, 15)}`; // same run within ~10 minutes
    if (!runs.has(key)) runs.set(key, r);
  };
  const t = await fromTranscripts(add);
  const l = fromLogs(add);
  const c = fromCiSnapshots(add, appsRoot);
  const x = fromXcresults(add, projectNames);
  let written = 0;
  const latest = {};
  for (const r of runs.values()) {
    const s = slug(r.project);
    const endedAt = new Date(r.endedAt).toISOString();
    const ms = r.suites.reduce((a, b) => a + (b.ms || 0), 0);
    const record = { project: r.project, kind: r.kind || 'run', ok: r.suites.every((x) => x.ok), startedAt: r.startedAt || new Date(Date.parse(endedAt) - ms).toISOString(), endedAt,
      host: null, imported: r.source, suites: r.suites.map((x) => ({ name: x.name, type: null, description: null, destination: null, ok: x.ok, skipped: !!x.skipped, ms: x.ms || 0, summary: x.summary || '' })) };
    const dir = join(CONFIG_DIR, 'runs', s);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${endedAt.replace(/[:.]/g, '-')}.json`);
    if (!existsSync(file)) { writeFileSync(file, JSON.stringify(record, null, 2)); written++; }
    if (!latest[s] || latest[s].endedAt < endedAt) latest[s] = record;
  }
  mkdirSync(join(CONFIG_DIR, 'latest'), { recursive: true });
  for (const [s, rec] of Object.entries(latest)) {
    const p = join(CONFIG_DIR, 'latest', `${s}.json`);
    const cur = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
    if (!cur || cur.endedAt < rec.endedAt) writeFileSync(p, JSON.stringify(rec, null, 2));
  }
  log(`found ${t} in transcripts, ${l} in logs, ${c} ci snapshots, ${x} Xcode results → ${runs.size} runs, ${written} new, ${Object.keys(latest).length} projects`);
  return { runs: runs.size, written, projects: Object.keys(latest) };
}
