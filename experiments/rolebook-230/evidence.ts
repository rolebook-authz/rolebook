// Checks the committed records of ROLEBOOK-230 against the frozen rules in plan.ts. `verdict` there
// does not look at which blocks and workloads it gets, so completeness is checked here. No database.
import { deepStrictEqual, ok } from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Block,
	type Fixture,
	FIXTURES,
	IDLE_WINDOWS,
	isTarget,
	judge,
	judgeWork,
	MINIMUM_IDLE,
	MODES,
	type Outcome,
	PROFILE_SHARE,
	rank,
	type Samples,
	SCREENING,
	SESSIONS,
	verdict,
	WARMUPS,
	type Work,
	WORKLOADS,
} from "./plan.js";

export const RECORDS = ["evidence.json", "evidence.log", "profile.json", "profile.log"] as const;
export type Files = Record<
	(typeof RECORDS)[number] | "plan.ts" | "catalog-access.patch" | "README.md",
	string
>;
export function readFiles(): Files {
	const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");
	return {
		"evidence.json": read("evidence.json"),
		"evidence.log": read("evidence.log"),
		"profile.json": read("profile.json"),
		"profile.log": read("profile.log"),
		"plan.ts": read("plan.ts"),
		"catalog-access.patch": read("catalog-access.patch"),
		"README.md": read("README.md"),
	};
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

// The profile ran before the alternative existed, with the patch of commit 4bd154349.
const PROFILE_PATCH = "b4f9493b63f92bf962791d93b1c5de5813c405150615c988f5b43b1532ab43d7";

// What the benchmark records for each measurement. A missing number would pass the comparisons of
// plan.ts as NaN, so every one has to be there.
const ARMS = ["original", "control", "trial"] as const;
const COUNTERS = ["calls", "rows", "bytes", "failed", "rootBlocks", "catalogBlocks"];
const REPLAYED = ["catalogPlanningBlocks", "catalogPlanningMs", "catalogExecutionMs"];
const SAMPLES = ["original", "trial", "controlA", "controlB"];
const PROFILE_PARTS = [
	"total",
	"connectionWait",
	"beginSettingsAndLocks",
	"catalog",
	"betweenCatalogAndAuthority",
	"authority",
	"candidates",
	"commit",
	"otherJavaScript",
	"decode",
	"decodeAndAdmit",
];
const EXPLAINED = ["catalogPlanningMs", "catalogExecutionMs", "transferAndDriver"];

interface Measurement {
	samples: Samples;
	idleCpu: number;
	medianOfLongestConnectionWait: object;
	statements: Record<"original" | "trial", { catalog: number; alternative: number }>;
	p50: unknown;
	p95: unknown;
	outcome: string;
}
interface Evidence {
	verdict: string;
	busyWaits: number;
	unrun?: boolean;
	idleCpuBeforeStart: Record<string, number[]>;
	environment: { revision: string };
	blocks: (Omit<Block, "work" | "results"> & {
		work: (Record<"original" | "control" | "trial", Work> & {
			workload: string;
			target: boolean;
			outcome: Outcome;
		})[];
		results: {
			workload: string;
			mode: string;
			name: string;
			target: boolean;
			outcome: string;
			screening: Measurement;
			confirmation?: Measurement;
		}[];
	})[];
}
interface Profile {
	verdict: string;
	share: number;
	rules: unknown;
	idleCpuBeforeStart: Record<string, number[]>;
	environment: { revision: string };
	results: {
		fixture: string;
		mode: string;
		connection: string;
		calls: number;
		rootBlocks: number;
		catalogBlocks: number;
		catalogPlanningBlocks: number;
		idleCpu: number;
		explained: object;
		catalogShare: number;
		p50: Record<string, number>;
		samples: Record<string, number[]>;
	}[];
}

const fixtures = Object.keys(FIXTURES) as Fixture[];
const workloads = MODES.flatMap((mode) =>
	WORKLOADS.map((name) => ({ mode, name, workload: `${mode} ${name}` })),
);
const round = (value: number) => Number(value.toFixed(3));

function checkRevision(revision: string, patch: string, plan: string, file: string) {
	const [commit = "", ...digests] = revision.split(", ");
	ok(/^[a-f0-9]{40}$/.test(commit), `${file} names no commit`);
	deepStrictEqual(digests, [`patch ${patch}`, `plan ${plan}`], `${file} names other files`);
}
function checkKeys(record: object, keys: readonly string[], where: string) {
	deepStrictEqual(Object.keys(record).toSorted(), keys.toSorted(), `${where} is not complete`);
}
function checkNumbers(values: readonly unknown[], where: string) {
	const valid = values.every((value) => Number.isFinite(value) && Number(value) >= 0);
	ok(valid, `${where} has a value that is no measurement`);
}
// The log has to consist of exactly these steps, with times that never go back.
function checkLog(log: string, steps: string[], file: string) {
	ok(log.endsWith("\n"), `${file} is cut off`);
	const lines = log.slice(0, -1).split("\n");
	const seen = lines.map((line) => line.slice(line.indexOf(" ") + 1));
	deepStrictEqual(seen, steps, `${file} and its JSON file differ`);
	let last = 0;
	for (const line of lines) {
		const stamp = line.slice(0, line.indexOf(" "));
		const at = Date.parse(stamp);
		ok(at >= last && new Date(at).toISOString() === stamp, `${file} has a wrong time ${stamp}`);
		last = at;
	}
}
function idle(record: Record<string, number[]>, key: string) {
	const windows = record[key];
	ok(windows?.length === IDLE_WINDOWS, `no idle CPU for ${key}`);
	checkNumbers(windows, `the idle CPU before ${key}`);
	ok(
		windows.every((share) => share >= MINIMUM_IDLE && share <= 1),
		`the host was busy before ${key}`,
	);
	return ["waiting for a quiet host", `quiet, idle ${windows.join(" ")}`];
}
function checkMeasurement(
	one: Measurement,
	name: string,
	target: boolean,
	confirmation: boolean,
	where: string,
) {
	const { p50, p95, outcome, idleCpu, medianOfLongestConnectionWait: waits } = one;
	checkKeys(one.samples, SAMPLES, `the samples of ${where}`);
	checkNumbers(Object.values(one.samples).flat(), `the samples of ${where}`);
	checkKeys(waits, SAMPLES, `the connection waits of ${where}`);
	checkNumbers([...Object.values(waits), idleCpu], where);
	const judged = judge(one.samples, target, confirmation);
	deepStrictEqual({ p50, p95, outcome }, judged, `${where} differs from its samples`);
	const { original, trial } = one.statements;
	checkNumbers(
		[original.catalog, original.alternative, trial.catalog, trial.alternative],
		`the statement counts of ${where}`,
	);
	ok(
		trial.catalog > 0 &&
			original.catalog === 3 * trial.catalog && // the original and both control samples
			original.alternative === 0 &&
			trial.alternative === (name === "cold registration" ? 0 : trial.catalog),
		`${where} ran other statements`,
	);
	return judged.outcome;
}

export function checkEvidence(files: Files) {
	const evidence: Evidence = JSON.parse(files["evidence.json"]);
	const { blocks, idleCpuBeforeStart } = evidence;
	checkRevision(
		evidence.environment.revision,
		digest(files["catalog-access.patch"]),
		digest(files["plan.ts"]),
		"evidence.json",
	);
	ok(evidence.busyWaits === 0 && evidence.unrun === undefined, "the run was not complete");

	// The recorded blocks are the first ones of the plan, each once and in order.
	const planned = SESSIONS.flatMap((session) => fixtures.map((fixture) => ({ session, fixture })));
	deepStrictEqual(
		blocks.map(({ session, fixture }) => ({ session, fixture })),
		planned.slice(0, blocks.length),
		"the blocks are not those of the plan",
	);

	const steps: string[] = [];
	const waits: string[] = [];
	for (const [i, block] of blocks.entries()) {
		const step = `session ${block.session}, ${block.fixture}`;
		ok(block.state === "done", `${step} is not done`);
		ok(verdict(blocks.slice(0, i)) === "PENDING", `the trial had ended before ${step}`);
		const expected = workloads.map((w) => ({
			...w,
			target: isTarget(block.fixture, w.mode, w.name),
		}));
		deepStrictEqual(
			block.results.map(({ mode, name, workload, target }) => ({ mode, name, workload, target })),
			expected,
			`${step} does not have the workloads of the plan`,
		);
		deepStrictEqual(
			block.work.map(({ workload, target }) => ({ workload, target })),
			expected.map(({ workload, target }) => ({ workload, target })),
			`${step} does not have the work of every workload`,
		);
		for (const { workload, target, outcome, ...arms } of block.work) {
			const where = `the work of ${step}, ${workload}`;
			// Concurrent workloads are not replayed. Their block counts are zeros that stand for this.
			const replayed = !workload.includes(" concurrent ");
			for (const name of ARMS) {
				const arm = arms[name];
				checkKeys(arm, replayed ? [...COUNTERS, ...REPLAYED] : COUNTERS, `${where}, ${name},`);
				checkNumbers(Object.values(arm), `${where}, ${name},`);
				ok(
					[arm.rootBlocks, arm.catalogBlocks].every((blocks) => blocks > 0 === replayed),
					`${where}, ${name}, has blocks only if it was replayed`,
				);
			}
			deepStrictEqual(
				outcome,
				judgeWork(arms.original, arms.control, arms.trial, target),
				`${where} is classified differently`,
			);
		}
		waits.push(step);
		steps.push(...idle(idleCpuBeforeStart, step));
		steps.push(...expected.map(({ workload }) => `screening ${step}, ${workload}`));
		steps.push(`untimed counters of ${step}`);
		for (const { workload, name, target, outcome, screening, confirmation } of block.results) {
			const where = `${step}, ${workload}`;
			let decided = checkMeasurement(screening, name, target, false, where);
			ok((decided === "confirm") === (confirmation !== undefined), `${where} has other phases`);
			if (confirmation) {
				const confirming = `${step}, confirming ${workload}`;
				waits.push(confirming);
				steps.push(...idle(idleCpuBeforeStart, confirming), `confirming ${where}`);
				decided = checkMeasurement(confirmation, name, target, true, `${where}, confirmed,`);
			}
			deepStrictEqual(outcome, decided, `${where} is classified differently`);
		}
	}
	deepStrictEqual(Object.keys(idleCpuBeforeStart), waits, "idle CPU of other steps");
	ok(evidence.verdict !== "PENDING", "the trial is not decided");
	deepStrictEqual(evidence.verdict, verdict(blocks), "the rules give another verdict");
	checkLog(files["evidence.log"], [...steps, `verdict ${evidence.verdict}`], "evidence.log");
	return evidence.verdict;
}

export function checkProfile(files: Files) {
	const profile: Profile = JSON.parse(files["profile.json"]);
	checkRevision(
		profile.environment.revision,
		PROFILE_PATCH,
		digest(files["plan.ts"]),
		"profile.json",
	);
	const cases = fixtures.flatMap((fixture) =>
		MODES.flatMap((mode) =>
			["one", "new for each call"].map((connection) => ({ fixture, mode, connection })),
		),
	);
	deepStrictEqual(
		profile.results.map(({ fixture, mode, connection }) => ({ fixture, mode, connection })),
		cases,
		"the profile does not have the cases of the plan",
	);
	for (const result of profile.results) {
		const { fixture, mode, connection, samples, p50, catalogShare, explained } = result;
		const where = `the profile of ${fixture}, ${mode}, connection ${connection}`;
		checkKeys(samples, PROFILE_PARTS, `the samples of ${where}`);
		checkNumbers(Object.values(samples).flat(), `the samples of ${where}`);
		checkKeys(explained, EXPLAINED, `the EXPLAIN times of ${where}`);
		const { calls, rootBlocks, catalogBlocks, catalogPlanningBlocks, idleCpu } = result;
		checkNumbers(
			[
				...Object.values(explained),
				calls,
				rootBlocks,
				catalogBlocks,
				catalogPlanningBlocks,
				idleCpu,
			],
			where,
		);
		ok(
			Object.values(samples).every((all) => all.length === SCREENING),
			`${where} is incomplete`,
		);
		const medians = Object.fromEntries(
			Object.entries(samples).map(([part, all]) => [part, rank(all, 0.5)]),
		);
		deepStrictEqual(p50, medians, `${where} differs from its samples`);
		deepStrictEqual(catalogShare, round(Number(p50.catalog) / Number(p50.total)), where);
	}
	const gate = profile.results[0]?.p50;
	const share = Number(gate?.catalog) / Number(gate?.total);
	deepStrictEqual(profile.share, share, "the profile's share differs from its samples");
	deepStrictEqual(
		profile.verdict,
		share < PROFILE_SHARE ? "STOP" : "BUILD",
		"the rules give another profile verdict",
	);
	deepStrictEqual(
		profile.rules,
		{ warmups: WARMUPS, calls: SCREENING, minimumShare: PROFILE_SHARE },
		"the profile has other rules",
	);
	deepStrictEqual(Object.keys(profile.idleCpuBeforeStart), fixtures, "idle CPU of other fixtures");
	const steps = fixtures.flatMap((fixture) => [
		...idle(profile.idleCpuBeforeStart, fixture),
		...MODES.flatMap((mode) =>
			["one connection", "new connections"].map(
				(connection) => `profiling ${fixture}, ${mode}, ${connection}`,
			),
		),
	]);
	checkLog(files["profile.log"], steps, "profile.log");
	return profile.verdict;
}

// The rules above cannot see every edit, for example of a plan, of the idle CPU during a workload, or
// of a sample that is neither a median nor a 95th percentile.
export function checkDigests(files: Files) {
	for (const name of RECORDS) {
		const line = `${digest(files[name])}  ${name}\n`;
		ok(files["README.md"].includes(line), `README.md does not record this ${name}`);
	}
}

if (import.meta.main) {
	const files = readFiles();
	const results = [checkProfile(files), checkEvidence(files)];
	checkDigests(files);
	console.log(`the recorded profile says ${results[0]}, the recorded comparison ${results[1]}`);
}
