// Creates the Ultimate Lifetime non-consumable in App Store Connect for the named apps.
// StoreKit entitlements are per app, so every app carries its own copy: <bundle>.suite.ultimate.lifetime
// (hyphens in the bundle id become underscores). The shared Miller Suite package carries the purchase between apps.
// Idempotent by productId. Left unsubmitted (MISSING_METADATA until a review screenshot is attached). China excluded, like Neon Club.
// The price is private: read from the owner's private prices file (`lifetime` key), never stored in this repo.
//   node scripts/miller-suite-lifetime.mjs --apps "A,B" [--apply]
//   node scripts/miller-suite-lifetime.mjs --all [--apply]        (every app that sells a Suite subscription)
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { loadConfig, resolveKeyPath } from '../lib/config.mjs';
import { makeToken, asc, resolveApp } from '../lib/asc.mjs';
import { listProducts, findProductPoint, setProductPrice, pages } from '../lib/iap-pricing.mjs';
import { assertAscCopy } from '../lib/asc-copy-lint.mjs';

const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const APPLY = process.argv.includes('--apply');
const EXCLUDE = new Set(['CHN']);
const PRICE_FILE = process.env.MILLER_SUITE_PRICES || `${homedir()}/Documents/mine/Personal/Apps/_private/miller-suite-prices.json`;
const price = String(JSON.parse(readFileSync(PRICE_FILE, 'utf8')).lifetime ?? '');
if (!/^\d+(\.\d\d)?$/.test(price)) { console.error(`no "lifetime" price in ${PRICE_FILE}; the owner sets it first`); process.exit(2); }

const NAME = 'Ultimate Lifetime';
const DESC = 'Every app and feature, pay once.';
const REVIEW = 'Ultimate Lifetime is an optional one-time purchase. Every free feature stays free; it unlocks the paid features here and in all the other apps, for good. Buy or restore from the in-app Miller Suite screen.';
assertAscCopy([NAME, DESC, REVIEW], 'Miller Suite lifetime');

const cfg = await loadConfig();
// --all = every app the private Suite registry lists (the owner's registry file, never this repo).
const REGISTRY = process.env.MILLER_SUITE_REGISTRY || `${homedir()}/Documents/mine/Personal/Apps/_private/miller-suite-registry.json`;
const registryBundles = () => { const r = JSON.parse(readFileSync(REGISTRY, 'utf8')); return new Set([...(r.games || []), ...(r.utilities || [])]); };
const names = process.argv.includes('--all')
  ? cfg.apps.filter((x) => registryBundles().has(x.bundleId)).map((x) => x.name)
  : (arg('--apps') || '').split(',').map((s) => s.trim()).filter(Boolean);
if (!names.length) { console.error('need --apps "A,B" or --all'); process.exit(2); }
// Scripture Alone is free forever and never part of the Suite: refuse even if named.
if (names.some((n) => /scripture/i.test(n))) { console.error('Scripture Alone is never part of the Suite'); process.exit(2); }

const a = asc(await makeToken({ keyPath: resolveKeyPath(cfg), keyId: cfg.ascKeyId, issuerId: cfg.ascIssuerId }));
const territories = (await pages(a, '/v1/territories?limit=200')).map((t) => t.id).filter((t) => !EXCLUDE.has(t));

for (const name of names) {
  const app = cfg.apps.find((x) => x.name === name);
  if (!app) { console.error(`no app ${name} in rocket config`); process.exitCode = 1; continue; }
  let rec;
  try { rec = await resolveApp(a, app.bundleId); } catch (e) { console.error(`\n== ${name}: not found in ASC (${String(e.message).slice(0, 80)}), skipped`); process.exitCode = 1; continue; }
  if (!rec) { console.error(`\n== ${name}: not in ASC, skipped`); continue; }
  const id = `${app.bundleId.replace(/-/g, '_')}.suite.ultimate.lifetime`;
  const have = await listProducts(a, rec.id);
  let prod = have.find((h) => h.productId === id);
  console.log(`\n== ${name}: ${id} ${prod ? 'exists' : 'to create'} -> $${price}`);
  if (!APPLY) continue;
  if (!prod) {
    const r = (await a.post('/v2/inAppPurchases', { data: { type: 'inAppPurchases', attributes: { name: NAME, productId: id, inAppPurchaseType: 'NON_CONSUMABLE', reviewNote: REVIEW, familySharable: false }, relationships: { app: { data: { type: 'apps', id: rec.id } } } } })).data;
    await a.post('/v1/inAppPurchaseLocalizations', { data: { type: 'inAppPurchaseLocalizations', attributes: { name: NAME, description: DESC, locale: 'en-US' }, relationships: { inAppPurchaseV2: { data: { type: 'inAppPurchases', id: r.id } } } } });
    prod = { kind: 'iap', id: r.id, productId: id };
    console.log('  created', r.id);
  }
  try {
    await a.post('/v1/inAppPurchaseAvailabilities', { data: { type: 'inAppPurchaseAvailabilities', attributes: { availableInNewTerritories: true }, relationships: { inAppPurchase: { data: { type: 'inAppPurchases', id: prod.id } }, availableTerritories: { data: territories.map((t) => ({ type: 'territories', id: t })) } } } });
  } catch (e) { if (!/already|exist/i.test(e.message)) throw e; }
  const pt = await findProductPoint(a, prod, 'USA', price);
  if (!pt) throw new Error(`no USA price point at $${price} for ${id}`);
  await setProductPrice(a, prod, { territory: 'USA', pricePointId: pt.id, preserveCurrentPrice: false });
  console.log(`  priced $${pt.customerPrice} (proceeds $${pt.proceeds})`);
}
if (!APPLY) console.log('\ndry run, add --apply');
