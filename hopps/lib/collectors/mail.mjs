// Support inbox → tickets. Read-only IMAP (EXAMINE + BODY.PEEK) against iCloud Mail
// with an app-specific password from the keychain. Only messages that parse as a
// support email for one of your apps become tickets; everything else is ignored
// and never stored.
import { Imap, imapDate } from '../imap.mjs';
import { parseMessage } from '../mime.mjs';
import { parseSupportEmail, upsertTicket } from '../tickets.mjs';
import { authservIds, verifiedSender, isAppleDomain } from '../mailauth.mjs';
import { getSecret } from '../config.mjs';
import { kvGet, kvSet } from '../db.mjs';
import { isAuthRefusal, fingerprint, isPaused } from '../authguard.mjs';

const refusedKey = (user) => `imap-refused:${user}`;

export const meta = { name: 'mail', label: 'Support inbox', everyMinutes: 10 };

// The first 2 MB of a message is plenty for the text; the rest is attachments or an attack.
const WHOLE = 'BODY.PEEK[]<0.2000000>';
const JUNK = /junk|spam/i;

export async function needs({ cfg }) {
  if (!cfg.imap?.user) return 'imap.user not set (hopps setup mail)';
  const pw = await getSecret('imap-password');
  if (!pw) return 'IMAP app-specific password not in keychain (hopps setup mail)';
  // Never retry a password iCloud already refused: repeated failures lock the Apple Account.
  if (isPaused(kvGet(refusedKey(cfg.imap.user)), cfg.imap.user, pw)) return 'iCloud refused this app-specific password — paused, NOT retrying until it changes (hopps setup mail, then restart)';
  return null;
}

export async function collect({ cfg, apps, log }) {
  const im = new Imap({ host: cfg.imap.host, port: cfg.imap.port });
  await im.connect();
  try {
    const pw = await getSecret('imap-password');
    try {
      await im.login(cfg.imap.user, pw);
    } catch (e) {
      if (isAuthRefusal(e.message)) {
        kvSet(refusedKey(cfg.imap.user), fingerprint(cfg.imap.user, pw));
        throw new Error(`${e.message} — paused; the collector will not retry until the app-specific password changes`);
      }
      throw e;
    }
    let added = 0, scanned = 0;
    const ids = authservIds(cfg);
    const opts = { authservIds: ids, supportDomains: cfg.imap.supportDomains || [], ownAddresses: [cfg.imap.user, ...(cfg.imap.ownAddresses || [])].filter(Boolean) };
    // You archive mail, so watch Archive too; missing folders are skipped. Junk is off unless you add it:
    // every ticket costs an AI triage pass.
    for (const box of [...new Set([].concat(cfg.imap.mailbox || 'INBOX', cfg.imap.extraMailboxes || ['Archive']))]) {
      let uidValidity;
      try { ({ uidValidity } = await im.examine(box)); } catch { continue; }
      const stateKey = `imap:${cfg.imap.user}:${box}`;
      const state = JSON.parse(kvGet(stateKey) || '{}');
      const fresh = state.uidValidity !== uidValidity;
      const since = new Date(Date.now() - (cfg.imap.sinceDays || 60) * 86400_000);
      let uids = fresh ? await im.search(`SINCE ${imapDate(since)}`) : await im.search(`UID ${state.lastUid + 1}:*`);
      uids = uids.filter((u) => fresh || u > state.lastUid);
      let maxUid = fresh ? 0 : state.lastUid;
      for (let i = 0; i < uids.length; i += 100) {
        const chunk = uids.slice(i, i + 100);
        const heads = await im.fetch(chunk, 'BODY.PEEK[HEADER.FIELDS (SUBJECT TO FROM DATE MESSAGE-ID LIST-ID LIST-UNSUBSCRIBE PRECEDENCE AUTO-SUBMITTED AUTHENTICATION-RESULTS)]');
        const wanted = [];
        const appleReview = [];
        for (const h of heads) {
          maxUid = Math.max(maxUid, h.uid);
          scanned++;
          try {
            const meta = parseMessage(Buffer.concat([h.literals[0] || Buffer.alloc(0), Buffer.from('\r\n')]));
            if (parseSupportEmail({ ...meta, text: '' }, apps, { ...opts, bulk: meta.bulk })) wanted.push(h.uid);
            // App Review mail (if it reaches a watched mailbox): attach it to that app's open rejection.
            // Only from a proven Apple address, and never from Junk: its text reaches a model.
            else if (!JUNK.test(box) && /@[\w.-]*apple\.com/i.test(meta.from) && /review|submission|guideline|reject|issue/i.test(meta.subject)) {
              if (isAppleDomain(verifiedSender(meta, ids))) appleReview.push(h.uid);
              else log(`ignored mail claiming to be from Apple: no DMARC pass from a trusted server (imap.authservIds) — paste App Review's message on the Review page if it is real`);
            }
          } catch (e) { log(`skipped a message (uid ${h.uid}): ${e.message}`); }
        }
        for (const full of await im.fetch(appleReview, WHOLE)) {
          try {
            const msg = parseMessage(full.literals[0]);
            const hay = `${msg.subject}\n${msg.text}`.toLowerCase();
            const app = [...apps].sort((x, y) => y.name.length - x.name.length).find((x) => hay.includes(x.name.toLowerCase()));
            const { get: dbGet } = await import('../db.mjs');
            const cycle = app && dbGet(`SELECT id FROM review_cycles WHERE app = ? AND outcome = 'rejected' AND reason IS NULL ORDER BY submitted_at DESC LIMIT 1`, app.name);
            if (cycle) { const { attachReason } = await import('../review.mjs'); await attachReason(cycle.id, `${msg.subject}\n\n${msg.text}`, 'Apple email'); }
          } catch (e) { log(`skipped a message (uid ${full.uid}): ${e.message}`); }
        }
        for (const full of await im.fetch(wanted, WHOLE)) {
          try {
            const msg = parseMessage(full.literals[0]);
            const parsed = parseSupportEmail(msg, apps, { ...opts, bulk: msg.bulk });
            if (parsed && upsertTicket(msg, parsed)) added++;
          } catch (e) { log(`skipped a message (uid ${full.uid}): ${e.message}`); }
        }
      }
      kvSet(stateKey, JSON.stringify({ uidValidity, lastUid: maxUid }));
    }
    // App Store Connect's no-reply mail, from every mailbox it might be filed in.
    let apple = 0;
    const { applyAppleEmail } = await import('../review.mjs');
    for (const box of cfg.imap.appleMailboxes || ['INBOX', 'Archive', 'Deleted Messages']) {
      try { await im.examine(box); } catch { continue; }
      const key = `imap-apple:${cfg.imap.user}:${box}`;
      const last = Number(kvGet(key) || 0);
      const uids = (await im.search(last ? `UID ${last + 1}:* FROM "no_reply@email.apple.com"` : `SINCE ${imapDate(new Date(Date.now() - 365 * 86400_000))} FROM "no_reply@email.apple.com"`)).filter((u) => u > last);
      let max = last;
      for (let i = 0; i < uids.length; i += 50) {
        for (const full of await im.fetch(uids.slice(i, i + 50), WHOLE)) {
          max = Math.max(max, full.uid);
          let msg;
          try { msg = parseMessage(full.literals[0]); } catch (e) { log(`skipped a message (uid ${full.uid}): ${e.message}`); continue; }
          if (verifiedSender(msg, ids) !== 'no_reply@email.apple.com') { log(`ignored App Store Connect mail (uid ${full.uid}): sender not proven by DMARC (imap.authservIds)`); continue; }
          if (await applyAppleEmail(msg, apps).catch((e) => { log(`apple mail: ${e.message}`); return null; })) apple++;
        }
      }
      if (max > last) kvSet(key, String(max));
    }
    return `${scanned} scanned · ${added} new tickets · ${apple} App Store Connect emails applied`;
  } finally {
    await im.logout();
  }
}
