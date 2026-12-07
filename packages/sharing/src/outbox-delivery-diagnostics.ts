import { createObserverDispatcher } from "./observer-dispatcher.js";
import type { OutboxDeliveryBatch, OutboxDeliveryOutcome } from "./outbox-delivery-worker.js";

export type OutboxDeliveryUnresolvedReason = Extract<
	OutboxDeliveryOutcome,
	{ status: "unresolved" }
>["reason"];
/** How one `runOnce` call ended, from this worker's point of view. */
export type OutboxDeliveryRunResult =
	| "completed"
	| "stopped"
	| "busy"
	| "invalid-input"
	| "claim-failed"
	| "claim-overflow";
/**
 * Redacted per-run observation: enums and counts only. It never carries environment, event,
 * tenant or subject identifiers, generations, kinds, payloads, exception text or quarantine reasons.
 */
export interface OutboxDeliveryObservation {
	readonly type: "run";
	/** Local ordinal of this run on this worker instance; gaps mean dropped observations. */
	readonly sequence: number;
	readonly result: OutboxDeliveryRunResult;
	/**
	 * Claims this pass processed. After `claim-failed` it is 0, which does not prove that no lease
	 * was taken: the claim may have committed before its response failed.
	 */
	readonly claimed: number;
	readonly acknowledged: number;
	readonly retried: number;
	readonly quarantined: number;
	readonly stale: number;
	readonly unresolved: number;
	readonly unresolvedReasons: Readonly<Record<OutboxDeliveryUnresolvedReason, number>>;
}
/**
 * Diagnostics only; delivery does not await its result or use its return value. It is called as a
 * plain function (`this` is undefined): bind a class method yourself. It must return or yield
 * promptly: the timeout only reports a slow call and cannot cancel it, and nothing in the same
 * process can preempt synchronous CPU work. A call whose measured duration exceeds the timeout,
 * including synchronous work that settles before the timer can run, counts as timed out once.
 */
export type OutboxDeliveryObserver = (
	observation: OutboxDeliveryObservation,
) => void | PromiseLike<void>;
/** Exactly these keys; `null` values and unknown keys are rejected rather than defaulted. */
export interface OutboxDeliveryDiagnosticsOptions {
	readonly observe: OutboxDeliveryObserver;
	/** Observations held while the observer is busy. Integer 1–1024; default 64. Oldest drops first. */
	readonly queueLimit?: number;
	/**
	 * Wait before an observer call counts as timed out. Integer 1–60000; default 1000. Reporting
	 * only: a timed-out call is not cancelled and keeps the single observer slot until it settles.
	 */
	readonly observerTimeoutMs?: number;
}
export const DEFAULT_OUTBOX_OBSERVER_QUEUE_LIMIT: number = 64;
export const DEFAULT_OUTBOX_OBSERVER_TIMEOUT_MS: number = 1000;
/** Worker-local, read-only snapshot. It is not backlog, database, sink or global production health. */
export interface OutboxDeliveryDiagnostics {
	readonly scope: "worker-local";
	/** `draining`: a pass returned while a started sink is still running, so new runs are refused. */
	readonly worker: "idle" | "running" | "draining";
	readonly detachedSinks: number;
	/** From the most recent run of this worker only. */
	readonly delivery: "no-runs" | "clear" | "attention";
	readonly lastRun: OutboxDeliveryObservation | null;
	readonly totals: {
		readonly runs: Readonly<Record<OutboxDeliveryRunResult, number>>;
		readonly claimed: number;
		readonly acknowledged: number;
		readonly retried: number;
		readonly quarantined: number;
		readonly stale: number;
		readonly unresolved: Readonly<Record<OutboxDeliveryUnresolvedReason, number>>;
	};
	readonly observation: {
		readonly status: "disabled" | "healthy" | "degraded" | "stalled";
		readonly queueLimit: number;
		readonly queued: number;
		readonly outstanding: 0 | 1;
		readonly completed: number;
		readonly failed: number;
		readonly timedOut: number;
		/** Process-lifetime total for this worker; never resets, while `status` can recover. */
		readonly dropped: number;
	};
}

const RESULTS: readonly OutboxDeliveryRunResult[] = [
	"completed",
	"stopped",
	"busy",
	"invalid-input",
	"claim-failed",
	"claim-overflow",
];
const REASONS: readonly OutboxDeliveryUnresolvedReason[] = [
	"sink-error",
	"invalid-result",
	"sink-unresolved",
	"aborted",
	"timeout",
	"settlement-error",
];
const STATUSES = ["acknowledged", "retried", "quarantined", "stale"] as const;
const zeroes = <K extends string>(keys: readonly K[]) =>
	Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
const add = (value: number, amount: number) => Math.min(Number.MAX_SAFE_INTEGER, value + amount);
const integerIn = (value: unknown, minimum: number, maximum: number) =>
	typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum;

interface CapturedOptions {
	readonly observe: OutboxDeliveryObserver;
	readonly queueLimit: number;
	readonly observerTimeoutMs: number;
}
const OPTION_KEYS: readonly string[] = ["observe", "queueLimit", "observerTimeoutMs"];
function capture(options: unknown): CapturedOptions | undefined {
	if (options === undefined) return undefined;
	const invalid = () => new TypeError("Invalid outbox delivery diagnostics options");
	if (!options || typeof options !== "object") throw invalid();
	let observe: unknown, queueLimit: unknown, observerTimeoutMs: unknown;
	try {
		if (
			Reflect.ownKeys(options).some((key) => typeof key !== "string" || !OPTION_KEYS.includes(key))
		)
			throw invalid();
		({ observe, queueLimit, observerTimeoutMs } = options as Record<string, unknown>);
	} catch {
		throw invalid();
	}
	// Only an omitted (or undefined) value takes the default; null is a mistake, not a default.
	if (queueLimit === undefined) queueLimit = DEFAULT_OUTBOX_OBSERVER_QUEUE_LIMIT;
	if (observerTimeoutMs === undefined) observerTimeoutMs = DEFAULT_OUTBOX_OBSERVER_TIMEOUT_MS;
	if (
		typeof observe !== "function" ||
		!integerIn(queueLimit, 1, 1024) ||
		!integerIn(observerTimeoutMs, 1, 60000)
	)
		throw invalid();
	return Object.freeze({
		observe: observe as OutboxDeliveryObserver,
		queueLimit: queueLimit as number,
		observerTimeoutMs: observerTimeoutMs as number,
	});
}

/** @internal Run-state probe supplied by the worker; read only when a snapshot is taken. */
export interface OutboxDeliveryRunState {
	readonly running: () => boolean;
	readonly detachedSinks: () => number;
}
/** @internal */
export interface OutboxDeliveryRecorder {
	record(result: OutboxDeliveryRunResult, batch?: OutboxDeliveryBatch): void;
	snapshot(): OutboxDeliveryDiagnostics;
}

/**
 * @internal Validates and captures options at construction. Every public path catches its own
 * faults, so recording can never throw into, delay or alter a delivery pass.
 */
export function createOutboxDeliveryRecorder(
	options: unknown,
	state: OutboxDeliveryRunState,
): OutboxDeliveryRecorder {
	const config = capture(options);
	// Diagnostic-only monotonic clock, captured once; it never feeds delivery or policy decisions.
	let now: (() => number) | undefined;
	try {
		const clock = globalThis.performance;
		now = clock.now.bind(clock);
		now();
	} catch {
		now = undefined;
	}
	const runs = zeroes(RESULTS);
	const unresolved = zeroes(REASONS);
	const totals = { claimed: 0, ...zeroes(STATUSES) };
	let sequence = 0;
	let lastRun: OutboxDeliveryObservation | null = null;
	// The single-flight, bounded, report-only dispatch shared with the other recorders.
	const dispatcher = createObserverDispatcher<OutboxDeliveryObservation>(config, now);

	function observationOf(
		result: OutboxDeliveryRunResult,
		batch: OutboxDeliveryBatch | undefined,
	): OutboxDeliveryObservation {
		const statuses = zeroes(STATUSES);
		const reasons = zeroes(REASONS);
		let unresolvedCount = 0;
		for (const outcome of batch?.outcomes ?? []) {
			if (outcome.status === "unresolved") {
				reasons[outcome.reason] = add(reasons[outcome.reason], 1);
				unresolvedCount++;
			} else statuses[outcome.status]++;
		}
		sequence = add(sequence, 1);
		return Object.freeze({
			type: "run",
			sequence,
			result,
			claimed: batch?.outcomes.length ?? 0,
			...statuses,
			unresolved: unresolvedCount,
			unresolvedReasons: Object.freeze(reasons),
		});
	}
	return Object.freeze({
		record(result: OutboxDeliveryRunResult, batch?: OutboxDeliveryBatch) {
			try {
				const observation = observationOf(result, batch);
				lastRun = observation;
				runs[result] = add(runs[result], 1);
				totals.claimed = add(totals.claimed, observation.claimed);
				for (const status of STATUSES) totals[status] = add(totals[status], observation[status]);
				for (const reason of REASONS)
					unresolved[reason] = add(unresolved[reason], observation.unresolvedReasons[reason]);
				dispatcher.enqueue(observation);
			} catch {
				/* Diagnostics are best effort and never reach the delivery pass. */
			}
		},
		snapshot(): OutboxDeliveryDiagnostics {
			const running = state.running();
			const detachedSinks = state.detachedSinks();
			const last = lastRun;
			return Object.freeze({
				scope: "worker-local",
				worker: running ? "running" : detachedSinks > 0 ? "draining" : "idle",
				detachedSinks,
				delivery: !last
					? "no-runs"
					: last.result === "completed" && last.acknowledged === last.claimed
						? "clear"
						: "attention",
				lastRun: last,
				totals: Object.freeze({
					runs: Object.freeze({ ...runs }),
					...totals,
					unresolved: Object.freeze({ ...unresolved }),
				}),
				observation: dispatcher.state(),
			});
		},
	});
}
