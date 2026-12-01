// Asset-pack handling in submit, against a fake ASC client (no network).
//   node --test lib/asc.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assetPackPlan, submitVersionForReview } from './asc.mjs';

// packs: [{ id, name, archived, versions: [{ id, version, state, platforms, release }] }]
function fakeApi({ packs = [], items = [], failVersionPosts = 0 } = {}) {
  const posts = [];
  const patches = [];
  let versionPostFailures = failVersionPosts;
  const get = async (path) => {
    if (path.includes('/backgroundAssets?')) {
      return { data: packs.map((p) => ({ id: p.id, attributes: { assetPackIdentifier: p.name, archived: !!p.archived } })) };
    }
    const m = path.match(/\/v1\/backgroundAssets\/([^/]+)\/versions/);
    if (m) {
      const p = packs.find((x) => x.id === m[1]);
      return {
        data: p.versions.map((v) => ({
          id: v.id,
          attributes: { version: String(v.version), state: v.state, platforms: v.platforms },
          relationships: { appStoreRelease: { data: { id: `rel-${v.id}` } } },
        })),
        included: p.versions.map((v) => ({ type: 'backgroundAssetVersionAppStoreReleases', id: `rel-${v.id}`, attributes: { state: v.release } })),
      };
    }
    if (path.startsWith('/v1/reviewSubmissions?')) return { data: [{ id: 'sub1', attributes: { state: 'READY_FOR_REVIEW' } }] };
    if (path.includes('/items')) return { data: items };
    throw new Error(`unexpected GET ${path}`);
  };
  return {
    posts, patches,
    get,
    post: async (path, body) => {
      const rel = body.data.relationships;
      if (rel.appStoreVersion && versionPostFailures > 0) {
        versionPostFailures--;
        throw new Error('ASC POST /v1/reviewSubmissionItems → 409 appStoreVersions with id \'1\' is not in valid state.');
      }
      posts.push({ path, body });
      return { data: {} };
    },
    patch: async (path, body) => { patches.push({ path, body }); return { data: { attributes: { state: 'WAITING_FOR_REVIEW' } } }; },
  };
}

const v = (id, version, release, extra = {}) => ({ id, version, release, state: 'COMPLETE', platforms: ['IOS'], ...extra });

test('attaches only the newest unreviewed version of each active pack', async () => {
  const api = fakeApi({ packs: [
    { id: 'alpha', name: 'alpha', versions: [v('alpha1', 1, 'PREPARE_FOR_SUBMISSION'), v('alpha2', 2, 'PREPARE_FOR_SUBMISSION')] },
    { id: 'beta', name: 'beta', versions: [v('beta1', 1, 'READY_FOR_DISTRIBUTION')] },
    { id: 'old', name: 'old', archived: true, versions: [v('old1', 1, 'PREPARE_FOR_SUBMISSION')] },
    { id: 'mac', name: 'mac-only', versions: [v('mac1', 1, 'PREPARE_FOR_SUBMISSION', { platforms: ['MAC_OS'] })] },
  ] });
  const plan = await assetPackPlan(api, 'app', 'IOS');
  assert.deepEqual(plan.attach.map((p) => p.id), ['alpha2']);
  assert.deepEqual(plan.settled.map((p) => p.id), ['beta1']);
  assert.deepEqual(plan.problems, []);
});

test('version numbers compare numerically, not as strings', async () => {
  const api = fakeApi({ packs: [{ id: 'p', name: 'p', versions: [v('p9', 9, 'READY_FOR_DISTRIBUTION'), v('p10', 10, 'PREPARE_FOR_SUBMISSION')] }] });
  assert.deepEqual((await assetPackPlan(api, 'app', 'IOS')).attach.map((p) => p.id), ['p10']);
});

test('a pack still processing, or in an unknown state, is a problem', async () => {
  const api = fakeApi({ packs: [
    { id: 'a', name: 'a', versions: [v('a1', 1, 'PREPARE_FOR_SUBMISSION', { state: 'PROCESSING' })] },
    { id: 'b', name: 'b', versions: [v('b1', 1, 'SOMETHING_NEW')] },
  ] });
  const plan = await assetPackPlan(api, 'app', 'IOS');
  assert.equal(plan.attach.length, 0);
  assert.equal(plan.problems.length, 2);
});

test('submit adds the version and every pack before submitting', async () => {
  const api = fakeApi();
  const packs = [{ id: 'alpha2', label: 'alpha v2' }, { id: 'gamma1', label: 'gamma v1' }];
  await submitVersionForReview(api, 'app', 'IOS', 'ver1', () => {}, { packs });
  const rels = api.posts.map((p) => Object.keys(p.body.data.relationships).find((k) => k !== 'reviewSubmission'));
  assert.deepEqual(rels, ['appStoreVersion', 'backgroundAssetVersion', 'backgroundAssetVersion']);
  assert.deepEqual(api.posts.slice(1).map((p) => p.body.data.relationships.backgroundAssetVersion.data.id), ['alpha2', 'gamma1']);
  assert.equal(api.patches.length, 1);
});

test('items already on the submission are not added twice; REMOVED ones are', async () => {
  const api = fakeApi({ items: [
    { attributes: { state: 'READY_FOR_REVIEW' }, relationships: { appStoreVersion: { data: { id: 'ver1' } } } },
    { attributes: { state: 'READY_FOR_REVIEW' }, relationships: { backgroundAssetVersion: { data: { id: 'alpha2' } } } },
    { attributes: { state: 'REMOVED' }, relationships: { backgroundAssetVersion: { data: { id: 'gamma1' } } } },
  ] });
  await submitVersionForReview(api, 'app', 'IOS', 'ver1', () => {}, { packs: [{ id: 'alpha2', label: 'alpha v2' }, { id: 'gamma1', label: 'gamma v1' }] });
  assert.deepEqual(api.posts.map((p) => p.body.data.relationships.backgroundAssetVersion?.data.id), ['gamma1']);
});

test('the post-cancel "not in valid state" 409 is retried', async () => {
  const api = fakeApi({ failVersionPosts: 1 });
  await submitVersionForReview(api, 'app', 'IOS', 'ver1', () => {}, { retryDelayMs: 0 });
  assert.equal(api.posts.length, 1);
  assert.equal(api.patches.length, 1);
});

// --cancel-stuck against a fake that behaves like ASC can: the canceled
// submission leaves the open set at once but sits in
// CANCELING, holding the version, and the item POST 409s with the real cause
// only in meta.associatedErrors.
function partOfAnother(subId) {
  const e = new Error("ASC POST /v1/reviewSubmissionItems → 409 appStoreVersions with id '100000001' is not in valid state.: This resource cannot be reviewed");
  e.status = 409;
  e.associated = [{ code: 'ITEM_PART_OF_ANOTHER_SUBMISSION', detail: `appStoreVersions with id 100000001 was already added to another reviewSubmission with id ${subId}` }];
  e.codes = ['STATE_ERROR.ENTITY_STATE_INVALID', 'STATE_ERROR.ITEM_PART_OF_ANOTHER_SUBMISSION'];
  return e;
}

function cancelFake({ cancelingReads = 0, heldPosts = 0, holder = 'old' } = {}) {
  let canceled = false, created = false, oldReads = 0, held = heldPosts;
  const calls = { versionPosts: 0, oldStateReads: 0, patches: [] };
  return {
    calls,
    get: async (path) => {
      if (path.startsWith('/v1/reviewSubmissions?')) {
        const open = [];
        if (!canceled) open.push({ id: 'old', attributes: { state: 'UNRESOLVED_ISSUES' } });
        if (created) open.push({ id: 'new', attributes: { state: 'READY_FOR_REVIEW' } });
        return { data: open };
      }
      if (path.startsWith('/v1/reviewSubmissions/old?')) {
        calls.oldStateReads++;
        return { data: { attributes: { state: oldReads++ < cancelingReads ? 'CANCELING' : 'COMPLETE' } } };
      }
      if (path.includes('/items')) return { data: [] };
      throw new Error(`unexpected GET ${path}`);
    },
    post: async (path) => {
      if (path === '/v1/reviewSubmissions') { created = true; return { data: { id: 'new', attributes: { state: 'READY_FOR_REVIEW' } } }; }
      calls.versionPosts++;
      if (held > 0) { held--; throw partOfAnother(holder); }
      return { data: {} };
    },
    patch: async (path, body) => {
      if (body.data.attributes.canceled) { canceled = true; return {}; }
      calls.patches.push(path);
      return { data: {} };
    },
  };
}

const fast = { cancelStuck: true, retryDelayMs: 0, pollDelayMs: 0 };

test('cancel-stuck waits for the canceled submission to reach COMPLETE before adding', async () => {
  const api = cancelFake({ cancelingReads: 5 });
  const id = await submitVersionForReview(api, 'app', 'IOS', 'ver1', () => {}, fast);
  assert.equal(id, 'new');
  assert.equal(api.calls.oldStateReads, 6);
  assert.equal(api.calls.versionPosts, 1);
  assert.deepEqual(api.calls.patches, ['/v1/reviewSubmissions/new']);
});

test('a version still held by the submission this run canceled is retried past the short budget', async () => {
  const api = cancelFake({ heldPosts: 6 });
  await submitVersionForReview(api, 'app', 'IOS', 'ver1', () => {}, fast);
  assert.equal(api.calls.versionPosts, 7);
  assert.deepEqual(api.calls.patches, ['/v1/reviewSubmissions/new']);
});

test('a version held by some other submission fails at once, naming it', async () => {
  const api = cancelFake({ heldPosts: 99, holder: 'live-review' });
  await assert.rejects(
    submitVersionForReview(api, 'app', 'IOS', 'ver1', () => {}, fast),
    (e) => /could not add this version/.test(e.message) && e.stuckSubmissionId === 'new',
  );
  assert.equal(api.calls.versionPosts, 1);
  assert.deepEqual(api.calls.patches, []);
});
