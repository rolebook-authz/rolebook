// Needs the built package and the installed Cedar, unlike stats.test.mjs. The clock is a counter, so
// nothing is timed.
import assert from "node:assert/strict";
import { hostname, userInfo } from "node:os";
import { test } from "node:test";
import { COLD_LOADERS, coldStart } from "./lib/cold.mjs";
import { environment } from "./lib/host.mjs";
import { fixtureJson, readJson, ROOT } from "./lib/pins.mjs";
import { record } from "./lib/records.mjs";

const plan = readJson(`${ROOT}plan.json`);
const cases = fixtureJson("cases.json");

test("every cold variant reports its real setup phases once and answers", async () => {
	assert.deepEqual(Object.keys(COLD_LOADERS), plan.coldVariants);
	for (const variant of plan.coldVariants) {
		let clock = 0;
		const { outcome, phases } = await coldStart({
			load: COLD_LOADERS[variant],
			policy: plan.coldPolicy,
			request: record(cases, cases.mixes[plan.coldPolicy].fresh[0], "invoice-cold"),
			now: () => {
				clock += 1;
				return clock;
			},
		});
		const schemaMs = variant === "cedar-validated" ? 1 : null;
		assert.equal(outcome, "ALLOWED");
		assert.deepEqual(phases, {
			engineBuilds: 1,
			loadMs: 1,
			compileMs: 1,
			schemaMs,
			firstRequestMs: 1,
			startupMs: schemaMs === null ? 4 : 5,
		});
	}
});

test("the recorded environment holds specifications and digests, and identifies nobody", () => {
	const recorded = environment();
	assert.deepEqual(Object.keys(recorded), [
		"runtime",
		"os",
		"cpu",
		"logicalCpus",
		"memoryGiB",
		"rolebookCommit",
		"rolebookSourceTree",
		"rolebookSourceClean",
		"rolebookRuntimeSha256",
		"rolebookBuildSha256",
		"harnessSha256",
	]);
	const text = JSON.stringify(recorded);
	for (const secret of [hostname(), userInfo().username]) assert.ok(!text.includes(secret));
});
