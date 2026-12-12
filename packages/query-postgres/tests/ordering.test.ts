import { expect } from "bun:test";
import { registerChecked } from "../src/checked.js";
import { registerQuerySource } from "../src/index.js";
import type { Frontier } from "../src/request.js";
import type { SortOrder } from "../src/types.js";
import { col, options, simple } from "./fixtures.js";
import { authority, context, instrument } from "./lease-fixtures.js";
import { postgres, type Fixture } from "./postgres.js";

function permutations() {
	const orders: SortOrder[] = [];
	const directions = ["asc", "desc"] as const,
		placements = ["first", "last"] as const;
	for (const direction of directions)
		for (const nulls of placements)
			for (const second of directions)
				for (const tail of placements)
					orders.push({
						name: `order_${orders.length}`,
						parts: [
							{ column: "price", direction, nulls },
							{ column: "stamp", direction: second, nulls: tail },
						],
					});
	return orders;
}

async function priceFixture({ schema, pool, admin }: Pick<Fixture, "schema" | "pool" | "admin">) {
	await admin.query(`set time zone 'UTC';set datestyle='ISO, YMD';
 create table documents(tenant text,doc bigint,price numeric,stamp timestamptz,granted boolean,primary key(tenant,doc));
 insert into documents values
 ('a',-9223372036854775808,null,null,true),('a',-51,null,'infinity',false),('a',-12,null,'-infinity',true),
 ('a',-7,-2.000,'0001-01-01 00:00:00+00 BC',false),
 ('a',1,1.00,'2026-01-01 00:00:00.000001+00',true),('a',2,1.0,'2026-01-01 00:00:00.000001+00',false),
 ('a',3,1.000,'2026-01-01 00:00:00.000001+00',true),('a',4,1.0,'2026-01-01 00:00:00.000002+00',true),
 ('a',5,1.00,null,false),('a',6,'NaN',null,true),('a',7,'NaN','infinity',false),
 ('a',9223372036854775807,null,null,false),('b',1,null,null,true)`);
	const orders = permutations();
	const source = {
		...simple(schema),
		key: col("doc", "int8"),
		observable: [
			{ name: "price", column: col("price", "numeric") },
			{ name: "stamp", column: col("stamp", "timestamptz") },
		],
		orders,
	};
	const driver = instrument(pool);
	const config = {
		...options(source),
		pool: driver.pool,
		resolve: async () => authority(["-9223372036854775808", "-12", "1", "3", "4", "6"]),
	};
	return { config, orders, driver };
}

postgres(
	"sort-and-wire: every nullable direction and placement against native ORDER BY, including denied positions",
	async ({ schema, pool, admin }) => {
		const { config, orders, driver } = await priceFixture({ schema, pool, admin });
		const single = await registerChecked({ ...config, scanBudget: 1 }),
			all = await registerChecked(config);
		for (const { name: order, parts } of orders) {
			const sort = parts.map((p) => `d.${p.column} ${p.direction} nulls ${p.nulls}`).join(", ");
			const { rows } = await admin.query(
				`select doc::text as key,price::text as amount,stamp::text as instant,granted from documents d where tenant='a' order by ${sort},d.doc`,
			);
			let after: Frontier | null = null;
			for (const [i, row] of rows.entries()) {
				const page = await single.page({ context, size: 1, order, after });
				expect(page.keys).toEqual(row.granted ? [row.key] : []);
				expect(page.state).toBe(
					i === rows.length - 1 ? "end" : row.granted ? "more" : "incomplete",
				);
				const position = { key: row.key, values: [row.amount, row.instant] };
				expect(page.cursor).toEqual(i === rows.length - 1 ? null : position);
				after = page.cursor;
				const remaining = rows.slice(i + 1).filter((r) => r.granted);
				const exact = await all.pageWithTotal({ context, size: 1, order, after: position });
				expect(exact.total).toBe(6n);
				expect(exact.page.keys).toEqual(remaining.slice(0, 1).map((r) => r.key));
				expect(exact.page.state).toBe(remaining.length > 1 ? "more" : "end");
				expect(exact.page.cursor?.key).toBe(remaining.length > 1 ? remaining[0].key : undefined);
			}
		}
		const split = driver.log.find((q) => q.startsWith("SELECT ") && q.includes(" UNION ALL "));
		expect(split).toBeDefined();
		for (const branch of split?.split(" UNION ALL ") ?? []) {
			expect(branch).toContain("ORDER BY");
			expect(branch).toContain("NULLS");
			expect(branch).toContain("LIMIT $");
		}
	},
);

for (const indexed of [false, true])
	postgres(
		`public sort-and-wire: all nullable directions and sealed exact seeks, indexed=${indexed}`,
		async (fixture) => {
			const { admin } = fixture;
			const { config, orders } = await priceFixture(fixture);
			// Repeat through the public envelope. The denied positions must
			// round trip too, including NULL, BC, NaN and equal-scale ties.
			const live = await registerQuerySource({ ...config, scanBudget: 1 });
			const exactRun = await registerQuerySource(config);

			if (indexed)
				await admin.query(
					'create index price_seek on documents(tenant collate "C",price desc nulls first,stamp asc nulls last,doc)',
				);
			for (const { name: order, parts } of orders) {
				const sort = parts.map((p) => `d.${p.column} ${p.direction} nulls ${p.nulls}`).join(", ");
				const { rows } = await admin.query(
					`select doc::text as key,granted from documents d where tenant='a' order by ${sort},d.doc`,
				);
				let position: string | null = null;
				for (const [i, row] of rows.entries()) {
					const page = await live.page({
						context,
						size: 1,
						order,
						...(position === null ? {} : { after: position }),
					});
					expect(page.keys).toEqual(row.granted ? [row.key] : []);
					expect(page.state).toBe(
						i === rows.length - 1 ? "end" : row.granted ? "more" : "incomplete",
					);
					position = page.cursor;
					if (position !== null) {
						expect(position.length).toBe(2773);
						const exact = await exactRun.pageWithTotal({
							context,
							size: 1,
							order,
							after: position,
						});
						expect(exact.total).toBe(6n);
						expect(exact.page.keys).toEqual(
							rows
								.slice(i + 1)
								.filter((r) => r.granted)
								.slice(0, 1)
								.map((r) => r.key),
						);
					}
				}
			}
		},
	);

postgres(
	"sort-and-wire: distinct internal and caller tuples across batches; typed non-null row range",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text,doc bigint,rank int not null,stamp date,primary key(tenant,doc)) partition by list(tenant);
 create table leaf partition of documents default;
 insert into documents select 'a',i,i%4,case when i%2=0 then date '0001-01-01 BC' end from generate_series(1,270) i`);
		const source = {
			...simple(schema),
			key: col("doc", "int8"),
			observable: [
				{ name: "rank", column: col("rank", "int4") },
				{ name: "stamp", column: col("stamp", "date") },
			],
			orders: [
				{ name: "ranked", parts: [{ column: "rank", direction: "asc", nulls: "last" }] },
				{
					name: "mixed",
					parts: [
						{ column: "stamp", direction: "desc", nulls: "last" },
						{ column: "rank", direction: "asc", nulls: "first" },
					],
				},
			],
		} as const;
		const driver = instrument(pool);
		const run = await registerChecked({
			...options(source),
			pool: driver.pool,
			resolve: async () => authority(["4", "2", "269", "267"]),
		});
		const first = await run.page({ context, order: "ranked", size: 1 });
		expect(first.cursor).toEqual({ key: "4", values: ["0"] });
		driver.log.length = 0;
		expect(
			(await run.page({ context, order: "ranked", size: 1, after: first.cursor })).keys,
		).toEqual(["269"]);
		const rowRange = driver.log.find((q) => q.includes(" AS r WHERE "));
		expect(rowRange).toContain('(("rank"::pg_catalog.int4), ("doc"::pg_catalog.int8)) > (');
		expect(rowRange).not.toContain("UNION ALL");
		const q = {
			context,
			order: "mixed",
			size: 2,
			after: { key: "2", values: ["0001-01-01 BC", "2"] },
		};
		expect(await run.pageWithTotal(q)).toEqual({
			total: 4n,
			page: { keys: ["269", "267"], cursor: null, state: "end" },
		});
		expect((await run.page(q)).keys).toEqual(["269", "267"]);
		expect(await run.count({ context })).toBe(4n);
	},
);

postgres(
	"optional ordering evidence: unvalidated NOT NULL retains the null tail",
	async ({ schema, admin, pool, major }) => {
		if (major !== 18) return;
		await admin.query(`create table documents(tenant text,doc bigint,rank integer,primary key(tenant,doc));
 insert into documents values ('a',1,5),('a',2,null);
 alter table documents add constraint future_rank not null rank not valid`);
		const source = {
			...simple(schema),
			key: col("doc", "int8"),
			observable: [{ name: "rank", column: col("rank", "int4") }],
			orders: [{ name: "ranked", parts: [{ column: "rank", direction: "asc", nulls: "last" }] }],
		} as const;
		const run = await registerChecked({
			...options(source),
			pool,
			resolve: async () => authority(["1", "2"]),
		});
		const q = { context, size: 1, order: "ranked", after: { key: "1", values: ["5"] } };
		expect((await run.page(q)).keys).toEqual(["2"]);
		expect(await run.pageWithTotal(q)).toEqual({
			page: { keys: ["2"], state: "end", cursor: null },
			total: 2n,
		});
	},
);
