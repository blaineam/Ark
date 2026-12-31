#!/usr/bin/env node
// Send a tagged version to TestFlight or App Review from CI, for any app. What differs between apps is .release.json's "apple".
//
//   submit.mjs check  --version 1.4.0                 before anything is built: key, app, notes and App Store are ready
//   submit.mjs number                                 the next build number: one above every build App Store Connect knows
//   submit.mjs ship   --version 1.4.0 --commit <sha> --tag v1.4.0 [--build-number N] [--testflight-only]
//
//   [--dir <repo>] [--prefix v] [--platforms IOS,MAC_OS] [--wait-build 120] [--wait-process 60] [--no-submit] [--resubmit] [--dry-run]
//
// "ship" takes the build with the number N that this release uploaded, or, without one, the build Xcode Cloud made of exactly the
// tagged commit (it starts one when there is none). It waits until Apple has processed it. A tester tag ends there. For a plain tag it
// opens the version, sets What's New, promotional text and review notes per language, attaches the build and sends it to App Review.
// Running it again is safe: whatever is done already is left alone.
//
// It never changes a price. A version keeps its release setting: a new one takes over the setting of the version before it, and
// "manualRelease": true always makes it wait for a person. A rejected submission is reported, never replaced.
//
// Key: ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_P8_BASE64 (App Manager role); the ASC_API_* names some apps use work too.
import { readFile, readdir } from 'node:fs/promises';
import { existsSync, readFileSync, appendFileSync, realpathSync } from 'node:fs';
import { createPrivateKey, sign } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareVersions } from '../channel.mjs';
import { readConfig } from '../config.mjs';
import { otherPlatform } from '../store-text.mjs';
import { nextBuild } from '../version.mjs';

const API = 'https://api.appstoreconnect.apple.com';
const redact = (m) => String(m).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, '[token]').replace(/-----BEGIN [\s\S]*?-----END [^-]+-----/g, '[key]');
const die = (m) => { throw new Error(redact(m)); };
const log = (m) => console.log(`• ${m}`);
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, process.env.SUBMIT_NO_WAIT ? 0 : ms));
const summary = (line) => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + '\n'); };

const PLATFORMS = ['IOS', 'MAC_OS', 'TV_OS', 'VISION_OS'];
export function parseArgs(argv) {
	const a = { cmd: argv[0], dir: '.', waitBuild: 120, waitProcess: 60, submit: true, dryRun: false, testflightOnly: false, resubmit: false };
	for (let i = 1; i < argv.length; i++) {
		switch (argv[i]) {
			case '--dir': a.dir = argv[++i]; break;
			case '--prefix': a.prefix = argv[++i]; break;
			case '--version': a.version = argv[++i]; break;
			case '--commit': a.commit = argv[++i]; break;
			case '--tag': a.tag = argv[++i]; break;
			case '--build-number': a.buildNumber = argv[++i] ?? ''; break;
			case '--platforms': a.platforms = argv[++i].split(',').map((s) => s.trim().toUpperCase()).filter(Boolean); break;
			case '--wait-build': a.waitBuild = Number(argv[++i]); break;
			case '--wait-process': a.waitProcess = Number(argv[++i]); break;
			case '--testflight-only': a.testflightOnly = true; break;
			case '--no-submit': a.submit = false; break;
			case '--dry-run': a.dryRun = true; break;
			case '--resubmit': a.resubmit = true; break;
			default: die(`unknown argument ${argv[i]}`);
		}
	}
	const cfg = readConfig(a.dir, a.prefix).apple;
	if (!cfg?.bundleId) die('.release.json has no "apple" with a "bundleId"');
	a.cfg = cfg;
	a.platforms ??= cfg.platforms ?? ['IOS'];
	for (const p of a.platforms) if (!PLATFORMS.includes(p)) die(`unknown platform ${p}. They are ${PLATFORMS.join(', ')}.`);
	a.notesDir = join(a.dir, cfg.storeText ?? '.');
	if (a.cmd === 'number') return a;
	if (!['check', 'ship'].includes(a.cmd)) die('say check, number or ship');
	if (!/^\d+\.\d+\.\d+$/.test(a.version ?? '')) die(`--version ${a.version ?? ''} is not a plain X.Y.Z`);
	if (a.cmd === 'ship' && !a.commit) die('--commit is needed: the full sha the tag points at');
	if (a.cmd === 'ship' && a.buildNumber !== undefined && !/^\d+(\.\d+)*$/.test(a.buildNumber)) die(`--build-number "${a.buildNumber}" is not a build number`);
	a.tag ??= `v${a.version}`;
	return a;
}

// ── auth ──────────────────────────────────────────────────────────────────────────────
function creds() {
	let keyId = process.env.ASC_KEY_ID || process.env.ASC_API_KEY_ID, issuer = process.env.ASC_ISSUER_ID || process.env.ASC_API_ISSUER_ID;
	let pem = process.env.ASC_KEY_P8_BASE64 || process.env.ASC_API_KEY_P8 || '';
	if (pem && !pem.includes('-----BEGIN')) pem = Buffer.from(pem.trim(), 'base64').toString('utf8');
	if (!keyId || !issuer) {
		const cfg = join(homedir(), '.rocket/config.json');
		if (existsSync(cfg)) { const j = JSON.parse(readFileSync(cfg, 'utf8')); keyId = keyId || j.ascKeyId; issuer = issuer || j.ascIssuerId; }
	}
	if (!keyId || !issuer) die('no App Store Connect key: ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_P8_BASE64 are empty');
	if (!pem) {
		const p8 = join(homedir(), '.appstoreconnect/private_keys', `AuthKey_${keyId}.p8`);
		if (!existsSync(p8)) die('no App Store Connect key: ASC_KEY_P8_BASE64 is empty');
		pem = readFileSync(p8, 'utf8');
	}
	return { keyId, issuer, pem };
}

let CREDS = null, TOKEN = null, TOKEN_AT = 0;
function token() {
	// Re-mint every 15 minutes: the JWT lives 20 and this script waits for hours.
	if (TOKEN && Date.now() - TOKEN_AT < 15 * 60_000) return TOKEN;
	const { keyId, issuer, pem } = CREDS;
	const now = Math.floor(Date.now() / 1000);
	const input = `${b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }))}.` +
		`${b64url(JSON.stringify({ iss: issuer, iat: now, exp: now + 19 * 60, aud: 'appstoreconnect-v1' }))}`;
	const sig = sign('sha256', Buffer.from(input), { key: createPrivateKey(pem), dsaEncoding: 'ieee-p1363' });
	TOKEN = `${input}.${b64url(sig)}`; TOKEN_AT = Date.now();
	return TOKEN;
}

// --dry-run is enforced HERE, not only by each caller remembering: anything but a GET throws.
let READ_ONLY = false;
async function api(method, path, body, { retries = 3 } = {}) {
	if (READ_ONLY && method !== 'GET') throw new Error(`dry run: refusing ${method} ${path}`);
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(path.startsWith('http') ? path : `${API}${path}`, {
			method, headers: { authorization: `Bearer ${token()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
			body: body ? JSON.stringify(body) : undefined,
		}).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
		if (res.status === 204) return null;
		const text = await res.text();
		let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* */ }
		if (res.ok) return json;
		const detail = json?.errors?.map((e) => `${e.title}: ${e.detail}${e.meta?.associatedErrors ? ' ' + JSON.stringify(e.meta.associatedErrors) : ''}`).join('; ') || text;
		// Transient: network, 429, 5xx. Everything else is the caller's problem.
		if ((res.status === 0 || res.status === 429 || res.status >= 500) && attempt < retries) { await sleep(5000 * (attempt + 1)); continue; }
		const err = new Error(`${method} ${path} → ${res.status}: ${detail}`); err.status = res.status; throw err;
	}
}

async function paged(path, max = 5) {
	const out = [];
	let next = path;
	for (let i = 0; next && i < max; i++) {
		const r = await api('GET', next);
		out.push(...(r?.data || []));
		next = r?.links?.next || null;
	}
	return out;
}

// ── 1. the Xcode Cloud run for this commit ──────────────────────────────────────────────
async function ciProductFor(appId) {
	const r = await api('GET', `/v1/ciProducts?filter[productType]=APP&limit=200&include=app&fields[ciProducts]=name,app&fields[apps]=bundleId`);
	return (r.data || []).find((p) => p.relationships?.app?.data?.id === appId) || null;
}

async function archiveWorkflow(productId, pinnedId) {
	if (pinnedId) {
		const w = await api('GET', `/v1/ciWorkflows/${pinnedId}?fields[ciWorkflows]=name,isEnabled,actions,branchStartCondition`).catch(() => null);
		if (w?.data?.attributes?.isEnabled) return w.data;
		log(`pinned Xcode Cloud workflow ${pinnedId} not found or disabled — discovering the Archive workflow`);
	}
	const r = await api('GET', `/v1/ciProducts/${productId}/workflows?limit=50&fields[ciWorkflows]=name,isEnabled,actions,branchStartCondition`);
	const wfs = (r.data || []).filter((w) => w.attributes?.isEnabled && (w.attributes?.actions || []).some((x) => x.actionType === 'ARCHIVE'));
	if (!wfs.length) die('no enabled Xcode Cloud workflow with an Archive action — nothing can produce an App Store build');
	// Prefer the one that builds `main` on push (that's the TestFlight pipeline); else the first.
	return wfs.find((w) => (w.attributes?.branchStartCondition?.source?.patterns || []).some((p) => p.pattern === 'main')) || wfs[0];
}

// ── commits that build the same app ─────────────────────────────────────────────────────
// ci_scripts/ci_post_clone.sh ends a run on purpose when a push touched only documents, so a "failed" run can be a deliberate skip and
// that commit never gets a build. A build of another commit is as good when every file that differs is one the app is not made of:
// documents, GitHub's own folder and what .release.json adds ("notInApp": ["android/", "scripts/"]).
let NOT_IN_APP = [];
const ignored = (f) => /(^|\/)(docs|\.claude)\/|\.md$|^\.github\/|^\.release\.json$/.test(f) || NOT_IN_APP.some((p) => f.startsWith(p));
let REPO = '.';
const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function haveCommit(sha) {
	try { git('cat-file', '-e', `${sha}^{commit}`); return true; } catch { /* not local */ }
	try { git('fetch', '-q', 'origin', sha); git('cat-file', '-e', `${sha}^{commit}`); return true; } catch { return false; }
}
const EQUIV = new Map();
function sameApp(a, b) {
	if (!a || !b) return false;
	if (a.toLowerCase() === b.toLowerCase()) return true;
	const key = `${a}..${b}`;
	if (EQUIV.has(key)) return EQUIV.get(key);
	let ok = false;
	if (haveCommit(a) && haveCommit(b)) {
		const changed = git('diff', '--name-only', a, b).split('\n').filter(Boolean);
		ok = changed.every(ignored);
	}
	EQUIV.set(key, ok);
	return ok;
}
// Does this commit's OWN diff (vs its parent) trip the guard? Then its push run "fails" on purpose.
function guardSkips(sha) {
	try {
		const changed = git('diff', '--name-only', `${sha}~1`, sha).split('\n').filter(Boolean);
		return changed.length > 0 && changed.every(ignored);
	} catch { return false; }
}

const runSha = (r) => (r?.attributes?.sourceCommit?.commitSha || '').toLowerCase();
const usable = (r) => r && (r.attributes.executionProgress !== 'COMPLETE' || r.attributes.completionStatus === 'SUCCEEDED');

// The run that builds `sha`: its own run if that is running or succeeded; otherwise the newest
// running/succeeded run of an equivalent commit. A FAILED run is never the build — for a
// guard-skipped commit that "failure" is the skip itself.
async function findRun(productId, sha) {
	const runs = await paged(`/v1/ciProducts/${productId}/buildRuns?limit=200&sort=-number&fields[ciBuildRuns]=number,sourceCommit,executionProgress,completionStatus,createdDate,startReason`, 3);
	const own = runs.find((r) => runSha(r) === sha.toLowerCase()) || null;
	if (usable(own)) return own;
	const equiv = runs.filter((r) => runSha(r) && runSha(r) !== sha.toLowerCase() && usable(r))
		.sort((x, y) => Number(y.attributes.number) - Number(x.attributes.number))
		.find((r) => sameApp(runSha(r), sha));
	if (equiv) {
		log(`commit ${sha.slice(0, 10)}${own ? ` (its run #${own.attributes.number} ${own.attributes.completionStatus}${guardSkips(sha) ? ' — the nothing-to-build guard' : ''})` : ''} builds the same app as ${runSha(equiv).slice(0, 10)} — using its run #${equiv.attributes.number}`);
		return equiv;
	}
	return own;
}

async function gitReference(workflowId, { tag, commit }) {
	const repo = await api('GET', `/v1/ciWorkflows/${workflowId}/repository?fields[scmRepositories]=repositoryName`);
	const repoId = repo?.data?.id;
	if (!repoId) die('workflow has no SCM repository');
	// XCC learns about a new tag from the provider with a little lag — poll for it.
	for (let i = 0; i < 12; i++) {
		const refs = await paged(`/v1/scmRepositories/${repoId}/gitReferences?limit=200&fields[scmGitReferences]=name,canonicalName,kind,isDeleted`, 5);
		const t = refs.find((x) => x.attributes?.kind === 'TAG' && !x.attributes?.isDeleted && (x.attributes?.name === tag || x.attributes?.canonicalName === `refs/tags/${tag}`));
		if (t) return { ref: t, via: `tag ${tag}` };
		// Fallback: main's tip IS this commit → build main, which is the same tree.
		let mainTip = null;
		try { mainTip = git('rev-parse', 'origin/main'); } catch { /* no checkout */ }
		if (mainTip && sameApp(mainTip, commit)) {
			const m = refs.find((x) => x.attributes?.kind === 'BRANCH' && !x.attributes?.isDeleted && x.attributes?.name === 'main');
			if (m) return { ref: m, via: 'branch main (its tip is this commit)' };
		}
		log(`Xcode Cloud hasn't seen tag ${tag} yet — waiting (${i + 1}/12)…`);
		await sleep(30_000);
	}
	die(`Xcode Cloud never listed tag ${tag} and main's tip is not ${commit.slice(0, 10)} — start a build of the tag in Xcode Cloud by hand and re-run`);
}

async function startRun(workflowId, ref) {
	const r = await api('POST', '/v1/ciBuildRuns', {
		data: {
			type: 'ciBuildRuns',
			relationships: {
				workflow: { data: { type: 'ciWorkflows', id: workflowId } },
				sourceBranchOrTag: { data: { type: 'scmGitReferences', id: ref.id } },
			},
		},
	});
	return r.data;
}

async function waitRun(runId, minutes) {
	const deadline = Date.now() + minutes * 60_000;
	for (;;) {
		const r = await api('GET', `/v1/ciBuildRuns/${runId}?fields[ciBuildRuns]=number,executionProgress,completionStatus,sourceCommit`);
		const at = r.data.attributes;
		if (at.executionProgress === 'COMPLETE') return r.data;
		if (Date.now() >= deadline) die(`Xcode Cloud run #${at.number} still ${at.executionProgress} after ${minutes} min`);
		log(`run #${at.number}: ${at.executionProgress}… (${Math.round((deadline - Date.now()) / 60_000)} min left)`);
		await sleep(60_000);
	}
}

async function runBuilds(runId) {
	// The run→builds relationship comes back as bare ids (every attribute null), so hydrate
	// each build from its own resource — which is also the authoritative processingState.
	const ids = ((await api('GET', `/v1/ciBuildRuns/${runId}/builds?limit=50`)).data || []).map((b) => b.id);
	const out = [];
	for (const id of ids) {
		const r = await api('GET', `/v1/builds/${id}?include=preReleaseVersion&fields[builds]=version,processingState,uploadedDate,usesNonExemptEncryption,preReleaseVersion&fields[preReleaseVersions]=platform,version`);
		const p = (r.included || []).find((x) => x.type === 'preReleaseVersions')?.attributes || {};
		out.push({ id, number: r.data.attributes.version, state: r.data.attributes.processingState, platform: p.platform, marketing: p.version, usesNonExemptEncryption: r.data.attributes.usesNonExemptEncryption });
	}
	return out;
}

async function waitValid(build, minutes) {
	const deadline = Date.now() + minutes * 60_000;
	for (;;) {
		const r = await api('GET', `/v1/builds/${build.id}?fields[builds]=version,processingState,usesNonExemptEncryption`);
		const at = r.data.attributes;
		if (at.processingState === 'VALID') return { ...build, state: 'VALID', usesNonExemptEncryption: at.usesNonExemptEncryption };
		if (at.processingState === 'FAILED' || at.processingState === 'INVALID') die(`${build.platform} build ${build.number} is ${at.processingState} — Xcode Cloud uploaded a binary ASC rejected`);
		if (Date.now() >= deadline) die(`${build.platform} build ${build.number} still ${at.processingState} after ${minutes} min`);
		log(`${build.platform} build ${build.number}: ${at.processingState}…`);
		await sleep(60_000);
	}
}

async function uploadedBuilds(appId, version, number) {
	const r = await api('GET', `/v1/builds?filter[app]=${appId}&filter[version]=${number}&filter[preReleaseVersion.version]=${version}&include=preReleaseVersion&limit=20&fields[builds]=version,processingState,usesNonExemptEncryption,preReleaseVersion&fields[preReleaseVersions]=platform,version`);
	const pre = new Map((r.included || []).filter((x) => x.type === 'preReleaseVersions').map((x) => [x.id, x.attributes]));
	return (r.data || []).map((b) => {
		const p = pre.get(b.relationships?.preReleaseVersion?.data?.id) || {};
		return { id: b.id, number: b.attributes.version, state: b.attributes.processingState, platform: p.platform, marketing: p.version, usesNonExemptEncryption: b.attributes.usesNonExemptEncryption };
	});
}

// ── 3. version, notes, attach ──────────────────────────────────────────────────────────
const EDITABLE = new Set(['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY']);
const LIVE_OR_QUEUED = new Set(['WAITING_FOR_REVIEW', 'IN_REVIEW', 'PENDING_DEVELOPER_RELEASE', 'READY_FOR_SALE', 'READY_FOR_DISTRIBUTION', 'PROCESSING_FOR_DISTRIBUTION']);

const full3 = (v) => { const p = String(v).split('.'); while (p.length < 3) p.push('0'); return p.slice(0, 3).join('.'); };

async function ensureVersion(appId, platform, version, opts) {
	const { dryRun } = opts;
	const versions = (await api('GET', `/v1/apps/${appId}/appStoreVersions?filter[platform]=${platform}&limit=50&fields[appStoreVersions]=versionString,appStoreState,releaseType`)).data || [];
	const same = versions.find((v) => v.attributes.versionString === version);
	if (same && LIVE_OR_QUEUED.has(same.attributes.appStoreState)) {
		// --resubmit: the SAME version is queued (not live) — pull it back so a fixed build can
		// replace the queued one. Never touches live/pending-release states, and the platform
		// filter keeps the other platform's queued submission untouched.
		const RESUBMITTABLE = new Set(['WAITING_FOR_REVIEW', 'READY_FOR_REVIEW', 'IN_REVIEW']);
		if (!(opts.resubmit && RESUBMITTABLE.has(same.attributes.appStoreState)))
			return { version: same, state: same.attributes.appStoreState, done: true };
		await opts.beforeCancel?.();
		log(`${platform}: --resubmit — canceling the queued review of ${version} (${same.attributes.appStoreState})`);
		if (!dryRun) {
			const subs = (await api('GET', `/v1/reviewSubmissions?filter[app]=${appId}&filter[platform]=${platform}&filter[state]=READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW&fields[reviewSubmissions]=state&limit=10`)).data || [];
			for (const sub of subs) {
				await api('PATCH', `/v1/reviewSubmissions/${sub.id}`, { data: { type: 'reviewSubmissions', id: sub.id, attributes: { canceled: true } } })
					.catch((e) => log(`${platform}: cancel of submission ${sub.id} → ${e.message || e} (continuing)`));
			}
			let st = same.attributes.appStoreState;
			for (let i = 0; i < 24; i++) {
				await sleep(5000);
				const fresh = await api('GET', `/v1/appStoreVersions/${same.id}?fields[appStoreVersions]=appStoreState`).catch(() => null);
				st = fresh?.data?.attributes?.appStoreState || st;
				if (EDITABLE.has(st)) break;
			}
			if (!EDITABLE.has(st)) die(`${platform}: canceled the review but ${version} is still ${st} after 2min — check App Store Connect and re-run`);
			log(`${platform}: ${version} back to ${st} — the new build will be attached`);
			return { version: same, state: st };
		}
		return { version: same, state: 'PREPARE_FOR_SUBMISSION' };
	}
	if (same && EDITABLE.has(same.attributes.appStoreState)) return { version: same, state: same.attributes.appStoreState };
	if (same) die(`${platform} ${version} exists but is ${same.attributes.appStoreState} — neither editable nor shipping; sort it out in App Store Connect`);
	// One editable slot per platform. A stale draft with a different number that has no
	// build attached is just an abandoned number — rename it (its notes get rewritten below).
	const other = versions.find((v) => EDITABLE.has(v.attributes.appStoreState));
	if (other) {
		const b = await api('GET', `/v1/appStoreVersions/${other.id}/build?fields[builds]=version`).catch(() => null);
		if (b?.data) die(`${platform}: the editable slot is taken by ${other.attributes.versionString} (${other.attributes.appStoreState}) with build ${b.data.attributes.version} attached — ASC allows one editable version per platform. Submit or remove it in App Store Connect, then re-run.`);
		log(`${platform}: renaming abandoned draft ${other.attributes.versionString} (${other.attributes.appStoreState}, no build) → ${version}`);
		if (!dryRun) await api('PATCH', `/v1/appStoreVersions/${other.id}`, { data: { type: 'appStoreVersions', id: other.id, attributes: { versionString: version } } });
		return { version: { ...other, attributes: { ...other.attributes, versionString: version } }, state: other.attributes.appStoreState };
	}
	// SUPERSEDE: a version QUEUED for review (not yet live) also occupies the slot — POSTing a
	// new version 409s "cannot create a new version in the current state". When that queued
	// version is OLDER than the target, this release supersedes it: cancel its pending review
	// submission, wait for the version to fall back to an editable state, and rename it in
	// place (its notes are rewritten and the new build attached by the steps that follow).
	// Never touches a queued version that is NEWER than or equal to the target.
	const semverLt = (a, b) => compareVersions(full3(a), full3(b)) < 0;
	const QUEUED = new Set(['WAITING_FOR_REVIEW', 'READY_FOR_REVIEW', 'IN_REVIEW']);
	const queued = versions.find((v) => QUEUED.has(v.attributes.appStoreState) && semverLt(v.attributes.versionString, version));
	if (queued) {
		await opts.beforeCancel?.();
		log(`${platform}: superseding ${queued.attributes.versionString} (${queued.attributes.appStoreState}) — canceling its review submission`);
		if (!dryRun) {
			const subs = (await api('GET', `/v1/reviewSubmissions?filter[app]=${appId}&filter[platform]=${platform}&filter[state]=READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW&fields[reviewSubmissions]=state&limit=10`)).data || [];
			for (const sub of subs) {
				await api('PATCH', `/v1/reviewSubmissions/${sub.id}`, { data: { type: 'reviewSubmissions', id: sub.id, attributes: { canceled: true } } })
					.catch((e) => log(`${platform}: cancel of submission ${sub.id} → ${e.message || e} (continuing)`));
			}
			// The version takes a moment to fall back to an editable state after the cancel.
			let st = queued.attributes.appStoreState;
			for (let i = 0; i < 24; i++) {
				await sleep(5000);
				const fresh = await api('GET', `/v1/appStoreVersions/${queued.id}?fields[appStoreVersions]=appStoreState`).catch(() => null);
				st = fresh?.data?.attributes?.appStoreState || st;
				if (EDITABLE.has(st)) break;
			}
			if (!EDITABLE.has(st)) die(`${platform}: canceled the review but ${queued.attributes.versionString} is still ${st} after 2min — check App Store Connect and re-run`);
			log(`${platform}: ${queued.attributes.versionString} back to ${st} — renaming → ${version}`);
			await api('PATCH', `/v1/appStoreVersions/${queued.id}`, { data: { type: 'appStoreVersions', id: queued.id, attributes: { versionString: version } } });
		}
		return { version: { ...queued, attributes: { ...queued.attributes, versionString: version } }, state: 'PREPARE_FOR_SUBMISSION' };
	}
	if (dryRun) return { version: { id: 'dry-run', attributes: { versionString: version } }, state: 'PREPARE_FOR_SUBMISSION' };
	// A new version waits for a person exactly when the one before it did.
	const before = [...versions].sort((x, y) => compareVersions(full3(y.attributes.versionString), full3(x.attributes.versionString)))[0];
	const releaseType = opts.manualRelease || before?.attributes.releaseType === 'MANUAL' ? 'MANUAL' : 'AFTER_APPROVAL';
	const created = (await api('POST', '/v1/appStoreVersions', {
		data: { type: 'appStoreVersions', attributes: { platform, versionString: version, releaseType }, relationships: { app: { data: { type: 'apps', id: appId } } } },
	})).data;
	log(`${platform}: created App Store version ${version}, ${releaseType === 'MANUAL' ? 'released by hand' : 'released once approved'}`);
	return { version: created, state: 'PREPARE_FOR_SUBMISSION' };
}

const PLATFORM_SECTION_SUFFIX = { IOS: 'ios', MAC_OS: 'macos', TV_OS: 'tvos', VISION_OS: 'visionos' };
// A `## whats_new_<platform>` / `## promotional_text_<platform>` section wins over the shared
// one for that platform. Text comes from
// appstore-metadata[.<language>].md, the file the app's store page is written in.
async function notesByLocale(dir, platform) {
	const suffix = PLATFORM_SECTION_SUFFIX[platform];
	const section = (md, key) => { const m = md.match(new RegExp(`^##\\s+${key}\\s*$\\n([\\s\\S]*?)(?=^##\\s+|\\s*$(?![\\s\\S]))`, 'm')); if (!m) return null; let body = m[1], prev; do { prev = body; body = body.replace(/<!--[\s\S]*?-->/g, ''); } while (body !== prev); return body.trim(); };
	const out = {}, promo = {};
	let source = 'whats_new', review = null;
	for (const f of await readdir(dir)) {
		const m = f.match(/^appstore-metadata(?:\.([A-Za-z-]+))?\.md$/);
		if (!m) continue;
		const locale = m[1] || 'en-US';
		const md = await readFile(join(dir, f), 'utf8');
		const own = suffix ? section(md, `whats_new_${suffix}`) : null;
		const body = own ?? section(md, 'whats_new');
		if (body) out[locale] = body;
		if (locale === 'en-US') source = own != null ? `whats_new_${suffix}` : 'whats_new';
		const p = (suffix ? section(md, `promotional_text_${suffix}`) : null) ?? section(md, 'promotional_text');
		if (p) promo[locale] = p;
		if (locale === 'en-US') review = (suffix ? section(md, `review_notes_${suffix}`) : null) ?? section(md, 'review_notes');
	}
	return Object.assign(out, { __promo: promo, __source: source, __review: review });
}

// App Review notes (`## review_notes`, or `## review_notes_<platform>`). A new version inherits
// the previous version's notes, so a release whose notes say something the reviewer must read
// first went into review with the old text until this
// existed. Not fatal: a submission is worth more than its notes.
async function setReviewNotes(versionId, platform, notes) {
	const text = notes.__review;
	if (!text) return;
	try {
		const d = (await api('GET', `/v1/appStoreVersions/${versionId}/appStoreReviewDetail`)).data;
		if (!d) { log(`${platform}: no review detail yet, review notes not set`); return; }
		if ((d.attributes.notes || '') === text) return;
		await api('PATCH', `/v1/appStoreReviewDetails/${d.id}`, { data: { type: 'appStoreReviewDetails', id: d.id, attributes: { notes: text } } });
		log(`${platform}: review notes set (${text.length} chars)`);
	} catch (e) { log(`${platform}: review notes NOT set: ${e.message}`); }
}

const OTHER_VERSION = (text, version) => { const m = /^\s*(?:version\s+|v)?(\d+\.\d+(?:\.\d+)?)\b/i.exec(text ?? ''); return m && full3(m[1]) !== version ? m[1] : null; };

/** The text one language gets, and why not its own. `before` is what the version on sale says there. */
export function chooseNotes(notes, locale, version, before = '') {
	const own = notes[locale];
	const stale = !own ? 'there is none' : OTHER_VERSION(own, version) ? `it is about ${OTHER_VERSION(own, version)}` : before && own.trim() === before.trim() ? 'it is still the text of the version on sale' : null;
	return stale && locale !== 'en-US' ? { text: notes['en-US'], stale } : { text: own, stale };
}

/** What is wrong with the text for one platform, before anything is built or changed. */
export function notesProblems(notes, version, { before = {}, noPriceWords = false } = {}) {
	const src = notes.__source || 'whats_new', bad = [];
	const { stale } = chooseNotes(notes, 'en-US', version, before['en-US']);
	if (stale) bad.push(`appstore-metadata.md "## ${src}" does not describe ${version}: ${stale}`);
	for (const [kind, texts, max] of [["What's New", Object.fromEntries(Object.entries(notes).filter(([k]) => !k.startsWith('__'))), 4000], ['promotional text', notes.__promo ?? {}, 170]]) {
		for (const [locale, text] of Object.entries(texts)) {
			if (text.length > max) bad.push(`${locale} ${kind} has ${text.length} characters, Apple takes ${max}`);
			const other = otherPlatform(text);
			if (other) bad.push(`${locale} ${kind} names another platform ("${other}")`);
			const price = noPriceWords && String(text).match(PRICE_WORDS);
			if (price) bad.push(`${locale} ${kind} talks about a price ("${price[0]}")`);
		}
	}
	if ((notes.__review ?? '').length > 4000) bad.push('the review notes are longer than the 4000 characters Apple takes');
	return bad;
}

/** What the version on sale says, per language. */
async function notesOnSale(appId, platform) {
	const v = (await api('GET', `/v1/apps/${appId}/appStoreVersions?filter[platform]=${platform}&filter[appStoreState]=READY_FOR_SALE&limit=1&fields[appStoreVersions]=versionString`)).data?.[0];
	if (!v) return {};
	const locs = (await api('GET', `/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations?limit=50&fields[appStoreVersionLocalizations]=locale,whatsNew`)).data || [];
	return Object.fromEntries(locs.map((l) => [l.attributes.locale, l.attributes.whatsNew ?? '']));
}

async function setNotes(versionId, version, notes, before) {
	const locs = (await api('GET', `/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?limit=50&fields[appStoreVersionLocalizations]=locale,whatsNew,promotionalText`)).data || [];
	const fellBack = [];
	for (const loc of locs) {
		const locale = loc.attributes.locale, { text, stale } = chooseNotes(notes, locale, version, before[locale]);
		if (stale && locale !== 'en-US') fellBack.push(locale);
		const attrs = {}, promo = (notes.__promo || {})[locale];
		if (loc.attributes.whatsNew !== text) attrs.whatsNew = text;
		if (promo != null && (loc.attributes.promotionalText || '') !== promo) attrs.promotionalText = promo;
		if (!Object.keys(attrs).length) continue;
		const patch = (attributes) => api('PATCH', `/v1/appStoreVersionLocalizations/${loc.id}`, { data: { type: 'appStoreVersionLocalizations', id: loc.id, attributes } });
		try { await patch(attrs); } catch (e) {
			// An app's first version has no What's New field and Apple refuses it. The rest still applies.
			if (!attrs.whatsNew || !/whatsNew|first version|APP_STORE_VERSION/i.test(String(e.message))) throw e;
			delete attrs.whatsNew;
			if (Object.keys(attrs).length) await patch(attrs);
			log(`${locale}: Apple takes no What's New for a first version`);
		}
	}
	log(`What's New set in ${locs.length} language(s)`);
	if (fellBack.length) { const msg = `No text for ${version} in ${fellBack.join(', ')}: they got the English one.`; console.log(`⚠ ${msg}`); summary(`- ⚠️ ${msg}`); }
}

// App Review 2.3.7, for apps that say "noPriceWords". "DRM-free" is no price, so "-free" is allowed.
const PRICE_WORDS = /(?<![-\w])(free|price|pricing|priced|discount|sale|cheap|gratis|kostenlos|gratuit|gratuite|gratuito|grátis)(?![-\w])|\$\s?\d|無料|免费|免費|무료|価格|价格|가격/i;

// ── 4. Apple-hosted asset packs ─────
// Packs are reviewed like binaries: before the app's first approval every pack rides in the SAME
// submission as the version, and later a version that needs a new pack version is submitted with
// it. Per non-archived pack, the NEWEST version for the platform decides:
//   release PREPARE_FOR_SUBMISSION / READY_FOR_REVIEW / *REJECTED → attach it
//   WAITING_FOR_REVIEW / IN_REVIEW / live states                  → nothing to do
//   version state not COMPLETE (processing, failed)               → stop: the app would ship
//                                                                    without the data it needs
// The release state is only readable via include=appStoreRelease on the versions list (the
// direct relationship GET is 403). This script never archives a pack — archiving is permanent.
const PACK_CAP = 10;       // ASC: at most 10 asset packs per review submission
const PACK_SUBMITTABLE = new Set(['PREPARE_FOR_SUBMISSION', 'READY_FOR_REVIEW', 'DEVELOPER_REJECTED', 'REJECTED']);
const PACK_QUEUED = new Set(['WAITING_FOR_REVIEW', 'IN_REVIEW']);
const PACK_SETTLED = new Set([...PACK_QUEUED, 'ACCEPTED', 'APPROVED', 'READY_FOR_DISTRIBUTION', 'READY_FOR_SALE', 'DISTRIBUTED', 'REPLACED_WITH_NEW_VERSION']);

async function assetPackPlan(appId, platform) {
	const plan = { attach: [], settled: [], problems: [] };
	const r = await api('GET', `/v1/apps/${appId}/backgroundAssets?limit=200`).catch((e) => {
		// An endpoint error must not read as "no packs" — that would ship the app without them.
		plan.problems.push(`could not list asset packs: ${String(e.message).split('\n')[0]}`);
		return { data: [] };
	});
	for (const pack of r?.data || []) {
		if (pack.attributes?.archived) continue;
		const name = pack.attributes?.assetPackIdentifier || pack.id;
		const vs = await api('GET', `/v1/backgroundAssets/${pack.id}/versions?include=appStoreRelease&limit=200`);
		const releases = new Map((vs?.included || []).filter((x) => x.type === 'backgroundAssetVersionAppStoreReleases').map((x) => [x.id, x.attributes?.state]));
		const newest = (vs?.data || []).filter((v) => (v.attributes?.platforms || []).includes(platform))
			.sort((x, y) => Number(y.attributes.version) - Number(x.attributes.version))[0];
		if (!newest) continue;   // this pack does not ship on this platform
		const label = `${name} v${newest.attributes.version}`;
		if (newest.attributes.state !== 'COMPLETE') { plan.problems.push(`${label} is ${newest.attributes.state} — wait for processing, or fix the upload`); continue; }
		const release = releases.get(newest.relationships?.appStoreRelease?.data?.id);
		const entry = { id: newest.id, pack: name, version: newest.attributes.version, release, label };
		if (PACK_SUBMITTABLE.has(release)) plan.attach.push(entry);
		else if (PACK_SETTLED.has(release)) plan.settled.push(entry);
		else plan.problems.push(`${label} has App Store release state ${release || 'unknown'} — check it in App Store Connect`);
	}
	return plan;
}

function checkPackPlan(platform, plan, { superseding = false } = {}) {
	if (plan.problems.length) die(`${platform}: asset packs not ready — ${plan.problems.join('; ')}`);
	// Canceling a queued submission hands its queued packs back: they must ride again.
	const back = superseding ? plan.settled.filter((p) => PACK_QUEUED.has(p.release)) : [];
	const n = plan.attach.length + back.length;
	if (n > PACK_CAP) {
		die(`${platform}: ${n} asset packs would need this submission (${[...plan.attach, ...back].map((p) => p.label).join(', ')}) — ASC allows ${PACK_CAP} per review submission. `
			+ (back.length ? `Superseding the queued version would return its ${back.length} queued pack(s) to the pile; nothing was canceled. Let that version finish review, then re-run.` : 'Split the packs across releases.'));
	}
	return n;
}

// ── 5. review submission ───────────────────────────────────────────────────────────────
async function submit(appId, platform, versionId, packs = []) {
	const subs = (await api('GET', `/v1/reviewSubmissions?filter[app]=${appId}&filter[platform]=${platform}&filter[state]=READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES&fields[reviewSubmissions]=state,platform&limit=10`)).data || [];
	const itemsOf = async (sub) => new Set(((await api('GET', `/v1/reviewSubmissions/${sub.id}/items?include=appStoreVersion&limit=50`).catch(() => ({}))).included || []).filter((x) => x.type === 'appStoreVersions').map((x) => x.id));
	for (const s of subs) {
		if (['WAITING_FOR_REVIEW', 'IN_REVIEW'].includes(s.attributes.state)) {
			if ((await itemsOf(s)).has(versionId)) { log(`${platform}: already ${s.attributes.state} (submission ${s.id})`); return s.attributes.state; }
			die(`${platform}: another submission (${s.id}) is ${s.attributes.state} — ASC allows one at a time; wait for it or cancel it in App Store Connect`);
		}
		if (s.attributes.state === 'UNRESOLVED_ISSUES') die(`${platform}: submission ${s.id} is UNRESOLVED_ISSUES (a rejected item) — ASC refuses new items on it. Cancel it in App Store Connect (App Review → Cancel Submission) and re-run.`);
	}
	let sub = subs.find((s) => s.attributes.state === 'READY_FOR_REVIEW') || null;
	if (!sub) {
		sub = (await api('POST', '/v1/reviewSubmissions', { data: { type: 'reviewSubmissions', attributes: { platform }, relationships: { app: { data: { type: 'apps', id: appId } } } } })).data;
		log(`${platform}: opened review submission ${sub.id}`);
	}
	if (!(await itemsOf(sub)).has(versionId)) {
		// ASC settles for a moment after a version edit/attach; a 409 here is usually that.
		for (let i = 0; ; i++) {
			try {
				await api('POST', '/v1/reviewSubmissionItems', { data: { type: 'reviewSubmissionItems', relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: sub.id } }, appStoreVersion: { data: { type: 'appStoreVersions', id: versionId } } } } });
				break;
			} catch (e) {
				// The add can land while its RESPONSE is lost (seen in practice):
				// every retry then 409s "state does not allow adding more items" even though
				// the item exists and the submission is fine. Re-check membership before
				// treating any 409 as fatal — presence means the add already succeeded.
				if (e.status === 409 && (await itemsOf(sub)).has(versionId)) { log(`${platform}: item already present — continuing`); break; }
				if (e.status === 409 && i < 5) { log(`${platform}: item add 409 — retrying in 60s (${i + 1}/5): ${e.message.split(':').slice(-1)[0].trim()}`); await sleep(60_000); continue; }
				throw e;
			}
		}
		log(`${platform}: version added to submission`);
	}
	// The asset packs ride on the SAME submission, added before it is submitted. A pack that will
	// not add stops the submit: the version would reach users without data it needs.
	const packIds = async () => {
		const r = await api('GET', `/v1/reviewSubmissions/${sub.id}/items?include=appStoreVersion,backgroundAssetVersion&limit=50`).catch(() => ({}));
		return new Set((r?.data || []).filter((it) => it.attributes?.state !== 'REMOVED').map((it) => it.relationships?.backgroundAssetVersion?.data?.id).filter(Boolean));
	};
	const onSub = await packIds();
	if (onSub.size + packs.filter((p) => !onSub.has(p.id)).length > PACK_CAP) die(`${platform}: submission ${sub.id} would carry more than ${PACK_CAP} asset packs — not submitting`);
	for (const p of packs) {
		if (onSub.has(p.id)) { log(`${platform}: asset pack ${p.label} already on the submission`); continue; }
		try {
			await api('POST', '/v1/reviewSubmissionItems', { data: { type: 'reviewSubmissionItems', relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: sub.id } }, backgroundAssetVersion: { data: { type: 'backgroundAssetVersions', id: p.id } } } } });
			log(`${platform}: asset pack ${p.label} added`);
		} catch (e) {
			if (e.status === 409 && (await packIds()).has(p.id)) { log(`${platform}: asset pack ${p.label} already present — continuing`); continue; }
			die(`${platform}: could not add asset pack ${p.label} to submission ${sub.id}: ${String(e.message).split('\n')[0]} — the submission is NOT submitted; fix and re-run`);
		}
	}
	await api('PATCH', `/v1/reviewSubmissions/${sub.id}`, { data: { type: 'reviewSubmissions', id: sub.id, attributes: { submitted: true } } });
	const after = await api('GET', `/v1/reviewSubmissions/${sub.id}?fields[reviewSubmissions]=state`);
	const state = after?.data?.attributes?.state;
	if (state !== 'WAITING_FOR_REVIEW' && state !== 'IN_REVIEW') die(`${platform}: submitted=true accepted but submission is ${state}, not WAITING_FOR_REVIEW`);
	return state;
}

function emptyCommitAdvice(args, why) {
	return `${why}. An empty commit builds (the guard only skips a non-empty android/docs/md diff) and is equivalent to the tag: `
		+ `\`git commit --allow-empty -m "Build ${args.version} for the App Store" && git push\` on main (no [ci skip]), let Xcode Cloud build it, then re-run this lane.`;
}

// ── main ───────────────────────────────────────────────────────────────────────────────
/** The builds Xcode Cloud made of the tagged commit, starting a run when there is none. */
async function cloudBuilds(appId, args) {
	// 1. the run
	const product = await ciProductFor(appId);
	if (!product) die('Xcode Cloud does not build this app. Say "builder": "github" in .release.json, or set Xcode Cloud up.');
	let run = await findRun(product.id, args.commit);
	const workflow = await archiveWorkflow(product.id, args.cfg.xcodeCloudWorkflow);
	let ownRunFailed = false;
	if (run && run.attributes.executionProgress === 'COMPLETE' && run.attributes.completionStatus !== 'SUCCEEDED') {
		// Its own run failed and no equivalent commit has a build (findRun looked). If the
		// failure is the nothing-to-build guard, a fresh run of the same commit skips again.
		if (guardSkips(args.commit)) die(emptyCommitAdvice(args, `Xcode Cloud run #${run.attributes.number} for ${args.commit.slice(0, 10)} was the nothing-to-build guard's deliberate skip, and no equivalent commit has a build`));
		log(`Xcode Cloud run #${run.attributes.number} for this commit ${run.attributes.completionStatus} — starting a fresh one`);
		run = null; ownRunFailed = true;
	}
	if (!run && !ownRunFailed) {
		// XCC builds every push to main and lists the run with some lag. A commit pushed minutes
		// ago almost certainly HAS a run incoming — poll before resorting to a manual start.
		// Ten minutes, not four: the tag lands seconds after the push and XCC's listing lags; giving
		// up early used to start a run on `main` — which, once main had moved on, built the wrong version.
		for (let i = 0; i < 20 && !run; i++) {
			log(`no Xcode Cloud run listed for ${args.commit.slice(0, 10)} yet — waiting for the push-triggered one (${i + 1}/20)…`);
			await sleep(30_000);
			run = await findRun(product.id, args.commit);
			if (run && run.attributes.executionProgress === 'COMPLETE' && run.attributes.completionStatus !== 'SUCCEEDED') run = null;
		}
	}
	if (!run) {
		if (args.dryRun) die('dry run: no Xcode Cloud run for this commit (or an equivalent one), and a dry run does not start one');
		const { ref, via } = await gitReference(workflow.id, { tag: args.tag, commit: args.commit });
		try {
			run = await startRun(workflow.id, ref);
			log(`started Xcode Cloud run #${run.attributes?.number ?? '?'} on workflow "${workflow.attributes.name}" via ${via}`);
		} catch (e) {
			// XCC refuses manual runs on a TAG unless the workflow's start condition lists tags.
			// Most apps build on branch pushes — fall back to starting the BRANCH when its tip carries
			// the same tree/version.
			//
			// TWO shapes of refusal, both seen in production:
			//   * 409 "the tag is not associated with the workflow" — the documented one (1.8.6).
			//   * 500 UNEXPECTED_ERROR — what the SAME refused tag start returned on 2026-09-11,
			//     with no detail beyond "an unexpected error occurred on the server side". Matching
			//     only the 409 text made that fatal, and the fallback that exists for exactly this
			//     case never ran: the 1.8.7 lane died twice in a row with the branch start, which
			//     would have worked, one line away.
			// A 500 here is indistinguishable from Apple being down, so the fallback is ATTEMPTED
			// rather than assumed: if the branch start also fails, that error is the one that
			// surfaces, and the message below says to start the build by hand.
			const refused = /not associated with the workflow/i.test(String(e?.message || e)) || e?.status === 500;
			if (!refused) throw e;
			log(`tag start refused (${e?.status ?? '?'}) — starting branch main instead`);
			const repo = await api('GET', `/v1/ciWorkflows/${workflow.id}/repository?fields[scmRepositories]=repositoryName`);
			const refs = await paged(`/v1/scmRepositories/${repo.data.id}/gitReferences?limit=200&fields[scmGitReferences]=name,kind,isDeleted`, 5);
			const m = refs.find((x) => x.attributes?.kind === 'BRANCH' && !x.attributes?.isDeleted && x.attributes?.name === 'main');
			if (!m) die('no main branch reference in Xcode Cloud — start the build by hand and re-run');
			try {
				run = await startRun(workflow.id, m);
			} catch (e2) {
				// Neither ref could be started. On 2026-09-11 this was Apple's side: POST
				// /v1/ciBuildRuns returned 500 UNEXPECTED_ERROR for the tag AND for branch main,
				// for over an hour, while every GET on the same product answered fine. There is
				// nothing to retry around, so say what actually happened and what unblocks it.
				die(`Xcode Cloud refused to start a run for both ${args.tag} and branch main `
					+ `(${e2?.status ?? '?'}: ${String(e2?.message || e2).slice(0, 120)}). `
					+ `A PUSH still triggers the workflow — push a commit to main (without [ci skip]) `
					+ `or start the build in Xcode Cloud by hand, then re-run this lane.`);
			}
			log(`started Xcode Cloud run #${run.attributes?.number ?? '?'} via branch main`);
			// The branch tip may differ from the tagged sha: the pin check below accepts it only
			// when it is equivalent to the tag.
		}
	} else log(`Xcode Cloud run #${run.attributes.number} (${run.attributes.executionProgress}/${run.attributes.completionStatus || 'running'})`);
	run = await waitRun(run.id, args.waitBuild);
	if (run.attributes.completionStatus !== 'SUCCEEDED') {
		if (runSha(run) && guardSkips(runSha(run))) die(emptyCommitAdvice(args, `Xcode Cloud run #${run.attributes.number} (${runSha(run).slice(0, 10)}) was the nothing-to-build guard's deliberate skip`));
		die(`Xcode Cloud run #${run.attributes.number} ${run.attributes.completionStatus} — fix the build, push, re-tag`);
	}
	// Commit pin: the run must have built the tagged commit or an equivalent one. The
	// marketing-version check right below is a second guard against the wrong tree.
	if (!sameApp(runSha(run), args.commit)) die(`run #${run.attributes.number} built ${runSha(run).slice(0, 10) || '?'}, which differs from ${args.commit.slice(0, 10)} in files the app is built from — start a build of the tagged commit in Xcode Cloud by hand and re-run`);
	log(`run #${run.attributes.number} SUCCEEDED`);

	return { builds: await runBuilds(run.id), source: `Xcode Cloud run #${run.attributes.number}` };
}

/** Everything that would stop the release later, asked before a build starts. */
async function check(app, args) {
	const bad = [];
	for (const platform of args.platforms) {
		const notes = await notesByLocale(args.notesDir, platform);
		const texts = notesProblems(notes, args.version, { before: args.testflightOnly ? {} : await notesOnSale(app.id, platform), noPriceWords: args.cfg.noPriceWords });
		if (args.testflightOnly) { texts.forEach((t) => log(`before the plain tag: ${t}`)); continue; }
		bad.push(...texts.map((t) => `${platform}: ${t}`));
		const versions = (await api('GET', `/v1/apps/${app.id}/appStoreVersions?filter[platform]=${platform}&limit=50&fields[appStoreVersions]=versionString,appStoreState`)).data || [];
		const newer = versions.find((v) => compareVersions(full3(v.attributes.versionString), args.version) > 0);
		if (newer) bad.push(`${platform}: the App Store already has ${newer.attributes.versionString}, which is newer`);
		if (versions.some((v) => v.attributes.versionString === args.version && ['READY_FOR_SALE', 'READY_FOR_DISTRIBUTION'].includes(v.attributes.appStoreState))) bad.push(`${platform}: ${args.version} is on sale already`);
		const stuck = (await api('GET', `/v1/reviewSubmissions?filter[app]=${app.id}&filter[platform]=${platform}&filter[state]=UNRESOLVED_ISSUES&fields[reviewSubmissions]=state&limit=10`)).data || [];
		if (stuck.length) bad.push(`${platform}: App Review rejected the last submission. Answer it first: a new submission closes the reply form.`);
		checkPackPlan(platform, await assetPackPlan(app.id, platform));
	}
	if (bad.length) die(`Not released: ${bad.join('; ')}`);
	console.log(`✓ ${app.attributes.name} ${args.version} can go to ${args.testflightOnly ? 'TestFlight' : 'App Review'}`);
}

/** One above every build number any platform of this app ever used, so all platforms can share it. */
async function number(app) {
	const builds = await paged(`/v1/builds?filter[app]=${app.id}&limit=200&sort=-uploadedDate&fields[builds]=version`, 3);
	console.log(nextBuild(builds.map((b) => String(b.attributes.version).split('.')[0]).filter((n) => /^\d+$/.test(n))));
}

async function ship(app, args) {
	const { builds, source } = args.buildNumber !== undefined
		? { builds: await arrived(app.id, args), source: `the upload of build ${args.buildNumber}` }
		: await cloudBuilds(app.id, args);
	if (!builds.length) die(`${source}: App Store Connect has no builds for it`);
	const wrong = builds.find((b) => b.marketing && full3(b.marketing) !== args.version);
	if (wrong) die(`${source} says it is ${wrong.marketing}, not ${args.version}: the project's version and the tag disagree`);
	const byPlatform = {};
	for (const p of args.platforms) {
		const b = builds.filter((x) => x.platform === p).sort((x, y) => Number(y.number) - Number(x.number))[0];
		if (!b) die(`${source} has no ${p} build (it has ${builds.map((x) => `${x.platform} ${x.number}`).join(', ') || 'none'})`);
		byPlatform[p] = b;
	}
	for (const p of args.platforms) { byPlatform[p] = await waitValid(byPlatform[p], args.waitProcess); log(`${p}: build ${byPlatform[p].number} is processed`); }
	const list = args.platforms.map((p) => `${p} build ${byPlatform[p].number}`).join(', ');
	if (args.testflightOnly) { console.log(`✓ ${app.attributes.name} ${args.version} is on TestFlight: ${list}`); summary(`### TestFlight\n${app.attributes.name} ${args.version}: ${list}. Nothing went to App Review.`); return; }

	const results = [];
	for (const platform of args.platforms) {
		const build = byPlatform[platform], notes = await notesByLocale(args.notesDir, platform), before = await notesOnSale(app.id, platform);
		const bad = notesProblems(notes, args.version, { before, noPriceWords: args.cfg.noPriceWords });
		if (bad.length) die(`${platform}: ${bad.join('; ')}`);
		// Plan the asset packs BEFORE anything changes: a supersede cancels a queued submission,
		// and if the packs would then overflow the 10-per-submission cap that cancel must not happen.
		let packPlan = await assetPackPlan(app.id, platform);
		for (const p of packPlan.settled) log(`${platform}: asset pack ${p.label} already ${p.release}`);
		checkPackPlan(platform, packPlan);
		let superseded = false;
		const { version, state, done } = await ensureVersion(app.id, platform, args.version, {
			dryRun: args.dryRun, resubmit: args.resubmit, manualRelease: args.cfg.manualRelease,
			beforeCancel: async () => { checkPackPlan(platform, packPlan, { superseding: true }); superseded = true; },
		});
		if (done) { log(`${platform} ${args.version} is already ${state} — nothing to do`); results.push(`${platform} ${args.version}: already ${state}`); continue; }
		if (superseded && !args.dryRun) {
			// The canceled submission's packs fall back to an attachable state after a moment.
			for (let i = 0; i < 12; i++) {
				packPlan = await assetPackPlan(app.id, platform);
				if (!packPlan.settled.some((p) => PACK_QUEUED.has(p.release))) break;
				log(`${platform}: waiting for the canceled submission's asset packs to come back (${i + 1}/12)…`);
				await sleep(10_000);
			}
			if (packPlan.settled.some((p) => PACK_QUEUED.has(p.release))) die(`${platform}: after the supersede, asset packs are still queued (${packPlan.settled.filter((p) => PACK_QUEUED.has(p.release)).map((p) => p.label).join(', ')}) — check App Store Connect and re-run`);
			checkPackPlan(platform, packPlan);
		}
		const packNote = packPlan.attach.length ? ` + ${packPlan.attach.length} asset pack${packPlan.attach.length === 1 ? '' : 's'} (${packPlan.attach.map((p) => p.label).join(', ')})` : '';
		if (packPlan.attach.length) log(`${platform}: asset packs going with this version: ${packPlan.attach.map((p) => p.label).join(', ')}`);
		log(`${platform}: editable version ${args.version} (${state})`);
		if (!args.dryRun) {
			if (args.cfg.manualRelease) await api('PATCH', `/v1/appStoreVersions/${version.id}`, { data: { type: 'appStoreVersions', id: version.id, attributes: { releaseType: 'MANUAL' } } });
			await setNotes(version.id, args.version, notes, before);
			await setReviewNotes(version.id, platform, notes);
			const attached = await api('GET', `/v1/appStoreVersions/${version.id}/build?fields[builds]=version`).catch(() => null);
			if (attached?.data?.id !== build.id) {
				await api('PATCH', `/v1/appStoreVersions/${version.id}/relationships/build`, { data: { type: 'builds', id: build.id } });
				log(`${platform}: attached build ${build.number}`);
			} else log(`${platform}: build ${build.number} already attached`);
			if (build.usesNonExemptEncryption == null) {
				// ITSAppUsesNonExemptEncryption=NO is in the Info.plist, so ASC normally never asks;
				// if a build arrives unanswered anyway, answer the same thing rather than stall.
				await api('PATCH', `/v1/builds/${build.id}`, { data: { type: 'builds', id: build.id, attributes: { usesNonExemptEncryption: false } } });
				log(`${platform}: answered export compliance on build ${build.number} (exempt)`);
			}
			if (!args.submit) { results.push(`${platform} ${args.version}: build ${build.number} attached, not submitted (--no-submit)`); continue; }
			const st = await submit(app.id, platform, version.id, packPlan.attach);
			results.push(`${platform} ${args.version}: build ${build.number}${packNote} → ${st}`);
			console.log(`✓ ${platform} ${args.version} (build ${build.number}) ${st}`);
		} else {
			results.push(`${platform} ${args.version}: would attach build ${build.number}${packNote} and submit`);
		}
	}
	summary(`### App Store: ${app.attributes.name} ${args.version}\n- ${source}, commit \`${args.commit.slice(0, 10)}\`\n${results.map((r) => `- ${r}`).join('\n')}`);
}

/** An upload shows up in App Store Connect some minutes later. */
async function arrived(appId, args) {
	for (let i = 0; ; i++) {
		const builds = await uploadedBuilds(appId, args.version, args.buildNumber);
		if (args.platforms.every((p) => builds.some((b) => b.platform === p)) || i >= args.waitProcess) return builds;
		log(`build ${args.buildNumber} is not listed yet for every platform`);
		await sleep(60_000);
	}
}

export async function main(argv) {
	const args = parseArgs(argv);
	READ_ONLY = args.dryRun || args.cmd !== 'ship';
	NOT_IN_APP = args.cfg.notInApp ?? [];
	REPO = args.dir;
	CREDS = creds(); TOKEN = null;
	const app = (await api('GET', `/v1/apps?filter[bundleId]=${encodeURIComponent(args.cfg.bundleId)}&limit=200&fields[apps]=name,bundleId`)).data?.find((a) => a.attributes.bundleId === args.cfg.bundleId);
	if (!app) die(`App Store Connect has no app ${args.cfg.bundleId}`);
	await ({ check, number, ship })[args.cmd](app, args);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
	main(process.argv.slice(2)).catch((e) => { const m = redact(e.message); console.error(`${process.env.GITHUB_ACTIONS ? '::error title=App Store::' : '✗ '}${m}`); summary(`❌ ${m}`); process.exit(1); });
}
