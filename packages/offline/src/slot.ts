import type { BundlePayload } from "./bundle.js";
import type { VerifierRuntime } from "./config.js";
import { refuse } from "./failure.js";
import type { AntiRollbackStateV1, LeaseFloor, Slot } from "./types.js";

/**
 * The anti-rollback relation of a bundle coordinate to a slot's durable state: a lower epoch, or a
 * lower sequence within the epoch, is `rollback_detected`; the same coordinate is benign
 * redelivery only for the same bundle ID and exact payload digest, and otherwise
 * `issuer_equivocation`. A never-seen slot, a higher sequence or a higher (lease-authorized)
 * epoch advances.
 */
export function decideSlot(
	slot: AntiRollbackStateV1 | undefined,
	payload: Pick<BundlePayload, "authorityEpoch" | "sequence" | "bundleId">,
	payloadSha256: string,
): void {
	if (slot === undefined || payload.authorityEpoch > slot.highestEpoch) return;
	if (payload.authorityEpoch < slot.highestEpoch) refuse("rollback_detected");
	if (payload.sequence < slot.highestSequence) refuse("rollback_detected");
	if (payload.sequence > slot.highestSequence) return;
	if (payload.bundleId !== slot.bundleId || payloadSha256 !== slot.payloadSha256)
		refuse("issuer_equivocation");
}

/** Whether two reads returned the same durable state of one slot. */
export function sameSlot(
	left: AntiRollbackStateV1 | undefined,
	right: AntiRollbackStateV1 | undefined,
): boolean {
	if (left === undefined || right === undefined) return left === right;
	return (
		left.highestEpoch === right.highestEpoch &&
		left.highestSequence === right.highestSequence &&
		left.bundleId === right.bundleId &&
		left.payloadSha256 === right.payloadSha256 &&
		left.leaseId === right.leaseId &&
		left.leaseRevision === right.leaseRevision &&
		left.updatedAtMs === right.updatedAtMs
	);
}

/** The state a successful finalization records; `updatedAtMs` never moves backwards. */
export function nextSlotState(
	slot: AntiRollbackStateV1 | undefined,
	payload: Pick<BundlePayload, "authorityEpoch" | "sequence" | "bundleId">,
	payloadSha256: string,
	floor: LeaseFloor,
	nowMs: number,
): AntiRollbackStateV1 {
	return {
		highestEpoch: payload.authorityEpoch,
		highestSequence: payload.sequence,
		bundleId: payload.bundleId,
		payloadSha256,
		leaseId: floor.leaseId,
		leaseRevision: floor.leaseRevision,
		updatedAtMs: Math.max(nowMs, slot?.updatedAtMs ?? 0),
	};
}

const FINALIZE_OUTCOMES = new Set(["applied", "changed", "conflict"]);

/**
 * The store's atomic compare-and-swap of the whole expected lease floor and slot. Every argument
 * is a fresh copy. `capacity_exhausted`, `state_lost`, a throw or a malformed return all become
 * `state_unavailable`.
 */
export async function finalizeSlot(
	runtime: Pick<VerifierRuntime, "finalize">,
	slot: Slot,
	expectedLease: LeaseFloor,
	expectedSlot: AntiRollbackStateV1 | undefined,
	next: AntiRollbackStateV1,
	expectedHighWaterMs: number,
): Promise<"applied" | "changed" | "conflict"> {
	let outcome: unknown;
	try {
		outcome = await runtime.finalize(
			{ ...slot },
			{ ...expectedLease },
			expectedSlot === undefined ? undefined : { ...expectedSlot },
			{ ...next },
			expectedHighWaterMs,
		);
	} catch {
		refuse("state_unavailable");
	}
	if (typeof outcome !== "string" || !FINALIZE_OUTCOMES.has(outcome)) refuse("state_unavailable");
	return outcome as "applied" | "changed" | "conflict";
}
