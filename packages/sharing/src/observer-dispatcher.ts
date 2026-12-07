/**
 * @internal Single-flight, bounded, report-only observer dispatch shared by every diagnostics
 * recorder in this package (outbox delivery, sharing operations, checkpoint waits). Not exported
 * from any entry point.
 *
 * - At most one observer call is outstanding. A call that times out keeps that slot until it
 *   actually settles; the timeout only reports it.
 * - Observations wait in a FIFO of at most `queueLimit`; the oldest drops first and every drop is
 *   counted.
 * - The observer is called as a plain function (`this` undefined) from a fresh timer turn, so it
 *   never runs inside the operation that recorded the observation and cannot recurse into itself.
 * - Nothing observer-supplied runs when a timeout fires: there is no abort signal or callback.
 * - Synchronous work that overruns the timeout is measured at settlement and counted once.
 * - A throwing observer, a rejected result and a throwing `then` are all contained.
 */
export interface ObserverDispatchConfig<T> {
	readonly observe: (observation: T) => void | PromiseLike<void>;
	readonly queueLimit: number;
	readonly observerTimeoutMs: number;
}

export type ObserverDispatchStatus = "disabled" | "healthy" | "degraded" | "stalled";

export interface ObserverDispatchState {
	readonly status: ObserverDispatchStatus;
	readonly queueLimit: number;
	readonly queued: number;
	readonly outstanding: 0 | 1;
	readonly completed: number;
	readonly failed: number;
	readonly timedOut: number;
	/** Lifetime total; never resets, while `status` can recover. */
	readonly dropped: number;
}

export interface ObserverDispatcher<T> {
	/** Queue one observation. Never throws and never calls the observer synchronously. */
	enqueue(observation: T): void;
	state(): ObserverDispatchState;
}

export const saturatingAdd = (value: number, amount: number): number =>
	Math.min(Number.MAX_SAFE_INTEGER, value + amount);

/**
 * `config` undefined disables observation (state reports `disabled`, `enqueue` is a no-op).
 * `now` is a diagnostic-only monotonic clock; undefined or faulting means overrun is not measured.
 */
export function createObserverDispatcher<T>(
	config: ObserverDispatchConfig<T> | undefined,
	now: (() => number) | undefined,
): ObserverDispatcher<T> {
	const elapsedSince = (start: number | undefined) => {
		if (now === undefined || start === undefined) return 0;
		try {
			return now() - start;
		} catch {
			return 0;
		}
	};
	const queue: T[] = [];
	const counts = { completed: 0, failed: 0, timedOut: 0, dropped: 0 };
	let troubled = false;
	let outstanding: { timedOut: boolean } | undefined;
	let scheduled = false;

	function schedule() {
		if (!config || scheduled || outstanding || queue.length === 0) return;
		scheduled = true;
		setTimeout(dispatch, 0);
	}
	function dispatch() {
		scheduled = false;
		if (!config || outstanding) return;
		if (queue.length === 0) return;
		const observation = queue.shift() as T;
		const call = { timedOut: false };
		outstanding = call;
		const observe = config.observe;
		const timeoutMs = config.observerTimeoutMs;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeOut = () => {
			// Counted once per call, whether the timer or the settlement notices first.
			if (call.timedOut) return;
			call.timedOut = true;
			counts.timedOut = saturatingAdd(counts.timedOut, 1);
			troubled = true;
		};
		let started: number | undefined;
		const settle = (ok: boolean) => {
			if (outstanding !== call) return;
			if (timer !== undefined) clearTimeout(timer);
			outstanding = undefined;
			// Synchronous work can overrun and settle before the timer gets a turn.
			if (elapsedSince(started) > timeoutMs) timeOut();
			if (!call.timedOut) {
				if (ok) {
					counts.completed = saturatingAdd(counts.completed, 1);
					troubled = false;
				} else {
					counts.failed = saturatingAdd(counts.failed, 1);
					troubled = true;
				}
			}
			schedule();
		};
		timer = setTimeout(() => {
			timer = undefined;
			if (outstanding !== call) return;
			// Report only. Nothing observer-supplied runs here (no abort listeners, no callbacks),
			// and the call stays pinned in the single slot until it settles.
			timeOut();
		}, timeoutMs);
		try {
			(timer as { unref?: () => void }).unref?.();
		} catch {
			/* Keeping the process alive is the conservative fallback. */
		}
		let pending: Promise<unknown>;
		try {
			try {
				started = now?.();
			} catch {
				started = undefined;
			}
			// A plain call: `this` is undefined, never the captured options object.
			const returned = observe(observation);
			// Adopting through a resolve function turns a throwing `then` getter into a rejection.
			pending = new Promise((resolve) => resolve(returned));
		} catch {
			pending = Promise.reject(new Error("observer threw"));
		}
		pending.then(
			() => settle(true),
			() => settle(false),
		);
	}
	return Object.freeze({
		enqueue(observation: T) {
			try {
				if (!config) return;
				if (queue.length >= config.queueLimit) {
					queue.shift();
					counts.dropped = saturatingAdd(counts.dropped, 1);
					troubled = true;
				}
				queue.push(observation);
				schedule();
			} catch {
				/* Diagnostics are best effort and never reach the recording operation. */
			}
		},
		state(): ObserverDispatchState {
			return Object.freeze({
				status: !config
					? "disabled"
					: outstanding?.timedOut
						? "stalled"
						: troubled
							? "degraded"
							: "healthy",
				queueLimit: config?.queueLimit ?? 0,
				queued: queue.length,
				outstanding: outstanding ? 1 : 0,
				...counts,
			});
		},
	});
}
