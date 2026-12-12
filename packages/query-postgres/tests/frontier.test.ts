import { expect } from "bun:test";
import { registerChecked } from "../src/checked.js";
import type { Frontier } from "../src/request.js";
import { col, options, simple } from "./fixtures.js";
import { authority, context, instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

const end = (...keys: string[]) => ({ keys, state: "end" as const, cursor: null });
const at = (key: string): Frontier => ({ key, values: [] });
const first = { context, size: 1 };

postgres(
	"frontier: denied 128, sole grant 129, lookahead and exact refusal past end",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text,doc bigint,primary key(tenant,doc));
 insert into documents select 'a',i from generate_series(1,129) i`);
		const source = { ...simple(schema), key: col("doc", "int8") };
		const driver = instrument(pool);
		let grants = ["129"];
		const executor = (scanBudget: number) =>
			registerChecked({
				...options(source),
				pool: driver.pool,
				scanBudget,
				resolve: async () => authority(grants),
			});
		const limited = await executor(128),
			full = await executor(129);
		driver.log.length = 0;
		const boundary = await limited.page(first);
		expect(boundary).toEqual({ keys: [], state: "incomplete", cursor: at("128") });
		expect(driver.log).toHaveLength(4); // certified, no authority SELECT
		expect(await limited.page({ ...first, after: boundary.cursor })).toEqual(end("129"));
		expect(await full.page(first)).toEqual(end("129"));
		expect(await full.count({ context })).toBe(1n);
		const past = { ...first, after: at("999") };
		for (const query of [past, { ...first, after: at("65") }]) {
			await expect(limited.pageWithTotal(query)).rejects.toThrow("BUDGET_EXCEEDED");
			expect(await full.pageWithTotal(query)).toEqual({
				page: query === past ? end() : end("129"),
				total: 1n,
			});
		}
		await expect(limited.count({ context })).rejects.toThrow("BUDGET_EXCEEDED");
		grants = [];
		await expect(limited.pageWithTotal(past)).rejects.toThrow("BUDGET_EXCEEDED");
		await expect(limited.count({ context })).rejects.toThrow("BUDGET_EXCEEDED");
		expect(await full.page(first)).toEqual(end());
		await admin.query("delete from documents where doc=129");
		expect(await limited.page(first)).toEqual(end());
		expect(await limited.count({ context })).toBe(0n);
		grants = ["128"];
		expect(await limited.page(first)).toEqual(end("128"));
		expect(await limited.pageWithTotal(past)).toEqual({ total: 1n, page: end() });
		expect(await limited.page(past)).toEqual(end());
	},
);

postgres(
	"frontier: alternating decisions, empty progress, exact last emitted vs last consumed",
	async ({ schema, pool, admin }) => {
		await admin.query("create table documents(tenant text,doc integer,primary key(tenant,doc))");
		const source = { ...simple(schema), key: col("doc", "int4") };
		const grants = ["3", "5", "7"];
		const config = { ...options(source), pool, resolve: async () => authority(grants) };
		const single = await registerChecked({ ...config, scanBudget: 1 }),
			full = await registerChecked(config);
		expect(await single.pageWithTotal(first)).toEqual({ page: end(), total: 0n });
		expect(await single.count({ context })).toEqual(0n);
		await admin.query("insert into documents select 'a',i from generate_series(1,9) i");
		let after: Frontier | null = null;
		for (let i = 1; i <= 9; i++) {
			const page = await single.page({ ...first, after });
			const grant = grants.includes(String(i));
			expect(page).toEqual(
				i === 9
					? end()
					: {
							keys: grant ? [String(i)] : [],
							state: grant ? "more" : "incomplete",
							cursor: at(String(i)),
						},
			);
			after = page.cursor;
		}
		const resumed = await full.pageWithTotal({ ...first, after: at("4") });
		expect(resumed).toEqual({ page: { keys: ["5"], state: "more", cursor: at("5") }, total: 3n });
		expect(await full.pageWithTotal({ ...first, after: resumed.page.cursor })).toEqual({
			page: end("7"),
			total: 3n,
		});
		expect(await full.page({ ...first, after: at("5") })).toEqual({
			keys: ["7"],
			state: "more",
			cursor: at("7"),
		});
		expect(await full.page({ ...first, after: at("7") })).toEqual(end());
		expect(await full.page({ ...first, size: 100 })).toEqual(end(...grants));
	},
);

postgres(
	"frontier: a denied tie may be deleted between snapshots",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text,doc bigint,price numeric,stamp timestamptz,primary key(tenant,doc));
 insert into documents values ('a',1,1.00,'2026-01-01 00:00:00.000001+00'),('a',2,1.0,'2026-01-01 00:00:00.000001+00'),('a',3,1.000,'2026-01-01 00:00:00.000001+00'),('a',4,1.00,null)`);
		const source = {
			...simple(schema),
			key: col("doc", "int8"),
			observable: [
				{ name: "price", column: col("price", "numeric") },
				{ name: "stamp", column: col("stamp", "timestamptz") },
			],
			orders: [
				{
					name: "mixed",
					parts: [
						{ column: "price", direction: "asc", nulls: "first" },
						{ column: "stamp", direction: "desc", nulls: "last" },
					],
				},
			],
		} as const;
		const config = { ...options(source), pool, resolve: async () => authority(["1", "3"]) };
		const limited = await registerChecked({ ...config, scanBudget: 2 }),
			full = await registerChecked(config);
		const q = { context, size: 2, order: "mixed" };
		const page = await limited.page(q);
		expect(page).toEqual({
			keys: ["1"],
			state: "incomplete",
			cursor: { key: "2", values: ["1.0", "2026-01-01 00:00:00.000001+00"] },
		});
		for (const item of [page, page.keys, page.cursor, page.cursor?.values])
			expect(Object.isFrozen(item)).toBe(true);
		await admin.query("delete from documents where doc=2");
		expect(await limited.page({ ...q, after: page.cursor })).toEqual(end("3"));
		expect(await full.pageWithTotal({ ...q, after: page.cursor })).toEqual({
			page: end("3"),
			total: 2n,
		});
	},
);

postgres(
	"exact snapshot: revoke authority and delete the last grant between candidate batches",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text,doc bigint,primary key(tenant,doc));
 insert into documents select 'a',i from generate_series(1,129) i;
 create table members(tenant text not null,doc bigint);
 insert into members values ('a',1),('a',129),('b',2)`);
		let scans = 0;
		const driver = instrument(pool, async (sql, client, send) => {
			const response = await send();
			if (sql.startsWith("SELECT ") && sql.includes(" AS r WHERE ")) {
				expect(client.getTransactionStatus()).toBe("T");
				if (++scans === 1)
					await admin.query(
						"begin; delete from members where tenant='a';delete from documents where doc=129;commit",
					);
			}
			return response;
		});
		const run = await registerChecked({
			...options({ ...simple(schema), key: col("doc", "int8") }),
			pool: driver.pool,
			authorityTables: [
				{
					schema,
					name: "members",
					table: "members",
					tenant: col("tenant"),
					columns: [col("doc", "int8")],
				},
			],
			async resolve(lease) {
				return authority((await lease.read("members", [])).map((row) => String(row.doc)));
			},
		});
		driver.log.length = 0;
		const exact = await run.pageWithTotal(first);
		expect(exact).toEqual({ total: 2n, page: { keys: ["1"], state: "more", cursor: at("1") } });
		expect(scans).toBe(2);
		expect(driver.log).toHaveLength(6);
		expect(driver.log.at(-1)).toBe("COMMIT");
		expect(driver.connects).toBe(2);
		expect(await run.pageWithTotal({ ...first, after: exact.page.cursor })).toEqual({
			page: end(),
			total: 0n,
		});
		expect((await run.checkKey(context, "1"))?.code).toBe("NOT_GRANTED");
	},
);
