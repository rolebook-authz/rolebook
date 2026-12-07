import { WATCHDOG_POLL_MS } from "./constants.js";
import type { ErrorCode } from "./types.js";

/** Rejection handler for promises whose failure must not escape (stream cancel, diagnostics). */
export function swallow(): void {
	// Intentionally empty.
}

/** Thrown when a clock reading is unavailable, malformed or goes backwards. */
export class ClockFault extends Error {
	constructor() {
		super("clock unavailable");
		this.name = "ClockFault";
	}
}

/** Shared monotonic floor for one service instance: no reading may be below an earlier one. */
export class MonotonicFloor {
	last: number;
	// Explicit, not a field initializer: Bun 1.4.2 coverage counts an implicit initializer as an
	// uncalled function even when instances are constructed.
	constructor() {
		this.last = 0;
	}
}

/**
 * Checked readings for one request. Monotonic readings must be finite, nonnegative and never
 * below any earlier reading in this service. Wall readings must be nonnegative safe integers and
 * never below an earlier wall reading in this request. Any violation throws `ClockFault`.
 */
export class RequestClock {
	#lastWall = -1;
	constructor(
		private readonly wallSource: () => unknown,
		private readonly monotonicSource: () => unknown,
		private readonly floor: MonotonicFloor,
	) {}

	monotonic(): number {
		let value: unknown;
		try {
			value = this.monotonicSource();
		} catch {
			throw new ClockFault();
		}
		if (
			typeof value !== "number" ||
			!Number.isFinite(value) ||
			value < 0 ||
			value < this.floor.last
		)
			throw new ClockFault();
		this.floor.last = value;
		return value;
	}

	get lastWall() {
		return this.#lastWall;
	}
	wall(): number {
		let value: unknown;
		try {
			value = this.wallSource();
		} catch {
			throw new ClockFault();
		}
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
			throw new ClockFault();
		if (value < this.#lastWall) throw new ClockFault();
		this.#lastWall = value;
		return value;
	}
}

/** A counting semaphore with no queue: callers either get a permit now or are refused. */
export class Gate {
	#used = 0;
	constructor(readonly capacity: number) {}
	tryAcquire(): boolean {
		if (this.#used >= this.capacity) return false;
		this.#used++;
		return true;
	}
	release(): void {
		this.#used--;
	}
}

/** Per-scope capacity. Lives across registry replacements so held permits stay counted. */
export interface ScopeGates {
	readonly requests: Gate;
	readonly providers: Gate;
}

export type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

export type Raced<T> =
	| { readonly kind: "settled"; readonly result: Settled<T> }
	| { readonly kind: "deadline" }
	| { readonly kind: "aborted" }
	| { readonly kind: "clock" };

/**
 * Waits for `work` until the monotonic `deadline`, an abort of `signal`, or a clock fault. The
 * watchdog re-reads the monotonic clock at least every `WATCHDOG_POLL_MS`; a timer firing is only
 * a prompt to re-read, never evidence that time passed. `work` must never reject.
 */
export function raceDeadline<T>(
	work: Promise<Settled<T>>,
	deadline: number,
	signal: AbortSignal,
	clock: RequestClock,
): Promise<Raced<T>> {
	return new Promise((resolve) => {
		let done = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const onAbort = (): void => finish({ kind: "aborted" });
		const finish = (outcome: Raced<T>): void => {
			if (done) return;
			done = true;
			if (timer !== undefined) clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			resolve(outcome);
		};
		const watch = (): void => {
			timer = undefined;
			if (done) return;
			let now: number;
			try {
				now = clock.monotonic();
			} catch {
				finish({ kind: "clock" });
				return;
			}
			// The clock function is configured code: it may abort the request or close the service,
			// which finishes this race synchronously. A finished race never re-arms its watchdog.
			if (done) return;
			if (now >= deadline) {
				finish({ kind: "deadline" });
				return;
			}
			timer = setTimeout(watch, Math.min(WATCHDOG_POLL_MS, Math.max(1, Math.ceil(deadline - now))));
		};
		if (signal.aborted) {
			finish({ kind: "aborted" });
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		void work.then((result) => finish({ kind: "settled", result }));
		watch();
	});
}

/**
 * The lifetime of one admitted request. Its global and scope permits are released only when the
 * response has been produced AND every callback it started has settled, so an abandoned callback
 * keeps occupying the capacity it actually uses.
 */
export class RequestTask {
	readonly controller = new AbortController();
	abortCode: ErrorCode | undefined;
	/** The instance's request permit, set once the request authenticated and took it. */
	processGate: Gate | undefined;
	scopeGate: Gate | undefined;
	#outstanding = 0;
	#responded = false;
	#released = false;

	constructor(private readonly onRelease: (task: RequestTask) => void) {}

	abort(code: ErrorCode): void {
		if (this.controller.signal.aborted) return;
		this.abortCode = code;
		this.controller.abort();
	}

	/**
	 * Starts a tracked callback with its own abort signal, linked to the request's. The returned
	 * promise never rejects. `onSettle` runs once the callback's own promise settles, however late.
	 */
	start<T>(
		call: (signal: AbortSignal) => unknown,
		onSettle?: () => void,
	): { readonly settled: Promise<Settled<T>>; readonly abort: () => void } {
		const child = new AbortController();
		const parent = this.controller.signal;
		const onParentAbort = (): void => child.abort();
		this.#outstanding++;
		let promise: Promise<unknown>;
		if (parent.aborted || this.#responded) {
			// Work is never started for an aborted or already answered request (its abort notice
			// may still be pending on a later task); the permit bookkeeping still runs.
			child.abort();
			promise = Promise.reject(new Error("aborted before start"));
		} else {
			parent.addEventListener("abort", onParentAbort, { once: true });
			try {
				promise = Promise.resolve(call(child.signal));
			} catch (error) {
				promise = Promise.reject(error);
			}
		}
		const settled = promise.then(
			(value): Settled<T> => ({ ok: true, value: value as T }),
			(): Settled<T> => ({ ok: false }),
		);
		void settled.then(() => {
			parent.removeEventListener("abort", onParentAbort);
			this.#outstanding--;
			if (onSettle) onSettle();
			this.#maybeRelease();
		});
		return { settled, abort: () => child.abort() };
	}

	respond(): void {
		this.#responded = true;
		// Cooperative callbacks still running learn that their result can no longer be used. The
		// abort is delivered on a later task, never synchronously: abort listeners are application
		// code, and none may run between the handler's final guard and its return.
		if (this.#outstanding > 0) setTimeout(() => this.abort("internal_fault"), 0);
		this.#maybeRelease();
	}

	#maybeRelease(): void {
		if (this.#released || !this.#responded || this.#outstanding !== 0) return;
		this.#released = true;
		this.onRelease(this);
	}
}
