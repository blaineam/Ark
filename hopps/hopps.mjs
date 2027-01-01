#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// Hopps 🐰 — operational awareness for an app portfolio. See README.md.
import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mascot, tag, ok, info, warn, err, step, c } from './lib/brand.mjs';
import { loadConfig, saveConfig, apps as loadApps, SECRETS, setSecret, getSecret, hasSecret, mask, HOME_DIR, CONFIG_PATH } from './lib/config.mjs';
import { open, all, get } from './lib/db.mjs';
import { LABEL, hoppsAgents, removeAgents } from './lib/launchd.mjs';

const run = promisify(execFile);
const HERE = fileURLToPath(new URL('.', import.meta.url));
const AGENTS = join(homedir(), 'Library/LaunchAgents');
const PLIST = join(AGENTS, `${LABEL}.plist`);

const [cmd, ...rest] = process.argv.slice(2);
const flags = Object.fromEntries(rest.filter((a) => a.startsWith('--')).map((a) => { const [k, v] = a.slice(2).split('='); return [k, v ?? true]; }));
const pos = rest.filter((a) => !a.startsWith('--'));

// ---- prompts ----------------------------------------------------------------
function ask(q, def) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question(`${c.carrot('?')} ${q}${def ? c.dim(` (${def})`) : ''} `, (a) => { rl.close(); r(a.trim() || def || ''); }));
}
// Masked input read straight from the TTY in raw mode: one • per character, works
// with paste (incl. bracketed paste), backspace, Ctrl-U, Ctrl-C. Falls back to a
// plain line read when stdin isn't a terminal (piped input).
function askSecret(q) {
  process.stdout.write(`${c.carrot('?')} ${q} `);
  if (!process.stdin.isTTY) {
    return new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin });
      rl.once('line', (l) => { rl.close(); resolve(l.trim()); });
    });
  }
  return new Promise((resolve) => {
    let v = '';
    const stdin = process.stdin;
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    const done = () => { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); process.stdout.write('\n'); resolve(v.trim()); };
    const onData = (chunk) => {
      const s = chunk.replace(/\x1b\[20[01]~/g, ''); // bracketed-paste markers
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') { stdin.setRawMode(false); process.stdout.write('\n'); process.exit(130); }
        if (ch === '\u0015') { process.stdout.write('\b \b'.repeat(v.length)); v = ''; continue; }
        if (ch === '\u007f' || ch === '\b') { if (v) { v = v.slice(0, -1); process.stdout.write('\b \b'); } continue; }
        if (ch < ' ') continue;
        v += ch; process.stdout.write('•');
      }
    };
    stdin.on('data', onData);
  });
}
async function secretPrompt(account) {
  const have = await getSecret(account);
  const raw = await askSecret(`${SECRETS[account]}${have ? ` [saved: ${mask(have)} — Enter keeps it]` : ''}:`);
  const v = raw.replace(/^(['"])(.*)\1$/, '$2');
  if (!v) { if (have) info(`kept the saved ${account}`); else warn(`nothing entered — ${account} NOT saved (re-run this section to add it)`); return; }
  await setSecret(account, v);
  const back = await getSecret(account);
  if (back === v) ok(`saved ${account} to the macOS keychain (${v.length} characters)`);
  else err(`keychain write for ${account} did not verify — try again`);
}
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);

// ---- setup sections -------------------------------------------------------------
const SETUP = {
  async claude() {
    step('Claude Code (for triage, fixes, replies, digests)');
    info('Background jobs need a credential that survives without a terminal. In Terminal run:');
    info(`  ${c.bold('claude setup-token')}   → sign in → copy the token it prints`);
    info('Hopps stores it in your keychain and passes it only to the claude processes it starts.');
    await secretPrompt('claude-token');
  },
  async asc(cfg) {
    step('App Store Connect');
    info('Hopps reuses the ASC API key Rocket already has (~/.rocket/config.json). For Sales & Trends it needs your vendor number:');
    info('  App Store Connect → Payments and Financial Reports → the number at the top left.');
    cfg.asc.vendorNumber = await ask('Vendor number', cfg.asc.vendorNumber || '') || null;
    const yes = (await ask('Create ONGOING Analytics Report requests for each app? Apple starts generating impressions/page-view/session/crash reports from then (y/N)', cfg.asc.analyticsAutoRequest ? 'y' : 'n')).toLowerCase().startsWith('y');
    cfg.asc.analyticsAutoRequest = yes;
    if (yes) info('Requests are created on the next ASC collection; first reports appear ~1–2 days later.');
  },
  async play(cfg) {
    step('Google Play');
    info('Use the service account Rocket ships Android builds with. Grant it, in Play Console → Users and permissions:');
    info('  "View app information", "View financial data" and "Reply to reviews" for each app.');
    await secretPrompt('play-service-account');
    info('Monthly install/rating CSVs live in a Cloud Storage bucket: Play Console → Download reports → Statistics → "Copy Cloud Storage URI".');
    cfg.play.bucket = (await ask('Bucket (pubsite_prod_rev_…)', cfg.play.bucket || '')).replace(/^gs:\/\//, '').split('/')[0] || null;
    for (const a of await loadApps(cfg)) {
      const cur = cfg.apps[a.name]?.play?.packageName;
      const v = await ask(`  Play package for ${a.name} (blank = not on Play)`, cur || '');
      if (v) (cfg.apps[a.name] ||= {}).play = { packageName: v };
      else if (cfg.apps[a.name]?.play) delete cfg.apps[a.name].play;
    }
  },
  async ms(cfg) {
    step('Microsoft Store');
    info('Same Entra (Azure AD) app Rocket submits with; it needs the Partner Center Manager role for analytics + review replies.');
    cfg.ms.tenantId = await ask('Tenant ID', cfg.ms.tenantId || '') || null;
    cfg.ms.clientId = await ask('Client ID', cfg.ms.clientId || '') || null;
    await secretPrompt('ms-client-secret');
    for (const a of await loadApps(cfg)) {
      const cur = cfg.apps[a.name]?.ms?.appId;
      const v = await ask(`  Store ID for ${a.name} (blank = not on MS Store)`, cur || '');
      if (v) (cfg.apps[a.name] ||= {}).ms = { appId: v };
      else if (cfg.apps[a.name]?.ms) delete cfg.apps[a.name].ms;
    }
  },
  async cloudflare(cfg) {
    step('Cloudflare (website analytics)');
    info('Create a token at dash.cloudflare.com → My Profile → API Tokens → Custom: Zone → Analytics → Read, scoped to your zone.');
    cfg.cloudflare.zoneId = await ask('Zone ID (zone Overview page, right column)', cfg.cloudflare.zoneId || '') || null;
    cfg.cloudflare.domain = await ask('Site domain, e.g. example.com (blank = no site links or app icons from it)', cfg.cloudflare.domain || '') || null;
    await secretPrompt('cloudflare-token');
    cfg.cloudflare.appsPathPrefix = await ask('Path prefix of app pages', cfg.cloudflare.appsPathPrefix);
  },
  async mail(cfg) {
    step('Support inbox (read-only IMAP)');
    info(`IMAP server: ${cfg.imap.host}:${cfg.imap.port} (iCloud by default; set imap.host and imap.port in config.json for another).`);
    info('iCloud Mail: create an app-specific password at account.apple.com → Sign-In and Security → App-Specific Passwords.');
    info('Hopps only EXAMINEs (read-only) and PEEKs — it never marks, moves or deletes mail.');
    cfg.imap.user = await ask('Mail login (for iCloud, your Apple ID email)', cfg.imap.user || '') || null;
    await secretPrompt('imap-password');
    cfg.imap.mailbox = await ask('Mailbox to watch', cfg.imap.mailbox);
    const domains = await ask('Your support domain(s), for per-app aliases (blank = none)', (cfg.imap.supportDomains || []).join(', '));
    cfg.imap.supportDomains = list(domains);
  },
  async social(cfg) {
    step('Social (public profiles — no API keys)');
    info('Hopps reads your public profile pages like a logged-out browser. Handles only.');
    cfg.social.youtube = await ask('YouTube handle', cfg.social.youtube || '') || null;
    cfg.social.instagram = await ask('Instagram username', cfg.social.instagram || '') || null;
    cfg.social.x = await ask('X username', cfg.social.x || '') || null;
    cfg.social.productHunt = await ask('Product Hunt username (maker profile)', cfg.social.productHunt || '') || null;
  },
  async keywords(cfg) {
    step('Keywords & site pages');
    info('Search position is checked for each app name plus these keywords (pre-filled from appstore-metadata.md).');
    for (const a of await loadApps(cfg)) {
      if (a.name === 'Archived') continue;
      const cur = (cfg.apps[a.name]?.keywords || []).join(', ');
      const v = await ask(`  Keywords for ${a.name}`, cur);
      (cfg.apps[a.name] ||= {}).keywords = list(v);
    }
  },
  async jobs(cfg) {
    cfg.owner.name = await ask('Your name, to sign drafted replies (blank = unsigned)', cfg.owner.name || '') || null;
    step('Fix jobs');
    info('Fix jobs run headless Claude Code in a throwaway worktree under ' + cfg.jobs.worktreeRoot + '.');
    info('Low risk = only translations, store text, README or changelog, ≤ N lines, no links added, tests not failing.');
    info('Fix jobs run builds and tests, which runs repo code as you. Read README "Fix jobs and prompt injection" first.');
    cfg.jobs.autoShipLowRisk = (await ask('Auto-commit + push LOW-risk fixes you typed yourself? Needs jobs.execution "host" (y/N)', cfg.jobs.autoShipLowRisk ? 'y' : 'n')).toLowerCase().startsWith('y');
    cfg.jobs.lowRiskMaxLines = Number(await ask('Low-risk line limit', String(cfg.jobs.lowRiskMaxLines)));
  },
};

async function setup(section) {
  console.log(mascot());
  const cfg = await loadConfig();
  const { autodetect } = await import('./lib/autodetect.mjs');
  step('Detecting what Rocket and your repos already know');
  const found = await autodetect(cfg);
  await saveConfig(cfg);
  if (found.length) for (const f of found) ok(f); else info('nothing new to detect');
  info('ASC API key: reused from Rocket. Everything below is optional — Enter skips.');
  const order = section ? [section] : Object.keys(SETUP);
  for (const s of order) {
    if (!SETUP[s]) { err(`unknown section ${s}; one of: ${Object.keys(SETUP).join(', ')}`); process.exit(2); }
    if (!section) { const go = await ask(`Configure ${s}? (Y/n)`, 'y'); if (!go.toLowerCase().startsWith('y')) continue; }
    await SETUP[s](cfg);
    await saveConfig(cfg);
  }
  ok(`config saved to ${CONFIG_PATH} (0600; no secrets in it)`);
  if (!section) info(`next: ${c.bold('hopps install')} to run it in the background and publish it on your tailnet`);
}

// ---- tailscale + launchd --------------------------------------------------------
function tailscaleBin() {
  for (const p of ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']) if (existsSync(p)) return p;
  return null;
}

async function tailscaleServe(cfg) {
  const ts = tailscaleBin();
  if (!ts) { warn('Tailscale CLI not found — dashboard stays on localhost only'); return null; }
  const { stdout } = await run(ts, ['status', '--json']);
  const dns = JSON.parse(stdout).Self?.DNSName?.replace(/\.$/, '');
  const port = flags['ts-port'] || 443;
  await run(ts, ['serve', '--bg', `--https=${port}`, `http://127.0.0.1:${cfg.port}`]);
  if (dns && !cfg.allowedHosts.includes(dns)) cfg.allowedHosts = [...cfg.allowedHosts, dns];
  // tailscale serve adds the identity header, so it can be trusted now: for this machine's owner.
  cfg.trustTailscaleHeaders = true;
  const st = JSON.parse(stdout);
  const owner = st.User?.[st.Self?.UserID]?.LoginName;
  if (!cfg.allowedLogins?.length && !cfg.allowAnyTailnetLogin) {
    if (owner && owner.includes('@')) { cfg.allowedLogins = [owner]; ok(`allowedLogins: only ${owner} skips the password (edit config.json to add others)`); }
    else warn('could not tell your Tailscale login: add it to allowedLogins in config.json, or tailnet visitors need the password');
  }
  await saveConfig(cfg);
  return dns ? `https://${dns}${Number(port) === 443 ? '' : `:${port}`}/` : null;
}

async function install() {
  const cfg = await loadConfig();
  await mkdir(AGENTS, { recursive: true });
  const uid = process.getuid();
  // An agent installed under another label would keep running beside the new one: take it out first.
  const others = (await hoppsAgents(AGENTS)).filter((a) => a.label !== LABEL);
  await removeAgents(others, { uid });
  for (const a of others) ok(`removed the earlier LaunchAgent ${a.label}`);
  await mkdir(HOME_DIR, { recursive: true, mode: 0o700 });
  const logPath = join(HOME_DIR, 'hopps.log');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${process.execPath}</string><string>--no-warnings=ExperimentalWarning</string>
    <string>${join(HERE, 'hopps.mjs')}</string><string>serve</string>
  </array>
  <key>WorkingDirectory</key><string>${HOME_DIR}</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${join(homedir(), '.local/bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <!-- NOT Background/LowPriorityIO: that throttles the daemon AND every xcodebuild/gradle/soren child it spawns,
       so after a login or reboot it sat unreachable for minutes and QA runs crawled. -->
  <key>ProcessType</key><string>Adaptive</string>
  <key>StandardOutPath</key><string>${logPath}</string>
  <key>StandardErrorPath</key><string>${logPath}</string>
</dict></plist>
`;
  await writeFile(PLIST, plist);
  await run('launchctl', ['bootout', `gui/${uid}/${LABEL}`]).catch(() => {});
  await run('launchctl', ['bootstrap', `gui/${uid}`, PLIST]);
  ok(`LaunchAgent ${LABEL} loaded (logs: ${logPath})`);
  ok(`local:   http://127.0.0.1:${cfg.port}/`);
  if (!flags['no-tailscale']) {
    const url = await tailscaleServe(cfg).catch((e) => { warn(`tailscale serve: ${e.message.split('\n')[0]}`); return null; });
    if (url) ok(`tailnet: ${url}  ${c.dim('(only devices on your tailnet can reach it)')}`);
  }
}

async function uninstall() {
  const agents = await hoppsAgents(AGENTS);
  await removeAgents(agents, { uid: process.getuid() });
  await run('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`]).catch(() => {}); // loaded without a plist
  ok(agents.length ? `LaunchAgent removed (${agents.map((a) => a.label).join(', ')})` : 'no LaunchAgent was installed');
  const ts = tailscaleBin();
  if (ts) { await run(ts, ['serve', '--https=443', 'off']).catch(() => {}); ok('tailscale serve stopped'); }
  info(`data kept in ${HOME_DIR}; delete it yourself if you want a clean slate`);
}

// ---- status ----------------------------------------------------------------------
async function status() {
  open();
  const cfg = await loadConfig();
  const apps = await loadApps(cfg);
  const { COLLECTORS } = await import('./lib/collectors/index.mjs');
  console.log(`${tag} ${c.dim('status')}\n`);
  for (const col of COLLECTORS) {
    const r = get('SELECT * FROM runs WHERE source = ?', col.meta.name) || {};
    const missing = await col.needs({ cfg, apps });
    const icon = missing ? c.gray('○') : r.status === 'ok' ? c.green('●') : r.status === 'error' ? c.red('●') : c.yellow('●');
    console.log(`${icon} ${col.meta.label.padEnd(22)} ${missing ? c.dim(missing) : r.status === 'error' ? c.red(r.last_error?.slice(0, 100)) : c.dim(`${r.detail || 'not run yet'}${r.last_ok ? ` · ${r.last_ok.slice(0, 16)}` : ''}`)}`);
  }
  const t = get(`SELECT count(*) n FROM tickets WHERE status IN ('new','triaged','in_progress')`).n;
  const j = get(`SELECT count(*) n FROM jobs WHERE status = 'awaiting_approval'`).n;
  const rv = get(`SELECT count(*) n FROM reviews`).n;
  console.log(`\n${t} open tickets · ${j} fixes awaiting approval · ${rv} reviews stored`);
  for (const s of Object.keys(SECRETS)) if (!(await hasSecret(s))) { /* quiet */ }
}

// ---- dispatch --------------------------------------------------------------------
const HELP = `${mascot()}
${c.bold('usage')}: hopps <command>

  setup [section]      guided setup (${Object.keys(SETUP).join(' | ')})
  install              run in the background (LaunchAgent) + publish on your tailnet
  uninstall            remove the LaunchAgent and stop tailscale serve
  serve                run the dashboard + scheduler in the foreground
  status               collector health + counts
  collect [name|all]   run collectors now (appstore-public asc play msstore cloudflare social mail)
  fix <app> "<what>"   queue a Claude fix job (the daemon runs it)
  jobs                 list recent jobs
  crashes [try <ref>]  open crashes as facts an unattended session may read (jobs.unattendedCrashFixes);
                       try counts one attempt at a fix
  approve <id>         commit + push an awaiting fix
  reject <id>          discard a fix and its worktree
  digest               queue an AI portfolio digest
  password             set the dashboard password (for access without a Tailscale identity)
  mesh [sub]           token | add <name> <url> | remove <name> | (status)
  custom-report <name> run a configured yearly report now (--year=YYYY)
  organizer-sweep      refresh Xcode Organizer's App Store crash cache (--force, --only=<bundleId>:<platform>,…)
  security [sub]       each app's security standing: (status) | audit <owner/repo> <path> [--ref=<branch>] | audit <file> | audit off
                       (--json for machines)
  growth [sub]         the sales loop: (status) | baseline | rank | report | work | tick
                       propose <app> <step> <lever> "<change>" [--method=page-test] [--was="…"] [--version=X]
                       version <id> <X> | started <id> | seen <id> | drop <id> | restored <id>
                       result <id> <better|worse|inconclusive> [--lift=12] [--confidence=94]
                       on | off | hold "<why>" | resume          (--json for machines)
  report [range]       save a PDF report (7d 30d 90d 6m 1y mtd lm qtd lq ytd ly all; default lm)
                       --out=<file.pdf>; monthly + quarterly ones are saved automatically
`;

switch (cmd) {
  case 'setup': await setup(pos[0]); break;
  case 'install': await install(); break;
  case 'uninstall': await uninstall(); break;
  case 'serve': {
    open();
    const { serve } = await import('./lib/server.mjs');
    const { start } = await import('./lib/scheduler.mjs');
    (await import('./lib/watchdog.mjs')).startWatchdog();
    await serve();
    if (!flags['no-scheduler']) start();
    break;
  }
  case 'status': await status(); break;
  case 'password': {
    // Dashboard password for access without a Tailscale identity (e.g. behind a reverse proxy).
    open();
    const { setPassword } = await import('./lib/auth.mjs');
    const pw = await askSecret('New dashboard password (12+ characters):');
    if (!pw) { warn('nothing entered — unchanged'); break; }
    const again = await askSecret('Again:');
    if (pw !== again) { err('passwords differ — unchanged'); process.exit(2); }
    await setPassword(pw);
    ok('dashboard password set (stored as a scrypt hash); existing sessions signed out');
    break;
  }
  case 'mesh': {
    const cfg = await loadConfig();
    const sub = pos[0];
    if (sub === 'token') {
      // One shared secret for every node. Generate on the first node, then give the same value
      // to the others (keychain via `hopps mesh token --set`, or HOPPS_MESH_TOKEN in Docker).
      if (flags.set) { await secretPrompt('mesh-token'); break; }
      if (await getSecret('mesh-token') && !flags.rotate) { ok(`mesh token already set (${mask(await getSecret('mesh-token'))}); --rotate to replace it`); break; }
      const { randomBytes } = await import('node:crypto');
      await setSecret('mesh-token', randomBytes(32).toString('base64url'));
      ok('generated a new mesh token in the keychain — give the same value to every other node');
      break;
    }
    if (sub === 'add') {
      const [name, url] = [pos[1], pos[2]];
      if (!name || !/^https?:\/\//.test(url || '')) { err('usage: hopps mesh add <name> <url> [--priority=N] [--insecure]'); process.exit(2); }
      const peer = { name, url, ...(flags.insecure ? { insecure: true } : {}) };
      const problem = (await import('./lib/mesh.mjs')).peerUrlProblem(url, { mesh: { ...cfg.mesh, peers: [peer] } });
      if (problem) { err(`${problem}, or add --insecure for this peer`); process.exit(2); }
      cfg.mesh.peers = (cfg.mesh.peers || []).filter((p) => p.name !== name).concat(peer);
      if (flags.priority) cfg.mesh.priority = Number(flags.priority);
      await saveConfig(cfg);
      ok(`peer ${name} → ${url} (this node: ${cfg.mesh.node || 'auto-named'}, priority ${cfg.mesh.priority})`);
      break;
    }
    if (sub === 'remove') { cfg.mesh.peers = (cfg.mesh.peers || []).filter((p) => p.name !== pos[1]); await saveConfig(cfg); ok(`removed ${pos[1]}`); break; }
    open();
    const mesh = await import('./lib/mesh.mjs');
    await mesh.heartbeat(cfg);
    const me = await mesh.status(cfg);
    console.log(`${tag} mesh · this node ${c.bold(me.node)} priority ${me.priority} ${me.leader ? c.green('LEADER') : c.dim('standby')} · ${me.capabilities.worker ? 'worker (Claude + Xcode)' : 'no jobs here'}`);
    for (const p of mesh.meshView(cfg)) console.log(`  ${p.ok ? c.green('●') : c.red('●')} ${p.name.padEnd(12)} ${p.url}  ${p.ok ? `priority ${p.priority}${p.leader ? ' · leader' : ''}${p.capabilities?.worker ? ' · worker' : ''}` : c.dim(p.error || 'unreachable')}`);
    if (!cfg.mesh.peers?.length) info('no peers yet — hopps mesh add <name> <url>');
    break;
  }
  case 'collect': {
    open();
    const { runCollector } = await import('./lib/scheduler.mjs');
    const { COLLECTORS } = await import('./lib/collectors/index.mjs');
    const names = !pos[0] || pos[0] === 'all' ? COLLECTORS.map((x) => x.meta.name) : pos;
    for (const n of names) {
      const r = await runCollector(n);
      if (r.ok) ok(`${n}: ${r.ok}`); else if (r.skipped) info(`${n}: skipped — ${r.skipped}`); else err(`${n}: ${r.error}`);
    }
    const { evaluate } = await import('./lib/insights.mjs');
    info(`${evaluate(await loadApps(await loadConfig()))} insights active`);
    break;
  }
  case 'fix': {
    open();
    if (!pos[0] || !pos[1]) { err('usage: hopps fix <app> "<what to fix>"'); process.exit(2); }
    const { enqueue } = await import('./lib/jobs.mjs');
    ok(`queued job #${enqueue('fix', { app: pos[0], title: `${pos[0]}: ${pos[1].slice(0, 90)}`, prompt: pos[1], owner: true })} — the daemon picks it up within seconds`);
    break;
  }
  case 'report': {
    open();
    const { writeReport, reportsDir } = await import('./lib/report.mjs');
    const { resolveRange } = await import('./lib/ranges.mjs');
    const cfg = await loadConfig();
    const r = resolveRange(flags.range || pos[0] || 'lm');
    const out = flags.out || join(reportsDir(cfg), r.from.slice(0, 4), `Hopps ${r.label.replace(/[^\w -]/g, '')} (${r.from} to ${r.to}).pdf`);
    ok(`report saved: ${await writeReport(cfg, r.key, out)}`);
    info('(needs the daemon running — `hopps install` — since Chrome prints the live report page)');
    break;
  }
  case 'security': {
    open();
    const cfg = await loadConfig(), [sub, a, b] = pos;
    if (sub === 'audit') {
      const { isRepo, parseAudit } = await import('./lib/posture.mjs'), { readAudit } = await import('./lib/collectors/security.mjs');
      const audit = a === 'off' ? null : isRepo(a) && b ? { repo: a, path: b, ref: flags.ref || null } : a ? { file: a } : undefined;
      if (audit === undefined) { err('hopps security audit <owner/repo> <path> [--ref=<branch>] | <file> | off'); process.exit(2); }
      try { if (audit) { const n = parseAudit(await readAudit(audit)); info(`${n.apps.length} apps, ${n.findings.length} findings`); } } catch (x) { err(x.message); process.exit(2); }
      cfg.security = { ...cfg.security, audit }; await saveConfig(cfg); ok(audit ? 'audit file set; the next reading uses it (hopps collect security)' : 'audit file removed from the settings');
      break;
    }
    const d = (await import('./lib/posture.mjs')).current((await loadApps(cfg)).filter((x) => !x.ignore && x.name !== 'Archived'));
    if (flags.json) { console.log(JSON.stringify(d, null, 2)); break; }
    const color = { red: c.red, yellow: c.yellow, unknown: c.gray, waiting: c.cyan || c.dim, green: c.green };
    console.log(`${tag} ${c.dim(`GitHub read ${d.githubAt || 'never'} · audit ${d.audit?.last?.slice(0, 10) || 'none'}`)}\n${d.apps.filter((x) => !x.archived).map((x) => `  ${color[x.status]('●')} ${x.name.padEnd(28)} ${x.worst?.text || c.dim(x.status === 'unknown' ? 'a check is missing or too old' : x.status === 'waiting' ? 'fixed, waiting for review' : '')}`).join('\n')}`);
    break;
  }
  case 'growth': {
    open();
    const g = await import('./lib/growth.mjs');
    const cfg = await loadConfig();
    const list = (await loadApps(cfg)).filter((a) => !a.ignore && a.name !== 'Archived');
    const [sub, a, b, d, e] = pos;
    const show = (x, text) => console.log(flags.json ? JSON.stringify(x, null, 2) : text ?? JSON.stringify(x, null, 2));
    const save = async (growth, m) => { cfg.growth = { ...cfg.growth, ...growth }; await saveConfig(cfg); ok(m); };
    try {
      if (!sub) show({ ...cfg.growth, tests: g.tests() }, `${tag} sales loop ${cfg.growth.enabled ? (cfg.growth.hold ? c.yellow(`on hold: ${cfg.growth.hold}`) : c.green('on')) : c.dim('off (it measures, and starts nothing)')}\n${g.tests().map((t) => `  ${t.id.padEnd(22)} ${t.state.padEnd(9)} ${t.idea}${t.learned ? `\n${' '.repeat(35)}${t.learned}` : t.state === 'proposed' && g.blocked(t, { cfg }) ? c.dim(`\n${' '.repeat(35)}waits: ${g.blocked(t, { cfg })}`) : ''}`).join('\n') || '  no tests yet'}`);
      else if (sub === 'baseline') show(g.baseline(list), g.markdown(cfg, list));
      else if (sub === 'rank') show(g.rank(list));
      else if (sub === 'report') ok(`saved: ${await g.writeReport(cfg, list)}`);
      else if (sub === 'work') show(g.work(cfg), g.work(cfg).map((w) => `  ${w.do.padEnd(9)} ${w.app}: ${w.change} (${w.id})`).join('\n') || '  nothing to do');
      else if (sub === 'tick') show(g.tick(cfg, list));
      else if (sub === 'propose') show(g.propose({ app: a, step: b, lever: d, idea: e, method: flags.method, original: flags.was || null, version: flags.version || null }, list));
      else if (sub === 'version') show(g.ride(a, b));
      else if (sub === 'started') { const why = g.blocked(g.test(a) || {}, { cfg }); if (why) throw new Error(`can't start: ${why}`); show(g.begin(a)); }
      else if (sub === 'seen') show(g.seen(a));
      else if (sub === 'drop') show(g.drop(a, b));
      else if (sub === 'restored') show(g.restored(a));
      else if (sub === 'result') show(g.record(a, { outcome: b, lift: flags.lift != null ? Number(flags.lift) : null, confidence: flags.confidence != null ? Number(flags.confidence) : null }));
      else if (sub === 'on') await save({ enabled: true }, 'the sales loop is on');
      else if (sub === 'off') await save({ enabled: false }, 'the sales loop is off; it keeps measuring');
      else if (sub === 'hold') await save({ hold: a || 'on hold' }, `new tests wait: ${a || 'on hold'}`);
      else if (sub === 'resume') await save({ hold: null }, 'new tests may start again');
      else throw new Error(`unknown: hopps growth ${sub}`);
    } catch (x) { err(x.message); process.exit(2); }
    break;
  }
  case 'organizer-sweep': {
    // hopps organizer-sweep [--force] [--only=com.x.app:ios,com.x.app:macos] — one sweep, now, from the terminal
    open();
    const { sweep, formatTable } = await import('./lib/organizer-sweep.mjs');
    const { log } = await import('./lib/brand.mjs');
    const cfg = await loadConfig();
    const r = await sweep({ cfg, apps: await loadApps(cfg), log: (m) => log('organizer-sweep', m), force: Boolean(flags.force), only: typeof flags.only === 'string' ? flags.only : null, timeoutMs: Number(flags.timeout) > 0 ? Number(flags.timeout) * 1000 : undefined });
    console.log(formatTable(r));
    if (!r.refreshed) process.exit(1);
    break;
  }
  case 'digest': { open(); const { enqueue } = await import('./lib/jobs.mjs'); ok(`queued digest job #${enqueue('digest', { title: 'Portfolio digest (CLI)' })}`); break; }
  case 'custom-report': {
    // hopps custom-report "<name>" [--year=2026] — run a configured yearly report now
    open();
    const cfg = await loadConfig();
    const def = (cfg.customReports || []).find((r) => r.name.toLowerCase() === String(pos[0] || '').toLowerCase());
    if (!def) { err(`no custom report named "${pos[0] || ''}" — configured: ${(cfg.customReports || []).map((r) => r.name).join(', ') || 'none'}`); process.exit(2); }
    const { runCustomReport } = await import('./lib/report.mjs');
    ok(`saved ${await runCustomReport(cfg, def, { year: Number(flags.year) || new Date().getFullYear(), log: (m) => info(m) })}`);
    break;
  }
  case 'jobs': {
    open();
    for (const j of all('SELECT id, kind, app, status, risk, commit_sha, title FROM jobs ORDER BY id DESC LIMIT 25')) console.log(`#${String(j.id).padEnd(4)} ${j.kind.padEnd(7)} ${String(j.status).padEnd(18)} ${String(j.risk || '').padEnd(7)} ${j.commit_sha || ''} ${j.title}`);
    break;
  }
  case 'crashes': {
    open();
    const { crashFacts, attempt } = await import('./lib/crash-facts.mjs');
    if (pos[0] === 'try') { console.log(JSON.stringify({ ref: String(pos[1]), attempts: attempt(String(pos[1])) })); break; }
    const cfg = await loadConfig();
    const { defaultBranch, repoFor } = await import('./lib/jobs.mjs');
    console.log(JSON.stringify(await crashFacts({ cfg, apps: await loadApps(cfg), repoFor: (name) => repoFor(cfg, name), branch: defaultBranch }), null, 1));
    break;
  }
  case 'approve': { open(); const { ship } = await import('./lib/jobs.mjs'); await ship(Number(pos[0])); ok(`job #${pos[0]} shipped`); break; }
  case 'reject': { open(); const { reject } = await import('./lib/jobs.mjs'); await reject(Number(pos[0])); ok(`job #${pos[0]} discarded`); break; }
  default: console.log(HELP);
}
