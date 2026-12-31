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
  // What the release really got as its number, when that isn't what it was drawn for.
  const version = env.CAMPAIGN_VERSION || campaign.version;
  if (!/^\d+\.\d+(\.\d+)?$/.test(version)) throw new Error(`"${version}" is not a version`);
  // Bluesky takes pictures only when posting directly, and Pinterest takes one.
  const filesFor = (post, network) => {
    const m = campaign.made[post.clip];
    if (network === 'bluesky') return m.feed.stills.slice(0, 4);
    if (network === 'pinterest') return [m.feed.stills[0]];
    return [(['instagram', 'youtube', 'tiktok'].includes(network) ? m.tall ?? m.feed : m.feed).file];
  };
  // Only what a post really uses goes up, each file once.
  const ids = {};
  for (const file of new Set(campaign.posts.flatMap((p) => p.networks.flatMap((n) => filesFor(p, n))))) {
    const saved = await call('POST', `/api/social/media?name=${encodeURIComponent(basename(file))}`, await openAsBlob(join(dir, file)), { 'content-type': 'application/octet-stream' });
    ids[file] = saved.id;
  }
  const media = (post, network) => filesFor(post, network).map((f) => ids[f]);
  const c = campaign.cadence ?? {};
  const answer = await call('POST', '/api/social/releases', JSON.stringify({
    app: campaign.app, version, gates: campaign.gates, gapHours: c.gapHours ?? 24, hours: c.hours ?? [9], timeZone: c.timeZone ?? 'America/Los_Angeles',
    posts: campaign.posts.map((p) => ({ key: p.id, name: p.name ?? p.id, platforms: p.platforms, afterDays: p.afterDays, youTubeTitle: p.youtubeTitle ?? '', madeForKids: campaign.madeForKids ?? null, youTubeCategory: campaign.youtubeCategory ?? 28, parts: p.networks.map((n) => ({ network: n, text: p.texts?.[n] ?? p.text, media: media(p, n), ...(campaign.accounts?.[n] ? { account: campaign.accounts[n] } : {}) })) })),
  }), { 'content-type': 'application/json' });
  console.log(`✓ In Shoutfetti as release ${answer.id}, waiting for a yes: ${url}/#/social/releases`);
  for (const note of answer.notes ?? []) console.log(`  ${note}`);
  return answer;
}
