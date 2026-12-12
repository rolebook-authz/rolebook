import { expect, test } from "bun:test";
import {
	createAuthorizer,
	trustedResource,
	type RolebookPolicy,
	type PolicyCondition,
	type BindInput,
} from "@rolebook/core";
import { enumerate, resolvePlan } from "../src/domain.js";
import { registerQuerySource } from "../src/index.js";
import { inverse } from "../src/inverse.js";
import { registerDatabase } from "../src/lease.js";
import { readRows } from "../src/read.js";
import { options, simple, col } from "./fixtures.js";
import { authority, context, instrument, config, readMembers, tables } from "./lease-fixtures.js";
import { parentAuthority } from "./occurring-fixtures.js";
import { postgres } from "./postgres.js";

const mode = "database" as const;
const small = { context, size: 1 };

postgres(
	"auto resolves per binding, scopes cursors to both strategies and sorted equality facts",
	async ({ schema, pool, admin }) => {
		await admin.query(
			"create table documents(tenant text not null,doc int primary key,x varchar(4),y varchar(4));insert into documents values('a',1,'x','y'),('a',2,'x','z'),('b',3,'x','y')",
		);
		const driver = instrument(pool);
		let ids = ["0", "1", "2"];
		const input = {
			...options({
				...simple(schema),
				key: col("doc", "int4"),
				facts: ["x", "y"].map((fact) => ({ fact, value: col(fact) })),
			}),
			pool: driver.pool,
			mode,
			resolve: async () => authority(ids),
		};
		const names = ["y", "x"];
		const auto = await registerQuerySource({ ...input, strategy: "auto", equalityFacts: names });
		names.pop();
		const same = await registerQuerySource({
			...input,
			strategy: "auto",
			equalityFacts: ["x", "y"],
		});
		const domain = await registerQuerySource({
			...input,
			strategy: "domain",
			equalityFacts: ["x", "y"],
		});
		const other = await registerQuerySource({ ...input, strategy: "auto", equalityFacts: names });
		const first = await auto.page(small);
		if (!first.cursor) throw Error("missing domain token");
		expect(driver.log.some((s) => s.includes("witnesses"))).toBe(false);
		const next = { ...small, after: first.cursor };
		expect(await same.pageWithTotal(next)).toEqual({
			total: 2n,
			page: { keys: ["2"], state: "end", cursor: null },
		});
		for (const executor of [domain, other])
			await expect(executor.page(next)).rejects.toThrow("CURSOR_INVALID");
		ids = Array.from({ length: 256 }, (_, i) => String(i + 1));
		await expect(auto.page(next)).rejects.toThrow("CURSOR_INVALID");
		await expect(domain.count({ context })).rejects.toThrow("PLAN_UNSUPPORTED");
		expect(driver.log.some((s) => s.includes("witnesses"))).toBe(false);
		const fresh = await auto.page(small);
		expect(driver.log.some((s) => s.includes("witnesses"))).toBe(true);
		if (!fresh.cursor) throw Error("missing occurring token");
		ids = ["1", "2"];
		await expect(auto.pageWithTotal({ ...small, after: fresh.cursor })).rejects.toThrow(
			"CURSOR_INVALID",
		);
		ids = [];
		expect(await domain.pageWithTotal(small)).toEqual({
			total: 0n,
			page: { keys: [], state: "end", cursor: null },
		});
	},
);

postgres(
	"domain product includes denials and impossible combinations; occurring reuses typed binds across 256 grants",
	async ({ schema, pool, admin }) => {
		const facts = Array.from({ length: 9 }, (_, i) => ({
			fact: `b${i}`,
			value: col(`b${i}`, "boolean"),
		}));
		await admin.query(`create table documents(tenant text not null,doc int primary key,parent int not null,${facts.map((f) => `${f.fact} boolean not null`).join(",")});
	insert into documents select 'a',i,1,${facts.map((_, i) => `(i & ${1 << i})<>0`).join(",")} from generate_series(1,256)i`);
		let bits = 8,
			id = "01";
		const counts: number[] = [];
		const driver = instrument(pool, async (sql, _client, send, binds) => {
			if (sql.startsWith("SELECT count(*)")) counts.push(binds.length);
			return send();
		});
		const input = {
			...options({
				...simple(schema),
				key: col("doc", "int4"),
				ancestors: [{ type: "project", id: col("parent", "int4") }],
				facts,
			}),
			mode,
			pool: driver.pool,
			resolve: async () =>
				parentAuthority(
					{
						all: facts
							.slice(0, bits)
							.map((f) => ({ fact: `resource.${f.fact}`, operator: "exists" })),
					},
					"allow",
					"document",
					"project",
					id,
				),
		};
		const domain = await registerQuerySource({ ...input, strategy: "domain" });
		// Noncanonical scope has only OTHER. All 256 combinations still cost a decision.
		expect(await domain.count({ context })).toBe(0n);
		bits = 9;
		await expect(domain.count({ context })).rejects.toThrow("PLAN_UNSUPPORTED");
		id = "1";
		const occurring = await registerQuerySource({ ...input, strategy: "occurring" });
		const first = await occurring.pageWithTotal(small);
		expect(first.total).toBe(256n);
		expect(counts.at(-1)).toBe(4); // tenant, scope, true and false
		if (!first.page.cursor) throw Error("missing cursor");
		await admin.query(
			"insert into documents select 'a',0,1,false,false,false,false,false,false,false,false,false",
		);
		await expect(occurring.page({ ...small, after: first.page.cursor })).rejects.toThrow(
			"PLAN_UNSUPPORTED",
		);
		await admin.query("delete from documents where doc<>1");
		await expect(domain.page(small)).rejects.toThrow("PLAN_UNSUPPORTED");
		bits = 7;
		expect(await domain.count({ context })).toBe(1n);
	},
);

test("inverse binds reuse by codec and enforce the full statement ceiling including seek and limit", async () => {
	const values = Array<string>(65533).fill("a");
	const scope = { kind: "scope" as const, depth: 0, column: col("doc"), names: ["1"] };
	const plan = { axes: [scope, scope, { ...scope, column: col("number", "int8") }], pairs: [] };
	const partition = { plan, classes: [{ tuple: ["1", "1", "1"], decision: { allowed: true } }] };
	const sql = inverse(partition, {}, values);
	expect(sql.match(/\$65534/g)).toHaveLength(2);
	expect(sql).toContain("$65535::pg_catalog.int8");
	expect(() => inverse(partition, {}, values)).toThrow("PLAN_UNSUPPORTED");
	values.push("26");
	await expect(
		readRows({} as Parameters<typeof readRows>[0], { text: "", values }, 1, "REQUEST_INVALID"),
	).rejects.toThrow("PLAN_UNSUPPORTED");
});

postgres(
	"auto validates every filtered row even before resume; domain refuses missing proof on empty U",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text not null,doc int primary key,unread text,keep boolean);
	insert into documents values('a',1,repeat('😀',256),true),('a',2,null,true),('a',3,repeat('😀',257),false),('b',4,repeat('😀',257),true)`);
		const input = {
			...options({
				...simple(schema),
				key: col("doc", "int4"),
				facts: [{ fact: "unused", value: col("unread") }],
				observable: [{ name: "keep", column: col("keep", "boolean") }],
			}),
			pool,
			mode,
			resolve: async () => authority(["1", "2", "3", "4"]),
		};
		const auto = await registerQuerySource({ ...input, strategy: "auto" });
		const query = { ...small, where: [{ column: "keep", equals: true }] };
		const { page, total } = await auto.pageWithTotal(query);
		expect(total).toBe(2n);
		if (!page.cursor) throw Error("missing cursor");
		await expect(auto.count({ context })).rejects.toThrow("RESOURCE_INVALID");
		await admin.query("update documents set unread=repeat('😀',257) where doc=1");
		await expect(auto.page({ ...query, after: page.cursor })).rejects.toThrow("RESOURCE_INVALID");
		await admin.query("truncate documents");
		expect(await auto.count({ context })).toBe(0n);
		const domain = await registerQuerySource({ ...input, strategy: "domain" });
		await expect(domain.count({ context })).rejects.toThrow("PLAN_UNSUPPORTED");
	},
);

for (const strategy of ["domain", "occurring"] as const) {
	postgres(
		`${strategy} shares authority, page and total across concurrent revocation and insert`,
		async ({ schema, pool, admin }) => {
			await admin.query(`${tables};alter table documents add check(octet_length(doc) between 1 and 128);
		insert into documents values('a','1'),('a','2'),('b','3');insert into members values('a','u','1'),('a','u','2'),('a','u','4'),('b','u','3')`);
			let changed = false;
			const driver = instrument(pool, async (sql, _client, send) => {
				const result = await send();
				if (
					!changed &&
					sql.startsWith("SELECT ") &&
					sql.includes("FROM ONLY") &&
					sql.includes('"documents"') &&
					sql.includes("ORDER BY")
				) {
					changed = true;
					await admin.query(
						"begin;delete from members where tenant='a';insert into documents values('a','4');commit",
					);
				}
				return result;
			});
			const run = await registerQuerySource({
				...config(schema, driver.pool, async (lease) =>
					authority((await readMembers(lease)).map((r) => String(r.doc))),
				),
				mode,
				strategy,
			});
			const first = await run.pageWithTotal(small);
			expect(changed).toBe(true);
			expect(first.total).toBe(2n);
			expect(first.page.keys).toEqual(["1"]);
			if (!first.page.cursor) throw Error("missing cursor");
			expect(await run.pageWithTotal({ ...small, after: first.page.cursor })).toEqual({
				total: 0n,
				page: { keys: [], state: "end", cursor: null },
			});
			expect((await run.checkKey(context, "1"))?.allowed).toBe(false);
			expect(await run.checkKey(context, "3")).toBeNull();
		},
	);
}

postgres(
	"mutation differential: RHS, presence, scope OTHER, inherited deny and split bindings each change membership",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text not null,doc int primary key,project int not null,owner varchar(10),p boolean not null,blocked boolean not null);
	insert into documents values('a',1,1,'u',true,false),('a',2,1,'v',true,false),('a',3,1,'u',false,false),('a',4,2,'u',true,false),('a',5,1,'u',true,true),('a',6,1,'u',true,true)`);
		const permission = "document:read";
		const policy: RolebookPolicy = {
			resources: {
				document: { actions: ["read"], parent: "project" },
				project: { actions: ["read"] },
			},
			roles: {
				reader: {
					scope: "project",
					rules: [
						{
							permission,
							effect: "allow",
							where: { fact: "subject.id", operator: "equals", value: { fact: "resource.owner" } },
						},
					],
				},
				base: {
					scope: "document",
					rules: [
						{
							permission,
							effect: "deny",
							fields: ["title"],
							where: { fact: "resource.blocked", operator: "equals", value: true },
						},
					],
				},
				block: { scope: "document", inherits: ["base"], rules: [] },
				direct: { scope: "document", rules: [{ permission, effect: "deny" }] },
			},
		};
		const subject = context.actor;
		const binding: BindInput = {
			subject,
			assignments: [
				{
					subject,
					role: "reader",
					scope: { resource: { type: "project", id: "1" }, appliesTo: "descendants" },
				},
				{
					subject,
					role: "block",
					scope: { resource: { type: "document", id: "5" }, appliesTo: "self" },
				},
				{
					subject,
					role: "direct",
					scope: { resource: { type: "document", id: "6" }, appliesTo: "self" },
				},
			],
		};
		const core = createAuthorizer(policy);
		const rows = (await admin.query("select * from documents where tenant='a' order by doc")).rows;
		function oracle(mutant = "") {
			return rows
				.filter((r) => {
					const resource = trustedResource(
						{ type: "document", id: String(r.doc) },
						[{ type: "project", id: mutant === "scope" ? "1" : String(r.project) }],
						{
							...(r.p || mutant === "presence" ? { owner: mutant === "rhs" ? "u" : r.owner } : {}),
							blocked: r.blocked,
						},
					);
					const assignments = binding.assignments.filter(
						(a) => mutant !== "inheritance" || a.role !== "block",
					);
					return (mutant === "split" ? assignments.map((a) => [a]) : [assignments]).some(
						(group) =>
							core.bind({ subject, assignments: group }).check({ permission, resource }).allowed,
					);
				})
				.map((r) => String(r.doc));
		}
		const expected = oracle();
		expect(expected).toEqual(["1"]);
		for (const [fault, key] of [
			["rhs", "2"],
			["presence", "3"],
			["scope", "4"],
			["inheritance", "5"],
			["split", "6"],
		] as const)
			expect(oracle(fault)).toContain(key);
		for (const strategy of ["domain", "occurring"] as const) {
			const run = await registerQuerySource({
				...options({
					...simple(schema),
					key: col("doc", "int4"),
					ancestors: [{ type: "project", id: col("project", "int4") }],
					facts: [
						{ fact: "owner", value: col("owner"), present: "p" },
						{ fact: "blocked", value: col("blocked", "boolean") },
					],
				}),
				mode,
				strategy,
				equalityFacts: ["owner"],
				pool,
				resolve: async () => ({ policy, binding }),
			});
			expect(await run.pageWithTotal(small)).toEqual({
				page: { keys: expected, state: "end", cursor: null },
				total: 1n,
			});
		}
	},
);

postgres(
	"static bounds do not make a pair finite; no fallback or data access on unsupported leaves",
	async ({ schema, pool, admin }) => {
		await admin.query(
			"create table documents(tenant text not null,doc int primary key,x varchar(4),y varchar(4));insert into documents values('a',1,'x','x'),('a',2,'x','y')",
		);
		const driver = instrument(pool);
		const source = {
			...simple(schema),
			key: col("doc", "int4"),
			facts: ["x", "y"].map((fact) => ({ fact, value: col(fact) })),
			ancestors: [{ type: "project", id: col("tenant") }],
		};
		let where: PolicyCondition = {
			fact: "resource.x",
			operator: "equals",
			value: { fact: "resource.y" },
		};
		const input = {
			...options(source),
			mode,
			pool: driver.pool,
			equalityFacts: ["x", "y"],
			resolve: async () => parentAuthority(where, "allow", "document", "project", "a"),
		};
		const db = await Promise.all(
			(["domain", "auto", "occurring"] as const).map((strategy) =>
				registerQuerySource({ ...input, strategy }),
			),
		);
		const [domain, auto] = db;
		if (!domain || !auto) throw Error("missing executors");
		await expect(domain.page(small)).rejects.toThrow("PLAN_UNSUPPORTED");
		expect(await auto.count({ context })).toBe(1n);
		where = { fact: "subject.id", operator: "startsWith", value: "u" };
		driver.log.length = 0;
		for (const run of db) {
			await expect(run.page(small)).rejects.toThrow("PLAN_UNSUPPORTED");
			await expect(run.count({ context })).rejects.toThrow("PLAN_UNSUPPORTED");
			await expect(run.pageWithTotal(small)).rejects.toThrow("PLAN_UNSUPPORTED");
		}
		expect(driver.log.some((sql) => sql.includes("FROM ONLY"))).toBe(false);
		expect((await domain.checkKey(context, "1"))?.allowed).toBe(true);
	},
);

postgres(
	"domain chooses a fresh OTHER and fails closed on a malformed synthetic witness",
	async ({ schema, pool, admin }) => {
		await admin.query("create table documents(tenant text not null,doc int primary key)");
		const run = await registerDatabase({
			...options({ ...simple(schema), key: col("doc", "int4") }),
			mode,
			strategy: "domain",
			pool,
			resolve: async () => authority(["0", "1"]),
		});
		await run(context, async (snapshot) => {
			const resolved = resolvePlan(snapshot, "domain");
			if (resolved.strategy !== "domain") throw Error("missing product");
			expect(resolved.dimensions).toEqual([["2", "0", "1"]]);
			expect(enumerate(snapshot, resolved).classes.map((c) => c.decision.allowed)).toEqual([
				false,
				true,
				true,
			]);
			expect(() => enumerate(snapshot, { ...resolved, dimensions: [["", "0", "1"]] })).toThrow(
				"RESOURCE_INVALID",
			);
		});
	},
);

postgres(
	"scope exclusions are shared only when every granted class requires them",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text not null,doc int primary key,project int not null,org int not null);
 insert into documents select 'a',i,0,i from generate_series(1,30)i;
 insert into documents values ('a',31,1,1),('a',32,2,30),('a',33,0,31),('a',34,1,31)`);
		const policy: RolebookPolicy = {
			resources: {
				document: { actions: ["read"], parent: "project" },
				project: { actions: ["read"], parent: "org" },
				org: { actions: ["read"] },
			},
			roles: {
				reader: { scope: "org", rules: [{ permission: "document:read", effect: "allow" }] },
				block: { scope: "project", rules: [{ permission: "document:read", effect: "deny" }] },
				member: { scope: "project", rules: [{ permission: "document:read", effect: "allow" }] },
			},
		};
		let mixed = false;
		const driver = instrument(pool);
		const run = await registerQuerySource({
			...options({
				...simple(schema),
				key: col("doc", "int4"),
				ancestors: [
					{ type: "project", id: col("project", "int4") },
					{ type: "org", id: col("org", "int4") },
				],
			}),
			pool: driver.pool,
			mode,
			strategy: "occurring",
			resolve: async () => ({
				policy,
				binding: {
					subject: context.actor,
					assignments: Array.from({ length: 230 }, (_, i) => ({
						subject: context.actor,
						role: i >= 200 ? "reader" : mixed && i === 0 ? "member" : "block",
						scope: {
							resource: { type: i >= 200 ? "org" : "project", id: String((i % 200) + 1) },
							appliesTo: "descendants" as const,
						},
					})),
				},
			}),
		});
		const expected = Array.from({ length: 30 }, (_, i) => String(i + 1));
		const result = await run.pageWithTotal({ context, size: 50 });
		expect(result.page.keys).toEqual(expected);
		expect(result.total).toBe(30n);
		const selects = driver.log.filter((sql) => sql.startsWith("SELECT ") && sql.includes("NOT IN"));
		expect(selects.map((sql) => sql.match(/NOT IN/g)?.length)).toEqual([1, 1]);
		mixed = true;
		const other = await run.pageWithTotal({ context, size: 50 });
		expect(other.page.keys).toEqual([...expected, "31", "34"]);
		expect(other.total).toBe(32n);
	},
);
