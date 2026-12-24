import { type BundlePayload, checkProfiles, parseBundlePayload } from "./bundle.js";
import { copyBytes, sha256Hex } from "./bytes.js";
import { ClockSession, checkInterval, checkTimes } from "./clock.js";
import { type Root, readVerifyConfig, type VerifierRuntime } from "./config.js";
import {
	BUNDLE_COMPACT_MAX,
	BUNDLE_PAYLOAD_MAX,
	FINALIZE_ATTEMPTS_MAX,
	LEASE_COMPACT_MAX,
} from "./constants.js";
import { type CompletedCode, compilePolicy, evaluateCore } from "./core.js";
import { verifySignature } from "./crypto.js";
import { reasonOf, refuse } from "./failure.js";
import { parseJson } from "./json.js";
import { BUNDLE_FRAME, decodeCompact, LEASE_FRAME } from "./jws.js";
import { floorOf, type LeaseKey, type Trust, verifyLeaseBytes } from "./lease.js";
import { checkClosure } from "./manifest.js";
import { readRecord } from "./record.js";
import { decideSlot, finalizeSlot, nextSlotState, sameSlot } from "./slot.js";
import { deriveSnapshotKey } from "./snapshot.js";
import { loadTrust, requireSameTrust } from "./state.js";
import type {
	InstallResult,
	OfflineResult,
	OfflineVerifier,
	VerifyConfig,
	VerifyMode,
	VerifyOptions,
} from "./types.js";

function readOptions(value: unknown): VerifyOptions | undefined {
	const options = readRecord(value, [
		"mode",
		"rootId",
		"expectedIssuer",
		"expectedAudience",
		"expectedScope",
	]);
	if (
		options === undefined ||
		(options.mode !== "ui_hint" && options.mode !== "enforcement") ||
		typeof options.rootId !== "string" ||
		typeof options.expectedIssuer !== "string" ||
		typeof options.expectedAudience !== "string" ||
		typeof options.expectedScope !== "string"
	)
		return undefined;
	return {
		mode: options.mode,
		rootId: options.rootId,
		expectedIssuer: options.expectedIssuer,
		expectedAudience: options.expectedAudience,
		expectedScope: options.expectedScope,
	};
}

/** Routing comes only from the options and the deployment-pinned root registry. */
function selectRoot(runtime: VerifierRuntime, options: VerifyOptions): Root {
	const root = runtime.roots.get(options.rootId);
	if (root === undefined || root.issuer !== options.expectedIssuer) refuse("trust_unavailable");
	if (root.audience !== options.expectedAudience) refuse("audience_mismatch");
	if (root.authorityScope !== options.expectedScope) refuse("scope_mismatch");
	return root;
}

/** Signed metadata against the trusted namespace, lease epoch, key horizon and manifest. */
function checkAuthority(payload: BundlePayload, root: Root, trust: Trust, key: LeaseKey): void {
	if (payload.issuer !== root.issuer) refuse("trust_unavailable");
	if (payload.audience !== root.audience) refuse("audience_mismatch");
	if (payload.authorityScope !== root.authorityScope) refuse("scope_mismatch");
	checkProfiles(payload);
	if (deriveSnapshotKey(payload.snapshot) !== payload.snapshotKey) refuse("malformed_bundle");
	if (payload.authorityEpoch !== trust.lease.authorityEpoch) refuse("trust_unavailable");
	if (payload.expiresAtMs > key.expiresAtMs || payload.expiresAtMs > trust.lease.expiresAtMs)
		refuse("trust_unavailable");
	const manifest = trust.lease.manifest;
	if (
		payload.providerManifestId !== manifest.id ||
		payload.providerManifestDigest !== manifest.digest ||
		payload.maxFactAgeMs > manifest.maxFactAgeMs
	)
		refuse("incomplete_snapshot");
	checkClosure(manifest, payload.snapshot);
}

interface Admitted {
	readonly root: Root;
	readonly payload: BundlePayload;
	readonly payloadSha256: string;
	readonly key: LeaseKey;
	readonly trust: Trust;
	readonly code: CompletedCode;
	readonly policyDigest: string;
	/** The durable slot `updatedAtMs` the admission time check was validated against. */
	readonly anchorMs: number;
}

/** Steps 1 to 6: framing, trust, signature, schema, closure, policy, slot relation, time, Core. */
async function admit(
	runtime: VerifierRuntime,
	input: unknown,
	options: VerifyOptions,
	clock: ClockSession,
	seen: { bundleId?: string },
): Promise<Admitted> {
	const root = selectRoot(runtime, options);
	const bytes = copyBytes(input, BUNDLE_COMPACT_MAX);
	if (bytes === undefined) refuse("malformed_bundle");
	const jws = decodeCompact(bytes, BUNDLE_FRAME, "malformed_bundle");
	const trust = await loadTrust(runtime, root);
	const key = trust.lease.keys.find((candidate) => candidate.kid === jws.kid);
	if (key === undefined) refuse("trust_unavailable");
	if (!(await verifySignature(runtime.verify, key.publicKey, jws.signingInput, jws.signature)))
		refuse("signature_invalid");
	const payload = parseBundlePayload(
		parseJson(jws.payload, BUNDLE_PAYLOAD_MAX, "malformed_bundle"),
	);
	seen.bundleId = payload.bundleId;
	checkAuthority(payload, root, trust, key);
	const policy = compilePolicy(payload.snapshot.policy);
	if (policy.digest !== payload.policyDigest) refuse("policy_digest_mismatch");
	const allowed = trust.lease.allowedPolicies.some(
		(triple) =>
			triple.modelId === payload.modelId &&
			triple.policyGeneration === payload.policyGeneration &&
			triple.policyDigest === payload.policyDigest,
	);
	if (!allowed) refuse("policy_rejected");
	const payloadSha256 = sha256Hex(jws.payload);
	const slotted = await loadTrust(runtime, root, payload.snapshotKey);
	requireSameTrust(trust, slotted);
	decideSlot(slotted.slot, payload, payloadSha256);
	// Time must have reached both this key's last update and the namespace's high-water: a clock
	// set back below another key's finalization cannot revive this key's expired bundle.
	const anchorMs = Math.max(slotted.slot?.updatedAtMs ?? 0, slotted.highWaterMs);
	checkTimes(clock.read(), trust.lease, key, payload, anchorMs);
	const code = evaluateCore(policy, payload.snapshot);
	return { root, payload, payloadSha256, key, trust, code, policyDigest: policy.digest, anchorMs };
}

/**
 * Step 7: re-read the combined state, require the exact lease used for validation, re-apply the
 * slot relation and the time checks, and in enforcement mode atomically finalize. One slot
 * conflict retries from a full read; a changed lease never does. Every check under a lease raises
 * the same namespace high-water, so a conflict where only that advanced says nothing about this
 * slot: it also retries from a full read, every check again included, up to a fixed number of
 * attempts. Time is checked once more after finalization: expiry during that I/O is a no-decision
 * even though state advanced. UI hints read, relate and check time but never finalize. The durable
 * anchor is the maximum of every slot state validated or finalized in this operation, including
 * across a conflict retry, and of the namespace high-water every read returned; the final reading
 * must still reach it.
 */
async function settle(
	runtime: VerifierRuntime,
	mode: VerifyMode,
	clock: ClockSession,
	admitted: Admitted,
): Promise<void> {
	const { root, payload, payloadSha256, key, trust } = admitted;
	const slot = {
		issuer: root.issuer,
		authorityScope: root.authorityScope,
		audience: root.audience,
		snapshotKey: payload.snapshotKey,
	};
	let anchorMs = admitted.anchorMs;
	let conflicted: Trust | undefined;
	let slotConflicts = 0;
	for (let attempt = 1; ; attempt++) {
		const current = await loadTrust(runtime, root, payload.snapshotKey);
		requireSameTrust(trust, current);
		decideSlot(current.slot, payload, payloadSha256);
		if (conflicted !== undefined) {
			const unrelated =
				current.highWaterMs > conflicted.highWaterMs && sameSlot(current.slot, conflicted.slot);
			if (!unrelated) slotConflicts++;
			if (slotConflicts > 1 || attempt > FINALIZE_ATTEMPTS_MAX) refuse("state_unavailable");
		}
		anchorMs = Math.max(anchorMs, current.slot?.updatedAtMs ?? 0, current.highWaterMs);
		const reading = clock.read();
		checkTimes(reading, trust.lease, key, payload, anchorMs);
		if (mode === "ui_hint") break;
		const next = nextSlotState(current.slot, payload, payloadSha256, trust.floor, reading.nowMs);
		const outcome = await finalizeSlot(
			runtime,
			slot,
			trust.floor,
			current.slot,
			next,
			current.highWaterMs,
		);
		if (outcome === "applied") {
			anchorMs = Math.max(anchorMs, next.updatedAtMs);
			break;
		}
		if (outcome === "changed") refuse("trust_changed");
		// Only "conflict" remains: the next full read tells what moved.
		conflicted = current;
	}
	checkTimes(clock.read(), trust.lease, key, payload, anchorMs);
}

async function verifySnapshot(
	runtime: VerifierRuntime,
	input: unknown,
	rawOptions: unknown,
): Promise<OfflineResult> {
	const options = readOptions(rawOptions);
	const mode: VerifyMode = options?.mode ?? "ui_hint";
	if (options === undefined) return { kind: "no_decision", mode, reason: "trust_unavailable" };
	if (mode === "enforcement" && !runtime.enforcementQualified)
		return { kind: "no_decision", mode, reason: "host_not_qualified" };
	const seen: { bundleId?: string } = {};
	try {
		const clock = new ClockSession(runtime.now);
		const admitted = await admit(runtime, input, options, clock, seen);
		await settle(runtime, mode, clock, admitted);
		return {
			kind: "decision",
			mode,
			allowed: admitted.code === "ALLOWED",
			code: admitted.code,
			policyDigest: admitted.policyDigest,
			bundleId: admitted.payload.bundleId,
		};
	} catch (error) {
		const reason = reasonOf(error);
		return seen.bundleId === undefined
			? { kind: "no_decision", mode, reason }
			: { kind: "no_decision", mode, reason, bundleId: seen.bundleId };
	}
}

const INSTALL_OUTCOMES = new Set([
	"installed",
	"unchanged",
	"rollback_detected",
	"issuer_equivocation",
]);

async function storeInstall(
	runtime: VerifierRuntime,
	root: Root,
	next: object,
	bytes: Uint8Array,
): Promise<InstallResult> {
	let outcome: unknown;
	try {
		outcome = await runtime.installLease(
			{ issuer: root.issuer, authorityScope: root.authorityScope, audience: root.audience },
			{ ...next },
			bytes.slice(),
		);
	} catch {
		refuse("state_unavailable");
	}
	if (typeof outcome !== "string" || !INSTALL_OUTCOMES.has(outcome)) refuse("state_unavailable");
	if (outcome === "installed" || outcome === "unchanged") return { kind: outcome };
	return { kind: "no_decision", reason: outcome as "rollback_detected" | "issuer_equivocation" };
}

/**
 * Verifies a root-signed lease in library code (strict framing, root signature, P1 schema,
 * namespace, key separation, time and floor ordering against the currently installed lease), then
 * hands the derived floor and exact bytes to the store's atomic install transaction. Nothing is
 * written for an invalid lease, and trust is never fabricated when no lease was provisioned.
 */
async function installTrustLease(runtime: VerifierRuntime, input: unknown): Promise<InstallResult> {
	try {
		const bytes = copyBytes(input, LEASE_COMPACT_MAX);
		if (bytes === undefined) refuse("malformed_bundle");
		const root = runtime.rootsByKid.get(decodeCompact(bytes, LEASE_FRAME, "malformed_bundle").kid);
		if (root === undefined) refuse("trust_unavailable");
		const verified = await verifyLeaseBytes(bytes, root, runtime.verify, "malformed_bundle");
		const next = floorOf(verified);
		const clock = new ClockSession(runtime.now);
		const current = await loadTrust(runtime, root);
		const reading = clock.read();
		const latest = reading.nowMs + reading.uncertaintyMs;
		if (latest < current.lease.issuedAtMs) refuse("clock_unqualified");
		if (verified.lease.issuedAtMs > latest) refuse("not_yet_valid");
		checkInterval(reading, verified.lease);
		// Revision-3 total mapping: an equal revision is decided by the payload digest alone
		// (different digest is equivocation, whatever its epoch); a lower revision, or a higher
		// revision that lowers the authority epoch, is rollback.
		if (next.leaseRevision === current.floor.leaseRevision) {
			if (next.leasePayloadSha256 !== current.floor.leasePayloadSha256)
				refuse("issuer_equivocation");
		} else if (
			next.leaseRevision < current.floor.leaseRevision ||
			next.authorityEpoch < current.floor.authorityEpoch
		)
			refuse("rollback_detected");
		return await storeInstall(runtime, root, next, bytes);
	} catch (error) {
		return { kind: "no_decision", reason: reasonOf(error) };
	}
}

/**
 * Creates the offline snapshot verifier. The configuration is validated and copied once; its
 * clock, state store, crypto and roots are trusted host adapters, never per-call arguments.
 * Throws `TypeError` for an invalid configuration.
 */
export function createOfflineVerifier(config: VerifyConfig): OfflineVerifier {
	const runtime = readVerifyConfig(config);
	return Object.freeze({
		verifySnapshot: (compactJws: Uint8Array, options: VerifyOptions) =>
			verifySnapshot(runtime, compactJws, options),
		installTrustLease: (compactJws: Uint8Array) => installTrustLease(runtime, compactJws),
	});
}
