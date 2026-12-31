import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRAME, is3d, phonesAt, restOf } from '../lib/phone3d.mjs';
import { shotsOf } from '../lib/clip.mjs';

const shot = { src: 'a.jpg', frame: FRAME };
const S = [{ look: 'phone', shots: [shot] }, { look: 'phones', shots: [shot, shot] }, { look: 'phone', shots: [shot] }];
const cuts = [{ start: 0, end: 3000 }, { start: 3000, end: 5000 }, { start: 5000, end: 7000 }];

test('3D scenes that follow each other are one shot, and a flat one stands between', () => {
  const flat = { look: 'laptop', shots: [{ src: 'b.jpg', frame: 'pc-laptop' }] };
  assert.equal(is3d(flat), false);
  assert.deepEqual(shotsOf(S), [[0, 1, 2]]);
  assert.deepEqual(shotsOf([S[0], flat, S[1], S[2]]), [[0], [1], [2, 3]]);
});

test('the phone is in the picture from the start, and always lands facing the viewer', () => {
  const first = phonesAt(0, S, cuts, 'feed');
  assert.equal(first.length, 1);
  assert.equal(first[0].pose.x, 50);
  for (const ms of [1500, 4500, 6500, 7200]) for (const p of phonesAt(ms, S, cuts, 'tall')) assert.ok(Math.cos((p.pose.ty * Math.PI) / 180) > 0.85, `${ms}: ${p.pose.ty}`);
});

test('a new screen appears only while the phone faces away', () => {
  let last = null;
  for (let ms = 2990; ms < 3900; ms += 5) {
    const p = phonesAt(ms, S, cuts, 'feed').find((x) => x.slot === 0);
    if (last && p.scene !== last.scene) assert.ok(Math.cos((p.pose.ty * Math.PI) / 180) <= 0.05 || Math.cos((last.pose.ty * Math.PI) / 180) <= 0.05, `swapped at ${p.pose.ty}`);
    last = p;
  }
  assert.equal(last.scene, 1);
});

test('nothing jumps between two pictures, cuts included', () => {
  for (const shape of ['tall', 'feed']) {
    let last = null;
    for (let ms = 0; ms < 7200; ms += 1000 / 30) {
      const p = phonesAt(ms, S, cuts, shape).find((x) => x.slot === 0);
      if (last) { assert.ok(Math.abs(p.pose.x - last.pose.x) < 4, `${ms}`); const d = (((p.pose.ty - last.pose.ty) % 360) + 540) % 360 - 180; assert.ok(Math.abs(d) < 48, `${ms}: ${d}`); }
      last = p;
    }
  }
});

test('every 3D look has a place for its phones', () => { for (const l of ['phone', 'phones', 'phone-wide']) assert.ok(restOf(l, 'tall').length); });
