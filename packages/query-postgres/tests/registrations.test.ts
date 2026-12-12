import { expect } from "bun:test";
import type { RolebookPolicy, PolicyCondition } from "@rolebook/core";
import {
	registerQuerySource,
	type QuerySource,
	type ResolveAuthority,
	type RelationshipFact,
	type ListContext,
	type ColumnCodec,
} from "../src/index.js";
import { postgres } from "./postgres.js";

postgres(
	"project documents, ticket inbox and group feed use current organization membership",
	async ({ schema, pool, admin }) => {
		const cursorKey = crypto.getRandomValues(new Uint8Array(32));
		const a = "00000000-0000-0000-0000-000000000001",
			b = "00000000-0000-0000-0000-000000000002";
		const context: ListContext = {
			tenant: a,
			actor: { type: "person", id: "7" },
			session: "session",
		};
		await admin.query(`
create table members(tenant uuid,person bigint,primary key(tenant,person));
insert into members values ('${a}',7),('${b}',7);
create table documents(tenant uuid not null,id bigint primary key, project_id bigint not null,visibility text not null check(visibility in ('public','private')));
insert into documents values ('${a}',41,1,'public'),('${a}',42,2,'private'),('${a}',43,3,'private'),('${a}',44,4,'private');
create table project_members(tenant uuid,person bigint,project_id bigint,status text,role text check(role in ('reader','moderator')),primary key(tenant,person,project_id));
insert into project_members values ('${a}',7,2,'active','reader'),('${a}',7,3,'inactive','moderator'),('${b}',7,4,'active','reader');
create table tickets(tenant uuid not null,id bigint primary key,owner bigint,assignee bigint,status text not null check(status in ('open','closed')),created timestamptz);
insert into tickets values ('${a}',1,7,null,'open',null),('${a}',2,null,7,'open',now()),('${a}',3,7,7,'closed',now()),('${a}',4,null,null,'open',null);
create table groups(tenant uuid not null,id bigint primary key, visibility text not null check(visibility in ('public','private')));
insert into groups values ('${a}',1,'public'),('${a}',2,'private'),('${a}',3,'private'),('${b}',4,'public');
create table group_members(like project_members including all);
alter table group_members rename column project_id to group_id;
insert into group_members select * from project_members;
insert into group_members values ('${a}',7,5,'active','reader');
create table people(tenant uuid not null,id bigint primary key,display_name text);
insert into people values ('${a}',1,'Ale'),('${b}',2,'Other');
create table posts(tenant uuid not null,id bigint primary key,group_id bigint not null,author_id bigint not null,created timestamptz);
insert into posts values ('${a}',1,1,1,null),('${a}',2,2,1,now()),('${a}',3,2,2,now()),('${a}',4,3,1,now()),('${a}',5,4,1,now()),('${a}',6,5,1,now());`);
		const col = <const N extends string, const C extends ColumnCodec>(name: N, codec: C) => ({
			name,
			codec,
		});
		const tenant = col("tenant", "uuid"),
			id = col("id", "int8");
		const org = { type: "organization", id: tenant } as const;
		const members = {
			schema,
			table: "members",
			name: "members",
			tenant,
			columns: [col("person", "int8")],
		} as const;
		const common = { pool, cursorKey, authorityTables: [members], mode: "database" } as const;
		function resolver(type: string, parent: string, where: PolicyCondition): ResolveAuthority {
			const policy: RolebookPolicy = {
				version: "4.0.0",
				resources: {
					organization: { actions: ["read"] },
					...(parent === "organization"
						? {}
						: { [parent]: { parent: "organization", actions: ["read"] } }),
					[type]: { parent, actions: ["read"] },
				},
				roles: {
					reader: {
						scope: "organization",
						rules: [{ effect: "allow", permission: `${type}:read`, where }],
					},
				},
			};
			return async (lease) => {
				const { actor, tenant: t } = lease.context;
				if (actor.type !== "person") throw Error("actor type");
				const rows = await lease.read("members", [{ column: "person", equals: actor.id }]);
				if (rows.length > 1) throw Error("ambiguous membership");
				return {
					policy,
					binding: {
						subject: actor,
						assignments: rows.length
							? [
									{
										subject: actor,
										role: "reader",
										scope: { resource: { type: "organization", id: t }, appliesTo: "descendants" },
									},
								]
							: [],
					},
				};
			};
		}
		const eq = (fact: `resource.${string}`, value: string): PolicyCondition => ({
			fact,
			operator: "equals",
			value,
		});
		const inRoles = (fact: `resource.${string}`): PolicyCondition => ({
			fact,
			operator: "oneOf",
			value: ["reader", "moderator"],
		});
		function roleEdge(table: string, parent: string): RelationshipFact {
			return {
				schema,
				table,
				tenant,
				fact: "memberRole",
				left: col("person", "int8"),
				leftValue: { from: "actor", type: "person" },
				right: col(parent, "int8"),
				rightValue: { from: "column", column: col(parent, "int8") },
				coverage: "authoritative-table",
				terms: [{ column: col("status", "text"), values: ["active"] }],
				scalar: { column: col("role", "text") },
			};
		}
		const docs = {
			schema,
			table: "documents",
			name: "documents",
			revision: "1",
			tenant,
			key: id,
			type: "document",
			permission: "document:read",
			ancestors: [{ type: "project", id: col("project_id", "int8") }, org],
			facts: [{ fact: "visibility", value: col("visibility", "text") }],
			observable: [],
			relationships: [roleEdge("project_members", "project_id")],
		} as const satisfies QuerySource;
		const documentOptions = {
			...common,
			source: docs,
			resolve: resolver("document", "project", {
				any: [eq("resource.visibility", "public"), inRoles("resource.memberRole")],
			}),
		} as const;
		const documents = await registerQuerySource({ ...documentOptions, strategy: "domain" });
		const checkedDocuments = await registerQuerySource({ ...documentOptions, mode: "checked" });
		const decision = await documents.checkKey(context, "42");
		const documentPage = await documents.pageWithTotal({ context, size: 20 });
		expect(decision?.allowed).toBe(true);
		expect(documentPage.page.keys).toEqual(["41", "42"]);
		expect(documentPage.total).toBe(2n);
		expect(await checkedDocuments.pageWithTotal({ context, size: 20 })).toEqual(documentPage);
		for (const key of ["41", "42", "43", "44"]) {
			expect((await checkedDocuments.checkKey(context, key))?.code).toBe(
				(await documents.checkKey(context, key))?.code,
			);
		}
		const ticketSource = {
			schema,
			table: "tickets",
			name: "tickets",
			revision: "1",
			tenant,
			key: id,
			type: "ticket",
			permission: "ticket:read",
			ancestors: [org],
			facts: [
				{ fact: "owner", as: "id", value: col("owner", "int8") },
				{ fact: "assignee", as: "id", value: col("assignee", "int8") },
				{ fact: "status", value: col("status", "text") },
			],
			observable: [{ name: "created", column: col("created", "timestamptz") }],
			orders: [
				{ name: "newest", parts: [{ column: "created", direction: "desc", nulls: "last" }] },
			],
		} as const satisfies QuerySource;
		const mine = (fact: `resource.${string}`): PolicyCondition => ({
			fact,
			operator: "equals",
			value: { fact: "subject.id" },
		});
		const ticketsRead = await registerQuerySource({
			...common,
			source: ticketSource,
			strategy: "auto",
			equalityFacts: ["owner", "assignee"],
			resolve: resolver("ticket", "organization", {
				all: [
					eq("resource.status", "open"),
					{ any: [mine("resource.owner"), mine("resource.assignee")] },
				],
			}),
		});
		const first = await ticketsRead.pageWithTotal({ context, size: 1, order: "newest" });
		expect(first.total).toBe(2n);
		expect(first.page.keys).toEqual(["2"]);
		if (first.page.state !== "more") throw Error("missing ticket cursor");
		expect(
			(await ticketsRead.page({ context, size: 25, order: "newest", after: first.page.cursor }))
				.keys,
		).toEqual(["1"]);
		const posts = {
			schema,
			table: "posts",
			tenant,
			key: id,
			name: "posts",
			revision: "1",
			type: "post",
			permission: "post:read",
			ancestors: [{ type: "group", id: col("group_id", "int8") }, org],
			facts: [],
			relationships: [
				roleEdge("group_members", "group_id"),
				{
					schema,
					table: "groups",
					tenant,
					fact: "visibility",
					left: id,
					leftValue: { from: "column", column: col("group_id", "int8") },
					coverage: "authoritative-table",
					scalar: { column: col("visibility", "text") },
				},
			],
			observable: [
				{ name: "post", column: id },
				{ name: "author", column: col("author_id", "int8") },
				{ name: "created", column: col("created", "timestamptz") },
			],
		} as const satisfies QuerySource;
		const feedOptions = {
			source: posts,
			dimensions: [
				{
					schema,
					table: "people",
					tenant,
					key: id,
					name: "author",
					from: "author",
					observable: [{ name: "name", column: col("display_name", "text") }],
				},
			] as const,
			resolve: resolver("post", "group", {
				any: [
					eq("resource.visibility", "public"),
					{ all: [eq("resource.visibility", "private"), inRoles("resource.memberRole")] },
				],
			}),
		} as const;
		const shape = {
			project: { post: "root.post", author_name: "author.name" },
			order: [{ field: "root.created", direction: "desc", nulls: "last" }],
			limit: 2,
		} as const;
		for (const strategy of ["domain", "occurring"] as const) {
			const feed = await registerQuerySource({ ...common, ...feedOptions, strategy });
			const page = await feed.select({ context }, shape);
			expect(page.rows).toEqual([
				{ post: "2", author_name: "Ale" },
				{ post: "3", author_name: null },
			]);
			if (page.state !== "more") throw Error("missing feed cursor");
			expect((await feed.select({ context }, { ...shape, after: page.cursor })).rows).toEqual([
				{ post: "1", author_name: "Ale" },
			]);
			expect(
				(
					await feed.aggregate(
						{ context },
						{ project: { name: "author.name", n: "count" }, group: ["author.name"] },
					)
				).rows,
			).toEqual([
				{ name: "Ale", n: 2n },
				{ name: null, n: 1n },
			]);
			expect((await feed.pageWithTotal({ context, size: 10 })).total).toBe(3n);
			for (const key of ["4", "5", "6"])
				expect((await feed.checkKey(context, key))?.allowed).toBe(false);
			for (const column of ["memberRole", "visibility", "role", "status"]) {
				await expect(
					feed.count({ context, where: [{ column, equals: "active" }] }),
				).rejects.toThrow("REQUEST_INVALID");
				await expect(
					feed.select({ context }, { project: { hidden: `root.${column}` as "root.post" } }),
				).rejects.toThrow("REQUEST_INVALID");
			}
		}
		const checked = await registerQuerySource({ ...common, ...feedOptions, mode: "checked" });
		expect((await checked.projectPage({ context, size: 10 }, shape.project)).rows).toEqual([
			{ post: "1", author_name: "Ale" },
			{ post: "2", author_name: "Ale" },
			{ post: "3", author_name: null },
		]);
		await admin.query("delete from members where tenant=$1", [a]);
		for (const run of [checked, ticketsRead, documents])
			expect(await run.count({ context })).toBe(0n);
		await admin.query("alter table project_members drop constraint project_members_pkey");
		await expect(documents.count({ context })).rejects.toThrow("SOURCE_CHANGED");
		await expect(registerQuerySource({ ...documentOptions, strategy: "domain" })).rejects.toThrow(
			"SOURCE_INVALID",
		);
	},
);
