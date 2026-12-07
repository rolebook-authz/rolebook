/**
 * @internal Helpers shared by the sharing and checkpoint diagnostics recorders. Not exported from
 * any entry point. Nothing here reads a policy, sharing or checkpoint clock, and nothing here is an
 * input to authorization, admission, fencing or retry decisions.
 */
import type { ObserverDispatchConfig } from "./observer-dispatcher.js";

export const DEFAULT_DIAGNOSTICS_QUEUE_LIMIT = 64;
export const DEFAULT_DIAGNOSTICS_OBSERVER_TIMEOUT_MS = 1000;

const OPTION_KEYS: readonly string[] = ["observe", "queueLimit", "observerTimeoutMs"];
const integerIn = (value: unknown, minimum: number, maximum: number) =>
	typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum;

export interface CapturedDiagnosticsOptions<T> {
	/** Undefined: counting only, no observer. */
	readonly dispatch: ObserverDispatchConfig<T> | undefined;
}

/**
 * Strict, accessor-free capture. `undefined` disables diagnostics. Anything else must be a plain
 * object (prototype `Object.prototype` or `null`) whose own keys are only `observe`, `queueLimit`
 * and `observerTimeoutMs`, each an enumerable data property; accessors are rejected without being
 * invoked, `null` values and unknown or symbol keys are rejected, and only an omitted or
 * `undefined` value takes the default. Every failure is one fixed `TypeError(message)`.
 */
export function captureDiagnosticsOptions<T>(
	options: unknown,
	message: string,
): CapturedDiagnosticsOptions<T> | undefined {
	if (options === undefined) return undefined;
	const invalid = () => new TypeError(message);
	if (!options || typeof options !== "object") throw invalid();
	let observe: unknown, queueLimit: unknown, observerTimeoutMs: unknown;
	try {
		const prototype = Object.getPrototypeOf(options);
		if (prototype !== Object.prototype && prototype !== null) throw invalid();
		const values: Record<string, unknown> = {};
		for (const key of Reflect.ownKeys(options)) {
			if (typeof key !== "string" || !OPTION_KEYS.includes(key)) throw invalid();
			const descriptor = Object.getOwnPropertyDescriptor(options, key);
			if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) throw invalid();
			values[key] = descriptor.value;
		}
		({ observe, queueLimit, observerTimeoutMs } = values);
	} catch {
		// A proxy trap that throws, like any other malformed shape, is the same fixed error.
		throw invalid();
	}
	if (queueLimit === undefined) queueLimit = DEFAULT_DIAGNOSTICS_QUEUE_LIMIT;
	if (observerTimeoutMs === undefined) observerTimeoutMs = DEFAULT_DIAGNOSTICS_OBSERVER_TIMEOUT_MS;
	if (
		(observe !== undefined && typeof observe !== "function") ||
		!integerIn(queueLimit, 1, 1024) ||
		!integerIn(observerTimeoutMs, 1, 60000)
	)
		throw invalid();
	return Object.freeze({
		dispatch:
			observe === undefined
				? undefined
				: Object.freeze({
						observe: observe as ObserverDispatchConfig<T>["observe"],
						queueLimit: queueLimit as number,
						observerTimeoutMs: observerTimeoutMs as number,
					}),
	});
}

/**
 * A diagnostic-only monotonic clock: `performance.now` bound to `performance`, captured once and
 * probed. Undefined when it is missing or faults; then every duration is `timing: "unavailable"`.
 */
export function captureDiagnosticClock(): (() => number) | undefined {
	try {
		const clock = globalThis.performance;
		const now = clock.now.bind(clock);
		now();
		return now;
	} catch {
		return undefined;
	}
}

export function readDiagnosticClock(now: (() => number) | undefined): number | undefined {
	if (now === undefined) return undefined;
	try {
		const value = now();
		return typeof value === "number" && Number.isFinite(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export type DiagnosticTiming =
	| { readonly timing: "measured"; readonly durationMs: number }
	| { readonly timing: "unavailable"; readonly durationMs: null };

/** Finite and nonnegative, or explicitly unavailable; never NaN, Infinity or negative. */
export function measureSince(
	now: (() => number) | undefined,
	start: number | undefined,
): DiagnosticTiming {
	const end = start === undefined ? undefined : readDiagnosticClock(now);
	if (start !== undefined && end !== undefined) {
		const durationMs = end - start;
		if (Number.isFinite(durationMs) && durationMs >= 0) return { timing: "measured", durationMs };
	}
	return { timing: "unavailable", durationMs: null };
}

const nativeThen = Promise.prototype.then;

/**
 * Run `call` once and report how it settled, without changing what the caller sees. A synchronous
 * throw is rethrown unchanged. A native promise is replaced by a rethrowing derivative, so the
 * caller gets the identical value or exception object and a floating rejection is still exactly one
 * unhandled rejection; nothing swallows it and nothing awaits an observer. `onSettled` must not
 * throw; it is additionally guarded here.
 */
export function observeSettlement<T>(
	call: () => T,
	onSettled: (settlement: "returned" | "rejected", value?: unknown) => void,
): T {
	const report = (settlement: "returned" | "rejected", value?: unknown) => {
		try {
			onSettled(settlement, value);
		} catch {
			/* Diagnostics never reach the operation. */
		}
	};
	let returned: T;
	try {
		returned = call();
	} catch (error) {
		report("rejected");
		throw error;
	}
	if (!(returned instanceof Promise)) {
		report("returned", returned);
		return returned;
	}
	return nativeThen.call(
		returned,
		(value: unknown) => {
			report("returned", value);
			return value;
		},
		(error: unknown) => {
			report("rejected");
			throw error;
		},
	) as T;
}

/** The value of an own data property, without invoking a getter; undefined otherwise or on fault. */
export function ownDataValue(value: unknown, key: string): unknown {
	if (!value || typeof value !== "object") return undefined;
	try {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		return descriptor && "value" in descriptor ? descriptor.value : undefined;
	} catch {
		return undefined;
	}
}

export function zeroCounts<K extends string>(keys: readonly K[]): Record<K, number> {
	return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}
