import { canonicalValueJson } from "@rolebook/core";
import type { CheckpointTrustedState } from "./checkpoint-codec.js";
import {
	checkpointLimits,
	type CheckpointAuthority,
	validateCheckpointAuthority,
} from "./checkpoint-contract.js";
import { captureUntrusted } from "./delegated-capture.js";
import type { RestoreEpochGate } from "./delegated-outcome.js";

export const MAX_EPOCH_COUNTER = "9223372036854775807";
export class RestoreEpochUnavailableError extends Error {
	readonly reason = "epoch_unavailable";
	constructor() {
		super("Restore epoch unavailable");
		this.name = "RestoreEpochUnavailableError";
	}
}
type Authority = Omit<CheckpointAuthority, "restoreEpoch">;

export interface RestoreEpochLease {
	readonly authority: Omit<CheckpointAuthority, "restoreEpoch">;
	readonly restoreEpoch: string;
	readonly epochSequence: string;
	readonly generation: string;
	readonly observedAtMs: number;
	readonly expiresAtMs: number;
}

export interface RestoreEpochAdmission {
	readonly authority: Omit<CheckpointAuthority, "restoreEpoch">;
	readonly signal?: AbortSignal;
}

export interface RestoreEpochAuthority {
	admitLease(input: RestoreEpochAdmission): Promise<RestoreEpochLease | null>;
}

/** All fields come from one linearizable coordinator read. The reverse index is permanent. */
export interface RestoreEpochCoordinator {
	read(input: RestoreEpochAdmission): Promise<{
		readonly lease: RestoreEpochLease;
		readonly highWater: string;
		readonly epochAtHighWater: string;
		readonly firstSequenceForEpoch: string;
	} | null>;
}

export function validEpochCounter(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^(0|[1-9][0-9]{0,18})$/.test(value) &&
		BigInt(value) <= BigInt(MAX_EPOCH_COUNTER)
	);
}

function instant(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		value <= checkpointLimits.maxUnixMs
	);
}

export function leaseValidAt(lease: RestoreEpochLease, time: number): boolean {
	return instant(time) && lease.observedAtMs <= time && time < lease.expiresAtMs;
}

function captureAuthority(raw: Authority): Authority {
	const authority = captureUntrusted(raw, { maxNodes: 5 }) as Authority | undefined;
	if (!authority || Object.hasOwn(authority, "restoreEpoch"))
		throw new TypeError("Invalid restore authority");
	validateCheckpointAuthority({ ...authority, restoreEpoch: "validation" });
	return authority;
}

function captureLease(raw: unknown, expected?: Authority): RestoreEpochLease {
	const lease = captureUntrusted(raw, { maxNodes: 12 }) as RestoreEpochLease | undefined;
	if (
		!lease ||
		Object.keys(lease).length !== 6 ||
		!validEpochCounter(lease.epochSequence) ||
		lease.epochSequence === "0" ||
		!validEpochCounter(lease.generation) ||
		!instant(lease.observedAtMs) ||
		!instant(lease.expiresAtMs) ||
		lease.expiresAtMs <= lease.observedAtMs ||
		(expected !== undefined && canonicalValueJson(lease.authority) !== canonicalValueJson(expected))
	)
		throw new TypeError("Invalid restore epoch lease");
	validateCheckpointAuthority({
		...captureAuthority(lease.authority),
		restoreEpoch: lease.restoreEpoch,
	});
	return lease;
}

export function createRestoreEpochAuthority(
	coordinator: RestoreEpochCoordinator,
	now: () => number,
): RestoreEpochAuthority {
	return Object.freeze({
		async admitLease({ authority, signal }: RestoreEpochAdmission) {
			try {
				const expected = captureAuthority(authority);
				signal?.throwIfAborted();
				const snapshot = captureUntrusted(
					await coordinator.read({ authority: expected, ...(signal && { signal }) }),
					{ maxNodes: 16 },
				) as Awaited<ReturnType<RestoreEpochCoordinator["read"]>>;
				signal?.throwIfAborted();
				if (!snapshot || Object.keys(snapshot).length !== 4) return null;
				const lease = captureLease(snapshot.lease, expected);
				return lease.epochSequence === snapshot.highWater &&
					lease.restoreEpoch === snapshot.epochAtHighWater &&
					lease.epochSequence === snapshot.firstSequenceForEpoch &&
					leaseValidAt(lease, now())
					? lease
					: null;
			} catch {
				return null;
			}
		},
	});
}

/** In-memory reference for tests. Production coordinators must persist both indexes outside the restorable database. */
export function createMemoryRestoreEpochCoordinator() {
	const records = new Map<string, { lease: RestoreEpochLease; issued: Map<string, string> }>();
	return Object.freeze({
		publish(raw: RestoreEpochLease): void {
			const lease = captureLease(raw);
			const key = canonicalValueJson(lease.authority);
			const prior = records.get(key);
			const issued = prior?.issued ?? new Map<string, string>();
			if (
				prior &&
				(BigInt(lease.epochSequence) < BigInt(prior.lease.epochSequence) ||
					(lease.epochSequence === prior.lease.epochSequence &&
						lease.restoreEpoch !== prior.lease.restoreEpoch) ||
					(issued.has(lease.restoreEpoch) &&
						issued.get(lease.restoreEpoch) !== lease.epochSequence) ||
					BigInt(lease.generation) < BigInt(prior.lease.generation) ||
					(lease.generation === prior.lease.generation &&
						canonicalValueJson(lease) !== canonicalValueJson(prior.lease)))
			)
				throw new TypeError("Inconsistent restore epoch publication");
			issued.set(lease.restoreEpoch, lease.epochSequence);
			records.set(key, { lease, issued });
		},
		async read({ authority }: RestoreEpochAdmission) {
			const record = records.get(canonicalValueJson(authority));
			const firstSequenceForEpoch = record?.issued.get(record.lease.restoreEpoch);
			if (!record || firstSequenceForEpoch === undefined) return null;
			return {
				lease: record.lease,
				highWater: record.lease.epochSequence,
				epochAtHighWater: record.lease.restoreEpoch,
				firstSequenceForEpoch,
			};
		},
	});
}

export interface RestoreEpochBridgeOptions extends RestoreEpochAdmission {
	readonly source: RestoreEpochAuthority;
	readonly now: () => number;
}

export interface AdmittedRestoreEpochGate extends RestoreEpochGate {
	readonly lease: RestoreEpochLease;
	validAt(time: number): boolean;
}

const admittedGates = new WeakSet<RestoreEpochGate>();

export function isLeaseGate(gate: RestoreEpochGate): gate is AdmittedRestoreEpochGate {
	return admittedGates.has(gate);
}

export async function toRestoreEpochGate({
	source,
	now,
	authority,
	signal,
}: RestoreEpochBridgeOptions): Promise<AdmittedRestoreEpochGate | null> {
	try {
		const expected = captureAuthority(authority);
		signal?.throwIfAborted();
		const lease = captureLease(
			await source.admitLease({ authority: expected, ...(signal && { signal }) }),
			expected,
		);
		const validAt = (time: number) => !signal?.aborted && leaseValidAt(lease, time);
		if (!validAt(now())) return null;
		const gate = Object.freeze({
			lease,
			epoch: lease.restoreEpoch,
			validAt,
			async admitted() {
				return validAt(now());
			},
		});
		admittedGates.add(gate);
		return gate;
	} catch {
		return null;
	}
}

export async function toCheckpointTrustedEpochLease(
	options: RestoreEpochBridgeOptions,
): Promise<CheckpointTrustedState["epochLease"] | null> {
	const gate = await toRestoreEpochGate(options);
	if (!gate) return null;
	const { epochSequence: _sequence, ...lease } = gate.lease;
	return Object.freeze(lease);
}

/** Acquire once inside the transaction. Recheck the same gate at seal. */
export type HierarchyEpochProvider = () => Promise<AdmittedRestoreEpochGate | null>;

export function toHierarchyEpochProvider(
	options: RestoreEpochBridgeOptions,
): HierarchyEpochProvider {
	return () => toRestoreEpochGate(options);
}
