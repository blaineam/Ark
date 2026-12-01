// Cloudflare zone analytics for your website — edge logs only, no page beacon.
//   • daily site totals: requests, page views, uniques, countries (1d groups, long retention)
//   • per app page — the same path filters as the dashboard, from httpRequestsAdaptiveGroups:
//       page views + visits for every app, on /apps/<slug>/… AND on the app's own subdomain
//       (blip.example.com…), broken down by subpage (/features/, /pricing/, /faq/…), device,
//       country, browser and OS (+ referrer host where the plan exposes it).
//     Only successful HTML loads count (status 200), so redirects don't inflate anything.
//     Adaptive data is queryable for ~30 days on this plan: the first run backfills 30 days,
//     later runs re-pull the last 3 — and Hopps keeps every day after that.
// Correlate with ASC "web referrer" page views + downloads on the app's page.
import { getSecret, siteDomain } from '../config.mjs';
import { putFacts, rollup, daysAgo, kvGet, kvSet } from '../db.mjs';
import { getJSON } from '../http.mjs';

export const meta = { name: 'cloudflare', label: 'Cloudflare (website)', everyMinutes: 360 };

export async function needs({ cfg }) {
  if (!cfg.cloudflare?.zoneId) return 'cloudflare.zoneId not set (Cloudflare dashboard → your site → Overview → Zone ID)';
  if (!(await getSecret('cloudflare-token'))) return 'Cloudflare token not in keychain (hopps setup cloudflare)';
  return null;
}

async function gql(query, variables) {
  const j = await getJSON('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { authorization: `Bearer ${await getSecret('cloudflare-token')}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (j.errors?.length) throw new Error(j.errors.map((e) => e.message).join('; '));
  return j.data;
}

export const appSlug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Breakdowns, each its own query: plans differ in which adaptive dimensions they expose
// (the free plan has no referrer host), and one disallowed field fails the whole request.
// User-agent families that are crawlers, previewers or scripts rather than people.
const CRAWLER = /bot|crawl|spider|slurp|curl|wget|python|go-http|httpclient|java|okhttp|headless|preview|scrap|facebookexternal|monitor|uptime|lighthouse|fetch/i;

const BREAKDOWNS = [
  ['clientDeviceType', 'device'], ['clientCountryName', 'country'],
  ['userAgentBrowser', 'browser'], ['userAgentOS', 'os'], ['clientRefererHost', 'referrer'],
];

export async function collect({ cfg, apps, log }) {
  const zone = cfg.cloudflare.zoneId;
  const t = await gql(`query($z:String!,$s:Date!,$e:Date!){viewer{zones(filter:{zoneTag:$z}){
    httpRequests1dGroups(limit:100,filter:{date_geq:$s,date_leq:$e},orderBy:[date_ASC]){
      dimensions{date} sum{requests pageViews countryMap{clientCountryName requests}} uniq{uniques}}}}}`,
  { z: zone, s: daysAgo(30), e: daysAgo(0) });
  const rows = [];
  for (const g of t.viewer.zones[0]?.httpRequests1dGroups || []) {
    const date = g.dimensions.date;
    rows.push({ source: 'web', app: '_site', date, metric: 'requests', value: g.sum.requests });
    rows.push({ source: 'web', app: '_site', date, metric: 'page_views', value: g.sum.pageViews });
    rows.push({ source: 'web', app: '_site', date, metric: 'uniques', value: g.uniq.uniques });
    for (const c of g.sum.countryMap || []) rows.push({ source: 'web', app: '_site', date, metric: 'requests', dim: 'country', dval: c.clientCountryName, value: c.requests });
  }
  putFacts(rows);

  // host + path → app (and the subpage within the app's pages)
  const prefix = cfg.cloudflare.appsPathPrefix || '/apps/';
  const apex = siteDomain(cfg); // null: match app pages by path on any host in the zone
  const routes = apps.filter((a) => a.name !== 'Archived').map((a) => ({
    name: a.name, path: a.sitePath || `${prefix}${appSlug(a.name)}/`,
    hosts: [...(apex ? [`${appSlug(a.name)}.${apex}`, `${appSlug(a.name).replace(/-/g, '')}.${apex}`] : []), ...(a.siteHosts || [])],
  }));
  const locate = (host, path) => {
    const h = String(host || '').toLowerCase().replace(/:\d+$/, '');
    for (const r of routes) {
      if (r.hosts.includes(h)) return { app: r.name, page: path === '/' ? '(home)' : path.replace(/index\.html$/, '') };
      if ((!apex || h === apex || h === `www.${apex}`) && path.startsWith(r.path)) {
        const sub = path.slice(r.path.length).replace(/index\.html$/, '').replace(/\/$/, '');
        return { app: r.name, page: sub ? `/${sub}/` : '(landing)' };
      }
    }
    return null;
  };

  const Q = (dims) => `query($z:String!,$d:Date!){viewer{zones(filter:{zoneTag:$z}){
    g: httpRequestsAdaptiveGroups(limit:10000,filter:{date:$d,requestSource:"eyeball",edgeResponseContentTypeName:"html",edgeResponseStatus:200}){
      count sum{visits} dimensions{clientRequestHTTPHost clientRequestPath ${dims}}}}}}`;

  const backfilled = kvGet('cf-adaptive-backfill');
  const days = backfilled ? 3 : (cfg.cloudflare.backfillDays || 30);
  const unsupported = new Set(JSON.parse(kvGet('cf-unsupported') || '[]'));
  let n = 0, missing = 0;
  for (let d = days; d >= 0; d--) {
    const date = daysAgo(d);
    const obs = new Map();
    const push = (app, o) => (obs.get(app) || obs.set(app, []).get(app)).push(o);
    // totals + subpages, split by audience: known crawlers (by user-agent family — the plan has
    // no bot score) are kept OUT of page views/visits and counted as crawler_views instead.
    let base;
    try { base = await gql(Q('userAgentBrowser'), { z: zone, d: date }); } catch (e) {
      if (/limit|older than|out of range|too far/i.test(e.message)) { missing++; continue; } // beyond retention
      throw e;
    }
    for (const g of base?.viewer?.zones?.[0]?.g || []) {
      const loc = locate(g.dimensions.clientRequestHTTPHost, g.dimensions.clientRequestPath);
      if (!loc) continue;
      const ua = g.dimensions.userAgentBrowser || 'Unknown';
      if (CRAWLER.test(ua)) {
        push(loc.app, { date, metric: 'crawler_views', dims: { crawler: ua }, value: g.count });
        continue;
      }
      push(loc.app, { date, metric: 'page_views', dims: { page: loc.page, audience: ua === 'Unknown' ? 'unidentified' : 'browser' }, value: g.count });
      push(loc.app, { date, metric: 'visits', dims: { page: loc.page }, value: g.sum?.visits || 0 });
    }
    for (const [field, dim] of BREAKDOWNS) {
      if (unsupported.has(field)) continue;
      let data;
      try { data = await gql(Q(field === 'userAgentBrowser' ? field : `${field} userAgentBrowser`), { z: zone, d: date }); } catch (e) {
        if (/does not have access|unknown field/i.test(e.message)) { unsupported.add(field); continue; }
        throw e;
      }
      for (const g of data?.viewer?.zones?.[0]?.g || []) {
        const loc = locate(g.dimensions.clientRequestHTTPHost, g.dimensions.clientRequestPath);
        if (!loc) continue;
        if (CRAWLER.test(g.dimensions.userAgentBrowser || '')) continue; // people only
        const v = g.dimensions[field] || (dim === 'referrer' ? '(direct)' : '(unknown)');
        push(loc.app, { date, metric: 'page_views_b', dims: { [dim]: v }, value: g.count });
        push(loc.app, { date, metric: 'visits_b', dims: { [dim]: v }, value: g.sum?.visits || 0 });
      }
    }
    for (const [app, o] of obs) {
      // Totals come from the base query; breakdown queries contribute only their dimension rows.
      const f = rollup('web', app, o)
        .filter((r) => (r.metric === 'page_views' || r.metric === 'visits' || r.metric === 'crawler_views') || r.dim !== '')
        .map((r) => ({ ...r, metric: r.metric.replace(/_b$/, '') }));
      n += putFacts(f);
    }
  }
  if (!backfilled) kvSet('cf-adaptive-backfill', new Date().toISOString());
  kvSet('cf-unsupported', JSON.stringify([...unsupported]));
  if (missing) log(`${missing} day(s) beyond the plan's adaptive retention`);
  return `${rows.length} site rows · ${n} app-page rows over ${days + 1} days${unsupported.size ? ` (plan lacks: ${[...unsupported].map((x) => x.replace(/^client|^userAgent/, '')).join(', ')})` : ''}`;
}
