// Rocket — in-app purchase + auto-renewable subscription pricing.
//
// Two different models live behind ASC's "price" for a product:
//
// * One-time IAPs (consumable, non-consumable, non-renewing) work like the app
//   price: ONE schedule per IAP with a base territory. POSTing a schedule with a
//   single manual price in the base territory (startDate null) makes it the
//   price now, and Apple derives every other territory from it. Any manual
//   override that existed for another territory is dropped by that POST.
//   Price points: GET /v2/inAppPurchases/{id}/pricePoints?filter[territory]=…
//
// * Auto-renewable subscriptions have no schedule. Each territory carries its
//   own subscriptionPrice rows. A change is one POST /v1/subscriptionPrices per
//   territory, using the price point Apple equalizes from the base territory's
//   point (GET /v1/subscriptionPricePoints/{id}/equalizations). On an increase,
//   preserveCurrentPrice:true keeps existing subscribers on what they pay now;
//   on a decrease Apple moves everyone down at their next renewal and the flag
//   does not apply. A price in effect can't be undone, only replaced.
//
// See docs/compliance.md (`rocket iap-price`).

import { normalizePrice } from './pricing.mjs';

const API_HOST = /^https:\/\/api\.appstoreconnect\.apple\.com/;

// GET every page of a list endpoint; returns { data, included }.
export async function getAll(api, path) {
  const data = [];
  const included = [];
  let next = path;
  while (next) {
    const r = await api.get(next);
    data.push(...(r.data || []));
    included.push(...(r.included || []));
    next = r.links?.next ? r.links.next.replace(API_HOST, '') : null;
  }
  return { data, included };
}

const today = () => new Date().toISOString().slice(0, 10);

// The row in effect now among rows with startDate/endDate (null start = from
// the beginning, null end = open-ended). Latest start wins.
export function inEffect(rows, on = today()) {
  const live = rows.filter((r) => (!r.startDate || r.startDate <= on) && (!r.endDate || r.endDate > on));
  live.sort((a, b) => (a.startDate || '').localeCompare(b.startDate || ''));
  return live[live.length - 1] || null;
}

// Every IAP and subscription of an app:
// [{ kind: 'iap'|'sub', id, productId, name, type, state, period?, group? }]
export async function listProducts(api, appId) {
  const out = [];
  const iaps = await getAll(api, `/v1/apps/${appId}/inAppPurchasesV2?limit=200&fields[inAppPurchases]=name,productId,inAppPurchaseType,state`);
  for (const x of iaps.data) {
    out.push({ kind: 'iap', id: x.id, productId: x.attributes?.productId, name: x.attributes?.name, type: x.attributes?.inAppPurchaseType, state: x.attributes?.state });
  }
  const groups = await getAll(api, `/v1/apps/${appId}/subscriptionGroups?limit=200&fields[subscriptionGroups]=referenceName`);
  for (const g of groups.data) {
    const subs = await getAll(api, `/v1/subscriptionGroups/${g.id}/subscriptions?limit=200&fields[subscriptions]=name,productId,subscriptionPeriod,state`);
    for (const s of subs.data) {
      out.push({ kind: 'sub', id: s.id, productId: s.attributes?.productId, name: s.attributes?.name, type: 'AUTO_RENEWABLE', state: s.attributes?.state, period: s.attributes?.subscriptionPeriod, group: g.attributes?.referenceName });
    }
  }
  return out;
}

// Match a product by exact product id, else by a unique id suffix
// ("lifetime" → com.example.App.lifetime), else by a unique name.
export function matchProduct(products, query) {
  const q = String(query).toLowerCase();
  const exact = products.filter((p) => p.productId?.toLowerCase() === q);
  if (exact.length) return exact[0];
  const suffix = products.filter((p) => p.productId?.toLowerCase().endsWith(`.${q}`) || p.productId?.toLowerCase().endsWith(q));
  if (suffix.length === 1) return suffix[0];
  const named = products.filter((p) => p.name?.toLowerCase() === q);
  if (named.length === 1) return named[0];
  const hits = suffix.length ? suffix : named;
  if (hits.length > 1) throw new Error(`"${query}" matches ${hits.length} products (${hits.map((p) => p.productId).join(', ')}) — use the full product id`);
  return null;
}

// ---------- one-time IAPs ----------

// { scheduleId, baseTerritory, prices: [{ id, territory, pricePointId, customerPrice, proceeds, startDate, endDate }] }
// or null when the IAP has no price yet.
export async function readIapSchedule(api, iapId) {
  let sched;
  try {
    sched = await api.get(`/v1/inAppPurchasesV2/${iapId}/iapPriceSchedule?include=baseTerritory`);
  } catch (e) {
    if (/\b404\b/.test(String(e?.message))) return null;
    throw e;
  }
  const scheduleId = sched.data?.id;
  if (!scheduleId) return null;
  const baseTerritory = sched.data.relationships?.baseTerritory?.data?.id || null;
  let mp;
  try {
    mp = await getAll(api,
      `/v1/inAppPurchasePriceSchedules/${scheduleId}/manualPrices?include=inAppPurchasePricePoint,territory` +
      `&fields[inAppPurchasePricePoints]=customerPrice,proceeds&limit=200`);
  } catch (e) {
    if (/\b404\b/.test(String(e?.message))) return { scheduleId, baseTerritory, prices: [] };
    throw e;
  }
  const points = Object.fromEntries(mp.included.filter((x) => x.type === 'inAppPurchasePricePoints').map((x) => [x.id, x.attributes || {}]));
  const prices = mp.data.map((p) => {
    const ppId = p.relationships?.inAppPurchasePricePoint?.data?.id;
    return {
      id: p.id,
      territory: p.relationships?.territory?.data?.id || null,
      pricePointId: ppId,
      customerPrice: points[ppId]?.customerPrice ?? null,
      proceeds: points[ppId]?.proceeds ?? null,
      startDate: p.attributes?.startDate || null,
      endDate: p.attributes?.endDate || null,
    };
  });
  return { scheduleId, baseTerritory, prices };
}

// The base-territory price in effect now, or null.
export function iapCurrentPrice(schedule) {
  if (!schedule) return null;
  const base = schedule.prices.filter((p) => !p.territory || p.territory === schedule.baseTerritory);
  return inEffect(base);
}

// Territories other than the base that carry a manual price (these overrides
// are dropped when Rocket writes a one-entry schedule).
export function iapManualOverrides(schedule) {
  if (!schedule) return [];
  return [...new Set(schedule.prices.filter((p) => p.territory && p.territory !== schedule.baseTerritory).map((p) => p.territory))];
}

export async function findIapPricePoint(api, iapId, territory, customerPrice) {
  const want = normalizePrice(customerPrice);
  let next = `/v2/inAppPurchases/${iapId}/pricePoints?filter[territory]=${territory}&limit=200&fields[inAppPurchasePricePoints]=customerPrice,proceeds`;
  while (next) {
    const r = await api.get(next);
    for (const p of r.data || []) if (normalizePrice(p.attributes?.customerPrice) === want) return { id: p.id, ...p.attributes };
    next = r.links?.next ? r.links.next.replace(API_HOST, '') : null;
  }
  return null;
}

// One manual price in the base territory, effective now. Apple derives the rest.
export async function setIapBasePrice(api, iapId, { baseTerritory, pricePointId }) {
  return api.post('/v1/inAppPurchasePriceSchedules', {
    data: {
      type: 'inAppPurchasePriceSchedules',
      relationships: {
        inAppPurchase: { data: { type: 'inAppPurchases', id: iapId } },
        baseTerritory: { data: { type: 'territories', id: baseTerritory } },
        manualPrices: { data: [{ type: 'inAppPurchasePrices', id: '${price0}' }] },
      },
    },
    included: [{
      type: 'inAppPurchasePrices',
      id: '${price0}',
      attributes: { startDate: null, endDate: null },
      relationships: {
        inAppPurchaseV2: { data: { type: 'inAppPurchases', id: iapId } },
        inAppPurchasePricePoint: { data: { type: 'inAppPurchasePricePoints', id: pricePointId } },
      },
    }],
  });
}

// ---------- auto-renewable subscriptions ----------

// { [territory]: { now: {customerPrice, proceeds, pricePointId, startDate, preserved} | null, scheduled: [...] } }
export async function readSubscriptionPrices(api, subId) {
  const r = await getAll(api,
    `/v1/subscriptions/${subId}/prices?include=subscriptionPricePoint,territory` +
    `&fields[subscriptionPricePoints]=customerPrice,proceeds&limit=200`);
  const points = Object.fromEntries(r.included.filter((x) => x.type === 'subscriptionPricePoints').map((x) => [x.id, x.attributes || {}]));
  const byTerritory = {};
  for (const p of r.data) {
    const t = p.relationships?.territory?.data?.id;
    if (!t) continue;
    const ppId = p.relationships?.subscriptionPricePoint?.data?.id;
    (byTerritory[t] ||= []).push({
      id: p.id, pricePointId: ppId,
      customerPrice: points[ppId]?.customerPrice ?? null, proceeds: points[ppId]?.proceeds ?? null,
      startDate: p.attributes?.startDate || null, preserved: !!p.attributes?.preserved,
    });
  }
  const on = today();
  const out = {};
  for (const [t, rows] of Object.entries(byTerritory)) {
    // `preserved` rows are what grandfathered subscribers pay, not the list price.
    const list = rows.filter((x) => !x.preserved);
    out[t] = { now: inEffect(list, on), scheduled: list.filter((x) => x.startDate && x.startDate > on) };
  }
  return out;
}

export async function findSubPricePoint(api, subId, territory, customerPrice) {
  const want = normalizePrice(customerPrice);
  let next = `/v1/subscriptions/${subId}/pricePoints?filter[territory]=${territory}&limit=200&fields[subscriptionPricePoints]=customerPrice,proceeds`;
  while (next) {
    const r = await api.get(next);
    for (const p of r.data || []) if (normalizePrice(p.attributes?.customerPrice) === want) return { id: p.id, territory, ...p.attributes };
    next = r.links?.next ? r.links.next.replace(API_HOST, '') : null;
  }
  return null;
}

// [{ id, territory, customerPrice, proceeds }] — the base point plus Apple's
// equalized point in every other territory.
export async function subEqualizedPoints(api, basePoint) {
  const r = await getAll(api,
    `/v1/subscriptionPricePoints/${basePoint.id}/equalizations?include=territory` +
    `&fields[subscriptionPricePoints]=customerPrice,proceeds,territory&limit=200`);
  const out = [{ id: basePoint.id, territory: basePoint.territory, customerPrice: basePoint.customerPrice, proceeds: basePoint.proceeds }];
  for (const p of r.data) {
    const t = p.relationships?.territory?.data?.id;
    if (!t || t === basePoint.territory) continue;
    out.push({ id: p.id, territory: t, customerPrice: p.attributes?.customerPrice, proceeds: p.attributes?.proceeds });
  }
  return out;
}

// Pure: what changes where. Only territories where the subscription already
// has a price are touched (a POST elsewhere fails UNSUPPORTED_TERRITORY).
// [{ territory, pricePointId, from, to, change: 'increase'|'decrease'|'same', preserve }]
export function planSubscriptionChange(current, equalized, { raiseExisting = false } = {}) {
  const plan = [];
  for (const p of equalized) {
    const cur = current[p.territory];
    if (!cur?.now) continue;
    const from = Number(cur.now.customerPrice);
    const to = Number(p.customerPrice);
    const change = to > from ? 'increase' : to < from ? 'decrease' : 'same';
    plan.push({
      territory: p.territory, pricePointId: p.id,
      from: cur.now.customerPrice, to: p.customerPrice, change,
      preserve: change === 'increase' && !raiseExisting,
      scheduled: cur.scheduled.length,
    });
  }
  return plan;
}

export async function createSubscriptionPrice(api, subId, { pricePointId, territory, preserve }) {
  return api.post('/v1/subscriptionPrices', {
    data: {
      type: 'subscriptionPrices',
      attributes: { startDate: null, ...(preserve ? { preserveCurrentPrice: true } : {}) },
      relationships: {
        subscription: { data: { type: 'subscriptions', id: subId } },
        subscriptionPricePoint: { data: { type: 'subscriptionPricePoints', id: pricePointId } },
        territory: { data: { type: 'territories', id: territory } },
      },
    },
  });
}
