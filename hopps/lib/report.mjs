// Portfolio report: a print-ready HTML page (server-rendered, inline SVG, no JS)
// that headless Chrome turns into a PDF. Used by the dashboard's 📄 button,
// `hopps report`, and the automatic monthly/quarterly reports.
import { mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { all, get, daysAgo } from './db.mjs';
import { total, series, breakdown, rangeDelta, rawSeries } from './metrics.mjs';
import { resolveRange } from './ranges.mjs';
import { loadConfig, apps as loadApps, HOME_DIR } from './config.mjs';
import { localTicket } from './identity.mjs';
import { printPdf } from './browser.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = new Intl.NumberFormat('en-US');
const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? '—' : nf.format(+Number(n).toFixed(d)));
const money = (n) => (n == null ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n));
const pct = (p) => (p == null ? '<span class="muted">—</span>' : `<span class="${p >= 0 ? 'up' : 'down'}">${p >= 0 ? '▲' : '▼'} ${Math.abs(Math.round(p * 100))}%</span>`);

function lineSvg(data, { w = 680, h = 170, color = '#2a78d6' } = {}) {
  const vals = data.map((d) => d.value ?? 0);
  const max = Math.max(1, ...vals);
  const nice = (() => { const e = 10 ** Math.floor(Math.log10(max)); return Math.ceil(max / e) * e; })();
  const L = 46, R = 8, T = 8, B = 20, n = Math.max(2, data.length);
  const x = (i) => L + (i / (n - 1)) * (w - L - R), y = (v) => T + (1 - v / nice) * (h - T - B);
  if (!vals.some(Boolean)) return `<svg viewBox="0 0 ${w} ${h}" width="100%"><text x="${w / 2}" y="${h / 2}" text-anchor="middle" fill="#898781" font-size="12">No data in this period</text></svg>`;
  const d = data.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value ?? 0).toFixed(1)}`).join('');
  const grid = [0, 0.5, 1].map((f) => `<line x1="${L}" x2="${w - R}" y1="${y(nice * f)}" y2="${y(nice * f)}" stroke="#e1e0d9"/><text x="${L - 6}" y="${y(nice * f) + 4}" text-anchor="end" font-size="10" fill="#898781">${fmt(nice * f)}</text>`).join('');
  const lbl = (i, a) => `<text x="${x(i)}" y="${h - 4}" text-anchor="${a}" font-size="10" fill="#898781">${esc(data[i]?.date?.slice(5) || '')}</text>`;
  return `<svg viewBox="0 0 ${w} ${h}" width="100%">${grid}<path d="${d}L${x(n - 1)},${y(0)}L${x(0)},${y(0)}Z" fill="${color}" opacity=".10"/><path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>${lbl(0, 'start')}${lbl(n - 1, 'end')}</svg>`;
}

function barsHtml(items, limit = 8) {
  if (!items?.length) return '<p class="muted small">No data in this period.</p>';
  const top = items.slice(0, limit), max = Math.max(...top.map((i) => i.value), 1);
  return `<table class="bars">${top.map((i) => `<tr><td class="lbl">${esc(i.label || '(unknown)')}</td><td class="trk"><div style="width:${(100 * i.value / max).toFixed(1)}%"></div></td><td class="num">${fmt(i.value)}</td></tr>`).join('')}</table>`;
}
const mergeSources = (obj) => {
  const m = new Map();
  for (const items of Object.values(obj || {})) for (const i of items) m.set(i.label, (m.get(i.label) || 0) + i.value);
  return [...m].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value);
};

export async function reportHtml(rangeKey = 'lm', opts = {}) {
  const r = resolveRange(rangeKey, opts);
  const cfg = await loadConfig();
  const appsList = (await loadApps(cfg)).filter((a) => !a.ignore && a.name !== 'Archived');
  const listings = new Map(all("SELECT app, json FROM snapshots WHERE source='appstore' AND key='listing'").map((x) => [x.app, JSON.parse(x.json)]));
  const K = (k) => rangeDelta(null, k, r);
  const dl = K('downloads'), pv = K('pageViews'), pr = K('proceeds'), ss = K('sessions'), wv = K('webViews');
  const site = (a, b) => get(`SELECT coalesce(sum(value),0) v FROM facts WHERE source='web' AND app='_site' AND metric='page_views' AND dim='' AND date BETWEEN ? AND ?`, a, b).v;
  const siteCur = site(r.from, r.to), sitePrev = r.noPrev ? null : site(r.prevFrom, r.prevTo);
  const rv = all(`SELECT * FROM reviews WHERE substr(created,1,10) BETWEEN ? AND ? ORDER BY created DESC`, r.from, r.to);
  const rvAvg = rv.length ? rv.reduce((s, x) => s + (x.rating || 0), 0) / rv.length : null;
  const stars = [5, 4, 3, 2, 1].map((n) => ({ label: `${n}★`, value: rv.filter((x) => x.rating === n).length }));
  const replies = get(`SELECT count(*) n FROM reviews WHERE substr(responded_at,1,10) BETWEEN ? AND ?`, r.from, r.to).n;
  const tIn = all(`SELECT app, kind, status FROM tickets WHERE substr(received,1,10) BETWEEN ? AND ?`, r.from, r.to);
  const shipped = all(`SELECT id, app, title, commit_sha, risk, updated FROM jobs WHERE kind='fix' AND status='shipped' AND substr(updated,1,10) BETWEEN ? AND ? ORDER BY id`, r.from, r.to);
  let ratingW = 0, ratingN = 0;
  for (const l of listings.values()) if (l.ratingAvg && l.ratingCount) { ratingW += l.ratingAvg * l.ratingCount; ratingN += l.ratingCount; }
  const rows = appsList.map((a) => {
    const l = listings.get(a.name) || {};
    const d = rangeDelta(a.name, 'downloads', r);
    return { name: a.name, icon: l.icon, d, pv: total(a.name, 'pageViews', r.from, r.to), proceeds: total(a.name, 'proceeds', r.from, r.to), rating: l.ratingAvg, ratings: l.ratingCount,
      reviews: rv.filter((x) => x.app === a.name).length, web: total(a.name, 'webViews', r.from, r.to),
      rank: get(`SELECT min(position) p FROM ranks WHERE app = ? AND date BETWEEN ? AND ? AND chart NOT LIKE 'search:%' AND position IS NOT NULL`, a.name, r.from, r.to)?.p };
  }).sort((a, b) => b.d.cur - a.d.cur || (b.ratings || 0) - (a.ratings || 0));
  const storeSplit = [['App Store', ['asc-sales', 'downloads']], ['Google Play', ['play', 'play_daily_user_installs']], ['Microsoft Store', ['msstore', 'downloads']]]
    .map(([label, [src, m]]) => ({ label, value: get(`SELECT coalesce(sum(value),0) v FROM facts WHERE source=? AND metric=? AND dim='' AND date BETWEEN ? AND ?`, src, m, r.from, r.to).v })).filter((x) => x.value);
  const releases = [];
  for (const s of all("SELECT app, json FROM snapshots WHERE source='asc' AND key='versions'")) {
    for (const [p, list] of Object.entries(JSON.parse(s.json).platforms || {})) for (const v of list) if (v.created && v.created.slice(0, 10) >= r.from && v.created.slice(0, 10) <= r.to) releases.push({ app: s.app, p, ...v });
  }
  releases.sort((a, b) => a.created.localeCompare(b.created));
  const social = Object.fromEntries(all("SELECT key, json FROM snapshots WHERE source='social'").map((x) => [x.key, JSON.parse(x.json)]));
  const follow = (src, metric = 'followers') => {
    const cur = get(`SELECT value FROM facts WHERE source=? AND app='_social' AND metric=? AND dim='' AND date <= ? ORDER BY date DESC LIMIT 1`, src, metric, r.to)?.value;
    const start = get(`SELECT value FROM facts WHERE source=? AND app='_social' AND metric=? AND dim='' AND date >= ? ORDER BY date LIMIT 1`, src, metric, r.from)?.value;
    return { cur, change: cur != null && start != null ? cur - start : null };
  };
  const insights = all(`SELECT app, severity, title, detail FROM insights WHERE status='open' ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 WHEN 'opportunity' THEN 2 ELSE 3 END LIMIT 8`);
  const lowReviews = rv.filter((x) => x.rating <= 2).slice(0, 5);
  const generated = new Date().toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short' });
  const vs = r.noPrev ? '' : `<span class="muted small"> vs ${esc(r.prevFrom)} – ${esc(r.prevTo)}</span>`;
  const kpi = (label, v, p, sub = '') => `<div class="kpi"><div class="l">${label}</div><div class="v">${v}</div><div class="d">${p === undefined ? '' : pct(p)} ${sub}</div></div>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Hopps report · ${esc(r.label)}</title><style>
  @page { size: Letter; margin: 14mm 13mm; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, system-ui, "Segoe UI", sans-serif; color: #0b0b0b; font-size: 11px; line-height: 1.45; margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  h1 { font-size: 26px; margin: 0; letter-spacing: -.01em; } h2 { font-size: 14px; margin: 18px 0 8px; padding-bottom: 4px; border-bottom: 1px solid #e1e0d9; break-after: avoid; }
  h3 { font-size: 11px; margin: 0 0 6px; color: #52514e; text-transform: uppercase; letter-spacing: .05em; }
  .muted { color: #898781; } .small { font-size: 10px; } .up { color: #006300; font-weight: 600; } .down { color: #d03b3b; font-weight: 600; }
  .cover { display: flex; align-items: center; gap: 14px; padding: 6px 0 14px; border-bottom: 3px solid #1baf7a; margin-bottom: 6px; }
  .cover .b { font-size: 40px; } .cover .meta { color: #52514e; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
  .kpi { border: 1px solid #e1e0d9; border-radius: 8px; padding: 8px 10px; break-inside: avoid; }
  .kpi .l { color: #52514e; font-size: 10px; } .kpi .v { font-size: 20px; font-weight: 650; letter-spacing: -.02em; } .kpi .d { font-size: 10px; min-height: 13px; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; } .three { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
  .box { break-inside: avoid; }
  table { width: 100%; border-collapse: collapse; } th { text-align: left; font-size: 9px; text-transform: uppercase; letter-spacing: .04em; color: #52514e; border-bottom: 1px solid #c3c2b7; padding: 4px 5px; }
  td { padding: 4px 5px; border-bottom: 1px solid #efeee9; vertical-align: middle; } tr { break-inside: avoid; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .app { display: flex; align-items: center; gap: 6px; font-weight: 600; } .app img { width: 16px; height: 16px; border-radius: 4px; }
  table.bars td { border: 0; padding: 2px 4px; } table.bars .lbl { width: 38%; color: #52514e; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 0; }
  table.bars .trk div { height: 8px; background: #2a78d6; border-radius: 0 3px 3px 0; }
  .sev { font-weight: 700; font-size: 9px; text-transform: uppercase; } .sev.critical { color: #d03b3b; } .sev.warning { color: #a86b00; } .sev.opportunity { color: #2a78d6; } .sev.info { color: #898781; }
  .quote { border-left: 3px solid #e1e0d9; padding: 3px 8px; margin: 5px 0; color: #333; }
  .foot { margin-top: 18px; color: #898781; font-size: 9px; border-top: 1px solid #e1e0d9; padding-top: 6px; }
  </style></head><body>
  <div class="cover"><span class="b">🐰</span><div><h1>Portfolio report · ${esc(r.label)}</h1><div class="meta">${esc(r.from)} – ${esc(r.to)} (${r.days} days)${vs} · generated ${esc(generated)} by Hopps</div></div></div>

  <h2>Headlines</h2>
  <div class="kpis">
    ${kpi('Downloads (all stores)', fmt(dl.cur), dl.pct)}
    ${kpi('Product page views', fmt(pv.cur), pv.pct, pv.cur ? `· ${(100 * dl.cur / pv.cur).toFixed(1)}% conversion` : '')}
    ${kpi('Proceeds (≈ USD)', money(pr.cur), pr.pct)}
    ${kpi('Sessions', fmt(ss.cur), ss.pct)}
    ${kpi('Avg App Store rating', ratingN ? (ratingW / ratingN).toFixed(2) : '—', undefined, `${fmt(ratingN)} ratings`)}
    ${kpi('Reviews received', fmt(rv.length), undefined, rvAvg ? `avg ${rvAvg.toFixed(2)}★ · ${replies} replied` : '')}
    ${kpi('Support emails', fmt(tIn.length), undefined, `${shipped.length} fixes shipped`)}
    ${kpi('Website views', fmt(siteCur), sitePrev ? (siteCur - sitePrev) / sitePrev : null, `${fmt(wv.cur)} on app pages`)}
  </div>

  <div class="two">
    <div class="box"><h2>Downloads per day</h2>${lineSvg(series(null, 'downloads', r.from, r.to))}</div>
    <div class="box"><h2>Website views per day</h2>${lineSvg(rawSeries('web', '_site', 'page_views', r.from, r.to), { color: '#1baf7a' })}</div>
  </div>

  <h2>Apps</h2>
  <table><thead><tr><th>App</th><th class="num">Downloads</th><th class="num">Change</th><th class="num">Page views</th><th class="num">Proceeds</th><th class="num">Rating</th><th class="num">Reviews</th><th class="num">Web views</th><th class="num">Best rank</th></tr></thead><tbody>
  ${rows.map((a) => `<tr><td><span class="app">${a.icon ? `<img src="${esc(a.icon)}">` : ''}${esc(a.name)}</span></td><td class="num">${fmt(a.d.cur)}</td><td class="num">${pct(a.d.pct)}</td><td class="num">${fmt(a.pv)}</td><td class="num">${a.proceeds ? money(a.proceeds) : '—'}</td><td class="num">${a.rating ? `${a.rating.toFixed(2)}★ <span class="muted">(${fmt(a.ratings)})</span>` : '—'}</td><td class="num">${a.reviews || '—'}</td><td class="num">${a.web ? fmt(a.web) : '—'}</td><td class="num">${a.rank ? `#${a.rank}` : '—'}</td></tr>`).join('')}
  </tbody></table>

  <div class="three">
    <div class="box"><h2>Devices</h2>${barsHtml(mergeSources(breakdown(null, 'downloads', 'device', r.from, r.to, 10)))}</div>
    <div class="box"><h2>Countries</h2>${barsHtml(mergeSources(breakdown(null, 'downloads', 'country', r.from, r.to, 10)))}</div>
    <div class="box"><h2>Stores</h2>${barsHtml(storeSplit)}</div>
  </div>

  <div class="two">
    <div class="box"><h2>Reviews</h2>${rv.length ? barsHtml(stars, 5) : '<p class="muted">No reviews in this period.</p>'}
      ${lowReviews.length ? `<h3 style="margin-top:8px">Critical reviews</h3>${lowReviews.map((x) => `<div class="quote"><b>${'★'.repeat(x.rating)}</b> ${esc(x.app)} · ${esc(x.title || '')} — ${esc(String(x.body || '').slice(0, 220))}</div>`).join('')}` : ''}</div>
    <div class="box"><h2>Support &amp; fixes</h2>
      ${tIn.length ? barsHtml(mergeSources({ x: Object.entries(tIn.reduce((m, t) => (m[`${t.app} · ${t.kind}`] = (m[`${t.app} · ${t.kind}`] || 0) + 1, m), {})).map(([label, value]) => ({ label, value })) }), 8) : '<p class="muted">No support email in this period.</p>'}
      ${shipped.length ? `<h3 style="margin-top:8px">Shipped by Claude</h3>${shipped.map((j) => `<div class="small">• ${esc(j.title)} <span class="muted">${esc(j.commit_sha || '')} · ${esc(j.risk || '')}</span></div>`).join('')}` : ''}</div>
  </div>

  <div class="two">
    <div class="box"><h2>Releases</h2>${releases.length ? `<table><tbody>${releases.map((v) => `<tr><td>${esc(v.created.slice(0, 10))}</td><td><b>${esc(v.app)}</b> ${esc(v.version)}</td><td class="muted">${esc(v.p)} · ${esc(String(v.state).replace(/_/g, ' ').toLowerCase())}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No new versions created in this period.</p>'}</div>
    <div class="box"><h2>Social</h2><table><tbody>
      ${[['YouTube views', follow('youtube', 'views_total')], ['Instagram followers', follow('instagram')], ['X followers', follow('x')]].map(([l, f]) => `<tr><td>${l}</td><td class="num">${fmt(f.cur)}</td><td class="num">${f.change == null ? '' : `${f.change >= 0 ? '+' : ''}${fmt(f.change)}`}</td></tr>`).join('')}
      ${(social.producthunt?.posts || []).filter((p) => p.votesCount != null).slice(0, 6).map((p) => `<tr><td>PH · ${esc(p.name)}</td><td class="num">▲ ${fmt(p.votesCount)}</td><td class="num">${p.dailyRank ? `#${p.dailyRank} day` : ''}</td></tr>`).join('')}
    </tbody></table></div>
  </div>

  ${insights.length ? `<h2>What to do next</h2><table><tbody>${insights.map((i) => `<tr><td style="width:80px"><span class="sev ${esc(i.severity)}">${esc(i.severity)}</span></td><td><b>${i.app ? `${esc(i.app)} · ` : ''}${esc(i.title)}</b><div class="muted small">${esc(i.detail)}</div></td></tr>`).join('')}</tbody></table>` : ''}

  <div class="foot">Sources: App Store Connect (Sales &amp; Trends, Analytics Reports, reviews), iTunes public lookup &amp; charts, Google Play, Microsoft Store, Cloudflare edge analytics, public social profiles. Proceeds converted to USD at recent rates (approximate). No tracking SDKs in any app.</div>
  </body></html>`;
}

export function reportsDir(cfg) {
  return cfg.reports?.dir?.replace(/^~(?=\/)/, homedir()) || join(homedir(), 'Documents', 'Hopps Reports');
}

// Render a range to a PDF file. Returns the path.
export async function writeReport(cfg, rangeKey, outPath) {
  const r = resolveRange(rangeKey);
  const tmp = join(tmpdir(), `hopps-report-${process.pid}-${Date.now()}.pdf`);
  // The ticket lets Chrome read the page even where loopback alone isn't trusted (lib/identity.mjs).
  await printPdf(`http://127.0.0.1:${cfg.port}/report?range=${encodeURIComponent(r.key)}&ticket=${localTicket(HOME_DIR, 'report')}`, tmp);
  if (!outPath) return tmp;
  await mkdir(join(outPath, '..'), { recursive: true });
  await rename(tmp, outPath).catch(async () => { const { copyFile, rm } = await import('node:fs/promises'); await copyFile(tmp, outPath); await rm(tmp, { force: true }); });
  return outPath;
}

// Automatic reports: on/after the 2nd of each month (yesterday's sales are in by then)
// write last month's; on/after the 2nd of Jan/Apr/Jul/Oct also last quarter's.
// Missing files are caught up the next time the daemon runs.
export async function scheduledReports(log = () => {}) {
  const cfg = await loadConfig();
  const now = new Date();
  const out = [];
  const dir = reportsDir(cfg);
  // Yearly reports defined in config (e.g. a yearly usage report).
  for (const def of cfg.customReports || []) {
    const [mm, dd] = String(def.yearly || '').split('-').map(Number);
    if (!mm || !dd) continue;
    const dueToday = now.getMonth() + 1 > mm || (now.getMonth() + 1 === mm && now.getDate() >= dd);
    if (!dueToday || (def.firstYear && now.getFullYear() < def.firstYear)) continue;
    const p = customReportPath(cfg, def, now.getFullYear());
    if (existsSync(p)) continue;
    try { out.push(await runCustomReport(cfg, def, { year: now.getFullYear(), log })); } catch (e) { log(`${def.name}: FAILED ${e.message}`); }
  }
  if (now.getDate() < 2) { for (const p of out) log(`saved ${p}`); return out; }
  if (cfg.reports?.monthly !== false) {
    const r = resolveRange('lm');
    const p = join(dir, r.from.slice(0, 4), `Hopps ${r.from.slice(0, 7)} Monthly.pdf`);
    if (!existsSync(p)) { await writeReport(cfg, 'lm', p); out.push(p); }
  }
  if (cfg.reports?.quarterly !== false) {
    const r = resolveRange('lq');
    const q = Math.floor(Number(r.from.slice(5, 7)) / 3) + 1;
    const p = join(dir, r.from.slice(0, 4), `Hopps ${r.from.slice(0, 4)} Q${q} Quarterly.pdf`);
    if (!existsSync(p)) { await writeReport(cfg, 'lq', p); out.push(p); }
  }
  for (const p of out) log(`saved ${p}`);
  return out;
}

// ---- custom yearly reports ------------------------------------------------------------------
// config.customReports: [{ name, app (Rocket app name or project), script (repo-relative node
//   script), args?, env?, yearly: "MM-DD", file: "… {year}.md", due?: { from: "MM-DD", days } }]
// The script runs from a fresh worktree of the repo's origin/<default> (so it's always the
// committed version), with --out pointing into Reports/<year>/. Hopps then raises an alert with
// the deadline and a Mac notification. It only writes a file — sending it stays with you.
export function customReportPath(cfg, def, year) {
  return join(reportsDir(cfg), String(year), String(def.file || `${def.name} {year}.md`).replace('{year}', year));
}

export async function runCustomReport(cfg, def, { year = new Date().getFullYear(), log = () => {} } = {}) {
  const { execFile, spawn } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { relative } = await import('node:path');
  const { rm } = await import('node:fs/promises');
  const { loadRocket } = await import('./config.mjs');
  const { exec, now } = await import('./db.mjs');
  const pexec = promisify(execFile);
  const rc = await loadRocket();
  const app = (rc.apps || []).find((a) => a.name === def.app);
  const dir = app?.dir || cfg.projects?.[def.app]?.replace?.(/^~(?=\/)/, homedir());
  if (!dir) throw new Error(`no checkout for ${def.app}`);
  const repo = (await pexec('git', ['rev-parse', '--show-toplevel'], { cwd: dir })).stdout.trim();
  const branch = ((await pexec('git', ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { cwd: repo }).catch(() => ({ stdout: 'refs/remotes/origin/main' }))).stdout.trim()).replace('refs/remotes/origin/', '');
  const wt = join(cfg.jobs.worktreeRoot, `report-${String(def.name).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36)}`);
  await (await import('./config.mjs')).ensurePrivateDir(cfg.jobs.worktreeRoot);
  await pexec('git', ['fetch', '-q', 'origin', branch], { cwd: repo });
  await pexec('git', ['worktree', 'add', '--detach', wt, `origin/${branch}`], { cwd: repo });
  const outPath = customReportPath(cfg, def, year);
  await mkdir(join(outPath, '..'), { recursive: true });
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CLAUDECODE|ANTHROPIC_BASE_URL)/.test(k)));
    Object.assign(env, def.env || {});
    const cwd = join(wt, relative(repo, dir));
    let tail = '';
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--no-warnings', def.script, ...(def.args || []), '--out', outPath], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const on = (d) => { tail = (tail + d).slice(-4000); };
      child.stdout.on('data', on); child.stderr.on('data', on);
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${def.script} exited ${code}: ${tail.slice(-400)}`))));
    });
    const checks = tail.split('\n').filter((l) => /^!/.test(l)).map((l) => l.replace(/^!\s*/, '• ')).join('\n');
    let due = '';
    if (def.due?.from && def.due?.days) {
      const d = new Date(`${year}-${def.due.from}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + def.due.days);
      due = d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    }
    exec(`INSERT INTO insights (key, app, severity, title, detail, action, status, source, created, updated) VALUES (?, ?, 'warning', ?, ?, ?, 'open', 'rule', ?, ?)
      ON CONFLICT (key) DO UPDATE SET status = 'open', detail = excluded.detail, updated = excluded.updated`,
    `custom-report:${def.name}:${year}`, def.app, `${def.name} ${year} is ready${due ? ` — send by ${due}` : ''}`,
    `Saved to ${outPath}. Review it, then send it yourself.${checks ? `\nCheck before sending:\n${checks}` : ''}`,
    JSON.stringify({ type: 'none' }), now(), now());
    if (process.platform === 'darwin') execFile('osascript', ['-e', `display notification "Saved to Hopps Reports/${year}${due ? ` — send by ${due}` : ''}" with title "🐰 ${String(def.name).replace(/"/g, '')} is ready" sound name "Glass"`], () => {});
    log(`${def.name}: saved ${outPath}`);
    return outPath;
  } finally {
    await pexec('git', ['worktree', 'remove', '--force', wt], { cwd: repo }).catch(() => rm(wt, { recursive: true, force: true }));
  }
}
