// Stop hammering a login that was already refused. Apple locks an Apple Account after repeated
// failed sign-ins, and every Hopps node retries its collectors on a timer — a revoked
// app-specific password (changing the account password revokes them all) would otherwise mean
// failed IMAP logins every few minutes, from every node, until the account locks.
// Rule: one refusal per distinct password. The refused password's fingerprint is remembered and
// the collector stays paused until the stored secret changes (`hopps setup mail`, or a new value
// in the keychain / secrets.json followed by a restart).
import { createHash } from 'node:crypto';

// A server that answered and said no — not a dropped connection or a timeout (those retry as usual).
const REFUSED = /^IMAP: \S+ (NO|BAD)\b|AUTHENTICATIONFAILED|invalid credentials|authentication failed|login failed/i;

// ...except a NO that says the trouble is on the server's side (RFC 5530 response codes). Taken as a
// refusal, one such outage paused a working password for good.
const TEMPORARY = /^IMAP: \S+ NO \[(UNAVAILABLE|INUSE|SERVERBUG|LIMIT)\]/i;

export const isAuthRefusal = (message) => { const m = String(message || ''); return REFUSED.test(m) && !TEMPORARY.test(m); };

// Salted so the stored value is not a bare hash of the password.
export const fingerprint = (user, secret) => createHash('sha256').update(`hopps-authguard\0${user}\0${secret}`).digest('hex').slice(0, 24);

// True while `secret` is the exact value the server already refused for `user`.
export const isPaused = (recorded, user, secret) => Boolean(recorded) && recorded === fingerprint(user, secret);
