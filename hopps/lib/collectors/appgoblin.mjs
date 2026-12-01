// Historical chart ranks from AppGoblin (appgoblin.info, open source). Apple keeps no ranking
// history; AppGoblin crawls the top-200 category and subcategory charts (iPhone/iPad, paid/free/
// grossing) for many storefronts and serves the last ~90 days per app. Hopps pulls it daily and
// keeps it forever, so its own history reaches back further than the day Hopps started watching.
// Uses the public app page's data (no account); a day's best position wins, like Hopps' own checks.
import { getJSON, sleep } from '../http.mjs';
import { exec, all } from '../db.mjs';

export const meta = { name: 'appgoblin', label: 'Chart history (AppGoblin)', everyMinutes: 1440 };
export const needs = async () => null;

const GENRE = {
  OVERALL: 36, BOOKS: 6018, BUSINESS: 6000, DEVELOPER_TOOLS: 6026, EDUCATION: 6017, ENTERTAINMENT: 6016, FINANCE: 6015,
  FOOD_AND_DRINK: 6023, GAMES: 6014, GRAPHICS_AND_DESIGN: 6027, HEALTH_AND_FITNESS: 6013, LIFESTYLE: 6012, MEDICAL: 6020,
  MUSIC: 6011, NAVIGATION: 6010, NEWS: 6009, PHOTO_AND_VIDEO: 6008, PRODUCTIVITY: 6007, REFERENCE: 6006, SHOPPING: 6024,
  SOCIAL_NETWORKING: 6005, SPORTS: 6004, TRAVEL: 6003, UTILITIES: 6002, WEATHER: 6001,
  GAMES_ACTION: 7001, GAMES_ADVENTURE: 7002, GAMES_ARCADE: 7003, GAMES_BOARD: 7004, GAMES_CARD: 7005, GAMES_CASINO: 7006,
  GAMES_FAMILY: 7009, GAMES_MUSIC: 7011, GAMES_PUZZLE: 7012, GAMES_RACING: 7013, GAMES_ROLE_PLAYING: 7014,
  GAMES_SIMULATION: 7015, GAMES_SPORTS: 7016, GAMES_STRATEGY: 7017, GAMES_TRIVIA: 7018, GAMES_WORD: 7019,
};
const KIND = { TOP_FREE_IOS: 'topfreeapplications', TOP_PAID_IOS: 'toppaidapplications', TOP_GROSSING_IOS: 'topgrossingapplications',
  TOP_FREE_IPAD: 'topfreeipadapplications', TOP_PAID_IPAD: 'toppaidipadapplications', TOP_GROSSING_IPAD: 'topgrossingipadapplications' };
export const chartKey = (label) => {
  const [coll, cat] = String(label).split(':').map((x) => x.trim());
  return KIND[coll] && GENRE[cat] ? `${KIND[coll]}:${GENRE[cat]}` : null;
};

// SvelteKit's "devalue" payload: a flat array whose objects point at other indices.
function hydrate(data) {
  const seen = new Map();
  const h = (i) => {
    if (typeof i !== 'number' || i < 0) return undefined;
    if (seen.has(i)) return seen.get(i);
    const v = data[i];
    let out = v;
    if (Array.isArray(v)) { out = []; seen.set(i, out); for (const x of v) out.push(h(x)); }
    else if (v && typeof v === 'object') { out = {}; seen.set(i, out); for (const [k, x] of Object.entries(v)) out[k] = h(x); }
    return out;
  };
  return h(0);
}
async function pageData(trackId, country) {
  const j = await getJSON(`https://appgoblin.info/apps/${trackId}/ranks/__data.json?${country ? `country=${country}&` : ''}x-sveltekit-invalidated=0001`);
  const node = (j.nodes || []).find((n) => n?.type === 'data' && Array.isArray(n.data) && n.data[0] && 'myranks' in n.data[0]);
  return node ? hydrate(node.data) : null;
}

export async function collect({ apps, log }) {
  const keepBest = `INSERT INTO ranks (date, app, country, chart, position, source) VALUES (?, ?, ?, ?, ?, 'appgoblin')
    ON CONFLICT (date, app, country, chart) DO UPDATE SET position = CASE
      WHEN excluded.position IS NULL THEN ranks.position WHEN ranks.position IS NULL THEN excluded.position
      ELSE min(ranks.position, excluded.position) END`;
  const listings = new Map(all("SELECT app, json FROM snapshots WHERE source = 'appstore' AND key = 'listing'").map((r) => [r.app, JSON.parse(r.json)]));
  let rows = 0, appsWith = 0;
  for (const a of apps.filter((x) => !x.ignore && x.name !== 'Archived')) {
    const l = listings.get(a.name);
    if (!l?.trackId || l.isMac) continue; // AppGoblin tracks the iPhone/iPad charts
    const base = await pageData(l.trackId).catch(() => null);
    await sleep(1500);
    const countries = base?.myranksOverview?.countries || [];
    if (!countries.length) continue;
    appsWith++;
    for (const cc of countries) {
      const d = await pageData(l.trackId, cc).catch((e) => { log(`${a.name} ${cc}: ${e.message}`); return null; });
      await sleep(1500);
      for (const day of d?.myranks?.history || []) {
        for (const [label, pos] of Object.entries(day)) {
          if (label === 'crawled_date' || pos == null) continue;
          const chart = chartKey(label);
          if (!chart || !/^\d{4}-\d\d-\d\d$/.test(day.crawled_date)) continue;
          exec(keepBest, day.crawled_date, a.name, cc.toLowerCase(), chart, Number(pos));
          rows++;
        }
      }
    }
  }
  return `${rows} historical placements for ${appsWith} apps`;
}
