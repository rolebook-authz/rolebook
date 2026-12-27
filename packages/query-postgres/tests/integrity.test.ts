import { expect } from "bun:test";
import type { RolebookPolicy } from "@rolebook/core";
import { registerQuerySource } from "../src/index.js";
import { col, options, simple } from "./fixtures.js";
import { authority, context, instrument } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

const policy: RolebookPolicy = {
	resources: {
		document: { actions: ["read"], parent: "project" },
		project: { actions: ["read"], recursive: true },
	},
	roles: {
		reader: { scope: "document", rules: [{ permission: "document:read", effect: "allow" }] },
		hidden: {
			scope: "document",
			rules: [{ permission: "document:read", effect: "deny", fields: ["title"] }],
		},
		blocked: { scope: "document", rules: [{ permission: "document:read", effect: "deny" }] },
	},
};
postgres(
	"resource-integrity: a bad prefix, field denial or whole denial poisons all of filtered U",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text,doc int,chain jsonb,unread jsonb,visible boolean,primary key(tenant,doc));
 insert into documents select 'a',i,'[{"type":"project","id":"p"}]',null,true from generate_series(1,4) i;
 insert into documents values('b',1,null,null,true)`);
		const source = {
			...simple(schema),
			key: col("doc", "int4"),
			ancestors: { jsonb: "chain" },
			facts: [{ fact: "unread", value: col("unread", "jsonb") }],
			observable: [{ name: "visible", column: col("visible", "boolean") }],
		};
		const binding = authority(["1", "2", "3", "4", "2", "3"]).binding;
		const assignments = binding.assignments.map((a, i) => ({
			...a,
			role: i === 4 ? "hidden" : i === 5 ? "blocked" : "reader",
		}));
		const config = {
			...options(source),
			pool,
			resolve: async () => ({ policy, binding: { ...binding, assignments } }),
		};
		const run = await registerQuerySource(config);
		const first = { context, size: 1 };
		const one = await registerQuerySource({ ...config, scanBudget: 1 });
		const where = [{ column: "visible", equals: true }];
		// Obtain genuine sealed cursors past both denials, scoped to each filter.
		async function throughDenials(query: typeof first & { where?: typeof where }) {
			let page = await one.page(query);
			expect(page.keys).toEqual(["1"]);
			for (let i = 0; i < 2; i++) {
				if (!page.cursor) throw Error("missing continuation");
				page = await one.page({ ...query, after: page.cursor });
				expect(page.state).toBe("incomplete");
			}
			if (!page.cursor) throw Error("missing denied position");
			return { ...query, after: page.cursor };
		}
		const resumed = await throughDenials(first);
		const filtered = await throughDenials({ ...first, where });
		expect(await run.pageWithTotal(resumed)).toEqual({
			page: { keys: ["4"], state: "end", cursor: null },
			total: 2n,
		});
		for (const id of [1, 2, 3]) {
			for (const defect of [
				"unread=to_jsonb(repeat('x',513))",
				'chain=\'[{"type":"document","id":"wrong"}]\'',
				'chain=\'[{"type":"project","id":"p"},{"type":"project","id":"p"}]\'',
			]) {
				await admin.query(
					`update documents set ${defect},visible=false where tenant='a' and doc=$1`,
					[id],
				);
				await expect(run.checkKey(context, String(id))).rejects.toThrow("RESOURCE_INVALID");
				expect((await run.checkKey(context, "4"))?.code).toBe("ALLOWED");
				await expect(run.count({ context })).rejects.toThrow("RESOURCE_INVALID");
				for (const q of [first, resumed]) {
					await expect(run.page(q)).rejects.toThrow("RESOURCE_INVALID");
					await expect(run.pageWithTotal(q)).rejects.toThrow("RESOURCE_INVALID");
				}
				// Only exclusion by the business predicate narrows the validation pass.
				const expected = id === 1 ? 1n : 2n;
				expect(await run.count({ context, where })).toBe(expected);
				expect((await run.page(filtered)).keys).toEqual(["4"]);
				expect((await run.pageWithTotal(filtered)).total).toBe(expected);
				await admin.query(
					`update documents set visible=true,unread=null,chain='[{"type":"project","id":"p"}]' where tenant='a' and doc=$1`,
					[id],
				);
			}
		}
		// The validation walk must cross its own batch boundary, even with budget one.
		await admin.query(`insert into documents select 'a',i,'[{"type":"project","id":"p"}]',null,true from generate_series(5,129) i;
 update documents set chain=null where doc=129`);
		await expect(one.page(first)).rejects.toThrow("RESOURCE_INVALID");
		// Resuming after 3 fills the page at 4, but validation must still reach denied row 129.
		await expect(one.page(resumed)).rejects.toThrow("RESOURCE_INVALID");
		await admin.query("delete from documents where doc=129");
		expect((await one.page(first)).keys).toEqual(["1"]);
		expect(await one.page(resumed)).toEqual({
			keys: ["4"],
			state: "more",
			cursor: expect.any(String),
		});
	},
);

postgres(
	"checkKey: missing authority, buffered null commit, multiplicity and malformed wire fail closed",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text,doc text,primary key(tenant,doc));
 insert into documents values ('b','foreign'),('a','ok'),('a','')`);
		let fault = "";
		const driver = instrument(pool, async (sql, _client, send, binds) => {
			if (sql === "COMMIT" && fault === "commit") throw Error("unacknowledged");
			const response = await send();
			if (sql.startsWith("SELECT ") && sql.includes(" AS r WHERE ")) {
				if (fault === "duplicate") {
					response.rows.push(response.rows[0]);
					response.rowCount++;
				}
				if (fault === "arity") response.rows[0].push(null);
				if (fault === "suffix") response.rows[0][1] = null;
				if (fault === "extra") {
					// One row more than the statement's own LIMIT, its last operand.
					const limit = Number(binds.at(-1));
					while (response.rows.length <= limit) response.rows.push(response.rows[0]);
					response.rowCount = response.rows.length;
				}
			}
			return response;
		});
		const run = await registerQuerySource({
			...options(simple(schema)),
			pool: driver.pool,
			scanBudget: 1,
			resolve: async () => {
				if (fault === "authority") throw Error("missing");
				return authority(["ok"]);
			},
		});
		const connects = driver.connects;
		await expect(run.checkKey(context, "")).rejects.toThrow("REQUEST_INVALID");
		await expect(run.checkKey({ ...context, tenant: "" }, "ok")).rejects.toThrow("REQUEST_INVALID");
		expect(driver.connects).toBe(connects);
		expect(await run.checkKey(context, "foreign")).toBeNull();
		expect((await run.checkKey(context, "ok"))?.allowed).toBe(true);
		// The empty document ID fails page validation. Both exact calls see two
		// candidates and reject the batch before decoding either one.
		await expect(run.page({ context, size: 1 })).rejects.toThrow("RESOURCE_INVALID");
		await expect(run.count({ context })).rejects.toThrow("BUDGET_EXCEEDED");
		await expect(run.pageWithTotal({ context, size: 1 })).rejects.toThrow("BUDGET_EXCEEDED");
		fault = "authority";
		await expect(run.checkKey(context, "foreign")).rejects.toThrow("AUTHORITY_INVALID");
		fault = "duplicate";
		await expect(run.checkKey(context, "ok")).rejects.toThrow("SOURCE_CHANGED");
		fault = "arity";
		await expect(run.checkKey(context, "ok")).rejects.toThrow("TRANSACTION_FAILED");
		await admin.query("delete from documents where doc=''");
		fault = "extra";
		await expect(run.page({ context, size: 1 })).rejects.toThrow("TRANSACTION_FAILED");
		fault = "";
		await admin.query("insert into documents values ('a','a')");
		const prefix = await run.page({ context, size: 1 });
		if (prefix.state !== "incomplete") throw Error("missing denied position");
		await admin.query("delete from documents where doc='a'");
		fault = "suffix";
		await expect(run.pageWithTotal({ context, size: 1, after: prefix.cursor })).rejects.toThrow(
			"TRANSACTION_FAILED",
		);
		fault = "commit";
		await expect(run.checkKey(context, "foreign")).rejects.toThrow("TRANSACTION_FAILED");
		expect(driver.releases.at(-1)).toMatchObject({ destroy: true, pending: 0 });
		await expect(run.pageWithTotal({ context, size: 1 })).rejects.toThrow("TRANSACTION_FAILED");
		expect(driver.releases).toHaveLength(driver.connects);
	},
);

postgres(
	"resource-integrity: a masked unbounded text fact is absent, integer facts retain opaque identity",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text,doc bigint,owner_id bigint,notes text,has_notes bool not null,primary key(tenant,doc));
 insert into documents values ('a',1,9223372036854775807,repeat('𐀀',257),false),('a',2,2,null,true)`);
		const source = {
			...simple(schema),
			key: col("doc", "int8"),
			facts: [
				{ fact: "ownerId", value: col("owner_id", "int8"), as: "id" },
				{ fact: "notes", value: col("notes"), present: "has_notes" },
			],
		} as const;
		const run = await registerQuerySource({
			...options(source),
			pool,
			resolve: async () => ({
				policy: {
					resources: { document: { actions: ["read"] } },
					roles: {
						reader: {
							scope: "document",
							rules: [
								{
									permission: "document:read",
									effect: "allow",
									where: {
										fact: "resource.ownerId",
										operator: "equals",
										value: "9223372036854775807",
									},
								},
							],
						},
					},
				},
				binding: authority(["1", "2"]).binding,
			}),
		});
		const prefix = await run.page({ context, size: 1 });
		expect(prefix.keys).toEqual(["1"]);
		if (!prefix.cursor) throw Error("missing continuation");
		const resumed = { context, size: 1, after: prefix.cursor };
		expect(await run.pageWithTotal(resumed)).toEqual({
			total: 1n,
			page: { keys: [], state: "end", cursor: null },
		});
		expect((await run.page(resumed)).keys).toEqual([]);
		await admin.query("update documents set has_notes=true where doc=1");
		await expect(run.page(resumed)).rejects.toThrow("RESOURCE_INVALID");
		await expect(run.pageWithTotal(resumed)).rejects.toThrow("RESOURCE_INVALID");
		await expect(run.count({ context })).rejects.toThrow("RESOURCE_INVALID");
	},
);

postgres(
	"public validity: a sealed denied position cannot hide invalid text, JSON or ancestry in the prefix",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text,doc int,notes text,payload jsonb,chain jsonb,primary key(tenant,doc));
 insert into documents select 'a',i,null,null,'[]' from generate_series(1,130)i`);
		for (const [mapping, broken] of [
			[{ facts: [{ fact: "notes", value: col("notes") }] }, "notes=repeat('x',513)"],
			[
				{ facts: [{ fact: "payload", value: col("payload", "jsonb") }] },
				"payload=to_jsonb(repeat('x',513))",
			],
			[{ ancestors: { jsonb: "chain" } }, "chain=null"],
		] as const) {
			const opts = {
				...options({ ...simple(schema), key: col("doc", "int4"), ...mapping }),
				pool,
				resolve: async () => authority(["2"]),
			};
			const run = await registerQuerySource({ ...opts, scanBudget: 1 });
			const first = await run.page({ context, size: 1 });
			if (first.state !== "incomplete") throw Error("expected denied position");
			const q = { context, size: 1, after: first.cursor };
			expect((await run.page(q)).keys).toEqual(["2"]);
			await admin.query(`update documents set ${broken} where doc=1`);
			await expect(run.page(q)).rejects.toThrow("RESOURCE_INVALID");
			const all = await registerQuerySource(opts);
			await expect(all.pageWithTotal(q)).rejects.toThrow("RESOURCE_INVALID");
			await expect(all.count({ context })).rejects.toThrow("RESOURCE_INVALID");
			await admin.query("update documents set notes=null,payload=null,chain='[]' where doc=1");
		}
	},
);
