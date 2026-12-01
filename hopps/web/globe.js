// Hopps globe — an orthographic world on a canvas, no libraries.
// Countries come from web/world.json (Natural Earth 1:110m, simplified); places too small
// for that scale are drawn as dots. Drag to spin, click to centre, hover for numbers.

let worldP = null;
const world = () => (worldP ||= fetch('world.json').then((r) => r.json()).then((w) => ({
  countries: w.c.map(([iso, name, rings]) => {
    let x0 = 180, x1 = -180, y0 = 90, y1 = -90;
    for (const r of rings) for (let i = 0; i < r.length; i += 2) { x0 = Math.min(x0, r[i]); x1 = Math.max(x1, r[i]); y0 = Math.min(y0, r[i + 1]); y1 = Math.max(y1, r[i + 1]); }
    return { iso, name, rings, box: [x0, y0, x1, y1] };
  }),
  dots: w.p.map(([iso, name, lon, lat]) => ({ iso, name, lon, lat })),
})));

// Rotation survives re-renders (the dashboard refreshes itself every 30 s).
const view = { lon: -40, lat: 22, zoom: 1, spin: !matchMedia('(prefers-reduced-motion: reduce)').matches, touched: 0 };
const D = Math.PI / 180;

// Log-scaled bins: one country with 60 % of the traffic shouldn't wash the rest to white.
export function binsFor(values) {
  const v = Object.values(values).filter((x) => x > 0);
  if (!v.length) return [];
  const lo = Math.log10(Math.min(...v)), hi = Math.log10(Math.max(...v));
  if (hi - lo < 1e-9) return [Math.max(...v) + 1];
  return [1, 2, 3, 4].map((k) => 10 ** (lo + ((hi - lo) * k) / 5)).concat(Infinity);
}
export const binOf = (bins, x) => (x > 0 ? bins.findIndex((b) => x < b) + 1 || bins.length : 0);

export function mountGlobe(el, layer, { onHover, onPick, selected, max = 560 } = {}) {
  const canvas = el.querySelector('canvas');
  const tip = el.querySelector('.tip');
  const ctx = canvas.getContext('2d');
  const css = getComputedStyle(document.documentElement);
  const tok = (n) => css.getPropertyValue(n).trim();
  const colors = { ocean: tok('--globe-ocean'), oceanEdge: tok('--globe-ocean-edge'), land: tok('--globe-land'), border: tok('--globe-border'), grid: tok('--globe-grid'), glow: tok('--globe-glow'), ink: tok('--ink'), sel: tok('--globe-sel'), ramp: [1, 2, 3, 4, 5].map((i) => tok(`--g${i}`)) };
  const bins = binsFor(layer.values);
  // A layer may bring its own colouring (top app per country, bivariate compare); otherwise
  // it's the single-hue log scale.
  const fill = layer.colorOf ? (iso) => layer.colorOf(iso) || colors.land : (iso) => { const b = binOf(bins, layer.values[iso]); return b ? colors.ramp[b - 1] : colors.land; };
  const has = (iso) => (layer.colorOf ? Boolean(layer.colorOf(iso)) : Boolean(layer.values[iso]));
  let W = 0, H = 0, R = 0, cx = 0, cy = 0, dpr = 1, hover = null, data = null, raf = 0, last = 0;
  let pick = selected || null;

  const size = () => {
    W = el.clientWidth; H = Math.min(W, max); dpr = window.devicePixelRatio || 1;
    canvas.width = W * dpr; canvas.height = H * dpr; canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
    cx = W / 2; cy = H / 2;
  };
  // Orthographic projection around (view.lon, view.lat). Points on the far side are pushed
  // onto the rim, which keeps filled outlines closed without a full clipping pass.
  const proj = (lon, lat) => {
    const l = (lon - view.lon) * D, p = lat * D, p0 = view.lat * D;
    const cosc = Math.sin(p0) * Math.sin(p) + Math.cos(p0) * Math.cos(p) * Math.cos(l);
    let x = Math.cos(p) * Math.sin(l), y = Math.cos(p0) * Math.sin(p) - Math.sin(p0) * Math.cos(p) * Math.cos(l);
    if (cosc < 0) { const m = Math.hypot(x, y) || 1; x /= m; y /= m; }
    return [cx + x * R, cy - y * R, cosc >= 0];
  };
  const invert = (sx, sy) => {
    const x = (sx - cx) / R, y = -(sy - cy) / R, rho = Math.hypot(x, y);
    if (rho > 1) return null;
    const c = Math.asin(rho), p0 = view.lat * D;
    if (rho < 1e-9) return [view.lon, view.lat];
    const lat = Math.asin(Math.cos(c) * Math.sin(p0) + (y * Math.sin(c) * Math.cos(p0)) / rho);
    const lon = view.lon + Math.atan2(x * Math.sin(c), rho * Math.cos(c) * Math.cos(p0) - y * Math.sin(c) * Math.sin(p0)) / D;
    return [((lon + 540) % 360) - 180, lat / D];
  };
  const inRing = (r, x, y) => {
    let inside = false;
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const traceRing = (r) => {
    let any = false;
    for (let i = 0; i < r.length; i += 2) {
      const [x, y, vis] = proj(r[i], r[i + 1]);
      any ||= vis;
      if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    }
    ctx.closePath();
    return any;
  };

  function draw() {
    R = Math.max(10, (Math.min(W, H) / 2 - 14) * view.zoom); // a not-yet-laid-out container is 0 wide
    if (W < 40) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.save();
    // atmosphere + sea
    const glow = ctx.createRadialGradient(cx, cy, R * 0.96, cx, cy, R * 1.08);
    glow.addColorStop(0, colors.glow); glow.addColorStop(1, 'transparent');
    ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(cx, cy, R * 1.08, 0, 2 * Math.PI); ctx.fill();
    const sea = ctx.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.1, cx, cy, R);
    sea.addColorStop(0, colors.ocean); sea.addColorStop(1, colors.oceanEdge);
    ctx.fillStyle = sea; ctx.beginPath(); ctx.arc(cx, cy, R, 0, 2 * Math.PI); ctx.fill();
    ctx.clip();
    // graticule every 30°
    ctx.strokeStyle = colors.grid; ctx.lineWidth = 1;
    const line = (pts) => { let pen = false; ctx.beginPath(); for (const [lo, la] of pts) { const [x, y, v] = proj(lo, la); if (!v) { pen = false; continue; } if (pen) ctx.lineTo(x, y); else ctx.moveTo(x, y); pen = true; } ctx.stroke(); };
    for (let lo = -180; lo < 180; lo += 30) line(Array.from({ length: 61 }, (_, i) => [lo, -90 + i * 3]));
    for (let la = -60; la <= 60; la += 30) line(Array.from({ length: 121 }, (_, i) => [-180 + i * 3, la]));
    // countries
    ctx.lineJoin = 'round';
    for (const c of data.countries) {
      ctx.beginPath();
      let vis = false;
      for (const r of c.rings) vis = traceRing(r) || vis;
      if (!vis) continue;
      ctx.fillStyle = fill(c.iso); ctx.fill('evenodd');
      ctx.strokeStyle = colors.border; ctx.lineWidth = 0.6; ctx.stroke();
    }
    // the hovered / picked country gets an outline, never a colour change
    for (const iso of new Set([hover?.iso, pick].filter(Boolean))) {
      for (const c of data.countries.filter((x) => x.iso === iso)) {
        ctx.beginPath(); for (const r of c.rings) traceRing(r);
        ctx.strokeStyle = iso === pick ? colors.sel : colors.ink; ctx.lineWidth = 1.8; ctx.stroke();
      }
    }
    // dots for small places that have data
    for (const d of data.dots) {
      if (!has(d.iso)) continue;
      const [x, y, vis] = proj(d.lon, d.lat);
      if (!vis) continue;
      ctx.beginPath(); ctx.arc(x, y, 4.5, 0, 2 * Math.PI);
      ctx.fillStyle = fill(d.iso); ctx.fill();
      ctx.strokeStyle = d.iso === pick ? colors.sel : d.iso === hover?.iso ? colors.ink : colors.border; ctx.lineWidth = d.iso === pick || d.iso === hover?.iso ? 2 : 1.2; ctx.stroke();
    }
    ctx.restore();
    // rim
    ctx.strokeStyle = colors.border; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(cx, cy, R, 0, 2 * Math.PI); ctx.stroke();
  }

  const hit = (sx, sy) => {
    for (const d of data.dots) {
      if (!has(d.iso)) continue;
      const [x, y, vis] = proj(d.lon, d.lat);
      if (vis && Math.hypot(x - sx, y - sy) < 9) return d;
    }
    const ll = invert(sx, sy);
    if (!ll) return null;
    const [lon, lat] = ll;
    return data.countries.find((c) => c.iso && lon >= c.box[0] && lon <= c.box[2] && lat >= c.box[1] && lat <= c.box[3] && c.rings.some((r) => inRing(r, lon, lat))) || null;
  };
  const showTip = (c, sx, sy) => {
    if (!c) { tip.style.display = 'none'; return; }
    tip.innerHTML = onHover ? onHover(c) : c.name;
    tip.style.display = 'block';
    tip.style.left = `${Math.min(Math.max(sx, 90), W - 90)}px`;
    tip.style.top = `${Math.max(sy - 10, 40)}px`;
  };

  // spin, with a little inertia after a drag
  let vel = 0;
  const tick = (t) => {
    if (!canvas.isConnected) return; // view changed; this loop dies with its canvas
    const dt = Math.min(0.05, (t - (last || t)) / 1000); last = t;
    let moved = false;
    if (!drag && Math.abs(vel) > 0.01) { view.lon -= vel * dt * 60; vel *= 0.94; moved = true; }
    else if (view.spin && !drag && !hover && Date.now() - view.touched > 4000 && !document.hidden) { view.lon -= 5 * dt; moved = true; }
    if (moved) draw();
    raf = requestAnimationFrame(tick);
  };

  let drag = null;
  canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, lon: view.lon, lat: view.lat, moved: 0 }; canvas.setPointerCapture(e.pointerId); view.touched = Date.now(); vel = 0; });
  canvas.addEventListener('pointermove', (e) => {
    const r = canvas.getBoundingClientRect(), sx = e.clientX - r.left, sy = e.clientY - r.top;
    if (drag) {
      const k = 0.35 / view.zoom, dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.moved = Math.max(drag.moved, Math.hypot(dx, dy));
      const prev = view.lon;
      view.lon = drag.lon - dx * k; view.lat = Math.max(-75, Math.min(75, drag.lat + dy * k));
      vel = prev - view.lon;
      view.touched = Date.now(); hover = null; showTip(null); draw(); return;
    }
    const c = hit(sx, sy);
    if (c?.iso !== hover?.iso) { hover = c; draw(); }
    showTip(c, sx, sy);
    canvas.style.cursor = c ? 'pointer' : 'grab';
  });
  const end = (e) => {
    if (!drag) return;
    const wasClick = drag.moved < 5;
    drag = null; view.touched = Date.now();
    if (wasClick) {
      vel = 0;
      const r = canvas.getBoundingClientRect(), c = hit(e.clientX - r.left, e.clientY - r.top);
      if (c) { pick = c.iso === pick ? null : c.iso; if (pick) centreOn(c); onPick?.(pick); draw(); }
    }
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', () => { drag = null; });
  canvas.addEventListener('pointerleave', () => { if (!drag) { hover = null; showTip(null); draw(); } });

  // ease the globe to put a country in the middle
  function centreOn(c) {
    let lon, lat;
    if (c.lon != null) ({ lon, lat } = c);
    else {
      // centre of the largest ring's bounding box
      const big = c.rings.reduce((a, r) => (r.length > a.length ? r : a), []);
      const xs = big.filter((_, i) => i % 2 === 0), ys = big.filter((_, i) => i % 2 === 1);
      lon = (Math.min(...xs) + Math.max(...xs)) / 2; lat = (Math.min(...ys) + Math.max(...ys)) / 2;
    }
    const from = { lon: view.lon, lat: view.lat }, dLon = ((lon - from.lon + 540) % 360) - 180, t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 600), e = 1 - (1 - k) ** 3;
      view.lon = from.lon + dLon * e; view.lat = from.lat + (Math.max(-60, Math.min(60, lat)) - from.lat) * e;
      draw();
      if (k < 1 && canvas.isConnected) requestAnimationFrame(step);
    };
    view.touched = Date.now();
    requestAnimationFrame(step);
  }

  const api = {
    zoom(f) { view.zoom = Math.max(0.8, Math.min(4, view.zoom * f)); view.touched = Date.now(); draw(); },
    reset() { view.zoom = 1; view.lat = 22; view.touched = 0; draw(); },
    focus(iso) {
      pick = iso;
      const c = data.countries.find((x) => x.iso === iso) || data.dots.find((x) => x.iso === iso);
      if (c) centreOn(c); else draw();
    },
    toggleSpin() { view.spin = !view.spin; view.touched = 0; return view.spin; },
    get spinning() { return view.spin; },
  };

  return world().then((w) => {
    data = w;
    size(); draw();
    new ResizeObserver(() => { if (canvas.isConnected && el.clientWidth !== W) { size(); draw(); } }).observe(el);
    cancelAnimationFrame(raf); raf = requestAnimationFrame(tick);
    return api;
  });
}

// Country names for the table and for dots-only places, from the same file.
export async function countryNames() {
  const w = await world();
  const m = {};
  for (const c of [...w.countries, ...w.dots]) if (c.iso && !m[c.iso]) m[c.iso] = c.name;
  return m;
}
