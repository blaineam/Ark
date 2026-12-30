// The one look: every post of a release on one page, in the order it goes out, with its words for each network.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const NAMES = { x: 'X', bluesky: 'Bluesky', threads: 'Threads', instagram: 'Instagram', facebook: 'Facebook', linkedin: 'LinkedIn', youtube: 'YouTube', tiktok: 'TikTok', pinterest: 'Pinterest' };
const PLACES = { ios: 'iPhone and iPad', mac: 'Mac', windows: 'Windows', linux: 'Linux', android: 'Android', tv: 'Apple TV', watch: 'Apple Watch', vision: 'Vision Pro' };

export const list = (names) => new Intl.ListFormat('en').format(names);
export const whenOf = (post) => `${post.afterDays === 0 ? 'The day' : `${post.afterDays} day${post.afterDays === 1 ? '' : 's'} after`} ${list(post.platforms.map((p) => PLACES[p] ?? p))} ${post.platforms.length === 1 ? 'has' : 'have'} it`;

export function reviewPage(c) {
  const posts = c.posts.map((p) => {
    const m = c.made?.[p.clip] ?? {};
    const groups = new Map();
    for (const n of p.networks) { const t = p.texts?.[n] ?? p.text; groups.set(t, [...(groups.get(t) ?? []), NAMES[n] ?? n]); }
    return `<section><header><h2>${esc(p.name ?? p.id)}</h2><p>${esc(whenOf(p))}</p></header><div class="m">${['tall', 'feed'].filter((s) => m[s]).map((s) => `<video controls playsinline preload="metadata" poster="${esc(m[s].stills[0])}" src="${esc(m[s].file)}"></video>`).join('')}</div>
${[...groups].map(([t, ns]) => `<h3>${esc(list(ns))}</h3><pre>${esc(t)}</pre>`).join('')}</section>`;
  }).join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(c.app)} ${esc(c.version)} campaign</title><style>
:root{color-scheme:light dark}body{font:17px/1.5 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:28px 18px}section{padding:26px 0;border-top:1px solid #8884}h1{font-size:30px}h2{font-size:22px;margin:0}h3{font-size:15px;margin:20px 0 6px}header p{margin:2px 0 14px;opacity:.7}
.m{display:flex;gap:14px;align-items:flex-start}.m video{width:calc(50% - 7px);border-radius:14px;background:#000}pre{font:inherit;white-space:pre-wrap;margin:0;padding:14px 16px;border-radius:12px;background:#8881}</style>
<h1>${esc(c.app)} ${esc(c.version)}</h1><p>${c.posts.length} posts. Nothing goes out before a yes, and each waits until its platforms really have this version.</p>${posts}</html>`;
}
