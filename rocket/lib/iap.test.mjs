// IAP + subscription pricing against a fake ASC client (no network).
//   node --test lib/iap.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  listProducts, matchProduct, readIapSchedule, iapCurrentPrice, iapManualOverrides, findIapPricePoint,
  setIapBasePrice, readSubscriptionPrices, subEqualizedPoints, planSubscriptionChange, createSubscriptionPrice, inEffect,
} from './iap.mjs';

function fakeApi(routes) {
  const posts = [];
  return {
    posts,
    get: async (path) => {
      for (const [re, body] of routes) if (re.test(path)) return typeof body === 'function' ? body(path) : body;
      throw new Error(`unexpected GET ${path}`);
    },
    post: async (path, body) => { posts.push({ path, body }); return { data: {} }; },
  };
}

test('lists IAPs and subscriptions, following pagination', async () => {
  const api = fakeApi([
    [/inAppPurchasesV2\?limit/, (p) => p.includes('cursor=2')
      ? { data: [{ id: 'i2', attributes: { productId: 'com.x.App.tip', name: 'Tip', inAppPurchaseType: 'CONSUMABLE', state: 'APPROVED' } }] }
      : { data: [{ id: 'i1', attributes: { productId: 'com.x.App.lifetime', name: 'Lifetime Access', inAppPurchaseType: 'NON_CONSUMABLE', state: 'APPROVED' } }], links: { next: 'https://api.appstoreconnect.apple.com/v1/apps/1/inAppPurchasesV2?limit=200&cursor=2' } }],
    [/subscriptionGroups\?limit/, { data: [{ id: 'g1', attributes: { referenceName: 'Pro' } }] }],
    [/subscriptionGroups\/g1\/subscriptions/, { data: [
      { id: 's1', attributes: { productId: 'com.x.App.monthly', name: 'Monthly', subscriptionPeriod: 'ONE_MONTH', state: 'APPROVED' } },
      { id: 's2', attributes: { productId: 'com.x.App.yearly', name: 'Yearly', subscriptionPeriod: 'ONE_YEAR', state: 'APPROVED' } },
    ] }],
  ]);
  const products = await listProducts(api, '1');
  assert.deepEqual(products.map((p) => [p.kind, p.id]), [['iap', 'i1'], ['iap', 'i2'], ['sub', 's1'], ['sub', 's2']]);
  assert.equal(matchProduct(products, 'lifetime').id, 'i1');
  assert.equal(matchProduct(products, 'com.x.App.yearly').id, 's2');
  assert.equal(matchProduct(products, 'Monthly').id, 's1');
  assert.equal(matchProduct(products, 'nope'), null);
  assert.throws(() => matchProduct(products, 'ly'), /matches 2 products/);
});

test('reads the IAP base price in effect and spots manual overrides', async () => {
  const api = fakeApi([
    [/iapPriceSchedule/, { data: { id: 'sch1', relationships: { baseTerritory: { data: { id: 'USA' } } } } }],
    [/manualPrices/, {
      data: [
        { id: 'm1', attributes: { startDate: null, endDate: null }, relationships: { territory: { data: { id: 'USA' } }, inAppPurchasePricePoint: { data: { id: 'pp99' } } } },
        { id: 'm2', attributes: { startDate: null }, relationships: { territory: { data: { id: 'JPN' } }, inAppPurchasePricePoint: { data: { id: 'ppj' } } } },
      ],
      included: [
        { type: 'inAppPurchasePricePoints', id: 'pp99', attributes: { customerPrice: '99.99', proceeds: '84.99' } },
        { type: 'inAppPurchasePricePoints', id: 'ppj', attributes: { customerPrice: '15000', proceeds: '12750' } },
      ],
    }],
  ]);
  const s = await readIapSchedule(api, 'i1');
  assert.equal(iapCurrentPrice(s).customerPrice, '99.99');
  assert.deepEqual(iapManualOverrides(s), ['JPN']);
});

test('an IAP with no schedule yet reads as null', async () => {
  const api = { get: async () => { throw new Error('ASC GET … → 404 Not Found'); } };
  assert.equal(await readIapSchedule(api, 'i1'), null);
});

test('finds the IAP tier and writes a one-entry schedule', async () => {
  const api = fakeApi([[/v2\/inAppPurchases\/i1\/pricePoints/, { data: [
    { id: 'pp99', attributes: { customerPrice: '99.99', proceeds: '84.99' } },
    { id: 'pp149', attributes: { customerPrice: '149.99', proceeds: '127.49' } },
  ] }]]);
  const point = await findIapPricePoint(api, 'i1', 'USA', '149.99');
  assert.equal(point.id, 'pp149');
  assert.equal(await findIapPricePoint(api, 'i1', 'USA', '149.98'), null);
  await setIapBasePrice(api, 'i1', { baseTerritory: 'USA', pricePointId: point.id });
  const { path, body } = api.posts[0];
  assert.equal(path, '/v1/inAppPurchasePriceSchedules');
  assert.equal(body.data.relationships.inAppPurchase.data.id, 'i1');
  assert.equal(body.data.relationships.baseTerritory.data.id, 'USA');
  assert.equal(body.included.length, 1);
  assert.equal(body.included[0].attributes.startDate, null);
  assert.equal(body.included[0].relationships.inAppPurchasePricePoint.data.id, 'pp149');
  assert.equal(body.data.relationships.manualPrices.data[0].id, body.included[0].id);
});

test('subscription prices: current per territory ignores preserved and future rows', async () => {
  const api = fakeApi([[/subscriptions\/s1\/prices/, {
    data: [
      { id: 'a', attributes: { startDate: '2025-01-01', preserved: false }, relationships: { territory: { data: { id: 'USA' } }, subscriptionPricePoint: { data: { id: 'u9' } } } },
      { id: 'b', attributes: { startDate: '2020-01-01', preserved: true }, relationships: { territory: { data: { id: 'USA' } }, subscriptionPricePoint: { data: { id: 'u4' } } } },
      { id: 'c', attributes: { startDate: '2999-01-01', preserved: false }, relationships: { territory: { data: { id: 'USA' } }, subscriptionPricePoint: { data: { id: 'u12' } } } },
      { id: 'd', attributes: { startDate: null }, relationships: { territory: { data: { id: 'GBR' } }, subscriptionPricePoint: { data: { id: 'g9' } } } },
    ],
    included: [
      { type: 'subscriptionPricePoints', id: 'u9', attributes: { customerPrice: '9.99' } },
      { type: 'subscriptionPricePoints', id: 'u4', attributes: { customerPrice: '4.99' } },
      { type: 'subscriptionPricePoints', id: 'u12', attributes: { customerPrice: '12.99' } },
      { type: 'subscriptionPricePoints', id: 'g9', attributes: { customerPrice: '9.99' } },
    ],
  }]]);
  const cur = await readSubscriptionPrices(api, 's1');
  assert.equal(cur.USA.now.customerPrice, '9.99');
  assert.equal(cur.USA.scheduled.length, 1);
  assert.equal(cur.GBR.now.customerPrice, '9.99');
});

test('subscription plan: equalized points, only priced territories, preserve on increases only', async () => {
  const api = fakeApi([[/subscriptionPricePoints\/base\/equalizations/, { data: [
    { id: 'eg', attributes: { customerPrice: '8.99' }, relationships: { territory: { data: { id: 'GBR' } } } },
    { id: 'ej', attributes: { customerPrice: '1500' }, relationships: { territory: { data: { id: 'JPN' } } } },
    { id: 'ec', attributes: { customerPrice: '13.99' }, relationships: { territory: { data: { id: 'CAN' } } } },
  ] }]]);
  const points = await subEqualizedPoints(api, { id: 'base', territory: 'USA', customerPrice: '12.99' });
  assert.deepEqual(points.map((p) => p.territory), ['USA', 'GBR', 'JPN', 'CAN']);
  const current = {
    USA: { now: { customerPrice: '9.99' }, scheduled: [] },
    GBR: { now: { customerPrice: '9.99' }, scheduled: [{}] },
    CAN: { now: { customerPrice: '13.99' }, scheduled: [] },
    // JPN not priced → not touched
  };
  const plan = planSubscriptionChange(current, points);
  assert.deepEqual(plan.map((x) => [x.territory, x.change, x.preserve]), [
    ['USA', 'increase', true], ['GBR', 'decrease', false], ['CAN', 'same', false],
  ]);
  assert.equal(plan.find((x) => x.territory === 'GBR').scheduled, 1);
  assert.equal(planSubscriptionChange(current, points, { raiseExisting: true })[0].preserve, false);

  await createSubscriptionPrice(api, 's1', plan[0]);
  await createSubscriptionPrice(api, 's1', plan[1]);
  assert.equal(api.posts[0].path, '/v1/subscriptionPrices');
  assert.equal(api.posts[0].body.data.attributes.preserveCurrentPrice, true);
  assert.equal(api.posts[0].body.data.attributes.startDate, null);
  assert.equal(api.posts[0].body.data.relationships.subscriptionPricePoint.data.id, 'base');
  assert.equal('preserveCurrentPrice' in api.posts[1].body.data.attributes, false);
});

test('inEffect picks the latest started, unended row', () => {
  const rows = [{ startDate: null, endDate: '2024-01-01', v: 1 }, { startDate: '2024-01-01', v: 2 }, { startDate: '2999-01-01', v: 3 }];
  assert.equal(inEffect(rows, '2026-12-11').v, 2);
  assert.equal(inEffect(rows, '2023-06-01').v, 1);
});
