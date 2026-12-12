import { expect, test } from "bun:test";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import { registerQuerySource } from "../src/index.js";
import { registerSnapshot } from "../src/lease.js";
import type { AuthorityTerm, QueryLease, ResolveAuthority } from "../src/types.js";
import { decodeScalar, validLiteral } from "../src/wire.js";
import { col } from "./fixtures.js";
import {
	authority,
	config,
	context,
	instrument,
	policy,
	readMembers,
	tables,
} from "./lease-fixtures.js";
import { postgres } from "./postgres.js";

postgres(
	"binding-on-empty: inspect the entire binding and the current policy before any work",
	async ({ admin, schema, pool }) => {
		await admin.query(tables);
		let result: any;
		const driver = instrument(pool);
		let calls = 0,
			work = 0,
			getters = 0;
		const opts = config(schema, driver.pool, async () => {
			calls++;
			return result;
		});
		const register = registerSnapshot(opts);
		Object.assign(opts.source, { table: "missing" });
		const run = await register;
		const operation = () =>
			run(context, async () => {
				work++;
				return 0n;
			});
		const { binding } = authority();
		const bad = [
			null,
			{},
			{ policy },
			{ binding },
			{ ...authority(), extra: true },
			{
				get policy() {
					getters++;
					return policy;
				},
				binding,
			},
			{
				policy,
				binding: {
					get subject() {
						getters++;
						return context.actor;
					},
					assignments: [],
				},
			},
			{ policy, binding: { ...binding, subject: new Proxy(context.actor, {}) } },
			{ policy, binding: { ...binding, subject: { ...context.actor, id: "U" } } },
			{ policy, binding: { ...binding, subject: { ...context.actor, type: "team" } } },
			{ policy, binding: { ...binding, principals: [context.actor] } },
			{
				policy,
				binding: {
					...binding,
					assignments: [
						{
							subject: { type: "user", id: "someone-else" },
							role: "unknown",
							scope: { resource: { type: "document", id: "x" }, appliesTo: "self" },
						},
					],
				},
			},
			{
				policy: {
					resources: { document: { actions: ["write"] } },
					roles: {
						reader: {
							scope: "document",
							rules: [{ permission: "document:write", effect: "allow" }],
						},
					},
				},
				binding,
			},
			{
				policy: {
					resources: {
						document: { actions: ["read"], parent: "folder" },
						folder: { actions: ["read"] },
					},
					roles: policy.roles,
				},
				binding,
			},
			{ policy: { resources: {}, roles: {} }, binding },
		];
		for (result of bad) await expect(operation()).rejects.toThrow("AUTHORITY_INVALID");
		expect(getters).toBe(0);
		expect(work).toBe(0);
		result = authority();
		expect(await operation()).toBe(0n);
		expect(calls).toBe(bad.length + 1);
		expect(work).toBe(1);
		expect(driver.releases.length).toBe(driver.connects);
		expect(driver.releases.every((r) => !r.destroy && !r.pending && !r.listeners)).toBe(true);
		// Only the two optional top-level binding slots treat undefined as omission.
		for (const optional of [
			{ context: undefined },
			{ principals: undefined },
			{ context: undefined, principals: undefined },
		]) {
			result = { policy, binding: { ...binding, ...optional } };
			const core = createAuthorizer(policy).bind(result.binding);
			expect(core.allowedScopes({ permission: "document:read", scopeType: "document" }).kind).toBe(
				"none",
			);
			expect(await operation()).toBe(0n);
		}
		result = { policy, binding: { ...binding, context: { missing: undefined } } };
		await expect(operation()).rejects.toThrow("AUTHORITY_INVALID");
		result = {
			policy,
			binding: {
				...binding,
				get principals() {
					getters++;
					return undefined;
				},
			},
		};
		await expect(operation()).rejects.toThrow("AUTHORITY_INVALID");
		expect(getters).toBe(0);
		const count = driver.connects;
		await expect(run({ ...context, tenant: "" }, async () => 0)).rejects.toThrow("REQUEST_INVALID");
		expect(driver.connects).toBe(count);
		result = authority(["d"]);
		const input = structuredClone(context);
		const check = run(input, async ({ bound, context: captured }) => {
			result.binding.assignments.length = 0;
			result.binding.subject.id = "other";
			expect(captured).toEqual(context);
			return bound.check({
				permission: "document:read",
				resource: trustedResource({ type: "document", id: "d" }, []),
			}).allowed;
		});
		input.actor.id = "other";
		expect(await check).toBe(true);
	},
);

postgres(
	"lease-lifetime: frozen narrow capability, independent upper bound and late reads",
	async ({ schema, admin, pool }) => {
		await admin.query(`${tables}; insert into members select 'a','u',i::text from generate_series(1,4096) i;
	insert into members values ('b','u','foreign')`);
		const driver = instrument(pool);
		const retained: QueryLease[] = [];
		let count = 0;
		const run = await registerQuerySource(
			config(schema, driver.pool, async function (this: unknown, lease) {
				expect(this).toBeUndefined();
				expect(Object.keys(lease).sort()).toEqual(["context", "instantMicros", "read"]);
				for (const x of [lease, lease.context, lease.context.actor])
					expect(Object.isFrozen(x)).toBe(true);
				retained.push(lease);
				try {
					count = (await readMembers(lease)).length;
				} catch {
					/* cannot clear the failure */
				}
				return authority();
			}),
		);
		await run.count({ context });
		expect(count).toBe(4096);
		await admin.query("insert into members values ('a','u','overflow')");
		await expect(run.count({ context })).rejects.toThrow("AUTHORITY_INVALID");
		const calls = driver.log.length;
		expect(retained).toHaveLength(2);
		for (const lease of retained) await expect(readMembers(lease)).rejects.toThrow("LEASE_CLOSED");
		expect(driver.log).toHaveLength(calls);
	},
);

postgres(
	"lease-lifetime: typed literal and instantaneous predicates, exact wire values and immutable results",
	async ({ schema, admin, pool, major }) => {
		const uuid = "aaaaabcd-1234-0000-0000-000000000000";
		await admin.query(`create table documents(tenant text not null,doc text primary key);
	create type state as enum ('open','closed'); create domain tag as state;
	create table members(tenant text not null,"p""id" varchar(10),active boolean,level tag,
	uid uuid,small integer,big bigint,amount numeric,day date,expires timestamptz,meta jsonb,"__proto__" text) partition by list(tenant);
	create table part partition of members default;
	insert into members values ('a','u',true,'open','${uuid}',-2147483648,9223372036854775807,
	12.3400,'0001-01-01 BC','2180-01-01 01:02:03.123456+00','{"list":[1,null]}','ok'),
	('a','u',false,'closed',null,null,null,'NaN','infinity','infinity','null',null),
	('a','u',null,null,null,null,null,null,null,null,null,null),
	('a','other',null,null,null,null,null,null,null,null,null,null),
	('b','u',null,null,null,null,null,null,null,null,null,null)`);
		const opts = config(schema, pool, async (lease) => {
			const terms: AuthorityTerm[] = [
				{ column: "big", op: "gte", value: "9223372036854775807" },
				{ column: "big", op: "lte", value: "9223372036854775807" },
				{ column: "amount", op: "gt", value: "12.33999" },
				{ column: "day", equals: "0001-01-01 BC" },
				{ column: "active", equals: true },
				{ column: "level", op: "gt", value: "closed" },
				{ column: "uid", equals: uuid },
				{ column: "small", equals: "-2147483648" },
				{ column: "expires", equals: "2180-01-01T01:02:03.123456Z" },
				{ column: 'p"id', equals: "u" },
			];
			const pending = lease.read("members", terms);
			terms.length = 0;
			const rows = await pending;
			expect(rows).toHaveLength(1);
			const first = rows[0] as Record<string, any>;
			expect(Object.getPrototypeOf(first)).toBeNull();
			for (const v of [rows, first, first.meta, first.meta.list])
				expect(Object.isFrozen(v)).toBe(true);
			expect({ ...first }).toEqual({
				'p"id': "u",
				active: true,
				level: "open",
				uid: uuid,
				small: "-2147483648",
				big: "9223372036854775807",
				amount: "12.3400",
				day: "0001-01-01 BC",
				expires: "2180-01-01 01:02:03.123456+00",
				meta: { list: [1, null] },
				["__proto__"]: "ok",
			});
			const all = await lease.read("members", [
				{ column: 'p"id', equals: "u" },
				{ column: "expires", op: "gt", at: "instant", orNull: true },
			]);
			expect(all).toHaveLength(3);
			expect(all.find((r) => r.active === false)?.amount).toBe("NaN");
			expect(all.find((r) => r.active === false)?.meta).toBeNull();
			expect(await lease.read("members", [{ column: "active", equals: null }])).toHaveLength(2);
			expect(await lease.read("members", [{ column: 'p"id', equals: "u' OR true--" }])).toEqual([]);
			expect(await lease.read("members", [{ column: "level", equals: "absent" }])).toEqual([]);
			if (major > 13)
				expect(
					await lease.read("members", [{ column: "amount", op: "lt", value: "Infinity" }]),
				).toHaveLength(1);
			return {
				policy: definePolicy({
					resources: { document: { actions: ["read"] } },
					roles: {
						reader: {
							scope: "document",
							rules: [{ permission: "document:read", effect: "allow" }],
						},
					},
				}),
				binding: authority().binding,
			};
		});
		opts.authorityTables[0] = {
			schema,
			table: "members",
			name: "members",
			tenant: col("tenant"),
			columns: [
				col('p"id'),
				col("active", "boolean"),
				col("level", "enum"),
				col("uid", "uuid"),
				col("small", "int4"),
				col("big", "int8"),
				col("amount", "numeric"),
				col("day", "date"),
				col("expires", "timestamptz"),
				col("meta", "jsonb"),
				col("__proto__"),
			],
		};
		const run = await registerSnapshot(opts);
		await run(context, async () => 0);
	},
);

postgres(
	"lease-lifetime: malformed filters are latched even on empty tables",
	async ({ schema, admin, pool }) => {
		await admin.query(
			`${tables};alter table members add column expires timestamptz,add column meta jsonb,add column day date,add column active boolean`,
		);
		let where: any,
			getters = 0;
		const driver = instrument(pool);
		const opts = config(schema, driver.pool, async (lease) => {
			try {
				await lease.read("members", where);
			} catch {
				/* ignored */
			}
			return authority();
		});
		opts.authorityTables[0]?.columns.push(
			col("expires", "timestamptz"),
			col("meta", "jsonb"),
			col("day", "date"),
			col("active", "boolean"),
		);
		const run = await registerSnapshot(opts);
		const eq = { column: "doc", equals: "d" },
			at = { column: "expires", op: "gt", at: "instant" };
		const cases = [
			undefined,
			null,
			Array(1),
			new Proxy([], {}),
			[new Proxy(eq, {})],
			[
				{
					...eq,
					get equals() {
						getters++;
						return "d";
					},
				},
			],
			[{ ...eq, equals: undefined }],
			[{ ...eq, [Symbol()]: true }],
			[{ ...eq, other: true }],
			[eq, eq],
			Array(17).fill(eq),
			[{ ...eq, op: "gt" }],
			[{ ...eq, column: "other" }],
			[{ ...eq, column: "meta" }],
			[{ ...eq, equals: false }],
			[{ ...at, column: "doc" }],
			[{ ...at, at: "now" }],
			[{ ...at, orNull: false }],
			[{ ...at, value: "infinity" }],
			[{ column: "active", op: "gt", value: true }],
			[{ column: "doc", op: "gt", value: null }],
			[{ column: "doc", op: "<>", value: "d" }],
			[{ column: "day", equals: "2025-02-29" }],
			[{ column: "expires", equals: "2024-01-01T10:01:02.1234567Z" }],
		];
		for (where of cases)
			await expect(run(context, async () => 0)).rejects.toThrow("AUTHORITY_INVALID");
		expect(getters).toBe(0);
		expect(driver.log.filter((sql) => sql.includes("LIMIT 4097"))).toHaveLength(0);
		for (where of [
			[{ column: "day", equals: "9999999-01-01" }],
			[{ column: "expires", equals: "999999-01-01 00:00:00+00" }],
		])
			await expect(run(context, async () => 0)).rejects.toThrow("AUTHORITY_INVALID");
		expect(driver.log.filter((sql) => sql.includes("LIMIT 4097"))).toHaveLength(2);
		const bad: ResolveAuthority = async (lease) => {
			await lease.read("unknown", []);
			return authority();
		};
		const unknown = await registerSnapshot(config(schema, pool, bad));
		await expect(unknown(context, async () => 0)).rejects.toThrow("AUTHORITY_INVALID");
	},
);

test("authority wire rejects malformed scalars and respects version-specific literals", () => {
	for (const [codec, values] of [
		[
			"numeric",
			["+3", "1.0e1", "01", "1".repeat(131073), `0.${"1".repeat(16384)}`, "1".repeat(147458)],
		],
		["date", ["0000-01-01", "00001-01-01", "2024-02-30", "today", "2024-01-01 00:00:00+00"]],
		[
			"timestamptz",
			[
				"2025-01-01",
				"2025-01-01 00:00:00+01",
				"2025-01-01T00:00:00+00",
				"2025-01-01 24:00:00+00",
				"2025-01-01 00:00:00.10+00",
			],
		],
		["text", ["x".repeat(513), "\0", "\ud800"]],
	] as const)
		for (const value of values) expect(validLiteral(codec, value, 18)).toBe(false);
	expect(validLiteral("numeric", "-0.10", 18)).toBe(true);
	expect(validLiteral("numeric", "Infinity", 13)).toBe(false);
	expect(validLiteral("numeric", "-Infinity", 14)).toBe(true);
	expect(validLiteral("jsonb", "null", 18)).toBe(false);
	expect(validLiteral("date", "0001-02-29 BC", 18)).toBe(true);
	expect(validLiteral("timestamptz", "2024-02-29T23:59:59.000000Z", 18)).toBe(true);
	for (const [codec, raw] of [
		["jsonb", "{"],
		["boolean", "t"],
		["int8", 42],
		["uuid", "x"],
		["timestamptz", "2020-01-01T00:00:00Z"],
	] as const)
		expect(() => decodeScalar(codec, raw, 18)).toThrow("TRANSACTION_FAILED");
});
