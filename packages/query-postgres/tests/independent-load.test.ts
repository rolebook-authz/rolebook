import { expect } from "bun:test";
import {
	createAuthorizer,
	trustedResource,
	type RolebookPolicy,
	type BindInput,
} from "@rolebook/core";
import { compareAuthorizedList, type QueryOracle } from "@rolebook/query-testkit";
import { registerQuerySource, type PointExecutor, type ListQuery } from "../src/index.js";
import { col, documents, options, tickets } from "./fixtures.js";
import { context, instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

// The reference never interprets the opaque position. Only the candidate
// maps the testkit's initial null to omission of the optional request slot.
async function compare(run: PointExecutor, query: ListQuery, order: string, oracle: QueryOracle) {
	function request(size: number, after: string | null) {
		return { ...query, size, order, ...(after === null ? {} : { after }) };
	}
	const report = await compareAuthorizedList({
		oracle,
		size: 1,
		maxPages: 20,
		candidate: {
			async page(size, after) {
				return run.page(request(size, after));
			},
			async count() {
				return run.count(query);
			},
			async pageWithTotal(size, after) {
				return run.pageWithTotal(request(size, after));
			},
		},
	});
	expect(report).toEqual({ passed: true, findings: [] });
	const { policy, binding, permission } = await oracle.authority();
	const bound = createAuthorizer(policy).bind(binding);
	for (const key of await oracle.keys()) {
		const decision = await run.checkKey(query.context, key);
		expect(decision).toEqual(bound.check({ permission, resource: await oracle.load(key) }));
		expect(Object.isFrozen(decision)).toBe(true);
	}
}

postgres(
	"independent-load: team inheritance, wildcard, field denial, tenant-only membership and three presence states",
	async ({ schema, pool, admin }) => {
		await admin.query(`create type visibility as enum ('public','internal');
 create table documents(tenant text,doc text,project_id text not null,visibility visibility,archived boolean,has_archived boolean not null,title text,primary key(tenant,doc),
 check(octet_length(doc)>=1 and octet_length(doc)<=128),check(octet_length(project_id)>=1 and octet_length(project_id)<=128));
 insert into documents values ('a','missing','p','public',true,false,'B'),('a','null','p','public',null,true,'A'),
 ('a','typed','p','public',true,true,'C'),('a','denied','p','public',true,true,'A'),
 ('a','other','q','internal',false,true,'A'),('b','typed','q','internal',false,true,'Z'),('b','foreign','p','public',true,true,'A');
 create table members(tenant text not null,person text,project text);
 insert into members values ('a','u','p'),('b','u','q')`);
		const team = { type: "team", id: "editors" };
		const policy: RolebookPolicy = {
			resources: {
				organization: { actions: ["read"] },
				project: { parent: "organization", actions: ["read"] },
				document: { parent: "project", actions: ["read"] },
			},
			roles: {
				base: { scope: "project", rules: [{ permission: "document:*", effect: "allow" }] },
				reader: { scope: "project", inherits: ["base"], rules: [] },
				hide: {
					scope: "document",
					rules: [{ permission: "document:read", effect: "deny", fields: ["title"] }],
				},
			},
		};
		const deny = {
			subject: context.actor,
			role: "hide",
			scope: { resource: { type: "document", id: "denied" }, appliesTo: "self" },
		} as const;
		const source = {
			...documents(schema),
			orders: [{ name: "titles", parts: [{ column: "title", direction: "asc", nulls: "last" }] }],
		} as const;
		const driver = instrument(pool);
		const config = {
			...options(source),
			pool: driver.pool,
			authorityTables: [
				{
					schema,
					table: "members",
					name: "members",
					tenant: col("tenant"),
					columns: [col("person"), col("project")],
				},
			],
		};
		const run = await registerQuerySource({
			...config,
			async resolve(lease) {
				const rows = await lease.read("members", [
					{ column: "person", equals: lease.context.actor.id },
				]);
				return {
					policy,
					binding: {
						subject: lease.context.actor,
						principals: [team],
						assignments: [
							deny,
							...rows.map((row) => ({
								subject: team,
								role: "reader",
								scope: {
									resource: { type: "project", id: row.project as string },
									appliesTo: "descendants" as const,
								},
							})),
						],
					},
				};
			},
		});
		driver.log.length = 0;
		const first = await run.page({ context, size: 1, order: "titles" });
		expect(driver.log).toHaveLength(5);
		expect(first.keys).toEqual(["null"]);
		await compare(run, { context }, "titles", {
			async authority() {
				const projects = await admin.query(
					"select project from members where tenant='a' and person='u'",
				);
				const binding: BindInput = {
					subject: context.actor,
					principals: [team],
					assignments: [
						deny,
						...projects.rows.map((p) => ({
							role: "reader",
							subject: team,
							scope: {
								resource: { type: "project", id: p.project },
								appliesTo: "descendants" as const,
							},
						})),
					],
				};
				return { policy, binding, permission: "document:read" };
			},
			async keys() {
				return (
					await admin.query(
						'select doc from documents where tenant=$1 order by title collate "C",doc collate "C"',
						["a"],
					)
				).rows.map((r) => r.doc);
			},
			async load(key) {
				const {
					rows: [r],
				} = await admin.query(
					"select doc,project_id,tenant,visibility,archived,has_archived from documents where tenant=$1 and doc=$2",
					["a", key],
				);
				return trustedResource(
					{ type: "document", id: r.doc },
					[
						{ type: "project", id: r.project_id },
						{ type: "organization", id: r.tenant },
					],
					{ visibility: r.visibility, ...(r.has_archived ? { archived: r.archived } : {}) },
				);
			},
		});
		expect((await run.checkKey(context, "denied"))?.code).toBe("EXPLICIT_DENY");
		expect(await run.checkKey(context, "foreign")).toBeNull();
		for (const [key, where] of [
			["missing", { fact: "resource.archived", operator: "exists", value: false }],
			["null", { fact: "resource.archived", operator: "equals", value: null }],
			["typed", { fact: "resource.archived", operator: "equals", value: true }],
		] as const) {
			const byState = await registerQuerySource({
				...config,
				resolve: async () => ({
					policy: {
						...policy,
						roles: {
							reader: {
								scope: "project",
								rules: [{ effect: "allow", permission: "document:read", where }],
							},
							hide: {
								scope: "document",
								rules: [{ permission: "document:read", effect: "deny", fields: ["title"] }],
							},
						},
					},
					binding: {
						subject: context.actor,
						assignments: [
							deny,
							{
								role: "reader",
								subject: context.actor,
								scope: { resource: { type: "project", id: "p" }, appliesTo: "descendants" },
							},
						],
					},
				}),
			});
			expect((await byState.page({ context, size: 10 })).keys).toEqual([key]);
		}
		if (!first.cursor) throw Error("missing live cursor");
		await admin.query("delete from members where tenant='a'");
		expect(
			await run.pageWithTotal({ context, size: 1, order: "titles", after: first.cursor }),
		).toEqual({ page: { keys: [], state: "end", cursor: null }, total: 0n });
	},
);

postgres(
	"independent-load: UUID ticket owners, opposite tenant, native newest order, direct deny and exact actor case",
	async ({ schema, pool, admin }) => {
		const uuid = (n: string) => `${n.repeat(8)}-0000-0000-0000-000000000000`;
		const tenant = uuid("a"),
			owner = uuid("c"),
			queue = uuid("d");
		const ctx = { ...context, tenant, actor: { type: "user", id: owner } };
		await admin.query(`create type priority as enum ('low','high');
 create table tickets(tenant uuid,ticket uuid,queue_id uuid not null,owner_id uuid,has_owner boolean not null,priority priority,subject varchar,created_at timestamptz,primary key(tenant,ticket));
 insert into tickets values
 ('${tenant}','${uuid("1")}','${queue}','${owner}',true,'high','yes','2026-01-01 00:00:00.000001+00'),
 ('${tenant}','${uuid("2")}','${queue}','${owner}',true,'high','blocked','infinity'),
 ('${tenant}','${uuid("3")}','${queue}','${tenant}',true,'high','other',null),
 ('${tenant}','${uuid("4")}','${queue}','${owner}',false,'high','absent',null),
 ('${tenant}','${uuid("5")}','${queue}','${owner}',true,'high','yes','2026-01-01 00:00:00.000002+00'),
 ('${tenant}','${uuid("6")}','${queue}','${owner}',true,'low','filtered',null),
 ('${uuid("b")}','${uuid("1")}','${queue}','${tenant}',true,'high','other',null),
 ('${uuid("b")}','${uuid("7")}','${queue}','${owner}',true,'high','foreign',null)`);
		const policy: RolebookPolicy = {
			resources: { queue: { actions: ["read"] }, ticket: { parent: "queue", actions: ["read"] } },
			roles: {
				owner: {
					scope: "queue",
					rules: [
						{
							effect: "allow",
							permission: "ticket:read",
							where: {
								fact: "resource.ownerId",
								operator: "equals",
								value: { fact: "subject.id" },
							},
						},
					],
				},
				block: { scope: "ticket", rules: [{ effect: "deny", permission: "ticket:read" }] },
			},
		};
		function binding(subject: typeof ctx.actor): BindInput {
			return {
				subject,
				assignments: [
					{
						role: "owner",
						subject,
						scope: { resource: { type: "queue", id: queue }, appliesTo: "descendants" },
					},
					{
						role: "block",
						subject,
						scope: { resource: { type: "ticket", id: uuid("2") }, appliesTo: "self" },
					},
				],
			};
		}
		const run = await registerQuerySource({
			...options(tickets(schema)),
			pool,
			resolve: async (lease) => ({ policy, binding: binding(lease.context.actor) }),
		});
		const q = { context: ctx, where: [{ column: "priority", equals: "high" }] };
		await compare(run, q, "newest", {
			async authority() {
				return { policy, binding: binding(ctx.actor), permission: "ticket:read" };
			},
			async keys() {
				return (
					await admin.query(
						"select ticket from tickets where tenant=$1 and priority='high' order by created_at desc nulls last,ticket",
						[tenant],
					)
				).rows.map((r) => r.ticket);
			},
			async load(key) {
				const {
					rows: [r],
				} = await admin.query(
					"select ticket,queue_id,owner_id,has_owner,priority from tickets where ticket=$1 and tenant=$2",
					[key, tenant],
				);
				return trustedResource(
					{ type: "ticket", id: r.ticket },
					[{ type: "queue", id: r.queue_id }],
					{ priority: r.priority, ...(r.has_owner ? { ownerId: r.owner_id } : {}) },
				);
			},
		});
		expect((await run.page({ ...q, order: "newest", size: 5 })).keys).toEqual([
			uuid("5"),
			uuid("1"),
		]);
		expect(await run.checkKey(ctx, uuid("7"))).toBeNull();
		await expect(run.checkKey(ctx, owner.toUpperCase())).rejects.toThrow("REQUEST_INVALID");
		const upper = { ...ctx, actor: { ...ctx.actor, id: owner.toUpperCase() } };
		expect((await run.checkKey(upper, uuid("1")))?.code).toBe("NOT_GRANTED");
		expect(await run.count({ context: upper })).toBe(0n);
	},
);
