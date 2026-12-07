const DATE_LIMIT_MS = 8_640_000_000_000_000;

export function validEpochMs(value: unknown): value is number {
	return (
		typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= DATE_LIMIT_MS
	);
}

/** Proof intervals also admit sub-millisecond instants and permanent authority. */
export function validEnd(end: number): boolean {
	return end === Infinity || (Number.isFinite(end) && Math.abs(end) <= DATE_LIMIT_MS);
}
