#!/usr/bin/env node
// Store text keeps two promises, checked before every release:
//   Apple's text and purchases never name another platform or store (App Review 2.3.10);
//   an edition that is free on Google Play never mentions a paid version, limits or paid features there.
//
//   store-text.mjs [--dir repo]        reads "storeText" in .release.json
//
//   "storeText": {
//     "apple": ["appstore-metadata*.md", "purchases/*.json"],
//     "play": ["play-metadata*.md", "android/fastlane/metadata/**/*.txt"],
//     "playIsFree": true
//   }
import { readFileSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from './config.mjs';

const OTHERS = /\b(android|google play|play ?store|galaxy store|wear ?os|chrome ?os|chromebooks?|linux|microsoft store|f-droid)\b|\bWindows\b(?! (?:of|to|into|in|on the)\b)/i;
const WINDOWS = /\bWindows\b/;            // the product, never "windows" in a sentence
const PAID = /\b(pro (?:version|plan|features?)|premium|paid (?:version|features?|plan|tier)|subscri(?:be|ption|ptions)|unlock(?:s|ed)? (?:with|by) (?:a )?(?:purchase|paying)|upgrade to|in-app purchases?|free (?:version|plan|tier|trial)|lifetime (?:purchase|plan|license))\b/i;
// The parts of appstore-metadata.md that Apple's customers read. Review notes and settings are private.
const CUSTOMER = /^(whats_new|promotional_text|description|subtitle|keywords|name|iap|purchase|subscription)/;
const NOT_APPLE = /_(windows|android|play|linux|microsoft)$/;

/** The name of another platform in Apple text, or null. */
export const otherPlatform = (text) => [...String(text ?? '').matchAll(new RegExp(OTHERS.source, 'gi'))].find((x) => !/^windows$/i.test(x[0]) || WINDOWS.test(x[0]))?.[0] ?? null;

export function parts(name, text) {
  if (!/\.md$/.test(name)) return [{ part: '', text }];
  const out = []; let cur = null;
  for (const line of text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, '')).split('\n')) {
    const h = /^##\s+([\w.-]+)\s*$/.exec(line);
    if (h) out.push(cur = { part: h[1].toLowerCase(), text: '' });
    else if (cur) cur.text += line + '\n';
  }
  return out;
}

export function problems({ apple = {}, play = {}, playIsFree = false }) {
  const bad = [], snippet = (t, i) => t.slice(Math.max(0, i - 25), i + 35).replace(/\s+/g, ' ').trim();
  for (const [f, text] of Object.entries(apple)) for (const p of parts(f, text)) {
    if (p.part && (!CUSTOMER.test(p.part) || NOT_APPLE.test(p.part))) continue;
    const m = [...p.text.matchAll(new RegExp(OTHERS.source, 'gi'))].find((x) => !/^windows$/i.test(x[0]) || WINDOWS.test(x[0]));
    if (m) bad.push(`${f}${p.part && ` (${p.part})`} names another platform: "${snippet(p.text, m.index)}"`);
  }
  if (playIsFree) for (const [f, text] of Object.entries(play)) for (const p of parts(f, text)) {
    const m = PAID.exec(p.text);
    if (m) bad.push(`${f}${p.part && ` (${p.part})`} mentions something paid on Google Play: "${snippet(p.text, m.index)}"`);
  }
  return bad;
}

export function check(dir) {
  const cfg = readConfig(dir).storeText;
  if (!cfg) return { files: 0, bad: [] };
  const all = spawnSync('git', ['-C', dir, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout.split('\0');
  const like = (p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/|\*/g, (m) => (m === '*' ? '[^/]*' : '(?:.*/)?'))}$`);
  const read = (pats = []) => Object.fromEntries(pats.flatMap((p) => {
    const hits = all.filter((f) => like(p).test(f));
    if (!hits.length) throw new Error(`storeText: no file matches ${p}`);
    return hits.sort().map((f) => [f, readFileSync(join(dir, f), 'utf8')]);
  }));
  const apple = read(cfg.apple), play = read(cfg.play);
  return { files: Object.keys(apple).length + Object.keys(play).length, bad: problems({ apple, play, playIsFree: cfg.playIsFree }) };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const i = process.argv.indexOf('--dir');
  const { files, bad } = check(i > 0 ? process.argv[i + 1] : '.');
  for (const b of bad) console.error(`${process.env.GITHUB_ACTIONS ? '::error title=Store text::' : ''}${b}`);
  if (bad.length) process.exit(1);
  console.log(files ? `Store text is fine in ${files} files.` : 'No store text set in .release.json.');
}
