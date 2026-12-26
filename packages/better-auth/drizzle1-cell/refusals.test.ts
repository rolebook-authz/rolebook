/**
 * What `createDrizzlePostgresAuthBinding()` refuses on drizzle-orm 1.0 alone, and what it accepts
 * there in the shape Better-T-Stack scaffolds. `tests/drizzle-postgres.test.ts` runs in this cell
 * too and covers everything the two releases share. Nothing here connects to a database.
 */
import { describe, expect, test } from "bun:test";
import { defineRelations } from "drizzle-orm-v1";
import { drizzle } from "drizzle-orm-v1/node-postgres";
import {
	boolean,
	customType,
	pgTable,
	snakeCase,
	text,
	withReplicas,
} from "drizzle-orm-v1/pg-core";
import { drizzle as drizzlePgProxy } from "drizzle-orm-v1/pg-proxy";
import pg from "pg";
import { drizzleBindingInternals } from "../src/drizzle-binding.js";
import { createDrizzlePostgresAuthBinding } from "../src/drizzle.js";
import { RolebookConfigurationError } from "../src/index.js";
import { pgSchema } from "../tests/orm/drizzle-schema.js";

type Schema = Record<string, unknown>;

const client = () => new pg.Pool({ connectionString: "postgres://nobody@127.0.0.1:9/none" });

/** `drizzle()` over a pool that never connects, as a bag of the internals the tests change. */
function database(config: object = {}) {
	return drizzle({ client: client(), ...config }) as unknown as {
		session: Record<string, unknown> & { options: Record<string, unknown> };
		dialect: Record<string, unknown>;
		_: Record<string, unknown>;
	};
}

function refusal(db: object, schema: Schema = pgSchema): { code: string; message: string } {
	try {
		createDrizzlePostgresAuthBinding({ db, schema });
	} catch (error) {
		if (error instanceof RolebookConfigurationError)
			return { code: error.code, message: error.message };
		throw error;
	}
	throw new Error("expected a configuration refusal");
}

const accept = (db: object, schema: Schema = pgSchema) =>
	drizzleBindingInternals(createDrizzlePostgresAuthBinding({ db, schema }));

/** The member table with `role` declared by the test. */
const memberWith = (role: unknown): Schema => ({
	...pgSchema,
	member: pgTable("member", {
		id: text("id").primaryKey(),
		organizationId: text("organizationId").notNull(),
		userId: text("userId").notNull(),
		role: role as ReturnType<typeof text>,
	}),
});

describe("Drizzle 1.0 databases", () => {
	test("a database with relations, or without, is accepted", () => {
		expect(accept(database())).toBeDefined();
		expect(accept(database({ relations: defineRelations(pgSchema as never) }))).toBeDefined();
	});

	test("a withReplicas() handle, which inherits from the primary, is refused", () => {
		const primary = drizzle({ client: client() });
		const replicated = withReplicas(primary, [drizzle({ client: client() })]);
		// Drizzle 1.0 routes only `$replica`, but the handle still passes for a PgDatabase.
		expect(Object.getPrototypeOf(replicated)).toBe(primary);
		expect(refusal(replicated)).toMatchObject({
			code: "ADAPTER_UNSUPPORTED",
			message: expect.stringContaining("withReplicas()"),
		});
		// Any other handle that inherits its session.
		expect(refusal(Object.create(primary)).code).toBe("ADAPTER_UNSUPPORTED");
	});

	test("a transaction handle is refused by its class, and by its savepoint counter", async () => {
		const pool = client();
		const connection = { query: async () => ({ rows: [] }), on() {}, off() {}, release() {} };
		pool.connect = (async () => connection) as never;
		await drizzle({ client: pool }).transaction(async (tx) => {
			expect(refusal(tx).message).toContain("Drizzle transaction");
			await tx.transaction(async (nested) => {
				expect(refusal(nested).message).toContain("Drizzle transaction");
			});
		});
		expect(refusal(Object.assign(database(), { nestedIndex: 0 })).message).toContain(
			"Drizzle transaction",
		);
	});

	test("a single pg.Client and another driver are refused", () => {
		const single = new pg.Client({ connectionString: "postgres://nobody@127.0.0.1:9/none" });
		expect(refusal(drizzle({ client: single })).message).toContain("single pg.Client");
		expect(refusal(drizzlePgProxy(async () => ({ rows: [] }))).code).toBe("ADAPTER_UNSUPPORTED");
	});

	test("a member named like a query cache is refused wherever a later release could keep it", () => {
		const places: ((db: ReturnType<typeof database>) => object)[] = [
			(db) => db,
			(db) => db.session,
			(db) => db.session.options,
			(db) => db.dialect,
		];
		for (const place of places)
			for (const member of ["cache", "$cache", "queryCache"]) {
				const db = database();
				Object.assign(place(db), { [member]: { strategy: () => "all" } });
				expect(refusal(db)).toMatchObject({
					code: "ADAPTER_UNSUPPORTED",
					message: expect.stringContaining("query cache"),
				});
			}
	});

	test("a release that stops showing its column naming, codecs or relations is refused", () => {
		const changes: ((db: ReturnType<typeof database>) => void)[] = [
			(db) => delete db.dialect.codecs,
			(db) => Object.assign(db.dialect, { codecs: {} }),
			(db) => Object.assign(db.dialect.codecs as object, { codecsOf: undefined }),
			(db) => Object.assign(db.dialect, { casing: "snake_case" }),
			(db) => delete db._.relations,
			(db) => delete (db as { _?: unknown })._,
		];
		for (const change of changes) {
			const db = database();
			change(db);
			expect(refusal(db).code).toBe("ADAPTER_UNSUPPORTED");
		}
	});
});

describe("Drizzle 1.0 columns and tables", () => {
	test("each customType mapper is refused, and a column that hides them", () => {
		const identity = (value: unknown) => value as string;
		for (const mapper of ["toDriver", "fromDriver", "fromJson", "forJsonSelect"]) {
			const mapped = customType<{ data: string }>({
				dataType: () => "text",
				[mapper]: identity,
			} as never);
			expect({ mapper, ...refusal(database(), memberWith(mapped("role"))) }).toMatchObject({
				mapper,
				code: "IDENTITY_SCHEMA_MISMATCH",
				message: expect.stringContaining("toDriver or fromDriver"),
			});
		}
		for (const property of ["mapToDriverValue", "mapFromDriverValue"]) {
			const schema = memberWith(customType<{ data: string }>({ dataType: () => "citext" })("role"));
			expect(accept(database(), schema)).toBeDefined();
			delete (schema.member as { role: Record<string, unknown> }).role[property];
			expect(refusal(database(), schema).message).toContain("does not expose");
		}
	});

	test("a codec that converts a column's values is refused: from drizzle({ codecs }) or a customType", () => {
		for (const use of ["castParam", "normalizeParam", "normalize", "castInJson", "normalizeInJson"])
			expect(
				refusal(database({ codecs: { text: { [use]: (value: unknown) => value } } })),
			).toMatchObject({
				code: "IDENTITY_SCHEMA_MISMATCH",
				message: expect.stringContaining("has a codec"),
			});
		const viaBigint = customType<{ data: string }>({ dataType: () => "text", codec: "bigint" });
		expect(refusal(database(), memberWith(viaBigint("role"))).message).toContain("has a codec");
		// A codec for a type no such column has, or a customType codec that converts nothing, is fine.
		expect(
			accept(database({ codecs: { jsonb: { normalize: (value: unknown) => value } } })),
		).toBeDefined();
		const asText = customType<{ data: string }>({ dataType: () => "citext", codec: "text" });
		expect(accept(database(), memberWith(asText("role")))).toBeDefined();
	});

	test("relations that hold another member table are refused, by key and by relation name", () => {
		const decoy = pgTable("member_decoy", { id: text("id").primaryKey() });
		const relations = defineRelations({ ...pgSchema, member: decoy } as never);
		expect(refusal(database({ relations }))).toMatchObject({
			code: "IDENTITY_SCHEMA_MISMATCH",
			message: expect.stringContaining('"member"'),
		});
		// db.query.member reads relations[relations.member.name].table.
		const renamed = defineRelations({ ...pgSchema, decoy } as never) as unknown as Record<
			string,
			object
		>;
		expect(
			refusal(database({ relations: { ...renamed, member: { ...renamed.member, name: "decoy" } } }))
				.code,
		).toBe("IDENTITY_SCHEMA_MISMATCH");
	});

	test("tables of a snakeCase.schema() name columns as Drizzle sends them, and must share the schema", () => {
		const auth = snakeCase.schema("auth");
		const user = auth.table("user", {
			id: text().primaryKey(),
			name: text().notNull(),
			email: text().notNull(),
			emailVerified: boolean().notNull(),
		});
		const member = auth.table("member", {
			id: text().primaryKey(),
			organizationId: text().notNull(),
			userId: text("userId").notNull(),
			role: text().notNull(),
		});
		const tables = accept(database(), { ...pgSchema, user, member })?.tables;
		expect(tables?.userEmailVerified).toBe("email_verified");
		expect(tables?.memberOrganizationId).toBe("organization_id");
		// An explicit name is never recased.
		expect(tables?.memberUserId).toBe("userId");
		expect(refusal(database(), { ...pgSchema, member })).toMatchObject({
			code: "IDENTITY_SCHEMA_MISMATCH",
			message: expect.stringContaining("same PostgreSQL schema"),
		});
	});

	test("an unnamed unique column's key is a relation PostgreSQL names <table>_<column>_key", () => {
		const names = accept(database(), {
			...pgSchema,
			notes: pgTable("notes", { slug: text("slug").unique(), tag: text("tag").unique("tag_once") }),
		})?.relations.map((relation) => relation.name);
		expect(names).toContain("notes_slug_key");
		expect(names).toContain("tag_once");
	});
});
