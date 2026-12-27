/* global process */
// Most tests use a counter as the clock. The last one starts real processes, which read the real clock, and
// checks only the shape of what they print.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { ROOT } from "./lib/pins.mjs";
import { coldStart } from "./lib/sample.mjs";
import { planColdStarts } from "./lib/workloads.mjs";
import { plan } from "./testing.mjs";

const starts = planColdStarts(plan);
const counter = () => {
	let value = 0n;
	return () => {
		value += 1n;
		return value;
	};
};

test("a cold start has three phases that add up, on both matchers and every method", async () => {
	assert.deepEqual(
		starts.map(({ id }) => id),
		["domain", "dense-same-action/1000"],
	);
	for (const start of starts) {
		assert.deepEqual(start.first.expect, ["ALLOWED"]);
		for (const variant of plan.variants.single)
			assert.deepEqual(await coldStart({ variant, ...start, now: counter() }), {
				loadNs: 1,
				policyNs: 1,
				firstDecisionNs: 1,
				startupNs: 3,
			});
	}
});

test("the phases follow the engine: load, policy, then input and first answer", async () => {
	const order = [];
	const now = () => {
		order.push("clock");
		return 0n;
	};
	const prepare = async (_variant, _world, loaded) => {
		order.push("load");
		loaded();
		order.push("policy");
		return {
			async: true,
			input: () => order.push("input"),
			call: async () => order.push("answer"),
			read: () => ["ALLOWED"],
			expected: (outcomes) => outcomes,
		};
	};
	await coldStart({ variant: "any", ...starts[0], now, prepare });
	assert.deepEqual(order, [
		"clock",
		"load",
		"clock",
		"policy",
		"clock",
		"input",
		"answer",
		"clock",
	]);
});

test("a wrong first answer is refused", async () => {
	const first = { ...starts[0].first, expect: ["NOT_GRANTED"] };
	for (const variant of plan.variants.single)
		await assert.rejects(
			coldStart({ variant, ...starts[0], first, now: counter() }),
			/a timed operation answered/,
		);
});

test("each engine starts in a process of its own", async () => {
	const run = promisify(execFile);
	const printed = await Promise.all(
		["rolebook/check", "casbin/guide-order/enforceSync", "casbin/equality-first/enforce"].map(
			(variant) => run(process.execPath, [`${ROOT}lib/cold-child.mjs`, variant, "domain"]),
		),
	);
	for (const { stdout } of printed) {
		const { startupNs, ...phases } = JSON.parse(stdout);
		assert.deepEqual(Object.keys(phases), ["loadNs", "policyNs", "firstDecisionNs"]);
		assert.equal(
			startupNs,
			Object.values(phases).reduce((sum, value) => sum + value, 0),
		);
	}
});
