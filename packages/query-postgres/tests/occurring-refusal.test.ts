import { expect, test } from "bun:test";
import type { PolicyCondition, BindInput } from "@rolebook/core";
import { compareTuples } from "../src/axes.js";
import { registerDatabase } from "../src/lease.js";
import { observations, validity } from "../src/observations.js";
import { occurring } from "../src/occurring.js";
import { captureRequest } from "../src/request.js";
import { col, options, simple } from "./fixtures.js";
import { context, authority, instrument } from "./lease-fixtures.js";
import { discover, parentAuthority } from "./occurring-fixtures.js";
import { postgres } from "./postgres.js";

const mode = { mode: "database", strategy: "occurring" } as const;
const resume = { context, size: 1, after: { key: "999", values: [] } };
test("database descriptor rejects extraneous budgets and invalid equality facts before checkout", async () => {
	const input = {
		...options({
			...simple("app"),
			facts: [
				{ fact: "owner", value: col("x") },
				{ fact: "flag", value: col("b", "boolean") },
			],
		}),
		...mode,
	};
	for (const bad of [
		{ scanBudget: 1 },
		...[[1], null, ["owner", "owner"], ["absent"], ["flag"], "owner"].map((equalityFacts) => ({
			equalityFacts,
		})),
	]) {
		await expect(registerDatabase({ ...input, ...bad } as typeof input)).rejects.toThrow(
			"SOURCE_INVALID",
		);
	}
});

test("observation binds reuse typed slots and guard the PostgreSQL limit", () => {
	const axis = { kind: "scope" as const, depth: 0, column: col("x"), names: ["shared"] };
	const values = Array<string>(65534).fill("a");
	expect(observations({ axes: [axis, axis], pairs: [] }, {}, values)[1]).toContain("$65535");
	expect(() => observations({ axes: [axis], pairs: [] }, {}, values)).toThrow("PLAN_UNSUPPORTED");
});

postgres(
	"class boundary: 256 denied classes, 257 before resume, static validity and empty U",
	async ({ schema, pool, admin }) => {
		const facts = Array.from({ length: 9 }, (_, i) => ({
			fact: `b${i}`,
			value: col(`b${i}`, "boolean"),
		}));
		const driver = instrument(pool);
		await admin.query(`create table documents as select 'a'::text as tenant,i as doc,1 as parent,${facts.map(({ fact }, i) => `(i & ${1 << i})<>0 as ${fact}`).join(",")} from generate_series(0,256)i;
 alter table documents alter tenant set not null,alter parent set not null,add primary key(doc)`);
		let bits = 8;
		const run = await registerDatabase({
			...options({
				...simple(schema),
				key: col("doc", "int4"),
				ancestors: [{ type: "project", id: col("parent", "int4") }],
				facts,
			}),
			...mode,
			pool: driver.pool,
			resolve: async () =>
				parentAuthority(
					{
						all: facts
							.slice(0, bits)
							.map((f) => ({ fact: `resource.${f.fact}`, operator: "exists" })),
					},
					"deny",
					"document",
					"project",
					"1",
				),
		});
		const result = await discover(run, resume);
		expect(result.classes).toHaveLength(256);
		expect(result.classes.every((c) => c.decision.code === "EXPLICIT_DENY")).toBe(true);
		expect(driver.log.some((sql) => sql.includes("bool_and"))).toBe(false);
		bits = 9;
		await expect(discover(run, resume)).rejects.toThrow("PLAN_UNSUPPORTED");
		await admin.query("truncate documents");
		expect((await discover(run)).classes).toEqual([]);
	},
);

postgres(
	"dynamic whole-U proof precedes overflow and ignores seek, denials, masked garbage and other tenants",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text not null,doc int primary key,parent text not null,x text,unread text constraint rolebook_valid check(char_length(unread)<=600),p boolean not null,keep boolean);
 insert into documents select 'a',i,'p',i::text,repeat('😀',256),true,true from generate_series(1,256)i;
 insert into documents values('a',257,'p','1',repeat('😀',257),false,true),('a',258,'p','1',repeat('😀',257),true,false),('b',259,'','1',repeat('😀',257),true,true);
 alter table documents add check(octet_length(unread)<=512) not valid`);
		const source = {
			...simple(schema),
			key: col("doc", "int4"),
			ancestors: [{ type: "project", id: col("parent") }],
			facts: [
				{ fact: "x", value: col("x") },
				{ fact: "ignored", value: col("unread"), present: "p" },
			],
			observable: [{ name: "keep", column: col("keep", "boolean") }],
		};
		const run = await registerDatabase({
			...options(source),
			...mode,
			pool,
			resolve: async () => parentAuthority({ fact: "resource.x", operator: "exists" }, "deny"),
		});
		const request = { ...resume, where: [{ column: "keep", equals: true }] };
		expect((await discover(run, request)).classes).toHaveLength(256);
		await expect(discover(run)).rejects.toThrow("RESOURCE_INVALID");
		await admin.query(
			"alter table documents drop constraint documents_unread_check;update documents set x='257' where doc=257",
		);
		await expect(discover(run, request)).rejects.toThrow("PLAN_UNSUPPORTED");
		await admin.query("insert into documents values('a',300,'p','300',repeat('😀',257),true,true)");
		await expect(discover(run, request)).rejects.toThrow("RESOURCE_INVALID");
		await admin.query(
			"delete from documents where doc=300;update documents set unread=repeat('😀',257) where doc=1",
		);
		await expect(discover(run, request)).rejects.toThrow("RESOURCE_INVALID");
		await admin.query("update documents set unread=null,parent='' where doc=1");
		await expect(discover(run, request)).rejects.toThrow("RESOURCE_INVALID");
		await admin.query("delete from documents where tenant='a'");
		expect((await discover(run)).classes).toEqual([]);
	},
);

postgres(
	"zero axes validate the entire universe even without applicable assignments",
	async ({ schema, pool, admin }) => {
		await admin.query(
			"create table documents(tenant text not null,doc text primary key);insert into documents values('a','1'),('a','2')",
		);
		const run = await registerDatabase({
			...options(simple(schema)),
			...mode,
			pool,
			resolve: async () => authority(),
		});
		expect((await discover(run)).classes.map((c) => [c.key, c.tuple, c.decision.code])).toEqual([
			["1", [], "NOT_GRANTED"],
		]);
		await admin.query("insert into documents values('a',repeat('😀',65))");
		await expect(discover(run)).rejects.toThrow("RESOURCE_INVALID");
		await admin.query("delete from documents;insert into documents values('a','')");
		await expect(discover(run)).rejects.toThrow("RESOURCE_INVALID");
	},
);

postgres(
	"unsupported operators, dynamic mappings and recursive resources refuse before data SQL",
	async ({ schema, admin, pool }) => {
		await admin.query(
			"create table documents(tenant text not null,doc int primary key,parent text not null,x text,j jsonb,nullable text)",
		);
		const source = {
			...simple(schema),
			key: col("doc", "int4"),
			ancestors: [{ type: "project", id: col("parent") }],
			facts: [{ fact: "x", value: col("x") }],
		};
		const driver = instrument(pool);
		let where: PolicyCondition = { fact: "resource.x", operator: "exists" };
		const base = {
			...options(source),
			...mode,
			pool: driver.pool,
			resolve: async () => parentAuthority(where),
		};
		const run = await registerDatabase(base);
		const cases: PolicyCondition[] = [
			{ fact: "resource.id", operator: "exists" },
			{ fact: "subject.id", operator: "equals", value: { fact: "resource.x.child" } },
			{ fact: "resource.x", operator: "startsWith", value: "s" },
			{ fact: "resource.x", operator: "endsWith", value: "s" },
			{ fact: "subject.id", operator: "startsWith", value: "u" },
			{ fact: "resource.x", operator: "containsAll", value: ["u"] },
			{ fact: "resource.x", operator: "contains", value: "u" },
			{ fact: "resource.x", operator: "sizeEquals", value: 1 },
			{ fact: "resource.x", operator: "greaterThan", value: 3 },
			{ fact: "resource.x", operator: "greaterThanOrEqual", value: 3 },
			{ fact: "resource.x", operator: "lessThan", value: 3 },
			{ fact: "resource.x", operator: "lessThanOrEqual", value: 3 },
		];
		for (const c of cases) {
			where = { any: [{ fact: "subject.id", operator: "exists" }, c] };
			await expect(discover(run)).rejects.toThrow("PLAN_UNSUPPORTED");
		}
		where = { fact: "resource.x", operator: "exists" };
		for (const variant of [
			{ ...source, ancestors: { jsonb: "j" } },
			{ ...source, facts: [{ fact: "j", value: col("j", "jsonb") }] },
		]) {
			const unsupported = await registerDatabase({ ...base, source: variant });
			await expect(discover(unsupported)).rejects.toThrow("PLAN_UNSUPPORTED");
			await expect(unsupported(context, async (snapshot) => validity(snapshot))).rejects.toThrow(
				"PLAN_UNSUPPORTED",
			);
		}
		const recursive = await registerDatabase({
			...base,
			resolve: async () => {
				const { binding, policy } = parentAuthority(where);
				return {
					binding,
					policy: {
						...policy,
						resources: { ...policy.resources, project: { actions: ["read"], recursive: true } },
					},
				};
			},
		});
		await expect(discover(recursive)).rejects.toThrow("PLAN_UNSUPPORTED");
		await expect(
			registerDatabase({
				...base,
				source: { ...source, ancestors: [{ type: "project", id: col("nullable") }] },
			}),
		).rejects.toThrow("SOURCE_INVALID");
		const wrong = await registerDatabase({ ...base, source: { ...source, ancestors: [] } });
		await expect(discover(wrong)).rejects.toThrow("AUTHORITY_INVALID");
		expect(driver.log.filter((s) => s.startsWith("WITH u AS") || s.startsWith("SELECT "))).toEqual(
			[],
		);
	},
);

postgres(
	"witness mismatch, disappearance and driver failure are terminal",
	async ({ schema, admin, pool }) => {
		await admin.query(
			"create table documents(tenant text not null,doc int primary key,parent text not null,x text,p boolean not null);insert into documents values('a',1,'p','x',true)",
		);
		let fault = "tag";
		const driver = instrument(pool, async (sql, _client, send) => {
			const response = await send();
			if (sql.startsWith("WITH u AS")) {
				if (fault === "driver") throw Error("database error");
				if (fault === "hit") response.rows[0][1] = null;
				if (fault === "key") response.rows[0][2] = "01";
				if (fault === "tag") response.rows[0][4] = "0";
				if (fault === "payload") response.rows[0][5] = "unexpected";
			}
			if (sql.startsWith("SELECT ") && fault === "cast")
				throw Object.assign(Error("numeric value out of range"), { code: "22003" });
			if (sql.startsWith("SELECT ") && fault === "missing") {
				response.rows = [];
				response.rowCount = 0;
			}
			return response;
		});
		const run = await registerDatabase({
			...options({
				...simple(schema),
				key: col("doc", "int4"),
				ancestors: [{ type: "project", id: col("parent") }],
				facts: [{ fact: "x", value: col("x"), present: "p" }],
			}),
			...mode,
			pool: driver.pool,
			resolve: async () => parentAuthority({ fact: "resource.x", operator: "exists" }),
		});
		for (fault of ["tag", "payload", "missing", "hit", "key"])
			await expect(discover(run)).rejects.toThrow("RESOURCE_INVALID");
		for (fault of ["driver", "cast"])
			await expect(discover(run)).rejects.toThrow("TRANSACTION_FAILED");
		expect(driver.log.filter((s) => s.startsWith("WITH u AS"))).toHaveLength(7);
	},
);

postgres(
	"capture once, exact own data, Core-sized assignments, no authority split or sanitization",
	async ({ schema, pool, admin }) => {
		await admin.query(
			"create table documents(tenant text not null,doc int primary key,parent text not null,x text);insert into documents values('a',1,'p','owner')",
		);
		const where: PolicyCondition = {
			fact: "resource.x",
			operator: "oneOf",
			value: { fact: "context.list" },
		};
		const original = parentAuthority(where);
		const list = ["owner"];
		const assignments = Array.from({ length: 180 }, (_, i) => ({
			role: "reader",
			subject: context.actor,
			scope: {
				resource: { type: "project", id: i === 0 ? "p" : String(i) },
				appliesTo: "descendants" as const,
			},
		}));
		let binding: BindInput = { ...original.binding, assignments, context: { list } };
		const names = ["x"];
		const registration = registerDatabase({
			...options({
				...simple(schema),
				key: col("doc", "int4"),
				ancestors: [{ type: "project", id: col("parent") }],
				facts: [{ fact: "x", value: col("x") }],
			}),
			...mode,
			pool,
			equalityFacts: names,
			resolve: async () => ({ policy: original.policy, binding }),
		});
		names.length = 0;
		const run = await registration;
		const result = await run(context, async (snapshot) => {
			list[0] = "changed";
			assignments.length = 0;
			expect(Object.isFrozen(snapshot.analysisInput?.binding.context?.list)).toBe(true);
			return occurring(snapshot, captureRequest(run.source, run.major, { context }, false).request);
		});
		expect(result.plan.axes[1]?.names).toEqual(["owner"]);
		expect(result.classes[0]?.decision.allowed).toBe(true);
		const good = original.binding;
		for (const bad of [
			{ assignments: undefined },
			{ assignments: [null] },
			{ extra: 1 },
			{ context: { x: new Array(1) } },
			{ context: { x: Array(129).fill(1) } },
			{ context: { x: new Date() } },
			{ context: { x: undefined } },
			{ context: { [Symbol()]: true } },
			{ context: new Proxy({}, {}) },
			{ context: Object.defineProperty({}, "hidden", { value: true }) },
			{
				context: {
					get hidden() {
						throw Error("getter");
					},
				},
			},
			{ principals: [context.actor] },
		]) {
			binding = { ...good, ...bad } as BindInput;
			await expect(discover(run)).rejects.toThrow("AUTHORITY_INVALID");
		}
	},
);

postgres(
	"partitioned discovery and hydration respect forced RLS and dynamic varchar and ancestor bounds",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text not null, doc int not null, parent text not null, title varchar(600), primary key(tenant,doc)) partition by list(tenant);
 create table da partition of documents for values in ('a');
 create table db partition of documents default;
 insert into documents values ('a',1,repeat('界',128),repeat('界',512)),('b',1,'p',repeat('界',513));
 alter table documents enable row level security;
 alter table documents force row level security;
 create policy tenant_only on documents using (tenant=current_setting('app.tenant_id'))`);
		const run = await registerDatabase({
			...options({
				...simple(schema),
				key: col("doc", "int4"),
				ancestors: [{ type: "project", id: col("parent") }],
				facts: [{ fact: "title", value: col("title") }],
			}),
			...mode,
			pool,
			resolve: async () =>
				parentAuthority(
					{ fact: "resource.title", operator: "exists" },
					"allow",
					"document",
					"project",
					"界".repeat(128),
				),
		});
		const result = await discover(run);
		expect(result.classes.map((c) => [c.key, c.decision.code])).toEqual([["1", "ALLOWED"]]);
		const other = { context: { ...context, tenant: "b" }, size: 1 };
		await expect(discover(run, other)).rejects.toThrow("RESOURCE_INVALID");
		await admin.query("update db set title='ok', parent=repeat('界',129)");
		await expect(discover(run, other)).rejects.toThrow("RESOURCE_INVALID");
		await admin.query("update db set parent='p'");
		expect((await discover(run, other)).classes[0]?.decision.code).toBe("NOT_GRANTED");
		await admin.query("alter table documents detach partition db");
		await expect(discover(run)).rejects.toThrow("SOURCE_CHANGED");
	},
);

test("wire tuple order preserves component boundaries, nulls and UTF-16 order", () => {
	expect(compareTuples([], [])).toBe(0);
	expect(compareTuples(["1", null], ["1", null])).toBe(0);
	expect(compareTuples(["1", null], ["1", ""])).toBe(-1);
	expect(compareTuples(["1", ""], ["1", null])).toBe(1);
	expect(compareTuples(["a,b", "c"], ["a", "b,c"])).toBe(1);
	expect(compareTuples(["😀"], ["\uE000"])).toBe(-1);
});

postgres(
	"class order follows the observation tuple regardless of hydration row order",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text not null,doc int primary key,parent text not null,x text);
 insert into documents values ('a',1,'p','z'), ('a',2,'p',null), ('a',3,'p','a')`);
		let reverse = false;
		const driver = instrument(pool, async (sql, _client, send) => {
			const result = await send();
			if (reverse && sql.startsWith("SELECT ")) result.rows.reverse();
			return result;
		});
		const run = await registerDatabase({
			...options({
				...simple(schema),
				key: col("doc", "int4"),
				ancestors: [{ type: "project", id: col("parent") }],
				facts: [{ fact: "x", value: col("x") }],
			}),
			...mode,
			pool: driver.pool,
			resolve: async () => parentAuthority({ fact: "resource.x", operator: "exists" }),
		});
		for (reverse of [false, true])
			expect((await discover(run)).classes.map((c) => c.key)).toEqual(["2", "3", "1"]);
	},
);
