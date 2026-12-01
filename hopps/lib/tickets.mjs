// Support email → ticket. Understands an in-app "Send Feedback" mail template:
//   Subject: "<App> — <Bug Report|Feature Request|Question>" (suffix localized ×8)
//   Footer:  "——————————————" then an explainer line, then
//            app: <ver> (<build>) / system / device / language
// Also accepts mail sent straight to a per-app alias (<app-slug>@your-support-domain).
import { exec, get, now } from './db.mjs';
import { verifiedSender } from './mailauth.mjs';

// A thread keeps growing with every reply or comment; past this it stops.
const MAX_BODY = 60_000;

const KIND = [
  ['bug', /bug|fehler|bogue|error|problema|バグ|不具合|错误|錯誤|버그|오류|erro/i],
  ['feature', /feature|funktion|fonctionnalit|función|funcion|funzionalit|funcionalidade|機能|功能|기능|wunsch|demande/i],
  ['question', /question|frage|pregunta|domanda|pergunta|質問|问题|問題|질문/i],
];

export const slugOf = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export function matchApp(apps, s) {
  const t = String(s || '').trim().toLowerCase();
  return apps.find((a) => a.name.toLowerCase() === t)
    || apps.find((a) => (a.aliases || []).some((x) => x.toLowerCase() === t))
    || apps.find((a) => t.startsWith(a.name.toLowerCase()) || a.name.toLowerCase().startsWith(t) && t.length > 3)
    || null;
}

const REPLY_PREFIX = /^\s*((re|fwd?|aw|wg|tr|r|rv|sv|antw|回复|返信)\s*(\[\d+\])?\s*[:：]\s*)+/i;
const emailOf = (s) => (String(s || '').match(/[\w.+-]+@[\w.-]+\.\w+/) || [''])[0].toLowerCase();
// Store and service notices: App Store Connect / TestFlight (no_reply@email.apple.com,
// testflight_no_reply@…), Play Console, Microsoft, mailer daemons. None of them are a person
// asking for help, so they never become tickets (App Store mail is read by review.mjs instead).
export const isAutomatedSender = (from) => {
  const addr = emailOf(from);
  const [local = '', domain = ''] = addr.split('@');
  return /(^|[-_.])(no|do[-_.]?not)[-_.]?reply([-_.]|$)|^noreply|^notifications?$|^mailer-daemon$|^postmaster$|bounce|^news(letter)?$|^digest$|^marketing$|^updates?$/.test(local)
    || /(^|\.)(email\.apple\.com|insideapple\.apple\.com|itunes\.com)$/.test(domain);
};

// Drop the quoted history of a reply ("> …" lines and everything after "On … wrote:").
function stripQuoted(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (/^\s*(on .{4,200}wrote:|le .{4,200}a écrit\s*:|am .{4,200}schrieb .*:|el .{4,200}escribió:|-{2,} ?original message ?-{2,})\s*$/i.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

// opts: { supportDomains: ['example.com'], ownAddresses: ['me@…'], authservIds: ['icloud.com'] }
export function parseSupportEmail(msg, apps, opts = {}) {
  const own = (opts.ownAddresses || []).map((x) => x.toLowerCase());
  if (own.includes(emailOf(msg.from))) return null; // your own replies/sent mail
  // GitHub notifications thread onto tickets by repo and number, so the sender must be proven.
  const fromGithub = verifiedSender(msg, opts.authservIds) === 'notifications@github.com';
  if (!fromGithub && isAutomatedSender(msg.from)) return null;
  const rawSubject = String(msg.subject || '');
  const isReply = REPLY_PREFIX.test(rawSubject);
  const subject = rawSubject.replace(REPLY_PREFIX, '').trim();
  let app = null, kind = 'other';
  // Feedback template: "<App> — <Kind>" (em dash; en dash tolerated, never a bare hyphen)
  const m = /^(.+?)\s+[—–]\s+(.+)$/.exec(subject);
  if (m) {
    app = matchApp(apps, m[1]);
    if (app) kind = KIND.find(([, re]) => re.test(m[2]))?.[0] || 'other';
  }
  const domains = (opts.supportDomains || []).map((d) => d.toLowerCase());
  const toOwnDomain = (String(msg.to || '').match(/[\w.+-]+@[\w.-]+/g) || []).some((a) => domains.includes(a.toLowerCase().split('@')[1]));
  let threadId = null, source = 'email';
  if (!app) {
    // per-app alias on your own catch-all domain(s) only
    for (const addr of String(msg.to || '').match(/[\w.+-]+@[\w.-]+/g) || []) {
      const [local, domain] = addr.toLowerCase().split('@');
      if (!domains.includes(domain)) continue;
      app = apps.find((a) => slugOf(a.name) === local || slugOf(a.name).replace(/-/g, '') === local) || null;
      if (app) break;
    }
  }
  if (!app && fromGithub) {
    // GitHub issue/discussion on one of your app repos: "[owner/Repo] Title (Issue #3)".
    // Comments arrive as "Re: [owner/Repo] Title (Issue #3)" and thread onto the same ticket.
    const g = /^\[([\w.-]+)\/([\w.-]+)\]\s+(.+?)\s+\((Issue|Discussion) #(\d+)\)\s*$/i.exec(subject);
    if (g) {
      const repo = g[2].toLowerCase().replace(/[^a-z0-9]/g, '');
      app = apps.find((a) => slugOf(a.name).replace(/-/g, '') === repo || (a.aliases || []).some((x) => slugOf(x).replace(/-/g, '') === repo)) || null;
      if (app) {
        threadId = `gh:${g[1]}/${g[2]}#${g[5]}`.toLowerCase();
        source = 'github';
        kind = /feature|request|idea|suggest|could you add|support for|option to/i.test(g[3]) ? 'feature' : /bug|crash|broken|error|fail|doesn.?t work|not working|issue with/i.test(g[3]) ? 'bug' : 'question';
      }
    }
  }
  if (!app && toOwnDomain && !opts.bulk) {
    // A person writing to you directly about an app named in the subject, e.g.
    // "Can MyApp back up originals to a NAS?" — whole-word match, longest name first.
    // Mailing lists / bulk mail (List-Id, List-Unsubscribe, Precedence, Auto-Submitted) are excluded
    // by the caller (opts.bulk); triage marks anything irrelevant as spam.
    const subj = ` ${subject.toLowerCase()} `;
    const names = apps.flatMap((a) => [a.name, ...(a.aliases || [])].map((n) => ({ a, n: n.toLowerCase() }))).filter((x) => x.n.length >= 3).sort((x, y) => y.n.length - x.n.length);
    const hit = names.find(({ n }) => new RegExp(`(^|[^\\p{L}\\p{N}])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}\\p{N}]|$)`, 'u').test(subj));
    if (hit) {
      app = hit.a;
      source = 'direct';
      kind = /feature|could (it|you)|can (it|you)|is it possible|would (it|you)|support for|add /i.test(subject) ? 'question' : /bug|crash|broken|error|not working|doesn.?t work|problem/i.test(subject) ? 'bug' : 'question';
    }
  }
  if (!app) return null;

  const text = msg.text || '';
  // Diagnostics may sit inside the quoted original of a reply — read them unquoted.
  const unquoted = text.split('\n').map((l) => l.replace(/^\s*(>\s?)+/, '').replace(/^\s*[*•·-]\s+/, '').replace(/\*\*?/g, ''));
  const fi = unquoted.findIndex((l) => /^[—–-]{8,}\s*$/.test(l.trim()));
  const diag = {};
  if (fi >= 0) {
    const kv = unquoted.slice(fi + 1).filter((l) => /^[^:：]{1,24}[:：]\s*\S/.test(l)).slice(0, 4).map((l) => l.split(/[:：]\s*/).slice(1).join(': ').trim());
    [diag.appVersion, diag.system, diag.device, diag.language] = kv;
  }
  let body = isReply ? stripQuoted(text) : text;
  const bi = body.split('\n').findIndex((l) => /^[—–-]{8,}\s*$/.test(l.trim()));
  if (bi >= 0) body = body.split('\n').slice(0, bi).join('\n').trim();
  if (source === 'github') body = body.replace(/\n—\s*\nReply to this email directly[\s\S]*$/i, '').replace(/\nYou are receiving this because[\s\S]*$/i, '').trim();
  return { app: app.name, kind, body, subject, isReply, sender: emailOf(msg.from), threadId, source, ...diag };
}

export function upsertTicket(msg, parsed) {
  const id = msg.messageId || `${msg.date}|${msg.subject}`;
  if (get('SELECT 1 FROM tickets WHERE msgid = ? OR body LIKE ?', id, `%[msg:${id}]%`)) return false;
  // GitHub threads: one ticket per issue; every notification (opened, comments) attaches to it.
  if (parsed.threadId) {
    const t = get('SELECT id FROM tickets WHERE msgid = ?', parsed.threadId);
    if (t) {
      exec(`UPDATE tickets SET body = substr(body || ?, 1, ${MAX_BODY}), status = CASE WHEN status IN ('resolved','wontfix') THEN 'triaged' ELSE status END, updated = ? WHERE id = ?`,
        `\n\n——— ${parsed.isReply ? 'comment' : 'update'} ${msg.date ? msg.date.slice(0, 10) : ''} [msg:${id}] ———\n${parsed.body}`, now(), t.id);
      return 'threaded';
    }
    exec(`INSERT INTO tickets (msgid, app, kind, subject, from_addr, received, body, status, created, updated)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)`,
    parsed.threadId, parsed.app, parsed.kind, parsed.subject.replace(/^\[[^\]]+\]\s*/, ''), msg.from, msg.date || now(), `${parsed.body.slice(0, MAX_BODY - 500)}\n\n[msg:${id}]`, now(), now());
    return true;
  }
  if (parsed.isReply) {
    // Thread onto the open/recent ticket for the same app + subject + sender.
    const t = get(`SELECT id, status FROM tickets WHERE app = ? AND (subject = ? OR subject LIKE ?) AND from_addr LIKE ? ORDER BY id DESC LIMIT 1`,
      parsed.app, parsed.subject, `%${parsed.subject}`, `%${parsed.sender}%`);
    if (t) {
      exec(`UPDATE tickets SET body = substr(body || ?, 1, ${MAX_BODY}), status = CASE WHEN status IN ('resolved','wontfix') THEN 'triaged' ELSE status END, updated = ? WHERE id = ?`,
        `\n\n——— reply ${msg.date ? msg.date.slice(0, 10) : ''} [msg:${id}] ———\n${parsed.body}`, now(), t.id);
      return 'threaded';
    }
  }
  exec(`INSERT INTO tickets (msgid, app, kind, subject, from_addr, received, body, app_version, system, device, language, status, created, updated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)`,
  id, parsed.app, parsed.kind, parsed.subject, msg.from, msg.date || now(), parsed.body.slice(0, MAX_BODY), parsed.appVersion || null,
  parsed.system || null, parsed.device || null, parsed.language || null, now(), now());
  return true;
}
