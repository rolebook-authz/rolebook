import assert from "node:assert/strict";
import { test } from "node:test";
import { judge, noise, rank } from "./lib/stats.mjs";

const plan = { noiseCeiling: 0.1, leadMargin: 0.1, caseRegressionLimit: 0.1 };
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
	assert.deepEqual(fast, { ahead: true, reasons: [], noisy: [] });
	assert.equal(judge(engine(100), engine(80), plan).ahead, false);
});

test("a difference under the margin is not ahead", () => {
	assert.equal(judge(engine(95), engine(100), plan).ahead, false);
});

test("noise at the ceiling on either engine is reported", () => {
	assert.ok(judge(engine(50, [47.5, 52.5]), engine(100), plan).noisy.length > 0);
	assert.ok(judge(engine(50), engine(100, [95, 105]), plan).noisy.length > 0);
	assert.equal(judge(engine(50, [49, 51]), engine(100), plan).noisy.length, 0);
});

test("one slower case blocks a lead", () => {
	const mixed = engine(80);
	mixed.main.cases.only.p95 = 111;
	assert.deepEqual(judge(mixed, engine(100), plan).reasons, ["case only p95 is slower"]);
});
