// Knox — what the AI may read, what may leave the machine, and what AI text may do on the way back.

import { realpathSync, readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

// True when `target` is `root` or sits below it. Compare real paths: this is purely lexical.
export function isInside(root, target) {
  const rel = relative(root, target);
  return !(isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`));
}

// ---- exclude globs ----------------------------------------------------------

// `**` crosses directories, `*` and `?` do not. As in .gitignore, a pattern without a slash matches
// that name at any depth, and a pattern that matches a directory covers everything below it.
// Case-insensitive, because the default macOS filesystem is.
function globRegex(glob) {
  let g = String(glob).replace(/^\.\//, '').replace(/\/+$/, '');
  if (g.endsWith('/**')) g = g.slice(0, -3);
  if (!g.includes('/')) g = `**/${g}`;
  g = g.replace(/^\//, '');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    if (g.startsWith('**/', i)) { re += '(?:.*/)?'; i += 2; }
    else if (g.startsWith('**', i)) { re += '.*'; i += 1; }
    else if (g[i] === '*') re += '[^/]*';
    else if (g[i] === '?') re += '[^/]';
    else re += g[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}(?:/.*)?$`, 'i');
}

export function excluder(globs = []) {
  const res = globs.filter(Boolean).map(globRegex);
  return (rel) => {
    const p = String(rel).split(sep).join('/');
    return p !== '' && res.some((re) => re.test(p));
  };
}

// Resolve a model-supplied path inside `root`, following symlinks, or throw.
export function safeResolve(root, p, isExcluded = () => false) {
  const lexical = resolve(root, p || '.');
  if (!isInside(resolve(root), lexical)) throw new Error(`path escapes repo root: ${p}`);
  const realRoot = realpathSync(root);
  let real;
  try { real = realpathSync(lexical); } catch { throw new Error(`no such path: ${p}`); }
  if (!isInside(realRoot, real)) throw new Error(`path escapes repo root through a symlink: ${p}`);
  if (isExcluded(relative(resolve(root), lexical)) || isExcluded(relative(realRoot, real))) {
    throw new Error(`path is excluded by the audit config: ${p}`);
  }
  return real;
}

// Symlinks under `root` that point outside it (or nowhere), as root-relative paths.
export function escapingSymlinks(root, { limit = 500_000, skip = [] } = {}) {
  const skipped = new Set(['.git', ...skip]);
  const realRoot = realpathSync(root);
  const out = [];
  let seen = 0;
  const stack = [realRoot];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++seen > limit) throw new Error(`too many files under ${root} to check for symlinks that leave it`);
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) {
        let real = null;
        try { real = realpathSync(p); } catch { continue; }   // dangling: nothing to read
        if (!isInside(realRoot, real)) out.push(relative(realRoot, p));
      } else if (e.isDirectory() && !skipped.has(e.name)) stack.push(p);
    }
  }
  return out;
}

// ---- the Ari endpoint -------------------------------------------------------

// The Ari token is read automatically from the keychain, so it only goes to this machine unless
// the user opts in, and never over plain HTTP to another one.
export function ariUrlProblem(url, env = process.env) {
  let u;
  try { u = new URL(url); } catch { return `not a valid URL: ${url}`; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `unsupported URL scheme: ${u.protocol}`;
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host)) return null;
  if (u.protocol !== 'https:') return `refusing to send the Ari token to ${host} over plain HTTP`;
  if (env.KNOX_ARI_ALLOW_REMOTE !== '1') return `${host} is not this machine; set KNOX_ARI_ALLOW_REMOTE=1 to send the Ari token to it`;
  return null;
}

// ---- AI output --------------------------------------------------------------

// Terminal escape sequences and other control characters (newline and tab stay).
export const stripControl = (s) => String(s ?? '').replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\u202A-\u202E\u2066-\u2069]/g, '');

// For Markdown reports: no images (a previewer would fetch them, leaking whatever is in the URL)
// and no raw HTML.
export const safeMarkdown = (s) => stripControl(s).replace(/!\[/g, '!\\[').replace(/<(?=[A-Za-z!/?])/g, '&lt;');
