#!/usr/bin/env node
// frame.mjs: an app's raw captures → its complete set of framed store pictures, on Linux or macOS, uploading nothing.
//
//   MONKR_DIR=<Monkr checkout> node frame.mjs <app dir> <out dir> [--embedded] [--jobs 3] [--py <python with Pillow>]
//
// Reads the same .local-screenshots.conf as update-screenshots.sh and duo-screenshots.sh and frames the way they do:
//   DEVICES    <SCREENSHOTS_DIR>/<rawKey>/[<locale>/]*.png through that device's .monkr design
//   captions[.<locale>].json beside the designs, { <rawKey>: { <scene>: "line" | ["line", "line"] } }: the words on each picture.
//              A language with captions but no captures of its own gets the base captures. CAPTION_FIT (0.96) limits their width.
//   DUO_*      the cover and inner captures, merged by DUO_PLAN into one set
//   *-web-*    transparent device pictures for the website, from the base captures
// <SCREENSHOTS_DIR>/art/<locale>/{header,search}.png (art.sh) goes along as it is.
// --framed <dir> takes <dir>/<locale>/<device>/*.png (and <dir>/../site), drawn by the app's own tool or on a Mac, in place of framing (sizes are still checked).
// --embedded frames the captures saved inside the designs where an app has no raw ones (base language only).
//
// Out, the folder a release reads (01 is shown first, no transparency, the store's exact size):
//   apple/<locale>/<rawKey>/01.png   apple/header/<locale>.png   apple/search/<locale>.png   site/<device>/01.png   pictures.json (version, source, every file with its slot)
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectDisplayType, platformFor, readImageSize } from '../lib/display-types.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const flag = (n, d) => { const i = process.argv.indexOf(n); return i < 0 ? d : process.argv[i + 1]; };
const [appDir, outDir] = process.argv.slice(2, 4).map((p) => resolve(p));
const embedded = process.argv.includes('--embedded');
const framed = flag('--framed', '');
const jobs = Number(flag('--jobs', 3)), py = flag('--py', 'python3');
const MONKR = resolve(process.env.MONKR_DIR ?? '');
if (!appDir || !outDir) { console.error('usage: frame.mjs <app dir> <out dir>'); process.exit(2); }
if (!framed && !existsSync(join(MONKR, 'bin/monkr.mjs'))) { console.error('MONKR_DIR is not a Monkr checkout'); process.exit(2); }

const LOCALE = /^[a-z]{2}(-[A-Z]{2})?$|^zh-Han[st]$/;
const pngs = (d) => (existsSync(d) ? readdirSync(d).filter((f) => /\.png$/i.test(f)).sort() : []);
const locales = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && LOCALE.test(e.name) && pngs(join(d, e.name)).length).map((e) => e.name).sort() : []);

const locales2 = (d) => readdirSync(d).filter((x) => LOCALE.test(x)).sort();

// The conf is shell: let a shell read it, and hand back only what framing needs.
function readConf() {
	if (!existsSync(join(appDir, '.local-screenshots.conf'))) return { shots: join(appDir, 'screenshots'), base: 'en-US', cover: '', inner: '', plan: [], devices: [] };
	const ask = 'source ./.local-screenshots.conf >/dev/null; p() { printf "%s\\0" "$@"; }; p "${SCREENSHOTS_DIR:-screenshots}" "${LOCALE:-en-US}" "${DUO_COVER_MONKR:-}" "${DUO_INNER_MONKR:-}" "${CAPTION_FIT:-0.96}" "${#DEVICES[@]}" "${DEVICES[@]}" "${DUO_PLAN[@]}"';
	const v = execFileSync('bash', ['-c', ask], { cwd: appDir, encoding: 'utf8' }).split('\0').slice(0, -1);
	const [shots, base, cover, inner, fit, n, ...rest] = v;
	const abs = (p) => (p ? (isAbsolute(p) ? p : join(appDir, p)) : '');
	return {
		shots: abs(shots), fit, base: base || 'en-US', cover: abs(cover), inner: abs(inner), plan: rest.slice(+n).filter(Boolean),
		devices: rest.slice(0, +n).filter(Boolean).map((e) => { const [key, monkr, type] = e.split('|'); return { key, monkr: abs(monkr), type }; }),
	};
}

const work = mkdtempSync(join(tmpdir(), 'store-pictures-'));
const conf = readConf();
const tasks = [], problems = [];   // a task: { monkr, shots: <dir>|null, out, set }

// The words for one device in one language, in the order of its pictures, or null when the design has none.
function captionsFor(d, locale, dir) {
	const file = join(dirname(d.monkr), locale === conf.base ? 'captions.json' : `captions.${locale}.json`);
	if (!existsSync(join(dirname(d.monkr), 'captions.json'))) return null;
	const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}, base = JSON.parse(readFileSync(join(dirname(d.monkr), 'captions.json'), 'utf8'));
	if (!base[d.key]) return null;
	return pngs(dir).map((f) => {
		const scene = basename(f, '.png').replace(/^\d+-/, '');
		// 05-play-with-friends.png finds "friends" too.
		const words = all[d.key]?.[scene] ?? Object.entries(all[d.key] ?? {}).find(([k]) => scene.endsWith(`-${k}`))?.[1];
		if (!words) throw new Error(`no ${locale} caption for ${d.key}/${scene} in ${relative(appDir, file)}`);
		return words;
	});
}
const captionLocales = (d) => readdirSync(dirname(d.monkr)).map((f) => /^captions\.(.+)\.json$/.exec(f)?.[1]).filter((l) => l && LOCALE.test(l));

for (const d of framed ? [] : conf.devices) {
	if (!existsSync(d.monkr)) { problems.push(`${d.key}: no design at ${relative(appDir, d.monkr)}`); continue; }
	const raw = join(conf.shots, d.key);
	if (pngs(raw).length) {
		const own = locales(raw), words = captionsFor(d, conf.base, raw);
		for (const l of new Set([conf.base, ...own, ...(words ? captionLocales(d) : [])])) {
			const shots = l !== conf.base && own.includes(l) ? join(raw, l) : raw;
			tasks.push({ monkr: d.monkr, shots, out: join(work, d.key, l), set: { ...d, locale: l }, captions: words && captionsFor(d, l, shots) });
		}
	} else if (embedded && JSON.parse(readFileSync(d.monkr)).sceneObjects?.[0]?.screenshotUrl) {
		tasks.push({ monkr: d.monkr, shots: null, out: join(work, d.key, conf.base), set: { ...d, locale: conf.base } });
	} else problems.push(`${d.key}: no captures`);
}

const duo = [];
if (!framed && conf.cover && conf.inner) {
	const rawC = join(conf.shots, 'iphone-duo-cover'), rawI = join(conf.shots, 'iphone-duo-inner');
	if (!pngs(rawC).length || !pngs(rawI).length) problems.push('iphone-duo: no captures');
	else for (const l of [conf.base, ...locales(rawC).filter((x) => x !== conf.base && locales(rawI).includes(x))]) {
		const c = l === conf.base ? rawC : join(rawC, l), i = l === conf.base ? rawI : join(rawI, l), w = join(work, 'duo', l);
		// The inner capture is landscape and its bezel art portrait: turn it, the design turns it back.
		execFileSync(py, ['-I', join(HERE, 'pictures.py'), 'rotate', i, join(w, 'inner-raw')], { stdio: 'inherit' });
		tasks.push({ monkr: conf.cover, shots: c, out: join(w, 'cover') }, { monkr: conf.inner, shots: join(w, 'inner-raw'), out: join(w, 'inner') });
		duo.push({ locale: l, dir: w });
	}
}

const designs = !framed && conf.devices.length ? dirname(conf.devices[0].monkr) : '';
for (const f of existsSync(designs) ? readdirSync(designs) : []) {
	const m = /-web-([a-z0-9]+)\.monkr$/.exec(f);
	const dev = m && conf.devices.find((d) => d.key === m[1] || d.key.startsWith(`${m[1]}-`));
	if (!dev) continue;
	const raw = join(conf.shots, dev.key);
	if (pngs(raw).length) tasks.push({ monkr: join(designs, f), shots: raw, out: join(work, 'site', m[1]) , site: m[1] });
}

if (!framed && !tasks.length) { console.error(`nothing to frame:\n  ${problems.join('\n  ')}`); process.exit(1); }

const run = (t) => new Promise((ok, no) => {
	const args = [join(MONKR, 'bin/monkr.mjs'), 'render', t.monkr, '--out', t.out, ...(t.shots ? ['--screenshots', t.shots] : [])];
	if (t.captions) {
		const file = `${t.out}.captions.json`;
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(t.captions));
		args.push('--captions', file, '--fit', conf.fit);
	}
	const p = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
	let err = ''; p.stderr.on('data', (d) => { err += d; });
	p.on('close', (c) => (c === 0 ? (console.log(`framed ${relative(work, t.out)}`), ok()) : no(new Error(`${t.monkr}: ${err.slice(-1500)}`))));
});
const queue = [...tasks];
await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => { while (queue.length) await run(queue.shift()); }));

const files = [];
const nn = (i) => `${String(i + 1).padStart(2, '0')}.png`;
async function place(dir, locale, key, label) {
	for (const [i, f] of pngs(dir).entries()) {
		const src = join(dir, f), r = await detectDisplayType(label, [src]), { width, height } = r.files[0];
		const to = join('apple', locale, key, nn(i));
		mkdirSync(dirname(join(outDir, to)), { recursive: true });
		cpSync(src, join(outDir, to));
		files.push({ file: to, scene: basename(f, '.png'), locale, device: key, slot: r.type, platform: platformFor(r.type), width, height });
	}
}
for (const l of framed ? locales2(framed) : []) for (const e of readdirSync(join(framed, l)).sort()) await place(join(framed, l, e), l, e, conf.devices.find((d) => d.key === e)?.type ?? (e === 'iphone-duo' ? 'APP_IPHONE_DUO' : undefined));
if (framed && existsSync(join(framed, '../site'))) cpSync(join(framed, '../site'), join(outDir, 'site'), { recursive: true });
for (const t of tasks) if (t.set) await place(t.out, t.set.locale, t.set.key, t.set.type);
for (const d of duo) {
	const m = join(d.dir, 'merged'); mkdirSync(m, { recursive: true });
	const plan = Object.fromEntries(conf.plan.map((e) => e.split(':')));
	for (const f of pngs(join(d.dir, 'inner')).concat(pngs(join(d.dir, 'cover')))) {
		const side = plan[f.slice(0, 2)] ?? 'inner', src = join(d.dir, side, f);
		if (existsSync(src)) cpSync(src, join(m, f)); else problems.push(`iphone-duo ${d.locale}: ${f} is planned for ${side} but has no capture`);
	}
	await place(m, d.locale, 'iphone-duo', 'APP_IPHONE_DUO');
}
for (const t of tasks) if (t.site) for (const [i, f] of pngs(t.out).entries()) {
	mkdirSync(join(outDir, 'site', t.site), { recursive: true });
	cpSync(join(t.out, f), join(outDir, 'site', t.site, nn(i)));
}
for (const l of existsSync(join(conf.shots, 'art')) ? readdirSync(join(conf.shots, 'art')).filter((x) => LOCALE.test(x)).sort() : []) for (const kind of ['header', 'search']) {
	const src = join(conf.shots, 'art', l, `${kind}.png`);
	if (!existsSync(src)) { problems.push(`${kind} picture: none for ${l}`); continue; }
	const { width, height } = await readImageSize(src), to = join('apple', kind, `${l}.png`);
	mkdirSync(join(outDir, 'apple', kind), { recursive: true });
	cpSync(src, join(outDir, to));
	files.push({ file: to, scene: kind, locale: l, device: kind, slot: kind, platform: 'IOS', width, height });
}
rmSync(work, { recursive: true, force: true });
writeFileSync(join(outDir, 'pictures.json'), JSON.stringify({ version: process.env.VERSION ?? '', source: process.env.SOURCE ?? '', approved: '', app: basename(appDir), base: conf.base, problems: [...new Set(problems)], files }, null, 1));
// Stores refuse transparency; the frames are opaque, so only the unused channel goes.
execFileSync(py, ['-I', join(HERE, 'pictures.py'), 'opaque', join(outDir, 'apple')], { stdio: 'inherit' });
console.log(`${files.length} store pictures in ${new Set(files.map((f) => f.locale)).size} languages → ${outDir}`);
for (const p of new Set(problems)) console.log(`::warning::${p}`);
