// Just enough MIME to read a support email: headers, encoded-words,
// multipart walking, base64 / quoted-printable, charsets. Picks text/plain,
// falling back to de-tagged text/html.

function decodeBytes(bytes, charset = 'utf-8') {
  try { return new TextDecoder(charset.toLowerCase().replace(/^(us-ascii|ascii)$/, 'utf-8')).decode(bytes); }
  catch { return new TextDecoder('utf-8').decode(bytes); }
}

function qp(str) {
  const s = str.replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-F]{2}$/i.test(s.substr(i + 1, 2))) { out.push(parseInt(s.substr(i + 1, 2), 16)); i += 2; }
    else out.push(...Buffer.from(s[i], 'latin1'));
  }
  return Buffer.from(out);
}

export function decodeWords(s) {
  return String(s || '').replace(/=\?([^?]+)\?([QBqb])\?([^?]*)\?=(\s+(?==\?))?/g, (_, cs, enc, txt) => {
    const bytes = enc.toUpperCase() === 'B' ? Buffer.from(txt, 'base64') : qp(txt.replace(/_/g, ' '));
    return decodeBytes(bytes, cs);
  });
}

export function parseHeaders(raw) {
  const h = {};
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    h[k] = h[k] ? `${h[k]}, ${v}` : v;
  }
  return h;
}

function param(value, name) {
  const m = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(value || '');
  return m ? (m[1] ?? m[2]) : null;
}

// Raw 8-bit headers are almost always UTF-8 today; fall back to latin1 if not.
function headerText(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return Buffer.from(bytes).toString('latin1'); }
}

function splitMessage(buf) {
  const s = buf.toString('latin1'); // 1 char = 1 byte, so indexes are byte offsets
  let i = s.indexOf('\r\n\r\n'), sep = 4;
  if (i < 0) { i = s.indexOf('\n\n'); sep = 2; }
  if (i < 0) return { headers: parseHeaders(headerText(buf)), body: Buffer.alloc(0) };
  return { headers: parseHeaders(headerText(buf.subarray(0, i))), body: buf.subarray(i + sep) };
}

function bodyText(headers, body) {
  const cte = (headers['content-transfer-encoding'] || '').toLowerCase();
  const cs = param(headers['content-type'], 'charset') || 'utf-8';
  let bytes = body;
  if (cte === 'base64') bytes = Buffer.from(body.toString('latin1').replace(/\s+/g, ''), 'base64');
  else if (cte === 'quoted-printable') bytes = qp(body.toString('latin1'));
  return decodeBytes(bytes, cs);
}

// Limits on what one message can cost: anyone can send one.
const MAX_DEPTH = 10, MAX_PARTS = 200, MAX_HTML = 200_000, MAX_TEXT = 100_000;

function walk(buf, found, depth = 0) {
  if (depth > MAX_DEPTH || (found.parts = (found.parts || 0) + 1) > MAX_PARTS) return;
  const { headers, body } = splitMessage(buf);
  const ct = (headers['content-type'] || 'text/plain').toLowerCase();
  if (ct.startsWith('multipart/')) {
    const b = param(headers['content-type'], 'boundary');
    if (!b) return;
    const s = body.toString('latin1');
    for (const part of s.split(`--${b}`, MAX_PARTS + 1).slice(1)) {
      if (part.startsWith('--')) break;
      walk(Buffer.from(part.replace(/^\r?\n/, ''), 'latin1'), found, depth + 1);
    }
  } else if (ct.startsWith('text/plain') && found.plain == null && !/attachment/i.test(headers['content-disposition'] || '')) {
    found.plain = bodyText(headers, body);
  } else if (ct.startsWith('text/html') && found.html == null) {
    found.html = bodyText(headers, body);
  }
}

// Style blocks are cut by position: a lazy regex over many unclosed "<style" takes quadratic time.
function dropStyles(h) {
  const [head, ...rest] = h.split(/<style/i);
  return head + rest.map((part) => { const end = part.search(/<\/style>/i); return end < 0 ? '' : part.slice(end + 8); }).join('');
}
// Tag removal repeats until nothing changes, so "<<b>b>" cannot leave a tag behind.
function dropTags(h) {
  for (let prev; prev !== h;) { prev = h; h = h.replace(/<[^<>]*>/g, ''); }
  return h;
}
const stripHtml = (h) => dropTags(dropStyles(h.slice(0, MAX_HTML)).replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n'))
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// Every Authentication-Results header on its own, top to bottom (parseHeaders joins repeats).
function authResultsOf(buf) {
  const head = buf.toString('latin1').split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
  return head.split(/\r?\n/).filter((l) => /^authentication-results:/i.test(l)).map((l) => l.slice(l.indexOf(':') + 1).trim());
}

const isoDate = (s) => { const d = new Date(s || NaN); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };

export function parseMessage(buf) {
  const { headers } = splitMessage(buf);
  const found = {};
  walk(buf, found);
  return {
    subject: decodeWords(headers.subject),
    from: decodeWords(headers.from),
    fromRaw: headers.from || '',
    authResults: authResultsOf(buf),
    to: decodeWords(headers.to),
    date: isoDate(headers.date), // a made-up Date header must not stop mail collection
    messageId: headers['message-id'] || null,
    inReplyTo: headers['in-reply-to'] || null,
    // Bulk / automated mail markers (mailing lists, newsletters, auto-replies).
    bulk: Boolean(headers['list-id'] || headers['list-unsubscribe'] || /bulk|list|junk/i.test(headers.precedence || '') || /^auto-/i.test(headers['auto-submitted'] || '')),
    text: (found.plain ?? (found.html ? stripHtml(found.html) : '')).slice(0, MAX_TEXT).replace(/\r\n/g, '\n').trim(),
  };
}
