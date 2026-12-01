// Small fetch helpers shared by the collectors: polite retries + pacing.
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function fetchRetry(url, opts = {}, { tries = 3, backoff = 1500 } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeout || 60_000) });
      if (r.status === 429 || r.status >= 500) {
        last = new Error(`${r.status} ${r.statusText} ← ${redact(url)}`);
        await sleep(backoff * (i + 1) * (r.status === 429 ? 4 : 1));
        continue;
      }
      return r;
    } catch (e) {
      last = e;
      await sleep(backoff * (i + 1));
    }
  }
  throw last;
}

export async function getJSON(url, opts = {}) {
  const r = await fetchRetry(url, opts);
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  if (!r.ok) {
    const msg = json?.error?.message || json?.errors?.[0]?.message || json?.errors?.[0]?.detail || json?.message || text.slice(0, 200);
    const e = new Error(`${r.status} ${msg} ← ${redact(url)}`);
    e.status = r.status;
    throw e;
  }
  return json;
}

// Strip credentials from URLs before they reach a log or an error string.
export function redact(url) {
  return String(url).replace(/([?&](key|access_token|token)=)[^&]+/gi, '$1•••');
}

// Minimal RFC-4180-ish CSV/TSV parser (quotes, embedded delimiters/newlines).
export function parseDelimited(text, delim = ',') {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += ch;
    } else if (ch === '"' && field === '') q = true;
    else if (ch === delim) { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field.replace(/\r$/, '')); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field !== '' || row.length) { row.push(field.replace(/\r$/, '')); rows.push(row); }
  const header = rows.shift()?.map((h) => h.replace(/^﻿/, '').trim()) || [];
  return rows.filter((r) => r.some((x) => x !== '')).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
