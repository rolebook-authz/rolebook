import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readArguments } from "./lib/arguments.mjs";
import { coldStart } from "./lib/cold.mjs";
import {
	checkName,
	checkSession,
	claimSession,
	openStore,
	readExperiments,
	readRegistry,
	RESULTS,
	SUMMARY_HEAD,
} from "./lib/experiments.mjs";
import {
	buildDigest,
	builtCrateProblems,
	builtExecutable,
	digest,
	fixtureJson,
	harnessDigest,
	lockedCrateProblems,
	readJson,
	readText,
	ROOT,
	verifyMethod,
} from "./lib/pins.mjs";
import { expectedCases, originalPayload, parseResult, serializeResult } from "./lib/results.mjs";
import {
	combinePairs,
	combineSessions,
	describeSession,
	INCONCLUSIVE,
	judge,
	judgeRuntime,
	judgeSession,
	LEAD,
	NO_LEAD,
	noise,
	rank,
} from "./lib/stats.mjs";

const plan = readJson(`${ROOT}plan.json`);
const pins = readJson(`${ROOT}pins.json`);
const cases = fixtureJson("cases.json");
const STORE = openStore(pins);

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
		method: STORE.method,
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
			rolebookBuildSha256: "3".repeat(64),
			harnessSha256: "4".repeat(64),
			cedar: pins.cedarWasm.version,
		},
		host: { started: sample(0), finished: sample(5) },
		idle,
		parityChecks: [636, 32],
		lanes,
		explanation: arms(["check", "explain-conditions"], () => 1_000),
		cold: arms(plan.coldVariants, (variant) => ({
			engineBuilds: 1,
			loadMs: 1,
			compileMs: 1,
			schemaMs: variant === "cedar-validated" ? 1 : null,
			firstRequestMs: 1,
			startupMs: 4,
			rssMiB: 1,
		})),
	};
}
const ROLEBOOK_AHEAD = {
	"rolebook-ordinary": 50,
	"rolebook-constructor": 60,
	"cedar-validated": 100,
	"cedar-unvalidated": 90,
};

const ENVIRONMENT = synthetic("s1", ROLEBOOK_AHEAD).environment;
const entryOf = (over = {}) => ({
	registered: "2029-12-31T00:00:00.000Z",
	rolebookSourceTree: ENVIRONMENT.rolebookSourceTree,
	method: STORE.method,
	sessions: {},
	...over,
});
const receiptOf = (text) => ({ claimed: "2029-12-31T00:00:00.000Z", sha256: digest(text) });

/**
 * Runs `use` on a temporary store. `files` maps paths below the results directory to results. Each
 * is recorded and claimed for the directory it is in, unless it names another replication itself.
 */
function withStore(files, use, registry = {}) {
	const results = `${mkdtempSync(join(tmpdir(), "cedar-results-"))}/`;
	const store = { ...STORE, results, originals: {} };
	try {
		const entries = structuredClone(registry);
		const first = {};
		for (const [path, result] of Object.entries(files)) {
			const name = path.includes("/") ? dirname(path) : null;
			if (name) {
				mkdirSync(`${results}${name}`, { recursive: true });
				entries[name] ??= entryOf();
			}
			const text = serializeResult({ replication: name, ...result });
			writeFileSync(`${results}${path}`, text);
			const [, key] = /(?:^|\/)((?:s1|s2|confirm)-(?:node|bun|native))\.jsonl$/.exec(path) ?? [];
			if (key) (name ? entries[name].sessions : first)[key] = receiptOf(text);
		}
		writeFileSync(`${results}replications.json`, JSON.stringify({ first, replications: entries }));
		return use(store);
	} finally {
		rmSync(results, { recursive: true });
	}
}
/** Every experiment by name, judged for one runtime. The first one is called `first`. */
const judgeStore = (store, runtime = "node") =>
	Object.fromEntries(
		readExperiments(store).map(({ replication, abandoned, runtimes }) => [
			replication ?? "first",
			{ abandoned, ...runtimes[runtime], engines: judgeRuntime(runtimes[runtime], plan) },
		]),
	);
const judgeFiles = (files) => withStore(files, (store) => judgeStore(store).first);
const check = (session, store, { runtime = "node", environment = ENVIRONMENT, ...request } = {}) =>
	checkSession({ session, runtime, environment, ...request }, store);
const claim = (session, store, { runtime = "node", ...request } = {}) =>
	claimSession({ session, runtime, environment: ENVIRONMENT, ...request }, store);
const listing = (directory) => readdirSync(directory, { recursive: true }).sort();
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

test("a quiet improvement below its noise settles a session without a lead", () => {
	// The example of the changed acceptance rule in the README. The frozen code gave a lead here.
	const first = synthetic("s1", ROLEBOOK_AHEAD);
	for (const { arms } of Object.values(first.lanes))
		for (const [name, value] of [
			["main", 960],
			["control-1", 970],
			["control-2", 1_030],
		])
			for (const observation of arms["rolebook-ordinary"][name])
				observation.requests = observation.requests.map(() => value);
	const judged = judgeFiles({
		"s1-node.jsonl": first,
		"s2-node.jsonl": synthetic("s2", ROLEBOOK_AHEAD),
		"confirm-node.jsonl": synthetic("confirm", ROLEBOOK_AHEAD),
	});
	assert.deepEqual(judged.problems, []);
	const [{ sessions, verdict }] = judged.engines[0].pairs;
	assert.deepEqual(
		sessions.map(({ accepted, ahead }) => [accepted, ahead]),
		[
			[true, false],
			[true, true],
			[true, true],
		],
	);
	assert.deepEqual([sessions[0].thresholds, sessions[0].noisy], [[], []]);
	assert.equal(verdict, NO_LEAD);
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
	const first = synthetic("s1", ROLEBOOK_AHEAD);
	const malformed = (reason, change) => broken.push([reason, change]);
	for (const when of ["started", "finished"])
		for (const idleCpu of [true, "0.95", null, undefined, Number.NaN, 1.1])
			malformed(new RegExp(`the ${when} host observation is missing or malformed`), (result) => {
				result.host[when].idleCpu = idleCpu;
			});
	for (const load of ["111", [1, 1], [true, 1, 1], ["1", 1, 1]])
		malformed(/started host observation is missing or malformed/, (result) => {
			result.host.started.load = load;
		});
	for (const checks of [[1, 1], [636], [636, 32, 1], [32, 636], ["636", "32"], undefined])
		malformed(/parity checks are .* instead of \[636,32\]/, (result) => {
			result.parityChecks = checks;
		});
	for (const variant of plan.coldVariants)
		for (const field of [
			"loadMs",
			"compileMs",
			"schemaMs",
			"firstRequestMs",
			"startupMs",
			"rssMiB",
		])
			for (const value of [undefined, true, "1", -1])
				malformed(new RegExp(`cold/${variant}/control-1: malformed observation`), (result) => {
					// A shared synthetic object must not change the other observations.
					const observations = result.cold[variant]["control-1"];
					observations[2] = { ...observations[2], [field]: value };
				});
	malformed(/cold\/cedar-validated\/main: malformed/, (result) => {
		result.cold["cedar-validated"].main[0].schemaMs = null;
	});
	malformed(/cold\/rolebook-ordinary\/main: malformed/, (result) => {
		result.cold["rolebook-ordinary"].main[0].schemaMs = 1;
	});
	for (const [reason, change] of broken) {
		const second = synthetic("s2", ROLEBOOK_AHEAD);
		change(second);
		const judged = judgeFiles({
			"s1-node.jsonl": first,
			"s2-node.jsonl": second,
		});
		assert.match(judged.problems.join("\n"), reason);
		assert.deepEqual(verdicts(judged), [INCONCLUSIVE, INCONCLUSIVE], String(reason));
	}
});

test("unreadable or repeated lines are evidence problems", () => {
	withStore({ "s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD) }, (store) => {
		const text = readText(`${store.results}s1-node.jsonl`);
		writeFileSync(`${store.results}s2-node.jsonl`, `${text}${text.split("\n")[1]}\n`);
		writeFileSync(`${store.results}confirm-node.jsonl`, "{");
		const problems = judgeStore(store).first.problems.join("\n");
		assert.match(problems, /s2-node.jsonl: unreadable evidence, lane base\/fresh is rec/);
		assert.match(problems, /confirm-node.jsonl: unreadable evidence/);
	});
});

test("idle eligibility uses the recorded CPU count", () => {
	const loaded = (logicalCpus) => {
		const result = synthetic("s1", ROLEBOOK_AHEAD);
		result.environment.logicalCpus = logicalCpus;
		result.host.started.load = [6, 6, 6];
		result.idle = logicalCpus === 12;
		return judgeFiles({ "s1-node.jsonl": result }).sessions.s1;
	};
	assert.deepEqual([loaded(12).idle, loaded(12).valid], [true, true]);
	assert.deepEqual([loaded(10).idle, loaded(10).valid], [false, true]);
});

const HALF_REJECTED = {
	"s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD, { idle: false }),
	"s2-node.jsonl": synthetic("s2", ROLEBOOK_AHEAD),
};
const OPEN = [INCONCLUSIVE, INCONCLUSIVE];

test("a further regular session cannot rescue an experiment", () => {
	const before = judgeFiles(HALF_REJECTED);
	assert.deepEqual([before.problems, verdicts(before)], [[], OPEN]);
	for (const name of ["s1-node-attempt-2.jsonl", "s3-node.jsonl", "S1-NODE (2).JSONL"])
		withStore(
			{ ...HALF_REJECTED, [name]: synthetic("s1", ROLEBOOK_AHEAD, { minute: 30 }) },
			(store) => {
				const judged = judgeStore(store).first;
				assert.deepEqual(judged.problems, [
					`${name}: an experiment has one file for each session and runtime`,
				]);
				assert.deepEqual(verdicts(judged), OPEN);
				assert.throws(() => check("confirm", store), /one file for each session/);
			},
		);
	// The plan's own remedy is the confirmation.
	const confirmed = {
		...HALF_REJECTED,
		"confirm-node.jsonl": synthetic("confirm", ROLEBOOK_AHEAD),
	};
	assert.deepEqual(verdicts(judgeFiles(confirmed)), [LEAD, NO_LEAD]);
});

const fresh = (session, minute) => synthetic(session, ROLEBOOK_AHEAD, { minute });

test("a replication is judged apart from the first experiment", () => {
	withStore(
		{
			...HALF_REJECTED,
			"again/s1-node.jsonl": fresh("s1", 100),
			"again/s2-node.jsonl": fresh("s2", 110),
			// Not completed by the accepted s2 of the first experiment.
			"half/s1-node.jsonl": fresh("s1", 120),
		},
		(store) => {
			const { first, again, half } = judgeStore(store);
			assert.deepEqual([first.problems, again.problems, half.problems], [[], [], []]);
			assert.deepEqual(verdicts(first), OPEN);
			assert.deepEqual(verdicts(again), [LEAD, NO_LEAD]);
			assert.deepEqual(verdicts(half), OPEN);
		},
	);
});

/** A copy that looks as if it had been recorded for the directory it is placed in. */
const forged = (result, over = {}) => ({ ...structuredClone(result), ...over });
const rearranged = (result) => {
	const copy = forged(result);
	copy.lanes = Object.fromEntries(
		Object.entries(copy.lanes)
			.reverse()
			.map(([lane, { caseOrder, arms }]) => [
				lane,
				{ arms: Object.fromEntries(Object.entries(arms).reverse()), caseOrder },
			]),
	);
	return copy;
};

/** The same observations in another order, with a property that no check reads. */
const annotated = (result) => {
	const copy = forged(result);
	for (const lane of Object.values(copy.lanes)) {
		lane.note = "copied";
		for (const arms of Object.values(lane.arms))
			for (const observations of Object.values(arms)) {
				observations.reverse();
				observations[0].note = "copied";
			}
	}
	return copy;
};

test("sessions copied between replications taint every holder in either directory order", () => {
	const [s1, s2] = [fresh("s1", 100), fresh("s2", 110)];
	for (const copy of [forged, rearranged, annotated])
		for (const target of ["a", "z"]) {
			// Two halves, combined into a third directory.
			withStore(
				{
					"m/s1-node.jsonl": s1,
					"n/s2-node.jsonl": s2,
					[`${target}/s1-node.jsonl`]: copy(s1),
					[`${target}/s2-node.jsonl`]: copy(s2),
				},
				(store) => {
					const judged = judgeStore(store);
					for (const name of ["m", "n", target]) {
						assert.match(judged[name].problems.join(), /holds the same samples as results\//);
						assert.deepEqual(verdicts(judged[name]), OPEN);
					}
					assert.deepEqual(judged.first.problems, []);
				},
			);
			// A rejected s1, replaced by a fresh one next to the copied accepted s2.
			withStore(
				{
					"m/s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD, { idle: false, minute: 90 }),
					"m/s2-node.jsonl": s2,
					[`${target}/s1-node.jsonl`]: s1,
					[`${target}/s2-node.jsonl`]: copy(s2),
				},
				(store) => {
					const judged = judgeStore(store);
					assert.deepEqual(judged.m.problems, [
						`s2-node.jsonl holds the same samples as results/${target}/s2-node.jsonl`,
					]);
					assert.deepEqual(judged[target].problems, [
						"s2-node.jsonl holds the same samples as results/m/s2-node.jsonl",
					]);
					assert.deepEqual([verdicts(judged.m), verdicts(judged[target])], [OPEN, OPEN]);
				},
			);
		}
});

test("a copy of the first experiment taints only the replication", () => {
	const files = {
		"s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD),
		"s2-node.jsonl": synthetic("s2", ROLEBOOK_AHEAD),
		"a/s1-node.jsonl": fresh("s1", 100),
	};
	withStore({ ...files, "a/s2-node.jsonl": rearranged(files["s2-node.jsonl"]) }, (store) => {
		const { first, a } = judgeStore(store);
		assert.deepEqual([first.problems, verdicts(first)], [[], [LEAD, NO_LEAD]]);
		assert.match(a.problems.join(), /same samples as results\/s2-node.jsonl/);
		assert.deepEqual(verdicts(a), OPEN);
	});
});

test("a file that names another replication is refused", () => {
	const unforged = { ...fresh("s2", 110), replication: "b" };
	withStore({ "a/s1-node.jsonl": fresh("s1", 100), "a/s2-node.jsonl": unforged }, (store) => {
		const { a } = judgeStore(store);
		assert.deepEqual(a.problems, ["s2-node.jsonl: it was recorded for b, not for a"]);
		assert.deepEqual(verdicts(a), OPEN);
	});
	const { first } = withStore({ "s1-node.jsonl": unforged }, judgeStore);
	assert.match(first.problems.join(), /recorded for b, not for the first experiment/);
	const missing = { ...fresh("s1", 100), replication: undefined };
	assert.match(
		withStore({ "a/s1-node.jsonl": missing }, judgeStore).a.problems.join(),
		/recorded for the first experiment, not for a/,
	);
});

test("links are never followed as evidence", () => {
	const files = {
		"m/s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD, { idle: false, minute: 90 }),
		"m/s2-node.jsonl": fresh("s2", 110),
		"a/s1-node.jsonl": fresh("s1", 100),
	};
	withStore(files, (store) => {
		symlinkSync("../m/s2-node.jsonl", `${store.results}a/s2-node.jsonl`);
		const { a, m } = judgeStore(store);
		assert.deepEqual(a.problems, ["s2-node.jsonl is a symbolic link"]);
		assert.equal(a.sessions.s2, undefined);
		assert.deepEqual([verdicts(a), verdicts(m)], [OPEN, OPEN]);
		assert.deepEqual(m.problems, []);
		assert.throws(() => check("s2", store, { replication: "a" }), /is a symbolic link/);
	});
	// A hard link is a regular file, so the samples give it away.
	withStore(files, (store) => {
		linkSync(`${store.results}m/s2-node.jsonl`, `${store.results}a/s2-node.jsonl`);
		const { a, m } = judgeStore(store);
		assert.match(a.problems.join("\n"), /recorded for m, not for a[^]*same samples/);
		assert.deepEqual([verdicts(a), verdicts(m)], [OPEN, OPEN]);
	});
});

test("the first experiment holds only its original files", () => {
	const originals = readJson(`${RESULTS}originals.json`).files;
	const replacements = {
		s1: forged(fresh("s1", 100), { replication: null }),
		s2: forged(fresh("s2", 110), { replication: null }),
	};
	const withOriginals = (change, inspect) =>
		withStore({}, (temporary) => {
			const store = { ...temporary, originals };
			for (const name of Object.keys(originals))
				cpSync(`${RESULTS}${name}.jsonl`, `${store.results}${name}.jsonl`);
			change(store.results);
			return inspect(store);
		});
	withOriginals(
		() => {},
		(store) => assert.deepEqual(judgeStore(store).first.problems, []),
	);
	// Accepted sessions written, moved or linked over both original names.
	const replaced = (store) => {
		const { first } = judgeStore(store);
		assert.equal(first.problems.filter((each) => /not the original evidence/.test(each)).length, 2);
		assert.deepEqual(verdicts(first), OPEN);
		assert.throws(() => check("confirm", store), /not the original evidence/);
	};
	withOriginals((results) => {
		for (const [session, result] of Object.entries(replacements)) {
			writeFileSync(`${results}moved`, serializeResult(result));
			renameSync(`${results}moved`, `${results}${session}-node.jsonl`);
		}
	}, replaced);
	withOriginals(
		(results) => {
			rmSync(`${results}s1-node.jsonl`);
			symlinkSync("s2-node.jsonl", `${results}s1-node.jsonl`);
		},
		(store) => assert.throws(() => judgeStore(store), /results\/s1-node.jsonl is a symbolic link/),
	);
	withOriginals(
		(results) => rmSync(`${results}s1-node.jsonl`),
		(store) => {
			assert.deepEqual(judgeStore(store).first.problems, [
				"s1-node.jsonl: the original evidence is missing",
			]);
			assert.throws(() => check("s1", store), /the original evidence is missing/);
		},
	);
});

test("ambiguous directories stop everything", () => {
	for (const name of ["2026-12-23", "Backup", "confirm", "node", "a".repeat(65)])
		withStore({}, (store) => {
			mkdirSync(`${store.results}${name}`);
			assert.throws(() => readExperiments(store), /is not a valid replication name/);
			assert.throws(() => check("s1", store, { replication: "a" }), /not a valid replication/);
		});
	withStore({ "m/s1-node.jsonl": fresh("s1", 100) }, (store) => {
		symlinkSync("m", `${store.results}linked`);
		assert.throws(() => readExperiments(store), /results\/linked is a symbolic link/);
		assert.throws(() => check("s2", store, { replication: "linked" }), /is a symbolic link/);
		assert.throws(() => claim("s2", store, { replication: "linked" }), /is a symbolic link/);
		assert.deepEqual(listing(`${store.results}m`), ["s1-node.jsonl"]);
	});
	withStore({ "m/s1-node.jsonl": fresh("s1", 100) }, (store) => {
		mkdirSync(`${store.results}m/old`);
		const { m } = judgeStore(store);
		assert.deepEqual(m.problems, ["old/ is a directory inside a replication"]);
	});
});

test("every started replication is accounted for", () => {
	withStore(
		{ "m/s1-node.jsonl": fresh("s1", 100) },
		(store) => {
			mkdirSync(`${store.results}empty`);
			mkdirSync(`${store.results}unknown`);
			mkdirSync(`${store.results}nested/old`, { recursive: true });
			mkdirSync(`${store.results}stray`);
			writeFileSync(`${store.results}stray/s3-node.jsonl`, "");
			mkdirSync(`${store.results}links`);
			symlinkSync("../m/s1-node.jsonl", `${store.results}links/s1-node.jsonl`);
			const { gone, empty, unknown, m, ...odd } = judgeStore(store);
			assert.deepEqual([gone.abandoned, empty.abandoned, m.abandoned], [true, true, false]);
			assert.equal(unknown.abandoned, false);
			for (const name of ["nested", "stray", "links"]) {
				assert.equal(odd[name].abandoned, false, name);
				assert.equal(odd[name].problems.length, 1, name);
				assert.deepEqual(verdicts(odd[name]), OPEN);
			}
			assert.deepEqual(unknown.problems, [
				"results/unknown/ is not registered in replications.json",
			]);
			assert.throws(() => check("s1", store, { replication: "gone" }), /its directory is missing/);
			assert.throws(() => check("s1", store, { replication: "unknown" }), /is not registered/);
		},
		{
			gone: entryOf(),
			empty: entryOf(),
			nested: entryOf(),
			stray: entryOf(),
			links: entryOf(),
		},
	);
	const late = entryOf({ registered: "2031-01-01T00:00:00.000Z" });
	const late1 = withStore({ "m/s1-node.jsonl": fresh("s1", 100) }, judgeStore, { m: late });
	assert.match(late1.m.problems.join(), /before its replication was registered/);
	const tree = entryOf({ rolebookSourceTree: "x" });
	const moved = withStore({ "m/s1-node.jsonl": fresh("s1", 100) }, judgeStore, { m: tree });
	assert.match(moved.m.problems.join(), /source tree is not the one registered/);
});

test("another judging method makes the evidence inconclusive", () => {
	const other = { ...STORE.method, "lib/stats.mjs": "0".repeat(64) };
	const files = {
		"m/s1-node.jsonl": fresh("s1", 100),
		"m/s2-node.jsonl": { ...fresh("s2", 110), method: other },
	};
	const { m } = withStore(files, judgeStore);
	assert.deepEqual(m.problems, ["s2-node.jsonl: it was recorded under another judging method"]);
	assert.deepEqual(verdicts(m), OPEN);
	files["m/s2-node.jsonl"].method = undefined;
	assert.match(withStore(files, judgeStore).m.problems.join(), /another judging method/);
	withStore(
		{ "m/s1-node.jsonl": fresh("s1", 100) },
		(store) => {
			assert.match(judgeStore(store).m.problems.join(), /registered with another judging method/);
			assert.throws(() => check("s2", store, { replication: "m" }), /another judging method/);
		},
		{ m: entryOf({ method: other }) },
	);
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
	delete files["s1-node.jsonl"];
	const alone = { ...files, "confirm-node.jsonl": synthetic("confirm", ROLEBOOK_AHEAD) };
	assert.match(judgeFiles(alone).problems.join(), /s1 was never recorded/);
});

/** An unlabelled result as the harness passes it, finished after any claim made by this test. */
const live = (session, offset, options) => {
	const {
		session: _session,
		method: _method,
		...result
	} = synthetic(session, ROLEBOOK_AHEAD, {
		minute: offset,
		...options,
	});
	for (const [index, when] of ["started", "finished"].entries())
		result.host[when].at = new Date(Date.now() + (offset + index) * 60_000).toISOString();
	return result;
};
const TRIAL = { replication: "trial" };
const record = (session, store, offset, options) =>
	claim(session, store, { ...TRIAL, allowBusy: options?.idle === false }).finish(
		live(session, offset, options),
	);

test("a busy s1, an accepted s2 and an agreeing confirmation still give a lead", () => {
	withStore({}, (store) => {
		record("s1", store, 1, { idle: false });
		record("s2", store, 3);
		record("confirm", store, 5);
		const { trial } = judgeStore(store);
		assert.deepEqual([trial.problems, verdicts(trial)], [[], [LEAD, NO_LEAD]]);
		const { sessions } = readRegistry(store).replications.get("trial");
		assert.deepEqual(Object.keys(sessions), ["s1-node", "s2-node", "confirm-node"]);
		for (const [name, { sha256 }] of Object.entries(sessions))
			assert.equal(sha256, digest(readText(`${store.results}trial/${name}.jsonl`)));
	});
	// The first experiment has receipts for anything beyond its original files.
	withStore(HALF_REJECTED, (store) => {
		claim("confirm", store).finish(live("confirm", 60 * 24 * 365 * 10));
		const { first } = judgeStore(store);
		assert.deepEqual([first.problems, verdicts(first)], [[], [LEAD, NO_LEAD]]);
		rmSync(`${store.results}confirm-node.jsonl`);
		assert.throws(() => claim("confirm", store), /records each session once/);
	});
});

test("a claimed session stays spent whatever happens to its file", () => {
	const path = (store, name = "s1-node.jsonl") => `${store.results}trial/${name}`;
	const busy = (store) => record("s1", store, 1, { idle: false });
	const unfinished = (store) => claim("s1", store, TRIAL);
	const rename = (store) => renameSync(path(store), path(store, "s1-node.jsonl.bak"));
	const remove = (store) => rmSync(path(store));
	const removeAll = (store) => rmSync(`${store.results}trial`, { recursive: true });
	for (const [start, discard] of [
		[busy, rename],
		[busy, remove],
		[busy, removeAll],
		[unfinished, rename],
		[unfinished, remove],
		[unfinished, removeAll],
	])
		withStore({}, (store) => {
			start(store);
			discard(store);
			const registry = readText(`${store.results}replications.json`);
			const before = listing(store.results);
			for (const session of ["s1", "s2", "confirm"])
				for (const attempt of [check, claim])
					assert.throws(
						() => attempt(session, store, TRIAL),
						/records each session once|its file is missing|its directory is missing/,
					);
			assert.deepEqual(listing(store.results), before);
			assert.equal(readText(`${store.results}replications.json`), registry);

			// Files that did not come from a claim cannot fill the gap either.
			mkdirSync(`${store.results}trial`, { recursive: true });
			const missing = judgeStore(store).trial;
			assert.deepEqual(missing.problems, [
				"s1-node.jsonl: the session was claimed, and its file is missing",
			]);
			assert.equal(missing.abandoned, false);
			for (const [index, session] of ["s1", "s2", "confirm"].entries())
				writeFileSync(
					path(store, `${session}-node.jsonl`),
					serializeResult({
						session,
						...TRIAL,
						method: STORE.method,
						...live(session, 10 + 2 * index),
					}),
				);
			const { trial } = judgeStore(store);
			assert.match(trial.problems.join("\n"), /s1-node.jsonl: (it is not the file|its receipt)/);
			assert.match(trial.problems.join("\n"), /s2-node.jsonl: it has no receipt/);
			assert.deepEqual(verdicts(trial), OPEN);
		});
	withStore({}, (store) => {
		busy(store);
		writeFileSync(path(store), "");
		assert.match(judgeStore(store).trial.problems.join(), /was finished, and its samples are gone/);
	});
});

test("a replication can have the name of an inherited property", () => {
	withStore({}, (store) => {
		const request = { replication: "constructor" };
		claim("s1", store, request).finish(live("s1", 1));
		const { replications } = readJson(`${store.results}replications.json`);
		assert.ok(Object.hasOwn(replications, "constructor"));
		assert.match(replications.constructor.sessions["s1-node"].sha256, /^[0-9a-f]{64}$/);
		const judged = new Map(Object.entries(judgeStore(store))).get("constructor");
		assert.deepEqual([judged.problems, Object.keys(judged.sessions)], [[], ["s1"]]);
	});
});

test("two runtimes can claim the first session of a new replication at once", () => {
	withStore({}, (store) => {
		let bun;
		// Bun claims after the check for Node has passed, just before Node takes the registry lock.
		const raced = {
			...store,
			get results() {
				if (!bun && new Error("trace").stack.includes("updateRegistry"))
					bun = claim("s1", store, { ...TRIAL, runtime: "bun" });
				return store.results;
			},
		};
		const node = claim("s1", raced, TRIAL);
		assert.deepEqual(listing(`${store.results}trial`), ["s1-bun.jsonl", "s1-node.jsonl"]);
		node.finish(live("s1", 1));
		bun.finish(live("s1", 1, { runtime: "bun", minute: 2 }));
		const { sessions } = readRegistry(store).replications.get("trial");
		assert.deepEqual(Object.keys(sessions).sort(), ["s1-bun", "s1-node"]);
		for (const runtime of ["node", "bun"]) {
			const { trial } = judgeStore(store, runtime);
			assert.deepEqual([trial.problems, Object.keys(trial.sessions)], [[], ["s1"]]);
		}
	});
});

test("a registry that would lose an entry is refused before anything is claimed", () => {
	const broken = [
		[],
		{ first: {}, replications: [] },
		{ first: {} },
		{ first: {}, replications: null },
		{ first: [], replications: {} },
		{ replications: {} },
		{ first: { "s3-node": receiptOf("") }, replications: {} },
		{ first: { "s1-node": { claimed: "2030-01-01", sha256: "x" } }, replications: {} },
		// A list with one valid value reads like that value when it is parsed as text.
		{ first: { "s1-node": { ...receiptOf(""), claimed: ["2030-01-01"] } }, replications: {} },
		{ first: { "s1-node": { ...receiptOf(""), sha256: [digest("")] } }, replications: {} },
		{ first: {}, replications: { trial: entryOf({ registered: ["2030-01-01"] }) } },
		{ first: {}, replications: { trial: entryOf({ rolebookSourceTree: ["1"] }) } },
		{ first: {}, replications: { trial: [] } },
		{ first: {}, replications: { trial: { ...entryOf(), sessions: [] } } },
		{ first: {}, replications: { trial: { ...entryOf(), sessions: undefined } } },
	];
	for (const content of broken)
		withStore({}, (store) => {
			writeFileSync(`${store.results}replications.json`, JSON.stringify(content));
			for (const attempt of [
				() => claim("s1", store, TRIAL),
				() => claim("s1", store),
				() => readExperiments(store),
			])
				assert.throws(attempt, /replications.json: /, JSON.stringify(content));
			assert.deepEqual(listing(store.results), ["replications.json"]);
		});
});

test("a lane cannot hide in the prototype", () => {
	const lanes = (change) =>
		withStore({ "s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD) }, (store) => {
			const file = `${store.results}s1-node.jsonl`;
			const [head, lane, ...rest] = readText(file).trimEnd().split("\n");
			writeFileSync(file, [head, ...change(lane), ...rest].join("\n"));
			return judgeStore(store).first;
		});
	// The lane is inherited from the object that the special name would set as the prototype.
	const inherited = lanes((lane) => {
		const { lane: name, ...samples } = JSON.parse(lane);
		return [`{"lane":"__proto__",${JSON.stringify({ [name]: samples }).slice(1)}`];
	});
	assert.match(inherited.problems.join("\n"), /unexpected lanes: __proto__/);
	assert.match(inherited.problems.join("\n"), /base\/fresh: the lane is missing/);
	assert.deepEqual(verdicts(inherited), OPEN);
	for (const name of ["null", "1", '["base/fresh"]', undefined]) {
		const unnamed = lanes((lane) => [
			lane.replace('"lane":"base/fresh"', name ? `"lane":${name}` : '"other":1'),
		]);
		assert.match(unnamed.problems.join(), /unreadable evidence, a lane has no name/);
	}
});

test("a claim registers the replication and spends the session", () => {
	withStore({}, (store) => {
		const request = { replication: "again" };
		check("s1", store, request);
		assert.deepEqual(listing(store.results), ["replications.json"]);

		const first = claim("s1", store, request);
		assert.deepEqual(listing(`${store.results}again`), ["s1-node.jsonl"]);
		const entry = readRegistry(store).replications.get("again");
		assert.equal(entry.rolebookSourceTree, ENVIRONMENT.rolebookSourceTree);
		assert.deepEqual(entry.method, STORE.method);
		// Neither a second claim nor another session passes while one is unfinished.
		for (const attempt of [check, claim]) {
			assert.throws(() => attempt("s1", store, request), /records each session once/);
			assert.throws(() => attempt("s2", store, request), /started and never finished/);
		}
		const unfinished = judgeStore(store).again;
		assert.equal(unfinished.abandoned, false);
		assert.match(unfinished.problems.join(), /started and never finished/);

		first.finish(live("s1", 1));
		assert.equal(first.label, "results/again/s1-node.jsonl");
		claim("s2", store, request).finish(live("s2", 3));
		const { again } = judgeStore(store);
		assert.deepEqual([again.problems, verdicts(again)], [[], [LEAD, NO_LEAD]]);
		assert.throws(() => claim("s1", store, request), /records each session once/);
	});
});

test("a claim follows nothing that was placed in its way", () => {
	withStore({ "m/s1-node.jsonl": fresh("s1", 100) }, (store) => {
		const target = `${store.results}m/s2-node.jsonl`;
		const { finish } = claim("s2", store, { replication: "m" });
		rmSync(target);
		symlinkSync("s1-node.jsonl", target);
		const before = readText(`${store.results}m/s1-node.jsonl`);
		finish({ pairs: 21, lanes: {} });
		assert.equal(readText(`${store.results}m/s1-node.jsonl`), before);
	});
	withStore({}, (store) => {
		writeFileSync(`${store.results}replications.json.lock`, "");
		assert.throws(() => claim("s1", store, { replication: "m" }), /json.lock exists. Remove it/);
		assert.deepEqual(listing(store.results), ["replications.json", "replications.json.lock"]);
	});
});

test("a session out of order is refused before sampling", () => {
	withStore({ "s1-node.jsonl": HALF_REJECTED["s1-node.jsonl"] }, (store) => {
		for (const allowBusy of [false, true])
			assert.throws(() => check("s1", store, { allowBusy }), /records each session once/);
		assert.throws(() => check("confirm", store), /needs s2 for node first/);
		check("s2", store);
	});
	withStore(HALF_REJECTED, (store) => {
		check("confirm", store);
		assert.throws(() => check("confirm", store, { allowBusy: true }), /does not accept/);
		// Another runtime's sessions do not count.
		assert.throws(() => check("confirm", store, { runtime: "bun" }), /needs s1 and s2 for bun/);
	});
	const confirm = { "confirm-node.jsonl": synthetic("confirm", ROLEBOOK_AHEAD) };
	withStore({ ...HALF_REJECTED, ...confirm }, (store) => {
		assert.throws(() => check("confirm", store), /records each session once/);
		rmSync(`${store.results}s2-node.jsonl`);
		assert.throws(() => check("s2", store), /records each session once/);
	});
});

test("one experiment refuses another build or host before sampling", () => {
	withStore({ "s1-node.jsonl": synthetic("s1", ROLEBOOK_AHEAD) }, (store) => {
		for (const key of [
			"cpu",
			"rolebookSourceTree",
			"rolebookRuntimeSha256",
			"rolebookBuildSha256",
			"harnessSha256",
		])
			assert.throws(
				() => check("s2", store, { environment: { ...ENVIRONMENT, [key]: "x" } }),
				new RegExp(`s1-node.jsonl has another ${key}`),
			);
		const environment = { ...ENVIRONMENT, rolebookSourceClean: false };
		assert.throws(() => check("s2", store, { environment }), /local changes/);
	});
});

test("sessions, replications and flags are checked by name", () => {
	withStore({}, (store) => {
		for (const session of ["s.", "s3", "S1", "../s1", "", undefined])
			assert.throws(() => check(session, store), /Unknown --session/);
		assert.throws(() => check("s1", store, { runtime: "n.de" }), /Unknown runtime/);
	});
	for (const name of ["idle-1", "a", "a".repeat(64)]) assert.equal(checkName(name), name);
	for (const name of ["", ".", "..", "../results", "a/b", "-a", "A", "1a", "a".repeat(65)])
		assert.throws(() => checkName(name), /needs a name/);
	for (const name of ["results", "s1", "s2", "confirm", "first", "node", "bun", "native"])
		assert.throws(() => checkName(name), /reserved name/);

	const read = (...args) => readArguments(args, plan, "smoke");
	assert.deepEqual(read("--session", "s2", "--replication", "idle-1", "--allow-busy"), {
		session: "s2",
		replication: "idle-1",
		allowBusy: true,
		smoke: false,
	});
	assert.equal(read("--smoke").smoke, true);
	assert.throws(() => read(), /Unknown --session/);
	assert.throws(() => read("--session"), /Unknown --session/);
	assert.throws(() => read("--session", "s."), /Unknown --session/);
	for (const flag of ["--retry", "--parity-only"])
		assert.throws(() => read("--session", "s1", flag), /Unknown argument/);
	assert.throws(() => read("--session", "s1", "--replication"), /needs a name/);
	for (const twice of [
		["--session", "s1", "--session", "s2"],
		["--session", "s1", "--replication", "a", "--replication", "b"],
		["--session", "s1", "--allow-busy", "--allow-busy"],
	])
		assert.throws(() => read(...twice), /is given twice/);
	for (const other of [["--session", "../evil"], ["--allow-busy"], ["--replication", "a"]])
		assert.throws(() => read("--smoke", ...other), /takes no other argument/);
	// The repository ignores every directory with this name.
	assert.throws(() => read("--session", "s1", "--replication", "dist"), /Git ignores/);
});

/** Runs the real report on a copy without `node_modules` or `dist`. */
function withReport(change, inspect) {
	const root = `${mkdtempSync(join(tmpdir(), "cedar-report-"))}/`;
	try {
		for (const name of ["fixtures", "lib", "results", "pins.json", "plan.json", "report.mjs"])
			cpSync(`${ROOT}${name}`, `${root}${name}`, { recursive: true });
		change(root);
		const contents = () =>
			Object.fromEntries(
				listing(`${root}results`)
					.map((name) => `${root}results/${name}`)
					.filter((path) => lstatSync(path).isFile())
					.map((path) => [path.slice(root.length), readText(path)]),
			);
		const before = contents();
		const { status, stderr, stdout } = spawnSync(process.execPath, [`${root}report.mjs`], {
			encoding: "utf8",
		});
		inspect({ status, output: stdout + stderr, before, after: contents() });
	} finally {
		rmSync(root, { recursive: true });
	}
}

test("the report reproduces the committed summary without any installed package", () => {
	withReport(
		() => {},
		({ status, output, before, after }) => {
			assert.equal(status, 0, output);
			assert.match(output, /16 of 16 pair verdicts and 4 of 4 engine verdicts are inconclusive/);
			assert.deepEqual(after, before);
		},
	);
});

const STALE = `${SUMMARY_HEAD.join("\n")}\nstale\n`;

test("the report changes nothing when anything about the files is unsafe", () => {
	const registered = (root, name) => {
		mkdirSync(`${root}results/${name}`);
		writeFileSync(
			`${root}results/replications.json`,
			JSON.stringify({ first: {}, replications: { [name]: entryOf() } }),
		);
	};
	for (const [reason, change] of [
		[
			/summary.md is not a regular file/,
			(root) => {
				registered(root, "trial");
				symlinkSync("../s1-node.jsonl", `${root}results/trial/summary.md`);
			},
		],
		// The only copy of a raw file, moved onto each kind of summary path.
		[
			/results\/summary.md was not written by report.mjs/,
			(root) => renameSync(`${root}results/s1-node.jsonl`, `${root}results/summary.md`),
		],
		[
			/trial\/summary.md was not written by report.mjs/,
			(root) => {
				registered(root, "trial");
				renameSync(`${root}results/s2-bun.jsonl`, `${root}results/trial/summary.md`);
			},
		],
		[
			/results\/summary.md was not written by report.mjs/,
			(root) => writeFileSync(`${root}results/summary.md`, "# Notes\n"),
		],
		[/2026-12-23\/ is not a valid/, (root) => mkdirSync(`${root}results/2026-12-23`)],
		[/linked is a symbolic link/, (root) => symlinkSync(".", `${root}results/linked`)],
		[
			/summary.md is a symbolic link/,
			(root) => {
				rmSync(`${root}results/summary.md`);
				symlinkSync("s1-node.jsonl", `${root}results/summary.md`);
			},
		],
		[
			/Pinned inputs changed:\nlib\/stats.mjs/,
			(root) => writeFileSync(`${root}lib/stats.mjs`, `${readText(`${root}lib/stats.mjs`)}\n`),
		],
		[
			/Pinned inputs changed:\nplan.json/,
			(root) => writeFileSync(`${root}plan.json`, JSON.stringify({ ...plan, leadMargin: 0.01 })),
		],
		[
			/Pinned inputs changed:\nresults\/originals.json/,
			(root) => writeFileSync(`${root}results/originals.json`, JSON.stringify({ files: {} })),
		],
	])
		withReport(
			(root) => {
				// A stale first summary would show whether anything was written.
				writeFileSync(`${root}results/summary.md`, STALE);
				change(root);
			},
			({ status, output, before, after }) => {
				assert.notEqual(status, 0);
				assert.match(output, reason);
				assert.deepEqual(after, before);
			},
		);
});

test("the report replaces a hard-linked summary and lists every started replication", () => {
	withReport(
		(root) => {
			mkdirSync(`${root}results/trial`);
			mkdirSync(`${root}results/unknown`);
			writeFileSync(`${root}results/kept.md`, STALE);
			linkSync(`${root}results/kept.md`, `${root}results/trial/summary.md`);
			const lost = entryOf({ sessions: { "s1-node": receiptOf("") } });
			writeFileSync(
				`${root}results/replications.json`,
				JSON.stringify({ first: {}, replications: { trial: entryOf(), gone: entryOf(), lost } }),
			);
		},
		({ status, output, before, after }) => {
			assert.equal(status, 0, output);
			for (const [path, text] of Object.entries(before))
				if (!path.endsWith("summary.md")) assert.equal(after[path], text, path);
			for (const path of ["results/summary.md", "results/trial/summary.md"]) {
				for (const name of ["trial", "gone"])
					assert.match(after[path], new RegExp(`\\| ${name} \\| all \\| all \\| abandoned`));
				for (const name of ["lost", "unknown"])
					assert.match(after[path], new RegExp(`\\| ${name} \\| node \\| rolebook \\| incon`));
			}
			assert.match(output, /lost, node: s1-node.jsonl: the session was claimed, and its file is/);
			assert.doesNotMatch(output, /(?:lost|unknown) was registered/);
		},
	);
});

test("every module that decides a verdict is pinned", () => {
	assert.deepEqual(verifyMethod(), pins);
	const reached = new Set();
	const visit = (path) => {
		if (reached.has(path)) return;
		reached.add(path);
		for (const [, name] of readText(`${ROOT}${path}`).matchAll(/from "\.\/(?:lib\/)?(.*?)"/g))
			visit(`lib/${name}`);
	};
	visit("report.mjs");
	assert.deepEqual([...reached].sort(), Object.keys(pins.method).sort());
});

test("the build and harness digests cover every file", () => {
	const root = `${mkdtempSync(join(tmpdir(), "cedar-build-"))}/`;
	try {
		mkdirSync(`${root}dist/internal`, { recursive: true });
		writeFileSync(`${root}dist/internal/runtime.js`, "a");
		writeFileSync(`${root}dist/authorizer.js`, "a");
		const before = buildDigest(root);
		assert.equal(buildDigest(root), before);
		writeFileSync(`${root}dist/authorizer.js`, "b");
		assert.notEqual(buildDigest(root), before);
		symlinkSync("authorizer.js", `${root}dist/linked.js`);
		assert.throws(() => buildDigest(root), /linked.js is not a regular file/);

		for (const name of readdirSync(ROOT))
			if (!["node_modules", "results"].includes(name) && !name.startsWith("."))
				cpSync(`${ROOT}${name}`, `${root}${name}`, {
					recursive: true,
					filter: (path) => !path.includes("/native/target"),
				});
		const harness = harnessDigest(root);
		assert.equal(harness, harnessDigest());
		for (const name of ["measure.mjs", "lib/cedar.mjs", "native/src/main.rs", "bun.lock"]) {
			const text = readText(`${root}${name}`);
			writeFileSync(`${root}${name}`, `${text}\n`);
			assert.notEqual(harnessDigest(root), harness, name);
			writeFileSync(`${root}${name}`, text);
		}
	} finally {
		rmSync(root, { recursive: true });
	}
});

test("an accepted session names every reason that blocks a lead", () => {
	const describe = (rolebook) => {
		const result = synthetic("s1", {
			"rolebook-ordinary": rolebook,
			"rolebook-constructor": 100,
			"cedar-validated": 100,
			"cedar-unvalidated": 100,
		});
		return describeSession(
			judgeSession({ result, idle: true }, "rolebook-ordinary", "cedar-validated", plan),
		);
	};
	assert.equal(describe(80), "ahead");
	assert.equal(describe(95), "not ahead (raw threshold not met)");
	assert.equal(
		describe(100),
		"not ahead (raw threshold not met, 82 of 82 statistics not improved beyond noise)",
	);
	const judged = { accepted: true, ahead: false, idle: true, noisy: [], statistics: 82 };
	assert.equal(
		describeSession({ ...judged, thresholds: [], unresolved: ["one"] }),
		"not ahead (1 of 82 statistics not improved beyond noise)",
	);
	assert.equal(
		describeSession({ ...judged, accepted: false, idle: false, thresholds: [], unresolved: [] }),
		"raw threshold met, session rejected (busy host, 0 of 82 statistics at or above the noise ceiling)",
	);
});

test("the committed evidence is complete, rejected and inconclusive", () => {
	const [{ replication, runtimes }] = readExperiments(STORE);
	assert.equal(replication, undefined);
	for (const [runtime, evidence] of Object.entries(runtimes)) {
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
		assert.equal(digest(payload), payloadSha256, name);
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

test("the native executable is the one Cargo reports", () => {
	const artifact = (name, kind, executable) =>
		JSON.stringify({ reason: "compiler-artifact", target: { name, kind: [kind] }, executable });
	const messages = [
		artifact("companion", "lib", null),
		artifact("other", "bin", "/elsewhere/other"),
		"not a message",
		artifact("companion", "bin", "/custom target/release/companion"),
		JSON.stringify({ reason: "build-finished", success: true }),
	].join("\n");
	assert.equal(builtExecutable(messages, "companion"), "/custom target/release/companion");
	assert.throws(() => builtExecutable(messages, "missing"), /0 executables for missing/);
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
