import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCampaign } from '../campaign.mjs';
import { cutsOf, poses, tracksOf } from '../lib/clip.mjs';
import { reviewPage, whenOf } from '../lib/review.mjs';
import { push } from '../lib/push.mjs';

const plan = { app: 'Demo', slug: 'demo', links: ['https://example.com/demo'], networks: ['x', 'bluesky', 'instagram'], cadence: { posts: 2 }, platforms: { windows: { store: 'github' }, android: { store: 'play' } } };
const good = () => ({
  app: 'Demo', version: '1.2.0', tag: 'v1.2.0',
  clips: { a: { platform: 'windows', scenes: [{ look: 'laptop', lines: ['One line', '*and another*'], shots: [{ src: 'a.png', frame: 'pc-laptop' }] }] } },
  posts: [{ id: 'one', platforms: ['windows'], networks: ['x', 'bluesky', 'instagram'], afterDays: 0, clip: 'a', text: 'Demo for Windows can now crop. https://example.com/demo' }],
});

test('a good campaign passes', () => assert.deepEqual(checkCampaign(good(), plan), []));
test('an rc, another app or a wrong number stops it', () => {
  for (const change of [{ tag: 'v1.2.0-rc.1' }, { app: 'Other' }, { tag: 'v1.3.0' }, { posts: [] }]) assert.ok(checkCampaign({ ...good(), ...change }, plan).length, JSON.stringify(change));
});
test('posts are held to the plan', () => {
  const wrong = (change) => { const c = good(); Object.assign(c.posts[0], change); return checkCampaign(c, plan).join(' '); };
  assert.match(wrong({ networks: ['tiktok'] }), /does not use tiktok/);
  assert.match(wrong({ platforms: ['mac'] }), /has no mac/);
  assert.match(wrong({ clip: 'b' }), /no clip "b"/);
  assert.match(wrong({ afterDays: 90 }), /afterDays/);
  assert.match(wrong({ platforms: [] }), /no platform/);
});
test('clips are held to the frame rule and to short lines', () => {
  const c = good();
  c.clips.a.scenes[0].shots[0].frame = 'macbook-pro-16';
  assert.match(checkCampaign(c, plan).join(' '), /Apple frame/);
  const d = good();
  d.clips.a.scenes[0].lines = ['A line that is a good deal too long'];
  assert.match(checkCampaign(d, plan).join(' '), /over 24 letters/);
});
test('every look has a pose for each of its devices, in both shapes, and always moves', () => {
  for (const look of ['laptop', 'laptop-close', 'window', 'phone', 'phone-whole', 'phones', 'laptop-phone', 'tablet', 'tablet-phone']) for (const shape of ['tall', 'feed']) {
    const tracks = tracksOf(poses(look, shape), 2400);
    assert.ok(tracks.length);
    for (const t of tracks) { const times = t.keyframes.map((k) => k.time); assert.deepEqual(times, [...times].sort((a, b) => a - b)); assert.ok(times.at(-1) <= 2400 && t.keyframes.every((k) => Number.isFinite(k.value))); }
  }
});
test('scenes fill whole bars and the first gets the spare one', () => {
  assert.deepEqual(cutsOf(5, 4, 1000), [{ start: 0, end: 2000 }, { start: 2000, end: 3000 }, { start: 3000, end: 4000 }, { start: 4000, end: 5000 }]);
  assert.throws(() => cutsOf(2, 3, 1000));
});
test('the review page escapes words and says what a post waits for', () => {
  const c = { ...good(), made: { a: { feed: { file: 'media/a.mp4', stills: ['media/a.jpg'] } } } };
  c.posts[0].text = '<script>';
  assert.ok(!reviewPage(c).includes('<script>'));
  assert.equal(whenOf({ afterDays: 0, platforms: ['windows', 'linux'] }), 'The day Windows and Linux have it');
  assert.equal(whenOf({ afterDays: 1, platforms: ['mac'] }), '1 day after Mac has it');
});
test('push uploads once, gives each network what it takes, and never asks to approve or post', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'campaign-'));
  await mkdir(join(dir, 'media'));
  for (const f of ['t.mp4', 'f.mp4', 'f1.jpg']) await writeFile(join(dir, 'media', f), 'x');
  const made = { a: { tall: { file: 'media/t.mp4', stills: [] }, feed: { file: 'media/f.mp4', stills: ['media/f1.jpg'] } } };
  await writeFile(join(dir, 'campaign.json'), JSON.stringify({ ...good(), made, gates: { windows: { store: 'github' } }, cadence: {}, files: { 'media/t.mp4': '', 'media/f.mp4': '', 'media/f1.jpg': '' } }));
  const calls = [];
  const fake = async (url, init) => { calls.push([init.method, new URL(url).pathname]); if (url.includes('/media?')) return Response.json({ id: calls.length }, { status: 201 }); fake.body = JSON.parse(init.body); return Response.json({ id: 7 }); };
  await push(dir, { SHOUTFETTI_URL: 'https://post.example', SHOUTFETTI_TOKEN: 't' }, fake);
  assert.deepEqual(calls.map((c) => c.join(' ')), ['POST /api/social/media', 'POST /api/social/media', 'POST /api/social/media', 'POST /api/social/releases']);
  assert.deepEqual(fake.body.posts[0].parts.map((p) => [p.network, p.media]), [['x', [1]], ['bluesky', [2]], ['instagram', [3]]]);
  // The number the release really got replaces the one it was drawn for.
  await push(dir, { SHOUTFETTI_URL: 'https://post.example', SHOUTFETTI_TOKEN: 't', CAMPAIGN_VERSION: '9.8.7' }, fake);
  assert.equal(fake.body.version, '9.8.7');
  await assert.rejects(push(dir, { SHOUTFETTI_URL: 'https://post.example', SHOUTFETTI_TOKEN: 't', CAMPAIGN_VERSION: 'soon' }, fake), /version/);
  await assert.rejects(push(dir, { SHOUTFETTI_URL: 'http://post.example', SHOUTFETTI_TOKEN: 't' }, fake), /https/);
});
