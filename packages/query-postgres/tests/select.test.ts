import { expect, test } from "bun:test";
import { captureSelectOptions } from "../src/descriptor.js";
import { captureSelect, selectScope } from "../src/select.js";
import { options } from "./fixtures.js";
import { context, registration } from "./select-fixtures.js";

const input = registration(),
	db = captureSelectOptions(input);
const checked = captureSelectOptions({
	...options(),
	source: input.source,
	dimensions: input.dimensions,
});
const q = { context },
	page = { context, size: 1 };
const project = { title: "root.title" };
const order = (field: string) => ({ field, direction: "desc", nulls: "first" });
const search = { field: "east.name", text: "one" };
function select(shape: unknown, query: unknown = q, major = 18) {
	const ast = captureSelect(db, major, "select", query, shape);
	if (ast.operation !== "select") throw Error();
	return ast;
}
function aggregate(shape: unknown) {
	const ast = captureSelect(db, 18, "aggregate", q, shape);
	if (ast.operation !== "aggregate") throw Error();
	return ast;
}
function frozen(node: unknown) {
	if (!node || typeof node !== "object") return;
	expect(Object.isFrozen(node)).toBe(true);
	for (const child of Object.values(node)) frozen(child);
}

test("all operands contribute joins, canonical order, literal patterns and typed filters", () => {
	const shape = {
		project: { z: "west.age", a: "rank" },
		search,
		order: [order("rank"), order("south.age")],
		where: [
			{ column: "north.name", op: "prefix", value: "!%_\\" },
			{ column: "root.title", op: "substring", value: "a%" },
			{ column: "west.age", equals: null },
			{ column: "root.active", equals: false },
			{ column: "root.price", op: "lte", value: "123456789012345678.000" },
			{ column: "root.price", op: "gt", value: "1" },
			{ column: "root.date", op: "isNotNull" },
		],
	};
	const query = { context: { ...context }, where: [{ column: "title", equals: "U" }] };
	const ast = select(shape, query);
	frozen(ast);
	expect(ast.limit).toBe(100);
	expect(ast.dimensions.map((d) => d.name)).toEqual(["east", "north", "south", "west"]);
	expect(ast.project.map((p) => p.alias)).toEqual(["a", "z"]);
	expect(ast.orders.map((o) => o.expression.name)).toEqual(["rank", "south.age", "key"]);
	expect(ast.terms.map((t) => t.op)).toEqual([
		"prefix",
		"eq",
		"isNotNull",
		"gt",
		"lte",
		"substring",
		"isNull",
	]);
	expect(ast.terms.flatMap((t) => ("pattern" in t ? [t.pattern] : []))).toEqual([
		"!!!%!_\\%",
		"%a!%%",
	]);
	const other = select(
		{
			...shape,
			limit: 1,
			after: "token",
			project: { a: "rank", z: "west.age" },
			where: [...shape.where]
				.reverse()
				.map((t) => (t.equals === null ? { column: t.column, op: "isNull" } : t)),
		},
		query,
	);
	expect(selectScope(db, ast, "domain")).toBe(selectScope(db, other, "domain"));
	query.context.tenant = "b";
	query.where.length = 0;
	shape.project.z = "root.title";
	shape.order.length = 0;
	shape.where.length = 0;
	expect(ast.context.tenant).toBe("a");
	expect(ast.request.terms.map((t) => t.value)).toEqual(["U"]);
	expect(ast.project[1]?.expression.name).toBe("west.age");
	expect(ast.terms.length).toBe(7);
	expect(ast.orders.length).toBe(3);
});

test("global and grouped aggregates validate hidden operands and append remaining ties", () => {
	const shape = {
		project: {
			n: "count",
			price: "sum:root.price",
			first: "min:root.date",
			age: "max:west.age",
			name: "east.name",
		},
		group: ["south.name", "east.name", "root.active"],
		order: [order("east.name"), order("sum:north.age")],
	};
	const ast = aggregate(shape);
	frozen(ast);
	expect(ast.orders.map((o) => o.expression.name)).toEqual([
		"east.name",
		"sum:north.age",
		"south.name",
		"root.active",
	]);
	expect(ast.dimensions.map((d) => d.name)).toEqual(["east", "north", "south", "west"]);
	expect(aggregate({ ...shape, group: [...shape.group].reverse() }).shapeDigest).not.toBe(
		ast.shapeDigest,
	);
	expect(aggregate({ project: { n: "count" }, group: [] }).orders).toEqual([]);
	expect(() => selectScope(db, ast, "domain")).toThrow("CURSOR_INVALID");
});

test("cursor scope binds session, tenant, actor, registry, strategy, root terms and shape", () => {
	const shape = { project, search, order: [order("west.age"), order("rank")] };
	const ast = select(shape);
	const original = selectScope(db, ast, "domain");
	for (const change of [
		{ project: { alias: "root.title" } },
		{ project: { title: "east.name" } },
		{ search: { ...search, text: "two" } },
		{ search: { ...search, field: "west.name" } },
		{ order: [...shape.order].reverse() },
		{ order: [{ ...order("west.age"), nulls: "last" }, order("rank")] },
		{ where: [{ column: "root.price", equals: "0" }] },
	]) {
		expect(selectScope(db, select({ ...shape, ...change }), "domain")).not.toBe(original);
	}
	for (const change of [
		{ where: [{ column: "project", equals: "p" }] },
		...[
			{ tenant: "b" },
			{ session: "other" },
			{ actor: { ...context.actor, id: "b" } },
			{ actor: { ...context.actor, type: "team" } },
		].map((c) => ({ context: { ...context, ...c } })),
	]) {
		expect(selectScope(db, select(shape, { ...q, ...change }), "domain")).not.toBe(original);
	}
	for (const change of [
		{ selectCursorBytes: 8192 },
		{ dimensions: input.dimensions.slice(0, 4) },
		{ strategy: "domain" },
		{ source: { ...input.source, revision: "2" } },
		{ tenantSetting: "app.other" },
		{
			dimensions: input.dimensions.map((d) => ({
				...d,
				observable: d.observable.map((o) =>
					o.searchConfig ? { ...o, searchConfig: { schema: "app", name: "new" } } : o,
				),
			})),
		},
	]) {
		const different = captureSelectOptions({ ...input, ...change });
		expect(
			selectScope(different, captureSelect(different, 18, "select", q, shape), "domain"),
		).not.toBe(original);
	}
	expect(selectScope(db, ast, "occurring")).not.toBe(original);
	expect(() => selectScope(db, ast)).toThrow("CURSOR_INVALID");
	expect(() =>
		selectScope(captureSelectOptions({ ...input, strategy: "domain" }), ast, "occurring"),
	).toThrow("CURSOR_INVALID");
});

test("checked projection binds ordinary order and projection, never changes traversal", () => {
	const columns = { name: "west.name", ...project };
	const ast = captureSelect(checked, 18, "projectPage", page, columns);
	frozen(ast);
	expect(ast.request.size).toBe(1);
	expect(ast.dimensions.map((d) => d.name)).toEqual(["west"]);
	const scope = selectScope(checked, ast);
	expect(scope).toBe(
		selectScope(
			checked,
			captureSelect(checked, 18, "projectPage", { ...page, size: 10, after: "next" }, columns),
		),
	);
	expect(scope).not.toBe(
		selectScope(checked, captureSelect(checked, 18, "projectPage", page, project)),
	);
	expect(scope).not.toBe(selectScope(db, select({ project: columns }), "domain"));
	expect(() => selectScope(checked, ast, "domain")).toThrow("CURSOR_INVALID");
	for (const bad of [
		{ a: "rank" },
		{ a: "count" },
		{ a: "sum:root.price" },
		{ a: "west.private" },
		{ project },
		{ ...columns, where: [] },
	]) {
		expect(() => captureSelect(checked, 18, "projectPage", page, bad)).toThrow("REQUEST_INVALID");
	}
	for (const operation of ["select", "aggregate"] as const)
		expect(() => captureSelect(checked, 18, operation, q, { project })).toThrow("REQUEST_INVALID");
	expect(() => captureSelect(db, 18, "projectPage", page, columns)).toThrow("REQUEST_INVALID");
	expect(() =>
		captureSelect(checked, 18, "projectPage", { ...page, order: "west.name" }, columns),
	).toThrow("REQUEST_INVALID");
});

test("forged expressions and undisclosed hidden fields never enter the tree", () => {
	for (const bad of [
		"root.visibility",
		"root.doc",
		"root.tenant",
		"west.display",
		"unknown.name",
		"constructor.name",
		"title",
		"root..title",
		"root.title.fn",
		"root.*",
		"count(*)",
		"sql",
		"rank",
		"count",
		"sum:root.price",
		"root.title;--",
		null,
		() => 1,
		{},
	]) {
		for (const change of [
			{ project: { a: bad } },
			{ order: [{ ...order("x"), field: bad }] },
			{ where: [{ column: bad, equals: null }] },
			{ search: { field: bad, text: "x" } },
		]) {
			expect(() => select({ project, ...change })).toThrow("REQUEST_INVALID");
		}
	}
	const global = { project: { n: "count" }, group: [] };
	for (const value of [
		"avg:west.age",
		"min:root.price",
		"sum:root.date",
		"max:root.title",
		"sum:west.private",
		"rank",
		"root.price",
		"count:root.price",
	]) {
		expect(() => aggregate({ ...global, project: { a: value }, search })).toThrow(
			"REQUEST_INVALID",
		);
		expect(() => aggregate({ ...global, order: [order(value)], search })).toThrow(
			"REQUEST_INVALID",
		);
	}
	for (const change of [
		{ group: ["root.private"] },
		{ group: ["rank"] },
		{ group: ["count"] },
		{ group: ["west.age", "west.age"] },
		{ group: undefined },
		{ after: "x" },
		{ group: ["root.title"], project: { x: "west.name" } },
		{ search: { field: "root.title", text: "a" } },
	]) {
		expect(() => aggregate({ ...global, ...change })).toThrow("REQUEST_INVALID");
	}
	expect(() => aggregate({ project: { n: "count" } })).toThrow("REQUEST_INVALID");
	expect(() =>
		aggregate({
			...global,
			group: ["west.age", "north.age", "south.age", "east.age"],
			order: [order("min:other.age")],
		}),
	).toThrow("REQUEST_INVALID");
	expect(() =>
		select({
			project: { a: "west.name", b: "south.name" },
			order: [order("north.age")],
			search,
			where: [{ column: "other.age", equals: null }],
		}),
	).toThrow("REQUEST_INVALID");
});

test("exact own-data request envelopes, aliases, cycles and getters", () => {
	let reads = 0;
	const getter = Object.defineProperty({}, "a", {
		enumerable: true,
		get() {
			reads++;
			return "root.title";
		},
	});
	const proxy = new Proxy(project, {
		ownKeys() {
			reads++;
			return [];
		},
	});
	const cycle: Record<string, unknown> = {};
	cycle.a = cycle;
	for (const alias of [
		"",
		"A",
		"__proto__",
		"constructor",
		"prototype",
		"a.b",
		"a-b",
		"a\0",
		"a".repeat(64),
		"pg_temp",
		"information_schema",
		Symbol(),
	]) {
		expect(() => select({ project: { [alias]: "root.title" } })).toThrow("REQUEST_INVALID");
	}
	for (const bad of [
		getter,
		proxy,
		cycle,
		{},
		Object.create(project),
		Object.defineProperty({}, "a", { value: "root.title" }),
		Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`a${i}`, "root.title"])),
	]) {
		expect(() => select({ project: bad })).toThrow("REQUEST_INVALID");
	}
	const term = { column: "root.title", equals: "x" };
	for (const bad of [
		new Proxy({ project }, {}),
		{ project, sql: "text" },
		{ project, limit: undefined },
		{ project, [Symbol()]: 1 },
		Object.defineProperty({ project }, "order", { value: [] }),
		{ project, where: [{ ...term, sql: "x" }] },
		{ project, where: [cycle] },
		{ project, where: new Proxy([term], {}) },
		{ project, order: [new Proxy(order("root.title"), {})] },
		{ project, search: { ...search, config: "x" } },
		{ project, search: new Proxy(search, {}) },
		{ project, order: [{ ...order("root.title"), sql: "x" }] },
		{ project, order: new Array(1) },
		{ project, where: Object.assign([term], { extra: true }) },
		{
			project,
			where: [
				{
					column: "root.title",
					get equals() {
						reads++;
						return "x";
					},
				},
			],
		},
		{
			project,
			get limit() {
				reads++;
				return 1;
			},
		},
	]) {
		expect(() => select(bad)).toThrow("REQUEST_INVALID");
	}
	for (const query of [
		page,
		{ ...q, after: "token" },
		{ ...q, where: [{ column: "west.age", equals: "1" }] },
		{ ...q, context: { ...context, session: undefined } },
		new Proxy(q, {}),
	]) {
		expect(() => select({ project }, query)).toThrow("REQUEST_INVALID");
	}
	expect(reads).toBe(0);
});

test("operator, codec, null, search and bound checks", () => {
	const column = "root.title";
	for (const bad of [
		{ column, op: "eq", value: "x" },
		{ column, op: "isNull", value: null },
		{ column, op: "isNotNull", equals: null },
		{ column, op: "gt", value: null },
		{ column, op: "gt", at: "instant" },
		{ column, equals: "x", value: "y" },
		{ column: "root.active", op: "gt", value: true },
		{ column: "root.active", equals: "true" },
		{ column: "root.date", equals: "2025-02-29" },
		{ column: "root.price", op: "prefix", value: "1" },
		{ column: "west.age", equals: "01" },
		{ column: "west.age", op: "lt", value: 1 },
		...["", "\0", "\ud800", "x".repeat(513)].map((value) => ({ column, op: "substring", value })),
	]) {
		expect(() => select({ project, where: [bad] })).toThrow("REQUEST_INVALID");
	}
	expect(() =>
		select({ project, where: [{ column: "root.price", equals: "Infinity" }] }, q, 13),
	).toThrow("REQUEST_INVALID");
	for (const change of [
		{
			where: [
				{ column, equals: null },
				{ column, op: "isNull" },
			],
		},
		{ where: Array(17).fill({ column, equals: "x" }) },
		{ group: [] },
		{ after: null },
		{ after: 1 },
		{ order: [order(column), order(column)] },
		{ order: Array(9).fill(order(column)) },
		{ order: [{ ...order(column), direction: "ASC" }] },
		{ order: [{ ...order(column), nulls: "" }] },
		{ search: { field: column, text: "a" } },
		...[0, 101, 1.5, "1", Number.NaN].map((limit) => ({ limit })),
		...["", "\0", "\ud800", "x".repeat(257)].map((text) => ({ search: { ...search, text } })),
	]) {
		expect(() => select({ project, ...change })).toThrow("REQUEST_INVALID");
	}
});
