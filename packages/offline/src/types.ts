import type { AuthorizationRequest, RolebookPolicy } from "@rolebook/core";

/** The closed set of reasons a bundle, lease, or issuance produced no decision. */
export type OfflineFailure =
	| "malformed_bundle"
	| "unsupported_profile"
	| "trust_unavailable"
	| "signature_invalid"
	| "audience_mismatch"
	| "scope_mismatch"
	| "not_yet_valid"
	| "expired"
	| "clock_unqualified"
	| "rollback_detected"
	| "issuer_equivocation"
	| "state_unavailable"
	| "trust_changed"
	| "host_not_qualified"
	| "incomplete_snapshot"
	| "policy_rejected"
	| "policy_digest_mismatch"
	| "internal_fault";

/** `ui_hint` is an observational, non-enforcing result; `enforcement` needs a qualified host. */
export type VerifyMode = "ui_hint" | "enforcement";

/** One anti-rollback slot: the trust namespace plus the derived exact-check key. */
export type Slot = Readonly<{
	issuer: string;
	authorityScope: string;
	audience: string;
	snapshotKey: string;
}>;

/** One trust-lease slot: the issuer/scope/audience namespace. */
export type LeaseSlot = Omit<Slot, "snapshotKey">;

/** A clock reading: central time and its non-negative uncertainty, both in milliseconds. */
export type ClockReading = Readonly<{ nowMs: number; uncertaintyMs: number }>;

/** The durable floor of the installed root-signed lease. */
export type LeaseFloor = Readonly<{
	leaseRevision: number;
	/** Lowercase hex SHA-256 of the lease's exact decoded payload bytes. */
	leasePayloadSha256: string;
	leaseId: string;
	authorityEpoch: number;
}>;

/** Durable per-slot anti-rollback state. */
export interface AntiRollbackStateV1 {
	readonly highestEpoch: number;
	readonly highestSequence: number;
	readonly bundleId: string;
	readonly payloadSha256: string;
	readonly leaseId: string;
	readonly leaseRevision: number;
	readonly updatedAtMs: number;
}

/**
 * What the trusted state provider returns: the exact compact bytes of the installed lease, the
 * SHA-256 of those bytes, its floor, the lease slot's high-water time and, when a snapshot key was
 * requested, that slot's state. The verifier re-verifies the lease bytes under the configured root
 * on every read.
 */
export type TrustedState = Readonly<{
	leaseJws: Uint8Array;
	leaseDigest: string;
	floor: LeaseFloor;
	/**
	 * The largest `updatedAtMs` ever finalized for any snapshot key of this lease slot (its
	 * issuer, authority scope and audience), or 0 before the first finalization. It never moves
	 * backwards, a lease installation keeps it, and every read returns it. A clock whose latest
	 * possible time is below it is `clock_unqualified` for every bundle of the namespace, so a
	 * rewound clock cannot revive an expired bundle under a snapshot key it never finalized.
	 *
	 * Migration of existing stores: initialize `highWaterMs` to `max(updatedAtMs)` across all
	 * existing slots for that lease slot (`0` only when no slots exist), never to `0` on a store
	 * that already holds finalized slots.
	 */
	highWaterMs: number;
	slot: AntiRollbackStateV1 | undefined;
}>;

/** Caller-supplied issuance metadata. Profiles, digests, epoch, sequence and keys are not. */
export type IssuerMetadata = Readonly<{
	issuer: string;
	authorityScope: string;
	audience: string;
	issuedAtMs: number;
	notBeforeMs: number;
	expiresAtMs: number;
	observedAtMs: number;
	maxFactAgeMs: number;
}>;

/**
 * A host clock. It returns `undefined` when it cannot vouch for the time (lost anchor, reboot).
 * The package never decides that a clock is qualified; the deployment owner does.
 */
export interface QualifiedClock {
	now(): ClockReading | undefined;
}

/**
 * The durable, rollback-resistant trust state of one deployment. This package ships no
 * implementation: an enforcement-qualified store is a reviewed host adapter. Every method must be
 * atomic and serialized with the others for the same lease slot.
 */
export interface TrustedStateStore {
	read(
		slot: LeaseSlot,
		snapshotKey?: string,
	): Promise<TrustedState | "missing_bootstrap" | "state_lost">;
	/**
	 * Atomically compare `expectedLease`, `expectedSlot`, and the lease slot's current
	 * `highWaterMs === expectedHighWaterMs` (returning `"conflict"` if either the slot or
	 * `highWaterMs` moved concurrently). When applied: store `nextSlot` and raise the lease slot's
	 * `highWaterMs` to `Math.max(expectedHighWaterMs, nextSlot.updatedAtMs)`.
	 */
	finalize(
		slot: Slot,
		expectedLease: LeaseFloor,
		expectedSlot: AntiRollbackStateV1 | undefined,
		nextSlot: AntiRollbackStateV1,
		expectedHighWaterMs: number,
	): Promise<"applied" | "changed" | "conflict" | "capacity_exhausted" | "state_lost">;
	installLease(
		slot: LeaseSlot,
		next: LeaseFloor,
		compactRootJws: Uint8Array,
	): Promise<
		"installed" | "unchanged" | "rollback_detected" | "issuer_equivocation" | "state_lost"
	>;
}

/** A configured root of trust: one root key bound to exactly one namespace. */
export type OfflineRoot = Readonly<{
	rootId: string;
	kid: string;
	/** The raw 32-byte Ed25519 public key. */
	publicKey: Uint8Array;
	issuer: string;
	authorityScope: string;
	audience: string;
}>;

/** Strict Ed25519 verification of a raw 64-byte signature under a raw 32-byte public key. */
export interface OfflineVerifyCrypto {
	verify(key32: Uint8Array, message: Uint8Array, signature64: Uint8Array): Promise<boolean>;
}

/** The issuer's crypto: verification plus signing with the configured private signing key. */
export interface OfflineIssuerCrypto extends OfflineVerifyCrypto {
	sign(message: Uint8Array): Promise<Uint8Array>;
}

interface VerifyConfigBase {
	readonly roots: readonly OfflineRoot[];
	readonly clock: QualifiedClock;
	readonly state: TrustedStateStore;
	readonly crypto: OfflineVerifyCrypto;
}

/** Verifier configuration. Qualification is a deployment-owner assertion, not a request bit. */
export type VerifyConfig =
	| (VerifyConfigBase & { readonly qualification: "ui_only" })
	| (VerifyConfigBase & {
			readonly qualification: "enforcement_qualified";
			/** The reviewed host evidence record that supports the enforcement claim. */
			readonly hostQualificationId: string;
	  });

export interface VerifyOptions {
	readonly mode: VerifyMode;
	readonly rootId: string;
	readonly expectedIssuer: string;
	readonly expectedAudience: string;
	readonly expectedScope: string;
}

export type OfflineResult =
	| {
			readonly kind: "decision";
			readonly mode: VerifyMode;
			readonly allowed: boolean;
			readonly code: "ALLOWED" | "EXPLICIT_DENY" | "NOT_GRANTED";
			readonly policyDigest: string;
			readonly bundleId: string;
	  }
	| {
			readonly kind: "no_decision";
			readonly mode: VerifyMode;
			readonly reason: OfflineFailure;
			readonly bundleId?: string;
	  };

export type InstallResult =
	| { readonly kind: "installed" | "unchanged" }
	| { readonly kind: "no_decision"; readonly reason: OfflineFailure };

export interface OfflineVerifier {
	verifySnapshot(compactJws: Uint8Array, options: VerifyOptions): Promise<OfflineResult>;
	installTrustLease(compactJws: Uint8Array): Promise<InstallResult>;
}

export type SequenceReservation =
	| { readonly kind: "reserved"; readonly authorityEpoch: number; readonly sequence: number }
	| {
			readonly kind: "no_decision";
			readonly reason: "trust_changed" | "state_unavailable" | "incomplete_snapshot";
	  };

/**
 * The issuer's durable, atomic sequence and observation-floor allocator, shared by every issuer
 * replica. An in-memory counter does not qualify.
 */
export interface SequenceAllocator {
	reserve(
		slot: Slot,
		expectedLease: LeaseFloor,
		observedAtMs: number,
		snapshotContentSha256: string,
	): Promise<SequenceReservation>;
}

export interface IssuerConfig {
	readonly root: OfflineRoot;
	readonly clock: QualifiedClock;
	readonly state: Pick<TrustedStateStore, "read">;
	readonly crypto: OfflineIssuerCrypto;
	readonly randomBytes: (length: number) => Uint8Array;
	readonly signingKid: string;
	readonly modelId: string;
	readonly policyGeneration: string;
	readonly sequenceAllocator: SequenceAllocator;
}

export type IssueResult =
	| { readonly kind: "issued"; readonly bytes: Uint8Array }
	| { readonly kind: "no_decision"; readonly reason: OfflineFailure };

export interface OfflineIssuer {
	issue(snapshotP1Json: Uint8Array, metadata: IssuerMetadata): Promise<IssueResult>;
}

/** The signed exact Core check input. */
export type OfflineCoreSnapshotV1 = Readonly<{
	policy: RolebookPolicy;
	binding: Pick<AuthorizationRequest, "subject" | "principals" | "assignments" | "context">;
	resource: AuthorizationRequest["resource"];
	request: Pick<AuthorizationRequest, "permission" | "field">;
}>;

/** The bundle payload, for documentation; the verifier admits only the exact signed bytes. */
export interface OfflineSnapshotV1 {
	readonly kind: "rolebook/offline-snapshot/v1";
	readonly bundleId: string;
	readonly issuer: string;
	readonly authorityScope: string;
	readonly audience: string;
	readonly issuedAtMs: number;
	readonly notBeforeMs: number;
	readonly expiresAtMs: number;
	readonly authorityEpoch: number;
	readonly snapshotKey: string;
	readonly sequence: number;
	readonly semanticProfile: "rolebook/core-v4";
	readonly scalarProfile: "rolebook/scalars-p1/v1";
	readonly modelId: string;
	readonly policyGeneration: string;
	readonly policyDigest: string;
	readonly observedAtMs: number;
	readonly maxFactAgeMs: number;
	readonly providerManifestId: string;
	readonly providerManifestDigest: string;
	readonly snapshot: OfflineCoreSnapshotV1;
}

export type ProviderManifestClass =
	| "subject"
	| "principals"
	| "assignments"
	| "resource"
	| "ancestors"
	| "resource_attributes"
	| "context";

export interface ProviderManifestV1 {
	readonly id: string;
	readonly maxFactAgeMs: number;
	readonly required: readonly {
		readonly class: ProviderManifestClass;
		readonly paths: readonly string[];
	}[];
	readonly optional: readonly {
		readonly class: ProviderManifestClass;
		readonly paths: readonly string[];
	}[];
}

/** The root-signed trust lease payload, for documentation. */
export interface OfflineTrustLeaseV1 {
	readonly kind: "rolebook/offline-trust-lease/v1";
	readonly leaseId: string;
	readonly issuer: string;
	readonly authorityScope: string;
	readonly audience: string;
	readonly issuedAtMs: number;
	readonly notBeforeMs: number;
	readonly expiresAtMs: number;
	readonly leaseRevision: number;
	readonly authorityEpoch: number;
	readonly providerManifest: ProviderManifestV1;
	readonly allowedPolicies: readonly {
		readonly modelId: string;
		readonly policyGeneration: string;
		readonly policyDigest: string;
	}[];
	readonly keys: readonly {
		readonly kid: string;
		readonly publicKey: string;
		readonly notBeforeMs: number;
		readonly expiresAtMs: number;
	}[];
}
