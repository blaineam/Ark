#!/usr/bin/env node
// Levi self-test: providers (via the LEVI_AI_BIN stub), parsing, the
// xcstrings round-trip guarantee, lint, and store drift — no network, no real
// config touched (LEVI_CONFIG_DIR points at a scratch dir). Run: npm test
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dir = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'levi-test-'));
process.env.LEVI_CONFIG_DIR = join(scratch, 'config');
process.env.ROCKET_CONFIG_DIR = join(scratch, 'no-rocket'); // isolate from the real registry

// The stub echoes a fixed JSON-array reply for batch prompts, else a marker.
const stubPath = join(scratch, 'stub.mjs');
writeFileSync(stubPath, `
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  // Batch prompts carry a JSON array of {id, en, …}: echo each source back
  // prefixed, so format specifiers survive and validation passes.
  const pairs = [...input.matchAll(/"id": "([^"]+)",\\n\\s*"en": "((?:[^"\\\\]|\\\\.)*)"/g)];
  if (pairs.length) {
    console.log(JSON.stringify(pairs.map((m) => ({ id: m[1], t: 'ÜBERSETZT ' + JSON.parse('"' + m[2] + '"') }))));
  } else {
    console.log('stub-reply');
  }
});
`);
process.env.LEVI_AI_BIN = stubPath;

const { PROVIDERS, detectProviders, resolveProvider, complete, parseJsonArray } = await import('./lib/ai.mjs');
const { lintUnit, formatSpecs } = await import('./lib/lint.mjs');
const xc = await import('./lib/xcstrings.mjs');
const store = await import('./lib/store.mjs');

let passed = 0, failed = 0;
const t = (name, fn) => Promise.resolve()
  .then(fn)
  .then(() => { passed++; console.log(`✓ ${name}`); })
  .catch((e) => { failed++; console.error(`✗ ${name}: ${e.message}`); });
const eq = (a, b, msg) => { if (a !== b) throw new Error(`${msg || 'mismatch'}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); };

await t('PROVIDERS ends with none', () => eq(PROVIDERS[PROVIDERS.length - 1], 'none'));
await t('detectProviders reports the stub everywhere', () => {
  const det = detectProviders(null);
  for (const p of ['claude-code', 'anthropic-api', 'ari', 'grok']) {
    if (!det[p].available) throw new Error(`${p} should be stub-available`);
  }
});
await t('resolveProvider rejects unknown names', () => {
  try { resolveProvider(null, 'gpt-99'); } catch { return; }
  throw new Error('should have thrown');
});
await t('complete() round-trips through the stub', async () => {
  const r = await complete({ prompt: 'hello', provider: 'claude-code' });
  eq(r.text, 'stub-reply');
  eq(r.model, 'stub');
});

await t('parseJsonArray: plain / fenced / prose-wrapped', () => {
  eq(parseJsonArray('[{"id":"a","t":"x"}]')[0].t, 'x');
  eq(parseJsonArray('Sure!\n```json\n[{"id":"a","t":"y"}]\n```\nDone.')[0].t, 'y');
  eq(parseJsonArray('Here you go: [{"id":"a","t":"z"}] hope that helps')[0].t, 'z');
  eq(parseJsonArray('[{"id":"a","t":"br[ack]ets \\"in\\" strings"}]')[0].id, 'a');
});

await t('formatSpecs multiset', () => {
  eq(formatSpecs('%lld of %@ (%%)').join(','), ['%%', '%@', '%lld'].join(','));
  eq(formatSpecs('${name} at %1$@').join(','), ['${name}', '%1$@'].join(','), 'sorted: $ before %');
});
await t('lintUnit catches specifier drift, quotes, android apostrophes', () => {
  eq(lintUnit('%lld files', 'files').problems.length, 1, 'missing specifier');
  eq(lintUnit('Save', '"Speichern"').problems.length, 1, 'added quotes');
  eq(lintUnit("it's here", "c'est ici", { style: 'android' }).problems.length, 1, 'bare apostrophe');
  eq(lintUnit("it's here", "c\\'est ici", { style: 'android' }).problems.length, 0, 'escaped apostrophe ok');
  eq(lintUnit('OK', 'OK').problems.length, 0, 'short identical is fine');
});

await t('xcstrings: round-trip both styles byte-for-byte', () => {
  const xcodeStyle = `{\n  "sourceLanguage" : "en",\n  "strings" : {\n    "" : {},\n    "9" : {\n      "shouldTranslate" : false\n    },\n    "Hi %@" : {\n      "localizations" : {\n        "de" : {\n          "stringUnit" : {\n            "state" : "translated",\n            "value" : "Hallo %@"\n          }\n        }\n      }\n    }\n  },\n  "version" : "1.0"\n}\n`;
  const compact = xcodeStyle.replaceAll('" : ', '": ').replace(/\{\}/, '{}').trimEnd();
  for (const text of [xcodeStyle, compact]) {
    const style = xc.detectStyle(text);
    eq(xc.serializeOrdered(xc.parseOrdered(text), style), text, 'round-trip');
  }
});
await t('xcstrings: numeric-like keys keep document order', () => {
  const text = `{\n  "strings" : {\n    "zzz" : {},\n    "9" : {},\n    "aaa" : {}\n  }\n}\n`;
  const root = xc.parseOrdered(text);
  eq([...root.get('strings').keys()].join(','), 'zzz,9,aaa');
  eq(xc.serializeOrdered(root, xc.detectStyle(text)), text);
});
await t('xcstrings: units, status, applyTranslation minimal edit', () => {
  const text = `{\n  "sourceLanguage" : "en",\n  "strings" : {\n    "Del %lld" : {\n      "comment" : "button",\n      "localizations" : {\n        "de" : {\n          "stringUnit" : {\n            "state" : "translated",\n            "value" : "Löschen %lld"\n          }\n        }\n      }\n    },\n    "Plural %lld" : {\n      "localizations" : {\n        "en" : {\n          "variations" : {\n            "plural" : {\n              "one" : {\n                "stringUnit" : {\n                  "state" : "translated",\n                  "value" : "%lld item"\n                }\n              },\n              "other" : {\n                "stringUnit" : {\n                  "state" : "translated",\n                  "value" : "%lld items"\n                }\n              }\n            }\n          }\n        }\n      }\n    }\n  },\n  "version" : "1.0"\n}\n`;
  const style = xc.detectStyle(text);
  const root = xc.parseOrdered(text);
  const { units } = xc.unitsOf(root);
  eq(units.length, 3, 'plain + 2 plural branches');
  const plainUnit = units.find((u) => u.key === 'Del %lld');
  eq(xc.unitStatus(root, plainUnit, 'de'), 'translated');
  eq(xc.unitStatus(root, plainUnit, 'fr'), 'missing');
  const pluralOne = units.find((u) => u.plural === 'one');
  xc.applyTranslation({ root, style }, pluralOne, 'de', '%lld Objekt');
  eq(xc.unitValue(root, pluralOne, 'de'), '%lld Objekt');
  eq(xc.unitStatus(root, pluralOne, 'de'), 'translated');
  // the untouched plain 'de' entry must survive byte-identically in output
  if (!xc.serializeOrdered(root, style).includes('"Löschen %lld"')) throw new Error('existing translation lost');
});

await t('store: drift + hashes + render round-trip', () => {
  const src = { name: 'TestApp', subtitle: 'Great app', description: 'Long words.' };
  const hashes = { name: store.sourceHash(src.name), subtitle: store.sourceHash(src.subtitle), description: store.sourceHash(src.description) };
  const md = store.renderLocaleFile({ app: 'TestApp', locale: 'de-DE', fields: { name: 'TestApp', subtitle: 'Tolle App', description: 'Lange Worte.' }, hashes, provider: 'stub' });
  const drift = store.localeDrift(src, md);
  eq(drift.translated.length, 3, 'all current');
  const drift2 = store.localeDrift({ ...src, subtitle: 'Changed!' }, md);
  eq(drift2.stale.join(','), 'subtitle');
  eq(store.parseSourceHashes(md).name, hashes.name);
});

await t('CLI: langs + doctor run clean under the stub', () => {
  for (const args of [['langs'], ['doctor']]) {
    const r = spawnSync('node', [join(__dir, 'levi.mjs'), ...args], { encoding: 'utf8', env: { ...process.env } });
    if (r.status !== 0) throw new Error(`levi ${args[0]} exited ${r.status}: ${r.stderr}`);
  }
});

await t('CLI: end-to-end translate on a fixture app (stub provider)', () => {
  const appDir = join(scratch, 'FixtureApp');
  const catDir = join(appDir, 'Resources');
  spawnSync('mkdir', ['-p', catDir]);
  const catalog = `{\n  "sourceLanguage" : "en",\n  "strings" : {\n    "Delete %@" : {\n      "localizations" : {\n        "de" : {\n          "stringUnit" : {\n            "state" : "translated",\n            "value" : "Existiert %@"\n          }\n        }\n      }\n    },\n    "Hello" : {}\n  },\n  "version" : "1.0"\n}\n`;
  const catPath = join(catDir, 'Localizable.xcstrings');
  writeFileSync(catPath, catalog);
  const r = spawnSync('node', [join(__dir, 'levi.mjs'), 'translate', appDir, '--surface', 'catalogs', '--locale', 'de-DE', '--provider', 'claude-code'], { encoding: 'utf8', env: { ...process.env } });
  if (r.status !== 0) throw new Error(`translate exited ${r.status}: ${r.stderr}\n${r.stdout}`);
  const after = readFileSync(catPath, 'utf8');
  if (!after.includes('ÜBERSETZT')) throw new Error('stub translation not written:\n' + after);
  if (!after.includes('"Existiert %@"')) throw new Error('existing translation was clobbered');
  // idempotent: second run writes nothing
  const r2 = spawnSync('node', [join(__dir, 'levi.mjs'), 'translate', appDir, '--surface', 'catalogs', '--locale', 'de-DE', '--provider', 'claude-code'], { encoding: 'utf8', env: { ...process.env } });
  if (!/current/.test(r2.stdout)) throw new Error('second run was not a no-op:\n' + r2.stdout);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
