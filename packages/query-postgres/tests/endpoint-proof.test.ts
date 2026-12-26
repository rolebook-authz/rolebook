import { expect } from "bun:test";
import type { Pool } from "pg";
import {
	registerQuerySource as register,
	type EdgeEndpoint,
	type QueryOptions,
	type RelationshipFact,
} from "../src/index.js";
import { col, options, simple } from "./fixtures.js";
import { context, instrument } from "./lease-fixtures.js";
import { parentAuthority } from "./occurring-fixtures.js";
import { inspect, postgres, registry } from "./postgres.js";

const tenant = col("tenant"),
	key = col("doc", "int8");
const actor: EdgeEndpoint = { from: "actor", type: "user" };
const bound = (name: string) => `check(octet_length(${name}) between 1 and 128)`;
const q = { context, size: 2 };

function edge(schema: string, table = "edges"): RelationshipFact {
	return {
		schema,
		table,
		tenant,
		fact: "linked",
		left: col("person"),
		leftValue: actor,
		right: col("target", "int8"),
		rightValue: { from: "key" },
		coverage: "authoritative-table",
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
const resolve: QueryOptions["resolve"] = async ({ context: { actor } }) => {
	const where = { fact: "resource.linked", operator: "equals", value: true } as const;
	const { policy, binding } = parentAuthority(where, "allow", "document", "project", "a");
	const assignments = binding.assignments.map((a) => ({ ...a, subject: actor }));
	return { policy, binding: { ...binding, subject: actor, assignments } };
};
const cursorKey = new Uint8Array(32).fill(3);
function setup(pool: Pool, schema: string, e = edge(schema)) {
	const input = { ...options(source(schema, e)), pool, resolve, cursorKey };
	return register({ ...input, mode: "database", strategy: "domain" });
}
// The only statement that reads every edge of a tenant to measure its IDs.
const scans = (log: string[]) =>
	log.filter((sql) => sql.startsWith("SELECT CASE WHEN") && sql.includes("NOT EXISTS (SELECT 1"));
const documents = `create table documents(tenant text not null,doc bigint not null,primary key(tenant,doc));
 insert into documents select t,i from unnest(array['a','b']) t,generate_series(1,6) i;`;
const long = "x".repeat(129);

postgres(
	"endpoint-proof: only a recognized CHECK skips the scan and every other shape still refuses",
	async ({ schema, other, pool, admin, major }) => {
		// The reader's own search_path starts with this schema. A function there
		// with the builtin name must never look like the builtin.
		await admin.query(`${documents}
 create function ${other}.octet_length(text) returns int language sql immutable as 'select 5'`);
		const alter = (constraint: string) => `alter table edges add constraint c ${constraint}`;
		const cases: [type: string, ddl: string, proven: boolean, malformed?: string][] = [
			["text", alter(bound("person")), true],
			["text", alter("check(octet_length(person)>=1 and octet_length(person)<=128)"), true],
			['text collate "C"', alter(bound("person")), true],
			["varchar", alter(bound("person")), true],
			["varchar(200)", alter(bound("person")), true],
			["varchar(64)", alter("check(octet_length(person)>=1)"), true],
			["text", "", false, ""],
			["text", "", false, long],
			["varchar(64)", "", false, ""],
			["varchar(65)", alter("check(octet_length(person)>=1)"), false, "😀".repeat(65)],
			["text", alter("check(octet_length(person)>=1)"), false, long],
			["text", alter("check(octet_length(person)<=128)"), false, ""],
			["text", alter("check(octet_length(person) between 0 and 128)"), false, ""],
			["text", alter("check(octet_length(person) between 1 and 129)"), false, long],
			// 65 characters outside the BMP are 130 UTF-16 units.
			["text", alter("check(char_length(person) between 1 and 128)"), false, "😀".repeat(65)],
			["text", alter("check(octet_length(person) between 1 and 128 or target>0)"), false, ""],
			["text", alter("check(octet_length(person) between 1 and 128 or person is null)"), false],
			["text", alter("check(octet_length(tenant) between 1 and 128)"), false, ""],
			["text", alter(`check(${other}.octet_length(person) between 1 and 128)`), false, ""],
			// Sound together, but only one whole template is recognized.
			[
				"text",
				`${alter("check(octet_length(person)>=1)")};alter table edges add check(octet_length(person)<=128)`,
				false,
			],
			["identifier", "", false],
			["text", `insert into edges values('a','',1);${alter(bound("person"))} not valid`, false],
			...(major === 18
				? ([
						["text", `${alter(bound("person"))} not enforced`, false, ""],
						[
							"text",
							`alter table edges add constraint c ${bound("person")} not enforced`,
							false,
							long,
						],
					] as [string, string, boolean, string][])
				: []),
		];
		await admin.query(`create domain identifier as text ${bound("value")}`);
		for (const [type, ddl, proven, malformed] of cases) {
			const name = `${type}: ${ddl}`;
			await admin.query(`drop table if exists edges;
 create table edges(tenant text not null,person ${type} not null,target bigint not null);${ddl}`);
			const driver = instrument(pool);
			const run = await setup(driver.pool, schema);
			if (malformed !== undefined)
				await admin.query("insert into edges values('b',$1,1),('a',$1,1)", [malformed]);
			const refused = malformed !== undefined || ddl.includes("not valid");
			if (!refused) await admin.query("insert into edges values('a','u',1),('a','other',2)");
			for (const read of [
				() => run.checkKey(context, "2"),
				() => run.page(q),
				() => run.count({ context }),
			]) {
				driver.log.length = 0;
				if (refused) await expect(read(), name).rejects.toThrow("RESOURCE_INVALID");
				else await read();
				expect(scans(driver.log).length, name).toBe(proven ? 0 : 1);
			}
			if (!refused) expect((await run.page(q)).keys, name).toEqual(["1"]);
		}
	},
	"reader",
);

postgres(
	"endpoint-proof: each text endpoint needs its own evidence, also as the scalar output",
	async ({ schema, admin, pool, reader }) => {
		await admin.query(`${documents}
 create table edges(tenant text not null,person text not null,target text not null ${bound("target")},primary key(tenant,person));
 insert into edges values('a','u','1')`);
		const pair: RelationshipFact = {
			...edge(schema),
			right: col("target"),
			rightValue: { from: "column", column: tenant },
		};
		const { right: _right, rightValue: _value, ...single } = edge(schema);
		const scalar: RelationshipFact = { ...single, scalar: { column: col("person") } };
		const proven = async (e: RelationshipFact) =>
			(await inspect(reader, registry(source(schema, e)))).admission.provenIds;
		expect(await proven(pair)).toEqual({ linked: ["target"] });
		const driver = instrument(pool);
		await (await setup(driver.pool, schema, pair)).checkKey(context, "1");
		const [statement] = scans(driver.log);
		expect(statement).toContain('"person"');
		expect(statement).not.toContain('"target"');
		// Enough for a fact value, too weak for an ID.
		await admin.query("alter table edges add constraint wide check(octet_length(person)<=512)");
		expect(await proven(scalar)).toEqual({ linked: [] });
		await admin.query(`alter table edges add constraint exact ${bound("person")}`);
		expect(await proven(scalar)).toEqual({ linked: ["person"] });
		expect(await proven(pair)).toEqual({ linked: ["person", "target"] });
	},
);

postgres(
	"endpoint-proof: partitions need the evidence on the parent and every leaf",
	async ({ schema, admin, pool, reader }) => {
		await admin.query(`${documents}
 create table edges(tenant text not null,person text not null,target bigint not null) partition by list(tenant);
 create table inner_edges(person text not null,extra int,target bigint not null,tenant text not null) partition by list(tenant);
 alter table inner_edges drop column extra;
 create table leaf partition of inner_edges for values in ('a');
 alter table edges attach partition inner_edges for values in ('a');
 create table rest partition of edges default`);
		const r = registry(source(schema));
		const admit = async () => (await inspect(reader, r)).admission;
		await admin.query(
			`alter table leaf add ${bound("person")};alter table rest add ${bound("person")}`,
		);
		// A partition attached later would not have to carry a leaf-only CHECK.
		expect((await admit()).provenIds).toEqual({ linked: [] });
		await admin.query(`alter table edges add constraint parent ${bound("person")}`);
		expect((await admit()).provenIds).toEqual({ linked: ["person"] });
		await expect(admin.query("alter table leaf drop constraint parent")).rejects.toThrow(
			"cannot drop inherited constraint",
		);
		await admin.query("insert into edges values('a','u',4),('b','u',5)");
		const driver = instrument(pool);
		const run = await setup(driver.pool, schema);
		expect((await run.pageWithTotal(q)).page.keys).toEqual(["4"]);
		expect(scans(driver.log)).toEqual([]);
		await admin.query("create table late(like edges)");
		await expect(
			admin.query("alter table edges attach partition late for values in ('b')"),
		).rejects.toThrow('missing constraint "parent"');
	},
	"reader",
);

postgres(
	"endpoint-proof: DDL after registration changes the cost and never the answer",
	async ({ schema, admin, pool }) => {
		await admin.query(`${documents}
 create table edges(tenant text not null,person text not null,target bigint not null);
 insert into edges select 'a','u',i from generate_series(1,5) i`);
		const add = `alter table edges add constraint credited ${bound("person")}`;
		const drop = "alter table edges drop constraint credited";
		const driver = instrument(pool);
		const run = await setup(driver.pool, schema);
		// The number of scans of the next operation, which must still see `total` rows.
		const cost = async (total: bigint) => {
			driver.log.length = 0;
			expect(await run.count({ context })).toBe(total);
			return scans(driver.log).length;
		};
		const refused = async () => {
			for (const read of [
				() => run.checkKey(context, "1"),
				() => run.page(q),
				() => run.count({ context }),
			])
				await expect(read()).rejects.toThrow("RESOURCE_INVALID");
		};
		const first = await run.page(q);
		expect(await cost(5n)).toBe(1);
		await admin.query(add);
		expect(await cost(5n)).toBe(0);
		// Continuations bind the registration, not the evidence.
		const second = await run.page({ ...q, after: first.cursor as string });
		await admin.query(drop);
		expect(await cost(5n)).toBe(1);
		const third = await run.page({ ...q, after: second.cursor as string });
		expect([first, second, third].map((p) => p.keys)).toEqual([["1", "2"], ["3", "4"], ["5"]]);
		// A malformed ID stored while the CHECK was missing is refused, also under a new
		// CHECK of the same name that has not been validated.
		await admin.query("insert into edges values('a','',1)");
		await refused();
		await admin.query(`${add} not valid`);
		await refused();
		await admin.query("delete from edges where person=''");
		expect(await cost(5n)).toBe(1);
		await admin.query("alter table edges validate constraint credited");
		expect(await cost(5n)).toBe(0);
	},
);

postgres(
	"endpoint-proof: a credited CHECK cannot be dropped between the catalog read and commit",
	async ({ schema, admin, pool }) => {
		await admin.query(`${documents}
 create table edges(tenant text not null,person text not null,target bigint not null);
 alter table edges add constraint credited ${bound("person")};
 insert into edges values('a','u',1);set lock_timeout='100ms'`);
		const drop = "alter table edges drop constraint credited";
		let armed = false;
		const blocked: string[] = [];
		const driver = instrument(pool, async (sql, _client, send) => {
			const result = await send();
			if (armed && sql !== "COMMIT") {
				const stage = sql.startsWith("BEGIN")
					? "lock"
					: sql.includes("pg_constraint")
						? "catalog"
						: "data";
				await expect(admin.query(drop)).rejects.toMatchObject({ code: "55P03" });
				blocked.push(stage);
				// Revoked after the snapshot: this operation keeps it, the next does not.
				if (stage === "catalog") await admin.query("delete from edges");
			}
			return result;
		});
		const run = await setup(driver.pool, schema);
		armed = true;
		expect((await run.checkKey(context, "1"))?.allowed).toBe(true);
		expect(blocked).toEqual(["lock", "catalog", "data"]);
		armed = false;
		expect((await run.checkKey(context, "1"))?.allowed).toBe(false);
		await admin.query(`${drop};insert into edges values('a','',1)`);
		await expect(run.checkKey(context, "1")).rejects.toThrow("RESOURCE_INVALID");
	},
);

postgres(
	"endpoint-proof: seeded comparison with a scanned copy of the same edges",
	async ({ schema, admin, pool }) => {
		let state = 20251225;
		const random = (n: number) => {
			state = (Math.imul(state, 1103515245) + 12345) >>> 0;
			return Math.floor((state / 2 ** 32) * n);
		};
		const people = ["u", "é", "😀".repeat(32), "x".repeat(128), " ", "U"];
		const shape = (check: string) => `(tenant text not null,person text not null ${check},
 target bigint not null,status text,starts timestamptz,expires timestamptz)`;
		await admin.query(`${documents}
 create table proven${shape(bound("person"))};create table scanned${shape("")}`);
		const run = async (table: string, log: string[]) => {
			const driver = instrument(pool, (sql, _client, send) => {
				log.push(sql);
				return send();
			});
			return setup(driver.pool, schema, {
				...edge(schema, table),
				terms: [{ column: col("status"), values: ["active"] }],
				starts: { column: col("starts", "timestamptz"), nullIsOpen: true },
				expires: { column: col("expires", "timestamptz"), nullIsOpen: true },
			});
		};
		const logs: [string[], string[]] = [[], []];
		const runs = [await run("proven", logs[0]), await run("scanned", logs[1])] as const;
		const times = [null, "-infinity", "infinity", "2000-01-01", "2999-01-01"];
		const seen = new Set<string>();
		for (let round = 0; round < 12; round++) {
			// Grants, revocations, expiry and rows of the other tenant change each round.
			const rows = Array.from({ length: random(120) }, () => [
				["a", "b"][random(2)],
				people[random(people.length)],
				1 + random(7),
				["active", "active", "ended", null][random(4)],
				times[random(times.length)],
				times[random(times.length)],
			]);
			for (const table of ["proven", "scanned"]) {
				await admin.query(`delete from ${table}`);
				await admin.query(
					`insert into ${table} select r->>0,r->>1,(r->>2)::bigint,r->>3,(r->>4)::timestamptz,(r->>5)::timestamptz
 from jsonb_array_elements($1::jsonb) r`,
					[JSON.stringify(rows)],
				);
			}
			for (const id of [people[random(people.length)] as string, "u"]) {
				const ctx = { ...context, actor: { type: "user", id } };
				const answers = await Promise.all(
					runs.map(async (r) => {
						const list = await r.pageWithTotal({ context: ctx, size: 6 });
						const points = [];
						for (const k of ["1", "2", "3", "7"]) points.push((await r.checkKey(ctx, k))?.allowed);
						return { keys: list.page.keys, total: list.total, points };
					}),
				);
				expect(answers[0]).toEqual(answers[1] as (typeof answers)[0]);
				seen.add(String(answers[0]?.total));
			}
			await expect(
				runs[0].checkKey({ ...context, actor: { type: "user", id: "" } }, "1"),
			).rejects.toThrow("REQUEST_INVALID");
		}
		expect(seen.size).toBeGreaterThan(2);
		expect([scans(logs[0]).length, scans(logs[1]).length > 100]).toEqual([0, true]);
	},
);
