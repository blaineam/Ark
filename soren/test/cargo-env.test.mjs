import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cargoEnv } from '../lib/runners.mjs';

const bin = join(homedir(), '.cargo', 'bin');

test('cargoEnv: unix puts rustup first with a colon', () => {
  assert.equal(cargoEnv({ PATH: '/usr/bin' }, 'linux').PATH, `${bin}:/usr/bin`);
});

test('cargoEnv: windows uses a semicolon and leaves exactly one PATH variable', () => {
  const env = cargoEnv({ Path: 'C:\\Windows;C:\\Tools' }, 'win32');
  assert.equal(env.PATH, `${bin};C:\\Windows;C:\\Tools`);
  assert.deepEqual(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH'), ['PATH']);
});

test('cargoEnv: an explicit RUSTC wins and the input is not changed', () => {
  const base = { PATH: '/usr/bin', RUSTC: '/opt/rustc' };
  assert.equal(cargoEnv(base, 'linux').RUSTC, '/opt/rustc');
  assert.equal(base.PATH, '/usr/bin');
});
