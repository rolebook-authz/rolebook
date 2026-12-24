// The fixed plan of the ROLEBOOK-230 comparison, committed before its first timed sample.
// Nothing in this file changes afterwards. No database here.
//
// Known when this was written: the published evidence of ROLEBOOK-206. On its fixture, which is
// the "two tables" fixture below, the catalog call took about 3.0 of the 4.6 ms of a database
// second page and read 173 blocks. Nobody had run, explained or timed the alternative SQL.

export const WARMUPS = 5;
export const SCREENING = 21;
export const CONFIRMATION = 101;

// Step 1, the profile. Below this share of the elapsed median, the trial stops there. The share
// is the median catalog elapsed time over the median total elapsed time of the same SCREENING
// calls: the database second page on the larger fixture, over one warm direct connection.
export const PROFILE_SHARE = 0.2;

// Step 2, the comparison. Two sessions, each with a new fixture and new connections, and in each
// session both fixtures. The larger one goes first, so that a stop always has its numbers.
export const SESSIONS = [1, 2] as const;
export const FIXTURES = { larger: 198, "two tables": 0 } as const; // unrelated ten-column tables
export type Fixture = keyof typeof FIXTURES;
export const MODES = ["database", "checked"] as const;
export const WORKLOADS = [
	"second page",
	"checkKey",
	"second pageWithTotal",
	"first page",
	"deep continuation", // after 14 pages
	"complete traversal",
	"concurrent second page", // CONCURRENCY calls at once over CONNECTIONS connections
	"cold registration", // on a new connection
	"cold first page", // of a registered handle, on a new connection
] as const;
export const CONCURRENCY = 8;
export const CONNECTIONS = 2;
export const isTarget = (fixture: Fixture, mode: string, workload: string) =>
	fixture === "larger" && mode === "database" && workload === "second page";

export const REGRESSION_LIMIT = 1.1; // p50, p95 and median root blocks of every workload
export const TARGET_MEDIAN = 0.9; // elapsed p50 of the target
export const TARGET_BLOCKS = 0.8; // median catalog root blocks of the target
export const NOISE_CEILING = 0.1; // the smallest margin above, for each statistic
export const REPLAYS = 5; // EXPLAIN replays of each workload, one for a complete traversal

// Timed work starts after three consecutive windows with at least this share of idle CPU. One wait
// lasts at most WAIT_MINUTES. After MAX_BUSY_WAITS of them in one run, what is left stays unrun.
export const MINIMUM_IDLE = 0.6;
export const IDLE_WINDOWS = 3;
export const WINDOW_SECONDS = 10;
export const WAIT_MINUTES = 60;
export const MAX_BUSY_WAITS = 3;

export type Outcome = "pass" | "confirm" | "stop" | "inconclusive" | "unrun";
export interface Samples {
	readonly original: readonly number[];
	readonly trial: readonly number[];
	readonly controlA: readonly number[];
	readonly controlB: readonly number[];
}
// Nearest rank. 21 samples use sorted observations 11 and 20, 101 use 51 and 96.
export function rank(samples: readonly number[], p: number) {
	const value = [...samples].sort((a, b) => a - b)[Math.ceil(p * samples.length) - 1];
	if (value === undefined) throw Error("no samples");
	return value;
}
export const noise = (a: number, b: number) => (a + b === 0 ? 0 : Math.abs(a - b) / ((a + b) / 2));
export const ratio = (trial: number, original: number) =>
	original === 0 ? (trial === 0 ? 1 : Infinity) : trial / original;

// Elapsed time of one workload in one session. The screening counts when its control is quiet and
// every limit holds. Anything else gets one confirmation on new connections, which then decides
// alone. A noisy confirmation is inconclusive. There is no third comparison in a session.
export function judge(samples: Samples, target: boolean, confirmation: boolean) {
	const wanted = confirmation ? CONFIRMATION : SCREENING;
	for (const arm of Object.values(samples)) if (arm.length !== wanted) throw Error("incomplete");
	const at = (p: number) => {
		const original = rank(samples.original, p);
		const trial = rank(samples.trial, p);
		return {
			original,
			trial,
			ratio: ratio(trial, original),
			noise: noise(rank(samples.controlA, p), rank(samples.controlB, p)),
		};
	};
	const p50 = at(0.5);
	const p95 = at(0.95);
	const quiet = p50.noise < NOISE_CEILING && p95.noise < NOISE_CEILING;
	const within =
		p50.ratio <= (target ? TARGET_MEDIAN : REGRESSION_LIMIT) && p95.ratio <= REGRESSION_LIMIT;
	const outcome: Outcome =
		quiet && within ? "pass" : !confirmation ? "confirm" : quiet ? "stop" : "inconclusive";
	return { p50, p95, outcome };
}

// Medians of the untimed counters. They need no confirmation.
export interface Work {
	readonly calls: number;
	readonly rootBlocks: number;
	readonly catalogBlocks: number;
}
export function judgeWork(original: Work, control: Work, trial: Work, target: boolean): Outcome {
	if (trial.calls !== original.calls) return "stop";
	for (const key of ["rootBlocks", "catalogBlocks"] as const)
		if (noise(original[key], control[key]) >= NOISE_CEILING) return "inconclusive";
	if (ratio(trial.rootBlocks, original.rootBlocks) > REGRESSION_LIMIT) return "stop";
	if (target && ratio(trial.catalogBlocks, original.catalogBlocks) > TARGET_BLOCKS) return "stop";
	return "pass";
}

// One fixture in one session. A different result, key, total or refusal is a difference.
export interface Block {
	readonly session: number;
	readonly fixture: Fixture;
	state: "started" | "done" | "different";
	work: { outcome: Outcome }[];
	results: { outcome: string }[];
}
// GO needs every workload to pass in both sessions. A stop ends the trial after its block. A block
// or confirmation that was interrupted is never repeated and leaves the trial inconclusive.
export function verdict(blocks: readonly Block[], unrun = false) {
	const outcomes = blocks.flatMap((b) => [...b.work, ...b.results].map((r) => r.outcome));
	if (blocks.some((b) => b.state === "different") || outcomes.includes("stop")) return "STOP";
	const broken = unrun || blocks.some((b) => b.state === "started");
	if (!broken && outcomes.includes("confirm")) return "PENDING";
	if (!broken && blocks.length < SESSIONS.length * Object.keys(FIXTURES).length) return "PENDING";
	return !broken && outcomes.every((o) => o === "pass") ? "GO" : "INCONCLUSIVE";
}
