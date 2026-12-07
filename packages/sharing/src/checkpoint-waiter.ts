import type { CheckpointResult, CheckpointUnavailableReason } from "./checkpoint-codec.js";
import {
	captureCheckpointContext,
	captureCheckpointPayload,
	checkpointCompatibility,
	type CheckpointContext,
	type CheckpointPayload,
} from "./checkpoint-contract.js";
import { createObserverDispatcher, saturatingAdd } from "./observer-dispatcher.js";
import {
	captureDiagnosticClock,
	captureDiagnosticsOptions,
	measureSince,
	observeSettlement,
	ownDataValue,
	readDiagnosticClock,
	zeroCounts,
} from "./operational-diagnostics.js";

export interface CheckpointWaiterClock {
	/** Trusted finite nondecreasing monotonic milliseconds. */
	now(): number;
	setTimeout(callback: () => void, milliseconds: number): unknown;
	clearTimeout(handle: unknown): void;
}
export type CheckpointProbeResult =
	| { readonly status: "met" | "unmet" }
	| { readonly status: "unavailable"; readonly reason: CheckpointUnavailableReason };
export interface CheckpointWaiterOptions {
	readonly verifier: {
		verify(input: {
			readonly token: string;
			readonly expected: CheckpointContext;
		}): Promise<CheckpointResult<CheckpointPayload>>;
	};
	/** Trusted: bounded acquisition/query; settle only after releasing every storage resource.
	 * Must prove ALL floors in one snapshot. Generic callbacks cannot establish SQL pool safety. */
	readonly probe: (
		checkpoint: CheckpointPayload,
		input: {
			readonly signal: AbortSignal;
			readonly remainingMs: number;
		},
	) => Promise<CheckpointProbeResult>;
	readonly clock?: CheckpointWaiterClock;
	readonly pollMs?: number;
	/** Whole zero-wait lifecycle budget, including both validations; 1..1000. */
	readonly operationTimeoutMs?: number;
	readonly limits?: {
		readonly total?: number;
		readonly tenant?: number;
		readonly principal?: number;
		readonly verification?: number;
	};
	/**
	 * Optional factory-local diagnostics, captured once: redacted outcome counts for
	 * `diagnostics()` and, when `observe` is set, one bounded asynchronous observer. Omit to leave
	 * `run` exactly as without diagnostics. Durations use a separate diagnostic clock, never `clock`.
	 */
	readonly diagnostics?: CheckpointWaiterDiagnosticsOptions | undefined;
}

/**
 * One settled `run` call: fixed enums and a duration only. Never the checkpoint token, context,
 * authority, tenant, principal, floors, payload or exception text. `admitted` is freshness evidence
 * that the floors were met, never an authorization allow.
 */
export interface CheckpointWaitObservation {
	readonly type: "checkpoint";
	/** Local ordinal in this waiter; gaps mean dropped observations. */
	readonly sequence: number;
	readonly operation: "checkpointWait";
	readonly settlement: "returned" | "rejected";
	/** `unknown`: a returned value this build does not recognise; neither admitted nor refused. */
	readonly result: "admitted" | "unavailable" | "unknown" | "rejected";
	/** Set only for `unavailable`. */
	readonly reason: CheckpointUnavailableReason | null;
	readonly timing: "measured" | "unavailable";
	readonly durationMs: number | null;
}
/**
 * Diagnostics only; never awaited, its result unused. Called as a plain function from a later
 * timer turn, one call at a time; it must return or yield promptly. The timeout only reports a
 * slow call, and synchronous CPU work in the same process cannot be preempted.
 */
export type CheckpointWaitObserver = (
	observation: CheckpointWaitObservation,
) => void | PromiseLike<void>;
/** Exactly these keys, as data properties; `null`, accessors and unknown keys are rejected. */
export interface CheckpointWaiterDiagnosticsOptions {
	readonly observe?: CheckpointWaitObserver;
	/** Integer 1–1024; default 64. Oldest drops first. */
	readonly queueLimit?: number;
	/** Integer 1–60000; default 1000. Reporting only: a slow call keeps the slot until it settles. */
	readonly observerTimeoutMs?: number;
}
/**
 * Waiter-local, read-only snapshot. Not admission state, not a distributed limiter, and no proof of
 * freshness, reachability or permission. `capacity` is this waiter's aggregate local occupancy
 * only, read live: per-tenant and per-principal buckets never leave the waiter.
 */
export interface CheckpointWaiterDiagnostics {
	readonly scope: "factory-local";
	/** False without `diagnostics`; `totals` then stay 0 while `capacity` is still live. */
	readonly enabled: boolean;
	readonly capacity: {
		/** Reserved probe slots, including ones a late probe still holds after its caller returned. */
		readonly total: number;
		/** Verifications in flight, including ones that outlived their caller's deadline. */
		readonly verifying: number;
	};
	readonly totals: {
		readonly admitted: number;
		readonly unavailable: Readonly<Record<CheckpointUnavailableReason, number>>;
		readonly unknown: number;
		readonly rejected: number;
	};
	readonly timingUnavailable: number;
	readonly observation: {
		readonly status: "disabled" | "healthy" | "degraded" | "stalled";
		readonly queueLimit: number;
		readonly queued: number;
		readonly outstanding: 0 | 1;
		readonly completed: number;
		readonly failed: number;
		readonly timedOut: number;
		readonly dropped: number;
	};
}
export interface CheckpointWaiterRequest {
	readonly checkpoint: string;
	/** Server authenticated context, never inferred from the checkpoint. */
	readonly context: CheckpointContext;
	readonly waitMs: number;
	readonly signal?: AbortSignal;
}
export type CheckpointAdmission =
	| { readonly status: "admitted" }
	| { readonly status: "unavailable"; readonly reason: CheckpointUnavailableReason };
export interface CheckpointWaiter {
	/** Evidence only, never authorization/a transaction. Later protected writes MUST reprove
	 * floors in their own transaction. No success may be reused as a grant. */
	run(request: CheckpointWaiterRequest): Promise<CheckpointAdmission>;
}
/** `createCheckpointWaiter()`'s waiter with its waiter-local diagnostics snapshot. */
export interface CheckpointWaiterWithDiagnostics extends CheckpointWaiter {
	/** Synchronous and side-effect free; never calls the observer. */
	diagnostics(): CheckpointWaiterDiagnostics;
}
const reasons = new Set<CheckpointUnavailableReason>([
	"invalid_checkpoint",
	"expired_checkpoint",
	"incompatible_checkpoint",
	"revoked_checkpoint",
	"dependency_unavailable",
	"epoch_unavailable",
	"unsupported_mode",
	"projection_expired",
	"unmet_floor",
	"waiter_capacity_exceeded",
	"deadline_exceeded",
	"cancelled",
]);
function own(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value))
	)
		throw new Error();
	if (Reflect.ownKeys(value).length > required.length + optional.length) throw new Error();
	const descriptors = Object.getOwnPropertyDescriptors(value);
	if (
		Reflect.ownKeys(descriptors).some(
			(key) =>
				typeof key !== "string" ||
				![...required, ...optional].includes(key) ||
				!descriptors[key]?.enumerable ||
				!("value" in descriptors[key]),
		)
	)
		throw new Error();
	if (required.some((key) => !Object.hasOwn(descriptors, key))) throw new Error();
	return Object.fromEntries(
		Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]),
	);
}
function reason(value: unknown): CheckpointUnavailableReason {
	if (typeof value !== "string" || !reasons.has(value as CheckpointUnavailableReason))
		throw new Error();
	return value === "revoked_checkpoint"
		? "invalid_checkpoint"
		: (value as CheckpointUnavailableReason);
}
const unavailable = (reason: CheckpointUnavailableReason): CheckpointAdmission =>
	Object.freeze({ status: "unavailable", reason });
function integer(value: unknown, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
		throw new TypeError("Invalid checkpoint waiter options");
	return value;
}
const nativeAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get as (
	this: AbortSignal,
) => boolean;
const aborted = (signal: AbortSignal): boolean => nativeAborted.call(signal);
class Stop {
	constructor(readonly reason: CheckpointUnavailableReason) {}
}

/** Per-factory process-local limits, not a distributed/ingress limiter. Hung trusted operations
 * retain capacity until settlement; resetting/replacing this factory does not fence old work. */
export function createCheckpointWaiter(
	options: CheckpointWaiterOptions,
): CheckpointWaiterWithDiagnostics {
	const verify = options.verifier.verify.bind(options.verifier),
		probe = options.probe;
	const pollMs = integer(options.pollMs ?? 50, 25, 250);
	const operationTimeoutMs = integer(options.operationTimeoutMs ?? 1000, 1, 1000);
	const limits = Object.freeze({
		total: integer(options.limits?.total ?? 256, 1, 256),
		tenant: integer(options.limits?.tenant ?? 16, 1, 16),
		principal: integer(options.limits?.principal ?? 4, 1, 4),
		verification: integer(options.limits?.verification ?? 32, 1, 32),
	});
	const clock = options.clock ?? {
		now: () => performance.now(),
		setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	};
	const now = clock.now.bind(clock),
		schedule = clock.setTimeout.bind(clock),
		clear = clock.clearTimeout.bind(clock);
	if (typeof probe !== "function") throw new TypeError("Invalid checkpoint waiter options");
	// Captured after every existing option check, so their precedence is unchanged.
	const recorder = createCheckpointRecorder(options.diagnostics, () => ({ total, verifying }));
	let total = 0,
		verifying = 0;
	const tenants = new Map<string, number>(),
		principals = new Map<string, number>();
	const waiter = {
		async run(request: CheckpointWaiterRequest): Promise<CheckpointAdmission> {
			let token: string,
				context: CheckpointContext,
				waitMs: number,
				signal: AbortSignal | undefined;
			try {
				const row = own(request, ["checkpoint", "context", "waitMs"], ["signal"]);
				if (
					typeof row.checkpoint !== "string" ||
					row.checkpoint.length === 0 ||
					row.checkpoint.length > 8192 ||
					!/^[\x21-\x7e]+$/.test(row.checkpoint)
				)
					throw new Error();
				token = row.checkpoint;
				context = captureCheckpointContext(row.context);
				waitMs = integer(row.waitMs, 0, 5000);
				signal = row.signal as AbortSignal | undefined;
				if (signal !== undefined && aborted(signal)) return unavailable("cancelled");
			} catch {
				return unavailable("invalid_checkpoint");
			}
			let previous = -Infinity;
			const readNow = () => {
				const value = now();
				if (!Number.isFinite(value) || value < previous) throw new Stop("dependency_unavailable");
				previous = value;
				return value;
			};
			let deadline: number;
			try {
				deadline = readNow() + (waitMs || operationTimeoutMs);
				if (!Number.isFinite(deadline)) throw new Error();
			} catch {
				return unavailable("dependency_unavailable");
			}
			const controller = new AbortController();
			let terminal: CheckpointUnavailableReason | undefined,
				finished = false;
			let resolveStop!: (value: Stop) => void;
			const stopped = new Promise<Stop>((resolve) => {
				resolveStop = resolve;
			});
			const stop = (why: CheckpointUnavailableReason) => {
				if (terminal || finished) return;
				terminal = why;
				resolveStop(new Stop(why));
				controller.abort();
			};
			const onAbort = () => stop("cancelled");
			let timer: unknown,
				timerSet = false,
				listener = false;
			let reserved = false,
				pendingProbe = false;
			const a = context.authority;
			// Epoch and operation changes must not create new tenant/principal capacity buckets.
			const tenantKey = JSON.stringify([a.application, a.environment, a.tenant, a.authoritySet]);
			const principalKey = JSON.stringify([
				tenantKey,
				context.principal.type,
				context.principal.id,
			]);
			const release = () => {
				if (!reserved) return;
				reserved = false;
				total--;
				for (const [map, key] of [
					[tenants, tenantKey],
					[principals, principalKey],
				] as const) {
					const next = (map.get(key) ?? 1) - 1;
					if (next) map.set(key, next);
					else map.delete(key);
				}
			};
			const check = () => {
				if (terminal) throw new Stop(terminal);
				if (signal && aborted(signal)) {
					stop("cancelled");
					throw new Stop("cancelled");
				}
				if (readNow() >= deadline) {
					stop("deadline_exceeded");
					throw new Stop("deadline_exceeded");
				}
			};
			const race = async <T>(operation: Promise<T>): Promise<T> => {
				const result = await Promise.race([operation, stopped]);
				if (result instanceof Stop) throw result;
				check();
				return result;
			};
			const validate = async (): Promise<CheckpointPayload> => {
				check();
				if (verifying >= limits.verification) throw new Stop("waiter_capacity_exceeded");
				verifying++;
				const work = Promise.resolve().then(() => {
					check();
					return verify(Object.freeze({ token, expected: context }));
				});
				// Observe both outcomes even when caller deadline wins; capacity is not freed by a timeout.
				const settled = work.then(
					(value) => {
						verifying--;
						return value;
					},
					(error) => {
						verifying--;
						throw error;
					},
				);
				const value = await race(settled);
				const row = own(value, ["status"], ["value", "reason"]);
				if (row.status === "unavailable") {
					own(value, ["status", "reason"]);
					throw new Stop(reason(row.reason));
				}
				if (row.status !== "ok") throw new Error();
				own(value, ["status", "value"]);
				const payload = captureCheckpointPayload(row.value);
				const compatible = checkpointCompatibility(payload, context);
				if (compatible !== "compatible") throw new Stop(compatible);
				return payload;
			};
			let cleanupFailed = false;
			const execute = async (): Promise<CheckpointAdmission> => {
				try {
					if (signal) {
						EventTarget.prototype.addEventListener.call(signal, "abort", onAbort, { once: true });
						listener = true;
					}
					check();
					timer = schedule(() => stop("deadline_exceeded"), Math.max(0, deadline - readNow()));
					timerSet = true;
					let payload = await validate();
					check();
					if (
						total >= limits.total ||
						(tenants.get(tenantKey) ?? 0) >= limits.tenant ||
						(principals.get(principalKey) ?? 0) >= limits.principal
					)
						throw new Stop("waiter_capacity_exceeded");
					reserved = true;
					total++;
					tenants.set(tenantKey, (tenants.get(tenantKey) ?? 0) + 1);
					principals.set(principalKey, (principals.get(principalKey) ?? 0) + 1);
					while (true) {
						check();
						pendingProbe = true;
						const work = Promise.resolve().then(() => {
							check();
							return probe(
								payload,
								Object.freeze({
									signal: controller.signal,
									remainingMs: Math.max(0, deadline - readNow()),
								}),
							);
						});
						const settled = work.then(
							(value) => {
								pendingProbe = false;
								if (finished) release();
								return value;
							},
							(error) => {
								pendingProbe = false;
								if (finished) release();
								throw error;
							},
						);
						const result = await race(settled);
						const row = own(result, ["status"], ["reason"]);
						if (row.status === "unavailable") {
							own(result, ["status", "reason"]);
							throw new Stop(reason(row.reason));
						}
						own(result, ["status"]);
						if (row.status === "met") {
							await validate();
							check();
							return Object.freeze({ status: "admitted" });
						}
						if (row.status !== "unmet") throw new Error();
						if (waitMs === 0) return unavailable("unmet_floor");
						check();
						let sleepTimer: unknown,
							sleeping = false;
						try {
							const sleep = new Promise<void>((resolve) => {
								sleepTimer = schedule(resolve, Math.min(pollMs, deadline - readNow()));
								sleeping = true;
							});
							await race(sleep);
						} finally {
							if (sleeping) clear(sleepTimer);
						}
						payload = await validate();
					}
				} catch (error) {
					return unavailable(error instanceof Stop ? error.reason : "dependency_unavailable");
				} finally {
					finished = true;
					try {
						if (timerSet) clear(timer);
					} catch {
						cleanupFailed = true;
					}
					try {
						if (listener) EventTarget.prototype.removeEventListener.call(signal, "abort", onAbort);
					} catch {
						cleanupFailed = true;
					}
					if (!pendingProbe) release();
				}
			};
			const outcome = await execute();
			return cleanupFailed ? unavailable("dependency_unavailable") : outcome;
		},
	};
	const run = waiter.run;
	return Object.freeze({
		// Without diagnostics this is the original method; with them, one observation per call of the
		// final public result, through a rethrowing wrapper that never awaits the observer.
		run: recorder.observed
			? (request: CheckpointWaiterRequest) =>
					recorder.observed?.(() => run(request)) as Promise<CheckpointAdmission>
			: run,
		diagnostics: () => recorder.snapshot(),
	});
}

const CHECKPOINT_REASONS = [...reasons];

function createCheckpointRecorder(
	options: unknown,
	capacity: () => { readonly total: number; readonly verifying: number },
): {
	readonly observed:
		| ((call: () => Promise<CheckpointAdmission>) => Promise<CheckpointAdmission>)
		| undefined;
	snapshot(): CheckpointWaiterDiagnostics;
} {
	const captured = captureDiagnosticsOptions<CheckpointWaitObservation>(
		options,
		"Invalid checkpoint waiter diagnostics options",
	);
	const now = captured ? captureDiagnosticClock() : undefined;
	const dispatcher = createObserverDispatcher<CheckpointWaitObservation>(captured?.dispatch, now);
	const unavailableTotals = zeroCounts(CHECKPOINT_REASONS);
	const totals = { admitted: 0, unknown: 0, rejected: 0 };
	let timingUnavailable = 0;
	let sequence = 0;
	const classify = (value: unknown): Pick<CheckpointWaitObservation, "result" | "reason"> => {
		const status = ownDataValue(value, "status");
		if (status === "admitted") return { result: "admitted", reason: null };
		const why = ownDataValue(value, "reason");
		if (
			status === "unavailable" &&
			typeof why === "string" &&
			reasons.has(why as CheckpointUnavailableReason)
		)
			return { result: "unavailable", reason: why as CheckpointUnavailableReason };
		return { result: "unknown", reason: null };
	};
	const observed = captured
		? (call: () => Promise<CheckpointAdmission>) => {
				const started = readDiagnosticClock(now);
				return observeSettlement(call, (settlement, value) => {
					const timing = measureSince(now, started);
					const { result, reason } =
						settlement === "rejected"
							? { result: "rejected" as const, reason: null }
							: classify(value);
					if (result === "unavailable" && reason)
						unavailableTotals[reason] = saturatingAdd(unavailableTotals[reason], 1);
					else if (result !== "unavailable") totals[result] = saturatingAdd(totals[result], 1);
					if (timing.timing === "unavailable")
						timingUnavailable = saturatingAdd(timingUnavailable, 1);
					sequence = saturatingAdd(sequence, 1);
					dispatcher.enqueue(
						Object.freeze({
							type: "checkpoint",
							sequence,
							operation: "checkpointWait",
							settlement,
							result,
							reason,
							...timing,
						}),
					);
				});
			}
		: undefined;
	return Object.freeze({
		observed,
		snapshot(): CheckpointWaiterDiagnostics {
			const live = capacity();
			return Object.freeze({
				scope: "factory-local",
				enabled: captured !== undefined,
				capacity: Object.freeze({ total: live.total, verifying: live.verifying }),
				totals: Object.freeze({
					...totals,
					unavailable: Object.freeze({ ...unavailableTotals }),
				}),
				timingUnavailable,
				observation: dispatcher.state(),
			});
		},
	});
}
