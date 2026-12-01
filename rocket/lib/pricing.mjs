// Rocket — App Store pricing (appPriceSchedules / appPricePoints).
//
// The model: an app has ONE price schedule with a base territory (USA for
// every app here). The schedule's `manualPrices` hold the base-territory price
// (the current one has startDate=null; a scheduled change carries a date) and
// Apple derives every other territory's price from it. Price points are
// per-app, per-territory ids that encode a tier — the free tier is the point
// whose customerPrice is "0.0". See docs/compliance.md.

const API_HOST = /^https:\/\/api\.appstoreconnect\.apple\.com/;

// { scheduleId, baseTerritory, prices: [{ id, pricePointId, customerPrice, proceeds, startDate, endDate }] }
// `prices` is the base-territory manual list, current first (startDate null).
export async function readPriceSchedule(api, appId) {
  const sched = await api.get(`/v1/apps/${appId}/appPriceSchedule?include=baseTerritory`);
  const scheduleId = sched.data?.id;
  if (!scheduleId) return null;
  const baseTerritory = sched.data.relationships?.baseTerritory?.data?.id || null;
  // A brand-new app answers the schedule GET with an id whose manualPrices 404 ("no resource
  // of type 'null'") until a first price is set — treat that as "no schedule yet".
  let mp;
  try {
    mp = await api.get(
    `/v1/appPriceSchedules/${scheduleId}/manualPrices?include=appPricePoint` +
    `&fields[appPrices]=startDate,endDate,manual,appPricePoint&fields[appPricePoints]=customerPrice,proceeds&limit=50`
    );
  } catch (e) {
    if (/\b404\b/.test(String(e?.message))) return null;
    throw e;
  }
  const points = Object.fromEntries((mp.included || []).filter((x) => x.type === 'appPricePoints').map((x) => [x.id, x.attributes || {}]));
  const prices = (mp.data || []).map((p) => {
    const ppId = p.relationships?.appPricePoint?.data?.id;
    return {
      id: p.id, pricePointId: ppId,
      customerPrice: points[ppId]?.customerPrice ?? null, proceeds: points[ppId]?.proceeds ?? null,
      startDate: p.attributes?.startDate || null, endDate: p.attributes?.endDate || null,
    };
  }).sort((x, y) => (x.startDate || '').localeCompare(y.startDate || ''));
  return { scheduleId, baseTerritory, prices };
}

// The app's price point in `territory` with a given customer price ("0.0" =
// free, "4.99", …). Pages through the tier list; null if no tier matches.
export async function findPricePoint(api, appId, territory, customerPrice) {
  const want = normalizePrice(customerPrice);
  let next = `/v1/apps/${appId}/appPricePoints?filter[territory]=${territory}&limit=200&fields[appPricePoints]=customerPrice,proceeds`;
  while (next) {
    const r = await api.get(next);
    for (const p of r.data || []) if (normalizePrice(p.attributes?.customerPrice) === want) return { id: p.id, ...p.attributes };
    next = r.links?.next ? r.links.next.replace(API_HOST, '') : null;
  }
  return null;
}

// "free" | "0" | "4.99" | 4.99 → "4.99" (two decimals, as ASC prints them,
// except the free tier which ASC prints as "0.0").
export function normalizePrice(v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (s === 'free' || s === '0' || s === '0.0' || s === '0.00') return '0.0';
  const n = Number(s.replace(/^\$/, ''));
  if (!Number.isFinite(n)) throw new Error(`"${v}" is not a price (use free or a number like 4.99)`);
  return n === 0 ? '0.0' : n.toFixed(2);
}

// Replace the schedule with one manual price in the base territory, effective
// now (startDate null). Apple re-derives every other territory. This is the
// documented "Add a Scheduled Price Change" create with a single entry.
export async function setBasePrice(api, appId, { baseTerritory, pricePointId }) {
  return api.post('/v1/appPriceSchedules', {
    data: {
      type: 'appPriceSchedules',
      relationships: {
        app: { data: { type: 'apps', id: appId } },
        baseTerritory: { data: { type: 'territories', id: baseTerritory } },
        manualPrices: { data: [{ type: 'appPrices', id: '${price0}' }] },
      },
    },
    included: [{
      type: 'appPrices',
      id: '${price0}',
      attributes: { startDate: null },
      relationships: { appPricePoint: { data: { type: 'appPricePoints', id: pricePointId } } },
    }],
  });
}

// Is the app monetised anywhere Apple can see? Paid price OR any IAP /
// subscription group. This is what "trader" means under the DSA, so the
// compliance report keys off it.
export async function monetization(api, appId) {
  const out = { price: null, iap: 0, subscriptionGroups: 0, monetized: false };
  try {
    const s = await readPriceSchedule(api, appId);
    const now = (s?.prices || []).find((p) => !p.startDate) || (s?.prices || [])[0];
    out.price = now?.customerPrice ?? null;
    out.baseTerritory = s?.baseTerritory || null;
  } catch { /* no schedule yet */ }
  try {
    const r = await api.get(`/v1/apps/${appId}/inAppPurchasesV2?limit=200&fields[inAppPurchases]=state`);
    out.iap = (r.data || []).length;
  } catch { /* none */ }
  try {
    const r = await api.get(`/v1/apps/${appId}/subscriptionGroups?limit=200`);
    out.subscriptionGroups = (r.data || []).length;
  } catch { /* none */ }
  out.monetized = (out.price != null && out.price !== '0.0') || out.iap > 0 || out.subscriptionGroups > 0;
  return out;
}
