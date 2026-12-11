#!/usr/bin/env node
// 🦝 Rocket — a wisecracking raccoon that ships your apps to the App Store.
//
//   rocket setup                 one-time: API key, scan your apps
//   rocket apps                  list registered apps
//   rocket parity [app]          audit per-app Rocket readiness
//   rocket status <app>          show App Store version states
//   rocket meta <app>            sync appstore-metadata.md → ASC draft
//   rocket meta-pull [app]       pull current ASC listing → appstore-metadata.md
//   rocket shots <app> [--upload]   capture + frame screenshots (+ upload)
//   rocket assets [app|--all]    OS 27 creative assets: status / --generate / --probe
//   rocket build <app>           local-CI archive + upload a build
//   rocket compliance [app]      export-compliance + France/China/EU distribution audit
//   rocket territories [app]     availability vs. policy (--apply writes)
//   rocket price <app> [free]    base price (--apply writes)
//   rocket iap-price <app> [product] [price]  IAP / subscription price (--apply writes)
//   rocket draft <app> <version> ensure an editable draft version
//   rocket submit <app> <ver>    attach the processed build + submit for review
//   rocket packs <app>           Apple-hosted asset packs: what the next submit would attach
//   rocket release <app> <ver>   draft → meta → build → shots (the works)
//   rocket init-meta <app>       scaffold an appstore-metadata.md
//   rocket init-shots [app]      scaffold .local-screenshots.conf from .monkr frames
//   rocket ai "<prompt>"         optional AI passthrough (provider: apple/claude/none)
//   rocket meta <app> --draft-whatsnew   CHANGELOG → draft whats_new (review, then --write)
//   rocket qa author <app>       CHANGELOG → draft QA checklist (<app>.draft.json)
//
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { writeFile, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { mascot, ok, info, warn, err, step, quip, quips, pick, c } from './lib/brand.mjs';
import { loadConfig, saveConfig, resolveKeyPath, discoverApps, CONFIG_PATH, resolvePlayCreds, resolveMsCreds, maskSecret } from './lib/config.mjs';
import { makeToken, asc, resolveApp, editableVersion, versionLocalization, patchVersionLocalization, appInfoLocalization, patchAppInfoLocalization, upsertReviewDetail, EDITABLE, versionByString, buildsForVersion, buildById, attachBuildToVersion, versionBuild, submitVersionForReview, cancelReviewSubmission, reviewSubmissionItemIds, assetPackPlan, listEncryptionDeclarations, createEncryptionDeclaration, latestBuild, attachBuildToDeclaration, createVersionLocalization, ensureAppInfoLocalization } from './lib/asc.mjs';
import { loadMetadata, parseMetadata, parsePolicy, POLICY_FIELDS, toAscAttrs, toPlayListing, toMsListing, TEMPLATE, FIELDS, splitPlatformKey, sectionsOf } from './lib/metadata.mjs';
import { EU27, SETS, expandTerritories, describeTerritories, parseAvailabilityPolicy, stripComments, readAvailability, applyAvailability, planAvailability } from './lib/territories.mjs';
import { readPriceSchedule, findPricePoint, normalizePrice, setBasePrice, monetization } from './lib/pricing.mjs';
import { listProducts, matchProduct, readIapSchedule, iapCurrentPrice, iapManualOverrides, findIapPricePoint, setIapBasePrice, readSubscriptionPrices, findSubPricePoint, subEqualizedPoints, planSubscriptionChange, createSubscriptionPrice } from './lib/iap.mjs';
import { LOCALES, BIG8, SOURCE_LOCALE, resolveLocales, localeName, playCode, msCode } from './lib/locales.mjs';
import { TRANSLATABLE, COPIED, loadGlossary, loadLocConfig, buildTranslatePrompt, buildCritiquePrompt, renderLocaleFile, localeDrift, lintTranslation, sourceHash } from './lib/loc.mjs';
import { makePlayToken, play, editsInsert, editsCommit, editsDelete, uploadBundle, listBundles, tracksUpdate, listingsUpdate, playStatus, PLAY_TRACKS } from './lib/play.mjs';
import { makeMsToken, msstore, getApp, createSubmission, getSubmission, updateSubmission, commitSubmission, getSubmissionStatus, uploadPackageZip, patchListing, msStatus } from './lib/msstore.mjs';
import { ensureGameCenterDetail, syncLeaderboards, syncAchievements, syncChallenges, syncImages, syncChallengeImages, syncReleases, auditReleases } from './lib/gamecenter.mjs';
import { PROVIDERS, resolveProvider, detectProviders, aiComplete, buildWhatsNewPrompt, buildQaChecklistPrompt } from './lib/ai.mjs';
import { latestChangelog } from './lib/changelog.mjs';
import { CREATIVE_SPECS, creativeSkip, creativeStatus, probeAssetLibrary, uploadCreative } from './lib/creative.mjs';
import { typesForSize, explainPanel } from '../screenshots/lib/display-types.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const SHARED = join(__dir, '..');                       // _shared
const APPS_ROOT = join(SHARED, '..');                   // Apps

const sh = (cmd, args, opts = {}) => new Promise((res) => {
  const p = spawn(cmd, args, { stdio: 'inherit', ...opts });
  p.on('close', (code) => res(code ?? 1));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ask(q, def) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${c.steel('?')} ${q}${def ? c.dim(` [${def}]`) : ''} `)).trim();
  rl.close();
  return a || def || '';
}

async function needConfig() {
  const cfg = await loadConfig();
  if (!cfg?.ascKeyId || !cfg?.ascIssuerId) {
    err(`Rocket isn't set up yet. Run: ${c.bold('rocket setup')}`);
    process.exit(1);
  }
  const keyPath = resolveKeyPath(cfg);
  if (!keyPath) { err('App Store Connect API key (.p8) not found — re-run `rocket setup`.'); process.exit(1); }
  return { cfg, keyPath };
}

// Platforms this app actually ships on ASC (has at least one appStoreVersion).
// A multi-platform app (e.g. iOS + macOS + tvOS) returns all of them so draft/
// meta operate on every platform, not just iOS. Falls back to IOS for a
// brand-new app with no versions yet.
async function appPlatforms(a, appId) {
  const out = [];
  for (const platform of ['IOS', 'MAC_OS', 'TV_OS']) {
    const r = await a.get(`/v1/apps/${appId}/appStoreVersions?filter[platform]=${platform}&limit=1&fields[appStoreVersions]=versionString`);
    if (r.data?.length) out.push(platform);
  }
  return out.length ? out : ['IOS'];
}

// First editable version across platforms (IOS → MAC_OS → TV_OS). Used where a
// single representative version is enough (meta-pull, status display).
async function pickEditable(a, appId) {
  for (const platform of ['IOS', 'MAC_OS', 'TV_OS']) {
    const v = await editableVersion(a, appId, platform);
    if (v) return { platform, version: v };
  }
  return null;
}

function findApp(cfg, name) {
  const app = (cfg.apps || []).find((a) => a.name.toLowerCase() === name?.toLowerCase());
  if (!app) { err(`Unknown app "${name}". Try: ${c.bold('rocket apps')}`); process.exit(1); }
  return app;
}

async function api() {
  const { cfg, keyPath } = await needConfig();
  const token = await makeToken({ keyPath, keyId: cfg.ascKeyId, issuerId: cfg.ascIssuerId });
  return { cfg, a: asc(token) };
}

// ---- commands -------------------------------------------------------------

async function cmdSetup() {
  console.log(mascot());
  info("let's get you wired up. this is a one-timer.");
  const cfg = (await loadConfig()) || {};
  cfg.ascIssuerId = await ask('App Store Connect Issuer ID (Users & Access → Integrations)', cfg.ascIssuerId);
  cfg.ascKeyId = await ask('API Key ID (the suffix on AuthKey_XXXX.p8)', cfg.ascKeyId);
  const guessed = resolveKeyPath({ ascKeyId: cfg.ascKeyId });
  cfg.ascKeyPath = await ask('Path to the .p8 key', cfg.ascKeyPath || guessed || '');
  if (!existsSync(cfg.ascKeyPath)) warn(`heads up: ${cfg.ascKeyPath} doesn't exist yet.`);
  cfg.appsRoot = await ask('Apps folder to scan', cfg.appsRoot || APPS_ROOT);

  info('sniffin\' out your apps…');
  const discovered = await discoverApps(cfg.appsRoot);
  cfg.apps = [];
  for (const d of discovered) {
    const bundleId = await readBundleId(d.xcodeproj).catch(() => null);
    if (!bundleId) continue;
    cfg.apps.push({ name: d.name, dir: d.dir, xcodeproj: d.xcodeproj, bundleId });
    ok(`${d.name}  ${c.dim(bundleId)}`);
  }
  // optional AI provider (Rocket never requires AI — "none" is a fine answer)
  console.log();
  const det = detectProviders();
  info(`AI assistance is ${c.bold('optional')} — it drafts what's-new copy + QA checklists, always for your review.`);
  info(`  apple  (on-device Foundation Models): ${det.apple.available ? c.green('available') : c.yellow(`unavailable — ${det.apple.detail}`)}`);
  info(`  claude (Claude CLI):                  ${det.claude.available ? c.green('available') : c.yellow(`unavailable — ${det.claude.detail}`)}`);
  let prov = (await ask(`AI provider (${PROVIDERS.join('/')})`, cfg.ai?.provider || 'none')).toLowerCase();
  if (!PROVIDERS.includes(prov)) { warn(`unknown provider "${prov}" — keeping "none"`); prov = 'none'; }
  if (prov !== 'none' && !det[prov]?.available) warn(`heads up: ${prov} looks unavailable right now (${det[prov].detail}) — saved anyway`);
  cfg.ai = { ...(cfg.ai || {}), provider: prov };

  // --- optional: additional stores (Google Play + Microsoft Store) ---------
  // Rocket stays ASC-first. This wires the OTHER stores per app. We store only
  // NON-SECRET identifiers here (packageName, Store ID, and an optional PATH to
  // the Play service-account JSON). Every actual SECRET stays in an env var —
  // never typed into, echoed by, or saved into the config.
  console.log();
  const wantStores = (await ask('Configure additional app stores (Google Play + Microsoft Store)?', cfg._storesConfigured ? 'y' : 'n')).toLowerCase();
  if (wantStores.startsWith('y')) {
    info('Secrets are read from ENV at run time and are never stored here. You\'ll set them below.');
    for (const app of cfg.apps) {
      console.log(c.rust(`\n  ${app.name}`));
      // Google Play — packageName (defaults to the iOS bundle id) + optional SA path.
      const pkg = await ask(`  Google Play package name (blank = skip Play)`, app.play?.packageName || app.bundleId);
      if (pkg) {
        const saPath = await ask('  Path to the Play service-account JSON (optional — else set PLAY_SERVICE_ACCOUNT_JSON)', app.play?.serviceAccountPath || '');
        app.play = { packageName: pkg, ...(saPath ? { serviceAccountPath: saPath } : {}) };
        if (saPath && !existsSync(saPath)) warn(`  heads up: ${saPath} doesn't exist yet`);
      } else delete app.play;
      // Microsoft Store — Store ID (non-secret). Secrets come from env.
      const storeId = await ask('  Microsoft Store ID (blank = skip MS Store)', app.ms?.appId || '');
      if (storeId) app.ms = { appId: storeId, ...(app.ms?.sellerId ? { sellerId: app.ms.sellerId } : {}) };
      else delete app.ms;
    }
    cfg._storesConfigured = true;
    console.log();
    info(c.bold('Secrets to export in your shell/CI (NEVER committed, NEVER stored by Rocket):'));
    info(`  ${c.rust('Google Play')} : PLAY_SERVICE_ACCOUNT_JSON  ${c.dim('(path to the service-account JSON, or inline JSON)')}`);
    info(`  ${c.rust('Microsoft')}  : MS_TENANT_ID · MS_CLIENT_ID · MS_CLIENT_SECRET  ${c.dim('(Azure AD app under Partner Center)')}`);
    // Show a masked read-back of what's currently in the env, so the user can
    // confirm they're set WITHOUT revealing the values.
    info(`  currently in env → PLAY_SERVICE_ACCOUNT_JSON=${maskSecret(process.env.PLAY_SERVICE_ACCOUNT_JSON)} · MS_TENANT_ID=${maskSecret(process.env.MS_TENANT_ID || process.env.STORE_TENANT_ID)} · MS_CLIENT_SECRET=${maskSecret(process.env.MS_CLIENT_SECRET || process.env.STORE_CLIENT_SECRET)}`);
    info('Microsoft first-time only (cannot be API-automated): reserve the display name, complete tax/payout, and commit the FIRST submission by hand in Partner Center.');
  }

  await saveConfig(cfg);
  console.log();
  ok(`saved → ${CONFIG_PATH} ${c.dim('(chmod 0600 — identifiers only, no secrets)')}`);
  quip(pick(quips.done));
  info(`next: ${c.bold('rocket apps')}, then ${c.bold('rocket release <app> <version>')}`);
}

// The MAIN app bundle id: collect every PRODUCT_BUNDLE_IDENTIFIER, drop test
// targets / build-setting vars / quoted samples, then pick the shortest — the
// app id is the prefix that its extensions (.messages, Helper, UI, …) extend.
async function readBundleId(xcodeproj) {
  const md = await readFile(`${xcodeproj}/project.pbxproj`, 'utf8').catch(() => '');
  const ids = new Set();
  for (const m of md.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);/g)) {
    let id = m[1].trim().replace(/^["']|["']$/g, '');
    // Bundle ids are letters, digits, dots and hyphens; this also drops $(VAR) references.
    if (!/^[A-Za-z0-9.-]+$/.test(id) || /Tests$/i.test(id)) continue;
    ids.add(id);
  }
  const sorted = [...ids].sort((a, b) => a.length - b.length || a.localeCompare(b));
  if (!sorted.length) throw new Error('no bundle id');
  return sorted[0];
}

async function cmdApps() {
  const cfg = await loadConfig();
  if (!cfg?.apps?.length) { err('no apps registered — run `rocket setup`'); process.exit(1); }
  console.log(c.rust(c.bold('\n🦝 your apps\n')));
  for (const a of cfg.apps) console.log(`  ${c.bold(a.name.padEnd(16))} ${c.dim(a.bundleId)}`);
  console.log();
}

// --json prints a machine-readable snapshot (one object, nothing else on
// stdout) so tools like the QA harness can preflight a submit. Editable
// versions also report their attached build number (null = none attached).
async function cmdStatus(name, { json = false } = {}) {
  const { a } = await api();
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) { err(`${app.bundleId} not found in App Store Connect`); process.exit(1); }
  if (!json) step(`${rec.attributes.name} ${c.dim(app.bundleId)}`);
  const out = { app: app.name, bundleId: app.bundleId, ascName: rec.attributes.name, platforms: {} };
  for (const plat of ['IOS', 'MAC_OS', 'TV_OS']) {
    const r = await a.get(`/v1/apps/${rec.id}/appStoreVersions?filter[platform]=${plat}&limit=3&fields[appStoreVersions]=versionString,appStoreState`);
    const v = r.data || [];
    if (!v.length) continue;
    if (json) {
      out.platforms[plat] = [];
      for (const x of v) {
        const editable = EDITABLE.has(x.attributes.appStoreState);
        const entry = { versionString: x.attributes.versionString, appStoreState: x.attributes.appStoreState, editable };
        if (editable) {
          const b = await versionBuild(a, x.id).catch(() => null);
          entry.build = b?.attributes?.version ?? null;
        }
        out.platforms[plat].push(entry);
      }
    } else {
      info(`${plat}: ${v.map((x) => `${x.attributes.versionString} (${x.attributes.appStoreState})`).join(', ')}`);
    }
  }
  if (json) console.log(JSON.stringify(out, null, 2));
}

// What `rocket submit` would do with this app's Apple-hosted asset packs, per
// platform — read-only. Same assetPackPlan the submit uses, so they can't disagree.
async function cmdPacks(name) {
  if (!name) { err('usage: rocket packs <app>'); process.exit(1); }
  const { a } = await api();
  const app = findApp(await loadConfig(), name);
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) { err(`${app.bundleId} not found in App Store Connect`); process.exit(1); }
  step(`asset packs — ${rec.attributes.name}`);
  let any = false;
  for (const plat of await appPlatforms(a, rec.id)) {
    const plan = await assetPackPlan(a, rec.id, plat);
    if (!plan.attach.length && !plan.settled.length && !plan.problems.length) continue;
    any = true;
    for (const p of plan.attach) info(`${plat}: ${p.label} — ${p.release}: goes with the next submit`);
    for (const p of plan.settled) info(`${plat}: ${p.label} — ${p.release}`);
    for (const p of plan.problems) warn(`${plat}: ${p} — submit will stop until this clears (or --no-packs)`);
  }
  if (!any) info('no active asset packs');
}

// ---- store policy: availability · pricing · export compliance ---------------
// Three commands over the same `## availability` / `## price` policy sections
// of appstore-metadata.md (docs/compliance.md). Reading is free; WRITES are
// opt-in with --apply because they change what the public store sells, to
// whom, for how much — nothing here ever writes on a bare command.

// The policy sections of an app's en-US metadata file, or {} when it has none.
async function policyFor(app) {
  const mdPath = metadataPathFor(app, SOURCE_LOCALE);
  if (!mdPath) return { mdPath: null, policy: {} };
  const md = await readFile(mdPath, 'utf8');
  return { mdPath, policy: parsePolicy(md) };
}

// `rocket territories <app> [--apply] [--dry-run] [--exclude …] [--include …] [--reset] [--new-territories yes|no] [--all]`
async function cmdTerritories(name, { apply = false, exclude, include, reset = false, newTerritories, all = false, json = false } = {}) {
  const cfg = await loadConfig();
  const names = all || !name ? (cfg?.apps || []).map((x) => x.name) : [name];
  const { a } = await api();
  let drift = 0, failed = 0;
  for (const n of names) {
    const app = findApp(cfg, n);
    try {
      const r = await territoriesOne(a, app, { apply, exclude, include, reset, newTerritories, quiet: all && !json });
      if (r === null) continue;           // no ASC record / no policy (sweep mode)
      if (r.changed && !apply) drift++;
    } catch (e) { failed++; err(`${app.name}: ${e.message}`); }
  }
  if (names.length > 1) {
    console.log();
    if (drift && !apply) warn(`${drift} app(s) drift from policy — re-run with --apply to write`);
    if (failed) process.exitCode = 1;
  }
}

async function territoriesOne(a, app, { apply, exclude, include, reset, newTerritories, quiet }) {
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) { if (!quiet) warn(`${app.name}: not in App Store Connect — skipped`); return null; }
  const { mdPath, policy } = await policyFor(app);
  const filePol = policy.availability ? parseAvailabilityPolicy(policy.availability) : null;
  const hasFlags = exclude != null || include != null || reset || newTerritories != null;
  if (!filePol && !hasFlags) {
    if (quiet) return null;
    step(`${rec.attributes.name} — territories`);
    warn(`no \`## availability\` policy in ${mdPath || 'appstore-metadata.md'} and no --exclude/--include/--reset flag — nothing to compare against.`);
    info('add one, e.g.\n    ## availability\n    exclude: france, china\n    new_territories: yes');
  }
  const current = await readAvailability(a, rec.id);
  // First availability for a new app: everything the policy doesn't exclude goes on.
  if (!current.id) reset = true;
  const ex = exclude != null ? expandTerritories(exclude) : (filePol?.exclude || new Set());
  const inc = include != null ? expandTerritories(include) : new Set();
  const nt = newTerritories != null ? /^(yes|true|on)$/i.test(newTerritories) : (filePol?.newTerritories ?? null);
  const plan = planAvailability(current, { exclude: ex, include: inc, reset, newTerritories: nt });

  const on = current.territories.filter((t) => t.available).length;
  const off = current.territories.filter((t) => !t.available).map((t) => t.code);
  const blocked = current.territories.filter((t) => t.available && t.statuses.some((s) => /MISSING|CANNOT/.test(s))).map((t) => `${t.code}:${t.statuses.join('|')}`);
  step(`${rec.attributes.name} — territories`);
  info(`now: ${on}/${current.territories.length} available · unavailable: ${describeTerritories(off)} · new territories: ${current.availableInNewTerritories ? 'yes' : 'no'}`);
  if (blocked.length) info(`${c.dim(`flagged by Apple (available but not selling): ${blocked.join(', ')}`)}`);
  if (ex.size) info(`policy: exclude ${describeTerritories([...ex])}${inc.size ? ` · include ${describeTerritories([...inc])}` : ''}${reset ? ' · reset (everything else on)' : ''}${nt != null ? ` · new territories ${nt ? 'yes' : 'no'}` : ''}`);

  if (!plan.changed) { ok('matches policy — nothing to change'); return { changed: false }; }
  if (plan.turnOff.length) console.log(`  ${c.red('−')} turn off ${plan.turnOff.length}: ${describeTerritories(plan.turnOff)}`);
  if (plan.turnOn.length) console.log(`  ${c.green('+')} turn on ${plan.turnOn.length}: ${describeTerritories(plan.turnOn)}`);
  if (plan.availableInNewTerritories !== current.availableInNewTerritories) console.log(`  ${c.yellow('~')} availableInNewTerritories → ${plan.availableInNewTerritories} ${c.dim('(no API write for this on an existing record — flip it in ASC → Pricing and Availability)')}`);
  if (!apply) { info(c.dim('dry run — add --apply to write this to App Store Connect')); return { changed: true }; }

  await applyAvailability(a, rec.id, current, plan);
  // Read back rather than trust the 2xx: a silent partial apply would be
  // exactly the kind of drift this command exists to end.
  const after = await readAvailability(a, rec.id);
  const stillOn = plan.turnOff.filter((code) => after.territories.find((t) => t.code === code)?.available);
  const stillOff = plan.turnOn.filter((code) => !after.territories.find((t) => t.code === code)?.available);
  if (stillOn.length || stillOff.length) throw new Error(`write did not stick — still available: ${stillOn.join(',') || '—'}; still unavailable: ${stillOff.join(',') || '—'}`);
  ok(`applied — ${after.territories.filter((t) => t.available).length}/${after.territories.length} available`);
  return { changed: true };
}

// `rocket price <app> [free|<amount>] [--apply] [--all]`
// Bare: show the schedule. With a price argument + --apply: set the
// base-territory price (Apple derives the rest). With --apply alone: apply
// the `## price` policy from appstore-metadata.md.
async function cmdPrice(name, { price, apply = false, all = false } = {}) {
  const cfg = await loadConfig();
  const names = all || !name ? (cfg?.apps || []).map((x) => x.name) : [name];
  const { a } = await api();
  let failed = 0;
  for (const n of names) {
    const app = findApp(cfg, n);
    try { await priceOne(a, app, { price, apply, quiet: all }); }
    catch (e) { failed++; err(`${app.name}: ${e.message}`); }
  }
  if (failed) process.exitCode = 1;
}

async function priceOne(a, app, { price, apply, quiet }) {
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) { if (!quiet) warn(`${app.name}: not in App Store Connect — skipped`); return; }
  const sched = await readPriceSchedule(a, rec.id);
  const { policy } = await policyFor(app);
  const filePrice = policy.price ? stripComments(policy.price).trim().split('\n').map((l) => l.trim()).filter(Boolean)[0] : null;
  const want = price != null ? price : filePrice;
  if (quiet && want == null) return;

  step(`${rec.attributes.name} — price`);
  // No schedule yet (new app): POST /v1/appPriceSchedules creates the first one, base USA.
  const baseTerritory = sched?.baseTerritory || 'USA';
  const prices = sched?.prices || [];
  if (!sched) info('no price schedule yet — the first price creates one (base territory USA)');
  const now = prices.find((p) => !p.startDate) || prices[0];
  const fmt = (p) => p.customerPrice === '0.0' ? 'free' : `$${p.customerPrice}`;
  info(`base territory ${baseTerritory} · now: ${now ? fmt(now) : '—'}${now?.proceeds && now.customerPrice !== '0.0' ? c.dim(` (proceeds $${now.proceeds})`) : ''}`);
  for (const p of prices.filter((p) => p.startDate)) info(`scheduled ${p.startDate}: ${fmt(p)}`);
  if (want == null) { info(c.dim('no price requested and no `## price` policy in appstore-metadata.md — read-only')); return; }

  const target = normalizePrice(want);
  if (now && normalizePrice(now.customerPrice) === target && !prices.some((p) => p.startDate)) { ok(`already ${target === '0.0' ? 'free' : `$${target}`}`); return; }
  const point = await findPricePoint(a, rec.id, baseTerritory, target);
  if (!point) throw new Error(`no ${baseTerritory} price tier at $${target} — Apple's tiers are fixed; run \`rocket price ${app.name}\` and pick one that exists`);
  console.log(`  ${c.yellow('~')} ${now ? fmt(now) : '—'} → ${target === '0.0' ? 'free' : `$${target}`}${target !== '0.0' ? c.dim(` (proceeds $${point.proceeds})`) : ''}, effective now, every territory re-derived by Apple`);
  if (target === '0.0' && now && now.customerPrice !== '0.0') {
    warn('going free on the App Store is reversible here, but Google Play is one-way (a free app can never be made paid again) — the Play price is changed by hand in the Play Console, not by Rocket.');
  }
  if (!apply) { info(c.dim('dry run — add --apply to write this to App Store Connect')); return; }
  await setBasePrice(a, rec.id, { baseTerritory, pricePointId: point.id });
  const after = await readPriceSchedule(a, rec.id);
  const nowAfter = after?.prices.find((p) => !p.startDate) || after?.prices[0];
  if (!nowAfter || normalizePrice(nowAfter.customerPrice) !== target) throw new Error(`write did not stick — schedule now reads ${nowAfter ? fmt(nowAfter) : '—'}`);
  ok(`price is ${target === '0.0' ? 'free' : `$${target}`} (base ${after.baseTerritory})`);
}

// `rocket iap-price <app> [product] [price] [--apply] [--raise-existing] [--territory USA]`
// Bare: list every in-app purchase and subscription with its base price.
// With a product (full id, id suffix like `lifetime`, or name): show it.
// With a price: print the plan; --apply writes it. One-time IAPs get a
// one-entry schedule in the base territory (Apple derives the rest);
// subscriptions get one price per territory, equalized from the base
// territory's point. Increases keep existing subscribers on their current
// price unless --raise-existing. See docs/compliance.md.
async function cmdIapPrice(name, product, price, { apply = false, raiseExisting = false, territory } = {}) {
  if (!name) throw new Error('usage: rocket iap-price <app> [product] [price] [--apply]');
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  const { a } = await api();
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) throw new Error(`${app.name}: not in App Store Connect`);
  const products = await listProducts(a, rec.id);
  const money = (v) => v == null ? '—' : Number(v) === 0 ? 'free' : `$${normalizePrice(v)}`;

  if (!product) {
    step(`${rec.attributes.name} — in-app purchases`);
    if (!products.length) { info('no in-app purchases or subscriptions'); return; }
    for (const p of products) {
      const now = p.kind === 'iap'
        ? iapCurrentPrice(await readIapSchedule(a, p.id))
        : (await readSubscriptionPrices(a, p.id))[territory || 'USA']?.now || null;
      const kind = p.kind === 'sub' ? `sub ${p.period || ''}`.trim() : (p.type || 'iap').toLowerCase().replace(/_/g, '-');
      console.log(`  ${c.bold((p.productId || p.id).padEnd(42))} ${kind.padEnd(22)} ${money(now?.customerPrice).padEnd(9)} ${c.dim(p.name || '')}`);
    }
    info(c.dim(`change one with: rocket iap-price ${app.name} <product> <price> [--apply]`));
    return;
  }

  const p = matchProduct(products, product);
  if (!p) throw new Error(`no in-app purchase or subscription matches "${product}" — run \`rocket iap-price ${app.name}\` to list them`);
  step(`${rec.attributes.name} — ${p.productId} (${p.name || p.type})`);
  const todayStr = new Date().toISOString().slice(0, 10);

  if (p.kind === 'iap') {
    const sched = await readIapSchedule(a, p.id);
    const base = territory || sched?.baseTerritory || 'USA';
    const now = iapCurrentPrice(sched);
    info(`base territory ${base} · now: ${money(now?.customerPrice)}${now?.proceeds && Number(now.customerPrice) ? c.dim(` (proceeds $${now.proceeds})`) : ''}`);
    for (const s of (sched?.prices || []).filter((x) => x.startDate && x.startDate > todayStr)) info(`scheduled ${s.startDate}${s.territory ? ` ${s.territory}` : ''}: ${money(s.customerPrice)}`);
    if (price == null) return;
    const target = normalizePrice(price);
    if (now && normalizePrice(now.customerPrice) === target && base === sched?.baseTerritory) { ok(`already ${money(target)}`); return; }
    const point = await findIapPricePoint(a, p.id, base, target);
    if (!point) throw new Error(`no ${base} price tier at ${money(target)} — Apple's tiers are fixed; pick one that exists`);
    console.log(`  ${c.yellow('~')} ${money(now?.customerPrice)} → ${money(target)}${Number(target) ? c.dim(` (proceeds $${point.proceeds})`) : ''}, effective now, every territory re-derived by Apple`);
    const overrides = iapManualOverrides(sched);
    if (overrides.length) warn(`manual prices in ${overrides.length} other territor${overrides.length === 1 ? 'y' : 'ies'} (${overrides.slice(0, 8).join(', ')}${overrides.length > 8 ? ', …' : ''}) will be replaced by Apple's derived prices`);
    if (!apply) { info(c.dim('dry run — add --apply to write this to App Store Connect')); return; }
    await setIapBasePrice(a, p.id, { baseTerritory: base, pricePointId: point.id });
    const after = iapCurrentPrice(await readIapSchedule(a, p.id));
    if (!after || normalizePrice(after.customerPrice) !== target) throw new Error(`write did not stick — ${p.productId} now reads ${money(after?.customerPrice)}`);
    ok(`${p.productId} is ${money(target)} (base ${base})`);
    return;
  }

  // auto-renewable subscription
  const base = territory || 'USA';
  const current = await readSubscriptionPrices(a, p.id);
  const now = current[base]?.now;
  info(`base territory ${base} · now: ${money(now?.customerPrice)}${now?.proceeds ? c.dim(` (proceeds $${now.proceeds})`) : ''} · priced in ${Object.values(current).filter((x) => x.now).length} territories`);
  for (const s of current[base]?.scheduled || []) info(`scheduled ${s.startDate}: ${money(s.customerPrice)}`);
  if (price == null) return;
  const target = normalizePrice(price);
  if (target === '0.0') throw new Error('a subscription can\'t be free — remove it from sale in App Store Connect instead');
  const point = await findSubPricePoint(a, p.id, base, target);
  if (!point) throw new Error(`no ${base} price tier at ${money(target)} — Apple's tiers are fixed; pick one that exists`);
  const plan = planSubscriptionChange(current, await subEqualizedPoints(a, point), { raiseExisting });
  const todo = plan.filter((x) => x.change !== 'same');
  const ups = todo.filter((x) => x.change === 'increase').length;
  const downs = todo.filter((x) => x.change === 'decrease').length;
  console.log(`  ${c.yellow('~')} ${money(now?.customerPrice)} → ${money(target)} in ${base}${c.dim(` (proceeds $${point.proceeds})`)}, effective now · ${todo.length} territories change (${ups} up, ${downs} down), ${plan.length - todo.length} already there`);
  if (ups) info(raiseExisting
    ? 'increase: existing subscribers move to the new price at renewal, after Apple\'s notice (and consent, where required)'
    : 'increase: existing subscribers keep what they pay now; new subscribers pay the new price (--raise-existing moves everyone)');
  if (downs) info('decrease: everyone moves to the lower price at their next renewal');
  const blocked = todo.filter((x) => x.scheduled);
  if (blocked.length) warn(`${blocked.length} territor${blocked.length === 1 ? 'y has' : 'ies have'} a scheduled change already; Apple allows one, so those may fail — delete the scheduled one in App Store Connect first`);
  if (!todo.length) { ok(`already ${money(target)}`); return; }
  if (!apply) { info(c.dim('dry run — add --apply to write this to App Store Connect (a price in effect can\'t be undone, only replaced)')); return; }
  let failed = 0;
  for (const [i, x] of todo.entries()) {
    try { await createSubscriptionPrice(a, p.id, x); }
    catch (e) { failed++; warn(`${x.territory}: ${e.message}`); }
    if ((i + 1) % 25 === 0) info(c.dim(`${i + 1}/${todo.length} territories written`));
  }
  const after = (await readSubscriptionPrices(a, p.id))[base]?.now;
  if (!after || normalizePrice(after.customerPrice) !== target) throw new Error(`write did not stick in ${base} — now reads ${money(after?.customerPrice)}`);
  if (failed) { process.exitCode = 1; err(`${failed} of ${todo.length} territories failed — rerun to retry; territories already at ${money(target)} are skipped`); return; }
  ok(`${p.productId} is ${money(target)} in ${base}, equalized in ${todo.length} territories`);
}

// `rocket promo <app> [--locale <l>|big8|all] [--apply]`
// Promotional text is the one listing field Apple lets you change on the LIVE
// version without a build or a review (≤170 chars). `meta` deliberately refuses
// non-editable versions (ASC half-accepts other writes on a queued version), so
// this is the sanctioned exception: push `## promotional_text` from the metadata
// file(s) to every READY_FOR_SALE version's localizations. Read-only until --apply.
async function cmdPromo(name, { locale, apply = false } = {}) {
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  const { a } = await api();
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) { err(`${app.bundleId} not found in App Store Connect`); process.exit(1); }
  const locales = locale ? resolveLocales(locale, { present: localesOnDisk(app) }) : [SOURCE_LOCALE];
  const texts = {};
  for (const l of locales) {
    const p = metadataPathFor(app, l);
    if (!p) { warn(`${l}: no metadata file — skipped`); continue; }
    const t = (await loadMetadata(p)).promotional_text;
    if (!t) { warn(`${l}: no \`## promotional_text\` — skipped`); continue; }
    if (t.length > 170) { err(`${l}: promotional_text is ${t.length} chars (ASC max 170)`); process.exit(1); }
    texts[l] = t;
  }
  step(`${rec.attributes.name} — promotional text on the live + in-flight listings`);
  // The live version AND anything queued behind it: a version created for the next
  // release does NOT inherit promotional text from its predecessor, so the field is kept current on every
  // version that can still reach the store.
  const TARGET = ['READY_FOR_SALE', 'PENDING_DEVELOPER_RELEASE', 'WAITING_FOR_REVIEW', 'IN_REVIEW', 'PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED'];
  let changes = 0;
  for (const platform of await appPlatforms(a, rec.id)) {
    const r = await a.get(`/v1/apps/${rec.id}/appStoreVersions?filter[platform]=${platform}&limit=10&fields[appStoreVersions]=versionString,appStoreState`);
    // Superseded versions keep READY_FOR_SALE in the API; only the newest one is the
    // live listing, so take that plus everything not-yet-live.
    const all = (r.data || []).filter((v) => TARGET.includes(v.attributes.appStoreState));
    const newestLive = all.find((v) => v.attributes.appStoreState === 'READY_FOR_SALE');
    const targets = all.filter((v) => v.attributes.appStoreState !== 'READY_FOR_SALE' || v === newestLive);
    if (!targets.length) { info(`${platform}: nothing live or in flight — skipped`); continue; }
    for (const v of targets) {
      const locs = (await a.get(`/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations?limit=50&fields[appStoreVersionLocalizations]=locale,promotionalText`)).data || [];
      let current = 0;
      for (const loc of locs) {
        const want = texts[loc.attributes.locale];
        if (want == null) continue;
        if ((loc.attributes.promotionalText || '') === want) { current++; continue; }
        changes++;
        console.log(`  ${c.yellow('~')} ${platform} ${v.attributes.versionString} (${v.attributes.appStoreState}) ${loc.attributes.locale}: ${c.dim(JSON.stringify((loc.attributes.promotionalText || '').slice(0, 40)))} → ${JSON.stringify(want.slice(0, 40))}…`);
        if (apply) await patchVersionLocalization(a, loc.id, { promotionalText: want });
      }
      if (current) info(`${platform} ${v.attributes.versionString} (${v.attributes.appStoreState}): ${current} localization(s) already current`);
    }
  }
  if (!changes) { ok('live promotional text matches the metadata files'); return; }
  if (!apply) { info(c.dim(`dry run — ${changes} localization(s) would change; add --apply to write`)); return; }
  ok(`updated ${changes} localization(s) — live pages refresh within a few hours, no review; queued versions carry it when they ship`);
}

// `rocket compliance <app> [--all] [--attach]`
// One report per app across the three compliance surfaces:
//   1. the binary's export-compliance answer (ITSAppUsesNonExemptEncryption)
//   2. App Store Connect encryption declarations + the newest build's flag
//   3. territory policy — France/China out, and EU vs. monetisation (DSA trader)
// Read-only except --attach (attach an APPROVED declaration to the newest
// build, for the rare non-exempt app). The fixes live in `rocket territories`
// / `rocket price` / the app's Info.plist — this tells you which.
async function cmdCompliance(name, { all = false, attach = false } = {}) {
  const cfg = await loadConfig();
  const names = all || !name ? (cfg?.apps || []).map((x) => x.name) : [name];
  const { a } = await api();
  const rows = [];
  for (const n of names) {
    const app = findApp(cfg, n);
    try { const r = await complianceOne(a, app, { attach, quiet: names.length > 1 }); if (r) rows.push(r); }
    catch (e) { err(`${app.name}: ${e.message}`); process.exitCode = 1; }
  }
  if (names.length > 1) {
    console.log(`\n  ${c.bold('app'.padEnd(14))} ${'plist'.padEnd(7)} ${'decl'.padEnd(12)} ${'build'.padEnd(7)} ${'price'.padEnd(8)} ${'FRA'.padEnd(4)} ${'CHN'.padEnd(4)} ${'EU'.padEnd(5)} verdict`);
    for (const r of rows) {
      console.log(`  ${r.name.padEnd(14)} ${r.plist.padEnd(7)} ${r.decl.padEnd(12)} ${r.build.padEnd(7)} ${r.price.padEnd(8)} ${r.fra.padEnd(4)} ${r.chn.padEnd(4)} ${r.eu.padEnd(5)} ${r.verdict}`);
    }
    console.log(`\n  ${c.dim('plist = ITSAppUsesNonExemptEncryption in the main target · decl = ASC encryption declaration · build = newest build usesNonExemptEncryption')}`);
    console.log(`  ${c.dim('FRA/CHN = territory available? · EU = available EU storefronts of 27 · a monetised app in the EU needs DSA trader status')}`);
  }
}

// Find the export-compliance answer the binary carries. Looks at Info.plist
// files, xcodegen project.yml and INFOPLIST_KEY_ build settings under the app
// dir, skipping build products and vendored frameworks. Returns
// 'NO' | 'YES' | 'MISSING' | 'MIXED'.
async function plistExportAnswer(app) {
  const { readdir } = await import('node:fs/promises');
  const SKIP = /\/(build|\.build|DerivedData|SourcePackages|Pods|node_modules|target|worktrees|\.git|Vendor|CVPrebuilt|TestResults|[^/]*\.xcframework|[^/]*\.xcresult|[^/]*\.dSYM|[^/]*\.app)(\/|$)/;
  const found = [];
  async function walk(dir, depth) {
    if (depth > 4) return;
    let entries; try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      // Test the path RELATIVE to the app dir — an app that itself lives under
      // a `worktrees/` folder must not have every file skipped.
      if (SKIP.test(p.slice(app.dir.length) + (e.isDirectory() ? '/' : ''))) continue;
      if (e.isDirectory()) { await walk(p, depth + 1); continue; }
      if (!/^(Info[^/]*\.plist|project\.yml|project\.pbxproj)$/.test(e.name)) continue;
      let t; try { t = await readFile(p, 'utf8'); } catch { continue; }
      for (const m of t.matchAll(/ITSAppUsesNonExemptEncryption(?:<\/key>\s*<(true|false)\/>|:\s*(\w+)|\s*=\s*(\w+))/g)) {
        const v = (m[1] || m[2] || m[3] || '').toLowerCase();
        found.push(/^(false|no)$/.test(v) ? 'NO' : /^(true|yes)$/.test(v) ? 'YES' : 'MISSING');
      }
    }
  }
  await walk(app.dir, 0);
  if (!found.length) return 'MISSING';
  const set = new Set(found);
  return set.size === 1 ? [...set][0] : 'MIXED';
}

async function complianceOne(a, app, { attach, quiet }) {
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) { if (!quiet) warn(`${app.name}: not in App Store Connect — skipped`); return null; }
  step(`${rec.attributes.name} — export compliance + distribution policy`);
  const verdicts = [];

  // 1. the binary
  const plist = await plistExportAnswer(app);
  if (plist === 'NO') ok('binary declares ITSAppUsesNonExemptEncryption = NO (exempt — every upload is auto-compliant, no ASC questionnaire)');
  else if (plist === 'YES') info('binary declares ITSAppUsesNonExemptEncryption = YES (non-exempt — ASC needs an APPROVED declaration per build)');
  else { warn(`ITSAppUsesNonExemptEncryption is ${plist} in ${app.dir} — every upload will stop at "Missing Compliance" until it is set (NO for standard/Apple-framework crypto)`); verdicts.push('set plist key'); }

  // 2. App Store Connect
  const decls = await listEncryptionDeclarations(a, rec.id);
  const approved = decls.find((d) => d.attributes.appEncryptionDeclarationState === 'APPROVED')
                || decls.find((d) => d.attributes.appEncryptionDeclarationState === 'IN_REVIEW');
  const declSummary = decls.length
    ? decls.map((d) => `${d.attributes.appEncryptionDeclarationState}${d.attributes.availableOnFrenchStore ? '(FR)' : ''}`).join(',')
    : 'none';
  if (decls.length) {
    info(`declarations: ${decls.map((d) => `${d.id.slice(0, 8)}… ${d.attributes.appEncryptionDeclarationState}, exempt=${d.attributes.exempt}, french store=${d.attributes.availableOnFrenchStore}`).join(' · ')}`);
    if (decls.some((d) => d.attributes.availableOnFrenchStore) && plist !== 'NO') { warn('a declaration claims the app is available on the French store — France needs its own ANSSI filing for non-exempt crypto; the policy here is to exclude FRA instead'); verdicts.push('french-store declaration'); }
  } else info('no encryption declaration on file' + (plist === 'NO' ? ' (none needed — the plist answer covers it)' : ''));
  const b = await latestBuild(a, rec.id).catch(() => null);
  let buildFlag = '—';
  if (b) {
    const full = await a.get(`/v1/builds/${b.id}?fields[builds]=version,processingState,usesNonExemptEncryption`).catch(() => null);
    const v = full?.data?.attributes?.usesNonExemptEncryption;
    buildFlag = v === false ? 'exempt' : v === true ? 'non-ex' : 'unset';
    if (v === true && !approved) { warn(`newest build ${b.attributes.version} is flagged non-exempt with no APPROVED declaration — it will sit at "Missing Compliance"`); verdicts.push('declaration'); }
    else if (v == null && b.attributes.processingState === 'VALID') { warn(`newest build ${b.attributes.version} has no export-compliance answer (usesNonExemptEncryption unset) — ASC will ask before it can ship`); verdicts.push('build compliance'); }
    else info(`newest build ${b.attributes.version}: ${b.attributes.processingState}, usesNonExemptEncryption=${v}`);
    if (attach && approved) {
      try { await attachBuildToDeclaration(a, approved.id, b.id); ok(`attached declaration ${approved.id.slice(0, 8)}… to build ${b.attributes.version}`); }
      catch (e) { warn(`attach failed: ${e.message}`); }
    } else if (attach && !approved) warn('--attach: no APPROVED/IN_REVIEW declaration to attach (Apple requires the first one to be completed in App Store Connect → App Information → App Encryption Documentation)');
  }

  // 3. territories vs. money
  const money = await monetization(a, rec.id);
  const current = await readAvailability(a, rec.id);
  const avail = new Set(current.territories.filter((t) => t.available).map((t) => t.code));
  const euOn = EU27.filter((t) => avail.has(t));
  const priceStr = money.price == null ? '—' : money.price === '0.0' ? 'free' : `$${money.price}`;
  const moneyStr = `${priceStr}${money.iap ? ` +${money.iap} IAP` : ''}${money.subscriptionGroups ? ` +${money.subscriptionGroups} sub` : ''}`;
  info(`monetisation: ${moneyStr} → ${money.monetized ? c.yellow('monetised (a DSA trader if sold in the EU)') : c.green('free, no IAP (non-trader safe)')}`);
  info(`territories: ${avail.size}/${current.territories.length} · France ${avail.has('FRA') ? c.red('ON') : c.green('off')} · China ${avail.has('CHN') ? c.red('ON') : c.green('off')} · EU ${euOn.length}/27 ${euOn.length === 0 ? c.green('off') : money.monetized ? c.red('ON while monetised') : c.green('on (free app)')}`);
  // Territory verdict: the app's OWN `## availability` policy is the authority when it
  // has one (China is a per-app call — only the apps that say so exclude it); the
  // generic France/China advice only applies to an app with no policy at all.
  const { policy, mdPath } = await policyFor(app);
  let fix = null;
  if (policy.availability) {
    const pol = parseAvailabilityPolicy(policy.availability);
    const plan = planAvailability(current, { exclude: pol.exclude || new Set() });
    if (plan.turnOff.length) { verdicts.push(`policy drift: ${describeTerritories(plan.turnOff)} still on`); fix = `rocket territories ${app.name} --apply`; }
    else info(`matches its \`## availability\` policy (exclude ${describeTerritories([...(pol.exclude || [])])})`);
  } else {
    info(c.dim(`no \`## availability\` policy in ${mdPath || 'appstore-metadata.md'} — add one so \`rocket territories ${app.name} --apply\` is idempotent`));
    if (avail.has('FRA')) verdicts.push('exclude france');
    const want = [avail.has('FRA') ? 'france' : null, money.monetized && euOn.length ? 'eu' : null].filter(Boolean);
    if (want.length) fix = `rocket territories ${app.name} --exclude ${want.join(',')} --apply`;
  }
  if (money.monetized && euOn.length) verdicts.push('exclude eu (or declare trader status)');

  const verdict = verdicts.length ? c.yellow(verdicts.join(' · ')) : c.green('compliant');
  console.log(`  ${c.bold('verdict')}: ${verdict}`);
  if (fix) info(c.dim(`fix: \`${fix}\``));
  return {
    name: app.name, plist, decl: declSummary.slice(0, 12), build: buildFlag, price: moneyStr.slice(0, 8),
    fra: avail.has('FRA') ? 'on' : 'off', chn: avail.has('CHN') ? 'on' : 'off', eu: `${euOn.length}/27`,
    verdict: verdicts.length ? c.yellow(verdicts.join(' · ')) : c.green('✓'),
  };
}

// appstore-metadata.md lives in the app dir, or the outer app folder.
// Translations sit beside it as appstore-metadata.<locale>.md (zh-Hans, ja, …).
function metadataFileName(locale = SOURCE_LOCALE) {
  return locale === SOURCE_LOCALE ? 'appstore-metadata.md' : `appstore-metadata.${locale}.md`;
}

function metadataPathFor(app, locale = SOURCE_LOCALE) {
  const file = metadataFileName(locale);
  for (const p of [join(app.dir, file), join(APPS_ROOT, app.name, file)]) {
    if (existsSync(p)) return p;
  }
  return null;
}

// Where a NEW locale file should be written: next to the en-US file if there is
// one (so translations never land in a different directory than their source).
function metadataWritePathFor(app, locale) {
  const source = metadataPathFor(app, SOURCE_LOCALE);
  return source ? join(dirname(source), metadataFileName(locale)) : join(app.dir, metadataFileName(locale));
}

// Which locales this app actually has files for, en-US first.
function localesOnDisk(app) {
  const dirs = [app.dir, join(APPS_ROOT, app.name)];
  const found = new Set();
  for (const l of Object.keys(LOCALES)) {
    const file = metadataFileName(l);
    if (dirs.some((d) => existsSync(join(d, file)))) found.add(l);
  }
  return [...found].sort((a, b) => (a === SOURCE_LOCALE ? -1 : b === SOURCE_LOCALE ? 1 : a.localeCompare(b)));
}

async function cmdMeta(name, { dryRun, platform, createVersion, locale } = {}) {
  const { a } = await api();
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  const srcPath = metadataPathFor(app, SOURCE_LOCALE);
  const excluded = srcPath ? (await loadLocConfig(dirname(srcPath))).excludeLocales : [];
  const locales = resolveLocales(locale, { present: localesOnDisk(app) })
    .filter((l) => {
      if (!excluded.includes(l)) return true;
      warn(`${l}: excluded for ${app.name} — not pushed`);
      return false;
    });

  // en-US is always pushed first when it's in the set: it's the locale that
  // carries the review details, and ASC wants the source listing to exist.
  let failed = 0;
  for (const loc of locales) {
    const mdPath = metadataPathFor(app, loc);
    if (!mdPath) {
      if (loc === SOURCE_LOCALE) {
        err(`no appstore-metadata.md for ${app.name}. Run: ${c.bold(`rocket init-meta ${app.name}`)}`);
        process.exit(1);
      }
      warn(`${loc}: no ${metadataFileName(loc)} — run ${c.bold(`rocket loc translate ${app.name} --locale ${loc}`)}`);
      failed++;
      continue;
    }
    await cmdMetaWith(a, app, mdPath, { dryRun, platform, createVersion, locale: loc });
  }
  if (locales.length > 1) {
    ok(`${locales.length - failed}/${locales.length} locales ${dryRun ? 'checked' : 'synced'}`);
  }
}

async function cmdMetaWith(a, app, mdPath, { dryRun, platform, createVersion, locale = SOURCE_LOCALE }) {
  const tag = locale === SOURCE_LOCALE ? '' : c.steel(` [${locale}]`);
  step(`sync metadata → App Store Connect${tag} ${dryRun ? c.dim('(dry-run)') : ''}`);
  quip(pick(quips.meta));
  const fields = await loadMetadata(mdPath);
  // Base fields, for appInfo and to decide whether any per-version work exists.
  // Each platform below re-resolves with its own `_ios` / `_macos` overrides.
  const { appInfo, warnings } = toAscAttrs(fields, { locale });
  warnings.forEach(warn);
  const hasVersionWork = Object.keys(fields).some((k) => {
    const def = FIELDS[k] ?? FIELDS[splitPlatformKey(k)?.base];
    return def && (def.target === 'version' || (def.target === 'review' && locale === SOURCE_LOCALE));
  });
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) { err(`${app.bundleId} not found in ASC`); process.exit(1); }

  if (Object.keys(appInfo).length) {
    // A locale ASC doesn't have yet has to be CREATED, and ASC requires `name`
    // present on creation — a translated file without one can't open the locale.
    const existing = await appInfoLocalization(a, rec.id, locale);
    if (existing) {
      info(`appInfo${tag}: ${Object.keys(appInfo).join(', ')}`);
      if (!dryRun) await patchAppInfoLocalization(a, existing.loc.id, appInfo);
    } else if (locale === SOURCE_LOCALE) {
      warn('no editable en-US appInfo localization — app-level name/subtitle skipped');
    } else if (!appInfo.name) {
      warn(`${locale}: appInfo localization doesn't exist yet and the file has no "name" — ASC needs one to create it; skipped`);
    } else {
      info(`appInfo${tag}: ${c.green('creating')} (${Object.keys(appInfo).join(', ')})`);
      if (!dryRun) {
        const r = await ensureAppInfoLocalization(a, rec.id, locale, appInfo);
        if (!r) warn(`${locale}: no editable appInfo — app-level fields skipped`);
      }
    }
  }
  if (hasVersionWork) {
    // Push version + review metadata to the editable version of EVERY platform
    // the app ships on (iOS / macOS / tvOS), creating the draft per platform
    // when --create-version is given. (Previously only the first editable
    // platform — effectively iOS — was updated, leaving macOS/tvOS stale.)
    const platforms = platform ? [platform] : await appPlatforms(a, rec.id);
    let any = false;
    for (const plat of platforms) {
      const ver = await editableVersion(a, rec.id, plat, { create: createVersion });
      if (!ver) { warn(`${plat}: no editable version (pass --create-version <x>) — skipped`); continue; }
      any = true;
      // Warnings were printed once above; the per-platform ones only differ
      // for an over-long override, which toAscAttrs names by section.
      const perPlat = toAscAttrs(fields, { locale, platform: plat });
      perPlat.warnings.filter((w) => !warnings.includes(w)).forEach(warn);
      const { version, review, overrides } = perPlat;
      if (overrides.length) info(`${plat}: using ${overrides.join(', ')}`);
      if (Object.keys(review).length && review.demoAccountName) review.demoAccountRequired = true;
      if (Object.keys(version).length) {
        let loc = await versionLocalization(a, ver.id, locale);
        // Missing en-US is a real problem (ASC creates it with the version).
        // A missing translation is just a locale that hasn't been opened yet —
        // create it, which is how a new language joins a live listing.
        if (!loc && locale !== SOURCE_LOCALE) {
          if (!version.description) {
            warn(`${plat}: ${locale} localization doesn't exist and the file has no "description" — ASC needs one to create it; skipped`);
          } else {
            info(`${plat} ${ver.attributes.versionString}${tag}: ${c.green('creating')} (${Object.keys(version).join(', ')})`);
            if (!dryRun) {
              // whatsNew can't be set on a first release — same 409 as below.
              const { whatsNew, ...rest } = version;
              try { loc = await createVersionLocalization(a, ver.id, locale, version); }
              catch (e) {
                if (/whatsNew/.test(e.message)) { loc = await createVersionLocalization(a, ver.id, locale, rest); warn(`${plat} ${locale}: whatsNew not accepted on this version — created without it`); }
                else throw e;
              }
            }
            continue;
          }
        }
        if (!loc) warn(`${plat} ${ver.attributes.versionString}: no ${locale} version localization — ${Object.keys(version).join(', ')} skipped`);
        else info(`${plat} ${ver.attributes.versionString}${tag}: ${Object.keys(version).join(', ')}`);
        if (!dryRun && loc) {
          try {
            await patchVersionLocalization(a, loc.id, version);
          } catch (e) {
            // "What's New" can't be set on a first release (no prior version);
            // ASC 409s the whole PATCH. Drop it and push the rest.
            if (/whatsNew/.test(e.message) && 'whatsNew' in version) {
              const { whatsNew, ...rest } = version;
              warn(`${plat}: whatsNew isn't editable on this version (first release) — pushing the rest`);
              if (Object.keys(rest).length) await patchVersionLocalization(a, loc.id, rest);
            } else throw e;
          }
        }
      }
      if (Object.keys(review).length) {
        info(`${plat} review: ${Object.keys(review).join(', ')}`);
        if (!dryRun) await upsertReviewDetail(a, ver.id, review);
      }
    }
    if (!any) warn(`no editable version on any platform (pass --create-version <x>) — version/review metadata skipped`);
  }
  ok(dryRun ? `dry-run complete${tag} (no changes)` : `metadata synced${tag}`);
}

// Pull the CURRENT App Store metadata from ASC into appstore-metadata.md so the
// file reflects reality before you ever push. Safe initialization.
async function cmdMetaPull(name, { locale = 'en-US' } = {}) {
  const { a } = await api();
  const app = findApp(await loadConfig(), name);
  step(`pull metadata ← App Store Connect (${app.name})`);
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) throw new Error(`${app.bundleId} not found in App Store Connect (not submitted yet?)`);
  const vals = {};
  // Reading, not writing — the live appInfo is fine here (editableOnly: false).
  const ail = await appInfoLocalization(a, rec.id, locale, { editableOnly: false });
  if (ail) { const at = ail.loc.attributes; vals.name = at.name; vals.subtitle = at.subtitle; vals.privacy_policy_url = at.privacyPolicyUrl; }
  else warn(`no ${locale} appInfo localization — name/subtitle not pulled`);
  // Prefer an editable draft; else read from the latest live version so released
  // apps still get their full description/keywords pulled into the markdown.
  let rv = await pickEditable(a, rec.id);
  if (!rv) {
    for (const platform of ['IOS', 'MAC_OS', 'TV_OS']) {
      const r = await a.get(`/v1/apps/${rec.id}/appStoreVersions?filter[platform]=${platform}&limit=1&fields[appStoreVersions]=versionString,appStoreState`);
      if (r.data?.[0]) { rv = { platform, version: r.data[0] }; break; }
    }
  }
  if (rv) {
    info(`version: ${rv.platform} ${rv.version.attributes.versionString} (${rv.version.attributes.appStoreState})`);
    const loc = await versionLocalization(a, rv.version.id, locale);
    if (loc) { const at = loc.attributes; vals.description = at.description; vals.keywords = at.keywords; vals.promotional_text = at.promotionalText; vals.whats_new = at.whatsNew; vals.marketing_url = at.marketingUrl; vals.support_url = at.supportUrl; }
    else warn(`no ${locale} localization on ${rv.platform} ${rv.version.attributes.versionString} — version fields not pulled`);
  } else warn(`no version on any platform — pulled app-level fields only`);
  // render MD in the canonical field order
  const order = ['name', 'subtitle', 'description', 'keywords', 'promotional_text', 'whats_new', 'marketing_url', 'support_url', 'privacy_policy_url'];
  const suffix = locale === SOURCE_LOCALE ? '' : ` (${localeName(locale)})`;
  const cmd = locale === SOURCE_LOCALE ? `rocket meta ${app.name}` : `rocket meta ${app.name} --locale ${locale}`;
  let md = `# ${app.name} — App Store metadata${suffix}\n\n<!-- Pulled from App Store Connect. Edit, then: ${cmd} -->\n`;
  for (const k of order) if (vals[k] != null && vals[k] !== '') md += `\n## ${k}\n${vals[k]}\n`;
  const mdPath = locale === SOURCE_LOCALE ? join(app.dir, 'appstore-metadata.md') : metadataWritePathFor(app, locale);
  // Store-policy sections (`## availability`, `## price`) are not listing copy
  // and never come from ASC — carry them over from the file being replaced.
  if (locale === SOURCE_LOCALE && existsSync(mdPath)) {
    const priorMd = await readFile(mdPath, 'utf8');
    // App Review sections and per-platform overrides aren't pulled either (the
    // pull reads one platform's listing), so they carry over too — raw, with
    // their comments, exactly as written.
    const priorSections = sectionsOf(priorMd);
    const kept = Object.keys(priorSections).filter((k) =>
      FIELDS[k]?.target === 'review' || splitPlatformKey(k));
    for (const k of kept) md += `\n## ${k}\n${priorSections[k]}\n`;
    if (kept.length) info(`kept review/platform sections: ${kept.join(', ')}`);
    const prior = parsePolicy(priorMd);
    for (const k of POLICY_FIELDS) if (prior[k]) md += `\n## ${k}\n${prior[k]}\n`;
    if (Object.keys(prior).length) info(`kept policy sections: ${Object.keys(prior).join(', ')}`);
  }
  await writeFile(mdPath, md);
  ok(`wrote ${mdPath} (${Object.values(vals).filter(Boolean).length} fields)`);
}

// ---- localization ---------------------------------------------------------
// `rocket loc …` — the coverage + translation half of metadata. See
// docs/localization.md. Translation drafts go through the same AI layer as
// --draft-whatsnew and are equally never auto-pushed: they land in a file.

// Per app: what en-US says, and how far behind each translation is.
async function locScan(app) {
  const srcPath = metadataPathFor(app, SOURCE_LOCALE);
  if (!srcPath) return null;
  const srcMd = await readFile(srcPath, 'utf8');
  const sourceFields = parseMetadata(srcMd);
  const locales = {};
  for (const l of localesOnDisk(app)) {
    if (l === SOURCE_LOCALE) continue;
    const md = await readFile(metadataPathFor(app, l), 'utf8');
    locales[l] = localeDrift(sourceFields, md);
  }
  return { srcPath, sourceFields, locales };
}

async function cmdLocStatus(name, { locale } = {}) {
  const cfg = await loadConfig();
  const apps = name ? [findApp(cfg, name)] : (cfg?.apps || []);
  const wanted = locale ? resolveLocales(locale) : BIG8;
  console.log(c.rust(c.bold('\n🦝 localization coverage\n')));
  console.log(`  ${c.dim('app'.padEnd(14))}${wanted.map((l) => c.dim(l.padEnd(9))).join('')}`);
  let missingTotal = 0, staleTotal = 0;
  for (const app of apps) {
    const scan = await locScan(app);
    if (!scan) { console.log(`  ${app.name.padEnd(14)}${c.dim('no appstore-metadata.md')}`); continue; }
    const excluded = (await loadLocConfig(dirname(scan.srcPath))).excludeLocales;
    const cells = wanted.map((l) => {
      if (excluded.includes(l)) return c.dim('n/a'.padEnd(9));
      const d = scan.locales[l];
      if (!d) { missingTotal++; return c.red('—'.padEnd(9)); }
      if (d.missing.length) { missingTotal++; return c.yellow(`${d.translated.length}/${d.translated.length + d.missing.length + d.stale.length}`.padEnd(9)); }
      if (d.stale.length) { staleTotal++; return c.yellow(`${d.stale.length} stale`.padEnd(9)); }
      return c.green('✓'.padEnd(9));
    });
    console.log(`  ${app.name.padEnd(14)}${cells.join('')}`);
  }
  console.log(c.dim(`\n  ✓ = every translatable field current · N stale = en-US changed since translating · — = not started`));
  console.log(c.dim(`  ${missingTotal} app/locale pairs not started · ${staleTotal} stale\n`));
}

async function cmdLocTranslate(name, { locale, provider, force = false, critique = false } = {}) {
  if (!name) { err('usage: rocket loc translate <app> --locale <zh-Hans|big8|…>'); process.exit(1); }
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  const p = resolveProvider(cfg, provider);
  if (p === 'none') { err('no AI provider configured — run `rocket setup` and pick apple or claude (see docs/ai.md)'); process.exit(1); }
  const targets = resolveLocales(locale || 'big8').filter((l) => l !== SOURCE_LOCALE);
  if (!targets.length) { err('nothing to translate: --locale must name a non-English locale (or big8)'); process.exit(1); }

  const scan = await locScan(app);
  if (!scan) { err(`no appstore-metadata.md for ${app.name}`); process.exit(1); }
  const locCfg = await loadLocConfig(dirname(scan.srcPath));
  const glossary = locCfg.glossary;

  // A locale this app can't ship into is not a gap to fill — translating it
  // advertises the app to a storefront it isn't available in.
  const blocked = targets.filter((l) => locCfg.excludeLocales.includes(l));
  if (blocked.length) {
    warn(`${app.name}: skipping ${blocked.join(', ')}${locCfg.excludeReason ? ` — ${locCfg.excludeReason}` : ''}`);
  }
  for (const loc of targets.filter((l) => !locCfg.excludeLocales.includes(l))) {
    step(`translate ${app.name} → ${localeName(loc)} ${c.dim(`(${p})`)}`);
    const existingPath = metadataPathFor(app, loc);
    const existing = existingPath ? parseMetadata(await readFile(existingPath, 'utf8')) : {};
    const drift = scan.locales[loc] || { missing: TRANSLATABLE, stale: [], translated: [] };
    const todo = force ? TRANSLATABLE.filter((k) => scan.sourceFields[k]) : [...drift.missing, ...drift.stale];
    if (!todo.length) { ok(`${loc}: already current — nothing to translate (use --force to redo)`); continue; }

    const out = { ...existing };
    const hashes = {};
    for (const key of TRANSLATABLE) if (scan.sourceFields[key]) hashes[key] = sourceHash(scan.sourceFields[key]);
    for (const key of COPIED) if (scan.sourceFields[key]) out[key] = scan.sourceFields[key];

    for (const field of todo) {
      const source = scan.sourceFields[field];
      if (!source) continue;
      const { instructions, prompt } = buildTranslatePrompt({
        app: app.name, locale: loc, field, source, glossary,
        priorTranslation: drift.stale.includes(field) ? existing[field] : null,
      });
      const max = FIELDS[field]?.max;
      let text;
      try {
        text = aiComplete(prompt, { instructions, provider: p, log: (m) => info(c.dim(m)) }).trim();
      } catch (e) { warn(`${loc} ${field}: ${e.message}`); continue; }
      if (!text) { warn(`${loc} ${field}: empty response — skipped`); continue; }

      // Retry on overflow rather than shipping a field ASC will truncate
      // mid-word. Models routinely blow the 30-char subtitle cap on the first
      // pass (German came back 93 chars for a 30-char field), and telling them
      // the actual overage is what fixes it — restating the limit is not.
      for (let attempt = 0; max && text.length > max && attempt < 2; attempt++) {
        warn(`${loc} ${field}: ${text.length} chars > ${max} — retrying shorter (${attempt + 1}/2)`);
        const retry = [
          prompt,
          '',
          `Your previous attempt was ${text.length} characters — ${text.length - max} too many:`,
          text,
          `Rewrite it to fit in ${max} characters. Keep the meaning and the natural phrasing; cut words, do not truncate.`,
          `Count the characters before answering. Output ONLY the shortened ${localeName(loc)} text.`,
        ].join('\n');
        try {
          const shorter = aiComplete(retry, { instructions, provider: p }).trim();
          if (shorter && shorter.length <= text.length) text = shorter;
        } catch { break; }
      }

      const problems = lintTranslation(source, text, { field, glossary });
      if (max && text.length > max) problems.push(`${text.length} chars, ASC max ${max} — STILL over after retries, trim by hand`);
      problems.forEach((pr) => warn(`${loc} ${field}: ${pr}`));
      if (critique) {
        const cq = buildCritiquePrompt({ app: app.name, locale: loc, field, source, translation: text, glossary });
        try {
          const verdict = aiComplete(cq.prompt, { instructions: cq.instructions, provider: p }).trim();
          const first = verdict.split('\n')[0];
          if (/VERDICT:\s*ok/i.test(first)) info(c.dim(`  ${field}: ${first}`));
          else warn(`${loc} ${field}: ${verdict.split('\n').slice(0, 3).join(' ')}`);
        } catch { /* critique is advisory */ }
      }
      out[field] = text;
      info(`${field} ${c.dim(`${source.length} → ${text.length} chars`)}`);
    }

    const md = renderLocaleFile({ app: app.name, locale: loc, fields: out, hashes, provider: p });
    const outPath = existingPath || metadataWritePathFor(app, loc);
    await writeFile(outPath, md);
    ok(`wrote ${outPath} ${c.dim(`(${todo.length} field${todo.length === 1 ? '' : 's'})`)}`);
  }
  console.log(c.dim(`\n  Review the files, then push: ${c.bold(`rocket meta ${app.name} --locale all`)}\n`));
}

async function cmdLocLint(name) {
  const cfg = await loadConfig();
  const apps = name ? [findApp(cfg, name)] : (cfg?.apps || []);
  let problems = 0;
  for (const app of apps) {
    const scan = await locScan(app);
    if (!scan) continue;
    const glossary = await loadGlossary(dirname(scan.srcPath));
    for (const [loc, drift] of Object.entries(scan.locales)) {
      const fields = parseMetadata(await readFile(metadataPathFor(app, loc), 'utf8'));
      for (const field of TRANSLATABLE) {
        if (!fields[field] || !scan.sourceFields[field]) continue;
        const found = lintTranslation(scan.sourceFields[field], fields[field], { field, glossary });
        const max = FIELDS[field]?.max;
        if (max && fields[field].length > max) found.push(`${fields[field].length} chars, ASC max ${max}`);
        for (const pr of found) { warn(`${app.name} ${loc} ${field}: ${pr}`); problems++; }
      }
      if (drift.stale.length) { warn(`${app.name} ${loc}: ${drift.stale.join(', ')} stale (en-US changed)`); problems++; }
    }
  }
  if (!problems) ok('no localization problems found');
  else console.log(c.dim(`\n  ${problems} problem${problems === 1 ? '' : 's'} — fix the files, or re-run: rocket loc translate <app> --locale <l>\n`));
  return problems === 0;
}

async function cmdInitMeta(name) {
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  const mdPath = join(app.dir, 'appstore-metadata.md');
  if (existsSync(mdPath)) { warn(`${mdPath} already exists`); return; }
  await writeFile(mdPath, TEMPLATE.replaceAll('{{APP}}', app.name));
  ok(`scaffolded ${mdPath} — fill it in, then: ${c.bold(`rocket meta ${app.name}`)}`);
}

// ---- AI features (optional — see docs/ai.md) -------------------------------
// Everything below produces DRAFTS for human review. Nothing AI-generated is
// ever pushed to App Store Connect by Rocket itself.

// `rocket ai "<prompt>"` — raw passthrough to the configured provider, for
// scripting. Response text only on stdout; everything else on stderr.
async function cmdAi(prompt, { instructions, provider } = {}) {
  if (!prompt) { err('usage: rocket ai "<prompt>" [--instructions <text>] [--provider apple|claude]'); process.exit(1); }
  const p = resolveProvider(await loadConfig(), provider);
  console.log(aiComplete(prompt, { instructions, provider: p, log: (m) => console.error(`  ${m}`) }));
}

// Best-effort: an OLDER whats_new from the metadata file's git history, used
// as a second style example. Silently returns null when there's no repo/history.
function priorWhatsNewFromGit(mdPath, current) {
  try {
    const dir = dirname(mdPath);
    const o = (args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 8 << 20 });
    const rel = o(['ls-files', '--full-name', '--', mdPath]).stdout.trim();
    if (!rel) return null;
    const revs = o(['log', '-n', '12', '--format=%H', '--', mdPath]).stdout.trim().split('\n').filter(Boolean);
    for (const rev of revs) {
      const r = o(['show', `${rev}:${rel}`]);
      if (r.status !== 0) continue;
      const w = parseMetadata(r.stdout).whats_new?.trim();
      if (w && w !== (current || '').trim()) return w;
    }
  } catch { /* best-effort only */ }
  return null;
}

// Replace one `## <key>` section's body in appstore-metadata.md, leaving the
// rest of the file byte-for-byte intact.
function replaceMetaSection(md, key, body) {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => new RegExp(`^##\\s+${key}\\s*$`, 'i').test(l));
  if (start < 0) return md.trimEnd() + `\n\n## ${key}\n${body}\n`;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^##\s+/.test(lines[i])) { end = i; break; }
  const out = [...lines.slice(0, start + 1), body, ''];
  if (end < lines.length) out.push(...lines.slice(end));
  return out.join('\n').replace(/\n{3,}$/, '\n');
}

// `rocket meta <app> --draft-whatsnew [--write]` — CHANGELOG → AI → a draft
// whats_new in the voice of the app's prior entries. Prints the draft + a
// unified diff vs the current whats_new; --write updates the FILE only (the
// user still reviews and runs `rocket meta <app>` to push).
async function cmdDraftWhatsnew(name, { write, provider } = {}) {
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  const mdPath = metadataPathFor(app);
  if (!mdPath) { err(`no appstore-metadata.md for ${app.name}. Run: ${c.bold(`rocket init-meta ${app.name}`)}`); process.exit(1); }
  const fields = await loadMetadata(mdPath);
  const current = (fields.whats_new || '').trim();
  const log = latestChangelog([app.dir, join(APPS_ROOT, app.name)]);
  step(`draft what's-new · ${app.name} ${c.dim(`(${log.path.split('/').pop()} → ${log.version})`)}`);
  quip(pick(quips.meta));
  const examples = [current, priorWhatsNewFromGit(mdPath, current)].filter(Boolean);
  if (!examples.length) warn('no prior whats_new found to use as a style example — tone may drift');
  const { instructions, prompt } = buildWhatsNewPrompt({ app: app.name, changelog: log.text, examples });
  const p = resolveProvider(cfg, provider);
  info(`provider: ${p}`);
  const draft = aiComplete(prompt, { instructions, provider: p, log: info });
  const words = draft.split(/\s+/).filter(Boolean).length;
  if (words > 170) warn(`draft is ${words} words (asked for ≤170) — trim before pushing`);

  console.log(`\n${c.bold('— draft whats_new ' + '—'.repeat(46))}\n${draft}\n${c.bold('—'.repeat(64))}\n`);

  // unified diff vs the current section (plain `diff -u`, zero deps)
  const { tmpdir } = await import('node:os');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const scratch = mkdtempSync(join(tmpdir(), 'rocket-whatsnew-'));
  const a = join(scratch, 'current');
  const b = join(scratch, 'draft');
  await writeFile(a, current + '\n');
  await writeFile(b, draft + '\n');
  const d = spawnSync('diff', ['-u', '--label', 'whats_new (current)', '--label', 'whats_new (draft)', a, b], { encoding: 'utf8' });
  rmSync(scratch, { recursive: true, force: true });
  if (d.status === 0) info('draft is identical to the current whats_new');
  else console.log(d.stdout.trimEnd());

  if (write) {
    const md = await readFile(mdPath, 'utf8');
    await writeFile(mdPath, replaceMetaSection(md, 'whats_new', draft));
    ok(`whats_new updated in ${mdPath}`);
    info(`review it, then push with: ${c.bold(`rocket meta ${app.name}`)}`);
  } else {
    info(`happy with it? write it to the file: ${c.bold(`rocket meta ${app.name} --draft-whatsnew --write`)}`);
  }
}

// Strip code fences / chatter around a JSON answer (small models love fences).
function parseLooseJson(raw) {
  let s = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const first = s.indexOf('{'); const last = s.lastIndexOf('}');
  if (first < 0 || last < first) throw new Error('no JSON object in the AI response');
  return JSON.parse(s.slice(first, last + 1));
}

// Shape check against the QA harness schema (docs/qa.md). Returns problems.
function validateChecklistDraft(d) {
  const probs = [];
  if (!d || typeof d !== 'object' || Array.isArray(d)) return ['not a JSON object'];
  if (typeof d.app !== 'string' || !d.app) probs.push('missing "app"');
  if (!Array.isArray(d.sections) || !d.sections.length) { probs.push('missing non-empty "sections"'); return probs; }
  const ids = new Set();
  d.sections.forEach((s, si) => {
    if (typeof s.title !== 'string' || !s.title) probs.push(`sections[${si}]: missing "title"`);
    if (!Array.isArray(s.items) || !s.items.length) { probs.push(`sections[${si}]: missing non-empty "items"`); return; }
    s.items.forEach((it, ii) => {
      const at = `sections[${si}].items[${ii}]`;
      if (typeof it.id !== 'string' || !it.id) probs.push(`${at}: missing "id"`);
      else if (ids.has(it.id)) probs.push(`${at}: duplicate id "${it.id}"`);
      else ids.add(it.id);
      if (typeof it.title !== 'string' || !it.title) probs.push(`${at}: missing "title"`);
      if (!Array.isArray(it.steps) || !it.steps.length || it.steps.some((x) => typeof x !== 'string')) probs.push(`${at}: "steps" must be a non-empty string array`);
      if (typeof it.expected !== 'string' || !it.expected) probs.push(`${at}: missing "expected"`);
      if ('minBuild' in it && typeof it.minBuild !== 'number' && typeof it.minBuild !== 'string') probs.push(`${at}: "minBuild" must be a number or string`);
    });
  });
  return probs;
}

// `rocket qa author <app> [--round <r>]` — CHANGELOG → AI → draft checklist
// items in the harness schema. Writes <app>.draft.json next to the round
// (NEVER the real <app>.json — you review and merge by hand) + stdout.
async function cmdQaAuthor(name, { round, provider } = {}) {
  if (!name) { err('usage: rocket qa author <app> [--round <r>] [--provider apple|claude]'); process.exit(1); }
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  const checklistsDir = join(__dir, 'qa', 'checklists');
  const rounds = existsSync(checklistsDir)
    ? (await import('node:fs')).readdirSync(checklistsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
    : [];
  // Never draft into the bundled example round unless it is the only one.
  const r = round || rounds.filter((n) => n !== 'example').pop() || rounds[0];
  if (!r) { err(`no QA rounds under ${checklistsDir} — create one first (see docs/qa.md)`); process.exit(1); }
  const roundDir = join(checklistsDir, r);
  if (!existsSync(roundDir)) { err(`no such round: ${r} (expected ${roundDir})`); process.exit(1); }

  const slug = app.name.toLowerCase().replace(/\s+/g, '-');
  const idPrefix = app.name.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const log = latestChangelog([app.dir, join(APPS_ROOT, app.name)]);
  const version = log.version === 'unreleased' ? 'TBD' : log.version;
  step(`author QA draft · ${app.name} → round ${r} ${c.dim(`(${log.path.split('/').pop()} → ${version})`)}`);
  quip(pick(quips.start));

  const p = resolveProvider(cfg, provider);
  info(`provider: ${p}`);
  const { instructions, prompt } = buildQaChecklistPrompt({ app: app.name, version, changelog: log.text, idPrefix });
  const raw = aiComplete(prompt, { instructions, provider: p, log: info });
  let draft;
  try { draft = parseLooseJson(raw); }
  catch (e) { err(`AI did not return valid JSON (${e.message}). Raw response:\n${raw}`); process.exit(1); }
  const probs = validateChecklistDraft(draft);
  if (probs.length) {
    err(`draft fails the checklist schema:\n  - ${probs.join('\n  - ')}\nRaw response:\n${raw}`);
    process.exit(1);
  }

  const out = JSON.stringify(draft, null, 2) + '\n';
  console.log('\n' + out.trimEnd() + '\n');
  const draftPath = join(roundDir, `${slug}.draft.json`);
  await writeFile(draftPath, out);
  const items = draft.sections.reduce((n, s) => n + s.items.length, 0);
  ok(`draft written → ${draftPath} (${draft.sections.length} sections, ${items} items)`);
  info(`it's a DRAFT: review + merge into ${c.bold(`${slug}.json`)} yourself — the harness ignores *.draft.json`);
}

// Prefer an app's OWN release script (its signing/targets are tuned for it —
// e.g. Blip's sandboxed BlipAppStore needs automatic signing) before the shared CI.
function buildScriptFor(app) {
  for (const rel of ['Scripts/asc-upload.sh', 'scripts/asc-upload.sh', 'Scripts/local-ci-archive.sh', 'scripts/local-ci-archive.sh']) {
    const p = join(app.dir, rel);
    if (existsSync(p)) return { path: p, own: true };
  }
  return { path: join(SHARED, 'local-ci-archive.sh'), own: false };
}

// Scaffold .local-screenshots.conf from an app's discovered .monkr frames + a
// capture script. The filename picks the rawKey (and a fallback type); the
// .monkr `canvasSize` picks the ASC display type — a 1320×2868 iPhone canvas is
// APP_IPHONE_67, a 1284×2778 one APP_IPHONE_65. Labelling every iPhone canvas
// APP_IPHONE_65 gets uploads rejected with IMAGE_INCORRECT_DIMENSIONS.
const DISPLAY_FOR = [
  [/iphone/i, 'iphone-6.9', 'APP_IPHONE_65'],
  [/ipad/i, 'ipad-13', 'APP_IPAD_PRO_3GEN_129'],
  [/(mac|desktop)/i, 'mac', 'APP_DESKTOP'],
  [/(tv|appletv)/i, 'appletv', 'APP_APPLE_TV'],
  // Watch: Monkr frames apple-watch-ultra-49mm (ASC 410x502) and
  // apple-watch-series-10-46mm (ASC 416x496). Ultra must match first.
  [/ultra/i, 'watch-ultra-49mm', 'APP_WATCH_ULTRA'],
  [/watch/i, 'watch-46mm', 'APP_WATCH_SERIES_10'],
];
// The ASC slot a .monkr design renders into: its canvasSize, resolved through
// the same table the uploader enforces (lib/display-types.mjs), in the family
// the filename implies (imessage-* → IMESSAGE_APP_*). Falls back to the
// filename's default when the canvas is unreadable or matches no slot.
async function displayTypeForMonkr(path, base, fallback) {
  try {
    const { canvasSize } = JSON.parse(await readFile(path, 'utf8'));
    const w = Number(canvasSize?.width), h = Number(canvasSize?.height);
    if (!w || !h) return fallback;
    const imessage = /imessage/i.test(base);
    const pick = typesForSize(w, h).find((t) => t.startsWith('IMESSAGE_') === imessage);
    if (pick) return pick;
    const panel = explainPanel(w, h);
    warn(`${base}: ${w}×${h} canvas matches no App Store display type — scaffolding ${fallback};`
      + (panel || ' re-size the canvas before uploading'));
  } catch { /* unreadable .monkr: keep the filename default */ }
  return fallback;
}

// The generated conf is `source`d later, so repo-derived values must stay literal.
const shellQuote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

async function cmdInitShots(name) {
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  const confPath = join(app.dir, '.local-screenshots.conf');
  if (existsSync(confPath)) { warn(`${app.name}: .local-screenshots.conf already exists`); return; }
  // find .monkr files (relative to app.dir)
  const out = spawnSync('find', [app.dir, '-maxdepth', '5', '-name', '*.monkr', '-not', '-path', '*/.build*'])
    .stdout.toString().trim();
  const monkrs = out ? out.split('\n') : [];
  if (!monkrs.length) { warn(`${app.name}: no .monkr frames found — skipping`); return; }
  // find a capture script
  let cap = '';
  for (const c2 of ['Tools/capture_screenshots.sh', 'scripts/capture_screenshots.sh', 'Tools/screenshots.sh']) {
    if (existsSync(join(app.dir, c2))) { cap = './' + c2; break; }
  }
  const rel = (p) => p.replace(app.dir + '/', '');
  const devices = [];
  for (const m of monkrs) {
    const base = m.split('/').pop();
    const match = DISPLAY_FOR.find(([re]) => re.test(base));
    if (!match) continue;
    devices.push(`  ${shellQuote(`${match[1]}|${rel(m)}|${await displayTypeForMonkr(m, base, match[2])}`)}`);
  }
  if (!devices.length) { warn(`${app.name}: couldn't map any .monkr to a display type`); return; }
  const conf = `# Rocket screenshots config (rocket init-shots)\n`
    + `CAPTURE_CMD="${cap || './Tools/capture_screenshots.sh'}"\n`
    + `SCREENSHOTS_DIR="screenshots"\n`
    + `BUNDLE_ID=${shellQuote(app.bundleId)}\n`
    + `DEVICES=(\n${devices.join('\n')}\n)\n`;
  await writeFile(confPath, conf);
  ok(`${app.name}: wrote .local-screenshots.conf (${devices.length} device(s))${cap ? '' : c.yellow(' — no capture script found, set CAPTURE_CMD')}`);
}

async function cmdBuild(name, { forceLocal = false } = {}) {
  const { cfg } = await needConfig();
  const app = findApp(await loadConfig(), name);
  // pipeline: "xcodecloud" (per-app in config.json) means Xcode Cloud builds
  // on every push to main and uploads with its own build counter — skip the
  // local archive so two pipelines don't race (rocket submit attaches the
  // newest upload). `rocket build <app> --local` is the escape hatch for
  // when Xcode Cloud hits its build-hour limits.
  if (app.pipeline === 'xcodecloud' && !forceLocal) {
    step(`build ${app.name} ${c.dim('(pipeline: Xcode Cloud)')}`);
    info('Xcode Cloud builds on push — make sure main is pushed.');
    info('`rocket submit` will wait for and attach the newest upload.');
    info(c.dim('Use `rocket build ' + app.name + ' --local` to force a local archive.'));
    ok('skipping local archive');
    return;
  }
  const bs = buildScriptFor(app);
  step(`build + upload ${app.name} ${c.dim(bs.own ? '(own script)' : '(shared CI)')}`);
  quip(pick(quips.build));
  const env = { ...process.env, ASC_API_KEY_ID: cfg.ascKeyId, ASC_API_ISSUER_ID: cfg.ascIssuerId, ASC_API_KEY_PATH: resolveKeyPath(cfg) };
  const code = await sh('zsh', [bs.path], { cwd: app.dir, env });
  if (code !== 0) { err('build/upload failed'); process.exit(code); }
  ok('build uploaded');
}

// Audit each app's Rocket feature parity (filesystem checks; ASC state optional).
async function cmdParity(name, { all, live } = {}) {
  const cfg = await loadConfig();
  if (!cfg?.apps?.length) { err('no apps — run `rocket setup`'); process.exit(1); }
  const apps = all || !name ? cfg.apps : [findApp(cfg, name)];
  const mark = (b) => (b ? c.green('✓') : c.red('·'));
  let a = null;
  if (live) { const r = await api(); a = r.a; }
  console.log(c.rust(c.bold('\n🦝 Rocket parity\n')));
  console.log(c.dim('  app               meta shots monkr mode  build   ' + (live ? 'asc' : '')));
  for (const app of apps) {
    const has = (rel) => existsSync(join(app.dir, rel)) || existsSync(join(APPS_ROOT, app.name, rel));
    const meta = has('appstore-metadata.md');
    const shots = has('.local-screenshots.conf');
    const monkr = globHasMonkr(app.dir);
    const mode = grepMode(app.dir);
    const bs = buildScriptFor(app);
    let asc = '';
    if (live && a) {
      try { const rec = await resolveApp(a, app.bundleId); asc = rec ? (await pickEditable(a, rec.id) ? c.green('editable') : c.dim('live')) : c.red('none'); } catch { asc = c.red('err'); }
    }
    console.log(`  ${app.name.padEnd(16)}  ${mark(meta)}    ${mark(shots)}     ${mark(monkr)}     ${mark(mode)}    ${bs.own ? c.green('own') : c.dim('shared')}  ${asc}`);
  }
  console.log(c.dim('\n  meta=appstore-metadata.md  shots=.local-screenshots.conf  monkr=device frame  mode=gated screenshot flag  build=release script\n'));
}

import { spawnSync } from 'node:child_process';
// Argument arrays only: app directory names are untrusted.
function hasOutput(cmd, args) {
  try { return !!spawnSync(cmd, args, { maxBuffer: 1 << 20 }).stdout.toString().trim(); } catch { return false; }
}
function globHasMonkr(dir) {
  return hasOutput('find', [dir, '-maxdepth', '5', '-name', '*.monkr', '-not', '-path', '*/.build*', '-not', '-path', '*/DerivedData/*']);
}
function grepMode(dir) {
  const skip = ['.build', '.build-ios-shots', '.build-mac-shots', '.build-tv-shots', '.build-watch-shots', 'DerivedData'];
  return hasOutput('grep', ['-rIlE', '--include=*.swift', ...skip.map((d) => `--exclude-dir=${d}`), '-e', 'ScreenshotMode|ScreenshotScene', '--', dir]);
}

async function cmdShots(name, { upload }) {
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  step(`screenshots ${app.name} ${upload ? '' : c.dim('(review — no upload)')}`);
  quip(pick(quips.shots));
  // Prefer the app's own scripts/update-screenshots.sh, else the shared one.
  const local = join(app.dir, 'scripts', 'update-screenshots.sh');
  const env = { ...process.env, ASC_API_KEY_ID: cfg.ascKeyId, ASC_API_ISSUER_ID: cfg.ascIssuerId, ASC_API_KEY_PATH: resolveKeyPath(cfg) };
  if (!env.MONKR_DIR && cfg.monkrDir) env.MONKR_DIR = cfg.monkrDir;
  const args = upload ? [] : ['--no-upload'];
  const code = existsSync(local)
    ? await sh('zsh', [local, ...args], { cwd: app.dir, env })
    : await sh('zsh', [join(SHARED, 'update-screenshots.sh'), ...args], { cwd: app.dir, env });
  if (code !== 0) { err('screenshots failed'); process.exit(code); }
  ok(upload ? 'screenshots uploaded' : 'screenshots framed (review)');
}

// OS 27 Creative Assets (product page header / search results / universal).
// Renderer: _shared/creative-assets (see docs/creative-assets.md). Upload is
// stubbed until Apple ships the Asset Library endpoints in the ASC API —
// `--probe` re-checks the published OpenAPI spec for them.
async function cmdAssets(name, { all, generate, init, probe, upload, sheet, locale, dryRun } = {}) {
  if (probe) {
    step('probe ASC API for Asset Library endpoints');
    const { version, hits, pathCount } = await probeAssetLibrary();
    if (hits.length) {
      ok(`spec ${version}: creative-asset endpoints are HERE → ${hits.join(', ')}`);
      info('upload: rocket assets <app> --upload [--locale <l>|all] [--dry-run]');
    } else {
      warn(`spec ${version} (${pathCount} paths): no creative-asset / Asset Library endpoints yet`);
      info('until then: App Store Connect → app → Asset Library (web) is the only upload path');
    }
    return;
  }
  const cfg = await loadConfig();
  const apps = all || !name ? cfg.apps.filter((a) => !creativeSkip(cfg).has(a.name)) : [findApp(cfg, name)];
  if (init) {
    if (apps.length !== 1) { err('usage: rocket assets <app> --init'); process.exit(1); }
    const dir = join(apps[0].dir, 'appstore-creative');
    const p = join(dir, 'creative.json');
    if (existsSync(p)) { warn(`${apps[0].name}: creative.json already exists`); return; }
    await sh('mkdir', ['-p', dir]);
    await writeFile(p, JSON.stringify({ title: apps[0].name, tagline: '', accent: '', theme: 'dark' }, null, 2) + '\n');
    ok(`${apps[0].name}: wrote appstore-creative/creative.json — edit, then rocket assets ${apps[0].name} --generate`);
    return;
  }
  if (generate) {
    step(`generate creative assets ${all || !name ? '(all apps)' : apps[0].name}`);
    quip(pick(quips.shots));
    const args = [join(SHARED, 'creative-assets', 'render.mjs'),
      ...(all || !name ? ['--all'] : ['--app', apps[0].name]),
      ...(sheet ? ['--sheet'] : []), ...(locale ? ['--locale', locale] : [])];
    const code = await sh('node', args);
    if (code !== 0) { err('render failed'); process.exit(code); }
  }
  if (upload) {
    const { a } = await api();
    for (const app of apps) {
      step(`upload creative assets · ${app.name}${dryRun ? ' (dry run)' : ''}`);
      const rec = await resolveApp(a, app.bundleId);
      if (!rec) { warn(`${app.name}: not in App Store Connect`); continue; }
      // placements attach to a version localization: the editable version if
      // there is one, else the newest iOS version
      let ver = await editableVersion(a, rec.id, 'IOS');
      if (!ver) {
        const vs = await a.get(`/v1/apps/${rec.id}/appStoreVersions?filter[platform]=IOS&limit=1&fields[appStoreVersions]=versionString,appStoreState`);
        ver = vs.data?.[0];
      }
      if (!ver) { warn(`${app.name}: no iOS version`); continue; }
      info(`version ${ver.attributes.versionString} (${ver.attributes.appStoreState})`);
      const locs = (await a.get(`/v1/appStoreVersions/${ver.id}/appStoreVersionLocalizations?limit=50`)).data || [];
      const locMap = Object.fromEntries(locs.map((l) => [l.attributes.locale, l.id]));
      const want = locale && locale !== 'all' ? locale.split(',') : [...new Set(['en-US', ...Object.keys(locMap)])];
      const res = await uploadCreative(a, app, rec.id, locMap, { locales: want, dryRun, log: (m) => console.log(m) });
      const bad = res.filter((x) => x.error);
      (bad.length ? warn : ok)(`${app.name}: ${res.filter((x) => x.placementId).length} placed, ${bad.length} failed, ${res.filter((x) => x.skipped).length} skipped`);
    }
  }
  console.log(c.rust(c.bold('\n🦝 creative assets (OS 27)\n')));
  console.log(c.dim('  app               universal  header  search  loc  conf'));
  const markFor = (s) => s.state === 'ok' ? c.green('✓') : s.state === 'missing' ? c.red('·') : c.yellow('!');
  for (const app of apps) {
    const st = await creativeStatus(app, locale);
    const cells = ['universal', 'header', 'search'].map((k) => markFor(st.kinds[k]));
    const bad = Object.entries(st.kinds).find(([, s]) => s.state === 'wrong-size');
    const loc = st.locales ? c.green(String(st.locales).padStart(2)) : c.dim(' ·');
    console.log(`  ${app.name.padEnd(16)}  ${cells[0]}          ${cells[1]}       ${cells[2]}      ${loc}   ${st.conf ? c.green('✓') : c.dim('·')}`
      + (bad ? c.yellow(`   ${bad[0]} is ${bad[1].w}×${bad[1].h}, want ${bad[1].want.w}×${bad[1].want.h}`) : ''));
  }
  console.log(c.dim(`\n  specs: universal ${CREATIVE_SPECS.universal.w}×${CREATIVE_SPECS.universal.h} · header ${CREATIVE_SPECS.header.w}×${CREATIVE_SPECS.header.h} · search ${CREATIVE_SPECS.search.w}×${CREATIVE_SPECS.search.h} — docs/creative-assets.md\n`));
}

async function cmdDraft(name, version) {
  if (!version) { err('usage: rocket draft <app> <version>'); process.exit(1); }
  const { a } = await api();
  const app = findApp(await loadConfig(), name);
  const rec = await resolveApp(a, app.bundleId);
  // Ensure a draft exists for every platform the app ships on, not just iOS.
  const platforms = await appPlatforms(a, rec.id);
  for (const platform of platforms) {
    const v = await editableVersion(a, rec.id, platform, { create: version });
    if (!v) { warn(`could not create ${version} draft for ${platform}`); continue; }
    // editableVersion returns whatever editable draft exists — ASC allows only
    // one per platform, so a different versionString means the slot is taken.
    if (v.attributes.versionString !== version) {
      warn(`${platform}: editable draft is ${v.attributes.versionString} (${v.attributes.appStoreState}), not ${version} — fix the version string in ASC (or release/delete that draft), then re-run`);
      continue;
    }
    ok(`draft ready: ${app.name} ${v.attributes.versionString} ${platform} (${v.attributes.appStoreState})`);
  }
}

// Pull a version back out of App Review before a reviewer picks it up — to replace its build
// or fold the next fix into it. Cancels the open review submission holding that version and
// waits until the version is editable again. Refuses once review has started (IN_REVIEW).
//   rocket withdraw <app> <version> [--platform IOS|MAC_OS|TV_OS]
async function cmdWithdraw(name, version, { platform } = {}) {
  if (!version) { err('usage: rocket withdraw <app> <version> [--platform IOS|MAC_OS|TV_OS]'); process.exit(1); }
  const { a } = await api();
  const app = findApp(await loadConfig(), name);
  const rec = await resolveApp(a, app.bundleId);
  const platforms = platform ? [platform] : await appPlatforms(a, rec.id);
  step(`withdraw ${app.name} ${version}`);
  let failed = false;
  for (const plat of platforms) {
    const ver = await versionByString(a, rec.id, plat, version);
    if (!ver) { info(`${plat}: no ${version}`); continue; }
    const st = ver.attributes.appStoreState;
    if (EDITABLE.has(st)) { ok(`${plat}: ${version} is already editable (${st})`); continue; }
    if (!['WAITING_FOR_REVIEW', 'READY_FOR_REVIEW'].includes(st)) { warn(`${plat}: ${version} is ${st} — only a version still waiting for review can be withdrawn`); failed = true; continue; }
    const subs = await a.get(`/v1/reviewSubmissions?filter[app]=${rec.id}&filter[platform]=${plat}&limit=20`).catch(() => ({ data: [] }));
    const open = (subs.data || []).filter((x) => ['WAITING_FOR_REVIEW', 'READY_FOR_REVIEW'].includes(x.attributes.state));
    let target = null;
    for (const x of open) if ((await reviewSubmissionItemIds(a, x.id)).versions.has(ver.id)) { target = x; break; }
    if (!target) { warn(`${plat}: no open review submission holds ${version}`); failed = true; continue; }
    info(`${plat}: canceling review submission ${target.id} (${target.attributes.state})`);
    await cancelReviewSubmission(a, target.id);
    let now = st;
    for (let i = 0; i < 30 && !EDITABLE.has(now); i++) {
      await new Promise((r) => setTimeout(r, 10_000));
      now = (await versionByString(a, rec.id, plat, version))?.attributes?.appStoreState || now;
    }
    if (EDITABLE.has(now)) ok(`${plat}: ${version} withdrawn — editable again (${now})`);
    else { warn(`${plat}: ${version} still ${now} after canceling — check App Store Connect`); failed = true; }
  }
  if (failed) process.exitCode = 1;
}

// The build number the app project says it just built — max
// CURRENT_PROJECT_VERSION across project.yml / project.pbxproj in the app
// tree. Anchors cmdSubmit's "newest upload" pick against ASC's ingest lag
// (see below). Null when unknowable (e.g. Xcode Cloud keeps its own counter).
function expectedBuildNumber(app) {
  if (app.pipeline === 'xcodecloud') return null;
  const out = spawnSync('find', [app.dir, '-maxdepth', '4', '(', '-name', 'project.yml', '-o', '-name', 'project.pbxproj', ')',
    ...['*/build/*', '*/.build*', '*/DerivedData/*', '*/node_modules/*'].flatMap((p) => ['-not', '-path', p]),
    '-exec', 'grep', '-hE', 'CURRENT_PROJECT_VERSION', '{}', '+',
  ], { maxBuffer: 1 << 22 }).stdout.toString();
  const nums = [...out.matchAll(/CURRENT_PROJECT_VERSION\s*[:=]\s*"?(\d+)/g)].map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : null;
}

// Attach the processed build to a draft version and submit it for App Store
// review — the step ASC has no one-shot button for and `build` doesn't cover.
// Per platform: find the build for this marketing version, wait until it's
// VALID, attach it, then run the reviewSubmissions flow (unless --attach-only).
//   rocket submit <app> <version> [--build <n>] [--platform IOS|MAC_OS|TV_OS]
//                                 [--attach-only] [--no-wait] [--cancel-stuck] [--no-packs]
// Apple-hosted asset packs whose newest version hasn't been reviewed ride in
// the same submission (see assetPackPlan); --no-packs leaves them out.
async function cmdSubmit(name, version, { build, platform, wait = true, attachOnly = false, allowUnpublishedGc = false, cancelStuck = false, noPacks = false } = {}) {
  if (!version) {
    err('usage: rocket submit <app> <version> [--build <n>] [--platform IOS|MAC_OS|TV_OS] [--attach-only] [--no-wait] [--allow-unpublished-gc] [--cancel-stuck] [--no-packs]');
    process.exit(1);
  }
  const { cfg, keyPath } = await needConfig();
  const app = findApp(cfg, name);
  // Mint a fresh client per call — JWTs expire in ~19 min and processing can
  // outlast that, so every poll/step regenerates the token.
  const fresh = async () => asc(await makeToken({ keyPath, keyId: cfg.ascKeyId, issuerId: cfg.ascIssuerId }));
  let a = await fresh();
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) { err(`${app.bundleId} not found in App Store Connect`); process.exit(1); }

  step(`submit ${app.name} ${version}${attachOnly ? c.dim(' (attach only)') : ''}`);
  quip(pick(quips.start));

  // Game Center gate. Only on a real submission — --attach-only doesn't ship
  // anything, and `rocket gc` is still runnable after a build is attached.
  if (!attachOnly) {
    const gcProblem = await gameCenterReleaseGate(a, app, rec.id).catch((e) => {
      warn(`Game Center pre-flight could not run (${e.message.split('\n')[0]}) — not treating that as a pass.`);
      return 'Game Center release state could not be verified.';
    });
    if (gcProblem && !allowUnpublishedGc) {
      err(gcProblem);
      err('');
      err('These are configured in App Store Connect but have no release record,');
      err('so players will not see them.');
      err(`Fix: rocket gc ${app.name}   (publishes them while ${version} is still editable)`);
      err('Then re-run submit. To ship anyway: --allow-unpublished-gc');
      process.exit(1);
    }
    if (gcProblem) warn(`shipping with unpublished Game Center config (--allow-unpublished-gc):\n${gcProblem}`);
  }

  // ASC's builds list lags uploads by several minutes: right after
  // `rocket build`, the newest VISIBLE build can still be the PREVIOUS
  // (already VALID) upload, and "accept the newest" attaches a stale binary.
  // Anchor the pick to the build number the project says we just built.
  const expected = build ? null : expectedBuildNumber(app);
  if (expected) info(`project says current build is ${expected} (CURRENT_PROJECT_VERSION) — won't accept older`);

  const platforms = platform ? [platform] : await appPlatforms(a, rec.id);
  const POLL_MS = 30_000;
  const results = {};

  for (const plat of platforms) {
    try {
      a = await fresh();
      const ver = await versionByString(a, rec.id, plat, version);
      if (!ver) { results[plat] = `no ${version} version (run: rocket draft ${app.name} ${version})`; warn(`${plat}: ${results[plat]}`); continue; }
      if (!EDITABLE.has(ver.attributes.appStoreState)) { results[plat] = `${version} not editable (${ver.attributes.appStoreState})`; warn(`${plat}: ${results[plat]}`); continue; }

      // Locate a VALID build for this version (wait through PROCESSING unless --no-wait).
      const deadline = Date.now() + 60 * 60_000;
      // The build already on the draft sets a floor when the project's build
      // number is unknowable: attaching a number <= it means the fresh upload
      // hasn't surfaced in ASC yet — never silently re-attach the old binary.
      const attachedNum = Number((await versionBuild(a, ver.id))?.attributes?.version) || 0;
      let chosen = null;
      for (;;) {
        a = await fresh();
        let builds;
        try { builds = await buildsForVersion(a, rec.id, plat, version, build); }
        catch (e) { info(`${plat}: poll hiccup (${e.message.split('\n')[0]}) — retrying`); await sleep(POLL_MS); continue; }
        // Only ever accept the NEWEST upload (builds are sorted -uploadedDate).
        // An older same-version build can already be VALID while the build
        // just uploaded is still PROCESSING — picking "any VALID" attaches a
        // stale binary.
        const newest = builds[0];
        // …and being VISIBLE-newest isn't enough either: ASC ingest lag can
        // hide a just-finished upload for minutes, leaving the previous
        // (VALID) build as "newest". Wait until the visible-newest reaches the project's
        // build number — or beats the already-attached one. --build skips the guard.
        // The `attachedNum + 1` floor encodes "we just uploaded a newer binary, so anything
        // <= what's attached is the stale one". That holds for the LOCAL pipeline, where
        // `rocket build` archives and uploads immediately before this runs. Under
        // pipeline: "xcodecloud" rocket uploads nothing at all — Xcode Cloud builds on push,
        // and the build already attached (often by an earlier `--attach-only` in the same
        // release) is routinely the exact build we mean to ship. Demanding attached+1 there
        // waits for an upload that is never coming (forever on
        // "newest visible build N < N+1" while N is attached, VALID, and correct). So for a cloud pipeline the attached build is
        // ACCEPTABLE, not disqualified — a genuinely newer cloud upload still wins, because
        // `newest` is the most recent upload either way.
        const cloudPipeline = app.pipeline === 'xcodecloud';
        const floor = expected || (attachedNum ? attachedNum + (cloudPipeline ? 0 : 1) : 0);
        if (!build && newest && Number(newest.attributes.version) < floor) {
          const why = expected ? `project expects ${expected}` : `draft already has ${attachedNum} attached`;
          if (!wait || Date.now() > deadline) {
            results[plat] = `newest visible build is ${newest.attributes.version} but ${why} — the new upload hasn't registered in ASC yet; retry in a few minutes, or pin --build <n> to force`;
            break;
          }
          info(`${plat}: newest visible build ${newest.attributes.version} < ${floor} (${why}) — waiting for the new upload to appear…`);
          await sleep(POLL_MS); continue;
        }
        if (newest?.attributes.processingState === 'VALID') {
          // The list can say VALID while the binary is still PROCESSING — the
          // build's own resource is the truth. Attaching + submitting on the
          // list's word can make ASC mark the version INVALID_BINARY and
          // auto-reject the submission.
          const detail = await buildById(a, newest.id).catch(() => null);
          const real = detail?.attributes?.processingState;
          if (real === 'VALID') { chosen = detail; break; }
          if (['FAILED', 'INVALID'].includes(real)) {
            results[plat] = `build ${newest.attributes.version} is ${real} — fix it or pin --build`;
            break;
          }
          if (!wait) { results[plat] = `build ${newest.attributes.version} ${real || 'unknown'} (not VALID yet)`; break; }
          if (Date.now() > deadline) { results[plat] = 'timed out waiting for processing'; break; }
          info(`${plat}: build ${newest.attributes.version} listed VALID but builds/${newest.id} says ${real || 'unknown'} — waiting for processing to finish…`);
          await sleep(POLL_MS); continue;
        }
        if (newest && ['FAILED', 'INVALID'].includes(newest.attributes.processingState)) {
          results[plat] = `newest build ${newest.attributes.version} is ${newest.attributes.processingState} — fix it or pin --build`;
          break;
        }
        const processing = newest?.attributes.processingState === 'PROCESSING' ? newest : null;
        if (!wait) { results[plat] = builds.length ? `build ${(processing || builds[0]).attributes.version} ${(processing || builds[0]).attributes.processingState} (not VALID yet)` : `no build for ${version}`; break; }
        if (Date.now() > deadline) { results[plat] = 'timed out waiting for processing'; break; }
        info(`${plat}: ${processing ? `build ${processing.attributes.version} processing…` : `waiting for a ${version}${build ? ` (build ${build})` : ''} build…`}`);
        await sleep(POLL_MS);
      }
      if (!chosen) { if (!results[plat]) results[plat] = 'no VALID build'; warn(`${plat}: ${results[plat]}`); continue; }

      info(`${plat}: attaching build ${chosen.attributes.version} → ${version}`);
      await attachBuildToVersion(a, ver.id, chosen.id);
      const cur = await versionBuild(a, ver.id);
      info(`${plat}: attached build now = ${cur?.attributes?.version || '?'}`);

      if (attachOnly) { results[plat] = `attached build ${chosen.attributes.version} ✓`; ok(`${plat}: ${results[plat]}`); continue; }

      // Last gate before the irreversible step: processing can still fail after
      // the build reads VALID, and submitting a binary that flipped is exactly
      // what ASC punishes with INVALID_BINARY + an auto-rejected submission.
      const final = await buildById(a, chosen.id).catch(() => null);
      if (final && final.attributes.processingState !== 'VALID') {
        results[plat] = `build ${chosen.attributes.version} went ${final.attributes.processingState} after attach — not submitting`;
        err(`${plat}: ${results[plat]}`);
        continue;
      }

      let packs = [];
      if (!noPacks) {
        const plan = await assetPackPlan(a, rec.id, plat);
        if (plan.problems.length) {
          results[plat] = `asset packs not ready — ${plan.problems.join('; ')} (or submit without them: --no-packs)`;
          err(`${plat}: ${results[plat]}`);
          continue;
        }
        for (const p of plan.settled) info(`${plat}: asset pack ${p.label} already ${p.release} — not re-submitted`);
        if (plan.attach.length) info(`${plat}: asset packs going with this version: ${plan.attach.map((p) => p.label).join(', ')}`);
        packs = plan.attach;
      }

      info(`${plat}: submitting for review…`);
      await submitVersionForReview(a, rec.id, plat, ver.id, (m) => info(`  ${m}`), { cancelStuck, packs });
      results[plat] = `attached ${chosen.attributes.version}${packs.length ? ` + ${packs.length} asset pack${packs.length === 1 ? '' : 's'}` : ''} + submitted ✓`;
      ok(`${plat}: ${results[plat]}`);
    } catch (e) {
      results[plat] = `ERROR: ${e.message.split('\n')[0]}`;
      err(`${plat}: ${results[plat]}`);
      // A wedged submission needs the whole message — the follow-up lines are
      // the instructions for getting unstuck.
      if (e.stuckSubmissionId) for (const line of e.message.split('\n').slice(1)) err(line);
    }
  }

  step('summary');
  for (const plat of platforms) info(`${plat}: ${results[plat]}`);
  const allOk = platforms.every((p) => /✓/.test(results[p] || ''));
  if (!allOk) process.exit(1);
  quip(pick(quips.done));
  ok(`${app.name} ${version} ${attachOnly ? 'builds attached — go hit Submit. 🦝' : 'submitted for review. 🦝🚀'}`);
}

// Sync Game Center leaderboards + achievements + challenges from
// <app>/AppStore/gamecenter.json to App Store Connect via the ASC API.
//
// Idempotent AND converging: creates what's missing and PATCHes what drifted,
// so the JSON is the source of truth (this is how you rename a leaderboard —
// the localized display name is just another field that can drift).
//
// Drift is tiered, because not all of it is safe to apply unattended:
//   default        cosmetic only — names, descriptions, reference names
//   --allow-risky  fields that reinterpret posted scores / earned progress
//                  (sort order, formatter, points, repeatable, score ranges)
//   --allow-archive  archived=true, which retires an entity from the game
//   --dry-run      report the diff and touch nothing
// Rocket never deletes an entity and never clears scores — no flag does that.
async function cmdGameCenter(name, opts = {}) {
  const { a } = await api();
  const app = findApp(await loadConfig(), name);
  const specPath = join(app.dir, 'AppStore', 'gamecenter.json');
  let spec;
  try { spec = JSON.parse(await readFile(specPath, 'utf8')); }
  catch { err(`no Game Center spec at ${specPath} (leaderboards + achievements)`); process.exit(1); }
  const rec = await resolveApp(a, app.bundleId);
  if (!rec) { err(`${app.bundleId} not found in App Store Connect`); process.exit(1); }
  step(`Game Center sync · ${app.name} (${app.bundleId})${opts.dryRun ? c.bold(' — DRY RUN') : ''}`);
  quip(pick(quips.start));

  // Game Center config rides along with an app version's submission. Writing
  // to it while a version sits in the review queue mutates what the reviewer
  // is looking at, so warn loudly (same reasoning as asc.mjs's EDITABLE set).
  const inFlight = await inFlightSubmission(a, rec.id).catch(() => null);
  if (inFlight && !opts.dryRun) {
    warn(`${app.name} has a submission in flight (${inFlight}). Game Center edits can disturb a version under review.`);
    warn('Re-run with --dry-run to preview, or wait for the review to clear.');
    process.exit(1);
  } else if (inFlight) {
    warn(`heads up: submission in flight (${inFlight}) — a live run would be refused right now.`);
  }

  const detailId = await ensureGameCenterDetail(a, rec.id);
  const locale = spec.locale || 'en-US';
  const log = (m) => console.log('  ' + m);
  // Keys must stay in step with newTally() in lib/gamecenter.mjs — `roll` only
  // accumulates keys that already exist here, so a missing one reads as NaN.
  const t = { created: 0, updated: 0, unchanged: 0, changes: 0, blocked: 0, live: 0, staged: 0, notLive: 0 };
  const roll = (r) => { for (const k of Object.keys(t)) t[k] += r?.[k] || 0; };
  if (spec.leaderboards?.length) {
    step(`${spec.leaderboards.length} leaderboards`);
    roll(await syncLeaderboards(a, detailId, spec.leaderboards, locale, log, opts));
  }
  if (spec.achievements?.length) {
    step(`${spec.achievements.length} achievements`);
    roll(await syncAchievements(a, detailId, spec.achievements, locale, log, opts));
  }
  if (spec.challenges?.length) {
    step(`${spec.challenges.length} challenges`);
    roll(await syncChallenges(a, detailId, spec.challenges, locale, log, opts));
  }
  // Upload 512×512 images if a gamecenter-images/ folder is present (idempotent).
  const imagesDir = join(app.dir, 'AppStore', 'gamecenter-images');
  const hasImages = existsSync(imagesDir);
  if (hasImages) {
    step('images (512×512)');
    if (spec.leaderboards?.length) await syncImages(a, detailId, spec.leaderboards, locale, imagesDir, 'leaderboards', log, opts);
    if (spec.achievements?.length) await syncImages(a, detailId, spec.achievements, locale, imagesDir, 'achievements', log, opts);
    if (spec.challenges?.length) await syncChallengeImages(a, detailId, spec.challenges, imagesDir, log, opts);
  }

  // PUBLISH. Creating + localizing + imaging an entity leaves it a DRAFT
  // (version state PREPARE_FOR_SUBMISSION, no release record) — invisible to
  // players and not attached to any submission. A release record stages it.
  // Without this step every new entity ships invisible. See the
  // RELEASES AND VERSION STATE note in lib/gamecenter.mjs for the contract.
  let releaseBlocked = null;
  step('releases (publish)');
  for (const [which, specs] of [['leaderboards', spec.leaderboards], ['achievements', spec.achievements]]) {
    if (!specs?.length) continue;
    const r = await syncReleases(a, detailId, which, specs, log, opts, t);
    if (r.blocked) releaseBlocked = r.blocked;
  }

  step('summary');
  info(`${t.created} created · ${t.updated} updated · ${t.unchanged} already matching`);
  info(`${t.live} live · ${t.staged} staged for next release · ${t.notLive} NOT published`);
  if (t.blocked) {
    warn(`${t.blocked} change(s) withheld — they reinterpret posted scores or retire an entity.`);
    warn('Re-run with --allow-risky (and/or --allow-archive) if that is what you mean to do.');
  }

  // The one condition that is fatal for the whole run, and is specifically NOT
  // the "unmodifiable version" 409 (which just means "already staged/live").
  if (releaseBlocked) {
    err('Game Center drafts could NOT be published — App Store Connect refused:');
    err(`  ${releaseBlocked}`);
    err('A release needs an app version that is still editable and Game Center');
    err('enabled. Every version of this app is currently shipped, so there is');
    err('nothing to attach these drafts to.');
    err(`Fix: rocket draft ${app.name} <next-version>, re-run rocket gc ${app.name}, then submit.`);
    process.exit(1);
  }

  if (opts.dryRun) {
    ok(`Dry run — nothing was written to App Store Connect. ${t.changes} change(s) would be applied.`);
    if (t.notLive) {
      warn(`${t.notLive} entity(ies) are drafts — not live and not staged for any release.`);
      warn('A live run would publish them (needs an editable app version).');
    }
  } else if (t.notLive) {
    warn(`${t.notLive} entity(ies) are still unpublished drafts — do not submit until this is 0.`);
    process.exit(1);
  } else if (hasImages) {
    ok(`Game Center fully synced for ${app.name} — ${t.live} live, ${t.staged} staged for the next release. Ready to submit.`);
  } else {
    ok(`Game Center synced for ${app.name} (${t.live} live, ${t.staged} staged). Add 512×512 images (gamecenter-images/) and re-run to upload them.`);
  }
}

// Submit-time gate: an app with an AppStore/gamecenter.json must not ship with
// unpublished Game Center entities. This exact failure — everything configured,
// nothing live — ships silently, and an advisory release-checklist item
// ("check Game Center is live") is not enough to catch it.
// So it is mechanical now: submit refuses.
//
// Returns null when there is nothing to complain about, else a reason string.
async function gameCenterReleaseGate(a, app, appId) {
  const specPath = join(app.dir, 'AppStore', 'gamecenter.json');
  if (!existsSync(specPath)) return null;
  let spec;
  try { spec = JSON.parse(await readFile(specPath, 'utf8')); } catch { return null; }
  const detailId = await ensureGameCenterDetail(a, appId).catch(() => null);
  if (!detailId) return null;

  // Only drafts, absences and unreadable states are problems. `live` is already
  // visible; `staged` is exactly what content shipping with this version should
  // look like — failing on staged would block every correct release.
  const bad = [];
  for (const [which, specs] of [['leaderboards', spec.leaderboards], ['achievements', spec.achievements]]) {
    if (!specs?.length) continue;
    const r = await auditReleases(a, detailId, which, specs);
    for (const id of r.missing) bad.push(`${which}: ${id} — not on ASC at all`);
    for (const id of r.unstaged) bad.push(`${which}: ${id} — draft, not staged for any release`);
    for (const id of r.unknown) bad.push(`${which}: ${id} — publish state unreadable`);
  }
  if (!bad.length) return null;
  return `${bad.length} Game Center entity(ies) would ship invisible:\n` + bad.map((b) => `    ${b}`).join('\n');
}

// Is a version sitting in Apple's review queue right now? Returns a short
// description ("1.3.0 WAITING_FOR_REVIEW") or null. Used to refuse live Game
// Center writes mid-submission.
async function inFlightSubmission(a, appId) {
  const IN_REVIEW = new Set([
    'WAITING_FOR_REVIEW', 'IN_REVIEW', 'PENDING_APPLE_RELEASE',
    'PENDING_DEVELOPER_RELEASE', 'PROCESSING_FOR_APP_STORE', 'READY_FOR_REVIEW',
  ]);
  const r = await a.get(`/v1/apps/${appId}/appStoreVersions?limit=20&fields[appStoreVersions]=versionString,appStoreState`);
  const v = (r.data || []).find((x) => IN_REVIEW.has(x.attributes?.appStoreState));
  if (v) return `${v.attributes.versionString} ${v.attributes.appStoreState}`;
  const subs = await a.get(
    `/v1/reviewSubmissions?filter[app]=${appId}&filter[state]=WAITING_FOR_REVIEW,IN_REVIEW` +
    `&fields[reviewSubmissions]=state&limit=5`
  ).catch(() => ({ data: [] }));
  const s = (subs.data || [])[0];
  return s ? `reviewSubmission ${s.attributes?.state}` : null;
}

async function cmdRelease(name, version) {
  if (!version) { err('usage: rocket release <app> <version>'); process.exit(1); }
  console.log(mascot());
  info(`releasing ${c.bold(name)} ${c.bold(version)}`);
  quip(pick(quips.start));
  await cmdDraft(name, version);
  await cmdMeta(name, { createVersion: version });
  await cmdBuild(name);
  await cmdShots(name, { upload: true });
  step('done');
  quip(pick(quips.done));
  ok(`${name} ${version} is drafted, described, built, and screenshotted. Go hit Submit. 🦝🚀`);
}

// Xcode Cloud build-run inspector. Surfaces the latest CI runs for an app and
// the actual error/warning messages of the newest FAILED run (or --run <n>),
// so a red Xcode Cloud build can be diagnosed from the terminal.
async function cmdCi(name, { run, limit = 8 } = {}) {
  if (!name) { err('usage: rocket ci <app> [--run <number>] [--limit <n>]'); process.exit(1); }
  const { cfg, a } = await api();
  const app = findApp(cfg, name);
  const prods = await a.get('/v1/ciProducts?limit=200&include=app&fields[ciProducts]=name,app&fields[apps]=bundleId');
  const bundleOf = {};
  for (const inc of (prods.included || [])) if (inc.type === 'apps') bundleOf[inc.id] = inc.attributes?.bundleId;
  const prod = (prods.data || []).find((p) => bundleOf[p.relationships?.app?.data?.id] === app.bundleId)
            || (prods.data || []).find((p) => (p.attributes?.name || '').toLowerCase().includes((name || '').toLowerCase()));
  if (!prod) { err(`No Xcode Cloud product found for ${name} (${app.bundleId}). Is Xcode Cloud set up for this app?`); process.exit(1); }
  step(`Xcode Cloud — ${prod.attributes?.name || name}`);

  const runs = await a.get(`/v1/ciProducts/${prod.id}/buildRuns?limit=${limit}&sort=-number&fields[ciBuildRuns]=number,executionProgress,completionStatus,createdDate`);
  const paint = (s) => /SUCCEED/i.test(s || '') ? c.green(s) : (!s || /null/i.test(s)) ? c.dim('RUNNING') : c.red(s);
  for (const r of (runs.data || [])) {
    const at = r.attributes || {};
    console.log(`  #${at.number}  ${at.executionProgress}/${paint(at.completionStatus)}  ${c.dim((at.createdDate || '').slice(0, 16))}`);
  }

  const target = run
    ? (runs.data || []).find((r) => String(r.attributes?.number) === String(run))
    : (runs.data || []).find((r) => /FAIL|ERROR/i.test(r.attributes?.completionStatus || ''));
  if (!target) { ok(run ? `run #${run} not in the latest ${limit} runs` : 'No failed run in the latest runs — all green. 🟢'); return; }

  step(`run #${target.attributes?.number} (${target.attributes?.completionStatus})`);
  const acts = await a.get(`/v1/ciBuildRuns/${target.id}/actions?fields[ciBuildActions]=name,actionType,completionStatus,issueCounts`);
  for (const act of (acts.data || [])) {
    const at = act.attributes || {}; const ic = at.issueCounts || {};
    const bad = /FAIL|ERROR/i.test(at.completionStatus || '') || (ic.errors || 0) > 0;
    console.log(`  ${bad ? c.red('✗') : c.green('✓')} ${at.name}  ${at.completionStatus}  ${c.dim(`err=${ic.errors || 0} warn=${ic.warnings || 0}`)}`);
    if (!bad) continue;
    const iss = await a.get(`/v1/ciBuildActions/${act.id}/issues?limit=40&fields[ciIssues]=issueType,message`);
    const errs = (iss.data || []).filter((i) => /ERROR/i.test(i.attributes?.issueType || ''));
    for (const i of (errs.length ? errs : (iss.data || [])).slice(0, 12)) {
      const x = i.attributes || {};
      const isErr = /ERROR/i.test(x.issueType || '');
      console.log(`      ${isErr ? c.red('[ERROR]') : c.yellow('[WARN]')} ${(x.message || '').replace(/\s+/g, ' ').slice(0, 240)}`);
    }
  }
}

// ---- multi-store: Google Play + Microsoft Store ---------------------------
// All of this is ADDITIVE. The default store is 'asc', so every bare command
// routes to the untouched ASC code above; only an explicit --store play|ms|all
// reaches the code below.

const STORES = ['asc', 'play', 'ms'];
function resolveStores(storeFlag) {
  const s = (storeFlag || 'asc').toLowerCase();
  if (s === 'all') return STORES;
  if (!STORES.includes(s)) { err(`unknown --store "${s}" — use one of: asc, play, ms, all`); process.exit(1); }
  return [s];
}

// Build a Google Play client for an app, or a { ok:false, reason } note.
// Never throws for a missing-credential case — the caller prints a friendly line.
async function tryPlay(app) {
  const cfg = await loadConfig();
  const { packageName, serviceAccount, missing } = resolvePlayCreds(cfg, app);
  if (missing.length) return { ok: false, reason: `missing ${missing.join(', ')}` };
  try {
    const token = await makePlayToken(serviceAccount);
    return { ok: true, api: play(token, packageName), packageName };
  } catch (e) { return { ok: false, reason: e.message.split('\n')[0] }; }
}

// Build a Microsoft Store client for an app, or a { ok:false, reason } note.
async function tryMs(app) {
  const cfg = await loadConfig();
  const { tenantId, clientId, clientSecret, appId, missing } = resolveMsCreds(cfg, app);
  if (missing.length) return { ok: false, reason: `missing ${missing.join(', ')}` };
  try {
    const token = await makeMsToken({ tenantId, clientId, clientSecret });
    return { ok: true, api: msstore(token), appId };
  } catch (e) { return { ok: false, reason: e.message.split('\n')[0] }; }
}

// Read metadata fields for an app (or null if there's no appstore-metadata.md).
async function metaFieldsFor(app, locale = SOURCE_LOCALE) {
  const mdPath = metadataPathFor(app, locale);
  if (!mdPath) return null;
  return loadMetadata(mdPath);
}

// ---- Google Play commands -------------------------------------------------

async function cmdStatusPlay(name, { json = false } = {}) {
  const app = findApp(await loadConfig(), name);
  const t = await tryPlay(app);
  if (!t.ok) {
    if (json) { console.log(JSON.stringify({ app: app.name, store: 'play', error: t.reason }, null, 2)); return true; }
    warn(`Google Play: ${t.reason}`);
    info('Set it up: config app.play.packageName + env PLAY_SERVICE_ACCOUNT_JSON (path to service-account JSON).');
    return false;
  }
  let tracks;
  try { tracks = await playStatus(t.api); }
  catch (e) { warn(`Google Play: ${e.message.split('\n')[0]}`); return false; }
  if (json) { console.log(JSON.stringify({ app: app.name, store: 'play', packageName: t.packageName, tracks }, null, 2)); return true; }
  step(`${app.name} — Google Play ${c.dim(t.packageName)}`);
  if (!tracks.length) { info('no tracks with releases yet'); return true; }
  for (const tr of tracks) {
    const rels = tr.releases.map((r) => `${(r.versionCodes || []).join(',')||'—'} (${r.status}${r.userFraction ? ` @ ${r.userFraction}` : ''})`).join('; ');
    info(`${tr.track}: ${rels || 'no release'}`);
  }
  return true;
}

// Push listing text (title/short/full description) → Play, inside one edit.
async function cmdMetaPlay(name, { dryRun = false, locale = SOURCE_LOCALE, language = playCode(locale) } = {}) {
  const app = findApp(await loadConfig(), name);
  const fields = await metaFieldsFor(app, locale);
  if (!fields) { warn(`Google Play: no ${metadataFileName(locale)} for ${app.name}${locale === SOURCE_LOCALE ? ` (rocket init-meta ${app.name})` : ` (rocket loc translate ${app.name} --locale ${locale})`}`); return false; }
  const { listing, warnings } = toPlayListing(fields);
  warnings.forEach(warn);
  if (!Object.keys(listing).length) { warn('Google Play: nothing to push (need name/subtitle/description in the metadata)'); return false; }
  const t = await tryPlay(app);
  if (!t.ok) { warn(`Google Play: ${t.reason}`); return false; }
  step(`sync listing → Google Play (${language}) ${dryRun ? c.dim('(dry-run)') : ''}`);
  info(`fields: ${Object.keys(listing).join(', ')}`);
  if (dryRun) { ok('dry-run complete (no changes)'); return true; }
  const edit = await editsInsert(t.api);
  try {
    await listingsUpdate(t.api, edit.id, language, listing);
    await editsCommit(t.api, edit.id);
    ok('Google Play listing synced');
    return true;
  } catch (e) {
    await editsDelete(t.api, edit.id);
    warn(`Google Play: ${e.message.split('\n')[0]}`);
    return false;
  }
}

// Upload an AAB into a committed edit (pure ingest, no track change). Building
// the AAB itself is gradle/CI (android/build-rust.sh + bundleRelease); Rocket
// only ingests + assigns. Track assignment happens in `submit`.
async function cmdBuildPlay(name, { aab } = {}) {
  const app = findApp(await loadConfig(), name);
  if (!aab) {
    step(`build ${app.name} ${c.dim('(pipeline: Google Play / gradle CI)')}`);
    info('Play AABs are built by gradle in CI (bundleRelease). Rocket ingests + assigns:');
    info(`  rocket build ${app.name} --store play --aab <path.aab>   # upload the binary`);
    info(`  rocket submit ${app.name} <ver> --store play --track internal --aab <path.aab>`);
    return true;
  }
  const t = await tryPlay(app);
  if (!t.ok) { warn(`Google Play: ${t.reason}`); return false; }
  step(`upload AAB → Google Play ${c.dim(t.packageName)}`);
  const edit = await editsInsert(t.api);
  try {
    const up = await uploadBundle(t.api, edit.id, aab);
    await editsCommit(t.api, edit.id);
    ok(`Google Play: AAB ingested → versionCode ${up.versionCode}`);
    info(`assign it: rocket submit ${app.name} <ver> --store play --track internal --build ${up.versionCode}`);
    return true;
  } catch (e) {
    await editsDelete(t.api, edit.id);
    warn(`Google Play: ${e.message.split('\n')[0]}`);
    return false;
  }
}

// Assign a versionCode to a track (uploading the AAB first if --aab is given),
// with release notes from the metadata's whats_new + optional staged rollout.
async function cmdSubmitPlay(name, version, { track = 'internal', aab, build, rollout, status, language = 'en-US' } = {}) {
  const app = findApp(await loadConfig(), name);
  if (!PLAY_TRACKS.includes(track)) { err(`unknown Play track "${track}" — use one of: ${PLAY_TRACKS.join(', ')}`); return false; }
  const t = await tryPlay(app);
  if (!t.ok) { warn(`Google Play: ${t.reason}`); return false; }
  step(`submit ${app.name} ${version || ''} → Google Play (${track})`);
  quip(pick(quips.start));
  const edit = await editsInsert(t.api);
  try {
    let versionCode = build ? Number(build) : null;
    if (aab) {
      info(`uploading ${aab.split('/').pop()}…`);
      const up = await uploadBundle(t.api, edit.id, aab);
      versionCode = up.versionCode;
      ok(`uploaded AAB → versionCode ${versionCode}`);
    }
    if (!versionCode) {
      const bundles = await listBundles(t.api, edit.id);
      if (!bundles.length) { await editsDelete(t.api, edit.id); warn('Google Play: no AAB on file and no --aab/--build given — nothing to assign'); return false; }
      versionCode = Math.max(...bundles.map((b) => Number(b.versionCode)));
      info(`assigning newest existing versionCode ${versionCode}`);
    }
    // Release notes from the shared metadata's whats_new (Play caps at 500).
    const fields = await metaFieldsFor(app);
    const releaseNotes = [];
    if (fields) { const { whatsNew } = toPlayListing(fields); if (whatsNew) releaseNotes.push({ language, text: whatsNew }); }
    const rolloutStatus = (rollout != null && rollout !== '' && Number(rollout) < 1) ? 'inProgress' : (status || 'completed');
    await tracksUpdate(t.api, edit.id, track, {
      versionCodes: [versionCode], releaseNotes, userFraction: rollout, status: rolloutStatus, releaseName: version,
    });
    await editsCommit(t.api, edit.id);
    ok(`Google Play: versionCode ${versionCode} → ${track} (${rolloutStatus}${rollout && Number(rollout) < 1 ? ` @ ${rollout}` : ''})`);
    quip(pick(quips.done));
    return true;
  } catch (e) {
    await editsDelete(t.api, edit.id).catch(() => {});
    warn(`Google Play: ${e.message.split('\n')[0]}`);
    return false;
  }
}

// ---- Microsoft Store commands ---------------------------------------------
// NOTE: the FIRST submission, the display-name reservation, and tax/payout must
// be done once interactively in Partner Center (see lib/msstore.mjs header).
// These commands drive the FOLLOW-UP submissions only.

async function cmdStatusMs(name, { json = false } = {}) {
  const app = findApp(await loadConfig(), name);
  const t = await tryMs(app);
  if (!t.ok) {
    if (json) { console.log(JSON.stringify({ app: app.name, store: 'ms', error: t.reason }, null, 2)); return true; }
    warn(`Microsoft Store: ${t.reason}`);
    info('Set it up: env MS_TENANT_ID / MS_CLIENT_ID / MS_CLIENT_SECRET + config app.ms.appId (Store ID).');
    return false;
  }
  let s;
  try { s = await msStatus(t.api, t.appId); }
  catch (e) { warn(`Microsoft Store: ${e.message.split('\n')[0]}`); return false; }
  if (json) { console.log(JSON.stringify({ app: app.name, store: 'ms', ...s }, null, 2)); return true; }
  step(`${app.name} — Microsoft Store ${c.dim(t.appId)}`);
  info(`primary name: ${s.primaryName || '—'}`);
  info(`pending submission: ${s.pending ? `${s.pending.id} (${s.pending.status})` : 'none'}`);
  info(`last published: ${s.lastPublished ? s.lastPublished.id : 'none'}`);
  return true;
}

// Push listing text to a NEW (or the pending) submission. Does NOT commit —
// committing sends it to certification and consumes the single open-submission
// slot; do that with `rocket submit <app> <ver> --store ms` or in Partner Center.
async function cmdMetaMs(name, { dryRun = false, locale = SOURCE_LOCALE, language = msCode(locale) } = {}) {
  const app = findApp(await loadConfig(), name);
  const fields = await metaFieldsFor(app, locale);
  if (!fields) { warn(`Microsoft Store: no ${metadataFileName(locale)} for ${app.name}`); return false; }
  const { listing, warnings } = toMsListing(fields);
  warnings.forEach(warn);
  if (!Object.keys(listing).length) { warn('Microsoft Store: nothing to push (need name/description in the metadata)'); return false; }
  step(`sync listing → Microsoft Store (${language}) ${dryRun ? c.dim('(dry-run)') : ''}`);
  info(`fields: ${Object.keys(listing).join(', ')}`);
  if (dryRun) { ok('dry-run complete (no changes)'); return true; }
  const t = await tryMs(app);
  if (!t.ok) { warn(`Microsoft Store: ${t.reason}`); return false; }
  try {
    const appRec = await getApp(t.api, t.appId);
    let sub = appRec.pendingApplicationSubmission
      ? await getSubmission(t.api, t.appId, appRec.pendingApplicationSubmission.id)
      : await createSubmission(t.api, t.appId);
    patchListing(sub, language, listing);
    await updateSubmission(t.api, t.appId, sub.id, sub);
    ok(`Microsoft Store: listing staged on submission ${sub.id}`);
    info(`commit it: rocket submit ${app.name} <ver> --store ms   (or publish in Partner Center)`);
    return true;
  } catch (e) { warn(`Microsoft Store: ${e.message.split('\n')[0]}`); return false; }
}

// Create/reuse a submission, optionally upload an MSIX package zip, then commit
// + poll certification. --zip <path> is the MSIX package(s) archive; --no-wait
// skips polling.
async function cmdSubmitMs(name, version, { zip, wait = true } = {}) {
  const app = findApp(await loadConfig(), name);
  const t = await tryMs(app);
  if (!t.ok) { warn(`Microsoft Store: ${t.reason}`); return false; }
  step(`submit ${app.name} ${version || ''} → Microsoft Store`);
  quip(pick(quips.start));
  try {
    const appRec = await getApp(t.api, t.appId);
    let sub = appRec.pendingApplicationSubmission
      ? await getSubmission(t.api, t.appId, appRec.pendingApplicationSubmission.id)
      : await createSubmission(t.api, t.appId);
    info(`submission ${sub.id}`);
    if (zip) {
      info(`uploading package zip ${zip.split('/').pop()}…`);
      await uploadPackageZip(sub.fileUploadUrl, zip);
      ok('package uploaded to the submission blob');
    } else {
      info('no --zip given — committing the current submission contents (metadata/package carried forward)');
    }
    await commitSubmission(t.api, t.appId, sub.id);
    ok(`committed submission ${sub.id} → certification`);
    if (!wait) { info('--no-wait: not polling. Check Partner Center for certification status.'); return true; }
    const deadline = Date.now() + 30 * 60_000;
    for (;;) {
      await sleep(30_000);
      let s;
      try { s = await getSubmissionStatus(t.api, t.appId, sub.id); }
      catch (e) { info(`poll hiccup (${e.message.split('\n')[0]}) — retrying`); continue; }
      info(`status: ${s.status}`);
      if (['Published', 'Release', 'CertificationCompleted'].includes(s.status)) { ok(`Microsoft Store: ${s.status}`); return true; }
      if (['CommitFailed', 'CertificationFailed', 'Canceled', 'InvalidState'].includes(s.status)) {
        warn(`Microsoft Store: ${s.status} — ${(s.statusDetails?.errors || []).map((e) => e.details || e.code).join('; ') || 'see Partner Center'}`);
        return false;
      }
      if (Date.now() > deadline) { info('still in certification — Partner Center will finish it. Not waiting further.'); return true; }
    }
  } catch (e) { warn(`Microsoft Store: ${e.message.split('\n')[0]}`); return false; }
}

// ---- store-aware routers (called by the dispatch switch) ------------------

async function cmdStatusStore(name, { store, json = false } = {}) {
  const stores = resolveStores(store);
  let allOk = true;
  for (const s of stores) {
    if (s === 'asc') { await cmdStatus(name, { json }); }
    else if (s === 'play') { allOk = (await cmdStatusPlay(name, { json })) && allOk; }
    else if (s === 'ms') { allOk = (await cmdStatusMs(name, { json })) && allOk; }
  }
  if (!allOk && stores.length === 1) process.exit(1);
}

async function cmdMetaStore(name, { store, dryRun, platform, createVersion, locale } = {}) {
  const stores = resolveStores(store);
  const cfg = await loadConfig();
  const present = localesOnDisk(findApp(cfg, name));
  // One --locale drives every store; each maps it to its own spelling of the
  // same language (ASC zh-Hans → Play zh-CN → MS zh-cn).
  const locales = resolveLocales(locale, { present });
  let allOk = true;
  for (const s of stores) {
    if (s === 'asc') { await cmdMeta(name, { dryRun, platform, createVersion, locale }); }
    else if (s === 'play') { for (const l of locales) allOk = (await cmdMetaPlay(name, { dryRun, locale: l })) && allOk; }
    else if (s === 'ms') { for (const l of locales) allOk = (await cmdMetaMs(name, { dryRun, locale: l })) && allOk; }
  }
  if (!allOk && stores.length === 1) process.exit(1);
}

async function cmdBuildStore(name, { store, forceLocal, aab } = {}) {
  const stores = resolveStores(store);
  let allOk = true;
  for (const s of stores) {
    if (s === 'asc') { await cmdBuild(name, { forceLocal }); }
    else if (s === 'play') { allOk = (await cmdBuildPlay(name, { aab })) && allOk; }
    else if (s === 'ms') { info('Microsoft Store: MSIX packaging is CI-driven (Tauri + makeappx). Submit it with: rocket submit <app> <ver> --store ms --zip <pkg.zip>'); }
  }
  if (!allOk && stores.length === 1) process.exit(1);
}

async function cmdSubmitStore(name, version, opts = {}) {
  const stores = resolveStores(opts.store);
  let allOk = true;
  for (const s of stores) {
    if (s === 'asc') { await cmdSubmit(name, version, { build: opts.ascBuild, platform: opts.platform, wait: opts.wait, attachOnly: opts.attachOnly, allowUnpublishedGc: opts.allowUnpublishedGc, cancelStuck: opts.cancelStuck, noPacks: opts.noPacks }); }
    else if (s === 'play') { allOk = (await cmdSubmitPlay(name, version, { track: opts.track || 'internal', aab: opts.aab, build: opts.build, rollout: opts.rollout, status: opts.status })) && allOk; }
    else if (s === 'ms') { allOk = (await cmdSubmitMs(name, version, { zip: opts.zip, wait: opts.wait })) && allOk; }
  }
  if (!allOk && stores.length === 1) process.exit(1);
}

// `rocket stores <app>` — an at-a-glance overview of all three stores.
async function cmdStores(name) {
  const cfg = await loadConfig();
  const app = findApp(cfg, name);
  console.log(c.rust(c.bold(`\n🦝 stores — ${app.name}\n`)));

  // ASC
  try {
    const { a } = await api();
    const rec = await resolveApp(a, app.bundleId);
    if (rec) {
      const parts = [];
      for (const plat of ['IOS', 'MAC_OS', 'TV_OS']) {
        const r = await a.get(`/v1/apps/${rec.id}/appStoreVersions?filter[platform]=${plat}&limit=1&fields[appStoreVersions]=versionString,appStoreState`);
        const v = r.data?.[0]; if (v) parts.push(`${plat} ${v.attributes.versionString} (${v.attributes.appStoreState})`);
      }
      console.log(`  ${c.bold('App Store'.padEnd(16))} ${c.green('✓')} ${parts.join(', ') || c.dim('no versions')}`);
    } else console.log(`  ${c.bold('App Store'.padEnd(16))} ${c.red('·')} ${c.dim(app.bundleId + ' not found in ASC')}`);
  } catch (e) { console.log(`  ${c.bold('App Store'.padEnd(16))} ${c.red('·')} ${c.dim(e.message.split('\n')[0])}`); }

  // Google Play
  const tp = await tryPlay(app);
  if (!tp.ok) console.log(`  ${c.bold('Google Play'.padEnd(16))} ${c.red('·')} ${c.dim(tp.reason)}`);
  else {
    try {
      const tracks = await playStatus(tp.api);
      const parts = tracks.map((tr) => `${tr.track}:${(tr.releases[0]?.versionCodes || []).join(',') || '—'}`);
      console.log(`  ${c.bold('Google Play'.padEnd(16))} ${c.green('✓')} ${c.dim(tp.packageName)}  ${parts.join('  ') || c.dim('no releases')}`);
    } catch (e) { console.log(`  ${c.bold('Google Play'.padEnd(16))} ${c.red('·')} ${c.dim(e.message.split('\n')[0])}`); }
  }

  // Microsoft Store
  const tm = await tryMs(app);
  if (!tm.ok) console.log(`  ${c.bold('Microsoft Store'.padEnd(16))} ${c.red('·')} ${c.dim(tm.reason)}`);
  else {
    try {
      const s = await msStatus(tm.api, tm.appId);
      console.log(`  ${c.bold('Microsoft Store'.padEnd(16))} ${c.green('✓')} ${c.dim(tm.appId)}  pending:${s.pending ? s.pending.status : 'none'}`);
    } catch (e) { console.log(`  ${c.bold('Microsoft Store'.padEnd(16))} ${c.red('·')} ${c.dim(e.message.split('\n')[0])}`); }
  }
  console.log();
}

function usage() {
  console.log(mascot());
  console.log(`${c.bold('Usage')}: rocket <command> [args]

  ${c.rust('setup')}                     one-time: API key + scan your apps
  ${c.rust('apps')}                      list registered apps
  ${c.rust('parity')} [app] [--live]     audit per-app Rocket readiness (meta/shots/frames/build; --live adds ASC state)
  ${c.rust('status')} <app> [--json]     store version/track states (--json machine-readable; --store asc|play|ms|all)
  ${c.rust('stores')} <app>              at-a-glance overview of App Store + Google Play + Microsoft Store
  ${c.rust('init-meta')} <app>           scaffold appstore-metadata.md
  ${c.rust('meta')} <app> [--dry-run]    sync metadata → store listing (--create-version <v>, --platform …, --store asc|play|ms|all, --locale <l>|big8|all)
  ${c.rust('meta-pull')} [app|--all]     pull current ASC listing → appstore-metadata.md (overwrites it; --locale <l> pulls that locale's file)
  ${c.rust('loc')} [status] [app]        localization coverage: per app × locale, translated / stale / not started
  ${c.rust('loc translate')} <app>       en-US → appstore-metadata.<locale>.md via AI (--locale big8|zh-Hans,ja|…, --critique, --force)
  ${c.rust('loc lint')} [app]            check translations: length caps, format specifiers, bullet drift, staleness
  ${c.rust('init-shots')} [app|--all]    scaffold .local-screenshots.conf from .monkr frames
  ${c.rust('shots')} <app> [--upload]    capture + frame screenshots
  ${c.rust('assets')} [app|--all]        OS 27 creative assets: status table; --generate renders header/search/universal (--sheet, --locale <l>|all); --init scaffolds creative.json; --probe checks the ASC API for Asset Library endpoints
  ${c.rust('build')} <app>               local-CI archive + upload (--store play --aab <f> ingests an AAB)
  ${c.rust('compliance')} [app|--all]     export-compliance + distribution audit: plist answer, ASC declarations, newest build flag, France/China/EU vs. monetisation (--attach: attach an APPROVED declaration)
  ${c.rust('territories')} [app|--all]    availability vs. the \`## availability\` policy (exclude: eu, france, china …); read-only until --apply (--exclude/--include/--reset/--new-territories yes|no)
  ${c.rust('price')} <app> [free|4.99]    base-territory price; read-only until --apply (bare --apply uses the \`## price\` policy)
  ${c.rust('iap-price')} <app> [product] [4.99]  in-app purchase / subscription price; bare lists them; read-only until --apply (--raise-existing, --territory)
  ${c.rust('promo')} <app> [--locale all]   push \`## promotional_text\` to the LIVE version (the one field Apple lets you change without a build); --apply writes
  ${c.rust('draft')} <app> <version>     ensure an editable draft version
  ${c.rust('packs')} <app>               Apple-hosted asset packs and what the next submit attaches (read-only)
  ${c.rust('withdraw')} <app> <version>  ASC: pull a version out of review while it's still waiting (cancels its submission; --platform)
  ${c.rust('submit')} <app> <version>    ASC: attach build + submit for review (--attach-only, --no-wait, --build, --platform, --allow-unpublished-gc, --cancel-stuck, --no-packs); attaches unreviewed asset packs
  ${'              '}                 ${c.dim('--store play')}: assign versionCode → track (--track internal|alpha|beta|production, --aab, --rollout, --status)
  ${'              '}                 ${c.dim('--store ms')}: create submission (--zip <msix.zip>) + commit + poll
  ${c.rust('gamecenter')} <app>          converge + PUBLISH leaderboards/achievements/challenges → ASC (alias: gc)
                            --dry-run        show the diff, write nothing
                            --allow-risky    also apply sort/formatter/points drift
                            --allow-archive  also apply archived=true
  ${c.rust('ci')} <app> [--run <n>]      Xcode Cloud: list recent build runs + errors of the newest failed run (--limit <n>)
  ${c.rust('release')} <app> <version>   draft → meta → build → shots
  ${c.rust('qa')} [serve|summary|rc-status|reset]  interactive QA harness (web UI, --lan for phones; state drives fix loops; green board → submit)

  ${c.dim('multi-store (default --store asc keeps every bare command ASC-only; secrets are env-only):')}
  ${c.dim('  Google Play  → app.play.packageName + env PLAY_SERVICE_ACCOUNT_JSON')}
  ${c.dim('  Microsoft    → app.ms.appId + env MS_TENANT_ID / MS_CLIENT_ID / MS_CLIENT_SECRET')}

  ${c.dim('optional AI (provider set in `rocket setup`: apple = on-device, claude = CLI, none = default; drafts only — see docs/ai.md)')}
  ${c.rust('ai')} "<prompt>"            one prompt → one response (--instructions <text>, --provider apple|claude)
  ${c.rust('meta')} <app> --draft-whatsnew  CHANGELOG → draft whats_new + diff (--write updates the file only)
  ${c.rust('qa author')} <app>          CHANGELOG → draft checklist items → <app>.draft.json (--round <r>)
`);
}

// ---- main -----------------------------------------------------------------
const [cmd, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((x) => x.startsWith('--')));
const pos = rest.filter((x) => !x.startsWith('--'));
const valOf = (flag) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined; };
const createVersion = valOf('--create-version');
const store = valOf('--store');

try {
  switch (cmd) {
    case 'setup': await cmdSetup(); break;
    case 'apps': await cmdApps(); break;
    case 'parity': await cmdParity(pos[0], { all: flags.has('--all') || !pos[0], live: flags.has('--live') }); break;
    case 'status': await cmdStatusStore(pos[0], { store, json: flags.has('--json') }); break;
    case 'stores': await cmdStores(pos[0]); break;
    case 'meta':
      if (flags.has('--draft-whatsnew')) await cmdDraftWhatsnew(pos[0], { write: flags.has('--write'), provider: valOf('--provider') });
      else await cmdMetaStore(pos[0], { store, dryRun: flags.has('--dry-run'), createVersion, platform: valOf('--platform'), locale: valOf('--locale') });
      break;
    case 'meta-pull':
      if (flags.has('--all') || !pos[0]) {
        const cfg = await loadConfig();
        for (const app of (cfg?.apps || [])) {
          try { await cmdMetaPull(app.name, { locale: valOf('--locale') || SOURCE_LOCALE }); } catch (e) { warn(`${app.name}: ${e.message}`); }
        }
      } else await cmdMetaPull(pos[0], { locale: valOf('--locale') || SOURCE_LOCALE });
      break;
    case 'loc': {
      const sub = pos[0];
      const locale = valOf('--locale');
      // Language belongs to Levi 🐆: when the sibling tool is present,
      // `loc translate` delegates to `levi translate --surface store` (same
      // files, same provenance headers — one implementation). `--legacy`
      // forces the built-in path; status/lint stay local (read-only, and
      // their output shape is depended on).
      const leviMjs = join(SHARED, 'levi', 'levi.mjs');
      if (sub === 'translate' && existsSync(leviMjs) && !flags.has('--legacy')) {
        const providerMap = { claude: 'claude-code', grok: 'grok', none: 'none' };
        const p = valOf('--provider');
        if (p === 'apple') warn('the apple provider is retired for translations (damaged locales) — levi will use its configured provider');
        const args = [leviMjs, 'translate', pos[1], '--surface', 'store', '--locale', locale || 'big8'];
        if (p && providerMap[p]) args.push('--provider', providerMap[p]);
        if (flags.has('--force')) args.push('--force');
        if (flags.has('--critique')) args.push('--critique');
        info(`delegating to levi 🐆 (use --legacy for rocket's built-in path)`);
        process.exit(await sh('node', args));
      }
      if (sub === 'translate') await cmdLocTranslate(pos[1], { locale, provider: valOf('--provider'), force: flags.has('--force'), critique: flags.has('--critique') });
      else if (sub === 'lint') { if (!(await cmdLocLint(pos[1]))) process.exitCode = 1; }
      else if (sub === 'status' || sub === undefined) await cmdLocStatus(pos[1], { locale });
      else { err(`unknown: rocket loc ${sub} — try status | translate | lint`); process.exit(1); }
      break;
    }
    case 'init-meta': await cmdInitMeta(pos[0]); break;
    case 'init-shots':
      if (flags.has('--all') || !pos[0]) { const cfg = await loadConfig(); for (const app of (cfg?.apps || [])) { try { await cmdInitShots(app.name); } catch (e) { warn(`${app.name}: ${e.message}`); } } }
      else await cmdInitShots(pos[0]);
      break;
    case 'shots': await cmdShots(pos[0], { upload: flags.has('--upload') }); break;
    case 'assets': await cmdAssets(pos[0], {
      all: flags.has('--all') || !pos[0], generate: flags.has('--generate'), init: flags.has('--init'),
      probe: flags.has('--probe'), upload: flags.has('--upload'), sheet: flags.has('--sheet'), locale: valOf('--locale'), dryRun: flags.has('--dry-run'),
    }); break;
    case 'build': await cmdBuildStore(pos[0], { store, forceLocal: flags.has('--local'), aab: valOf('--aab') }); break;
    case 'compliance': await cmdCompliance(pos[0], { all: flags.has('--all') || !pos[0], attach: flags.has('--attach') }); break;
    case 'territories': case 'availability': await cmdTerritories(pos[0], {
      all: flags.has('--all') || !pos[0], apply: flags.has('--apply'), reset: flags.has('--reset'),
      exclude: valOf('--exclude'), include: valOf('--include'), newTerritories: valOf('--new-territories'),
    }); break;
    case 'price': await cmdPrice(pos[0], { all: flags.has('--all') || !pos[0], apply: flags.has('--apply'), price: pos[1] }); break;
    case 'iap-price': await cmdIapPrice(pos[0], pos[1], pos[2], { apply: flags.has('--apply'), raiseExisting: flags.has('--raise-existing'), territory: valOf('--territory')?.toUpperCase() }); break;
    case 'promo': await cmdPromo(pos[0], { locale: valOf('--locale'), apply: flags.has('--apply') }); break;
    case 'draft': await cmdDraft(pos[0], pos[1]); break;
    case 'withdraw': await cmdWithdraw(pos[0], pos[1], { platform: valOf('--platform') }); break;
    case 'packs': await cmdPacks(pos[0]); break;
    case 'submit': await cmdSubmitStore(pos[0], pos[1], {
      store,
      // --platform feeds ASC filters verbatim; lowercase ios once looped forever on a 400.
      ascBuild: valOf('--build'), platform: valOf('--platform')?.toUpperCase().replace('MACOS', 'MAC_OS'), wait: !flags.has('--no-wait'), attachOnly: flags.has('--attach-only'),
      allowUnpublishedGc: flags.has('--allow-unpublished-gc'), cancelStuck: flags.has('--cancel-stuck'), noPacks: flags.has('--no-packs'),
      track: valOf('--track'), aab: valOf('--aab'), build: valOf('--build'), rollout: valOf('--rollout'), status: valOf('--status'), zip: valOf('--zip'),
    }); break;
    case 'gamecenter': case 'gc': await cmdGameCenter(pos[0], {
      dryRun: flags.has('--dry-run'),
      allowRisky: flags.has('--allow-risky'),
      allowArchive: flags.has('--allow-archive'),
    }); break;
    case 'ci': await cmdCi(pos[0], { run: valOf('--run'), limit: Number(valOf('--limit')) || 8 }); break;
    case 'release': await cmdRelease(pos[0], pos[1]); break;
    case 'ai': await cmdAi(pos[0], { instructions: valOf('--instructions'), provider: valOf('--provider') }); break;
    case 'qa': {
      // `rocket qa author` is an AI feature and lives here, not in qa.mjs
      // (the harness stays zero-AI; it just ignores *.draft.json files).
      if (rest[0] === 'author') { await cmdQaAuthor(pos[1], { round: valOf('--round'), provider: valOf('--provider') }); break; }
      // Bundled QA harness (see qa/README.md). Passes all args through;
      // bare `rocket qa` serves the newest round on the LAN.
      const { spawnSync } = await import('node:child_process');
      const qaPath = new URL('./qa/qa.mjs', import.meta.url).pathname;
      const r = spawnSync('node', [qaPath, ...rest.filter(a => a !== 'qa')], { stdio: 'inherit' });
      process.exit(r.status ?? 0);
    }
    case undefined: case 'help': case '--help': case '-h': usage(); break;
    default: err(`unknown command: ${cmd}`); usage(); process.exit(1);
  }
} catch (e) {
  err(e.message || String(e));
  process.exit(1);
}
