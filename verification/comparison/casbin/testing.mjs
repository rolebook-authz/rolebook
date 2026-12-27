/* global process */
// Shared by the test files. Nothing here measures anything.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJson, readText, REPO, ROOT } from "./lib/pins.mjs";
import { FORMAT, matrixOf, methodDigest, rejections } from "./lib/results.mjs";
import { ARMS } from "./lib/sample.mjs";
import { expectedParity } from "./lib/workloads.mjs";

export const plan = readJson(`${ROOT}plan.json`);
export const pins = readJson(`${ROOT}pins.json`);

const COPIED = [
	"fixtures",
	"lib",
	"bun.lock",
	"cold.mjs",
	"measure.mjs",
	"package.json",
	"parity.mjs",
	"pin.mjs",
	"pins.json",
	"plan.json",
	"report.mjs",
];
let copies = 0;

/** A private copy of the harness beside the same build, so no test edits a tracked file. */
export function copyHarness(scratch, { ownPackages = false, ownBuild = false } = {}) {
	copies += 1;
	const repo = join(scratch, String(copies));
	const root = join(repo, "verification/comparison/casbin");
	mkdirSync(root, { recursive: true });
	// A copied link would let a test change the real build.
	if (ownBuild) cpSync(`${REPO}dist`, join(repo, "dist"), { recursive: true, dereference: true });
	else symlinkSync(`${REPO}dist`, join(repo, "dist"));
	for (const name of COPIED) cpSync(`${ROOT}${name}`, join(root, name), { recursive: true });
	if (ownPackages) cpSync(`${ROOT}node_modules`, join(root, "node_modules"), { recursive: true });
	else symlinkSync(`${ROOT}node_modules`, join(root, "node_modules"));
	const run = (script, ...args) =>
		new Promise((resolve) => {
			execFile(
				process.execPath,
				[join(root, script), ...args],
				{ cwd: root, encoding: "utf8" },
				(error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }),
			);
		});
	return {
		root,
		run,
		edit(name, change) {
			const before = readText(join(root, name));
			const text = change(before);
			assert.notEqual(text, before, `${name} was not changed`);
			writeFileSync(join(root, name), text);
		},
		editJson(name, change) {
			const value = readJson(join(root, name));
			change(value);
			writeFileSync(join(root, name), JSON.stringify(value));
		},
		copyDirectory: (from, to) => cpSync(join(root, from), join(root, to), { recursive: true }),
		remove: (name) => rmSync(join(root, name), { recursive: true }),
		add: (name, text) => writeFileSync(join(root, name), text),
		/** Accepts the change in the copy, so that only the parity checks can catch it. */
		repin: async () => assert.equal((await run("pin.mjs")).status, 0),
		parity: () => run("parity.mjs"),
	};
}

export const IDLE = { idleCpu: 0.95, load: [1, 1, 1] };
export const BUSY = { idleCpu: 0.2, load: [9, 9, 9] };
/** Every value looks acceptable after a conversion or a rounding, and none of them is. */
export const NEVER_IDLE = [
	[{ ...IDLE, idleCpu: true }, 10],
	[{ ...IDLE, idleCpu: null }, 10],
	[{ ...IDLE, idleCpu: "0.95" }, 10],
	[{ ...IDLE, idleCpu: 1.01 }, 10],
	[{ ...IDLE, load: [null, 0, 0] }, 10],
	[{ ...IDLE, load: [0, 0, null] }, 10],
	[{ ...IDLE, load: ["0", 0, 0] }, 10],
	[{ ...IDLE, load: [-1, 0, 0] }, 10],
	[{ ...IDLE, load: [0] }, 10],
	[IDLE, -1],
	[IDLE, "8"],
	[IDLE, 0],
	[IDLE, 7.5],
	[{ ...IDLE, load: [4.004, 0, 0] }, 8],
];
const START = { s1: 0, s2: 10, confirm: 20 };
const at = (minute) => new Date(Date.UTC(2030, 0, 1, 0, minute)).toISOString();

export const FACTS = {
	runtime: plan.runtimes[0],
	casbin: pins.packages.casbin.version,
	os: "Test",
	cpu: "Test",
	logicalCpus: 10,
	memoryGiB: 32,
	rolebookCommit: "0".repeat(40),
	rolebookSourceTree: "1".repeat(40),
	rolebookSourceClean: true,
	rolebookBuildSha256: "2".repeat(64),
	nodeOptionsSet: false,
	execArgvNonEmpty: false,
};

/**
 * A complete session of invented numbers. `time(variant, arm, workload)` gives the nanoseconds of one
 * operation or cold start.
 */
export function syntheticSession(
	{ kind = "measure", session = "s1", use = plan, started = IDLE, finished = IDLE, ...over },
	time,
) {
	const pairs = over.pairs ?? (session === "confirm" ? use.confirmationPairs : use.sessionPairs);
	const samples = {};
	for (const { id, variants, caseOrder } of matrixOf(kind, use)) {
		const observe = (value) =>
			kind === "cold"
				? { loadNs: 1, policyNs: 1, firstDecisionNs: value - 2, startupNs: value }
				: { runNs: value * caseOrder.length, operationsNs: caseOrder.map(() => value) };
		const arms = Object.fromEntries(
			variants.map((variant) => [
				variant,
				Object.fromEntries(
					ARMS.map((arm) => [
						arm,
						Array.from({ length: pairs }, () => observe(time(variant, arm, id))),
					]),
				),
			]),
		);
		// Two real sessions never repeat every sample, and one slow run moves no percentile.
		if (kind === "cold")
			arms[variants[0]].main[0] = observe(time(variants[0], "main", id) + 1 + START[session]);
		else arms[variants[0]].main[0].runNs += 1 + START[session];
		samples[id] = { ...(caseOrder ? { caseOrder } : {}), arms };
	}
	const result = {
		format: FORMAT,
		kind,
		session,
		method: methodDigest(),
		pairs,
		warmups: use.warmupsPerVariant,
		hostCheckWaived: false,
		environment: FACTS,
		parity: expectedParity(),
		status: "finished",
		host: {
			started: { at: at(START[session]), ...started },
			finished: { at: at(START[session] + 5), ...finished },
		},
		...over,
		samples,
	};
	const reasons = rejections(result, use);
	return { ...result, accepted: reasons.length === 0, rejections: reasons };
}
