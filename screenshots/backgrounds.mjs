#!/usr/bin/env node
/**
 * backgrounds.mjs — deterministic per-app Monkr background.
 *
 * Maps an app's bundle ID to a distinct gradient from a curated subset of
 * Monkr's catalog (the richer/darker ones that read well behind a device
 * frame — pale pastels are excluded so light glyphs/frames don't wash out).
 * Same bundle ID → same gradient every time, so an app's look is stable while
 * each app gets something unique.
 *
 * CLI: `node backgrounds.mjs <seed>` prints the chosen background as JSON.
 * Lib: `import { backgroundForApp } from './backgrounds.mjs'`.
 */

// Curated from Monkr's src/lib/gradients.ts — kept in sync by hand. solidColor
// is the first stop, used as the fallback when gradients are unavailable.
export const CURATED = [
	{ gradientName: 'Nebula',     gradientCss: 'linear-gradient(135deg, #0c0a09, #581c87, #c026d3, #f472b6)', solidColor: '#0c0a09' },
	{ gradientName: 'Deep Space', gradientCss: 'linear-gradient(135deg, #020617, #1e1b4b, #4338ca)',           solidColor: '#020617' },
	{ gradientName: 'Stardust',   gradientCss: 'linear-gradient(135deg, #1e1b4b, #7c3aed, #c084fc)',           solidColor: '#1e1b4b' },
	{ gradientName: 'Galactic',   gradientCss: 'linear-gradient(160deg, #0f0c29, #302b63, #24243e)',           solidColor: '#0f0c29' },
	{ gradientName: 'Sunset',     gradientCss: 'linear-gradient(135deg, #f97316, #ec4899, #a855f7)',           solidColor: '#7a1f4b' },
	{ gradientName: 'Lava',       gradientCss: 'linear-gradient(135deg, #dc2626, #f97316, #facc15)',           solidColor: '#7f1d1d' },
	{ gradientName: 'Ember',      gradientCss: 'linear-gradient(135deg, #7f1d1d, #b91c1c, #f97316)',           solidColor: '#7f1d1d' },
	{ gradientName: 'Ocean',      gradientCss: 'linear-gradient(135deg, #0ea5e9, #2563eb, #7c3aed)',           solidColor: '#0b3a6b' },
	{ gradientName: 'Deep Sea',   gradientCss: 'linear-gradient(135deg, #0f172a, #1e3a5f, #0ea5e9)',           solidColor: '#0f172a' },
	{ gradientName: 'Aurora',     gradientCss: 'linear-gradient(135deg, #10b981, #06b6d4, #8b5cf6)',           solidColor: '#0c5b50' },
	{ gradientName: 'Forest',     gradientCss: 'linear-gradient(135deg, #064e3b, #065f46, #10b981)',           solidColor: '#064e3b' },
	{ gradientName: 'Tropical',   gradientCss: 'linear-gradient(135deg, #f59e0b, #10b981, #06b6d4)',           solidColor: '#0b5a4a' },
	{ gradientName: 'Electric',   gradientCss: 'linear-gradient(135deg, #06b6d4, #8b5cf6, #ec4899)',           solidColor: '#3b2a6b' },
	{ gradientName: 'Cyberpunk',  gradientCss: 'linear-gradient(135deg, #f0abfc, #c084fc, #818cf8, #22d3ee)',  solidColor: '#5b2a7a' },
	{ gradientName: 'Storm',      gradientCss: 'linear-gradient(135deg, #1e293b, #334155, #475569)',           solidColor: '#1e293b' },
	{ gradientName: 'Graphite',   gradientCss: 'linear-gradient(135deg, #18181b, #27272a, #3f3f46)',           solidColor: '#18181b' }
];

/** Stable djb2 hash → non-negative int. */
function hash(str) {
	let h = 5381;
	for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
	return h;
}

/** Returns a Monkr `background` object for the given seed (e.g. bundle ID). */
export function backgroundForApp(seed) {
	const g = CURATED[hash(String(seed)) % CURATED.length];
	return { type: 'gradient', imageUrl: null, ...g };
}

// CLI
if (import.meta.url === `file://${process.argv[1]}`) {
	const seed = process.argv[2];
	if (!seed) { console.error('usage: backgrounds.mjs <seed>'); process.exit(2); }
	console.log(JSON.stringify(backgroundForApp(seed), null, 2));
}
