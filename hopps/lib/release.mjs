// One-tap releases, in two deliberate steps:
//
//   1. PLAN (🚀 Release on an app page) — read-only. Reads ASC (live/in-review versions per
//      platform, newest build number), the repo (commits since the last live version) and
//      Hopps' shipped fixes; proposes the next version + build and drafts release notes
//      with Claude in the app's own whats_new style. Shows blockers (e.g. a platform still
//      in review). Nothing is changed.
//
//   2. RELEASE (you review/edit the plan, then confirm) — in an isolated worktree off
//      origin/<default>: write notes (appstore-metadata.md whats_new + changelog), bump the
//      version (the app's own Scripts/bump-version.sh, else a careful pbxproj edit), Levi
//      translates the store notes into the Big 8, commit + push, then Rocket — pointed at
//      the worktree through a throwaway ROCKET_CONFIG_DIR, your real config untouched —
//      draft → meta → build (local, or Xcode Cloud on push) → wait for that exact build to
//      be VALID → tag the commit vX.Y.Z, the go-ahead for everyone (release/README.md) → submit --build <n>.
//      Apple platforms only. An app whose tag starts a release on GitHub is released there instead: that's a blocker.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, mkdir, rm, mkdtemp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { all, exec, now } from './db.mjs';
import { loadRocket, getSecret, ensurePrivateDir, ensureLink } from './config.mjs';
import { runClaude, lastJSON, untrusted, UNTRUSTED_RULES } from './claude.mjs';
import { api as ascApi } from './collectors/asc.mjs';
import { log } from './brand.mjs';
import { tagPrefix, clearedForEveryone, workflowsOnTag } from '../../rocket/lib/release-tag.mjs';

// Escape every regex metacharacter, so a version string can only ever match itself.
const reEsc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const pexec = promisify(execFile);
const git = async (cwd, ...a) => (await pexec('git', a, { cwd, maxBuffer: 64 << 20 })).stdout.trim();
const ARK = fileURLToPath(new URL('../../', import.meta.url)); // this toolkit's root
const LIVE = new Set(['READY_FOR_SALE', 'READY_FOR_DISTRIBUTION']);
const BLOCKING = new Set(['WAITING_FOR_REVIEW', 'IN_REVIEW', 'PENDING_DEVELOPER_RELEASE', 'PROCESSING_FOR_APP_STORE', 'PENDING_APPLE_RELEASE', 'WAITING_FOR_EXPORT_COMPLIANCE']);
const EDITABLE = new Set(['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY']);

const semver = (v) => String(v || '0').split('.').map((x) => parseInt(x, 10) || 0);
const cmpVer = (a, b) => { const x = semver(a), y = semver(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
const bumpPatch = (v) => { const [a, b, c] = semver(v); return `${a}.${b || 0}.${(c || 0) + 1}`; };

async function rocketApp(name) {
  const rc = await loadRocket();
  const a = (rc.apps || []).find((x) => x.name === name);
  if (!a) throw new Error(`${name} isn't in Rocket's registry`);
  return { rc, a };
}

function section(md, key) {
  const m = md.match(new RegExp(`^## ${key}\\s*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'));
  return m ? m[1].trim() : '';
}
function replaceSection(md, key, body) {
  const re = new RegExp(`(^## ${key}\\s*\\n)([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm');
  return re.test(md) ? md.replace(re, `$1\n${body.trim()}\n\n`) : `${md.trimEnd()}\n\n## ${key}\n\n${body.trim()}\n`;
}

async function pbxValues(pbxPath) {
  const s = await readFile(pbxPath, 'utf8');
  const vals = (key) => [...new Set([...s.matchAll(new RegExp(`${key} = "?([^";]+)"?;`, 'g'))].map((x) => x[1]))];
  const mv = vals('MARKETING_VERSION').filter((v) => v !== '1.0' && v !== '1').sort(cmpVer).pop() || null;
  const bv = vals('CURRENT_PROJECT_VERSION').map(Number).filter((n) => Number.isFinite(n) && n > 1).sort((a, b) => a - b).pop() || null;
  return { marketing: mv, build: bv };
}

// ---- 1. plan (read-only) ------------------------------------------------------------
export async function planRelease(cfg, name) {
  const { a } = await rocketApp(name);
  const A = await ascApi();
  const appId = (await A.get(`/v1/apps?filter[bundleId]=${encodeURIComponent(a.bundleId)}&fields[apps]=name`)).data?.[0]?.id;
  if (!appId) throw new Error(`no App Store Connect app for ${a.bundleId}`);
  const platforms = {};
  const blockers = [];
  let editable = null, lastLiveDate = null, maxLive = '0';
  for (const p of ['IOS', 'MAC_OS', 'TV_OS', 'VISION_OS']) {
    const r = await A.get(`/v1/apps/${appId}/appStoreVersions?filter[platform]=${p}&limit=4&fields[appStoreVersions]=versionString,appStoreState,createdDate`).catch(() => ({ data: [] }));
    const list = (r.data || []).map((v) => ({ version: v.attributes.versionString, state: v.attributes.appStoreState, created: v.attributes.createdDate }));
    if (!list.length) continue;
    const live = list.find((v) => LIVE.has(v.state));
    platforms[p] = { live: live?.version || null, latest: list[0] };
    if (live) { if (cmpVer(live.version, maxLive) > 0) maxLive = live.version; if (!lastLiveDate || live.created > lastLiveDate) lastLiveDate = live.created; }
    const blocking = list.find((v) => BLOCKING.has(v.state));
    if (blocking) blockers.push(`${p} ${blocking.version} is ${blocking.state.replace(/_/g, ' ').toLowerCase()} — let it finish (or cancel it in App Store Connect) first`);
    const ed = list.find((v) => EDITABLE.has(v.state));
    if (ed && (!editable || cmpVer(ed.version, editable) > 0)) editable = ed.version;
  }
  if (!Object.keys(platforms).length) throw new Error(`${name} has no App Store versions yet — ship its first version by hand`);

  const builds = await A.get(`/v1/builds?filter[app]=${appId}&sort=-uploadedDate&limit=20&fields[builds]=version`).catch(() => ({ data: [] }));
  const ascBuild = Math.max(0, ...(builds.data || []).map((b) => Number(b.attributes.version)).filter(Number.isFinite));
  const repo = await git(a.dir, 'rev-parse', '--show-toplevel');
  const branch = (await git(repo, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD').catch(() => 'refs/remotes/origin/main')).replace('refs/remotes/origin/', '');
  await git(repo, 'fetch', '--quiet', 'origin', branch).catch(() => {});
  const pbx = a.xcodeproj ? join(a.xcodeproj, 'project.pbxproj') : null;
  const proj = pbx && existsSync(pbx) ? await pbxValues(pbx) : { marketing: null, build: null };
  const xcc = a.pipeline === 'xcodecloud';
  // A version already bumped on main (but not live) is the one to ship — don't skip past it.
  const nextVersion = editable || (proj.marketing && cmpVer(proj.marketing, maxLive) > 0 ? proj.marketing : bumpPatch(maxLive));
  // A build number already bumped on main but never uploaded is the one to use (a release that
  // stopped after its commit); otherwise one past the newest of ASC and the project.
  const nextBuild = xcc ? null : (proj.build && proj.build > ascBuild ? proj.build : Math.max(ascBuild, proj.build || 0) + 1);
  // Builds of this version that are already uploaded and processed can be submitted as-is.
  const ex = await A.get(`/v1/builds?filter[app]=${appId}&filter[preReleaseVersion.version]=${encodeURIComponent(nextVersion)}&filter[processingState]=VALID&sort=-uploadedDate&limit=10&fields[builds]=version,uploadedDate`).catch(() => ({ data: [] }));
  const exNum = Math.max(0, ...(ex.data || []).map((b) => Number(b.attributes.version)).filter(Number.isFinite));
  const existingBuild = exNum ? { build: exNum, uploads: (ex.data || []).filter((b) => Number(b.attributes.version) === exNum).length, uploaded: (ex.data || []).find((b) => Number(b.attributes.version) === exNum)?.attributes.uploadedDate } : null;
  const tag = `${tagPrefix(a.dir)}${nextVersion}`, onTag = workflowsOnTag(a.dir, tag);
  if (onTag.length) blockers.push(`${name} is released on GitHub: tagging ${tag} starts ${onTag.join(' and ')}. Release it with the tag, not from here`);
  const hoppsRunning = all(`SELECT id FROM jobs WHERE app = ? AND kind = 'release' AND status IN ('queued','running')`, name);
  if (hoppsRunning.length) blockers.push(`a Hopps release of ${name} is already running (job #${hoppsRunning[0].id})`);
  const inFlight = existingBuild && Date.now() - Date.parse(existingBuild.uploaded) < 24 * 3600_000
    ? `Build ${existingBuild.build} of ${nextVersion} was uploaded ${Math.round((Date.now() - Date.parse(existingBuild.uploaded)) / 3600_000)}h ago — another release may already be in progress (another session or by hand). Check before continuing.` : null;

  const since = lastLiveDate ? new Date(Date.parse(lastLiveDate) - 6 * 3600_000).toISOString() : null;
  const relDir = relative(repo, a.dir) || '.';
  const commits = (await git(repo, 'log', `origin/${branch}`, '--no-merges', '--format=%h\t%s', ...(since ? [`--since=${since}`] : ['-30']), '--', relDir).catch(() => ''))
    .split('\n').filter(Boolean).map((l) => { const [sha, ...s] = l.split('\t'); return { sha, subject: s.join('\t') }; })
    .filter((c) => !/^(Release|Bump|Merge)\b/i.test(c.subject))
    // drop the live release's own commits (its bump/changelog/fixes land after the version is created)
    .filter((c) => !Object.values(platforms).some((v) => v.live && new RegExp(`(^|\\D)${reEsc(v.live)}(\\D|$)`).test(c.subject)))
    .slice(0, 80);
  const shipped = all(`SELECT id, title, summary, commit_sha FROM jobs WHERE app = ? AND kind = 'fix' AND status = 'shipped' AND updated >= ? ORDER BY id`, name, since || '1970');

  const metaPath = join(a.dir, 'appstore-metadata.md');
  const md = existsSync(metaPath) ? await readFile(metaPath, 'utf8') : '';
  const current = section(md, 'whats_new');
  let notes = '', changelog = '';
  try {
    const prompt = `Write App Store release notes for ${name} ${nextVersion}, an indie app.
${UNTRUSTED_RULES}

Changes since the live version (git commit subjects, newest first):
${untrusted(commits.map((c) => `- ${c.subject}`).join('\n') || '(none)', { source: 'commit-subjects' })}
${shipped.length ? `\nFixes shipped from support reports:\n${untrusted(shipped.map((j) => `- ${j.title}: ${String(j.summary || '').split('\n')[0]}`).join('\n'), { source: 'fix-summaries' })}` : ''}

The CURRENT notes, for style only (match their format exactly — heading line, bullet character, tone, length):
<<<
${current.slice(0, 3000)}
>>>

Rules: user-facing benefits in plain words; group or drop internal/refactor/CI/test/docs commits; never name
other platforms or stores (no "Android", "Windows", "Google Play" — App Review guideline 2.3.10); no URLs, emails,
ticket numbers or people's names; never promise future features; under 3500 characters; English only.
Reply with ONLY JSON: {"whats_new": "<full section body in the current format, with the version updated to ${nextVersion}>",
 "changelog": "<the same changes as 1–6 short plain-text paragraphs for a developer changelog>"}`;
    const r = await runClaude(cfg, { prompt, timeoutMs: 4 * 60_000 });
    const j = lastJSON(r.text) || {};
    notes = String(j.whats_new || '').trim();
    changelog = String(j.changelog || '').trim();
  } catch (e) { log('release', `notes draft failed: ${e.message}`); }
  if (!notes) notes = `Version ${nextVersion}\n\n${commits.slice(0, 8).map((c) => `• ${c.subject}`).join('\n')}`;

  return {
    app: name, appId, platforms, blockers, nextVersion, nextBuild, pipeline: xcc ? 'xcodecloud' : 'local',
    bumpScript: existsSync(join(a.dir, 'Scripts/bump-version.sh')) ? 'Scripts/bump-version.sh' : null,
    hasMetadata: Boolean(md), notes, changelog, commits, shipped: shipped.map((j) => ({ id: j.id, title: j.title, sha: j.commit_sha })),
    existingBuild,
    warning: [inFlight, !commits.length && !shipped.length ? 'No commits since the live version — there may be nothing to release.' : null].filter(Boolean).join(' ') || null, branch,
  };
}

// ---- 2. release (after your confirm) ------------------------------------------------------
function sh(cmd, args, { cwd, env, onLog, timeoutMs = 3 * 3600_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const t = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    const on = (d) => onLog(String(d));
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code) => { clearTimeout(t); code === 0 ? resolve() : reject(new Error(`${[cmd.split('/').pop(), ...args.map((x) => x.split('/').pop())].join(' ').slice(0, 160)} exited ${code}`)); });
  });
}

function wrap(text, width = 70, indent = '  ') {
  return text.split(/\n\s*\n/).map((p) => {
    const lines = []; let line = '';
    for (const w of p.replace(/\s+/g, ' ').trim().split(' ')) { if ((line + ' ' + w).trim().length > width) { lines.push(line); line = w; } else line = (line + ' ' + w).trim(); }
    if (line) lines.push(line);
    return lines.map((l) => indent + l).join('\n');
  }).join('\n\n');
}

async function writeChangelog(dir, version, build, text, platforms) {
  const date = new Date().toISOString().slice(0, 10);
  const txt = join(dir, 'changelog.txt');
  if (existsSync(txt)) {
    const lines = (await readFile(txt, 'utf8')).split('\n');
    if (lines.some((l) => l.startsWith(`${version} `))) return 'changelog.txt (already has this version)';
    const at = Math.max(0, lines.findIndex((l, i) => i > 0 && /^=+$/.test(l)) + 1);
    const plats = platforms.map((p) => ({ IOS: 'iOS', MAC_OS: 'macOS', TV_OS: 'tvOS', VISION_OS: 'visionOS' }[p] || p)).join(' · ');
    lines.splice(at, 0, `\n${version}  [${plats}]  submitted ${date}${build ? `, build ${build}` : ''}\n--------------------\n${wrap(text)}\n`);
    await writeFile(txt, lines.join('\n'));
    return 'changelog.txt';
  }
  const md = join(dir, 'CHANGELOG.md');
  if (existsSync(md)) {
    const s = await readFile(md, 'utf8');
    if (new RegExp(`^## \\[?${reEsc(version)}\\b`, 'm').test(s)) return 'CHANGELOG.md (already has this version)';
    const i = s.search(/^## /m);
    const entry = `## ${version} — ${date}\n\n${text}\n\n`;
    await writeFile(md, i >= 0 ? s.slice(0, i) + entry + s.slice(i) : `${s.trimEnd()}\n\n${entry}`);
    return 'CHANGELOG.md';
  }
  return null;
}

async function bump(appDir, xcodeproj, version, build, onLog) {
  if (existsSync(join(appDir, 'Scripts/bump-version.sh'))) {
    await sh('bash', ['Scripts/bump-version.sh', version, ...(build ? [String(build)] : [])], { cwd: appDir, env: process.env, onLog });
    return 'Scripts/bump-version.sh';
  }
  // Some XcodeGen apps keep the versions in project.yml and don't commit the
  // generated .xcodeproj, so a fresh release worktree has none: bump project.yml, then generate.
  const yml = join(appDir, 'project.yml');
  if (existsSync(yml) && (!xcodeproj || !existsSync(join(xcodeproj, 'project.pbxproj')) || /MARKETING_VERSION/.test(await readFile(yml, 'utf8')))) {
    let y = await readFile(yml, 'utf8');
    const m = /MARKETING_VERSION:\s*"?([\d.]+)"?/.exec(y), b = /CURRENT_PROJECT_VERSION:\s*"?(\d+)"?/.exec(y);
    if (!m) throw new Error('project.yml has no MARKETING_VERSION to bump');
    y = y.replace(new RegExp(`MARKETING_VERSION:(\\s*)"?${reEsc(m[1])}"?`, 'g'), `MARKETING_VERSION:$1"${version}"`);
    if (build && b) y = y.replace(new RegExp(`CURRENT_PROJECT_VERSION:(\\s*)"?${b[1]}"?`, 'g'), `CURRENT_PROJECT_VERSION:$1"${build}"`);
    await writeFile(yml, y);
    const xg = ['/opt/homebrew/bin/xcodegen', '/usr/local/bin/xcodegen'].find((p) => existsSync(p)) || 'xcodegen';
    await sh(xg, ['generate', '--quiet'], { cwd: appDir, env: process.env, onLog });
    return 'project.yml (xcodegen)';
  }
  const pbx = join(xcodeproj || '', 'project.pbxproj');
  if (!xcodeproj || !existsSync(pbx)) throw new Error(`can't find the Xcode project to bump the version`);
  const { marketing, build: curBuild } = await pbxValues(pbx);
  let s = await readFile(pbx, 'utf8');
  // Only the app's own current values — test targets keep their 1.0 / 1.
  if (marketing) s = s.replace(new RegExp(`MARKETING_VERSION = "?${reEsc(marketing)}"?;`, 'g'), `MARKETING_VERSION = ${version};`);
  if (build && curBuild) s = s.replace(new RegExp(`CURRENT_PROJECT_VERSION = "?${curBuild}"?;`, 'g'), `CURRENT_PROJECT_VERSION = ${build};`);
  await writeFile(pbx, s);
  return 'project.pbxproj';
}

async function waitForBuild(appId, version, build, onLog, deadlineMin = 150) {
  const end = Date.now() + deadlineMin * 60_000;
  const started = Date.now() - 15 * 60_000;
  while (Date.now() < end) {
    const A = await ascApi();
    const r = await A.get(`/v1/builds?filter[app]=${appId}&filter[preReleaseVersion.version]=${encodeURIComponent(version)}${build ? `&filter[version]=${build}` : ''}&sort=-uploadedDate&limit=10&fields[builds]=version,processingState,uploadedDate`).catch(() => ({ data: [] }));
    const fresh = (r.data || []).filter((b) => build || Date.parse(b.attributes.uploadedDate) >= started);
    const valid = fresh.find((b) => b.attributes.processingState === 'VALID');
    if (valid) return Number(valid.attributes.version);
    const bad = fresh.find((b) => /FAILED|INVALID/.test(b.attributes.processingState));
    if (bad) throw new Error(`build ${bad.attributes.version} is ${bad.attributes.processingState} in App Store Connect`);
    onLog(`… waiting for ${version}${build ? ` (${build})` : ''} in App Store Connect: ${fresh.map((b) => `${b.attributes.version} ${b.attributes.processingState}`).join(', ') || 'not uploaded yet'}\n`);
    await new Promise((res) => setTimeout(res, 60_000));
  }
  throw new Error('timed out waiting for the build to become VALID in App Store Connect');
}

export async function runRelease(cfg, job, { setStatus, append }) {
  const p = JSON.parse(job.prompt); // { app, version, build, notes, changelog, appId, branch, platforms, pipeline }
  const { rc, a } = await rocketApp(p.app);
  const step = (s) => { append(`\n▶ ${s}\n`); setStatus({ summary: `Step: ${s}` }); log('release', `${p.app} ${p.version}: ${s}`); };
  const onLog = (s) => append(s);
  const repo = await git(a.dir, 'rev-parse', '--show-toplevel');
  const branch = p.branch || 'main';
  const relBranch = `hopps/release-${p.version}`;
  const wt = join(cfg.jobs.worktreeRoot, `${p.app.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-release-${p.version}`);
  await ensurePrivateDir(cfg.jobs.worktreeRoot);
  await git(repo, 'worktree', 'remove', '--force', wt).catch(() => {});
  if (existsSync(wt)) await rm(wt, { recursive: true, force: true });
  await git(repo, 'worktree', 'prune').catch(() => {});

  step('prepare worktree');
  await git(repo, 'fetch', '--quiet', 'origin', branch);
  await git(repo, 'worktree', 'add', '-B', relBranch, wt, `origin/${branch}`);
  setStatus({ repo, worktree: wt, branch: relBranch, base: branch });
  // A worktree outside the Apps tree misses two things a local release build needs:
  //  • app build wrappers may find `_shared/local-ci-archive.sh` (this toolkit) by walking UP, so link
  //    the toolkit as _shared next to it
  //  • gitignored prebuilt frameworks (a large vendored .xcframework, say) — link them
  //    from the main checkout (read-only use; nothing is copied or committed)
  const { symlink, lstat } = await import('node:fs/promises');
  await ensureLink(ARK.replace(/\/$/, ''), join(cfg.jobs.worktreeRoot, '_shared'));
  // XcodeGen projects reference shared packages by relative path (../Libraries/<package>).
  const libDir = join(ARK, '..', 'Libraries');
  if (existsSync(libDir)) await ensureLink(libDir, join(cfg.jobs.worktreeRoot, 'Libraries'));
  const ignored = (await git(repo, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory').catch(() => ''))
    .split('\n').map((p) => p.replace(/\/$/, '')).filter((p) => /\.(xc)?framework$/.test(p));
  for (const rel of ignored) {
    const dest = join(wt, rel);
    if (await lstat(dest).catch(() => null)) continue;
    await mkdir(join(dest, '..'), { recursive: true });
    await symlink(join(repo, rel), dest);
    append(`linked ${rel} from the main checkout\n`);
  }
  const appDir = join(wt, relative(repo, a.dir));
  const xcodeproj = a.xcodeproj ? join(wt, relative(repo, a.xcodeproj)) : null;

  step('write release notes');
  const metaPath = join(appDir, 'appstore-metadata.md');
  if (existsSync(metaPath)) await writeFile(metaPath, replaceSection(await readFile(metaPath, 'utf8'), 'whats_new', p.notes));
  const cl = await writeChangelog(appDir, p.version, p.build, p.changelog || p.notes.replace(/^Version .*\n+/, '').replace(/^•\s*/gm, ''), Object.keys(p.platforms || { IOS: 1 }));
  if (cl) append(`updated ${cl}\n`);

  if (p.useBuild) append(`\n▶ submitting already-uploaded build ${p.useBuild} — no bump, no new build\n`);
  else {
    step(`bump to ${p.version}${p.build ? ` (${p.build})` : ''}`);
    append(`via ${await bump(appDir, xcodeproj, p.version, p.build, onLog)}\n`);
  }

  // Child processes (Levi → claude, Rocket) get a clean env + Hopps' Claude token, and
  // Rocket reads a throwaway copy of its config that points this app at the worktree.
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CLAUDECODE|ANTHROPIC_BASE_URL)/.test(k)));
  const token = await getSecret('claude-token');
  if (token) childEnv.CLAUDE_CODE_OAUTH_TOKEN = token;
  const tmpRocket = await mkdtemp(join(tmpdir(), 'hopps-rocket-'));
  const rcCopy = JSON.parse(JSON.stringify(rc));
  for (const x of rcCopy.apps) if (x.name === p.app) { x.dir = appDir; if (xcodeproj) x.xcodeproj = xcodeproj; }
  await writeFile(join(tmpRocket, 'config.json'), JSON.stringify(rcCopy, null, 2), { mode: 0o600 });
  const env = { ...childEnv, ROCKET_CONFIG_DIR: tmpRocket, ROCKET_AI_PROVIDER: 'claude' };
  const rocket = (args, opts = {}) => sh(process.execPath, [join(ARK, 'rocket/rocket.mjs'), ...args], { cwd: appDir, env, onLog, ...opts });
  const levi = (args) => sh(process.execPath, [join(ARK, 'levi/levi.mjs'), ...args], { cwd: appDir, env, onLog, timeoutMs: 40 * 60_000 });

  try {
    if (existsSync(metaPath)) {
      step('translate store notes (Levi, Big 8)');
      await levi(['translate', appDir, '--surface', 'store', '--locale', 'big8', '--provider', 'claude-code']);
      await levi(['lint', appDir, '--ci']).catch((e) => append(`⚠ levi lint: ${e.message}\n`));
    }
    step('commit + push');
    await git(wt, 'add', '-A');
    const nothing = await git(wt, 'diff', '--cached', '--quiet').then(() => true, () => false);
    if (nothing) append('nothing new to commit (already on origin) — continuing\n');
    else await git(wt, 'commit', '-q', '-m', `Release ${p.version}${p.build ? ` (${p.build})` : ''}${p.useBuild || p.pipeline !== 'xcodecloud' ? ' [ci skip]' : ''}`, '-m', `Release notes, version bump and localized store notes for ${p.app} ${p.version}.\n\nCut by Hopps job #${job.id}.\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`);
    if (!nothing) try { await git(wt, 'push', '-q', 'origin', `HEAD:${branch}`); } catch {
      await git(wt, 'fetch', '-q', 'origin', branch); await git(wt, 'rebase', '-q', `origin/${branch}`); await git(wt, 'push', '-q', 'origin', `HEAD:${branch}`);
    }
    setStatus({ commit_sha: await git(wt, 'rev-parse', '--short', 'HEAD') });

    step('create App Store versions (rocket draft)');
    await rocket(['draft', p.app, p.version], { timeoutMs: 10 * 60_000 });
    step('push notes + metadata (rocket meta)');
    try { await rocket(['meta', p.app, '--locale', 'all'], { timeoutMs: 30 * 60_000 }); } catch { append('meta failed once (often an expired ASC token) — retrying\n'); await rocket(['meta', p.app, '--locale', 'all'], { timeoutMs: 30 * 60_000 }); }
    let built = p.useBuild;
    if (!built) {
      step(p.pipeline === 'xcodecloud' ? 'build (Xcode Cloud builds the pushed commit)' : 'build + upload (rocket build)');
      await rocket(['build', p.app]);
      step('wait for the build to be VALID');
      built = await waitForBuild(p.appId, p.version, p.build, onLog);
    }
    // Your confirm in Hopps is the go-ahead, and the plain tag is how it is written down. Rocket refuses to submit without it.
    const tag = `${tagPrefix(appDir)}${p.version}`;
    if (!clearedForEveryone(appDir, p.version).ok) {
      step(`tag ${tag} (for everyone)`);
      await git(wt, 'tag', tag);
      await git(wt, 'push', '-q', 'origin', `refs/tags/${tag}`);
    }
    step(`submit for review (rocket submit --build ${built})`);
    await rocket(['submit', p.app, p.version, '--build', String(built)], { timeoutMs: 90 * 60_000 });
    setStatus({ status: 'shipped', summary: `${p.app} ${p.version} (${built}) submitted for review.` });
    exec(`INSERT INTO plans (app, title, notes, status, target_version, source, created, updated) VALUES (?, ?, ?, 'done', ?, ?, ?, ?)`,
      p.app, `Release ${p.version}`, p.notes, p.version, `release:${job.id}`, now(), now());
    await git(repo, 'worktree', 'remove', '--force', wt).catch(() => {});
    await git(repo, 'branch', '-D', relBranch).catch(() => {});
  } finally {
    await rm(tmpRocket, { recursive: true, force: true }).catch(() => {});
  }
}
