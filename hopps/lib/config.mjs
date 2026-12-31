// Hopps config.
//
// Three layers, none of them in the repo:
//   ~/.hopps/config.json   (0600) non-secret settings: per-app store ids, keywords,
//                           Cloudflare zone, IMAP user, social handles, policies.
//   macOS Keychain          every secret (service "hopps", one account per secret).
//                           Read with `security`, never logged, never written to disk.
//   ~/.rocket/config.json   READ-ONLY reuse: the app registry + ASC API key, so the
//                           store credentials Rocket already holds aren't duplicated.
import { readFile, writeFile, mkdir, chmod, lstat, symlink, readlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';

const run = promisify(execFile);

export const HOME_DIR = process.env.HOPPS_HOME || join(homedir(), '.hopps');
export const CONFIG_PATH = join(HOME_DIR, 'config.json');
export const DB_PATH = join(HOME_DIR, 'hopps.db');
export const ROCKET_CONFIG = process.env.ROCKET_CONFIG_DIR
  ? join(process.env.ROCKET_CONFIG_DIR, 'config.json')
  : join(homedir(), '.rocket', 'config.json');

export const DEFAULT_WORKTREES = process.platform === 'darwin'
  ? join(homedir(), 'Library', 'Caches', 'Hopps', 'worktrees')
  : join(HOME_DIR, 'worktrees');
// The old default sat in world-writable /private/tmp, and saved configs still carry it.
const OLD_WORKTREES = '/private/tmp/hopps-worktrees';

export const DEFAULTS = {
  port: 8787,           // or HOPPS_PORT
  host: '127.0.0.1',    // or HOPPS_HOST (0.0.0.0 inside Docker)
  // Behind a reverse proxy (e.g. Nginx Proxy Manager): the URL people open. Its host is allowed
  // and loopback stops skipping the password (see trustLoopback). Or HOPPS_PUBLIC_URL.
  publicUrl: null,
  trustProxy: false, // "there is a proxy"; trusts no header by itself (see trustedProxies)
  // Addresses or CIDRs your reverse proxy connects FROM, as Hopps sees them. Only their
  // X-Forwarded-For / X-Forwarded-Host are read. Or HOPPS_TRUSTED_PROXIES=a,b.
  trustedProxies: [],
  // Whether a request from this machine skips the password. null = only when no proxy is configured
  // (publicUrl, trustProxy, trustedProxies all unset). Or HOPPS_TRUST_LOOPBACK=1 / 0.
  trustLoopback: null,
  // Behind a trusted proxy on your tailnet: visitors it reports as a Tailscale address
  // (100.64.0.0/10, the whole tailnet) skip the password. Or HOPPS_TAILNET_SKIPS_PASSWORD=1.
  tailnetSkipsPassword: false,
  // Hostnames the dashboard answers to besides localhost and publicUrl, matched exactly (e.g. the
  // MagicDNS name `tailscale serve` fronts it with). DNS-rebinding guard. Or HOPPS_ALLOWED_HOSTS=a,b.
  allowedHosts: [],
  // Whether a Tailscale-User-Login header identifies a visitor. Only for `tailscale serve`
  // (`hopps install` turns it on); it is read only from this machine or a trusted proxy.
  // Or HOPPS_TRUST_TAILSCALE_HEADERS=1 / 0.
  trustTailscaleHeaders: false,
  // Tailscale logins let in without the password. Or HOPPS_ALLOWED_LOGINS=a,b. Empty = nobody,
  // unless allowAnyTailnetLogin says every identity on the tailnet (including shared users) may.
  // Or HOPPS_ALLOW_ANY_TAILNET_LOGIN=1.
  allowedLogins: [],
  allowAnyTailnetLogin: false,
  countries: ['us', 'gb', 'ca', 'au', 'de', 'fr', 'es', 'it', 'jp', 'kr', 'cn', 'br'],
  asc: { vendorNumber: null, backfillDays: 365 }, // Apple keeps daily sales reports for 365 days
  play: { bucket: null },          // pubsite_prod_rev_XXXXXXXX (Play Console → Download reports → Cloud Storage URI)
  ms: { tenantId: null, clientId: null },
  // domain: your website's apex (e.g. "example.com"). It links each app to its page and icon, and lets
  // app subdomains count. Unset: app pages are matched by path on any host in the zone, and the
  // dashboard shows no site links. Or HOPPS_SITE_DOMAIN.
  cloudflare: { zoneId: null, domain: null, appsPathPrefix: '/apps/' },
  // supportDomains: your own mail domains, for per-app aliases (<app>@domain) and direct mail.
  // authservIds: the mail servers whose Authentication-Results you trust (iCloud has a default). Mail
  // that must prove its sender (App Review, App Store Connect, GitHub) is ignored without a DMARC pass.
  imap: { host: 'imap.mail.me.com', port: 993, user: null, mailbox: 'INBOX', sinceDays: 60, supportDomains: [], authservIds: [] },
  // Public profile handles — read like a logged-out browser, no API keys.
  social: { youtube: null, instagram: null, x: null, productHunt: null },
  // Non-app repos Claude can work in from the dashboard (website, libraries…): { "example.com": "~/path" }
  projects: {},
  // Optional folders of .swift files with `name: "…"` entries (an in-app list of your apps, say): a
  // longer name that starts with an app's name becomes its alias in support mail. Relative paths are
  // under Rocket's appsRoot.
  aliasSources: [],
  // QA (Soren). paused: queue no automatic runs. foreignTargets: coverage targets that are
  // dependencies, not an app's own code (Swift packages linked into its tests). vendoredDirs: folder
  // names the code census leaves out, besides the usual build and third-party ones.
  qa: { paused: false, foreignTargets: [], vendoredDirs: [] },
  reports: { dir: null, monthly: true, quarterly: true }, // dir null = ~/Documents/Hopps Reports
  // Yearly reports Hopps runs from an app's repo (see lib/report.mjs runCustomReport), e.g.
  // [{ name, app, script, args, env, yearly: "10-10", file: "… {year}.md", due: { from: "10-01", days: 60 } }]
  customReports: [],
  // Other Hopps installs to mesh with (lib/mesh.mjs). Lowest priority number = preferred leader.
  // peers: [{ name: "nas", url: "https://nas.<tailnet>.ts.net:8443" }]
  // The mesh token is only sent over https (or to loopback). allowInsecure (HOPPS_MESH_ALLOW_INSECURE=1),
  // or insecure: true on one peer, allows plain http on a network you trust.
  mesh: { node: null, priority: 1, peers: [], leaderTimeoutMinutes: 4, allowInsecure: false },
  // App Review rejections: with autoFix on, a rejection's fix job is drafted for you and waits for your
  // Start tap (it never runs on its own); off, the suggested fix sits on the rejection's insight card.
  // Resubmitting is always your tap.
  review: { autoFix: false },
  // Your name as prompts and drafted replies sign it ("— <name>"). null = "the developer", unsigned.
  owner: { name: null },
  backups: { dir: null, keep: 30 },                       // dir null = ~/.hopps/backups
  jobs: {
    // Where code from a fix job runs. "none": nowhere, the agent only edits files and you build after
    // reading the diff. "host": it may build and test on this machine as you. NOT contained; use it
    // only if you accept that a crafted email or crash report could run code. docs/FIX-JOB-SANDBOX.md
    execution: 'none',
    // Off by default; has no effect while execution is "none" (an untested fix is never low risk). On: a low-risk fix commits+pushes on its own, ONLY when you typed the request
    // yourself on this node. Fixes from tickets, crashes, reviews, suggestions, cards or another node
    // never do, whatever this says.
    autoShipLowRisk: false,
    lowRiskMaxLines: 80,
    timeoutMinutes: 45,
    worktreeRoot: DEFAULT_WORKTREES, // must be yours alone (checked before every use)
    model: null,                  // claude --model override; null = CLI default
    // Extra environment variable names fix jobs may see (builds that need them). Never put secrets here.
    envPassthrough: [],
    // Daily caps on automatic (no-tool) AI passes: anyone who can email you or crash your app queues them.
    triagePerDay: 30,
    triagePerSenderPerDay: 5,
    crashTriagePerDay: 30,
    // Crashes from Play / App Store Connect: a cheap no-tools triage classifies each new one. With
    // autoFixCrashes on, a simple, confident one with its top frame in the app's own code gets a fix job
    // DRAFTED (at most autoFixCrashesPerDay). It waits for your Start tap: crash text comes from strangers.
    autoFixCrashes: false,
    autoFixCrashesPerDay: 3,
    autoFixCrashesMinConfidence: 0.75,
    crashTriageModel: 'haiku',
    // `hopps crashes` for a scheduled session that fixes crashes with nobody there. It lists facts rebuilt from each
    // report (numbers, fixed words, places in your own code), never the report's text. lib/crash-facts.mjs
    unattendedCrashFixes: false,
  },
  // The Security page (lib/posture.mjs). audit: your private audit file, { repo: "owner/private-repo", path, ref? }
  // read through gh, or { file: "~/…/audit.json" }. Unset: only what GitHub's own scanners say. It lists weaknesses
  // that aren't fixed yet, so never keep it in a public repo.
  security: { audit: null },
  // The sales loop (lib/growth.mjs). Off, it measures and ranks but starts nothing. hold: a reason that
  // keeps every new test waiting (a wave of releases, say); tests already running are still read.
  growth: { enabled: false, hold: null },
  // crashes.inAppPrefixes: { "MyApp": ["org.example.shared."] } — extra Java/Kotlin packages that count as the app's own code.
  crashes: { inAppPrefixes: {} },
  // Ad-hoc installs on your own devices (lib/adhoc.mjs) for apps that skip the App Store/TestFlight:
  // { teamId: "ABCDE12345", apps: [{ name, project: "~/…/App.xcodeproj", scheme, configuration? }] }
  adhoc: { teamId: null, apps: [] },
  // ntfy (lib/notify.mjs): alerts to the ntfy iPhone app — the channel that works under Lockdown
  // Mode, where Web Push never shows. url = the ntfy server (tailnet only), topic to publish to,
  // clickBase = the dashboard a tapped alert opens (default: this node's ts.net name or publicUrl).
  // Or HOPPS_NTFY_URL / HOPPS_NTFY_TOPIC / HOPPS_NTFY_CLICK_BASE. Tokens are secrets (ntfy-*).
  ntfy: { url: null, topic: 'hopps', clickBase: null },
  // Per-app extras keyed by the Rocket app name:
  // { "MyApp": { play: { packageName }, ms: { appId }, keywords: ["photo organizer"],
  //              sitePath: "/apps/myapp/", genreId: 6005, mac: true } }
  apps: {},
};

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object')
      ? deepMerge(base[k], v) : v;
  }
  return out;
}

export async function loadConfig() {
  let user = {};
  if (existsSync(CONFIG_PATH)) user = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
  const cfg = deepMerge(DEFAULTS, user);
  if (cfg.jobs.worktreeRoot === OLD_WORKTREES) cfg.jobs.worktreeRoot = DEFAULT_WORKTREES;
  // Environment overrides (handy in Docker).
  if (process.env.HOPPS_PORT) cfg.port = Number(process.env.HOPPS_PORT);
  if (process.env.HOPPS_HOST) cfg.host = process.env.HOPPS_HOST;
  if (process.env.HOPPS_PUBLIC_URL) cfg.publicUrl = process.env.HOPPS_PUBLIC_URL;
  if (process.env.HOPPS_SITE_DOMAIN) cfg.cloudflare = { ...cfg.cloudflare, domain: process.env.HOPPS_SITE_DOMAIN };
  if (process.env.HOPPS_TRUST_PROXY) cfg.trustProxy = process.env.HOPPS_TRUST_PROXY === '1';
  if (process.env.HOPPS_TAILNET_SKIPS_PASSWORD) cfg.tailnetSkipsPassword = process.env.HOPPS_TAILNET_SKIPS_PASSWORD === '1';
  if (process.env.HOPPS_TRUST_TAILSCALE_HEADERS) cfg.trustTailscaleHeaders = process.env.HOPPS_TRUST_TAILSCALE_HEADERS === '1';
  if (process.env.HOPPS_TRUST_LOOPBACK) cfg.trustLoopback = process.env.HOPPS_TRUST_LOOPBACK === '1';
  if (process.env.HOPPS_ALLOW_ANY_TAILNET_LOGIN) cfg.allowAnyTailnetLogin = process.env.HOPPS_ALLOW_ANY_TAILNET_LOGIN === '1';
  const csv = (v) => v.split(',').map((x) => x.trim()).filter(Boolean);
  if (process.env.HOPPS_TRUSTED_PROXIES) cfg.trustedProxies = csv(process.env.HOPPS_TRUSTED_PROXIES);
  if (process.env.HOPPS_ALLOWED_LOGINS) cfg.allowedLogins = csv(process.env.HOPPS_ALLOWED_LOGINS);
  if (process.env.HOPPS_ALLOWED_HOSTS) cfg.allowedHosts = csv(process.env.HOPPS_ALLOWED_HOSTS);
  cfg.mesh = { ...cfg.mesh }; // the overrides below must not write into DEFAULTS
  if (process.env.HOPPS_MESH_ALLOW_INSECURE) cfg.mesh.allowInsecure = process.env.HOPPS_MESH_ALLOW_INSECURE === '1';
  if (process.env.HOPPS_NODE) cfg.mesh.node = process.env.HOPPS_NODE;
  if (process.env.HOPPS_PRIORITY) cfg.mesh.priority = Number(process.env.HOPPS_PRIORITY);
  if (process.env.HOPPS_NTFY_URL) cfg.ntfy.url = process.env.HOPPS_NTFY_URL;
  if (process.env.HOPPS_NTFY_TOPIC) cfg.ntfy.topic = process.env.HOPPS_NTFY_TOPIC;
  if (process.env.HOPPS_NTFY_CLICK_BASE) cfg.ntfy.clickBase = process.env.HOPPS_NTFY_CLICK_BASE;
  if (process.env.HOPPS_PEERS) cfg.mesh.peers = process.env.HOPPS_PEERS.split(',').map((p) => { const [name, ...u] = p.split('='); return { name: name.trim(), url: u.join('=').trim() }; }).filter((p) => p.name && p.url);
  return cfg;
}

// cloudflare.domain as a bare lowercase hostname, or null. It goes into links and the dashboard's
// Content-Security-Policy, so anything that isn't a hostname counts as unset.
export function siteDomain(cfg) {
  const d = String(cfg?.cloudflare?.domain || '').trim().toLowerCase();
  return /^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(d) ? d : null;
}

export async function saveConfig(cfg) {
  await mkdir(HOME_DIR, { recursive: true, mode: 0o700 });
  // Only persist what differs from nothing — the whole object is fine and readable.
  await writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  await chmod(CONFIG_PATH, 0o600);
}

export async function loadRocket() {
  if (!existsSync(ROCKET_CONFIG)) return { apps: [] };
  return JSON.parse(await readFile(ROCKET_CONFIG, 'utf8'));
}

export function rocketKeyPath(rc) {
  if (!rc.ascKeyPath) return null;
  const p = rc.ascKeyPath.replace(/^~/, homedir());
  return isAbsolute(p) ? p : join(homedir(), p);
}

// The merged app list Hopps works from: Rocket's registry + Hopps' per-app extras.
export async function apps(cfg) {
  const rc = await loadRocket();
  const list = (rc.apps || []).map((a) => ({ ...a, ...(cfg.apps?.[a.name] || {}) }));
  // Projects Rocket doesn't ship (web apps, libraries) can be added in Hopps' own
  // config with at least a `dir`.
  for (const [name, extra] of Object.entries(cfg.apps || {})) {
    if (!list.some((a) => a.name === name) && extra.dir) list.push({ name, ...extra });
  }
  // Archived (not maintained) apps: still measured, never treated as failing or needing work.
  let archived = new Set();
  try { archived = (await import('./db.mjs')).archivedApps(); } catch { /* no database in this context */ }
  for (const a of list) a.archived = Boolean(a.archived || archived.has(a.name));
  return list;
}

// Worktrees hold code that gets built and pushed: the folder must be a real directory that only this
// user can write, so nobody else on the machine can plant files or links in it.
export async function ensurePrivateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} is not a real directory — remove it or change jobs.worktreeRoot`);
  if (process.getuid && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user — remove it or change jobs.worktreeRoot`);
  if (st.mode & 0o077) await chmod(dir, 0o700);
  return dir;
}

// A helper link inside the worktree folder (releases need _shared and Libraries next to the app). An
// existing entry must already be exactly that link.
export async function ensureLink(target, path) {
  const st = await lstat(path).catch(() => null);
  if (!st) return symlink(target, path);
  if (!st.isSymbolicLink() || (await readlink(path)) !== target) throw new Error(`${path} exists and isn't Hopps' link to ${target} — remove it`);
}

// ---- Keychain ---------------------------------------------------------------

const SERVICE = 'hopps';
export const SECRETS = {
  'claude-token': 'Claude Code long-lived token from `claude setup-token` (lets background jobs run headless)',
  'play-service-account': 'Google Play service-account JSON (inline JSON or a file path)',
  'ms-client-secret': 'Microsoft Partner Center Entra app client secret',
  'cloudflare-token': 'Cloudflare API token (Zone → Analytics: Read)',
  'imap-password': 'iCloud app-specific password for IMAP',
  'mesh-token': 'Shared token Hopps installs use to talk to each other (hopps mesh token)',
  'ntfy-token': 'ntfy access token Hopps publishes alerts with (write-only on the topic)',
  'ntfy-phone-password': 'ntfy password of the read-only phone user (shown in Settings › Notifications)',
  'ntfy-phone-token': 'ntfy access token of the read-only phone user (other ntfy clients, curl)',
};

const cache = new Map();
// Off macOS (a NAS/Docker node) there's no Keychain: secrets come from HOPPS_<NAME> env vars,
// or a 0600 JSON file (HOPPS_SECRETS_FILE, default ~/.hopps/secrets.json).
const SECRETS_FILE = process.env.HOPPS_SECRETS_FILE || join(HOME_DIR, 'secrets.json');
const hasKeychain = process.platform === 'darwin';
async function fileSecrets() {
  try { return JSON.parse(await readFile(SECRETS_FILE, 'utf8')); } catch { return {}; }
}

export async function getSecret(account) {
  if (process.env[`HOPPS_${account.toUpperCase().replace(/-/g, '_')}`]) {
    return process.env[`HOPPS_${account.toUpperCase().replace(/-/g, '_')}`];
  }
  if (cache.has(account)) return cache.get(account);
  if (!hasKeychain) {
    const v = (await fileSecrets())[account] ?? null;
    if (v) cache.set(account, v);
    return v;
  }
  try {
    // Bounded: a keychain that's locked or showing an access prompt must never hang a caller.
    const { stdout } = await run('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'], { timeout: 20_000 });
    const v = stdout.replace(/\n$/, '');
    cache.set(account, v);
    return v;
  } catch {
    return null;
  }
}

// True only when the secret is KNOWN not to exist. getSecret() returns null both for that and for a
// read that failed (locked or slow keychain, a damaged file), so check this before writing a
// replacement: a failed read must never overwrite a saved secret. `io` is swapped out by tests.
export async function secretAbsent(account, io = {}) {
  if (io.keychain ?? hasKeychain) {
    const exec = io.exec || ((args) => run('security', args, { timeout: 20_000 }));
    // Without -w this only looks the item up. Exit 44 is "no such item".
    return exec(['find-generic-password', '-s', SERVICE, '-a', account]).then(() => false, (e) => e.code === 44);
  }
  try { return !JSON.parse(await readFile(io.file || SECRETS_FILE, 'utf8'))[account]; } catch (e) { return e.code === 'ENOENT'; }
}

export async function setSecret(account, value) {
  if (!hasKeychain) {
    const all = await fileSecrets();
    all[account] = value;
    await mkdir(HOME_DIR, { recursive: true, mode: 0o700 });
    await writeFile(SECRETS_FILE, JSON.stringify(all, null, 2), { mode: 0o600 });
    await chmod(SECRETS_FILE, 0o600);
    cache.set(account, value);
    return;
  }
  await writeKeychain(account, value);
  cache.set(account, value);
}

// One `security -i` command, or null when the value can't be written as a single line it will
// read back (a newline, or longer than its line buffer).
export function keychainLine(account, value) {
  const q = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  if (/[\r\n\0]/.test(`${account}${value}`)) return null;
  const line = `add-generic-password -U -s ${q(SERVICE)} -a ${q(account)} -w ${q(value)}\n`;
  return Buffer.byteLength(line) < 4000 ? line : null;
}

const pipeToSecurity = (input) => new Promise((resolve, reject) => {
  const child = spawn('security', ['-i'], { stdio: ['pipe', 'ignore', 'ignore'], timeout: 20_000 });
  child.on('error', reject);
  child.on('close', resolve);
  child.stdin.on('error', () => {});
  child.stdin.end(input);
});

// -U updates in place. The value goes to `security` on stdin so `ps` can't show it, and is read
// back to be sure it arrived whole. Only when that can't work (too long, several lines, or a
// mismatch) is it passed as an argument. `io` is swapped out by tests.
export async function writeKeychain(account, value, io = {}) {
  const pipe = io.pipe || pipeToSecurity;
  const exec = io.exec || ((args) => run('security', args, { timeout: 20_000 }));
  const line = keychainLine(account, value);
  if (line) {
    await pipe(line);
    const back = await exec(['find-generic-password', '-s', SERVICE, '-a', account, '-w']).then((r) => r.stdout.replace(/\n$/, ''), () => null);
    if (back === value) return 'stdin';
  }
  await exec(['add-generic-password', '-U', '-s', SERVICE, '-a', account, '-w', value]);
  return 'argv';
}

export async function hasSecret(account) {
  return Boolean(await getSecret(account));
}

export function mask(s) {
  if (!s) return '(unset)';
  return s.length <= 8 ? '••••' : `${s.slice(0, 3)}…${s.slice(-2)}`;
}
