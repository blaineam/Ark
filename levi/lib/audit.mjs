// Levi — the deep audit: find strings the CATALOG never heard of.
//
// A catalog that looks full is meaningless: new waves add extracted keys that
// never get translations (visible — the cheap audit catches those), and plain
// `String` UI never reaches extraction at all (invisible to everything).
// The definitive fix for the second class: build with SWIFT_EMIT_LOC_STRINGS,
// harvest the compiler's own *.stringsdata (the EXACT keys, interpolations
// already turned into %@ / %lld), and diff against the catalog both ways.
// Missing keys need entries; orphans usually migrated into a package.
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { readFile, readdir, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Build the app with loc-string emission on. Derived data goes to a scratch
// dir OUTSIDE the source tree (never let build products land in a synced
// folder), and the full xcodebuild log is streamed to a file — the caller
// gets its path, win or lose.
export async function deepBuild({ appDir, project, scheme, destination, configuration = 'Debug', log = () => {} }) {
  const dd = join(tmpdir(), `levi-dd-${slug(scheme || project)}`);
  const logPath = join(tmpdir(), `levi-audit-${slug(scheme || project)}.log`);
  await rm(dd, { recursive: true, force: true }).catch(() => {});
  await mkdir(dd, { recursive: true });

  const args = [
    'build',
    ...(project ? ['-project', project] : []),
    ...(scheme ? ['-scheme', scheme] : []),
    '-destination', destination,
    '-configuration', configuration,
    '-derivedDataPath', dd,
    'SWIFT_EMIT_LOC_STRINGS=YES',
    'CODE_SIGNING_ALLOWED=NO',
  ];
  log(`xcodebuild ${args.join(' ')}`);
  log(`(full log → ${logPath})`);

  const code = await new Promise((res) => {
    const out = createWriteStream(logPath);
    const p = spawn('xcodebuild', args, { cwd: appDir, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.pipe(out);
    p.stderr.pipe(out, { end: false });
    p.on('error', () => res(127));
    p.on('close', (c) => res(c ?? 1));
  });
  return { dd, logPath, ok: code === 0, code };
}

// Harvest every *.stringsdata under the derived-data path → { table: Set(keys) }.
export async function harvestStringsdata(dd) {
  const files = [];
  async function walk(d, depth) {
    if (depth > 12) return;
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.name.endsWith('.stringsdata')) files.push(p);
    }
  }
  await walk(dd, 0);

  const tables = {};
  for (const f of files) {
    let j;
    try { j = JSON.parse(await readFile(f, 'utf8')); } catch { continue; }
    for (const [table, entries] of Object.entries(j.tables || {})) {
      const set = (tables[table] ??= new Set());
      for (const e of entries || []) {
        const key = typeof e === 'string' ? e : e?.key;
        if (key) set.add(key);
      }
    }
  }
  return { tables, files: files.length };
}

// Diff harvested keys against a catalog's key set, both ways.
export function diffKeys(harvested, catalogKeys) {
  const cat = new Set(catalogKeys);
  const missingFromCatalog = [...harvested].filter((k) => !cat.has(k)).sort();
  const orphanedInCatalog = [...cat].filter((k) => !harvested.has(k)).sort();
  return { missingFromCatalog, orphanedInCatalog };
}
