# 🦊 Knox methodology

Knox runs the **same fixed methodology** on every audit. This is the reproducible
core of "audit my crypto / E2E / auth" — the checklist a human reviewer walks,
encoded so each run covers the same ground and results are comparable over time.
It is threat-model-first: the model establishes *who the attacker is* and *what
must never leak* before reading a line of code, and every finding must tie back
to a concrete attacker + asset.

The domains (from [`lib/audit.mjs`](../lib/audit.mjs) `METHODOLOGY`):

## 1. Threat model
Establish attacker capabilities, trust boundaries, and crown-jewel assets
**before** reading code. Every finding must tie back to a concrete attacker + asset.

## 2. Authentication
Identity proofs, session/token lifecycle, replay + downgrade resistance,
credential rotation, multi-device auth, account recovery paths.

## 3. Authorization
Access-control checks at every boundary, privilege escalation, IDOR /
object-ownership, confused-deputy, missing server-side enforcement, revocation.

## 4. Cryptography & key management
Primitive + mode choice, nonce/IV uniqueness, AEAD usage, KDF/salt, forward
secrecy + post-compromise security, key generation / storage / rotation /
destruction, constant-time comparisons, downgrade + confused-primitive attacks,
custom-crypto correctness. **Novel crypto is flagged for specialist review, not
certified.**

## 5. Input validation & injection
Untrusted input at every entry point; SQL / command / path / template /
deserialization injection; parser + length/bounds handling; canonicalization
(Unicode NFC/NFD, path traversal).

## 6. Secrets & credential handling
Hard-coded keys/tokens, secrets in logs/errors/URLs/telemetry, secrets in source
or fixtures, key material lingering in memory, env/keychain hygiene.

## 7. Data at rest
Encryption of stored data, keychain/keystore usage, file permissions, backup
exposure, plaintext caches, secure-erase.

## 8. Data in transit
TLS / cert pinning, E2E encryption correctness, metadata leakage, **relay/proxy
blindness** (a relay must never see plaintext or keys), MITM + replay.

## 9. Memory & serialization safety
Buffer/bounds handling, `unsafe` blocks (Rust `unsafe` / FFI), integer overflow,
use-after-free, unchecked deserialization, resource exhaustion / DoS.

## 10. Dependency & supply chain
Vulnerable/outdated deps, unpinned versions, typosquat risk, build-script trust,
transitive crypto libs, native/FFI boundary trust.

## 11. Platform-specific
- **Mobile:** keychain/keystore, permissions, app-group/entitlement leakage, IPC,
  pasteboard, secure enclave.
- **Web:** CSP, CORS, cookies, XSS.
- **Native/FFI:** memory ownership across the boundary, panic/exception safety.

## 12. Business logic & abuse
State-machine flaws, race conditions / TOCTOU, **absence-as-deletion +
data-loss hazards**, quota/rate abuse, spoofing of trusted roles,
self-authenticating discovery integrity.

---

## Accepted risks

A project's `acceptedRisks` are folded into the mission as *"DO NOT re-report
these — they are intentional."* This keeps audits signal-rich: Knox won't
re-flag an untrusted-by-design relay every run. Be specific in the `note` so the
model can tell an intentional decision from an actual regression.

## Output contract

The model returns a single JSON object: an executive `summary` plus a `findings`
array ranked most-severe first. An **empty array is valid and honest** — Knox
tells the model not to pad it. Knox enforces the schema, normalizes bad/missing
fields (recording them as "schema notes" in the report), and ranks by severity.
