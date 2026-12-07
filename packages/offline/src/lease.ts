import { decodeBase64Url, hex, sameBytes, sha256Hex } from "./bytes.js";
import type { Root } from "./config.js";
import {
	IDENTIFIER,
	KID,
	LEASE_KIND,
	LEASE_PAYLOAD_MAX,
	MAX_ALLOWED_POLICIES,
	MAX_LEASE_KEYS,
	MAX_LEASE_LIFETIME_MS,
	SHA256_HEX,
	UUID,
} from "./constants.js";
import { verifySignature, type VerifyFn } from "./crypto.js";
import { refuse } from "./failure.js";
import {
	closedObject,
	isNonNegativeInteger,
	isPositiveInteger,
	matches,
	type P1Value,
	parseJson,
} from "./json.js";
import { decodeCompact, LEASE_FRAME } from "./jws.js";
import { type Manifest, parseManifest } from "./manifest.js";
import type { AntiRollbackStateV1, LeaseFloor, OfflineFailure } from "./types.js";

export interface LeaseKey {
	readonly kid: string;
	readonly publicKey: Uint8Array;
	readonly notBeforeMs: number;
	readonly expiresAtMs: number;
}

export interface AllowedPolicy {
	readonly modelId: string;
	readonly policyGeneration: string;
	readonly policyDigest: string;
}

export interface Lease {
	readonly leaseId: string;
	readonly issuer: string;
	readonly authorityScope: string;
	readonly audience: string;
	readonly issuedAtMs: number;
	readonly notBeforeMs: number;
	readonly expiresAtMs: number;
	readonly leaseRevision: number;
	readonly authorityEpoch: number;
	readonly manifest: Manifest;
	readonly allowedPolicies: readonly AllowedPolicy[];
	readonly keys: readonly LeaseKey[];
}

const LEASE_MEMBERS = [
	"kind",
	"leaseId",
	"issuer",
	"authorityScope",
	"audience",
	"issuedAtMs",
	"notBeforeMs",
	"expiresAtMs",
	"leaseRevision",
	"authorityEpoch",
	"providerManifest",
	"allowedPolicies",
	"keys",
];

function parseKeys(value: P1Value | undefined, fail: OfflineFailure): LeaseKey[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LEASE_KEYS) refuse(fail);
	const kids = new Set<string>();
	const publicKeys = new Set<string>();
	const keys: LeaseKey[] = [];
	for (const item of value) {
		const key = closedObject(item, ["kid", "publicKey", "notBeforeMs", "expiresAtMs"]);
		if (key === undefined || !matches(key.kid, KID) || kids.has(key.kid)) refuse(fail);
		const publicKey =
			typeof key.publicKey === "string" ? decodeBase64Url(key.publicKey) : undefined;
		if (publicKey?.length !== 32 || publicKeys.has(hex(publicKey))) refuse(fail);
		const { notBeforeMs, expiresAtMs } = key;
		if (!isNonNegativeInteger(notBeforeMs) || !isNonNegativeInteger(expiresAtMs)) refuse(fail);
		if (notBeforeMs >= expiresAtMs) refuse(fail);
		kids.add(key.kid);
		publicKeys.add(hex(publicKey));
		keys.push({ kid: key.kid, publicKey, notBeforeMs, expiresAtMs });
	}
	return keys;
}

function parseAllowedPolicies(value: P1Value | undefined, fail: OfflineFailure): AllowedPolicy[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ALLOWED_POLICIES)
		refuse(fail);
	const seen = new Set<string>();
	const out: AllowedPolicy[] = [];
	for (const item of value) {
		const triple = closedObject(item, ["modelId", "policyGeneration", "policyDigest"]);
		if (
			triple === undefined ||
			!matches(triple.modelId, IDENTIFIER) ||
			!matches(triple.policyGeneration, IDENTIFIER) ||
			!matches(triple.policyDigest, SHA256_HEX)
		)
			refuse(fail);
		const identity = `${triple.modelId}\u0000${triple.policyGeneration}\u0000${triple.policyDigest}`;
		if (seen.has(identity)) refuse(fail);
		seen.add(identity);
		out.push({
			modelId: triple.modelId,
			policyGeneration: triple.policyGeneration,
			policyDigest: triple.policyDigest,
		});
	}
	return out;
}

/** Validates the closed lease payload object and all of its invariants. */
export function parseLease(value: P1Value, fail: OfflineFailure): Lease {
	const lease = closedObject(value, LEASE_MEMBERS);
	if (lease === undefined || lease.kind !== LEASE_KIND || !matches(lease.leaseId, UUID))
		refuse(fail);
	const { issuer, authorityScope, audience } = lease;
	if (
		!matches(issuer, IDENTIFIER) ||
		!matches(authorityScope, IDENTIFIER) ||
		!matches(audience, IDENTIFIER)
	)
		refuse(fail);
	const { issuedAtMs, notBeforeMs, expiresAtMs, leaseRevision, authorityEpoch } = lease;
	if (
		!isNonNegativeInteger(issuedAtMs) ||
		!isNonNegativeInteger(notBeforeMs) ||
		!isNonNegativeInteger(expiresAtMs) ||
		!isPositiveInteger(leaseRevision) ||
		!isPositiveInteger(authorityEpoch)
	)
		refuse(fail);
	if (notBeforeMs > issuedAtMs || issuedAtMs >= expiresAtMs) refuse(fail);
	if (expiresAtMs - notBeforeMs > MAX_LEASE_LIFETIME_MS) refuse(fail);
	const manifest = parseManifest(lease.providerManifest, fail);
	const allowedPolicies = parseAllowedPolicies(lease.allowedPolicies, fail);
	const keys = parseKeys(lease.keys, fail);
	for (const key of keys)
		if (key.notBeforeMs < notBeforeMs || key.expiresAtMs > expiresAtMs) refuse(fail);
	return {
		leaseId: lease.leaseId,
		issuer,
		authorityScope,
		audience,
		issuedAtMs,
		notBeforeMs,
		expiresAtMs,
		leaseRevision,
		authorityEpoch,
		manifest,
		allowedPolicies,
		keys,
	};
}

/**
 * Binds a verified lease to the root that signed it: the lease namespace must be the root's
 * namespace, and no bundle key may reuse the root's kid or key bytes. For an installed lease every
 * mismatch is an integrity failure (`trust_unavailable`); for a lease being installed the
 * audience and scope mismatches keep their own reasons.
 */
export function bindLease(lease: Lease, root: Root, installed: boolean): void {
	if (lease.issuer !== root.issuer) refuse("trust_unavailable");
	if (lease.audience !== root.audience)
		refuse(installed ? "trust_unavailable" : "audience_mismatch");
	if (lease.authorityScope !== root.authorityScope)
		refuse(installed ? "trust_unavailable" : "scope_mismatch");
	for (const key of lease.keys)
		if (key.kid === root.kid || sameBytes(key.publicKey, root.publicKey))
			refuse("trust_unavailable");
}

/** A verified compact lease: its exact bytes' payload digest and the validated object. */
export interface VerifiedLease {
	readonly lease: Lease;
	readonly payloadSha256: string;
}

/**
 * Strict-decodes and root-verifies exact compact lease bytes under one configured root, then
 * derives the lease only from the verified P1 payload. `fail` is the reason for any structural
 * failure; a signature mismatch is always `signature_invalid`.
 */
export async function verifyLeaseBytes(
	bytes: Uint8Array,
	root: Root,
	verify: VerifyFn,
	fail: OfflineFailure,
): Promise<VerifiedLease> {
	const jws = decodeCompact(bytes, LEASE_FRAME, fail);
	if (jws.kid !== root.kid) refuse("trust_unavailable");
	if (!(await verifySignature(verify, root.publicKey, jws.signingInput, jws.signature)))
		refuse("signature_invalid");
	const lease = parseLease(parseJson(jws.payload, LEASE_PAYLOAD_MAX, fail), fail);
	bindLease(lease, root, fail === "trust_unavailable");
	return { lease, payloadSha256: sha256Hex(jws.payload) };
}

export function floorOf(verified: VerifiedLease): LeaseFloor {
	return {
		leaseRevision: verified.lease.leaseRevision,
		leasePayloadSha256: verified.payloadSha256,
		leaseId: verified.lease.leaseId,
		authorityEpoch: verified.lease.authorityEpoch,
	};
}

export function sameFloor(left: LeaseFloor, right: LeaseFloor): boolean {
	return (
		left.leaseRevision === right.leaseRevision &&
		left.leasePayloadSha256 === right.leasePayloadSha256 &&
		left.leaseId === right.leaseId &&
		left.authorityEpoch === right.authorityEpoch
	);
}

/** The trust established by one state read: the re-verified lease, its floor and the slot. */
export interface Trust {
	readonly lease: Lease;
	readonly floor: LeaseFloor;
	readonly leaseDigest: string;
	/** The lease slot's namespace-wide high-water time (`TrustedState.highWaterMs`). */
	readonly highWaterMs: number;
	readonly slot: AntiRollbackStateV1 | undefined;
}
