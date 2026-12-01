// Levi — translation lint. The one localization bug class that CRASHES rather
// than merely reading badly is a mismatched format specifier, so the specifier
// check is the heart of this file; everything else guards quality.
//
// Specifier extraction order matters: match `%%` first, then positional/typed
// specifiers, then `${var}` interpolation tokens — so `%%` never half-matches
// as a stray `%` and `%lld` is one token, not `%l` + junk.
//
// What we compare is the ARGUMENT SIGNATURE, not the token spelling. `%@ %@`
// and `%1$@ %2$@` read the same two arguments as the same types and are the
// same string to printf; `%%` is an escaped literal and reads nothing at all.
// Comparing spellings flagged all three as mismatches, and the noise was not
// harmless: on one app it buried 3 real defects under 29 false alarms, and the
// real ones were dismissed as tool noise. Reordering placeholders is what a
// translator is SUPPOSED to do — the rule that matters is that every argument
// is still read, and read as the same type.

const APPLE_SPEC = /%%|%(?:\d+\$)?(?:\.\d+)?(?:hh?|ll?|[qztL])?[@dioxXuUfeEgGaAcsSpC]/g;
const DOLLAR_VAR = /\$\{[^}]+\}/g;

// The raw placeholder tokens in a string, sorted. Kept for callers that want
// to see the literal spellings; the lint compares formatArgs() instead.
export function formatSpecs(s) {
  const out = [...(String(s).match(APPLE_SPEC) || []), ...(String(s).match(DOLLAR_VAR) || [])];
  return out.sort();
}

// One printf token -> { index, type }, or null for `%%` and anything unparsed.
// Index is the explicit position (`%2$@`) when given, otherwise the running
// sequential position, which is exactly how printf itself assigns them.
function specArg(token, nextSequential) {
  if (token === '%%') return null;
  const m = /^%(?:(\d+)\$)?(?:\.\d+)?(hh?|ll?|[qztL])?([@dioxXuUfeEgGaAcsSpC])$/.exec(token);
  if (!m) return null;
  return { index: m[1] ? Number(m[1]) : nextSequential, type: (m[2] || '') + m[3] };
}

// The argument signature of a format string: one "index:type" entry per
// argument the string actually reads, ordered by index. Two strings with the
// same signature consume the same arguments as the same types, whatever order
// they print them in and however they spell the specifiers.
//
// An argument read twice at the same type is one entry (legal, and common when
// a translation needs to repeat a name). An argument read at two DIFFERENT
// types is a genuine defect and shows as `2:@|lld` so it can never compare
// equal to a sane signature.
export function formatArgs(s) {
  const byIndex = new Map();
  let sequential = 0;
  for (const token of String(s).match(APPLE_SPEC) || []) {
    const arg = specArg(token, sequential + 1);
    if (!arg) continue;
    if (!/^%\d+\$/.test(token)) sequential += 1;
    const seen = byIndex.get(arg.index);
    byIndex.set(arg.index, seen && seen !== arg.type ? `${seen}|${arg.type}` : arg.type);
  }
  const specs = [...byIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, type]) => `${index}:${type}`);
  // `${var}` interpolation has no positions — compare it as a plain sorted set.
  return [...specs, ...(String(s).match(DOLLAR_VAR) || []).sort()];
}

// True when a string has no translatable content: only placeholders,
// punctuation, whitespace, and digits ("%@ · %lld", "#", "—").
export function isUntranslatable(s) {
  const stripped = String(s).replace(APPLE_SPEC, '').replace(DOLLAR_VAR, '');
  return !/\p{L}/u.test(stripped);
}

// An Android value is written into strings.xml as raw resource text, so a translation must not be
// able to add markup: a `</string><string name="…">` would define another resource. Only tags the
// source has (each no more often), properly nested; every `&` an entity.
const XML_TAG = /<\/?[A-Za-z_][^<>]*>/g;
const CDATA = /^\s*<!\[CDATA\[((?:(?!\]\]>)[\s\S])*)\]\]>\s*$/;

export function androidMarkupProblem(source, translation) {
  const tr = String(translation);
  if (CDATA.test(tr)) return CDATA.test(String(source)) ? null : 'adds a CDATA section the source does not have';
  const allowed = new Map();
  for (const t of String(source).match(XML_TAG) || []) allowed.set(t, (allowed.get(t) || 0) + 1);
  const open = [];
  for (const t of tr.match(XML_TAG) || []) {
    if (!allowed.get(t)) return `adds markup the source does not have: ${t.slice(0, 60)}`;
    allowed.set(t, allowed.get(t) - 1);
    const name = /^<\/?([^\s/>]+)/.exec(t)[1];
    if (t.startsWith('</')) { if (open.pop() !== name) return `unbalanced markup at ${t}`; }
    else if (!t.endsWith('/>')) open.push(name);
  }
  if (open.length) return `unclosed markup: <${open.at(-1)}>`;
  const text = tr.replace(XML_TAG, '');
  if (text.includes('<')) return 'bare "<" (write &lt;)';
  if (text.includes(']]>')) return 'bare "]]>"';
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(text)) return 'bare "&" (write &amp;)';
  return null;
}

// A store field is written under a `## field` heading, so a translation holding such a line would
// start another field (a different support_url, say) in the file Rocket pushes.
export const hasSectionHeading = (s) => /^##\s+[a-z0-9_]+\s*$/im.test(String(s));

// Lint one source/translation pair. Returns { problems, notes }:
//   problems — ship-blockers (specifier mismatch, over cap, unescaped quote)
//   notes    — advisories a human should glance at (identical-to-source, …)
export function lintUnit(source, translation, {
  glossary, field = null, max = null, style = 'apple', locale = null, expansion = null,
} = {}) {
  const problems = [];
  const notes = [];
  const src = String(source ?? ''), tr = String(translation ?? '');

  if (!tr.trim() && src.trim()) { problems.push('translation is empty'); return { problems, notes }; }

  const a = formatArgs(src), b = formatArgs(tr);
  if (a.join(',') !== b.join(',')) {
    problems.push(`format arguments differ: source [${a.join(' ')}] vs translation [${b.join(' ')}]`);
  }

  const bullets = (s) => (s.match(/^\s*•/gm) || []).length;
  if (bullets(src) !== bullets(tr)) problems.push(`bullet count differs: ${bullets(src)} vs ${bullets(tr)}`);

  if (max && tr.length > max) problems.push(`${tr.length} chars, cap ${max}`);
  if (field && hasSectionHeading(tr)) problems.push('translation contains a "## field" heading line');
  if (style === 'android') {
    const markup = androidMarkupProblem(src, tr);
    if (markup) problems.push(markup);
  }

  // The model sometimes "quotes" its answer — a wrapper the source never had.
  if (/^["“”].*["“”]$/s.test(tr.trim()) && !/^["“”].*["“”]$/s.test(src.trim()) && src.trim().length > 2) {
    problems.push('translation is wrapped in quotes the source does not have');
  }
  if (/^```/m.test(tr)) problems.push('translation contains a markdown fence');

  // Android resource values: a bare apostrophe breaks aapt at build time.
  if (style === 'android' && /(?<!\\)'/.test(tr)) {
    problems.push("unescaped apostrophe (Android strings need \\')");
  }

  // Identical output usually means the model no-op'd — except where identical
  // is CORRECT: the app name, a standalone glossary term, a placeholder-only
  // string, or a short label that simply is the same word ("OK", "Wi-Fi").
  const brandExempt = field === 'name'
    || (glossary?.neverTranslate || []).some((t) => t.toLowerCase() === src.trim().toLowerCase());
  if (!brandExempt && !isUntranslatable(src) && tr.trim() === src.trim()) {
    if (src.trim().length > 12 && /\s/.test(src.trim())) notes.push('identical to the English source — verify this is intentional');
  }

  // Long-language advisory for tightly-capped fields (store subtitles etc.).
  if (expansion && max && max <= 200 && tr.length > max * 0.9) {
    notes.push(`${tr.length}/${max} chars in a language that runs ~${Math.round((expansion - 1) * 100)}% long — close to the cap`);
  }

  return { problems, notes };
}
