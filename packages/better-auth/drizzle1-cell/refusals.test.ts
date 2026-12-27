/**
 * What `createDrizzlePostgresAuthBinding()` refuses on drizzle-orm 1.0 alone, and what it accepts
 * there in the shape Better-T-Stack scaffolds. `tests/drizzle-postgres.test.ts` runs in this cell
 * too and covers everything the two releases share. Nothing here connects to a database.
 */
import { describe, expect, test } from "bun:test";
import { defineRelations, entityKind } from "drizzle-orm-v1";
import { drizzle } from "drizzle-orm-v1/node-postgres";
import {
	boolean,
	customType,
	pgTable,
	primaryKey,
	snakeCase,
	text,
	withReplicas,
} from "drizzle-orm-v1/pg-core";
import { drizzle as drizzlePgProxy } from "drizzle-orm-v1/pg-proxy";
import pg from "pg";
import { drizzleBindingInternals } from "../src/drizzle-binding.js";
import { createDrizzlePostgresAuthBinding } from "../src/drizzle.js";
import { RolebookConfigurationError } from "../src/index.js";
import { assertNoRelationCollision } from "../src/orm-proof.js";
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

/** The relation names the binding inventories for the application's `tables`. */
const relationNames = (tables: Schema) =>
	accept(database(), { ...pgSchema, ...tables })?.relations.map((relation) => relation.name);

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

	test("a dialect that shows both a casing cache and codecs is refused", () => {
		const db = database();
		class CasingCache {
			static readonly [entityKind] = "CasingCache";
			getColumnCasing = (column: { name: string }) => column.name;
		}
		Object.assign(db.dialect, { casing: new CasingCache() });
		expect(refusal(db)).toMatchObject({
			code: "ADAPTER_UNSUPPORTED",
			message: expect.stringContaining("names and converts columns"),
		});
	});

	test("a dialect whose codecsOf() shows no codecs for a column is refused", () => {
		for (const shown of [undefined, null, "text"]) {
			const db = database();
			Object.assign(db.dialect.codecs as object, { codecsOf: () => shown });
			expect({ shown, ...refusal(db) }).toMatchObject({
				shown,
				code: "ADAPTER_UNSUPPORTED",
				message: expect.stringContaining("does not show the codecs"),
			});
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

	test("inherited mapTo and mapFrom members do not hide a customType's mappers", () => {
		const mapped = customType<{ data: string }>({
			dataType: () => "text",
			toDriver: (value) => `x_${value}`,
		});
		const schema = memberWith(mapped("role"));
		const { role } = schema.member as { role: object };
		// Only this column gets the extra prototype; drizzle-orm's own classes stay as they are.
		Object.setPrototypeOf(
			role,
			Object.create(Object.getPrototypeOf(role), {
				mapTo: { value: undefined },
				mapFrom: { value: undefined },
			}),
		);
		expect("mapTo" in role && "mapFrom" in role).toBe(true);
		expect(refusal(database(), schema)).toMatchObject({
			code: "IDENTITY_SCHEMA_MISMATCH",
			message: expect.stringContaining("toDriver or fromDriver"),
		});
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

	test("a long unnamed unique column's key counts under PostgreSQL's name and Drizzle Kit's", () => {
		const table = "a".repeat(29);
		const column = "_governance_request_executionx";
		const schema = { ...pgSchema, app: pgTable(table, { value: text(column).unique() }) };
		const generated = `${table}__governance_request_execution_key`;
		const names = relationNames(schema);
		expect(names).toContain(generated);
		expect(names).toContain(`${table}_${column}_key`);
		// PostgreSQL's name is the one a migration's index can meet.
		const internals = accept(database(), schema);
		if (internals === undefined) throw new Error("the binding is not registered");
		expect(() =>
			assertNoRelationCollision([{ schema: undefined, name: generated, kind: "index" }], internals),
		).toThrow(expect.objectContaining({ code: "MODEL_NAME_COLLISION" }));

		// A character that no longer fits whole is dropped: the table part has 29 bytes left.
		const wide = `${"a".repeat(28)}é`;
		const wideNames = relationNames({
			app: pgTable(wide, { value: text("b".repeat(30)).unique() }),
		});
		expect(wideNames).toContain(`${"a".repeat(28)}_${"b".repeat(29)}_key`);
		expect(wideNames).toContain(`${wide}_${"b".repeat(30)}_key`);

		// A name that fits is listed once, and an explicit name replaces both.
		const short = relationNames({ app: pgTable("app", { value: text("value").unique() }) });
		expect(short?.filter((name) => name === "app_value_key")).toHaveLength(1);
		const explicit = relationNames({
			app: pgTable(table, { value: text(column).unique("value_once") }),
		});
		expect(explicit).toContain("value_once");
		expect(explicit?.filter((name) => name.startsWith(table))).toEqual([table]);
	});

	test("an unnamed table-level primary key has Drizzle Kit's name, and an explicit name is kept", () => {
		const app = (name: string, columns: 1 | 2, key?: string) =>
			relationNames({
				app: pgTable(
					name,
					{ governance: text("governance").notNull(), request: text("request").notNull() },
					(t) => [
						primaryKey({
							columns: [t.governance, ...(columns === 1 ? [] : [t.request])],
							...(key === undefined ? {} : { name: key }),
						}),
					],
				),
			});
		const composite = app("app", 2);
		expect(composite).toContain("app_pkey");
		expect(composite).not.toContain("app_governance_request_pk");
		expect(app("app", 1)).toContain("app_pkey");
		const named = app("app", 2, "app_once");
		expect(named).toContain("app_once");
		expect(named).not.toContain("app_pkey");
		// Drizzle Kit writes a single column's key inline, so PostgreSQL shortens the table part; it
		// spells out a composite key's name.
		const long = "a".repeat(60);
		expect(app(long, 1)).toContain(`${"a".repeat(58)}_pkey`);
		expect(app(long, 2)).toContain(`${long}_pkey`);
	});
});
