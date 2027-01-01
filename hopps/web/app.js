// Hopps dashboard — vanilla ES module, no build step.
// Every piece of text that came from a store, an email or a model goes through esc().
import { mountGlobe, binsFor, countryNames } from './globe.js';
import { replyLength, savedReply, saveReply, forgetReply } from './replies.js';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const view = $('#view');

async function api(path, body) {
  const r = await fetch(`/api${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-hopps': '1' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 3200); }

// ---- formatting ---------------------------------------------------------------
const nf = new Intl.NumberFormat();
const fmt = (n, d = 0) => (n == null || Number.isNaN(n) ? '—' : Math.abs(n) >= 10000 ? new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n) : nf.format(+Number(n).toFixed(d)));
const money = (n) => (n == null ? '—' : new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: n < 100 ? 2 : 0 }).format(n));
const pctTxt = (p) => (p == null ? '' : `${p >= 0 ? '▲' : '▼'} ${Math.abs(Math.round(p * 100))}%`);
const deltaHtml = (p, label = 'vs prior') => (p == null ? `<span class="delta">${label}: —</span>` : `<span class="delta ${p >= 0 ? 'up' : 'down'}">${pctTxt(p)} <span class="muted">${label}</span></span>`);
const stars = (r) => (r == null ? '' : `<span class="stars" aria-label="${r} stars">${'★'.repeat(Math.round(r))}${'☆'.repeat(5 - Math.round(r))}</span>`);
const ago = (iso) => { if (!iso) return ''; const s = (Date.now() - Date.parse(iso)) / 1000; if (s < 90) return 'just now'; if (s < 3600) return `${Math.round(s / 60)}m ago`; if (s < 86400 * 2) return `${Math.round(s / 3600)}h ago`; return `${Math.round(s / 86400)}d ago`; };
const storeName = { appstore: 'App Store', play: 'Google Play', msstore: 'Microsoft Store' };
// Pill colour classes. Not "review": that's the class of a whole review entry (padding + divider).
const stateClass = (s) => (/READY_FOR_SALE|READY_FOR_DISTRIBUTION/.test(s) ? 'live' : /REVIEW/.test(s) ? 'pending' : /REJECT|INVALID/.test(s) ? 'bad' : 'prep');
const stateLabel = (s) => String(s || '').replace(/_/g, ' ').toLowerCase();
const icon = (src, cls = '') => (src ? `<img class="appicon ${cls}" src="${esc(src)}" alt="" loading="lazy">` : `<span class="appicon ${cls}"></span>`);

// ---- charts -------------------------------------------------------------------
// Line/area chart: one or more series of {date, value}. Drawn at the container's real
// pixel width (so text stays 11–12px on a phone), with crosshair + tooltip on hover/touch.
const charts = new Map();
function lineChart(seriesList, opts = {}) {
  const id = `c${Math.random().toString(36).slice(2, 8)}`;
  charts.set(id, { seriesList, opts });
  const legend = seriesList.length > 1 && opts.kind !== 'rank' ? `<div class="legend">${seriesList.map((s, i) => `<span><i style="background:var(--s${i + 1})"></i>${esc(s.label)}</span>`).join('')}</div>` : '';
  return `${opts.title ? `<h3 style="margin:10px 0 4px">${esc(opts.title)}</h3>` : ''}${legend}<div class="chart" id="${id}" style="height:${opts.height || 200}px"></div>`;
}
function mountCharts() {
  for (const [id, { seriesList, opts }] of charts) {
    const el = document.getElementById(id);
    if (!el) { charts.delete(id); continue; }
    if (opts.kind === 'rank') drawRank(el, seriesList, opts); else drawLine(el, seriesList, opts);
  }
}
window.addEventListener('resize', () => { clearTimeout(mountCharts.t); mountCharts.t = setTimeout(mountCharts, 150); });
function drawLine(el, seriesList, { height = 200, money: isMoney = false } = {}) {
  const W = Math.max(240, el.clientWidth), H = height, L = 46, R = 10, T = 10, B = 22;
  const all = seriesList.flatMap((s) => s.data.map((p) => p.value ?? 0));
  const max = Math.max(1, ...all);
  const nice = (() => { const e = 10 ** Math.floor(Math.log10(max)); return Math.ceil(max / e) * e; })();
  const n = Math.max(...seriesList.map((s) => s.data.length), 2);
  const x = (i) => L + (i / Math.max(1, n - 1)) * (W - L - R);
  const y = (v) => T + (1 - (v ?? 0) / nice) * (H - T - B);
  const isEmpty = all.every((v) => !v);
  const grid = (isEmpty ? [0] : [0, 0.5, 1]).map((f) => `<line x1="${L}" x2="${W - R}" y1="${y(nice * f)}" y2="${y(nice * f)}" stroke="var(--grid)" stroke-width="1"/><text x="${L - 8}" y="${y(nice * f) + 4}" text-anchor="end" font-size="11" fill="var(--muted)">${isMoney ? money(nice * f) : fmt(nice * f, nice < 10 ? 1 : 0)}</text>`).join('');
  const dates = seriesList[0]?.data.map((p) => p.date) || [];
  const ticks = W < 420 ? [0, n - 1] : [0, Math.floor((n - 1) / 2), n - 1];
  const xt = ticks.filter((v, i, a) => a.indexOf(v) === i).map((i) => `<text x="${x(i)}" y="${H - 5}" text-anchor="${i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}" font-size="11" fill="var(--muted)">${esc((dates[i] || '').slice(5))}</text>`).join('');
  const paths = seriesList.map((s, si) => {
    // break the line across missing days rather than drawing them as zero
    let d = '', pen = false;
    s.data.forEach((p, i) => { if (p.value == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`; pen = true; });
    const filled = s.data.map((p, i) => [x(i), y(p.value ?? 0)]);
    const area = si === 0 && seriesList.length === 1 && d ? `<path d="${filled.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('')}L${x(n - 1)},${y(0)}L${x(0)},${y(0)}Z" fill="var(--s1-wash)"/>` : '';
    return `${area}<path d="${d}" fill="none" stroke="var(--s${si + 1})" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  }).join('');
  const empty = isEmpty ? `<text x="${(L + W) / 2}" y="${H / 2}" text-anchor="middle" fill="var(--muted)" font-size="13">No data yet</text>` : '';
  el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(seriesList.map((s) => s.label).join(', '))} over time">${grid}${xt}${paths}${empty}<line class="cross" y1="${T}" y2="${H - B}" stroke="var(--axis)" stroke-width="1" style="display:none"/><circle class="pt" r="4" fill="var(--s1)" stroke="var(--surface)" stroke-width="2" style="display:none"/><rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent"/></svg><div class="tip"></div>`;
  const svg = el.querySelector('svg'), tip = el.querySelector('.tip'), cross = el.querySelector('.cross'), pt = el.querySelector('.pt');
  const move = (ev) => {
    const r = svg.getBoundingClientRect();
    const px = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left;
    const i = Math.max(0, Math.min(n - 1, Math.round(((px - L) / (W - L - R)) * (n - 1))));
    const v0 = seriesList[0].data[i]?.value;
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.style.display = '';
    if (v0 != null) { pt.setAttribute('cx', x(i)); pt.setAttribute('cy', y(v0)); pt.style.display = ''; } else pt.style.display = 'none';
    tip.style.display = 'block';
    tip.style.left = `${Math.min(Math.max(x(i), 70), W - 70)}px`;
    tip.style.top = `${y(Math.max(...seriesList.map((s) => s.data[i]?.value ?? 0)))}px`;
    tip.innerHTML = `<span class="muted">${esc(dates[i])}</span>${seriesList.map((s) => `<b>${seriesList.length > 1 ? `${esc(s.label)}: ` : ''}${s.data[i]?.value == null ? '—' : isMoney ? money(s.data[i].value) : fmt(s.data[i].value)}</b>`).join('')}`;
  };
  svg.addEventListener('mousemove', move); svg.addEventListener('touchmove', move, { passive: true });
  svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; cross.style.display = 'none'; pt.style.display = 'none'; });
}

function spark(values, w = 90, h = 24) {
  const v = values.map((x) => x ?? 0);
  if (!v.some(Boolean)) return '<span class="muted small">—</span>';
  const max = Math.max(...v, 1);
  const d = v.map((p, i) => `${i ? 'L' : 'M'}${((i / (v.length - 1)) * w).toFixed(1)},${(h - 2 - (p / max) * (h - 4)).toFixed(1)}`).join('');
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><path d="${d}" fill="none" stroke="var(--s1)" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
}

// ---- App Store charts ---------------------------------------------------------------------
const GENRES = { 36: 'All apps', 6000: 'Business', 6001: 'Weather', 6002: 'Utilities', 6003: 'Travel', 6004: 'Sports', 6005: 'Social Networking', 6006: 'Reference', 6007: 'Productivity', 6008: 'Photo & Video', 6009: 'News', 6010: 'Navigation', 6011: 'Music', 6012: 'Lifestyle', 6013: 'Health & Fitness', 6014: 'Games', 6015: 'Finance', 6016: 'Entertainment', 6017: 'Education', 6018: 'Books', 6020: 'Medical', 6023: 'Food & Drink', 6024: 'Shopping', 6026: 'Developer Tools', 6027: 'Graphics & Design',
  7001: 'Action', 7002: 'Adventure', 7003: 'Arcade', 7004: 'Board', 7005: 'Card', 7006: 'Casino', 7009: 'Family', 7011: 'Music', 7012: 'Puzzle', 7013: 'Racing', 7014: 'Role Playing', 7015: 'Simulation', 7016: 'Sports', 7017: 'Strategy', 7018: 'Trivia', 7019: 'Word',
  12001: 'Business', 12002: 'Developer Tools', 12003: 'Education', 12004: 'Entertainment', 12005: 'Finance', 12006: 'Games', 12007: 'Health & Fitness', 12008: 'Lifestyle', 12010: 'Medical', 12011: 'Music', 12012: 'News', 12013: 'Photography', 12014: 'Productivity', 12015: 'Reference', 12016: 'Social Networking', 12017: 'Sports', 12018: 'Travel', 12019: 'Utilities', 12020: 'Video', 12021: 'Weather', 12022: 'Graphics & Design' };
function chartLabel(chart) {
  if (chart.startsWith('search:')) return `🔎 “${chart.slice(7)}”`;
  const m = /^top(free|paid|grossing)(ipad|mac)?(?:applications|apps):(\d+)$/.exec(chart);
  if (!m) return chart;
  return `Top ${m[1] === 'paid' ? 'Paid' : m[1] === 'grossing' ? 'Grossing' : 'Free'} · ${m[2] === 'ipad' ? 'iPad' : m[2] === 'mac' ? 'Mac' : 'iPhone'} · ${GENRES[m[3]] || `genre ${m[3]}`}`;
}
// Rank over time: #1 at the top. Each line is one chart (best storefront per day); ◆ marks a
// ranking entered by hand.
function rankChart(seriesList, opts = {}) { return lineChart(seriesList, { ...opts, kind: 'rank' }); }
function drawRank(el, seriesList, { height = 220, marks = [] } = {}) {
  const W = Math.max(240, el.clientWidth), H = height, L = 40, R = 12, T = 12, B = 22;
  const dates = [...new Set([...seriesList.flatMap((s) => s.data.map((p) => p.date)), ...marks.map((m) => m.date)])].sort();
  if (dates.length) dates.push(new Date().toISOString().slice(0, 10)); // the axis runs to today
  if (!dates.length) { el.innerHTML = '<div class="empty small">No chart placements recorded yet.</div>'; return; }
  const worst = Math.max(10, ...seriesList.flatMap((s) => s.data.map((p) => p.position)), ...marks.map((m) => m.position));
  const max = worst <= 10 ? 10 : worst <= 25 ? 25 : worst <= 50 ? 50 : worst <= 100 ? 100 : 200;
  const t0 = Date.parse(dates[0]) - 864e5, t1 = Math.max(Date.parse(dates[dates.length - 1]), t0 + 2 * 864e5);
  const x = (d) => L + 6 + ((Date.parse(d) - t0) / (t1 - t0)) * (W - L - R - 6);
  const y = (p) => T + ((p - 1) / (max - 1)) * (H - T - B);
  const ticks = [1, Math.round(max / 2), max];
  const grid = ticks.map((p) => `<line x1="${L}" x2="${W - R}" y1="${y(p)}" y2="${y(p)}" stroke="var(--grid)"/><text x="${L - 6}" y="${y(p) + 4}" text-anchor="end" font-size="11" fill="var(--muted)">#${p}</text>`).join('');
  const xt = [dates[0], dates[dates.length - 1]].map((d, i) => `<text x="${x(d)}" y="${H - 5}" text-anchor="${i ? 'end' : 'start'}" font-size="11" fill="var(--muted)">${esc(d.slice(2))}</text>`).join('');
  const lines = seriesList.map((s, i) => {
    const pts = s.data.map((p) => [x(p.date), y(p.position), p]);
    const d = pts.map((p, k) => `${k ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
    return `<path d="${d}" fill="none" stroke="var(--s${i + 1})" stroke-width="2" stroke-linejoin="round"/>${pts.map((p) => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${pts.length > 40 ? 2 : 3.5}" fill="var(--s${i + 1})" stroke="var(--surface)" stroke-width="1.5"><title>${esc(s.label)} · ${p[2].date} · #${p[2].position}</title></circle>`).join('')}`;
  }).join('');
  const dia = marks.map((m) => { const cx = x(m.date), cy = y(m.position); return `<path d="M${cx},${cy - 7}L${cx + 7},${cy}L${cx},${cy + 7}L${cx - 7},${cy}Z" fill="var(--warn)" stroke="var(--surface)" stroke-width="2"><title>${esc(m.date)} · #${m.position} · ${esc(chartLabel(m.chart))} · ${esc(m.country.toUpperCase())}${m.note ? ` — ${esc(m.note)}` : ''} (added by hand)</title></path>`; }).join('');
  el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Chart position over time, #1 at the top">${grid}${xt}${lines}${dia}</svg>`;
}

// href(item) links the label inside the dashboard; ext(item) adds a ↗ to the live page.
function bars(items, { money: isMoney = false, limit = 10, href, ext } = {}) {
  if (!items?.length) return '<div class="empty small">No data yet</div>';
  const top = items.slice(0, limit);
  const max = Math.max(...top.map((i) => i.value), 1);
  const label = (i) => {
    const text = esc(i.label || '(unknown)');
    const inner = href?.(i) ? `<a href="${esc(href(i))}">${text}</a>` : text;
    const out = ext?.(i) ? ` <a class="muted" href="${esc(ext(i))}" target="_blank" rel="noopener" aria-label="Open ${text} on the site">↗</a>` : '';
    return inner + out;
  };
  return `<div class="bars">${top.map((i) => `<div class="b" title="${esc(i.label)}: ${fmt(i.value)}"><span class="lbl">${label(i)}</span><span class="track"><span class="fill" style="width:${(100 * i.value / max).toFixed(1)}%"></span></span><span class="v">${isMoney ? money(i.value) : fmt(i.value)}</span></div>`).join('')}</div>`;
}

// breakdown() returns {source: [{label,value}]}; render each store separately (labels differ per store).
function breakdownBlock(title, obj) {
  const sources = Object.entries(obj || {});
  if (!sources.length) return `<div class="card"><h3>${esc(title)}</h3><div class="empty small">No data yet</div></div>`;
  const nice = { 'asc-sales': 'App Store', 'asc-analytics': 'App Store', play: 'Google Play', msstore: 'Microsoft Store', web: 'Website' };
  return `<div class="card"><h3>${esc(title)}</h3>${sources.map(([s, items]) => `${sources.length > 1 ? `<div class="muted small" style="margin:8px 0 4px">${esc(nice[s] || s)}</div>` : ''}${bars(items, { limit: 8 })}`).join('')}</div>`;
}

// Like breakdownBlock, as proportion bars (one per store).
function propBlock(title, obj) {
  const sources = Object.entries(obj || {});
  const nice = { 'asc-sales': 'App Store', 'asc-analytics': 'App Store', play: 'Google Play', msstore: 'Microsoft Store', web: 'Website' };
  return `<div class="card"><h3>${esc(title)}</h3>${sources.length ? sources.map(([src, items]) => `${sources.length > 1 ? `<div class="muted small" style="margin:8px 0 0">${esc(nice[src] || src)}</div>` : ''}${propBar(items)}`).join('') : '<div class="empty small">No data yet</div>'}</div>`;
}

// ---- actions ----------------------------------------------------------------------
async function act(btn, fn, okMsg) {
  btn.disabled = true;
  try { const r = await fn(); if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg); await render(); return r; }
  catch (e) { toast(`⚠ ${e.message}`); btn.disabled = false; }
}
// A new job opens on its own page: a drafted fix waits there with its prompt and a Start button.
const openJob = (r) => { if (r.job) location.hash = `#/jobs/${r.job}`; return r; };
const drafted = (r) => `Job #${r.job} — read the prompt, then Start`;
function insightRow(i) {
  const a = i.action || {};
  const btns = [];
  if (a.type === 'fix') btns.push(`<button class="btn primary sm" data-insight-act="${i.id}">✨ Fix with Claude</button>`);
  if (a.type === 'plan') btns.push(`<button class="btn sm" data-insight-act="${i.id}">＋ Add to plan</button>`);
  if (a.type === 'reply' || a.type === 'open') btns.push(`<a class="btn sm" href="${esc(a.href || '#/')}">Open</a>`);
  btns.push(`<button class="btn sm" data-insight-dismiss="${i.id}" aria-label="Dismiss">✕</button>`);
  return `<div class="insight"><div class="t"><span class="sev ${esc(i.severity)}">${esc(i.severity)}</span> ${i.app ? `<span class="muted">${esc(i.app)} ·</span> ` : ''}${esc(i.title)}</div><div class="d">${esc(i.detail)}${i.source === 'ai' ? ' <span class="pill">AI digest</span>' : ''}</div><div class="acts">${btns.join('')}</div></div>`;
}
document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('button, [data-href]');
  if (!t) return;
  if (t.dataset.href) { location.hash = t.dataset.href; return; }
  const d = t.dataset;
  if (d.insightAct) return act(t, () => api(`/insights/${d.insightAct}/act`, {}).then(openJob), (r) => (r.job ? drafted(r) : 'Added to plan'));
  if (d.insightDismiss) return act(t, () => api(`/insights/${d.insightDismiss}/act`, { dismiss: true }), 'Dismissed');
  if (d.fixTicket) return act(t, () => api(`/tickets/${d.fixTicket}/fix`, {}).then(openJob), drafted);
  if (d.triage) return act(t, () => api(`/tickets/${d.triage}/triage`, {}), 'Re-triage queued');
  if (d.planTicket) return act(t, () => api(`/tickets/${d.planTicket}/plan`, {}), 'Added to plan');
  if (d.crashFix) return act(t, () => api(`/crashes/${encodeURIComponent(d.crashFix)}/fix`, {}).then(openJob), drafted);
  if (d.crashTriage) return act(t, () => api(`/crashes/${encodeURIComponent(d.crashTriage)}/triage`, {}), 'Triage queued');
  if (d.organizerSweep) return act(t, () => api('/organizer-sweep', {}), (r) => (r.started ? 'Sweeping Organizer — Xcode comes to the front for a minute or two' : 'A sweep is already running'));
  if (d.crashStatus) {
    let commit = null;
    if (d.crashStatus === 'fixed') {
      commit = prompt('Mark fixed. Which commit fixed it? (optional git sha)', '');
      if (commit === null) return;
    }
    return act(t, () => api(`/crashes/${encodeURIComponent(d.cid)}/status`, { status: d.crashStatus, commit: commit?.trim() || undefined }), { ignored: 'Ignored', new: 'Reopened', fixed: 'Marked fixed', fixing: 'Marked as being fixed' }[d.crashStatus]);
  }
  if (d.adhocDevice) {
    const action = d.action;
    let name;
    if (action === 'allow' || action === 'rename') {
      name = prompt(action === 'rename' ? 'Name this device' : 'Allow this device to install your ad-hoc apps. Name it:', d.name || '');
      if (name === null) return;
    }
    if (action === 'remove' && !confirm(`Remove ${d.name || 'this device'}? Its apps are re-signed without it, so new builds won't install there. Apple doesn't free the device slot until your membership renews.`)) return;
    const body = { action, name: name?.trim() || undefined, product: d.product || undefined };
    return act(t, () => api(`/adhoc/device/${encodeURIComponent(d.adhocDevice)}`, body), (r) => (r.jobs?.length ? `${action === 'allow' ? 'Allowed' : 'Removed'} — rebuilding ${r.jobs.length} app${r.jobs.length === 1 ? '' : 's'}` : { reject: 'Rejected', rename: 'Renamed', remove: 'Removed', allow: 'Allowed' }[action]));
  }
  if (d.adhocAdd) {
    let body;
    if (d.adhocAdd === 'rocket') { const c = adhocView.cands?.[Number($('#ah-pick').value)]; if (!c) return; body = { name: c.name, project: c.project, scheme: $('#ah-scheme').value.trim() }; }
    else return;
    return act(t, () => api('/adhoc/apps', body), (r) => `Added ${body.name} (scheme ${r.scheme}) — building now`);
  }
  if (d.adhocBundle) {
    const id = prompt(`Bundle ID to sign ${d.adhocBundle} with (blank = the project's own). Use one when the project's ID belongs to another team.`, d.current || '');
    if (id === null) return;
    return act(t, () => api('/adhoc/apps', { name: d.adhocBundle, project: d.project, scheme: d.scheme, bundleId: id.trim() }), `Saved — rebuilding ${d.adhocBundle}`);
  }
  if (d.adhocAppRemove) { if (!confirm(`Stop offering ${d.adhocAppRemove} ad hoc? Copies already installed keep working.`)) return; return act(t, () => api('/adhoc/apps', { name: d.adhocAppRemove, remove: true }), 'Removed'); }
  if (d.adhocBuild) return act(t, () => api(`/adhoc/build/${encodeURIComponent(d.adhocBuild)}`, { clean: d.clean === '1' }), (r) => `Build queued — job #${r.jobs[0]}`);
  if (d.runQa) return act(t, () => api(`/app/${encodeURIComponent(d.runQa)}/qa`, {}), (r) => `QA queued — job #${r.job}`);
  if (d.archive) {
    const on = d.on === '1';
    if (on && !confirm(`Archive ${d.archive}? It stays measured but stops counting as failing or needing work.`)) return;
    return act(t, () => api(`/app/${encodeURIComponent(d.archive)}/archive`, { archived: on }), on ? 'Archived' : 'Unarchived');
  }
  if (d.addRank) {
    const body = { date: $('#rk-date').value, position: Number($('#rk-pos').value), country: $('#rk-cc').value.trim(), chart: $('#rk-chart').value, note: $('#rk-note').value.trim() };
    return act(t, () => api(`/app/${encodeURIComponent(d.addRank)}/ranks`, body), 'Ranking added');
  }
  if (d.delRank) return act(t, () => api(`/app/${encodeURIComponent(d.delRank)}/ranks`, { ...JSON.parse(d.rk), delete: true }), 'Removed');
  if (d.redraft) {
    const instruction = d.instruction || $(`#revise-${CSS.escape(d.redraft)}`)?.value.trim();
    if (!instruction) return toast('Say how to change the reply');
    return act(t, () => api(`/tickets/${d.redraft}/redraft`, { instruction }), 'Claude is revising the reply…');
  }
  if (d.ticketStatus) return act(t, () => api(`/tickets/${d.tid}/status`, { status: d.ticketStatus }), 'Updated');
  if (d.copy) { await navigator.clipboard.writeText($(d.copy).value); toast('Copied'); return; }
  if (d.draft) return act(t, () => api(`/reviews/${encodeURIComponent(d.draft)}/draft`, {}), 'Drafting a reply — it appears here in a moment');
  if (d.writeReply) {
    $(`#resp-${CSS.escape(d.writeReply)}`).hidden = true;
    const form = $(`#own-${CSS.escape(d.writeReply)}`), box = $('textarea', form);
    form.hidden = false; box.focus(); box.setSelectionRange(box.value.length, box.value.length);
    return;
  }
  if (d.cancelReply) {
    const form = $(`#own-${CSS.escape(d.cancelReply)}`), box = $('textarea', form);
    if (box.value !== box.dataset.base && box.value.trim() && !confirm('Discard what you typed?')) return;
    box.value = box.dataset.base; forgetReply(d.cancelReply); replyTyped(box);
    form.hidden = true; $(`#resp-${CSS.escape(d.cancelReply)}`).hidden = false;
    return;
  }
  if (d.postReply) {
    const form = t.closest('.reply-form'), text = $('textarea', form).value.trim(), err = $('.reply-err', form);
    if (!text) return toast('Write a reply first');
    if (!confirm(d.edit ? 'Replace your public reply on the store with this text?' : 'Post this reply publicly on the store?')) return;
    err.hidden = true;
    return act(t, () => api(`/reviews/${encodeURIComponent(d.postReply)}/post`, { text }).then((r) => { forgetReply(d.postReply); return r; }, (e) => {
      err.textContent = `Not posted: ${e.message.split(' ← ')[0]}. Your text is still here.`; err.hidden = false;
      throw e;
    }), d.edit ? 'Reply updated' : 'Reply posted');
  }
  if (d.approve) { if (!confirm('Commit and push this change to the default branch?')) return; return act(t, () => api(`/jobs/${d.approve}/approve`, {}), 'Shipped 🚀'); }
  if (d.reject) return act(t, () => api(`/jobs/${d.reject}/reject`, {}), 'Discarded');
  if (d.start) return act(t, () => api(`/jobs/${d.start}/start`, {}), 'Started');
  if (d.retry) return act(t, () => api(`/jobs/${d.retry}/retry`, {}).then(openJob), (r) => `New job #${r.job}`);
  if (d.collect) return act(t, () => api(`/collect/${d.collect}`, {}), `Collecting ${d.collect}…`);
  if (d.digest !== undefined) return act(t, () => api('/digest', {}), 'Claude is reviewing the whole portfolio…');
  if (d.planMove) return act(t, () => api(`/plans/${d.planMove}`, { status: d.to }));
  if (d.planDelete) { if (!confirm('Delete this plan item?')) return; return act(t, () => api(`/plans/${d.planDelete}`, { delete: true })); }
  if (d.planBuild) return act(t, () => api(`/plans/${d.planBuild}/fix`, {}).then(openJob), drafted);
  if (d.askFix) {
    const prompt = $('#ask-fix').value.trim();
    if (!prompt) return toast('Describe what to change');
    if (/\b(release|submit|publish|cut (a )?(new )?(version|build)|send (it )?to (app )?review|ship (it )?to (the )?(app )?store)\b/i.test(prompt)
      && confirm('That sounds like a release. Open the release planner instead? (OK = plan a release · Cancel = run it as a code change)')) {
      try { const r = await api(`/app/${encodeURIComponent(d.askFix)}/release-plan`, {}); location.hash = `#/release/${encodeURIComponent(d.askFix)}/${r.job}`; } catch (e) { toast(`⚠ ${e.message}`); }
      return;
    }
    return act(t, () => api('/fix', { app: d.askFix, prompt }).then(openJob), (r) => `Job #${r.job} created`);
  }
  if (d.tab) { state.tabs[d.tabGroup] = d.tab; render(); }
  if (d.reason) {
    const text = $(`#reason-${CSS.escape(d.reason)}`).value.trim();
    if (!text) return toast('Paste the message first');
    return act(t, () => api(`/review/${encodeURIComponent(d.reason)}/reason`, { text }), 'Analyzing the rejection…');
  }
  if (d.resubmit) {
    if (!confirm(`Resubmit ${d.label} to App Review?\n\nRocket pushes the store metadata currently on main to this version, then the same build goes back into review.`)) return;
    return act(t, () => api(`/review/${encodeURIComponent(d.resubmit)}/resubmit`, {}), (r) => `Resubmitting — job #${r.job}`);
  }
  if (d.releasePlan) {
    t.disabled = true;
    try { const r = await api(`/app/${encodeURIComponent(d.releasePlan)}/release-plan`, {}); location.hash = `#/release/${encodeURIComponent(d.releasePlan)}/${r.job}`; }
    catch (e) { toast(`⚠ ${e.message}`); t.disabled = false; }
    return;
  }
  if (d.releaseGo) {
    const f = $('#release-form');
    const body = { planJob: Number(d.planJob), version: f.version.value.trim(), build: f.build ? f.build.value.trim() : null, notes: f.notes.value, changelog: f.changelog.value, useExisting: Boolean(f.useExisting?.checked) };
    const ok = confirm(`Release ${d.releaseGo} ${body.version}${body.useExisting ? ' with the already-uploaded build' : body.build ? ` (build ${body.build})` : ''}?\n\nThis will:\n• commit the notes${body.useExisting ? '' : ' + version bump'} and push to main\n• translate the store notes with Levi\n• create the App Store versions and push metadata\n${body.useExisting ? '' : '• build and upload\n'}• SUBMIT FOR APP REVIEW\n\nIt runs in the background and can take ${body.useExisting ? 'a while' : 'an hour or more'}.`);
    if (!ok) return;
    t.disabled = true;
    try { const r = await api(`/app/${encodeURIComponent(d.releaseGo)}/release`, body); toast(`Release started — job #${r.job}`); location.hash = `#/jobs/${r.job}`; }
    catch (e) { toast(`⚠ ${e.message}`); t.disabled = false; }
    return;
  }
});
document.addEventListener('submit', async (ev) => {
  if (ev.target.id === 'plan-add') {
    ev.preventDefault();
    const f = new FormData(ev.target);
    await api('/plans', Object.fromEntries(f));
    ev.target.reset(); render();
  }
});
document.addEventListener('change', (ev) => {
  if (ev.target.dataset.planTarget) { api(`/plans/${ev.target.dataset.planTarget}`, { app: ev.target.value }).then(render).catch((e) => toast(`⚠ ${e.message}`)); return; }
  if (ev.target.dataset.gsel) { (state.gsel ||= {})[ev.target.dataset.gsel] = ev.target.value; render(); return; }
  if (ev.target.dataset.metric !== undefined) { state.tabs.metric = ev.target.value; render(); return; }
  if (ev.target.dataset.range !== undefined) { state.range = ev.target.value; try { localStorage.setItem('hopps.range', state.range); } catch { /* private mode */ } render(); return; }
  if (ev.target.dataset.filter) { const q = new URLSearchParams(location.hash.split('?')[1] || ''); q.set(ev.target.dataset.filter, ev.target.value); if (!ev.target.value) q.delete(ev.target.dataset.filter); location.hash = `${location.hash.split('?')[0]}?${q}`; }
});

const state = { tabs: { metric: 'downloads' }, range: (() => { try { return localStorage.getItem('hopps.range') || '30d'; } catch { return '30d'; } })() };
const PRESETS = [['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['90d', 'Last 90 days'], ['6m', 'Last 6 months'], ['1y', 'Last 12 months'], ['mtd', 'This month'], ['lm', 'Last month'], ['qtd', 'This quarter'], ['lq', 'Last quarter'], ['ytd', 'Year to date'], ['ly', 'Last year'], ['all', 'All time']];
const rq = (path) => `${path}${path.includes('?') ? '&' : '?'}range=${encodeURIComponent(state.range)}`;
function rangeBar(r) {
  return `<div class="row rangebar"><select data-range aria-label="Date range">${PRESETS.map(([k, l]) => `<option value="${k}" ${k === state.range ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <span class="muted small">${esc(r?.from || '')} → ${esc(r?.to || '')}${r && !r.noPrev ? ` · vs ${esc(r.prevFrom)} → ${esc(r.prevTo)}` : ''}</span><span class="spacer"></span>
    <a class="btn sm" href="/api/report.pdf?range=${encodeURIComponent(state.range)}" target="_blank" rel="noopener">📄 PDF report</a></div>`;
}

// ---- shared "situational" blocks: the summary panel and stat strip every page uses ----------
const tag = (t) => (t.href ? ['a', ` href="${esc(t.href)}"`] : ['div', '']);
function hero({ label, big, delta = '', chart = '', tiles = [], notes = [] }) {
  return `<section class="pulse"><div class="pulse-main"><div class="pulse-label">${label}</div><div class="pulse-big">${big}</div>${delta}${chart ? `<div class="pulse-chart">${chart}</div>` : ''}</div>
    <div class="pulse-tiles">${tiles.map((t) => { const [el, attr] = tag(t); return `<${el}${attr} class="ptile${t.tone ? ` ${t.tone}` : ''}"><span>${t.label}</span><b>${t.value}</b>${t.sub ? `<em>${t.sub}</em>` : ''}</${el}>`; }).join('')}</div>
    ${notes.length ? `<ul class="notable">${notes.map((n) => `<li>${n}</li>`).join('')}</ul>` : ''}</section>`;
}
function statStrip(items) {
  return `<div class="stat-strip">${items.map((i) => { const [el, attr] = tag(i); return `<${el}${attr} class="qa-stat${i.tone ? ` ${i.tone}` : ''}"><b>${i.value}</b><span>${i.label}</span></${el}>`; }).join('')}</div>`;
}

// ---- views ----------------------------------------------------------------------------
async function overview() {
  const [o, apps, geo] = await Promise.all([api(rq('/overview')), api(rq('/apps')), api(rq('/geo')).catch(() => null)]);
  if (geo && !['installs', 'visits', 'proceeds'].includes(state.tabs.geo)) state.tabs.geo = 'installs';
  const gb = geo && await geoBits(geo);
  const RL = o.range.label, vs = o.range.noPrev ? 'all time' : 'vs previous period';
  const k = o.kpis;
  const fol = Object.entries(k.followers || {});
  view.innerHTML = `
  <h1>Good ${new Date().getHours() < 12 ? 'morning' : new Date().getHours() < 18 ? 'afternoon' : 'evening'}</h1>
  <p class="sub">Everything your stores, site and inbox said lately.</p>
  ${rangeBar(o.range)}
  ${hero({
    label: `Downloads · all stores · ${esc(RL)}`, big: fmt(k.downloads.cur), delta: deltaHtml(k.downloads.pct, vs),
    chart: lineChart([{ label: 'Downloads', data: o.series.downloads }], { height: 120 }),
    tiles: [
      { label: 'Proceeds', value: money(k.proceeds.cur), sub: k.proceeds.pct == null ? '' : `${pctTxt(k.proceeds.pct)} ${vs}` },
      { label: 'App Store rating', value: k.rating ? `${k.rating.toFixed(2)}★` : '—', sub: `${fmt(k.ratings)} ratings · ${fmt(k.reviewsIn)} reviews`, href: '#/reviews' },
      { label: 'Product page views', value: fmt(k.pageViews.cur), sub: k.pageViews.pct == null ? '' : `${pctTxt(k.pageViews.pct)} ${vs}` },
      { label: 'Website views', value: fmt(k.siteViews.cur), sub: k.siteViews.pct == null ? '' : `${pctTxt(k.siteViews.pct)} ${vs}`, href: '#/web' },
      { label: 'Followers', value: fol.length ? fmt(fol.reduce((t, [, v]) => t + v, 0)) : '—', sub: fol.map(([n, v]) => `${esc(n)} ${fmt(v)}`).join(' · ') || 'set up in Health', href: '#/web' },
      { label: 'In App Review', value: fmt(k.inReview), sub: k.rejected ? `<span style="color:var(--crit)">${k.rejected} rejected</span>` : 'no rejections', href: '#/review', tone: k.rejected ? 'hot' : '' },
    ],
    notes: [
      k.awaiting && `<a class="hot" href="#/jobs">✋ <b>${k.awaiting}</b> ${k.awaiting === 1 ? 'fix' : 'fixes'} ready to ship</a>`,
      k.rejected && `<a class="hot" href="#/review">⛔ <b>${k.rejected}</b> App Review ${k.rejected === 1 ? 'rejection' : 'rejections'}</a>`,
      k.newCrashes && `<a class="hot" href="#/crashes">💥 <b>${k.newCrashes}</b> new ${k.newCrashes === 1 ? 'crash' : 'crashes'}${k.regressedCrashes ? ` · ${k.regressedCrashes} regressed` : ''}</a>`,
      k.adhocPending && `<a class="hot" href="#/adhoc">📲 <b>${k.adhocPending}</b> ${k.adhocPending === 1 ? 'device wants' : 'devices want'} ad-hoc installs</a>`,
      k.qaFailing && `<a class="hot" href="#/qa">🦉 <b>${k.qaFailing}</b> QA ${k.qaFailing === 1 ? 'run' : 'runs'} failing</a>`,
      k.securityRed && `<a class="hot" href="#/security">🛡 <b>${k.securityRed}</b> ${k.securityRed === 1 ? 'app has' : 'apps have'} a serious security problem</a>`,
      `<a href="#/inbox">✉ <b>${k.openTickets}</b> open support ${k.openTickets === 1 ? 'email' : 'emails'}</a>`,
      `<a href="#/reviews?filter=unanswered">★ <b>${k.unanswered}</b> reviews to answer</a>`,
      `<a href="#/reviews">🆕 <b>${k.newReviews7}</b> new reviews this week</a>`,
      k.running && `<a href="#/jobs">⏳ <b>${k.running}</b> Claude ${k.running === 1 ? 'job' : 'jobs'} running</a>`,
    ].filter(Boolean),
  })}
  ${o.readyToRelease?.length ? `<div class="card" style="margin-bottom:16px"><h2>Ready to release</h2>${o.readyToRelease.map((x) => `<div class="row" style="padding:6px 0;border-bottom:1px solid var(--grid)"><b>${esc(x.app)}</b><span class="muted small">${x.fixes.length} shipped ${x.fixes.length === 1 ? 'fix' : 'fixes'} not in a release yet: ${esc(x.fixes.map((f) => f.title.replace(`${x.app}: `, '')).join(' · ').slice(0, 160))}</span><span class="spacer"></span><button class="btn primary sm" data-release-plan="${esc(x.app)}">🚀 Release</button></div>`).join('')}</div>` : ''}
  <div class="grid two">
    <div class="card"><div class="row"><h2>Suggestions</h2><span class="spacer"></span><button class="btn sm" data-digest>✨ Ask Claude for a digest</button></div>
      ${o.insights.length ? o.insights.map(insightRow).join('') : '<div class="empty">Nothing needs you right now. 🌿</div>'}</div>
    <div class="grid">
      <div class="card"><h2>Product page views vs. app-page web views</h2><p class="muted small" style="margin-top:-6px">Two charts, one scale each.</p>${lineChart([{ label: 'Store page views', data: o.series.pageViews }], { height: 130, title: 'App Store product page views' })}${lineChart([{ label: 'Website app-page views', data: o.series.webViews }], { height: 130, title: 'App-page views on your site' })}</div>
    </div>
  </div>
  ${gb ? `<div class="card" style="margin-top:16px"><div class="row" style="gap:10px;flex-wrap:wrap;margin-bottom:10px"><h2 style="margin:0">Where it's coming from · ${esc(RL)}</h2><span class="spacer"></span>${gb.tabs(['installs', 'visits', 'proceeds'])}<a class="btn sm" href="#/globe">🌐 Full globe →</a></div>
    <div class="split globe-split globe-mini"><div class="globe-card">${gb.globeHtml('the list beside it has the top countries')}</div>
      <div><div class="row"><h3>${esc(gb.layer.label)}</h3><span class="spacer"></span><span class="muted small">${gb.val(gb.total)} · ${gb.ranked.length} ${gb.ranked.length === 1 ? 'country' : 'countries'}</span></div>
        ${gb.ranked.length ? `<div class="geo-scroll mini">${gb.rows()}</div>` : '<div class="empty small">No data yet</div>'}</div></div></div>` : ''}
  <div class="grid two" style="margin-top:16px">
    <div class="card"><h2>What devices download your apps</h2>${Object.entries(o.deviceMix || {}).map(([src, items]) => `<div class="muted small" style="margin:10px 0 2px">${esc({ 'asc-sales': 'App Store', play: 'Google Play', msstore: 'Microsoft Store' }[src] || src)}</div>${propBar(items, { unit: 'downloads' })}`).join('') || '<div class="empty small">No data yet</div>'}</div>
    <div class="card scroll-x"><div class="row"><h2>Apps</h2><span class="spacer"></span><a class="btn sm" href="#/apps">All apps →</a></div>
      <table><thead><tr><th>App</th><th class="num">Rating</th><th class="num hide-sm">Trend</th><th class="num">Downloads</th></tr></thead><tbody>${apps.slice(0, 8).map((a) => `<tr class="click" data-href="#/app/${encodeURIComponent(a.name)}"><td><div class="appcell">${icon(a.icon)}${esc(a.name)}</div></td><td class="num">${a.rating ? `${a.rating.toFixed(1)}★` : '—'}</td><td class="num hide-sm" data-sort="${(a.spark || []).reduce((x, y) => x + (y || 0), 0)}">${spark(a.spark)}</td><td class="num">${fmt(a.downloads)}</td></tr>`).join('')}</tbody></table></div>
  </div>`;
  badges(k);
  if (gb) await gb.mount(innerWidth >= 1800 ? 560 : 400);
}

async function appsView() {
  const [apps, rr] = await Promise.all([api(rq('/apps')), api(rq('/overview')).then((o) => o.range)]);
  const sumOf = (f) => apps.reduce((t, a) => t + (f(a) || 0), 0);
  const rated = apps.filter((a) => a.rating && a.ratings);
  const avgRating = rated.length ? rated.reduce((t, a) => t + a.rating * a.ratings, 0) / sumOf((a) => a.ratings) : null;
  const states = apps.flatMap((a) => Object.values(a.versions || {}).map((l) => l[0]?.state || ''));
  view.innerHTML = `<h1>Apps</h1><p class="sub">${apps.length} apps · ${esc(rr.label)} · tap a column to sort, a row to open it.</p>${rangeBar(rr)}
  ${statStrip([
    { label: `downloads · ${esc(rr.label.toLowerCase())}`, value: fmt(sumOf((a) => a.downloads)) },
    { label: 'proceeds', value: money(sumOf((a) => a.proceeds)) },
    { label: 'App Store rating', value: avgRating ? `${avgRating.toFixed(2)}★` : '—', href: '#/reviews' },
    { label: 'apps earning', value: apps.filter((a) => a.proceeds > 0).length },
    { label: 'in App Review', value: states.filter((x) => /REVIEW/.test(x)).length, tone: 'info', href: '#/review' },
    { label: 'support emails open', value: sumOf((a) => a.openTickets), href: '#/inbox' },
  ])}
  <div class="card scroll-x"><table class="apps-t"><thead><tr><th>App</th><th class="num">Rating</th><th class="num">Ratings</th><th class="num">Downloads</th><th class="num">Trend</th><th class="num">Page views</th><th class="num">Conv.</th><th class="num">Proceeds</th><th class="" data-dir="asc">Best rank</th><th data-dir="asc">Now</th><th class="">Release</th><th class="num">Inbox</th><th class="num" data-nosort><span class="sr-only">Release</span></th></tr></thead><tbody>
  ${apps.map((a) => {
    const v = Object.entries(a.versions || {}).map(([p, list]) => { const top = list[0]; return top ? `<span class="pill ${stateClass(top.state)}" title="${esc(p)} ${esc(top.version)}: ${esc(stateLabel(top.state))}">${esc(p.replace('_OS', '').replace('MAC', 'mac').replace('IOS', 'iOS').replace('TV', 'tv'))} ${esc(top.version)}</span>` : ''; }).join(' ');
    return `<tr class="click${a.archived ? ' archived' : ''}" data-href="#/app/${encodeURIComponent(a.name)}">
      <td><div class="appcell">${icon(a.icon)}<span>${esc(a.name)}${a.archived ? ' <span class="pill">archived</span>' : ''}<div class="muted small">${esc(a.genre || '')} ${a.price ? `· ${esc(a.price)}` : ''}</div></span></div></td>
      <td class="num">${a.rating ? `${a.rating.toFixed(2)}★` : '—'}${a.ratingCurrent && a.rating && a.ratingCurrent < a.rating - 0.3 ? ' <span class="sev warning" title="current version trails"></span>' : ''}</td>
      <td class="num">${fmt(a.ratings)}</td>
      <td class="num">${fmt(a.downloads)} ${a.downloadsPct != null ? `<span class="delta ${a.downloadsPct >= 0 ? 'up' : 'down'} small">${pctTxt(a.downloadsPct)}</span>` : ''}</td>
      <td class="num" data-sort="${(a.spark || []).reduce((x, y) => x + (y || 0), 0)}">${spark(a.spark)}</td>
      <td class="num">${fmt(a.pageViews)}</td>
      <td class="num">${a.conversion != null ? `${(a.conversion * 100).toFixed(1)}%` : '—'}</td>
      <td class="num">${a.proceeds ? money(a.proceeds) : '—'}</td>
      <td class="small" data-sort="${a.bestRank?.position ?? ''}">${a.bestRank ? `<b>#${a.bestRank.position}</b> <span class="muted">${esc(chartLabel(a.bestRank.chart).replace(/^Top /, ''))} · ${esc(a.bestRank.country.toUpperCase())}</span>` : '<span class="muted">—</span>'}</td>
      <td class="num" data-sort="${a.currentRank?.position ?? ''}">${a.currentRank ? `<b>#${a.currentRank.position}</b>${a.bestRank && a.currentRank.position > a.bestRank.position ? `<div class="muted small">best #${a.bestRank.position}</div>` : ''}` : '<span class="muted" title="Not in any watched top-200 chart today">—</span>'}</td>
      <td class="">${v || '<span class="muted small">—</span>'}</td>
      <td class="num">${a.openTickets ? `✉ ${a.openTickets}` : ''} ${a.unanswered ? `★ ${a.unanswered}` : ''}</td>
      <td class="num"><button class="btn sm" data-release-plan="${esc(a.name)}" title="Plan a release of ${esc(a.name)}">🚀</button></td></tr>`;
  }).join('')}</tbody></table></div>`;
}

async function appView(name) {
  const d = await api(rq(`/app/${encodeURIComponent(name)}`));
  const a = d.row, L = d.listing || {};
  const metric = state.tabs.metric in d.series ? state.tabs.metric : 'downloads';
  const latestRanks = (() => {
    const by = new Map();
    for (const r of d.ranks) by.set(`${r.chart}|${r.country}`, r);
    const weekAgo = new Map();
    const cutoff = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
    for (const r of d.ranks) if (r.date <= cutoff) weekAgo.set(`${r.chart}|${r.country}`, r);
    return [...by.values()].map((r) => ({ ...r, prev: weekAgo.get(`${r.chart}|${r.country}`)?.position ?? null })).sort((x, y) => (x.position ?? 999) - (y.position ?? 999));
  })();
  view.innerHTML = `
  <div class="hdr">${icon(a.icon, 'lg')}<div><h1>${esc(a.name)}</h1><div class="muted">${esc(L.genre || '')} · ${esc(L.formattedPrice || '')} · v${esc(L.version || '?')} ${L.released ? `released ${ago(L.released)}` : ''}</div>
  <div class="row" style="margin-top:6px">${Object.entries(a.versions || {}).map(([p, list]) => list.slice(0, 2).map((v) => `<span class="pill ${stateClass(v.state)}">${esc(p)} ${esc(v.version)} · ${esc(stateLabel(v.state))}</span>`).join(' ')).join(' ')}${L.url ? `<a class="btn sm" href="${esc(L.url)}" target="_blank" rel="noopener">App Store ↗</a>` : ''}${a.archived ? '' : `<button class="btn primary sm" data-release-plan="${esc(a.name)}">🚀 Release</button>`}<button class="btn sm" data-archive="${esc(a.name)}" data-on="${a.archived ? '0' : '1'}">${a.archived ? '↩ Unarchive' : '🗄 Archive'}</button></div></div></div>
  ${a.archived ? '<div class="card archived-note">🗄 <b>Archived</b> — not maintained. Hopps keeps measuring it but never counts it as failing or needing work.</div>' : ''}
  ${rangeBar(d.range)}
  ${(() => {
    const vals = d.series[metric] || [];
    const sumM = vals.reduce((t, p) => t + (p.value || 0), 0);
    const bestNow = (d.bestEver || [])[0];
    return hero({
      label: `<select class="metric-pick" data-metric aria-label="Metric">${Object.keys(d.series).map((k) => `<option value="${k}" ${k === metric ? 'selected' : ''}>${esc(d.labels[k])}</option>`).join('')}</select> · ${esc(d.range.label)}`,
      big: metric === 'proceeds' ? money(sumM) : fmt(sumM),
      delta: metric === 'downloads' ? deltaHtml(a.downloadsPct, 'vs previous period') : '',
      chart: lineChart([{ label: d.labels[metric], data: vals }], { money: metric === 'proceeds', height: 130 }),
      tiles: [
        { label: 'Rating · lifetime', value: a.rating ? `${a.rating.toFixed(2)}★` : '—', sub: `${fmt(a.ratings)} ratings · this version ${a.ratingCurrent ? a.ratingCurrent.toFixed(2) : '—'}`, href: `#/reviews?app=${encodeURIComponent(a.name)}`, tone: a.ratingCurrent && a.rating && a.ratingCurrent < a.rating - 0.3 ? 'hot' : '' },
        { label: 'Downloads', value: fmt(a.downloads), sub: a.downloadsPct == null ? '' : `${pctTxt(a.downloadsPct)} vs previous` },
        { label: 'Product page views', value: fmt(a.pageViews), sub: `conversion ${a.conversion != null ? `${(a.conversion * 100).toFixed(1)}%` : '—'}` },
        { label: 'Proceeds', value: money(a.proceeds) },
        { label: 'Website views', value: fmt(a.web), sub: `${fmt(a.reviewsIn)} reviews in range`, href: '#/web' },
        { label: 'Chart rank · now / best', value: `${a.currentRank ? `#${a.currentRank.position}` : '—'} <span class="muted" style="font-size:15px">/ ${bestNow ? `#${bestNow.position}` : '—'}</span>`, sub: a.currentRank ? `now: ${esc(chartLabel(a.currentRank.chart).replace(/^Top /, ''))} · ${esc(a.currentRank.country.toUpperCase())}${bestNow ? `<br>best: ${esc(chartLabel(bestNow.chart).replace(/^Top /, ''))} · ${esc(bestNow.country.toUpperCase())} · ${esc(bestNow.date)}` : ''}` : bestNow ? `not charting today · best ${esc(chartLabel(bestNow.chart).replace(/^Top /, ''))} · ${esc(bestNow.country.toUpperCase())} · ${esc(bestNow.date)}` : 'not charted yet' },
      ],
      notes: [
        ...(d.insights || []).slice(0, 3).map((x) => `<span class="sev ${esc(x.severity)}"></span> ${esc(x.title)}`),
        a.openTickets ? `<a href="#/inbox?app=${encodeURIComponent(a.name)}">✉ <b>${a.openTickets}</b> open support ${a.openTickets === 1 ? 'email' : 'emails'}</a>` : '',
        a.unanswered ? `<a href="#/reviews?app=${encodeURIComponent(a.name)}&filter=unanswered">★ <b>${a.unanswered}</b> reviews to answer</a>` : '',
      ].filter(Boolean),
    });
  })()}
  ${d.insights.length ? `<div class="card" style="margin-bottom:16px"><h2>Suggestions</h2>${d.insights.map(insightRow).join('')}</div>` : ''}
  <div class="grid three" style="margin-top:16px">
    ${propBlock('Downloads by device', d.breakdown.device)}
    ${breakdownBlock('Downloads by country', d.breakdown.country)}
    ${propBlock('Sessions by OS version', d.breakdown.os)}
    ${propBlock('Page views by source', d.breakdown.source)}
    ${propBlock('Sessions by app version', d.breakdown.version)}
    ${Object.keys(d.breakdown.webReferrer || {}).length ? propBlock('Website referrers', d.breakdown.webReferrer) : propBlock('Website visitors by device', d.breakdown.webDevice)}
  </div>
  ${(() => {
    // Rank history: the (up to) three charts with the best peaks, plus hand-entered milestones.
    const byChart = {};
    for (const r of d.rankHistory || []) (byChart[r.chart] ||= []).push(r);
    const top = Object.entries(byChart).sort((a, b) => Math.min(...a[1].map((r) => r.position)) - Math.min(...b[1].map((r) => r.position))).slice(0, 3);
    const known = [...new Set([...Object.keys(byChart), ...d.ranks.map((r) => r.chart)])].filter((c) => !c.startsWith('search:'));
    const marks = (d.manualRanks || []);
    return `<div class="card" style="margin-top:16px"><div class="row"><h2 style="margin:0">Chart history</h2><span class="spacer"></span><span class="muted small">best storefront per day · checked every 3 hours</span></div>
      ${top.length > 1 ? `<div class="legend" style="margin-top:8px">${top.map(([c], i) => `<span><i style="background:var(--s${i + 1})"></i>${esc(chartLabel(c))}</span>`).join('')}${marks.length ? '<span><i style="background:var(--warn);transform:rotate(45deg);width:8px;height:8px"></i>added by hand</span>' : ''}</div>` : ''}
      ${top.length || marks.length ? rankChart(top.map(([c, rows]) => ({ label: chartLabel(c), data: rows })), { height: 220, marks }) : '<div class="empty small">Not in any top-200 chart yet since Hopps started watching. Seen it chart before? Add it below.</div>'}
      ${d.bestEver?.length ? `<h3 style="margin-top:12px">Best placements</h3><table><thead><tr><th class="num" data-dir="asc">Rank</th><th>Chart</th><th>Storefront</th><th>Date</th></tr></thead><tbody>${d.bestEver.map((b) => `<tr><td class="num"><b>#${b.position}</b></td><td>${esc(chartLabel(b.chart))}${b.source === 'manual' ? ' <span class="pill">added by hand</span>' : ''}${b.note ? `<div class="muted small">${esc(b.note)}</div>` : ''}</td><td>${esc(b.country.toUpperCase())}</td><td>${esc(b.date)}</td></tr>`).join('')}</tbody></table>` : ''}
      <details class="add-rank" style="margin-top:12px"><summary>＋ Add a past ranking</summary>
        <p class="muted small">Apple doesn't keep chart history, so placements from before Hopps started watching (${esc(d.rankSince || 'Oct 4, 2026')}) can only be added by hand.</p>
        <div class="rank-form">
          <label>Date<input type="date" id="rk-date" max="${new Date().toISOString().slice(0, 10)}"></label>
          <label>Rank<input type="number" id="rk-pos" min="1" max="200" placeholder="49"></label>
          <label>Storefront<input type="text" id="rk-cc" value="us" maxlength="2" size="3"></label>
          <label class="wide">Chart<select id="rk-chart">${(known.length ? known : ['toppaidapplications:6014', 'topfreeapplications:6014']).map((c) => `<option value="${esc(c)}">${esc(chartLabel(c))}</option>`).join('')}</select></label>
          <label class="wide">Note<input type="text" id="rk-note" maxlength="200" placeholder="e.g. saw it during the launch week"></label>
          <button class="btn primary" data-add-rank="${esc(a.name)}">Add</button>
        </div>
        ${marks.length ? `<ul class="rank-marks">${marks.map((m) => `<li>◆ ${esc(m.date)} · #${m.position} · ${esc(chartLabel(m.chart))} · ${esc(m.country.toUpperCase())}${m.note ? ` — ${esc(m.note)}` : ''} <button class="btn sm" data-del-rank="${esc(a.name)}" data-rk="${esc(JSON.stringify({ date: m.date, country: m.country, chart: m.chart }))}">Remove</button></li>`).join('')}</ul>` : ''}
      </details></div>`;
  })()}
  <div class="grid two" style="margin-top:16px">
    <div class="card"><h2>Placement</h2>${latestRanks.length ? `<table><thead><tr><th>Chart / keyword</th><th>Storefront</th><th class="num" data-dir="asc">Now</th><th class="num" data-dir="asc">7d ago</th></tr></thead><tbody>${latestRanks.slice(0, 24).map((r) => `<tr><td>${esc(chartLabel(r.chart))}</td><td>${esc(r.country.toUpperCase())}</td><td class="num">${r.position ? `#${r.position}` : '<span class="muted">—</span>'}</td><td class="num muted">${r.prev ? `#${r.prev}` : '—'}</td></tr>`).join('')}</tbody></table>` : '<div class="empty small">Rankings are collected every few hours.</div>'}</div>
    <div class="card"><h2>Ask Claude to change something</h2><p class="muted small">Runs in a separate git worktree of ${esc(a.name)}'s repo (not a sandbox). The change waits for your approval unless you turned on auto-ship for low-risk copy and translations.</p>
      <textarea id="ask-fix" placeholder="e.g. The empty state on the library screen says ‘No items’ — make it friendlier and localize it"></textarea>
      <div class="row" style="margin-top:8px"><button class="btn primary" data-ask-fix="${esc(a.name)}">✨ Start</button></div>
      ${d.jobs.length ? `<h3 style="margin-top:16px">Recent jobs</h3>${d.jobs.map((j) => `<div class="row small" style="padding:4px 0"><a href="#/jobs/${j.id}">#${j.id}</a> ${jobPill(j)} <span class="muted">${esc(j.title)}</span></div>`).join('')}` : ''}
    </div>
  </div>
  <div class="row" style="margin-top:24px"><h2 style="margin:0">Web &amp; Social</h2><span class="spacer"></span><a class="btn sm" href="#/globe?app=${encodeURIComponent(a.name)}">🌐 On the globe</a></div>
  <div class="grid two">
    <div class="card"><div class="row"><h3>Website · ${d.social.siteUrl ? `<a href="${esc(d.social.siteUrl)}" target="_blank" rel="noopener">${esc(d.social.sitePath)} ↗</a>` : esc(d.social.sitePath)}</h3><span class="spacer"></span><span class="muted small">${fmt(a.web)} views · ${fmt(d.webTotals.visits)} visits · ${fmt(d.webTotals.crawlers)} crawler views set aside</span></div>
      ${lineChart([{ label: 'Website page views', data: d.series.webViews }], { height: 140 })}
      ${(() => { const first = (k) => Object.values(d.breakdown[k] || {})[0] || []; return `
      <div class="grid two" style="margin-top:10px">
        <div><div class="muted small">Pages</div>${bars(first('webPage'), { limit: 6, ext: d.social.siteUrl ? (i) => (/^\//.test(i.label) ? `${d.social.siteUrl.replace(/\/$/, '')}${i.label}` : d.social.siteUrl) : undefined })}</div>
        <div><div class="muted small">Devices</div>${bars(first('webDevice'), { limit: 4 })}</div>
        <div><div class="muted small">Countries</div>${bars(first('webCountry'), { limit: 6 })}</div>
        <div><div class="muted small">Browsers</div>${bars(first('webBrowser'), { limit: 6 })}</div>
        <div><div class="muted small">Operating systems</div>${bars(first('webOs'), { limit: 6 })}</div>
        <div><div class="muted small">Crawlers (not counted above)</div>${bars(first('webCrawler'), { limit: 6 })}</div>
      </div>`; })()}</div>
    <div class="card"><h3>Store campaigns (from tagged links)</h3>
      ${d.social.campaigns.appStore.length ? `<div class="muted small">App Store</div>${bars(d.social.campaigns.appStore, { limit: 6 })}` : '<div class="muted small">App Store campaign data arrives once the provider token is on the site and Apple\'s reports land.</div>'}
      ${d.social.campaigns.play.length ? `<div class="muted small" style="margin-top:8px">Google Play · listing visitors</div>${bars(d.social.campaigns.play, { limit: 6 })}` : ''}
      ${d.social.campaigns.playInstalls?.length ? `<div class="muted small" style="margin-top:8px">Google Play · installs</div>${bars(d.social.campaigns.playInstalls, { limit: 6 })}` : ''}
      ${d.social.playSources?.length ? `<h3 style="margin-top:14px">Google Play listing · where visitors came from</h3>${bars(d.social.playSources, { limit: 6 })}` : ''}
      ${d.social.playSearch?.length ? `<h3 style="margin-top:14px">Google Play · search terms</h3>${bars(d.social.playSearch, { limit: 6 })}` : ''}
      <h3 style="margin-top:14px">YouTube</h3>${d.social.videos.length ? d.social.videos.map((v) => `<div class="row small" style="padding:3px 0"><span style="flex:1">${esc(v.title)}</span><span class="num">${fmt(v.views)} views</span></div>`).join('') : '<div class="muted small">No videos mention this app yet.</div>'}
      <h3 style="margin-top:14px">Product Hunt</h3>${d.social.launches.length ? d.social.launches.map((p) => `<div class="row small" style="padding:3px 0"><span style="flex:1">${esc(p.name)}</span><span class="num">${p.votesCount == null ? '<span class="muted">upcoming</span>' : `▲ ${fmt(p.votesCount)} · 💬 ${fmt(p.commentsCount)}${p.dailyRank ? ` · #${p.dailyRank} day · #${p.weeklyRank} week` : ''}`}</span></div>`).join('') : '<div class="muted small">No launches for this app.</div>'}
    </div>
  </div>
  <div class="grid two" style="margin-top:16px">
    <div class="card"><div class="row"><h2>Reviews</h2><span class="spacer"></span><a class="btn sm" href="#/reviews?app=${encodeURIComponent(a.name)}">All →</a></div>${d.reviews.slice(0, 8).map(reviewHtml).join('') || '<div class="empty small">No reviews yet.</div>'}</div>
    <div class="card"><div class="row"><h2>Support</h2><span class="spacer"></span><a class="btn sm" href="#/inbox?app=${encodeURIComponent(a.name)}">Inbox →</a></div>${d.tickets.slice(0, 8).map((t) => `<div class="list"><div class="item" data-href="#/inbox/${t.id}"><div class="t">${esc(t.summary || t.subject)}</div><div class="s">${esc(t.kind)} · ${esc(t.status)} · ${ago(t.received)}</div></div></div>`).join('') || '<div class="empty small">No support email.</div>'}
      <h3 style="margin-top:14px">Roadmap</h3>${d.plans.map((p) => `<div class="small">• <span class="pill">${esc(p.status)}</span> ${esc(p.title)}</div>`).join('') || '<div class="muted small">Nothing planned. <a href="#/plan">Add something</a>.</div>'}</div>
  </div>`;
}

const dur = (h) => (h == null ? '—' : h < 1 ? `${Math.round(h * 60)}m` : h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`);
const platName = (p) => ({ IOS: 'iOS', MAC_OS: 'macOS', TV_OS: 'tvOS', VISION_OS: 'visionOS', WINDOWS: 'Windows', ANDROID: 'Android' }[p] || p || '');
// Each submission in flight: where it is (waiting → in review → decision) and how long it has
// taken against the median for that store + platform, so a stuck one stands out.
function inFlightCards(r) {
  if (!r.inFlight.length) return '<div class="empty">Nothing in review.</div>';
  return `<div class="flight-grid">${r.inFlight.map((c) => {
    const st = r.stats.find((x) => x.store === (c.store || 'appstore') && x.platform === c.platform);
    const elapsed = (c.waitingHours || 0) + (c.inReviewHours || 0);
    const med = st?.medianTotalH || null;
    const frac = med ? Math.min(1, elapsed / med) : null;
    const late = med && elapsed > med * 1.5;
    const reviewing = /IN_REVIEW|Certification/.test(c.state);
    return `<div class="flight${late ? ' late' : ''}">
      <div class="row"><b>${esc(c.app)}</b><span class="muted small">${esc(platName(c.platform))} ${esc(c.version || '')}</span><span class="spacer"></span><span class="pill ${reviewing ? 'live' : 'pending'}">${reviewing ? 'in review' : 'waiting'}</span></div>
      <ol class="stages"><li class="done">Submitted</li><li class="${reviewing ? 'done' : 'now'}">Waiting</li><li class="${reviewing ? 'now' : ''}">In review</li><li>Decision</li></ol>
      <div class="fbar"><span style="width:${frac == null ? 8 : Math.max(4, frac * 100).toFixed(1)}%"></span></div>
      <div class="muted small">${dur(elapsed)} so far${med ? ` · usually ~${dur(med)}` : ''}${late ? ' · <b style="color:var(--serious)">running long</b>' : ''}</div>
    </div>`;
  }).join('')}</div>`;
}

async function reviewView() {
  const r = await api('/review');
  const rej = r.rejections.filter((c) => !String(c.action || '').startsWith('resubmitted'));
  const day30 = (c) => Date.now() - Date.parse(c.submitted_at) < 30 * 864e5;
  const ios = r.stats.find((x) => x.platform === 'IOS');
  view.innerHTML = `<h1>App Review</h1><p class="sub">Every submission's journey: waiting → in review → result, checked every 15 minutes. Rejections get triaged and a fix suggested; starting it and resubmitting are your taps.</p>
  ${statStrip([
    { label: 'in review', value: r.inFlight.filter((c) => /IN_REVIEW/.test(c.state)).length, tone: 'info' },
    { label: 'waiting', value: r.inFlight.filter((c) => !/IN_REVIEW/.test(c.state)).length },
    { label: 'approved · 30 days', value: r.history.filter((c) => c.outcome === 'approved' && day30(c)).length, tone: 'pass' },
    { label: 'rejected · 30 days', value: r.history.filter((c) => c.outcome === 'rejected' && day30(c)).length, tone: r.history.some((c) => c.outcome === 'rejected' && day30(c)) ? 'fail' : '' },
    { label: 'typical iOS turnaround', value: ios ? dur(ios.medianTotalH) : '—' },
  ])}
  ${rej.length ? `<h2>Rejections</h2>${rej.map((c) => `<div class="card" style="margin-bottom:14px;border-color:var(--crit)">
    <div class="row"><h2 style="margin:0">${esc(c.app)} · ${esc(platName(c.platform))} ${esc(c.version || '')}</h2><span class="pill bad">${esc(String(c.state).replace(/_/g, ' ').toLowerCase())}</span><span class="spacer"></span><span class="muted small">submitted ${ago(c.submitted_at)}</span></div>
    ${c.summary ? `<p><b>${esc(c.category || '')}</b> — ${esc(c.summary)}</p>${c.plan ? `<p class="muted">${esc(c.plan)}</p>` : ''}` : ''}
    <p class="small"><b>Status:</b> ${esc(c.action || '—')}${c.action_job ? ` · <a href="#/jobs/${c.action_job}">job #${c.action_job}</a>` : ''}</p>
    ${c.reason ? `<details><summary>Reviewer's message (${esc(c.reason_source || '')})</summary><pre class="wrap" style="margin-top:6px">${esc(c.reason)}</pre></details>` : `<p class="small">App Store Connect's API doesn't include the rejection message. Paste it from <b>App Store Connect → the app → App Review</b>:</p>
      <textarea id="reason-${esc(c.id)}" placeholder="Paste App Review's message here"></textarea><div class="row" style="margin-top:6px"><button class="btn primary sm" data-reason="${esc(c.id)}">Analyze &amp; draft a fix</button></div>`}
    ${c.reply ? `<h3 style="margin-top:12px">Suggested Resolution Center reply</h3><textarea id="rreply-${esc(c.id)}">${esc(c.reply)}</textarea><div class="row" style="margin-top:6px"><button class="btn sm" data-copy="#rreply-${CSS.escape(c.id)}">Copy</button></div>` : ''}
    ${c.store === 'appstore' ? `<div class="row" style="margin-top:12px"><button class="btn primary" data-resubmit="${esc(c.id)}" data-label="${esc(`${c.app} ${platName(c.platform)} ${c.version || ''}`)}">🔁 Resubmit for review</button><button class="btn" data-release-plan="${esc(c.app)}">🚀 Release a new build</button><span class="muted small">Resubmit pushes the store metadata on main to this version and sends the same build back to App Review.</span></div>` : ''}
  </div>`).join('')}` : ''}
  <div class="grid two">
    <div class="card"><h2>In flight</h2>${inFlightCards(r)}</div>
    <div class="card scroll-x"><h2>Typical review times · 180 days</h2>${r.stats.length ? `<table><thead><tr><th>Store</th><th class="num">Wait</th><th class="num">In review</th><th class="num">Total</th><th class="num">✓ / ✗</th></tr></thead><tbody>${r.stats.map((s) => `<tr><td>${esc({ msstore: 'Microsoft', play: 'Google Play' }[s.store] || 'App Store')} ${esc(platName(s.platform))}</td><td class="num">${dur(s.medianWaitH)}</td><td class="num">${dur(s.medianReviewH)}</td><td class="num">${dur(s.medianTotalH)}</td><td class="num">${s.approved} / ${s.rejected}</td></tr>`).join('')}</tbody></table><p class="muted small">Medians. Durations are measured from Apple's submit time with 15-minute resolution; submissions that finished before Hopps was watching count toward ✓/✗ but not times.</p>` : '<div class="empty">Collecting…</div>'}</div>
  </div>
  <div class="card scroll-x" style="margin-top:16px"><h2>History</h2><table><thead><tr><th>Submitted</th><th>App</th><th>Version</th><th>Result</th><th class="num">Took</th></tr></thead><tbody>${r.history.map((c) => `<tr><td class="small">${esc((c.submitted_at || '').slice(0, 16).replace('T', ' '))}</td><td><b>${esc(c.app)}</b> <span class="muted small">${esc(platName(c.platform))}</span></td><td>${esc(c.version || '')}</td><td><span class="pill ${c.outcome === 'approved' ? 'live' : c.outcome === 'rejected' ? 'bad' : c.outcome === 'pending' ? 'pending' : ''}">${esc(c.outcome)}</span></td><td class="num">${dur(c.totalHours)}</td></tr>`).join('')}</tbody></table></div>`;
}

async function releaseView(app, jobId) {
  const j = await api(`/jobs/${jobId}`);
  if (j.status === 'queued' || j.status === 'running') {
    view.innerHTML = `<h1>Release ${esc(app)}</h1><div class="card"><p>⏳ Checking App Store Connect, the repo and shipped fixes, and drafting release notes… this page refreshes on its own.</p></div>`;
    return;
  }
  if (j.status !== 'done') {
    view.innerHTML = `<h1>Release ${esc(app)}</h1><div class="card"><h2>Couldn't plan the release</h2><pre class="wrap">${esc(j.error || j.status)}</pre><div class="row" style="margin-top:10px"><button class="btn" data-release-plan="${esc(app)}">↻ Try again</button></div></div>`;
    return;
  }
  const p = JSON.parse(j.result);
  const plat = { IOS: 'iOS', MAC_OS: 'macOS', TV_OS: 'tvOS', VISION_OS: 'visionOS' };
  const blocked = p.blockers.length > 0;
  view.innerHTML = `<div data-no-refresh></div>
  <h1>Release ${esc(app)}</h1><p class="sub">Planned ${ago(j.updated)}. Review and edit, then confirm. Nothing has changed yet.</p>
  ${blocked ? `<div class="card" style="border-color:var(--crit);margin-bottom:16px"><h2 style="color:var(--crit)">Blocked</h2>${p.blockers.map((b) => `<p>⛔ ${esc(b)}</p>`).join('')}</div>` : ''}
  ${p.warning ? `<div class="card" style="margin-bottom:16px"><p>⚠ ${esc(p.warning)}</p></div>` : ''}
  <div class="grid two">
    <form class="card" id="release-form" onsubmit="return false">
      <h2>What ships</h2>
      <div class="row" style="margin-bottom:12px">
        <label>Version <input type="text" name="version" value="${esc(p.nextVersion)}" style="width:110px"></label>
        ${p.pipeline === 'xcodecloud' ? '<span class="muted small">Build number: assigned by Xcode Cloud</span>' : `<label>Build <input type="text" name="build" value="${esc(p.nextBuild)}" style="width:90px"></label>`}
        ${p.existingBuild ? `<label class="small" style="flex-basis:100%"><input type="checkbox" name="useExisting"> Submit the already-uploaded build <b>${esc(p.existingBuild.build)}</b> (${esc(p.existingBuild.uploads)} platform upload${p.existingBuild.uploads === 1 ? '' : 's'}, ${ago(p.existingBuild.uploaded)}) — skip bumping and building</label>` : ''}
        <span class="muted small">${p.bumpScript ? `bumped with ${esc(p.bumpScript)}` : 'bumped in the Xcode project'} · ${p.pipeline === 'xcodecloud' ? 'Xcode Cloud build' : 'local build via Rocket'}</span>
      </div>
      <h3>Release notes (App Store “What's New”, English — Levi translates the Big 8)</h3>
      <textarea name="notes" style="min-height:220px">${esc(p.notes)}</textarea>
      <details style="margin-top:10px"><summary>Changelog entry</summary><textarea name="changelog" style="margin-top:6px">${esc(p.changelog || '')}</textarea></details>
      <div class="row" style="margin-top:14px"><button class="btn primary" data-release-go="${esc(app)}" data-plan-job="${j.id}" ${blocked ? 'disabled' : ''}>🚀 Build &amp; submit for review</button><button class="btn" data-release-plan="${esc(app)}">↻ Re-plan</button></div>
      <p class="muted small" style="margin-top:8px">Apple platforms only. Commits to main, uploads, and submits for App Review after one more confirmation.</p>
    </form>
    <div class="grid">
      <div class="card"><h2>Platforms</h2><table><thead><tr><th>Platform</th><th>Live</th><th>Latest</th></tr></thead><tbody>${Object.entries(p.platforms).map(([k, v]) => `<tr><td>${esc(plat[k] || k)}</td><td>${esc(v.live || '—')}</td><td><span class="pill ${stateClass(v.latest.state)}">${esc(v.latest.version)} · ${esc(stateLabel(v.latest.state))}</span></td></tr>`).join('')}</tbody></table></div>
      <div class="card"><h2>Included changes</h2>${p.shipped.length ? `<h3>Fixes shipped by Hopps</h3>${p.shipped.map((x) => `<div class="small">• <a href="#/jobs/${x.id}">#${x.id}</a> ${esc(x.title)}</div>`).join('')}<h3 style="margin-top:10px">Commits</h3>` : ''}${p.commits.map((c) => `<div class="small mono">${esc(c.sha)} <span style="font-family:system-ui">${esc(c.subject)}</span></div>`).join('') || '<div class="muted small">No commits since the live version.</div>'}</div>
    </div>
  </div>`;
}

function reviewHistoryHtml(r) {
  let h = []; try { h = JSON.parse(r.history || '[]'); } catch { /* ignore */ }
  if (!h.length) return '';
  return `<details class="rhist"><summary>Earlier version${h.length > 1 ? 's' : ''} (${h.length})</summary>${h.map((o) => `<div class="rhist-item"><div class="meta">${stars(o.rating)} <b>${esc(o.title || '')}</b> · ${o.version ? `v${esc(o.version)} · ` : ''}${ago(o.created)}</div><div class="body">${esc(o.body || '')}</div>${o.response ? `<div class="meta">Your reply then: ${esc(o.response)}</div>` : ''}</div>`).join('')}</details>`;
}

function reviewHtml(r) {
  return `<div class="review"><div class="row">${stars(r.rating)}<b>${esc(r.title || '')}</b><span class="spacer"></span><span class="meta">${r.edited_at ? `<span class="tag">edited${r.prev_rating ? ` · was ${r.prev_rating}★` : ''} ${ago(r.edited_at)}</span> · ` : ''}${esc(storeName[r.store] || r.store)} · ${esc(r.territory || '')} ${r.version ? `· v${esc(r.version)}` : ''} · ${ago(r.created)}</span></div>
  <div class="meta">${esc(r.app)} · ${esc(r.author || 'anonymous')}</div><div class="body">${esc(r.body || '')}</div>
  ${reviewHistoryHtml(r)}
  ${replyHtml(r)}</div>`;
}

// Two ways to answer: type it yourself (starts empty, never goes near Claude), or have Claude draft one
// to edit. A reply that's already public is edited the same way, starting from its text.
const replyLen = (r, text) => { const l = replyLength(r.store, text); return `<span class="reply-len small ${l.over ? 'over' : 'muted'}">${esc(l.text)}</span>`; };
function replyHtml(r) {
  const id = esc(r.id), base = (r.response || '').replace(/\r\n?/g, '\n'), // as a textarea holds it
    typed = savedReply(r.id, base), open = typed != null, text = typed ?? base;
  const err = '<div class="reply-err small" role="alert" hidden></div>';
  const over = (v) => (replyLength(r.store, v).over ? 'disabled' : '');
  const own = `<div class="reply-form" id="own-${id}" ${open ? '' : 'hidden'}><textarea data-reply-box="${id}" data-store="${esc(r.store)}" data-base="${esc(base)}" aria-label="Your reply" placeholder="Write your reply">${esc(text)}</textarea>
    <div class="row" style="margin-top:6px"><button class="btn primary sm" data-post-reply="${id}" ${base ? 'data-edit="1"' : ''} ${over(text)}>${base ? 'Update reply' : 'Post reply'}</button><button class="btn sm" data-cancel-reply="${id}">Cancel</button><span class="spacer"></span>${replyLen(r, text)}</div>${err}</div>`;
  const write = `<button class="btn sm" data-write-reply="${id}">✏️ ${base ? 'Edit reply' : r.draft_reply ? 'Write my own' : 'Write reply'}</button>`;
  const now = base ? `<div class="resp" id="resp-${id}" ${open ? 'hidden' : ''}><b>Your reply</b> · ${ago(r.responded_at)}\n${esc(base)}<div class="row" style="margin-top:6px">${write}</div></div>`
    : r.draft_reply ? `<div class="reply-form" id="resp-${id}" ${open ? 'hidden' : ''}><textarea data-store="${esc(r.store)}" aria-label="Claude's draft">${esc(r.draft_reply)}</textarea>
    <div class="row" style="margin-top:6px"><button class="btn primary sm" data-post-reply="${id}" ${over(r.draft_reply)}>Post reply</button><button class="btn sm" data-draft="${id}">Redraft</button>${write}<span class="spacer"></span>${replyLen(r, r.draft_reply)}</div>${err}</div>`
      : `<div class="row" id="resp-${id}" ${open ? 'hidden' : ''}>${write}<button class="btn sm" data-draft="${id}">✨ Draft reply</button></div>`;
  return now + own;
}
// Keep the counter current, and keep what's typed in this browser until it's posted.
function replyTyped(box) {
  const form = box.closest('.reply-form'), len = $('.reply-len', form), l = replyLength(box.dataset.store, box.value);
  len.textContent = l.text; len.classList.toggle('over', l.over); len.classList.toggle('muted', !l.over);
  $('[data-post-reply]', form).disabled = l.over;
  if (box.dataset.replyBox) saveReply(box.dataset.replyBox, box.dataset.base, box.value);
}
document.addEventListener('input', (ev) => { if (ev.target.matches?.('.reply-form textarea')) replyTyped(ev.target); });

// The shape of what people are saying: average, the star histogram, reply rate, where it's from.
function reviewSummary(rows) {
  if (!rows.length) return '';
  const avg = rows.reduce((t, r) => t + (r.rating || 0), 0) / rows.length;
  const dist = [5, 4, 3, 2, 1].map((n) => ({ n, c: rows.filter((r) => r.rating === n).length }));
  const maxC = Math.max(1, ...dist.map((x) => x.c));
  const low = rows.filter((r) => r.rating <= 3);
  const answered = rows.filter((r) => r.response).length;
  const byStore = Object.entries(rows.reduce((m, r) => ((m[r.store] = (m[r.store] || 0) + 1), m), {})).map(([k, v]) => ({ label: storeName[k] || k, value: v })).sort((a, b) => b.value - a.value);
  const byApp = Object.entries(rows.reduce((m, r) => ((m[r.app] = (m[r.app] || 0) + 1), m), {})).map(([k, v]) => ({ label: k, value: v })).sort((a, b) => b.value - a.value);
  const last30 = rows.filter((r) => Date.now() - Date.parse(r.created) < 30 * 864e5);
  return `<section class="pulse rv-sum">
    <div class="pulse-main"><div class="pulse-label">Average of ${fmt(rows.length)} shown</div><div class="pulse-big">${avg.toFixed(2)}<span class="rv-star">★</span></div>
      <div class="rv-hist">${dist.map((x) => `<div class="rv-row"><span>${x.n}★</span><span class="track"><span class="fill${x.n <= 2 ? ' low' : ''}" style="width:${(100 * x.c / maxC).toFixed(1)}%"></span></span><b>${x.c}</b></div>`).join('')}</div></div>
    <div class="pulse-tiles">
      <a class="ptile${low.filter((r) => !r.response).length ? ' hot' : ''}" href="#/reviews?filter=unanswered"><span>Unanswered ≤3★</span><b>${low.filter((r) => !r.response).length}</b><em>of ${low.length} critical</em></a>
      <div class="ptile"><span>Replied</span><b>${rows.length ? Math.round((100 * answered) / rows.length) : 0}%</b><em>${answered} of ${rows.length}</em></div>
      <div class="ptile"><span>Last 30 days</span><b>${last30.length}</b><em>${last30.length ? `avg ${(last30.reduce((t, r) => t + r.rating, 0) / last30.length).toFixed(1)}★` : 'none'}</em></div>
      <div class="ptile"><span>By store</span>${propBar(byStore, { unit: 'reviews' })}</div>
    </div>
    ${byApp.length > 1 ? `<ul class="notable">${byApp.slice(0, 6).map((x) => `<li><a href="#/reviews?app=${encodeURIComponent(x.label)}">${esc(x.label)}</a> · ${x.value}</li>`).join('')}</ul>` : ''}
  </section>`;
}

async function reviewsView(q) {
  const [rows, apps] = await Promise.all([api(`/reviews?${new URLSearchParams(q)}`), api('/apps')]);
  view.innerHTML = `<h1>Reviews</h1><p class="sub">App Store, Google Play and Microsoft Store in one place. Replies post publicly only when you tap Post.</p>
  <div class="row" style="margin-bottom:14px">
    <select data-filter="app"><option value="">All apps</option>${apps.map((a) => `<option ${q.app === a.name ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>
    <select data-filter="store"><option value="">All stores</option>${Object.entries(storeName).map(([k, v]) => `<option value="${k}" ${q.store === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
    <select data-filter="filter"><option value="">Everything</option><option value="unanswered" ${q.filter === 'unanswered' ? 'selected' : ''}>Unanswered ≤3★</option><option value="critical" ${q.filter === 'critical' ? 'selected' : ''}>1–2★</option><option value="praise" ${q.filter === 'praise' ? 'selected' : ''}>4–5★</option></select>
    <span class="muted small">${rows.length} shown</span></div>
  ${reviewSummary(rows)}
  <div class="card">${rows.map(reviewHtml).join('') || '<div class="empty">No reviews match.</div>'}</div>`;
}

// Master–detail: side by side on wide screens. On a phone the list and the detail are two
// screens: tapping an item pushes the detail in (with its own ‹ Back), and the browser's back
// gesture returns to the list, because every step is a hash change.
const phone = () => matchMedia('(max-width: 760px)').matches;
document.addEventListener('toggle', (ev) => { const d = ev.target; if (d.matches?.('details.email')) (state.emailOpen ||= {})[d.dataset.tid] = d.open; }, true);
function masterDetail({ list, detail, open, back, backLabel, cls = '' }) {
  const entering = open && render.lastPath !== location.hash.split('?')[0];
  view.classList.toggle('detail-open', Boolean(open));
  return `<div class="split md ${cls} ${open ? 'show-detail' : 'show-list'}${entering ? ' enter' : ''}">
    <div class="md-list">${list}</div>
    <div class="md-detail"><a class="md-back" href="${esc(back)}">‹ ${esc(backLabel)}</a>${detail}</div></div>`;
}

// The drafted reply, where its fix stands, and a box to tell Claude how to change it.
function replyBlock(t, mailto) {
  const st = t.stage?.stage || '';
  const [k, v] = st.split(':');
  const pill = !st ? '' : k === 'fixed' ? '<span class="pill pending">fix shipped · not released yet</span>'
    : k === 'live' ? `<span class="pill live">live in ${esc(v)}</span>` : `<span class="pill pending">in App Review · ${esc(v)}</span>`;
  const presets = [
    ['Shorter', 'Make it shorter and simpler.'],
    ['Ask for details', 'Ask for the details needed to reproduce it (steps, what they expected, a screenshot), kindly.'],
    ...(k === 'fixed' ? [['Fixed in next update', "Say it's fixed and will be in the next update."]] : []),
    ...(k === 'in_review' ? [[`Fixed in ${v}`, `Say it's fixed in version ${v}, which is on its way through App Review.`]] : []),
    ...(k === 'live' ? [[`Out now in ${v}`, `Say it's fixed in version ${v}, available now, and ask them to update.`]] : []),
    ['Working on it', "Say I've reproduced it and I'm working on a fix, without promising a date."],
  ];
  return `<div class="reply-head"><h3 style="margin:0">${t.reply_draft ? 'Suggested reply' : 'Reply'}</h3>${pill}<span class="spacer"></span>${t.redrafting ? '<span class="muted small">⏳ Drafting a new version…</span>' : t.reply_note ? `<span class="muted small">${esc(t.reply_note)}</span>` : ''}</div>
    ${t.reply_draft ? `<textarea id="treply">${esc(t.reply_draft)}</textarea><div class="row" style="margin-top:6px"><a class="btn" href="${esc(mailto)}">Open in Mail</a><button class="btn" data-copy="#treply">Copy</button></div>` : ''}
    <div class="revise"><label class="muted small" for="revise-${t.id}">${t.reply_draft ? 'Ask Claude to change it' : 'Ask Claude to write one'}</label>
      <div class="revise-row"><input id="revise-${t.id}" type="text" placeholder="e.g. Tell them it's fixed and I'll ship it this week" autocomplete="off"><button class="btn primary" data-redraft="${t.id}" ${t.redrafting ? 'disabled' : ''}>✨ Revise</button></div>
      <div class="chips">${presets.map(([l, ins]) => `<button class="chip" data-redraft="${t.id}" data-instruction="${esc(ins)}" ${t.redrafting ? 'disabled' : ''}>${esc(l)}</button>`).join('')}</div>
      ${!st && t.fixable ? '<div class="muted small">Tip: ✨ Fix with Claude first — once the fix ships, goes into review and goes live, this draft updates itself to say so.</div>' : ''}</div>`;
}

async function inboxView(q, id) {
  const rows = await api(`/tickets?${new URLSearchParams(q)}`);
  const sel = id || rows[0]?.id;
  const t = sel ? await api(`/tickets/${sel}`) : null;
  const mailto = t ? `mailto:${encodeURIComponent((/<([^>]+)>/.exec(t.from_addr || '')?.[1]) || t.from_addr || '')}?subject=${encodeURIComponent(`Re: ${t.subject}`)}&body=${encodeURIComponent(t.reply_draft || '')}` : '';
  view.innerHTML = `<h1>Inbox</h1><p class="sub">Support email from your apps' Send Feedback, sorted into tickets. Claude triages each one automatically; fixes start only when you tap.</p>
  ${statStrip([
    { label: 'open', value: rows.filter((r) => ['new', 'triaged'].includes(r.status)).length, tone: 'info' },
    { label: 'high severity', value: rows.filter((r) => ['new', 'triaged', 'in_progress'].includes(r.status) && ['high', 'critical'].includes(r.severity)).length, tone: 'fail' },
    { label: 'being fixed', value: rows.filter((r) => r.status === 'in_progress').length, href: '#/jobs' },
    { label: 'resolved', value: rows.filter((r) => r.status === 'resolved').length, tone: 'pass' },
    { label: 'new this week', value: rows.filter((r) => Date.now() - Date.parse(r.received) < 7 * 864e5).length },
  ])}
  ${masterDetail({ open: id, back: `#/inbox${Object.keys(q).length ? `?${new URLSearchParams(q)}` : ''}`, backLabel: 'Inbox', list: `<div class="card list" style="padding:6px">${rows.map((r) => `<div class="item ${r.id === sel ? 'on' : ''}" data-href="#/inbox/${r.id}${Object.keys(q).length ? `?${new URLSearchParams(q)}` : ''}"><div class="row"><span class="t">${esc(r.app)}</span><span class="pill">${esc(r.kind)}</span>${r.severity ? `<span class="sev ${r.severity === 'critical' || r.severity === 'high' ? 'critical' : r.severity === 'medium' ? 'warning' : 'info'}">${esc(r.severity)}</span>` : ''}<span class="spacer"></span><span class="muted small">${ago(r.received)}</span></div><div class="s">${esc(r.summary || r.subject)}</div><div class="muted small">${esc(r.status)}</div></div>`).join('') || '<div class="empty">No support email yet. Set up the inbox under Health.</div>'}</div>`,
  detail: t ? `<div class="card">
    <div class="row"><h2 style="margin:0">${esc(t.subject)}</h2><span class="spacer"></span><span class="pill">${esc(t.status)}</span></div>
    <div class="muted small" style="margin:4px 0 12px">${esc(t.from_addr)} · ${new Date(t.received).toLocaleString()} · v${esc(t.app_version || '?')} · ${esc(t.system || '?')} · ${esc(t.device || '?')} · ${esc(t.language || '?')}</div>
    <div class="row ticket-actions">
      <button class="btn primary" data-fix-ticket="${t.id}">✨ Fix with Claude</button>
      <button class="btn" data-plan-ticket="${t.id}">＋ Add to plan</button>
      <button class="btn" data-triage="${t.id}">Re-triage</button>
      <span class="spacer"></span>
      <button class="btn sm" data-ticket-status="resolved" data-tid="${t.id}">Resolve</button>
      <button class="btn sm" data-ticket-status="wontfix" data-tid="${t.id}">Won't fix</button>
      <button class="btn sm danger" data-ticket-status="spam" data-tid="${t.id}">Spam</button>
    </div>
    ${t.summary ? `<div class="card tight" style="background:var(--surface-2);margin-bottom:12px"><b>Claude's triage:</b> ${esc(t.summary)}${t.plan ? `<div class="small" style="margin-top:6px">${esc(t.plan)}</div>` : ''}<div class="small muted" style="margin-top:4px">${esc(t.category || '')} · ${esc(t.severity || '')} · ${t.fixable ? 'looks fixable in code' : 'probably not a code fix'}</div></div>` : '<div class="muted small" style="margin-bottom:12px">Triage pending…</div>'}
    <details class="email" data-tid="${t.id}" ${!phone() || state.emailOpen?.[t.id] ? 'open' : ''}><summary>Email from ${esc(String(t.from_addr || '').split('<')[0].trim() || 'sender')}</summary><pre class="wrap">${esc(t.body)}</pre></details>
    ${replyBlock(t, mailto)}
    ${t.handoff ? `<div class="handoff"><div><b>Bigger than a quick fix?</b><div class="muted small">Open it as a Claude Code session in the desktop app${t.handoff.folder ? `, in ${esc(t.handoff.folder.split('/').slice(-1)[0])}` : ''}, with the email and triage filled in.</div></div>
      <div class="row"><a class="btn" href="${esc(`claude://code/new?q=${encodeURIComponent(t.handoff.prompt)}${t.handoff.folder ? `&folder=${encodeURIComponent(t.handoff.folder)}` : ''}`)}">🖥 Hand off to Claude</a><button class="btn" data-copy="#handoff-${t.id}">Copy prompt</button></div>
      <textarea id="handoff-${t.id}" hidden>${esc(t.handoff.prompt)}</textarea></div>` : ''}
    ${t.jobs?.length ? `<h3 style="margin-top:18px">Jobs</h3>${t.jobs.map((j) => `<div class="row small" style="padding:4px 0"><a href="#/jobs/${j.id}">#${j.id}</a> ${esc(j.kind)} ${jobPill(j)} <span class="muted">${esc(String(j.summary || j.error || '').split('\n')[0].slice(0, 140))}</span></div>`).join('')}` : ''}
  </div>` : '' })}`;
}

const jobPill = (j) => `<span class="pill ${j.status === 'shipped' ? 'live' : j.status === 'failed' ? 'bad' : j.status === 'awaiting_approval' || j.status === 'awaiting_start' ? 'pending' : ''}">${esc(String(j.status).replace('_', ' '))}${j.risk && j.risk !== 'none' ? ` · ${esc(j.risk)}` : ''}</span>`;

function diffHtml(diff) {
  return esc(diff).split('\n').map((l) => (l.startsWith('diff --git') ? `<span class="file">${l}</span>` : l.startsWith('@@') ? `<span class="hunk">${l}</span>` : l.startsWith('+') && !l.startsWith('+++') ? `<span class="add">${l}</span>` : l.startsWith('-') && !l.startsWith('---') ? `<span class="del">${l}</span>` : l)).join('\n');
}

async function jobsView(id) {
  const rows = await api('/jobs');
  const sel = id || rows.find((r) => ['awaiting_approval', 'awaiting_start'].includes(r.status))?.id || rows.find((r) => r.kind === 'fix')?.id;
  const j = sel ? await api(`/jobs/${sel}`) : null;
  view.innerHTML = `<h1>Fixes</h1><p class="sub">Claude's work queue. A fix built from other people's words waits here for you to read its prompt and tap Start; its change then waits for your Approve.</p>
  ${statStrip([
    { label: 'waiting for you', value: rows.filter((r) => ['awaiting_start', 'awaiting_approval'].includes(r.status)).length, tone: rows.some((r) => ['awaiting_start', 'awaiting_approval'].includes(r.status)) ? 'fail' : '' },
    { label: 'running or queued', value: rows.filter((r) => ['running', 'queued'].includes(r.status)).length, tone: 'info' },
    { label: 'shipped · 7 days', value: rows.filter((r) => r.status === 'shipped' && Date.now() - Date.parse(r.updated) < 7 * 864e5).length, tone: 'pass' },
    { label: 'failed · 7 days', value: rows.filter((r) => r.status === 'failed' && Date.now() - Date.parse(r.updated) < 7 * 864e5).length, tone: 'warn' },
  ])}
  ${masterDetail({ open: id, back: '#/jobs', backLabel: 'Fixes', list: `<div class="card list" style="padding:6px">${rows.map((r) => `<div class="item ${r.id === sel ? 'on' : ''}" data-href="#/jobs/${r.id}"><div class="row"><span class="t">#${r.id} ${esc(r.kind)}</span>${jobPill(r)}<span class="spacer"></span><span class="muted small">${ago(r.updated)}</span></div><div class="s">${esc(r.title)}</div></div>`).join('') || '<div class="empty">No jobs yet.</div>'}</div>`,
  detail: j ? `<div class="card">
    <div class="row"><h2 style="margin:0">#${j.id} · ${esc(j.title)}</h2><span class="spacer"></span>${jobPill(j)}</div>
    <div class="muted small" style="margin:4px 0 12px">${esc(j.kind)} · ${esc(j.app || '')} ${j.branch ? `· ${esc(j.branch)} → ${esc(j.base)}` : ''} ${j.commit_sha ? `· commit <span class="mono">${esc(j.commit_sha)}</span>` : ''} · ${ago(j.updated)}</div>
    ${j.status === 'awaiting_start' ? `<p>This task includes text written by other people or by a model. Claude runs builds and tests on this Mac, so read the whole prompt first and discard it if anything in it asks for more than the fix.</p>
    <h3>Full prompt</h3><pre class="wrap" style="margin-bottom:12px;max-height:60vh;overflow:auto">${esc(j.full_prompt || '')}</pre>
    <div class="row" style="margin-bottom:12px"><button class="btn primary" data-start="${j.id}">▶ I read it — Start</button><button class="btn danger" data-reject="${j.id}">Discard</button></div>` : ''}
    ${j.status === 'awaiting_approval' ? `<div class="row" style="margin-bottom:12px">${j.truncated ? '<span class="muted">The diff is too large to show in full, so Hopps won\'t push it.</span>' : `<button class="btn primary" data-approve="${j.id}">✓ Approve &amp; ship</button>`}<button class="btn danger" data-reject="${j.id}">Discard</button></div>` : ''}
    ${['failed', 'rejected', 'no_change'].includes(j.status) && j.kind !== 'release' ? `<div class="row" style="margin-bottom:12px"><button class="btn" data-retry="${j.id}">↻ Run again</button></div>` : ''}
    ${j.kind === 'release' && j.status === 'failed' ? `<div class="row" style="margin-bottom:12px"><button class="btn" data-release-plan="${esc(j.app)}">↻ Plan again</button><span class="muted small">Check App Store Connect first — finished steps are skipped or harmless on a re-run.</span></div>` : ''}
    ${j.kind === 'fix' && j.status === 'shipped' ? `<div class="row" style="margin-bottom:12px"><span class="muted small">Shipped to ${esc(j.base)} — not released yet.</span><button class="btn primary sm" data-release-plan="${esc(j.app)}">🚀 Release ${esc(j.app)}</button></div>` : ''}
    ${j.status === 'running' || j.status === 'queued' ? '<div class="muted" style="margin-bottom:12px">⏳ Claude is working… this page refreshes on its own.</div>' : ''}
    ${j.error ? `<pre class="wrap" style="color:var(--crit);margin-bottom:12px">${esc(j.error)}</pre>` : ''}
    ${j.summary ? `<pre class="wrap" style="margin-bottom:12px">${esc(j.summary)}</pre>` : ''}
    ${j.diffstat ? `<h3>Changes</h3><pre style="margin-bottom:12px">${esc(j.diffstat)}</pre>` : ''}
    ${j.diff ? `<details open><summary>Diff</summary><pre class="diff" style="margin-top:8px">${diffHtml(j.diff)}</pre></details>` : ''}
    ${j.log ? `<details style="margin-top:12px"><summary>Log</summary><pre class="wrap" style="margin-top:8px">${esc(j.log)}</pre></details>` : ''}
  </div>` : '' })}`;
}

// ---- crashes ------------------------------------------------------------------------------
const CRASH_TONE = { new: 'warn', regressed: 'bad', fixing: 'pending', fixed: 'live', ignored: '' };
const crashPill = (s) => `<span class="pill ${CRASH_TONE[s] ?? ''}">${esc(s)}</span>`;
// A fix that no live release carries yet: crashes keep arriving from the old build, and that's expected.
const crashState = (c) => (c.awaiting_release ? '<span class="pill pending">fixed · awaiting release</span>' : crashPill(c.status));
const PLATFORM = { android: 'Android', ios: 'iOS', macos: 'macOS', tvos: 'tvOS', visionos: 'visionOS' };
// Stack text with the app's own frames highlighted (and the top in-app frame marked).
function stackHtml(c, text) {
  const pkg = c.store === 'play' ? c.id.split(':')[1] : null;
  const prefixes = pkg ? [pkg, pkg.split('.').slice(0, 2).join('.') + '.'] : [];
  const proc = /^Process:\s+(\S+)/m.exec(text)?.[1] || String(c.app || '').replace(/\s+/g, '');
  const top = String(c.top_frame || '').replace(/\s*\(.*$/, '').replace(/\(\)$/, '');
  return String(text || '').split('\n').map((l) => {
    const java = /^\s*at\s+([\w$.<>-]+)/.exec(l)?.[1];
    const apple = /^\s*\d+\s+(\S.*?)\s+\t?0x[0-9a-f]+/i.exec(l)?.[1]?.trim();
    const mine = java ? prefixes.some((p) => java === p || java.startsWith(p.endsWith('.') ? p : `${p}.`)) : apple ? apple === proc : false;
    const isTop = mine && top && l.includes(top.split('.').slice(-2).join('.'));
    return mine ? `<span class="app${isTop ? ' top' : ''}">${esc(l)}</span>` : esc(l);
  }).join('\n');
}
async function crashesView(q, id) {
  const d = await api(`/crashes?${new URLSearchParams(q)}`);
  const rows = d.rows;
  const sel = id || (phone() ? null : rows.find((r) => ['new', 'regressed'].includes(r.status))?.id || rows[0]?.id);
  const c = sel ? await api(`/crashes/${encodeURIComponent(sel)}`).catch(() => null) : null;
  const recent = (r) => r.last_seen && Date.now() - Date.parse(r.last_seen) < 30 * 864e5;
  const open = rows.filter((r) => ['new', 'regressed'].includes(r.status) && recent(r));
  const cnt = (f) => rows.filter(f).length;
  const users = open.reduce((t, r) => t + (r.users || 0), 0), events = open.reduce((t, r) => t + (r.events || 0), 0);
  const qs = Object.keys(q).length ? `?${new URLSearchParams(q)}` : '';
  const filt = (key, opts, label) => `<select data-filter="${key}" aria-label="${label}"><option value="">${label}</option>${opts.map(([v, l]) => `<option value="${esc(v)}" ${q[key] === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  // App Store production crashes come from Xcode Organizer's cache, which only refreshes while Organizer is open.
  const orgApps = Object.entries(d.organizer?.apps || {}).filter(([n, x]) => x.refreshed && (!q.app || n === q.app));
  const orgNewest = orgApps.map(([, x]) => x.refreshed).sort().at(-1);
  const orgStale = orgNewest && Date.now() - Date.parse(orgNewest) > 7 * 864e5;
  const sw = d.sweep || {}, swSnap = sw.snapshot, swRun = sw.run;
  const refreshedN = (swSnap?.targets || []).filter((x) => x.refreshed).length;
  const sweepLine = !sw.supported ? 'Hopps sweeps Organizer from the Mac that has Xcode.'
    : swSnap ? `Organizer sweep ${swSnap.ran ? `ran ${ago(swSnap.at)} (${esc(swSnap.reason || '')}): ${refreshedN}/${(swSnap.targets || []).length} refreshed` : `deferred ${ago(swSnap.at)} — ${esc(swSnap.deferred || '')}`}${swRun?.status === 'error' ? ` · <span style="color:var(--serious)">${esc(swRun.last_error || '')}</span>` : ''}${sw.pending?.length ? ` · ${sw.pending.length} app${sw.pending.length === 1 ? '' : 's'} queued after new crashes` : ''}`
    : 'Organizer sweep: not run yet — it runs nightly once the Mac is idle, and right after Apple reports new crashes for an app.';
  const sweepBtn = sw.supported ? ' <button class="btn sm" data-organizer-sweep="1">🔄 Sweep now</button>' : '';
  const orgNote = (orgNewest
    ? `App Store production crashes: from Xcode Organizer, last refreshed <span${orgStale ? ' style="color:var(--serious)"' : ''}>${ago(orgNewest)}</span>.`
      + (orgApps.length > 1 ? `<div class="small muted" style="margin-top:2px">${orgApps.sort((a, b) => String(a[1].refreshed).localeCompare(String(b[1].refreshed))).map(([n, x]) => `${esc(n)} ${ago(x.refreshed)}${x.points ? ` · ${x.points} ${x.points === 1 ? 'point' : 'points'}` : ''}`).join(' · ')}</div>` : '')
    : d.organizer ? 'App Store production crashes: Xcode Organizer has no cached crash points yet.'
    : 'App Store production crashes: imported hourly from Xcode Organizer\'s cache on the Mac.')
    + `<div class="small muted" style="margin-top:4px">${sweepLine}${sweepBtn}</div>`;
  const ascNote = d.asc?.crashesType ? `${orgNote}<div class="small muted">App Store Connect now accepts the CRASHES diagnostic type too.</div>` : orgNote;
  const isOrg = (r) => String(r.id).startsWith('asc-org:');
  view.innerHTML = `<h1>Crashes</h1><p class="sub">Crashes and ANRs from Google Play vitals, App Store crashes from Xcode Organizer, hangs, slow launches and disk writes from App Store Connect, and TestFlight crash reports — each with its stack. Simple ones (your code on top, deterministic, a clear local fix) get a fix job on their own; the rest wait for your tap. Nothing is ever released to a store automatically.</p>
  ${hero({
    label: 'Open crashes · seen in the last 30 days', big: fmt(open.length),
    delta: `<span class="delta">${fmt(users)} ${users === 1 ? 'user' : 'users'} · ${fmt(events)} ${events === 1 ? 'event' : 'events'}</span>`,
    chart: open.length ? bars(Object.entries(open.reduce((m, r) => ((m[r.app] = (m[r.app] || 0) + 1), m), {})).map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value), { limit: 6, href: (i) => `#/crashes?app=${encodeURIComponent(i.label)}` }) : '<div class="muted small" style="margin-top:12px">Nothing open. 🌿</div>',
    tiles: [
      { label: 'Google Play', value: fmt(cnt((r) => r.store === 'play' && r.status !== 'ignored')), sub: `${cnt((r) => r.kind === 'crash')} ${cnt((r) => r.kind === 'crash') === 1 ? 'crash' : 'crashes'} · ${cnt((r) => r.kind === 'anr')} ${cnt((r) => r.kind === 'anr') === 1 ? 'ANR' : 'ANRs'}`, href: '#/crashes?store=play' },
      { label: 'App Store crashes', value: fmt(cnt((r) => isOrg(r) && r.status !== 'ignored')), sub: `from Xcode Organizer · ${cnt((r) => isOrg(r) && ['new', 'regressed'].includes(r.status))} open`, href: '#/crashes?store=appstore&kind=crash' },
      { label: 'App Store diagnostics', value: fmt(cnt((r) => ['hang', 'launch', 'disk-write'].includes(r.kind) && r.store === 'appstore' && !isOrg(r))), sub: `${cnt((r) => r.kind === 'hang' && !isOrg(r))} hangs · ${cnt((r) => r.kind === 'launch')} launches · ${cnt((r) => r.kind === 'disk-write')} disk writes`, href: '#/crashes?store=appstore' },
      { label: 'TestFlight crashes', value: fmt(cnt((r) => r.kind === 'testflight-crash')), sub: 'grouped by signature', href: '#/crashes?kind=testflight-crash' },
      { label: 'Fixes drafted today', value: d.autoFix.on ? `${d.autoFix.today}/${d.autoFix.perDay}` : 'off', sub: d.autoFix.on ? `drafted when simple + ≥ ${Math.round(d.autoFix.minConfidence * 100)}% confident; waits for Start` : 'jobs.autoFixCrashes is off' },
      { label: 'Regressed', value: fmt(cnt((r) => r.status === 'regressed')), sub: 'back after a fix', href: '#/crashes?status=regressed', tone: cnt((r) => r.status === 'regressed') ? 'hot' : '' },
    ],
    notes: [
      ascNote,
      d.run?.last_ok ? `Last collected ${ago(d.run.last_ok)}${d.run.status === 'error' ? ` · <span style="color:var(--crit)">last run failed</span>` : ''}` : 'Not collected yet — runs every 3 hours on the leader.',
    ].filter(Boolean),
  })}
  ${statStrip([
    { label: 'new', value: cnt((r) => r.status === 'new'), tone: cnt((r) => r.status === 'new') ? 'warn' : '', href: '#/crashes?status=new' },
    { label: 'regressed', value: cnt((r) => r.status === 'regressed'), tone: cnt((r) => r.status === 'regressed') ? 'fail' : '', href: '#/crashes?status=regressed' },
    { label: 'fixing', value: cnt((r) => r.status === 'fixing'), tone: 'info', href: '#/crashes?status=fixing' },
    { label: 'fixed', value: cnt((r) => r.status === 'fixed'), tone: 'pass', href: '#/crashes?status=fixed' },
    { label: 'ignored', value: cnt((r) => r.status === 'ignored'), href: '#/crashes?status=ignored' },
  ])}
  <div class="row filters" style="margin-bottom:12px;gap:8px;flex-wrap:wrap">${filt('app', d.apps.map((a) => [a, a]), 'All apps')}${filt('status', ['new', 'regressed', 'fixing', 'fixed', 'ignored'].map((x) => [x, x]), 'Any status')}${filt('kind', Object.entries(d.kinds), 'Any kind')}${filt('store', [['play', 'Google Play'], ['appstore', 'App Store']], 'Both stores')}${qs ? '<a class="btn sm" href="#/crashes">Clear</a>' : ''}</div>
  ${masterDetail({ cls: 'crash-split', open: id, back: `#/crashes${qs}`, backLabel: 'Crashes', list: `<div class="card scroll-x crash-list">${rows.length ? `<table class="crash-t"><thead><tr><th>Crash</th><th class="num">Users</th><th class="num hide-sm">Events</th><th class="num">Seen</th><th>Status</th></tr></thead><tbody>${rows.map((r) => `<tr class="click${r.id === sel ? ' on' : ''}" data-href="#/crashes/${encodeURIComponent(r.id)}${qs}">
      <td><div class="crash-app"><b>${esc(r.app)}</b><span class="muted small">${esc(PLATFORM[r.platform] || r.platform || '')} · ${esc(d.kinds[r.kind] || r.kind)}${r.triage ? ` · ${r.triage.simple ? 'simple' : 'complex'}` : ''}</span></div><div class="small crash-title">${esc(r.title)}</div></td>
      <td class="num">${r.users ? fmt(r.users) : '—'}</td><td class="num hide-sm">${r.events ? fmt(r.events) : r.weight ? `${fmt(r.weight, 1)}%` : '—'}</td>
      <td class="num" data-sort="${r.last_seen ? Date.parse(r.last_seen) : ''}">${r.last_seen ? ago(r.last_seen) : '—'}</td><td>${crashState(r)}</td></tr>`).join('')}</tbody></table>` : `<div class="empty">${qs ? 'Nothing matches these filters.' : 'No crashes on file. 🌿'}</div>`}</div>`,
  detail: c ? crashDetail(c) : '' })}`;
}
function crashDetail(c) {
  const t = c.triage;
  const running = c.jobs?.find((j) => ['queued', 'running', 'awaiting_approval'].includes(j.status) && j.kind === 'fix');
  const triaging = c.jobs?.some((j) => j.kind === 'crash-triage' && ['queued', 'running'].includes(j.status));
  const fact = (k, v) => (v ? `<div><span class="muted">${k}</span> ${v}</div>` : '');
  return `<div class="card crash-detail">
    <div class="row"><h2 style="margin:0">${esc(c.title)}</h2><span class="spacer"></span>${crashState(c)}</div>
    <div class="muted small" style="margin:4px 0 12px">${esc(c.app)} · ${esc(PLATFORM[c.platform] || c.platform || '')} · ${esc(c.kindLabel)} · ${c.store === 'play' ? 'Google Play vitals' : c.kind === 'testflight-crash' ? 'TestFlight feedback' : String(c.id).startsWith('asc-org:') ? `App Store · Xcode Organizer${c.extra?.lastRefresh ? ` (cache refreshed ${ago(c.extra.lastRefresh)})` : ''}` : 'App Store Connect diagnostics'}${c.store_url ? ` · <a href="${esc(c.store_url)}" target="_blank" rel="noopener">Open in ${c.store === 'play' ? 'Play Console' : 'App Store Connect'} ↗</a>` : ''}</div>
    <div class="row ticket-actions">
      ${running ? `<a class="btn" href="#/jobs/${running.id}">⏳ Fix job #${running.id} · ${esc(running.status.replace('_', ' '))}</a>` : c.status === 'fixed' ? '' : `<button class="btn primary" data-crash-fix="${esc(c.id)}">✨ Fix with Claude</button>`}
      ${c.handoff ? `<a class="btn" href="${esc(`claude://code/new?q=${encodeURIComponent(c.handoff.prompt)}${c.handoff.folder ? `&folder=${encodeURIComponent(c.handoff.folder)}` : ''}`)}">🖥 Hand off to Claude desktop</a>` : ''}
      <span class="spacer"></span>
      ${c.status === 'ignored' || c.status === 'fixed' ? `<button class="btn sm" data-crash-status="new" data-cid="${esc(c.id)}">Reopen</button>` : `<button class="btn sm" data-crash-status="fixed" data-cid="${esc(c.id)}">Mark fixed</button><button class="btn sm" data-crash-status="ignored" data-cid="${esc(c.id)}">Ignore</button>`}
    </div>
    ${c.status_note ? `<div class="small" style="margin:-4px 0 12px">${crashPill(c.status)} ${esc(c.status_note)}${c.fixed_commit && !String(c.status_note).includes(c.fixed_commit) ? ` · commit <span class="mono">${esc(c.fixed_commit)}</span>` : ''}</div>` : ''}
    <div class="card tight triage-box">${t ? `<div class="row"><b>Claude's triage:</b> <span class="pill ${t.simple ? 'live' : ''}">${t.simple ? 'simple' : 'complex'} · ${Math.round((t.confidence || 0) * 100)}%</span><span class="pill">${esc(t.category || '')}</span><span class="spacer"></span><button class="btn sm" data-crash-triage="${esc(c.id)}" ${triaging ? 'disabled' : ''}>Re-triage</button></div>
      <div style="margin-top:6px">${esc(t.reason)}</div>${t.plan ? `<div class="small muted" style="margin-top:6px">${esc(t.plan)}</div>` : ''}
      <div class="small muted" style="margin-top:6px">Auto-fix: ${t.auto === 'fixing' ? '<b>started a fix job on its own</b>' : esc(t.auto || '—')}</div>`
    : `<div class="row"><span class="muted small">${triaging ? '⏳ Triage pending…' : ['new', 'regressed'].includes(c.status) ? 'Not triaged yet — new crashes seen in the last 30 days are triaged automatically.' : `Not triaged (${esc(c.status)} crashes are skipped).`}</span><span class="spacer"></span><button class="btn sm" data-crash-triage="${esc(c.id)}" ${triaging ? 'disabled' : ''}>Triage now</button></div>`}</div>
    <div class="crash-facts small">
      ${fact('Versions', esc(`${(c.versions || []).join(', ') || '—'}`))}
      ${fact('Users · events', `${c.users ? fmt(c.users) : '—'} · ${c.events ? fmt(c.events) : '—'}${c.weight ? ` · ${fmt(c.weight, 1)}% ${c.store === 'play' ? 'of affected users' : 'weight'}` : ''}${c.store === 'play' ? ' <span class="muted">(last 28 days)</span>' : ''}`)}
      ${fact('First · last seen', `${c.first_seen ? esc(c.first_seen.slice(0, 10)) : '—'} · ${c.last_seen ? `${esc(c.last_seen.slice(0, 10))} (${ago(c.last_seen)})` : '—'}`)}
      ${c.extra?.beta ? fact('Builds', `${fmt(c.extra.beta.appStore || 0)} App Store · ${fmt(c.extra.beta.testflight || 0)} TestFlight <span class="muted">(last 365 days)</span>`) : ''}
      ${c.extra?.pointName ? fact('Organizer point', `<span class="mono">${esc(c.extra.pointName)}</span>`) : ''}
      ${fact('OS', esc((c.os_versions || []).join(', ')))}
      ${fact('Devices', esc((c.devices || []).join(', ')))}
      ${fact('Top in-app frame', c.top_frame ? `<span class="mono">${esc(c.top_frame)}</span>` : '<span class="muted">none — only system/framework frames</span>')}
      ${fact('Exception', c.exception ? `<span class="mono">${esc(c.exception)}</span>` : '')}
    </div>
    ${c.obfuscated ? '<div class="small" style="color:var(--serious);margin:8px 0">⚠ These frames look obfuscated: upload the R8 mapping file for this version to Play so it can deobfuscate them.</div>' : ''}
    ${(c.samples || []).map((s, i) => `<details class="sample" ${i === 0 ? 'open' : ''}><summary>Sample ${i + 1}${s.version ? ` · ${esc(s.version)}` : ''}${s.os ? ` · ${esc(s.os)}` : ''}${s.device ? ` · ${esc(s.device)}` : ''}${s.at ? ` · ${esc(String(s.at).slice(0, 10))}` : ''}</summary>${s.comment ? `<div class="small" style="margin:6px 0"><span class="muted">Tester:</span> ${esc(s.comment)}</div>` : ''}<pre class="stack">${stackHtml(c, s.text)}</pre></details>`).join('') || '<div class="muted small" style="margin-top:12px">No sample stack yet.</div>'}
    ${c.jobs?.length ? `<h3 style="margin-top:18px">Jobs</h3>${c.jobs.map((j) => `<div class="row small" style="padding:4px 0"><a href="#/jobs/${j.id}">#${j.id}</a> ${esc(j.kind)} ${jobPill(j)} <span class="muted">${esc(String(j.summary || j.error || '').split('\n')[0].slice(0, 140))}</span></div>`).join('')}` : ''}
  </div>`;
}

async function planView() {
  const [plans, targets] = await Promise.all([api('/plans'), api('/targets')]);
  const apps = targets;
  const targetSel = (p) => `<select data-plan-target="${p.id}" aria-label="Target"><option value="">Pick app or project…</option>${targets.map((t) => `<option value="${esc(t.name)}">${esc(t.name)}${t.kind === 'project' ? ' (project)' : ''}</option>`).join('')}</select>`;
  const cols = [['idea', 'Ideas'], ['next', 'Up next'], ['doing', 'In progress'], ['done', 'Shipped']];
  const order = cols.map((c) => c[0]);
  view.innerHTML = `<div class="row"><h1>Plan</h1><span class="spacer"></span><span class="muted small">${plans.filter((p) => p.status !== 'done').length} open · ${plans.filter((p) => p.status === 'done').length} shipped</span></div><p class="sub">Future updates, from your head, support email and suggestions. “Build with Claude” turns a card into a fix job.</p>
  <form id="plan-add" class="card row" style="margin-bottom:16px"><select name="app"><option value="">App or project…</option>${apps.map((a) => `<option>${esc(a.name)}</option>`).join('')}</select><input type="text" name="title" placeholder="What should ship next?" required style="flex:1;min-width:200px"><input type="text" name="target_version" placeholder="Version" style="width:100px"><button class="btn primary">Add</button></form>
  <div class="kanban">${cols.map(([k, label]) => {
    const items = plans.filter((p) => p.status === k);
    return `<div class="col col-${k}"><h3><span>${label}</span><span class="muted">${items.length}</span></h3>${items.map((p) => {
      const i = order.indexOf(k);
      return `<div class="pcard"><div class="t">${esc(p.title)}</div><div class="muted small">${esc(p.app || 'No app or project yet')}${p.target_version ? ` · v${esc(p.target_version)}` : ''}${p.source && p.source !== 'manual' ? ` · from ${esc(p.source)}` : ''}</div>${p.notes ? `<div class="n">${esc(p.notes).slice(0, 400)}</div>` : ''}
      <div class="row" style="margin-top:6px">${i > 0 ? `<button class="btn sm" data-plan-move="${p.id}" data-to="${order[i - 1]}" aria-label="Move left">←</button>` : ''}${i < 3 ? `<button class="btn sm" data-plan-move="${p.id}" data-to="${order[i + 1]}" aria-label="Move right">→</button>` : ''}${k !== 'done' ? (p.app ? `<button class="btn sm" data-plan-build="${p.id}">✨ Build with Claude</button>` : targetSel(p)) : ''}<span class="spacer"></span><button class="btn sm danger" data-plan-delete="${p.id}" aria-label="Delete">✕</button></div></div>`;
    }).join('') || '<div class="muted small">—</div>'}</div>`;
  }).join('')}</div>`;
}

// A 100% bar: the top three get the series colours, everything else folds into "Other".
function propBar(items, { unit = 'views' } = {}) {
  const list = (items || []).filter((i) => i.value > 0);
  const total = list.reduce((a, b) => a + b.value, 0);
  if (!total) return '<div class="empty small">No data in this range</div>';
  const top = list.slice(0, 3), rest = list.slice(3).reduce((a, b) => a + b.value, 0);
  const parts = [...top.map((i, k) => ({ label: i.label, value: i.value, color: `var(--s${k + 1})` })), ...(rest ? [{ label: 'Other', value: rest, color: 'var(--axis)' }] : [])];
  const pct = (v) => Math.round((100 * v) / total);
  return `<div class="prop" role="img" aria-label="${esc(parts.map((x) => `${x.label} ${pct(x.value)}%`).join(', '))}">${parts.map((x) => `<span style="flex:${x.value};background:${x.color}" title="${esc(x.label)}: ${fmt(x.value)} ${unit} (${pct(x.value)}%)"></span>`).join('')}</div>
    <ul class="prop-legend">${parts.map((x) => `<li><i style="background:${x.color}"></i><span>${esc(x.label)}</span><b>${pct(x.value)}%</b></li>`).join('')}</ul>`;
}

const SOCIAL = {
  youtube: { name: 'YouTube', glyph: '▶', url: (h) => `https://www.youtube.com/${h}` },
  instagram: { name: 'Instagram', glyph: '◎', url: (h) => `https://www.instagram.com/${h}/` },
  x: { name: 'X', glyph: '𝕏', url: (h) => `https://x.com/${h}` },
  producthunt: { name: 'Product Hunt', glyph: 'P', url: (h) => `https://www.producthunt.com/@${h}` },
};

async function webView() {
  const [w, s, geo] = await Promise.all([api(rq('/web')), api(rq('/social')), api(rq('/geo')).catch(() => null)]);
  const snap = Object.fromEntries(s.snapshots.map((x) => [x.key, x]));
  const yt = snap.youtube, ph = snap.producthunt, ig = snap.instagram, x = snap.x;
  const P = w.pulse || {};
  const RL = w.range.label, vs = w.range.noPrev ? '' : 'vs previous period';
  const gb = geo && await geoBits(geo, 'visits');
  // Social: the follower curve per platform over the range, from Hopps' own daily history.
  const curve = (src, metric) => s.followers.filter((f) => f.source === src && f.metric === metric).map((f) => f.value);
  const socialCards = [
    { key: 'youtube', main: yt?.views, mainLabel: 'views', sub: `${fmt(yt?.videos?.length)} videos${yt?.subscribers != null ? ` · ${fmt(yt.subscribers)} subscribers` : ''}`, handle: yt?.handle, series: curve('youtube', 'views_total') },
    { key: 'instagram', main: ig?.followers, mainLabel: 'followers', sub: `${fmt(ig?.posts)} posts`, handle: ig?.username, series: curve('instagram', 'followers') },
    { key: 'x', main: x?.followers_count, mainLabel: 'followers', sub: `${fmt(x?.tweets)} posts`, handle: x?.username, series: curve('x', 'followers') },
    { key: 'producthunt', main: (ph?.posts || []).reduce((t, p) => t + (p.votesCount || 0), 0), mainLabel: 'upvotes', sub: `${(ph?.posts || []).length} launches`, handle: ph?.username, series: [] },
  ];
  const notes = [];
  const Y = P.yesterday;
  if (Y) notes.push(`${Y.ratio >= 1.5 ? '🔥' : Y.ratio <= 0.6 ? '🌙' : '•'} Yesterday: <b>${fmt(Y.value)}</b> views, ${Y.ratio >= 1 ? `${Y.ratio.toFixed(1)}× a usual day` : `${Math.round(Y.ratio * 100)}% of a usual day`} (${fmt(Y.usual)})`);
  for (const m of w.movers || []) notes.push(`${m.pct >= 0 ? '▲' : '▼'} <a href="#/app/${encodeURIComponent(m.app)}">${esc(m.app)}</a> page ${m.pct >= 0 ? 'up' : 'down'} ${Math.abs(Math.round(m.pct * 100))}% (${fmt(m.cur)} vs ${fmt(m.prev)})`);
  if (w.countries?.[0]) notes.push(`🌍 Most traffic from <b>${esc(gb?.nameOf(w.countries[0].label.toUpperCase()) || w.countries[0].label)}</b>`);
  if (w.referrers?.[0]) notes.push(`↪ Top referrer: <b>${esc(w.referrers[0].label)}</b>`);
  const topVideo = (yt?.videos || []).slice().sort((a, b) => (b.views || 0) - (a.views || 0))[0];
  if (topVideo) notes.push(`▶ Top video: <b>${esc(topVideo.title)}</b> · ${fmt(topVideo.views)} views`);
  const webRef = (w.storeWebRef || []).reduce((a, b) => a + (b.value || 0), 0);
  const campDl = (w.campaigns.appStoreDownloads || []).reduce((a, b) => a + b.value, 0) + (w.campaigns.playInstalls || []).reduce((a, b) => a + b.value, 0);
  const funnel = [
    { label: 'App-page views', value: P.appViews?.cur, hint: w.domain ? `${w.domain}/apps/…` : 'your app pages' },
    { label: 'Store page views from the web', value: webRef, hint: "Apple's web-referrer source" },
    { label: 'Downloads from site links', value: campDl, hint: 'ct= / utm campaigns' },
  ];
  view.innerHTML = `<div class="row"><h1>Web &amp; Social</h1><span class="spacer"></span><a class="btn sm" href="#/globe">🌐 Globe</a></div>
  <p class="sub">${esc(w.domain || 'Your website')} from Cloudflare's edge (no tracking scripts), what it sends to the stores, and your public profiles — every day kept, so history outlives each provider's window.</p>
  ${rangeBar(w.range)}
  <section class="pulse">
    <div class="pulse-main">
      <div class="pulse-label">Site page views · ${esc(RL)}</div>
      <div class="pulse-big">${fmt(P.pageViews?.cur)}</div>
      ${deltaHtml(P.pageViews?.pct, vs || 'all time')}
      <div class="pulse-chart">${lineChart([{ label: 'Page views', data: w.site }], { height: 120 })}</div>
    </div>
    <div class="pulse-tiles">
      <div class="ptile"><span>Today so far</span><b>${fmt(P.today?.value)}</b><em>${Y ? `yesterday ${fmt(Y.value)} · usual ${fmt(Y.usual)}` : 'UTC day'}</em></div>
      <div class="ptile"><span>App pages</span><b>${fmt(P.appViews?.cur)}</b>${deltaHtml(P.appViews?.pct, '')}</div>
      <div class="ptile"><span>Visitors / day</span><b>${fmt(P.avgUniques, 0)}</b><em>average uniques</em></div>
      <div class="ptile"><span>Followers</span><b>${fmt((ig?.followers || 0) + (x?.followers_count || 0) + (yt?.subscribers || 0))}</b><em>across profiles</em></div>
    </div>
    ${notes.length ? `<ul class="notable">${notes.map((n) => `<li>${n}</li>`).join('')}</ul>` : ''}
  </section>

  <div class="grid two wsplit">
    <div class="card"><div class="row"><h2 style="margin:0">Where visitors are</h2><span class="spacer"></span><a class="btn sm" href="#/globe">Full globe →</a></div>
      ${gb ? `<div class="split globe-split globe-mini" style="margin-top:8px"><div class="globe-card">${gb.globeHtml('the list beside it has the top countries')}</div><div class="geo-scroll mini">${gb.ranked.length ? gb.rows() : '<div class="empty small">No visits yet</div>'}</div></div>` : bars(w.countries)}</div>
    <div class="card scroll-x"><h2>App pages</h2>
      ${w.pagesDetail?.length ? `<table class="pages-t"><thead><tr><th>Page</th><th class="num">Views</th><th class="num">Change</th><th class="num hide-sm" data-nosort><span class="sr-only">Trend</span></th></tr></thead><tbody>${w.pagesDetail.map((p) => `<tr><td><a href="#/app/${encodeURIComponent(p.app)}">${esc(p.app)}</a>${p.url ? ` <a class="muted" href="${esc(p.url)}" target="_blank" rel="noopener" aria-label="Open the ${esc(p.app)} page">↗</a>` : ''}</td><td class="num">${fmt(p.cur)}</td><td class="num" data-sort="${p.pct ?? ''}">${p.pct == null ? '<span class="muted">new</span>' : `<span class="delta ${p.pct >= 0 ? 'up' : 'down'}">${pctTxt(p.pct)}</span>`}</td><td class="num hide-sm">${spark(p.spark, 80, 22)}</td></tr>`).join('')}</tbody></table>` : bars(w.pages)}</div>
  </div>

  <h2 style="margin-top:24px">How they arrive</h2>
  <div class="grid arrive">
    <div class="card"><h3>Sources</h3>${w.referrers.length ? propBar(w.referrers) : '<div class="empty small">Your Cloudflare plan doesn\'t expose referrers.</div>'}</div>
    <div class="card"><h3>Devices</h3>${propBar(w.devices)}</div>
    <div class="card"><h3>Browsers</h3>${propBar(w.browsers)}</div>
    <div class="card"><h3>Systems</h3>${propBar(w.oses)}</div>
  </div>

  <h2 style="margin-top:24px">From the site to the stores</h2>
  <div class="card funnel">${funnel.map((f, i) => `<div class="fstep"><span class="muted small">${esc(f.label)}</span><b>${f.value ? fmt(f.value) : '—'}</b><em class="muted small">${esc(f.hint)}</em>${i && funnel[i - 1].value && f.value ? `<span class="fconv">${(100 * f.value / funnel[i - 1].value).toFixed(f.value / funnel[i - 1].value < 0.1 ? 1 : 0)}% of the step before</span>` : ''}</div>${i < funnel.length - 1 ? '<div class="farrow" aria-hidden="true">→</div>' : ''}`).join('')}</div>
  <div class="grid two" style="margin-top:12px">
    <div class="card"><h3>App Store campaigns</h3>${w.campaigns.appStore.length ? bars(w.campaigns.appStore) : '<div class="empty small">Waiting for Apple: campaign numbers arrive with the daily Analytics Reports (requested for every app; the first ones take a day or two, and small campaigns stay hidden for privacy).</div>'}</div>
    <div class="card"><h3>Google Play campaigns</h3>${w.campaigns.play.length ? bars(w.campaigns.play) : '<div class="empty small">Play groups small campaigns under "Other" until there\'s enough traffic to break them out.</div>'}</div>
  </div>

  <h2 style="margin-top:24px">Social</h2>
  <div class="social-grid">${socialCards.map((c) => {
    const meta = SOCIAL[c.key];
    const first = c.series[0], last = c.series[c.series.length - 1];
    const growth = c.series.length > 1 && first ? (last - first) / first : null;
    return `<a class="scard ${c.key}" href="${c.handle ? esc(meta.url(String(c.handle).replace(/^@?/, c.key === 'youtube' ? '@' : ''))) : '#/web'}" target="_blank" rel="noopener">
      <div class="scard-top"><span class="sglyph" aria-hidden="true">${meta.glyph}</span><span>${esc(meta.name)}</span><span class="spacer"></span><span class="muted small">${esc(c.handle ? String(c.handle).replace(/^@?/, '@') : '')}</span></div>
      <div class="scard-num"><b>${fmt(c.main)}</b> <span class="muted small">${esc(c.mainLabel)}</span></div>
      <div class="muted small">${c.sub}</div>
      <div class="scard-foot">${c.series.length > 1 ? `${spark(c.series, 120, 26)}${growth != null ? `<span class="delta ${growth >= 0 ? 'up' : 'down'}">${pctTxt(growth)}</span>` : ''}` : '<span class="muted small">Trend fills in day by day</span>'}</div>
    </a>`;
  }).join('')}</div>
  <div class="grid two" style="margin-top:12px">
    <div class="card"><h3>Videos</h3>${(yt?.videos || []).length ? `<table><thead><tr><th>Video</th><th>App</th><th class="num">Views</th></tr></thead><tbody>${yt.videos.slice(0, 15).map((v) => `<tr><td>${v.id ? `<a href="https://www.youtube.com/${v.kind === 'short' ? 'shorts/' : 'watch?v='}${esc(v.id)}" target="_blank" rel="noopener">${esc(v.title)}</a>` : esc(v.title)}${v.kind === 'short' ? ' <span class="pill">short</span>' : ''}</td><td>${v.app ? `<a href="#/app/${encodeURIComponent(v.app)}">${esc(v.app)}</a>` : ''}</td><td class="num">${fmt(v.views)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty small">Add your YouTube handle under Health.</div>'}</div>
    ${ig?.media?.length ? `<div class="card"><h3>Instagram · recent posts</h3><div class="ig-links">${ig.media.map((m, i) => `<a class="chip" href="${esc(m.url)}" target="_blank" rel="noopener">${m.kind === 'reel' ? '▶ Reel' : '◎ Post'} ${i + 1}</a>`).join('')}</div></div>` : ''}
    <div class="card"><h3>Product Hunt launches</h3>${(ph?.posts || []).length ? `<table><thead><tr><th>Launch</th><th class="num">Upvotes</th><th class="num">Day rank</th></tr></thead><tbody>${ph.posts.map((p) => `<tr><td><a href="https://www.producthunt.com/posts/${encodeURIComponent(p.slug)}" target="_blank" rel="noopener">${esc(p.name)}</a><div class="muted small">${esc(p.tagline || '')}</div></td><td class="num">${p.votesCount == null ? '<span class="muted">upcoming</span>' : fmt(p.votesCount)}</td><td class="num" data-sort="${p.dailyRank ?? ''}">${p.dailyRank ? `#${p.dailyRank}` : '—'}</td></tr>`).join('')}</tbody></table>` : '<div class="empty small">No launches found.</div>'}</div>
  </div>`;
  if (gb) await gb.mount(innerWidth >= 1800 ? 520 : 360);
}

// ---- users ----------------------------------------------------------------------------------
async function usersView() {
  const d = await api(rq('/users'));
  const T = d.totals, RL = d.range.label;
  const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
  const optInTxt = (o) => (!o ? '—' : `${pct(o.rate)}${o.source === 'estimate' ? '<span class="muted"> est.</span>' : o.source === 'portfolio' ? '<span class="muted" title="too few opted-in installs in the range to estimate from — the portfolio\'s rate"> portfolio</span>' : ''}`);
  view.innerHTML = `<h1>Users</h1><p class="sub">Who's using the apps, per store — and how much of Apple's picture you get to see. App Store usage (active devices, sessions, installs, deletions, crashes) only counts people who opted in to share analytics with you; downloads, purchases and subscriptions count everyone. Google Play counts every device.</p>
  ${rangeBar(d.range)}
  ${hero({
    label: 'Active devices · latest day · App Store (opted in) + Google Play', big: fmt(T.activeAppStore + T.activePlay),
    delta: T.estimatedAppStore ? `<span class="delta"><span class="muted">≈ ${fmt(T.estimatedAppStore + T.activePlay)} counting App Store users who didn't opt in</span></span>` : '',
    chart: lineChart([{ label: 'App Store active devices (opted in)', data: d.series.activeAppStore }, { label: 'Google Play active devices', data: d.series.activePlay }], { height: 130 }),
    tiles: [
      { label: 'Opted in · App Store', value: pct(T.optIn), sub: T.optInReported ? `${T.optInReported} ${T.optInReported === 1 ? 'app' : 'apps'} from Apple's opt-in report, the rest estimated` : 'estimated: opted-in installs ÷ downloads' },
      { label: `Downloads · ${esc(RL)}`, value: fmt(T.downloads), sub: 'all stores, everyone' },
      { label: `Deletions · ${esc(RL)}`, value: fmt(T.deletions), sub: 'App Store opted in · Play everyone' },
      { label: `Sessions · ${esc(RL)}`, value: fmt(T.sessions), sub: 'App Store, opted in' },
      { label: 'Subscribers', value: fmt(T.subscribers), sub: `${fmt(T.paid)} paying · ${fmt(T.trial)} on trial`, href: '#/income' },
      { label: `Paying users · ${esc(RL)}`, value: fmt(T.payingUsers), sub: 'App Store purchases and subscriptions' },
    ],
  })}
  <div class="card scroll-x"><table><thead><tr><th>App</th><th class="num">Active · App Store</th><th class="num">Opted in</th><th class="num">≈ All users</th><th class="num">Active · Play</th><th class="num">Downloads</th><th class="num">Installs / deletions</th><th class="num">Sessions per device·day</th><th class="num">Subscribers</th><th class="num">Paying users</th></tr></thead><tbody>
  ${d.apps.map((a) => { const s = a.appstore, p = a.play; return `<tr class="click${a.archived ? ' archived' : ''}" data-href="#/app/${encodeURIComponent(a.name)}"><td>${esc(a.name)}${a.archived ? ' <span class="pill">archived</span>' : ''}</td>
    <td class="num" data-sort="${s?.activeLast?.value ?? ''}">${s?.activeLast ? `${fmt(s.activeLast.value)}<div class="muted small">${esc(s.activeLast.date)}${s.activeAvg != null ? ` · avg ${fmt(s.activeAvg)}` : ''}</div>` : '—'}</td>
    <td class="num" data-sort="${s?.optIn?.rate ?? ''}">${optInTxt(s?.optIn)}</td>
    <td class="num" data-sort="${s?.estimatedActive ?? ''}">${s?.estimatedActive ? `≈ ${fmt(s.estimatedActive)}` : '—'}</td>
    <td class="num" data-sort="${p?.activeLast?.value ?? ''}">${p?.activeLast ? `${fmt(p.activeLast.value)}${p.optIn ? `<div class="muted small">${pct(p.optIn.rate)} in vitals</div>` : ''}` : '—'}</td>
    <td class="num" data-sort="${(s?.downloads || 0) + (p?.installs || 0) + (a.ms?.downloads || 0)}">${fmt((s?.downloads || 0) + (p?.installs || 0) + (a.ms?.downloads || 0))}${s?.redownloads ? `<div class="muted small">+${fmt(s.redownloads)} re-downloads</div>` : ''}</td>
    <td class="num">${s ? `${fmt(s.installs)} / ${fmt(s.deletions)}` : p ? `${fmt(p.installs)} / ${fmt(p.uninstalls)}` : '—'}</td>
    <td class="num" data-sort="${s?.sessionsPerDevice ?? ''}">${s?.sessionsPerDevice != null ? s.sessionsPerDevice.toFixed(1) : '—'}</td>
    <td class="num" data-sort="${a.paying?.subscribers ?? ''}">${a.paying?.subscribers ? `${fmt(a.paying.subscribers)}<div class="muted small">${fmt(a.paying.paid)} paid · ${fmt(a.paying.trial)} trial</div>` : '—'}</td>
    <td class="num" data-sort="${a.paying?.payingUsers ?? ''}">${a.paying?.payingUsers ? fmt(a.paying.payingUsers) : '—'}</td></tr>`; }).join('')}</tbody></table>
  <p class="muted small" style="margin-top:10px"><b>Opted in</b> = share of first-time downloaders who agreed to share analytics with you (Apple's App Opt In report; <i>est.</i> = opted-in installs ÷ store downloads over the range, used while Apple withholds the report for apps with few downloaders; <i>portfolio</i> = the download-weighted rate across your apps, used when an app had fewer than 10 opted-in installs in the range, since Apple drops analytics for days under its privacy threshold). <b>≈ All users</b> = active devices ÷ opted-in share. Google Play counts every device; its opt-in share appears once Android vitals report distinct users.</p></div>`;
}

// ---- income ---------------------------------------------------------------------------------
async function incomeView() {
  const d = await api(rq('/income'));
  const f = d.forecast, RL = d.range.label, vs = d.range.noPrev ? 'all time' : 'vs previous period';
  const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
  const monthLabel = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' });
  const paid = f.plans.reduce((t, p) => t + (p.paid || 0), 0), trial = f.plans.reduce((t, p) => t + (p.trial || 0), 0), retry = f.plans.reduce((t, p) => t + (p.retry || 0), 0);
  const obs = (o, s, fl) => `${o.observed[s]} ${s === 'renew' ? 'renewed' : 'converted'} · ${o.observed[fl]} cancelled`;
  view.innerHTML = `<h1>Income</h1><p class="sub">Recurring income from App Store subscriptions across every app — what renews, what's on trial, and what that adds up to — as developer proceeds (after Apple's commission), in USD.</p>
  ${rangeBar(d.range)}
  ${hero({
    label: `Monthly recurring income · all apps · as of ${esc(d.asOf || '—')}`, big: money(f.mrr),
    delta: d.mrrDelta ? deltaHtml(d.mrrDelta.pct, `vs ${esc(d.mrrDelta.thenDate)}`) : '',
    chart: lineChart([{ label: 'MRR', data: d.series.mrr }], { money: true, height: 120 }),
    tiles: [
      { label: 'Annual run-rate', value: money(f.arr), sub: 'MRR × 12' },
      { label: 'Next 30 days', value: money(f.next30), sub: 'renewals and trial conversions due' },
      { label: 'Next 12 months', value: money(f.total), sub: 'from today\'s subscribers, after churn' },
      { label: 'Paying subscribers', value: fmt(paid), sub: `${fmt(trial)} on free trial · ${fmt(retry)} in billing retry` },
      { label: `All proceeds · ${esc(RL)}`, value: money(d.context.proceeds.cur), sub: d.context.proceeds.pct == null ? 'subscriptions and one-time purchases' : `${pctTxt(d.context.proceeds.pct)} ${vs}` },
      { label: `Trial starts · ${esc(RL)}`, value: fmt(d.events.trial_start), sub: `${fmt(d.events.convert)} converted · ${fmt(d.events.cancel_trial)} cancelled · ${fmt(d.events.renew)} renewals` },
    ],
  })}
  <div class="grid two">
    <div class="card"><h2>Expected by month</h2><p class="muted small" style="margin-top:-6px">What today's subscribers are expected to pay, month by month. New subscribers who haven't shown up yet aren't counted.</p>${bars(f.months.map((m) => ({ label: monthLabel(m.month), value: m.expected })), { money: true, limit: 12 })}</div>
    <div class="card scroll-x"><h2>By app</h2>${d.perApp.length ? `<table><thead><tr><th>App</th><th class="num">MRR</th><th class="num">Paying</th><th class="num">Trial</th><th class="num">Next 30d</th><th class="num">12 months</th><th class="num">Proceeds · ${esc(RL)}</th></tr></thead><tbody>${d.perApp.map((a) => `<tr class="click" data-href="#/app/${encodeURIComponent(a.app)}"><td>${esc(a.app)}</td><td class="num">${money(a.mrr)}</td><td class="num">${fmt(a.paid)}</td><td class="num">${fmt(a.trial)}</td><td class="num">${money(a.next30)}</td><td class="num">${money(a.expected12)}</td><td class="num">${money(a.proceeds)}</td></tr>`).join('')}</tbody></table>` : `<div class="empty small">${d.run?.last_error ? esc(d.run.last_error) : 'No subscription snapshot yet — the App Store subscriptions source runs every 6 hours (Health ▸ Run now).'}</div>`}
      ${d.playApps.length ? `<p class="muted small" style="margin-top:10px">Google Play: ${esc(d.playApps.join(' and '))} have no subscriptions, so nothing recurring comes from Play.</p>` : ''}</div>
  </div>
  ${(() => {
    const sw = d.switches || {}; const appsWith = Object.entries(sw.byApp || {});
    if (!appsWith.length) return '';
    const cancelled = (d.events.cancel_paid || 0) + (d.events.cancel_trial || 0);
    return `<div class="card" style="margin-top:16px"><h2>Cancelled, or switched to lifetime?</h2>
      <p class="muted small" style="margin-top:-6px">Apple never links a cancelled subscription to a later one-time purchase, but both carry a country and a day. A cancellation with a lifetime purchase in the same app and country within ${sw.windowDays} days either side counts as a switch, not churn — each purchase explains at most one cancellation.</p>
      ${statStrip([
        { label: `cancellations · ${esc(RL)}`, value: fmt(cancelled) },
        { label: 'likely switched to lifetime', value: fmt(sw.switched), tone: sw.switched ? 'pass' : '' },
        { label: 'churned', value: fmt(cancelled - sw.switched) },
        { label: 'lifetime purchases', value: fmt(appsWith.reduce((t, [, x]) => t + (x.lifetimeUnits || 0), 0)), sub: '' },
        { label: 'lifetime proceeds', value: money(appsWith.reduce((t, [, x]) => t + (x.lifetimeProceeds || 0), 0)) },
      ])}
      <table style="margin-top:10px"><thead><tr><th>App</th><th>Lifetime products</th><th class="num">Switched</th><th class="num">Churned</th><th class="num">Lifetime sold</th><th class="num">Proceeds</th></tr></thead><tbody>
      ${appsWith.map(([app, x]) => `<tr><td>${esc(app)}</td><td class="small muted">${esc((x.products || []).join(', '))}</td><td class="num">${fmt(x.switched)}${Object.entries(x.byPlan || {}).filter(([, v]) => v.switched).length ? `<div class="muted small">${Object.entries(x.byPlan).filter(([, v]) => v.switched).map(([p, v]) => `${esc(p.split(' · ')[0])} ${v.switched}`).join(' · ')}</div>` : ''}</td><td class="num">${fmt(x.churned)}</td><td class="num">${fmt(x.lifetimeUnits)}</td><td class="num">${money(x.lifetimeProceeds)}</td></tr>`).join('')}</tbody></table>
      ${sw.matches?.length ? `<details style="margin-top:8px"><summary class="small">Matches</summary><ul class="small" style="margin:6px 0 0 16px">${sw.matches.map((m) => `<li>${esc(m.app)} · ${esc(m.plan)} cancelled ${esc(m.date)} in ${esc(m.country)} → ${esc(m.product)} bought ${esc(m.purchased)}${m.n > 1 ? ` ×${m.n}` : ''}</li>`).join('')}</ul></details>` : ''}
    </div>`;
  })()}
  <div class="card scroll-x" style="margin-top:16px"><h2>Plans</h2><table><thead><tr><th>Plan</th><th class="num">Paying</th><th class="num">Trial</th><th class="num">Retry</th><th class="num">Proceeds per period</th><th class="num">MRR</th><th class="num">Renewal rate</th><th class="num">Trial conversion</th></tr></thead><tbody>
    ${f.plans.map((p) => `<tr><td>${esc(p.app)} · <b>${esc(p.name)}</b> <span class="muted small">${esc(p.duration)}</span></td><td class="num">${fmt(p.paid)}</td><td class="num">${fmt(p.trial)}</td><td class="num">${fmt(p.retry)}</td><td class="num">${p.priceKnown ? money(p.price) : p.price ? `<span class="muted" title="no paid subscriber yet — 85% of the customer price">≈ ${money(p.price)}</span>` : '<span class="muted" title="no paid subscriber yet, and Apple\'s snapshot carries no price for trials">—</span>'}</td><td class="num">${money(p.mrr)}</td><td class="num">${pct(p.renewal.rate)}<div class="muted small">${obs(p.renewal, 'renew', 'cancel')}</div></td><td class="num">${pct(p.conversion.rate)}<div class="muted small">${obs(p.conversion, 'convert', 'cancel')}</div></td></tr>`).join('') || '<tr><td colspan="8" class="muted">No plans yet.</td></tr>'}</tbody></table>
    <p class="muted small" style="margin-top:10px">${esc(f.method)} Observed events since ${esc(f.since || 'the start of the available history')}; with few observations the rate sits near the prior (${pct(0.65)} yearly, ${pct(0.85)} monthly renewal, ${pct(0.35)} trial conversion) and moves towards what your subscribers actually do as events accumulate.</p>
    ${lineChart([{ label: 'Paying', data: d.series.paid }, { label: 'On trial', data: d.series.trial }], { height: 120, title: 'Subscribers over time' })}</div>`;
}

// ---- the sales loop ----------------------------------------------------------------------------
async function growthView() {
  const d = await api('/growth');
  const p = (x) => (x == null ? '—' : `${(100 * x).toFixed(1)}%`);
  const names = { proposed: 'Waiting', ready: 'To build', running: 'Running', kept: 'Kept', put_back: 'Put back', no_proof: 'Proves nothing', stopped: 'Stopped', void: 'No result', dropped: 'Dropped' };
  const card = (t) => `<tr><td>${esc(t.app)}<div class="muted small">${esc(d.steps[t.step])}</div></td><td>${esc(t.idea)}${t.learned ? `<div class="muted small">${esc(t.learned)}</div>` : t.blocked ? `<div class="muted small">Waits: ${esc(t.blocked)}</div>` : ''}</td><td>${esc(names[t.state] || t.state)}${t.state === 'running' ? `<div class="muted small">until ${esc(t.ends)}</div>` : ''}</td><td>${t.state === 'proposed' ? `${t.who === 'look' && !t.seen_at ? `<button class="btn" data-seen="${esc(t.id)}">I've seen it, go</button> ` : ''}<button class="btn" data-drop="${esc(t.id)}">Drop</button>` : ''}</td></tr>`;
  view.innerHTML = `<h1>Sales loop</h1><p class="sub">Where the most buyers are lost, one change at a time, and what each change really did. ${d.enabled ? (d.hold ? `On hold: ${esc(d.hold)}.` : 'On.') : 'Off: it measures and starts nothing.'}</p>
  <div class="card scroll-x"><h2>Tests</h2>${d.tests.length ? `<table><thead><tr><th>App</th><th>Change</th><th>State</th><th></th></tr></thead><tbody>${d.tests.map(card).join('')}</tbody></table>` : '<div class="empty small">No tests yet.</div>'}</div>
  <div class="card scroll-x" style="margin-top:16px"><h2>Where the most money is lost</h2><table><thead><tr><th>App</th><th>Step</th><th class="num">Now</th><th class="num">Other apps</th><th class="num">Worth a month</th><th>Can it be tested?</th></tr></thead><tbody>
    ${d.rank.map((r) => `<tr class="click" data-href="#/app/${encodeURIComponent(r.app)}"><td>${esc(r.app)}</td><td>${esc(d.steps[r.step])}</td><td class="num">${p(r.rate)}</td><td class="num">${p(r.peers)}</td><td class="num">${money(r.monthlyGain)}</td><td class="small">${r.testable ? `yes, ${r.weeks} weeks` : r.detectable ? `only a rise of ${Math.round(100 * r.detectable)}% or more` : 'no, too few visitors'}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">Nothing measured yet.</td></tr>'}</tbody></table></div>
  <div class="card scroll-x" style="margin-top:16px"><h2>Where every app stands</h2><p class="muted small" style="margin-top:-6px">${esc(d.baseline.from)} to ${esc(d.baseline.to)}. Proceeds after the store's share.</p><table><thead><tr><th>App</th><th class="num">Proceeds</th><th class="num">MRR</th><th class="num">Seen by</th><th class="num">Downloads</th><th class="num">Seen → downloaded</th><th class="num">Purchases</th><th class="num">Downloaded → paid</th></tr></thead><tbody>
    ${d.baseline.apps.map((x) => `<tr class="click" data-href="#/app/${encodeURIComponent(x.app)}"><td>${esc(x.app)}</td><td class="num">${money(x.proceeds)}</td><td class="num">${money(x.mrr)}</td><td class="num">${x.measured ? fmt(x.seen) : '—'}</td><td class="num">${fmt(x.downloads)}</td><td class="num">${p(x.storeRate)}</td><td class="num">${x.purchases == null ? 'paid app' : fmt(x.purchases)}</td><td class="num">${p(x.payRate)}</td></tr>`).join('')}</tbody></table></div>`;
  for (const b of $$('[data-seen]', view)) b.addEventListener('click', () => act(b, () => api(`/growth/${encodeURIComponent(b.dataset.seen)}/seen`, {}), 'Marked as seen'));
  for (const b of $$('[data-drop]', view)) b.addEventListener('click', () => act(b, () => api(`/growth/${encodeURIComponent(b.dataset.drop)}/drop`, {}), 'Dropped'));
}

// ---- security ----------------------------------------------------------------------------------
const SEC = { red: { k: 'fail', label: 'Fix soon', icon: '✕' }, yellow: { k: 'error', label: 'Something open', icon: '!' }, unknown: { k: 'none', label: 'Unknown', icon: '?' }, waiting: { k: 'waiting', label: 'Waiting for review', icon: '⏳' }, green: { k: 'pass', label: 'Clean', icon: '✓' } };
async function securityView() {
  const d = await api('/security');
  const shown = d.apps.filter((a) => !a.archived), archived = d.apps.filter((a) => a.archived);
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const saw = d.githubAt ? `GitHub's alerts were read ${ago(d.githubAt)}` : "GitHub's alerts haven't been read yet";
  const audit = d.audit?.last ? `The last full audit was ${day(d.audit.last)}${d.audit.next ? `, the next one is due ${day(d.audit.next)}` : ''}` : 'No audit file is set up yet';
  const c = d.counts;
  const check = (key, x) => {
    const n = d.checkNames[key], st = x.r === 'na' ? 'skip' : x.r === 'none' || x.stale ? 'notrun' : x.r === 'found' ? 'error' : x.r === 'waiting' ? 'waiting' : 'pass';
    const say = x.r === 'na' ? "doesn't apply" : x.r === 'none' ? 'no result' : x.stale ? 'too old to count' : x.r === 'found' ? 'found something' : x.r === 'waiting' ? 'fixed' : 'fine';
    return `<tr class="sec-${st}"><th scope="row">${esc(n.label)}</th><td>${st === 'pass' ? '✓' : st === 'error' ? '!' : st === 'skip' ? '–' : st === 'waiting' ? '⏳' : '?'} ${say}${x.note ? `<div class="muted small">${esc(x.note)}</div>` : ''}</td><td class="num small">${x.at ? esc(day(x.at)) : '—'}</td></tr>`;
  };
  const sev = (x) => `<span class="sev ${x === 'critical' || x === 'high' ? 'critical' : x === 'medium' ? 'warning' : 'info'}">${esc({ high: 'serious', low: 'small', info: 'small' }[x] || x)}</span>`;
  const pill = (k) => `<span class="stage ${esc(k)}">${esc(d.stageNames[k] || k)}</span>`;
  const how = (f) => [f.before && 'Fix before the next release.', f.say, f.note || (f.stage === 'open' ? `${d.states[f.state] || f.state}.` : '')].filter(Boolean).map(esc).join(' ');
  const finding = (f) => `<li>${f.stage === 'submitted' ? '' : sev(f.severity)} ${pill(f.stage)} ${esc(f.title)}<div class="muted small">${how(f)}</div></li>`;
  const STAGE_SAY = { open: 'not in the app yet', applied: 'applied', tested: 'tested', submitted: 'waiting for review', released: 'released' };
  const stages = (x) => Object.keys(STAGE_SAY).filter((k) => x[k]).map((k) => `<span class="stage ${k}"><b>${x[k]}</b> ${STAGE_SAY[k]}</span>`).join(' ');
  // What is left to do, over all apps. The small ones are folded in, so the serious ones can be taken in at a glance.
  const rowsOf = (l) => `<div class="scroll-x"><table class="sec-left"><thead><tr><th>App</th><th>Finding</th><th data-nosort>How serious</th><th>Waits for</th></tr></thead><tbody>${l.map((f) => `<tr><td${f.apps.length > 3 ? ` title="${esc(f.apps.join(', '))}"` : ''}>${esc(f.apps.length > 3 ? `${f.apps.length} apps` : f.apps.join(', '))}</td><td>${esc(f.text)}</td><td>${sev(f.severity)}</td><td class="muted">${esc(f.waits)}</td></tr>`).join('')}</tbody></table></div>`;
  const leftList = (title, about, l) => {
    const big = l.filter((f) => !['low', 'info'].includes(f.severity)), small = l.filter((f) => !big.includes(f));
    const part = (x, name, open) => (x.length ? `<details class="sec-d"${open ? ' open' : ''}><summary>${x.length} ${name}</summary>${rowsOf(x)}</details>` : '');
    return `<section class="card sec-leftcard"><h2>${title} <span class="sec-n">${l.length}</span></h2><p class="muted small">${about}</p>${part(big, 'serious or medium')}${part(small, 'small')}${l.length ? '' : '<p>Nothing.</p>'}</section>`;
  };
  const card = (a) => {
    const s = SEC[a.status], big = a.open.filter((f) => !['low', 'info'].includes(f.severity)), small = a.open.length - big.length;
    const weak = Object.entries(a.checks).filter(([, x]) => x.r === 'none' || x.stale).map(([k]) => d.checkNames[k].label.toLowerCase());
    const line = a.worst ? `${esc(a.worst.text)}<div class="small">${pill(a.worst.stage)} <span class="muted">${how(a.worst)}</span></div>`
      : a.status === 'green' ? '<span class="muted">Nothing that matters is open.</span>' : a.status === 'unknown' ? `<span class="muted">Nothing bad is known, but no current result for: ${esc(weak.join(', '))}.</span>` : a.status === 'waiting' ? '<span class="muted">Everything that mattered is fixed and with the store.</span>' : '<span class="muted">A check found something small.</span>';
    return `<article class="qa-card ${s.k}"><header><span class="appicon-wrap">${icon(a.icon)}</span><div><h3>${a.link ? `<a href="#/app/${encodeURIComponent(a.link)}">${esc(a.name)}</a>` : esc(a.name)}</h3></div><span class="qa-badge ${s.k}"><i aria-hidden="true">${s.icon}</i>${s.label}</span></header>
      <div>${line}</div>${stages(a.stages) ? `<div class="sec-stages">${stages(a.stages)}</div>` : ''}
      <details><summary>Checks and dates${a.open.length ? ` · ${[big.length && `${big.length} open`, small && `${small} small`].filter(Boolean).join(', ')}` : ''}</summary><table class="sec-t"><tbody>${Object.keys(d.checkNames).map((k) => check(k, a.checks[k])).join('')}</tbody></table>
        ${a.open.length ? `<h4>Open</h4><ul class="sec-l">${[...big, ...a.open.filter((f) => !big.includes(f))].map(finding).join('')}</ul>` : ''}${a.waiting.length ? `<h4>Fixed, waiting for review</h4><ul class="sec-l">${a.waiting.map(finding).join('')}</ul>` : ''}${a.fixed.length ? `<h4>Released</h4><ul class="sec-l">${a.fixed.map((f) => `<li>${esc(f.title)}<div class="muted small">${f.at ? `${esc(day(f.at))}. ` : ''}${esc(f.proof)}</div></li>`).join('')}</ul>` : ''}</details></article>`;
  };
  const group = (title, list) => (list.length ? `<h2 class="sec-h">${title}</h2><div class="qa-grid sec-grid">${list.map(card).join('')}</div>` : '');
  view.innerHTML = `<h1>Security</h1><p class="sub">${esc(saw)}. ${esc(audit)}. A check that is missing or too old shows as unknown, never as fine.</p>
  ${d.missing && !(d.githubAt && Date.now() - Date.parse(d.githubAt) < 2 * 864e5) ? `<div class="card" style="margin-bottom:16px">Hopps can't read GitHub's alerts here: it needs ${esc(d.missing)}.</div>` : d.run?.status === 'error' || d.problem ? `<div class="card" style="margin-bottom:16px"><b>The last reading had a problem.</b> <span class="muted">${esc(d.run?.status === 'error' ? d.run.last_error : d.problem)}</span></div>` : ''}
  ${statStrip([{ label: 'fix soon', value: c.red, tone: 'fail' }, { label: 'something open', value: c.yellow, tone: 'warn' }, { label: 'unknown', value: c.unknown }, { label: 'waiting for review', value: c.waiting }, { label: 'clean', value: c.green, tone: 'pass' }])}
  <div class="row"><button class="btn sm" data-collect="security" ${d.missing ? 'disabled' : ''}>🔄 Read GitHub now</button>${d.configured || d.audit ? '' : '<span class="muted small">Add an audit file with <span class="mono">hopps security audit owner/repo path</span></span>'}</div>
  ${d.left && d.audit ? `<div class="sec-two">${leftList('Not fixed yet', "No fix in the app's code or final build. A fix that is only written counts here.", d.left.unfixed)}${leftList('Fixed, not through QA yet', "The fix is in the code. That build's full tests haven't passed.", d.left.untested)}</div>` : ''}
  ${group('Apps', shown.filter((a) => a.group === 'app'))}${group('Behind the apps', shown.filter((a) => a.group !== 'app'))}
  <div class="card" style="margin-top:20px"><h2>What the colors mean</h2><ul class="sec-l"><li><b>Fix soon:</b> someone else could read or change people's data, or people could lose it, in a version that is out.</li><li><b>Something open:</b> smaller problems, or a privacy text that doesn't match the app.</li><li><b>Unknown:</b> nothing bad is known, but a check never ran or is too old. Libraries count for ${d.checkNames.libs.days} days, the code scan for ${d.checkNames.code.days}, the rest for ${d.checkNames.audit.days}.</li><li><b>Waiting for review:</b> every fix that mattered is in a version that is with the store. It raises no alarm, turns clean by itself once that version is out, and opens again if the store turns it down or the version is pulled.</li><li><b>Clean:</b> every check ran in time and nothing that matters is open.</li></ul><h2>What the stages mean</h2><ul class="sec-l"><li>${pill('open')} No fix in the app's code. One that is only written counts here too.</li><li>${pill('applied')} In the app's code or its final build. The tests haven't passed.</li><li>${pill('tested')} That build's full tests passed.</li><li>${pill('submitted')} That version is with the store.</li><li>${pill('released')} That version is out.</li></ul></div>
  ${archived.length ? `<details class="qa-archived"><summary>Archived · ${archived.length}, not counted</summary><div class="qa-grid sec-grid">${archived.map(card).join('')}</div></details>` : ''}`;
}

async function healthView() {
  const h = await api('/health');
  view.innerHTML = `<h1>Health</h1><p class="sub">Every data source, when it last ran and what it needs. Configure with <span class="mono">hopps setup</span> in Terminal — secrets go to your Keychain, never the dashboard.</p>
  ${statStrip([
    { label: 'sources healthy', value: h.collectors.filter((c) => !c.missing && c.status === 'ok').length, tone: 'pass' },
    { label: 'with errors', value: h.collectors.filter((c) => !c.missing && c.status === 'error').length, tone: h.collectors.some((c) => !c.missing && c.status === 'error') ? 'fail' : '' },
    { label: 'need setup', value: h.collectors.filter((c) => c.missing).length, tone: 'warn' },
    { label: 'version', value: esc(String(h.version || '').split('+')[0]) },
  ])}
  <div class="src-grid">${h.collectors.map((c) => {
    const st = c.missing ? 'none' : c.status || 'none';
    return `<div class="src ${esc(st)}"><div class="row"><span class="dot ${esc(st)}"></span><b>${esc(c.label)}</b><span class="spacer"></span><span class="muted small">every ${c.everyMinutes >= 60 ? `${c.everyMinutes / 60}h` : `${c.everyMinutes}m`}</span></div>
      <div class="small src-detail">${esc(c.missing || c.last_error || c.detail || '')}</div>
      <div class="row"><span class="muted small">${c.missing ? 'needs setup' : c.last_ok ? `last good ${ago(c.last_ok)}` : 'not run yet'}</span><span class="spacer"></span><button class="btn sm" data-collect="${esc(c.name)}" ${c.missing ? 'disabled' : ''}>Run now</button></div></div>`;
  }).join('')}</div>
  ${h.mesh ? `<div class="card" style="margin-top:16px"><h2>Mesh</h2>
    <p>This node: <b>${esc(h.mesh.self.node)}</b> · priority ${esc(h.mesh.self.priority)} · ${h.mesh.self.leader ? '<span class="pill live">leader — collecting</span>' : '<span class="pill">standby</span>'} · ${h.mesh.self.capabilities.worker ? 'runs Claude jobs + builds' : 'forwards jobs to a worker'}</p>
    <table><thead><tr><th></th><th>Peer</th><th>Role</th><th class="hide-sm">Last seen</th></tr></thead><tbody>${h.mesh.peers.map((p) => `<tr><td><span class="dot ${p.ok ? 'ok' : 'error'}"></span></td><td><b>${esc(p.name)}</b><div class="muted small">${esc(p.url)}</div></td><td>${p.ok ? `priority ${esc(p.priority)}${p.leader ? ' · leader' : ''}${p.capabilities?.worker ? ' · worker' : ''}` : `<span class="muted">${esc(p.error || 'unreachable')}</span>`}</td><td class="hide-sm">${ago(p.lastSeen)}</td></tr>`).join('')}</tbody></table>
    <p class="muted small">The leader collects; every node keeps a full copy of the data (synced every minute). Jobs run on a worker.</p></div>` : ''}
  <div class="card" style="margin-top:16px"><h2>Fix policy</h2><p>Building and testing in fix jobs: <b>${h.execution === 'host' ? 'on this Mac, not sandboxed' : h.execution === 'none' ? 'off (edit only)' : 'misconfigured: jobs will fail'}</b></p><p>Auto-ship low-risk fixes: <b>${h.autoShip ? 'on' : 'off'}</b>. Low risk = only translations, store text, README or changelog, small, no links or email addresses added, tests not failing, and Claude rated it low. Auto-ship only ever applies to a request you typed yourself. Fixes only ever start from your tap; triage (no tools) runs on its own.</p><p class="muted small">Hopps ${esc(h.version)}</p></div>`;
}

// ---- settings › notifications (Web Push; lib/notify.mjs) ----------------------------------
// iOS only offers Web Push to a home-screen web app (Safari › Share › Add to Home Screen), and
// only asks for permission from a tap — so "Enable" calls requestPermission first thing.
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
async function endpointId(endpoint) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}
function deviceName() {
  const ua = navigator.userAgent;
  const dev = /iPad/.test(ua) || (isIOS() && !/iPhone/.test(ua)) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : 'Browser';
  const br = isStandalone() ? 'Home Screen app' : /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return `${dev}${br ? ` · ${br}` : ''}`;
}
// Compare the key a subscription was made with to the server's, byte for byte.
function sameKey(sub, key) {
  const k = sub?.options?.applicationServerKey;
  if (!k) return true; // not reported: assume it matches (never churn the subscription on a guess)
  const a = new Uint8Array(k), b = b64uToBytes(key);
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
const b64uToBytes = (s) => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };

// A subscription made with another key never gets an alert. Any page notices that and registers the device again, without a
// tap: permission is already given. At most once per page load, and never twice for the same old registration.
const keep = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } }, drop: (k) => { try { localStorage.removeItem(k); } catch { /* private window */ } } };
let healing = null;
const healPush = (p) => (healing ||= (async () => {
  if (!pushSupported() || Notification.permission !== 'granted') return false;
  const reg = await navigator.serviceWorker.getRegistration('/').catch(() => null);
  if (!reg) return false;
  p ||= await api('/push');
  if (!p.publicKey) { healing = null; return false; }
  const old = await reg.pushManager.getSubscription().catch(() => null), id = old && (await endpointId(old.endpoint));
  // "again": the last try took the old registration away but couldn't make the new one.
  const refused = id && p.devices.some((d) => d.id === id && /^made with an earlier key|VapidPkHashMismatch/.test(d.last_error || '')) && keep.get('push-renewed') !== id;
  if (old ? sameKey(old, p.publicKey) && !refused : !keep.get('push-again')) return false;
  keep.set('push-again', '1'); if (id) keep.set('push-renewed', id);
  if (old) await old.unsubscribe();
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(p.publicKey) });
  await api('/push/subscribe', { subscription: sub.toJSON(), name: deviceName() });
  keep.drop('push-again');
  if (id && id !== (await endpointId(sub.endpoint))) await api('/push/remove', { id }).catch(() => {});
  return true;
})().catch(() => false));

async function settingsView() {
  let p = await api('/push');
  if (await healPush(p)) p = await api('/push');
  settingsView.key = p.publicKey;
  let mine = null;
  if (pushSupported()) {
    const reg = await navigator.serviceWorker.getRegistration('/').catch(() => null);
    const sub = await reg?.pushManager.getSubscription().catch(() => null);
    if (sub) {
      mine = await endpointId(sub.endpoint);
      // This device IS subscribed: if the server lost (or was told to drop) its row, re-sync it
      // silently, so the page never "forgets" a working registration.
      if (!p.devices.some((d) => d.id === mine) && Notification.permission === 'granted') {
        try { await api('/push/subscribe', { subscription: sub.toJSON(), name: deviceName() }); p.devices = (await api('/push')).devices; } catch { /* shown as not registered */ }
      }
    }
  }
  const here = mine && p.devices.find((d) => d.id === mine);
  let status;
  if (!pushSupported()) status = isIOS() && !isStandalone()
    ? '<p><b>Add Hopps to your Home Screen first.</b> On iPhone and iPad, notifications work only in the Home Screen app: tap <b>Share</b> › <b>Add to Home Screen</b>, open Hopps from the Home Screen, then come back here.</p>'
    : '<p class="muted">This browser doesn\'t support Web Push.</p>';
  else if (Notification.permission === 'denied') status = '<p><b>Notifications are blocked for Hopps on this device.</b> Allow them in Settings › Notifications › Hopps (iPhone) or in the browser\'s site settings, then reload.</p>';
  else if (here) status = `<p>✓ <b>Notifications on for this device</b> (${esc(here.name)}).</p><div class="row"><button class="btn" data-push="test" data-id="${esc(here.id)}">Send test notification</button><button class="btn" data-push="test-later" data-id="${esc(here.id)}">Send in 10 s (lock the phone)</button><button class="btn" data-push="test-empty" data-id="${esc(here.id)}">Send without content</button><button class="btn" data-push="enable">Re-register this device</button></div>`;
  else status = `<p>Get App Review, crash, QA and build alerts on this device.</p><div class="row"><button class="btn primary" data-push="enable" ${p.publicKey ? '' : 'disabled'}>🔔 Enable notifications on this device</button></div>${p.publicKey ? '' : '<p class="muted small">Push isn\'t ready on this node yet (its key is still loading, or comes from the Mac) — reload in a minute.</p>'}`;
  view.innerHTML = `<h1>Settings</h1><p class="sub">Notifications go to the Mac, to every device enabled here, and to the ntfy iPhone app. Only the mesh leader sends, so each alert arrives once.</p>
  <div class="card" data-quiet><h2>Notifications on this device</h2>${status}</div>
  ${ntfyCard(p.ntfy)}
  <div class="card" style="margin-top:16px" data-quiet><h2>What to send</h2><p class="muted small">Applies to the Mac notifications and every device.</p>
    ${Object.entries(p.types).map(([k, label]) => `<label class="row" style="padding:6px 0;gap:10px"><input type="checkbox" data-push-pref="${esc(k)}" ${p.prefs[k] ? 'checked' : ''}> ${esc(label)}</label>`).join('')}</div>
  <div class="card" style="margin-top:16px"><h2>Devices</h2>${p.devices.length ? `<table><thead><tr><th>Device</th><th class="hide-sm">Added</th><th>Last delivery</th><th></th></tr></thead><tbody>${p.devices.map((d) => `<tr><td><b>${esc(d.name)}</b>${d.id === mine ? ' <span class="pill live">this device</span>' : ''}<div class="muted small">${esc(d.service)}</div></td><td class="hide-sm">${ago(d.created)}</td><td>${d.last_error ? `<span class="pill bad" title="${esc(d.last_error)}">failed</span>` : d.last_ok ? ago(d.last_ok) : '<span class="muted">—</span>'}</td><td class="row" style="justify-content:flex-end"><button class="btn sm" data-push="test" data-id="${esc(d.id)}">Test</button><button class="btn sm danger" data-push="remove" data-id="${esc(d.id)}" aria-label="Remove ${esc(d.name)}">Remove</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted">No devices yet.</p>'}</div>
  ${p.recent.length ? `<div class="card" style="margin-top:16px"><h2>Recent alerts</h2><table><thead><tr><th>Alert</th><th class="hide-sm">Type</th><th>When</th></tr></thead><tbody>${p.recent.map((n) => `<tr><td><b>${esc(n.title)}</b><div class="muted small">${esc(n.body)}</div></td><td class="hide-sm">${esc(n.type)}${n.pushed_at === 'muted' ? ' · muted' : ''}</td><td>${ago(n.created)}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
}

// ntfy: the native-app channel (works under Lockdown Mode, where Web Push never shows).
function ntfyCard(n) {
  if (!n) return '';
  const steps = `<ol class="small" style="margin:8px 0 0 18px;line-height:1.6">
      <li>Install <b>ntfy</b> from the App Store.</li>
      <li>In ntfy › <b>Settings</b>: set <b>Default server</b> to <span class="mono">${esc(n.url || '(not set)')}</span>, then under <b>Users</b> add that server with the phone login below (read-only).</li>
      <li>Tap <b>+</b> and subscribe to topic <span class="mono">${esc(n.topic || 'hopps')}</span> (on the default server above).</li>
      <li>Keep <b>Tailscale</b> on: the phone fetches each message from your ntfy server over the tailnet.</li></ol>`;
  return `<div class="card" style="margin-top:16px" data-quiet><h2>iPhone app (ntfy)</h2>
    ${n.configured ? `<p>Server <span class="mono">${esc(n.url)}</span> · topic <span class="mono">${esc(n.topic)}</span> <span class="muted small">(tailnet only)</span></p>
    <div class="row"><button class="btn" data-ntfy="test">Send test via ntfy</button><button class="btn" data-ntfy="login">Show phone login</button></div>
    <div data-ntfy-login></div>${steps}
    <p class="muted small">Instant delivery (with ntfy.sh as the server's upstream-base-url): your ntfy server asks ntfy.sh to wake the app through Apple's push service with only a message ID; the alert's text stays on your server and the phone fetches it over Tailscale.</p>`
    : '<p class="muted">Not set up on this node: set <span class="mono">ntfy.url</span> in config.json (or HOPPS_NTFY_URL) and the <span class="mono">ntfy-token</span> secret.</p>'}</div>`;
}
async function showNtfyLogin(btn) {
  const box = $('[data-ntfy-login]');
  if (box.innerHTML) { box.innerHTML = ''; btn.textContent = 'Show phone login'; return; }
  btn.disabled = true;
  try {
    const l = await api('/push/ntfy/login', {});
    const field = (label, v) => (v ? `<div class="row" style="gap:8px;padding:4px 0"><span class="muted small" style="min-width:76px">${esc(label)}</span><span class="mono" style="user-select:all;word-break:break-all">${esc(v)}</span><button class="btn sm" data-copy-text="${esc(v)}">Copy</button></div>` : '');
    box.innerHTML = `<div class="card" style="margin:10px 0;padding:10px 12px">
      ${field('Server', l.url)}${field('Username', l.user)}${field('Password', l.password)}${field('Token', l.token)}
      ${l.subscribe ? `<p class="small" style="margin:6px 0 0">On the iPhone, after the login is saved: <a href="${esc(l.subscribe)}">${esc(l.subscribe)}</a> subscribes in one tap.</p>` : ''}
      <p class="muted small" style="margin:6px 0 0">Read-only on topic ${esc(l.topic)}. The ntfy app asks for a username and password; the token is for other clients (curl, ntfy CLI).</p></div>`;
    btn.textContent = 'Hide phone login';
  } catch (e) { toast(`⚠ ${e.message}`); } finally { btn.disabled = false; }
}
document.addEventListener('click', (ev) => {
  const c = ev.target.closest('[data-copy-text]');
  if (c) { navigator.clipboard?.writeText(c.dataset.copyText).then(() => toast('Copied'), () => toast('⚠ Copy failed — select the text instead')); return; }
  const b = ev.target.closest('[data-ntfy]');
  if (!b) return;
  if (b.dataset.ntfy === 'test') return act(b, () => api('/push/ntfy/test', {}), (r) => `Sent via ntfy (${r.status}) — it should show on the iPhone within seconds`);
  if (b.dataset.ntfy === 'login') return showNtfyLogin(b);
});

async function enablePush(btn) {
  btn.disabled = true;
  try {
    // First thing in the tap (iOS needs the user gesture for the permission prompt).
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('notifications were not allowed');
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    const old = await reg.pushManager.getSubscription();
    const key = settingsView.key || (await api('/push')).publicKey;
    if (old && !sameKey(old, key)) await old.unsubscribe(); // keep the same endpoint whenever possible
    const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(key) }));
    const r = await api('/push/subscribe', { subscription: sub.toJSON(), name: deviceName() });
    await api('/push/test', { id: r.id }).catch(() => {});
    toast('Notifications on — a test is on its way');
    await render();
  } catch (e) { toast(`⚠ ${e.message}`); btn.disabled = false; }
}
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-push]');
  if (!b) return;
  const { push, id } = b.dataset;
  if (push === 'enable') return enablePush(b);
  if (push === 'test') return act(b, () => api('/push/test', { id }), (r) => (r.results?.every((x) => x.ok) ? `Sent — the push service accepted it (${r.results.map((x) => x.status).join(', ')}). If nothing shows, check iOS Settings › Notifications › Hopps.` : `⚠ Not delivered: ${r.results?.map((x) => `${x.name}: ${x.status || ''} ${x.error || ''}`.trim()).join('; ')}`));
  if (push === 'test-later') return act(b, () => api('/push/test', { id, delay: 10 }), 'Sending in 10 seconds — lock the phone or leave Hopps now');
  if (push === 'test-empty') return act(b, () => api('/push/test', { id, empty: true }), (r) => (r.results?.every((x) => x.ok) ? `Sent with no content (${r.results.map((x) => x.status).join(', ')}) — a plain "Hopps" alert should appear` : `⚠ Not delivered: ${r.results?.map((x) => `${x.status || ''} ${x.error || ''}`.trim()).join('; ')}`));
  if (push === 'remove' && confirm('Stop notifications on this device?')) {
    return act(b, async () => {
      // Removing THIS device also drops the browser's subscription (otherwise the page would re-sync it).
      const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration('/').catch(() => null) : null;
      const sub = await reg?.pushManager.getSubscription().catch(() => null);
      if (sub && (await endpointId(sub.endpoint)) === id) { await sub.unsubscribe().catch(() => {}); keep.drop('push-again'); }
      return api('/push/remove', { id });
    }, 'Removed');
  }
});
document.addEventListener('change', (ev) => {
  const k = ev.target.dataset?.pushPref;
  if (k) api('/push/prefs', { prefs: { [k]: ev.target.checked } }).then(() => toast(ev.target.checked ? 'On' : 'Off')).catch((e) => toast(`⚠ ${e.message}`));
});
// The service worker (notifications only). A tap on an alert while Hopps is open lands here.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(() => healPush()).catch(() => {});
  navigator.serviceWorker.addEventListener('message', (ev) => { if (ev.data?.type === 'open' && typeof ev.data.url === 'string' && ev.data.url.startsWith('/#')) location.hash = ev.data.url.slice(1); });
}

function badges(k) {
  if (k) k = { ...k, moreBadge: (k.unanswered || 0) + (k.newCrashes || 0) + (k.adhocPending || 0) + (k.securityRed || 0) }; // Reviews + Crashes live under More on a phone
  for (const el of $$('[data-badge]')) { const v = k?.[el.dataset.badge]; el.textContent = v ? String(v) : ''; }
}

// ---- globe ------------------------------------------------------------------------------
// Shared by the Globe page and the overview card: names, legend, tooltip and ranking for one layer.
async function geoBits(g, fixedLayer, custom) {
  const names = await countryNames();
  const dn = (() => { try { return new Intl.DisplayNames([navigator.language, 'en'], { type: 'region' }); } catch { return null; } })();
  const nameOf = (c) => { try { const n = dn?.of(c); if (n && n !== c) return n; } catch { /* unknown code */ } return names[c] || c; };
  const layer = custom || g.layers.find((l) => l.key === (fixedLayer || state.tabs.geo)) || g.layers[0];
  const total = Object.values(layer.values).reduce((a, b) => a + b, 0);
  const val = layer.fmt || ((v) => (layer.money ? money(v) : fmt(v)));
  const ranked = Object.entries(layer.values).sort((a, b) => b[1] - a[1]).map(([c, v]) => ({ c, v }));
  const bins = binsFor(layer.values);
  const short = layer.fmt || ((v) => (layer.money ? `$${fmt(Math.round(v))}` : fmt(Math.round(v))));
  const legend = layer.legendHtml ?? (bins.length ? bins.map((b, i) => {
    const lo = i ? bins[i - 1] : Math.min(...Object.values(layer.values));
    const hi = b === Infinity ? Math.max(...Object.values(layer.values)) : b;
    return `<span><i style="background:var(--g${i + 1})"></i>${short(lo)}${b === Infinity || i === bins.length - 1 ? '+' : `–${short(hi)}`}</span>`;
  }).join('') : '');
  const detail = (c) => {
    if (layer.tip) return layer.tip(c, nameOf);
    const v = layer.values[c];
    const lines = [`<span class="muted">${esc(nameOf(c))}</span><b>${v ? `${val(v)} ${esc(layer.label.toLowerCase())}` : `No ${esc(layer.label.toLowerCase())}`}</b>`];
    if (v && total && !layer.noShare) lines.push(`<span class="muted">${Math.round((100 * v) / total) || '<1'}% of total</span>`);
    if (layer.split?.[c] && Object.keys(layer.split[c]).length > 1) lines.push(...Object.entries(layer.split[c]).map(([s, n]) => `<span>${esc(s)}: ${fmt(n)}</span>`));
    if (layer.avg?.[c]) lines.push(`<span>${stars(layer.avg[c])} ${layer.avg[c].toFixed(2)}</span>`);
    return lines.join('');
  };
  const globeHtml = (label) => `<div class="globe" id="globe"><canvas role="img" aria-label="${esc(layer.label)} by country on a world globe; ${esc(label)}"></canvas><div class="tip"></div>
        <div class="globe-ctl"><button class="btn sm" data-globe="in" aria-label="Zoom in">＋</button><button class="btn sm" data-globe="out" aria-label="Zoom out">－</button><button class="btn sm" data-globe="spin" aria-label="Toggle spinning">⟳</button></div>
      </div>
      <div class="row small" style="margin-top:8px;flex-wrap:wrap;gap:10px"><div class="legend" style="margin:0">${legend || '<span class="muted">No country data in this range</span>'}<span><i style="background:var(--globe-land)"></i>none</span></div><span class="spacer"></span><span class="muted">${esc(layer.note)}</span></div>`;
  const tabs = (keys) => `<div class="tabs" style="margin:0">${g.layers.filter((l) => !keys || keys.includes(l.key)).map((l) => `<button class="${l.key === layer.key ? 'on' : ''}" data-tab="${l.key}" data-tab-group="geo">${esc(l.label)}</button>`).join('')}</div>`;
  // A real table, so the shared sorter applies (country A→Z, value high→low, and back).
  const rows = () => layer.table ? layer.table(nameOf) : `<table class="geo-list"><thead><tr><th>Country</th><th class="hide-sm" data-nosort><span class="sr-only">Share</span></th><th class="num">${esc(layer.label)}</th></tr></thead><tbody>${ranked.map(({ c, v }) => `<tr data-geo-country="${esc(c)}"><td><a href="#" data-geo-country="${esc(c)}">${esc(nameOf(c))}</a></td><td class="bar hide-sm"><span class="track"><span class="fill" style="width:${(100 * v / ranked[0].v).toFixed(1)}%"></span></span></td><td class="num" data-sort="${v}">${val(v)}</td></tr>`).join('')}</tbody></table>`;
  const mount = async (max = innerWidth >= 1800 ? 760 : 560) => {
    globeView.ctl = await mountGlobe($('#globe'), layer, { onHover: (c) => (c.iso ? detail(c.iso) : esc(c.name)), onPick: (iso) => { globeView.picked = iso; for (const r of $$('.geo-list tbody tr')) r.classList.toggle('on', r.dataset.geoCountry === iso); }, selected: globeView.picked, max });
  };
  return { layer, total, val, ranked, nameOf, globeHtml, tabs, rows, mount };
}

// ---- globe views: one metric, the leading app, a ratio, or two metrics compared ------------
const APP_COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)', 'var(--c7)'];
const css = (v) => (v.startsWith('var(') ? getComputedStyle(document.documentElement).getPropertyValue(v.slice(4, -1)).trim() : v);
const layerOf = (g, key) => g.layers.find((l) => l.key === key);
const RATIOS = [
  { key: 'dlPerVisit', label: 'Downloads per site visit', num: 'installs', den: 'visits', min: 20, fmt: (v) => v.toFixed(2), note: 'installs ÷ Cloudflare site visits, countries with 20+ visits' },
  { key: 'revPerDl', label: 'Revenue per download', num: 'proceeds', den: 'installs', min: 5, fmt: (v) => money(v), note: 'App Store proceeds ÷ installs, countries with 5+ installs' },
  { key: 'conversion', label: 'Store conversion', num: 'installs', den: 'storeViews', min: 20, fmt: (v) => `${(v * 100).toFixed(1)}%`, note: 'installs ÷ App Store page views, countries with 20+ views' },
];

// Which app leads in each country (installs or site visits). Colour = the app; the top seven apps
// overall get their own colour and the rest share "Other".
function topAppLayer(g, metric) {
  const by = g.byApp?.[metric] || {};
  const totals = Object.entries(by).map(([app, cs]) => [app, Object.values(cs).reduce((a, b) => a + b, 0)]).sort((a, b) => b[1] - a[1]);
  const color = Object.fromEntries(totals.slice(0, APP_COLORS.length).map(([app], i) => [app, APP_COLORS[i]]));
  const perCountry = {};
  for (const [app, cs] of Object.entries(by)) for (const [c, v] of Object.entries(cs)) (perCountry[c] ||= []).push({ app, v });
  for (const list of Object.values(perCountry)) list.sort((a, b) => b.v - a.v);
  const values = Object.fromEntries(Object.entries(perCountry).map(([c, l]) => [c, l.reduce((a, b) => a + b.v, 0)]));
  const fillOf = (app) => css(color[app] || 'var(--axis)');
  const label = metric === 'installs' ? 'installs' : 'site visits';
  return {
    key: `top-${metric}`, label: `Top app by ${label}`, values, noShare: true,
    note: `Each country coloured by the app with the most ${label}`,
    colorOf: (c) => (perCountry[c] ? fillOf(perCountry[c][0].app) : null),
    legendHtml: `${totals.slice(0, APP_COLORS.length).map(([app]) => `<span><i style="background:${color[app]}"></i>${esc(app)}</span>`).join('')}${totals.length > APP_COLORS.length ? '<span><i style="background:var(--axis)"></i>Other</span>' : ''}`,
    tip: (c, nameOf) => {
      const l = perCountry[c];
      if (!l) return `<span class="muted">${esc(nameOf(c))}</span><b>No ${label}</b>`;
      const t = values[c];
      return `<span class="muted">${esc(nameOf(c))}</span>${l.slice(0, 3).map((x, i) => `<span>${i ? '' : '<b>'}${esc(x.app)} · ${fmt(x.v)} (${Math.round(100 * x.v / t)}%)${i ? '' : '</b>'}</span>`).join('')}`;
    },
    table: (nameOf) => `<table class="geo-list"><thead><tr><th>Country</th><th>Top app</th><th class="num">Share</th><th class="num">Total</th></tr></thead><tbody>${Object.entries(perCountry).sort((a, b) => values[b[0]] - values[a[0]]).map(([c, l]) => `<tr data-geo-country="${esc(c)}"><td><a href="#" data-geo-country="${esc(c)}">${esc(nameOf(c))}</a></td><td><i class="sw" style="background:${color[l[0].app] || 'var(--axis)'}"></i>${esc(l[0].app)}</td><td class="num" data-sort="${l[0].v / values[c]}">${Math.round(100 * l[0].v / values[c])}%</td><td class="num" data-sort="${values[c]}">${fmt(values[c])}</td></tr>`).join('')}</tbody></table>`,
  };
}

function ratioLayer(g, preset) {
  const num = layerOf(g, preset.num)?.values || {}, den = layerOf(g, preset.den)?.values || {};
  const values = {};
  for (const [c, d] of Object.entries(den)) if (d >= preset.min && num[c] > 0) values[c] = num[c] / d;
  return {
    key: preset.key, label: preset.label, values, fmt: preset.fmt, noShare: true, note: preset.note,
    tip: (c, nameOf) => `<span class="muted">${esc(nameOf(c))}</span><b>${values[c] != null ? `${preset.fmt(values[c])} ${esc(preset.label.toLowerCase())}` : (den[c] || 0) < preset.min ? 'Too little data' : 'None'}</b><span>${fmt(num[c] || 0)} ÷ ${fmt(den[c] || 0)}</span>`,
  };
}

// Two metrics on one map: a 3×3 bivariate scheme (low/mid/high of each by tercile), plus a
// log–log scatter of countries and a rank correlation, so "does site traffic track downloads?"
// has an answer.
const BIVAR = [['#e8e8e8', '#dfb0d6', '#be64ac'], ['#ace4e4', '#a5add3', '#8c62aa'], ['#5ac8c8', '#5698b9', '#3b4994']]; // [y][x]: pink = high x, teal = high y, indigo = both
function terciles(vals) { const v = vals.filter((x) => x > 0).sort((a, b) => a - b); return [v[Math.floor(v.length / 3)] ?? Infinity, v[Math.floor((2 * v.length) / 3)] ?? Infinity]; }
const tierOf = (v, [a, b]) => (!(v > 0) ? 0 : v < a ? 0 : v < b ? 1 : 2);
function spearman(pairs) {
  if (pairs.length < 4) return null;
  const rank = (arr) => { const idx = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]); const r = []; idx.forEach(([, i], k) => (r[i] = k)); return r; };
  const rx = rank(pairs.map((p) => p[0])), ry = rank(pairs.map((p) => p[1]));
  const n = pairs.length;
  return 1 - (6 * rx.reduce((t, x, i) => t + (x - ry[i]) ** 2, 0)) / (n * (n * n - 1));
}
function compareLayer(g, xKey, yKey) {
  const X = layerOf(g, xKey), Y = layerOf(g, yKey);
  const xv = X?.values || {}, yv = Y?.values || {};
  const cs = [...new Set([...Object.keys(xv), ...Object.keys(yv)])];
  const tx = terciles(Object.values(xv)), ty = terciles(Object.values(yv));
  const fx = (v) => (X?.money ? money(v) : fmt(v)), fy = (v) => (Y?.money ? money(v) : fmt(v));
  const pairs = cs.filter((c) => xv[c] > 0 && yv[c] > 0).map((c) => [xv[c], yv[c], c]);
  return {
    key: `cmp-${xKey}-${yKey}`, label: `${X?.label} vs ${Y?.label}`, values: Object.fromEntries(cs.map((c) => [c, (xv[c] || 0) + (yv[c] || 0)])), noShare: true,
    note: `Countries by tercile of each: grey = low in both, pink = high ${(X?.label || '').toLowerCase()}, teal = high ${(Y?.label || '').toLowerCase()}, indigo = high in both`,
    colorOf: (c) => (cs.includes(c) ? BIVAR[tierOf(yv[c], ty)][tierOf(xv[c], tx)] : null),
    legendHtml: `<span class="bivar" aria-hidden="true">${[2, 1, 0].map((yy) => [0, 1, 2].map((xx) => `<i style="background:${BIVAR[yy][xx]}"></i>`).join('')).join('')}</span><span class="small">→ ${esc(X?.label || '')} · ↑ ${esc(Y?.label || '')}</span>`,
    tip: (c, nameOf) => `<span class="muted">${esc(nameOf(c))}</span><span>${esc(X?.label || '')}: <b>${fx(xv[c] || 0)}</b></span><span>${esc(Y?.label || '')}: <b>${fy(yv[c] || 0)}</b></span>${xv[c] > 0 && yv[c] > 0 ? `<span class="muted">${(yv[c] / xv[c]).toFixed(2)} per ${esc((X?.label || '').toLowerCase().replace(/s$/, ''))}</span>` : ''}`,
    table: (nameOf) => `<table class="geo-list"><thead><tr><th>Country</th><th class="num">${esc(X?.label || '')}</th><th class="num">${esc(Y?.label || '')}</th><th class="num">Ratio</th></tr></thead><tbody>${cs.sort((a, b) => ((yv[b] || 0) + (xv[b] || 0)) - ((yv[a] || 0) + (xv[a] || 0))).map((c) => `<tr data-geo-country="${esc(c)}"><td><i class="sw" style="background:${BIVAR[tierOf(yv[c], ty)][tierOf(xv[c], tx)]}"></i><a href="#" data-geo-country="${esc(c)}">${esc(nameOf(c))}</a></td><td class="num" data-sort="${xv[c] || 0}">${fx(xv[c] || 0)}</td><td class="num" data-sort="${yv[c] || 0}">${fy(yv[c] || 0)}</td><td class="num" data-sort="${xv[c] > 0 ? (yv[c] || 0) / xv[c] : ''}">${xv[c] > 0 ? ((yv[c] || 0) / xv[c]).toFixed(2) : '—'}</td></tr>`).join('')}</tbody></table>`,
    scatter: { pairs, xLabel: X?.label, yLabel: Y?.label, rho: spearman(pairs) },
  };
}
function scatterSvg({ pairs, xLabel, yLabel }, nameOf) {
  if (pairs.length < 2) return '<div class="empty small">Not enough countries with both.</div>';
  const W = 640, H = 300, L = 50, R = 40, T = 14, B = 36;
  const lx = pairs.map((p) => Math.log10(p[0])), ly = pairs.map((p) => Math.log10(p[1]));
  const [x0, x1] = [Math.min(...lx), Math.max(...lx) + 1e-9], [y0, y1] = [Math.min(...ly), Math.max(...ly) + 1e-9];
  const x = (v) => L + ((Math.log10(v) - x0) / (x1 - x0 || 1)) * (W - L - R), y = (v) => H - B - ((Math.log10(v) - y0) / (y1 - y0 || 1)) * (H - T - B);
  const tk = (a, b) => { const out = []; for (let e = Math.floor(a); e <= Math.ceil(b); e++) out.push(10 ** e); return out.filter((v) => Math.log10(v) >= a - 1e-9 && Math.log10(v) <= b + 1e-9); };
  return `<svg class="scatter" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${esc(yLabel)} against ${esc(xLabel)} per country, log scales">
    ${tk(x0, x1).map((v) => `<line x1="${x(v)}" x2="${x(v)}" y1="${T}" y2="${H - B}" stroke="var(--grid)"/><text x="${x(v)}" y="${H - B + 14}" text-anchor="middle" font-size="10" fill="var(--muted)">${fmt(v)}</text>`).join('')}
    ${tk(y0, y1).map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--grid)"/><text x="${L - 6}" y="${y(v) + 3}" text-anchor="end" font-size="10" fill="var(--muted)">${fmt(v)}</text>`).join('')}
    <text x="${(L + W - R) / 2}" y="${H - 4}" text-anchor="middle" font-size="11" fill="var(--ink-2)">${esc(xLabel)} →</text>
    <text x="12" y="${(T + H - B) / 2}" text-anchor="middle" font-size="11" fill="var(--ink-2)" transform="rotate(-90 12 ${(T + H - B) / 2})">${esc(yLabel)} →</text>
    ${pairs.map(([a, b, c]) => `<circle cx="${x(a).toFixed(1)}" cy="${y(b).toFixed(1)}" r="5" fill="var(--s1)" fill-opacity=".75" stroke="var(--surface)" stroke-width="1.5" data-geo-country="${esc(c)}" style="cursor:pointer"><title>${esc(nameOf(c))}: ${fmt(a)} · ${fmt(b)}</title></circle>`).join('')}
    ${[...pairs].sort((p, q) => q[0] * q[1] - p[0] * p[1]).slice(0, 6).map(([a, b, c]) => `<text x="${x(a) + 7}" y="${y(b) + 3}" font-size="10" fill="var(--ink-2)">${esc(c)}</text>`).join('')}
  </svg>`;
}
const rhoWords = (r) => (r == null ? 'too few countries to tell' : Math.abs(r) < 0.2 ? 'no real relationship' : `${Math.abs(r) < 0.5 ? 'a weak' : Math.abs(r) < 0.75 ? 'a moderate' : 'a strong'} ${r > 0 ? 'positive' : 'negative'} relationship`);

async function globeView(q) {
  const g = await api(rq(`/geo${q.app ? `?app=${encodeURIComponent(q.app)}` : ''}`));
  const mode = ['metric', 'top', 'ratio', 'compare'].includes(state.tabs.gmode) ? state.tabs.gmode : 'metric';
  const has = (k) => Boolean(layerOf(g, k));
  const pick = (name, opts, cur) => `<select data-gsel="${name}" aria-label="${name}">${opts.map((o) => `<option value="${esc(o.key)}" ${o.key === cur ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
  let custom = null, controls = '', extra = '';
  if (mode === 'top' && g.byApp) {
    const m = state.gsel?.top || 'installs';
    custom = topAppLayer(g, m);
    controls = pick('top', [{ key: 'installs', label: 'by installs' }, { key: 'visits', label: 'by site visits' }], m);
  } else if (mode === 'ratio') {
    const avail = RATIOS.filter((r) => has(r.num) && has(r.den));
    const preset = avail.find((r) => r.key === state.gsel?.ratio) || avail[0];
    custom = ratioLayer(g, preset);
    controls = pick('ratio', avail, preset.key) + (has('storeViews') ? '' : '<span class="muted small">Store conversion appears once Apple\'s page-view reports arrive.</span>');
  } else if (mode === 'compare') {
    const opts = g.layers.filter((l) => l.key !== 'ratings');
    const xk = opts.some((o) => o.key === state.gsel?.x) ? state.gsel.x : 'visits';
    const yk = opts.some((o) => o.key === state.gsel?.y) && state.gsel.y !== xk ? state.gsel.y : xk === 'installs' ? 'visits' : 'installs';
    custom = compareLayer(g, xk, yk);
    controls = `${pick('x', opts, xk)}<span class="muted">vs</span>${pick('y', opts.filter((o) => o.key !== xk), yk)}`;
  }
  const { layer, total, val, ranked, globeHtml, tabs, rows, mount, nameOf } = await geoBits(g, null, custom);
  if (custom?.scatter) extra = `<div class="card" style="margin-top:16px"><div class="row"><h3 style="margin:0">Countries: ${esc(custom.scatter.yLabel)} against ${esc(custom.scatter.xLabel)}</h3><span class="spacer"></span><span class="muted small">log scales · ${custom.scatter.pairs.length} countries with both</span></div>
      <p class="small" style="margin:6px 0 8px">${custom.scatter.rho == null ? 'Too few countries with both to compare.' : `Rank correlation <b>${custom.scatter.rho.toFixed(2)}</b> — ${rhoWords(custom.scatter.rho)}: countries with more ${esc(custom.scatter.xLabel.toLowerCase())} ${custom.scatter.rho > 0.2 ? 'tend to have more' : custom.scatter.rho < -0.2 ? 'tend to have fewer' : "don't reliably have more"} ${esc(custom.scatter.yLabel.toLowerCase())}.`}</p>
      ${scatterSvg(custom.scatter, nameOf)}</div>`;
  const modes = [['metric', 'Metric'], ['top', 'Top app'], ['ratio', 'Ratio'], ['compare', 'Compare']].filter(([k]) => k !== 'top' || g.byApp);
  view.innerHTML = `<h1>Globe</h1><p class="sub">Where your installs, visitors, proceeds and ratings come from — one at a time, which app leads where, ratios like downloads per visit, or two metrics compared country by country.</p>
  ${rangeBar(g.range)}
  <div class="row" style="margin:-4px 0 10px;gap:10px;flex-wrap:wrap">
    <div class="tabs seg" style="margin:0">${modes.map(([k, l]) => `<button class="${k === mode ? 'on' : ''}" data-tab="${k}" data-tab-group="gmode">${l}</button>`).join('')}</div>
    <span class="spacer"></span>
    <select data-filter="app" aria-label="App"><option value="">All apps</option>${g.apps.map((a) => `<option ${a === q.app ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
  </div>
  <div class="row" style="margin:0 0 12px;gap:8px;flex-wrap:wrap">${mode === 'metric' ? tabs() : controls}</div>
  <div class="split globe-split" data-quiet>
    <div class="card globe-card">${globeHtml('the table lists the same numbers')}</div>
    <div class="card"><div class="row"><h3>${esc(layer.label)}</h3><span class="spacer"></span><span class="muted small">${layer.noShare ? '' : `${val(total)} · `}${ranked.length} ${ranked.length === 1 ? 'country' : 'countries'}</span></div>
      ${ranked.length ? `<div class="geo-scroll">${rows()}</div>` : '<div class="empty small">No data yet</div>'}
    </div>
  </div>${extra}`;
  await mount();
}
document.addEventListener('click', (ev) => {
  const g = ev.target.closest('[data-globe], [data-geo-country]');
  if (!g || !globeView.ctl) return;
  ev.preventDefault();
  if (g.dataset.globe === 'in') globeView.ctl.zoom(1.4);
  else if (g.dataset.globe === 'out') globeView.ctl.zoom(1 / 1.4);
  else if (g.dataset.globe === 'spin') toast(globeView.ctl.toggleSpin() ? 'Spinning' : 'Spin paused');
  else if (g.dataset.geoCountry) { globeView.picked = g.dataset.geoCountry; globeView.ctl.focus(g.dataset.geoCountry); for (const r of $$('.geo-list tbody tr')) r.classList.toggle('on', r.dataset.geoCountry === g.dataset.geoCountry); }
});

// ---- sortable tables ---------------------------------------------------------------------
// Any table with a <thead> sorts by clicking a header: numbers start high→low, text A→Z, a
// second click flips it. Cells may carry data-sort; otherwise the first line of their text is
// read as a number (1,234 · 12.3K · $4.20 · 37% · #12 · 4.5★), a duration (45m · 3.2h · 2.1d),
// an age (5m ago) or text (numeric-aware, so 7.0.9 < 7.0.13). Blanks ("—") always go last.
// The choice is remembered per view + table, so the 30-second auto-refresh keeps it.
const sorts = {};
const AGE = { s: 1 / 60, m: 1, h: 60, d: 1440 };
function sortValue(td) {
  if (!td) return null;
  const raw = td.dataset.sort ?? (td.innerText || '').split('\n')[0].trim().replace(/^[^\p{L}\p{N}$€£#.+-]+\s*/u, '');
  if (raw === '' || /^[—–-]$/.test(raw)) return null;
  if (td.dataset.sort != null && raw !== '' && !Number.isNaN(Number(raw))) return Number(raw);
  if (/^\d{4}-\d\d-\d\d/.test(raw)) return raw; // dates sort as text
  if (raw === 'just now') return 0;
  let m = /^(\d+(?:\.\d+)?)\s*([smhd]) ago$/.exec(raw);
  if (m) return Number(m[1]) * AGE[m[2]];
  m = /^(\d+(?:\.\d+)?)([mhd])$/.exec(raw);
  if (m) return Number(m[1]) * { m: 1 / 60, h: 1, d: 24 }[m[2]];
  m = /^[-+]?[#$€£]?\s*([\d,]*\.?\d+)\s*([KMB])?(?:%|★)?(?=\s|$|\/)/i.exec(raw);
  if (m && !/^\d+\.\d+\.\d+/.test(raw)) return Number(m[1].replace(/,/g, '')) * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1) * (raw.startsWith('-') ? -1 : 1);
  return raw;
}
function applySort(table, col, dir) {
  const body = table.tBodies[0];
  if (!body) return;
  const rows = [...body.rows].map((tr, i) => ({ tr, i, v: sortValue(tr.cells[col]) }));
  rows.sort((a, b) => {
    if (a.v == null || b.v == null) return a.v == null && b.v == null ? a.i - b.i : a.v == null ? 1 : -1;
    const c = typeof a.v === 'number' && typeof b.v === 'number' ? a.v - b.v : String(a.v).localeCompare(String(b.v), undefined, { numeric: true, sensitivity: 'base' });
    return (dir === 'asc' ? c : -c) || a.i - b.i;
  });
  for (const r of rows) body.appendChild(r.tr);
  $$('thead th', table).forEach((th, i) => { if (th.classList.contains('sortable')) th.setAttribute('aria-sort', i === col ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'); });
}
function enhanceTables() {
  const path = location.hash.split('?')[0] || '#/';
  $$('table', view).forEach((t, ti) => {
    const ths = $$('thead th', t);
    if (!ths.length) return;
    t.dataset.sortId = `${path}|${ti}`;
    ths.forEach((th) => {
      if (!th.textContent.trim() || th.hasAttribute('data-nosort')) return;
      th.classList.add('sortable'); th.tabIndex = 0; th.setAttribute('aria-sort', 'none');
      th.title = 'Sort';
    });
    const s = sorts[t.dataset.sortId];
    if (s) applySort(t, s.col, s.dir);
  });
}
function onSortHeader(th) {
  const t = th.closest('table'), col = [...th.parentNode.children].indexOf(th);
  const prev = sorts[t.dataset.sortId];
  let dir;
  if (prev?.col === col) dir = prev.dir === 'asc' ? 'desc' : 'asc';
  else {
    const vals = [...(t.tBodies[0]?.rows || [])].map((r) => sortValue(r.cells[col])).filter((v) => v != null);
    dir = vals.length && vals.filter((v) => typeof v === 'number').length >= vals.length / 2 ? 'desc' : 'asc';
    if (vals.length && vals.every((v) => /^\d{4}-\d\d-\d\d/.test(v))) dir = 'desc'; // dates: newest first
    if (th.dataset.dir) dir = th.dataset.dir; // e.g. ranks: #1 first
  }
  sorts[t.dataset.sortId] = { col, dir };
  applySort(t, col, dir);
}
document.addEventListener('click', (ev) => { const th = ev.target.closest('th.sortable'); if (th) onSortHeader(th); });
document.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target.id?.startsWith('revise-')) { ev.preventDefault(); ev.target.closest('.revise')?.querySelector('[data-redraft]:not([data-instruction])')?.click(); return; } const th = ev.target.closest?.('th.sortable'); if (th && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); onSortHeader(th); } });

// ---- QA (Soren) -------------------------------------------------------------------------
const durMs = (ms) => (ms == null ? '' : ms < 60_000 ? `${Math.round(ms / 1000)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${(ms / 3_600_000).toFixed(1)}h`);
function qaState(p) {
  if (p.running) return { k: 'running', label: 'Running', icon: '⏳' };
  if (!p.latest) return { k: 'none', label: 'No runs yet', icon: '·' };
  const st = p.state || ((p.ok ?? p.latest.ok) ? 'pass' : 'fail');
  // Judged by a build's code: how much of what its release needs has passed on it.
  if (p.build) {
    const c = p.build.checks, n = c.filter((x) => x.state === 'pass').length, bad = c.filter((x) => x.state === 'fail').length;
    return st === 'pass' ? { k: 'pass', label: 'All passed', icon: '✓' } : st === 'fail' ? { k: 'fail', label: `${bad} failing`, icon: '✕' } : st === 'error' ? { k: 'error', label: "Couldn't verify", icon: '!' } : { k: 'part', label: `${n} of ${c.length} passed`, icon: '◐' };
  }
  // A green from weeks ago says nothing about today's code: show how old it is instead of a plain "Passing".
  const days = Math.floor((Date.now() - Date.parse(p.latest.endedAt)) / 864e5);
  // Green means the version tested last passed everything, wherever each part ran.
  // The code has changed since: an older result, red or green, isn't today's. It waits for its next run and raises no alarm.
  if (st === 'old') return { k: 'older', label: p.retest ? 'Older result, new run waiting' : 'Older result, to be run again', icon: '◷' };
  if (st === 'pass' && p.older) return { k: 'older', label: p.retest ? 'Passed on older code, new run waiting' : 'Passed on older code', icon: '◷' };
  if (st === 'pass' && days >= 14) return { k: 'old', label: `Passed ${days}d ago`, icon: '◷' };
  return st === 'pass' ? { k: 'pass', label: p.notRun?.length ? `Passing · ${p.notRun.length} not run` : 'Passing', icon: '✓' } : st === 'error' ? { k: 'error', label: "Couldn't verify", icon: '!' } : { k: 'fail', label: 'Failing', icon: '✕' };
}
// ---- ad hoc ---------------------------------------------------------------------------------
const mb = (n) => (n == null ? '' : n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : `${Math.round(n / 1048576)} MB`);
async function adhocView(q) {
  const [d, cands] = await Promise.all([api('/adhoc'), api('/adhoc/apps').catch((e) => ({ error: e.message }))]);
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const just = q.enrolled && d.devices.find((x) => x.udid.toLowerCase() === q.enrolled.toLowerCase());
  const canInstall = d.base.startsWith('https://');
  const statusPill = (x) => ({ pending: '<span class="pill warn">waiting for you</span>', allowed: '<span class="pill live">allowed</span>', removed: '<span class="pill">removed</span>', available: '<span class="pill prep">not allowed</span>' }[x.status] || '');
  const devActs = (x) => {
    const data = `data-adhoc-device="${esc(x.udid)}" data-name="${esc(x.name || '')}" data-product="${esc(x.product || '')}"`;
    if (x.status === 'pending') return `<button class="btn primary sm" ${data} data-action="allow">Approve</button> <button class="btn sm" ${data} data-action="reject">Reject</button>`;
    if (x.status === 'allowed') return `<button class="btn sm" ${data} data-action="rename">Rename</button> <button class="btn sm" ${data} data-action="remove">Remove</button>`;
    return `<button class="btn sm" ${data} data-action="allow">Allow</button>`;
  };
  const appCard = (a) => {
    const b = a.build;
    const job = a.job && ['queued', 'running'].includes(a.job.status) ? a.job : null;
    const failed = a.job?.status === 'failed' ? a.job : null;
    const manifest = `itms-services://?action=download-manifest&url=${encodeURIComponent(`${d.base}/adhoc/${encodeURIComponent(a.name)}/manifest.plist`)}`;
    return `<article class="card adhoc-app">
      <header class="row"><h3 style="margin:0">${esc(b?.title || a.name)}</h3><span class="spacer"></span>${b ? `<span class="pill">${esc(b.version)} (${esc(b.build)})</span>` : ''}</header>
      ${!b ? `<p class="small">${job ? '⏳ Building now. The <b>Install</b> button appears here when it\'s ready (you get a notification on the Mac).' : 'Not built yet. Tap <b>Build</b>.'}</p>` : ''}
      ${b ? `<p class="muted small">${a.scheme ? `Scheme ${esc(a.scheme)} · ` : ''}${a.bundleIdOverride ? `ID ${esc(a.bundleIdOverride)} · ` : ''}Built ${ago(b.builtAt)} on ${esc(b.node || '?')} from <code>${esc(String(b.commit || '').slice(0, 7))}</code>${b.dirty ? ' + local changes' : ''} · ${mb(b.size)} · for ${b.devices.length} ${b.devices.length === 1 ? 'device' : 'devices'}${b.profileExpires ? ` · runs until ${esc(b.profileExpires.slice(0, 10))}` : ''}</p>` : ''}
      ${a.stale && !job ? '<p class="small" style="color:var(--serious)">The allowed devices changed since this build. Rebuild so it installs on all of them.</p>' : ''}
      ${job ? `<p class="small">⏳ <a href="#/jobs/${job.id}">job #${job.id}</a> ${esc(job.summary || job.status)}</p>` : ''}
      ${failed ? `<p class="small" style="color:var(--crit)">Last build failed: <a href="#/jobs/${failed.id}">job #${failed.id}</a> — ${esc(String(failed.error || '').split('\n')[0].slice(0, 160))}</p>` : ''}
      <div class="row" style="gap:8px;flex-wrap:wrap">
        ${b && a.local && canInstall ? `<a class="btn primary" href="${esc(manifest)}">⬇ Install</a>` : b && !a.local ? '<span class="muted small">This node hasn\'t mirrored the build yet.</span>' : ''}
        <button class="btn sm" data-adhoc-build="${esc(a.name)}"${job ? ' disabled' : ''}>${b ? '↻ Rebuild' : '▶ Build'}</button>
        ${b ? `<button class="btn sm" data-adhoc-build="${esc(a.name)}" data-clean="1"${job ? ' disabled' : ''} title="Archive again even if the code hasn't changed">Clean build</button>` : ''}
        <span class="spacer"></span>${a.fromConfig || !a.project ? '' : `<button class="btn sm" data-adhoc-bundle="${esc(a.name)}" data-project="${esc(a.project)}" data-scheme="${esc(a.scheme || '')}" data-current="${esc(a.bundleIdOverride || '')}" title="Sign it under a different bundle ID">Bundle ID</button>`}${a.fromConfig ? '' : `<button class="btn sm" data-adhoc-app-remove="${esc(a.name)}" title="Stop offering this app">Remove</button>`}
      </div>
    </article>`;
  };
  const allowed = d.devices.filter((x) => x.status === 'allowed').length;
  adhocView.cands = Array.isArray(cands) ? cands : [];
  view.innerHTML = `<h1>Ad hoc</h1><p class="sub">Your apps that skip the App Store and TestFlight, signed for your own iPhones and iPads. Install them over your tailnet: Tailscale has to be on.${canInstall ? '' : ' <b>Open Hopps by its https tailnet address to install.</b>'}</p>
  ${just ? `<div class="card" style="border-color:var(--accent);margin-bottom:16px"><b>${just.status === 'allowed' ? '✓ This device is already allowed.' : '✓ Got it.'}</b> ${esc(just.name || '')} <span class="muted">${esc(just.product || '')} · iOS ${esc(just.version || '?')}</span>${just.status === 'pending' ? `<p class="small" style="margin:6px 0 0">Approve it below. Hopps rebuilds the apps for it, then you can install them here.</p><div style="margin-top:8px">${devActs(just)}</div>` : ''}</div>` : ''}
  <div class="stat-strip">
    <div class="qa-stat pass"><b>${allowed}</b><span>devices allowed</span></div>
    <div class="qa-stat${d.devices.some((x) => x.status === 'pending') ? ' warn' : ''}"><b>${d.devices.filter((x) => x.status === 'pending').length}</b><span>waiting for approval</span></div>
    <div class="qa-stat"><b>${d.slots.IPHONE}<small class="muted">/${d.slots.limit}</small></b><span>iPhone slots used this membership year</span></div>
    <div class="qa-stat"><b>${d.slots.IPAD}<small class="muted">/${d.slots.limit}</small></b><span>iPad slots used</span></div>
  </div>
  <div class="card" style="margin-bottom:16px"><h2>How to install</h2><ol class="small" style="margin:6px 0 0;padding-left:20px;line-height:1.6">
    <li>On the iPhone or iPad, turn Tailscale on and open this page (Hopps → Ad hoc). The device has to be <b>allowed</b> below, and the app built since then.</li>
    <li>Tap <b>⬇ Install</b> on the app, then <b>Install</b> in the prompt.</li>
    <li>The icon appears on the Home Screen and fills in as it downloads. Later builds install over it the same way and keep its data.</li></ol>
    ${isIOS ? '' : '<p class="muted small" style="margin:8px 0 0">You\'re on a computer. The Install buttons only work on the iPhone or iPad.</p>'}</div>
  ${d.apps.length ? `<div class="qa-grid">${d.apps.map(appCard).join('')}</div>` : '<div class="card empty">No apps offered yet. Add one below.</div>'}
  <div class="card" style="margin-top:16px"><h2>Add an app</h2>
    ${cands.error ? `<p class="small" style="color:var(--serious)">${esc(cands.error)}</p>` : `<p class="muted small" style="margin-top:0">Any of your apps with an Xcode project can be offered ad hoc. Hopps builds it for every allowed device.</p>
    <div class="row" style="gap:8px;flex-wrap:wrap;align-items:end">
      <label class="small">App<br><select id="ah-pick">${cands.map((c, i) => `<option value="${i}">${esc(c.name)}</option>`).join('')}</select></label>
      <label class="small">Scheme<br><input id="ah-scheme" list="ah-schemes" value="${esc(cands[0]?.scheme || '')}" style="min-width:180px"></label>
      <datalist id="ah-schemes">${(cands[0]?.schemes || []).map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
      <button class="btn primary" data-adhoc-add="rocket"${cands.length ? '' : ' disabled'}>＋ Add</button>
    </div>
    <p class="muted small">An app outside Rocket's registry: add it to <span class="mono">adhoc.apps</span> in <span class="mono">~/.hopps/config.json</span> on the Mac. Project paths are never taken from the browser.</p>`}
  </div>
  <div class="card" style="margin-top:16px"><h2>Register ${isIOS ? 'this' : 'an iPhone or iPad'}</h2>
    ${isIOS ? `<ol class="small" style="margin:6px 0 12px;padding-left:20px;line-height:1.6"><li>Tap <b>Register this device</b> and allow the download.</li><li>Open <b>Settings</b>. Tap <b>Profile Downloaded</b> at the top, or go to General › VPN &amp; Device Management.</li><li>Install <b>Hopps device registration</b>. It sends this device's identifier to Hopps and removes itself; nothing stays installed.</li><li>You land back here. Approve the device and the apps rebuild for it.</li></ol>
    <a class="btn primary" href="/adhoc/enroll.mobileconfig">📲 Register this device</a>` : '<p class="small muted">Open this page on the iPhone or iPad (Hopps → Ad hoc) and tap <b>Register this device</b>. Devices you already registered for development are listed below; allow them here.</p>'}
  </div>
  <h2 style="margin-top:24px">Devices</h2>
  ${d.ascError ? `<p class="small" style="color:var(--serious)">Couldn't read your developer account's devices: ${esc(d.ascError)}</p>` : ''}
  <div class="card scroll-x"><table><thead><tr><th>Device</th><th class="hide-sm">Model</th><th>Status</th><th class="hide-sm">Developer account</th><th data-nosort></th></tr></thead><tbody>
  ${d.devices.map((x) => `<tr><td>${esc(x.name || x.udid)}<div class="muted small mono">${esc(x.udid)}</div></td><td class="hide-sm">${esc(x.model || x.product || '')}${x.version ? ` · iOS ${esc(x.version)}` : ''}</td><td>${statusPill(x)}</td><td class="hide-sm small">${x.registered ? esc(x.registered.toLowerCase()) : '<span class="muted">not yet</span>'}</td><td class="num" style="white-space:nowrap">${devActs(x)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No devices yet.</td></tr>'}
  </tbody></table></div>
  <p class="muted small">Apple allows 100 devices per class each membership year. Removing a device doesn't free its slot until the membership renews. Copies already installed keep working until their profile expires; later builds won't install on a removed device.</p>`;
}

// The scheme box follows the app picked in "Add an app".
document.addEventListener('change', (ev) => {
  if (ev.target.id !== 'ah-pick') return;
  const c = adhocView.cands?.[Number(ev.target.value)];
  if (!c) return;
  $('#ah-scheme').value = c.scheme || '';
  $('#ah-schemes').innerHTML = (c.schemes || []).map((s) => `<option value="${esc(s)}">`).join('');
});

async function qaView() {
  const d = await api('/qa');
  const archived = d.projects.filter((p) => p.archived);
  const ps = d.projects.filter((p) => !p.archived);
  const count = (k) => ps.filter((p) => qaState(p).k === k).length;
  const lastRun = ps.map((p) => p.latest?.endedAt).filter(Boolean).sort().pop();
  const order = { fail: 0, running: 1, error: 2, part: 3, older: 4, old: 5, none: 6, pass: 7 };
  const sorted = [...ps].sort((a, b) => order[qaState(a).k] - order[qaState(b).k] || (b.latest?.endedAt || '').localeCompare(a.latest?.endedAt || '') || a.app.localeCompare(b.app));
  view.innerHTML = `<h1>QA</h1><p class="sub">Each app is judged by the code in the build that is with the store, or in its newest one. Passes from GitHub and the test machines count together when they tested that same code. QA isn't on a clock: Hopps runs it when a release is getting ready (main has untested commits) or a new macOS, Xcode or simulator runtime lands — or when you press Run QA.${d.toolchain ? ` This Mac: macOS ${esc(d.toolchain.os || '?')} · Xcode ${esc(d.toolchain.xcode || '?')}.` : ''}</p>
  <div class="stat-strip">
    <div class="qa-stat fail"><b>${count('fail')}</b><span>failing</span></div>
    <div class="qa-stat running"><b>${count('running')}</b><span>running now</span></div>
    <div class="qa-stat warn"><b>${count('error')}</b><span>couldn't verify</span></div>
    <div class="qa-stat pass"><b>${count('pass')}</b><span>passing</span></div>
    <div class="qa-stat info"><b>${count('part')}</b><span>some tests have no result yet</span></div>
    <div class="qa-stat"><b>${count('older')}</b><span>older result, next run to come</span></div>
    <div class="qa-stat warn"><b>${count('old')}</b><span>passed 2+ weeks ago</span></div>
    <div class="qa-stat none"><b>${count('none')}</b><span>not run since history began</span></div>
    <div class="qa-stat running"><b>${ps.reduce((n, p) => n + (p.github?.runs || []).filter((r) => !r.endedAt).length, 0)}</b><span>runs going on GitHub</span></div>
    <div class="qa-stat"><b>${lastRun ? ago(lastRun) : '—'}</b><span>last run finished</span></div>
  </div>
  ${ps.length ? `<div class="qa-grid">${sorted.map((p) => qaCard(p)).join('')}</div>` : '<div class="card empty">No Soren projects found.</div>'}
  ${d.coverage ? `<h2 style="margin-top:24px">Coverage</h2><p class="muted small" style="margin-top:-6px"><b>Line coverage</b> is measured: the share of your app's own code lines Soren's test runs executed (Xcode coverage, best result per target). Grades: good ≥ 60%, fair ≥ 35%. Apps without a measured run fall back to an estimate from test density (generated code excluded).</p>
  <div class="card scroll-x"><table class="cov-t"><thead><tr><th>App</th><th class="num" data-dir="asc">Line coverage</th><th class="num">Tests / kLOC</th><th class="num">Test cases</th><th class="num">Code (kLOC)</th><th class="num">Soren suites</th><th>Grade</th><th class="num" data-nosort><span class="sr-only">Trend</span></th></tr></thead><tbody>${d.coverage.rows.filter((r) => !r.archived).map((r) => `<tr><td><a href="#/app/${encodeURIComponent(r.app)}">${esc(r.app)}</a></td><td class="num" data-sort="${r.coverage ? r.coverage.percent : ''}">${r.coverage ? `<span class="covbar"><i style="width:${Math.min(100, r.coverage.percent)}%"></i></span><b>${r.coverage.percent}%</b>` : '<span class="muted" title="No Apple test run with coverage yet">—</span>'}</td><td class="num" data-sort="${r.perK}">${r.perK}${r.coverage ? '' : ' <span class="muted small">est.</span>'}</td><td class="num">${fmt(r.cases)}</td><td class="num" data-sort="${r.srcLines}">${(r.srcLines / 1000).toFixed(1)}</td><td class="num">${r.suites || '<span style="color:var(--serious)">none</span>'}</td><td><span class="cov-grade ${r.grade}">${{ none: 'not in Soren', thin: 'thin', fair: 'fair', good: 'good' }[r.grade]}</span></td><td class="num">${(d.coverage.trend?.[r.app] || []).length > 1 ? spark(d.coverage.trend[r.app], 70, 20) : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}
  ${archived.length ? `<details class="qa-archived"><summary>Archived · ${archived.length} — not maintained, never counted as failing</summary><div class="qa-grid">${archived.map((p) => qaCard(p)).join('')}</div></details>` : ''}`;
}
const QA_MARK = { pass: '✓', fail: '✕', error: '!', missing: '○' };
// What the build's release needs, check by check, with where and when each passed. What has no pass on this code is named.
function qaBuild(b) {
  const where = { store: 'with the store now', live: 'on sale' }[b.at] || 'not at the store yet', by = (c) => `${c.host || 'Soren'} · ${ago(c.at)}`;
  const why = (c) => { const l = c.last; if (!l) return 'no result stored'; const on = l.commit ? `<code>${esc(l.commit.slice(0, 7))}</code>` : 'unknown code', d = l.differs;
    return `${l.state === 'pass' ? 'passed' : l.state === 'fail' ? 'failed' : 'gave no result'} ${ago(l.at)} on ${on}${d?.n ? `, where ${d.n} ${d.n === 1 ? 'file of the app differs' : 'files of the app differ'}` : ', which can\'t be compared'}`; };
  const miss = b.checks.filter((c) => c.state === 'missing'), bad = b.checks.filter((c) => c.state === 'fail' || c.state === 'error');
  return `<div class="qa-build"><div class="small"><b>Version ${esc(b.version)} (${esc(b.build)})</b> <span class="muted">${where} · code <code>${esc(b.commit.slice(0, 7))}</code></span></div>
    <ul class="qa-suites">${b.checks.map((c) => `<li class="${c.state}" title="${esc(c.summary || '')}"><i aria-hidden="true">${QA_MARK[c.state]}</i>${esc(c.name)}<em>${c.state === 'missing' ? 'no pass on this code' : by(c)}</em></li>`).join('')}</ul>
    ${bad.map((c) => `<details class="qa-fail"><summary><b>${esc(c.name)}</b> ${c.state === 'fail' ? 'failed' : 'gave no result'} (${esc(c.summary)})</summary>${c.tail ? `<pre class="wrap">${esc(c.tail)}</pre>` : ''}</details>`).join('')}
    ${miss.length ? `<details class="qa-past"><summary>${miss.length === 1 ? `<b>${esc(miss[0].name)}</b> has` : `${miss.length} checks have`} no stored pass on this build's code</summary><ul class="sec-l">${miss.map((c) => `<li><b>${esc(c.name)}</b>: ${why(c)}.</li>`).join('')}</ul></details>` : ''}
    ${b.also?.length ? `<div class="small muted">Not needed for the release, and not passing on this code: ${b.also.map((c) => esc(c.name)).join(', ')}.</div>` : ''}
    ${b.unknown ? `<div class="small muted">The store has ${esc(b.unknown.version)}${b.unknown.build ? ` (${esc(b.unknown.build)})` : ''}. Nobody noted which code that build was made from, so this is the newest one that was.</div>` : ''}
    ${b.next ? `<div class="small">Next: ${esc(b.next.version)} (${esc(b.next.build)}), ${b.next.passed} of ${b.next.of} passed${b.next.failed.length ? `, failing: ${b.next.failed.map(esc).join(', ')}` : ''}.</div>` : ''}</div>`;
}
function qaCard(p) {
    const st = p.archived ? { k: 'archived', label: 'Archived', icon: '🗄' } : qaState(p);
    const L = p.latest;
    const all = p.suites || L?.suites || [];
    const known = all.filter((x) => x.state !== 'notrun');
    const gh = p.github?.runs || [], GH = { waiting: ['⏳', 'waiting'], running: ['⏳', 'running'], passed: ['✓', 'passed'], failed: ['✕', 'failed'], stopped: ['–', 'stopped'] };
    const ghRun = (r) => { const on = (k) => r.groups.filter((g) => g.state === k), mac = on('waiting').some((g) => g.mac);
      const say = [on('running').length && `${on('running').length} running`, on('waiting').length && `${on('waiting').length} waiting${mac ? ' for a Mac' : ''}`, on('passed').length && `${on('passed').length} passed`, on('failed').length && `${on('failed').length} failed`, on('stopped').length && `${on('stopped').length} stopped`].filter(Boolean).join(', ') || GH[r.state]?.[1] || r.state;
      const cls = { passed: 'pass', failed: 'fail', stopped: 'skip' };
      return `<details class="qa-gh"><summary><span class="gh ${esc(r.state)}">${GH[r.state]?.[0] || ''} ${esc(r.state === 'waiting' && mac ? 'waiting for a Mac' : GH[r.state]?.[1] || r.state)}</span> ${esc(r.name || 'tests')} <span class="muted small">${esc(say)} · ${esc(r.branch || '')} ${esc((r.commit || '').slice(0, 7))} · ${ago(r.endedAt || r.startedAt)}</span></summary>${r.groups.length ? `<ul class="qa-suites">${r.groups.map((g) => `<li class="${cls[g.state] || 'running'}" title="${esc(g.state)}"><i aria-hidden="true">${GH[g.state]?.[0] || ''}</i>${g.id ? `<a href="${esc(r.url)}/job/${g.id}" target="_blank" rel="noopener">${esc(g.name)}</a>` : esc(g.name)}<em>${esc(g.state === 'waiting' && g.mac ? 'waiting for a Mac' : g.state)}</em></li>`).join('')}</ul>` : ''}<a class="small" href="${esc(r.url)}" target="_blank" rel="noopener">Open this run on GitHub</a></details>`; };
    const suites = p.running ? known.map((x) => ({ ...x, state: p.running.suites.includes(x.name) ? 'running' : x.state === 'old' ? 'old' : x.skipped ? 'skip' : x.ok ? 'pass' : 'fail' })).concat(p.running.suites.filter((n) => !known.some((x) => x.name === n)).map((n) => ({ name: n, state: 'running' })))
      : all.map((x) => ({ ...x, state: x.state || (x.skipped ? 'skip' : x.ok ? 'pass' : 'fail') }));
    const fails = known.filter((x) => !x.ok && !x.skipped && x.state !== 'stale' && x.state !== 'old'), past = known.filter((x) => x.state === 'old');
    const tested = L && (L.commit || L.xcode) ? `tested ${L.commit ? `<code>${esc(L.commit.slice(0, 7))}</code>` : ''}${L.xcode ? ` · Xcode ${esc(L.xcode.split(' ')[0])}` : ''}${L.os ? ` · macOS ${esc(L.os)}` : ''}` : '';
    // One suite, or a handful of tests, is too little to trust a green badge.
    const thin = p.cov ? ['thin', 'none'].includes(p.cov.grade) : known.length === 0;
    const cover = `${known.length} ${known.length === 1 ? 'suite' : 'suites'}${p.coverage ? ` · ${p.coverage.percent}% of lines covered` : ''}${p.cov ? ` · ${fmt(p.cov.cases)} tests` : p.tests ? ` · ${fmt(p.tests)} tests` : ''}${p.platforms?.length ? ` · ${p.platforms.join(', ')}` : ''}`;
    const listed = suites.length ? `<ul class="qa-suites">${suites.map((x) => `<li class="${x.state}${x.older ? ' older' : ''}" title="${esc(x.summary || '')}${x.older ? ' · on an older version of the code' : ''}"><i aria-hidden="true">${x.state === 'pass' ? '✓' : x.state === 'fail' ? '✕' : x.state === 'error' ? '!' : x.state === 'old' ? '◷' : x.state === 'skip' || x.state === 'stale' ? '–' : x.state === 'notrun' ? '○' : '⏳'}</i>${esc(x.name)}${x.ms ? `<em>${durMs(x.ms)}</em>` : ''}${x.endedAt && p.suites ? `<em>${ago(x.endedAt)}</em>` : ''}</li>`).join('')}</ul>` : '';
    return `<article class="qa-card ${st.k}">
      <header><span class="appicon-wrap">${icon(p.icon)}</span><div><h3>${esc(p.app)}</h3><div class="muted small">${p.running ? `started ${ago(p.running.startedAt)} · ${esc(p.running.kind)}` : L ? `${esc(L.kind)} · ${ago(L.endedAt)} · ${durMs(Date.parse(L.endedAt) - Date.parse(L.startedAt))}` : 'Run <span class="mono">soren run ' + esc(p.project) + '</span>'}</div></div>
        <span class="qa-badge ${st.k}"><i aria-hidden="true">${st.icon}</i>${st.label}</span></header>
      ${p.build && !p.running ? qaBuild(p.build) : ''}
      ${p.build && !p.running ? `<details class="qa-all"><summary>Every suite's newest result, on any code</summary>${listed}</details>` : listed}
      ${known.length ? `<div class="qa-cover${thin ? ' thin' : ''}">${esc(cover)}${thin ? ' · <b>thin coverage</b>' : ''}</div>` : ''}
      ${p.needs?.length || tested || !p.archived ? `<div class="qa-needs">${p.needs?.length ? p.needs.map((r) => `<span class="pill warn" title="${r.kind === 'release' ? 'A release is getting ready' : 'The toolchain changed'}">Needs QA · ${esc(r.text)}</span>`).join(' ') : ''}${tested ? `<span class="muted small">${tested}</span>` : ''}${p.archived || p.running ? '' : p.qaJob ? `<span class="pill">QA ${p.qaJob.status === 'running' ? 'running' : 'queued'} · job #${p.qaJob.id}</span>` : `<button class="btn sm" data-run-qa="${esc(p.app)}">▶ Run QA</button>`}</div>` : ''}
      ${p.older && !p.build ? `<div class="small muted">${p.older} ${p.older === 1 ? 'suite' : 'suites'} passed on older code than ${esc((p.testedCommit || '').slice(0, 7))}, the version tested last.</div>` : ''}
      ${gh.length ? `<div class="qa-ghs"><h4>On GitHub</h4>${gh.map(ghRun).join('')}</div>` : ''}
      ${p.days?.length > 1 ? `<div class="qa-history" aria-label="How each of the last ${p.days.length} days that had runs ended, oldest first">${p.days.map((h) => `<span class="${h.state}" title="${esc(h.date)}: ${h.state === 'pass' ? 'ended green' : h.state === 'error' ? 'a suite ended without a test report' : 'ended with failing tests'} — ${esc(h.suites)}"></span>`).join('')}<em class="muted small">recent runs</em></div>` : ''}
      ${past.length && !p.build ? `<details class="qa-past"><summary>${past.length} ${past.length === 1 ? 'suite has' : 'suites have'} no pass yet on the code since then</summary><ul class="sec-l">${past.map((x) => `<li><b>${esc(x.name)}</b> ${x.was === 'error' ? 'gave no test report' : 'failed'} ${ago(x.endedAt)}${x.commit ? ` on <code>${esc(x.commit.slice(0, 7))}</code>` : ''}. <span class="muted">${esc(x.summary || '')}</span></li>`).join('')}</ul></details>` : ''}
      ${fails.length && !p.build ? `<details class="qa-fail"><summary>${fails.map((x) => `<b>${esc(x.name)}</b> ${x.state === 'error' ? 'no test report' : 'failing'}${x.since ? ` since ${ago(x.since)}` : ''} (${esc(x.summary)})`).join(' · ')}</summary>${fails.map((x) => x.tail ? `<pre class="wrap">${esc(x.tail)}</pre>` : '').join('') || '<div class="muted small" style="margin-top:6px">Imported from an earlier run: no output was kept. The next <span class="mono">soren run</span> records it.</div>'}</details>` : ''}
    </article>`;
}

// ---- phone menu: five tabs + a "More" sheet with every page --------------------------------
const moreSheet = $('#more-sheet'), moreBtn = $('.more-btn');
function setMore(open) {
  if (!moreSheet) return;
  if (open) $('.more-links', moreSheet).innerHTML = $$('.side a[data-nav]').map((a) => a.outerHTML).join('');
  moreSheet.hidden = !open;
  moreBtn?.setAttribute('aria-expanded', String(open));
  document.body.classList.toggle('sheet-open', open);
  if (open) $('.more-links a', moreSheet)?.focus();
}
moreBtn?.addEventListener('click', () => setMore(moreSheet.hidden));
moreSheet?.addEventListener('click', (ev) => { if (ev.target.closest('[data-close-more], a')) setMore(false); });
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && moreSheet && !moreSheet.hidden) setMore(false); });

// ---- router -----------------------------------------------------------------------------
async function render() {
  const [path, qs] = (location.hash.slice(1) || '/').split('?');
  const q = Object.fromEntries(new URLSearchParams(qs || ''));
  const parts = path.split('/').filter(Boolean);
  const section = parts[0] || 'overview';
  for (const a of $$('.side a[data-nav]')) a.classList.toggle('on', a.dataset.nav === (section === 'app' || section === 'release' ? 'apps' : section));
  const navKey = section === 'app' || section === 'release' ? 'apps' : section;
  moreBtn?.classList.toggle('on', !$(`.side a[data-nav="${navKey}"][data-primary]`));
  const scroll = window.scrollY;
  // Hold the page's height while the view is rebuilt: a briefly shorter page (charts and the
  // globe not drawn yet) would make the browser clamp the scroll position — the "jump".
  const samePage = render.lastPath === path;
  if (samePage) view.style.minHeight = `${view.offsetHeight}px`;
  view.classList.remove('detail-open');
  try {
    if (section === 'overview') await overview();
    else if (section === 'apps') await appsView();
    else if (section === 'app') await appView(decodeURIComponent(parts[1]));
    else if (section === 'reviews') await reviewsView(q);
    else if (section === 'inbox') await inboxView(q, parts[1] ? Number(parts[1]) : null);
    else if (section === 'jobs') await jobsView(parts[1] ? Number(parts[1]) : null);
    else if (section === 'crashes') await crashesView(q, parts[1] ? decodeURIComponent(parts[1]) : null);
    else if (section === 'plan') await planView();
    else if (section === 'review') await reviewView();
    else if (section === 'release') await releaseView(decodeURIComponent(parts[1]), Number(parts[2]));
    else if (section === 'users') await usersView();
    else if (section === 'income') await incomeView();
    else if (section === 'growth') await growthView();
    else if (section === 'security') await securityView();
    else if (section === 'web') await webView();
    else if (section === 'globe') await globeView(q);
    else if (section === 'qa') await qaView();
    else if (section === 'adhoc') await adhocView(q);
    else if (section === 'health') await healthView();
    else if (section === 'settings') await settingsView();
    mountCharts();
    enhanceTables();
    if (section !== 'overview') api('/overview').then((o) => badges(o.kpis)).catch(() => {});
  } catch (e) {
    view.innerHTML = `<div class="card"><h2>Couldn't load</h2><p class="muted">${esc(e.message)}</p></div>`;
  }
  if (samePage) { window.scrollTo(0, scroll); requestAnimationFrame(() => { view.style.minHeight = ''; window.scrollTo(0, scroll); }); }
  else { view.style.minHeight = ''; window.scrollTo(0, 0); render.lastPath = path; }
}
window.addEventListener('hashchange', render);
// Reload when the daemon has been updated, so the phone never runs a stale dashboard.
let loadedVersion = null;
async function checkVersion() {
  try {
    const h = await fetch('/api/health').then((r) => r.json());
    if (loadedVersion && h.version !== loadedVersion && !document.querySelector('[data-no-refresh]')) location.reload();
    loadedVersion ||= h.version;
  } catch { /* offline */ }
}
checkVersion(); setInterval(checkVersion, 60_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });
// Auto-refresh: fast while a job is visible and running, slow otherwise; never while typing.
// While you're looking around (scrolling, tapping, typing), the dashboard doesn't refresh itself.
let lastTouch = 0;
for (const ev of ['scroll', 'wheel', 'touchstart', 'touchmove', 'pointerdown', 'keydown']) addEventListener(ev, () => { lastTouch = performance.now(); }, { passive: true, capture: true });
setInterval(() => {
  const typing = document.activeElement && /TEXTAREA|INPUT|SELECT/.test(document.activeElement.tagName);
  if (document.hidden || typing || performance.now() - lastTouch < 45_000 || view.querySelector('[data-no-refresh], [data-quiet], .globe:hover, details[open]:not(.email)')) return;
  const busy = /⏳|Drafting|Triage pending|Step: /.test(view.textContent);
  const n = (render.tick = (render.tick || 0) + 1);
  if (busy || n % 6 === 0) render();
}, 5000);
render();
