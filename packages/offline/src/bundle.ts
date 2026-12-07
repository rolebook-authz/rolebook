import {
	BUNDLE_KIND,
	IDENTIFIER,
	MAX_BUNDLE_LIFETIME_MS,
	MAX_FACT_AGE_MS,
	SCALAR_PROFILE,
	SEMANTIC_PROFILE,
	SHA256_HEX,
	UUID,
} from "./constants.js";
import { refuse } from "./failure.js";
import {
	closedObject,
	isNonNegativeInteger,
	isPositiveInteger,
	matches,
	type P1Value,
} from "./json.js";
import { parseSnapshot, type SnapshotParts } from "./snapshot.js";

export interface BundlePayload {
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
	readonly semanticProfile: string;
	readonly scalarProfile: string;
	readonly modelId: string;
	readonly policyGeneration: string;
	readonly policyDigest: string;
	readonly observedAtMs: number;
	readonly maxFactAgeMs: number;
	readonly providerManifestId: string;
	readonly providerManifestDigest: string;
	readonly snapshot: SnapshotParts;
}

export const PAYLOAD_MEMBERS = [
	"kind",
	"bundleId",
	"issuer",
	"authorityScope",
	"audience",
	"issuedAtMs",
	"notBeforeMs",
	"expiresAtMs",
	"authorityEpoch",
	"snapshotKey",
	"sequence",
	"semanticProfile",
	"scalarProfile",
	"modelId",
	"policyGeneration",
	"policyDigest",
	"observedAtMs",
	"maxFactAgeMs",
	"providerManifestId",
	"providerManifestDigest",
	"snapshot",
];

/** The bundle timestamp invariants; any violation is `malformed_bundle`. */
export function checkBundleTimes(times: {
	readonly issuedAtMs: number;
	readonly notBeforeMs: number;
	readonly expiresAtMs: number;
	readonly observedAtMs: number;
	readonly maxFactAgeMs: number;
}): void {
	if (times.notBeforeMs > times.issuedAtMs || times.issuedAtMs > times.expiresAtMs)
		refuse("malformed_bundle");
	if (times.expiresAtMs - times.notBeforeMs > MAX_BUNDLE_LIFETIME_MS) refuse("malformed_bundle");
	if (times.observedAtMs > times.issuedAtMs) refuse("malformed_bundle");
	if (times.maxFactAgeMs < 1 || times.maxFactAgeMs > MAX_FACT_AGE_MS) refuse("malformed_bundle");
}

/**
 * Closes the bundle payload: every member present, no other member, each with its grammar and
 * administrative-integer rules, and the timestamp invariants. Well-typed but unsupported
 * profiles pass here and are refused by the caller as `unsupported_profile`.
 */
export function parseBundlePayload(value: P1Value): BundlePayload {
	const payload = closedObject(value, PAYLOAD_MEMBERS);
	if (payload === undefined || payload.kind !== BUNDLE_KIND) refuse("malformed_bundle");
	const p = payload;
	const ids = [
		p.issuer,
		p.authorityScope,
		p.audience,
		p.modelId,
		p.policyGeneration,
		p.providerManifestId,
	];
	const hashes = [p.snapshotKey, p.policyDigest, p.providerManifestDigest];
	const times = [p.issuedAtMs, p.notBeforeMs, p.expiresAtMs, p.observedAtMs, p.maxFactAgeMs];
	if (
		!matches(p.bundleId, UUID) ||
		!ids.every((id) => matches(id, IDENTIFIER)) ||
		!hashes.every((hash) => matches(hash, SHA256_HEX)) ||
		!times.every(isNonNegativeInteger) ||
		!isPositiveInteger(p.authorityEpoch) ||
		!isPositiveInteger(p.sequence) ||
		typeof p.semanticProfile !== "string" ||
		typeof p.scalarProfile !== "string"
	)
		refuse("malformed_bundle");
	const parsed = {
		bundleId: p.bundleId,
		issuer: p.issuer as string,
		authorityScope: p.authorityScope as string,
		audience: p.audience as string,
		issuedAtMs: p.issuedAtMs as number,
		notBeforeMs: p.notBeforeMs as number,
		expiresAtMs: p.expiresAtMs as number,
		authorityEpoch: p.authorityEpoch,
		snapshotKey: p.snapshotKey as string,
		sequence: p.sequence,
		semanticProfile: p.semanticProfile,
		scalarProfile: p.scalarProfile,
		modelId: p.modelId as string,
		policyGeneration: p.policyGeneration as string,
		policyDigest: p.policyDigest as string,
		observedAtMs: p.observedAtMs as number,
		maxFactAgeMs: p.maxFactAgeMs as number,
		providerManifestId: p.providerManifestId as string,
		providerManifestDigest: p.providerManifestDigest as string,
	};
	checkBundleTimes(parsed);
	return { ...parsed, snapshot: parseSnapshot(p.snapshot) };
}

/** A well-typed but unknown profile is `unsupported_profile`. */
export function checkProfiles(payload: BundlePayload): void {
	if (payload.semanticProfile !== SEMANTIC_PROFILE || payload.scalarProfile !== SCALAR_PROFILE)
		refuse("unsupported_profile");
}
