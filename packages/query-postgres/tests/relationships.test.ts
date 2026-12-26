import { expect, test } from "bun:test";
import { createAuthorizer, trustedResource, type PolicyCondition } from "@rolebook/core";
import { captureOptions } from "../src/descriptor.js";
import { registerQuerySource as register, type RelationshipFact } from "../src/index.js";
import { col, options, simple } from "./fixtures.js";
import { context, instrument, authority } from "./lease-fixtures.js";
import { parentAuthority } from "./occurring-fixtures.js";
import { postgres } from "./postgres.js";

const tenant = col("tenant"),
	key = col("doc", "int4");
function edge(schema: string): RelationshipFact {
	return {
		schema,
		table: "edges",
		tenant,
		fact: "linked",
		left: col("target", "int4"),
		leftValue: { from: "key" },
		right: col("person", "int8"),
		rightValue: { from: "actor", type: "user" },
		coverage: { schema, table: "coverage", tenant, ready: "ready" },
	};
}
function source(schema: string, e = edge(schema)) {
	return {
		...simple(schema),
		key,
		relationships: [e],
		observable: [{ name: "id", column: key }],
		ancestors: [{ type: "project", id: tenant }],
	};
}
const ddl = `create table documents(tenant text not null,doc int primary key);
create table edges(tenant text not null,target int not null, person bigint not null,status text, amount numeric, at_time timestamptz);
create table coverage(tenant text primary key,ready bool not null)`;
const ctx = { ...context, actor: { type: "user", id: "42" } },
	q = { context: ctx, size: 1 };
const linked = { fact: "resource.linked", operator: "equals", value: true } as const;
function resolve(where: PolicyCondition = linked, deny = false) {
	const result = parentAuthority(where, deny ? "deny" : "allow", "document", "project", "a");
	return async () => ({
		...result,
		binding: {
			subject: ctx.actor,
			assignments: result.binding.assignments.map((a) => ({ ...a, subject: ctx.actor })),
		},
	});
}
test("relationship capture owns nested terms and rejects ambiguous or malformed mappings", () => {
	const e = edge("library"),
		values = ["ok"],
		term = { column: col("status"), values };
	const s = source("library", { ...e, terms: [term] });
	const saved = captureOptions(options(s));
	values.push("other");
	expect(saved.source.relationships?.[0]?.terms?.[0]?.values).toEqual(["ok"]);
	expect(Object.isFrozen(saved.source.relationships?.[0]?.terms?.[0]?.values)).toBe(true);
	let calls = 0;
	for (const change of [
		{ fact: "id" },
		{ fact: "constructor" },
		{ fact: "x.x" },
		{ scalar: { column: key } },
		{ right: undefined },
		{ rightValue: null },
		{ right: e.left },
		{ left: tenant },
		{ leftValue: { from: "key", column: key } },
		{ leftValue: { from: "actor", type: "team" } },
		{ leftValue: { from: "unknown" } },
		{ leftValue: { from: "column", column: col("doc", "int8") } },
		{ left: col("target", "text") },
		{ rightValue: { from: "actor", type: "" } },
		{ tenant: key },
		{ coverage: { ...e, ready: "x" } },
		{ terms: [term, term] },
		{ terms: [{ ...term, values: [] }] },
		{ terms: [{ ...term, values: ["x", "x"] }] },
		{ terms: [{ ...term, values: [null] }] },
		{ terms: [{ ...term, values: Array(129).fill("a") }] },
		{ terms: [{ ...term, column: col("status", "jsonb") }] },
		{ terms: [{ ...term, values: [true] }] },
		{ terms: [{ ...term, column: col("target") }] },
		{ starts: { column: key } },
		{ expires: { column: col("at_time", "timestamptz"), nullIsOpen: false } },
		{
			terms: [
				{
					get values() {
						calls++;
						return values;
					},
				},
			],
		},
		{ terms: new Proxy([], {}) },
	]) {
		expect(() =>
			captureOptions({ ...options(s), source: { ...s, relationships: [{ ...e, ...change }] } }),
		).toThrow("SOURCE_INVALID");
	}
	expect(calls).toBe(0);
	const { right, rightValue, ...single } = e;
	for (const relationships of [
		[e, e],
		[{ ...single, right }],
		[{ ...single, rightValue }],
		Array.from({ length: 17 }, (_, i) => ({ ...e, fact: `x${i}` })),
	])
		expect(() => captureOptions({ ...options(s), source: { ...s, relationships } })).toThrow(
			"SOURCE_INVALID",
		);
	for (const facts of [
		[{ fact: e.fact, value: tenant }],
		Array.from({ length: 64 }, (_, i) => ({ fact: `x${i}`, value: tenant })),
	])
		expect(() => captureOptions(options({ ...s, facts }))).toThrow("SOURCE_INVALID");
});

postgres(
	"edge registration pins every role, native term, readiness index and RLS proof",
	async ({ schema, pool, admin }) => {
		await admin.query(
			`${ddl};create type phase as enum ('live');alter table edges add state phase; alter table edges add alt text not null`,
		);
		const e = edge(schema);
		const setup = (change: Partial<RelationshipFact> = {}) =>
			register({ ...options(source(schema, { ...e, ...change })), pool });
		for (const term of [
			{ column: col("state", "enum"), values: ["unknown"] },
			{ column: col("amount", "numeric"), values: ["1", "1.00"] },
			{ column: col("at_time", "timestamptz"), values: ["999999-01-01 00:00:00+00"] },
		])
			await expect(setup({ terms: [term] })).rejects.toThrow("SOURCE_INVALID");
		await expect(setup({ right: col("person", "int4") })).rejects.toThrow("SOURCE_INVALID");
		await expect(
			setup({ coverage: { schema, table: "edges", tenant: col("alt"), ready: "ready" } }),
		).rejects.toThrow("SOURCE_INVALID");
		const executor = await setup();
		await admin.query(
			"alter table coverage drop constraint coverage_pkey;create unique index partial on coverage(tenant) where ready",
		);
		await expect(executor.count({ context: ctx })).rejects.toThrow("SOURCE_CHANGED");
		await expect(setup()).rejects.toThrow("SOURCE_INVALID");
		await admin.query("alter table coverage add unique(tenant) deferrable");
		await expect(setup()).rejects.toThrow("SOURCE_INVALID");
		await admin.query(
			"create unique index full_idx on coverage(tenant) include(ready);alter table edges alter person drop not null",
		);
		await expect(setup()).rejects.toThrow("SOURCE_INVALID");
		await admin.query(
			"alter table edges alter person set not null;alter table coverage alter ready drop not null",
		);
		await expect(setup()).rejects.toThrow("SOURCE_INVALID");
		await admin.query(
			"alter table coverage alter ready set not null;alter table edges enable row level security;create policy hidden on edges using(target>0)",
		);
		await expect(setup()).rejects.toThrow("SOURCE_INVALID");
		await admin.query(
			"drop policy hidden on edges;create policy visible on edges using(tenant=current_setting('app.tenant_id'))",
		);
		const pinned = await setup({ terms: [{ column: col("state", "enum"), values: ["live"] }] });
		await admin.query("alter type phase add value 'past'");
		await expect(pinned.count({ context: ctx })).rejects.toThrow("SOURCE_CHANGED");
		const changed = await setup();
		await admin.query("alter table edges drop column person");
		await expect(changed.checkKey(ctx, "1")).rejects.toThrow("SOURCE_CHANGED");
	},
	"reader",
);

postgres(
	"coverage precedes empty, denied, missing-key and unused results and uses one snapshot",
	async ({ schema, admin, pool }) => {
		await admin.query(`${ddl};insert into coverage values ('b',true)`);
		let revoke = false,
			fail = false,
			reads = 0;
		const driver = instrument(pool, async (sql, _client, send) => {
			if (sql === "COMMIT" && fail) throw Error("commit");
			const result = await send();
			if (sql.includes('."coverage" WHERE ')) {
				reads++;
				if (revoke) {
					revoke = false;
					await admin.query(
						"begin;delete from edges;update coverage set ready=false where tenant='a';commit",
					);
				}
			}
			return result;
		});
		const s = source(schema),
			input = {
				...options({ ...s, relationships: [edge(schema), { ...edge(schema), fact: "unused" }] }),
				pool: driver.pool,
				resolve: resolve(),
			};
		const unused = await register({
			...input,
			resolve: async () => ({
				policy: (await input.resolve()).policy,
				binding: { subject: ctx.actor, assignments: [] },
			}),
		});
		const checked = await register({ ...input, mode: "checked", dimensions: [] });
		const db = await register({ ...input, mode: "database", strategy: "domain", dimensions: [] });
		const occurring = await register({ ...input, mode: "database", strategy: "occurring" });
		for (const setup of [
			"delete from coverage",
			"insert into coverage values('b',true)",
			"insert into coverage values('a',false)",
		]) {
			await admin.query(setup);
			for (const rows of [0, 1]) {
				if (rows) await admin.query("insert into documents values('a',1)");
				for (const executor of [unused, checked, db, occurring]) {
					await expect(executor.count({ context: ctx })).rejects.toThrow("AUTHORITY_INVALID");
					await expect(executor.checkKey(ctx, "999")).rejects.toThrow("AUTHORITY_INVALID");
					await expect(executor.pageWithTotal(q)).rejects.toThrow("AUTHORITY_INVALID");
				}
				await expect(checked.projectPage(q, { id: "root.id" })).rejects.toThrow(
					"AUTHORITY_INVALID",
				);
				await expect(db.select({ context: ctx }, { project: { id: "root.id" } })).rejects.toThrow(
					"AUTHORITY_INVALID",
				);
				await expect(
					db.aggregate({ context: ctx }, { group: [], project: { n: "count" } }),
				).rejects.toThrow("AUTHORITY_INVALID");
			}
			await admin.query("delete from documents");
		}
		await admin.query("insert into documents values('a',1)");
		const exec = occurring;
		await admin.query("update coverage set ready=true;insert into edges values('a',1,42)");
		reads = 0;
		revoke = true;
		expect(await exec.pageWithTotal(q)).toMatchObject({ page: { keys: ["1"] }, total: 1n });
		expect(reads).toBe(1);
		await expect(exec.count({ context: ctx })).rejects.toThrow("AUTHORITY_INVALID");
		await admin.query("update coverage set ready=true");
		expect(await exec.pageWithTotal(q)).toMatchObject({ page: { keys: [] }, total: 0n });
		expect(await exec.checkKey(ctx, "999")).toBeNull();
		const invalid = await register({ ...input, resolve: async () => authority() });
		await expect(invalid.checkKey(ctx, "999")).rejects.toThrow("AUTHORITY_INVALID");
		for (const coverage of [edge(schema).coverage, "authoritative-table"] as const) {
			for (const where of [
				{ ...linked, value: false },
				{ ...linked, operator: "exists" },
			] as const) {
				const present = await register({
					...input,
					source: source(schema, { ...edge(schema), coverage }),
					resolve: resolve(where),
					mode: "database",
					strategy: "domain",
				});
				expect(await present.count({ context: ctx })).toBe(1n);
				expect((await present.checkKey(ctx, "1"))?.allowed).toBe(true);
			}
		}
		fail = true;
		await expect(exec.checkKey(ctx, "999")).rejects.toThrow("TRANSACTION_FAILED");
	},
);

postgres(
	"unread root identities are validated throughout U including masked values and cursor prefixes",
	async ({ schema, admin, pool }) => {
		await admin.query(
			`${ddl};alter table documents add ref text;alter table edges add ref text not null;insert into documents values('a',1,'x'),('a',2,'y'),('a',3,'z')`,
		);
		const e = {
			...edge(schema),
			coverage: "authoritative-table",
			left: col("ref"),
			leftValue: { from: "column", column: col("ref") },
		} as const;
		const input = {
			...options(source(schema, e)),
			pool,
			resolve: resolve({ fact: "subject.id", operator: "equals", value: "42" }),
		};
		await expect(register(input)).rejects.toThrow("SOURCE_INVALID");
		await admin.query("alter table documents alter ref set not null");
		await expect(
			(await register({ ...input, mode: "database", strategy: "domain" })).count({ context: ctx }),
		).rejects.toThrow("PLAN_UNSUPPORTED");
		for (const executor of [
			await register(input),
			await register({ ...input, mode: "database", strategy: "occurring" }),
		]) {
			const first = await executor.page(q);
			if (!first.cursor) throw Error("missing cursor");
			await admin.query("update documents set ref=repeat('😀',65) where doc=1");
			await expect(executor.page({ ...q, after: first.cursor })).rejects.toThrow(
				"RESOURCE_INVALID",
			);
			await expect(executor.checkKey(ctx, "1")).rejects.toThrow("RESOURCE_INVALID");
			expect((await executor.checkKey(ctx, "2"))?.allowed).toBe(true);
			await admin.query(
				"update documents set ref='x' where doc=1;update documents set ref='' where doc=3",
			);
			await expect(executor.page(q)).rejects.toThrow("RESOURCE_INVALID");
			await admin.query("update documents set ref='z' where doc=3");
		}
		await admin.query("insert into edges(tenant,target,person,ref) values('a',1,42,'')");
		await expect((await register(input)).count({ context: ctx })).rejects.toThrow(
			"RESOURCE_INVALID",
		);
	},
);

postgres(
	"eight observed relationships fit domain, nine overflow and 257 occurring tuples refuse",
	async ({ schema, pool, admin }) => {
		await admin.query(
			`${ddl};alter table documents add parent int not null;
 insert into documents select 'a',i,1 from generate_series(1,256)i;
 insert into edges select 'a',doc,bit from documents cross join generate_series(0,8)bit where (doc & (1<<bit))<>0`,
		);
		const relationships = Array.from(
			{ length: 9 },
			(_, i) =>
				({
					schema,
					table: "edges",
					tenant,
					fact: `bit${i}`,
					left: col("target", "int4"),
					leftValue: { from: "key" },
					terms: [{ column: col("person", "int8"), values: [String(i)] }],
					coverage: "authoritative-table",
				}) as const,
		);
		let bits = 8,
			id = "01";
		const input = {
			...options({
				...simple(schema),
				key,
				ancestors: [{ type: "project", id: col("parent", "int4") }],
				relationships,
			}),
			pool,
			resolve: async () =>
				parentAuthority(
					{
						any: relationships.slice(0, bits).map((e) => ({
							fact: `resource.${e.fact}` as const,
							operator: "equals",
							value: true,
						})),
					},
					"allow",
					"document",
					"project",
					id,
				),
		};
		const domain = await register({ ...input, mode: "database", strategy: "domain" });
		expect(await domain.count({ context })).toBe(0n);
		bits = 9;
		await expect(domain.count({ context })).rejects.toThrow("PLAN_UNSUPPORTED");
		id = "1";
		const occurring = await register({ ...input, mode: "database", strategy: "occurring" });
		expect(await occurring.count({ context })).toBe(256n);
		await admin.query("insert into documents values('a',0,1)");
		await expect(occurring.count({ context })).rejects.toThrow("PLAN_UNSUPPORTED");
		const { policy, binding } = await input.resolve();
		const bound = createAuthorizer(policy).bind(binding);
		const expected = Array.from(
			{ length: 257 },
			(_, i) =>
				bound.check({
					permission: "document:read",
					resource: trustedResource(
						{ type: "document", id: String(i) },
						[{ type: "project", id: "1" }],
						Object.fromEntries(relationships.map((e, j) => [e.fact, !!(i & (1 << j))])),
					),
				}).allowed,
		);
		expect(await (await register(input)).count({ context })).toBe(
			BigInt(expected.filter(Boolean).length),
		);
	},
);

postgres(
	"foreign-only pairs cannot grant or suppress a deny, including with direct authority",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl};insert into documents values('a',1),('a',2);
 insert into edges values('b',1,42),('a',2,42),('a',2,42)`);
		const s = source(schema, { ...edge(schema), coverage: "authoritative-table" });
		let omit = false;
		const driver = instrument(pool, async (sql, client, send, values) => {
			if (!omit || !sql.includes(" AS e0 WHERE ")) return send();
			const altered = sql.replace(/AS e0 WHERE .*? AND /, "AS e0 WHERE ");
			return client.query({ text: altered, values, rowMode: "array" });
		});
		for (const deny of [false, true]) {
			const input = {
				...options(s),
				pool: driver.pool,
				resolve: resolve(deny ? { ...linked, value: false } : linked, deny),
			};
			for (const exec of [
				await register(input),
				await register({ ...input, mode: "database", strategy: "domain" }),
				await register({ ...input, mode: "database", strategy: "occurring" }),
			]) {
				expect((await exec.checkKey(ctx, "1"))?.code).toBe(deny ? "EXPLICIT_DENY" : "NOT_GRANTED");
				expect((await exec.pageWithTotal(q)).total).toBe(1n);
				omit = true;
				expect((await exec.checkKey(ctx, "1"))?.allowed).toBe(true);
				expect(await exec.count({ context: ctx })).toBe(2n);
				omit = false;
			}
		}
		const present = await resolve({ ...linked, operator: "exists" })();
		const check = createAuthorizer(present.policy).bind(present.binding);
		const point = (facts: Record<string, boolean>) =>
			check.check({
				permission: "document:read",
				resource: trustedResource(
					{ type: "document", id: "1" },
					[{ type: "project", id: "a" }],
					facts,
				),
			}).allowed;
		expect(point({ linked: false })).toBe(true);
		expect(point({})).toBe(false);
		// Replace the executor's correlated existence test with the same
		// qualifying rows joined to the root. Both matches now count.
		let duplicate = false;
		const multiplying = instrument(pool, async (sql, client, send, values) => {
			if (!duplicate || !sql.startsWith("SELECT count(*)")) return send();
			const query = sql.match(/EXISTS \((SELECT 1 FROM .*? AS e0 WHERE .*?)\) AND \(\(/)?.[1];
			if (!query) throw Error("missing relationship predicate");
			const altered = sql
				.replace(`EXISTS (${query})`, "TRUE")
				.replace(" AS r WHERE ", ` AS r JOIN LATERAL (${query}) AS hits ON TRUE WHERE `);
			return client.query({ text: altered, values, rowMode: "array" });
		});
		const counted = await register({
			...options(s),
			pool: multiplying.pool,
			resolve: resolve(),
			mode: "database",
			strategy: "domain",
		});
		expect(await counted.count({ context: ctx })).toBe(1n);
		duplicate = true;
		expect(await counted.count({ context: ctx })).toBe(2n);
		const unused = await register({
			...options(s),
			pool,
			resolve: async (lease) => ({
				policy: present.policy,
				binding: { subject: lease.context.actor, assignments: [] },
			}),
		});
		for (const id of ["042", "9223372036854775808", "-9223372036854775809"])
			await expect(unused.checkKey({ ...ctx, actor: { type: "user", id } }, "9")).rejects.toThrow(
				"AUTHORITY_INVALID",
			);
	},
);

postgres(
	"a shared table keeps private aliases and observes right-hand booleans independently",
	async ({ schema, pool, admin }) => {
		await admin.query(`${ddl};alter table documents add b2 boolean not null;alter table documents add ready boolean not null;
 insert into documents values('a',1,true,true),('a',2,false,true),('a',3,true,false)`);
		const self: RelationshipFact = {
			schema,
			table: "documents",
			tenant,
			fact: "linked",
			left: key,
			leftValue: { from: "key" },
			terms: [{ column: col("ready", "boolean"), values: [true] }],
			coverage: "authoritative-table",
		};
		const input = {
			...options({
				...source(schema, self),
				facts: [{ fact: "visible", value: col("b2", "boolean") }],
			}),
			pool,
			resolve: resolve({
				fact: "resource.visible",
				operator: "equals",
				value: { fact: "resource.linked" },
			}),
			authorityTables: [{ schema, table: "documents", name: "docs", tenant, columns: [key] }],
		};
		for (const exec of [
			await register(input),
			await register({ ...input, mode: "database", strategy: "domain" }),
			await register({ ...input, mode: "database", strategy: "occurring" }),
		]) {
			expect(await exec.pageWithTotal(q)).toMatchObject({ page: { keys: ["1"] }, total: 1n });
		}
		await admin.query("alter table documents drop column ready");
		await expect(register(input)).rejects.toThrow("SOURCE_INVALID");
	},
);

postgres(
	"distinct readiness and text endpoint checks share one tenant-bound statement",
	async ({ schema, admin, pool }) => {
		await admin.query(`${ddl};
 create table coverage_two(tenant text primary key,ready boolean not null);
 create table links(tenant text not null,person text not null);
 create table links_two(tenant text not null,person text not null);
 insert into coverage values ('a',true);
 insert into coverage_two values ('a',true);
 insert into links values ('a','42'),('b','');
 insert into links_two values ('a','42')`);
		const relationships = ["", "_two"].map(
			(suffix) =>
				({
					schema,
					table: `links${suffix}`,
					tenant,
					fact: `linked${suffix}`,
					left: col("person"),
					leftValue: { from: "actor", type: "user" },
					coverage: { schema, table: `coverage${suffix}`, tenant, ready: "ready" },
				}) as const,
		);
		let fault = "";
		const driver = instrument(pool, async (sql, _client, send, binds) => {
			if (!sql.includes('."coverage" WHERE ')) return send();
			expect(binds).toEqual(["a"]);
			expect(sql).toContain('."coverage_two" WHERE ');
			expect(sql).toContain('."links" WHERE ');
			expect(sql).toContain('."links_two" WHERE ');
			if (fault === "driver") throw Error("failed check");
			const result = await send();
			if (fault === "empty") {
				result.rows = [];
				result.rowCount = 0;
			}
			if (fault === "bad") result.rows[0][0] = "unknown";
			return result;
		});
		const executor = await register({
			...options({ ...source(schema), relationships }),
			pool: driver.pool,
			resolve: resolve(),
		});
		const before = driver.log.length;
		expect(await executor.checkKey(ctx, "9")).toBeNull();
		// One operation: preamble, catalog, relationship checks, point lookup, commit.
		expect(driver.log.slice(before)).toHaveLength(5);
		await admin.query("update coverage_two set ready=false; update links_two set person=''");
		await expect(executor.checkKey(ctx, "9")).rejects.toThrow("AUTHORITY_INVALID");
		await admin.query("update coverage_two set ready=true");
		await expect(executor.checkKey(ctx, "9")).rejects.toThrow("RESOURCE_INVALID");
		for (fault of ["bad", "empty", "driver"])
			await expect(executor.checkKey(ctx, "9")).rejects.toThrow("TRANSACTION_FAILED");
	},
);
