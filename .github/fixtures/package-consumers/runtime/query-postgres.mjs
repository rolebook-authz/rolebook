import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import * as api from "@rolebook/query-postgres";
import { Pool } from "pg";

assert.deepEqual(Object.keys(api).sort(), ["ListError", "registerQuerySource"]);
const smoke = process.argv[2] === "--smoke";
const owner = smoke ? undefined : process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
const required =
	process.argv[2] === "--required" ||
	/^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (!smoke && required && !owner)
	throw Error("Packed PostgreSQL contract requires a test database");
const pool = new Pool({
	connectionString: owner && (process.env.ROLEBOOK_QUERY_READER_URL || owner),
	max: 1,
});
const schema = `q_${randomUUID().replaceAll("-", "")}`;
const tenant = { name: "tenant", codec: "text" };
const source = {
	schema,
	table: "documents",
	name: "documents",
	revision: "1",
	tenant,
	key: { name: "doc", codec: "int8" },
	type: "document",
	permission: "document:read",
	ancestors: [],
	facts: [],
	observable: [],
};
const context = { tenant: "a", actor: { type: "user", id: "u" }, session: "session" };
const options = {
	pool,
	mode: "checked",
	source,
	cursorKey: randomBytes(32),
	authorityTables: [{ schema, table: "members", name: "members", tenant, columns: [source.key] }],
	async resolve(lease) {
		const subject = lease.context.actor;
		const rows = await lease.read("members", []);
		return {
			policy: {
				resources: { document: { actions: ["read"] } },
				roles: {
					reader: { scope: "document", rules: [{ permission: "document:read", effect: "allow" }] },
				},
			},
			binding: {
				subject,
				assignments: rows.map(({ doc }) => ({
					subject,
					role: "reader",
					scope: { resource: { type: "document", id: doc }, appliesTo: "self" },
				})),
			},
		};
	},
};
await assert.rejects(api.registerQuerySource({ ...options, cursorKey: new Uint8Array(31) }), {
	code: "SOURCE_INVALID",
});
assert.equal(pool.totalCount, 0);
if (!owner) {
	await pool.end();
	console.log("smoke");
} else {
	const admin = new Pool({ connectionString: owner, max: 1 });
	const commands = [];
	let releases = 0;
	try {
		const {
			rows: [{ role }],
		} = await pool.query("select quote_ident(current_user) as role");
		await admin.query(`create schema ${schema};
 create table ${schema}.documents(tenant text,doc bigint,primary key(tenant,doc));
 create table ${schema}.members(tenant text not null,doc bigint);
 create table ${schema}.roles(tenant text,doc bigint,active boolean,role text check(role in ('reader','guest')),primary key(tenant,doc));
 insert into ${schema}.roles values ('a',1,true,null),('a',2,false,'reader'),('b',2,true,'reader');
 create table ${schema}.links(tenant text not null,doc bigint not null,active boolean);
 insert into ${schema}.links values ('a',1,true),('a',1,true),('a',2,false),('b',2,true);
 grant usage on schema ${schema} to ${role};
 grant select on all tables in schema ${schema} to ${role};
 insert into ${schema}.documents values ('a',1),('a',2),('b',3);
 insert into ${schema}.members values ('a',1),('a',2),('b',3)`);
		pool.on("release", () => releases++);
		const client = await pool.connect();
		const query = client.query.bind(client);
		client.query = (input, ...args) => {
			commands.push(typeof input === "string" ? input : input.text);
			return query(input, ...args);
		};
		client.release();
		releases = 0;
		const run = await api.registerQuerySource(options);
		assert.equal(commands.length, 3);
		assert.match(commands[0], /^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/);
		assert.equal(commands[2], "COMMIT");
		assert.equal(releases, 1);
		commands.length = 0;
		await assert.rejects(
			api.registerQuerySource({
				...options,
				source: { ...source, key: { name: "missing", codec: "int8" } },
			}),
			{ code: "SOURCE_INVALID" },
		);
		assert.equal(commands.length, 3);
		assert.match(commands[0], /^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/);
		assert.equal(commands[2], "ROLLBACK");
		assert.equal(releases, 2);
		assert.equal(client.getTransactionStatus(), "I");
		const first = await run.pageWithTotal({ context, size: 1 });
		assert.equal(first.total, 2n);
		assert.equal(first.page.state, "more");
		assert.deepEqual(first.page.keys, ["1"]);
		assert.deepEqual((await run.page({ context, size: 1, after: first.page.cursor })).keys, ["2"]);
		assert.equal((await run.checkKey(context, "1")).allowed, true);
		assert.equal(await run.checkKey(context, "3"), null);
		const databases = [];
		for (const strategy of ["domain", "occurring", "auto"]) {
			const db = await api.registerQuerySource({ ...options, mode: "database", strategy });
			databases.push(db);
			const start = await db.page({ context, size: 1 });
			assert.deepEqual(start.keys, ["1"]);
			assert.equal(start.state, "more");
			assert.deepEqual(await db.pageWithTotal({ context, size: 1, after: start.cursor }), {
				page: { keys: ["2"], state: "end", cursor: null },
				total: 2n,
			});
			assert.equal(await db.count({ context }), 2n);
			assert.equal((await db.checkKey(context, "1")).allowed, true);
			await assert.rejects(db.page({ context, size: 1, after: first.page.cursor }), {
				code: "CURSOR_INVALID",
			});
		}
		const disclosed = {
			...options,
			source: { ...source, observable: [{ name: "id", column: source.key, aggregates: ["sum"] }] },
			dimensions: [],
		};
		const projection = await api.registerQuerySource(disclosed);
		const project = { id: "root.id" };
		const projected = await projection.projectPage({ context, size: 1 }, project);
		assert.equal(projected.rows[0].id, "1");
		assert.equal(
			(await projection.projectPage({ context, size: 1, after: projected.cursor }, project)).rows[0]
				.id,
			"2",
		);
		const feed = await api.registerQuerySource({
			...disclosed,
			mode: "database",
			strategy: "domain",
		});
		const selected = await feed.select({ context }, { project, limit: 1 });
		assert.equal(selected.state, "more");
		assert.equal(
			(await feed.select({ context }, { project, after: selected.cursor })).rows[0].id,
			"2",
		);
		assert.equal(
			(await feed.aggregate({ context }, { project: { sum: "sum:root.id" }, group: [] })).rows[0]
				.sum,
			"3",
		);
		await assert.rejects(feed.page({ context, size: 1, after: selected.cursor }), {
			code: "CURSOR_INVALID",
		});
		const linked = await api.registerQuerySource({
			...disclosed,
			mode: "database",
			strategy: "occurring",
			source: {
				...disclosed.source,
				relationships: [
					{
						schema,
						table: "links",
						tenant,
						fact: "linked",
						left: source.key,
						leftValue: { from: "key" },
						terms: [{ column: { name: "active", codec: "boolean" }, values: [true] }],
						coverage: "authoritative-table",
					},
				],
			},
			async resolve(lease) {
				const result = await options.resolve(lease);
				result.policy.roles.reader.rules[0].where = {
					fact: "resource.linked",
					operator: "equals",
					value: true,
				};
				return result;
			},
		});
		assert.equal((await linked.checkKey(context, "2")).allowed, false);
		assert.deepEqual((await linked.pageWithTotal({ context, size: 2 })).page.keys, ["1"]);
		assert.equal(
			(await linked.aggregate({ context }, { project: { n: "count" }, group: [] })).rows[0].n,
			1n,
		);
		const scalarOptions = {
			...disclosed,
			source: {
				...disclosed.source,
				relationships: [
					{
						schema,
						table: "roles",
						tenant,
						fact: "access",
						left: source.key,
						leftValue: { from: "key" },
						terms: [{ column: { name: "active", codec: "boolean" }, values: [true] }],
						scalar: { column: { name: "role", codec: "text" } },
						coverage: "authoritative-table",
					},
				],
			},
			async resolve(lease) {
				const result = await options.resolve(lease);
				result.policy.roles.reader.rules[0].where = {
					fact: "resource.access",
					operator: "exists",
					value: true,
				};
				return result;
			},
		};
		const checkedScalar = await api.registerQuerySource(scalarOptions);
		assert.deepEqual(
			(await checkedScalar.projectPage({ context, size: 2 }, project)).rows.map((r) => r.id),
			["1"],
		);
		for (const strategy of ["domain", "occurring"]) {
			const scalar = await api.registerQuerySource({
				...scalarOptions,
				mode: "database",
				strategy,
			});
			assert.equal((await scalar.checkKey(context, "1")).allowed, true);
			assert.equal((await scalar.checkKey(context, "2")).allowed, false);
			assert.equal((await scalar.pageWithTotal({ context, size: 1 })).total, 1n);
			assert.deepEqual(
				(await scalar.select({ context }, { project })).rows.map((r) => r.id),
				["1"],
			);
			assert.equal(
				(await scalar.aggregate({ context }, { project: { n: "count" }, group: [] })).rows[0].n,
				1n,
			);
		}
		await admin.query(`delete from ${schema}.members where tenant='a'`);
		assert.equal(await run.count({ context }), 0n);
		for (const db of databases) assert.equal(await db.count({ context }), 0n);
		assert.deepEqual((await run.page({ context, size: 1, after: first.page.cursor })).keys, []);
		console.log("postgres");
	} finally {
		await pool.end();
		try {
			await admin.query(`drop schema if exists ${schema} cascade`);
		} finally {
			await admin.end();
		}
	}
}
