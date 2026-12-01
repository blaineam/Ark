#!/usr/bin/env node
// 🦝 Rocket — OS 27 App Store Creative Assets renderer.
//
//   node render.mjs --app MyApp                render MyApp's universal/header/search
//   node render.mjs --all                     every registered App Store app
//   node render.mjs --all --sheet             also build review/contact-sheet.png
//   node render.mjs --app MyApp --locale de-DE tagline from appstore-metadata.de-DE.md
//
// Outputs (exact ASC canvas sizes — see spec.md):
//   <app dir>/appstore-creative/universal.png   5244×2950 (16:9 master)
//   <app dir>/appstore-creative/header.png      3840×1646 (product page header)
//   <app dir>/appstore-creative/search.png      3840×2560 (search results, 3:2)
//   <app dir>/appstore-creative/preview/*-guides.png   safe-area overlay (review only)
//
// Per-app overrides in <app dir>/appstore-creative/creative.json:
//   { "title", "tagline", "icon", "accent": "#RRGGBB", "background", "theme": "dark|light" }
//
// Uses Monkr's Playwright + Chromium install — no dependencies of its own. Point it at a Monkr
// checkout with MONKR_DIR or "monkrDir" in ~/.rocket/config.json.

import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { loadConfig } from '../rocket/lib/config.mjs';
import { parseMetadata } from '../rocket/lib/metadata.mjs';
import { CREATIVE_SPECS as SPECS, creativeSkip } from '../rocket/lib/creative.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const APPS_ROOT = resolve(__dir, '..', '..');
let MONKR_DIR = '';   // set from the environment or the rocket config in main

/* ---------- small helpers ---------- */
const die = (m) => { console.error(`✗ ${m}`); process.exit(1); };
const log = (m) => console.log(m);

function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(12) !== 0x49484452) return null; // 'IHDR'
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

async function readJson(p) {
  try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; }
}

// Everything below calls find with an argument array: names inside a repo are
// untrusted, and a shell would expand `$(…)` in them.
const PRUNES = ['(', ...['.build', 'DerivedData', 'node_modules', 'target', 'Pods', '.git', '.claude', '.build-*', 'worktrees']
  .flatMap((n, i) => [...(i ? ['-o'] : []), '-name', n]), ')', '-prune'];

function find(args) {
  const out = spawnSync('find', args, { maxBuffer: 1 << 24 }).stdout?.toString().trim();
  return out ? out.split('\n') : [];
}

const findPruned = (dir, tests) => find([dir, ...PRUNES, '-o', ...tests, '-print']);

function findIconCandidates(dir) {
  return findPruned(dir, ['-type', 'f', '-path', '*.appiconset/*', '-name', '*.png']);
}

// Icon Composer bundles (OS 26+ apps often have no appiconset PNGs at all):
// take the largest raster/vector inside <dir>/**/*.icon/Assets/.
function findIconBundleAsset(dir) {
  const files = findPruned(dir, ['-type', 'f', '-path', '*.icon/*', '(', '-name', '*.png', '-o', '-name', '*.jpg', '-o', '-name', '*.svg', ')']);
  let best = null;
  for (const p of files) {
    let size = 0;
    try { size = statSync(p).size; } catch { /* vanished */ }
    const score = size * (/\.png$/i.test(p) ? 1.2 : 1);  // prefer PNG over jpg/svg
    if (!best || score > best.score) best = { p, score };
  }
  return best?.p || null;
}

async function discoverIcon(app, conf) {
  if (conf?.icon) {
    const p = isAbsolute(conf.icon) ? conf.icon : join(app.dir, conf.icon);
    if (existsSync(p)) return p;
    die(`${app.name}: creative.json icon not found: ${p}`);
  }
  let best = null;
  for (const p of findIconCandidates(app.dir)) {
    try {
      const buf = await readFile(p);
      const s = pngSize(buf); if (!s) continue;
      const bonus = /1024|marketing/i.test(p) ? 1.1 : 1;
      const score = s.w * s.h * bonus;
      if (!best || score > best.score) best = { p, score, w: s.w };
    } catch { /* unreadable candidate */ }
  }
  if (best) return best.p;
  const bundled = findIconBundleAsset(app.dir);
  if (bundled) return bundled;
  // fallback: an Icon Composer bundle in Apps/Icons (largest raster inside)
  const flat = app.name.replace(/[\s-]/g, '').toLowerCase();
  try {
    for (const entry of await readdir(join(APPS_ROOT, 'Icons'))) {
      if (!entry.toLowerCase().startsWith(flat)) continue;
      const bundle = join(APPS_ROOT, 'Icons', entry);
      const files = await readdir(bundle, { recursive: true });
      let cand = null;
      for (const f of files) {
        if (!/\.(png|svg)$/i.test(f)) continue;
        const fp = join(bundle, f);
        const sz = (await stat(fp)).size;
        if (!cand || sz > cand.sz) cand = { fp, sz };
      }
      if (cand) return cand.fp;
    }
  } catch { /* no Icons dir */ }
  return null;
}

// ---- Icon Composer bundles (.icon) --------------------------------------
// OS 26+ icons are a background fill + transparent glyph layers; rendering the
// raw glyph PNG alone loses the plate entirely (a see-through icon). Parse
// icon.json and composite like the OS does: fill → plate, layers → glyphs with
// their own tints, scales, and offsets. Colors: "srgb:r,g,b[,a]",
// "display-p3:…" (approximated as srgb), "extended-gray:w[,a]".

const rgbHex = (r, g, b) => '#' + [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('');

function parseIconColor(str) {
  if (typeof str !== 'string') return null;
  const i = str.indexOf(':');
  if (i < 0) return null;
  const space = str.slice(0, i);
  const n = str.slice(i + 1).split(',').map(Number);
  const c = (x) => Math.max(0, Math.min(255, Math.round(x * 255)));
  if (space === 'extended-gray') return Number.isFinite(n[0]) ? rgbHex(c(n[0]), c(n[0]), c(n[0])) : null;
  return n.length >= 3 && n.slice(0, 3).every(Number.isFinite) ? rgbHex(c(n[0]), c(n[1]), c(n[2])) : null;
}

function lighten(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const f = (x) => Math.round(x + (255 - x) * amt);
  return rgbHex(f((n >> 16) & 255), f((n >> 8) & 255), f(n & 255));
}

// A fill object → {css, accent}. "automatic-gradient" is Icon Composer's
// subtle lighter-at-top gradient of one color.
function fillToCss(fill) {
  if (!fill || typeof fill !== 'object') return null;
  if (fill['automatic-gradient']) {
    const c = parseIconColor(fill['automatic-gradient']);
    return c ? { css: `linear-gradient(180deg, ${lighten(c, 0.14)} 0%, ${c} 100%)`, accent: c } : null;
  }
  if (fill['linear-gradient']) {
    const cs = fill['linear-gradient'].map(parseIconColor).filter(Boolean);
    return cs.length ? { css: `linear-gradient(180deg, ${cs.join(', ')})`, accent: cs[0] } : null;
  }
  return null;
}

function layerVisibleInLight(l) {
  if (l.hidden === true) return false;
  for (const h of l['hidden-specializations'] || []) {
    if ((!h.appearance || h.appearance === 'light') && h.value === true) return false;
  }
  return true;
}

function layerFill(l) {
  if (l.fill) return l.fill;
  for (const s of l['fill-specializations'] || []) if (!s.appearance) return s.value;
  return null;
}

async function naturalWidth(p) {
  if (/\.svg$/i.test(p)) {
    const t = await readFile(p, 'utf8');
    const vb = /viewBox\s*=\s*["']([-\d.]+)[ ,]+([-\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)["']/.exec(t);
    if (vb) return parseFloat(vb[3]);
    const w = /\bwidth\s*=\s*["']([\d.]+)/.exec(t);
    return w ? parseFloat(w[1]) : 1024;
  }
  try { const s = pngSize(await readFile(p)); if (s) return s.w; } catch { /* unreadable */ }
  return 1024;
}

async function findIconBundle(app) {
  const [out] = findPruned(app.dir, ['-type', 'd', '-name', '*.icon']);
  if (out && existsSync(join(out, 'icon.json'))) return out;
  const flat = app.name.replace(/[\s-]/g, '').toLowerCase();
  try {
    for (const e of await readdir(join(APPS_ROOT, 'Icons'))) {
      if (e.toLowerCase() === `${flat}.icon` && existsSync(join(APPS_ROOT, 'Icons', e, 'icon.json')))
        return join(APPS_ROOT, 'Icons', e);
    }
  } catch { /* no Icons dir */ }
  return null;
}

// icon.json canvas is 1024pt; layer frac = scale × natural-size / 1024.
async function iconSpecFromBundle(bundle) {
  const j = JSON.parse(await readFile(join(bundle, 'icon.json'), 'utf8'));
  const plate = fillToCss(j.fill);
  const layers = [];
  const src = (j.groups || []).flatMap((g) => g.layers || []).filter(layerVisibleInLight);
  for (const l of src.slice(0, 3).reverse()) {   // JSON lists topmost first — draw bottom-up
    const img = join(bundle, 'Assets', l['image-name'] || '');
    if (!existsSync(img)) continue;
    const buf = await readFile(img);
    const mime = /\.svg$/i.test(img) ? 'image/svg+xml' : /\.jpe?g$/i.test(img) ? 'image/jpeg' : 'image/png';
    const tint = fillToCss(layerFill(l));
    const scale = l.position?.scale ?? 1;
    const [tx, ty] = l.position?.['translation-in-points'] || [0, 0];
    layers.push({
      dataUri: `data:${mime};base64,${buf.toString('base64')}`,
      tint: tint ? tint.css : null,
      frac: Math.max(0.05, Math.min(1.05, scale * (await naturalWidth(img)) / 1024)),
      dx: tx / 1024, dy: ty / 1024,
    });
  }
  return { plate: plate?.css || null, plateAccent: plate?.accent || null, layers };
}

// Brand color of last resort for (near-)monochrome icons: the app's own
// AccentColor.colorset. Components come as floats ("0.388") or hex ("0x67").
async function findAccentColor(dir) {
  const [out] = findPruned(dir, ['-type', 'd', '-name', 'AccentColor.colorset']);
  if (!out) return null;
  try {
    const j = JSON.parse(await readFile(join(out, 'Contents.json'), 'utf8'));
    for (const c of j.colors || []) {
      const comp = c.color?.components;
      if (!comp) continue;
      const to255 = (v) => typeof v === 'string' && v.startsWith('0x')
        ? parseInt(v, 16) : Math.round(parseFloat(v) * 255);
      const rgb = [comp.red, comp.green, comp.blue].map(to255);
      if (rgb.some((x) => !Number.isFinite(x))) continue;
      return '#' + rgb.map((x) => Math.max(0, Math.min(255, x)).toString(16).padStart(2, '0')).join('');
    }
  } catch { /* unreadable colorset */ }
  return null;
}

// Locales an app ships listing copy for (appstore-metadata.<locale>.md files).
async function localesFor(app) {
  const set = new Set();
  for (const base of [app.dir, join(APPS_ROOT, app.name)]) {
    try {
      for (const f of await readdir(base)) {
        const m = /^appstore-metadata\.([A-Za-z]{2,3}(?:-[A-Za-z]+)?)\.md$/.exec(f);
        if (m) set.add(m[1]);
      }
    } catch { /* no such dir */ }
  }
  return [...set].sort();
}

// Raw capture screenshots for the "showcase" style (real UI, no bezel —
// the template draws its own device frame). Skips iCloud " 2" dupes and
// Monkr-framed output; prefers iPhone captures.
function findShots(app, conf) {
  if (conf?.shots?.length) {
    return conf.shots.map((s) => isAbsolute(s) ? s : join(app.dir, s)).filter(existsSync);
  }
  // The rig's own SCREENSHOTS_DIR (from .local-screenshots.conf, app-dir-relative —
  // Blip uses docs/appstore-screenshots) wins; then the conventional locations.
  let confDir = null;
  try {
    const conf2 = readFileSync(join(app.dir, '.local-screenshots.conf'), 'utf8')
      .split('\n').find((l) => l.startsWith('SCREENSHOTS_DIR='))?.trim();
    const m = /^SCREENSHOTS_DIR=["']?([^"']+)["']?$/.exec(conf2 || '');
    if (m) confDir = isAbsolute(m[1]) ? m[1] : join(app.dir, m[1]);
  } catch { /* no conf */ }
  const roots = [...new Set([confDir, join(app.dir, 'screenshots'),
    app.xcodeproj ? join(dirname(app.xcodeproj), 'screenshots') : null].filter(Boolean))];
  for (const root of roots) {
    const files = find([root, '-maxdepth', '2', '-type', 'f', '-name', '*.png', '-not', '-name', '* 2.png', '-not', '-path', '*/framed/*']).sort();
    const phones = files.filter((f) => /iphone/i.test(f));
    if (phones.length) return phones.slice(0, 2);
  }
  return [];
}

// Monkr bezel for the showcase phone: the device + colour the app's own iPhone
// .monkr project uses (so the banner matches its App Store screenshots), read
// from Monkr's static/devices + devices.generated.json. Colours that don't
// exist for that device fall back to silver.
const COLOR_FALLBACK = { 'deep-blue': 'glacier', 'cosmic-orange': 'burgundy', 'white-titanium': 'silver' };
async function loadFrame(app) {
  let deviceId = 'iphone-18-pro-max', colorId = 'silver';
  const [found] = find([app.dir, '-maxdepth', '4', '-type', 'f', '-iname', '*iphone*.monkr', '-not', '-iname', '*imessage*', '-not', '-iname', '*web*']);
  if (found) {
    const o = (await readJson(found))?.sceneObjects?.[0];
    if (o?.deviceId) { deviceId = o.deviceId; colorId = o.deviceColorId || colorId; }
  }
  const reg = (await readJson(join(MONKR_DIR, 'src', 'lib', 'stores', 'devices.generated.json')))?.devices || [];
  const dev = reg.find((d) => d.id === deviceId) || reg.find((d) => d.id === 'iphone-18-pro-max');
  const colors = dev.colors.map((c) => c.slug);
  const color = colors.includes(colorId) ? colorId : colors.includes(COLOR_FALLBACK[colorId]) ? COLOR_FALLBACK[colorId] : colors.includes('silver') ? 'silver' : colors[0];
  const dir = join(MONKR_DIR, 'static', 'devices', dev.slug);
  const uri = async (f, mime) => `data:${mime};base64,${(await readFile(join(dir, f))).toString('base64')}`;
  return {
    bezel: await uri(`${color}.png`, 'image/png'), display: await uri('display.svg', 'image/svg+xml'),
    pngW: dev.pngW, pngH: dev.pngH, svgW: dev.svgW, svgH: dev.svgH, screenLeft: dev.screenLeft, screenTop: dev.screenTop,
    name: `${dev.id}/${color}`,
  };
}

async function readMeta(app, locale) {
  const suffix = !locale || locale === 'en-US' ? '' : `.${locale}`;
  for (const base of [app.dir, join(APPS_ROOT, app.name)]) {
    const p = join(base, `appstore-metadata${suffix}.md`);
    if (existsSync(p)) {
      try { return parseMetadata(await readFile(p, 'utf8')); } catch { /* unparsable */ }
    }
  }
  return {};
}

/* ---------- rendering ---------- */
async function launchBrowser() {
  if (!MONKR_DIR) die('set MONKR_DIR (or "monkrDir" in ~/.rocket/config.json) to a Monkr checkout');
  if (!existsSync(join(MONKR_DIR, 'node_modules', 'playwright-core')))
    die(`playwright-core not found in ${MONKR_DIR} — run a Monkr render once (or set MONKR_DIR)`);
  const req = createRequire(join(MONKR_DIR, 'package.json'));
  const { chromium } = req('playwright-core');
  return chromium.launch({ headless: true });
}

async function renderApp(page, app, { locale, kinds, guides, style }) {
  const outRoot = join(app.dir, 'appstore-creative');
  const outDir = !locale || locale === 'en-US' ? outRoot : join(outRoot, locale);
  const conf = await readJson(join(outRoot, 'creative.json'));
  const meta = await readMeta(app, locale);

  // Icon: prefer the Icon Composer bundle (plate + glyph layers, like the OS
  // renders it); fall back to a legacy full-bleed appiconset PNG.
  let icon = null;
  let iconDataUri = null;
  let plateAccent = null;
  const bundle = conf?.icon ? null : await findIconBundle(app);
  if (bundle) {
    const spec = await iconSpecFromBundle(bundle);
    if (spec.plate && spec.layers.length) {
      icon = spec;
      plateAccent = spec.plateAccent;
      iconDataUri = spec.layers[spec.layers.length - 1].dataUri;  // topmost glyph feeds the aura
    }
  }
  if (!icon) {
    const iconPath = await discoverIcon(app, conf);
    if (!iconPath) { console.warn(`⚠ ${app.name}: no app icon found — set "icon" in appstore-creative/creative.json`); return []; }
    const iconBuf = await readFile(iconPath);
    const mime = /\.svg$/i.test(iconPath) ? 'image/svg+xml' : /\.jpe?g$/i.test(iconPath) ? 'image/jpeg' : 'image/png';
    iconDataUri = `data:${mime};base64,${iconBuf.toString('base64')}`;
    icon = { legacy: iconDataUri };
  }
  const title = conf?.title || meta.name || app.name;
  const tagline = conf?.tagline ?? meta.subtitle ?? '';
  // field color: explicit creative.json accent > the icon's own plate color >
  // AccentColor.colorset rescue for monochrome legacy icons > sampling
  const accent = conf?.accent || plateAccent || null;
  const accentFallback = accent ? null : await findAccentColor(app.dir);

  // Default "showcase": the store shows the icon + name right next to these
  // placements, so the asset shows real UI instead. Apps with no raw phone captures fall back to the icon lockup.
  const effStyle = style || conf?.style || 'showcase';
  let shots = [];
  if (effStyle === 'showcase') {
    for (const s of findShots(app, conf)) {
      // A localized capture of the same scene (<dir>/<locale>/<name>.png,
      // written by rigs run with CAP_LOCALES) replaces the base frame in
      // that locale's variant; base en-US frames are the fallback.
      let src = s;
      if (locale && locale !== 'en-US') {
        const localized = join(dirname(s), locale, s.split('/').pop());
        if (existsSync(localized)) src = localized;
      }
      shots.push(`data:image/png;base64,${(await readFile(src)).toString('base64')}`);
    }
    if (!shots.length) console.warn(`⚠ ${app.name}: showcase style but no raw screenshots under screenshots/ — falling back to lockup`);
  }

  const frame = shots.length ? await loadFrame(app) : null;
  if (frame) log(`  frame ${app.name}: ${frame.name}`);
  await mkdir(join(outDir, 'preview'), { recursive: true });
  const made = [];
  for (const kind of kinds) {
    const spec = SPECS[kind];
    const payload = {
      kind, canvas: { w: spec.w, h: spec.h }, safe: spec.safe,
      title, tagline, icon, iconDataUri, accentFallback,
      style: shots.length ? effStyle : 'lockup', shots, frame, landscape: !!conf?.landscape,
      theme: conf?.theme, accent, background: conf?.background, aura: conf?.aura,
    };
    for (const withGuides of guides ? [false, true] : [false]) {
      await page.setViewportSize({ width: spec.w, height: spec.h });
      await page.goto(pathToFileURL(join(__dir, 'template.html')).href);
      await page.evaluate((p) => window.__init(p), { ...payload, guides: withGuides });
      const out = withGuides ? join(outDir, 'preview', `${kind}-guides.png`) : join(outDir, `${kind}.png`);
      await page.screenshot({ path: out, type: 'png' });
      made.push(out);
    }
    log(`  ✓ ${app.name}${locale && locale !== 'en-US' ? ` [${locale}]` : ''} ${kind} ${spec.w}×${spec.h}${tagline ? '' : ' (no tagline — appstore-metadata.md has no ## subtitle)'}`);
  }
  return made;
}

/* ---------- contact sheet ---------- */
async function buildSheet(page, apps, locale) {
  const rows = [];
  for (const app of apps) {
    const root = join(app.dir, 'appstore-creative');
    const dir = !locale || locale === 'en-US' ? root : join(root, locale);
    const cells = ['universal', 'header', 'search'].map((k) => {
      const p = join(dir, `${k}.png`);
      return existsSync(p)
        ? `<figure><img src="${pathToFileURL(p).href}"><figcaption>${k}</figcaption></figure>`
        : `<figure class="missing"><figcaption>${k} — missing</figcaption></figure>`;
    }).join('');
    rows.push(`<section><h2>${String(app.name).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</h2><div class="cells">${cells}</div></section>`);
  }
  const html = `<!doctype html><meta charset="utf-8"><style>
    body{font-family:-apple-system,sans-serif;background:#111;color:#eee;margin:0;padding:24px;width:2352px}
    h1{font-size:28px;margin:0 0 18px}h2{font-size:20px;margin:18px 0 8px}
    .cells{display:flex;gap:16px}figure{margin:0}
    img{height:220px;display:block;border-radius:10px}
    figcaption{font-size:13px;color:#9a9aa2;margin-top:4px}
    .missing{width:392px;height:220px;border:1px dashed #555;border-radius:10px;display:flex;align-items:center;justify-content:center}
    </style><h1>App Store Creative Assets — draft review (${new Date().toISOString().slice(0, 10)})</h1>${rows.join('')}`;
  const dir = join(__dir, 'review');
  await mkdir(dir, { recursive: true });
  const htmlPath = join(dir, 'contact-sheet.html');
  await writeFile(htmlPath, html);
  await page.setViewportSize({ width: 2400, height: 1200 });
  await page.goto(pathToFileURL(htmlPath).href);
  await page.waitForLoadState('networkidle');
  const out = join(dir, 'contact-sheet.png');
  await page.screenshot({ path: out, fullPage: true });
  log(`  ✓ contact sheet → ${out}`);
}

/* ---------- main ---------- */
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const valOf = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };

const cfg = await loadConfig();
MONKR_DIR = process.env.MONKR_DIR || cfg?.monkrDir || '';
if (!cfg?.apps?.length) die('no apps registered — run `rocket setup`');
let apps;
if (flag('--all')) { const skip = creativeSkip(cfg); apps = cfg.apps.filter((a) => !skip.has(a.name)); }
else {
  const name = valOf('--app');
  if (!name) die('usage: render.mjs --app <name> | --all  [--kinds universal,header,search] [--no-guides] [--locale <l>] [--sheet]');
  const app = cfg.apps.find((a) => a.name.toLowerCase() === name.toLowerCase());
  if (!app) die(`unknown app "${name}"`);
  apps = [app];
}
const kinds = (valOf('--kinds') || 'universal,header,search').split(',').filter((k) => SPECS[k]);
const localeArg = valOf('--locale');
const guides = !flag('--no-guides');

const browser = await launchBrowser();
try {
  const page = await browser.newPage();
  if (!flag('--sheet-only')) {
    for (const app of apps) {
      const locales = localeArg === 'all'
        ? [...new Set(['en-US', ...(await localesFor(app))])]
        : (localeArg ? localeArg.split(',') : ['en-US']);
      for (const locale of locales) {
        // guides overlays only for the source locale — layout is identical
        await renderApp(page, app, { locale, kinds, guides: guides && locale === 'en-US', style: valOf('--style') });
      }
    }
  }
  if (flag('--sheet') || flag('--sheet-only')) await buildSheet(page, apps, localeArg === 'all' ? 'en-US' : localeArg);
} finally {
  await browser.close();
}
