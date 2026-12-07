import { MAX_UNCERTAINTY_MS } from "./constants.js";
import { refuse } from "./failure.js";
import { isNonNegativeInteger } from "./json.js";
import { readRecord } from "./record.js";
import type { ClockReading } from "./types.js";

/**
 * One operation's view of the configured clock. Every reading must be a closed
 * `{nowMs, uncertaintyMs}` of safe integers with `0 <= uncertaintyMs <= 120000` and
 * `nowMs - uncertaintyMs >= 0`, and the central time never decreases within the operation. An
 * absent, throwing, malformed or regressing clock is `clock_unqualified`.
 */
export class ClockSession {
	readonly #now: () => unknown;
	#last = -1;

	constructor(now: () => unknown) {
		this.#now = now;
	}

	read(): ClockReading {
		let raw: unknown;
		try {
			raw = this.#now();
		} catch {
			refuse("clock_unqualified");
		}
		const reading = readRecord(raw, ["nowMs", "uncertaintyMs"]);
		if (reading === undefined) refuse("clock_unqualified");
		const { nowMs, uncertaintyMs } = reading;
		if (!isNonNegativeInteger(nowMs) || !isNonNegativeInteger(uncertaintyMs))
			refuse("clock_unqualified");
		if (uncertaintyMs > MAX_UNCERTAINTY_MS || nowMs - uncertaintyMs < 0 || nowMs < this.#last)
			refuse("clock_unqualified");
		this.#last = nowMs;
		return { nowMs, uncertaintyMs };
	}
}

/** The times one validation checks; bundles and issuer metadata share this shape. */
export interface BundleTimes {
	readonly issuedAtMs: number;
	readonly notBeforeMs: number;
	readonly expiresAtMs: number;
	readonly observedAtMs: number;
	readonly maxFactAgeMs: number;
}

export interface Interval {
	readonly notBeforeMs: number;
	readonly expiresAtMs: number;
}

/** Valid only when `now - u >= notBefore` and `now + u < expires`; equality at expiry is expired. */
export function checkInterval(reading: ClockReading, interval: Interval): void {
	if (reading.nowMs - reading.uncertaintyMs < interval.notBeforeMs) refuse("not_yet_valid");
	if (reading.nowMs + reading.uncertaintyMs >= interval.expiresAtMs) refuse("expired");
}

/**
 * The full time validation of a bundle under its lease and key: elapsed-time progress past the
 * installed lease's issue time and the durable anchor (the slot's last update and the namespace
 * high-water, whichever is later), the lease, key and bundle intervals, no future issue or
 * observation, and fact freshness.
 */
export function checkTimes(
	reading: ClockReading,
	lease: Interval & { readonly issuedAtMs: number },
	key: Interval,
	bundle: BundleTimes,
	anchorMs: number,
): void {
	const latest = reading.nowMs + reading.uncertaintyMs;
	if (latest < lease.issuedAtMs || latest < anchorMs) refuse("clock_unqualified");
	checkInterval(reading, lease);
	checkInterval(reading, key);
	if (bundle.observedAtMs > latest) refuse("incomplete_snapshot");
	if (bundle.issuedAtMs > latest) refuse("not_yet_valid");
	checkInterval(reading, bundle);
	if (latest >= bundle.observedAtMs + bundle.maxFactAgeMs) refuse("incomplete_snapshot");
}
