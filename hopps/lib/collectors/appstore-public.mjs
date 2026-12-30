// Public App Store data — no credentials, nothing in your apps.
//   • iTunes Lookup: star average + rating count per storefront, live version.
//   • Legacy iTunes RSS charts: position in your category's top-200 (free/paid,
//     iOS/Mac) per storefront.
//   • iTunes Search: where each app lands for the keywords you care about.
import { getJSON, sleep } from '../http.mjs';
import { putFacts, putSnapshot, exec, all, day, daysAgo } from '../db.mjs';

export const meta = { name: 'appstore-public', label: 'App Store (public)', everyMinutes: 180 };
export const needs = async () => null;

const LOOKUP = 'https://itunes.apple.com/lookup';

async function resolveIds(list, log) {
  // bundleId lookups accept a comma list. iOS/universal first, then Mac.
  const out = new Map();
  for (const entity of ['software', 'macSoftware']) {
    const todo = list.filter((a) => !out.has(a.name) && a.bundleId);
    if (!todo.length) break;
    for (let i = 0; i < todo.length; i += 40) {
      const chunk = todo.slice(i, i + 40);
      const j = await getJSON(`${LOOKUP}?bundleId=${chunk.map((a) => encodeURIComponent(a.bundleId)).join(',')}&country=us&entity=${entity}`);
      for (const r of j.results || []) {
        const a = chunk.find((x) => x.bundleId === r.bundleId);
        if (a) out.set(a.name, { ...r, isMac: entity === 'macSoftware' });
      }
      await sleep(1200);
    }
  }
  log(`resolved ${out.size}/${list.length} apps on the App Store`);
  return out;
}

export async function collect({ cfg, apps, log }) {
  const list = apps.filter((a) => !a.ignore && a.name !== 'Archived');
  const ids = await resolveIds(list, log);
  const today = day();
  const rows = [];
  const perApp = new Map(); // name → {countries:{cc:{avg,count,curAvg,curCount}}}

  // One lookup per storefront covering every app.
  const trackIds = [...ids.values()].map((r) => r.trackId);
  for (const cc of cfg.countries) {
    const j = await getJSON(`${LOOKUP}?id=${trackIds.join(',')}&country=${cc}`).catch((e) => { log(`lookup ${cc}: ${e.message}`); return { results: [] }; });
    for (const r of j.results || []) {
      const name = [...ids].find(([, v]) => v.trackId === r.trackId)?.[0];
      if (!name) continue;
      const p = perApp.get(name) || { countries: {} };
      p.countries[cc] = {
        avg: r.averageUserRating ?? null, count: r.userRatingCount ?? 0,
        curAvg: r.averageUserRatingForCurrentVersion ?? null, curCount: r.userRatingCountForCurrentVersion ?? 0,
      };
      if (cc === 'us' || !p.us) p.us = r;
      perApp.set(name, p);
    }
    await sleep(1500);
  }

  for (const [name, p] of perApp) {
    let wsum = 0, n = 0, cwsum = 0, cn = 0;
    for (const [cc, v] of Object.entries(p.countries)) {
      if (v.avg != null && v.count) { wsum += v.avg * v.count; n += v.count; }
      if (v.curAvg != null && v.curCount) { cwsum += v.curAvg * v.curCount; cn += v.curCount; }
      rows.push({ source: 'appstore', app: name, date: today, metric: 'rating_count', dim: 'country', dval: cc, value: v.count });
      if (v.avg != null) rows.push({ source: 'appstore', app: name, date: today, metric: 'rating_avg', dim: 'country', dval: cc, value: v.avg });
    }
    rows.push({ source: 'appstore', app: name, date: today, metric: 'rating_count', value: n });
    if (n) rows.push({ source: 'appstore', app: name, date: today, metric: 'rating_avg', value: wsum / n });
    if (cn) rows.push({ source: 'appstore', app: name, date: today, metric: 'rating_avg_current', value: cwsum / cn });
    const r = p.us || ids.get(name);
    if (r.price != null) rows.push({ source: 'appstore', app: name, date: today, metric: 'price', value: r.price }); // a price change voids a running sales test
    putSnapshot('appstore', name, 'listing', {
      trackId: r.trackId, version: r.version, released: r.currentVersionReleaseDate,
      firstReleased: r.releaseDate, price: r.price, formattedPrice: r.formattedPrice,
      genre: r.primaryGenreName, genreId: r.primaryGenreId, url: r.trackViewUrl,
      icon: r.artworkUrl100, isMac: ids.get(name)?.isMac || false, minOS: r.minimumOsVersion,
      size: Number(r.fileSizeBytes) || null, contentRating: r.trackContentRating,
      ratingAvg: n ? wsum / n : null, ratingCount: n, ratingAvgCurrent: cn ? cwsum / cn : null, ratingCountCurrent: cn,
      countries: p.countries,
    });
  }
  putFacts(rows);

  // ---- category charts --------------------------------------------------
  // Apple keeps no ranking history, so Hopps records it: every category AND subcategory an app
  // is listed in (Games → Puzzle, Board, Trivia… is where indie games actually chart), iPhone and
  // iPad, in the configured storefronts plus each app's own top download countries. Several checks
  // a day; the day's BEST position is what's kept, so a short-lived peak isn't overwritten.
  const baseCountries = cfg.rankCountries || cfg.countries;
  const topCountries = (name) => all(`SELECT lower(dval) c FROM facts WHERE source='asc-sales' AND app = ? AND metric IN ('downloads','redownloads') AND dim='country' AND date >= ? GROUP BY lower(dval) ORDER BY sum(value) DESC LIMIT 5`, name, daysAgo(90)).map((x) => x.c).filter((c) => /^[a-z]{2}$/.test(c));
  const charts = new Map(); // "kind/genre" → { members: [{name, trackId}], countries: Set }
  for (const [name, r] of ids) {
    const paid = (r.price || 0) > 0;
    const genres = [...new Set([String(cfg.apps?.[name]?.genreId || r.primaryGenreId), ...(r.genreIds || []).map(String)])].filter((g) => /^\d+$/.test(g));
    const kinds = r.isMac ? [paid ? 'toppaidmacapps' : 'topfreemacapps']
      : [paid ? 'toppaidapplications' : 'topfreeapplications', ...((r.supportedDevices || []).some((d) => /^iPad/i.test(d)) ? [paid ? 'toppaidipadapplications' : 'topfreeipadapplications'] : [])];
    const countries = [...new Set([...baseCountries, ...topCountries(name)])];
    for (const kind of kinds) for (const genre of genres) {
      const k = `${kind}/${genre}`;
      if (!charts.has(k)) charts.set(k, { members: [], countries: new Set() });
      charts.get(k).members.push({ name, trackId: String(r.trackId) });
      for (const c of countries) charts.get(k).countries.add(c);
    }
  }
  const keepBest = `INSERT INTO ranks (date, app, country, chart, position) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (date, app, country, chart) DO UPDATE SET position = CASE
      WHEN excluded.position IS NULL THEN ranks.position WHEN ranks.position IS NULL THEN excluded.position
      ELSE min(ranks.position, excluded.position) END`;
  let ranked = 0, feeds = 0;
  for (const [k, { members, countries }] of charts) {
    const [kind, genre] = k.split('/');
    for (const cc of countries) {
      const j = await getJSON(`https://itunes.apple.com/${cc}/rss/${kind}/limit=200/genre=${genre}/json`).catch(() => null);
      feeds++;
      if (!j) { await sleep(800); continue; } // a storefront without this chart: record nothing
      // A one-entry feed is an object, not an array.
      const order = [].concat(j.feed?.entry || []).map((e) => e.id?.attributes?.['im:id']);
      for (const m of members) {
        const pos = order.indexOf(m.trackId);
        exec(keepBest, today, m.name, cc, `${kind}:${genre}`, pos >= 0 ? pos + 1 : null);
        if (pos >= 0) ranked++;
      }
      await sleep(800);
    }
  }
  log(`charts: ${feeds} feeds across ${charts.size} charts, ${ranked} placements`);

  // ---- keyword search position -------------------------------------------
  let kw = 0;
  for (const [name, r] of ids) {
    const words = [...new Set([name, ...(cfg.apps?.[name]?.keywords || [])])];
    for (const term of words) {
      for (const cc of (cfg.searchCountries || ['us'])) {
        const j = await getJSON(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&country=${cc}&entity=${r.isMac ? 'macSoftware' : 'software'}&limit=200`).catch(() => null);
        const pos = (j?.results || []).findIndex((x) => x.trackId === r.trackId);
        exec('INSERT OR REPLACE INTO ranks (date, app, country, chart, position) VALUES (?, ?, ?, ?, ?)',
          today, name, cc, `search:${term.toLowerCase()}`, pos >= 0 ? pos + 1 : null);
        kw++;
        await sleep(3100); // Search API ≈ 20 calls/minute
      }
    }
  }
  return `${perApp.size} listings · ${ranked} chart placements · ${kw} keyword checks`;
}
