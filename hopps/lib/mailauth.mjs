// Who really sent a message. A From header is just text anyone can type, so mail that makes Hopps do
// something (App Review notices, GitHub notifications) must have exactly one From address AND a DMARC
// pass for its domain, stamped by YOUR mail server in Authentication-Results.

// The single address in a raw (undecoded) From header, or null when there isn't exactly one. Display
// names, quoted strings, comments and encoded words never count as the address.
export function singleAddress(raw) {
  let s = String(raw || '').replace(/=\?[^?\s]*\?[bq]\?[^?\s]*\?=/gi, ' ').replace(/"(?:\\.|[^"\\])*"/g, ' ');
  for (let prev = null; prev !== s;) { prev = s; s = s.replace(/\((?:\\.|[^()\\])*\)/g, ' '); }
  if (/["(),;:]/.test(s)) return null;
  const angles = s.match(/<[^<>]*>/g) || [];
  if (angles.length > 1) return null;
  let address = s.trim();
  if (angles.length) {
    const i = s.indexOf(angles[0]);
    if (s.slice(i + angles[0].length).trim() || /[<>@]/.test(s.slice(0, i))) return null;
    address = angles[0].slice(1, -1).trim();
  }
  return /^[\w.+=-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(address) ? address.toLowerCase() : null;
}

// Servers whose Authentication-Results are believed (the header's first word, or a subdomain of it).
// imap.authservIds sets them; iCloud Mail has a default. Anything else: none, so nothing verifies.
export function authservIds(cfg) {
  if (cfg.imap?.authservIds?.length) return cfg.imap.authservIds.map((x) => x.toLowerCase());
  return /(^|\.)mail\.me\.com$/i.test(cfg.imap?.host || '') ? ['icloud.com', 'mail.me.com'] : [];
}

// `results`: every Authentication-Results header, top to bottom. Your server adds its own above anything
// the sender wrote, so the first trusted one with a DMARC verdict decides, and a trusted-looking
// header that disagrees fails the message.
export function dmarcPass(results, domain, ids) {
  const verdicts = [];
  for (const header of results || []) {
    const text = String(header).replace(/\([^()]*\)/g, ' ');
    const server = text.split(';')[0].trim().split(/\s+/)[0].toLowerCase();
    if (!ids.some((id) => server === id || server.endsWith(`.${id}`))) continue;
    const m = /;\s*dmarc\s*=\s*([a-z]+)([^;]*)/i.exec(text);
    if (m) verdicts.push({ result: m[1].toLowerCase(), from: /header\.from\s*=\s*([\w.-]+)/i.exec(m[2])?.[1]?.toLowerCase() || null });
  }
  return verdicts.length > 0 && verdicts.every((v) => v.result === 'pass') && verdicts[0].from === domain;
}

// The sender's address if it can be believed, else null. `msg` comes from parseMessage.
export function verifiedSender(msg, ids) {
  const address = singleAddress(msg.fromRaw ?? msg.from);
  return address && dmarcPass(msg.authResults, address.split('@')[1], ids || []) ? address : null;
}

export const isAppleDomain = (address) => /@([a-z0-9-]+\.)*apple\.com$/.test(String(address || ''));
