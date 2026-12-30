// What a release campaign may be made from, and what its words may say. Pure functions: no files, no network.
import { parseChangelog } from '../../rocket/lib/changelog.mjs';

const PLAIN = /^(?:[a-z][a-z-]*-)?v?(\d+)\.(\d+)\.(\d+)$/;

/** Only a plain version starts a campaign: 1.4.0, v1.4.0, windows-v1.4.0. An rc or a beta never does. */
export function releaseOf(tag) {
  const m = PLAIN.exec(String(tag ?? '').trim());
  if (!m) return { ok: false, why: /-(rc|beta|alpha)\b/i.test(tag ?? '') ? 'a test build never starts a campaign' : `"${tag}" is not a plain version` };
  return { ok: true, version: `${m[1]}.${m[2]}.${m[3]}` };
}

const FIXES = /^(fix(es|ed)?|security|internal|technical|tests?|qa|dependenc|under the hood|for whoever builds|chore|ci\b|docs?\b)/i;
const NEWS = /^(new|added|what'?s new|features?|improve|changed|free and paid)/i;

/** The bullets of one version, each marked news or fix, from the headings and the first word. */
export function changesOf(changelog, version) {
  const entries = parseChangelog(changelog).filter((e) => e.version === version && !/technical/i.test(e.heading));
  const out = [];
  let group = '';
  for (const line of entries.flatMap((e) => e.body.split('\n'))) {
    const head = /^#{3,}\s+(.+)$/.exec(line) ?? /^\*\*([^*]+?):?\*\*:?\s*$/.exec(line);
    if (head) { group = head[1].trim(); continue; }
    const item = /^\s{0,3}[-*•]\s+(.+)$/.exec(line);
    if (!item) { if (out.length && /^\s{2,}\S/.test(line)) out.at(-1).text += ` ${line.trim()}`; continue; }
    const text = item[1].replace(/\*\*/g, '').trim();
    const fix = FIXES.test(group) || (FIXES.test(text) && !NEWS.test(group));
    out.push({ group, text, kind: fix ? 'fix' : 'news' });
  }
  return out;
}

/** How much a release deserves. Fixes alone get nothing: people hear about it in the store. */
export function sizeOf(changes) {
  const news = changes.filter((c) => c.kind === 'news').length;
  return news === 0 ? 'none' : news <= 2 ? 'small' : 'full';
}

export const LIMITS = { x: 280, bluesky: 300, threads: 500, instagram: 2200, facebook: 5000, linkedin: 3000, tiktok: 2200, pinterest: 800, youtube: 5000 };
/** X counts every link as 23 characters. The others count what is written. */
export const lengthOn = (network, text) => [...(network === 'x' ? text.replace(/https?:\/\/\S+/g, 'x'.repeat(23)) : text)].length;

const HYPE = ['revolutionary', 'game changer', 'game-changer', 'best ever', 'world-class', 'unleash', 'supercharge', 'elevate your', 'seamless', '#1', 'number one', 'must-have', 'don\'t miss', 'limited time', 'act now', 'last chance', 'hurry'];
const CLAIMS = [/\b\d[\d,.]*\+?\s*(?:k|m)?\s*(?:users|downloads|people use|customers|reviews|ratings|stars)\b/i, /\b(?:rated|voted|loved by|trusted by)\b/i, /["“][^"”]{12,}["”]\s*[-–—]\s*\w+/];
const MONEY = /\b(pro|premium|plus|plan|plans|subscri\w*|purchase\w*|paid|upgrade\w*|unlock\w*|trial|lifetime|price\w*|free|limit\w*)\b|[$€£¥]\s?\d/i;
const PLATFORM_WORDS = { ios: ['iphone', 'ipad'], mac: ['mac'], windows: ['windows'], linux: ['linux'], android: ['android'], tv: ['apple tv'], watch: ['apple watch'], vision: ['vision pro'] };

/** Everything wrong with a post's words. An empty list means it can be shown. */
export function checkWords(post, plan) {
  const wrong = [];
  const texts = { default: post.text ?? '', ...(post.texts ?? {}) };
  if (!texts.default.trim()) wrong.push('no words');
  for (const [network, text] of Object.entries(texts)) {
    const where = network === 'default' ? '' : `${network}: `;
    const low = text.toLowerCase();
    for (const word of HYPE) if (low.includes(word)) wrong.push(`${where}says "${word}"`);
    for (const claim of CLAIMS) { const hit = claim.exec(text); if (hit) wrong.push(`${where}claims "${hit[0]}"`); }
    for (const never of plan.never ?? []) if (new RegExp(never.match ?? never, 'i').test(text)) wrong.push(`${where}says what the plan rules out: ${never.why ?? never.match ?? never}`);
    if (/[—–]/.test(text)) wrong.push(`${where}has a dash`);
    if ((text.match(/!/g) ?? []).length > 1) wrong.push(`${where}has more than one exclamation mark`);
    if (/\{\{|\bTODO\b|\bXX+\b|lorem/i.test(text)) wrong.push(`${where}has a placeholder`);
    for (const link of text.match(/https?:\/\/\S+/g) ?? []) if (!(plan.links ?? []).some((l) => link.startsWith(l))) wrong.push(`${where}links to ${link}, which is not in the plan`);
  }
  for (const network of post.networks ?? []) {
    const text = texts[network] ?? texts.default;
    if (LIMITS[network] && lengthOn(network, text) > LIMITS[network]) wrong.push(`${network}: ${lengthOn(network, text)} characters, over ${LIMITS[network]}`);
  }
  // A post waits for its own platforms, so it may only name those.
  const own = new Set(post.platforms ?? []);
  for (const text of Object.values(texts)) {
    for (const [platform, words] of Object.entries(PLATFORM_WORDS)) {
      if (!own.has(platform) && words.some((w) => new RegExp(`\\b${w}s?\\b`, 'i').test(text))) wrong.push(`names ${platform}, but does not wait for it`);
    }
  }
  if ((post.platforms ?? []).some((p) => plan.platforms?.[p]?.store === 'play')) {
    for (const text of Object.values(texts)) { const hit = MONEY.exec(text); if (hit) wrong.push(`a Google Play post cannot say "${hit[0]}"`); }
  }
  return [...new Set(wrong)];
}

/** Apple's frames are only for software that runs on Apple's systems. */
const APPLE_FRAME = /^(iphone|ipad|mac|imac|apple|studio-display|pro-display)/;
export function checkFrame(frame, platform) {
  if (APPLE_FRAME.test(frame) && ['windows', 'linux', 'android'].includes(platform)) return `${platform} screens cannot go in an Apple frame (${frame})`;
  return '';
}
