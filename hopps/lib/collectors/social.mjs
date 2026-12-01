// Social — read from your PUBLIC profile pages, the way a logged-out browser sees
// them. No API keys, no accounts.
//   YouTube      channel Shorts/Videos pages → per-video views (subscriber count when shown)
//   Instagram    profile page (headless Chrome) → followers, following, posts
//   X            public profile counts via the FixTweet/FxTwitter public mirror
//                (x.com itself shows nothing without logging in)
//   Product Hunt maker profile (headless Chrome) → every launch: votes, comments,
//                daily/weekly/monthly rank
// Totals land under app "_social"; posts/videos/launches naming an app are attributed to it.
// Page formats change — a broken parser shows as an error in Health, never bad numbers.
import { putFacts, putSnapshot, day } from '../db.mjs';
import { fetchPage, renderPage, count } from '../browser.mjs';
import { getJSON } from '../http.mjs';

export const meta = { name: 'social', label: 'Social (public pages)', everyMinutes: 720 };

export async function needs({ cfg }) {
  const s = cfg.social || {};
  if (!s.youtube && !s.instagram && !s.x && !s.productHunt) return 'no social profiles set (hopps setup social)';
  return null;
}

const matchApp = (apps, text) => {
  const t = String(text || '').toLowerCase();
  return [...apps].sort((a, b) => b.name.length - a.name.length).filter((a) => a.name.length > 2).find((a) => t.includes(a.name.toLowerCase()))?.name || null;
};

function ytInitialData(html) {
  const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
  return m ? JSON.parse(m[1]) : null;
}

async function youtube(handle, apps, rows) {
  const h = handle.startsWith('@') ? handle : `@${handle}`;
  const videos = new Map();
  let subs = null, title = null;
  for (const tab of ['shorts', 'videos']) {
    const data = ytInitialData(await fetchPage(`https://www.youtube.com/${h}/${tab}`));
    if (!data) continue;
    title ||= data.metadata?.channelMetadataRenderer?.title;
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      // Shorts: "Title #Shorts, 45 views - play Short"
      if (typeof o.accessibilityText === 'string') {
        const m = o.accessibilityText.match(/^(.*), ((?:[\d.,]+[KkM]?)|No) views? - play Short$/);
        // The Short's id rides along as entityId ("shorts-shelf-item-<id>") or in its tap command.
        const sid = String(o.entityId || '').replace(/^shorts-shelf-item-/, '') || o.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId || null;
        if (m) videos.set(`s:${m[1]}`, { id: sid && /^[\w-]{6,}$/.test(sid) ? sid : null, title: m[1].replace(/\s*#Shorts\s*$/i, ''), views: m[2] === 'No' ? 0 : count(m[2]), kind: 'short' });
      }
      if (o.videoId && o.viewCountText && o.title) {
        const t = o.title.runs?.map((r) => r.text).join('') || o.title.simpleText;
        videos.set(o.videoId, { id: o.videoId, title: t, views: count(o.viewCountText.simpleText || o.viewCountText.runs?.map((r) => r.text).join('')) || 0, kind: 'video' });
      }
      const st = o.subscriberCountText?.simpleText || o.subscriberCountText?.content;
      if (st) subs = count(st);
      for (const v of Object.values(o)) walk(v);
    };
    walk(data);
  }
  const list = [...videos.values()].map((v) => ({ ...v, app: matchApp(apps, v.title) }));
  const total = list.reduce((s, v) => s + (v.views || 0), 0);
  const today = day();
  rows.push({ source: 'youtube', app: '_social', date: today, metric: 'views_total', value: total });
  rows.push({ source: 'youtube', app: '_social', date: today, metric: 'videos', value: list.length });
  if (subs != null) rows.push({ source: 'youtube', app: '_social', date: today, metric: 'subscribers', value: subs });
  const perApp = {};
  for (const v of list) if (v.app) perApp[v.app] = (perApp[v.app] || 0) + (v.views || 0);
  for (const [app, v] of Object.entries(perApp)) rows.push({ source: 'youtube', app, date: today, metric: 'video_views_total', value: v });
  putSnapshot('social', '_social', 'youtube', { handle: h, title, subscribers: subs, views: total, videos: list.sort((a, b) => b.views - a.views) });
  return `YouTube ${list.length} videos · ${total} views`;
}

async function instagram(user, rows) {
  const u = user.replace(/^@/, '');
  const html = await renderPage(`https://www.instagram.com/${u}/`);
  const og = html.match(/og:description" content="([^"]+)"/)?.[1] || '';
  const followers = count(og.match(/([\d.,]+[KkM]?) Followers/i)?.[1]);
  const following = count(og.match(/([\d.,]+[KkM]?) Following/i)?.[1]);
  const posts = count(og.match(/([\d.,]+[KkM]?) Posts/i)?.[1]);
  if (followers == null) throw new Error('Instagram profile counts not found (login wall?)');
  const today = day();
  rows.push({ source: 'instagram', app: '_social', date: today, metric: 'followers', value: followers });
  if (posts != null) rows.push({ source: 'instagram', app: '_social', date: today, metric: 'posts', value: posts });
  // Recent posts, as links (the public page only exposes their shortcodes).
  const media = [...new Set([...html.matchAll(/href="\/(?:[\w.]+\/)?(p|reel)\/([\w-]{5,})\/?"/g)].map((m) => `${m[1]}/${m[2]}`))].slice(0, 12)
    .map((k) => ({ url: `https://www.instagram.com/${k}/`, kind: k.startsWith('reel') ? 'reel' : 'post' }));
  putSnapshot('social', '_social', 'instagram', { username: u, followers, following, posts, media });
  return `Instagram ${followers} followers`;
}

async function x(user, rows) {
  const u = user.replace(/^@/, '');
  const j = await getJSON(`https://api.fxtwitter.com/${encodeURIComponent(u)}`);
  const p = j.user || {};
  if (p.followers == null) throw new Error('X profile counts not found');
  const today = day();
  rows.push({ source: 'x', app: '_social', date: today, metric: 'followers', value: p.followers });
  rows.push({ source: 'x', app: '_social', date: today, metric: 'posts', value: p.tweets || 0 });
  putSnapshot('social', '_social', 'x', { username: u, followers_count: p.followers, following: p.following, tweets: p.tweets, likes: p.likes });
  return `X ${p.followers} followers`;
}

async function productHunt(user, apps, rows) {
  const u = user.replace(/^@/, '');
  const html = await renderPage(`https://www.producthunt.com/@${u}`);
  const parts = html.split('"__typename":"Post"').slice(1);
  const posts = new Map();
  const g = (s, k) => (s.match(new RegExp(`"${k}":(?:"([^"]*)"|(-?[\\d.]+|null))`)) || []).slice(1).find((x) => x !== undefined);
  for (const seg of parts) {
    const s = seg.slice(0, 4000);
    const slug = g(s, 'slug');
    if (!slug || posts.has(slug)) continue;
    const name = g(s, 'name');
    if (!name) continue;
    const num = (k) => { const v = g(s, k); return v == null || v === 'null' ? null : Number(v); };
    posts.set(slug, {
      slug, name: name.replace(/\\u0026/g, '&'), tagline: g(s, 'tagline')?.replace(/\\u0026/g, '&'),
      votesCount: num('votesCount') ?? num('latestScore') ?? num('launchDayScore'), commentsCount: num('commentsCount'),
      dailyRank: num('dailyRank'), weeklyRank: num('weeklyRank'), monthlyRank: num('monthlyRank'),
      app: matchApp(apps, name),
    });
  }
  if (!posts.size) throw new Error('no launches found on the Product Hunt profile');
  const today = day();
  const list = [...posts.values()];
  for (const p of list) {
    if (!p.app) continue;
    if (p.votesCount != null) rows.push({ source: 'producthunt', app: p.app, date: today, metric: 'ph_votes', dim: 'launch', dval: p.slug, value: p.votesCount });
    if (p.dailyRank != null) rows.push({ source: 'producthunt', app: p.app, date: today, metric: 'ph_daily_rank', dim: 'launch', dval: p.slug, value: p.dailyRank });
  }
  putSnapshot('social', '_social', 'producthunt', { username: u, posts: list });
  return `Product Hunt ${list.length} launches`;
}

export async function collect({ cfg, apps, log }) {
  const s = cfg.social;
  const rows = [];
  const notes = [], errors = [];
  for (const [name, on, fn] of [
    ['youtube', s.youtube, () => youtube(s.youtube, apps, rows)],
    ['instagram', s.instagram, () => instagram(s.instagram, rows)],
    ['x', s.x, () => x(s.x, rows)],
    ['producthunt', s.productHunt, () => productHunt(s.productHunt, apps, rows)],
  ]) {
    if (!on) continue;
    try { notes.push(await fn()); } catch (e) { log(`${name}: ${e.message}`); errors.push(`${name}: ${e.message.slice(0, 80)}`); }
  }
  putFacts(rows);
  if (!notes.length && errors.length) throw new Error(errors.join(' · '));
  return [...notes, ...errors].join(' · ');
}
