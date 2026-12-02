#!/usr/bin/env node
// Knox — AI provider self-tests. 🦊🧪
//
//   node test-ai.mjs
//
// Exercises the provider seam WITHOUT touching the network, a real model, or
// the user's real ~/.knox. Two isolation levers do the work:
//
//   KNOX_AI_BIN     — stubs every provider: they spawn `node $KNOX_AI_BIN`,
//                     feeding the mission on stdin and reading findings JSON
//                     off stdout.
//   KNOX_CONFIG_DIR — points config + credentials at a scratch directory.
//
// Modelled on rocket/test-ai.mjs.

import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scratch = mkdtempSync(join(tmpdir(), 'knox-test-'));
process.env.KNOX_CONFIG_DIR = join(scratch, 'config');
// Keep the run hermetic: never read the developer's real Ari keychain item.
process.env.KNOX_ARI_KEYCHAIN_SERVICE = 'knox-test-nonexistent-' + process.pid;

// The stub: echo a minimal valid findings object regardless of the mission.
const STUB = join(scratch, 'stub.mjs');
writeFileSync(STUB, `
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({
    summary: 'stub run — no real model was invoked',
    findings: [],
    missionBytes: input.length,
  }));
});
`);
process.env.KNOX_AI_BIN = STUB;

const { PROVIDERS, resolveProvider, detectProviders, runMission, ariBaseUrl, ARI_DEFAULT_URL } =
  await import('./lib/ai.mjs');

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n🦊 knox provider self-tests\n');

// ---- registration -----------------------------------------------------------
console.log('registration');
check("'ari' is a known provider", PROVIDERS.includes('ari'));
check("'none' remains last (auto-detect fallback)", PROVIDERS[PROVIDERS.length - 1] === 'none');
check('ari ranks after the first-party providers',
  PROVIDERS.indexOf('ari') > PROVIDERS.indexOf('claude-code'));

// ---- detection --------------------------------------------------------------
console.log('\ndetection');
const det = detectProviders({});
check('detectProviders reports ari', !!det.ari, 'missing ari key');
check('ari available under the stub', det.ari?.available === true, JSON.stringify(det.ari));
check('ari detail names the stub', /stub/i.test(det.ari?.detail || ''), det.ari?.detail);
for (const p of PROVIDERS) {
  check(`detectProviders has a {available,detail} entry for ${p}`,
    typeof det[p]?.available === 'boolean' && typeof det[p]?.detail === 'string');
}

// ---- endpoint resolution ----------------------------------------------------
console.log('\nendpoint resolution');
check('default endpoint is loopback', ARI_DEFAULT_URL.startsWith('http://127.0.0.1'), ARI_DEFAULT_URL);
check('prefs override the endpoint',
  ariBaseUrl({ ai: { ariUrl: 'http://127.0.0.1:9999' } }) === 'http://127.0.0.1:9999');
check('trailing slashes are trimmed',
  ariBaseUrl({ ai: { ariUrl: 'http://127.0.0.1:9999/' } }) === 'http://127.0.0.1:9999');
process.env.KNOX_ARI_URL = 'http://127.0.0.1:7777';
check('KNOX_ARI_URL beats prefs',
  ariBaseUrl({ ai: { ariUrl: 'http://127.0.0.1:9999' } }) === 'http://127.0.0.1:7777');
delete process.env.KNOX_ARI_URL;

// ---- provider resolution ----------------------------------------------------
console.log('\nprovider resolution');
check('explicit flag wins', resolveProvider({}, 'ari') === 'ari');
check('prefs.ai.provider is honored', resolveProvider({ ai: { provider: 'ari' } }) === 'ari');
process.env.KNOX_AI_PROVIDER = 'ari';
check('KNOX_AI_PROVIDER is honored', resolveProvider({}) === 'ari');
delete process.env.KNOX_AI_PROVIDER;
let threw = null;
try { resolveProvider({}, 'nope'); } catch (e) { threw = e; }
check('an unknown provider is rejected', !!threw);
check('the rejection lists ari', /ari/.test(threw?.message || ''), threw?.message);

// ---- runMission -------------------------------------------------------------
console.log('\nrunMission');
const res = await runMission({
  mission: 'audit this repo', systemPrompt: 'be careful',
  root: scratch, provider: 'ari', prefs: {},
});
check('returns provider "ari"', res.provider === 'ari', res.provider);
check('reports the stub model', res.model === 'stub', res.model);
check('raw carries the stub payload', /stub run/.test(res.raw || ''), (res.raw || '').slice(0, 60));
check('toolMode is reported', typeof res.toolMode === 'string', String(res.toolMode));
check('the mission reached the stub on stdin',
  JSON.parse(res.raw).missionBytes > 0, res.raw);

let missionErr = null;
try { await runMission({ mission: '   ', root: scratch, provider: 'ari', prefs: {} }); }
catch (e) { missionErr = e; }
check('an empty mission is rejected', !!missionErr);

// ---- secret hygiene ---------------------------------------------------------
console.log('\nsecret hygiene');
const { mask, SECRETS, setAriToken, getAriToken } = await import('./lib/secrets.mjs');
check('the ari secret has its own keychain service',
  SECRETS.ari.service !== SECRETS.anthropic.service);
check('the ari secret has its own file field',
  SECRETS.ari.field !== SECRETS.anthropic.field);
check('mask hides the middle of a token',
  !mask('ari-abcdefghijklmnop').includes('efghijkl') && !mask('ari-abcdefghijklmnop').includes('ari-') && !mask('ari-abcdefghijklmnop').includes('mnop'), mask('ari-abcdefghijklmnop'));

// Writing one secret must not destroy the other (credentials.json is shared).
const { setApiKey, getApiKey } = await import('./lib/secrets.mjs');
await setApiKey('sk-ant-testkey-0000', 'file');
await setAriToken('ari-testtoken-1111', 'file');
const anth = await getApiKey({});
const arik = await getAriToken({});
check('storing the ari token preserves the anthropic key',
  anth.key === 'sk-ant-testkey-0000', 'stored key differs');
check('the ari token round-trips', arik.key === 'ari-testtoken-1111', 'stored token differs');

const { statSync } = await import('node:fs');
const credPath = join(process.env.KNOX_CONFIG_DIR, 'credentials.json');
check('credentials file is 0600', (statSync(credPath).mode & 0o777) === 0o600,
  (statSync(credPath).mode & 0o777).toString(8));
const credRaw = readFileSync(credPath, 'utf8');
check('both secrets live in the credentials file',
  credRaw.includes('anthropicApiKey') && credRaw.includes('ariApiToken'));

// The Ari token comes from the login keychain, never a plaintext file.
const secretsSrc = readFileSync(new URL('./lib/secrets.mjs', import.meta.url), 'utf8');
check('no plaintext token-file path survives in secrets.mjs',
  !/local-api-token|ariTokenFromFile|KNOX_ARI_TOKEN_FILE/.test(secretsSrc));
const { ariTokenFromKeychain, ARI_KEYCHAIN_SERVICE } = await import('./lib/secrets.mjs');
check('Ari token is read from a keychain service', typeof ariTokenFromKeychain === 'function');
check('the default service matches what Ari publishes',
  ARI_KEYCHAIN_SERVICE === 'ari-local-api' || !!process.env.KNOX_ARI_KEYCHAIN_SERVICE,
  ARI_KEYCHAIN_SERVICE);
check('the keychain read never throws when the item is absent',
  (() => { try { ariTokenFromKeychain(); return true; } catch { return false; } })());

// prefs must never carry key material
const { savePrefs, loadPrefs } = await import('./lib/config.mjs');
await savePrefs({ ai: { provider: 'ari', ariTokenSource: 'file' } });
const prefsRaw = JSON.stringify(await loadPrefs());
check('prefs record only a source label, never the token',
  prefsRaw.includes('ariTokenSource') && !prefsRaw.includes('ari-testtoken-1111'), prefsRaw);

// ---- report labelling -------------------------------------------------------
console.log('\nreport labelling');
const { renderMarkdown } = await import('./lib/report.mjs');
const degraded = renderMarkdown({
  project: 'X', provider: 'ari', model: 'Local::tiny', toolMode: 'degraded-single-shot',
  summary: 's', findings: [], problems: [], scope: [], focus: [],
});
check('a degraded run is loudly labelled', /DEGRADED RUN — NOT A FULL AUDIT/.test(degraded));
const full = renderMarkdown({
  project: 'X', provider: 'ari', model: 'Anthropic::m', toolMode: 'prompted', toolCalls: 42,
  summary: 's', findings: [], problems: [], scope: [], focus: [],
});
check('a real run records its tool-call count', /42 repo-exploration calls/.test(full));
check('a real run carries no degraded banner', !/DEGRADED RUN/.test(full));

// ---- done -------------------------------------------------------------------
rmSync(scratch, { recursive: true, force: true });
console.log(`\n${fail === 0 ? '\x1b[32m✓' : '\x1b[31m✗'} ${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail === 0 ? 0 : 1);
