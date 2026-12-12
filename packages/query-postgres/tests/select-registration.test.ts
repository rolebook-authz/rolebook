import { expect, test } from "bun:test";
import { captureOptions, captureSelectOptions } from "../src/descriptor.js";
import { registerQuerySource } from "../src/index.js";
import { col, options } from "./fixtures.js";
import { dimension, registration } from "./select-fixtures.js";

test("select disclosures require the dimensions opt-in and capture", () => {
	const input = registration();
	const saved = captureSelectOptions(input);
	Object.assign(input.dimensions[0]?.observable[0]?.searchConfig ?? {}, { name: "unsafe" });
	input.source.observable.length = 0;
	input.cursorKey.fill(0);
	expect(saved.selectCursorBytes).toBe(2048);
	expect(saved.dimensions[0]?.observable[0]?.searchConfig?.name).toBe("simple");
	expect(Object.isFrozen(saved.dimensions[0]?.observable[1]?.aggregates)).toBe(true);
	expect(saved.source.observable.length).toBe(6);
	expect(saved.cursorKey).not.toEqual(input.cursorKey);
	expect(captureSelectOptions({ ...options(), dimensions: [] }).mode).toBe("checked");
	expect(() => captureOptions({ ...options(), dimensions: [] })).toThrow("SOURCE_INVALID");
	expect(() => captureOptions({ ...options(), source: registration().source })).toThrow(
		"SOURCE_INVALID",
	);
});
test("reject malformed registration, conflicting mappings and incompatible disclosures", () => {
	const input = registration(),
		d = dimension("people");
	const cyclic: unknown[] = [];
	cyclic.push(cyclic);
	let calls = 0;
	const getter = {
		get name() {
			calls++;
			return "name";
		},
	};
	const bad = [
		options(),
		{ ...input, scanBudget: 1 },
		{ ...options(), strategy: "auto", dimensions: [] },
		{ ...input, selectCursorBytes: 4096 },
		{ ...input, selectCursorBytes: null },
		{ ...input, selectCursorBytes: undefined },
		{ ...input, selectCursorBytes: "2048" },
		{ ...options(), dimensions: [], selectCursorBytes: null },
		{ ...input, extra: 0 },
		{ ...input, dimensions: cyclic },
		{ ...input, dimensions: new Proxy([], {}) },
		{ ...input, dimensions: new Array(1) },
		{ ...input, dimensions: [d, d] },
		{ ...input, dimensions: Array.from({ length: 17 }, (_, i) => dimension(`d${i}`)) },
		...[
			{ name: "root" },
			{ name: "constructor" },
			{ schema: "pg_temp" },
			{ from: "visibility" },
			{ from: "active" },
			{ key: col("tenant") },
			{ key: col("id", "uuid") },
			{ tenant: col("tenant", "int8") },
			{ sql: "x" },
			{ observable: [getter] },
			{ observable: [...d.observable, ...d.observable] },
			{ observable: [{ name: "id", column: col("id", "uuid") }] },
			{
				schema: "library",
				table: "documents",
				observable: [{ name: "title", column: col("title", "int8") }],
			},
		].map((change) => ({ ...input, dimensions: [{ ...d, ...change }] })),
		...[
			{ aggregates: ["sum"] },
			{ aggregates: ["min", "min"], column: col("num", "int8") },
			{ aggregates: ["avg"], column: col("num", "int4") },
			{ aggregates: ["sum"], column: col("dt", "timestamptz") },
			{ searchConfig: { schema: "pg_catalog", name: "simple" }, column: col("status", "enum") },
			{ searchConfig: { schema: "app", name: "simple", sql: "x" } },
			{ searchConfig: { schema: "pg_temp", name: "simple" } },
			{ searchConfig: { schema: "information_schema", name: "simple" } },
			{ searchConfig: { schema: "app", name: "" } },
			{ aggregates: undefined },
			{ searchConfig: new Proxy({}, {}) },
			{ column: col("x", "jsonb") },
			{ extra: 1 },
		].flatMap((change) => {
			const observable = [{ name: "project", column: col("project_id"), ...change }];
			return [
				{ ...input, source: { ...input.source, observable } },
				{ ...input, dimensions: [{ ...d, observable }] },
			];
		}),
	];
	for (const value of bad) expect(() => captureSelectOptions(value)).toThrow("SOURCE_INVALID");
	expect(calls).toBe(0);
});

test("each of 16 dimensions admits 32 disclosed observables and refuses a 33rd", () => {
	const input = registration();
	const dimensions = Array.from({ length: 16 }, (_, i) => ({
		...dimension(`d${i}`),
		observable: Array.from({ length: 32 }, (_, j) => ({
			name: `amount${j}`,
			column: col(`amount${j}`, "numeric"),
			aggregates: ["min", "max", "sum"],
		})),
	}));
	const saved = captureSelectOptions({ ...input, dimensions });
	expect(saved.dimensions[15]?.observable).toHaveLength(32);
	dimensions[0]?.observable.push({ name: "extra", column: col("extra"), aggregates: [] });
	expect(() => captureSelectOptions({ ...input, dimensions })).toThrow("SOURCE_INVALID");
});

test("invalid mode combinations cannot fall through to a plain registration", async () => {
	for (const bad of [
		{ ...registration(), scanBudget: 1 },
		{ ...options(), strategy: "auto", dimensions: [] },
		{ ...options(), equalityFacts: [], dimensions: [] },
		{ ...options(), selectCursorBytes: 1024 },
		{ ...options(), dimensions: undefined },
	]) {
		await expect(registerQuerySource(bad as never)).rejects.toThrow("SOURCE_INVALID");
	}
});
