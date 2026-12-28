import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { evaluationErrorsOf } from "./lib/decision-log.mjs";
import {
	answerProblems,
	compare,
	formatRun,
	loadRuns,
	parseRun,
	RESULTS,
	runProblems,
} from "./lib/evidence.mjs";
import {
	fileProblems,
	fixtureJson,
	frozenFiles,
	inventoryProblems,
	readJson,
	ROOT,
	sha256,
	verifyMethod,
} from "./lib/pins.mjs";
import { renderSummary } from "./lib/render.mjs";

const cases = fixtureJson("cases.json");
const runs = loadRuns();
const latest = runs.at(-1);
/** A copy of the latest run with one change. */
const edited = (change) => {
	const copy = structuredClone(latest);
	change(copy);
	return copy;
};

test("the recorded evidence is complete, belongs to the current pins and renders the summary", () => {
	verifyMethod();
	assert.deepEqual(runProblems(runs, cases, sha256(`${ROOT}pins.json`)), []);
	assert.equal(readFileSync(`${RESULTS}summary.md`, "utf8"), renderSummary(runs, cases));
});

test("a run survives writing and reading, and a repeated answer is refused", () => {
	const text = formatRun(latest);
	assert.deepEqual(parseRun(text), latest);
	const last = text.trimEnd().split("\n").at(-1);
	assert.throws(() => parseRun(`${text}${last}\n`), /is recorded twice/);
});

test("a wrong control, a control with an error, and a missing form or case are each reported", () => {
	for (const [change, message] of [
		[
			({ answers }) => {
				answers["casl/guarded"].present.decision = "deny";
			},
			/control present/,
		],
		[
			({ answers }) => {
				answers["casl/guarded"]["hold-true"].decision = null;
			},
			/control hold-true/,
		],
		[({ answers }) => answers["casl/guarded"].present.errors.push("x"), /without errors/],
		[({ answers }) => delete answers["casl/guarded"], /exactly the listed forms/],
		[({ answers }) => delete answers["casl/guarded"]["hold-null"], /exactly the cases/],
	]) {
		const [problem, ...others] = answerProblems(edited(change).answers, cases);
		assert.match(problem, message);
		assert.deepEqual(others, []);
	}
});

test("a gap between runs, other pins and an empty record are each reported", () => {
	const { pins } = latest;
	assert.match(runProblems([], cases, pins)[0], /no run is recorded/);
	assert.match(runProblems([{ ...latest, number: 2 }], cases, pins)[0], /a run before it/);
	assert.match(runProblems([{ ...latest, number: 1 }], cases, "other")[0], /other pins/);
});

test("a changed decision, reason, error, version or validator result is a difference", () => {
	assert.deepEqual(compare(latest, latest).failures, []);
	assert.equal(compare(latest, latest).checks, 3 + 16 * 9);
	for (const change of [
		({ answers }) => {
			answers["cerbos/unguarded/default"]["hold-absent"].decision = "deny";
		},
		({ answers }) => {
			answers["cedar/guarded"].present.reported = "policy0";
		},
		({ answers }) => {
			answers["cerbos/unguarded/default"]["hold-absent"].errors = [];
		},
		({ libraries }) => {
			libraries.cerbos = "0.0.0";
		},
		({ cedarValidator }) => {
			cedarValidator.unguarded = [];
		},
	])
		assert.equal(compare(latest, edited(change)).failures.length, 1);
});

test("a changed, added or removed frozen file is a problem", () => {
	const found = frozenFiles();
	assert.deepEqual(fileProblems(found, found), []);
	const { "parity.mjs": removed, ...rest } = found;
	assert.ok(removed);
	assert.equal(fileProblems(found, rest).length, 1);
	assert.equal(fileProblems(rest, found).length, 1);
	assert.equal(fileProblems(found, { ...found, "parity.mjs": "0" }).length, 1);
});

test("an answer that only one side has is a difference, and an incomplete run is refused", () => {
	const incomplete = edited(({ answers }) => delete answers["casl/guarded"]["hold-null"]);
	assert.match(
		compare(incomplete, latest).failures.join(),
		/^casl\/guarded\/hold-null: recorded undefined/,
	);
	assert.match(compare(latest, incomplete).failures.join(), /hold-null: .*got undefined$/);
	const formless = edited(({ answers }) => delete answers["casl/guarded"]);
	assert.equal(compare(formless, latest).failures.length, 1 + 9);
	// parity.mjs refuses such a run before it asks any library.
	assert.match(
		runProblems([...runs.slice(0, -1), incomplete], cases, latest.pins).join(),
		/casl\/guarded: the answers do not cover exactly the cases/,
	);
});

test("a removed, empty or unknown pin is a problem", () => {
	const pins = readJson(`${ROOT}pins.json`);
	assert.deepEqual(inventoryProblems(pins), []);
	const binary = "@cerbos/cerbos-linux-x64";
	for (const [change, message] of [
		[({ install }) => delete install["bun.lock"], "install: missing bun.lock"],
		[(copy) => delete copy.install, "install: missing package.json"],
		[({ packages }) => delete packages["@ucast/js"].integrity, "@ucast/js: missing integrity"],
		[
			({ packages }) => {
				packages.cerbos.version = "";
			},
			"cerbos: missing version",
		],
		[({ packages }) => delete packages[binary], `${binary}: missing version`],
		[
			({ packages }) => delete packages[binary].files["package.json"],
			`${binary} files: missing package.json`,
		],
		[
			({ packages }) => {
				packages.other = {};
			},
			"packages: unexpected other",
		],
		[
			({ install }) => {
				install["README.md"] = "0";
			},
			"install: unexpected README.md",
		],
	]) {
		const copy = structuredClone(pins);
		change(copy);
		assert.equal(inventoryProblems(copy)[0], `pins.json ${message}`);
	}
});

test("the decision log must hold exactly one entry for each expected request", () => {
	const entry = (requestId, evaluationErrors) => ({
		checkResources: { outputs: [{ requestId, evaluationErrors }] },
	});
	const error = { celError: { expression: "a", message: "b" } };
	const expected = new Set(["one", "two"]);
	assert.deepEqual(
		[...evaluationErrorsOf([entry("one"), entry("two", [error])], expected)],
		[
			["one", []],
			["two", ["a: b"]],
		],
	);
	for (const [log, message] of [
		[[], /no decision log entry for one, two/],
		[[entry("one")], /no decision log entry for two/],
		[[entry("one"), entry("two"), entry("one")], /duplicate decision log entry one/],
		[[entry("one"), entry("two"), entry("three")], /unexpected decision log entry three/],
	])
		assert.throws(() => evaluationErrorsOf(log, expected), message);
});
