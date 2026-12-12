import { expect, test } from "bun:test";
import { captureOptions } from "../src/descriptor.js";
import { qualified, quote } from "../src/sql.js";
import { col, documents, options, tickets } from "./fixtures.js";

test("descriptor-shapes: capture owns every nested value and the key before suspension", async () => {
	const source = tickets();
	source.schema = 'x".Y';
	source.table = 'A ;" B';
	const original = options(source);
	const bytes = original.cursorKey.slice();
	const saved = captureOptions(original);
	await Promise.resolve();
	for (const item of source.observable) item.column.name = "other";
	source.orders.length = 0;
	original.cursorKey.fill(0);
	expect(saved.cursorKey).toEqual(bytes);
	expect(saved.source.observable[0]?.column.name).toBe("created_at");
	expect(Object.isFrozen(saved.source.orders?.[0]?.parts)).toBe(true);
	expect(saved.pool).toBe(original.pool);
	expect(saved.resolve).toBe(original.resolve);
	expect(qualified(saved.source)).toBe('"x"".Y"."A ;"" B"');
	expect(quote('he"llo')).toBe('"he""llo"');
	expect(saved.scanBudget).toBe(10000);
	expect(saved.tenantSetting).toBe("app.tenant_id");
	expect(captureOptions(options()).source).toEqual(documents());
});

test("descriptor-shapes: reject exotic shapes without executing user code", () => {
	let calls = 0;
	const trap = () => {
		calls++;
		throw Error("trap");
	};
	const source = documents();
	const cyclic: unknown[] = [];
	cyclic.push(cyclic);
	const hidden = Object.defineProperty({ ...source }, "extra", { value: true });
	for (const bad of [
		hidden,
		{ ...source, [Symbol()]: 1 },
		new Proxy(source, { get: trap, ownKeys: trap }),
		{ ...source, orders: undefined },
		{ ...source, ancestors: cyclic },
		{ ...source, facts: new Array(1) },
		Object.create(source),
		{
			...source,
			get facts() {
				return trap();
			},
		},
		{ ...source, facts: Object.assign([], { extra: 1 }) },
		{ ...source, facts: [new Proxy({}, { get: trap })] },
	]) {
		expect(() => captureOptions({ ...options(), source: bad })).toThrow("SOURCE_INVALID");
	}
	for (const fields of [
		{
			get pool() {
				return trap();
			},
		},
		{
			pool: {
				get connect() {
					return trap();
				},
			},
		},
		{ pool: new Proxy({}, { get: trap }) },
		{ resolve: new Proxy(trap, { apply: trap }) },
	]) {
		expect(() =>
			captureOptions(
				Object.defineProperties({ ...options() }, Object.getOwnPropertyDescriptors(fields)),
			),
		).toThrow("SOURCE_INVALID");
	}
	expect(calls).toBe(0);
});

test("descriptor-shapes: exact roles, codecs, namespaces, bounds and order disclosures", () => {
	const s = tickets(),
		part = s.orders[0]?.parts[0],
		order = s.orders[0];
	if (!part || !order) throw Error("fixture");
	const fact = { fact: "ok", value: col("v") };
	const authority = {
		schema: "app",
		table: "members",
		tenant: s.tenant,
		columns: [col("person", "int8")],
		name: "members",
	};
	const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...fact, fact: `f${i}` }));
	for (const fields of [
		{ schema: "pg_temp_1" },
		{ schema: "information_schema" },
		{ table: "" },
		{ table: "é".repeat(32) },
		{ table: "\0" },
		{ table: "\ud800" },
		{ name: "Mixed" },
		{ name: "pg_schema" },
		{ name: "constructor" },
		{ revision: "x".repeat(129) },
		{ type: "x.y" },
		{ permission: "ticket:*" },
		{ permission: "other:read" },
		{ key: s.tenant },
		{ key: col("key", "boolean") },
		{ tenant: col("t", "enum") },
		{ ancestors: [{ type: "ok", id: col("p", "date") }] },
		{ ancestors: Array(17).fill(s.ancestors[0]) },
		{ facts: [fact, fact] },
		{ facts: many(65) },
		{ facts: [{ ...fact, value: col("tenant") }] },
		{ facts: [{ ...fact, present: "tenant" }] },
		...["id", "type", "prototype", "a.b", "_a"].map((f) => ({ facts: [{ ...fact, fact: f }] })),
		...["int4", "int8", "numeric", "date", "timestamptz"].map((codec) => ({
			facts: [{ ...fact, value: { name: "v", codec } }],
		})),
		{ facts: [{ ...fact, as: "id" }] },
		{ observable: [{ name: "x", column: col("v", "jsonb") }] },
		{ observable: [...s.observable, ...s.observable] },
		{ orders: [order, order] },
		...[
			{ name: "key_asc" },
			{ cursorBytes: 123 },
			{ parts: [] },
			{ parts: [part, part] },
			{ parts: [{ ...part, column: "private" }] },
			{ parts: [{ ...part, nulls: "auto" }] },
			{ parts: [{ ...part, direction: "up" }] },
		].map((x) => ({ orders: [{ ...order, ...x }] })),
		{ observable: [{ name: "created", column: s.key }] },
	])
		expect(() => captureOptions({ ...options(), source: { ...s, ...fields } })).toThrow(
			"SOURCE_INVALID",
		);
	for (const bad of [
		{ authorityTables: [authority, authority] },
		{ authorityTables: [{ ...authority, columns: Array(33).fill(col("x")) }] },
		{ mode: "database" },
		{ pool: {} },
		{ tenantSetting: "app.bad.guc" },
		{ tenantSetting: "pg_catalog.id" },
		{ cursorKey: new Uint8Array(31) },
		{ extra: 1 },
		...[-1, 0, 1.1, 1000001].map((scanBudget) => ({ scanBudget })),
	]) {
		expect(() => captureOptions({ ...options(), ...bad })).toThrow("SOURCE_INVALID");
	}
	expect(
		captureOptions({
			...options(),
			source: { ...s, facts: many(64) },
			authorityTables: [authority],
			tenantSetting: "my.tenant",
			scanBudget: 1000000,
		}).scanBudget,
	).toBe(1000000);
});

test("descriptor-shapes: inspect every own envelope descriptor without invoking accessors", () => {
	let calls = 0;
	const trap = () => {
		calls++;
		return 1;
	};
	for (const name of [
		"scanBudget",
		"tenantSetting",
		"mode",
		"resolve",
		"pool",
		"cursorKey",
		"authorityTables",
		"source",
		"unknown",
		Symbol("hidden"),
	]) {
		for (const descriptor of [
			{ get: trap },
			{ set: trap },
			{ value: 1 },
			{ get: trap, enumerable: true },
			{ value: undefined, enumerable: true },
		]) {
			const input = Object.defineProperty({ ...options() }, name, {
				enumerable: false,
				...descriptor,
			});
			expect(() => captureOptions(input)).toThrow("SOURCE_INVALID");
		}
	}
	expect(calls).toBe(0);
});

test("descriptor-shapes: physical schema reservations respect quoted case", () => {
	for (const schema of ["PG_catalog", "PG_temp_1", "PG_private", "Information_Schema"]) {
		const saved = captureOptions(options(documents(schema)));
		expect(qualified(saved.source)).toBe(`"${schema}"."documents"`);
	}
	for (const schema of ["pg_catalog", "pg_temp", "pg_private", "information_schema"]) {
		expect(() => captureOptions(options(documents(schema)))).toThrow("SOURCE_INVALID");
	}
});

test("descriptor-shapes: only application namespaces can hold tenant settings", () => {
	for (const tenantSetting of [
		"plpgsql.variable_conflict",
		"plpgsql.tenant",
		"pg.tenant",
		"rolebook.tenant",
		"pg_stat_statements.track",
	]) {
		expect(() => captureOptions({ ...options(), tenantSetting })).toThrow("SOURCE_INVALID");
	}
	expect(captureOptions({ ...options(), tenantSetting: "plpgsql_app.tenant" }).tenantSetting).toBe(
		"plpgsql_app.tenant",
	);
});
