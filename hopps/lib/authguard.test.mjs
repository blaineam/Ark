// A refused login pauses its collector until the password changes — no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isAuthRefusal, fingerprint, isPaused } from './authguard.mjs';

test('server refusals count, network trouble does not', () => {
  assert.ok(isAuthRefusal('IMAP: h2 NO [AUTHENTICATIONFAILED] Invalid credentials'));
  assert.ok(isAuthRefusal('IMAP: h2 NO LOGIN …'));
  assert.ok(isAuthRefusal('IMAP: h2 BAD LOGIN …'));
  assert.ok(!isAuthRefusal('IMAP connection closed'));
  assert.ok(!isAuthRefusal('connect ETIMEDOUT 17.0.0.1:993'));
  assert.ok(!isAuthRefusal('getaddrinfo ENOTFOUND imap.mail.me.com'));
  assert.ok(!isAuthRefusal(undefined));
});

test('a temporary server-side NO is not a refused password', () => {
  assert.ok(!isAuthRefusal('IMAP: h1 NO [UNAVAILABLE] Service temporarily unavailable'));
  for (const code of ['INUSE', 'SERVERBUG', 'LIMIT']) assert.ok(!isAuthRefusal(`IMAP: h1 NO [${code}] try later`), code);
  // The code only counts where the server puts it, and a real refusal still pauses.
  assert.ok(isAuthRefusal('IMAP: h1 NO [AUTHENTICATIONFAILED] Authentication Failed'));
  assert.ok(isAuthRefusal('IMAP: h1 NO [AUTHORIZATIONFAILED] not allowed'));
  assert.ok(isAuthRefusal('IMAP: h1 NO bad password for [UNAVAILABLE]'));
});

test('paused only for the exact refused password', () => {
  const rec = fingerprint('a@b.c', 'old-pass');
  assert.ok(isPaused(rec, 'a@b.c', 'old-pass'));
  assert.ok(!isPaused(rec, 'a@b.c', 'new-pass'));
  assert.ok(!isPaused(rec, 'other@b.c', 'old-pass'));
  assert.ok(!isPaused(null, 'a@b.c', 'old-pass'));
  assert.ok(!rec.includes('old-pass'));
});

test('values recorded before scrypt still pause, and the new value is not a fast hash', () => {
  const legacy = createHash('sha256').update('hopps-authguard\0a@b.c\0old-pass').digest('hex').slice(0, 24);
  assert.ok(isPaused(legacy, 'a@b.c', 'old-pass'));
  assert.ok(!isPaused(legacy, 'a@b.c', 'new-pass'));
  assert.match(fingerprint('a@b.c', 'old-pass'), /^s1:[0-9a-f]{48}$/);
});
