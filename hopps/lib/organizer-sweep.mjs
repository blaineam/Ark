// Refresh Xcode Organizer's App Store crash cache without a human clicking through it.
//
// Apple's API has no endpoint for App Store crashes; Organizer fetches them through a private one and
// leaves them in ~/Library/Developer/Xcode/Products/<bundleId>[ (macOS|…)]/Crashes/ (lib/organizer.mjs
// parses that). The cache only moves when Organizer *shows* an app + platform, so a sweep makes Xcode show
// each one. It does not need UI scripting: Xcode registers an `xcode://` URL scheme and
//   open -g "xcode://organizer/crashes/view?rootBundleId=<bundleId>&platformId=<iOS|macOS|tvOS|visionOS|watchOS>"
// opens the Organizer on that app's Crashes report (creating the window when it is closed) and re-lists it;
// `-g` keeps Xcode in the background so the owner is never interrupted. Completion is detected per target by
// the Crashes/ListablePoints.json mtime changing (created when the folder had none). Observed on Xcode 27.1:
// a re-list lands within ~2 s; re-opening the view Organizer already shows (or showed within the last few
// minutes) does not re-list — Xcode keeps an in-memory copy — so targets listed less than `minAgeSeconds` ago
// are skipped as fresh; a bundle Organizer does not know (not on App Store Connect) is ignored silently (no
// folder, no NavigationHistory.json entry — that file lists every navigation Organizer accepted, so a target
// whose URL never lands there is reported as 'not in Organizer' after a few seconds instead of a long wait).
//
// Nothing here needs Accessibility or Automation. When Accessibility *is* granted to the process, System
// Events is used for two extras: refusing to run while Xcode shows a modal sheet/alert, and nothing else —
// the frontmost app is read and restored through `lsappinfo` / `open -b`, which need no permission.
// Xcode is never killed and never quit unless this sweep launched it (crashes.sweep.quitXcodeIfLaunched).
import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ORGANIZER_DIR, organizerFolder } from './organizer.mjs';
import { all } from './db.mjs';

const run = promisify(execFile);

export const XCODE_BUNDLE_ID = 'com.apple.dt.Xcode';
const PLATFORM_ID = { ios: 'iOS', macos: 'macOS', tvos: 'tvOS', visionos: 'visionOS', watchos: 'watchOS' };
const FOLDER_SUFFIX = { ios: '', macos: ' (macOS)', tvos: ' (tvOS)', visionos: ' (visionOS)', watchos: ' (watchOS)' };
const ALIAS = { iphoneos: 'ios', osx: 'macos', macosx: 'macos', appletvos: 'tvos', xros: 'visionos', xr: 'visionos', watch: 'watchos' };

export const normalizePlatform = (p) => { const s = String(p || 'ios').trim().toLowerCase(); return ALIAS[s] || s; };
export const platformLabel = (p) => PLATFORM_ID[normalizePlatform(p)] || p;
const sweepCfg = (cfg) => cfg?.crashes?.sweep || {};
export const organizerDir = (cfg) => (cfg?.crashes?.organizerDir || ORGANIZER_DIR).replace(/^~(?=\/)/, process.env.HOME || '');

// The URL that makes Organizer show (and re-list) one app + platform's Crashes report.
export function organizerUrl({ bundleId, platform }) {
  return `xcode://organizer/crashes/view?rootBundleId=${encodeURIComponent(bundleId)}&platformId=${platformLabel(platform)}`;
}
// Where Organizer writes that target's listing.
export function listablePath(root, { bundleId, platform }) {
  const p = normalizePlatform(platform);
  return join(root, `${bundleId}${FOLDER_SUFFIX[p] ?? ` (${platformLabel(p)})`}`, 'Crashes', 'ListablePoints.json');
}

const ls = (p) => { try { return readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };

// Every app + platform Organizer has ever shown on this Mac, from its cache folders:
// lowercased bundle id → [{ bundleId (folder spelling), platform }].
export function cachedTargets(root, { list = ls } = {}) {
  const m = new Map();
  for (const name of list(root)) {
    const f = organizerFolder(name);
    if (!f) continue;
    const k = f.bundleId.toLowerCase();
    if (!m.has(k)) m.set(k, []);
    if (!m.get(k).some((t) => t.platform === f.platform)) m.get(k).push({ bundleId: f.bundleId, platform: f.platform });
  }
  return m;
}

const key = (t) => `${String(t.bundleId).toLowerCase()}:${normalizePlatform(t.platform)}`;

// Apps with an App Store listing (the appstore-public collector's snapshot carries the store's trackId):
// only those can be in Organizer. Empty when there is no database in this context.
export function listedApps() {
  const out = new Set();
  try {
    for (const r of all(`SELECT app, json FROM snapshots WHERE source = 'appstore' AND key = 'listing'`)) {
      try { if (JSON.parse(r.json)?.trackId) out.add(r.app); } catch { /* not a listing */ }
    }
  } catch { /* no database open */ }
  return out;
}

// What a full sweep covers: every live app that is on the App Store (per `listed`, a Set of app names) or
// already has an Organizer cache folder × every platform the cache knows for it (iOS when it knows none),
// plus crashes.sweep.extraTargets, minus crashes.sweep.skip. `list` and `listed` are injectable.
export function targetsFor(apps, cfg = {}, { list = ls, listed = listedApps } = {}) {
  const cached = cachedTargets(organizerDir(cfg), { list });
  const onStore = typeof listed === 'function' ? listed() : listed || new Set();
  const out = new Map();
  const add = (bundleId, platform, name) => {
    const t = { bundleId, platform: normalizePlatform(platform), label: `${name || bundleId} (${platformLabel(platform)})` };
    if (!out.has(key(t))) out.set(key(t), t);
  };
  const nameOf = new Map();
  for (const a of apps || []) {
    if (!a?.bundleId || a.archived || a.name === 'Archived') continue;
    nameOf.set(a.bundleId.toLowerCase(), a.name);
    const known = cached.get(a.bundleId.toLowerCase());
    if (known?.length) for (const t of known) add(t.bundleId, t.platform, a.name);
    else if (onStore.has(a.name)) add(a.bundleId, 'ios', a.name);
  }
  for (const t of sweepCfg(cfg).extraTargets || []) if (t?.bundleId) add(t.bundleId, t.platform, t.label || nameOf.get(t.bundleId.toLowerCase()));
  for (const s of sweepCfg(cfg).skip || []) if (s?.bundleId) out.delete(key(s));
  return [...out.values()].sort((a, b) => a.label.localeCompare(b.label) || a.platform.localeCompare(b.platform));
}

// `--only=com.x.app:ios,com.x.app:macos` (platform defaults to iOS) → [{ bundleId, platform }].
export function parseOnly(s) {
  if (Array.isArray(s)) return s.filter((t) => t?.bundleId).map((t) => ({ bundleId: t.bundleId, platform: normalizePlatform(t.platform) }));
  return String(s || '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const i = x.lastIndexOf(':');
    return i > 0 ? { bundleId: x.slice(0, i), platform: normalizePlatform(x.slice(i + 1)) } : { bundleId: x, platform: 'ios' };
  });
}

// `only` pairs → targets, labelled from the full list when they're in it (else from the app name / bundle id).
export function resolveOnly(only, apps, cfg = {}, opts = {}) {
  // `only` names its targets explicitly, so the store-listing filter is not applied to them.
  const full = new Map(targetsFor(apps, cfg, opts).map((t) => [key(t), t]));
  const nameOf = new Map((apps || []).filter((a) => a?.bundleId).map((a) => [a.bundleId.toLowerCase(), a.name]));
  const out = new Map();
  for (const t of parseOnly(only)) {
    const k = key(t);
    const r = full.get(k) || { bundleId: t.bundleId, platform: t.platform, label: `${nameOf.get(t.bundleId.toLowerCase()) || t.bundleId} (${platformLabel(t.platform)})` };
    out.set(k, r);
  }
  return [...out.values()];
}

// ---- probes (each replaceable through sweep({ probes })) --------------------------------------------------

const sh = (cmd, args, opts = {}) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: [opts.input == null ? 'ignore' : 'pipe', 'pipe', 'ignore'], timeout: 15_000, ...opts }); } catch { return null; } };

// Seconds since the last keyboard/mouse/trackpad event (IOHIDSystem's HIDIdleTime, ns); -1 when unreadable.
export function userActiveSeconds() {
  const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(sh('ioreg', ['-c', 'IOHIDSystem', '-d', '4', '-r']) || '');
  return m ? Number(m[1]) / 1e9 : -1;
}

// { console, locked } from the IORegistry root: IOConsoleUsers lists the GUI session (kCGSSessionOnConsoleKey)
// and carries CGSSessionScreenIsLocked while the lock screen is up; IOConsoleLocked mirrors it at the root.
export function screenState() {
  const xml = sh('ioreg', ['-n', 'Root', '-d', '1', '-a']);
  const json = xml && sh('plutil', ['-convert', 'json', '-o', '-', '-'], { input: xml });
  let root = null;
  try { root = JSON.parse(json); } catch { return { console: true, locked: false, unknown: true }; }
  const users = Array.isArray(root?.IOConsoleUsers) ? root.IOConsoleUsers : [];
  const gui = users.find((u) => u?.kCGSSessionOnConsoleKey === true && u?.kCGSessionLoginDoneKey !== false);
  const locked = root?.IOConsoleLocked === true || users.some((u) => u?.CGSSessionScreenIsLocked === true);
  return { console: Boolean(gui), locked };
}

// Can this process UI-script through System Events? (Accessibility + Automation for the *calling* binary.)
export function accessibilityGranted() {
  try {
    execFileSync('osascript', ['-e', 'tell application "System Events" to get name of first process whose frontmost is true'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
    return true;
  } catch { return false; }
}

// Why Accessibility/Automation would be refused for the process running this code: the binary TCC attributes.
export function accessibilitySubject() {
  return process.execPath;
}

const XCODE_PATH = (cfg) => sweepCfg(cfg).xcodePath || '/Applications/Xcode.app';
const lsinfo = (what, asn) => sh('lsappinfo', ['info', '-only', what, ...asn]) || '';
const frontApp = () => {
  const asn = (sh('lsappinfo', ['front']) || '').trim();
  if (!asn.startsWith('ASN:')) return null;
  const out = lsinfo('bundleid,name', [asn]);
  const name = /^"([^"]*)"/.exec(out)?.[1] || null;
  const bundleId = /bundleID="([^"]*)"/.exec(out)?.[1] || null;
  return name || bundleId ? { name, bundleId } : null;
};
const xcodePid = (cfg) => { const p = sh('pgrep', ['-f', `^${XCODE_PATH(cfg)}/Contents/MacOS/Xcode$`]); const n = Number((p || '').trim().split('\n')[0]); return Number.isFinite(n) && n > 0 ? n : null; };
// A modal sheet or alert in Xcode (only answerable with Accessibility); null = none seen / can't tell.
const modal = () => {
  const script = `tell application "System Events" to tell process "Xcode"
  set n to 0
  repeat with w in windows
    set n to n + (count of sheets of w)
  end repeat
  if n > 0 then return "sheet on " & (name of window 1)
  set d to windows whose subrole is "AXDialog" or subrole is "AXSystemDialog"
  if (count of d) > 0 then return "dialog: " & (name of item 1 of d)
  return ""
end tell`;
  const out = sh('osascript', ['-e', script]);
  return out == null ? null : out.trim() || null;
};
const mtime = (p) => { try { return statSync(p).mtimeMs; } catch { return null; } };
// Organizer's navigation stack: { urls, currentIndex }. The URL it is showing is urls[currentIndex].
const history = (root) => { try { const h = JSON.parse(readFileSync(join(root, 'NavigationHistory.json'), 'utf8')); return { urls: Array.isArray(h.urls) ? h.urls : [], index: Number(h.currentIndex) }; } catch { return { urls: [], index: -1 }; } };
export const NOT_IN_ORGANIZER = 'not in Organizer';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const swallow = (p) => p.then(() => true, () => false);

export const defaultProbes = {
  idleSeconds: userActiveSeconds, screen: screenState, accessibility: accessibilityGranted, modal, frontApp, xcodePid, mtime, history, sleep, now: () => Date.now(),
  launchXcode: (cfg) => swallow(run('open', ['-g', '-a', XCODE_PATH(cfg)])),
  openUrl: (url) => swallow(run('open', ['-g', url])),
  quitXcode: () => swallow(run('osascript', ['-e', `tell application id "${XCODE_BUNDLE_ID}" to quit`], { timeout: 30_000 })),
  activate: (bundleId) => swallow(run('open', ['-b', bundleId])),
};

const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
const ago = (ms, now) => (ms == null ? 'never' : `${Math.round((now - ms) / 60_000)}m ago`);

// One sweep. Returns { ran, reason?, accessibility, xcode: { wasRunning, launched, quit }, targets, refreshed, durationMs }.
// `probes` (any subset of defaultProbes), `list` (cache-folder lister) and `listed` (App Store app names) exist for tests.
export async function sweep({ cfg = {}, apps = [], log = () => {}, only = null, force = false, timeoutMs = 90_000, probes = defaultProbes, list = undefined, listed = undefined } = {}) {
  const P = { ...defaultProbes, ...probes };
  const t0 = P.now();
  const sc = sweepCfg(cfg);
  const done = (r) => ({ accessibility: null, targets: [], refreshed: 0, ...r, durationMs: P.now() - t0 });
  const targets = only ? resolveOnly(only, apps, cfg, { list, listed }) : targetsFor(apps, cfg, { list, listed });
  if (!targets.length) return done({ ran: false, reason: 'no targets' });

  const idleSeconds = sc.idleSeconds ?? 300;
  const idle = P.idleSeconds();
  if (!force && idle >= 0 && idle < idleSeconds) return done({ ran: false, reason: `user active (idle ${Math.round(idle)}s < ${idleSeconds}s)` });
  const screen = P.screen();
  if (!screen.console) return done({ ran: false, reason: 'no GUI session' });
  if (screen.locked) return done({ ran: false, reason: 'screen locked' });

  const accessibility = P.accessibility();
  if (!accessibility) log(`no Accessibility for ${accessibilitySubject()} — modal-sheet check skipped (URL sweep needs none)`);
  const wasRunning = Boolean(P.xcodePid(cfg));
  const busy = () => { const m = accessibility ? P.modal() : null; return m ? `Xcode busy: ${m}` : null; };
  if (wasRunning) { const b = busy(); if (b) return done({ ran: false, reason: b, accessibility }); }
  const front = P.frontApp();
  const xcode = { wasRunning, launched: false, quit: false };

  if (!wasRunning) {
    log(`Xcode not running — launching ${XCODE_PATH(cfg)} in the background`);
    if (!(await P.launchXcode(cfg))) return done({ ran: false, reason: 'Xcode launch failed', accessibility });
    xcode.launched = true;
    const until = P.now() + 60_000;
    while (!P.xcodePid(cfg) && P.now() < until) await P.sleep(1000);
    if (!P.xcodePid(cfg)) return done({ ran: false, reason: 'Xcode did not start within 60s', accessibility, xcode });
    await P.sleep((sc.launchSettleSeconds ?? 20) * 1000);
    const b = busy();
    if (b) { log(`${b} — leaving the Xcode this sweep launched for the owner to deal with`); return done({ ran: false, reason: b, accessibility, xcode }); }
  }

  const root = organizerDir(cfg);
  const minAge = (sc.minAgeSeconds ?? 600) * 1000;
  const pollMs = sc.pollMs ?? 1000;
  const acceptMs = (sc.acceptSeconds ?? 10) * 1000;
  const showing = () => { const h = P.history(root); return h.urls[h.index] || null; };

  // Make Organizer show one target and wait for its listing to be rewritten. `retry` marks the second pass.
  const refresh = async (t, row, retry) => {
    const path = listablePath(root, t);
    const url = organizerUrl(t);
    const before = P.mtime(path);
    const h0 = P.history(root);
    if (!(await P.openUrl(url))) { row.error = 'open(1) failed'; return; }
    const deadline = P.now() + timeoutMs;
    let after = before, accepted = h0.urls[h0.index] === url, acceptBy = P.now() + acceptMs;
    while (P.now() < deadline) {
      await P.sleep(pollMs);
      after = P.mtime(path);
      if (after != null && after !== before) break;
      if (!accepted) {
        const h = P.history(root);
        accepted = h.urls[h.index] === url && (h.index !== h0.index || h.urls.length !== h0.urls.length);
        if (!accepted && P.now() >= acceptBy) { row.error = NOT_IN_ORGANIZER; row.after = iso(after); return; }
      }
    }
    row.after = iso(after);
    row.refreshed = after != null && after !== before;
    if (!row.refreshed) row.error = `${retry ? 'still ' : ''}no re-list within ${Math.round(timeoutMs / 1000)}s (Organizer accepted the view; Xcode re-lists one only ~10 min after it last showed it)`;
    else delete row.error;
  };

  const results = [];
  for (const t of targets) {
    const before = P.mtime(listablePath(root, t));
    const row = { bundleId: t.bundleId, platform: t.platform, label: t.label, before: iso(before), after: iso(before), refreshed: false };
    results.push(row);
    if (!only && before != null && P.now() - before < minAge) { row.skipped = `fresh (listed ${ago(before, P.now())})`; continue; }
    await refresh(t, row, false);
    log(`${t.label}: ${row.refreshed ? `refreshed (was ${ago(before, P.now())})` : row.error}`);
  }
  // Targets Organizer accepted but did not re-list get one more go now that it has shown other views since.
  const again = results.filter((r) => !r.refreshed && !r.skipped && r.error !== NOT_IN_ORGANIZER && r.error !== 'open(1) failed');
  for (const row of again) {
    const t = targets.find((x) => key(x) === key(row));
    if (showing() === organizerUrl(t) && targets.length > 1) await P.openUrl(organizerUrl(targets.find((x) => key(x) !== key(row))));
    await refresh(t, row, true);
    log(`${t.label} (retry): ${row.refreshed ? 'refreshed' : row.error}`);
  }

  if (xcode.launched && sc.quitXcodeIfLaunched !== false) {
    xcode.quit = await P.quitXcode();
    log(xcode.quit ? 'quit the Xcode this sweep launched' : 'could not quit Xcode (Automation for Xcode not granted?) — leaving it running');
  }
  // `open -g` never fronts Xcode, but if it ended up in front anyway and the owner hasn't touched the Mac
  // since we started, put back whatever was in front.
  const now = P.frontApp();
  if (front?.bundleId && front.bundleId !== XCODE_BUNDLE_ID && now?.bundleId === XCODE_BUNDLE_ID && P.idleSeconds() * 1000 >= P.now() - t0) await P.activate(front.bundleId);

  const refreshed = results.filter((r) => r.refreshed).length;
  log(`${refreshed}/${results.length} target${results.length === 1 ? '' : 's'} refreshed in ${Math.round((P.now() - t0) / 1000)}s`);
  return done({ ran: true, accessibility, xcode, targets: results, refreshed });
}

// Plain-text table for the CLI.
export function formatTable(result) {
  if (!result.ran) return `not run: ${result.reason}`;
  const rows = result.targets.map((t) => [t.label, t.before ? t.before.slice(0, 16).replace('T', ' ') : 'never', t.refreshed ? 'refreshed' : t.skipped || t.error || '']);
  const head = ['target', 'listed before (UTC)', 'result'];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => c.padEnd(w[i])).join('  ').trimEnd();
  return [line(head), line(w.map((n) => '-'.repeat(n))), ...rows.map(line), '', `${result.refreshed}/${result.targets.length} refreshed in ${Math.round(result.durationMs / 1000)}s · Xcode ${result.xcode.wasRunning ? 'was already running' : result.xcode.quit ? 'launched and quit' : 'launched (left running)'}`].join('\n');
}
