import { expect } from "bun:test";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import { registerQuerySource as registerSelect } from "../src/index.js";
import { authority, context, instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";
import { ddl, source } from "./select-source.js";

const q = { context };
const project = {
	id: "root.id",
	left_label: "documents.title",
	right_label: "second.title",
	title: "self.title",
	active: "root.active",
} as const;
const desc = { direction: "desc", nulls: "last" } as const;
const data = `${ddl};
 insert into labels values('a',1,'Éclair!%_\\Mix'),('a',2,'banana'),('b',1,'foreign'),('b',2,'private');
 insert into documents values
 ('a',1,'Running',1,2,true,1.00,9223372036854775807,'2020-01-01 00:00:00.000001+00'),
 ('a',2,'RUNS',2,1,false,1.0,9223372036854775807,'2020-01-01 00:00:00.000002+00'),
 ('a',3,null,null,88,null,null,null,null),('a',4,'alone',88,null,null,null,null,null),
 ('a',5,'private',1,1,true,999,999,'2030-01-01'),
 ('b',1,'foreign',2,1,true,999,999,'2030-01-01')`;

postgres(
	"point-authorized tenant oracle detects either missing join predicate, including shared logical names",
	async ({ schema, pool, admin }) => {
		await admin.query(data);
		const { policy, binding } = authority(["1", "2", "3", "4"]);
		const bound = createAuthorizer(policy).bind(binding);
		const ids = (await admin.query("select doc from documents where tenant='a'")).rows
			.filter(
				({ doc }) =>
					bound.check({
						permission: "document:read",
						resource: trustedResource({ type: "document", id: String(doc) }, [], {}),
					}).allowed,
			)
			.map((r) => r.doc);
		const expected = (
			await admin.query(
				`select a.doc::text id,b.title left_label,c.title right_label,a.title,a.active from documents a
 left join labels b on b.tenant=a.tenant and b.doc=a.l
 left join labels c on c.tenant=a.tenant and c.doc=a.r
 where a.tenant='a' and a.doc=any($1::int[]) order by a.doc`,
				[ids],
			)
		).rows;
		expect(expected).toHaveLength(4);
		for (const strategy of ["domain", "occurring"] as const) {
			for (const mutant of ["", "d0", "d1"]) {
				let changed = false;
				const driver = instrument(pool, async (sql, client, send, binds) => {
					if (mutant && sql.includes("LEFT JOIN ONLY")) {
						const altered = sql.replace(new RegExp(`ON [(]${mutant}[.].*? AND `), "ON ");
						changed = altered !== sql;
						return client.query({ text: altered, values: binds, rowMode: "array" });
					}
					return send();
				});
				const executor = await registerSelect({ ...source(schema, driver.pool), strategy });
				const result = await executor.select(q, { project });
				if (mutant) {
					expect(changed).toBe(true);
					expect(result.rows).not.toEqual(expected);
				} else {
					expect(result.rows).toEqual(expected);
					expect(Object.getPrototypeOf(result.rows[0])).toBeNull();
					expect(Object.isFrozen(result.rows[0])).toBe(true);
					expect(
						await executor.select(q, {
							project: { id: "root.id" },
							order: [{ field: "second.title", ...desc }],
							limit: 1,
						}),
					).toEqual({ rows: [{ id: "2" }], state: "more", cursor: expect.any(String) });
					const before = driver.connects;
					for (const shape of [{ project: { hidden: "documents.doc" } }, { project, extra: true }])
						await expect(executor.select(q, shape as never)).rejects.toThrow("REQUEST_INVALID");
					expect(driver.connects).toBe(before);
				}
			}
		}
		await admin.query(
			"delete from labels where tenant='b'; alter table labels add unique(doc); insert into labels values('b',88,'private')",
		);
		expect(
			(await (await registerSelect(source(schema, pool))).select(q, { project })).rows,
		).toEqual(expected);
	},
);

postgres(
	"C ILIKE, literal escape sequences, nulls and typed filters on joined rows",
	async ({ schema, pool, admin }) => {
		await admin.query(data);
		const executor = await registerSelect(source(schema, pool));
		for (const [op, value, n] of [
			["prefix", "ÉCLAIR", 1],
			["prefix", "éclair", 0],
			["substring", "!%_\\mIx", 1],
			["substring", "!%_x", 0],
			["substring", "%", 1],
			["substring", "_", 1],
			["substring", "!", 1],
			["substring", "\\", 1],
		] as const) {
			const where = [{ column: "documents.title", op, value }] as const;
			expect((await executor.select(q, { project, where })).rows).toHaveLength(n);
			expect(
				(await executor.aggregate(q, { project: { n: "count" }, group: [], where })).rows,
			).toEqual([{ n: BigInt(n) }]);
		}
		expect(
			(
				await executor.select(
					{ context, where: [{ column: "id", op: "gt", value: "1" }] },
					{
						project: { id: "root.id" },
						where: [
							{ column: "second.title", op: "isNull" },
							{ column: "root.id", op: "lte", value: "3" },
						],
					},
				)
			).rows,
		).toEqual([{ id: "3" }]);
		expect(
			(
				await executor.select(q, {
					project: { id: "root.id" },
					where: [
						{ column: "root.active", equals: false },
						{ column: "documents.title", op: "isNotNull" },
					],
				})
			).rows,
		).toEqual([{ id: "2" }]);
	},
);

postgres(
	"native extrema, scale ties, grouped nulls, global empty and exact sum",
	async ({ schema, pool, admin }) => {
		await admin.query(data);
		const executor = await registerSelect(source(schema, pool));
		const metrics = {
			n: "count",
			units: "sum:root.units",
			low: "min:root.time",
			high: "max:root.time",
			maximum: "max:root.units",
			amount: "sum:root.amount",
		} as const;
		expect(await executor.aggregate(q, { group: [], project: metrics })).toEqual({
			state: "end",
			rows: [
				{
					n: 4n,
					units: "18446744073709551614",
					low: "2020-01-01 00:00:00.000001+00",
					high: "2020-01-01 00:00:00.000002+00",
					maximum: "9223372036854775807",
					amount: "2",
				},
			],
		});
		expect(
			(
				await executor.aggregate(q, {
					group: ["root.amount"],
					project: { amount: "root.amount", n: "count", sum: "sum:root.units" },
					order: [{ field: "count", ...desc }],
				})
			).rows,
		).toEqual([
			{ amount: "1", n: 2n, sum: "18446744073709551614" },
			{ amount: null, n: 2n, sum: null },
		]);
		expect(
			(
				await executor.aggregate(q, {
					group: ["documents.title"],
					project: { label: "documents.title", n: "count" },
					order: [{ field: "sum:root.amount", ...desc }],
				})
			).rows,
		).toEqual([
			{ label: "banana", n: 1n },
			{ label: "Éclair!%_\\Mix", n: 1n },
			{ label: null, n: 2n },
		]);
		await admin.query("truncate documents");
		expect(await executor.aggregate(q, { group: [], project: metrics })).toEqual({
			state: "end",
			rows: [{ n: 0n, units: null, low: null, high: null, maximum: null, amount: null }],
		});
		expect(await executor.aggregate(q, { group: ["root.id"], project: metrics })).toEqual({
			state: "end",
			rows: [],
		});
	},
);

postgres("limit plus one counts groups and freezes all layers", async ({ schema, pool, admin }) => {
	await admin.query(`${ddl}; insert into documents select 'a',i from generate_series(1,100)i`);
	const executor = await registerSelect(
		source(
			schema,
			pool,
			Array.from({ length: 101 }, (_, i) => String(i + 1)),
		),
	);
	const shape = { group: ["root.id"], project: { id: "root.id" } } as const;
	const exact = await executor.aggregate(q, shape);
	expect(exact.state).toBe("end");
	expect(exact.rows).toHaveLength(100);
	expect([exact, exact.rows, ...exact.rows].every(Object.isFrozen)).toBe(true);
	await admin.query("insert into documents values('a',101)");
	expect(await executor.aggregate(q, shape)).toEqual({ ...exact, state: "truncated" });
	expect(await executor.aggregate(q, { ...shape, limit: 2 })).toEqual({
		rows: [{ id: "1" }, { id: "2" }],
		state: "truncated",
	});
});

postgres(
	"special numerics and data overflow stay distinct from request casts on empty U",
	async ({ schema, pool, admin, major }) => {
		await admin.query(ddl);
		const driver = instrument(pool);
		const input = source(schema, driver.pool);
		const executor = await registerSelect(input);
		const shape = {
			group: [],
			project: { lo: "min:root.amount", hi: "max:root.amount", sum: "sum:root.amount" },
		} as const;
		const value = "294277-01-01 00:00:00+00";
		const empty = await registerSelect({
			...input,
			strategy: "occurring",
			resolve: async () => authority(),
		});
		await expect(
			empty.aggregate({ context, where: [{ column: "time", equals: value }] }, shape),
		).rejects.toThrow("REQUEST_INVALID");
		await expect(
			empty.select(q, { project, where: [{ column: "root.time", op: "gt", value }] }),
		).rejects.toThrow("REQUEST_INVALID");
		expect(driver.log.some((sql) => sql.includes("witnesses"))).toBe(false);
		await admin.query("insert into documents(tenant,doc,amount) values('a',1,'NaN'),('a',2,2.00)");
		expect((await executor.aggregate(q, shape)).rows).toEqual([{ lo: "2", hi: "NaN", sum: "NaN" }]);
		if (major >= 14) {
			await admin.query(
				"update documents set amount=case when doc=1 then 'Infinity'::numeric else '-Infinity'::numeric end",
			);
			expect((await executor.aggregate(q, shape)).rows).toEqual([
				{ lo: "-Infinity", hi: "Infinity", sum: "NaN" },
			]);
		}
		await admin.query("update documents set amount=repeat('9',131072)::numeric");
		await expect(executor.aggregate(q, shape)).rejects.toThrow("TRANSACTION_FAILED");
	},
);

postgres(
	"same table name across schemas keeps authority and dimension distinct, including text joins",
	async ({ schema, other, pool, admin }) => {
		await admin.query(`${ddl};
 alter table documents add column ref varchar;
 insert into documents(tenant,doc,ref) values('a',1,'x'),('a',2,'x'),('b',1,'x');
 insert into labels values('a',1,'authority'),('b',2,'other');
 create table ${other}.labels(tenant varchar not null,doc text not null,title text,primary key(tenant,doc));
 insert into ${other}.labels values('a','x','display'),('b','x','private')`);
		const input = source(schema, pool);
		const [first] = input.dimensions;
		const driver = instrument(pool);
		const executor = await registerSelect({
			...input,
			pool: driver.pool,
			resolve: async (lease) =>
				authority((await lease.read("documents", [])).map((row) => String(row.doc))),
			source: {
				...input.source,
				observable: [
					...input.source.observable,
					{ name: "ref", column: { name: "ref", codec: "text" } },
				],
			},
			dimensions: [{ ...first, schema: other, from: "ref", key: { name: "doc", codec: "text" } }],
		});
		const shape = { project: { id: "root.id", label: "documents.title" } } as const;
		expect((await executor.select(q, shape)).rows).toEqual([{ id: "1", label: "display" }]);
		const join = driver.log.find((sql) => sql.includes("LEFT JOIN ONLY"))?.split(" ON ")[1];
		expect(join?.match(/COLLATE pg_catalog\."C"/g)).toHaveLength(4);
		await admin.query("alter table labels rename column doc to lost");
		await expect(executor.select(q, shape)).rejects.toThrow("SOURCE_CHANGED");
	},
);

postgres(
	"partitioned FORCE RLS dimensions preserve typed values, nulls and ordinal aliases",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl};
 create type state as enum ('z','a');
 create table authorized_joined(tenant text not null,doc int not null,v0 state,c0 boolean,d0 numeric,
 "a""b" date,j timestamptz,r text,primary key(tenant,doc)) partition by hash(tenant);
 create table leaf partition of authorized_joined for values with (modulus 1,remainder 0);
 insert into documents(tenant,doc,l) values('a',1,1),('a',2,2),('a',3,null);
 insert into authorized_joined values
 ('a',1,'z',false,1.2300,'0001-01-01 BC','infinity','running'),
 ('b',1,'a',true,99,'infinity','-infinity','private'),
 ('b',2,'a',true,99,'infinity','-infinity','private');
 alter table authorized_joined enable row level security;
 alter table authorized_joined force row level security;
 create policy visible on authorized_joined using(tenant=current_setting('app.tenant_id'))`);
		const input = source(schema, pool);
		const dimension = input.dimensions[0];
		const options = {
			...input,
			dimensions: [
				{
					...dimension,
					name: "j",
					table: "authorized_joined",
					observable: [
						{ name: "state", column: { name: "v0", codec: "enum" } },
						{ name: "active", column: { name: "c0", codec: "boolean" } },
						{ name: "value", column: { name: "d0", codec: "numeric" } },
						{ name: "day", column: { name: 'a"b', codec: "date" } },
						{ name: "time", column: { name: "j", codec: "timestamptz" } },
						{ ...dimension.observable[0], column: { name: "r", codec: "text" } },
					],
				},
			],
		} as const;
		const executor = await registerSelect(options);
		const shape = {
			project: {
				id: "root.id",
				v0: "j.state",
				c0: "j.active",
				d0: "j.value",
				day: "j.day",
				j: "j.time",
				r: "j.title",
			},
		} as const;
		const first = {
			id: "1",
			v0: "z",
			c0: false,
			d0: "1.2300",
			day: "0001-01-01 BC",
			j: "infinity",
			r: "running",
		};
		const missing = { v0: null, c0: null, d0: null, day: null, j: null, r: null };
		expect((await executor.select(q, shape)).rows).toEqual([
			first,
			{ id: "2", ...missing },
			{ id: "3", ...missing },
		]);
		expect(
			(await executor.select(q, { ...shape, search: { field: "j.title", text: "run" } })).rows,
		).toEqual([first]);
		await admin.query("create policy extra on authorized_joined as restrictive using(doc>0)");
		await expect(executor.select(q, shape)).rejects.toThrow("SOURCE_CHANGED");
		await expect(registerSelect(options)).rejects.toThrow("SOURCE_INVALID");
		await admin.query(
			"drop policy extra on authorized_joined; alter table authorized_joined detach partition leaf",
		);
		await expect(executor.select(q, shape)).rejects.toThrow("SOURCE_CHANGED");
	},
);
