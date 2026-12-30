// Hands a finished campaign to Shoutfetti. It arrives waiting for a yes: this can neither approve nor post.
import { readFile } from 'node:fs/promises';
import { openAsBlob } from 'node:fs';
import { basename, join } from 'node:path';

export async function push(dir, env = process.env, fetcher = fetch) {
  const url = String(env.SHOUTFETTI_URL ?? '').replace(/\/+$/, ''), token = env.SHOUTFETTI_TOKEN;
  if (!url || !token) throw new Error('SHOUTFETTI_URL and SHOUTFETTI_TOKEN are needed');
  if (!/^https:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)(:|$)/.test(url)) throw new Error('SHOUTFETTI_URL must start with https://');
  const call = async (method, path, body, headers = {}) => {
    const r = await fetcher(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...headers }, body, redirect: 'error' });
    const answer = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path}: ${answer.error ?? r.status}`);
    return answer;
  };
  const campaign = JSON.parse(await readFile(join(dir, 'campaign.json'), 'utf8'));
  const ids = {};
  for (const file of Object.keys(campaign.files)) {
    const saved = await call('POST', `/api/social/media?name=${encodeURIComponent(basename(file))}`, await openAsBlob(join(dir, file)), { 'content-type': 'application/octet-stream' });
    ids[file] = saved.id;
  }
  const media = (post, network) => {
    const m = campaign.made[post.clip];
    // Bluesky takes pictures only when posting directly, and Pinterest takes one.
    if (network === 'bluesky') return m.feed.stills.slice(0, 4).map((f) => ids[f]);
    if (network === 'pinterest') return [ids[m.feed.stills[0]]];
    return [ids[(['instagram', 'youtube', 'tiktok'].includes(network) ? m.tall ?? m.feed : m.feed).file]];
  };
  const answer = await call('POST', '/api/social/releases', JSON.stringify({
    app: campaign.app, version: campaign.version, gates: campaign.gates, gapHours: campaign.cadence?.gapHours ?? 20, hour: campaign.cadence?.hour ?? 9, timeZone: campaign.cadence?.timeZone ?? 'America/Los_Angeles',
    posts: campaign.posts.map((p) => ({ key: p.id, name: p.name ?? p.id, platforms: p.platforms, afterDays: p.afterDays, youTubeTitle: p.youtubeTitle ?? '', parts: p.networks.map((n) => ({ network: n, text: p.texts?.[n] ?? p.text, media: media(p, n) })) })),
  }), { 'content-type': 'application/json' });
  console.log(`✓ In Shoutfetti as release ${answer.id}, waiting for a yes: ${url}/#/social/releases`);
  for (const note of answer.notes ?? []) console.log(`  ${note}`);
  return answer;
}
