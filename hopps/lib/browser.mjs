// "Browser-style" page reading for public profiles — no API keys.
//   fetchPage()  plain HTTPS GET with a desktop-browser User-Agent (enough for YouTube)
//   renderPage() headless Google Chrome --dump-dom for pages that build themselves in
//                JS (Instagram, Product Hunt). A fresh throwaway profile each call, so
//                nothing is logged in, nothing persists, and a crashed Chrome can't
//                lock the next run.
import { spawn } from 'node:child_process';
import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';

// Extra Chromium flags from the environment — e.g. HOPPS_CHROME_FLAGS="--no-sandbox" in Docker,
// where Chrome's sandbox can't start under the default seccomp profile.
const extraFlags = () => String(process.env.HOPPS_CHROME_FLAGS || '').split(/\s+/).filter(Boolean);

export function chromePath() {
  for (const p of [process.env.HOPPS_CHROME, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].filter(Boolean)) {
    if (existsSync(p)) return p;
  }
  return null;
}

export async function fetchPage(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', accept: 'text/html,*/*' }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${r.status} ← ${url}`);
  return r.text();
}

// Headless Chrome (--headless=new) often writes its result and then never exits, so waiting
// for exit means waiting out the timeout (2 minutes for a PDF). Instead watch for the result
// and kill Chrome the moment it's complete; the timeout is only a backstop.
function runChrome(args, { timeoutMs, done }) {
  return new Promise((resolve) => {
    const child = spawn(chromePath(), args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '', finished = false;
    const finish = (ok) => {
      if (finished) return;
      finished = true;
      clearInterval(poll); clearTimeout(backstop);
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      resolve({ ok, out });
    };
    child.stdout.on('data', (d) => { out += d; if (done(out)) finish(true); });
    child.on('exit', () => finish(done(out)));
    child.on('error', () => finish(false));
    const poll = setInterval(() => { if (done(out)) finish(true); }, 250);
    const backstop = setTimeout(() => finish(done(out)), timeoutMs);
  });
}

const BASE_FLAGS = ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check'];

export async function renderPage(url, { budgetMs = 10_000, timeoutMs = 45_000 } = {}) {
  if (!chromePath()) throw new Error('no Chrome/Chromium/Edge/Brave installed for headless rendering');
  const profile = await mkdtemp(join(tmpdir(), 'hopps-chrome-'));
  try {
    const { out } = await runChrome([...BASE_FLAGS, '--mute-audio', ...extraFlags(), `--user-data-dir=${profile}`,
      `--virtual-time-budget=${budgetMs}`, `--user-agent=${UA}`, '--lang=en-US', '--dump-dom', url],
    { timeoutMs, done: (o) => /<\/html>\s*$/i.test(o) });
    if (!out) throw new Error(`render failed for ${url}: empty page`);
    return out;
  } finally {
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

// A PDF is complete once it ends with %%EOF (Chrome writes it in one go).
function pdfComplete(path) {
  try {
    const size = statSync(path).size;
    if (size < 1024) return false;
    const fd = openSync(path, 'r'), buf = Buffer.alloc(64);
    readSync(fd, buf, 0, 64, size - 64); closeSync(fd);
    return buf.toString('latin1').includes('%%EOF');
  } catch { return false; }
}

// Print a local URL to PDF with the same headless Chrome (used by reports).
export async function printPdf(url, outPath, { timeoutMs = 120_000 } = {}) {
  if (!chromePath()) throw new Error('no Chrome/Chromium/Edge/Brave installed to print PDFs');
  await rm(outPath, { force: true }); // an old file would look complete before Chrome starts
  const profile = await mkdtemp(join(tmpdir(), 'hopps-chrome-'));
  try {
    await runChrome([...BASE_FLAGS, ...extraFlags(), `--user-data-dir=${profile}`,
      '--virtual-time-budget=8000', '--no-pdf-header-footer', `--print-to-pdf=${outPath}`, url],
    { timeoutMs, done: () => pdfComplete(outPath) });
    if (!existsSync(outPath)) throw new Error('PDF not written');
  } finally {
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

// Parse "1,234" / "1.2K" / "3M" style counts.
export function count(s) {
  if (s == null) return null;
  const m = String(s).replace(/,/g, '').match(/([\d.]+)\s*([KkMm])?/);
  if (!m) return null;
  return Math.round(Number(m[1]) * (m[2] ? (/k/i.test(m[2]) ? 1e3 : 1e6) : 1));
}
