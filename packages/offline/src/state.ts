import { copyBytes, sha256Hex } from "./bytes.js";
import type { Dependencies, Root } from "./config.js";
import { LEASE_COMPACT_MAX, SHA256_HEX, UUID } from "./constants.js";
import { refuse } from "./failure.js";
import { isNonNegativeInteger, isPositiveInteger, matches } from "./json.js";
import { floorOf, sameFloor, type Trust, verifyLeaseBytes } from "./lease.js";
import { readRecord } from "./record.js";
import type { AntiRollbackStateV1, LeaseFloor, LeaseSlot } from "./types.js";

export function readFloor(value: unknown): LeaseFloor | undefined {
	const floor = readRecord(value, [
		"leaseRevision",
		"leasePayloadSha256",
		"leaseId",
		"authorityEpoch",
	]);
	if (
		floor === undefined ||
		!isPositiveInteger(floor.leaseRevision) ||
		!matches(floor.leasePayloadSha256, SHA256_HEX) ||
		!matches(floor.leaseId, UUID) ||
		!isPositiveInteger(floor.authorityEpoch)
	)
		return undefined;
	return {
		leaseRevision: floor.leaseRevision,
		leasePayloadSha256: floor.leasePayloadSha256,
		leaseId: floor.leaseId,
		authorityEpoch: floor.authorityEpoch,
	};
}

function readSlotState(value: unknown): AntiRollbackStateV1 | undefined {
	const slot = readRecord(value, [
		"highestEpoch",
		"highestSequence",
		"bundleId",
		"payloadSha256",
		"leaseId",
		"leaseRevision",
		"updatedAtMs",
	]);
	if (
		slot === undefined ||
		!isPositiveInteger(slot.highestEpoch) ||
		!isPositiveInteger(slot.highestSequence) ||
		!matches(slot.bundleId, UUID) ||
		!matches(slot.payloadSha256, SHA256_HEX) ||
		!matches(slot.leaseId, UUID) ||
		!isPositiveInteger(slot.leaseRevision) ||
		!isNonNegativeInteger(slot.updatedAtMs)
	)
		return undefined;
	return {
		highestEpoch: slot.highestEpoch,
		highestSequence: slot.highestSequence,
		bundleId: slot.bundleId,
		payloadSha256: slot.payloadSha256,
		leaseId: slot.leaseId,
		leaseRevision: slot.leaseRevision,
		updatedAtMs: slot.updatedAtMs,
	};
}

interface StoredState {
	readonly leaseJws: Uint8Array;
	readonly leaseDigest: string;
	readonly floor: LeaseFloor;
	readonly highWaterMs: number;
	readonly slot: AntiRollbackStateV1 | undefined;
}

/**
 * One trusted-state read. `missing_bootstrap` is `trust_unavailable`; `state_lost`, a throw or a
 * malformed return is `state_unavailable`. A slot returned for a lease-only read is malformed.
 * The lease bytes, floor and slot are copied before use.
 */
async function readStored(
	deps: Dependencies,
	slot: LeaseSlot,
	snapshotKey: string | undefined,
): Promise<StoredState> {
	let raw: unknown;
	try {
		raw =
			snapshotKey === undefined
				? await deps.read({ ...slot })
				: await deps.read({ ...slot }, snapshotKey);
	} catch {
		refuse("state_unavailable");
	}
	if (raw === "missing_bootstrap") refuse("trust_unavailable");
	// The namespace high-water is required: a store that cannot say how far time has advanced
	// across the namespace cannot anchor a clock, so its state is unavailable, never trusted.
	const state = readRecord(raw, ["leaseJws", "leaseDigest", "floor", "highWaterMs"], ["slot"]);
	if (state === undefined || !isNonNegativeInteger(state.highWaterMs)) refuse("state_unavailable");
	const leaseJws = copyBytes(state.leaseJws, LEASE_COMPACT_MAX);
	const floor = readFloor(state.floor);
	const slotState = state.slot === undefined ? undefined : readSlotState(state.slot);
	if (
		leaseJws === undefined ||
		!matches(state.leaseDigest, SHA256_HEX) ||
		floor === undefined ||
		(state.slot !== undefined && (slotState === undefined || snapshotKey === undefined))
	)
		refuse("state_unavailable");
	return {
		leaseJws,
		leaseDigest: state.leaseDigest,
		floor,
		highWaterMs: state.highWaterMs as number,
		slot: slotState,
	};
}

/**
 * Reads the combined trusted state and re-verifies the exact installed lease bytes under the
 * configured root: compact digest, strict framing, root signature, P1 payload, schema, namespace
 * binding, and agreement with the stored floor. Integrity failures are `trust_unavailable`; an
 * invalid root signature is `signature_invalid`.
 */
export async function loadTrust(
	deps: Dependencies,
	root: Root,
	snapshotKey?: string,
): Promise<Trust> {
	const slot: LeaseSlot = {
		issuer: root.issuer,
		authorityScope: root.authorityScope,
		audience: root.audience,
	};
	const stored = await readStored(deps, slot, snapshotKey);
	if (sha256Hex(stored.leaseJws) !== stored.leaseDigest) refuse("trust_unavailable");
	const verified = await verifyLeaseBytes(stored.leaseJws, root, deps.verify, "trust_unavailable");
	if (!sameFloor(floorOf(verified), stored.floor)) refuse("trust_unavailable");
	return {
		lease: verified.lease,
		floor: stored.floor,
		leaseDigest: stored.leaseDigest,
		highWaterMs: stored.highWaterMs,
		slot: stored.slot,
	};
}

/** A later read must see exactly the lease that the earlier validation used. */
export function requireSameTrust(used: Trust, current: Trust): void {
	if (!sameFloor(used.floor, current.floor) || used.leaseDigest !== current.leaseDigest)
		refuse("trust_changed");
}
