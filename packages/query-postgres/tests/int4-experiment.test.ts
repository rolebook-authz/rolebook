import { expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	trustedResource,
	type PolicyCondition,
	type TrustedResource,
} from "@rolebook/core";
import { compareAuthorizedList } from "@rolebook/query-testkit";
import type { Pool, PoolClient } from "pg";
import rows from "../../../tests/rolebook-baseline/int4.json";
import type { Catalog } from "../src/catalog.js";
import { page as checkedPage } from "../src/checked.js";
import { resolvePlan, enumerate } from "../src/domain.js";
import type { Relation } from "../src/identity.js";
import { registerQuerySource } from "../src/index.js";
import {
	captureInt4Fact,
	decodeInt4Number,
	isSignedInt4Literal,
	matchExactInt4Check,
	proveInt4Domain,
	snapshotPolicy,
	type Int4NumberFact,
} from "../src/int4-proof.js";
import { registerInt4Checked, registerInt4Database } from "../src/lease.js";
import { captureRequest, type Frontier, type PageQuery } from "../src/request.js";
import { mapRow } from "../src/row.js";
import { lookup, root } from "../src/scan.js";
import type { DatabaseOptions, ListErrorCode, QuerySource } from "../src/types.js";
import { col, options } from "./fixtures.js";
import {
	columns,
	extremes,
	inList,
	int4Authority,
	int4Harness,
	int4Source,
	int4Table,
	levelFact,
	orderedOps,
	traverse,
	type Int4Harness,
} from "./int4-harness.js";
import { context, instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

const level = (operator: (typeof orderedOps)[number][1], value: number) =>
	({ fact: "resource.level", operator, value }) as const;
const allow = (where: PolicyCondition) => int4Authority([{ effect: "allow", where }]);
const atLeast = (value: number) => allow(level("greaterThanOrEqual", value));
const paths = ["checked", "database"] as const;
const isRoot = (sql: string) => sql.includes("FROM ONLY");

function setup(
	schema: string,
	pool: Pool,
	values: readonly number[],
	authority: ReturnType<typeof int4Authority>,
	more: { source?: QuerySource; equalityFacts?: string[] } = {},
) {
	const { source = int4Source(schema), ...rest } = more;
	return int4Harness({ pool, source, fact: levelFact(values), ...authority, ...rest });
}

// One document per value, in value order, plus an unrelated project and tenant.
async function seed(admin: PoolClient, values: readonly number[]) {
	await admin.query(int4Table(values));
	await admin.query(
		`insert into documents select 'a',i,7,i,0,v from unnest($1::int4[]) with ordinality as t(v,i)`,
		[values],
	);
	await admin.query(
		`insert into documents select 'a',i+1000,8,i,0,v from unnest($1::int4[]) with ordinality as t(v,i)`,
		[values],
	);
	await admin.query("insert into documents select 'b',doc,project,ref_id,0,level from documents");
}

async function expectKeys(harness: Int4Harness, expected: string[]) {
	for (const path of paths) {
		const executor = harness[path];
		expect(await executor.count({ context })).toBe(BigInt(expected.length));
		expect((await executor.page({ context, size: 100 })).keys).toEqual(expected);
		expect(await traverse(executor, 2)).toEqual(expected);
	}
}

test("int4 fact descriptor is exact, owned and collision-free", () => {
	const source = {
		...int4Source("library"),
		relationships: [
			{
				schema: "library",
				table: "edges",
				tenant: col("tenant"),
				fact: "linked",
				left: col("k", "int4"),
				leftValue: { from: "column", column: col("edge_id", "int4") },
				coverage: "authoritative-table",
			},
		],
	} satisfies QuerySource;
	const values = [-1, 0, 2];
	const good = levelFact(values);
	const captured = captureInt4Fact(good, source);
	values.push(9);
	expect(captured).toEqual({ ...good, values: [-1, 0, 2], valueSet: new Set([-1, 0, 2]) });
	expect([captured, captured.value, captured.values].every(Object.isFrozen)).toBe(true);
	const full = Array.from({ length: 512 }, (_, i) => i);
	expect(captureInt4Fact(levelFact(full), source).values).toHaveLength(512);
	let calls = 0;
	const trap = () => {
		calls++;
		throw Error("trap");
	};
	const { as: _, ...untyped } = good;
	for (const bad of [
		null,
		[],
		untyped,
		new Proxy(good, { get: trap, ownKeys: trap }),
		{
			...good,
			get values() {
				return trap();
			},
		},
		{ ...good, value: new Proxy(good.value, { get: trap }) },
		{ ...good, values: new Proxy([1], { get: trap }) },
		{ ...good, present: "has_level" },
		{ ...good, [Symbol()]: 1 },
		Object.defineProperty({ ...good }, "values", { value: [1], enumerable: false }),
		Object.create(good),
		{ ...good, as: "id" },
		{ ...good, value: { name: "level", codec: "int8" } },
		{ ...good, value: { name: "level", codec: "int4", extra: 1 } },
		...["", "\0", "\ud800", "é".repeat(32), 7].map((name) => ({
			...good,
			value: { name, codec: "int4" },
		})),
		...["id", "type", "a.b", "constructor", "_a", "refId", "linked"].map((fact) => ({
			...good,
			fact,
		})),
		...["tenant", "doc", "project", "ref_id", "sort_tie", "edge_id"].map((name) => ({
			...good,
			value: { name, codec: "int4" },
		})),
		...[
			[],
			[...full, 512],
			[1, 1],
			[2, 1],
			[-0],
			[0.5],
			[Number.NaN],
			[2147483648],
			[-2147483649],
			["1"],
			[1n],
			new Array(1),
			Object.assign([1], { extra: 1 }),
			new Int32Array([1]),
			new (class extends Array {})(1),
		].map((v) => ({ ...good, values: v })),
	])
		expect(() => captureInt4Fact(bad, source)).toThrow("SOURCE_INVALID");
	expect(calls).toBe(0);
	const { relationships: __, ...plain } = source;
	const facts = (n: number) =>
		Array.from({ length: n }, (_, i) => ({ fact: `f${i}`, value: col(`c${i}`) }));
	expect(captureInt4Fact(good, { ...plain, facts: facts(63) }).fact).toBe("level");
	for (const crowded of [
		{ ...plain, facts: facts(64) },
		{ ...source, facts: facts(63) },
		{ ...plain, facts: [{ fact: "x", value: col("x"), present: "level" }] },
		{ ...plain, ancestors: { jsonb: "level" } },
	])
		expect(() => captureInt4Fact(good, crowded)).toThrow("SOURCE_INVALID");
});

test("signed literals, exact check grammar and canonical numbers", () => {
	for (const v of extremes) expect(isSignedInt4Literal(v)).toBe(true);
	for (const v of [-0, 1.5, Infinity, Number.NaN, 2147483648, -2147483649, "1", 1n, null])
		expect(isSignedInt4Literal(v)).toBe(false);
	expect(
		matchExactInt4Check(
			"(x = ANY (ARRAY['-2147483648'::integer, '-1'::integer, 0, 2147483647]))",
			"x",
		),
	).toEqual(new Set([-2147483648, -1, 0, 2147483647]));
	expect(matchExactInt4Check("(x = 5)", "x")).toEqual(new Set([5]));
	expect(matchExactInt4Check("(x = '-5'::integer)", "x")).toEqual(new Set([-5]));
	expect(matchExactInt4Check('("a, b" = ANY (ARRAY[3, 1]))', '"a, b"')).toEqual(new Set([1, 3]));
	expect(matchExactInt4Check('("a, b" = ANY (ARRAY[3, 1, 1]))', '"a, b"')).toBeUndefined();
	for (const bad of [
		"(y = 5)",
		"(x = 5) ",
		"(x = 5)\n",
		"(x = 05)",
		"(x = -5)",
		"(x = '5'::integer)",
		"(x = '-0'::integer)",
		"(x = '-5'::bigint)",
		"(x = 2147483648)",
		"(x = '-2147483649'::integer)",
		"(x = NULL::integer)",
		"(x = ANY (ARRAY[5]))",
		"(x = ANY (ARRAY[1,2]))",
		"(x = ANY (ARRAY[1, 1]))",
		"(x = ANY (ARRAY[1, 2, 2]))",
		"(x = ANY (ARRAY[1, NULL::integer]))",
		"(x = ANY (ARRAY[(1)::bigint, '3000000000'::bigint]))",
		"(x = ANY ('{1,2}'::integer[]))",
		"((x >= 0) AND (x <= 2))",
		"((x = 1) OR (x = 2))",
		"((x)::bigint = 1)",
	])
		expect(matchExactInt4Check(bad, "x")).toBeUndefined();
	expect(extremes.map((v) => decodeInt4Number(String(v), 18))).toEqual([...extremes]);
	expect(() => decodeInt4Number(null, 18)).toThrow("RESOURCE_INVALID");
	for (const raw of [1, "01", "-0", "1.0", "2147483648", undefined])
		expect(() => decodeInt4Number(raw, 18)).toThrow("TRANSACTION_FAILED");
	// Direct-type guard rejects a domain OID even when the CHECK expression matches verbatim.
	const catalog = {
		major: 18,
		constraint: [
			{
				id: 1,
				relation: 10,
				kind: "n",
				keys: [6],
				validated: true,
				deferrable: false,
				enforced: true,
				expr: null,
			},
			{
				id: 2,
				relation: 10,
				kind: "c",
				keys: [6],
				validated: true,
				deferrable: false,
				enforced: true,
				expr: "(level = ANY (ARRAY[0, 1, 2]))",
			},
		],
	} as unknown as Catalog;
	const relation = {
		root: { kind: "r", partition: false },
		children: [],
		columns: [
			{
				mapping: { name: "level", codec: "int4", required: true, point: "fact" },
				attr: {
					relation: 10,
					num: 6,
					quoted: "level",
					type: 99999,
					generated: "",
					notNull: true,
				},
				base: { id: 23, name: "int4" },
				mod: -1,
			},
		],
	} as unknown as Relation;
	const captured = captureInt4Fact(levelFact([0, 1, 2]), int4Source("s"));
	expect(() => proveInt4Domain(catalog, relation, captured, [], [], undefined)).toThrow(
		"SOURCE_INVALID",
	);
	// snapshotPolicy preserves compiled identity (including deep valid policies) and -0,
	// isolates mutations, and rejects exotic/unbounded values.
	const compiled = definePolicy(atLeast(1).policy as Parameters<typeof definePolicy>[0]);
	expect(snapshotPolicy(compiled)).toBe(compiled);
	let nested: PolicyCondition = level("greaterThan", 0);
	for (let i = 0; i < 14; i++) nested = { all: [nested] };
	const deepValid = definePolicy(allow(nested).policy as Parameters<typeof definePolicy>[0]);
	expect(snapshotPolicy(deepValid)).toBe(deepValid);
	const mutable = structuredClone(atLeast(-0).policy);
	const owned = snapshotPolicy(mutable) as typeof mutable;
	expect(Object.isFrozen(owned)).toBe(true);
	const ownedValue = () => {
		const w = owned.roles.reader?.rules[0]?.where;
		return w && "value" in w ? w.value : 0;
	};
	expect(Object.is(ownedValue(), -0)).toBe(true);
	const mutableRule = mutable.roles.reader?.rules[0];
	if (!mutableRule) throw Error("missing rule");
	(mutableRule as { where: PolicyCondition }).where = level("greaterThan", 1);
	expect(Object.is(ownedValue(), -0)).toBe(true);
	const getterObj = {};
	Object.defineProperty(getterObj, "a", { enumerable: true, get: () => 1 });
	const nonEnumObj = {};
	Object.defineProperty(nonEnumObj, "a", { enumerable: false, value: 1 });
	const symObj = { [Symbol("s")]: 1 };
	const extraArr = Object.assign([1], { extra: 2 });
	const getterArr: unknown[] = [];
	Object.defineProperty(getterArr, "0", { enumerable: true, get: () => 1 });
	getterArr.length = 1;
	const cycle: Record<string, unknown> = {};
	cycle.self = cycle;
	let deep: unknown = 1;
	for (let i = 0; i < 55; i++) deep = { next: deep };
	let dag: Record<string, unknown> = { leaf: 1 };
	for (let i = 0; i < 20; i++) dag = { a: dag, b: dag };
	const shared1000 = new Array(1000).fill(0);
	const arrayFanoutDag = Array.from({ length: 34 }, () => shared1000);
	const frozenWrap = Object.freeze({ child: { a: 1 } });
	expect(snapshotPolicy(frozenWrap)).not.toBe(frozenWrap);
	const frozenArrWrap = Object.freeze([{ a: 1 }]);
	expect(snapshotPolicy(frozenArrWrap)).not.toBe(frozenArrWrap);
	for (const exotic of [
		new Proxy({}, {}),
		new Proxy(() => {}, {}),
		() => {},
		undefined,
		Symbol("v"),
		1n,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		"a".repeat(513),
		new Date(),
		getterObj,
		nonEnumObj,
		symObj,
		new Array(1),
		extraArr,
		getterArr,
		new Array(4097).fill(0),
		Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`k${i}`, i])),
		cycle,
		deep,
		dag,
		arrayFanoutDag,
	])
		expect(() => snapshotPolicy(exotic)).toThrow("AUTHORITY_INVALID");
});

postgres(
	"fixture A: 0, 1 and 2 around threshold 1 for every ordered operator",
	async ({ schema, pool, admin }) => {
		await seed(admin, [0, 1, 2]);
		for (const [key, operator] of orderedOps)
			await expectKeys(
				await setup(schema, pool, [0, 1, 2], allow(level(operator, 1))),
				{ lt: ["1"], le: ["1", "2"], gt: ["3"], ge: ["2", "3"] }[key],
			);
	},
);

postgres(
	"fixture B: all 32 baseline rows agree with Core, native int4 order and both executors",
	async ({ schema, pool, admin }) => {
		await seed(admin, extremes);
		let checks = 0;
		for (const row of rows)
			for (const [key, operator, holds] of orderedOps) {
				const harness = await setup(schema, pool, extremes, allow(level(operator, row.threshold)));
				const doc = String(extremes.indexOf(row.value as (typeof extremes)[number]) + 1);
				for (const path of paths)
					expect((await harness[path].point(doc))?.code).toBe(row[key] ? "ALLOWED" : "NOT_GRANTED");
				const expected = extremes.flatMap((v, i) =>
					holds(v, row.threshold) ? [String(i + 1)] : [],
				);
				const op = { lt: "<", le: "<=", gt: ">", ge: ">=" }[key];
				const native = await admin.query(
					`select doc::text from documents where tenant='a' and project=7 and level ${op} $1::int4 order by documents.doc`,
					[row.threshold],
				);
				expect(native.rows.map((r) => r.doc)).toEqual(expected);
				await expectKeys(harness, expected);
				checks++;
			}
		expect(checks).toBe(32);
		// Numeric order. As text, "2" sorts after "10".
		const below = await setup(schema, pool, extremes, allow(level("lessThan", 10)));
		expect((await below.database.point("5"))?.allowed).toBe(true);
		expect((await below.database.point("6"))?.allowed).toBe(false);
		expect(await below.database.point("404")).toBeNull();
		for (const where of [level("lessThan", -2147483648), level("greaterThan", 2147483647)])
			await expectKeys(await setup(schema, pool, extremes, allow(where)), []);
	},
);

postgres(
	"deny wins over an overlapping allow, and nested conditions keep three-valued logic",
	async ({ schema, pool, admin }) => {
		await seed(admin, extremes);
		const denied = await setup(
			schema,
			pool,
			extremes,
			int4Authority([
				{ effect: "allow", where: level("greaterThanOrEqual", 0) },
				{ effect: "deny", where: level("greaterThanOrEqual", 10) },
			]),
		);
		await expectKeys(denied, ["3", "4", "5"]);
		for (const path of paths) expect((await denied[path].point("6"))?.code).toBe("EXPLICIT_DENY");
		await expectKeys(
			await setup(
				schema,
				pool,
				extremes,
				allow({
					any: [
						{ not: { any: [level("lessThan", 10), level("greaterThan", 10)] } },
						{ all: [level("greaterThan", -2), { none: [level("greaterThanOrEqual", 0)] }] },
					],
				}),
			),
			["2", "6"],
		);
	},
);

postgres(
	"tied sort_tie continuation neither repeats nor drops a key at sizes 1 and 2",
	async ({ schema, pool, admin }) => {
		await admin.query(int4Table(extremes));
		await admin.query(
			`insert into documents select 'a',i,7,i,i%3,($1::int4[])[1+i%7] from generate_series(1,30) i`,
			[extremes],
		);
		const harness = await setup(schema, pool, extremes, atLeast(1));
		for (const [order, direction] of [
			["tied", "asc"],
			["tied_desc", "desc"],
		] as const) {
			const { rows: native } = await admin.query(
				`select doc::text from documents where level>=1 order by sort_tie ${direction},documents.doc`,
			);
			const expected = native.map((r) => r.doc);
			expect(expected.length).toBeGreaterThan(10);
			for (const path of paths)
				for (const size of [1, 2])
					expect(await traverse(harness[path], size, order)).toEqual(expected);
		}
	},
);

postgres(
	"independent oracle finds no difference, and other int4 inputs stay strings",
	async ({ schema, pool, admin }) => {
		await seed(admin, extremes);
		const where: PolicyCondition = {
			any: [
				{
					all: [
						level("greaterThan", 0),
						{ fact: "resource.refId", operator: "oneOf", value: ["4", "6"] },
					],
				},
				// A number never equals the canonical string of another int4 column.
				{ fact: "resource.refId", operator: "equals", value: 5 },
				level("lessThanOrEqual", -1),
			],
		};
		const authority = allow(where);
		const harness = await setup(schema, pool, extremes, authority, { equalityFacts: ["refId"] });
		await expectKeys(harness, ["1", "2", "4", "6"]);
		const { rows: stored } = await admin.query(
			"select doc,project,ref_id,level from documents where tenant='a' order by doc",
		);
		const points = new Map(
			stored.map((r) => [
				String(r.doc),
				trustedResource(
					{ type: "document", id: String(r.doc) },
					[{ type: "project", id: String(r.project) }],
					{ refId: String(r.ref_id), level: r.level },
				),
			]),
		);
		const input = (size: number, after?: string | null) => ({
			context,
			size,
			after: after == null ? null : (JSON.parse(after) as Frontier),
		});
		const wire = <P extends { cursor: Frontier | null }>(page: P) =>
			({ ...page, cursor: page.cursor && JSON.stringify(page.cursor) }) as never;
		for (const path of paths) {
			const executor = harness[path];
			const report = await compareAuthorizedList({
				size: 3,
				maxPages: 20,
				oracle: {
					authority: async () => ({ ...authority, permission: "document:read" }),
					keys: async () => [...points.keys()],
					load: async (key) => points.get(key) as TrustedResource,
				},
				candidate: {
					page: async (size, after) => wire(await executor.page(input(size, after))),
					count: () => executor.count({ context }),
					pageWithTotal: async (size, after) => {
						const { page, total } = await executor.pageWithTotal(input(size, after));
						return { page: wire(page), total };
					},
				},
			});
			expect(report.findings).toEqual([]);
		}
		const bound = createAuthorizer(authority.policy).bind(authority.binding);
		await harness.checkedRun(context, async (s) => {
			const { columns: selected } = root(s, []);
			const part = { column: col("sort_tie", "int4"), direction: "asc", nulls: "last" } as const;
			const row = (value: unknown) =>
				[...selected, part.column].map(
					({ name }) =>
						({ tenant: "a", doc: "10", project: "7", ref_id: "2", sort_tie: "2", level: value })[
							name
						] as unknown,
				);
			const map = (value: unknown) => mapRow(s, [...selected, part.column], [part], row(value));
			const { resource, frontier } = map("-1");
			expect(resource).toEqual(
				trustedResource({ type: "document", id: "10" }, [{ type: "project", id: "7" }], {
					refId: "2",
					level: -1,
				}),
			);
			expect(frontier).toEqual({ key: "10", values: ["2"] });
			expect(bound.check({ permission: "document:read", resource }).allowed).toBe(true);
			for (const value of [null, "3", "-2"]) expect(() => map(value)).toThrow("RESOURCE_INVALID");
			for (const value of ["01", "1.0", 1, "x", "2147483648"])
				expect(() => map(value)).toThrow("TRANSACTION_FAILED");
		});
	},
);

postgres("the class cap admits exactly 256 and refuses 257", async ({ schema, pool, admin }) => {
	const range = (n: number) => Array.from({ length: n }, (_, i) => i - 100);
	const outside = int4Authority(
		[{ effect: "allow", where: level("greaterThanOrEqual", 0) }],
		// Not an int4 key, so the scope axis has only its remainder bucket.
		"elsewhere",
	);
	for (const [size, authority, classes] of [
		[256, outside, 256],
		[257, outside, undefined],
		[128, atLeast(0), 256],
		[129, atLeast(0), undefined],
	] as const) {
		await seed(admin, range(size));
		if (classes === undefined) {
			const driver = instrument(pool);
			const refused = await setup(schema, driver.pool, range(size), authority);
			driver.log.length = 0;
			for (const query of [
				() => refused.database.page({ context, size: 1 }),
				() => refused.database.count({ context }),
			])
				await expect(query()).rejects.toThrow("PLAN_UNSUPPORTED");
			for (const strategy of ["auto", "occurring"] satisfies DatabaseOptions["strategy"][])
				await refused.databaseRun(context, async (s) => {
					expect(() => resolvePlan(s, strategy)).toThrow("PLAN_UNSUPPORTED");
				});
			expect(driver.log.filter(isRoot)).toEqual([]);
		} else {
			const harness = await setup(schema, pool, range(size), authority);
			const partition = await harness.databaseRun(context, async (s) => {
				const plan = resolvePlan(s, "domain");
				if (plan.strategy !== "domain") throw Error("strategy");
				return enumerate(s, plan);
			});
			expect(partition.classes).toHaveLength(classes);
			// The plan itself refuses a number without the complete admission proof.
			await harness.databaseRun(context, async (s) => {
				for (const missing of [{ int4Domain: undefined }, { nonNull: [] }])
					expect(() =>
						resolvePlan({ ...s, admission: { ...s.admission, ...missing } }, "domain"),
					).toThrow("PLAN_UNSUPPORTED");
			});
			const granted = authority === outside ? 0n : 28n;
			for (const path of paths) expect(await harness[path].count({ context })).toBe(granted);
		}
		await admin.query("drop table documents");
	}
});

postgres(
	"DDL after registration never reuses, upgrades or substitutes the pinned proof",
	async ({ schema, pool, admin, major }) => {
		const values = [0, 1, 2];
		const check = `check(${inList(values)})`;
		const drop = "alter table documents drop constraint level_domain";
		const add = `alter table documents add constraint level_domain ${check}`;
		const cases: [ddl: string, fresh: "admitted" | "SOURCE_INVALID"][] = [
			[drop, "SOURCE_INVALID"],
			[`${drop};${add}`, "admitted"],
			[`${drop};${add} not valid`, "SOURCE_INVALID"],
			[
				`${drop};delete from documents where level=2;alter table documents add check(${inList([0, 1])})`,
				"SOURCE_INVALID",
			],
			[`${drop};alter table documents add check(${inList([0, 1, 2, 3])})`, "SOURCE_INVALID"],
			["alter table documents alter level drop not null", "SOURCE_INVALID"],
			["alter table documents alter level type bigint", "SOURCE_INVALID"],
			["alter table documents rename level to other", "SOURCE_INVALID"],
			// An equal alternative cannot stand in for the constraint pinned earlier.
			[`alter table documents add constraint spare ${check};${drop}`, "admitted"],
		];
		if (major === 18)
			cases.push(
				[`${drop};${add} not enforced`, "SOURCE_INVALID"],
				[
					"alter table documents alter level drop not null, add constraint later not null level not valid",
					"SOURCE_INVALID",
				],
				[
					"alter table documents alter level drop not null;alter table documents alter level set not null",
					"admitted",
				],
			);
		for (const [ddl, fresh] of cases) {
			await seed(admin, values);
			const harness = await setup(schema, pool, values, atLeast(1));
			await expectKeys(harness, ["2", "3"]);
			// Unrelated evidence is neither required nor credited.
			await admin.query(`alter table documents add constraint extra ${check} not valid`);
			await expectKeys(harness, ["2", "3"]);
			await admin.query("alter table documents drop constraint extra");
			await admin.query(ddl);
			for (const path of paths) {
				await expect(harness[path].count({ context })).rejects.toThrow("SOURCE_CHANGED");
				await expect(harness[path].point("1")).rejects.toThrow("SOURCE_CHANGED");
			}
			const next = setup(schema, pool, values, atLeast(1));
			if (fresh === "admitted") await expectKeys(await next, ["2", "3"]);
			else await expect(next).rejects.toThrow(fresh);
			await admin.query("drop table documents");
		}
	},
);

postgres(
	"an older equal constraint validated later does not displace the pinned one",
	async ({ schema, pool, admin }) => {
		const values = [0, 1, 2];
		await admin.query(`create table documents(${columns},level int4 not null);
 alter table documents add constraint older check(${inList(values)}) not valid;
 alter table documents add constraint chosen check(${inList(values)});
 insert into documents values('a',1,7,1,0,1)`);
		const harness = await setup(schema, pool, values, atLeast(1));
		await admin.query("alter table documents validate constraint older");
		await expectKeys(harness, ["1"]);
		await admin.query("alter table documents drop constraint chosen");
		await expect(harness.database.count({ context })).rejects.toThrow("SOURCE_CHANGED");
	},
);

postgres(
	"registration refuses every storage shape without the exact enforced domain",
	async ({ schema, pool, admin, major }) => {
		const values = [0, 1, 2];
		const exact = `check(${inList(values)})`;
		await admin.query(`create domain bare as int4; create domain big as int8; create domain checked as int4 check(value in (0,1,2));
 create domain required as int4 not null check(value in (0,1,2))`);
		const definitions = [
			"level int4 not null",
			`level int4 ${exact}`,
			"level int4 not null check(level between 0 and 2)",
			"level int4 not null check(level=0 or level=1 or level=2)",
			"level int4 not null check(level in (0,1,2,null))",
			"level int4 not null check(level=any('{0,1,2}'::int4[]))",
			"level int4 not null check(level in (0,1,2::bigint))",
			"level int4 not null check(level::bigint in (0,1,2))",
			"level int4 not null check(level in (0,1))",
			"level int4 not null check(level in (0,1,2,3))",
			"level int4 not null check(level in (0,1,3))",
			"level int4 not null check(level in (0,1,2,2))",
			`level int4 not null, other int4, check(${inList(values)} or other=1)`,
			`level int2 not null ${exact}`,
			`level int8 not null ${exact}`,
			`level float8 not null ${exact}`,
			`level numeric not null ${exact}`,
			"level text not null check(level in ('0','1','2'))",
			`level bare not null ${exact}`,
			`level big not null ${exact}`,
			"level checked not null",
			"level required not null",
			`level int4 generated always as (doc%3) stored not null ${exact}`,
		];
		const create = definitions.map((level) => `create table documents(${columns},${level})`);
		create.push(
			`create table documents(${columns},level int4 not null);alter table documents add ${exact} not valid`,
			`create table documents(${columns},level int4 not null ${exact}) partition by list(tenant)`,
			`create table base(tenant text,level int4 not null ${exact});create table documents(${columns}) inherits(base)`,
		);
		if (major === 18)
			create.push(
				`create table documents(${columns},level int4 not null ${exact} not enforced)`,
				`create table documents(${columns},level int4 generated always as (doc%3) virtual not null ${exact})`,
			);
		for (const ddl of create) {
			await admin.query(ddl);
			const { policy, binding } = atLeast(1);
			const common = {
				...options(int4Source(schema)),
				pool,
				resolve: async () => ({ policy, binding }),
			};
			for (const attempt of [
				() => registerInt4Checked(common, levelFact(values)),
				() =>
					registerInt4Database(
						{ ...common, mode: "database", strategy: "domain" },
						levelFact(values),
					),
			])
				await expect(attempt()).rejects.toThrow("SOURCE_INVALID");
			await admin.query("drop table documents");
		}
		// The positive control differs only in its exact, enforced constraint.
		await seed(admin, values);
		await expectKeys(await setup(schema, pool, values, atLeast(1)), ["2", "3"]);
	},
);

postgres("the public entry cannot express a numeric fact", async ({ schema, pool, admin }) => {
	const values = [0, 1, 2];
	await seed(admin, values);
	const driver = instrument(pool);
	const { policy, binding } = atLeast(1);
	const source = int4Source(schema);
	const common = {
		...options(source),
		pool: driver.pool,
		resolve: async () => ({ policy, binding }),
	};
	const fact = levelFact(values);
	const { values: _, ...column } = fact;
	const invalid = [
		...[fact, column, { ...column, as: undefined }, { fact: "level", value: fact.value }].map(
			(f) => ({ ...common, source: { ...source, facts: [f] } }),
		),
		{ ...common, int4Fact: fact },
		{ ...common, source: { ...source, int4Fact: fact } },
	];
	for (const input of invalid)
		for (const mode of [{ mode: "checked" }, { mode: "database", strategy: "domain" }])
			await expect(registerQuerySource({ ...input, ...mode } as never)).rejects.toThrow(
				"SOURCE_INVALID",
			);
	const bad = { ...fact, values: [2, 1] } as Int4NumberFact;
	await expect(registerInt4Checked(common, bad)).rejects.toThrow("SOURCE_INVALID");
	await expect(
		registerInt4Database({ ...common, mode: "database", strategy: "domain" }, bad),
	).rejects.toThrow("SOURCE_INVALID");
	expect(driver.connects).toBe(0);
	// The same policy over the ordinary string mapping stays unsupported.
	const asId = { ...source, facts: [{ fact: "level", value: fact.value, as: "id" as const }] };
	const executor = await registerQuerySource({
		...common,
		source: asId,
		mode: "database",
		strategy: "auto",
	});
	await expect(executor.count({ context })).rejects.toThrow("PLAN_UNSUPPORTED");
});

postgres(
	"unsupported operands and strategies refuse before any root read",
	async ({ schema, pool, admin }) => {
		await seed(admin, extremes);
		const fact = "resource.level";
		const other = "resource.refId";
		const conditions: PolicyCondition[] = [
			{ fact, operator: "exists" },
			{ fact, operator: "exists", value: false },
			{ fact, operator: "equals", value: 1 },
			{ fact, operator: "notEquals", value: 1 },
			{ fact, operator: "oneOf", value: [1, 2] },
			{ fact, operator: "noneOf", value: [1, 2] },
			{ fact, operator: "contains", value: 1 },
			{ fact, operator: "lessThan", value: "1" },
			{ fact, operator: "lessThan", value: 1.5 },
			{ fact, operator: "lessThan", value: -0 },
			{ fact, operator: "greaterThanOrEqual", value: -0 },
			{ fact, operator: "greaterThan", value: 2147483648 },
			{ fact, operator: "greaterThanOrEqual", value: -2147483649 },
			{ fact, operator: "greaterThan", value: { fact: "context.limit" } },
			{ fact, operator: "lessThan", value: { fact } },
			{ fact, operator: "lessThan", value: { fact: other } },
			{ fact: "resource.level.nested", operator: "lessThan", value: 1 },
			{ fact: "resource.level.nested", operator: "exists" },
			{ fact: "context.limit", operator: "lessThan", value: { fact } },
			{ fact: "context.limit", operator: "equals", value: { fact } },
			{ fact: other, operator: "equals", value: { fact: "resource.level.nested" } },
		];
		const driver = instrument(pool);
		const base = { effect: "allow", where: level("greaterThan", 0) } as const;
		async function refused(authority: ReturnType<typeof int4Authority>, checked = true) {
			const harness = await setup(schema, driver.pool, extremes, authority);
			driver.log.length = 0;
			for (const path of checked ? paths : (["database"] as const)) {
				const executor = harness[path];
				for (const read of [
					() => executor.page({ context, size: 1 }),
					() => executor.count({ context }),
					() => executor.pageWithTotal({ context, size: 1 }),
				])
					await expect(read()).rejects.toThrow("PLAN_UNSUPPORTED");
				if (checked) await expect(executor.point("1")).rejects.toThrow("PLAN_UNSUPPORTED");
			}
			expect(driver.log.length).toBeGreaterThan(0);
			expect(driver.log.filter(isRoot)).toEqual([]);
		}
		for (const where of conditions) await refused(int4Authority([base, { effect: "deny", where }]));
		const bad: PolicyCondition = { fact, operator: "equals", value: 1 };
		const ok = level("greaterThan", 0);
		for (const where of [{ all: [ok, bad] }, { any: [ok, bad] }, { none: [ok, bad] }, { not: bad }])
			await refused(allow(where));
		// Even a role nobody holds is checked.
		const { policy, binding } = allow(ok);
		await refused({
			policy: {
				...policy,
				roles: {
					...policy.roles,
					unheld: {
						scope: "project",
						rules: [{ permission: "document:read", effect: "allow", where: bad }],
					},
				},
			},
			binding,
		});
		// Ordering any other fact stays unsupported by the finite plan.
		await refused(allow({ fact: other, operator: "lessThan", value: 5 }), false);
		driver.log.length = 0;
		const connects = driver.connects;
		for (const strategy of ["auto", "occurring"] satisfies DatabaseOptions["strategy"][]) {
			await expect(
				int4Harness({
					pool: driver.pool,
					source: int4Source(schema),
					fact: levelFact(extremes),
					...allow(ok),
					strategy,
				}),
			).rejects.toThrow("PLAN_UNSUPPORTED" satisfies ListErrorCode);
			await expect(
				registerInt4Database(
					{
						...options(int4Source(schema)),
						pool: driver.pool,
						resolve: async () => allow(ok),
						mode: "database",
						strategy,
					},
					levelFact(extremes),
				),
			).rejects.toThrow("PLAN_UNSUPPORTED" satisfies ListErrorCode);
		}
		expect(driver.connects).toBe(connects);
		// Direct src/ registration refuses forbidden operands (including raw -0)
		// on point lookups without relying on int4Harness.
		for (const where of [
			{ fact, operator: "equals", value: 10 },
			{ fact, operator: "greaterThanOrEqual", value: -0 },
		] as const) {
			const common = {
				...options(int4Source(schema)),
				pool: driver.pool,
				resolve: async () => allow(where),
			};
			const directChecked = await registerInt4Checked(common, levelFact(extremes));
			const directDb = await registerInt4Database(
				{ ...common, mode: "database", strategy: "domain" },
				levelFact(extremes),
			);
			driver.log.length = 0;
			for (const run of [directChecked, directDb])
				await expect(run(context, (snapshot) => lookup(snapshot, "2"))).rejects.toThrow(
					"PLAN_UNSUPPORTED" satisfies ListErrorCode,
				);
			expect(driver.log.filter(isRoot)).toEqual([]);
		}
		// TOCTOU #1: mutating an unsupported policy to a throwing getter between
		// snapshotPolicy and checkInt4PolicyOperands must still refuse with PLAN_UNSUPPORTED,
		// 0 root reads, and 0 getter calls.
		let getterCalls = 0;
		for (const badWhere of [
			{ fact, operator: "equals", value: 10 },
			{ fact, operator: "greaterThanOrEqual", value: -0 },
		] as const) {
			const common = {
				...options(int4Source(schema)),
				pool: driver.pool,
				resolve: async () => {
					const auth = structuredClone(allow(badWhere));
					queueMicrotask(() =>
						queueMicrotask(() => {
							const rule = auth.policy.roles.reader?.rules[0];
							if (!rule) throw Error("missing rule");
							Object.defineProperty(rule, "where", {
								enumerable: true,
								configurable: true,
								get() {
									getterCalls++;
									throw Error("getter invoked");
								},
							});
						}),
					);
					return auth;
				},
			};
			const directChecked = await registerInt4Checked(common, levelFact(extremes));
			const directDb = await registerInt4Database(
				{ ...common, mode: "database", strategy: "domain" },
				levelFact(extremes),
			);
			const pageInput: PageQuery = { context, size: 1 };
			const { request } = captureRequest(
				directChecked.source,
				directChecked.major,
				pageInput,
				true,
			);
			driver.log.length = 0;
			await expect(
				directChecked(context, (snapshot) =>
					checkedPage(snapshot, request, directChecked.scanBudget),
				),
			).rejects.toThrow("PLAN_UNSUPPORTED" satisfies ListErrorCode);
			await expect(directChecked(context, (snapshot) => lookup(snapshot, "2"))).rejects.toThrow(
				"PLAN_UNSUPPORTED" satisfies ListErrorCode,
			);
			await expect(directDb(context, (snapshot) => lookup(snapshot, "2"))).rejects.toThrow(
				"PLAN_UNSUPPORTED" satisfies ListErrorCode,
			);
			expect(driver.log.filter(isRoot)).toEqual([]);
		}
		// TOCTOU #2: mutating a valid policy to a throwing getter between snapshotPolicy
		// and preflight leaves the owned snapshot intact for both Core and the guard.
		const validMut = await registerInt4Checked(
			{
				...options(int4Source(schema)),
				pool: driver.pool,
				resolve: async () => {
					const auth = structuredClone(atLeast(1));
					queueMicrotask(() =>
						queueMicrotask(() => {
							const rule = auth.policy.roles.reader?.rules[0];
							if (!rule) throw Error("missing rule");
							Object.defineProperty(rule, "where", {
								enumerable: true,
								configurable: true,
								get() {
									getterCalls++;
									throw Error("getter invoked");
								},
							});
						}),
					);
					return auth;
				},
			},
			levelFact(extremes),
		);
		expect((await validMut(context, (snapshot) => lookup(snapshot, "5")))?.allowed).toBe(true);
		expect(getterCalls).toBe(0);
	},
);

postgres(
	"malformed resolve envelopes refuse with zero root reads and no extra then lookup",
	async ({ schema, pool, admin }) => {
		await seed(admin, extremes);
		const driver = instrument(pool);
		let getterCalls = 0;
		const envWithGetter = { binding: atLeast(1).binding };
		Object.defineProperty(envWithGetter, "policy", {
			enumerable: true,
			get() {
				getterCalls++;
				throw Error("getter invoked");
			},
		});
		const ClassEnvelope = class {
			policy = atLeast(1).policy;
			binding = atLeast(1).binding;
		};
		for (const badEnvelope of [
			null,
			new Proxy({}, {}),
			Object.assign(new Date(), atLeast(1)),
			new ClassEnvelope(),
			{ policy: atLeast(1).policy },
			{ policy: atLeast(1).policy, binding: new Proxy({}, {}) },
			{ policy: undefined, binding: atLeast(1).binding },
			envWithGetter,
		]) {
			const badRun = await registerInt4Checked(
				{
					...options(int4Source(schema)),
					pool: driver.pool,
					resolve: async () => badEnvelope as never,
				},
				levelFact(extremes),
			);
			await expect(badRun(context, (snapshot) => lookup(snapshot, "5"))).rejects.toThrow(
				"AUTHORITY_INVALID" satisfies ListErrorCode,
			);
		}
		expect(getterCalls).toBe(0);
		// Returning a malformed envelope from the wrapper must not trigger a second then lookup or proxy trap.
		let thenCalls = 0;
		const thenableEnv = { ...atLeast(1) };
		// oxlint-disable-next-line unicorn/no-thenable -- intentional then-lookup regression test
		Object.defineProperty(thenableEnv, "then", {
			enumerable: true,
			get() {
				thenCalls++;
				return undefined;
			},
		});
		const thenableRun = await registerInt4Checked(
			{
				...options(int4Source(schema)),
				pool: driver.pool,
				resolve: async () => thenableEnv as never,
			},
			levelFact(extremes),
		);
		await expect(thenableRun(context, (snapshot) => lookup(snapshot, "5"))).rejects.toThrow(
			"AUTHORITY_INVALID" satisfies ListErrorCode,
		);
		expect(thenCalls).toBe(1);
		let proxyTraps = 0;
		const proxyEnv = new Proxy(atLeast(1), {
			get(t, p, r) {
				proxyTraps++;
				return Reflect.get(t, p, r);
			},
		});
		const proxyRun = await registerInt4Checked(
			{
				...options(int4Source(schema)),
				pool: driver.pool,
				resolve: (() => proxyEnv) as never,
			},
			levelFact(extremes),
		);
		await expect(proxyRun(context, (snapshot) => lookup(snapshot, "5"))).rejects.toThrow(
			"AUTHORITY_INVALID" satisfies ListErrorCode,
		);
		expect(proxyTraps).toBe(1);
		expect(driver.log.filter(isRoot)).toEqual([]);
	},
);

postgres(
	"authorization SQL binds typed int4 classes and never compares a range on level",
	async ({ schema, pool, admin }) => {
		await seed(admin, extremes);
		const sent: { sql: string; binds: unknown[] }[] = [];
		const driver = instrument(pool, (sql, _client, send, binds) => {
			sent.push({ sql, binds });
			return send();
		});
		const { database } = await setup(schema, driver.pool, extremes, atLeast(2));
		const after = { key: "5", values: ["0"] };
		for (const read of [
			() => database.page({ context, size: 2 }),
			() => database.count({ context }),
			() => database.page({ context, size: 2, order: "tied", after }),
		]) {
			sent.length = 0;
			await read();
			const [statement, ...others] = sent.filter(({ sql }) => isRoot(sql));
			if (!statement) throw Error("missing root statement");
			expect(others).toEqual([]);
			const { sql, binds } = statement;
			const uses = sql.split('"level"').length - 1;
			const tests = [
				...sql.matchAll(/\("level"::pg_catalog\.int4\) = \(\$(\d+)::pg_catalog\.int4\)/g),
			];
			// Every use of the column is one equality with a typed parameter.
			expect(tests).toHaveLength(3);
			expect(uses).toBe(tests.length);
			expect(tests.map(([, slot]) => binds[Number(slot) - 1]).sort()).toEqual([
				"10",
				"2",
				"2147483647",
			]);
			expect(sql).not.toMatch(/"level"[^=]{0,40}(?:<|>|BETWEEN)/i);
			if (!sql.includes("sort_tie")) expect(sql).not.toMatch(/[<>]/);
		}
	},
);

postgres(
	"cost counters: the proof and the plan add no statement",
	async ({ schema, pool, admin }) => {
		await seed(admin, extremes);
		const driver = instrument(pool);
		const { checked, database } = await setup(schema, driver.pool, extremes, atLeast(1));
		// Preamble, catalog and COMMIT for each registration.
		expect(driver.log).toHaveLength(6);
		const cost = async (read: () => Promise<unknown>) => {
			driver.log.length = 0;
			const connects = driver.connects;
			await read();
			return [driver.connects - connects, driver.log.length, driver.log.filter(isRoot).length];
		};
		const page = { context, size: 2 };
		expect(await cost(() => database.page(page))).toEqual([1, 4, 1]);
		expect(await cost(() => database.count({ context }))).toEqual([1, 4, 1]);
		expect(await cost(() => database.pageWithTotal(page))).toEqual([1, 5, 2]);
		expect(await cost(() => database.point("1"))).toEqual([1, 4, 1]);
		expect(await cost(() => checked.page(page))).toEqual([1, 4, 1]);
		expect(await cost(() => checked.pageWithTotal(page))).toEqual([1, 4, 1]);
		expect(driver.releases.every((r) => !r.destroy && r.pending === 0 && r.listeners === 0)).toBe(
			true,
		);
	},
);
