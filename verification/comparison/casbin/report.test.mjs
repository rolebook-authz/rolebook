// Every number here is invented. The two arms that measure noise get their values the same way.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { reportArguments } from "./lib/arguments.mjs";
import { ROOT } from "./lib/pins.mjs";
import { renderMarkdown } from "./lib/render.mjs";
import { fileName, LOCK, methodDigest, readEvidence } from "./lib/results.mjs";
import {
	combineSessions,
	combineVerdicts,
	INCONCLUSIVE,
	judge,
	judgeRuntime,
	LEAD,
	methodOf,
	NO_LEAD,
	noise,
	rank,
	STATISTICS,
} from "./lib/stats.mjs";
import {
	BUSY,
	copyHarness,
	FACTS,
	IDLE,
	NEVER_IDLE,
	pins,
	plan,
	syntheticSession,
} from "./testing.mjs";

const scratch = mkdtempSync(join(tmpdir(), "casbin-report-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** The rules of the plan on one single workload, one list and one cold start. */
const small = {
	...plan,
	workloads: { matched: ["acl"], lists: ["items-8"], scaling: [] },
	roundsPerRun: { matched: 1, lists: 1, scaling: 1 },
	cold: { acl: "exact" },
	confirmationPairs: 25,
};
const method = methodDigest();
const synthetic = (options, time) => syntheticSession({ use: small, ...options }, time);
const rolebookFast = (variant) => (variant.startsWith("rolebook/") ? 800 : 1_000);

function write(sessions) {
	const directory = mkdtempSync(join(scratch, "results-"));
	for (const each of sessions)
		writeFileSync(
			join(directory, fileName(each.kind, each.session, FACTS.runtime)),
			typeof each.text === "string" ? each.text : JSON.stringify(each),
		);
	return directory;
}
/** Judges a directory as report.mjs does, and returns the entry of one kind on Node. */
function report(sessions, kind = "measure") {
	const reports = readEvidence(write(sessions), { plan: small, pins, method }).map((each) => ({
		...each,
		...judgeRuntime(each.problems.length === 0 ? each.sessions : {}, each.matrix, small),
	}));
	const chosen = reports.find((each) => each.runtime === FACTS.runtime && each.kind === kind);
	const verdicts = Object.fromEntries(chosen.engines.map((each) => [each.engine, each.verdict]));
	return { ...chosen, verdicts, text: renderMarkdown({ method, reports }) };
}
const both = (time, options = {}) => [
	synthetic({ session: "s1", ...options }, time),
	synthetic({ session: "s2", ...options }, time),
];
const noVerdict = { rolebook: INCONCLUSIVE, casbin: INCONCLUSIVE };

test("percentiles are nearest rank: 11 and 20 of 21, 51 and 96 of 101", () => {
	const series = (length) => Array.from({ length }, (_, index) => length - index);
	assert.deepEqual([rank(series(21), 0.5), rank(series(21), 0.95)], [11, 20]);
	assert.deepEqual([rank(series(101), 0.5), rank(series(101), 0.95)], [51, 96]);
	assert.deepEqual([rank([7], 0.5), rank([7], 0.95)], [7, 7]);
	assert.throws(() => rank([], 0.5), /No observations/);
});

test("noise is relative to the mean, and two zeros give zero", () => {
	assert.equal(noise(0, 0), 0);
	assert.equal(noise(90, 110), 0.2);
	assert.equal(noise(110, 90), 0.2);
	assert.equal(noise(0, 10), 2);
});

test("run, operation and case statistics use all observations of an arm", () => {
	const observations = [
		{ runNs: 30, operationsNs: [1, 10] },
		{ runNs: 10, operationsNs: [2, 20] },
		{ runNs: 20, operationsNs: [3, 30] },
	];
	assert.deepEqual(STATISTICS.measure(observations, { caseOrder: ["a", "b"] }), {
		"run p50": 20,
		"run p95": 30,
		"operation p50": 3,
		"operation p95": 30,
		"case a p50": 2,
		"case a p95": 3,
		"case b p50": 20,
		"case b p95": 30,
	});
	assert.deepEqual(STATISTICS.cold([{ startupNs: 5 }, { startupNs: 9 }]), {
		"startup p50": 5,
		"startup p95": 9,
	});
});

const side = (median, other = median, controls = [1, 1]) => {
	const main = { "run p50": median, "run p95": other };
	const scaled = (ratio) => ({ "run p50": median * ratio, "run p95": other * ratio });
	return { main, controls: controls.map(scaled) };
};
const leads = (ours, theirs) =>
	Object.values(judge(ours, theirs, plan)).every((reasons) => reasons.length === 0);

test("a lead needs a median at least 10% lower, exactly 10% included", () => {
	assert.equal(leads(side(900), side(1_000)), true);
	assert.equal(leads(side(901, 800), side(1_000)), false);
	assert.deepEqual(judge(side(901, 800), side(1_000), plan).margin, ["run p50: 9.9% lower"]);
	assert.equal(leads(side(1_000), side(900)), false);
	assert.equal(leads(side(1_000), side(1_000)), false);
});

test("a lead needs every statistic to improve by more than its noise", () => {
	assert.equal(leads(side(800, 990), side(1_000)), true);
	assert.equal(leads(side(800, 1_000), side(1_000)), false);
	const noisy = judge(side(800, 960, [0.98, 1.02]), side(1_000), plan);
	assert.deepEqual(noisy, {
		margin: [],
		noisy: [],
		unresolved: ["run p95: noise 4.0%, improvement 4.0%"],
	});
});

test("noise at the ceiling on either side blocks a lead", () => {
	assert.equal(leads(side(500, 500, [0.95, 1.05]), side(1_000)), false);
	assert.equal(leads(side(500), side(1_000, 1_000, [0.95, 1.05])), false);
	assert.equal(leads(side(500, 500, [0.96, 1.04]), side(1_000)), true);
});

test("every combination of two sessions and a confirmation", () => {
	const states = {
		missing: undefined,
		rejected: { counts: false, ahead: false },
		ahead: { counts: true, ahead: true },
		behind: { counts: true, ahead: false },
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
	for (const first of Object.keys(states))
		for (const second of Object.keys(states))
			for (const third of Object.keys(states)) {
				const label = `${first} ${second} ${third}`;
				assert.equal(
					combineSessions(states[first], states[second], states[third]),
					settled[`${first} ${second} *`] ?? settled[label] ?? INCONCLUSIVE,
					label,
				);
			}
});

test("one pair without a lead decides, and a method covers both matchers", () => {
	assert.equal(combineVerdicts([LEAD, LEAD]), LEAD);
	assert.equal(combineVerdicts([LEAD, INCONCLUSIVE]), INCONCLUSIVE);
	assert.equal(combineVerdicts([LEAD, INCONCLUSIVE, NO_LEAD]), NO_LEAD);
	assert.equal(combineVerdicts([]), INCONCLUSIVE);
	assert.equal(methodOf("casbin/guide-order/enforce"), methodOf("casbin/equality-first/enforce"));
	assert.equal(methodOf("rolebook/bound"), "rolebook/bound");
});

test("two accepted sessions give a lead to the faster engine, whichever it is", () => {
	const forward = report(both(rolebookFast));
	assert.deepEqual(forward.problems, []);
	assert.deepEqual(forward.verdicts, { rolebook: LEAD, casbin: NO_LEAD });
	assert.match(forward.text, /\| rolebook \| \*\*lead\*\* \|/);
	assert.match(
		forward.text,
		/\| s1 \| 21 \| 95\.0% idle, load 1\.00 \| 95\.0% idle, load 1\.00 \| yes \|/,
	);
	const reverse = report(both((variant) => 1_800 - rolebookFast(variant)));
	assert.deepEqual(reverse.verdicts, { rolebook: NO_LEAD, casbin: LEAD });
	const cold = report(both(rolebookFast, { kind: "cold" }), "cold");
	assert.deepEqual(cold.verdicts, { rolebook: LEAD, casbin: NO_LEAD });
});

test("a lead over one matcher only is no lead for the method", () => {
	const { methods, pairs, verdicts } = report(
		both((variant) => (variant.startsWith("casbin/equality-first/") ? 700 : rolebookFast(variant))),
	);
	const over = (other) =>
		pairs.find((pair) => pair.leader === "rolebook/check" && pair.other === other).verdict;
	assert.equal(over("casbin/guide-order/enforceSync"), LEAD);
	assert.equal(over("casbin/equality-first/enforceSync"), NO_LEAD);
	assert.ok(methods.every(({ verdict }) => verdict === NO_LEAD));
	assert.deepEqual(verdicts, { rolebook: NO_LEAD, casbin: NO_LEAD });
});

test("one lost workload is no lead for the engine and keeps the other workload", () => {
	const { methods, verdicts } = report(
		both((variant, _arm, workload) =>
			workload === "items-8" ? 1_800 - rolebookFast(variant) : rolebookFast(variant),
		),
	);
	assert.equal(methods.find((each) => each.method === "rolebook/check").verdict, LEAD);
	assert.equal(methods.find((each) => each.method === "rolebook/bound-list").verdict, NO_LEAD);
	assert.deepEqual(verdicts, { rolebook: NO_LEAD, casbin: NO_LEAD });
});

test("busy, waived, short and changed sessions never give a lead", () => {
	for (const [options, reason] of [
		[{ started: BUSY }, "the host was not idle when the session started"],
		[{ finished: BUSY }, "the host was not idle when the session finished"],
		[{ hostCheckWaived: true }, "the idle host check was waived"],
		[{ pairs: 2 }, "2 pairs instead of 21"],
		[{ warmups: 1 }, "1 warmups instead of 5"],
		[
			{ environment: { ...FACTS, rolebookSourceClean: false } },
			"the Rolebook source had local changes",
		],
	]) {
		const { problems, verdicts, text } = report(both(rolebookFast, options));
		assert.deepEqual(problems, []);
		assert.deepEqual(verdicts, noVerdict, reason);
		assert.ok(text.includes(`**Not accepted: ${reason}.**`), reason);
		assert.ok(!text.includes("**lead**"));
	}
});

test("noise rejects a session, and the confirmation then needs one that agrees", () => {
	const loud = (variant, arm) => rolebookFast(variant) * (arm === "control-1" ? 1.2 : 1);
	const quiet = (session) => synthetic({ session }, rolebookFast);
	const [first, second] = both(loud);
	assert.deepEqual(report([first, second]).verdicts, noVerdict);
	assert.deepEqual(report([quiet("s1"), second]).verdicts, noVerdict);
	assert.equal(report([quiet("s1"), second, quiet("confirm")]).verdicts.rolebook, LEAD);
	assert.equal(report([first, second, quiet("confirm")]).verdicts.rolebook, INCONCLUSIVE);
});

test("missing, unfinished, copied and inconsistent sessions are inconclusive", () => {
	const [first, second] = both(rolebookFast);
	const changed = (change) => {
		const copy = structuredClone(second);
		change(copy);
		return copy;
	};
	const acl = ({ samples }) => samples.acl.arms;
	assert.deepEqual(report([first]).verdicts, noVerdict);
	for (const [session, pattern] of [
		[{ ...second, status: "started" }, /never finished/],
		[{ ...second, text: "{" }, /malformed \(SyntaxError\)/],
		[{ ...second, text: "null" }, /unknown format/],
		[{ ...second, samples: first.samples }, /the same samples/],
		[{ ...second, method: "other" }, /other pins/],
		[{ ...second, parity: { ...second.parity, ledger: 0 } }, /parity run/],
		[{ ...second, environment: { ...FACTS, casbin: "5.51.0" } }, /Casbin 5\.51\.0/],
		[{ ...second, environment: { ...FACTS, runtime: "node 1.0.0" } }, /recorded on node 1\.0\.0/],
		[{ ...second, environment: { ...FACTS, cpu: "Other" } }, /s1 and s2 differ in cpu/],
		[{ ...second, environment: { ...FACTS, nodeOptionsSet: true } }, /differ in nodeOptionsSet/],
		[{ ...second, environment: { ...FACTS, execArgvNonEmpty: true } }, /differ in execArgvNon/],
		[{ ...second, host: { started: second.host.started } }, /host observations/],
		[{ ...second, accepted: false }, /stored acceptance/],
		// These files state the rejections that follow from the malformed value.
		...["bad", "5", -1, 1.5, null].map((warmups) => [
			synthetic({ session: "s2", warmups }, rolebookFast),
			/^measure-s2-node\.json: the number of warmups is missing or malformed$/,
		]),
		...["false", 0, null].map((hostCheckWaived) => [
			synthetic({ session: "s2", hostCheckWaived }, rolebookFast),
			/^measure-s2-node\.json: hostCheckWaived is missing or malformed$/,
		]),
		[changed((copy) => delete copy.samples["items-8"]), /workloads are not the planned/],
		[changed((copy) => delete acl(copy)["casbin/guide-order/enforce"]), /variants are not/],
		[changed((copy) => acl(copy)["rolebook/check"].main.pop()), /malformed observations/],
		[changed((copy) => acl(copy)["rolebook/check"].main[1].operationsNs.pop()), /malformed obs/],
		[changed((copy) => copy.samples.acl.caseOrder.reverse()), /cases or their weights/],
	]) {
		const { problems, verdicts, text } = report([first, session]);
		assert.match(problems.join("\n"), pattern);
		assert.deepEqual(verdicts, noVerdict, String(pattern));
		assert.ok(!text.includes("**lead**"));
	}
	// A busy session cannot be turned into an accepted one by changing its flag.
	const busy = both(rolebookFast, { started: BUSY }).map((each) => ({
		...each,
		accepted: true,
		rejections: [],
	}));
	assert.match(report(busy).problems.join("\n"), /stored acceptance/);
	assert.deepEqual(report(busy).verdicts, noVerdict);
});

test("copied samples are found in any order of their keys", () => {
	const reversed = (value) => {
		if (Array.isArray(value)) return value.map(reversed);
		if (value === null || typeof value !== "object") return value;
		return Object.fromEntries(
			Object.entries(value)
				.reverse()
				.map(([key, below]) => [key, reversed(below)]),
		);
	};
	for (const kind of ["measure", "cold"]) {
		const [first, second] = both(rolebookFast, { kind });
		const copied = { ...second, samples: reversed(first.samples) };
		assert.notEqual(JSON.stringify(copied.samples), JSON.stringify(first.samples));
		const { problems, verdicts } = report([first, copied], kind);
		assert.deepEqual(problems, ["two sessions hold the same samples"]);
		assert.deepEqual(verdicts, noVerdict);
		// Another order alone is no problem.
		const honest = { ...second, samples: reversed(second.samples) };
		assert.equal(report([first, honest], kind).verdicts.rolebook, LEAD);
		// A key that no statistic reads does not make a copy look new.
		const [arm] = Object.values(Object.values(copied.samples)[0].arms);
		arm.main[0].note = "new";
		assert.deepEqual(report([first, copied], kind).problems, problems);
	}
});

test("sessions that overlap, or a confirmation that is not the last, are inconclusive", () => {
	const loud = (variant, arm) => rolebookFast(variant) * (arm === "control-1" ? 1.2 : 1);
	const time = (minute) => new Date(Date.UTC(2030, 0, 1, 0, minute)).toISOString();
	const span = (each, from, to) => ({
		...each,
		host: { started: { ...IDLE, at: time(from) }, finished: { ...IDLE, at: time(to) } },
	});
	const [first, second] = both(rolebookFast);
	const noisy = synthetic({ session: "s2" }, loud);
	const confirm = synthetic({ session: "confirm" }, rolebookFast);
	const overlap = "s1 and s2 overlap in time";
	for (const [from, to] of [
		[14, 24],
		[6, 14],
		[12, 13],
		[5, 25],
		[20, 30],
	]) {
		const { problems, verdicts } = report([span(first, 10, 20), span(second, from, to)]);
		assert.deepEqual([problems, verdicts], [[overlap], noVerdict]);
	}
	// The two regular sessions may run in either order.
	assert.equal(report([span(first, 10, 20), span(second, 0, 5)]).verdicts.rolebook, LEAD);
	const confirmed = (from, to) =>
		report([span(first, 0, 5), span(noisy, 10, 15), span(confirm, from, to)]);
	assert.equal(confirmed(16, 30).verdicts.rolebook, LEAD);
	const after = (session) => `confirm did not start after ${session} had finished`;
	for (const [from, to, expected] of [
		[15, 30, [after("s2")]],
		[6, 9, [after("s2")]],
		[4, 30, [after("s1"), after("s2")]],
	]) {
		const { problems, verdicts } = confirmed(from, to);
		assert.deepEqual([problems, verdicts], [expected, noVerdict]);
	}
});

test("malformed host samples and facts are never accepted, whatever the stored flag says", () => {
	const refused = (options) => {
		for (const accepted of [false, true]) {
			const sessions = both(rolebookFast, options).map((each) => {
				assert.equal(each.accepted, false);
				return accepted ? { ...each, accepted, rejections: [] } : each;
			});
			const { problems, verdicts } = report(sessions);
			assert.deepEqual(verdicts, noVerdict);
			if (accepted) assert.notDeepEqual(problems, []);
		}
	};
	for (const [sample, logicalCpus] of NEVER_IDLE) {
		const environment = { ...FACTS, logicalCpus };
		refused({ environment, started: sample });
		refused({ environment, finished: sample });
	}
	// The limit is compared with the load as it was recorded, not as the report prints it.
	const loaded = { ...IDLE, load: [4.004, 0, 0] };
	const { problems, text } = report(
		both(rolebookFast, { environment: { ...FACTS, logicalCpus: 8 }, started: loaded }),
	);
	assert.deepEqual(problems, []);
	assert.match(text, /load 4\.00 .*the host was not idle when the session started/);
	for (const [name, values] of Object.entries({
		runtime: [""],
		casbin: [null],
		os: ["", 1],
		cpu: [" ", undefined],
		logicalCpus: [-1, 0, 1.5, "8", null],
		memoryGiB: [0, -1, "32"],
		rolebookCommit: [undefined, "0".repeat(39), "A".repeat(40), "main"],
		rolebookSourceTree: ["1".repeat(41), `${"1".repeat(40)}\n`, 1],
		rolebookSourceClean: ["true", undefined],
		rolebookBuildSha256: ["2".repeat(40), "Z".repeat(64), null],
		nodeOptionsSet: ["--require x", undefined],
		execArgvNonEmpty: [0, undefined],
	}))
		for (const value of values) {
			const found = report(both(rolebookFast, { environment: { ...FACTS, [name]: value } }));
			assert.match(found.problems.join("\n"), new RegExp(`${name} is missing or malformed`));
			assert.deepEqual(found.verdicts, noVerdict);
		}
	const [first, second] = both(rolebookFast);
	for (const at of [undefined, 1, "2030", "2030-01-01 00:20"]) {
		const host = { ...second.host, finished: { ...second.host.finished, at } };
		assert.match(report([first, { ...second, host }]).problems.join("\n"), /host observations/);
	}
});

test("a session on Windows is never accepted, with or without a load average", () => {
	const environment = { ...FACTS, os: "Windows_NT 10.0.26100 x64" };
	const none = { ...IDLE, load: null };
	const recorded = both(rolebookFast, { environment, started: none, finished: none });
	const honest = report(recorded);
	assert.ok(recorded.every(({ accepted }) => accepted === false));
	assert.deepEqual([honest.problems, honest.verdicts], [[], noVerdict]);
	assert.match(honest.text, /95\.0% idle, load unknown/);
	assert.match(honest.text, /Not accepted: the host was not idle when the session started/);
	const flagged = report(recorded.map((each) => ({ ...each, accepted: true, rejections: [] })));
	assert.match(flagged.problems.join("\n"), /stored acceptance/);
	assert.deepEqual(flagged.verdicts, noVerdict);
	// Its runtimes answer zeros, which would look like an idle host.
	const zeros = { ...IDLE, load: [0, 0, 0] };
	for (const options of [
		{ started: zeros, finished: zeros },
		{ started: none, finished: zeros },
	]) {
		const { problems, verdicts } = report(
			both(rolebookFast, { environment, ...options }).map((each) => ({
				...each,
				accepted: true,
				rejections: [],
			})),
		);
		assert.match(problems.join("\n"), /holds a load average, and Windows has none/);
		assert.deepEqual(verdicts, noVerdict);
	}
});

test("an empty directory and an unexpected file are refused, and the lock is no evidence", () => {
	const read = (directory) => () => readEvidence(directory, { plan: small, pins, method });
	const empty = write([]);
	assert.throws(read(empty), /holds no session/);
	writeFileSync(join(empty, LOCK), "");
	assert.throws(read(empty), /holds no session/);
	const directory = write([synthetic({}, rolebookFast)]);
	const evidence = read(directory)();
	writeFileSync(join(directory, LOCK), "");
	assert.deepEqual(read(directory)(), evidence);
	writeFileSync(join(directory, "measure-s3-node.json"), "{}");
	assert.throws(read(directory), /Unexpected files: measure-s3-node\.json/);
});

test("report arguments", () => {
	assert.deepEqual(reportArguments([]), { directory: `${ROOT}results`, json: false });
	assert.deepEqual(reportArguments(["--in", "/tmp/x", "--json"]), {
		directory: resolve("/tmp/x"),
		json: true,
	});
	assert.throws(() => reportArguments(["--in"]));
	assert.throws(() => reportArguments(["--json", "--json"]), /given twice/);
	assert.throws(() => reportArguments(["--accept"]));
});

test("the command reports the same text twice, needs no engine and refuses a changed plan", async () => {
	const copy = copyHarness(scratch);
	copy.remove("node_modules");
	const directory = write(
		["s1", "s2"].map((session) => syntheticSession({ kind: "cold", session }, rolebookFast)),
	);
	const first = await copy.run("report.mjs", "--in", directory);
	assert.equal(first.status, 0, first.stderr);
	assert.match(first.stdout, /\| rolebook \| \*\*lead\*\* \|/);
	assert.match(first.stdout, /No session was recorded\./);
	assert.equal((await copy.run("report.mjs", "--in", directory)).stdout, first.stdout);
	const json = JSON.parse((await copy.run("report.mjs", "--in", directory, "--json")).stdout);
	const cold = json.reports.find((each) => each.kind === "cold" && each.runtime === FACTS.runtime);
	assert.deepEqual(cold.engines, [
		{ engine: "rolebook", verdict: LEAD },
		{ engine: "casbin", verdict: NO_LEAD },
	]);
	writeFileSync(join(directory, "cold-s2-node.json"), "{}");
	assert.equal((await copy.run("report.mjs", "--in", directory)).status, 1);
	copy.editJson("plan.json", (changed) => {
		changed.leadMargin = 0;
	});
	const refused = await copy.run("report.mjs", "--in", directory);
	assert.notEqual(refused.status, 0);
	assert.match(refused.stderr, /Pinned inputs changed:\n.*plan\.json/);
});
