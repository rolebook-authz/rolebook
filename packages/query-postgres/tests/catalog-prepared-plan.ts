// The comparison rules, fixed before the first timed sample. No database here.
//
// Second attempt. The first one started on 2026-12-23 and was killed by a time limit
// while it waited for a quiet host before its fourth confirmation. It wrote its file
// only at the end, so every sample was lost and nobody saw a timing. This attempt
// keeps the rules and workloads, runs on a newer main, saves every finished step and
// may resume only confirmations that never started. There is no third attempt.
export const WARMUPS = 5;
export const SCREENING = 21;
export const CONFIRMATION = 101;
export const REGRESSION_LIMIT = 1.1;
export const NOISE_CEILING = 0.1;
export const TARGET_RATIO = 0.75;
// Share of idle CPU in three consecutive ten-second windows before timed work.
export const MINIMUM_IDLE = 0.6;

export interface Samples {
	readonly original: readonly number[];
	readonly named: readonly number[];
	readonly controlA: readonly number[];
	readonly controlB: readonly number[];
}
// Nearest rank. 21 samples use sorted observations 11 and 20, 101 use 51 and 96.
export function rank(samples: readonly number[], p: number) {
	const value = [...samples].sort((a, b) => a - b)[Math.ceil(p * samples.length) - 1];
	if (value === undefined) throw Error("no samples");
	return value;
}
const noise = (a: number, b: number) => (a + b === 0 ? 0 : Math.abs(a - b) / ((a + b) / 2));
const ratio = (candidate: number, baseline: number) =>
	baseline === 0 ? (candidate === 0 ? 1 : Infinity) : candidate / baseline;

export function judge(samples: Samples, target: boolean, confirmation: boolean) {
	const wanted = confirmation ? CONFIRMATION : SCREENING;
	for (const arm of Object.values(samples)) if (arm.length !== wanted) throw Error("incomplete");
	const at = (p: number) => {
		const original = rank(samples.original, p);
		const named = rank(samples.named, p);
		return {
			original,
			named,
			ratio: ratio(named, original),
			noise: noise(rank(samples.controlA, p), rank(samples.controlB, p)),
		};
	};
	const p50 = at(0.5);
	const p95 = at(0.95);
	const quiet = p50.noise < NOISE_CEILING && p95.noise < NOISE_CEILING;
	const within =
		p50.ratio <= REGRESSION_LIMIT &&
		p95.ratio <= REGRESSION_LIMIT &&
		(!target || p50.ratio <= TARGET_RATIO);
	const outcome =
		quiet && within ? "pass" : !confirmation ? "confirm" : quiet ? "stop" : "inconclusive";
	return { p50, p95, outcome } as const;
}

// Calls and root blocks need no confirmation. Targets may not change at all.
export function workStops(original: number, named: number, target: boolean) {
	return target ? named !== original : ratio(named, original) > REGRESSION_LIMIT;
}
