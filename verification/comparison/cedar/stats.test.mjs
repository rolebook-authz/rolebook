import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { coldStart } from "./lib/cold.mjs";
import {
	builtCrateProblems,
	fixtureJson,
	lockedCrateProblems,
	readJson,
	readText,
	ROOT,
} from "./lib/pins.mjs";
import {
	expectedCases,
	originalPayload,
	parseResult,
	readEvidence,
	reserveResult,
	RESULTS,
	writeResult,
} from "./lib/results.mjs";
import {
	combinePairs,
	combineSessions,
	INCONCLUSIVE,
	judge,
	judgeRuntime,
	LEAD,
	NO_LEAD,
	noise,
	rank,
} from "./lib/stats.mjs";

const plan = readJson(`${ROOT}plan.json`);
const pins = readJson(`${ROOT}pins.json`);
const cases = fixtureJson("cases.json");
const inputs = { plan, cases, cedar: pins.cedarWasm.version };

const arm = (value, p95 = value) => ({
	run: { p50: value, p95 },
	request: { p50: value, p95 },
	cases: { only: { p50: value, p95 } },
});
const engine = (value, control = [value, value]) => ({
	main: arm(value),
	control: control.map((each) => arm(each)),
});
const series = (length) => Array.from({ length }, (_, index) => length - index);

test("ranks are observations 11 and 20 of 21, and 51 and 96 of 101", () => {
	assert.deepEqual([rank(series(21), 0.5), rank(series(21), 0.95)], [11, 20]);
	assert.deepEqual([rank(series(101), 0.5), rank(series(101), 0.95)], [51, 96]);
	assert.throws(() => rank([], 0.5));
});

test("noise is relative to the mean and two zeros give zero", () => {
	assert.equal(noise(0, 0), 0);
	assert.equal(noise(90, 110), 0.2);
	assert.equal(noise(110, 90), 0.2);
});

test("a quiet 20% difference is ahead in one direction only", () => {
	const fast = judge(engine(80), engine(100), plan);
	assert.deepEqual(fast, {
		ahead: true,
		thresholds: [],
		noisy: [],
		unresolved: [],
		statistics: 6,
	});
	const slow = judge(engine(100), engine(80), plan);
	assert.equal(slow.ahead, false);
	assert.equal(slow.unresolved.length, 6);
});

test("the margin includes exactly 10% and nothing below it", () => {
	const withMedian = (value) => {
		const leader = engine(80);
		leader.main.run.p50 = value;
		return judge(leader, engine(100), plan);
	};
	assert.equal(judge(engine(90), engine(100), plan).ahead, true);
	assert.equal(withMedian(90).ahead, true);
	assert.equal(withMedian(89.999).ahead, true);
	assert.deepEqual(withMedian(90.001).thresholds, ["run median 10.0% lower"]);
	// Whole nanoseconds, as report.mjs passes them.
	for (const baseline of [10, 70, 110, 12_340, 99_990, 1_234_567_890]) {
		assert.equal(judge(engine(baseline * 0.9), engine(baseline), plan).ahead, true);
		const above = judge(engine(Math.round(baseline * 0.9) + 1), engine(baseline), plan);
		assert.equal(above.ahead, false);
	}
});

test("noise at the ceiling on either engine blocks a lead", () => {
	for (const verdict of [
		judge(engine(50, [47.5, 52.5]), engine(100), plan),
		judge(engine(50), engine(100, [95, 105]), plan),
	]) {
		assert.equal(verdict.noisy.length, 6);
		assert.equal(verdict.ahead, false);
	}
	assert.equal(judge(engine(50, [49, 51]), engine(100), plan).ahead, true);
});

test("case noise above a small case improvement blocks a lead", () => {
	const [leader, other] = [engine(80), engine(100)];
	leader.main.cases.only = { p50: 99, p95: 99 };
	leader.control[0].cases.only = { p50: 97, p95: 97 };
	leader.control[1].cases.only = { p50: 101, p95: 101 };
	const verdict = judge(leader, other, plan);
	assert.equal(verdict.ahead, false);
	assert.deepEqual([verdict.thresholds, verdict.noisy], [[], []]);
	assert.deepEqual(verdict.unresolved, [
		"case only p50 noise 4.0% is not below the improvement of 1.0%",
		"case only p95 noise 4.0% is not below the improvement of 1.0%",
	]);
});

test("every aggregate statistic needs an improvement above its noise", () => {
	for (const [group, p] of [
		["run", "p95"],
		["request", "p50"],
	])
		for (const value of [500, 100.5, 100, 99.5]) {
			const [leader, other] = [engine(80), engine(100)];
			leader.main[group][p] = value;
			for (const [index, each] of [99, 101].entries()) leader.control[index][group][p] = each;
			const verdict = judge(leader, other, plan);
			assert.equal(verdict.ahead, false, `${group} ${p} ${value}`);
			assert.equal(verdict.unresolved.length, 1);
		}
	// Equal medians without any noise are still not an improvement.
	const equal = engine(80);
	equal.main.request.p50 = 100;
	assert.equal(judge(equal, engine(100), plan).ahead, false);
});

test("noise equal to the improvement blocks a lead", () => {
	const leader = engine(80);
	leader.main.run.p95 = 96;
	leader.control[0].run.p95 = 98;
	leader.control[1].run.p95 = 102;
	assert.equal(judge(leader, engine(100), plan).unresolved.length, 1);
	leader.main.run.p95 = 95;
	assert.equal(judge(leader, engine(100), plan).ahead, true);
});

test("one slower case misses the raw threshold", () => {
	const mixed = engine(80);
	mixed.main.cases.only.p95 = 110;
	assert.deepEqual(judge(mixed, engine(100), plan).thresholds, []);
	mixed.main.cases.only.p95 = 111;
	const verdict = judge(mixed, engine(100), plan);
	assert.deepEqual(verdict.thresholds, ["case only p95 is slower"]);
	assert.equal(verdict.ahead, false);
});

test("every combination of s1, s2 and confirm", () => {
	const states = {
		unrun: undefined,
		rejected: { accepted: false, ahead: false },
		ahead: { accepted: true, ahead: true },
		behind: { accepted: true, ahead: false },
	};
	// Every combination that is not listed is inconclusive.
	const settled = {
		"ahead ahead *": LEAD,
		"ahead behind *": NO_LEAD,
		"behind ahead *": NO_LEAD,
		"behind behind *": NO_LEAD,
		"ahead rejected ahead": LEAD,
		"rejected ahead ahead": LEAD,
		"behind rejected ahead": NO_LEAD,
		"rejected behind ahead": NO_LEAD,
		"ahead rejected behind": NO_LEAD,
		"rejected ahead behind": NO_LEAD,
		"behind rejected behind": NO_LEAD,
		"rejected behind behind": NO_LEAD,
		"rejected rejected behind": NO_LEAD,
	};
	const counts = { [LEAD]: 0, [NO_LEAD]: 0, [INCONCLUSIVE]: 0 };
	for (const first of Object.keys(states))
		for (const second of Object.keys(states))
			for (const confirm of Object.keys(states)) {
				const actual = combineSessions(states[first], states[second], states[confirm]);
				const label = `${first} ${second} ${confirm}`;
				const expected = settled[`${first} ${second} *`] ?? settled[label] ?? INCONCLUSIVE;
				assert.equal(actual, expected, label);
				counts[actual] += 1;
			}
	assert.deepEqual(counts, { [LEAD]: 6, [NO_LEAD]: 19, [INCONCLUSIVE]: 39 });
});

test("an engine needs all four pairs", () => {
	assert.equal(combinePairs([LEAD, LEAD, LEAD, LEAD], plan), LEAD);
	assert.equal(combinePairs([LEAD, LEAD, LEAD], plan), INCONCLUSIVE);
	assert.equal(combinePairs([LEAD, LEAD, LEAD, INCONCLUSIVE], plan), INCONCLUSIVE);
	assert.equal(combinePairs([LEAD, INCONCLUSIVE, LEAD, NO_LEAD], plan), NO_LEAD);
});

/** A complete session of the frozen matrix with one constant time per variant, in microseconds. */
const START = { s1: 0, s2: 10, confirm: 20 };
function synthetic(
	session,
	times,
	{ idle = true, minute = START[session], runtime = "node" } = {},
) {
	const pairs = session === plan.confirmation ? plan.confirmationPairs : plan.sessionPairs;
	const arms = (variants, observation) =>
		Object.fromEntries(
			variants.map((variant) => [
				variant,
				Object.fromEntries(
					["main", "control-1", "control-2"].map((each) => [
						each,
						Array.from({ length: pairs }, () => observation(variant)),
					]),
				),
			]),
		);
	const sample = (offset) => ({
		at: new Date(Date.UTC(2030, 0, 1, 0, minute + offset)).toISOString(),
		idleCpu: idle ? 0.95 : 0,
		load: idle ? [1, 1, 1] : [700, 600, 300],
	});
	const lanes = {};
	for (const mix of plan.mixes)
		for (const mode of plan.modes) {
			const caseOrder = expectedCases(cases.mixes[mix], mode, plan);
			lanes[`${mix}/${mode}`] = {
				caseOrder,
				arms: arms(plan.variants, (variant) => ({
					averageNs: times[variant] * 1_000,
					requests: caseOrder.map(() => times[variant] * 10),
				})),
			};
		}
	// Separate runs never repeat a sample exactly.
	lanes["base/fresh"].arms["cedar-validated"].main[0].averageNs += minute + 1;
	return {
		session,
		pairs,
		environment: {
			runtime: plan.runtimes.find((each) => each.startsWith(runtime)),
			os: "Test",
			cpu: "Test",
			logicalCpus: 10,
			memoryGiB: 32,
			rolebookCommit: "0".repeat(40),
			rolebookSourceTree: "1".repeat(40),
			rolebookSourceClean: true,
			rolebookRuntimeSha256: "2".repeat(64),
			cedar: pins.cedarWasm.version,
		},
		host: { started: sample(0), finished: sample(5) },
		idle,
		parityChecks: [636, 32],
		lanes,
		explanation: arms(["check", "explain-conditions"], () => 1_000),
		cold: arms(plan.coldVariants, () => ({ startupMs: 1, rssMiB: 1 })),
	};
}
const ROLEBOOK_AHEAD = {
	"rolebook-ordinary": 50,
	"rolebook-constructor": 60,
	"cedar-validated": 100,
	"cedar-unvalidated": 90,
};

/** Runs `use` on a temporary results directory that holds the given files. */
function withResults(files, use) {
	const directory = `${mkdtempSync(join(tmpdir(), "cedar-results-"))}/`;
	try {
		for (const [name, result] of Object.entries(files)) writeResult(`${directory}${name}`, result);
		return use(directory);
	} finally {
		rmSync(directory, { recursive: true });
	}
}
const judgeFiles = (files) =>
	withResults(files, (directory) => {
		const evidence = readEvidence("node", { ...inputs, directory });
		return { ...evidence, engines: judgeRuntime(evidence, plan) };
	});
const verdicts = ({ engines }) => engines.map(({ verdict }) => verdict);

test("complete idle evidence gives one engine a lead", () => {
	const judged = judgeFiles({
		"s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD),
		"s2-node.jsonl": synthetic("s2", ROLEBOOK_AHEAD),
	});
	assert.deepEqual(judged.problems, []);
	assert.deepEqual(verdicts(judged), [LEAD, NO_LEAD]);
});

test("two engines that each win only some pairs both get no lead", () => {
	const times = {
		"rolebook-ordinary": 80,
		"rolebook-constructor": 105,
		"cedar-validated": 100,
		"cedar-unvalidated": 80,
	};
	const judged = judgeFiles({
		"s1-node.jsonl": synthetic("s1", times),
		"s2-node.jsonl": synthetic("s2", times),
	});
	assert.deepEqual(judged.problems, []);
	const leads = judged.engines.flatMap(({ pairs }) =>
		pairs.filter(({ verdict }) => verdict === LEAD).map(({ leader, other }) => [leader, other]),
	);
	assert.deepEqual(leads, [
		["rolebook-ordinary", "cedar-validated"],
		["cedar-unvalidated", "rolebook-constructor"],
	]);
	assert.deepEqual(verdicts(judged), [NO_LEAD, NO_LEAD]);
});

test("a confirmation cannot create a lead without an accepted session", () => {
	const confirmed = (s1Idle) =>
		judgeFiles({
			"s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD, { idle: s1Idle }),
			"s2-node.jsonl": synthetic("s2", ROLEBOOK_AHEAD, { idle: false }),
			"confirm-node.jsonl": synthetic("confirm", ROLEBOOK_AHEAD),
		});
	assert.deepEqual(verdicts(confirmed(false)), [INCONCLUSIVE, NO_LEAD]);
	assert.deepEqual(verdicts(confirmed(true)), [LEAD, NO_LEAD]);
});

test("incomplete or inconsistent evidence is inconclusive and names the reason", () => {
	const broken = [
		[
			/rules-16\/repeated: the lane is missing/,
			(result) => {
				for (const lane of Object.keys(result.lanes))
					if (lane !== "base/fresh") delete result.lanes[lane];
			},
		],
		[
			/unexpected lanes: extra/,
			(result) => {
				result.lanes.extra = result.lanes["base/fresh"];
			},
		],
		[/variants are/, (result) => delete result.lanes["base/fresh"].arms["cedar-validated"]],
		[
			/20 observations instead of 21/,
			(result) => result.lanes["rules-4/fresh"].arms["cedar-validated"].main.pop(),
		],
		[/cases or their weights/, (result) => result.lanes["base/fresh"].caseOrder.reverse()],
		[
			/malformed observation/,
			(result) => result.lanes["base/fresh"].arms["cedar-validated"].main[3].requests.pop(),
		],
		[/arms are not/, (result) => delete result.lanes["base/fresh"].arms["cedar-validated"].main],
		[
			/stored idle flag is true, but the host observations give false/,
			(result) => {
				result.host.finished.load = [700, 600, 300];
			},
		],
		[/host observation is missing/, (result) => delete result.host.started],
		[
			/labelled s1/,
			(result) => {
				result.session = "s1";
			},
		],
		[
			/sessions differ in rolebookSourceTree/,
			(result) => {
				result.environment.rolebookSourceTree = "x";
			},
		],
		[
			/sessions differ in cpu/,
			(result) => {
				result.environment.cpu = "Other";
			},
		],
		[
			/local changes/,
			(result) => {
				result.environment.rolebookSourceClean = false;
			},
		],
		[
			/not the pinned/,
			(result) => {
				result.environment.cedar = "4.16.0";
			},
		],
		[
			/outside the frozen matrix/,
			(result) => {
				result.environment.runtime = "node 26.5.0";
			},
		],
		[/cold: variants are/, (result) => delete result.cold["cedar-validated"]],
		[
			/overlaps/,
			(result) => {
				result.host.started.at = synthetic("s1", ROLEBOOK_AHEAD).host.started.at;
			},
		],
		[
			/same samples/,
			(result) => {
				result.lanes = synthetic("s1", ROLEBOOK_AHEAD).lanes;
			},
		],
	];
	for (const [reason, change] of broken) {
		const second = synthetic("s2", ROLEBOOK_AHEAD);
		change(second);
		const judged = judgeFiles({
			"s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD),
			"s2-node.jsonl": second,
		});
		assert.match(judged.problems.join("\n"), reason);
		assert.deepEqual(verdicts(judged), [INCONCLUSIVE, INCONCLUSIVE], String(reason));
	}
});

test("unreadable or repeated lines are evidence problems", () => {
	withResults({ "s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD) }, (directory) => {
		const text = readText(`${directory}s1-node.jsonl`);
		const line = text.split("\n")[1];
		writeFileSync(`${directory}s2-node.jsonl`, `${text}${line}\n`);
		writeFileSync(`${directory}confirm-node.jsonl`, "{");
		const { problems } = readEvidence("node", { ...inputs, directory });
		assert.match(
			problems.join("\n"),
			/s2-node.jsonl: unreadable evidence, lane base\/fresh is rec/,
		);
		assert.match(problems.join("\n"), /confirm-node.jsonl: unreadable evidence/);
	});
});

test("idle eligibility uses the recorded CPU count", () => {
	const loaded = (logicalCpus) => {
		const result = synthetic("s1", ROLEBOOK_AHEAD);
		result.environment.logicalCpus = logicalCpus;
		result.host.started.load = [6, 6, 6];
		result.idle = logicalCpus === 12;
		return withResults(
			{ "s1-node.jsonl": result },
			(directory) => readEvidence("node", { ...inputs, directory }).sessions.s1,
		);
	};
	assert.deepEqual([loaded(12).idle, loaded(12).valid], [true, true]);
	assert.deepEqual([loaded(10).idle, loaded(10).valid], [false, true]);
});

test("a clean attempt replaces a busy one as evidence and keeps its file", () => {
	const files = {
		"s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD, { idle: false }),
		"s1-node-attempt-2.jsonl": synthetic("s1", ROLEBOOK_AHEAD, { minute: 30 }),
		"s2-node.jsonl": synthetic("s2", ROLEBOOK_AHEAD),
	};
	const judged = judgeFiles(files);
	assert.deepEqual(judged.problems, []);
	assert.deepEqual(
		judged.sessions.s1.earlier.map(({ name }) => name),
		["s1-node.jsonl"],
	);
	assert.deepEqual(verdicts(judged), [LEAD, NO_LEAD]);
	const replaced = judgeFiles({ ...files, "s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD) });
	assert.match(replaced.problems.join(), /a session from an idle host was replaced/);
	assert.deepEqual(verdicts(replaced), [INCONCLUSIVE, INCONCLUSIVE]);
});

test("a confirmation is judged only as the single last session", () => {
	const files = {
		"s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD, { idle: false }),
		"s2-node.jsonl": synthetic("s2", ROLEBOOK_AHEAD),
	};
	const early = {
		...files,
		"confirm-node.jsonl": synthetic("confirm", ROLEBOOK_AHEAD, { minute: -10 }),
	};
	assert.match(judgeFiles(early).problems.join(), /confirm-node.jsonl was recorded before s1/);
	const twice = {
		...files,
		"confirm-node.jsonl": synthetic("confirm", ROLEBOOK_AHEAD, { idle: false }),
		"confirm-node-attempt-2.jsonl": synthetic("confirm", ROLEBOOK_AHEAD, { minute: 30 }),
	};
	assert.match(judgeFiles(twice).problems.join(), /the confirmation is allowed once/);
	delete files["s1-node.jsonl"];
	const alone = { ...files, "confirm-node.jsonl": synthetic("confirm", ROLEBOOK_AHEAD) };
	assert.match(judgeFiles(alone).problems.join(), /s1 was never recorded/);
});

test("recorded evidence is refused before sampling and by the write itself", () => {
	const busy = synthetic("s1", ROLEBOOK_AHEAD, { idle: false });
	withResults({ "s1-node.jsonl": busy }, (directory) => {
		const reserve = (session, options) =>
			reserveResult(session, "node", { plan, directory, ...options });
		const before = readText(`${directory}s1-node.jsonl`);
		assert.throws(() => reserve("s1"), /never overwritten/);
		assert.throws(() => reserve("s1", { allowBusy: true }), /never overwritten/);
		assert.throws(() => reserve("s1", { retry: true, allowBusy: true }), /needs an idle host/);
		assert.throws(() => reserve("s2", { retry: true }), /no attempt to retry/);
		assert.throws(() => reserve("confirm"), /needs s2 for node first/);
		assert.throws(() => writeResult(`${directory}s1-node.jsonl`, busy), { code: "EEXIST" });
		assert.equal(readText(`${directory}s1-node.jsonl`), before);

		const second = reserve("s1", { retry: true });
		assert.equal(second, `${directory}s1-node-attempt-2.jsonl`);
		writeResult(second, synthetic("s1", ROLEBOOK_AHEAD, { minute: 30 }));
		assert.throws(() => reserve("s1", { retry: true }), /was recorded on an idle host/);

		writeResult(reserve("s2"), synthetic("s2", ROLEBOOK_AHEAD));
		// Another runtime's sessions do not count.
		assert.throws(
			() => reserveResult("confirm", "bun", { plan, directory }),
			/needs s1 and s2 for bun first/,
		);
		writeResult(reserve("confirm"), synthetic("confirm", ROLEBOOK_AHEAD, { idle: false }));
		for (const retry of [false, true])
			assert.throws(() => reserve("confirm", { retry }), /The confirmation runs once/);
		assert.throws(() => reserve("s1", { retry: true }), /no regular session can follow/);
		assert.equal(readdirSync(directory).length, 4);
	});
});

test("the committed evidence is complete, rejected and inconclusive", () => {
	for (const runtime of ["node", "bun", "native"]) {
		const evidence = readEvidence(runtime, inputs);
		assert.deepEqual(evidence.problems, []);
		assert.deepEqual(
			Object.values(evidence.sessions).map(({ idle }) => idle),
			[false, false],
		);
		if (runtime === "native") continue;
		const engines = judgeRuntime(evidence, plan);
		assert.deepEqual(verdicts({ engines }), [INCONCLUSIVE, INCONCLUSIVE]);
		const pairs = engines.flatMap((each) => each.pairs.map(({ verdict }) => verdict));
		assert.deepEqual(pairs, Array(8).fill(INCONCLUSIVE));
	}
});

test("the plain-text results rebuild the recorded original JSON", () => {
	const { files } = readJson(`${RESULTS}originals.json`);
	assert.equal(Object.keys(files).length, 6);
	for (const [name, { payloadSha256 }] of Object.entries(files)) {
		const payload = originalPayload(parseResult(readText(`${RESULTS}${name}.jsonl`)));
		assert.equal(createHash("sha256").update(payload).digest("hex"), payloadSha256, name);
	}
});

test("the crate pin covers name, version, registry, checksum and commit together", () => {
	const lock = readText(`${ROOT}native/Cargo.lock`);
	const pin = pins.cedarRust;
	assert.deepEqual(lockedCrateProblems(lock, pin), []);
	const other = "0".repeat(64);
	// The pinned checksum on a different crate is not enough.
	const moved = `${lock.replace(pin.crateSha256, other)}\n[[package]]\nname = "x"\nchecksum = "${pin.crateSha256}"\n`;
	assert.match(lockedCrateProblems(moved, pin).join(), /checksum: expected a4298ed8/);
	assert.match(lockedCrateProblems(lock, { ...pin, version: "4.16.0" }).join(), /version/);
	assert.match(lockedCrateProblems(lock, { ...pin, source: "git" }).join(), /source/);
	assert.match(lockedCrateProblems(lock, { ...pin, name: "absent" }).join(), /0 entries/);

	const crate = { name: pin.name, version: pin.version, source: pin.source };
	assert.deepEqual(builtCrateProblems(crate, { git: { sha1: pin.commit } }, pin), []);
	assert.match(builtCrateProblems(crate, { git: { sha1: other } }, pin).join(), /crate commit/);
	assert.match(builtCrateProblems(crate, {}, pin).join(), /crate commit/);
});

test("a cold start builds one engine and sends its first request to it", async () => {
	let clock = 0;
	let builds = 0;
	const tick = (value) => () => {
		clock += value;
	};
	const [compile, schema, answer] = [tick(10), tick(100), tick(1_000)];
	const load = async () => {
		clock += 1;
		return (policy, mark) => {
			builds += 1;
			const instance = builds;
			compile();
			mark("compile");
			schema();
			mark("schema");
			return {
				fresh: (request) => {
					answer();
					return `${policy} ${request} from build ${instance}`;
				},
				outcome: (value) => value,
			};
		};
	};
	const cold = await coldStart({ load, policy: "p", request: "r", now: () => clock });
	assert.equal(builds, 1);
	assert.deepEqual(cold, {
		outcome: "p r from build 1",
		phases: {
			engineBuilds: 1,
			loadMs: 1,
			compileMs: 10,
			schemaMs: 100,
			firstRequestMs: 1_000,
			startupMs: 1_111,
		},
	});
});
