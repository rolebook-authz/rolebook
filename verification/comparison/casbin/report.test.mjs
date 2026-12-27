// Every number here is invented. The two arms that measure noise get their values the same way.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { reportArguments } from "./lib/arguments.mjs";
import { ROOT } from "./lib/pins.mjs";
import { renderMarkdown } from "./lib/render.mjs";
import { fileName, methodDigest, readEvidence } from "./lib/results.mjs";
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
import { BUSY, copyHarness, FACTS, pins, plan, syntheticSession } from "./testing.mjs";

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
	assert.match(forward.text, /\| s1 \| 21 \| 95\.0% idle, load 1 \| 95\.0% idle, load 1 \| yes \|/);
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
		[{ warmups: 1 }, "1 warmups instead of 10"],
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
		[{ ...second, host: { started: second.host.started } }, /host observations/],
		[{ ...second, accepted: false }, /stored acceptance/],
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

test("an empty directory and an unexpected file are refused", () => {
	const read = (directory) => () => readEvidence(directory, { plan: small, pins, method });
	assert.throws(read(write([])), /holds no session/);
	const directory = write([synthetic({}, rolebookFast)]);
	writeFileSync(join(directory, "measure-s3-node.json"), "{}");
	assert.throws(read(directory), /Unexpected files: measure-s3-node\.json/);
});

test("report arguments", () => {
	assert.deepEqual(reportArguments([]), { directory: `${ROOT}results`, json: false });
	assert.deepEqual(reportArguments(["--in", "/tmp/x", "--json"]), {
		directory: "/tmp/x",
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
