// One clip: real screens in Monkr's device frames, words over them, a Tom tune whose last note lands on the end card.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { extname, join } from 'node:path';
import { checkFrame } from './rules.mjs';
import { drawShot, is3d } from './phone3d.mjs';

const run = promisify(execFile);
export const SHAPES = { tall: { width: 1080, height: 1920 }, feed: { width: 1080, height: 1350 } };
const FPS = 30;
/** How long two scenes share the screen, in ms. */
const BLEND = 260;
const TAIL = 3000;

const dataUrl = async (path) => `data:image/${extname(path).slice(1).replace('jpg', 'jpeg')};base64,${(await readFile(path)).toString('base64')}`;

/**
 * Where each device rests and how it moves. Numbers are Monkr's: x and y in percent of the canvas, scale 1 = 600 px wide.
 * `from` is where it comes in, `rest` the pose it settles in, `drift` where it slowly goes until the scene ends.
 */
export function poses(look, shape) {
  const tall = shape === 'tall';
  const y = tall ? 57 : 62;
  const P = {
    laptop: [{ from: { y: y + 46, tiltX: 34, tiltY: -10, scale: 1.72 }, rest: { x: 50, y, tiltX: 9, tiltY: -9, scale: 2.02 }, drift: { tiltX: 4, tiltY: 9, scale: 2.1 } }],
    'laptop-close': [{ from: { x: 118, tiltY: 34 }, rest: { x: 56, y, tiltX: 5, tiltY: 13, scale: 2.5 }, drift: { x: 47, tiltY: -6, scale: 2.42 } }],
    window: [{ from: { y: y + 46, tiltX: 30, scale: 1.45 }, rest: { x: 50, y, tiltX: 8, tiltY: -10, scale: 1.7 }, drift: { tiltX: 3, tiltY: 8, scale: 1.76 } }],
    phone: [{ from: { x: 120, tiltY: -52, rotation: 8 }, rest: { x: 50, y: tall ? 68 : 83, tiltX: 6, tiltY: -20, rotation: 0, scale: tall ? 1.06 : 0.98 }, drift: { tiltX: 2, tiltY: 16, scale: tall ? 1.1 : 1.02 } }],
    // The whole phone, for a screen whose news is at the bottom.
    'phone-whole': [{ from: { x: 120, tiltY: -52, rotation: 8 }, rest: { x: 50, y: tall ? 63 : 64, tiltX: 6, tiltY: -20, rotation: 0, scale: tall ? 0.98 : 0.68 }, drift: { tiltX: 2, tiltY: 16, scale: tall ? 1.02 : 0.7 } }],
    // On its side, for what is watched that way. Drawn as a 3D phone only.
    'phone-wide': [{ from: { x: 120 }, rest: { x: 50, y, tiltX: 6, tiltY: -12, rotation: -90, scale: 0.9 }, drift: { tiltY: 10 } }],
    phones: [
      { from: { x: -30, tiltY: 50, rotation: -10 }, rest: { x: 29, y: tall ? 60 : 72, tiltX: 4, tiltY: 18, rotation: -4, scale: tall ? 0.9 : 0.8 }, drift: { y: tall ? 58 : 70, tiltY: 9 } },
      { from: { x: 130, tiltY: -50, rotation: 10 }, rest: { x: 71, y: tall ? 64 : 76, tiltX: 4, tiltY: -18, rotation: 4, scale: tall ? 0.9 : 0.8 }, drift: { y: tall ? 66 : 78, tiltY: -9 } },
    ],
    'laptop-phone': [
      { from: { y: y + 46, tiltX: 30 }, rest: { x: 46, y: tall ? 51 : 57, tiltX: 7, tiltY: 9, scale: 1.86 }, drift: { tiltY: 2, scale: 1.92 } },
      { from: { x: 128, tiltY: -48 }, rest: { x: 77, y: tall ? 72 : 78, tiltX: 4, tiltY: -16, scale: tall ? 0.62 : 0.55 }, drift: { x: 75, tiltY: -4 }, late: 260 },
    ],
    tablet: [{ from: { x: 122, tiltY: -40 }, rest: { x: 50, y, tiltX: 6, tiltY: -12, scale: tall ? 1.62 : 1.5 }, drift: { tiltX: 2, tiltY: 10, scale: tall ? 1.7 : 1.56 } }],
    'tablet-phone': [
      { from: { x: -40, tiltY: 40 }, rest: { x: 45, y: tall ? 52 : 57, tiltX: 6, tiltY: 10, scale: 1.55 }, drift: { tiltY: 2, scale: 1.6 } },
      { from: { x: 128, tiltY: -48 }, rest: { x: 79, y: tall ? 70 : 77, tiltX: 4, tiltY: -16, scale: tall ? 0.62 : 0.55 }, drift: { x: 77, tiltY: -4 }, late: 260 },
    ],
  };
  if (!P[look]) throw new Error(`unknown look "${look}". Looks: ${Object.keys(P).join(', ')}`);
  return P[look];
}

/** Monkr tracks for one scene: come in quickly, settle, keep drifting, so nothing is ever still. */
export function tracksOf(list, ms) {
  return list.flatMap((p, object) => {
    const start = p.late ?? 0;
    const settled = Math.min(start + 760, ms * 0.6);
    return [...new Set([...Object.keys(p.from), ...Object.keys(p.drift)])].map((property) => {
      const rest = p.rest[property] ?? (property === 'scale' ? 1 : 0);
      const keyframes = [{ time: start, value: p.from[property] ?? rest }, { time: settled, value: rest, ease: property === 'scale' || property === 'tiltX' ? 'out' : 'back' }];
      if (property in p.drift) keyframes.push({ time: ms, value: p.drift[property], ease: 'linear' });
      return { object, property, keyframes };
    });
  });
}

async function projectOf(scene, plan, shape, shotDir, platforms) {
  const list = poses(scene.look, shape);
  if (scene.shots.length !== list.length) throw new Error(`"${scene.look}" takes ${list.length} screen(s), not ${scene.shots.length}`);
  const sceneObjects = await Promise.all(scene.shots.map(async (shot, i) => {
    const bad = checkFrame(shot.frame ?? '', shot.platform ?? platforms[0]);
    if (bad) throw new Error(bad);
    const { rest } = list[i];
    return {
      id: `d${i}`, deviceId: shot.frame ?? 'pc-laptop', deviceColorId: shot.color ?? '', screenshotUrl: await dataUrl(join(shotDir, shot.src)), screenshotFile: null, extraScreenshots: [],
      x: rest.x, y: rest.y, scale: rest.scale, rotation: rest.rotation ?? 0, tiltX: rest.tiltX, tiltY: rest.tiltY,
      shadow: { enabled: true, color: 'rgba(0,0,0,0.55)', blur: 38, spread: 0, offsetX: 0, offsetY: 26 },
      frameStyle: shot.bare ? 'none' : 'default', bodyDepth: shot.depth ?? 26, borderRadius: shot.radius ?? 14,
      glow: { enabled: Boolean(plan.look.glow), color: plan.look.glow ?? '#fff', blur: 60, spread: 0 },
    };
  }));
  return {
    version: 3, background: { type: 'gradient', solidColor: plan.look.ink, gradientCss: scene.background ?? plan.look.background, gradientName: 'Campaign', imageUrl: null },
    canvasSize: { ...SHAPES[shape], presetName: 'Custom' }, padding: 0, exportConfig: { scale: 1, format: 'jpg' }, textOverlay: {}, textBlocks: [], sceneObjects,
  };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** The words of a scene, as see-through pictures the size of the canvas: one for the small line, one for each big line. */
function wordPages(scene, plan, shape, eyebrow) {
  const { width, height } = SHAPES[shape];
  const top = shape === 'tall' ? 250 : 84;
  const size = scene.size ?? (Math.max(...scene.lines.map((l) => l.length)) > 19 ? 82 : 100);
  const style = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${encodeURIComponent(plan.look.font)}:wght@500;700;800&display=block"><style>
    *{margin:0;box-sizing:border-box}html,body{width:${width}px;height:${height}px;background:transparent;overflow:hidden;font-family:'${plan.look.font}',sans-serif;color:${plan.look.text}}
    .w{position:absolute;left:0;right:0;top:${top}px;text-align:center;padding:0 60px}
    .e{display:inline-block;font-weight:700;font-size:32px;letter-spacing:.01em;color:${plan.look.ink};background:${plan.look.accent};padding:13px 28px;border-radius:99px;margin-bottom:34px}
    .l{font-weight:800;font-size:${size}px;line-height:1.08;letter-spacing:-.035em;text-shadow:0 4px 34px rgba(0,0,0,.45)}.l b{color:${plan.look.accent};font-weight:800}.h{visibility:hidden}</style>`;
  const line = (l) => esc(l).replace(/\*(.+?)\*/g, '<b>$1</b>');
  const page = (shown) => `<!doctype html><meta charset="utf-8">${style}<div class="w">${eyebrow ? `<div class="e ${shown === 0 ? '' : 'h'}">${esc(eyebrow)}</div>` : ''}${scene.lines.map((l, i) => `<div class="l ${shown === i + 1 ? '' : 'h'}">${line(l)}</div>`).join('')}</div>`;
  return [...(eyebrow ? [page(0)] : []), ...scene.lines.map((_, i) => page(i + 1))];
}

async function endPages(end, plan, shape, iconPath) {
  const { width, height } = SHAPES[shape];
  const icon = iconPath ? `<img src="${await dataUrl(iconPath)}">` : '';
  const style = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${encodeURIComponent(plan.look.font)}:wght@500;700;800&display=block"><style>
    *{margin:0;box-sizing:border-box}html,body{width:${width}px;height:${height}px;background:transparent;overflow:hidden;font-family:'${plan.look.font}',sans-serif;color:${plan.look.text}}
    .c{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:0 80px}
    img{width:250px;height:250px;border-radius:56px;box-shadow:0 30px 90px rgba(0,0,0,.5)}h1{font-weight:800;font-size:118px;letter-spacing:-.045em;margin-top:42px}
    p{font-weight:700;font-size:48px;line-height:1.28;letter-spacing:-.015em;margin-top:14px;max-width:860px;text-wrap:balance}.s{font-weight:500;font-size:36px;opacity:.85;margin-top:30px;text-wrap:balance}
    .u{display:inline-block;font-weight:700;font-size:36px;color:${plan.look.ink};background:${plan.look.accent};padding:19px 38px;border-radius:99px;margin-top:52px}.h{visibility:hidden}</style>`;
  const page = (n) => `<!doctype html><meta charset="utf-8">${style}<div class="c"><div class="${n === 0 ? '' : 'h'}">${icon}<h1>${esc(end.title)}</h1></div><div class="${n === 1 ? '' : 'h'}"><p>${esc(end.line)}</p>${end.small ? `<div class="s">${esc(end.small)}</div>` : ''}<span class="u">${esc(end.link)}</span></div></div>`;
  return [page(0), page(1)];
}

/** Draws the word pictures with the browser Monkr already uses. A font that did not arrive stops the clip: it would look wrong. */
async function drawPages(monkrDir, pages, shape, font) {
  const { createRequire } = await import('node:module');
  const { chromium } = createRequire(join(monkrDir, 'package.json'))('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: SHAPES[shape] });
    for (const { html, out, plain } of pages) {
      await page.setContent(html, { waitUntil: 'networkidle' });
      const ok = await page.evaluate(async (f) => { await document.fonts.ready; return [...document.fonts].some((x) => x.family.replace(/["']/g, '') === f && x.status === 'loaded'); }, font);
      if (!ok && !plain) throw new Error(`the font ${font} did not load`);
      await page.screenshot({ path: out, omitBackground: true });
    }
  } finally { await browser.close(); }
}

/** Splits the bars before the last note over the scenes. The first scene gets the spare ones: it has to be read first. */
export function cutsOf(bars, scenes, barMs) {
  if (bars < scenes) throw new Error(`${scenes} scenes do not fit in ${bars} bars`);
  const each = Math.floor(bars / scenes);
  let left = bars - each * scenes;
  let at = 0;
  return Array.from({ length: scenes }, () => { const n = each + (left > 0 ? 1 : 0); if (left > 0) left--; const start = at; at += n * barMs; return { start: Math.round(start), end: Math.round(at) }; });
}

/** A tune of its own for each clip: the tag is the app, the version and the clip, so no two campaigns sound the same. */
export async function scoreOf(tomDir, { style, seed, hitMs, out }) {
  const plan = `${out}.json`;
  await run(process.execPath, [join(tomDir, 'tom.mjs'), 'jingle', '--style', style, '--seed', seed, '--length', String((hitMs + TAIL) / 1000), '--hit', String(hitMs / 1000), '--loudness', '-14', '--out', out, '--blueprint', plan]);
  const blueprint = JSON.parse(await readFile(plan, 'utf8'));
  const barMs = 240_000 / blueprint.bpm;
  return { barMs, bars: Math.round(hitMs / barMs), bpm: blueprint.bpm, key: blueprint.key, mode: blueprint.mode, style: blueprint.style, seed: blueprint.seed };
}

/** Scenes that are one shot: 3D phones that follow each other turn from screen to screen without a cut. */
export function shotsOf(scenes) {
  const shots = [];
  scenes.forEach((scene, i) => { const last = shots.at(-1); if (last && is3d(scene) && is3d(scenes[last[0]])) last.push(i); else shots.push([i]); });
  return shots;
}

/** Puts the shots, the words and the tune together. Every input is brought to one clock first, or the joins refuse to work. */
export async function joinClip({ scenes: films, shots = films.map((_, i) => [i]), pages, cuts, wav, out, shape, backdrop, transition = 'smoothleft' }) {
  const n = cuts.length, total = cuts.at(-1).end + TAIL;
  const ends = shots.map((s) => cuts[s.at(-1)].end), m = films.length;
  const same = `fps=${FPS},settb=AVTB,setpts=PTS-STARTPTS,format=yuv420p,setsar=1`;
  // Scenes flow into each other on the beat; the end card comes in on Tom's last note.
  const inputs = [], graph = [];
  films.forEach((file, i) => { inputs.push('-i', file); graph.push(`[${i}:v]${same}[s${i}]`); });
  inputs.push('-loop', '1', '-framerate', String(FPS), '-t', String((TAIL + BLEND) / 1000), '-i', backdrop);
  graph.push(`[${m}:v]${same}[s${m}]`);
  let video = 's0';
  let offset = 0;
  for (let i = 1; i <= m; i++) {
    offset = ends[i - 1] / 1000;
    graph.push(`[${video}][s${i}]xfade=transition=${i === m ? 'fade' : transition}:duration=${BLEND / 1000}:offset=${offset.toFixed(3)}[v${i}]`);
    video = `v${i}`;
  }
  let input = m + 1;
  for (const p of pages) {
    const start = p.i < n ? cuts[p.i].start : cuts.at(-1).end;
    const stop = p.i < n ? cuts[p.i].end : total;
    // The first words are there from the first picture on: a feed shows that one before the clip plays.
    const first = p.i === 0;
    const from = first ? 0 : (start + 180 + p.k * 130) / 1000;
    const to = (stop - (p.i < n ? 60 : 0)) / 1000;
    inputs.push('-loop', '1', '-t', String(total / 1000), '-i', p.out);
    const leave = p.i < n ? `,fade=t=out:st=${(to - 0.16).toFixed(3)}:d=0.16:alpha=1` : '';
    graph.push(`[${input}:v]format=rgba${first ? '' : `,fade=t=in:st=${from.toFixed(3)}:d=0.22:alpha=1`}${leave}[t${input}]`);
    const rise = first ? 0 : `'if(lt(t,${from.toFixed(3)}),46,46*pow(1-min((t-${from.toFixed(3)})/0.42,1),3))'`;
    graph.push(`[${video}][t${input}]overlay=x=0:y=${rise}:enable='between(t,${from.toFixed(3)},${to.toFixed(3)})'[o${input}]`);
    video = `o${input}`;
    input++;
  }
  inputs.push('-i', wav);
  graph.push(`[${video}]format=yuv420p[out]`);
  await run('ffmpeg', ['-y', '-loglevel', 'error', ...inputs, '-filter_complex', graph.join(';'), '-map', '[out]', '-map', `${input}:a`, '-t', String(total / 1000), '-r', String(FPS),
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out], { maxBuffer: 1 << 26 });
}

/** Renders one clip in one shape. Returns the video, its still pictures, and what it was made from. */
export async function makeClip({ clip, plan, shape, shotDir, iconPath, platforms, seed, out, work, monkrDir, tomDir, log = () => {} }) {
  await mkdir(work, { recursive: true });
  const n = clip.scenes.length;
  const wav = join(work, 'music.wav');
  const music = await scoreOf(tomDir, { style: clip.music ?? plan.look.music, seed, hitMs: clip.hit ?? Math.max(7000, n * 2300), out: wav });
  const cuts = cutsOf(music.bars, n, music.barMs);
  const total = cuts.at(-1).end + TAIL;

  const parts = clip.scenes.map((scene, i) => ({ scene, ms: cuts[i].end - cuts[i].start + BLEND }));
  const pages = [];
  for (const [i, { scene }] of parts.entries()) wordPages(scene, plan, shape, i === 0 ? clip.eyebrow : scene.eyebrow).forEach((html, k) => pages.push({ html, out: join(work, `w${i}-${k}.png`), i, k, eyebrow: k === 0 && Boolean(i === 0 ? clip.eyebrow : scene.eyebrow) }));
  (await endPages(clip.end ?? plan.end, plan, shape, iconPath)).forEach((html, k) => pages.push({ html, out: join(work, `end-${k}.png`), i: n, k }));
  // The end card's own background: the app's colors, a little deeper than the scenes, so the name stands out.
  const backdrop = `<!doctype html><style>*{margin:0}body{width:${SHAPES[shape].width}px;height:${SHAPES[shape].height}px;overflow:hidden;background:${plan.look.background}}</style>`;
  await drawPages(monkrDir, [...pages, { html: backdrop, out: join(work, 'backdrop.png'), plain: true }], shape, plan.look.font);

  const shots = shotsOf(clip.scenes);
  const films = shots.map((_, k) => join(work, `s${k}.mp4`));
  // A 3D shot takes the whole machine, so they are drawn one after the other; flat scenes share it.
  await Promise.all(shots.map(async ([i], k) => {
    if (is3d(clip.scenes[i])) return;
    const { scene, ms } = parts[i];
    const project = join(work, `s${k}.monkr`), tracks = join(work, `s${k}.tracks.json`);
    await writeFile(project, JSON.stringify(await projectOf(scene, plan, shape, shotDir, platforms)));
    await writeFile(tracks, JSON.stringify(tracksOf(poses(scene.look, shape), ms)));
    await run(process.execPath, [join(monkrDir, 'bin/monkr.mjs'), 'animate', project, '--out', films[k], '--tracks', tracks, '--duration', String(ms), '--fps', String(FPS)], { maxBuffer: 1 << 26 });
    log(`  scene ${i + 1}/${n} (${(ms / 1000).toFixed(1)} s)`);
  }));
  for (const [k, scenes] of shots.entries()) {
    if (!is3d(clip.scenes[scenes[0]])) continue;
    const zero = cuts[scenes[0]].start;
    await drawShot({ scenes: scenes.map((i) => clip.scenes[i]), cuts: scenes.map((i) => ({ start: cuts[i].start - zero, end: cuts[i].end - zero })), hold: BLEND, plan, shape, size: SHAPES[shape], shotDir, monkrDir, out: films[k], fps: FPS });
    log(`  one 3D shot, ${scenes.length} scene(s)`);
  }

  await joinClip({ scenes: films, shots, pages, cuts, wav, out, shape, backdrop: join(work, 'backdrop.png'), transition: clip.transition });

  const stills = [];
  for (const [i, cut] of cuts.entries()) {
    const file = out.replace(/\.mp4$/, `-${i + 1}.jpg`);
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-ss', String((cut.end - 420) / 1000), '-i', out, '-frames:v', '1', '-q:v', '2', file]);
    stills.push(file);
  }
  return { file: out, stills, seconds: total / 1000, cuts, music };
}

/** Looks at the finished file, not at what was meant: length, size, sound, loudness and no black stretch. */
export function inspectClip(file, { shape, seconds }) {
  const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' }));
  const video = info.streams.find((s) => s.codec_type === 'video'), audio = info.streams.find((s) => s.codec_type === 'audio');
  const wrong = [];
  if (video?.width !== SHAPES[shape].width || video?.height !== SHAPES[shape].height) wrong.push(`is ${video?.width}x${video?.height}`);
  if (Math.abs(Number(info.format.duration) - seconds) > 0.3) wrong.push(`lasts ${info.format.duration} s, not ${seconds}`);
  if (!audio) wrong.push('has no sound');
  const heard = spawnText('ffmpeg', ['-hide_banner', '-i', file, '-af', 'ebur128', '-vf', 'blackdetect=d=0.3:pix_th=0.02', '-f', 'null', '-']);
  const loud = Number(/Integrated loudness:\s+I:\s+(-?[\d.]+)/.exec(heard)?.[1]);
  if (!(loud > -20 && loud < -10)) wrong.push(`loudness is ${loud} LUFS`);
  const black = /black_start:([\d.]+)/.exec(heard);
  if (black) wrong.push(`is black at ${black[1]} s`);
  return { wrong, loudness: loud, bytes: Number(info.format.size) };
}
function spawnText(cmd, args) { const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 26 }); return `${r.stdout}\n${r.stderr}`; }
