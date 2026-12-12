import { expect, test } from "bun:test";
import { finiteLabels } from "../src/database-proof.js";
import { registerDatabase } from "../src/lease.js";
import { simple, options, col } from "./fixtures.js";
import { context, authority } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

test("finite grammar consumes exactly one whole template", () => {
	for (const bad of [
		"(x = 'a'::text)\n",
		"(x = E'a'::text)",
		"(x = 'a::text)",
		"(x = 'a'::varchar)",
		"(x = ANY (ARRAY['a'::text]))",
		"(x = ANY (ARRAY['a'::text,'b'::text]))",
		"(x = ANY (ARRAY['a'::text, NULL::text]))",
		"(x = ANY ('{a,b}'::text[]))",
		"(x = 'a'::text) OR true",
		"((x)::text = 'a'::text)",
	])
		expect(finiteLabels(bad, "x", false)).toBeUndefined();
});

postgres(
	"finite deparse and pinned bounds on every supported major",
	async ({ schema, pool, admin, major }) => {
		await admin.query(String.raw`create type shade as enum ('z','a');
 create table documents(tenant text not null,doc text primary key check(doc='a'),
 "literal Key" text check("literal Key" in ('','a, b','it''s','a\b','a, b')),
 v varchar check(v in ('','x, y','''')), vs varchar check(vs='single'),
 trap text check(trap in ('safe',NULL)), weak text constraint familiar_name check(octet_length(weak)<=513),
 b text check(b='a' or b='b'), c text check(c collate "C"='a'),
 winner text check(winner in ('x','y','z')) constraint chosen check(winner in ('a','a','b')) check(winner in ('c','d')),
 long text check(long='${"x".repeat(513)}'), color shade, old text);
 insert into documents(tenant,doc,trap) values('a','a','not listed');
 alter table documents add check(old='old') not valid`);
		const names = ["literal Key", "v", "vs", "trap", "weak", "b", "c", "winner", "long", "old"];
		const input = {
			...options({
				...simple(schema),
				facts: [
					...names.map((name, i) => ({ fact: `f${i}`, value: col(name) })),
					{ fact: "color", value: col("color", "enum") },
				],
			}),
			mode: "database",
			strategy: "occurring",
			pool,
			resolve: async () => authority(),
		} as const;
		const run = await registerDatabase(input);
		const proof = await run(context, async (s) => s.admission.database);
		expect(proof?.domains).toEqual({
			doc: ["a"],
			"literal Key": ["", "a, b", "a\\b", "it's"],
			v: ["", "'", "x, y"],
			vs: ["single"],
			winner: ["a", "b"],
			color: ["a", "z"],
			long: ["x".repeat(513)],
		});
		expect(proof?.dynamic).toEqual(["trap", "weak", "b", "c", "long", "old"]);
		await admin.query("alter table documents add check(winner='a')");
		expect(await run(context, async (s) => s.admission.database)).toEqual(proof);
		await admin.query("alter table documents drop constraint chosen");
		await expect(run(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
		const next = await registerDatabase(input);
		await admin.query("alter type shade add value 'new'");
		await expect(next(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
		if (major === 18) {
			const before = await registerDatabase(input);
			await admin.query(
				"alter table documents drop constraint documents_vs_check, add constraint documents_vs_check check(vs='single') not enforced",
			);
			await expect(before(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
			const after = await registerDatabase(input);
			expect(await after(context, async (s) => s.admission.database?.domains.vs)).toBeUndefined();
		}
	},
);
postgres(
	"finite proof unions partition labels and tracks each leaf",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text not null,doc bigint not null,state text check(state in ('a','b','c')),primary key(tenant,doc)) partition by list(tenant);
 create table da partition of documents for values in ('a');
 create table db partition of documents default;
 alter table da add constraint small check(state='a');
 alter table db add constraint different check(state='b');`);
		const run = await registerDatabase({
			...options({
				...simple(schema),
				key: col("doc", "int8"),
				facts: [{ fact: "state", value: col("state") }],
			}),
			mode: "database",
			strategy: "occurring",
			pool,
			resolve: async () => authority(),
		});
		expect(await run(context, async (s) => s.admission.database?.domains.state)).toEqual([
			"a",
			"b",
			"c",
		]);
		await admin.query("alter table db drop constraint different");
		await expect(run(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
	},
);

postgres(
	"length evidence remains pinned independently of a finite label set and other dynamic inputs",
	async ({ schema, pool, admin }) => {
		const long = "q".repeat(513);
		await admin.query(
			`create table documents(tenant text not null,doc text primary key check(doc in ('','a')),value text check(value in ('ok','${long}')),constraint length_only check(octet_length(value)<=512))`,
		);
		const run = await registerDatabase({
			...options({ ...simple(schema), facts: [{ fact: "value", value: col("value") }] }),
			pool,
			mode: "database",
			strategy: "occurring",
			resolve: async () => authority(),
		});
		const proof = await run(context, async (s) => s.admission.database);
		expect(proof?.domains.value).toEqual(["ok", long]);
		expect(proof?.dynamic).toEqual(["doc"]);
		await admin.query("alter table documents drop constraint length_only");
		await expect(run(context, async () => true)).rejects.toThrow("SOURCE_CHANGED");
	},
);
