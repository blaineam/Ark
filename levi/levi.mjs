#!/usr/bin/env node
// Levi 🐆 — a lynx-eyed localizer: keeps every app speaking the Big 8.
//
//   levi status <app>       where every surface stands, per locale
//   levi translate <app>    AI-fill the gaps (files only — review, then ship)
//   levi audit <app>        find what the catalog is missing (--deep: compiler-proven)
//   levi lint <app>         placeholder/length/glossary validation (CI-able, no AI)
//
// Levi owns LANGUAGE for the suite: Rocket ships listings Levi translated,
// Soren gates releases, Knox audits security, Monkr frames screenshots.
// Zero dependencies; Node >= 18. See README.md and docs/.
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { relative } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { c, mascot, ok, info, warn, err, step, skip, quip, quips, pick } from './lib/brand.mjs';
import {
  CONFIG_PATH, loadConfig, saveConfig, loadRocketRegistry, appsRoot,
  registeredApps, resolveApp, loadAppConfig, loadLocConfig, APP_TEMPLATE,
} from './lib/config.mjs';
import {
  BIG8, SOURCE_LOCALE, LOCALES, localeName, localeEndonym, xcodeCode,
  androidQualifier, fromXcode, resolveLocales, EXPANSION, DEFAULT_TONE,
} from './lib/locales.mjs';
import { PROVIDERS, detectProviders, resolveProvider, complete, parseJsonArray, ariBaseUrl } from './lib/ai.mjs';
import { SECRETS, keychainSet, fileSet, mask, credentialsFileMode } from './lib/secrets.mjs';
import { lintUnit, hasSectionHeading } from './lib/lint.mjs';
import { askSecret } from './lib/prompt.mjs';
import * as xc from './lib/xcstrings.mjs';
import * as store from './lib/store.mjs';
import * as android from './lib/android.mjs';
import * as jsondir from './lib/jsondir.mjs';
import { deepBuild, harvestStringsdata, diffKeys } from './lib/audit.mjs';

// ── Surface detection ──────────────────────────────────────────────────────
// { catalogs: [paths], store: srcPath|null, android: resDir|null, web: cfg|null }
async function surfacesFor(app, appCfg) {
  const catalogs = [];
  for (const p of await xc.findCatalogs(app.dir, { extra: appCfg.catalogs || [] })) {
    try {
      const { root } = await xc.parseCatalog(p);
      const { units } = xc.unitsOf(root);
      if (units.length) catalogs.push(p);
    } catch { warn(`unparseable catalog skipped: ${p}`); }
  }
  return {
    catalogs,
    store: store.metadataPathFor(app, SOURCE_LOCALE),
    android: android.resDirFor(app.dir, appCfg),
    web: appCfg.web || null,
  };
}

function resolveSurfaceList(value, surfaces) {
  const known = ['catalogs', 'store', 'android', 'web'];
  const wanted = !value || value === 'all' ? known : value.split(',').map((s) => s.trim());
  const bad = wanted.filter((s) => !known.includes(s));
  if (bad.length) { err(`unknown surface(s): ${bad.join(', ')} — expected ${known.join(', ')} or all`); process.exit(1); }
  return wanted.filter((s) =>
    (s === 'catalogs' && surfaces.catalogs.length) ||
    (s === 'store' && surfaces.store) ||
    (s === 'android' && surfaces.android) ||
    (s === 'web' && surfaces.web));
}

const relPath = (app, p) => relative(app.dir, p) || p;

// ── The batch translation engine (catalogs / android / web share it) ───────
// Items: [{ id, source, note?, plural? }]. Returns { got: Map(id→text), failed: [{item, reason}] }.
function buildBatchPrompt({ appName, ascLocale, items, glossary, tone, styleNote }) {
  const preferred = Object.entries(glossary.prefer || {})
    .filter(([, m]) => m[ascLocale])
    .map(([en, m]) => `  "${en}" → "${m[ascLocale]}"`)
    .join('\n');
  const instructions = [
    `You are Levi, a professional software localizer translating app UI strings into ${localeEndonym(ascLocale)} (${localeName(ascLocale)}).`,
    'Translations must read like the platform\'s own strings in that language: concise, idiomatic, natural.',
    'You output ONLY a JSON array — no prose, no markdown fences.',
  ].join(' ');
  const rules = [
    `- Translate into ${localeEndonym(ascLocale)} only.`,
    '- Keep every format specifier: %@, %lld, %1$@, %%, ${var} — same arguments, same types, placed where the grammar needs them.',
    '- If your word order reads the arguments in a different order than the English does, you MUST switch to numbered specifiers — %1$@, %2$lld — numbered by the position the argument has in the ENGLISH string. Bare %@ and %lld are read in the order they appear, so reordering them silently hands each value to the wrong slot: an English "%lld files in %@" reordered to "%@ 内の %lld 個" reads the count as text and the folder as a number, and the app crashes.',
    '- Keep these EXACTLY as written, untranslated (product and platform names):',
    `    ${glossary.neverTranslate.join(', ')}`,
    preferred ? `- Use these house translations:\n${preferred}` : null,
    tone ? `- ${tone}` : null,
    styleNote,
    '- These are UI strings: keep them as short as the original, or shorter. No trailing periods on labels that have none.',
    '- If a string has no translatable content (a bare specifier, a symbol), return it unchanged.',
    '- "note" is developer context; "plural" names the plural category that variant serves.',
  ].filter(Boolean).join('\n');
  const prompt = [
    `App: ${appName} — translate these UI strings.`,
    '',
    'Rules:',
    rules,
    '',
    'Input (JSON array):',
    JSON.stringify(items.map(({ id, source, note, plural }) => ({ id, en: source, ...(note ? { note } : {}), ...(plural ? { plural } : {}) })), null, 1),
    '',
    `Output: a JSON array [{"id":"…","t":"<${localeName(ascLocale)} translation>"}] covering EVERY id above, and nothing else.`,
  ].join('\n');
  return { instructions, prompt };
}

async function translateBatch({ appName, ascLocale, items, glossary, tone, styleNote, lintStyle, provider, model, prefs, log }) {
  const { instructions, prompt } = buildBatchPrompt({ appName, ascLocale, items, glossary, tone, styleNote });
  const got = new Map();
  const failed = [];
  let parsed;
  try {
    const res = await complete({ prompt, instructions, provider, model, prefs, log });
    parsed = parseJsonArray(res.text);
  } catch (e) {
    return { got, failed: items.map((item) => ({ item, reason: e.message })) };
  }
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const row of parsed) {
    const item = byId.get(row?.id);
    if (!item) continue;
    const text = typeof row.t === 'string' ? row.t : (typeof row.translation === 'string' ? row.translation : null);
    if (text == null) { failed.push({ item, reason: 'no translation in reply' }); byId.delete(row.id); continue; }
    const { problems } = lintUnit(item.source, text, { glossary, style: lintStyle, locale: ascLocale });
    if (problems.length) failed.push({ item, reason: problems.join('; ') });
    else got.set(item.id, text);
    byId.delete(row.id);
  }
  for (const item of byId.values()) failed.push({ item, reason: 'missing from reply' });
  return { got, failed };
}

// One-at-a-time retry with the failure reason in the prompt.
async function retryOne({ appName, ascLocale, item, reason, glossary, tone, styleNote, lintStyle, provider, model, prefs }) {
  const { instructions, prompt } = buildBatchPrompt({ appName, ascLocale, items: [item], glossary, tone, styleNote });
  const hinted = `${prompt}\n\nA previous attempt failed validation: ${reason}. Fix exactly that.`;
  try {
    const res = await complete({ prompt: hinted, instructions, provider, model, prefs });
    const parsed = parseJsonArray(res.text);
    const text = parsed?.[0]?.t;
    if (typeof text !== 'string') return null;
    const { problems } = lintUnit(item.source, text, { glossary, style: lintStyle, locale: ascLocale });
    return problems.length ? null : text;
  } catch { return null; }
}

async function runBatches({ appName, ascLocale, items, batchSize, lintStyle, styleNote, glossary, tone, provider, model, prefs }) {
  const applied = new Map();
  const hardFailures = [];
  for (let at = 0; at < items.length; at += batchSize) {
    const slice = items.slice(at, at + batchSize);
    info(c.dim(`batch ${Math.floor(at / batchSize) + 1}/${Math.ceil(items.length / batchSize)} · ${slice.length} strings`));
    const { got, failed } = await translateBatch({ appName, ascLocale, items: slice, glossary, tone, styleNote, lintStyle, provider, model, prefs, log: (m) => {} });
    for (const [id, text] of got) applied.set(id, text);
    for (const { item, reason } of failed) {
      const fixed = await retryOne({ appName, ascLocale, item, reason, glossary, tone, styleNote, lintStyle, provider, model, prefs });
      if (fixed != null) applied.set(item.id, fixed);
      else hardFailures.push({ item, reason });
    }
  }
  return { applied, hardFailures };
}

// ── translate: catalogs ────────────────────────────────────────────────────
async function translateCatalogs(app, surfaces, targets, opts, ctx) {
  const { glossary, tone, provider, model, prefs } = ctx;
  let wroteAny = false, failures = 0;
  for (const path of surfaces.catalogs) {
    const catalog = await xc.parseCatalog(path);
    const { units } = xc.unitsOf(catalog.root);
    if (!catalog.roundTrips) info(c.dim(`${relPath(app, path)}: legacy formatting — Levi preserves it as-is`));
    for (const asc of targets) {
      const xl = xcodeCode(asc);
      if (xl === (catalog.root.get?.('sourceLanguage') || 'en')) continue;
      const todo = units.filter((u) => opts.force || xc.unitStatus(catalog.root, u, xl) === 'missing' || xc.unitStatus(catalog.root, u, xl) === 'new');
      if (!todo.length) { skip(`${relPath(app, path)} → ${xl}: current`); continue; }
      step(`${relPath(app, path)} → ${localeName(asc)} ${c.dim(`(${todo.length} strings · ${provider})`)}`);
      if (opts.dryRun) { info(`would translate: ${todo.slice(0, 8).map((u) => JSON.stringify(u.key)).join(', ')}${todo.length > 8 ? ` … +${todo.length - 8}` : ''}`); continue; }
      const items = todo.map((u, i) => ({ id: `u${i}`, source: u.source, note: u.comment, plural: u.plural, unit: u }));
      const { applied, hardFailures } = await runBatches({
        appName: app.name, ascLocale: asc, items, batchSize: opts.batch,
        lintStyle: 'apple', styleNote: null, glossary, tone: tone[asc] ?? DEFAULT_TONE[asc], provider, model, prefs,
      });
      for (const item of items) {
        const text = applied.get(item.id);
        if (text != null) xc.applyTranslation(catalog, item.unit, xl, text, { state: opts.markReview ? 'needs_review' : 'translated' });
      }
      for (const { item, reason } of hardFailures) warn(`${xl} ${JSON.stringify(item.unit.key).slice(0, 60)}: ${reason}`);
      failures += hardFailures.length;
      if (applied.size) {
        await xc.writeCatalog(catalog);
        wroteAny = true;
        ok(`${relPath(app, path)}: wrote ${applied.size}/${todo.length} ${localeName(asc)} strings${opts.markReview ? ' (state: needs_review)' : ''}`);
      }
    }
  }
  return { wroteAny, failures };
}

// ── translate: store metadata (the Rocket loc port) ────────────────────────
async function translateStore(app, surfaces, targets, opts, ctx) {
  const { glossary, tone, provider, model, prefs } = ctx;
  const scan = await store.storeScan(app);
  if (!scan) return { wroteAny: false, failures: 0 };
  let wroteAny = false, failures = 0;
  for (const loc of targets) {
    const existingPath = store.metadataPathFor(app, loc);
    const existing = existingPath ? store.parseMetadata(await readFile(existingPath, 'utf8')) : {};
    const drift = scan.locales[loc] || { missing: store.translatableKeys(scan.sourceFields), stale: [], translated: [] };
    const todo = opts.force ? store.translatableKeys(scan.sourceFields) : [...drift.missing, ...drift.stale];
    if (!todo.length) { skip(`store → ${loc}: current`); continue; }
    step(`store metadata → ${localeName(loc)} ${c.dim(`(${todo.join(', ')} · ${provider})`)}`);
    if (opts.dryRun) continue;

    const out = { ...existing };
    const hashes = {};
    for (const key of store.translatableKeys(scan.sourceFields)) hashes[key] = store.sourceHash(scan.sourceFields[key]);
    for (const key of store.COPIED) if (scan.sourceFields[key]) out[key] = scan.sourceFields[key];

    for (const field of todo) {
      const source = scan.sourceFields[field];
      if (!source) continue;
      const { instructions, prompt } = store.buildStorePrompt({
        app: app.name, locale: loc, field, source, glossary,
        tone: tone[loc] ?? DEFAULT_TONE[loc],
        priorTranslation: drift.stale.includes(field) ? existing[field] : null,
      });
      const max = store.fieldMax(field);
      let text;
      try {
        text = (await complete({ prompt, instructions, provider, model, prefs, log: (m) => info(c.dim(m)) })).text.trim();
      } catch (e) { warn(`${loc} ${field}: ${e.message}`); failures++; continue; }
      if (!text) { warn(`${loc} ${field}: empty response — skipped`); failures++; continue; }

      // Retry on overflow rather than shipping a field the store will truncate
      // mid-word: models routinely blow the 30-char subtitle cap, and telling
      // them the actual overage is what fixes it.
      for (let attempt = 0; max && text.length > max && attempt < 2; attempt++) {
        warn(`${loc} ${field}: ${text.length} chars > ${max} — retrying shorter (${attempt + 1}/2)`);
        const retry = [
          prompt, '',
          `Your previous attempt was ${text.length} characters — ${text.length - max} too many:`, text,
          `Rewrite it to fit in ${max} characters. Keep the meaning and the natural phrasing; cut words, do not truncate.`,
          `Count the characters before answering. Output ONLY the shortened ${localeName(loc)} text.`,
        ].join('\n');
        try {
          const shorter = (await complete({ prompt: retry, instructions, provider, model, prefs })).text.trim();
          if (shorter && shorter.length <= text.length) text = shorter;
        } catch { break; }
      }

      // Most store problems are advisory (the human reviews the diff); this one is never written.
      if (hasSectionHeading(text)) { warn(`${loc} ${field}: reply contains a "## field" heading — skipped`); failures++; hashes[field] = 'rejected'; continue; }
      const { problems } = lintUnit(source, text, { glossary, field: store.baseField(field), max, locale: loc, expansion: EXPANSION[loc] });
      problems.forEach((pr) => warn(`${loc} ${field}: ${pr}`));
      if (opts.critique) {
        const cq = store.buildCritiquePrompt({ app: app.name, locale: loc, field, source, translation: text, glossary });
        try {
          const verdict = (await complete({ prompt: cq.prompt, instructions: cq.instructions, provider, model, prefs })).text.trim();
          const first = verdict.split('\n')[0];
          if (/VERDICT:\s*ok/i.test(first)) info(c.dim(`  ${field}: ${first}`));
          else warn(`${loc} ${field}: ${verdict.split('\n').slice(0, 3).join(' ')}`);
        } catch { /* critique is advisory */ }
      }
      out[field] = text;
      info(`${field} ${c.dim(`${source.length} → ${text.length} chars`)}`);
    }

    const md = store.renderLocaleFile({ app: app.name, locale: loc, fields: out, hashes, provider });
    const outPath = existingPath || store.metadataWritePathFor(app, loc);
    await writeFile(outPath, md);
    wroteAny = true;
    ok(`wrote ${outPath} ${c.dim(`(${todo.length} field${todo.length === 1 ? '' : 's'})`)}`);
  }
  return { wroteAny, failures };
}

// ── translate: android ─────────────────────────────────────────────────────
async function translateAndroid(app, surfaces, targets, opts, ctx) {
  const { glossary, tone, provider, model, prefs } = ctx;
  const { base } = await android.loadAndroid(surfaces.android);
  let wroteAny = false, failures = 0;
  for (const asc of targets) {
    const target = await android.loadTarget(surfaces.android, asc);
    const gaps = opts.force ? base.strings.filter((s) => s.translatable) : android.androidGaps(base, target.entries);
    if (!gaps.length) { skip(`android → ${androidQualifier(asc)}: current`); continue; }
    step(`android → ${localeName(asc)} ${c.dim(`(${gaps.length} strings · ${provider})`)}`);
    if (opts.dryRun) { info(`would translate: ${gaps.slice(0, 8).map((g) => g.name).join(', ')}${gaps.length > 8 ? ` … +${gaps.length - 8}` : ''}`); continue; }
    const items = gaps.map((g, i) => ({ id: `a${i}`, source: g.value, note: g.name, entry: g }));
    const { applied, hardFailures } = await runBatches({
      appName: app.name, ascLocale: asc, items, batchSize: opts.batch,
      lintStyle: 'android',
      styleNote: '- These are Android resource values: keep \\n and \\\' escape sequences exactly as written; escape any apostrophe you introduce as \\\'.',
      glossary, tone: tone[asc] ?? DEFAULT_TONE[asc], provider, model, prefs,
    });
    for (const item of items) {
      const text = applied.get(item.id);
      if (text != null) target.entries.set(item.entry.name, text);
    }
    for (const { item, reason } of hardFailures) warn(`${asc} ${item.entry.name}: ${reason}`);
    failures += hardFailures.length;
    if (applied.size) {
      const p = await android.writeTarget(surfaces.android, asc, base, target.entries);
      wroteAny = true;
      ok(`wrote ${relPath(app, p)} ${c.dim(`(${applied.size}/${gaps.length} strings)`)}`);
    }
  }
  return { wroteAny, failures };
}

// ── translate: web/JSON ────────────────────────────────────────────────────
async function translateWeb(app, surfaces, targets, opts, ctx) {
  const { glossary, tone, provider, model, prefs } = ctx;
  const cfg = surfaces.web;
  const pages = await jsondir.sourcePages(app.dir, cfg);
  if (!pages.length) { warn(`web surface configured but no source files match ${cfg.pattern} in ${cfg.dir}`); return { wroteAny: false, failures: 0 }; }
  let wroteAny = false, failures = 0;
  for (const asc of targets) {
    for (const { page, path } of pages) {
      const src = await jsondir.loadJson(path);
      if (!src) continue;
      const tgtPath = jsondir.targetPathFor(app.dir, cfg, page, asc);
      const tgt = (await jsondir.loadJson(tgtPath)) || {};
      const gaps = opts.force ? jsondir.jsonGaps(src, {}) : jsondir.jsonGaps(src, tgt);
      if (!gaps.length) { skip(`web ${page ?? ''} → ${xcodeCode(asc)}: current`); continue; }
      step(`web ${page ?? relPath(app, path)} → ${localeName(asc)} ${c.dim(`(${gaps.length} strings · ${provider})`)}`);
      if (opts.dryRun) continue;
      const items = gaps.map((gp, i) => ({ id: `w${i}`, source: gp.source, note: gp.path.join('.'), gap: gp }));
      const { applied, hardFailures } = await runBatches({
        appName: app.name, ascLocale: asc, items, batchSize: opts.batch,
        lintStyle: 'apple',
        styleNote: '- Preserve any {placeholder} or ${placeholder} tokens exactly.',
        glossary, tone: tone[asc] ?? DEFAULT_TONE[asc], provider, model, prefs,
      });
      const appliedByPath = new Map();
      for (const item of items) {
        const text = applied.get(item.id);
        if (text != null) appliedByPath.set(item.gap.path.join(' '), text);
      }
      for (const { item, reason } of hardFailures) warn(`${asc} ${item.note}: ${reason}`);
      failures += hardFailures.length;
      if (appliedByPath.size) {
        await jsondir.writeJson(tgtPath, jsondir.mergeTarget(src, tgt, appliedByPath));
        wroteAny = true;
        ok(`wrote ${relPath(app, tgtPath)} ${c.dim(`(${appliedByPath.size}/${gaps.length} strings)`)}`);
      }
    }
  }
  return { wroteAny, failures };
}

// ── commands ───────────────────────────────────────────────────────────────
async function appContext(name) {
  const cfg = await loadConfig();
  const rocket = await loadRocketRegistry();
  const app = await resolveApp(name, { cfg, rocket });
  app.appsRoot = await appsRoot(cfg, rocket);
  const appCfg = await loadAppConfig(app.dir);
  const surfaces = await surfacesFor(app, appCfg);
  return { cfg, rocket, app, appCfg, surfaces };
}

async function cmdTranslate(name, opts) {
  if (!name) { err('usage: levi translate <app> [--surface catalogs|store|android|web|all] [--locale big8|<l,l>|all] [--provider p] [--dry-run]'); process.exit(1); }
  const { cfg, app, appCfg, surfaces } = await appContext(name);
  const provider = resolveProvider(cfg, opts.provider);
  if (provider === 'none') { err('no AI provider available — run `levi setup` (or pass --provider; see docs/providers.md)'); process.exit(1); }
  quip(pick(quips.start));

  const locCfg = await loadLocConfig(app.dir, { appName: app.name, cfg });
  const excluded = [...new Set([...(locCfg.excludeLocales || []), ...(appCfg.excludeLocales || [])])];
  const present = [...new Set([
    ...(await store.localesOnDisk(app)),
    ...surfaces.catalogs.length ? (await Promise.all(surfaces.catalogs.map(async (p) => xc.catalogLocales((await xc.parseCatalog(p)).root).map(fromXcode).filter(Boolean)))).flat() : [],
  ])];
  let targets = resolveLocales(opts.locale || 'big8', { present }).filter((l) => l !== SOURCE_LOCALE);
  const blocked = targets.filter((l) => excluded.includes(l));
  if (blocked.length) warn(`${app.name}: skipping ${blocked.join(', ')}${locCfg.excludeReason ? ` — ${locCfg.excludeReason}` : ''}`);
  targets = targets.filter((l) => !excluded.includes(l));
  if (!targets.length) { err('nothing to translate: every requested locale is excluded or en-US'); process.exit(1); }

  const wanted = resolveSurfaceList(opts.surface, surfaces);
  if (!wanted.length) { err(`${app.name}: no localization surfaces found (no .xcstrings, no appstore-metadata.md, no Android res, no web config)`); process.exit(1); }
  info(`${app.name} · surfaces: ${wanted.join(', ')} · locales: ${targets.join(', ')} · provider: ${provider}${opts.dryRun ? c.yellow(' · DRY RUN') : ''}`);

  const ctx = { glossary: locCfg.glossary, tone: locCfg.tone || {}, provider, model: opts.model, prefs: cfg };
  let failures = 0, wroteAny = false;
  for (const s of wanted) {
    const fn = { catalogs: translateCatalogs, store: translateStore, android: translateAndroid, web: translateWeb }[s];
    const r = await fn(app, surfaces, targets, opts, ctx);
    failures += r.failures;
    wroteAny ||= r.wroteAny;
  }

  if (opts.dryRun) { console.log(c.dim('\n  dry run — nothing written. Drop --dry-run to translate.\n')); return; }
  if (wroteAny) {
    console.log(c.dim(`\n  Review the diffs, then: git diff · levi lint ${app.name} · rocket meta ${app.name} --locale all (store copy)\n`));
    quip(pick(quips.done));
  } else info('everything already current — nothing written');
  if (failures) { warn(`${failures} string(s) failed validation after retries — translate them by hand or re-run`); process.exitCode = 1; }
}

async function cmdStatus(name, opts) {
  const cfgAll = await loadConfig();
  const rocket = await loadRocketRegistry();
  if (!name || opts.all) {
    // Board: every app × Big 8, worst surface state per cell.
    const apps = await registeredApps(cfgAll, rocket);
    if (!apps.length) { err('no apps registered — run `levi setup`, or pass an app directory'); process.exit(1); }
    console.log(c.tawny(c.bold('\n🐆 localization coverage — the Big 8\n')));
    console.log(`  ${c.dim('app'.padEnd(14))}${BIG8.map((l) => c.dim(l.padEnd(9))).join('')}`);
    for (const entry of apps) {
      try {
        const { app, appCfg, surfaces } = await appContext(entry.name);
        if (!surfaces.catalogs.length && !surfaces.store && !surfaces.android && !surfaces.web) {
          console.log(`  ${entry.name.padEnd(14)}${c.dim('no localization surfaces')}`);
          continue;
        }
        const locCfg = await loadLocConfig(app.dir, { appName: app.name, cfg: cfgAll });
        const gapsPerLocale = await localeGapCounts(app, surfaces);
        const cells = BIG8.map((l) => {
          if ((locCfg.excludeLocales || []).includes(l)) return c.dim('n/a'.padEnd(9));
          const g = gapsPerLocale[l];
          if (!g || g.total === 0) return c.dim('—'.padEnd(9));
          if (g.missing === 0 && g.stale === 0) return c.green('✓'.padEnd(9));
          const label = g.missing ? `${g.missing} gap${g.missing === 1 ? '' : 's'}` : `${g.stale} stale`;
          return (g.missing ? c.yellow : c.yellow)(label.padEnd(9));
        });
        console.log(`  ${entry.name.padEnd(14)}${cells.join('')}`);
      } catch (e) {
        console.log(`  ${entry.name.padEnd(14)}${c.dim(e.message.split('\n')[0])}`);
      }
    }
    console.log(c.dim('\n  ✓ = every surface current · N gaps = untranslated strings/fields · stale = en-US moved on · — = no surface\n'));
    return;
  }

  const { cfg, app, surfaces } = await appContext(name);
  console.log(c.tawny(c.bold(`\n🐆 ${app.name} — localization status\n`)));
  const locCfg = await loadLocConfig(app.dir, { appName: app.name, cfg });
  const excluded = locCfg.excludeLocales || [];
  const wantedAsc = BIG8.filter((l) => !excluded.includes(l));
  if (excluded.length) info(c.dim(`excluded: ${excluded.join(', ')}${locCfg.excludeReason ? ` (${locCfg.excludeReason})` : ''}`));

  if (surfaces.catalogs.length) {
    step(`string catalogs (${surfaces.catalogs.length})`);
    for (const p of surfaces.catalogs) {
      const { root } = await xc.parseCatalog(p);
      const { units, skipped } = xc.unitsOf(root);
      const cov = xc.coverage(root, wantedAsc.map(xcodeCode));
      const cells = wantedAsc.map((l) => {
        const cv = cov[xcodeCode(l)];
        if (cv.missing === 0 && cv.needsReview === 0) return c.green(`${xcodeCode(l)} ✓`);
        if (cv.missing) return c.yellow(`${xcodeCode(l)} ${cv.missing}!`);
        return c.frost(`${xcodeCode(l)} ${cv.needsReview}r`);
      });
      console.log(`  ${relPath(app, p)} ${c.dim(`(${units.length} units${skipped.doNotTranslate ? `, ${skipped.doNotTranslate} no-translate` : ''}${skipped.stale ? `, ${skipped.stale} stale` : ''})`)}`);
      console.log(`    ${cells.join('  ')}`);
    }
  } else skip('string catalogs — none found');

  if (surfaces.store) {
    step('store metadata (appstore-metadata.md)');
    const scan = await store.storeScan(app);
    const cells = wantedAsc.map((l) => {
      const d = scan.locales[l];
      if (!d) return c.red(`${l} —`);
      if (d.missing.length) return c.yellow(`${l} ${d.missing.length}!`);
      if (d.stale.length) return c.yellow(`${l} ${d.stale.length} stale`);
      return c.green(`${l} ✓`);
    });
    console.log(`    ${cells.join('  ')}`);
  } else skip('store metadata — none found');

  if (surfaces.android) {
    step(`android resources (${relPath(app, surfaces.android)})`);
    const { base } = await android.loadAndroid(surfaces.android);
    const cov = await android.androidCoverage(surfaces.android, base, wantedAsc);
    const cells = wantedAsc.map((l) => {
      const cv = cov[l];
      return cv.missing ? c.yellow(`${androidQualifier(l).replace('values-', '')} ${cv.missing}!`) : c.green(`${androidQualifier(l).replace('values-', '')} ✓`);
    });
    console.log(`    ${cells.join('  ')} ${c.dim(`(${base.strings.filter((s) => s.translatable).length} strings)`)}`);
    if (base.plurals.length) info(c.dim(`  ${base.plurals.length} <plurals> blocks — not yet managed by Levi, translate by hand`));
  } else skip('android resources — none found');

  if (surfaces.web) {
    step(`web/JSON (${surfaces.web.dir} · ${surfaces.web.pattern})`);
    const cov = await jsondir.jsonCoverage(app.dir, surfaces.web, wantedAsc);
    const cells = wantedAsc.map((l) => {
      const cv = cov[l];
      return cv.missing ? c.yellow(`${xcodeCode(l)} ${cv.missing}!`) : c.green(`${xcodeCode(l)} ✓`);
    });
    console.log(`    ${cells.join('  ')}`);
  } else skip('web/JSON — not configured (declare in levi.config.mjs)');

  console.log(c.dim('\n  ✓ current · N! untranslated · Nr needs review · fill gaps: levi translate ' + app.name + '\n'));
}

// Worst-case gap counts per ASC locale across all surfaces (for the board).
async function localeGapCounts(app, surfaces) {
  const out = {};
  const bump = (l, missing, stale = 0, total = 1) => {
    const o = (out[l] ??= { missing: 0, stale: 0, total: 0 });
    o.missing += missing; o.stale += stale; o.total += total;
  };
  for (const p of surfaces.catalogs) {
    const { root } = await xc.parseCatalog(p);
    const cov = xc.coverage(root, BIG8.map(xcodeCode));
    for (const asc of BIG8) {
      const cv = cov[xcodeCode(asc)];
      bump(asc, cv.missing, 0, cv.total);
    }
  }
  if (surfaces.store) {
    const scan = await store.storeScan(app);
    for (const asc of BIG8) {
      const d = scan.locales[asc];
      const fields = store.translatableKeys(scan.sourceFields).length;
      if (!d) bump(asc, fields, 0, fields);
      else bump(asc, d.missing.length, d.stale.length, fields);
    }
  }
  if (surfaces.android) {
    const { base } = await android.loadAndroid(surfaces.android);
    const cov = await android.androidCoverage(surfaces.android, base, BIG8);
    for (const asc of BIG8) bump(asc, cov[asc].missing, 0, cov[asc].total);
  }
  if (surfaces.web) {
    const cov = await jsondir.jsonCoverage(app.dir, surfaces.web, BIG8);
    for (const asc of BIG8) bump(asc, cov[asc].missing, 0, cov[asc].total);
  }
  return out;
}

async function cmdAudit(name, opts) {
  if (!name) { err('usage: levi audit <app> [--deep] [--ci] [--scheme S] [--destination D]'); process.exit(1); }
  const { app, appCfg, surfaces } = await appContext(name);
  console.log(c.tawny(c.bold(`\n🐆 ${app.name} — localization audit\n`)));
  let problems = 0;

  for (const p of surfaces.catalogs) {
    const { root } = await xc.parseCatalog(p);
    const { units, skipped } = xc.unitsOf(root);
    const locales = xc.catalogLocales(root).filter((l) => l !== (root.get?.('sourceLanguage') || 'en'));
    step(`${relPath(app, p)} ${c.dim(`(${units.length} units, ${locales.length} locales)`)}`);
    for (const xl of locales) {
      const missing = units.filter((u) => xc.unitStatus(root, u, xl) === 'missing' || xc.unitStatus(root, u, xl) === 'new');
      const review = units.filter((u) => xc.unitStatus(root, u, xl) === 'needs_review');
      if (missing.length) {
        warn(`${xl}: ${missing.length} untranslated — ${missing.slice(0, opts.verbose ? 1000 : 6).map((u) => JSON.stringify(u.key)).join(', ')}${!opts.verbose && missing.length > 6 ? ` … +${missing.length - 6}` : ''}`);
        problems += missing.length;
      }
      if (review.length) { info(`${xl}: ${review.length} marked needs_review`); }
    }
    if (skipped.stale) { info(`${skipped.stale} stale keys (no longer extracted from code) — prune in Xcode`); }
    // Placeholder integrity across every translation.
    const glossary = (await loadLocConfig(app.dir, { appName: app.name })).glossary;
    for (const u of units) {
      for (const xl of locales) {
        const v = xc.unitValue(root, u, xl);
        if (v == null) continue;
        const { problems: pr } = lintUnit(u.source, v, { glossary, locale: fromXcode(xl) || xl });
        for (const msg of pr) { warn(`${xl} ${JSON.stringify(u.key).slice(0, 50)}: ${msg}`); problems++; }
      }
    }
  }

  if (surfaces.store) {
    const scan = await store.storeScan(app);
    step('store metadata');
    for (const [loc, d] of Object.entries(scan.locales)) {
      if (d.missing.length) { warn(`${loc}: missing ${d.missing.join(', ')}`); problems += d.missing.length; }
      if (d.stale.length) { warn(`${loc}: stale ${d.stale.join(', ')} (en-US changed)`); problems += d.stale.length; }
    }
  }

  if (opts.deep) {
    if (!surfaces.catalogs.length) warn('--deep: no catalogs to diff against');
    else {
      step('deep audit — compiler-emitted strings vs catalog');
      const auditCfg = appCfg.audit || {};
      const project = auditCfg.project || (app.xcodeproj ? relative(app.dir, app.xcodeproj) : undefined);
      const scheme = opts.scheme || auditCfg.scheme || app.name;
      const destination = opts.destination || auditCfg.destination || 'generic/platform=iOS Simulator';
      const build = await deepBuild({ appDir: app.dir, project, scheme, destination, log: (m) => info(c.dim(m)) });
      if (!build.ok) {
        err(`xcodebuild failed (exit ${build.code}) — see ${build.logPath}`);
        err('macOS-only apps need --destination "generic/platform=macOS"; pin scheme/destination in levi.config.mjs `audit`');
        process.exitCode = 1;
      } else {
        const { tables, files } = await harvestStringsdata(build.dd);
        info(`harvested ${files} .stringsdata files · tables: ${Object.keys(tables).join(', ') || '(none)'}`);
        for (const p of surfaces.catalogs) {
          const table = xc.catalogName(p);
          const harvested = tables[table];
          if (!harvested) { skip(`${relPath(app, p)}: no ${table} table in this build (different target?)`); continue; }
          const { root } = await xc.parseCatalog(p);
          const keys = [...(root.get('strings')?.keys() ?? [])];
          const { missingFromCatalog, orphanedInCatalog } = diffKeys(harvested, keys);
          if (missingFromCatalog.length) {
            warn(`${relPath(app, p)}: ${missingFromCatalog.length} compiler keys NOT in catalog:`);
            missingFromCatalog.slice(0, opts.verbose ? 1000 : 12).forEach((k) => console.log(`      ${c.yellow('+')} ${JSON.stringify(k)}`));
            if (!opts.verbose && missingFromCatalog.length > 12) console.log(c.dim(`      … +${missingFromCatalog.length - 12} (--verbose for all)`));
            problems += missingFromCatalog.length;
          }
          if (orphanedInCatalog.length) info(`${relPath(app, p)}: ${orphanedInCatalog.length} catalog keys the compiler no longer emits (moved to a package, or dead)`);
          if (!missingFromCatalog.length && !orphanedInCatalog.length) ok(`${relPath(app, p)}: catalog matches the compiler exactly`);
        }
        console.log(c.dim('\n  Plain-String UI (rawValue displays, String(format:)) never reaches extraction —'));
        console.log(c.dim('  wrap those in String(localized:) first, then re-run. See docs/surfaces.md.'));
      }
    }
  }

  if (!problems) { ok('no gaps found'); quip(pick(quips.clean)); }
  else {
    console.log(c.dim(`\n  ${problems} gap${problems === 1 ? '' : 's'} — fill with: levi translate ${app.name}\n`));
    quip(pick(quips.found));
    if (opts.ci) process.exitCode = 1;
  }
}

async function cmdLint(name, opts) {
  const cfgAll = await loadConfig();
  const rocket = await loadRocketRegistry();
  const names = name && !opts.all ? [name] : (await registeredApps(cfgAll, rocket)).map((a) => a.name);
  if (!names.length) { err('no apps registered — run `levi setup`, or pass an app'); process.exit(1); }
  let problems = 0, notes = 0;
  for (const n of names) {
    let ctx;
    try { ctx = await appContext(n); } catch { continue; }
    const { app, surfaces } = ctx;
    const locCfg = await loadLocConfig(app.dir, { appName: app.name, cfg: cfgAll });
    const glossary = locCfg.glossary;

    for (const p of surfaces.catalogs) {
      const { root } = await xc.parseCatalog(p);
      const { units } = xc.unitsOf(root);
      const locales = xc.catalogLocales(root).filter((l) => l !== (root.get?.('sourceLanguage') || 'en'));
      for (const u of units) {
        for (const xl of locales) {
          const v = xc.unitValue(root, u, xl);
          if (v == null) continue;
          const r = lintUnit(u.source, v, { glossary, locale: fromXcode(xl) || xl });
          for (const msg of r.problems) { warn(`${app.name} ${relPath(app, p)} ${xl} ${JSON.stringify(u.key).slice(0, 50)}: ${msg}`); problems++; }
          notes += r.notes.length;
        }
      }
    }
    if (surfaces.store) {
      const scan = await store.storeScan(app);
      for (const [loc, drift] of Object.entries(scan.locales)) {
        const fields = store.parseMetadata(await readFile(store.metadataPathFor(app, loc), 'utf8'));
        for (const field of store.translatableKeys(scan.sourceFields)) {
          if (!fields[field]) continue;
          const r = lintUnit(scan.sourceFields[field], fields[field], {
            glossary, field: store.baseField(field), max: store.fieldMax(field), locale: loc, expansion: EXPANSION[loc],
          });
          for (const msg of r.problems) { warn(`${app.name} ${loc} ${field}: ${msg}`); problems++; }
          notes += r.notes.length;
        }
        if (drift.stale.length) { warn(`${app.name} ${loc}: ${drift.stale.join(', ')} stale (en-US changed)`); problems++; }
      }
    }
    if (surfaces.android) {
      const { base } = await android.loadAndroid(surfaces.android);
      for (const asc of BIG8) {
        const t = await android.loadTarget(surfaces.android, asc);
        for (const s of base.strings) {
          const v = t.entries.get(s.name);
          if (v == null) continue;
          const r = lintUnit(s.value, v, { glossary, style: 'android', locale: asc });
          for (const msg of r.problems) { warn(`${app.name} android ${androidQualifier(asc)} ${s.name}: ${msg}`); problems++; }
        }
      }
    }
  }
  if (!problems) { ok(`no localization problems${notes ? c.dim(` (${notes} advisory notes suppressed — see levi audit)`) : ''}`); }
  else {
    console.log(c.dim(`\n  ${problems} problem${problems === 1 ? '' : 's'} — fix the files or re-run: levi translate <app>\n`));
    process.exitCode = 1;
  }
}

async function cmdList() {
  const cfg = await loadConfig();
  const rocket = await loadRocketRegistry();
  const apps = await registeredApps(cfg, rocket);
  if (!apps.length) { err('no apps registered — run `levi setup`'); process.exit(1); }
  console.log(c.tawny(c.bold('\n🐆 apps and their localization surfaces\n')));
  // Pad BEFORE colorizing — ANSI escapes would inflate padEnd's count.
  const markCell = (b) => (b ? c.green('✓'.padEnd(10)) : c.dim('·'.padEnd(10)));
  console.log(`  ${c.dim('app'.padEnd(16))}${['catalogs', 'store', 'android', 'web'].map((s) => c.dim(s.padEnd(10))).join('')}`);
  for (const entry of apps) {
    try {
      const appCfg = await loadAppConfig(entry.dir);
      const surfaces = await surfacesFor({ ...entry, appsRoot: await appsRoot(cfg, rocket) }, appCfg);
      console.log(`  ${entry.name.padEnd(16)}${markCell(surfaces.catalogs.length > 0)}${markCell(!!surfaces.store)}${markCell(!!surfaces.android)}${markCell(!!surfaces.web)}`);
    } catch { console.log(`  ${entry.name.padEnd(16)}${c.dim('unreadable')}`); }
  }
  console.log(c.dim('\n  register more apps via `levi setup` (or rocket setup — Levi reads its registry)\n'));
}

async function cmdLangs() {
  console.log(mascot());
  console.log(c.tawny(c.bold('the Big 8 (+ source)\n')));
  const header = ['asc', 'language', 'endonym', 'xcode', 'android', 'play', 'ms'];
  console.log(`  ${header.map((h, i) => c.dim(h.padEnd([9, 22, 20, 9, 16, 7, 7][i]))).join('')}`);
  for (const asc of [SOURCE_LOCALE, ...BIG8]) {
    const d = LOCALES[asc];
    const row = [asc, d.name, d.endonym, d.xcode, d.android, d.play, d.ms];
    const line = `  ${row.map((v, i) => String(v).padEnd([9, 22, 20, 9, 16, 7, 7][i])).join('')}`;
    console.log(asc === SOURCE_LOCALE ? c.dim(line) : line);
  }
  const extras = Object.keys(LOCALES).filter((l) => l !== SOURCE_LOCALE && !BIG8.includes(l));
  console.log(c.dim(`\n  + ${extras.length} more supported (not swept by big8): ${extras.join(', ')}\n`));
}

async function cmdGlossary(name) {
  if (!name) { err('usage: levi glossary <app>'); process.exit(1); }
  const { cfg, app } = await appContext(name);
  const locCfg = await loadLocConfig(app.dir, { appName: app.name, cfg });
  console.log(c.tawny(c.bold(`\n🐆 ${app.name} — effective glossary\n`)));
  info(`never translate (${locCfg.glossary.neverTranslate.length}):`);
  console.log(`  ${locCfg.glossary.neverTranslate.join(', ')}`);
  const prefs = Object.entries(locCfg.glossary.prefer || {});
  if (prefs.length) {
    info(`house translations (${prefs.length}):`);
    for (const [en, m] of prefs) console.log(`  "${en}" → ${Object.entries(m).map(([l, v]) => `${l}: ${v}`).join(' · ')}`);
  }
  const tones = { ...DEFAULT_TONE, ...(locCfg.tone || {}) };
  info('tone:');
  for (const [l, t] of Object.entries(tones)) console.log(`  ${l}: ${t}`);
  if (locCfg.excludeLocales?.length) warn(`excluded locales: ${locCfg.excludeLocales.join(', ')}${locCfg.excludeReason ? ` — ${locCfg.excludeReason}` : ''}`);
  console.log(c.dim(`\n  sources: built-in tech terms + registry app names + ~/.levi/config.json neverTranslate + ${app.name}/loc-glossary.json\n`));
}

async function cmdDoctor() {
  console.log(mascot());
  const cfg = await loadConfig();
  const rocket = await loadRocketRegistry();
  step('AI providers');
  const det = detectProviders(cfg);
  const resolved = resolveProvider(cfg);
  for (const p of PROVIDERS) {
    const d = det[p];
    const markCh = d.available ? c.green('✓') : c.red('✗');
    console.log(`  ${markCh} ${p.padEnd(15)} ${c.dim(d.detail)}${p === resolved ? c.tawny('  ← active') : ''}`);
  }
  step('configuration');
  console.log(`  ${existsSync(CONFIG_PATH) ? c.green('✓') : c.yellow('⚠')} config ${c.dim(CONFIG_PATH)}${existsSync(CONFIG_PATH) ? '' : c.dim(' (not created yet — run levi setup)')}`);
  const credMode = await credentialsFileMode();
  if (credMode.mode != null) {
    console.log(`  ${credMode.secure ? c.green('✓') : c.red('✗')} credentials file mode ${credMode.mode.toString(8)}${credMode.secure ? '' : ' — run: chmod 600 ' + credMode.path}`);
  }
  const apps = await registeredApps(cfg, rocket);
  console.log(`  ${apps.length ? c.green('✓') : c.yellow('⚠')} registry: ${apps.length} apps ${c.dim(cfg?.apps?.length ? '(levi)' : rocket?.apps?.length ? '(borrowed from ~/.rocket/config.json)' : '(none — run levi setup)')}`);
  console.log(`  ${c.frost('▸')} apps root ${c.dim(await appsRoot(cfg, rocket))}`);
  step('toolchain');
  const xcb = spawnSync('xcodebuild', ['-version'], { encoding: 'utf8' });
  console.log(`  ${xcb.status === 0 ? c.green('✓') : c.yellow('⚠')} xcodebuild ${c.dim(xcb.status === 0 ? xcb.stdout.split('\n')[0] : 'not found (deep audit unavailable)')}`);
  quip(pick(quips.start));
}

async function cmdSetup() {
  console.log(mascot());
  const cfg = (await loadConfig()) || {};
  const ask = async (q, def) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const a = (await rl.question(`? ${q}${def ? ` [${def}]` : ''} `)).trim();
    rl.close();
    return a || def || '';
  };

  step('AI provider');
  const det = detectProviders(cfg);
  for (const p of PROVIDERS.filter((x) => x !== 'none')) {
    console.log(`  ${det[p].available ? c.green('✓') : c.dim('·')} ${p.padEnd(15)} ${c.dim(det[p].detail)}`);
  }
  const provider = await ask('provider', cfg.ai?.provider || resolveProvider(cfg));
  cfg.ai = { ...(cfg.ai || {}), provider: PROVIDERS.includes(provider) ? provider : 'claude-code' };
  if (!det[cfg.ai.provider]?.available) warn(`${cfg.ai.provider} doesn't look available yet — saving anyway`);

  if (cfg.ai.provider === 'anthropic-api' && !det['anthropic-api'].available) {
    const key = await askSecret('? Anthropic API key (hidden; blank to skip, or export ANTHROPIC_API_KEY)');
    if (key) {
      const where = await ask('store in (keychain/file)', 'keychain');
      if (where === 'file') { await fileSet(SECRETS.anthropic.field, key); ok(`saved to credentials file (0600) — ${mask(key)}`); }
      else { keychainSet(SECRETS.anthropic.service, key); ok(`saved to keychain (${SECRETS.anthropic.service}) — ${mask(key)}`); }
    }
  }
  if (cfg.ai.provider === 'ari') {
    cfg.ai.ariUrl = await ask('Ari local API URL', cfg.ai.ariUrl || ariBaseUrl(cfg));
    cfg.ai.ariModel = await ask('Ari model id (blank = Ari default)', cfg.ai.ariModel || '');
    if (!det.ari.available) {
      const tok = await askSecret('? Ari API token (hidden; blank to skip, or export LEVI_ARI_TOKEN)');
      if (tok) { keychainSet(SECRETS.ari.service, tok); ok(`saved to keychain (${SECRETS.ari.service}) — ${mask(tok)}`); }
    }
  }

  step('app registry');
  const rocket = await loadRocketRegistry();
  if (rocket?.apps?.length) {
    ok(`found Rocket's registry: ${rocket.apps.length} apps — Levi uses it automatically`);
    info(c.dim('add levi-only apps below, or press enter to move on'));
  }
  const extraRoot = await ask('apps root to scan (blank = keep default)', cfg.appsRoot || '');
  if (extraRoot) cfg.appsRoot = extraRoot;

  step('glossary');
  info('every registered app name is auto-protected from translation.');
  const extras = await ask('extra never-translate terms (comma-separated, blank = none)', (cfg.neverTranslate || []).join(', '));
  cfg.neverTranslate = extras ? extras.split(',').map((s) => s.trim()).filter(Boolean) : (cfg.neverTranslate || []);

  await saveConfig(cfg);
  ok(`saved → ${CONFIG_PATH} ${c.dim('(chmod 0600 — identifiers only, no secrets)')}`);
  console.log(c.dim('\n  next: levi status --all · levi translate <app> --dry-run · levi audit <app>\n'));
  quip(pick(quips.start));
}

async function cmdAi(prompt, opts) {
  if (!prompt) { err('usage: levi ai "<prompt>" [--provider p] [--instructions "…"]'); process.exit(1); }
  const cfg = await loadConfig();
  const provider = resolveProvider(cfg, opts.provider);
  if (provider === 'none') { err('no AI provider available — run `levi setup`'); process.exit(1); }
  const res = await complete({ prompt, instructions: opts.instructions, provider, model: opts.model, prefs: cfg, log: (m) => info(c.dim(m)) });
  console.log(res.text);
}

function usage() {
  console.log(mascot());
  console.log(`${c.bold('usage:')} levi <command> [args]

  ${c.bold('setup')}                       guided config: provider, secrets, registry, glossary
  ${c.bold('doctor')}                      provider availability + config + toolchain
  ${c.bold('langs')}                       the Big 8 and every surface's locale codes
  ${c.bold('list')}                        apps and which localization surfaces each has
  ${c.bold('status')} [app|--all]          coverage per surface × locale (default: the board)
  ${c.bold('audit')} <app> [--deep] [--ci] gaps + placeholder integrity; --deep proves it with the compiler
  ${c.bold('translate')} <app>             AI-fill the gaps ${c.dim('(--surface catalogs|store|android|web|all,')}
                              ${c.dim('--locale big8|l1,l2|all, --provider p, --model m, --batch n,')}
                              ${c.dim('--dry-run, --force, --mark-review, --critique)')}
  ${c.bold('lint')} [app|--all] [--ci]     placeholder/length/glossary validation — no AI, CI-safe
  ${c.bold('glossary')} <app>              the effective never-translate/prefer/tone set
  ${c.bold('ai')} "<prompt>"               raw one-shot through the configured provider

${c.dim('Levi writes FILES only — review the diff, ship with rocket. Docs: README.md, docs/')}\n`);
}

// ── dispatch ───────────────────────────────────────────────────────────────
const [cmd, ...rest] = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--locale', '--surface', '--provider', '--model', '--batch', '--scheme', '--destination', '--instructions']);
const consumed = new Set();
rest.forEach((x, i) => { if (VALUE_FLAGS.has(x)) consumed.add(i + 1); });
const flags = new Set(rest.filter((x, i) => x.startsWith('--') && !consumed.has(i)));
const pos = rest.filter((x, i) => !x.startsWith('--') && !consumed.has(i));
const valOf = (flag) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined; };

try {
  switch (cmd) {
    case 'setup': await cmdSetup(); break;
    case 'doctor': await cmdDoctor(); break;
    case 'langs': await cmdLangs(); break;
    case 'list': await cmdList(); break;
    case 'status': await cmdStatus(pos[0], { all: flags.has('--all') }); break;
    case 'audit':
      await cmdAudit(pos[0], {
        deep: flags.has('--deep'), ci: flags.has('--ci'), verbose: flags.has('--verbose'),
        scheme: valOf('--scheme'), destination: valOf('--destination'),
      });
      break;
    case 'translate':
      await cmdTranslate(pos[0], {
        surface: valOf('--surface'), locale: valOf('--locale'), provider: valOf('--provider'),
        model: valOf('--model'), batch: Math.max(1, Number(valOf('--batch')) || 24),
        dryRun: flags.has('--dry-run'), force: flags.has('--force'),
        markReview: flags.has('--mark-review'), critique: flags.has('--critique'),
      });
      break;
    case 'lint': await cmdLint(pos[0], { all: flags.has('--all'), ci: flags.has('--ci') }); break;
    case 'glossary': await cmdGlossary(pos[0]); break;
    case 'ai': await cmdAi(pos[0], { provider: valOf('--provider'), model: valOf('--model'), instructions: valOf('--instructions') }); break;
    case 'help': case '--help': case '-h': case undefined: usage(); break;
    default:
      err(`unknown command: ${cmd}`);
      usage();
      process.exit(1);
  }
} catch (e) {
  err(e.message || String(e));
  process.exit(1);
}
