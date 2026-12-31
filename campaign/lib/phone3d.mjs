// Real 3D phones: Monkr's own phone models and studio light, drawn in the browser Monkr already uses, so a release's
// clips need no Mac. Scenes that follow each other are one shot: the phone spins on the beat and comes round with the next screen.
import { readFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { extname, join } from 'node:path';

/** The plain phone: Monkr's body with no maker's details on it. */
export const FRAME = 'phone-3d';
export const is3d = (scene) => scene.shots.length > 0 && scene.shots.every((s) => s.frame === FRAME);

const OFF = { x: 135, ty: 95, rot: 14 };
/** Where the phones rest in a scene. x and y in percent of the canvas, size 1 = 518 px wide, angles in degrees. */
export function restOf(look, shape, turn = 1) {
  const tall = shape === 'tall';
  if (look === 'phones') return [
    { x: 29, y: tall ? 62 : 65, size: tall ? 0.94 : 0.74, tx: 5, ty: 24, rot: -5, to: { ty: 10, y: tall ? 60.5 : 63.5 } },
    { x: 71, y: tall ? 66 : 69, size: tall ? 0.94 : 0.74, tx: 5, ty: -24, rot: 5, to: { ty: -10, y: tall ? 67.5 : 70.5 } },
  ];
  // On its side, for what is watched that way: the long way of the phone runs across.
  if (look === 'phone-wide') return [{ x: 50, y: tall ? 60 : 63, size: 0.93, tx: 7, ty: -16 * turn, rot: -90, to: { ty: 14 * turn, size: 0.96 } }];
  return [{ x: 50, y: tall ? 64.5 : 65.5, size: tall ? 1.13 : 0.83, tx: 8, ty: -26 * turn, rot: 0, to: { tx: 3, ty: 15 * turn, size: tall ? 1.17 : 0.86 } }];
}

const lerp = (a, b, p) => a + (b - a) * p;
const mix = (a, b, p) => Object.fromEntries(['x', 'y', 'size', 'tx', 'ty', 'rot'].map((k) => [k, lerp(a[k], b[k], p)]));
const smooth = (p) => p * p * (3 - 2 * p);
/** Quick away, a touch past its mark, then back: how a hand would turn it. */
const settle = (p) => { const c = 1.15, q = p - 1; return 1 + (c + 1) * q ** 3 + c * q ** 2; };
/** A whole turn: off quickly, in gently, never a jump. */
const whirl = (p) => smooth(p ** 0.75);
const SPIN = 900;

/** What each phone does at one moment: its pose and which scene's screen it shows. `cuts` are the scenes' start and end in ms. */
export function phonesAt(ms, scenes, cuts, shape) {
  const i = Math.max(0, cuts.findIndex((c) => ms < c.end));
  const at = ms < cuts.at(-1).end ? i : cuts.length - 1;
  const rests = scenes.map((s, k) => restOf(s.look, shape, k % 2 ? -1 : 1));
  const drifted = (k, slot, t) => { const r = rests[k][slot]; return mix(r, { ...r, ...r.to }, Math.min(1, Math.max(0, (t - cuts[k].start) / (cuts[k].end - cuts[k].start)))); };
  const here = cuts[at], p = Math.min(1, (ms - here.start) / SPIN);
  const out = [];
  for (const slot of [0, 1]) {
    const now = rests[at][slot] && drifted(at, slot, ms);
    const old = at > 0 && rests[at - 1][slot] && drifted(at - 1, slot, here.start);
    if (at === 0 && now) {
      // It is there from the first picture on, already turning in: a feed shows that picture before the clip plays.
      const q = settle(Math.min(1, ms / 900));
      out.push({ scene: 0, slot, pose: { ...now, ty: lerp(now.ty + (slot ? -58 : 58) * -1, now.ty, q), size: lerp(now.size * 0.93, now.size, q) } });
    } else if (now && old) {
      const q = whirl(p), pose = mix(old, now, smooth(p));
      pose.ty = lerp(old.ty, now.ty + 360 * (slot ? -1 : 1), q);
      const facing = Math.cos((pose.ty * Math.PI) / 180);
      const turned = pose.ty - old.ty;
      out.push({ scene: Math.abs(turned) > 180 || (Math.abs(turned) > 90 && facing <= 0) ? at : at - 1, slot, pose });
    } else if (now) {
      const from = { ...now, ...OFF, ty: now.ty + 150 };
      out.push({ scene: at, slot, pose: mix(from, now, settle(p)) });
    } else if (old && p < 1) {
      out.push({ scene: at - 1, slot, pose: mix(old, { ...old, ...OFF, ty: old.ty + 110 }, p * p) });
    }
  }
  return out;
}

const dataUrl = async (path) => `data:image/${extname(path).slice(1).replace('jpg', 'jpeg')};base64,${(await readFile(path)).toString('base64')}`;
const metalOf = (color) => ({ silver: '#dcdcdc', black: '#3b3a3d', graphite: '#55565b' })[color] ?? (/^#[0-9a-f]{6}$/i.test(color ?? '') ? color : '#dcdcdc');

/** One page that can draw any moment of the shot. Everything it needs is in it: the model, the light, the screens. */
export function shotPage({ width, height, background, look, model, bin, screens }) {
  return `<!doctype html><meta charset="utf-8"><style>*{margin:0}body{width:${width}px;height:${height}px;overflow:hidden;background:${background}}
canvas{position:absolute;inset:0;width:${width}px;height:${height}px}#d{top:34px;opacity:.5}</style><canvas id="d" width="${width / 8}" height="${height / 8}"></canvas><canvas id="c" width="${width}" height="${height}"></canvas>
<script>
const gl=c.getContext('webgl2',{antialias:true,alpha:true,preserveDrawingBuffer:true});
const VS=\`#version 300 es
precision highp float;invariant gl_Position;uniform mat3 turn;uniform mat2 place;uniform float unit,perMM,lens;uniform vec2 center,canvas;
in vec3 pos;in vec3 normal;in vec2 mats;in vec2 uv;out vec3 vN;out vec3 vEye;out vec2 vUV;out float vShade;flat out float vMat;
void main(){vec3 p=turn*(pos*unit*perMM);float w=1.0-p.z/lens;vec2 q=place*p.xy+center*w;
gl_Position=vec4(q.x/canvas.x*2.0-w,w-q.y/canvas.y*2.0,2.0*(1000.0-p.z)*0.00055-w,w);
vec3 n=turn*normal;vN=vec3(n.x,-n.y,n.z);vEye=vec3(-p.x,p.y,lens-p.z);vUV=uv;vShade=mats.y;vMat=mats.x*255.0;}\`;
const FS=\`#version 300 es
precision highp float;precision highp int;
\`+${JSON.stringify(look).replace(/</g, '\\u003c')}+\`
in vec3 vN;in vec3 vEye;in vec2 vUV;in float vShade;flat in float vMat;out vec4 frag;uniform sampler2D shot;uniform vec2 cover;uniform mat2 way;uniform vec3 metal;uniform float gloss,glare;
void main(){StudioLook k;k.metal=metal;k.back=metal;k.ring=metal;k.band=metal;k.gloss=gloss;k.reflect=glare;frag=studioShade(vMat,vN,vEye,vUV,vShade,texture(shot,way*(vUV-0.5)*cover+0.5).rgb,k);}\`;
// First only how far away everything is, then the light, once for each point that is really seen: the light is the slow part.
const NONE=\`#version 300 es
precision mediump float;out vec4 frag;void main(){frag=vec4(0);}\`;
const link=fs=>{const pr=gl.createProgram();for(const[t,s]of[[gl.VERTEX_SHADER,VS],[gl.FRAGMENT_SHADER,fs]]){const h=gl.createShader(t);gl.shaderSource(h,s);gl.compileShader(h);if(!gl.getShaderParameter(h,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(h));gl.attachShader(pr,h)}
 ['pos','mats','normal','uv'].forEach((n,i)=>gl.bindAttribLocation(pr,i,n));gl.linkProgram(pr);if(!gl.getProgramParameter(pr,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(pr));return pr};
const far=link(NONE),lit=link(FS),U=n=>gl.getUniformLocation(now,n);let now=lit;
const m=${JSON.stringify(model)},bin=Uint8Array.from(atob("${bin}"),x=>x.charCodeAt(0));
gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ARRAY_BUFFER,bin.subarray(0,m.vertexCount*16),gl.STATIC_DRAW);
for(const[a,k,t,nm,o]of[[0,3,gl.SHORT,false,0],[1,2,gl.UNSIGNED_BYTE,true,6],[2,3,gl.BYTE,true,8],[3,2,gl.UNSIGNED_SHORT,true,12]]){gl.enableVertexAttribArray(a);gl.vertexAttribPointer(a,k,t,nm,16,o)}
gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,gl.createBuffer());gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,bin.subarray(m.vertexCount*16),gl.STATIC_DRAW);
gl.enable(gl.DEPTH_TEST);const aniso=gl.getExtension('EXT_texture_filter_anisotropic');
const lin=h=>[1,3,5].map(i=>(parseInt(h.slice(i,i+2),16)/255)**2.2),SCREENS=${JSON.stringify(screens)};
window.ready=Promise.all(SCREENS.map(async s=>{const im=new Image();im.src=s.src;await im.decode();const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,t);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,im);gl.generateMipmap(gl.TEXTURE_2D);
 gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
 if(aniso)gl.texParameterf(gl.TEXTURE_2D,aniso.TEXTURE_MAX_ANISOTROPY_EXT,8);s.tex=t;s.wide=im.width>im.height;s.aspect=s.wide?im.height/im.width:im.width/im.height}));
window.draw=list=>{gl.colorMask(true,true,true,true);const W=c.width,H=c.height,R=Math.PI/180,k=7.2;gl.viewport(0,0,W,H);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT);
 for(const{screen,pose}of list){const s=SCREENS[screen],a=pose.tx*R,b=pose.ty*R,r=pose.rot*R,ca=Math.cos(a),sa=Math.sin(a),cb=Math.cos(b),sb=Math.sin(b),z=pose.size*W/${width},q=m.screenAspect,ta=s.aspect;
 gl.clear(gl.DEPTH_BUFFER_BIT);for(now of[far,lit]){gl.useProgram(now);gl.colorMask(now===lit,now===lit,now===lit,now===lit);gl.depthFunc(now===lit?gl.LEQUAL:gl.LESS);gl.uniformMatrix3fv(U('turn'),false,[cb,sa*sb,-ca*sb,0,ca,sa,sb,-sa*cb,ca*cb]);
 gl.uniformMatrix2fv(U('place'),false,[z*Math.cos(r),z*Math.sin(r),-z*Math.sin(r),z*Math.cos(r)]);
 gl.uniform1f(U('unit'),${model.unit});gl.uniform1f(U('perMM'),k);gl.uniform1f(U('lens'),1700);gl.uniform2f(U('center'),W*pose.x/100,H*pose.y/100);gl.uniform2f(U('canvas'),W,H);
 gl.uniform3fv(U('metal'),lin(s.metal));gl.uniform1f(U('gloss'),0.35);gl.uniform1f(U('glare'),0.32);
 // A picture lying on its side is stood up in the phone, which is itself turned on its side.
 const cx=ta>q?q/ta:1,cy=ta>q?1:ta/q;gl.uniform2f(U('cover'),s.wide?cy:cx,s.wide?cx:cy);gl.uniformMatrix2fv(U('way'),false,s.wide?[0,-1,1,0]:[1,0,0,1]);
 gl.bindTexture(gl.TEXTURE_2D,s.tex);gl.drawElements(gl.TRIANGLES,m.indexCount,gl.UNSIGNED_SHORT,0)}}
 // Its shadow, drawn small and soft, because a wide blur at full size takes longer than the phone.
 const q=d.getContext('2d');q.globalCompositeOperation='copy';q.filter='blur(4.8px)';q.drawImage(c,0,0,d.width,d.height);q.filter='none';q.globalCompositeOperation='source-in';q.fillStyle='#000';q.fillRect(0,0,d.width,d.height)};
</script>`;
}

/** Draws scenes that follow each other as one shot. `cuts` start at 0 for this shot; `hold` keeps it running for the handover. */
export async function drawShot({ scenes, cuts, hold, plan, shape, size, shotDir, monkrDir, out, fps = 30 }) {
  const at = join(monkrDir, 'apple/Sources/MonkrKit/Resources');
  const index = JSON.parse(await readFile(join(at, 'phones3d.json'), 'utf8')), all = await readFile(join(at, 'phones3d.bin'));
  const found = index.models.find((m) => m.device === 'iphone-18-pro' && m.body === 'neutral');
  if (!found) throw new Error('this Monkr has no 3D phones');
  const bin = Buffer.concat([all.subarray(found.vertexOffset, found.vertexOffset + found.vertexCount * 16), all.subarray(found.indexOffset, found.indexOffset + found.indexCount * 2)]).toString('base64');
  const screens = [], where = [];
  for (const scene of scenes) where.push(await Promise.all(scene.shots.map(async (s) => screens.push({ src: await dataUrl(join(shotDir, s.src)), metal: metalOf(s.color ?? plan.look.phone) }) - 1)));
  const html = shotPage({ ...size, background: plan.look.background, look: await readFile(join(at, 'phone-studio.txt'), 'utf8'), model: { vertexCount: found.vertexCount, indexCount: found.indexCount, screenAspect: found.screenAspect, unit: index.unit }, bin, screens });

  const { createRequire } = await import('node:module');
  const { chromium } = createRequire(join(monkrDir, 'package.json'))('playwright');
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  try {
    const page = await browser.newPage({ viewport: size });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.setContent(html);
    await page.evaluate(() => window.ready);
    if (errors.length) throw new Error(`the 3D phone could not be set up: ${errors[0]}`);
    const frame = async (ms) => {
      await page.evaluate((l) => window.draw(l), phonesAt(ms, scenes, cuts, shape).map((x) => ({ screen: where[x.scene][x.slot] ?? where[x.scene][0], pose: x.pose })));
      return page.screenshot({ type: 'jpeg', quality: 96 });
    };
    const total = cuts.at(-1).end + hold;
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', '-', '-c:v', 'libx264', '-preset', 'fast', '-crf', '12', '-pix_fmt', 'yuv420p', out], { stdio: ['pipe', 'inherit', 'inherit'] });
    const done = once(ff, 'close');
    const began = Date.now(), frames = Math.ceil((total / 1000) * fps);
    for (let f = 0; f < frames; f++) if (!ff.stdin.write(await frame((f / fps) * 1000))) await once(ff.stdin, 'drain');
    ff.stdin.end();
    const [code] = await done;
    if (code) throw new Error(`ffmpeg ended with ${code}`);
    console.log(`  3D: ${frames} pictures, ${((Date.now() - began) / frames).toFixed(0)} ms each`);
  } finally { await browser.close(); }
}
