import { createHash } from "node:crypto";
import type {
	AntiRollbackStateV1,
	ClockReading,
	LeaseFloor,
	LeaseSlot,
	QualifiedClock,
	SequenceAllocator,
	SequenceReservation,
	Slot,
	TrustedState,
	TrustedStateStore,
} from "../../src/index.js";

/*
 * TEST-ONLY SIMULATIONS of the declared host contracts. None of these is rollback resistant,
 * durable, or qualified for enforcement; they exist so the tests can drive every contract
 * outcome deterministically. The package ships no store, clock or allocator.
 */

export function sha256(data: Uint8Array | string): string {
	return createHash("sha256").update(data).digest("hex");
}

/** Decodes a compact lease the test itself built, to provision its floor out of band. */
export function floorOfCompact(bytes: Uint8Array): LeaseFloor {
	const payload = Buffer.from(
		Buffer.from(bytes).toString("ascii").split(".")[1] ?? "",
		"base64url",
	);
	const lease = JSON.parse(payload.toString("utf8")) as {
		leaseRevision: number;
		leaseId: string;
		authorityEpoch: number;
	};
	return {
		leaseRevision: lease.leaseRevision,
		leasePayloadSha256: sha256(payload),
		leaseId: lease.leaseId,
		authorityEpoch: lease.authorityEpoch,
	};
}

type Finalize = TrustedStateStore["finalize"];
type FinalizeOutcome = Awaited<ReturnType<Finalize>>;

export function slotName(slot: LeaseSlot, snapshotKey: string): string {
	return [slot.issuer, slot.authorityScope, slot.audience, snapshotKey].join("\u0000");
}

/** TEST-ONLY simulated durable trusted state store with a hookable CAS. */
export class SimulatedStore implements TrustedStateStore {
	lease: { bytes: Uint8Array; digest: string; floor: LeaseFloor } | undefined;
	readonly slots = new Map<string, AntiRollbackStateV1>();
	/** The namespace-wide high-water: the largest `updatedAtMs` any finalization applied. */
	highWaterMs = 0;
	lost = false;
	capacity = 4096;
	reads = 0;
	finalizeCalls: Parameters<Finalize>[] = [];
	installCalls = 0;
	/** Runs before each read returns; the argument is the 1-based read count. */
	beforeRead: ((count: number) => void | Promise<void>) | undefined;
	/** Runs before each finalize compares; may return an outcome to force. */
	beforeFinalize:
		| ((count: number) => FinalizeOutcome | undefined | Promise<FinalizeOutcome | undefined>)
		| undefined;
	readOverride: ((slot: LeaseSlot, snapshotKey?: string) => unknown) | undefined;

	/** Out-of-band authenticated provisioning (bootstrap / recovery), never through the package. */
	provision(bytes: Uint8Array): void {
		this.lease = { bytes: bytes.slice(), digest: sha256(bytes), floor: floorOfCompact(bytes) };
	}

	async read(
		slot: LeaseSlot,
		snapshotKey?: string,
	): Promise<TrustedState | "missing_bootstrap" | "state_lost"> {
		this.reads++;
		await this.beforeRead?.(this.reads);
		if (this.readOverride) return this.readOverride(slot, snapshotKey) as TrustedState;
		if (this.lost) return "state_lost";
		if (this.lease === undefined) return "missing_bootstrap";
		return {
			leaseJws: this.lease.bytes.slice(),
			leaseDigest: this.lease.digest,
			floor: { ...this.lease.floor },
			highWaterMs: this.highWaterMs,
			slot: snapshotKey === undefined ? undefined : this.slots.get(slotName(slot, snapshotKey)),
		};
	}

	async finalize(
		slot: Slot,
		expectedLease: LeaseFloor,
		expectedSlot: AntiRollbackStateV1 | undefined,
		nextSlot: AntiRollbackStateV1,
		expectedHighWaterMs: number,
	): Promise<FinalizeOutcome> {
		this.finalizeCalls.push([slot, expectedLease, expectedSlot, nextSlot, expectedHighWaterMs]);
		const forced = await this.beforeFinalize?.(this.finalizeCalls.length);
		if (forced !== undefined) return forced;
		if (this.lost) return "state_lost";
		if (JSON.stringify(this.lease?.floor) !== JSON.stringify(expectedLease)) return "changed";
		if (this.highWaterMs !== expectedHighWaterMs) return "conflict";
		const name = slotName(slot, slot.snapshotKey);
		const current = this.slots.get(name);
		if (JSON.stringify(current) !== JSON.stringify(expectedSlot)) return "conflict";
		if (current === undefined && this.slots.size >= this.capacity) return "capacity_exhausted";
		this.slots.set(name, { ...nextSlot });
		this.highWaterMs = Math.max(this.highWaterMs, nextSlot.updatedAtMs);
		return "applied";
	}

	async installLease(
		_slot: LeaseSlot,
		next: LeaseFloor,
		compactRootJws: Uint8Array,
	): Promise<
		"installed" | "unchanged" | "rollback_detected" | "issuer_equivocation" | "state_lost"
	> {
		this.installCalls++;
		if (this.lost) return "state_lost";
		const current = this.lease?.floor;
		if (current !== undefined) {
			if (next.leaseRevision === current.leaseRevision)
				return next.leasePayloadSha256 === current.leasePayloadSha256
					? "unchanged"
					: "issuer_equivocation";
			if (next.leaseRevision < current.leaseRevision) return "rollback_detected";
			if (next.authorityEpoch < current.authorityEpoch) return "rollback_detected";
		}
		this.lease = {
			bytes: compactRootJws.slice(),
			digest: sha256(compactRootJws),
			floor: { ...next },
		};
		return "installed";
	}
}

/** TEST-ONLY simulated clock: a fixed reading, or a queue consumed one reading per call. */
export class SimulatedClock implements QualifiedClock {
	queue: (ClockReading | undefined)[] = [];
	constructor(public current: ClockReading | undefined) {}
	now(): ClockReading | undefined {
		return this.queue.length > 0 ? this.queue.shift() : this.current;
	}
}

interface AllocatorSlot {
	observedAtMs: number;
	contentSha256: string;
	sequences: Map<number, number>;
}

/** TEST-ONLY simulated durable allocator implementing the observation-ordering contract. */
export class SimulatedAllocator implements SequenceAllocator {
	readonly slots = new Map<string, AllocatorSlot>();
	calls = 0;
	override: SequenceReservation | undefined;

	async reserve(
		slot: Slot,
		expectedLease: LeaseFloor,
		observedAtMs: number,
		snapshotContentSha256: string,
	): Promise<SequenceReservation> {
		this.calls++;
		if (this.override) return this.override;
		const name = slotName(slot, slot.snapshotKey);
		const current = this.slots.get(name);
		if (current !== undefined) {
			if (observedAtMs < current.observedAtMs)
				return { kind: "no_decision", reason: "incomplete_snapshot" };
			if (observedAtMs === current.observedAtMs && snapshotContentSha256 !== current.contentSha256)
				return { kind: "no_decision", reason: "incomplete_snapshot" };
		}
		const sequences = current?.sequences ?? new Map<number, number>();
		const sequence = (sequences.get(expectedLease.authorityEpoch) ?? 0) + 1;
		sequences.set(expectedLease.authorityEpoch, sequence);
		this.slots.set(name, { observedAtMs, contentSha256: snapshotContentSha256, sequences });
		return { kind: "reserved", authorityEpoch: expectedLease.authorityEpoch, sequence };
	}
}
