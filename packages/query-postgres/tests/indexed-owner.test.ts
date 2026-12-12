import { expect } from "bun:test";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import { registerQuerySource } from "../src/index.js";
import { col, options, simple } from "./fixtures.js";
import { context, instrument } from "./lease-fixtures.js";
import { parentAuthority } from "./occurring-fixtures.js";
import { postgres } from "./postgres.js";

interface Node {
	"Node Type": string;
	"Index Cond"?: string;
	"Index Name"?: string;
	"Actual Rows": number;
	"Rows Removed by Filter"?: number;
	Plans?: Node[];
}
function flatten(node: Node): Node[] {
	return [node, ...(node.Plans ?? []).flatMap(flatten)];
}

postgres(
	"indexed-owner-page: actual PG18 domain and occurring ranges, nullable deep cursor and optional indexes",
	async ({ major, admin, schema, pool }) => {
		if (major !== 18) return;
		await admin.query(`create table tickets(tenant int not null, id bigint not null, owner_id int, created timestamptz, primary key(tenant,id));
	insert into tickets select t,i,case when (i+t-1)%100 < 10 then (i+t-1)%100 end,
	case when i%1000<100 then null else timestamptz '2026-01-01 UTC' + (i/5000)*interval '1 second' end
	from generate_series(1,50000)i,generate_series(1,2)t;
	create index owner_key on tickets(tenant,owner_id,id);
	create index owner_newest on tickets(tenant,owner_id,created desc nulls last,id);
	analyze tickets`);
		const actor = { ...context, tenant: "1" };
		const reference = parentAuthority(
			{ fact: "resource.owner", operator: "equals", value: "7" },
			"allow",
			"ticket",
			"queue",
			"1",
		);
		const bound = createAuthorizer(reference.policy).bind(reference.binding);
		// Independent enumeration, without an owner predicate or executor mapper.
		const { rows } = await admin.query(
			"select id,owner_id,created from tickets where tenant=1 order by id",
		);
		expect(rows.filter((r) => r.owner_id === null)).toHaveLength(45000);
		const granted = rows.filter(
			(r) =>
				bound.check({
					permission: "ticket:read",
					resource: trustedResource({ type: "ticket", id: r.id }, [{ type: "queue", id: "1" }], {
						owner: r.owner_id === null ? null : String(r.owner_id),
					}),
				}).allowed,
		);
		expect(granted).toHaveLength(500);
		const keys = granted.map((r) => r.id);
		const newest = granted
			.sort((a, b) => (b.created?.getTime() ?? 0) - (a.created?.getTime() ?? 0))
			.map((r) => r.id);
		const plans: Node[] = [];
		let explain = false;
		const driver = instrument(pool, async (sql, client, send, binds) => {
			if (
				explain &&
				sql.startsWith("SELECT ") &&
				sql.includes("ORDER BY") &&
				sql.includes('"tickets"')
			) {
				const result = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, binds);
				plans.push(result.rows[0]["QUERY PLAN"][0].Plan);
			}
			return send();
		});
		const tenant = col("tenant", "int4");
		const source = {
			...simple(schema),
			table: "tickets",
			type: "ticket",
			permission: "ticket:read",
			tenant,
			key: col("id", "int8"),
			ancestors: [{ type: "queue", id: tenant }],
			facts: [{ fact: "owner", value: col("owner_id", "int4"), as: "id" as const }],
			observable: [{ name: "created", column: col("created", "timestamptz") }],
			orders: [
				{
					name: "newest",
					parts: [{ column: "created", direction: "desc" as const, nulls: "last" as const }],
				},
			],
		};
		function checkPlan(index: string, branches: number) {
			expect(plans).toHaveLength(1);
			const plan = plans.pop();
			if (!plan) throw Error("missing selection");
			const nodes = flatten(plan);

			const scans = nodes.filter((n) => ["Index Scan", "Index Only Scan"].includes(n["Node Type"]));
			expect([plan["Node Type"], plan["Actual Rows"]]).toEqual(["Limit", 26]);
			expect(nodes.map((n) => n["Node Type"]).filter((t) => /Seq Scan|Aggregate/.test(t))).toEqual(
				[],
			);
			// PG may restore the constant timestamp pathkey above a limited tie branch.
			for (const sort of nodes.filter((n) => n["Node Type"].includes("Sort"))) {
				expect(branches).toBe(3);
				expect(sort.Plans?.[0]?.["Node Type"]).toBe("Limit");
				expect(sort.Plans?.[0]?.["Actual Rows"]).toBeLessThanOrEqual(26);
			}
			expect(scans).toHaveLength(branches);
			for (const scan of scans) {
				expect(scan["Index Name"]).toBe(index);
				expect(scan["Index Cond"]).toMatch(/tenant = 1.*owner_id = 7/);
				expect(scan["Actual Rows"]).toBeLessThanOrEqual(26);
				expect(scan["Rows Removed by Filter"] ?? 0).toBe(0);
			}
			if (branches > 1) expect(scans.every((n) => n["Index Cond"]?.includes("created"))).toBe(true);
			console.info(
				index,
				scans.map((n) => [n["Actual Rows"], n["Index Cond"]]),
			);
		}
		const resumes = [];
		for (const strategy of ["domain", "occurring"] as const) {
			const run = await registerQuerySource({
				...options(source),
				mode: "database",
				strategy,
				equalityFacts: ["owner"],
				pool: driver.pool,
				resolve: async () => reference,
			});
			driver.log.length = 0;
			explain = true;
			expect((await run.page({ context: actor, size: 25 })).keys).toEqual(keys.slice(0, 25));
			checkPlan("owner_key", 1);
			expect(
				driver.log.filter((sql) => sql.includes("FROM ONLY") && sql.includes('"tickets"')),
			).toHaveLength(strategy === "domain" ? 1 : 3);
			explain = false;
			const input = { context: actor, order: "newest", size: 100 };
			let cursor = "";
			for (let i = 0; i < 400; i += 100) {
				const page = await run.page({ ...input, ...(cursor ? { after: cursor } : {}) });
				expect(page.keys).toEqual(newest.slice(i, i + 100));
				cursor = page.cursor ?? "";
			}
			const deep = { ...input, size: 25, after: cursor };
			explain = true;
			const result = await run.pageWithTotal(deep);
			expect(result.page.keys).toEqual(newest.slice(400, 425));
			expect(result.total).toBe(500n);
			checkPlan("owner_newest", 3);
			explain = false;
			const withNull = await run.page({ ...deep, size: 75 });
			expect(withNull.keys).toEqual(newest.slice(400, 475));
			if (!withNull.cursor) throw Error("missing null cursor");
			expect((await run.page({ ...deep, after: withNull.cursor })).keys).toEqual(newest.slice(475));
			resumes.push({ run, deep });
		}
		await admin.query("drop index owner_newest,owner_key");
		for (const { run, deep } of resumes) {
			const result = await run.pageWithTotal(deep);
			expect(result.total).toBe(500n);
			expect(result.page.keys).toEqual(newest.slice(400, 425));
		}
	},
);

postgres(
	"deep select inlines the tenant dimension in three bounded owner ranges",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table posts(tenant int,id bigint,owner_id int,created timestamptz,author int,primary key(tenant,id));
 create table people(tenant int,id int,label text,primary key(tenant,id));
 insert into people select t,i,t||'-'||i from generate_series(1,2)t,generate_series(1,10000)i;
 insert into posts select t,i,i%10,
 case when i%1000>=100 then timestamptz '2026-01-01 UTC'+(i/5000)*interval '1 second' end,
 i%10000+1 from generate_series(1,100000)i,generate_series(1,2)t;
 create index feed on posts(tenant,owner_id,created desc nulls last,id) include(author);
 analyze posts; analyze people`);
		const expected = (
			await admin.query(
				`select p.id::text id,d.label from posts p left join people d on d.tenant=p.tenant and d.id=p.author where p.tenant=1 and p.owner_id=7 order by p.created desc nulls last,p.id`,
			)
		).rows;
		const plans: Node[] = [];
		let deep = false;
		const driver = instrument(pool, async (sql, client, send, binds) => {
			if (deep && sql.includes("LEFT JOIN ONLY")) {
				expect(sql.match(/LEFT JOIN/g)).toHaveLength(3);
				expect(sql).not.toContain("WITH ");
				const result = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, binds);
				plans.push(result.rows[0]["QUERY PLAN"][0].Plan);
			}
			return send();
		});
		const tenant = col("tenant", "int4");
		const input = {
			...options(),
			pool: driver.pool,
			mode: "database",
			strategy: "domain",
			equalityFacts: ["owner"],
			resolve: async () =>
				parentAuthority(
					{ fact: "resource.owner", operator: "equals", value: "7" },
					"allow",
					"post",
					"queue",
					"1",
				),
			source: {
				...simple(schema),
				table: "posts",
				type: "post",
				permission: "post:read",
				tenant,
				key: col("id", "int8"),
				ancestors: [{ type: "queue", id: tenant }],
				facts: [{ fact: "owner", value: col("owner_id", "int4"), as: "id" }],
				observable: [
					{ name: "id", column: col("id", "int8") },
					{ name: "created", column: col("created", "timestamptz") },
					{ name: "author", column: col("author", "int4") },
				],
			},
			dimensions: [
				{
					schema,
					table: "people",
					tenant,
					key: col("id", "int4"),
					name: "person",
					from: "author",
					observable: [{ name: "label", column: col("label") }],
				},
			],
		} as const;
		const run = await registerQuerySource(input);
		const q = { context: { ...context, tenant: "1" } };
		const shape = {
			project: { id: "root.id", label: "person.label" },
			order: [{ field: "root.created", direction: "desc", nulls: "last" }],
		} as const;
		let after = "";
		for (let i = 0; i < 8000; i += 100) {
			const page = await run.select(q, { ...shape, ...(after ? { after } : {}) });
			expect(page.rows).toEqual(expected.slice(i, i + 100));
			after = page.cursor ?? "";
		}
		const resume = { ...shape, after, limit: 25 };
		deep = true;
		expect((await run.select(q, resume)).rows).toEqual(expected.slice(8000, 8025));
		deep = false;
		expect(plans).toHaveLength(1);
		const nodes = plans.flatMap(flatten);
		const scans = nodes.filter((n) => n["Index Name"] === "feed");
		console.info(
			"feed",
			scans.map((n) => [n["Actual Rows"], n["Index Cond"]]),
		);
		expect(scans).toHaveLength(3);
		expect(scans.map((n) => n["Index Cond"]).sort()).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/created </),
				expect.stringMatching(/created IS NULL/),
				expect.stringMatching(/created = .*id >/),
			]),
		);
		for (const n of scans) {
			expect(n["Index Cond"]).toMatch(/tenant = 1.*owner_id = 7/);
			expect(n["Actual Rows"]).toBeLessThanOrEqual(26);
			expect(n["Rows Removed by Filter"] ?? 0).toBe(0);
		}
		expect(nodes.filter((n) => n["Node Type"] === "Limit")).toHaveLength(4);
		for (const n of nodes) {
			expect(n["Node Type"]).not.toMatch(/CTE Scan|Materialize|Seq Scan/);
			if (n["Node Type"] === "Limit") expect(n["Actual Rows"]).toBeLessThanOrEqual(26);
		}
		await admin.query("drop index feed");
		expect((await run.select(q, resume)).rows).toEqual(expected.slice(8000, 8025));
	},
);
