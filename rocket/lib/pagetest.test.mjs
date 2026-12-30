// Page tests against a stand-in for App Store Connect (no network).
//   node --test lib/pagetest.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putFirst, planReorder, createReorderTest, submitTest, setStarted } from './pagetest.mjs';

const shot = (n) => ({ id: `s${n}`, attributes: { fileName: `${n}.png`, imageAsset: { templateUrl: `https://cdn/${n}/{w}x{h}bb.{f}`, width: 10, height: 20 } } });
function fake({ open = [], failOn = null } = {}) {
  const calls = []; let id = 0;
  const say = (m, p, b) => { calls.push({ m, p, b }); };
  return {
    calls,
    get: async (p) => {
      if (p.includes('/appStoreVersionLocalizations?')) return { data: [{ id: 'en', attributes: { locale: 'en-US' } }, { id: 'de', attributes: { locale: 'de-DE' } }] };
      if (p.includes('/en/appScreenshotSets')) return { data: [{ id: 'setA', attributes: { screenshotDisplayType: 'APP_IPHONE_67' } }] };
      if (p.includes('/de/appScreenshotSets')) return { data: [{ id: 'setB', attributes: { screenshotDisplayType: 'APP_IPHONE_67' } }] };
      if (p.includes('/setA/')) return { data: [1, 2, 3, 4].map(shot) };
      if (p.includes('/setB/')) return { data: [1, 2].map(shot) };
      if (p.startsWith('/v1/reviewSubmissions?')) return { data: open };
      if (p.startsWith('/v2/appStoreVersionExperiments/')) return { data: { attributes: { state: 'x', startDate: '2027-01-20' } } };
      throw new Error(`unexpected GET ${p}`);
    },
    post: async (p, b) => { say('POST', p, b); if (failOn && p.includes(failOn)) throw new Error('refused'); return { data: { id: `n${++id}`, attributes: { uploadOperations: [{ url: 'https://up', method: 'PUT', offset: 0, length: 3, requestHeaders: [] }] } } }; },
    patch: async (p, b) => { say('PATCH', p, b); return {}; },
    del: async (p) => { say('DELETE', p); return {}; },
  };
}
const net = async (url) => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode(String(url).slice(12, 15)).buffer });

test('the chosen picture goes first and the rest keep their order', () => {
  assert.deepEqual(putFirst(['a', 'b', 'c', 'd'], 4), ['d', 'a', 'b', 'c']);
});

test('a language with too few pictures stays out of the test', async () => {
  const r = await planReorder(fake(), 'v', { first: 4 });
  assert.deepEqual(r.plan.map((p) => [p.locale, p.screenshots.map((s) => s.id)]), [['en-US', ['s4', 's1', 's2', 's3']]]);
  assert.deepEqual(r.skipped, ['de-DE APP_IPHONE_67: 2 pictures']);
  await assert.rejects(planReorder(fake(), 'v', { first: 1 }), /2 or more/);
});

test('the draft holds the same pictures in the new order, and is neither submitted nor started', async () => {
  const api = fake(), { plan } = await planReorder(api, 'v', { first: 4 });
  await createReorderTest(api, { appId: 'app', name: 'Order', plan }, { net });
  assert.equal(api.calls[0].p, '/v2/appStoreVersionExperiments');
  assert.equal(api.calls[0].b.data.attributes.trafficProportion, 50);
  assert.deepEqual(api.calls.filter((c) => c.p === '/v1/appScreenshots').map((c) => c.b.data.attributes.fileName), ['4.png', '1.png', '2.png', '3.png']);
  assert.ok(!api.calls.some((c) => c.p.includes('reviewSubmission') || c.b?.data?.attributes?.started));
});

test('a failure half way deletes the draft', async () => {
  const api = fake({ failOn: 'TreatmentLocalizations' }), { plan } = await planReorder(api, 'v', { first: 2 });
  await assert.rejects(createReorderTest(api, { appId: 'app', name: 'Order', plan }, { net }), /refused/);
  assert.equal(api.calls.at(-1).m, 'DELETE');
});

test('it never joins or disturbs a submission that is already with App Review', async () => {
  const busy = fake({ open: [{ id: 'r', attributes: { state: 'WAITING_FOR_REVIEW' } }] });
  await assert.rejects(submitTest(busy, { appId: 'app', testId: 't' }), /WAITING_FOR_REVIEW/);
  assert.equal(busy.calls.length, 0);
  const free = fake(); await submitTest(free, { appId: 'app', testId: 't' });
  assert.equal(free.calls[1].b.data.relationships.appStoreVersionExperimentV2.data.id, 't');
  assert.equal(free.calls.at(-1).b.data.attributes.submitted, true);
});

test('starting is one switch, read back from Apple', async () => {
  const api = fake(); const a = await setStarted(api, 't', true, { waitMs: 0 });
  assert.equal(api.calls[0].b.data.attributes.started, true); assert.equal(a.startDate, '2027-01-20');
});
