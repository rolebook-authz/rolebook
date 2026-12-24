import { RECONNECT_MAX_MS, RECONNECT_MIN_MS } from "./constants.js";
export function reconnectDelay(attempt: number, random = Math.random): number {
	if (!Number.isSafeInteger(attempt) || attempt < 0) throw new RangeError("Invalid attempt");
	const jitter = random();
	if (jitter < 0 || jitter > 1 || !Number.isFinite(jitter))
		throw new RangeError("Invalid random value");
	return jitter * Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** attempt);
}
