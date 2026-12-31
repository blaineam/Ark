// The one look: every post of a release on one page, in the order it goes out, with its words for each network.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const NAMES = { x: 'X', bluesky: 'Bluesky', threads: 'Threads', instagram: 'Instagram', facebook: 'Facebook', linkedin: 'LinkedIn', youtube: 'YouTube', tiktok: 'TikTok', pinterest: 'Pinterest' };
const PLACES = { mac: 'Mac', windows: 'Windows', linux: 'Linux', android: 'Android', tv: 'Apple TV', watch: 'Apple Watch', vision: 'Vision Pro', page: 'the web page' };

export const list = (names) => new Intl.ListFormat('en').format(names);
export const whenOf = (post) => {
  const places = post.platforms.flatMap((p) => p === 'ios' ? ['iPhone', 'iPad'] : [PLACES[p] ?? p]);
  return `${post.afterDays === 0 ? 'The day' : `${post.afterDays} day${post.afterDays === 1 ? '' : 's'} after`} ${list(places)} ${places.length === 1 ? 'has' : 'have'} it`;
};

export function reviewPage(c, look = {}) {
  const accent = /^#[0-9a-f]{3,8}$/i.test(look.accent ?? '') ? look.accent : '#9ab4ff';
  const ink = /^#[0-9a-f]{3,8}$/i.test(look.ink ?? '') ? look.ink : '#0b1020';
  const back = /^[\w\s#%(),.-]+$/.test(look.background ?? '') ? look.background : ink;
  const posts = c.posts.map((p) => {
    const m = c.made?.[p.clip] ?? {};
    const groups = new Map();
    for (const n of p.networks) { const t = p.texts?.[n] ?? p.text; groups.set(t, [...(groups.get(t) ?? []), NAMES[n] ?? n]); }
    const clip = (shape, where) => m[shape] && `<figure><video controls playsinline preload="none" poster="${esc(m[shape].stills[0])}" src="${esc(m[shape].file)}"></video><figcaption>${where}</figcaption></figure>`;
    const goes = (names) => list(names.filter((n) => p.networks.includes(n)).map((n) => NAMES[n]));
    const tall = ['instagram', 'youtube', 'tiktok'], wide = ['x', 'threads', 'facebook', 'linkedin'];
    return `<section><h2>${esc(p.name ?? p.id)}</h2><p class="when">${esc(whenOf(p))}</p>
<div class="clips">${[clip('feed', esc(goes(wide))), clip('tall', esc(goes(tall)))].filter(Boolean).join('')}</div>
${p.networks.includes('bluesky') && m.feed ? `<div class="stills">${m.feed.stills.slice(0, 4).map((f) => `<img src="${esc(f)}" alt="">`).join('')}</div><p class="cap">Bluesky takes these pictures instead of the video</p>` : ''}
<div class="words">${[...groups].map(([t, ns]) => `<div><h3>${esc(list(ns))}</h3><p>${esc(t)}</p></div>`).join('')}</div>${p.networks.includes('youtube') && p.youtubeTitle ? `<p class="cap">YouTube title: ${esc(p.youtubeTitle)}${c.madeForKids == null ? '' : c.madeForKids ? '. Made for kids.' : '. Not made for kids.'}</p>` : ''}</section>`;
  }).join('\n');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(c.app)} ${esc(c.version)} campaign</title>
<meta name="claude:search" content="Every post of one release of ${esc(c.app)} on one page: the videos to play, the words for each network and when each goes out. A social media campaign to look over before it is approved.">
<meta name="viewport" content="width=device-width,initial-scale=1"><style>
:root{color-scheme:dark}*{box-sizing:border-box;min-width:0}
body{margin:0;background:${ink};color:#f5f7ff;font:16px/1.55 Inter,system-ui,sans-serif;overflow-x:clip}
header{background:${back};padding:56px max(20px,calc(50vw - 560px)) 48px}h1{font-size:clamp(34px,6vw,52px);line-height:1.05;margin:0 0 12px;letter-spacing:-.02em}header p{margin:0;max-width:56ch}
section{padding:44px max(20px,calc(50vw - 560px));border-top:1px solid #ffffff24}h2{font-size:28px;line-height:1.15;margin:0;text-wrap:balance}.when{margin:6px 0 22px;color:${accent}}
.clips{display:flex;gap:20px;align-items:flex-end;flex-wrap:wrap}figure{margin:0}video{display:block;height:min(480px,118vw);max-width:100%;border-radius:16px;background:#000}figcaption,.cap{font-size:14px;margin:8px 0 0;opacity:.8}
.stills{display:flex;gap:10px;margin-top:22px}.stills img{width:calc(25% - 8px);max-width:150px;border-radius:10px}
.words{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:26px 34px;margin-top:28px}h3{font-size:16px;margin:0 0 6px;color:${accent}}.words p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
</style></head><body>
<header><h1>${esc(c.app)} ${esc(c.version)}</h1><p>${c.posts.length === 1 ? 'One post' : `${c.posts.length} posts`}. Nothing goes out before a yes, and each waits until its platforms really have this version.</p></header>
${posts}
</body></html>
`;
}
