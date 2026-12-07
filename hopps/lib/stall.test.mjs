import test from 'node:test';
import assert from 'node:assert/strict';
import { Imap } from './imap.mjs';
import { withLimit } from './scheduler.mjs';

test('an IMAP command on a closed connection fails instead of hanging', async () => {
  const im = new Imap({ host: 'unused' });
  im.sock = { destroyed: true, write() {}, end() {} };
  await assert.rejects(im.cmd('NOOP'), /connection closed/);
  await im.logout();
});

test('a collector that never settles is given up on', async () => {
  await assert.rejects(withLimit(new Promise(() => {}), 20), /gave up/);
  assert.equal(await withLimit(Promise.resolve('ok'), 1000), 'ok');
});
