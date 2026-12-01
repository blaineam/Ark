#!/usr/bin/env node
/**
 * asc-screenshots.mjs — replace an app's screenshots for one display type in
 * App Store Connect, using the raw ASC API + the existing .p8 key (no fastlane).
 *
 * Flow: resolve app by bundle ID → find the editable appStoreVersion + its
 * localization(s) → for the given display type, get/create the appScreenshotSet,
 * delete existing screenshots, then for each image:
 *   reserve (POST appScreenshots) → PUT binary upload operations →
 *   commit (PATCH uploaded=true + md5 sourceFileChecksum)
 * → finally set the set's display order to match the image order.
 *
 * Usage:
 *   asc-screenshots.mjs --bundle-id com.x.App --display-type APP_IPHONE_67 \
 *     --images <dir|file...> [--locale en-US] [--platform IOS] [--dry-run] \
 *     [--allow-in-review] [--detect-only]
 *
 * The display type is DERIVED from each image's pixel size (PNG IHDR / JPEG
 * SOF, see lib/display-types.mjs) before anything touches ASC: the given
 * --display-type is kept when the size matches it, replaced (and logged as
 * `label X → detected Y (WxH)`) when the size belongs to a different slot,
 * and the run fails when no slot accepts the size. ASC only validates sizes
 * AFTER the upload (IMAGE_INCORRECT_DIMENSIONS, then the version wedges in
 * STATE_ERROR.SCREENSHOT_UPLOADS_IN_PROGRESS) — this moves that check first.
 * --detect-only prints the resolution and exits without auth or network.
 *
 * Versions WAITING_FOR_REVIEW are skipped by default so a submitted build's
 * screenshots aren't silently replaced mid-review; pass --allow-in-review to
 * deliberately upload to one. --download is read-only and reads from any
 * version regardless.
 *
 * Auth (matches _shared/local-ci-archive.sh conventions):
 *   env ASC_API_KEY_ID, ASC_API_ISSUER_ID; key at
 *   ~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8 (override with --p8).
 *
 * --dry-run does everything except the binary PUTs and the commit/order PATCHes.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createPrivateKey, sign, createHash } from 'node:crypto';
import { extname, join, basename } from 'node:path';
import { homedir } from 'node:os';
import { detectDisplayType, platformFor, DisplayTypeError, fmt } from './lib/display-types.mjs';

const API = 'https://api.appstoreconnect.apple.com';

function die(msg) { console.error(`✗ ${msg}`); process.exit(1); }
function b64url(buf) {
	return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function parseArgs(argv) {
	const a = { images: [], dryRun: false, locale: null, platform: 'IOS' };
	for (let i = 2; i < argv.length; i++) {
		const t = argv[i];
		switch (t) {
			case '--bundle-id': a.bundleId = argv[++i]; break;
			case '--display-type': a.displayType = argv[++i]; break;
			case '--locale': a.locale = argv[++i]; break;
			case '--platform': a.platform = argv[++i]; break;
			case '--create-version': a.createVersion = argv[++i]; break;
			case '--download': a.download = argv[++i]; break;
			case '--p8': a.p8 = argv[++i]; break;
			case '--key-id': a.keyId = argv[++i]; break;
			case '--issuer': a.issuer = argv[++i]; break;
			case '--dry-run': a.dryRun = true; break;
			case '--allow-in-review': a.allowInReview = true; break;
			case '--detect-only': a.detectOnly = true; break;
			case '--images':
				while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) a.images.push(argv[++i]);
				break;
			default: if (!t.startsWith('--')) a.images.push(t);
		}
	}
	return a;
}

function makeToken({ keyId, issuer, p8Pem }) {
	const header = { alg: 'ES256', kid: keyId, typ: 'JWT' };
	const now = Math.floor(Date.now() / 1000);
	const payload = { iss: issuer, iat: now, exp: now + 19 * 60, aud: 'appstoreconnect-v1' };
	const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
	const key = createPrivateKey(p8Pem);
	const sig = sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' });
	return `${signingInput}.${b64url(sig)}`;
}

async function api(token, method, path, body, raw) {
	const url = path.startsWith('http') ? path : `${API}${path}`;
	const headers = { authorization: `Bearer ${token}` };
	if (body && !raw) headers['content-type'] = 'application/json';
	const res = await fetch(url, { method, headers, body: raw ? body : body ? JSON.stringify(body) : undefined });
	if (res.status === 204) return null;
	const text = await res.text();
	let json = null;
	try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
	if (!res.ok) {
		const detail = json?.errors?.map((e) => `${e.title}: ${e.detail}`).join('; ') || text;
		throw new Error(`${method} ${path} → ${res.status}: ${detail}`);
	}
	return json;
}

const EDITABLE = new Set([
	'PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED',
	'METADATA_REJECTED', 'INVALID_BINARY'
]);
// Technically still editable via the API, but uploading would swap screenshots
// out from under App Review — only targeted with --allow-in-review.
const IN_REVIEW = new Set(['WAITING_FOR_REVIEW']);

async function main() {
	const args = parseArgs(process.argv);
	if (!args.bundleId && !args.detectOnly) die('--bundle-id is required');
	if (!args.displayType && !args.download && !args.detectOnly) die('--display-type is required (e.g. APP_IPHONE_67, APP_IPAD_PRO_3GEN_129)');

	// Resolve images (skipped in download mode).
	let imgPaths = [];
	for (const s of (args.download ? [] : args.images)) {
		const st = existsSync(s) ? await stat(s) : null;
		if (st?.isDirectory()) {
			const e = (await readdir(s)).filter((f) => /\.(png|jpe?g)$/i.test(f)).sort();
			imgPaths.push(...e.map((f) => join(s, f)));
		} else if (st?.isFile()) imgPaths.push(s);
		else die(`Image not found: ${s}`);
	}
	if (!args.download && imgPaths.length === 0) die('No images provided (--images <dir|file...>)');
	if (imgPaths.length > 10) die(`App Store allows max 10 screenshots; got ${imgPaths.length}`);

	// Size gate — before auth, before any request. The conf label is a default;
	// the framed pixels decide the slot (lib/display-types.mjs has the why).
	if (!args.download) {
		const label = args.displayType || null;
		let det;
		try { det = await detectDisplayType(label, imgPaths); }
		catch (e) { if (e instanceof DisplayTypeError) die(`${e.message}\n  (nothing was uploaded)`); throw e; }
		const sizes = det.sizes.join(', ');
		if (det.action === 'keep') {
			console.log(`• display type ${det.type} confirmed by ${sizes} (${imgPaths.length} image${imgPaths.length === 1 ? '' : 's'})`);
		} else if (det.action === 'override') {
			console.log(`⚠ label ${label} → detected ${det.type} (${sizes}) — uploading to ${det.type}`);
		} else {
			console.log(`• display type ${det.type} detected from ${sizes} (no label given)`);
		}
		args.displayType = det.type;
		const plat = platformFor(det.type);
		if (args.platform !== plat) {
			console.log(`⚠ platform ${args.platform} → ${plat} (screenshot sets for ${det.type} live on the ${plat} version)`);
			args.platform = plat;
		}
		if (args.detectOnly) {
			for (const f of det.files) console.log(`  ${basename(f.file)}  ${fmt(f.width, f.height)}  ${f.type}${f.action === 'override' ? `  (label ${label} → ${f.type})` : ''}`);
			console.log(`✓ detect-only: ${det.type} / ${args.platform} — nothing uploaded`);
			return;
		}
	}

	const keyId = args.keyId || process.env.ASC_API_KEY_ID;
	const issuer = args.issuer || process.env.ASC_API_ISSUER_ID;
	if (!keyId || !issuer) die('Set ASC_API_KEY_ID and ASC_API_ISSUER_ID (env) or pass --key-id/--issuer');
	const p8Path = args.p8 || join(homedir(), '.appstoreconnect/private_keys', `AuthKey_${keyId}.p8`);
	if (!existsSync(p8Path)) die(`Missing key file: ${p8Path}`);
	const token = makeToken({ keyId, issuer, p8Pem: await readFile(p8Path, 'utf8') });

	console.log(`• Resolving app ${args.bundleId}`);
	const app = (await api(token, 'GET', `/v1/apps?filter[bundleId]=${encodeURIComponent(args.bundleId)}&limit=1`)).data?.[0];
	if (!app) die(`No app found for bundle ID ${args.bundleId}`);

	// Download mode (read-only): pull the current ASC screenshots as scene
	// references. Saves to <dir>/<locale>/<displayType>/<n>.png.
	if (args.download) {
		const { mkdir, writeFile } = await import('node:fs/promises');
		const vlist = (await api(token, 'GET',
			`/v1/apps/${app.id}/appStoreVersions?filter[platform]=${args.platform}&limit=20`)).data || [];
		// Read-only, so any version is fair game; prefer editable, then in-review.
		const ver = vlist.find((v) => EDITABLE.has(v.attributes.appStoreState))
			|| vlist.find((v) => IN_REVIEW.has(v.attributes.appStoreState))
			|| vlist[0];
		if (!ver) die('No app store version found to download from');
		console.log(`• Downloading screenshots from version ${ver.attributes.versionString} (${ver.attributes.appStoreState})`);
		const dlocs = (await api(token, 'GET', `/v1/appStoreVersions/${ver.id}/appStoreVersionLocalizations?limit=50`)).data || [];
		let total = 0;
		for (const loc of dlocs) {
			if (args.locale && loc.attributes.locale !== args.locale) continue;
			const sets = (await api(token, 'GET', `/v1/appStoreVersionLocalizations/${loc.id}/appScreenshotSets?limit=50`)).data || [];
			for (const set of sets) {
				const shots = (await api(token, 'GET', `/v1/appScreenshotSets/${set.id}/appScreenshots?limit=50`)).data || [];
				const dir = join(args.download, loc.attributes.locale, set.attributes.screenshotDisplayType);
				await mkdir(dir, { recursive: true });
				for (let i = 0; i < shots.length; i++) {
					const a = shots[i].attributes.imageAsset;
					if (!a?.templateUrl) continue;
					const url = a.templateUrl.replace('{w}', a.width).replace('{h}', a.height).replace('{f}', 'png');
					const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
					await writeFile(join(dir, `${String(i + 1).padStart(2, '0')}.png`), buf);
					total++;
				}
				console.log(`  ${loc.attributes.locale}/${set.attributes.screenshotDisplayType}: ${shots.length}`);
			}
		}
		console.log(`✓ Downloaded ${total} reference screenshot(s) → ${args.download}`);
		return;
	}

	const versions = (await api(token, 'GET',
		`/v1/apps/${app.id}/appStoreVersions?filter[platform]=${args.platform}&limit=20`)).data || [];
	let version = versions.find((v) => EDITABLE.has(v.attributes.appStoreState));
	const inReview = versions.find((v) => IN_REVIEW.has(v.attributes.appStoreState));
	if (!version && inReview) {
		if (args.allowInReview) {
			console.log(`⚠ Version ${inReview.attributes.versionString} is ${inReview.attributes.appStoreState}` +
				` — uploading anyway (--allow-in-review)`);
			version = inReview;
		} else {
			console.log(`• Version ${inReview.attributes.versionString} is ${inReview.attributes.appStoreState}` +
				` — skipping upload so the submitted screenshots aren't replaced mid-review.` +
				` Pass --allow-in-review to upload to it anyway.`);
			return;
		}
	}
	if (!version && args.createVersion) {
		if (args.dryRun) {
			console.log(`• [dry-run] would create draft version ${args.createVersion} (${args.platform})`);
		} else {
			console.log(`• Creating draft version ${args.createVersion} (${args.platform})`);
			version = (await api(token, 'POST', '/v1/appStoreVersions', {
				data: {
					type: 'appStoreVersions',
					attributes: { platform: args.platform, versionString: args.createVersion },
					relationships: { app: { data: { type: 'apps', id: app.id } } }
				}
			})).data;
		}
	}
	if (!version) {
		// Safe by default: never upload (or create a version) unless a pending
		// editable version already exists. Skip cleanly so framed images stay
		// ready locally for review; re-run once the app has a pending version.
		console.log(`• No pending (editable) ${args.platform} version` +
			` (states: ${versions.map((v) => v.attributes.appStoreState).join(', ') || 'none'})` +
			` — skipping upload. Framed images are ready locally; re-run when a version is pending` +
			`${args.createVersion ? '' : ' (or pass --create-version <x> to create a draft).'}`);
		return;
	}
	console.log(`• Editable version ${version.attributes.versionString} (${version.attributes.appStoreState ?? 'new'})`);

	let locs = (await api(token, 'GET', `/v1/appStoreVersions/${version.id}/appStoreVersionLocalizations?limit=50`)).data || [];
	if (args.locale) locs = locs.filter((l) => l.attributes.locale === args.locale);
	if (locs.length === 0 && !args.dryRun) {
		// A freshly created version may have no localizations yet.
		const wantLocale = args.locale || 'en-US';
		console.log(`• Creating ${wantLocale} localization`);
		locs = [(await api(token, 'POST', '/v1/appStoreVersionLocalizations', {
			data: {
				type: 'appStoreVersionLocalizations',
				attributes: { locale: wantLocale },
				relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: version.id } } }
			}
		})).data];
	}
	if (locs.length === 0) die(`No matching localizations${args.locale ? ` for ${args.locale}` : ''}`);

	for (const loc of locs) {
		const locale = loc.attributes.locale;
		console.log(`\n=== ${locale} / ${args.displayType} ===`);

		// Find or create the screenshot set for this display type.
		const sets = (await api(token, 'GET', `/v1/appStoreVersionLocalizations/${loc.id}/appScreenshotSets?limit=50`)).data || [];
		let set = sets.find((s) => s.attributes.screenshotDisplayType === args.displayType);
		if (!set) {
			if (args.dryRun) { console.log(`  [dry-run] would create appScreenshotSet ${args.displayType}`); }
			else {
				set = (await api(token, 'POST', '/v1/appScreenshotSets', {
					data: {
						type: 'appScreenshotSets',
						attributes: { screenshotDisplayType: args.displayType },
						relationships: { appStoreVersionLocalization: { data: { type: 'appStoreVersionLocalizations', id: loc.id } } }
					}
				})).data;
				console.log(`  created set ${set.id}`);
			}
		}

		// Delete existing screenshots.
		if (set) {
			const existing = (await api(token, 'GET', `/v1/appScreenshotSets/${set.id}/appScreenshots?limit=50`)).data || [];
			for (const sc of existing) {
				if (args.dryRun) console.log(`  [dry-run] would delete screenshot ${sc.id}`);
				else { await api(token, 'DELETE', `/v1/appScreenshots/${sc.id}`); console.log(`  deleted ${sc.id}`); }
			}
		}

		// Upload each image.
		const uploadedIds = [];
		for (const imgPath of imgPaths) {
			const buf = await readFile(imgPath);
			const fileName = basename(imgPath);
			if (args.dryRun || !set) {
				const md5 = createHash('md5').update(buf).digest('hex');
				console.log(`  [dry-run] reserve+upload+commit ${fileName} (${buf.length}B, md5 ${md5.slice(0, 8)}…)`);
				continue;
			}
			// 1. Reserve.
			const reservation = (await api(token, 'POST', '/v1/appScreenshots', {
				data: {
					type: 'appScreenshots',
					attributes: { fileName, fileSize: buf.length },
					relationships: { appScreenshotSet: { data: { type: 'appScreenshotSets', id: set.id } } }
				}
			})).data;
			// 2. Upload binary parts.
			for (const op of reservation.attributes.uploadOperations) {
				const headers = {};
				for (const h of op.requestHeaders) headers[h.name] = h.value;
				const slice = buf.subarray(op.offset, op.offset + op.length);
				const res = await fetch(op.url, { method: op.method, headers, body: slice });
				if (!res.ok) throw new Error(`upload PUT ${fileName} → ${res.status}`);
			}
			// 3. Commit.
			await api(token, 'PATCH', `/v1/appScreenshots/${reservation.id}`, {
				data: {
					type: 'appScreenshots',
					id: reservation.id,
					attributes: { uploaded: true, sourceFileChecksum: createHash('md5').update(buf).digest('hex') }
				}
			});
			uploadedIds.push(reservation.id);
			console.log(`  uploaded ${fileName}`);
		}

		// Set display order.
		if (set && uploadedIds.length && !args.dryRun) {
			await api(token, 'PATCH', `/v1/appScreenshotSets/${set.id}/relationships/appScreenshots`, {
				data: uploadedIds.map((id) => ({ type: 'appScreenshots', id }))
			});
			console.log(`  ordered ${uploadedIds.length} screenshot(s)`);
		}
	}
	console.log(`\n✓ ${args.dryRun ? 'Dry run complete (no changes made)' : 'Screenshots replaced'} for ${args.displayType}`);
}

main().catch((e) => die(e.stack || String(e)));
