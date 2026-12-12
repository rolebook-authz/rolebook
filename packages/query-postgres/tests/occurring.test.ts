import { expect } from "bun:test";
import {
	createAuthorizer,
	trustedResource,
	type PolicyCondition,
	type RolebookPolicy,
	type BindInput,
} from "@rolebook/core";
import { registerChecked } from "../src/checked.js";
import { registerQuerySource } from "../src/index.js";
import { registerDatabase } from "../src/lease.js";
import { simple, options, col } from "./fixtures.js";
import { context } from "./lease-fixtures.js";
import { differential, discover, parentAuthority } from "./occurring-fixtures.js";
import { postgres } from "./postgres.js";

for (const type of ["document", "ticket"]) {
	postgres(
		`axis-truth-table: ${type} two-sided presence, enum, boolean, missing and mixed operands`,
		async ({ schema, pool, admin }) => {
			const parent = type === "document" ? "project" : "queue";
			const table = `${type}s`;
			await admin.query(`create type shade as enum ('red','blue');create table ${table}(tenant text not null,doc int primary key,parent text not null check(parent='p'), x boolean,y boolean,a shade,b shade,px boolean not null,py boolean not null);
 insert into ${table} select 'a',i*4+j,'p',case when i=1 then null else i=3 end,case when j=1 then null else j=3 end,
 (array['red',null,'red','blue'])[i+1]::shade,(array['blue',null,'red','blue'])[j+1]::shade,i<>0,j<>0 from generate_series(0,3)i,generate_series(0,3)j`);
			const points = Array.from({ length: 16 }, (_, n) => {
				const l = Math.floor(n / 4),
					r = n % 4;
				return trustedResource({ type, id: String(n) }, [{ type: parent, id: "p" }], {
					...(l ? { x: [false, null, false, true][l], a: ["", null, "red", "blue"][l] } : {}),
					...(r ? { y: [false, null, false, true][r], b: ["", null, "red", "blue"][r] } : {}),
				});
			});
			let where: PolicyCondition = { fact: "resource.x", operator: "exists" },
				effect: "allow" | "deny" = "allow";
			const run = await registerDatabase({
				...options({
					...simple(schema),
					name: table,
					type,
					table,
					permission: `${type}:read`,
					key: col("doc", "int4"),
					ancestors: [{ type: parent, id: col("parent") }],
					facts: ["x", "y", "a", "b"].map((f) => ({
						fact: f,
						value: col(f, "xy".includes(f) ? "boolean" : "enum"),
						present: "xa".includes(f) ? "px" : "py",
					})),
				}),
				mode: "database",
				strategy: "occurring",
				pool,
				resolve: async () => parentAuthority(where, effect, type, parent),
			});
			for (const [fact, rhs] of [
				["resource.x", "resource.y"],
				["resource.a", "resource.b"],
			] as const) {
				const cases: PolicyCondition[] = [
					{ fact, operator: "exists" },
					{ fact, operator: "exists", value: false },
					{ fact, operator: "exists", value: true },
				];
				for (const operator of ["equals", "notEquals", "oneOf", "noneOf"] as const) {
					for (const path of [
						rhs,
						"context.mixed",
						"context.bad",
						"context.empty",
						"resource.absent",
					] as const)
						cases.push({ operator, fact, value: { fact: path } });
					cases.push({
						operator,
						fact,
						value: operator === "equals" || operator === "notEquals" ? null : [null, false, "blue"],
					});
				}
				cases.push({
					all: [
						{
							any: [
								{ fact, operator: "exists", value: false },
								{ fact, operator: "equals", value: { fact: rhs } },
							],
						},
						{ none: [{ not: { fact: rhs, operator: "exists" } }] },
					],
				});
				for (where of cases)
					for (effect of ["allow", "deny"] as const) {
						await differential(run, points, parentAuthority(where, effect, type, parent), "both");
					}
			}
		},
	);
}

postgres(
	"overlapping identity pairs compress 1,000 values without losing null, missing or noncanonical identities",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text not null,doc int not null,project text not null,x int,y text,z text,p boolean not null,primary key(tenant,doc));
 insert into documents select 'a',i,'p',i,case when i=7 then '07' when i%2=0 then i::text else (i+1)::text end,case when i%3=0 then i::text else (i+1)::text end,true from generate_series(1,1000)i;
 insert into documents values('a',1001,'p',null,null,null,true),('a',1002,'p',2,repeat('x',10000),'2',false),('b',1,'p',2,repeat('x',900),'2',true)`);
		const { rows } = await admin.query(
			"select doc,x,y,z,p from documents where tenant='a' order by doc",
		);
		const points = rows.map(({ doc, x, y, z, p }) =>
			trustedResource({ type: "document", id: String(doc) }, [{ type: "project", id: "p" }], {
				x: x === null ? null : String(x),
				...(p ? { y } : {}),
				z,
			}),
		);
		const source = {
			...simple(schema),
			key: col("doc", "int4"),
			ancestors: [{ type: "project", id: col("project") }],
			facts: [
				{ fact: "x", value: col("x", "int4"), as: "id" as const },
				{ fact: "y", value: col("y"), present: "p" },
				{ fact: "z", value: col("z") },
			],
		};
		const where: PolicyCondition = {
			any: [
				{
					all: [
						{ fact: "resource.x", operator: "equals", value: { fact: "resource.y" } },
						{ fact: "resource.z", operator: "notEquals", value: { fact: "resource.y" } },
					],
				},
				{
					all: [
						{ fact: "resource.y", operator: "equals", value: { fact: "resource.x" } },
						{ fact: "resource.x", operator: "equals", value: { fact: "resource.z" } },
					],
				},
				{ fact: "resource.y", operator: "oneOf", value: { fact: "context.mixed" } },
				{ fact: "resource.x", operator: "equals", value: "01" },
				{ fact: "resource.y", operator: "equals", value: "07" },
			],
		};
		const input = { ...options(source), pool, resolve: async () => parentAuthority(where) };
		const checked = await registerChecked(input);
		const compressed = await registerDatabase({
			...input,
			mode: "database",
			strategy: "occurring",
			equalityFacts: ["y", "z", "x"],
		});
		const result = await differential(compressed, points, parentAuthority(where), true);
		expect(result.plan.pairs.map(([a, b]) => [a.fact, b.fact])).toEqual([
			["x", "y"],
			["x", "z"],
			["y", "z"],
		]);
		expect(result.classes.length).toBeLessThan(12);
		expect(await checked.count({ context })).toBe(502n);
		const exact = await registerDatabase({ ...input, mode: "database", strategy: "occurring" });
		await expect(discover(exact)).rejects.toThrow("PLAN_UNSUPPORTED");
		await admin.query("delete from documents where doc>50");
		await differential(exact, points.slice(0, 50), parentAuthority(where), true);
	},
);

postgres(
	"scope-partition: direct and two ancestor depths, team field deny, inheritance, self and correlated owner",
	async ({ schema, admin, pool }) => {
		await admin.query(`create table documents(tenant text not null,doc text primary key check(octet_length(doc) between 1 and 128),project text not null check(project in ('same','other')),org text not null check(org in ('same','other')),owner text check(owner in ('u','n')));
 insert into documents select 'a',i::text,case when i%2=0 then 'same' else 'other' end,case when i%3=0 then 'same' else 'other' end,case when i%5=0 then 'u' else 'n' end from generate_series(1,30)i`);
		const source = {
			...simple(schema),
			ancestors: [
				{ type: "project", id: col("project") },
				{ type: "org", id: col("org") },
			],
			facts: [
				{ fact: "owner", value: col("owner") },
				{ fact: "copy", value: col("owner") },
			],
		};
		const permission = "document:read";
		const policy: RolebookPolicy = {
			resources: {
				document: { actions: ["read"], parent: "project" },
				project: { actions: ["read"], parent: "org" },
				org: { actions: ["read"] },
			},
			roles: {
				direct: { scope: "document", rules: [{ permission, effect: "allow" }] },
				base: {
					scope: "org",
					rules: [
						{
							permission: "document:*",
							effect: "allow",
							where: {
								all: [
									{ fact: "subject.id", operator: "equals", value: { fact: "resource.owner" } },
									{ fact: "resource.owner", operator: "equals", value: { fact: "resource.copy" } },
								],
							},
						},
					],
				},
				reader: { scope: "org", inherits: ["base"], rules: [] },
				block: { scope: "project", rules: [{ permission, effect: "deny", fields: ["title"] }] },
			},
		};
		const team = { type: "team", id: "t" };
		const binding: BindInput = {
			subject: context.actor,
			principals: [team],
			assignments: [
				...["1", "2", "4"].map((id) => ({
					role: "direct",
					subject: context.actor,
					scope: { resource: { type: "document", id }, appliesTo: "self" as const },
				})),
				...["base", "reader"].map((role) => ({
					role,
					subject: context.actor,
					scope: { resource: { type: "org", id: "same" }, appliesTo: "descendants" as const },
				})),
				{
					role: "block",
					subject: team,
					scope: { resource: { type: "project", id: "same" }, appliesTo: "descendants" },
				},
				{
					role: "block",
					subject: team,
					scope: { resource: { type: "project", id: "other" }, appliesTo: "self" },
				},
			],
		};
		const run = await registerDatabase({
			...options(source),
			pool,
			mode: "database",
			strategy: "occurring",
			equalityFacts: ["copy", "owner"],
			resolve: async () => ({ policy, binding }),
		});
		const points = (await admin.query("select * from documents order by doc")).rows.map((r) =>
			trustedResource(
				{ type: "document", id: r.doc },
				[
					{ type: "project", id: r.project },
					{ type: "org", id: r.org },
				],
				{ owner: r.owner, copy: r.owner },
			),
		);
		const result = await differential(run, points, { policy, binding }, "both");
		expect(result.plan.axes.map((a) => a.names)).toEqual([
			["1", "2", "4"],
			["same"],
			["same"],
			[],
			["u"],
		]);
		expect(result.classes.some((c) => c.key === "2" && c.decision.code === "EXPLICIT_DENY")).toBe(
			true,
		);
	},
);

postgres(
	"owner partition: fixed operands in both directions, UUID case, decimal extrema and finite labels",
	async ({ schema, pool, admin }) => {
		const uuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const min = "-9223372036854775808",
			max = "9223372036854775807";
		await admin.query(`create table documents(tenant text not null,doc uuid primary key,parent uuid not null,uid uuid,n bigint,i int,owner varchar(100),kind text check(kind in ('','a','b')),p boolean not null);
 insert into documents select 'a',md5(row(j,k,flag)::text)::uuid,'${uuid}',
 (array['${uuid}',null,md5('other'),md5('x')])[j]::uuid,
 (array['${min}','${max}','7',null])[j]::bigint,
 (array['-2147483648','2147483647','7',null])[j]::int,
 (array['u','owner','document','é','é','',null,'07'])[k],(array['','a','b',null])[j],flag
 from generate_series(1,4)j,generate_series(1,8)k,(values(true),(false))as flags(flag)
 `);
		const points = (
			await admin.query(
				"select doc,parent,uid,n::text,i::text,owner,kind,p from documents order by doc",
			)
		).rows.map(({ doc, uid, n, i, owner, kind, p }) =>
			trustedResource({ type: "document", id: doc }, [{ type: "project", id: uuid }], {
				...(p ? { uid, n, i, owner } : {}),
				kind,
			}),
		);
		const source = {
			...simple(schema),
			key: col("doc", "uuid"),
			ancestors: [{ type: "project", id: col("parent", "uuid") }],
			facts: [
				{ fact: "owner", value: col("owner"), present: "p" },
				{ fact: "uid", value: col("uid", "uuid"), present: "p" },
				{ fact: "i", value: col("i", "int4"), as: "id" as const, present: "p" },
				{ fact: "n", value: col("n", "int8"), as: "id" as const, present: "p" },
				{ fact: "kind", value: col("kind") },
			],
		};
		const where: PolicyCondition = {
			any: [
				{ fact: "subject.id", operator: "equals", value: { fact: "resource.owner" } },
				{ fact: "resource.owner", operator: "notEquals", value: { fact: "subject.nested.name" } },
				{ fact: "resource.type", operator: "equals", value: { fact: "resource.owner" } },
				{
					fact: "resource.owner",
					operator: "oneOf",
					value: ["é", "", null, "u", "u", "\u0000", "\ud800"],
				},
				{ fact: "resource.owner", operator: "noneOf", value: { fact: "context.missing" } },
				{ fact: "resource.owner", operator: "oneOf", value: { fact: "context.bad" } },
				{ fact: "resource.owner", operator: "equals", value: { fact: "subject.id.child" } },
				{ fact: "resource.owner", operator: "oneOf", value: { fact: "context.empty" } },
				{ fact: "resource.uid", operator: "equals", value: uuid.toUpperCase() },
				{ fact: "resource.uid", operator: "equals", value: uuid },
				{ fact: "resource.uid", operator: "exists", value: false },
				{ fact: "resource.kind", operator: "oneOf", value: ["z", "a", ""] },
				{
					fact: "resource.i",
					operator: "noneOf",
					value: ["-2147483648", "2147483647", "2147483648", "07", 7, null],
				},
				{
					fact: "resource.n",
					operator: "oneOf",
					value: [min, max, "9223372036854775808", "-9223372036854775809", "-0", 7, null],
				},
				{ fact: "resource.n", operator: "equals", value: { fact: "context.bad" } },
				{ fact: "resource.n", operator: "equals", value: { fact: "resource.i" } },
			],
		};
		let condition: PolicyCondition = where;
		const authority = () => {
			const a = parentAuthority(condition, "deny", "document", "project", uuid);
			return {
				...a,
				binding: {
					...a.binding,
					assignments: [
						...a.binding.assignments,
						...parentAuthority(condition, "deny", "document", "project", uuid.toUpperCase()).binding
							.assignments,
					],
				},
			};
		};
		const input = {
			...options(source),
			pool,
			mode: "database" as const,
			strategy: "occurring" as const,
			resolve: async () => authority(),
		};
		const run = await registerDatabase({
			...input,
			equalityFacts: ["owner", "n", "uid", "i", "kind"],
		});
		const result = await differential(run, points, authority(), true);
		expect(result.plan.axes.map((a) => a.names)).toEqual([
			[uuid],
			["-2147483648", "2147483647"],
			["", "a"],
			[min, max],
			["", "document", "owner", "u", "é"],
			[uuid],
		]);
		const exact = await registerDatabase(input);
		await differential(exact, points, authority(), true);
		const checked = await registerChecked({ ...options(source), pool, resolve: input.resolve });
		// In isolation each leaf can affect the decision, even when the composite
		// condition above would short-circuit before reaching it.
		for (condition of where.any) {
			const compressed = await differential(
				run,
				points,
				authority(),
				condition === where.any.at(-1) ? true : "both",
			);
			const individual = await differential(exact, points, authority(), true);
			expect(compressed.classes.length).toBeLessThanOrEqual(individual.classes.length);
			const expected = createAuthorizer(authority().policy).bind(authority().binding);
			const grants = points
				.filter((resource) => expected.check({ permission: "document:read", resource }).allowed)
				.map((r) => r.ref.id);
			const page = await checked.pageWithTotal({ context, size: 100 });
			expect(page.page.keys).toEqual(grants);
			expect(page.total).toBe(BigInt(grants.length));
		}
	},
);

postgres(
	"mixed pair uses retain exact axes when a dynamic RHS requires them",
	async ({ schema, pool, admin }) => {
		await admin.query(
			`create table documents(tenant text not null,doc int primary key,parent int not null,x text,y text);insert into documents values('a',1,1,'a','a'),('a',2,1,'b','b'),('a',3,1,'a','b')`,
		);
		const source = {
			...simple(schema),
			key: col("doc", "int4"),
			ancestors: [{ type: "project", id: col("parent", "int4") }],
			facts: ["x", "y"].map((fact) => ({ fact, value: col(fact) })),
		};
		const where: PolicyCondition = {
			any: [
				{ fact: "resource.x", operator: "oneOf", value: { fact: "resource.y" } },
				{ fact: "resource.y", operator: "equals", value: { fact: "resource.x" } },
			],
		};
		const points = (await admin.query("select doc,x,y from documents order by doc")).rows.map(
			({ doc, x, y }) =>
				trustedResource({ type: "document", id: String(doc) }, [{ type: "project", id: "1" }], {
					x,
					y,
				}),
		);
		for (const equalityFacts of [["x", "y"], ["x"]]) {
			const run = await registerDatabase({
				...options(source),
				pool,
				mode: "database",
				strategy: "occurring",
				equalityFacts,
				resolve: async () => parentAuthority(where, "allow", "document", "project", "1"),
			});
			const result = await differential(
				run,
				points,
				parentAuthority(where, "allow", "document", "project", "1"),
			);
			expect(result.plan.axes.map((a) => a.kind)).toEqual(["scope", "exact", "exact"]);
			expect(result.plan.pairs).toHaveLength(equalityFacts.length - 1);
		}
	},
);

postgres(
	"packed observations exceed PostgreSQL's target-list width without losing pair order",
	async ({ schema, pool, admin }) => {
		await admin.query(
			"create table documents(tenant text not null,doc int primary key,parent int not null,x text,y text);insert into documents values('a',1,1,'v','v'),('a',2,1,'v','w')",
		);
		const names = Array.from({ length: 60 }, (_, i) => `v${i}`);
		const source = {
			...simple(schema),
			key: col("doc", "int4"),
			ancestors: [{ type: "project", id: col("parent", "int4") }],
			facts: names.map((fact, i) => ({ fact, value: col(i % 2 ? "y" : "x") })),
		};
		const clauses: PolicyCondition[] = names.flatMap((name, i) =>
			names.slice(i + 1).map((other): PolicyCondition => ({
				fact: `resource.${name}`,
				operator: "equals",
				value: { fact: `resource.${other}` },
			})),
		);
		const reference = parentAuthority(
			{ fact: "resource.v0", operator: "exists" },
			"allow",
			"document",
			"project",
			"1",
		);
		const rules = Array.from({ length: 8 }, (_, i) => ({
			effect: "allow" as const,
			permission: "document:read",
			where: { all: clauses.slice(i * 225, (i + 1) * 225) },
		}));
		const policy = { ...reference.policy, roles: { reader: { scope: "project", rules } } };
		const run = await registerDatabase({
			...options(source),
			mode: "database",
			strategy: "occurring",
			pool,
			equalityFacts: names,
			resolve: async () => ({ policy, binding: reference.binding }),
		});
		const result = await discover(run);
		expect(result.classes).toHaveLength(2);
		expect(result.plan.pairs).toHaveLength(1770);
		const executor = await registerQuerySource(run.options);
		expect(await executor.pageWithTotal({ context, size: 1 })).toEqual({
			total: 1n,
			page: { keys: ["1"], state: "end", cursor: null },
		});
		const order = [...names].sort();
		for (const c of result.classes) {
			const wire = order
				.flatMap((a, i) =>
					order
						.slice(i + 1)
						.map((b) =>
							c.key === "1" || Number(a.slice(1)) % 2 === Number(b.slice(1)) % 2 ? "1" : "2",
						),
				)
				.join("");
			expect(c.tuple.at(-1)).toBe(wire);
		}
	},
);
