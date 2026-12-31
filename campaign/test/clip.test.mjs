// The join is run for real where ffmpeg is installed: two scenes, words, a backdrop and a tone, then the finished file is looked at.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectClip, joinClip } from '../lib/clip.mjs';

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args]);
test('scenes made at different clocks join into one clip with sound and no black', { skip: spawnSync('ffmpeg', ['-version']).error ? 'ffmpeg is not installed' : false }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = (name) => join(dir, name);
  ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=1080x1350:r=30', '-t', '1.26', '-video_track_timescale', '15360', at('a.mp4'));
  ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:s=1080x1350:r=25', '-t', '1.26', at('b.mp4'));
  ffmpeg('-f', 'lavfi', '-i', 'color=c=purple:s=1080x1350', '-frames:v', '1', at('back.png'));
  ffmpeg('-f', 'lavfi', '-i', 'color=c=white@0.0:s=1080x1350,format=rgba', '-frames:v', '1', at('words.png'));
  ffmpeg('-f', 'lavfi', '-i', 'sine=f=440:d=5,volume=0dB', at('tone.wav'));
  await joinClip({ scenes: [at('a.mp4'), at('b.mp4')], pages: [{ out: at('words.png'), i: 0, k: 0 }, { out: at('words.png'), i: 2, k: 0 }], cuts: [{ start: 0, end: 1000 }, { start: 1000, end: 2000 }], wav: at('tone.wav'), out: at('out.mp4'), shape: 'feed', backdrop: at('back.png') });
  assert.deepEqual(inspectClip(at('out.mp4'), { shape: 'feed', seconds: 5 }).wrong.filter((w) => !/loudness/.test(w)), []);
  assert.match(inspectClip(at('out.mp4'), { shape: 'tall', seconds: 9 }).wrong.join(), /1080x1350.*lasts/);
});
