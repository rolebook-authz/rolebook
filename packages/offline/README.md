# @rolebook/offline

Signed offline Core snapshot bundles, protocol `rolebook/offline-snapshot/v1`. An
issuer signs one **exact Core check input** (policy, binding, resource, permission and optional
field) as an Ed25519 JWS Compact bundle. A verifier authenticates it under a root-signed trust
lease, checks freshness and durable anti-rollback state, and evaluates the carried input with
Rolebook Core. Core is the only authorization evaluator; no external engine is used.

This package is a protocol implementation. It is **not** a qualified offline enforcement product:
it ships no store, no clock, no key custody and no host qualification. See
[What this does not provide](#what-this-does-not-provide).

```ts
import { createOfflineVerifier } from "@rolebook/offline";

const verifier = createOfflineVerifier({
  roots: [{ rootId, kid: rootKid, publicKey: rootKey32, issuer, authorityScope, audience }],
  clock,          // your QualifiedClock adapter
  state,          // your TrustedStateStore adapter
  crypto,         // your strict Ed25519 verify adapter
  qualification: "enforcement_qualified",
  hostQualificationId: "HQ-2026-017", // your reviewed host evidence record
});

const result = await verifier.verifySnapshot(bundleBytes, {
  mode: "enforcement",
  rootId,
  expectedIssuer: issuer,
  expectedAudience: audience,
  expectedScope: authorityScope,
});
if (result.kind === "decision" && result.allowed) {
  // ALLOWED for exactly the signed check. Not a write authorization, not one-time use.
}
```

## Public API

Only two constructors are exported, plus types:

- `createOfflineVerifier(config: VerifyConfig)` returns a frozen `{ verifySnapshot, installTrustLease }`.
- `createOfflineIssuer(config: IssuerConfig)` returns a frozen `{ issue }`.

Construction validates and copies the configuration and throws `TypeError` when it is invalid.
Every adapter method is captured once at construction; later mutation of the configuration
objects changes nothing. No method takes a per-call dependency, local policy, or caller facts.

`verifySnapshot` returns `{kind:"decision", mode, allowed, code, policyDigest, bundleId}` with
`code` one of `ALLOWED`, `EXPLICIT_DENY`, `NOT_GRANTED`, or `{kind:"no_decision", mode, reason}`
with the closed `OfflineFailure` reason. A no-decision is never a deny. A `bundleId` appears only
after the bundle's signature and payload schema were verified.

`installTrustLease(bytes)` returns `{kind:"installed"}`, `{kind:"unchanged"}`, or a no-decision.
`issue(snapshotP1Json, metadata)` returns `{kind:"issued", bytes}` or a no-decision.

## Trust adapters you must supply

All of these are trusted host adapters. The package defines their contracts; it does not and
cannot certify an implementation. A TypeScript interface is not a qualification.

| Adapter | Contract |
| --- | --- |
| `roots` | Immutable root registry. Each record binds one `rootId`, one root `kid` and one 32-byte Ed25519 key to exactly one issuer/scope/audience namespace. IDs, kids and namespaces are unique. Provisioned out of band. |
| `clock.now()` | `{nowMs, uncertaintyMs}` as safe integers, `0 <= uncertaintyMs <= 120000`, `nowMs - uncertaintyMs >= 0`, never decreasing within an operation, or `undefined` when it cannot vouch for time (lost anchor, reboot). A wall clock that can be set back does not qualify. |
| `state.read(slot, snapshotKey?)` | The exact compact bytes of the installed root-signed lease, their SHA-256, the lease floor, the lease slot's `highWaterMs` (the largest `updatedAtMs` ever finalized for any of its snapshot keys, 0 before the first; required — when migrating an existing store, initialize it to `max(updatedAtMs)` across all existing slots for that lease slot, never `0` if slots exist), and (when a snapshot key is asked for) that slot's anti-rollback state, or `"missing_bootstrap"` / `"state_lost"`. Must distinguish a never-seen key from a lost row through an authenticated state index. |
| `state.finalize(slot, expectedLease, expectedSlot, nextSlot, expectedHighWaterMs)` | One atomic compare-and-swap over the whole lease floor, the slot, and the lease slot's `highWaterMs` that, when applied, also raises `highWaterMs` to at least `nextSlot.updatedAtMs` (it never moves backwards; a lease installation keeps it): `"applied"`, `"changed"` (lease differs), `"conflict"` (slot or `highWaterMs` differs), `"capacity_exhausted"` (4,096 active keys per lease slot; no eviction), or `"state_lost"`. |
| `state.installLease(slot, floor, bytes)` | Atomically stores the exact verified lease bytes, floor and index together, comparing only validated integers and digests. It is not a second JSON/JOSE parser. |
| `crypto.verify(key32, message, signature64)` | Strict Ed25519 verification returning a boolean. |
| Issuer `crypto.sign(message)` | Signs with the configured private key for `signingKid`; returns 64 bytes. The issuer re-verifies every signature with the lease key before emission. |
| Issuer `randomBytes(16)` | A CSPRNG; the bundle ID is a random UUIDv4. |
| Issuer `sequenceAllocator.reserve(...)` | Durable, atomic sequence and observation-floor allocation shared by every issuer replica. Never reuses a coordinate; refuses older observations and same-time different content. An in-memory counter does not qualify. |

Any adapter throw, rejection or malformed return is a typed no-decision: storage faults are
`state_unavailable`, clock faults `clock_unqualified`, crypto and library faults `internal_fault`.

## UI hints versus enforcement

`qualification` is a deployment-owner assertion fixed at construction, not a request bit:

- `"ui_only"`: `mode:"enforcement"` returns `host_not_qualified` before parsing. `mode:"ui_hint"`
  runs every integrity, trust, schema, time and stored-rollback check and evaluates Core, but
  never writes state. Its result is labelled `mode:"ui_hint"` and is not an authorization.
- `"enforcement_qualified"` with a nonempty `hostQualificationId`: `mode:"enforcement"` also
  atomically finalizes the slot after Core, then checks time once more. The claim is only as good
  as the reviewed host evidence behind that ID.

UI hints still need a usable clock: absent or regressing time is `clock_unqualified`, never an
integrity-only allow. Missing or lost state is a no-decision in both modes; there is no
reset-and-accept path.

## Verification order

1. Framing: copied exact bytes, exactly three canonical unpadded base64url components (no
   whitespace or trailing newline), size caps, closed protected header
   `{alg:"EdDSA",kid,typ:"rolebook/offline-snapshot+jws",v:1}`, 64-byte signature.
2. Read the installed lease and re-verify it under the configured root on every read (digest of the
   exact bytes, framing, root signature, P1 payload, schema, namespace, floor). Verify the bundle
   signature with the lease key for its `kid`. The bundle signer cannot supply a lease.
3. P1 payload and closed schema; issuer/audience/scope; profiles; derived `snapshotKey`; lease
   epoch and key/lease horizon; provider manifest identity, fact age and required closure; compile
   the carried policy and compare its Core canonical digest; require an allowed policy triple.
4. Read the exact slot and apply the anti-rollback relation; qualified time checks. The clock's
   latest possible time must reach both the slot's `updatedAtMs` and the namespace `highWaterMs`,
   so a clock set back cannot revive an expired bundle under a key that was never finalized.
5. Core, exactly once. Core invalid-input codes are `incomplete_snapshot`; an internal-error
   notification is `internal_fault`, overriding any code.
6. Re-read state; the lease must be exactly the one used (else `trust_changed`); re-apply the slot
   relation and time; atomically finalize (enforcement only; one slot-conflict retry); check time
   again after finalization. Every check under a lease raises the same `highWaterMs`, so checks that
   run together conflict there without touching each other's slot. Such a conflict repeats this whole
   step without spending the slot-conflict retry, up to 128 attempts, then `state_unavailable`. A
   high-water the clock cannot reach is still `clock_unqualified`.

Admission limits (profile v1): compact bundle 1,400,000 bytes; decoded header 1,024; decoded
payload 1,048,576; P1 depth 64, 32,768 values, 8,192 members per object, 4,096 entries per array,
16,384 UTF-8 bytes per string. Lease: compact 96,000, payload 65,536. All JSON at every boundary
is parsed by the shared `@rolebook/scalars-p1` scanner; there is no second parser.

## What this does not provide

- **No immediate disconnected revocation.** A revoked or compromised signer stays usable until a
  newer root-signed lease is durably installed, bounded by the lease/key horizon (at most 7 days),
  bundle expiry (at most 24 hours) and fact freshness. Reconnection helps only after installation.
- **No proof of fact completeness.** The provider manifest makes a signed snapshot carry the
  declared structural members and fact paths. It cannot prove that the issuer included every real
  assignment, principal, ancestor or deny; that is the qualified provider's obligation. A
  compromised issuer can falsify facts and timestamps within its trust horizon.
- **No write authorization and no one-time use.** A decision is reusable within its validity. Any
  protected side effect needs a separate idempotency/use-record protocol.
- **No default secure provider.** No store, clock, allocator, key custody or qualification ships
  with this package; tests use explicitly labelled simulations.
- **No bootstrap or recovery.** Trust after state loss is restored only by out-of-band,
  root-authenticated provisioning of the store.

## Runtime

Node 24 or later, or Bun 1.4.3. The package imports `node:crypto` for SHA-256. Browsers are not
claimed. Ed25519 itself comes from your injected adapter.
