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

interface Measurement {
	samples: Samples;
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
	const { p50, p95, outcome } = one;
	const judged = judge(one.samples, target, confirmation);
	deepStrictEqual({ p50, p95, outcome }, judged, `${where} differs from its samples`);
	const { original, trial } = one.statements;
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
	const planned = SESSIONS.flatMap((session) => fixtures.map((f) => `session ${session}, ${f}`));
	const recorded = blocks.map((b) => `session ${b.session}, ${b.fixture}`);
	deepStrictEqual(
		recorded,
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
		for (const { workload, target, outcome, original, control, trial } of block.work)
			deepStrictEqual(
				outcome,
				judgeWork(original, control, trial, target),
				`the work of ${step}, ${workload} is classified differently`,
			);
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
	for (const { fixture, mode, connection, samples, p50, catalogShare } of profile.results) {
		const where = `the profile of ${fixture}, ${mode}, connection ${connection}`;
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

// The rules above cannot see every edit, for example of a plan or of a sample that is no median.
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
