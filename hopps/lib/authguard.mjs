// Stop hammering a login that was already refused. Apple locks an Apple Account after repeated
// failed sign-ins, and every Hopps node retries its collectors on a timer — a revoked
// app-specific password (changing the account password revokes them all) would otherwise mean
// failed IMAP logins every few minutes, from every node, until the account locks.
// Rule: one refusal per distinct password. The refused password's fingerprint is remembered and
// the collector stays paused until the stored secret changes (`hopps setup mail`, or a new value
// in the keychain / secrets.json followed by a restart).
import { createHash, scryptSync, timingSafeEqual } from 'node:crypto';

// A server that answered and said no — not a dropped connection or a timeout (those retry as usual).
const REFUSED = /^IMAP: \S+ (NO|BAD)\b|AUTHENTICATIONFAILED|invalid credentials|authentication failed|login failed/i;

// ...except a NO that says the trouble is on the server's side (RFC 5530 response codes). Taken as a
// refusal, one such outage paused a working password for good.
const TEMPORARY = /^IMAP: \S+ NO \[(UNAVAILABLE|INUSE|SERVERBUG|LIMIT)\]/i;

export const isAuthRefusal = (message) => { const m = String(message || ''); return REFUSED.test(m) && !TEMPORARY.test(m); };

// The remembered value is derived from a password, so it is made with a slow, salted key derivation
// (scrypt): a copy of the store cannot be used to guess passwords quickly. The per-user salt is fixed
// so the same refused password always yields the same value to compare against.
const PREFIX = 's1:';
export const fingerprint = (user, secret) => PREFIX + scryptSync(String(secret), `hopps-authguard\0${user}`, 24).toString('hex');

// Values recorded before scrypt (24 hex chars of a salted SHA-256) still pause the collector, so an
// upgrade does not resume retries against a refused password. They are replaced on the next refusal.
const legacyFingerprint = (user, secret) => createHash('sha256').update(`hopps-authguard\0${user}\0${secret}`).digest('hex').slice(0, 24);

const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// True while `secret` is the exact value the server already refused for `user`.
export const isPaused = (recorded, user, secret) => {
  if (!recorded) return false;
  const rec = String(recorded);
  return same(rec, rec.startsWith(PREFIX) ? fingerprint(user, secret) : legacyFingerprint(user, secret));
};
