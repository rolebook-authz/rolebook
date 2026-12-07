import { checkBundleTimes, parseBundlePayload } from "./bundle.js";
import { concat, copyBytes, encodeBase64Url, utf8 } from "./bytes.js";
import { ClockSession, checkTimes } from "./clock.js";
import { type IssuerRuntime, readIssuerConfig } from "./config.js";
import {
	BUNDLE_KIND,
	BUNDLE_PAYLOAD_MAX,
	BUNDLE_TYP,
	IDENTIFIER,
	SCALAR_PROFILE,
	SEMANTIC_PROFILE,
} from "./constants.js";
import { compilePolicy, evaluateCore } from "./core.js";
import { randomUuid, signMessage, verifySignature } from "./crypto.js";
import { reasonOf, refuse } from "./failure.js";
import { isNonNegativeInteger, isPositiveInteger, matches, parseJson } from "./json.js";
import { checkClosure } from "./manifest.js";
import { readRecord } from "./record.js";
import { deriveSnapshotKey, parseSnapshot, snapshotContentSha256 } from "./snapshot.js";
import { loadTrust, requireSameTrust } from "./state.js";
import type {
	IssueResult,
	IssuerConfig,
	IssuerMetadata,
	LeaseFloor,
	OfflineIssuer,
	Slot,
} from "./types.js";

const METADATA_MEMBERS = [
	"issuer",
	"authorityScope",
	"audience",
	"issuedAtMs",
	"notBeforeMs",
	"expiresAtMs",
	"observedAtMs",
	"maxFactAgeMs",
];

/** Copies and closes the caller metadata; any invalid value or invariant is `malformed_bundle`. */
function readMetadata(value: unknown): IssuerMetadata {
	const m = readRecord(value, METADATA_MEMBERS);
	if (
		m === undefined ||
		!matches(m.issuer, IDENTIFIER) ||
		!matches(m.authorityScope, IDENTIFIER) ||
		!matches(m.audience, IDENTIFIER) ||
		!isNonNegativeInteger(m.issuedAtMs) ||
		!isNonNegativeInteger(m.notBeforeMs) ||
		!isNonNegativeInteger(m.expiresAtMs) ||
		!isNonNegativeInteger(m.observedAtMs) ||
		!isNonNegativeInteger(m.maxFactAgeMs)
	)
		refuse("malformed_bundle");
	const metadata: IssuerMetadata = {
		issuer: m.issuer,
		authorityScope: m.authorityScope,
		audience: m.audience,
		issuedAtMs: m.issuedAtMs,
		notBeforeMs: m.notBeforeMs,
		expiresAtMs: m.expiresAtMs,
		observedAtMs: m.observedAtMs,
		maxFactAgeMs: m.maxFactAgeMs,
	};
	checkBundleTimes(metadata);
	return metadata;
}

const RESERVE_REFUSALS = new Set(["trust_changed", "state_unavailable", "incomplete_snapshot"]);

/** The durable allocation; a throw, an unknown refusal or any malformed result refuses. */
async function reserve(
	runtime: IssuerRuntime,
	slot: Slot,
	floor: LeaseFloor,
	observedAtMs: number,
	contentSha256: string,
): Promise<{ readonly authorityEpoch: number; readonly sequence: number }> {
	let raw: unknown;
	try {
		raw = await runtime.reserve({ ...slot }, { ...floor }, observedAtMs, contentSha256);
	} catch {
		refuse("state_unavailable");
	}
	const reserved = readRecord(raw, ["kind", "authorityEpoch", "sequence"]);
	if (
		reserved?.kind === "reserved" &&
		isPositiveInteger(reserved.authorityEpoch) &&
		isPositiveInteger(reserved.sequence)
	)
		return { authorityEpoch: reserved.authorityEpoch, sequence: reserved.sequence };
	const refused = readRecord(raw, ["kind", "reason"]);
	if (
		refused?.kind === "no_decision" &&
		typeof refused.reason === "string" &&
		RESERVE_REFUSALS.has(refused.reason)
	)
		refuse(refused.reason as "trust_changed" | "state_unavailable" | "incomplete_snapshot");
	return refuse("state_unavailable");
}

/**
 * The payload is the closed metadata members followed by the caller's exact snapshot bytes, so
 * every P1 token reaches verifiers as the issuer received it. The result must itself pass the
 * verifier's payload admission (size, P1 budgets, schema), or it is `malformed_bundle`.
 */
function encodePayload(fields: Readonly<Record<string, string | number>>, snapshot: Uint8Array) {
	let head = "{";
	for (const [name, value] of Object.entries(fields))
		head += `${JSON.stringify(name)}:${JSON.stringify(value)},`;
	const payload = concat([utf8(`${head}"snapshot":`), snapshot, utf8("}")]);
	if (payload.length > BUNDLE_PAYLOAD_MAX) refuse("malformed_bundle");
	parseBundlePayload(parseJson(payload, BUNDLE_PAYLOAD_MAX, "malformed_bundle"));
	return payload;
}

async function issue(
	runtime: IssuerRuntime,
	input: unknown,
	rawMetadata: unknown,
): Promise<IssueResult> {
	const metadata = readMetadata(rawMetadata);
	const root = runtime.root;
	if (metadata.issuer !== root.issuer) refuse("trust_unavailable");
	if (metadata.audience !== root.audience) refuse("audience_mismatch");
	if (metadata.authorityScope !== root.authorityScope) refuse("scope_mismatch");
	const snapshotBytes = copyBytes(input, BUNDLE_PAYLOAD_MAX);
	if (snapshotBytes === undefined) refuse("malformed_bundle");
	const snapshot = parseSnapshot(parseJson(snapshotBytes, BUNDLE_PAYLOAD_MAX, "malformed_bundle"));
	const snapshotKey = deriveSnapshotKey(snapshot);
	const policy = compilePolicy(snapshot.policy);
	const clock = new ClockSession(runtime.now);
	const trust = await loadTrust(runtime, root);
	const lease = trust.lease;
	const key = lease.keys.find((candidate) => candidate.kid === runtime.signingKid);
	if (key === undefined) refuse("trust_unavailable");
	if (metadata.maxFactAgeMs > lease.manifest.maxFactAgeMs) refuse("incomplete_snapshot");
	checkClosure(lease.manifest, snapshot);
	const allowed = lease.allowedPolicies.some(
		(triple) =>
			triple.modelId === runtime.modelId &&
			triple.policyGeneration === runtime.policyGeneration &&
			triple.policyDigest === policy.digest,
	);
	if (!allowed) refuse("policy_rejected");
	if (metadata.expiresAtMs > key.expiresAtMs || metadata.expiresAtMs > lease.expiresAtMs)
		refuse("trust_unavailable");
	checkTimes(clock.read(), lease, key, metadata, 0);
	evaluateCore(policy, snapshot);
	const fields = (bundleId: string, authorityEpoch: number, sequence: number) => ({
		kind: BUNDLE_KIND,
		bundleId,
		issuer: root.issuer,
		authorityScope: root.authorityScope,
		audience: root.audience,
		issuedAtMs: metadata.issuedAtMs,
		notBeforeMs: metadata.notBeforeMs,
		expiresAtMs: metadata.expiresAtMs,
		authorityEpoch,
		snapshotKey,
		sequence,
		semanticProfile: SEMANTIC_PROFILE,
		scalarProfile: SCALAR_PROFILE,
		modelId: runtime.modelId,
		policyGeneration: runtime.policyGeneration,
		policyDigest: policy.digest,
		observedAtMs: metadata.observedAtMs,
		maxFactAgeMs: metadata.maxFactAgeMs,
		providerManifestId: lease.manifest.id,
		providerManifestDigest: lease.manifest.digest,
	});
	// Admission is proven with the largest possible coordinate before any sequence is consumed.
	const widest = Number.MAX_SAFE_INTEGER;
	encodePayload(fields("00000000-0000-4000-8000-000000000000", widest, widest), snapshotBytes);
	const slot: Slot = {
		issuer: root.issuer,
		authorityScope: root.authorityScope,
		audience: root.audience,
		snapshotKey,
	};
	const contentSha256 = snapshotContentSha256(snapshot);
	const reserved = await reserve(runtime, slot, trust.floor, metadata.observedAtMs, contentSha256);
	if (reserved.authorityEpoch !== lease.authorityEpoch) refuse("trust_changed");
	const payload = encodePayload(
		fields(randomUuid(runtime.random), reserved.authorityEpoch, reserved.sequence),
		snapshotBytes,
	);
	const header = JSON.stringify({ alg: "EdDSA", kid: runtime.signingKid, typ: BUNDLE_TYP, v: 1 });
	const signingText = `${encodeBase64Url(utf8(header))}.${encodeBase64Url(payload)}`;
	const signingInput = utf8(signingText);
	const signature = await signMessage(runtime.sign, signingInput);
	// The configured signer must be the lease's key for signingKid; otherwise nothing is emitted.
	if (!(await verifySignature(runtime.verify, key.publicKey, signingInput, signature)))
		refuse("internal_fault");
	requireSameTrust(trust, await loadTrust(runtime, root));
	checkTimes(clock.read(), lease, key, metadata, 0);
	// A payload within BUNDLE_PAYLOAD_MAX always frames within BUNDLE_COMPACT_MAX.
	return { kind: "issued", bytes: utf8(`${signingText}.${encodeBase64Url(signature)}`) };
}

/**
 * Creates the offline snapshot issuer. It parses the caller's raw P1 snapshot bytes itself and
 * derives every protocol value (snapshot key, policy digest, manifest identity, epoch, sequence,
 * bundle ID). Throws `TypeError` for an invalid configuration.
 */
export function createOfflineIssuer(config: IssuerConfig): OfflineIssuer {
	const runtime = readIssuerConfig(config);
	return Object.freeze({
		issue: async (snapshotP1Json: Uint8Array, metadata: IssuerMetadata): Promise<IssueResult> => {
			try {
				return await issue(runtime, snapshotP1Json, metadata);
			} catch (error) {
				return { kind: "no_decision", reason: reasonOf(error) };
			}
		},
	});
}
