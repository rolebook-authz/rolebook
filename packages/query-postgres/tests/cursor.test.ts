import { expect, test } from "bun:test";
import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";
import * as api from "../src/index.js";
import {
	registerQuerySource,
	type ListPage,
	type ListPageQuery,
	type QueryOptions,
	type ResolveAuthority,
} from "../src/index.js";
import { col, options, simple } from "./fixtures.js";
import { authority, context, instrument, tables } from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

const aad = Buffer.from("rolebook.query-postgres.cursor.v1");
function token(page: ListPage) {
	if (page.state === "end") throw Error("expected continuation");
	return page.cursor;
}

// Independent wire reader and authenticated invalid inputs exercise checks
// beyond GCM authentication, including unused base64 bits and zero padding.
function unpack(key: Uint8Array, token: string, bytes: number) {
	const [version, iv, data, tag] = token.split(".");
	if (version !== "1" || !iv || !data || !tag) throw Error("missing envelope");
	const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
	cipher.setAAD(aad);
	cipher.setAuthTag(Buffer.from(tag, "base64url"));
	const plain = Buffer.concat([cipher.update(Buffer.from(data, "base64url")), cipher.final()]);
	expect(plain.length).toBe(bytes);
	const end = 4 + plain.readUInt32BE();
	expect(plain.subarray(end).every((byte) => byte === 0)).toBe(true);
	return JSON.parse(plain.toString("utf8", 4, end));
}
function forge(key: Uint8Array, payload: unknown, alter?: (plain: Buffer) => void) {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(aad);
	const plain = Buffer.alloc(2048);
	plain.writeUInt32BE(plain.write(JSON.stringify(payload), 4));
	alter?.(plain);
	const data = Buffer.concat([cipher.update(plain), cipher.final()]);
	return [
		"1",
		iv.toString("base64url"),
		data.toString("base64url"),
		cipher.getAuthTag().toString("base64url"),
	].join(".");
}

const bad = { code: "CURSOR_INVALID", message: "CURSOR_INVALID" };
const part = { column: "title", direction: "asc", nulls: "last" } as const;
function sourceFor(schema: string) {
	return {
		...simple(schema),
		observable: [
			{ name: "title", column: col("title") },
			{ name: "amount", column: col("amount", "numeric") },
		],
		orders: [{ name: "titles", parts: [part] }],
	};
}
const fixture = `${tables};alter table documents add column title text not null,add column amount numeric;
insert into documents values ('a','private-frontier','hidden-title',1),('a','shown','public',2),('a','third','z',3),('b','foreign','other',4)`;

test("public runtime exports only the registration function and error class", () => {
	expect(Object.keys(api).sort()).toEqual(["ListError", "registerQuerySource"]);
});

postgres(
	"cursor-isolation: captured identities, registry, normalized operands and operation-independent scope",
	async ({ schema, pool, admin }) => {
		await admin.query(fixture);
		let resolves = 0;
		const resolve: ResolveAuthority = async ({ context: { actor } }) => {
			resolves++;
			const result = authority(["shown", "third"]);
			return {
				policy: { ...result.policy, resources: { document: { actions: ["read", "write"] } } },
				binding: { ...result.binding, subject: actor },
			};
		};
		const source = sourceFor(schema);
		const base = { ...options(source), pool, scanBudget: 1, resolve };
		const key = base.cursorKey.slice();
		const saved = structuredClone(source);
		const pending = registerQuerySource(base);
		base.cursorKey.fill(0);
		source.revision = "changed";
		source.orders.length = 0;
		const run = await pending;
		expect(Object.keys(run).sort()).toEqual(["checkKey", "count", "page", "pageWithTotal"]);
		expect(Object.isFrozen(run)).toBe(true);
		const where = [
			{ column: "amount", op: "lte", value: "9".repeat(5000) },
			{ column: "amount", op: "gte", value: "1" },
		] as const;
		const q = { context, size: 1, order: "titles", where };
		const page = await run.page(q);
		expect(page.keys).toEqual([]);
		expect(page.state).toBe("incomplete");
		const after = token(page);
		expect(after).not.toContain("private-frontier");
		expect(after).not.toContain("hidden-title");
		expect(token(await run.page(q))).not.toBe(after);
		const registry = [saved, [], [], [], "app.tenant_id"];
		const filters = [
			["amount", "gte", "1"],
			["amount", "lte", where[0].value],
		];
		const scope = (mode: string) =>
			createHash("sha256")
				.update(
					canonicalValueJson([
						1,
						registry,
						mode,
						"a",
						"user",
						"u",
						"session",
						filters,
						["titles", [part], 2048],
					]),
				)
				.digest("base64url");
		expect(unpack(key, after, 2048)).toEqual([
			scope("checked"),
			["hidden-title"],
			"private-frontier",
		]);
		const wrongMode = forge(key, [scope("other"), ["hidden-title"], "private-frontier"]);
		await expect(run.page({ ...q, after: wrongMode })).rejects.toMatchObject(bad);
		const opts = { ...base, cursorKey: key, source: saved, scanBudget: 3 };
		const full = await registerQuerySource(opts);
		const request = {
			...q,
			where: [...where].reverse(),
			context: structuredClone(context),
			after,
			size: 2,
		};
		const next = full.pageWithTotal(request);
		request.context.actor.id = "other";
		request.where.length = 0;
		request.size = 1;
		request.order = "key_asc";
		request.after = "";
		const result = await next;
		expect(result).toEqual({
			total: 2n,
			page: { keys: ["shown", "third"], state: "end", cursor: null },
		});
		for (const item of [result, result.page, result.page.keys, page, page.keys])
			expect(Object.isFrozen(item)).toBe(true);
		const exact = await full.pageWithTotal({ ...q, after });
		expect((await full.page({ ...q, after: token(exact.page) })).keys).toEqual(["third"]);
		const start = resolves;
		const variants = [
			{ context: { ...context, tenant: "b" } },
			{ context: { ...context, session: "other" } },
			{ context: { ...context, actor: { ...context.actor, id: "other" } } },
			{ context: { ...context, actor: { ...context.actor, type: "team" } } },
			{ order: "key_asc" },
			{ where: [] },
			{ where: [where[0], { ...where[1], value: "2" }] },
		];
		for (const change of variants)
			await expect(run.page({ ...q, ...change, after })).rejects.toMatchObject(bad);
		expect(resolves - start).toBe(variants.length);
		const changes: Partial<QueryOptions>[] = [
			{ source: { ...saved, name: "different" } },
			{ source: { ...saved, permission: "document:write" } },
			{ source: { ...saved, revision: "v2" } },
			{
				source: { ...saved, orders: [{ name: "titles", parts: [{ ...part, direction: "desc" }] }] },
			},
			{ source: { ...saved, orders: [{ name: "titles", parts: [part], cursorBytes: 8192 }] } },
			{ cursorKey: randomBytes(32) },
			{ tenantSetting: "app.other" },
			{
				authorityTables: [
					{
						schema,
						table: "members",
						name: "members",
						tenant: col("tenant"),
						columns: [col("person")],
					},
				],
			},
		];
		for (const change of changes) {
			const other = await registerQuerySource({ ...opts, ...change });
			await expect(other.pageWithTotal({ ...q, after })).rejects.toMatchObject(bad);
		}
		await expect(
			registerQuerySource({ ...opts, mode: "database" } as unknown as QueryOptions),
		).rejects.toThrow("SOURCE_INVALID");
		const denied = await registerQuerySource({
			...opts,
			resolve: async () => {
				throw Error("revoked");
			},
		});
		await expect(denied.page({ ...q, after: "invalid" })).rejects.toThrow("AUTHORITY_INVALID");
	},
);

postgres(
	"cursor-isolation: malformed wire, alternate encodings and authenticated invalid payloads",
	async ({ schema, pool, admin }) => {
		await admin.query(fixture);
		const driver = instrument(pool);
		const opts = {
			...options(sourceFor(schema)),
			pool: driver.pool,
			scanBudget: 1,
			resolve: async () => authority(),
		};
		const run = await registerQuerySource(opts);
		const q = { context, size: 1, order: "titles" };
		const key = opts.cursorKey;
		const after = token(await run.page(q));
		const [scope, values, last] = unpack(key, after, 2048);
		const good = [scope, values, last];
		const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		const alias = after.slice(0, -1) + alphabet[alphabet.indexOf(after.slice(-1)) + 1];
		const invalid = [
			"",
			"1",
			after.slice(1),
			`${after}=`,
			after.repeat(100),
			alias,
			after.replace(".", "/"),
			after.replace(".", "..").slice(0, -1),
			...[0, 2, 24, after.length - 5].map(
				(i) => after.slice(0, i) + (after[i] === "A" ? "B" : "A") + after.slice(i + 1),
			),
			...[
				null,
				{},
				[],
				[scope, values],
				[...good, 1],
				[scope, null, last],
				[scope, [], last],
				[scope, [null], last],
				[scope, [true], last],
				[scope, ["\0"], last],
				[scope, values, ""],
				[scope, values, 1],
			].map((x) => forge(key, x)),
			forge(key, good, (p) => p.writeUInt32BE(2045)),
			forge(key, good, (p) => p.writeUInt32BE(0)),
			forge(key, good, (p) => {
				p[2047] = 1;
			}),
			forge(key, good, (p) => {
				p[10] = 255;
			}),
		];
		driver.log.length = 0;
		for (const cursor of invalid)
			await expect(run.page({ ...q, after: cursor })).rejects.toMatchObject(bad);
		expect(driver.log.some((sql) => sql.includes(" AS r WHERE "))).toBe(false);
		expect(driver.releases.slice(-invalid.length).every((x) => !x.pending && !x.destroy)).toBe(
			true,
		);
	},
);

postgres(
	"public requests: no accessors, proxies, unknown keys or decoded positions before checkout",
	async ({ schema, pool, admin }) => {
		await admin.query(fixture);
		const driver = instrument(pool);
		const run = await registerQuerySource({
			...options(sourceFor(schema)),
			pool: driver.pool,
			resolve: async () => authority(),
		});
		const q = { context, size: 1 };
		let reads = 0;
		const getter = {
			get after() {
				reads++;
				return "";
			},
		};
		for (const input of [
			new Proxy(q, {}),
			Object.defineProperties({ ...q }, Object.getOwnPropertyDescriptors(getter)),
			{ ...q, after: null },
			{ ...q, after: undefined },
			{ ...q, after: { key: "a", values: [] } },
			{ ...q, [Symbol()]: 1 },
			{ ...q, where: new Array(1) },
			{
				...q,
				where: [
					{
						column: "title",
						get equals() {
							reads++;
							return "a";
						},
					},
				],
			},
			{ ...q, context: { ...context, actor: new Proxy(context.actor, {}) } },
			{ ...q, context: { ...context, session: "\ud800" } },
			{ ...q, order: "missing" },
			{ ...q, size: 101 },
			{ ...q, size: 0 },
		]) {
			await expect(run.page(input as ListPageQuery)).rejects.toThrow("REQUEST_INVALID");
		}
		await expect(run.count(q)).rejects.toThrow("REQUEST_INVALID");
		await expect(run.checkKey(context, "")).rejects.toThrow("REQUEST_INVALID");
		expect(reads).toBe(0);
		expect(driver.connects).toBe(1);
	},
);

postgres(
	"sort-and-wire: fixed sizes, long sort values, native binary comparison and deletion across seeks",
	async ({ schema, pool, admin }) => {
		await admin.query(`create table documents(tenant text,doc text,title text collate pg_catalog."und-x-icu",amount numeric,primary key(tenant,doc));
 insert into documents values ('a','a',repeat('A',700),1),('a','b','Z',2),('a','c','a',3),('a','d',null,4)`);
		const driver = instrument(pool);
		const opts = {
			...options(sourceFor(schema)),
			pool: driver.pool,
			resolve: async () => authority(["a", "b", "c", "d"]),
		};
		const q = { context, size: 1, order: "titles" };
		const run = await registerQuerySource(opts);
		const key = token(await run.page({ context, size: 1 }));
		expect(unpack(opts.cursorKey, key, 1024).slice(1)).toEqual([[], "a"]);
		expect((await run.page({ ...q, order: "key_asc", after: key })).keys).toEqual(["b"]);
		for (const indexed of [false, true]) {
			if (indexed)
				await admin.query(
					'create index seek on documents(tenant collate "C",title collate "C",doc collate "C")',
				);
			const rows = (
				await admin.query(
					'select doc from documents where tenant=$1 order by title collate "C" asc nulls last,doc collate "C"',
					["a"],
				)
			).rows;
			const keys: string[] = [];
			let page = await run.page(q);
			for (;;) {
				keys.push(...page.keys);
				if (page.state === "end") break;
				expect(page.cursor.length).toBe(42 + Math.ceil((2048 * 4) / 3));
				page = await run.page({ ...q, after: page.cursor });
			}
			expect(keys).toEqual(rows.map((r) => r.doc));
		}
		const after = token(await run.page(q));
		await admin.query("delete from documents where doc='a'");
		expect((await run.page({ ...q, after })).keys).toEqual(["b"]);
		await admin.query("update documents set title=repeat('A',5000) where doc='b'");
		await expect(run.page(q)).rejects.toThrow("PLAN_UNSUPPORTED");
		await expect(run.pageWithTotal(q)).rejects.toThrow("PLAN_UNSUPPORTED");
		expect(driver.log.at(-1)).toBe("ROLLBACK");
		expect(await run.count({ context })).toBe(3n);
		expect((await run.pageWithTotal({ ...q, size: 3 })).page.state).toBe("end");
		for (const cursorBytes of [8192, 65536] as const) {
			const large = await registerQuerySource({
				...opts,
				source: { ...opts.source, orders: [{ name: "titles", parts: [part], cursorBytes }] },
			});
			const position = token(await large.page(q));
			expect(unpack(opts.cursorKey, position, cursorBytes)[1]).toEqual(["A".repeat(5000)]);
			expect((await large.page({ ...q, after: position })).keys).toEqual(["c"]);
		}
	},
);

postgres(
	"sort-and-wire: authenticated values must be valid backend outputs before a seek",
	async ({ schema, pool, admin, major }) => {
		await admin.query(`create table documents(tenant text,doc bigint,day date,stamp timestamptz,price numeric,primary key(tenant,doc));
 insert into documents values ('a',1,'4714-11-24 BC','294276-12-31 23:59:59.999999+00',1.00),('a',2,'5874897-12-31','infinity','NaN')`);
		const source = {
			...simple(schema),
			key: col("doc", "int8"),
			observable: [
				{ name: "day", column: col("day", "date") },
				{ name: "stamp", column: col("stamp", "timestamptz") },
				{ name: "price", column: col("price", "numeric") },
			],
			orders: [
				{ name: "typed", parts: ["day", "stamp", "price"].map((column) => ({ ...part, column })) },
			],
		};
		const opts = { ...options(source), pool, resolve: async () => authority(["1", "2"]) };
		const run = await registerQuerySource(opts);
		const q = { context, size: 1, order: "typed" };
		const after = token(await run.page(q));
		expect((await run.page({ ...q, after })).keys).toEqual(["2"]);
		const [scope, [day, stamp, price], key] = unpack(opts.cursorKey, after, 2048);
		for (const values of [
			["4714-11-23 BC", stamp, price],
			["5874898-01-01", stamp, price],
			["2025-02-29", stamp, price],
			[day, "294277-01-01 00:00:00+00", price],
			[day, "2026-03-01T00:00:00Z", price],
			[day, "2026-03-01 00:00:00.1234567+00", price],
			[day, stamp, 1],
			[day, stamp, "01"],
			...(major === 13 ? [[day, stamp, "Infinity"]] : []),
		]) {
			await expect(
				run.page({ ...q, after: forge(opts.cursorKey, [scope, values, key]) }),
			).rejects.toMatchObject(bad);
		}
		for (const invalid of ["-0", "01", "9223372036854775808"])
			await expect(
				run.page({ ...q, after: forge(opts.cursorKey, [scope, [day, stamp, price], invalid]) }),
			).rejects.toMatchObject(bad);
	},
);
