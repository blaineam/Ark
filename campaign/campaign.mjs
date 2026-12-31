#!/usr/bin/env node
// 📣 Campaign: a release's social posts, made from its changelog, its real screens and one private plan per app.
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { changesOf, checkWords, checkFrame, releaseOf, sizeOf } from './lib/rules.mjs';
import { inspectClip, makeClip, poses, SHAPES } from './lib/clip.mjs';
import { reviewPage } from './lib/review.mjs';
import { push } from './lib/push.mjs';

const HELP = `campaign: a release's social posts, made from its changelog and its real screens

  campaign changes --changelog <file> --tag <tag>        what the release brings, and whether it deserves posts
  campaign check   <campaign.json> --plan <plan.json>    the words, the frames and the platforms, before anything is drawn
  campaign make    <campaign.json> --plan <plan.json> --shots <dir> --out <dir> [--icon icon.png] [--only clip,clip] [--shape feed]
  campaign gather  <dir> --plan <plan.json> --out <dir>  clips drawn on several machines, put together
  campaign push    <dir>                                 hand a finished campaign to Shoutfetti, where it waits for a yes

"make" needs Monkr and Tom: MONKR_DIR and TOM_DIR, or --monkr and --tom. Nothing here posts anything.
"push" needs SHOUTFETTI_URL and SHOUTFETTI_TOKEN. A token with Read and Edit is enough, and cannot post.
`;

const argv = process.argv.slice(2);
const flags = {}, rest = [];
for (let i = 0; i < argv.length; i++) argv[i].startsWith('--') ? (flags[argv[i].slice(2)] = argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[++i]) : rest.push(argv[i]);
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const die = (m) => { console.error(`✗ ${m}`); process.exit(1); };
const need = (name) => flags[name] && flags[name] !== true ? flags[name] : die(`--${name} is needed`);

/** Everything that can be wrong before a picture is drawn. */
export function checkCampaign(campaign, plan) {
  const wrong = [];
  const release = releaseOf(campaign.tag ?? campaign.version);
  if (!release.ok) wrong.push(release.why);
  else if (release.version !== campaign.version) wrong.push(`the tag says ${release.version} and the campaign ${campaign.version}`);
  if (campaign.app !== plan.app) wrong.push(`the campaign is for ${campaign.app} and the plan for ${plan.app}`);
  if (!campaign.posts?.length) wrong.push('no posts');
  const most = plan.cadence?.posts ?? 4;
  if ((campaign.posts?.length ?? 0) > most) wrong.push(`${campaign.posts.length} posts, and the plan allows ${most}`);
  const ids = new Set();
  for (const post of campaign.posts ?? []) {
    const at = `post "${post.id}"`;
    if (!/^[a-z0-9-]{1,40}$/.test(post.id ?? '') || ids.has(post.id)) wrong.push(`${at}: needs its own short id`);
    ids.add(post.id);
    if (!post.platforms?.length) wrong.push(`${at}: waits for no platform`);
    for (const p of post.platforms ?? []) if (!plan.platforms?.[p]) wrong.push(`${at}: the plan has no ${p}`);
    for (const n of post.networks ?? []) if (!(plan.networks ?? []).includes(n)) wrong.push(`${at}: the plan does not use ${n}`);
    if (!post.networks?.length) wrong.push(`${at}: goes nowhere`);
    if (post.clip && !campaign.clips?.[post.clip]) wrong.push(`${at}: there is no clip "${post.clip}"`);
    if (!post.clip) wrong.push(`${at}: has no pictures`);
    if ((post.networks ?? []).includes('youtube') && !post.youtubeTitle) wrong.push(`${at}: YouTube needs a title`);
    if (!(Number.isInteger(post.afterDays) && post.afterDays >= 0 && post.afterDays <= 30)) wrong.push(`${at}: afterDays must be 0 to 30`);
    for (const w of checkWords(post, plan)) wrong.push(`${at}: ${w}`);
  }
  for (const [id, clip] of Object.entries(campaign.clips ?? {})) {
    for (const scene of clip.scenes ?? []) {
      try { if (poses(scene.look, 'feed').length !== scene.shots.length) wrong.push(`clip "${id}": "${scene.look}" does not take ${scene.shots.length} screen(s)`); } catch (e) { wrong.push(`clip "${id}": ${e.message}`); }
      for (const shot of scene.shots) { const bad = checkFrame(shot.frame ?? '', shot.platform ?? clip.platform); if (bad) wrong.push(`clip "${id}": ${bad}`); }
      if (scene.lines.some((l) => l.replace(/\*/g, '').length > 24)) wrong.push(`clip "${id}": a line is over 24 letters: "${scene.lines.find((l) => l.replace(/\*/g, '').length > 24)}"`);
      wrong.push(...checkWords({ text: scene.lines.join(' ').replace(/\*/g, ''), platforms: Object.keys(plan.platforms), networks: [] }, { ...plan, platforms: {} }).map((w) => `clip "${id}": ${w}`));
    }
  }
  return wrong;
}

async function make() {
  const plan = await json(need('plan')), campaign = await json(rest[1] ?? die('which campaign?'));
  const wrong = checkCampaign(campaign, plan);
  if (wrong.length) die(`not made:\n  ${wrong.join('\n  ')}`);
  const out = resolve(need('out')), shotDir = resolve(need('shots'));
  const monkrDir = resolve(flags.monkr ?? process.env.MONKR_DIR ?? die('--monkr or MONKR_DIR is needed'));
  const tomDir = resolve(flags.tom ?? process.env.TOM_DIR ?? die('--tom or TOM_DIR is needed'));
  const iconPath = flags.icon ? resolve(flags.icon) : null;
  await mkdir(join(out, 'media'), { recursive: true });
  const only = flags.only ? String(flags.only).split(',') : Object.keys(campaign.clips);
  const shapes = flags.shape ? [flags.shape] : Object.keys(SHAPES);
  const made = {};
  for (const id of only) {
    const clip = campaign.clips[id] ?? die(`no clip "${id}"`);
    for (const shape of shapes) {
      const file = join(out, 'media', `${plan.slug}-${campaign.version}-${id}-${shape}.mp4`);
      console.log(`• ${id}, ${shape}`);
      const done = await makeClip({ clip, plan, shape, shotDir, iconPath, platforms: [clip.platform], seed: `${plan.slug}-${campaign.version}-${id}`, out: file, work: join(out, '.work', `${id}-${shape}`), monkrDir, tomDir, log: console.log });
      const seen = inspectClip(file, { shape, seconds: done.seconds });
      if (seen.wrong.length) die(`${basename(file)} ${seen.wrong.join(', ')}`);
      console.log(`  ✓ ${done.seconds.toFixed(1)} s, ${(seen.bytes / 1e6).toFixed(1)} MB, ${seen.loudness} LUFS, ${done.music.style} in ${done.music.key} ${done.music.mode}`);
      (made[id] ??= {})[shape] = { file: `media/${basename(file)}`, stills: done.stills.map((s) => `media/${basename(s)}`), seconds: done.seconds, music: { maker: 'Tom', style: done.music.style, seed: done.music.seed } };
    }
  }
  await finish(out, campaign, plan, made);
}

/** Writes the finished campaign and its one page to look at. */
async function finish(out, campaign, plan, made) {
  const finished = { ...campaign, slug: plan.slug, gates: Object.fromEntries([...new Set(campaign.posts.flatMap((p) => p.platforms))].map((p) => [p, plan.platforms[p]])), cadence: plan.cadence, accounts: plan.accounts, madeForKids: plan.madeForKids, youtubeCategory: plan.youtubeCategory, made };
  // What a yes is given to: the words, the order, the networks and the exact files. Change any of it and it needs a new yes.
  const files = {};
  for (const f of Object.values(made).flatMap((m) => Object.values(m).flatMap((s) => [s.file, ...s.stills]))) files[f] = createHash('sha256').update(await readFile(join(out, f))).digest('hex');
  finished.files = files;
  await writeFile(join(out, 'campaign.json'), JSON.stringify(finished, null, 2));
  await writeFile(join(out, 'review.html'), reviewPage(finished, plan.look));
  console.log(`✓ ${out}/campaign.json and review.html. Nothing has been posted.`);
}

/** Clips drawn on several machines at once, put together as one campaign. */
async function gather() {
  const plan = await json(need('plan')), from = resolve(rest[1] ?? die('which folder?')), out = resolve(need('out'));
  const parts = (await readdir(from, { recursive: true })).filter((f) => basename(f) === 'campaign.json').map((f) => dirname(join(from, f)));
  if (!parts.length) die('nothing to put together');
  await mkdir(join(out, 'media'), { recursive: true });
  const made = {};
  let campaign;
  for (const part of parts) {
    campaign = await json(join(part, 'campaign.json'));
    for (const [id, shapes] of Object.entries(campaign.made)) made[id] = { ...made[id], ...shapes };
    await cp(join(part, 'media'), join(out, 'media'), { recursive: true });
  }
  const missing = [...new Set(campaign.posts.map((p) => p.clip))].flatMap((id) => Object.keys(SHAPES).filter((shape) => !made[id]?.[shape]).map((shape) => `${id} (${shape})`));
  if (missing.length) die(`not drawn: ${missing.join(', ')}`);
  await finish(out, campaign, plan, made);
}

const commands = {
  async changes() {
    const tag = need('tag'), release = releaseOf(tag);
    if (!release.ok) { console.log(JSON.stringify({ tag, size: 'none', why: release.why })); return; }
    const changes = changesOf(await readFile(need('changelog'), 'utf8'), release.version);
    console.log(JSON.stringify({ tag, version: release.version, size: sizeOf(changes), changes }, null, 2));
  },
  async check() {
    const wrong = checkCampaign(await json(rest[1] ?? die('which campaign?')), await json(need('plan')));
    if (wrong.length) die(wrong.join('\n✗ '));
    console.log('✓ ready to be drawn');
  },
  make,
  gather,
  async push() { await push(resolve(rest[1] ?? die('which folder?'))); },
};

if (process.argv[1] && import.meta.url.endsWith(basename(process.argv[1])) && dirname(process.argv[1])) {
  const command = commands[rest[0]];
  if (!command) { console.log(HELP); process.exit(rest[0] ? 2 : 0); }
  if (rest[0] === 'push' && !existsSync(join(rest[1] ?? '', 'campaign.json'))) die('no finished campaign.json in that folder');
  await command().catch((e) => die(e.stack ?? e.message));
}
