import { expect } from "bun:test";
import { registerQuerySource as registerSelect } from "../src/index.js";
import { context, instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";
import { ddl, source } from "./select-source.js";

const q = { context };
const project = { id: "root.id", score: "rank" } as const;
const order = [{ field: "rank", direction: "desc", nulls: "last" }] as const;
const search = { field: "root.title", text: "run" } as const;

postgres(
	"rank uses the native document, exact float4 wire and a pinned quoted configuration",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl};create text search configuration "a'b""c" (copy=pg_catalog.english);
 insert into documents values('a',1,'Running'),('a',2,'RUNS'),('a',3,null),('a',4,'run run')`);
		const input = source(schema, pool);
		const title = {
			...input.source.observable[1],
			searchConfig: { schema, name: "a'b\"c" },
		} as const;
		const driver = instrument(pool);
		const executor = await registerSelect({
			...input,
			pool: driver.pool,
			source: { ...input.source, observable: [input.source.observable[0], title] },
			dimensions: [],
		});
		const result = await executor.select(q, { project, search, order });
		const expected = (
			await admin.query(
				`select doc::text id,ts_rank(to_tsvector('english',title),plainto_tsquery('english','run'))::float8 score from documents where title is not null order by score desc,doc`,
			)
		).rows;
		expect(result.rows).toEqual(expected);
		expect(result.rows.map((r) => r.id)).toEqual(["4", "1", "2"]);
		expect(
			(await executor.select(q, { project, search: { ...search, text: "the and" } })).rows,
		).toEqual([]);
		expect(driver.log.find((sql) => sql.startsWith("WITH authorized_joined"))).not.toContain(
			'COLLATE pg_catalog."C")::pg_catalog.text',
		);
	},
	"reader",
);

postgres(
	"oversized private documents never reach match or rank, even through joined and grouped plans",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl};
 insert into labels values('a',1,'running'),('a',2,'runs'),('a',3,'quiet');
 insert into documents select 'a',i,'runs',i from generate_series(1,3)i;
 create table oversized as select string_agg(md5(i::text),' ') as title from generate_series(1,40000)i;
 insert into documents select 'a',999,title,998 from oversized;
 insert into documents select 'b',1,title,1 from oversized;
 insert into labels select 'a',999,title from oversized;
 insert into labels select 'b',1,title from oversized;`);
		// Unfenced controls. Each population alone is capable of raising 54000.
		for (const table of ["documents", "labels"]) {
			for (const predicate of ["tenant='a' and doc=999", "tenant='b'"])
				await expect(
					admin.query(
						`select to_tsvector('english',title) @@ plainto_tsquery('english','run') from ${table} where ${predicate}`,
					),
				).rejects.toMatchObject({ code: "54000" });
		}
		let plans = 0;
		const driver = instrument(pool, async (sql, client, send, binds) => {
			if (sql.startsWith("WITH authorized_joined")) {
				const plan = (await client.query(`EXPLAIN (ANALYZE,VERBOSE,FORMAT JSON) ${sql}`, binds))
					.rows[0]["QUERY PLAN"][0].Plan;
				const json = JSON.stringify(plan);
				expect(json).toContain('"CTE Name":"authorized_joined"');
				expect(json).toContain("to_tsvector");
				const producer = plan.Plans.find(
					(p: Record<string, string>) => p["Subplan Name"] === "CTE authorized_joined",
				);
				expect(producer).toBeDefined();
				expect(JSON.stringify(producer)).not.toMatch(/ts_rank|to_tsvector/);
				expect(sql).toMatch(/to_tsvector\([^,]+, \(j\.v\d+\)::pg_catalog.text\)/);
				plans++;
			}
			return send();
		});
		for (const strategy of ["domain", "occurring"] as const) {
			for (const ids of [["1"], ["1", "2", "3"]]) {
				const executor = await registerSelect({ ...source(schema, driver.pool, ids), strategy });
				for (const field of ["root.title", "documents.title"] as const) {
					const match = { ...search, field };
					const expected = field === "root.title" ? ids : ids.slice(0, 2);
					const result = await executor.select(q, { project, search: match, order });
					expect(result.rows.map((r) => r.id)).toEqual(expected);
					if (expected.length > 1) {
						const first = await executor.select(q, { project, search: match, order, limit: 1 });
						if (!first.cursor) throw Error("missing rank cursor");
						const rest = await executor.select(q, {
							project,
							search: match,
							order,
							after: first.cursor,
						});
						expect(rest.rows).toEqual(result.rows.slice(1));
					}
					const grouped = await executor.aggregate(q, {
						group: ["root.active"],
						project: { total: "count" },
						search: match,
					});
					expect(grouped.rows).toEqual([{ total: BigInt(expected.length) }]);
				}
			}
		}
		expect(plans).toBe(24);
		const authorized = await registerSelect(source(schema, pool, ["999"]));
		await expect(authorized.select(q, { project, search })).rejects.toThrow("TRANSACTION_FAILED");
	},
);

postgres(
	"a joined predicate cannot hide a malformed denied member of U",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl};alter table documents add column fact text;
 insert into documents(tenant,doc,l,fact) values('a',1,1,'ok'),('a',999,null,repeat('x',513));
 insert into labels values('a',1,'run')`);
		const input = source(schema, pool);
		const executor = await registerSelect({
			...input,
			strategy: "occurring",
			source: {
				...input.source,
				facts: [{ fact: "status", value: { name: "fact", codec: "text" } }],
			},
		});
		const shape = {
			project,
			search: { field: "documents.title", text: "run" },
			where: [{ column: "documents.title", op: "isNotNull" }],
		} as const;
		await expect(executor.select(q, shape)).rejects.toThrow("RESOURCE_INVALID");
		expect(
			(await executor.select({ context, where: [{ column: "id", equals: "1" }] }, shape)).rows,
		).toHaveLength(1);
	},
);

postgres(
	"independent direct GIN benchmark never relaxes the authorized search fence",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl}; insert into documents select 'a',i,case when i=1 then 'rareword' else 'ordinary' end from generate_series(1,40000)i;
 create index direct_title on documents using gin(to_tsvector('pg_catalog.english'::regconfig,title::text)); analyze documents`);
		const plan = (
			await admin.query(
				`explain (analyze,buffers,format json) select doc from documents where to_tsvector('pg_catalog.english'::regconfig,title::text) @@ plainto_tsquery('pg_catalog.english','rareword')`,
			)
		).rows[0]["QUERY PLAN"][0].Plan;
		expect(plan.Plans).toContainEqual(
			expect.objectContaining({
				"Node Type": "Bitmap Index Scan",
				"Index Name": "direct_title",
				"Actual Rows": 1,
			}),
		);
		const driver = instrument(pool);
		const executor = await registerSelect(source(schema, driver.pool, ["1"]));
		expect(
			(await executor.select(q, { project, search: { ...search, text: "rareword" } })).rows.map(
				(r) => r.id,
			),
		).toEqual(["1"]);
		expect(driver.log.some((sql) => sql.startsWith("WITH authorized_joined AS MATERIALIZED"))).toBe(
			true,
		);
	},
);

postgres(
	"malformed rank wires and unexpected global cardinality abort before commit",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl};insert into documents values('a',1,'run')`);
		let corrupt = "";
		const driver = instrument(pool, async (sql, _client, send) => {
			const result = await send();
			if (sql.startsWith("WITH authorized_joined")) result.rows[0][1] = corrupt;
			if (sql.startsWith("SELECT count(*)")) {
				result.rows = [];
				result.rowCount = 0;
			}
			return result;
		});
		const executor = await registerSelect(source(schema, driver.pool));
		for (corrupt of ["abcd", "7f800000", "bf800000", "7fc00000"]) {
			await expect(executor.select(q, { project, search })).rejects.toThrow("TRANSACTION_FAILED");
		}
		await expect(executor.aggregate(q, { project: { n: "count" }, group: [] })).rejects.toThrow(
			"TRANSACTION_FAILED",
		);
		expect(driver.log.filter((sql) => sql === "COMMIT")).toHaveLength(1);
	},
);
