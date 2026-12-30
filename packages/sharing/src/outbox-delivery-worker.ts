import {
	createOutboxDeliveryRecorder,
	type OutboxDeliveryDiagnostics,
	type OutboxDeliveryDiagnosticsOptions,
	type OutboxDeliveryRunResult,
} from "./outbox-delivery-diagnostics.js";

/** A stable external-effect identity. The trusted outbox supplies an immutable payload. */
export interface OutboxDeliveryEvent {
	readonly environmentId: string;
	readonly eventId: string;
	readonly kind: string;
	readonly payload: unknown;
}
export interface OutboxDeliveryToken {
	readonly environmentId: string;
	readonly eventId: string;
	readonly generation: string;
}
export interface OutboxDeliveryClaim {
	readonly eventId: string;
	readonly kind: string;
	readonly payload: unknown;
	readonly deliveryToken: OutboxDeliveryToken;
}
/** Trusted storage port; claim must release its transaction before resolving. */
export interface OutboxDeliveryPort {
	claim(input: {
		readonly limit: number;
		readonly leaseMs: number;
	}): Promise<readonly OutboxDeliveryClaim[]>;
	acknowledge(token: OutboxDeliveryToken): Promise<boolean>;
	retry(token: OutboxDeliveryToken, input: { readonly delayMs: number }): Promise<boolean>;
	quarantine(
		token: OutboxDeliveryToken,
		input: { readonly reason: string },
	): Promise<OutboxDeliveryToken | undefined>;
}
export type OutboxDeliveryDecision =
	| { readonly status: "delivered" }
	| { readonly status: "retry"; readonly delayMs: number }
	| { readonly status: "quarantine"; readonly reason: string }
	| { readonly status: "unresolved" };
export type OutboxDeliverySink = (
	event: OutboxDeliveryEvent,
	input: { readonly signal: AbortSignal },
) => Promise<OutboxDeliveryDecision>;
export interface OutboxDeliveryOptions {
	readonly batchSize: number;
	readonly leaseMs: number;
	readonly deliveryTimeoutMs: number;
	readonly deliver: OutboxDeliverySink;
	/** Optional redacted observer; omitted or undefined reports observation as `disabled`. */
	readonly diagnostics?: OutboxDeliveryDiagnosticsOptions | undefined;
}
export type OutboxDeliveryOutcome = {
	readonly environmentId: string;
	readonly eventId: string;
	readonly generation: string;
} & (
	| { readonly status: "acknowledged" | "retried" | "quarantined" | "stale" }
	| {
			readonly status: "unresolved";
			readonly reason:
				| "sink-error"
				| "invalid-result"
				| "sink-unresolved"
				| "aborted"
				| "timeout"
				| "settlement-error";
	  }
);
export interface OutboxDeliveryBatch {
	readonly stopped: boolean;
	readonly outcomes: readonly OutboxDeliveryOutcome[];
}
export interface OutboxDeliveryWorker {
	runOnce(input?: { readonly signal?: AbortSignal }): Promise<OutboxDeliveryBatch>;
}
/** The shared worker with a redacted, worker-local, read-only diagnostics snapshot. */
export interface OutboxDeliveryWorkerWithDiagnostics extends OutboxDeliveryWorker {
	diagnostics(): OutboxDeliveryDiagnostics;
}
const bounded = (value: number, minimum: number, maximum: number) =>
	Number.isInteger(value) && value >= minimum && value <= maximum;
function monotonicNow(): number {
	try {
		return performance.now();
	} catch {
		return Number.NaN;
	}
}
function decision(value: unknown): OutboxDeliveryDecision | undefined {
	if (
		!value ||
		typeof value !== "object" ||
		![Object.prototype, null].includes(Object.getPrototypeOf(value))
	)
		return undefined;
	const descriptors = Object.getOwnPropertyDescriptors(value);
	if (
		Reflect.ownKeys(value).some(
			(key) =>
				typeof key !== "string" || !descriptors[key]?.enumerable || !("value" in descriptors[key]),
		)
	)
		return undefined;
	const captured = Object.fromEntries(
		Object.entries(descriptors).map(([key, property]) => [key, property.value]),
	);
	const keys = Object.keys(captured).sort().join(",");
	if ((captured.status === "delivered" || captured.status === "unresolved") && keys === "status")
		return { status: captured.status };
	if (
		captured.status === "retry" &&
		keys === "delayMs,status" &&
		bounded(captured.delayMs, 0, 300000)
	)
		return { status: "retry", delayMs: captured.delayMs };
	if (
		captured.status === "quarantine" &&
		keys === "reason,status" &&
		typeof captured.reason === "string" &&
		captured.reason.trim().length > 0 &&
		captured.reason.length <= 1024 &&
		!captured.reason.includes("\0")
	)
		return { status: "quarantine", reason: captured.reason };
	return undefined;
}
/** One bounded pass; no daemon, automatic classification, lease renewal or sink-effect rollback. */
export function createOutboxDeliveryWorker(
	options: OutboxDeliveryOptions & { readonly outbox: OutboxDeliveryPort },
): OutboxDeliveryWorkerWithDiagnostics {
	const { batchSize, leaseMs, deliveryTimeoutMs, deliver, outbox, diagnostics } = options;
	if (
		!bounded(batchSize, 1, 32) ||
		!bounded(leaseMs, 1, 300000) ||
		!bounded(deliveryTimeoutMs, 1, leaseMs) ||
		typeof deliver !== "function"
	)
		throw new TypeError("Invalid outbox delivery worker options");
	const claim = outbox.claim.bind(outbox),
		acknowledge = outbox.acknowledge.bind(outbox),
		retry = outbox.retry.bind(outbox),
		quarantine = outbox.quarantine.bind(outbox);
	let running = false;
	const pending = new Set<Promise<unknown>>();
	// Validated and captured here, before any claim; diagnostics never feed back into a pass.
	const recorder = createOutboxDeliveryRecorder(diagnostics, {
		running: () => running,
		detachedSinks: () => (running ? 0 : pending.size),
	});
	const core = {
		async runOnce(
			input: { readonly signal?: AbortSignal } = {},
			failure: { result: OutboxDeliveryRunResult },
		): Promise<OutboxDeliveryBatch> {
			if (running || pending.size) {
				failure.result = "busy";
				throw new Error("Outbox delivery worker is busy");
			}
			const signal = input.signal;
			if (signal !== undefined && !(signal instanceof AbortSignal))
				throw new TypeError("Expected an AbortSignal");
			const initiallyAborted = signal?.aborted;
			const controller = new AbortController();
			let stopReason: "aborted" | "timeout" = "aborted";
			const abort = () => controller.abort();
			const timeOut = () => {
				if (!controller.signal.aborted) {
					stopReason = "timeout";
					controller.abort(new Error("Outbox sink deadline exceeded"));
				}
			};
			let onAbort: (() => void) | undefined;
			const cancelled = new Promise<{ type: "cancelled" }>((resolve) => {
				onAbort = () => resolve({ type: "cancelled" });
				controller.signal.addEventListener("abort", onAbort, { once: true });
			});
			running = true;
			try {
				if (initiallyAborted) abort();
				else signal?.addEventListener("abort", abort, { once: true });
				if (controller.signal.aborted)
					return Object.freeze({ stopped: true, outcomes: Object.freeze([]) });
				// From here on a fault comes from the storage port or its batch, not caller input.
				failure.result = "claim-failed";
				let claims: readonly OutboxDeliveryClaim[];
				try {
					claims = await claim({ limit: batchSize, leaseMs });
				} catch {
					throw new Error("Outbox claim failed; reconcile possible committed leases");
				}
				if (claims.length > batchSize) {
					failure.result = "claim-overflow";
					throw new TypeError("Outbox exceeded the delivery batch bound");
				}
				let settlementTail: Promise<void> = Promise.resolve();
				const outcomes = await Promise.all(
					claims.map(async (item): Promise<OutboxDeliveryOutcome> => {
						const token = Object.freeze({ ...item.deliveryToken });
						const identity = {
							environmentId: token.environmentId,
							eventId: item.eventId,
							generation: token.generation,
						};
						const unresolved = (
							reason: Extract<OutboxDeliveryOutcome, { status: "unresolved" }>["reason"],
						): OutboxDeliveryOutcome =>
							Object.freeze({ ...identity, status: "unresolved", reason });
						if (controller.signal.aborted) return unresolved(stopReason);
						const event = Object.freeze({
							environmentId: token.environmentId,
							eventId: item.eventId,
							kind: item.kind,
							payload: item.payload,
						});
						// Time queued behind synchronous work in sibling sinks counts toward this deadline.
						const started = monotonicNow();
						if (!Number.isFinite(started)) {
							timeOut();
							return unresolved(stopReason);
						}
						const checkDeadline = () => {
							const elapsed = monotonicNow() - started;
							if (!(elapsed >= 0 && elapsed <= deliveryTimeoutMs)) timeOut();
						};
						const delivery = Promise.resolve().then(() => {
							if (controller.signal.aborted) throw controller.signal.reason;
							checkDeadline();
							if (controller.signal.aborted) throw controller.signal.reason;
							try {
								return deliver(event, Object.freeze({ signal: controller.signal }));
							} finally {
								// A blocking sink can exhaust its budget before even returning a promise.
								checkDeadline();
							}
						});
						pending.add(delivery);
						void delivery.then(
							() => pending.delete(delivery),
							() => pending.delete(delivery),
						);
						const timer = setTimeout(timeOut, deliveryTimeoutMs);
						let observed:
							| { type: "value"; value: unknown }
							| { type: "error"; error: unknown }
							| { type: "cancelled" };
						try {
							observed = await Promise.race([
								delivery.then(
									(value) => ({ type: "value" as const, value }),
									(error) => ({ type: "error" as const, error }),
								),
								cancelled,
							]);
							if (!controller.signal.aborted) checkDeadline();
						} finally {
							clearTimeout(timer);
						}
						if (controller.signal.aborted || observed.type === "cancelled")
							return unresolved(stopReason);
						if (observed.type === "error") return unresolved("sink-error");
						let selected: OutboxDeliveryDecision | undefined;
						try {
							selected = decision(observed.value);
						} catch {
							return unresolved("invalid-result");
						}
						if (!selected) return unresolved("invalid-result");
						if (selected.status === "unresolved") return unresolved("sink-unresolved");
						if (controller.signal.aborted) return unresolved(stopReason);
						const previousSettlement = settlementTail;
						let releaseSettlement: (() => void) | undefined;
						settlementTail = new Promise<void>((resolve) => {
							releaseSettlement = resolve;
						});
						await previousSettlement;
						try {
							if (controller.signal.aborted) return unresolved(stopReason);
							const accepted =
								selected.status === "delivered"
									? await acknowledge(token)
									: selected.status === "retry"
										? await retry(token, { delayMs: selected.delayMs })
										: await quarantine(token, { reason: selected.reason });
							return Object.freeze({
								...identity,
								status: !accepted
									? "stale"
									: selected.status === "delivered"
										? "acknowledged"
										: selected.status === "retry"
											? "retried"
											: "quarantined",
							});
						} catch {
							return unresolved("settlement-error");
						} finally {
							releaseSettlement?.();
						}
					}),
				);
				return Object.freeze({
					stopped: controller.signal.aborted,
					outcomes: Object.freeze(outcomes),
				});
			} finally {
				running = false;
				if (onAbort) controller.signal.removeEventListener("abort", onAbort);
				try {
					signal?.removeEventListener("abort", abort);
				} catch {
					/* A hostile caller signal must not strand worker ownership. */
				}
			}
		},
	};
	return Object.freeze({
		async runOnce(input?: { readonly signal?: AbortSignal }): Promise<OutboxDeliveryBatch> {
			const failure: { result: OutboxDeliveryRunResult } = { result: "invalid-input" };
			let batch: OutboxDeliveryBatch;
			try {
				batch = await core.runOnce(input, failure);
			} catch (error) {
				// Rethrow the identical exception from this returned promise, so a floating
				// rejection stays unhandled exactly as without diagnostics. The recorder catches its
				// own faults and only enqueues; the observer is never awaited here.
				recorder.record(failure.result);
				throw error;
			}
			recorder.record(batch.stopped ? "stopped" : "completed", batch);
			return batch;
		},
		diagnostics: () => recorder.snapshot(),
	});
}
