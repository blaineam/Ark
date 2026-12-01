// Google Play review status comes from the public listing's current version (no API exposes it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { playListingVersion } from './collectors/review.mjs';

const page = (body, ok = true) => async () => ({ ok, text: async () => body });

test('reads the current version from the listing data blob', async () => {
  assert.equal(await playListingVersion('x', page('foo,[[["1.8.11"]],[[[36,"8.0"]]]] bar')), '1.8.11');
});
test('two-part versions count too', async () => {
  assert.equal(await playListingVersion('x', page('[[["2.0"]]')), '2.0');
});
test('no version on the page (or an error page) is unknown, never a change', async () => {
  assert.equal(await playListingVersion('x', page('<html>Varies with device</html>')), null);
  assert.equal(await playListingVersion('x', page('', false)), null);
});
test('a listing that does not exist yet (first release in review) reads as unpublished', async () => {
  const notFound = async () => ({ ok: false, status: 404, text: async () => '' });
  assert.equal(await playListingVersion('x', notFound), 'unpublished');
  const err = async () => ({ ok: false, status: 503, text: async () => '' });
  assert.equal(await playListingVersion('x', err), null);
});
