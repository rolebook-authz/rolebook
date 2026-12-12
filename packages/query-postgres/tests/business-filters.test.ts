import { expect } from "bun:test";
import { registerChecked } from "../src/checked.js";
import type { PageQuery } from "../src/request.js";
import { col, options, simple } from "./fixtures.js";
import { authority, context, instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

postgres(
	"business-filters: normalized typed operands, literal SQL, binary text and detached requests",
	async ({ schema, pool, admin, major }) => {
		const attack = "a' OR true --";
		await admin.query(`create type level as enum ('z','a');
 create table documents(tenant text,doc text, "Sort Name" text,enabled boolean,level level,n numeric,day date,stamp timestamptz,raw jsonb,primary key(tenant,doc));
 insert into documents values
 ('a','a',repeat('x',700),true,'z',1.0001,'0001-01-01 BC','2026-03-01 00:00:00.000001+00',null),
 ('a','b','𐀀',true,'a',1.0,null,'2026-03-01 00:00:00.000002+00',null),
 ('a','c','',true,'a',1.00,null,'2026-03-01 00:00:00.000002+00',null),
 ('a','d',null,null,'z','NaN',null,null,null),('b','foreign',null,null,'z','NaN',null,null,null)`);
		await admin.query('insert into documents(tenant,doc,"Sort Name") values ($1,$2,$3)', [
			"a",
			"e",
			attack,
		]);
		const source = {
			...simple(schema),
			facts: [{ fact: "raw", value: col("raw", "jsonb") }],
			observable: [
				{ name: "title", column: col("Sort Name") },
				{ name: "enabled", column: col("enabled", "boolean") },
				{ name: "level", column: col("level", "enum") },
				{ name: "amount", column: col("n", "numeric") },
				{ name: "day", column: col("day", "date") },
				{ name: "stamp", column: col("stamp", "timestamptz") },
			],
			orders: [
				{ name: "titles", parts: [{ column: "title", direction: "asc", nulls: "last" }] },
				{
					name: "labels",
					parts: [
						{ column: "level", direction: "asc", nulls: "last" },
						{ column: "enabled", direction: "desc", nulls: "first" },
					],
				},
			],
		} as const;
		const driver = instrument(pool);
		const run = await registerChecked({
			...options(source),
			pool: driver.pool,
			resolve: async () => authority(["a", "b", "c", "d", "e", "foreign"]),
		});
		const q = { context, size: 1, order: "titles" };
		const where = [{ column: "enabled", equals: true }];
		const first = await run.page({ ...q, where });
		expect(first.cursor).toEqual({ key: "a", values: ["x".repeat(700)] });
		const request = {
			...q,
			context: { ...context },
			where,
			after: { key: "a", values: ["x".repeat(700)] },
		};
		const pending = run.pageWithTotal(request);
		request.context.tenant = "b";
		request.after.key = "z";
		request.after.values[0] = "𐀀";
		request.where[0] = { column: "enabled", equals: false };
		request.order = "labels";
		request.size = 10;
		expect(await pending).toEqual({
			page: { keys: ["c"], state: "more", cursor: { values: [""], key: "c" } },
			total: 3n,
		});
		const filtered = {
			...q,
			size: 5,
			where: [
				{ column: "level", op: "lt", value: "z" },
				{ column: "day", equals: null },
				{ column: "enabled", equals: true },
				{ column: "amount", op: "gte", value: "1" },
				{ column: "amount", op: "lt", value: "1.00001" },
				{ column: "stamp", op: "gt", value: "2026-03-01T00:00:00.000001Z" },
			],
		} as const;
		const expected = (
			await admin.query(
				`select doc from documents where tenant='a' and level::text collate "C" < 'z' and day is null and enabled and n>=1 and n<1.00001 and stamp>'2026-03-01 00:00:00.000001+00' order by "Sort Name" collate "C",doc collate "C"`,
			)
		).rows.map((r) => r.doc);
		expect(expected).toEqual(["c", "b"]);
		expect(await run.pageWithTotal(filtered)).toEqual({
			page: { keys: expected, state: "end", cursor: null },
			total: 2n,
		});
		expect(await run.count({ context, where: [...filtered.where].reverse() })).toBe(2n);
		expect((await run.page({ ...q, where: [{ column: "title", equals: attack }] })).keys).toEqual([
			"e",
		]);
		expect(driver.log.join(" ")).not.toContain(attack);
		expect(await run.count({ context, where: [{ column: "enabled", equals: null }] })).toBe(2n);
		const labels = await run.page({ ...q, order: "labels" });
		expect(labels.cursor).toEqual({ key: "b", values: ["a", true] });
		expect((await run.page({ ...q, order: "labels", after: labels.cursor })).keys).toEqual(["c"]);
		const empty = { ...context, tenant: "empty" };
		await expect(
			run.count({ context: empty, where: [{ column: "day", equals: "9999999-12-31" }] }),
		).rejects.toThrow("REQUEST_INVALID");
		if (major === 13)
			await expect(
				run.count({ context, where: [{ column: "amount", equals: "Infinity" }] }),
			).rejects.toThrow("REQUEST_INVALID");
		else
			expect(
				await run.count({ context, where: [{ column: "amount", op: "gt", value: "Infinity" }] }),
			).toBe(1n);

		const connects = driver.connects;
		let touched = 0;
		const getter = {
			get equals() {
				touched++;
				return true;
			},
			column: "enabled",
		};
		const cyclic: unknown[] = [];
		cyclic.push(cyclic);
		const term = { column: "enabled", equals: true };
		for (const bad of [
			[getter],
			[new Proxy(term, {})],
			new Proxy([term], {}),
			Array(1),
			[term, term],
			cyclic,
			Array(17).fill(term),
			[{ column: "enabled", equals: "true" }],
			[{ column: "enabled", op: "gt", value: true }],
			[{ column: "amount", op: "lt", value: null }],
			[{ column: "title", equals: undefined }],
			[{ column: "raw", equals: null }],
			[{ column: "Sort Name", equals: attack }],
			[{ column: "title", equals: "x".repeat(513) }],
			[{ column: "stamp", op: "gt", at: "instant" }],
			[{ column: "stamp", equals: "2026-01-01T00:00:00.0000001Z" }],
			[{ column: "day", equals: "2025-02-29" }],
			[{ column: "level", equals: "a", op: "gt" }],
			[{ column: "amount", op: "lte", value: "-1e4" }],
		])
			await expect(run.page({ ...q, where: bad } as PageQuery)).rejects.toThrow("REQUEST_INVALID");
		for (const bad of [
			new Proxy(q, {}),
			{ ...q, [Symbol()]: 1 },
			{ ...q, order: "unknown" },
			{ ...q, size: 0 },
			{ ...q, size: 101 },
			{ ...q, size: 1.2 },
			{ ...q, after: undefined },
			{ ...q, where: undefined },
			{ ...q, after: { key: "x", values: [] } },
			{ ...q, after: { key: "x", values: [false] } },
			{ ...q, after: { key: "x", values: Array(1) } },
		])
			await expect(run.pageWithTotal(bad as PageQuery)).rejects.toThrow("REQUEST_INVALID");
		await expect(run.count(q)).rejects.toThrow("REQUEST_INVALID");
		expect(touched).toBe(0);
		expect(driver.connects).toBe(connects);
	},
);
