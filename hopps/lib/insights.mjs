// Suggestions. Two kinds:
//   rule — deterministic checks over the data, re-evaluated every hour; they
//          resolve themselves when the condition clears.
//   ai   — the weekly (or on-demand) Claude digest; see jobs.mjs `digest`.
// Each carries an `action` the dashboard renders as a button:
//   {type:'fix', prompt}  → queue a Claude fix job in that app's repo
//   {type:'reply'}        → jump to its unanswered reviews (draft + post)
//   {type:'plan'}         → add to the roadmap board
//   {type:'open', href}   → just a link inside the dashboard
import { all, get, exec, now, daysAgo, snapshots } from './db.mjs';
import { total, delta } from './metrics.mjs';
import { staleInsight } from './organizer.mjs';

function upsert(seen, key, i) {
  seen.add(key);
  const cur = get('SELECT status FROM insights WHERE key = ?', key);
  if (!cur) {
    exec(`INSERT INTO insights (key, app, severity, title, detail, action, status, source, created, updated) VALUES (?, ?, ?, ?, ?, ?, 'open', 'rule', ?, ?)`,
      key, i.app || null, i.severity, i.title, i.detail, JSON.stringify(i.action || { type: 'none' }), now(), now());
  } else {
    exec(`UPDATE insights SET title = ?, detail = ?, severity = ?, action = ?, status = CASE WHEN status = 'resolved' THEN 'open' ELSE status END, updated = ? WHERE key = ?`,
      i.title, i.detail, i.severity, JSON.stringify(i.action || { type: 'none' }), now(), key);
  }
}

const pct = (x) => `${x >= 0 ? '+' : ''}${Math.round(x * 100)}%`;

export function evaluate(apps) {
  const seen = new Set();
  const listings = new Map(all("SELECT app, json FROM snapshots WHERE source = 'appstore' AND key = 'listing'").map((r) => [r.app, JSON.parse(r.json)]));

  for (const a of apps.filter((x) => !x.ignore && x.name !== 'Archived' && !x.archived)) {
    const name = a.name;
    const L = listings.get(name);

    // Unanswered critical reviews
    const unanswered = all(`SELECT rating FROM reviews WHERE app = ? AND response IS NULL AND rating <= 3 AND created >= ?`, name, daysAgo(60));
    if (unanswered.length) {
      upsert(seen, `reviews-unanswered:${name}`, {
        app: name, severity: unanswered.some((r) => r.rating <= 2) ? 'warning' : 'info',
        title: `Reply to ${unanswered.length} unanswered ${unanswered.length === 1 ? 'review' : 'reviews'} (≤3★)`,
        detail: 'Developer replies to critical reviews are public, and reviewers can update their rating after one.',
        action: { type: 'reply', href: `#/reviews?app=${encodeURIComponent(name)}&filter=unanswered` },
      });
    }

    // Current version trailing lifetime rating
    if (L?.ratingAvgCurrent && L.ratingAvg && L.ratingCountCurrent >= 5 && L.ratingAvgCurrent < L.ratingAvg - 0.3) {
      upsert(seen, `rating-current:${name}`, {
        app: name, severity: 'warning',
        title: `${L.version} is rated ${L.ratingAvgCurrent.toFixed(2)}★ vs ${L.ratingAvg.toFixed(2)}★ lifetime`,
        detail: `${L.ratingCountCurrent} ratings on the current version are trending below the app's history. Read the recent reviews for a regression.`,
        action: { type: 'open', href: `#/app/${encodeURIComponent(name)}` },
      });
    }

    // Negative review cluster
    const neg = all(`SELECT title, body FROM reviews WHERE app = ? AND rating <= 2 AND created >= ? ORDER BY created DESC LIMIT 8`, name, daysAgo(14));
    if (neg.length >= 3) {
      upsert(seen, `neg-cluster:${name}`, {
        app: name, severity: 'warning',
        title: `${neg.length} one- or two-star reviews in 14 days`,
        detail: 'A cluster usually means one regression. Let Claude look for the common cause in the code.',
        action: { type: 'fix', prompt: `Several recent 1–2★ reviews of ${name} may share a root cause. Identify the most likely regression from these public review excerpts and fix it if you can find it:\n${neg.map((r) => `- ${(r.title || '')} ${String(r.body || '').slice(0, 300)}`).join('\n')}` },
      });
    }

    // Downloads trend (all stores)
    const d = delta(name, 'downloads', 7);
    if (d.prev >= 10 && d.pct !== null && Math.abs(d.pct) >= 0.3) {
      upsert(seen, `downloads-trend:${name}`, {
        app: name, severity: d.pct < 0 ? 'warning' : 'opportunity',
        title: `Downloads ${pct(d.pct)} week over week (${Math.round(d.cur)} vs ${Math.round(d.prev)})`,
        detail: d.pct < 0 ? 'Check rankings, recent reviews, and whether a feature/promo ended.' : 'Something worked — check traffic sources, rankings and social posts that week, and do more of it.',
        action: { type: 'open', href: `#/app/${encodeURIComponent(name)}` },
      });
    }

    // Product page conversion
    const pv = total(name, 'pageViews', daysAgo(28), daysAgo(1));
    const dl = total(name, 'downloads', daysAgo(28), daysAgo(1));
    if (pv >= 150 && dl / pv < 0.06) {
      upsert(seen, `conversion:${name}`, {
        app: name, severity: 'opportunity',
        title: `Product page converts ${(100 * dl / pv).toFixed(1)}% (${Math.round(pv)} views → ${Math.round(dl)} downloads, 28d)`,
        detail: 'Low page-view → download conversion points at the first two screenshots, subtitle and promotional text.',
        action: { type: 'fix', prompt: `The App Store product page for ${name} converts only ${(100 * dl / pv).toFixed(1)}% of page views into downloads over 28 days. Improve the English promotional text and subtitle in the store metadata file (appstore-metadata.md or equivalent) to lead with the single most compelling benefit. Keep within App Store limits (subtitle 30 chars, promotional text 170 chars). Do not change other locales — they are translated separately.` },
      });
    }

    // Stale release
    if (L?.released && Date.now() - Date.parse(L.released) > 150 * 86400_000) {
      const days = Math.round((Date.now() - Date.parse(L.released)) / 86400_000);
      upsert(seen, `stale:${name}`, {
        app: name, severity: 'info', title: `${days} days since the last release (${L.version})`,
        detail: 'Regular updates help ranking and signal the app is maintained. Pick something from its roadmap or reviews.',
        action: { type: 'plan', title: `${name}: plan next update` },
      });
    }

    // Old open tickets
    const old = get(`SELECT count(*) n FROM tickets WHERE app = ? AND status IN ('new','triaged','in_progress') AND received < ?`, name, daysAgo(3)).n;
    if (old) {
      upsert(seen, `tickets-old:${name}`, {
        app: name, severity: 'warning', title: `${old} support ${old === 1 ? 'email' : 'emails'} waiting > 3 days`,
        detail: 'Open the inbox to reply, fix, or close.', action: { type: 'open', href: `#/inbox?app=${encodeURIComponent(name)}` },
      });
    }

    // Play vitals bad-behavior thresholds
    const crash = get(`SELECT value FROM facts WHERE source = 'play-vitals' AND app = ? AND metric = 'userperceivedcrashrate' ORDER BY date DESC LIMIT 1`, name)?.value;
    const anr = get(`SELECT value FROM facts WHERE source = 'play-vitals' AND app = ? AND metric = 'userperceivedanrrate' ORDER BY date DESC LIMIT 1`, name)?.value;
    if (crash > 0.0109 || anr > 0.0047) {
      upsert(seen, `vitals:${name}`, {
        app: name, severity: 'critical',
        title: `Android vitals over Play's bad-behavior line (crash ${(100 * (crash || 0)).toFixed(2)}%, ANR ${(100 * (anr || 0)).toFixed(2)}%)`,
        detail: 'Above 1.09% user-perceived crashes or 0.47% ANRs, Play reduces visibility. Check Play Console vitals for the top cluster.',
        action: { type: 'open', href: `#/app/${encodeURIComponent(name)}` },
      });
    }

    // Chart entry/exit
    const best = (date) => get(`SELECT min(position) p FROM ranks WHERE app = ? AND date = ? AND chart NOT LIKE 'search:%' AND position IS NOT NULL`, name, date)?.p;
    const latestDate = get(`SELECT max(date) d FROM ranks WHERE app = ?`, name)?.d;
    if (latestDate) {
      const now_ = best(latestDate);
      const hadHistory = get(`SELECT 1 FROM ranks WHERE app = ? AND date <= ? LIMIT 1`, name, daysAgo(7));
      const then = get(`SELECT min(position) p FROM ranks WHERE app = ? AND date <= ? AND date >= ? AND chart NOT LIKE 'search:%' AND position IS NOT NULL`, name, daysAgo(7), daysAgo(9))?.p;
      if (now_ && hadHistory && !then) upsert(seen, `chart-in:${name}`, { app: name, severity: 'opportunity', title: `Entered its category top 200 (best #${now_})`, detail: 'A good moment to post about it and keep momentum with an update.', action: { type: 'open', href: `#/app/${encodeURIComponent(name)}` } });
    }
  }

  // Website → App Store attribution
  const web = total(null, 'webViews', daysAgo(28), daysAgo(1));
  const webRef = get(`SELECT coalesce(sum(value),0) v FROM facts WHERE source = 'asc-analytics' AND metric = 'page_view' AND dim = 'source' AND dval LIKE '%eb%eferrer%' AND date >= ?`, daysAgo(28)).v;
  if (web >= 300 && webRef < web * 0.02) {
    upsert(seen, 'web-campaign', {
      severity: 'opportunity',
      title: 'Tag your website\'s App Store links with campaign tokens',
      detail: `${Math.round(web)} app-page views on the site in 28 days, but App Store Connect attributes only ${Math.round(webRef)} product page views to web referrers. Adding pt=<provider>&ct=<site>-<page> to App Store links makes site → download conversion measurable in ASC without any tracking.`,
      action: { type: 'plan', title: 'Add ASC campaign tokens to site App Store links' },
    });
  }

  // Xcode Organizer's crash cache (App Store production crashes) only refreshes while Organizer is open.
  // Keyed by ISO week: at most one nudge a week, and a dismissed one stays dismissed for that week.
  try {
    const org = JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'crashes' AND app = '_meta' AND key = 'organizer'`)?.json || 'null');
    const i = staleInsight(org);
    if (i) upsert(seen, i.key, i);
  } catch { /* no organizer snapshot yet */ }

  // Auto-resolve rule insights whose condition cleared.
  for (const r of all(`SELECT key FROM insights WHERE source = 'rule' AND status = 'open'`)) {
    if (!seen.has(r.key)) exec(`UPDATE insights SET status = 'resolved', updated = ? WHERE key = ?`, now(), r.key);
  }
  return seen.size;
}

// Aggregate, numbers-first snapshot for the AI digest (no PII: review text only).
export function buildSnapshot() {
  const listings = new Map(all("SELECT app, json FROM snapshots WHERE source = 'appstore' AND key = 'listing'").map((r) => [r.app, JSON.parse(r.json)]));
  const appsSeen = all(`SELECT DISTINCT app FROM facts WHERE app NOT LIKE '\\_%' ESCAPE '\\' UNION SELECT DISTINCT app FROM reviews UNION SELECT app FROM snapshots WHERE source='appstore'`).map((r) => r.app);
  const apps = appsSeen.map((name) => {
    const L = listings.get(name) || {};
    const m = (k) => ({ d7: Math.round(total(name, k, daysAgo(7), daysAgo(1))), d28: Math.round(total(name, k, daysAgo(28), daysAgo(1))), prev28: Math.round(total(name, k, daysAgo(56), daysAgo(29))) });
    return {
      name, version: L.version, released: L.released, price: L.formattedPrice, genre: L.genre,
      rating: L.ratingAvg && +L.ratingAvg.toFixed(2), ratings: L.ratingCount, ratingCurrent: L.ratingAvgCurrent && +L.ratingAvgCurrent.toFixed(2),
      downloads: m('downloads'), pageViews: m('pageViews'), impressions: m('impressions'), sessions: m('sessions'), proceeds: m('proceeds'), web: m('webViews'), crashes: m('crashes'),
      bestRank: all(`SELECT chart, country, position FROM ranks WHERE app = ? AND date = (SELECT max(date) FROM ranks WHERE app = ?) AND position IS NOT NULL ORDER BY position LIMIT 5`, name, name),
      openTickets: all(`SELECT kind, summary, subject FROM tickets WHERE app = ? AND status IN ('new','triaged','in_progress') LIMIT 10`, name),
      recentReviews: all(`SELECT store, rating, substr(coalesce(title,'') || ' ' || coalesce(body,''), 1, 240) text, response IS NOT NULL answered FROM reviews WHERE app = ? ORDER BY created DESC LIMIT 8`, name),
    };
  });
  return {
    generated: now(),
    apps,
    site: { views28: Math.round(get(`SELECT coalesce(sum(value),0) v FROM facts WHERE source='web' AND app='_site' AND metric='page_views' AND dim='' AND date >= ?`, daysAgo(28)).v) },
    social: snapshots('social').map((s) => ({ key: s.key, followers: s.followers ?? s.subscribers ?? s.followers_count, posts: (s.videos || s.media || s.posts || []).slice(0, 10).map((p) => ({ app: p.app, title: p.title || p.name || String(p.caption || '').slice(0, 80), views: p.views, likes: p.likes ?? p.like_count, votes: p.votesCount })) })),
  };
}
