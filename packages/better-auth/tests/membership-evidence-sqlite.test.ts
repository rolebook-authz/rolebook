import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
/**
 * Membership evidence (internal, increment 1A) on real in-memory SQLite: configuration capture and
 * refusal, single and membership-table modes, exact read-back against non-exact matches (NOCASE
 * collation, integer affinity), lossless text (invalid UTF, U+FFFD, byte order marks, NUL, the
 * empty string, UTF-16 databases), storage classes checked before any driver value is trusted,
 * duplicates counted before eligibility, suspension and tenure, SQLite's quoted-identifier
 * fallback, SQL binding, input capture and database errors.
 */
import { Buffer } from "node:buffer";
import type { QueryExecutor } from "../src/directory.js";
import { RolebookConfigurationError } from "../src/errors.js";
import {
	createMembershipEvidenceReader,
	type MembershipEvidenceReader,
} from "../src/membership-evidence.js";
import { resolveTables } from "../src/tables.js";

const tables = resolveTables(undefined);
const sqlite = { tables, dialect: "sqlite" as const };

/** A real SQLite executor that records every statement and its bound values. */
function open(schema: string) {
	const db = new Database(":memory:");
	db.exec(schema);
	const calls: { sql: string; values: readonly unknown[] }[] = [];
	const executor: QueryExecutor = {
		async query(sql, values = []) {
			calls.push({ sql, values });
			return { rows: db.query(sql).all(...(values as never[])) } as never;
		},
	};
	return { db, executor, calls };
}

/**
 * A SQLite user row for 'alice' as the reader projects it: the hex of the stored UTF-8 bytes, and
 * the encoding probe `hex(CAST('A' AS BLOB))` of a UTF-8 database.
 */
const ALICE = { u_id: "616C696365", rb_encoding: "41" };

/** Every lookup value is bound as one string: the fixed prefix `x`, then the value unchanged. */
const bound = (...values: string[]) => values.map((value) => `x${value}`);

/** The number of anonymous `?` parameters in a statement. */
const parameters = (sql: string | undefined) => sql?.match(/\?/g)?.length ?? 0;

/** A real SQLite database in one of the three text encodings, with a recording executor. */
function encoded(encoding: string, schema: string) {
	const db = new Database(":memory:");
	db.exec(`PRAGMA encoding = '${encoding}'`);
	db.exec(schema);
	const calls: { sql: string; values: readonly unknown[] }[] = [];
	const executor: QueryExecutor = {
		async query(sql, values = []) {
			calls.push({ sql, values });
			return { rows: db.query(sql).all(...(values as never[])) } as never;
		},
	};
	return { db, executor, calls };
}

const ENCODINGS = ["UTF-8", "UTF-16le", "UTF-16be"] as const;

const USER_TABLE = `CREATE TABLE "user" (id TEXT NOT NULL, status TEXT, banned INTEGER, incarnation TEXT);`;
const MEMBERSHIP_TABLE = `CREATE TABLE workspace_member (workspace_id TEXT, user_id TEXT, tenure TEXT, status TEXT);`;

const membershipOptions = (extra: Record<string, unknown> = {}) => ({
	mode: "membership-table",
	membership: {
		table: "workspace_member",
		tenant: "workspace_id",
		subject: "user_id",
		tenure: "tenure",
		eligibility: { column: "status", equals: "active" },
		...extra,
	},
});

const read = (
	reader: MembershipEvidenceReader,
	executor: QueryExecutor,
	tenantId: string,
	userId: string,
	purpose: "read" | "write" = "read",
) => reader.readEvidence({ executor, tenantId, userId, purpose });

function refused(
	options: unknown,
	message: RegExp,
	context: Parameters<typeof createMembershipEvidenceReader>[1] = sqlite,
) {
	let error: unknown;
	try {
		createMembershipEvidenceReader(options, context);
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeInstanceOf(RolebookConfigurationError);
	expect((error as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
	expect((error as Error).message).toMatch(message);
}

describe("configuration", () => {
	test("refuses malformed and ambiguous options", () => {
		refused(undefined, /tenancy must be a plain object/);
		refused([], /tenancy must be a plain object/);
		refused(Object.create({ mode: "single" }), /tenancy must be a plain object/);
		refused({ mode: "single", tenantId: "t", extra: 1 }, /tenancy\.extra is not a known option/);
		refused({ mode: "organization" }, /mode must be "single" or "membership-table"/);
		refused({}, /mode must be/);
		refused({ mode: "single" }, /tenancy\.tenantId must be a non-empty/);
		refused({ mode: "single", tenantId: "" }, /tenancy\.tenantId/);
		refused({ mode: "single", tenantId: "a\uD800" }, /well-formed/);
		refused(
			{ mode: "single", tenantId: "t", membership: membershipOptions().membership },
			/not used in single mode/,
		);
		refused({ ...membershipOptions(), tenantId: "t" }, /only for single mode/);
		refused({ mode: "membership-table" }, /tenancy\.membership must be a plain object/);
		refused(membershipOptions({ role: "role" }), /membership\.role is not a known option/);
		refused({ [Symbol("x")]: 1 }, /only string keys/);
		const accessor = { mode: "single" };
		Object.defineProperty(accessor, "tenantId", { get: () => "t", enumerable: true });
		refused(accessor, /tenancy\.tenantId must be a data property/);
		const hidden = { mode: "single" };
		Object.defineProperty(hidden, "tenantId", { value: "t", enumerable: false });
		refused(hidden, /must be enumerable/);
	});

	test("validates every SQL name with the safe identifier convention", () => {
		refused(
			membershipOptions({ table: "workspace-member" }),
			/membership\.table must be a SQL identifier/,
		);
		refused(membershipOptions({ tenant: '"x"' }), /membership\.tenant must be a SQL identifier/);
		refused(membershipOptions({ tenure: "a".repeat(64) }), /membership\.tenure/);
		refused(membershipOptions({ subject: 1 }), /membership\.subject/);
		refused(
			membershipOptions({ eligibility: { column: "x;drop", equals: "a" } }),
			/eligibility\.column/,
		);
		refused(
			{ mode: "single", tenantId: "t", user: { incarnation: "in carnation" } },
			/user\.incarnation/,
		);
	});

	test("refuses columns that alias each other (SQLite names are case-insensitive)", () => {
		refused(membershipOptions({ tenure: "user_id" }), /names the column "user_id" more than once/);
		refused(membershipOptions({ tenure: "Workspace_ID" }), /more than once/);
		refused(
			membershipOptions({ eligibility: { column: "tenure", equals: "active" } }),
			/more than once/,
		);
		refused(
			{ mode: "single", tenantId: "t", user: { incarnation: "ID" } },
			/user \(with the user ID column\)/,
		);
		refused(
			{
				mode: "single",
				tenantId: "t",
				user: { incarnation: "incarnation", eligibility: { column: "incarnation", equals: "x" } },
			},
			/more than once/,
		);
		refused(membershipOptions({ table: "User" }), /must not be the Better Auth user table/);
	});

	test("refuses eligibility values that are not exact text or boolean", () => {
		for (const equals of [1, null, undefined, ["active"], "a\uD800", new String("active")])
			refused(
				membershipOptions({ eligibility: { column: "status", equals } }),
				/equals must be a boolean or a well-formed string/,
			);
		// The empty string is an exact value, not a missing one.
		expect(() =>
			createMembershipEvidenceReader(
				membershipOptions({ eligibility: { column: "status", equals: "" } }),
				sqlite,
			),
		).not.toThrow();
		refused(membershipOptions({ eligibility: { column: "status" } }), /equals/);
		refused(
			membershipOptions({ eligibility: { column: "status", equals: "a", not: "b" } }),
			/eligibility\.not is not a known option/,
		);
	});

	test("PostgreSQL compares quoted names exactly; SQLite folds case", () => {
		const postgres = { tables, dialect: "postgres" as const };
		// Distinct quoted PostgreSQL columns and tables.
		expect(() =>
			createMembershipEvidenceReader(membershipOptions({ tenure: "Workspace_ID" }), postgres),
		).not.toThrow();
		expect(() =>
			createMembershipEvidenceReader(
				{ mode: "single", tenantId: "t", user: { incarnation: "ID" } },
				postgres,
			),
		).not.toThrow();
		expect(() =>
			createMembershipEvidenceReader(membershipOptions({ table: "User" }), postgres),
		).not.toThrow();
		// Genuine collisions are refused on both dialects.
		for (const context of [sqlite, postgres]) {
			refused(membershipOptions({ tenure: "workspace_id" }), /more than once/, context);
			refused(
				{ mode: "single", tenantId: "t", user: { incarnation: "id" } },
				/user \(with the user ID column\)/,
				context,
			);
			refused(
				membershipOptions({ table: "user" }),
				/must not be the Better Auth user table/,
				context,
			);
		}
		// Another PostgreSQL schema is another table; the same schema, exactly named, is not.
		const scoped = { tables: resolveTables({ schema: "auth" }), dialect: "postgres" as const };
		expect(() =>
			createMembershipEvidenceReader(membershipOptions({ table: "user", schema: "app" }), scoped),
		).not.toThrow();
		expect(() =>
			createMembershipEvidenceReader(membershipOptions({ table: "user", schema: "Auth" }), scoped),
		).not.toThrow();
		refused(membershipOptions({ table: "user" }), /must not be the Better Auth user table/, scoped);
		refused(
			membershipOptions({ table: "user", schema: "auth" }),
			/must not be the Better Auth user table/,
			scoped,
		);
	});

	test("PostgreSQL-only schemas and unknown dialects are refused", () => {
		refused(membershipOptions({ schema: "app" }), /membership\.schema is PostgreSQL only/);
		refused({ mode: "single", tenantId: "t" }, /betterAuthTables\.schema is PostgreSQL only/, {
			tables: resolveTables({ schema: "auth" }),
			dialect: "sqlite",
		});
		refused({ mode: "single", tenantId: "t" }, /dialect/, {
			tables,
			dialect: "mysql" as never,
		});
		refused(membershipOptions({ schema: "bad schema" }), /membership\.schema/, {
			tables,
			dialect: "postgres",
		});
	});

	test("the captured configuration is immutable: later changes to the options change nothing", async () => {
		const { db, executor } = open(USER_TABLE + MEMBERSHIP_TABLE);
		db.run(`INSERT INTO "user" (id) VALUES ('alice')`);
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't1', 'active')`);
		const options = membershipOptions();
		const reader = createMembershipEvidenceReader(options, sqlite);
		(options.membership as { tenant: string }).tenant = "user_id";
		(options.membership.eligibility as { equals: string }).equals = "suspended";
		(options as { mode: string }).mode = "single";
		expect(Object.isFrozen(reader)).toBe(true);
		const evidence = await read(reader, executor, "acme", "alice");
		expect(evidence).toEqual({
			mode: "membership-table",
			tenantId: "acme",
			userId: "alice",
			membershipIncarnation: "t1",
		});
		expect(Object.isFrozen(evidence)).toBe(true);
	});
});

describe("single mode", () => {
	const setup = (user?: Record<string, unknown>) => {
		const world = open(USER_TABLE);
		const reader = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme", ...(user === undefined ? {} : { user }) },
			sqlite,
		);
		return { ...world, reader };
	};

	test("an existing user is a member of the pinned tenant only; no member table is read", async () => {
		const { db, executor, calls, reader } = setup();
		db.run(`INSERT INTO "user" (id) VALUES ('alice')`);
		expect(reader.mode).toBe("single");
		expect(await read(reader, executor, "acme", "alice")).toEqual({
			mode: "single",
			tenantId: "acme",
			userId: "alice",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.sql).not.toMatch(/member/i);
		expect(calls[0]?.values).toEqual(bound("alice"));
		expect(parameters(calls[0]?.sql)).toBe(1);
		// A foreign tenant has no members, and is refused before any read.
		expect(await read(reader, executor, "beta", "alice")).toBeUndefined();
		expect(await read(reader, executor, "ACME", "alice")).toBeUndefined();
		expect(calls).toHaveLength(1);
		expect(await read(reader, executor, "acme", "bob")).toBeUndefined();
	});

	test("an exact read-back defeats non-exact matches and duplicates", async () => {
		const { db, executor } = open(`CREATE TABLE "user" (id TEXT COLLATE NOCASE NOT NULL);`);
		const single = createMembershipEvidenceReader({ mode: "single", tenantId: "acme" }, sqlite);
		db.run(`INSERT INTO "user" VALUES ('ALICE')`);
		// NOCASE finds 'ALICE' for 'alice': one row, but not exactly that ID.
		expect(await read(single, executor, "acme", "alice")).toBeUndefined();
		expect(await read(single, executor, "acme", "ALICE")).toMatchObject({ userId: "ALICE" });
		db.run(`INSERT INTO "user" VALUES ('alice')`);
		// Two candidates, one of them exact: ambiguous, so nobody.
		expect(await read(single, executor, "acme", "alice")).toBeUndefined();
		expect(await read(single, executor, "acme", "ALICE")).toBeUndefined();
	});

	test("text and boolean eligibility are exact and typed; null never admits", async () => {
		const text = setup({ eligibility: { column: "status", equals: "active" } });
		text.db.run(
			`INSERT INTO "user" (id, status) VALUES ('a', 'active'), ('b', 'Active'), ('c', NULL), ('d', 'disabled')`,
		);
		expect(await read(text.reader, text.executor, "acme", "a")).toMatchObject({ userId: "a" });
		for (const id of ["b", "c", "d"])
			expect(await read(text.reader, text.executor, "acme", id)).toBeUndefined();

		const flag = setup({ eligibility: { column: "banned", equals: false } });
		flag.db.run(
			`INSERT INTO "user" (id, banned) VALUES ('a', 0), ('b', 1), ('c', NULL), ('d', 'false'), ('e', 2), ('f', '0')`,
		);
		expect(await read(flag.reader, flag.executor, "acme", "a")).toMatchObject({ userId: "a" });
		// '0' stored as text in an INTEGER column is converted by affinity: still 0, admitted.
		expect(await read(flag.reader, flag.executor, "acme", "f")).toMatchObject({ userId: "f" });
		for (const id of ["b", "c", "d", "e"])
			expect(await read(flag.reader, flag.executor, "acme", id)).toBeUndefined();

		const on = setup({ eligibility: { column: "banned", equals: true } });
		on.db.run(`INSERT INTO "user" (id, banned) VALUES ('a', 1), ('b', 0)`);
		expect(await read(on.reader, on.executor, "acme", "a")).toMatchObject({ userId: "a" });
		expect(await read(on.reader, on.executor, "acme", "b")).toBeUndefined();
	});

	test("an empty eligibility string matches exactly the empty text", async () => {
		const { db, executor, reader } = setup({ eligibility: { column: "status", equals: "" } });
		db.run(
			`INSERT INTO "user" (id, status) VALUES ('a', ''), ('b', NULL), ('c', ' '), ('d', 'active'), ('e', X'')`,
		);
		expect(await read(reader, executor, "acme", "a")).toMatchObject({ userId: "a" });
		// NULL, a space, a non-empty value and an empty blob are not the empty text.
		for (const id of ["b", "c", "d", "e"])
			expect(await read(reader, executor, "acme", id)).toBeUndefined();
	});

	test("storage classes are checked before a driver value is trusted", async () => {
		const world = open(
			`CREATE TABLE "user" (id TEXT NOT NULL, flag, status, incarnation INTEGER, real_flag REAL);`,
		);
		world.db.run(`INSERT INTO "user" (id, flag, status, incarnation, real_flag) VALUES
			('int', 1, 'active', 'u-1', 1),
			('real', 1.0, 'active', 'u-1', 1),
			('text', '1', 'active', 'u-1', 1),
			('blob', X'01', 'active', 'u-1', 1),
			('big', 9007199254740993, 'active', 'u-1', 1),
			('blobtext', 1, X'616374697665', 'u-1', 1),
			('intinc', 1, 'active', 7, 1)`);
		const typeOf = (id: string, column: string) =>
			(
				world.db.query(`SELECT typeof(${column}) AS t FROM "user" WHERE id = ?`).get(id) as {
					t: string;
				}
			).t;
		expect(typeOf("real", "flag")).toBe("real");
		expect(typeOf("text", "flag")).toBe("text");
		expect(typeOf("intinc", "incarnation")).toBe("integer");
		expect(typeOf("int", "real_flag")).toBe("real");
		const flag = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme", user: { eligibility: { column: "flag", equals: true } } },
			sqlite,
		);
		expect(await read(flag, world.executor, "acme", "int")).toMatchObject({ userId: "int" });
		// REAL 1.0, TEXT '1', a BLOB and an integer other than 0 or 1 are not booleans.
		for (const id of ["real", "text", "blob", "big"])
			expect(await read(flag, world.executor, "acme", id)).toBeUndefined();
		// A REAL column's 1 is stored as 1.0: never a boolean.
		const real = createMembershipEvidenceReader(
			{
				mode: "single",
				tenantId: "acme",
				user: { eligibility: { column: "real_flag", equals: true } },
			},
			sqlite,
		);
		expect(await read(real, world.executor, "acme", "int")).toBeUndefined();
		// A BLOB holding the bytes of 'active' is not the text 'active'.
		const status = createMembershipEvidenceReader(
			{
				mode: "single",
				tenantId: "acme",
				user: { eligibility: { column: "status", equals: "active" } },
			},
			sqlite,
		);
		expect(await read(status, world.executor, "acme", "int")).toMatchObject({ userId: "int" });
		expect(await read(status, world.executor, "acme", "blobtext")).toBeUndefined();
		// An INTEGER incarnation is not text: no decimal rendering is passed off as one.
		const incarnation = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } },
			sqlite,
		);
		expect(await read(incarnation, world.executor, "acme", "int")).toMatchObject({
			userIncarnation: "u-1",
		});
		expect(await read(incarnation, world.executor, "acme", "intinc")).toBeUndefined();
		// The user ID itself must be text.
		const ids = open(`CREATE TABLE "user" (id);`);
		ids.db.run(`INSERT INTO "user" VALUES (7), (X'62')`);
		const plain = createMembershipEvidenceReader({ mode: "single", tenantId: "acme" }, sqlite);
		expect(await read(plain, ids.executor, "acme", "7")).toBeUndefined();
		expect(await read(plain, ids.executor, "acme", "b")).toBeUndefined();
	});

	test("the user incarnation is carried exactly; a null or empty one admits nobody", async () => {
		const { db, executor, reader } = setup({ incarnation: "incarnation" });
		db.run(
			`INSERT INTO "user" (id, incarnation) VALUES ('a', 'u-1'), ('b', NULL), ('c', ''), ('d', 7)`,
		);
		expect(await read(reader, executor, "acme", "a")).toEqual({
			mode: "single",
			tenantId: "acme",
			userId: "a",
			userIncarnation: "u-1",
		});
		expect(await read(reader, executor, "acme", "b")).toBeUndefined();
		expect(await read(reader, executor, "acme", "c")).toBeUndefined();
		// A TEXT column stores an inserted 7 as the text '7'.
		expect(await read(reader, executor, "acme", "d")).toMatchObject({ userIncarnation: "7" });
		// A reissued account ID with a new incarnation is different evidence.
		db.run(`UPDATE "user" SET incarnation = 'u-2' WHERE id = 'a'`);
		expect(await read(reader, executor, "acme", "a")).toMatchObject({ userIncarnation: "u-2" });
	});

	test("renamed Better Auth user table and ID column", async () => {
		const world = open(`CREATE TABLE account_user (uid TEXT NOT NULL);`);
		world.db.run(`INSERT INTO account_user VALUES ('alice')`);
		const reader = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme" },
			{
				tables: resolveTables({ user: "account_user", fields: { userId: "uid" } }),
				dialect: "sqlite",
			},
		);
		expect(await read(reader, world.executor, "acme", "alice")).toMatchObject({ userId: "alice" });
		expect(world.calls[0]?.sql).toContain('FROM main."account_user" AS u');
	});
});

describe("membership-table mode", () => {
	const setup = (options: unknown = membershipOptions()) => {
		const world = open(USER_TABLE + MEMBERSHIP_TABLE);
		world.db.run(`INSERT INTO "user" (id, incarnation) VALUES ('alice', 'u-1'), ('bob', 'u-1')`);
		return { ...world, reader: createMembershipEvidenceReader(options, sqlite) };
	};

	test("exact tenant, subject and tenure; both incarnations kept distinct", async () => {
		const { db, executor, calls, reader } = setup({
			...membershipOptions(),
			user: { incarnation: "incarnation" },
		});
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-1', 'active')`);
		expect(reader.mode).toBe("membership-table");
		expect(await read(reader, executor, "acme", "alice")).toEqual({
			mode: "membership-table",
			tenantId: "acme",
			userId: "alice",
			membershipIncarnation: "t-1",
			userIncarnation: "u-1",
		});
		expect(calls[0]?.values).toEqual(bound("acme", "alice", "alice"));
		expect(parameters(calls[0]?.sql)).toBe(3);
		expect(calls[0]?.sql).not.toMatch(/role/i);
		// Mismatched tenant or subject.
		expect(await read(reader, executor, "beta", "alice")).toBeUndefined();
		expect(await read(reader, executor, "acme", "bob")).toBeUndefined();
		expect(await read(reader, executor, "acme", "carol")).toBeUndefined();
	});

	test("a membership row without its user row, or with duplicate user rows, admits nobody", async () => {
		const { db, executor, reader } = setup();
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'carol', 't-1', 'active')`);
		expect(await read(reader, executor, "acme", "carol")).toBeUndefined();
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-1', 'active')`);
		db.run(`INSERT INTO "user" (id) VALUES ('alice')`);
		expect(await read(reader, executor, "acme", "alice")).toBeUndefined();
	});

	test("duplicates are counted before eligibility: mixed active and disabled rows admit nobody", async () => {
		const { db, executor, reader } = setup();
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-1', 'active')`);
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-2', 'disabled')`);
		expect(await read(reader, executor, "acme", "alice")).toBeUndefined();
		db.run(`DELETE FROM workspace_member WHERE tenure = 't-2'`);
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-1', 'active')`);
		expect(await read(reader, executor, "acme", "alice")).toBeUndefined();
	});

	test("a collation match on another row is ambiguous even when only one row is eligible", async () => {
		const world = open(
			`${USER_TABLE} CREATE TABLE workspace_member (workspace_id TEXT COLLATE NOCASE, user_id TEXT COLLATE NOCASE, tenure TEXT, status TEXT);`,
		);
		const reader = createMembershipEvidenceReader(membershipOptions(), sqlite);
		world.db.run(`INSERT INTO "user" (id) VALUES ('alice')`);
		world.db.run(`INSERT INTO workspace_member VALUES ('ACME', 'alice', 't-1', 'disabled')`);
		// The only candidate names 'ACME', not 'acme'.
		expect(await read(reader, world.executor, "acme", "alice")).toBeUndefined();
		world.db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-2', 'active')`);
		expect(await read(reader, world.executor, "acme", "alice")).toBeUndefined();
		world.db.run(`DELETE FROM workspace_member WHERE workspace_id = 'ACME' COLLATE BINARY`);
		expect(await read(reader, world.executor, "acme", "alice")).toMatchObject({
			membershipIncarnation: "t-2",
		});
		world.db.run(`UPDATE workspace_member SET user_id = 'ALICE'`);
		expect(await read(reader, world.executor, "acme", "alice")).toBeUndefined();
	});

	test("type affinity: a converted match is not text, so never exact", async () => {
		const world = open(
			`${USER_TABLE} CREATE TABLE workspace_member (workspace_id INTEGER, user_id TEXT, tenure INTEGER, status TEXT);`,
		);
		const reader = createMembershipEvidenceReader(membershipOptions(), sqlite);
		world.db.run(`INSERT INTO "user" (id) VALUES ('alice')`);
		world.db.run(`INSERT INTO workspace_member VALUES (7, 'alice', 't-1', 'active')`);
		// '7', '07' and '7.0' convert to the integer 7 and match it, but an integer is not text.
		for (const tenant of ["7", "07", "7.0"])
			expect(await read(reader, world.executor, tenant, "alice")).toBeUndefined();
		// The lookup has no affinity of its own, so the bare INTEGER column's affinity converts it
		// exactly as it would a plain `?`: each statement did find the row it then refused.
		expect(world.calls).toHaveLength(3);
		for (const call of world.calls)
			expect(world.db.query(call.sql).all(...(call.values as never[]))).toHaveLength(1);
		// An INTEGER tenure is not a text incarnation either.
		world.db.run(`UPDATE workspace_member SET workspace_id = 'acme', tenure = 3`);
		expect(
			world.db
				.query("SELECT typeof(workspace_id) AS w, typeof(tenure) AS t FROM workspace_member")
				.get() as object,
		).toEqual({ w: "text", t: "integer" });
		expect(await read(reader, world.executor, "acme", "alice")).toBeUndefined();
		world.db.run(`UPDATE workspace_member SET tenure = 't-3'`);
		expect(await read(reader, world.executor, "acme", "alice")).toMatchObject({
			tenantId: "acme",
			membershipIncarnation: "t-3",
		});
	});

	test("suspension keeps the tenure; a restore resumes it, a rejoin carries a new one", async () => {
		const { db, executor, reader } = setup();
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-1', 'active')`);
		const before = await read(reader, executor, "acme", "alice");
		db.run(`UPDATE workspace_member SET status = 'suspended'`);
		expect(await read(reader, executor, "acme", "alice")).toBeUndefined();
		db.run(`UPDATE workspace_member SET status = NULL`);
		expect(await read(reader, executor, "acme", "alice")).toBeUndefined();
		db.run(`UPDATE workspace_member SET status = 'active'`);
		expect(await read(reader, executor, "acme", "alice")).toEqual(before as never);
		// Permanent removal, then a new membership with a new tenure.
		db.run(`DELETE FROM workspace_member`);
		expect(await read(reader, executor, "acme", "alice")).toBeUndefined();
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-2', 'active')`);
		const after = await read(reader, executor, "acme", "alice");
		expect(after).toMatchObject({ membershipIncarnation: "t-2" });
		expect(after).not.toEqual(before as never);
	});

	test("a null or empty tenure admits nobody", async () => {
		const { db, executor, reader } = setup();
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', NULL, 'active')`);
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'bob', '', 'active')`);
		expect(await read(reader, executor, "acme", "alice")).toBeUndefined();
		expect(await read(reader, executor, "acme", "bob")).toBeUndefined();
	});

	test("user eligibility applies in membership-table mode too", async () => {
		const { db, executor, reader } = setup({
			...membershipOptions(),
			user: { eligibility: { column: "banned", equals: false } },
		});
		db.run(`UPDATE "user" SET banned = 0 WHERE id = 'alice'`);
		db.run(`UPDATE "user" SET banned = 1 WHERE id = 'bob'`);
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-1', 'active')`);
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'bob', 't-1', 'active')`);
		expect(await read(reader, executor, "acme", "alice")).toMatchObject({ userId: "alice" });
		expect(await read(reader, executor, "acme", "bob")).toBeUndefined();
		// No membership eligibility configured: any membership row qualifies.
		const plain = createMembershipEvidenceReader(
			membershipOptions({ eligibility: undefined }),
			sqlite,
		);
		db.run(`UPDATE workspace_member SET status = NULL`);
		expect(await read(plain, executor, "acme", "alice")).toMatchObject({
			membershipIncarnation: "t-1",
		});
	});

	test("SQLite writes take no row lock: the caller's write transaction is the guard", async () => {
		const { db, executor, calls, reader } = setup();
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-1', 'active')`);
		db.run("BEGIN IMMEDIATE");
		expect(await read(reader, executor, "acme", "alice", "write")).toMatchObject({
			userId: "alice",
		});
		db.run("COMMIT");
		expect(calls[0]?.sql).not.toMatch(/FOR SHARE/);
	});

	test("values are bound, never spliced into SQL", async () => {
		const { db, executor, calls, reader } = setup();
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-1', 'active')`);
		const hostile = "acme' OR '1'='1";
		expect(await read(reader, executor, hostile, "alice")).toBeUndefined();
		expect(await read(reader, executor, "acme", "x' OR 1=1 --")).toBeUndefined();
		for (const call of calls) {
			expect(call.sql).not.toContain("acme");
			expect(call.sql).not.toContain("alice");
			expect(call.sql).not.toContain("OR");
		}
		expect(calls[0]?.values).toEqual(bound(hostile, "alice", "alice"));
		// One anonymous parameter per lookup position, each a plain string.
		for (const call of calls) {
			expect(parameters(call.sql)).toBe(3);
			expect(call.values.every((value) => typeof value === "string")).toBe(true);
		}
	});
});

describe("durable source selection", () => {
	/**
	 * Per source table, a change that leaves alice without evidence, and the modes it applies to.
	 * The user change empties the account incarnation, so it refuses in both modes.
	 */
	const CHANGES = [
		["workspace_member", "UPDATE {} SET status = 'suspended'", ["membership-table"]],
		['"user"', "UPDATE {} SET incarnation = ''", ["single", "membership-table"]],
	] as const;
	const MODES = [
		{
			mode: "single",
			tenantId: "acme",
			options: { mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } },
			evidence: { mode: "single", tenantId: "acme", userId: "alice", userIncarnation: "u-1" },
		},
		{
			mode: "membership-table",
			tenantId: "w1",
			options: { ...membershipOptions(), user: { incarnation: "incarnation" } },
			evidence: {
				mode: "membership-table",
				tenantId: "w1",
				userId: "alice",
				membershipIncarnation: "t-1",
				userIncarnation: "u-1",
			},
		},
	] as const;

	/** Alice in the main tables: account u-1, member of w1 with tenure t-1. */
	function world() {
		const opened = open(USER_TABLE + MEMBERSHIP_TABLE);
		opened.db.run(`INSERT INTO "user" (id, incarnation) VALUES ('alice', 'u-1')`);
		opened.db.run(`INSERT INTO workspace_member VALUES ('w1', 'alice', 't-1', 'active')`);
		return opened;
	}

	/** A copy of both source tables in `schema` (`temp` or an attached one), same declarations. */
	function copy(db: Database, schema: string) {
		for (const [table, statement] of [
			['"user"', USER_TABLE],
			["workspace_member", MEMBERSHIP_TABLE],
		] as const) {
			db.exec(statement.replace(`CREATE TABLE ${table}`, `CREATE TABLE ${schema}.${table}`));
			db.exec(`INSERT INTO ${schema}.${table} SELECT * FROM main.${table}`);
		}
	}

	const contents = (db: Database) =>
		["main", "temp"].flatMap((schema) =>
			['"user"', "workspace_member"].map((table) =>
				db.query(`SELECT * FROM ${schema}.${table} ORDER BY rowid`).values(),
			),
		);

	/** The evidence of a page read and of a write read (inside the caller's write transaction). */
	async function both(
		opened: ReturnType<typeof world>,
		options: unknown,
		tenantId: string,
	): Promise<unknown[]> {
		const reader = createMembershipEvidenceReader(options, sqlite);
		const before = contents(opened.db);
		const calls = opened.calls.length;
		const page = await read(reader, opened.executor, tenantId, "alice");
		opened.db.run("BEGIN IMMEDIATE");
		const written = await read(reader, opened.executor, tenantId, "alice", "write");
		opened.db.run("ROLLBACK");
		// One statement each, naming only main tables; nothing in either schema changed.
		expect(opened.calls.length - calls).toBe(2);
		for (const call of opened.calls.slice(calls))
			expect(call.sql.match(/\b(?:FROM|JOIN) (?!main\.)/g)).toBeNull();
		expect(contents(opened.db)).toEqual(before);
		return [page, written];
	}

	test("each source table is read from main, never from a temporary copy, in both modes", async () => {
		for (const mode of MODES)
			for (const [table, change, modes] of CHANGES) {
				if (!(modes as readonly string[]).includes(mode.mode)) continue;
				// The main table refuses; its temporary copy, found first by a bare name, would admit.
				const durable = world();
				copy(durable.db, "temp");
				durable.db.exec(change.replace("{}", `main.${table}`));
				expect(await both(durable, mode.options, mode.tenantId)).toEqual([undefined, undefined]);
				// The main table admits; its temporary copy would refuse or carry other values.
				const temporary = world();
				copy(temporary.db, "temp");
				temporary.db.exec(change.replace("{}", `temp.${table}`));
				expect(await both(temporary, mode.options, mode.tenantId)).toEqual([
					mode.evidence,
					mode.evidence,
				]);
			}
	});

	test("temporary values never stand in for the main ones", async () => {
		for (const mode of MODES) {
			const opened = world();
			copy(opened.db, "temp");
			opened.db.exec(`UPDATE temp."user" SET incarnation = 'u-9'`);
			opened.db.exec(`UPDATE temp.workspace_member SET tenure = 't-9'`);
			expect(await both(opened, mode.options, mode.tenantId)).toEqual([
				mode.evidence,
				mode.evidence,
			]);
		}
	});

	test("a source table missing from main is a database error, even when temp or an attached database has it", async () => {
		for (const mode of MODES)
			for (const [table, , modes] of CHANGES) {
				if (!(modes as readonly string[]).includes(mode.mode)) continue;
				for (const elsewhere of ["temp", "aux"]) {
					const opened = world();
					if (elsewhere === "aux") opened.db.exec("ATTACH DATABASE ':memory:' AS aux");
					copy(opened.db, elsewhere);
					opened.db.exec(`DROP TABLE main.${table}`);
					const reader = createMembershipEvidenceReader(mode.options, sqlite);
					const missing = new RegExp(`no such table: main\\.${table.replaceAll('"', "")}`);
					await expect(read(reader, opened.executor, mode.tenantId, "alice")).rejects.toThrow(
						missing,
					);
					await expect(
						read(reader, opened.executor, mode.tenantId, "alice", "write"),
					).rejects.toThrow(missing);
				}
			}
	});
});

describe("lossless text", () => {
	// Two distinct invalid UTF-8 values and the valid encoding of U+FFFD, which a lossy decoder
	// would all read as "a\uFFFD".
	const INVALID = ["X'61FF'", "X'61FE'"];
	const REPLACEMENT = "X'61EFBFBD'";
	const text = (hex: string) => `CAST(${hex} AS TEXT)`;

	test("the driver alone would collapse the three values (the reason for exact bytes)", () => {
		const db = new Database(":memory:");
		const decoded = db
			.query(
				`SELECT ${[...INVALID, REPLACEMENT].map((hex, i) => `${text(hex)} AS v${i}`).join(", ")}`,
			)
			.get() as Record<string, string>;
		expect(new Set(Object.values(decoded))).toEqual(new Set(["a\uFFFD"]));
	});

	test("user incarnations: invalid UTF admits nobody, a valid U+FFFD is kept exactly", async () => {
		const { db, executor, reader } = (() => {
			const world = open(USER_TABLE);
			return {
				...world,
				reader: createMembershipEvidenceReader(
					{ mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } },
					sqlite,
				),
			};
		})();
		db.run(`INSERT INTO "user" (id, incarnation) VALUES
			('ff', ${text(INVALID[0] as string)}),
			('fe', ${text(INVALID[1] as string)}),
			('ok', ${text(REPLACEMENT)}),
			('bom', ${text("X'EFBBBF75'")}),
			('nul', ${text("X'750076'")})`);
		expect(await read(reader, executor, "acme", "ff")).toBeUndefined();
		expect(await read(reader, executor, "acme", "fe")).toBeUndefined();
		expect(await read(reader, executor, "acme", "ok")).toMatchObject({
			userIncarnation: "a\uFFFD",
		});
		// A leading byte order mark and an embedded NUL are part of the value.
		expect(await read(reader, executor, "acme", "bom")).toMatchObject({
			userIncarnation: "\uFEFFu",
		});
		expect(await read(reader, executor, "acme", "nul")).toMatchObject({
			userIncarnation: "u\u0000v",
		});
	});

	test("Bun drops a leading byte order mark from a plain bound string (the reason for the prefix)", () => {
		const db = new Database(":memory:");
		expect(db.query("SELECT hex(?) AS h").get("\uFEFFbob")).toEqual({ h: "626F62" });
		// Behind a prefix nothing is leading: the mark is bound.
		expect(db.query("SELECT hex(?) AS h").get("x\uFEFFbob")).toEqual({ h: "78EFBBBF626F62" });
	});

	test("membership tenure, tenant and subject: exact bytes or no evidence", async () => {
		const world = open(USER_TABLE + MEMBERSHIP_TABLE);
		const reader = createMembershipEvidenceReader(
			{ ...membershipOptions(), user: { incarnation: "incarnation" } },
			sqlite,
		);
		world.db.run(
			`INSERT INTO "user" (id, incarnation) VALUES ('alice', 'u-1'), ('bob', ${text(INVALID[0] as string)})`,
		);
		world.db.run(
			`INSERT INTO workspace_member VALUES ('acme', 'alice', ${text(INVALID[0] as string)}, 'active')`,
		);
		expect(await read(reader, world.executor, "acme", "alice")).toBeUndefined();
		world.db.run(`UPDATE workspace_member SET tenure = ${text(INVALID[1] as string)}`);
		expect(await read(reader, world.executor, "acme", "alice")).toBeUndefined();
		world.db.run(`UPDATE workspace_member SET tenure = ${text(REPLACEMENT)}`);
		expect(await read(reader, world.executor, "acme", "alice")).toMatchObject({
			membershipIncarnation: "a\uFFFD",
			userIncarnation: "u-1",
		});
		// The user incarnation of the membership path is checked the same way.
		world.db.run(`INSERT INTO workspace_member VALUES ('acme', 'bob', 't-1', 'active')`);
		expect(await read(reader, world.executor, "acme", "bob")).toBeUndefined();
		// A stored tenant that differs from the input only by invalid bytes never matches it.
		world.db.run(
			`UPDATE workspace_member SET workspace_id = ${text("X'61636D65FF'")} WHERE user_id = 'alice'`,
		);
		expect(await read(reader, world.executor, "acme\uFFFD", "alice")).toBeUndefined();
		world.db.run(
			`UPDATE workspace_member SET workspace_id = ${text("X'61636D65EFBFBD'")} WHERE user_id = 'alice'`,
		);
		expect(await read(reader, world.executor, "acme\uFFFD", "alice")).toMatchObject({
			tenantId: "acme\uFFFD",
		});
	});

	test("text eligibility on both rows: invalid UTF never equals a valid U+FFFD", async () => {
		const world = open(USER_TABLE + MEMBERSHIP_TABLE);
		const reader = createMembershipEvidenceReader(
			{
				...membershipOptions({ eligibility: { column: "status", equals: "a\uFFFD" } }),
				user: { eligibility: { column: "status", equals: "a\uFFFD" } },
			},
			sqlite,
		);
		world.db.run(`INSERT INTO "user" (id, status) VALUES ('alice', ${text(REPLACEMENT)})`);
		world.db.run(
			`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-1', ${text(REPLACEMENT)})`,
		);
		expect(await read(reader, world.executor, "acme", "alice")).toMatchObject({ userId: "alice" });
		for (const hex of INVALID) {
			world.db.run(`UPDATE workspace_member SET status = ${text(hex)}`);
			expect(await read(reader, world.executor, "acme", "alice")).toBeUndefined();
		}
		world.db.run(`UPDATE workspace_member SET status = ${text(REPLACEMENT)}`);
		for (const hex of INVALID) {
			world.db.run(`UPDATE "user" SET status = ${text(hex)}`);
			expect(await read(reader, world.executor, "acme", "alice")).toBeUndefined();
		}
		world.db.run(`UPDATE "user" SET status = ${text(REPLACEMENT)}`);
		expect(await read(reader, world.executor, "acme", "alice")).toMatchObject({ userId: "alice" });
		// An invalid duplicate still counts as a candidate before eligibility.
		world.db.run(
			`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-2', ${text(INVALID[0] as string)})`,
		);
		expect(await read(reader, world.executor, "acme", "alice")).toBeUndefined();
	});

	test("UTF-16 databases decode in their own encoding", async () => {
		for (const encoding of ["UTF-16le", "UTF-16be"]) {
			const db = new Database(":memory:");
			db.exec(`PRAGMA encoding = '${encoding}'`);
			db.exec(USER_TABLE);
			const executor: QueryExecutor = {
				async query(sql, values = []) {
					return { rows: db.query(sql).all(...(values as never[])) } as never;
				},
			};
			const reader = createMembershipEvidenceReader(
				{
					mode: "single",
					tenantId: "acme",
					user: { incarnation: "incarnation", eligibility: { column: "status", equals: "" } },
				},
				sqlite,
			);
			// Stored through SQL: Bun's parameter binding drops a leading byte order mark.
			db.run(
				`INSERT INTO "user" (id, status, incarnation) VALUES ('alice', '', char(65279) || 'u-' || char(65533) || '-' || char(128512)), ('bob', '', 'u-1')`,
			);
			expect(await read(reader, executor, "acme", "alice")).toEqual({
				mode: "single",
				tenantId: "acme",
				userId: "alice",
				userIncarnation: "\uFEFFu-\uFFFD-\u{1F600}",
			});
			// A lone surrogate in a UTF-16 database is invalid text: no evidence.
			const lone = encoding === "UTF-16le" ? "X'00D8'" : "X'D800'";
			db.run(`UPDATE "user" SET incarnation = CAST(${lone} AS TEXT) WHERE id = 'bob'`);
			expect(await read(reader, executor, "acme", "bob")).toBeUndefined();
		}
	});
});

describe("exact SQLite lookup", () => {
	// Each ID as a JavaScript string and as a SQL expression that stores it without any binding.
	const IDS: readonly (readonly [string, string])[] = [
		["\uFEFFbob", "char(65279) || 'bob'"],
		["\uFEFF\uFEFFbob", "char(65279, 65279) || 'bob'"],
		["\uFEFF", "char(65279)"],
		["\uFEFFa\u0000b", "char(65279) || 'a' || char(0) || 'b'"],
		["a\u0000b", "'a' || char(0) || 'b'"],
		["\uFEFF\u{1F600}x", "char(65279, 128512) || 'x'"],
		["bob", "'bob'"],
	];
	// One byte order mark more or less, a cut at the NUL, or no mark at all: other IDs.
	const OTHERS = [
		"\uFEFFalice",
		"\uFEFF\uFEFF\uFEFFbob",
		"\uFEFF\uFEFF",
		"\uFEFFa",
		"a",
		"\u{1F600}x",
	];

	test("byte order marks, NUL and supplementary characters: user IDs are found exactly (single mode)", async () => {
		for (const encoding of ENCODINGS) {
			const world = encoded(encoding, USER_TABLE);
			for (const [, stored] of IDS)
				world.db.run(`INSERT INTO "user" (id, incarnation) VALUES (${stored}, 'u-' || ${stored})`);
			const reader = createMembershipEvidenceReader(
				{ mode: "single", tenantId: "\uFEFFacme", user: { incarnation: "incarnation" } },
				sqlite,
			);
			for (const [id] of IDS)
				expect(await read(reader, world.executor, "\uFEFFacme", id)).toEqual({
					mode: "single",
					tenantId: "\uFEFFacme",
					userId: id,
					userIncarnation: `u-${id}`,
				});
			for (const id of OTHERS)
				expect(await read(reader, world.executor, "\uFEFFacme", id)).toBeUndefined();
			// The pinned tenant is exact too.
			expect(await read(reader, world.executor, "acme", "bob")).toBeUndefined();
		}
	});

	test("byte order marks, NUL and supplementary characters: tenant, subject and user IDs are found exactly (membership-table mode)", async () => {
		for (const encoding of ENCODINGS) {
			const world = encoded(encoding, USER_TABLE + MEMBERSHIP_TABLE);
			for (const [, stored] of IDS) {
				world.db.run(`INSERT INTO "user" (id, incarnation) VALUES (${stored}, 'u-' || ${stored})`);
				world.db.run(
					`INSERT INTO workspace_member VALUES (${stored}, ${stored}, 't-' || ${stored}, 'active')`,
				);
			}
			const reader = createMembershipEvidenceReader(
				{ ...membershipOptions(), user: { incarnation: "incarnation" } },
				sqlite,
			);
			for (const [id] of IDS)
				expect(await read(reader, world.executor, id, id)).toEqual({
					mode: "membership-table",
					tenantId: id,
					userId: id,
					membershipIncarnation: `t-${id}`,
					userIncarnation: `u-${id}`,
				});
			for (const id of OTHERS) {
				expect(await read(reader, world.executor, id, id)).toBeUndefined();
				expect(await read(reader, world.executor, id, "bob")).toBeUndefined();
				expect(await read(reader, world.executor, "bob", id)).toBeUndefined();
			}
			// Each tenant has exactly its own member.
			expect(await read(reader, world.executor, "\uFEFFbob", "bob")).toBeUndefined();
			expect(await read(reader, world.executor, "bob", "\uFEFFbob")).toBeUndefined();
		}
	});

	test("collation-equal duplicates of a BOM-prefixed ID still block admission with one active row", async () => {
		for (const encoding of ENCODINGS) {
			const world = encoded(
				encoding,
				`CREATE TABLE "user" (id TEXT COLLATE RTRIM NOT NULL, status TEXT, banned INTEGER, incarnation TEXT);
				CREATE TABLE workspace_member (workspace_id TEXT COLLATE NOCASE, user_id TEXT COLLATE RTRIM, tenure TEXT, status TEXT);`,
			);
			const reader = createMembershipEvidenceReader(membershipOptions(), sqlite);
			const admit = () => read(reader, world.executor, "\uFEFFacme", "\uFEFFbob");
			world.db.run(`INSERT INTO "user" (id) VALUES (char(65279) || 'bob')`);
			world.db.run(`INSERT INTO workspace_member VALUES
				(char(65279) || 'ACME', char(65279) || 'bob', 't-1', 'disabled'),
				(char(65279) || 'acme', char(65279) || 'bob', 't-2', 'active')`);
			// NOCASE: the disabled 'ACME' row is a second candidate for '\uFEFFacme'.
			expect(await admit()).toBeUndefined();
			world.db.run(`DELETE FROM workspace_member WHERE tenure = 't-1'`);
			expect(await admit()).toMatchObject({ membershipIncarnation: "t-2" });
			// RTRIM: trailing spaces make a second membership row, then a second user row.
			world.db.run(
				`INSERT INTO workspace_member VALUES (char(65279) || 'acme', char(65279) || 'bob  ', 't-3', 'suspended')`,
			);
			expect(await admit()).toBeUndefined();
			world.db.run(`DELETE FROM workspace_member WHERE tenure = 't-3'`);
			expect(await admit()).toMatchObject({ membershipIncarnation: "t-2" });
			world.db.run(`INSERT INTO "user" (id) VALUES (char(65279) || 'bob ')`);
			expect(await admit()).toBeUndefined();
		}
	});

	test("each lookup searches an index on the bare column, in every encoding", async () => {
		for (const encoding of ENCODINGS) {
			const world = encoded(
				encoding,
				`${USER_TABLE} ${MEMBERSHIP_TABLE}
				CREATE INDEX user_by_id ON "user" (id);
				CREATE INDEX member_by_tenant ON workspace_member (workspace_id, user_id);`,
			);
			world.db.run(`INSERT INTO "user" (id) VALUES (char(65279) || 'bob')`);
			world.db.run(
				`INSERT INTO workspace_member VALUES (char(65279) || 'acme', char(65279) || 'bob', 't-1', 'active')`,
			);
			const single = createMembershipEvidenceReader({ mode: "single", tenantId: "acme" }, sqlite);
			const table = createMembershipEvidenceReader(membershipOptions(), sqlite);
			expect(await read(single, world.executor, "acme", "\uFEFFbob")).toMatchObject({
				userId: "\uFEFFbob",
			});
			expect(await read(table, world.executor, "\uFEFFacme", "\uFEFFbob")).toMatchObject({
				membershipIncarnation: "t-1",
			});
			const plans = world.calls.map((call) =>
				(
					world.db.query(`EXPLAIN QUERY PLAN ${call.sql}`).all(...(call.values as never[])) as {
						detail: string;
					}[]
				).map((step) => step.detail),
			);
			const searched = (steps: string[] | undefined, alias: string, index: string) =>
				steps?.some((step) =>
					new RegExp(`^SEARCH ${alias} USING (?:COVERING )?INDEX ${index} `).test(step),
				);
			expect(searched(plans[0], "u", "user_by_id")).toBe(true);
			expect(searched(plans[1], "u", "user_by_id")).toBe(true);
			expect(searched(plans[1], "m", "member_by_tenant")).toBe(true);
			for (const steps of plans) expect(steps.some((step) => step.startsWith("SCAN"))).toBe(false);
		}
	});

	test("the lookup has no affinity: it converts nothing that a plain parameter would not", async () => {
		// A view column computed by an expression has no affinity; it holds the integer 7.
		const world = open(
			`CREATE TABLE base (id INTEGER NOT NULL); CREATE VIEW computed_user AS SELECT +id AS id FROM base; INSERT INTO base VALUES (7);`,
		);
		const reader = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme" },
			{ tables: resolveTables({ user: "computed_user" }), dialect: "sqlite" },
		);
		expect(await read(reader, world.executor, "acme", "7")).toBeUndefined();
		const call = world.calls[0] as { sql: string; values: readonly unknown[] };
		const query = (sql: string, ...values: unknown[]) =>
			world.db.query(sql).all(...(values as never[]));
		// Neither side has affinity: the integer 7 never equals the text '7', as with a plain `?`.
		expect(query(call.sql, ...call.values)).toHaveLength(0);
		expect(query(`SELECT 1 FROM computed_user AS u WHERE u."id" = ?`, "7")).toHaveLength(0);
		// The cast alone carries TEXT affinity and would convert the 7: the CASE wrapper removes it.
		const lookup = /CASE WHEN 1 THEN (.+?) END/.exec(call.sql);
		expect(lookup).not.toBeNull();
		const [wrapped, cast] = lookup as unknown as [string, string];
		expect(query(`SELECT 7 = ${wrapped} AS equal`, "x7")).toEqual([{ equal: 0 }]);
		expect(query(`SELECT 7 = ${cast} AS equal`, "x7")).toEqual([{ equal: 1 }]);
	});
});

describe("SQLite encoding inference", () => {
	test("each real database reports one of the three probe results", () => {
		const probes = ENCODINGS.map((encoding) => {
			const { db } = encoded(encoding, USER_TABLE);
			return (db.query(`SELECT hex(CAST('A' AS BLOB)) AS h`).get() as { h: string }).h;
		});
		expect(probes).toEqual(["41", "4100", "0041"]);
	});

	test("a table or temp table named pragma_encoding cannot change how text is decoded", async () => {
		const conflicting: Record<(typeof ENCODINGS)[number], string> = {
			"UTF-8": "UTF-16le",
			"UTF-16le": "UTF-16be",
			"UTF-16be": "UTF-16le",
		};
		const user = (equals: string) => ({
			incarnation: "incarnation",
			eligibility: { column: "status", equals },
		});
		for (const encoding of ENCODINGS)
			for (const scope of ["main", "temp"]) {
				const world = encoded(encoding, USER_TABLE + MEMBERSHIP_TABLE);
				world.db.run(
					`CREATE ${scope === "temp" ? "TEMP " : ""}TABLE pragma_encoding (encoding TEXT)`,
				);
				world.db.run(`INSERT INTO ${scope}.pragma_encoding VALUES ('${conflicting[encoding]}')`);
				// The unqualified name now resolves to the conflicting table.
				expect(world.db.query("SELECT encoding FROM pragma_encoding").get()).toEqual({
					encoding: conflicting[encoding],
				});
				// A symmetric ID (U+6161, the bytes 61 61 in either byte order), status 'A' and
				// incarnation 'G': read in the wrong byte order they would be U+4100 and U+4700.
				world.db.run(`INSERT INTO "user" (id, status, incarnation) VALUES (char(24929), 'A', 'G')`);
				world.db.run(`INSERT INTO workspace_member VALUES (char(24929), char(24929), 'T', 'A')`);
				const single = (equals: string) =>
					read(
						createMembershipEvidenceReader(
							{ mode: "single", tenantId: "acme", user: user(equals) },
							sqlite,
						),
						world.executor,
						"acme",
						"\u6161",
					);
				const table = (equals: string) =>
					read(
						createMembershipEvidenceReader(
							{
								...membershipOptions({ eligibility: { column: "status", equals } }),
								user: user(equals),
							},
							sqlite,
						),
						world.executor,
						"\u6161",
						"\u6161",
					);
				expect(await single("A")).toEqual({
					mode: "single",
					tenantId: "acme",
					userId: "\u6161",
					userIncarnation: "G",
				});
				expect(await table("A")).toEqual({
					mode: "membership-table",
					tenantId: "\u6161",
					userId: "\u6161",
					membershipIncarnation: "T",
					userIncarnation: "G",
				});
				// The swapped status never satisfies eligibility.
				expect(await single("\u4100")).toBeUndefined();
				expect(await table("\u4100")).toBeUndefined();
				for (const call of world.calls) {
					expect(call.sql).toContain("hex(CAST('A' AS BLOB)) AS rb_encoding");
					expect(call.sql).not.toMatch(/pragma/i);
				}
			}
	});

	test("a driver answer decodes in exactly the encoding its probe names", async () => {
		const reader = createMembershipEvidenceReader({ mode: "single", tenantId: "acme" }, sqlite);
		const answer = (row: object) =>
			read(reader, { query: async () => ({ rows: [row] }) as never }, "acme", "alice");
		const le = Buffer.from("alice", "utf16le");
		const be = Buffer.from(le).swap16();
		const hex = (bytes: Buffer) => bytes.toString("hex").toUpperCase();
		expect(await answer({ u_id: hex(le), rb_encoding: "4100" })).toMatchObject({ userId: "alice" });
		expect(await answer({ u_id: hex(be), rb_encoding: "0041" })).toMatchObject({ userId: "alice" });
		// The other byte order, or a UTF-8 reading, of the same bytes is another string.
		expect(await answer({ u_id: hex(le), rb_encoding: "0041" })).toBeUndefined();
		expect(await answer({ u_id: hex(be), rb_encoding: "4100" })).toBeUndefined();
		expect(await answer({ u_id: hex(le), rb_encoding: "41" })).toBeUndefined();
	});
});

describe("SQLite quoted-identifier fallback and database errors", () => {
	test("a misnamed column is an error, never its own name read back as a string", async () => {
		const { db, executor } = open(USER_TABLE + MEMBERSHIP_TABLE);
		db.run(`INSERT INTO "user" (id) VALUES ('alice')`);
		db.run(`INSERT INTO workspace_member VALUES ('acme', 'alice', 't-1', 'active')`);
		// Unqualified, SQLite would read "missing" as the string 'missing' and this would admit.
		expect(db.query(`SELECT "missing" AS v FROM workspace_member`).get() as { v: unknown }).toEqual(
			{ v: "missing" },
		);
		const statusTrap = createMembershipEvidenceReader(
			membershipOptions({ eligibility: { column: "missing", equals: "missing" } }),
			sqlite,
		);
		await expect(read(statusTrap, executor, "acme", "alice")).rejects.toThrow(
			/no such column: m\.missing/,
		);
		const tenureTrap = createMembershipEvidenceReader(
			membershipOptions({ tenure: "missing" }),
			sqlite,
		);
		await expect(read(tenureTrap, executor, "acme", "alice")).rejects.toThrow(/no such column/);
		const userTrap = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme", user: { incarnation: "missing" } },
			sqlite,
		);
		await expect(read(userTrap, executor, "acme", "alice")).rejects.toThrow(
			/no such column: u\.missing/,
		);
	});

	test("database errors propagate", async () => {
		const { executor } = open(USER_TABLE);
		const reader = createMembershipEvidenceReader(membershipOptions(), sqlite);
		await expect(read(reader, executor, "acme", "alice")).rejects.toThrow(/no such table/);
		const failing: QueryExecutor = {
			async query() {
				throw new Error("connection lost");
			},
		};
		await expect(read(reader, failing, "acme", "alice")).rejects.toThrow("connection lost");
	});

	test("a malformed driver answer is no evidence", async () => {
		const reader = createMembershipEvidenceReader({ mode: "single", tenantId: "acme" }, sqlite);
		for (const rows of [
			undefined,
			null,
			{},
			[null],
			["alice"],
			[ALICE, ALICE],
			// Decoded text instead of the stored bytes, lower-case or odd hex, or no known encoding.
			[{ u_id: "alice", rb_encoding: "41" }],
			[{ u_id: "616c696365", rb_encoding: "41" }],
			[{ u_id: "616C69636", rb_encoding: "41" }],
			[{ u_id: "616C696365" }],
			[{ u_id: "616C696365", rb_encoding: null }],
			[{ u_id: "616C696365", rb_encoding: "latin1" }],
			// Only the three exact probe results name an encoding: not a pragma name, not a number.
			[{ u_id: "616C696365", rb_encoding: "UTF-8" }],
			[{ u_id: "616C696365", rb_encoding: 41 }],
			[{ u_id: "616C696365", rb_encoding: " 41" }],
			[{ u_id: "616C696365", rb_encoding: "041" }],
			[{ u_id: "616C696365", rb_encoding: "61" }],
			[{ u_id: "616C696365", rb_encoding: "00000041" }],
		])
			expect(
				await read(reader, { query: async () => ({ rows }) as never }, "acme", "alice"),
			).toBeUndefined();
		expect(
			await read(reader, { query: async () => undefined as never }, "acme", "alice"),
		).toBeUndefined();
		expect(
			await read(reader, { query: async () => ({ rows: [ALICE] }) as never }, "acme", "alice"),
		).toMatchObject({ userId: "alice" });
	});
});

describe("per-call input", () => {
	const reader = createMembershipEvidenceReader({ mode: "single", tenantId: "acme" }, sqlite);
	const executor: QueryExecutor = { query: async () => ({ rows: [ALICE] }) as never };

	test("malformed input is a TypeError, never a read", async () => {
		const bad: unknown[] = [
			undefined,
			null,
			"input",
			{ tenantId: "acme", userId: "alice", purpose: "read" },
			{ executor: {}, tenantId: "acme", userId: "alice", purpose: "read" },
			{ executor, tenantId: "", userId: "alice", purpose: "read" },
			{ executor, tenantId: "acme", userId: 1, purpose: "read" },
			{ executor, tenantId: "acme", userId: "a\uDC00", purpose: "read" },
			{ executor, tenantId: "acme", userId: "alice", purpose: "lock" },
			{ executor, tenantId: "acme", userId: "alice" },
		];
		for (const input of bad)
			await expect(reader.readEvidence(input as never)).rejects.toThrow(TypeError);
	});

	test("each field is read once, as a data property", async () => {
		const accessor = { executor, userId: "alice", purpose: "read" };
		let reads = 0;
		Object.defineProperty(accessor, "tenantId", {
			get: () => (++reads === 1 ? "acme" : "beta"),
			enumerable: true,
		});
		await expect(reader.readEvidence(accessor as never)).rejects.toThrow(/data property/);
		expect(reads).toBe(0);
		// The executor's method is captured once and called on the executor.
		let gets = 0;
		const target = {
			calls: 0,
			async run(..._args: unknown[]) {
				this.calls++;
				return { rows: [ALICE] };
			},
		};
		const counted = {
			get query() {
				gets++;
				return (sql: string, values: unknown[]) => target.run.call(target, sql, values);
			},
		};
		expect(
			await reader.readEvidence({
				executor: counted as never,
				tenantId: "acme",
				userId: "alice",
				purpose: "read",
			}),
		).toMatchObject({ userId: "alice" });
		expect(gets).toBe(1);
		expect(target.calls).toBe(1);
	});
});
