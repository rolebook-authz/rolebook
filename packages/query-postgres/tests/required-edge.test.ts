import { expect } from "bun:test";
import type { PolicyCondition, PolicyRule } from "@rolebook/core";
import { registerQuerySource as register, type RelationshipFact } from "../src/index.js";
import { col, options, simple } from "./fixtures.js";
import { instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

const tenant = col("tenant"),
	key = col("doc", "int8");

function edge(schema: string, table: string): RelationshipFact {
	return {
		schema,
		table,
		tenant,
		fact: table,
		left: col("person"),
		leftValue: { from: "actor", type: "user" },
		right: key,
		rightValue: { from: "key" },
		terms: [{ column: col("status"), values: ["active"] }],
		expires: { column: col("expires", "timestamptz"), nullIsOpen: true },
		coverage: "authoritative-table",
	};
}
const is = (fact: string, value: boolean): PolicyCondition => ({
	fact: `resource.${fact}`,
	operator: "equals",
	value,
});
const allow = (where?: PolicyCondition) => rule("allow", where);
const deny = (where?: PolicyCondition) => rule("deny", where);
function rule(effect: "allow" | "deny", where?: PolicyCondition): PolicyRule {
	return { effect, permission: "document:read", ...(where ? { where } : {}) };
}

// Facts of the lists: how many edges stand as plain conjuncts, and how many stay fenced.
const shapes: [name: string, rules: PolicyRule[], plain: number, fenced: number][] = [
	["one required", [allow(is("watching", true))], 1, 0],
	["both required", [allow({ all: [is("watching", true), is("blocked", true)] })], 2, 0],
	["required with a deny", [allow(is("watching", true)), deny(is("blocked", true))], 1, 1],
	["denied by the required edge", [allow(is("watching", true)), deny(is("watching", true))], 0, 0],
	["either", [allow({ any: [is("watching", true), is("blocked", true)] })], 0, 2],
	["absence", [allow(is("watching", false))], 0, 1],
	["deny only", [allow(), deny(is("blocked", true))], 0, 1],
	[
		"required with an attribute",
		[allow({ all: [is("watching", true), is("archived", false)] })],
		1,
		0,
	],
	[
		"required in one role only",
		[
			allow({ all: [is("watching", true), is("archived", false)] }),
			allow({ all: [is("archived", true), is("blocked", false)] }),
		],
		0,
		2,
	],
];

for (const strategy of ["domain", "occurring"] as const)
	postgres(
		`required-edge: ${strategy} lists equal independent point checks for every shape`,
		async ({ schema, admin, pool }) => {
			let state = 20260102;
			const random = (n: number) => {
				state = (Math.imul(state, 1103515245) + 12345) >>> 0;
				return Math.floor((state / 2 ** 32) * n);
			};
			const table = (name: string) =>
				`create table ${name}(tenant text not null,person text not null,doc bigint not null,status text,expires timestamptz);`;
			await admin.query(`create table documents(tenant text not null,doc bigint not null,archived boolean,primary key(tenant,doc));
 ${table("watching")}${table("blocked")}`);
			const actor = { type: "user", id: "u" };
			let rules: PolicyRule[] = [];
			const driver = instrument(pool);
			const run = await register({
				...options({
					...simple(schema),
					key,
					ancestors: [{ type: "project", id: tenant }],
					facts: [{ fact: "archived", value: col("archived", "boolean") }],
					relationships: [edge(schema, "watching"), edge(schema, "blocked")],
				}),
				pool: driver.pool,
				resolve: async ({ context }) => ({
					policy: {
						resources: {
							document: { actions: ["read"], parent: "project" },
							project: { actions: ["read"] },
						},
						roles: { reader: { scope: "project", rules } },
					},
					binding: {
						subject: actor,
						// The other tenant's assignment never reaches this tenant's rows.
						assignments: ["a", "b"].map((id) => ({
							subject: actor,
							role: "reader",
							scope: { resource: { type: "project", id }, appliesTo: "descendants" as const },
						})),
						context: { tenant: context.tenant },
					},
				}),
				mode: "database",
				strategy,
			});
			const fill = (name: string, columns: string, rows: unknown[][]) =>
				admin.query(
					`delete from ${name};insert into ${name} select ${columns} from jsonb_array_elements('${JSON.stringify(rows)}'::jsonb) r`,
				);
			const partial = new Set<string>();
			for (let round = 0; round < 4; round++) {
				await fill(
					"documents",
					"r->>0,(r->>1)::bigint,(r->>2)::boolean",
					["a", "b"].flatMap((t) =>
						Array.from({ length: 10 }, (_, i) => [t, i + 1, [true, false, false, null][random(4)]]),
					),
				);
				// Current, ended, expired, duplicate and other people's edges, in both tenants.
				for (const name of ["watching", "blocked"])
					await fill(
						name,
						"r->>0,r->>1,(r->>2)::bigint,r->>3,(r->>4)::timestamptz",
						Array.from({ length: 40 }, () => [
							["a", "b"][random(2)],
							["u", "u", "other"][random(3)],
							1 + random(12),
							["active", "active", "ended", null][random(4)],
							[null, "2999-01-01", "2000-01-01"][random(3)],
						]),
					);
				for (const [name, next, plain, fenced] of shapes)
					for (const id of ["a", "b"]) {
						rules = next;
						const context = { tenant: id, actor, session: "s" };
						const expected: string[] = [];
						for (let doc = 1; doc <= 11; doc++)
							if ((await run.checkKey(context, String(doc)))?.allowed) expected.push(String(doc));
						driver.log.length = 0;
						const { page, total } = await run.pageWithTotal({ context, size: 20 });
						expect(page.keys, name).toEqual(expected);
						expect(total, name).toBe(BigInt(expected.length));
						if (expected.length > 0 && expected.length < 10) partial.add(name);
						const sql =
							driver.log.find((s) => s.startsWith("SELECT count(*)::pg_catalog.text")) ?? "";
						const [open = "", hidden = ""] = sql.split("(SELECT (", 2);
						const count = (text: string) => text.split("EXISTS (").length - 1;
						// Only classes that occur are known to the occurring strategy.
						if (strategy === "domain")
							expect([count(open), count(hidden)], name).toEqual([plain, fenced]);
					}
			}
			expect(partial.size).toBeGreaterThan(5);
		},
	);
