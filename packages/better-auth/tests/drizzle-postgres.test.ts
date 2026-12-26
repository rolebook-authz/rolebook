/**
 * The Drizzle PostgreSQL storage arm: `createDrizzlePostgresAuthBinding()` and
 * `createDrizzleBetterAuthSharing()` from `@rolebook/better-auth/drizzle`. The shared Sharing
 * behaviour runs on this arm in `server-postgres.test.ts` and `listing-postgres.test.ts`; this file
 * covers what is specific to it: what the binding and the kit refuse before any I/O, the
 * same-database proof (with fault injection), the identity-schema checks against the live catalog,
 * Better Auth renames and `usePlural`, init checks, transaction boundaries between Better Auth's
 * Drizzle writes and Rolebook's fences, member removal and tenant isolation.
 *
 * Every PostgreSQL test owns one fresh schema `rbdz_<random>` (and, where it needs one, a second
 * database or role), all removed at the end. Runs only with `ROLEBOOK_POSTGRES_TEST_URL`; the
 * refusals before I/O run without it. A second database and a throwaway role are created by the
 * fixture-setup role of `ROLEBOOK_POSTGRES_SETUP_URL` (see `pg-setup.ts`), never by the test role;
 * tests that need CREATEDB, CREATEROLE or the citext extension are skipped without them, and with
 * `ROLEBOOK_REQUIRE_POSTGRES` set a missing capability fails the suite instead. Concurrency tests
 * synchronize on a backend PostgreSQL reports as blocked (`pg_blocking_pids()`), never on elapsed
 * time.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHmacInvitationTokens } from "@rolebook/sharing";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { getAuthTables } from "better-auth/db";
import { organization } from "better-auth/plugins";
import { entityKind } from "drizzle-orm";
import { drizzle as drizzleSqlite } from "drizzle-orm/bun-sqlite";
import { drizzle as drizzleMysqlProxy } from "drizzle-orm/mysql-proxy";
import { drizzle as drizzleNodePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
	boolean,
	alias,
	customType,
	getTableConfig,
	index,
	PgDialect,
	PgSession,
	pgEnum,
	pgMaterializedView,
	pgSchema as pgSchemaOf,
	pgSequence,
	pgTable,
	pgView,
	primaryKey,
	text,
	timestamp,
	uuid,
	withReplicas,
} from "drizzle-orm/pg-core";
import { drizzle as drizzlePgProxy } from "drizzle-orm/pg-proxy";
import pg from "pg";
import { drizzleBindingInternals, type DrizzleProbeQuery } from "../src/drizzle-binding.js";
import {
	type CreateDrizzleBetterAuthSharingOptions,
	type CreateDrizzlePostgresAuthBindingOptions,
	createDrizzleBetterAuthSharing,
	createDrizzlePostgresAuthBinding,
	type DrizzlePostgresAuthBinding,
} from "../src/drizzle.js";
import {
	type AnyBetterAuthSharingKit,
	createBetterAuthSharing,
	getRolebookMigrations,
	RolebookConfigurationError,
	removeMemberAccess,
	rolebook,
} from "../src/index.js";
import { DRIZZLE_LABELS } from "../src/orm-binding.js";
import {
	compareIdentity,
	type Identity,
	migrationRelations,
	proveSameDatabase,
	useProofTimeout,
	verifyIdentitySchema,
} from "../src/orm-proof.js";
import {
	createPostgresBetterAuthSharing,
	type PostgresBetterAuthSharingKit,
} from "../src/postgres.js";
import { attemptAll, captureOutcome, settleOutcome } from "./fixture-cleanup.js";
import {
	Agent,
	type Auth,
	BASE,
	createOrganization,
	INVITATION_KEY,
	inviteAndAccept,
	LISTING_KEY,
	ORIGIN,
	policy,
	postgresDescriptor,
	resources,
	SECRET,
	setActive,
	signUp,
} from "./harness.js";
import { cased, DRIZZLE_1, databaseOver, querySchema, TO_DRIVER } from "./orm/drizzle-release.js";
import {
	pgSchema,
	RENAMED_MODELS,
	RENAMED_PHYSICAL,
	renamedPgSchema,
	sqliteSchema,
} from "./orm/drizzle-schema.js";
import {
	createScratchDatabase,
	createScratchRole,
	requireSetupCapabilities,
	SETUP_CAPS,
} from "./pg-setup.js";
import { migrateBetterAuth, POSTGRES_URL } from "./pg.js";

const TIMEOUT = 60_000;
const PROJECT = { type: "project", id: "p1" } as const;

requireSetupCapabilities("Drizzle");
const CAPS = SETUP_CAPS;
const WITH_PG = POSTGRES_URL !== undefined;

function suffix(): string {
	return crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

async function refusal(
	work: Promise<unknown> | (() => unknown),
): Promise<RolebookConfigurationError> {
	try {
		await (typeof work === "function" ? work() : work);
	} catch (error) {
		if (error instanceof RolebookConfigurationError) return error;
		throw error;
	}
	throw new Error("expected a configuration refusal");
}

type KitOptions = CreateDrizzleBetterAuthSharingOptions<typeof resources>;
type Kit = PostgresBetterAuthSharingKit<typeof resources>;

function kitOptions(
	storage: KitOptions["storage"],
	prefix: string,
	schema = "app",
	overrides: Partial<KitOptions> = {},
): KitOptions {
	return {
		storage,
		definition: { policy, resources },
		descriptors: { project: postgresDescriptor(schema, prefix) },
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		listingCursorKey: LISTING_KEY,
		sharingOptions: { mutationBackoffMs: () => 0 },
		...overrides,
	};
}

/** A pool that is never connected: construction refusals only. */
const offlinePool = {
	connect: async () => {
		throw new Error("no database in this test");
	},
};

/** A Drizzle node-postgres database over a pool that never connects (nothing here queries it). */
function offlineDb(config: Record<string, unknown> = {}) {
	return drizzleNodePg({
		client: new pg.Pool({ connectionString: "postgres://nobody@127.0.0.1:9/none" }),
		...config,
	});
}

/** The internals of a Drizzle database that the binding reads, for tests that change them. */
interface DatabaseInternals {
	$cache?: unknown;
	_: unknown;
	readonly session: Record<string, unknown>;
	readonly dialect: Record<string, unknown>;
}

function internalsOf(db: object): DatabaseInternals {
	return db as unknown as DatabaseInternals;
}

function grant(subject: { type: string; id: string }, role: string, idempotencyKey: string) {
	return { command: { kind: "grantRole", resource: PROJECT, subject, role, idempotencyKey } };
}

function identity(overrides: Partial<Identity> = {}): Identity {
	return {
		name: "app",
		oid: "16384",
		recovery: false,
		started: "1765000000.123456",
		pid: 1,
		...overrides,
	};
}

/** A Drizzle query cache that caches every query (`strategy: "all"`) in memory (0.45 only). */
async function memoryCache() {
	const { Cache } = await import("drizzle-orm/cache/core");
	return new (class MemoryCache extends Cache {
		readonly entries = new Map<string, unknown>();
		override strategy(): "all" {
			return "all";
		}
		override async get(key: string) {
			return this.entries.get(key) as never;
		}
		override async put(key: string, response: unknown) {
			this.entries.set(key, response);
		}
		override async onMutate() {
			this.entries.clear();
		}
	})();
}

/** A Drizzle PostgreSQL session of a driver other than node-postgres (nothing here queries it). */
class OtherDriverSession extends PgSession {
	static override readonly [entityKind]: string = "OtherDriverSession";
	prepareQuery(): never {
		throw new Error("no database in this test");
	}
	override async transaction(): Promise<never> {
		throw new Error("no database in this test");
	}
}

describe("Drizzle binding and kit: refusals before any I/O", () => {
	test("a SQLite or MySQL Drizzle database, SQLite tables, a replica router or a non-database is ADAPTER_UNSUPPORTED", async () => {
		const sqlite = drizzleSqlite({
			client: new Database(":memory:"),
			...querySchema(sqliteSchema),
		});
		const code = async (options: CreateDrizzlePostgresAuthBindingOptions) =>
			(await refusal(() => createDrizzlePostgresAuthBinding(options))).code;
		expect(await code({ db: sqlite, schema: sqliteSchema })).toBe("ADAPTER_UNSUPPORTED");
		expect(
			await code({ db: drizzleMysqlProxy(async () => ({ rows: [] })), schema: pgSchema }),
		).toBe("ADAPTER_UNSUPPORTED");
		// A PostgreSQL database with a SQLite schema.
		expect(await code({ db: offlineDb(), schema: sqliteSchema })).toBe("ADAPTER_UNSUPPORTED");
		// A replica-routing handle would let Better Auth read sessions from a replica.
		expect(await code({ db: withReplicas(offlineDb(), [offlineDb()]), schema: pgSchema })).toBe(
			"ADAPTER_UNSUPPORTED",
		);
		expect(await code({ db: {}, schema: pgSchema })).toBe("ADAPTER_UNSUPPORTED");
	});

	test("a driver without interactive transactions (pg-proxy here; neon-http and xata-http alike) is ADAPTER_UNSUPPORTED", async () => {
		const proxy = drizzlePgProxy(async () => ({ rows: [] }));
		const error = await refusal(() =>
			createDrizzlePostgresAuthBinding({ db: proxy, schema: pgSchema }),
		);
		expect(error.code).toBe("ADAPTER_UNSUPPORTED");
		expect(error.message).toContain("interactive transactions");
	});

	// drizzle-orm 1.0.0-rc.6 has no query cache; `drizzle1-cell/refusals.test.ts` covers its markers.
	test.skipIf(DRIZZLE_1)(
		"a Drizzle database with a query cache is ADAPTER_UNSUPPORTED: Better Auth's session reads must reach the database",
		async () => {
			const cached = offlineDb({ cache: await memoryCache() });
			const error = await refusal(() =>
				createDrizzlePostgresAuthBinding({ db: cached, schema: pgSchema }),
			);
			expect(error.code).toBe("ADAPTER_UNSUPPORTED");
			expect(error.message).toContain("cache");
			// The default (no `cache`) is accepted.
			expect(() =>
				createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: pgSchema }),
			).not.toThrow();
		},
	);

	test("node-postgres over a single pg.Client, or another PostgreSQL driver, is ADAPTER_UNSUPPORTED", async () => {
		// Drizzle runs transaction() on a lone client's own connection: another request's write would
		// join the open transaction and be rolled back with it.
		const client = new pg.Client({ connectionString: "postgres://nobody@127.0.0.1:9/none" });
		const single = await refusal(() =>
			createDrizzlePostgresAuthBinding({ db: drizzleNodePg({ client }), schema: pgSchema }),
		);
		expect(single.code).toBe("ADAPTER_UNSUPPORTED");
		expect(single.message).toContain("single pg.Client");
		const dialect = new PgDialect();
		const other = databaseOver(dialect, new OtherDriverSession(dialect));
		const driver = await refusal(() =>
			createDrizzlePostgresAuthBinding({ db: other, schema: pgSchema }),
		);
		expect(driver.code).toBe("ADAPTER_UNSUPPORTED");
		expect(driver.message).toContain("OtherDriverSession");
	});

	test("options are read once: a teams or betterAuthTables getter that changes after validation cannot reach the kit", async () => {
		const authBinding = createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: pgSchema });
		for (const [key, late] of [
			["teams", { enabled: true }],
			["betterAuthTables", { member: "member" }],
		] as const) {
			let reads = 0;
			const options = { ...kitOptions({ pool: offlinePool, authBinding }, "once") };
			Object.defineProperty(options, key, {
				enumerable: true,
				get() {
					reads += 1;
					return reads === 1 ? undefined : late;
				},
			});
			// The one read (undefined) is both what is validated and what the kit is built from, so
			// construction goes on to the proof, which fails here on the offline pool.
			const error = await refusal(createDrizzleBetterAuthSharing(options));
			expect({ key, code: error.code, reads }).toEqual({
				key,
				code: "DATABASE_MISMATCH",
				reads: 1,
			});
		}
	});

	test("a customType with value mappers on a column Rolebook reads is IDENTITY_SCHEMA_MISMATCH; one without mappers is accepted", async () => {
		const prefixed = customType<{ data: string; driverData: string }>({
			dataType: () => "text",
			toDriver: (value) => `org_${value}`,
			fromDriver: (value) => value.replace(/^org_/, ""),
		});
		const plain = customType<{ data: string }>({ dataType: () => "citext" });
		const member = (organizationId: ReturnType<typeof text>, role = text("role")) =>
			pgTable("member", {
				id: text("id").primaryKey(),
				organizationId: organizationId.notNull(),
				userId: text("userId").notNull(),
				role: role.notNull(),
			});
		const mapped = await refusal(() =>
			createDrizzlePostgresAuthBinding({
				db: offlineDb(),
				schema: { ...pgSchema, member: member(prefixed("organizationId") as never) },
			}),
		);
		expect(mapped.code).toBe("IDENTITY_SCHEMA_MISMATCH");
		expect(mapped.message).toContain("toDriver or fromDriver");
		expect(() =>
			createDrizzlePostgresAuthBinding({
				db: offlineDb(),
				schema: {
					...pgSchema,
					member: member(text("organizationId"), plain("role") as never),
				},
			}),
		).not.toThrow();
		// A drizzle-orm release that keeps the mappers elsewhere must be refused, not waved through.
		const opaque = member(text("organizationId"), plain("role") as never);
		delete (opaque.role as unknown as Record<string, unknown>)[TO_DRIVER];
		const unknown = await refusal(() =>
			createDrizzlePostgresAuthBinding({
				db: offlineDb(),
				schema: { ...pgSchema, member: opaque },
			}),
		);
		expect(unknown.code).toBe("IDENTITY_SCHEMA_MISMATCH");
		expect(unknown.message).toContain("does not expose");
	});

	// `drizzle1-cell/refusals.test.ts` covers the name on 1.0.
	test.skipIf(DRIZZLE_1)(
		"an unnamed table-level primary key keeps the name drizzle-orm 0.45 computes",
		() => {
			const app = pgTable(
				"app",
				{ governance: text("governance").notNull(), request: text("request").notNull() },
				(t) => [primaryKey({ columns: [t.governance, t.request] })],
			);
			const names = drizzleBindingInternals(
				createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: { ...pgSchema, app } }),
			)?.relations.map((relation) => relation.name);
			expect(names).toContain("app_governance_request_pk");
			expect(names).not.toContain("app_pkey");
		},
	);

	test("the schema given to drizzle() must hold the binding's user and member tables under Better Auth's keys (db.query reads them)", async () => {
		const decoy = pgTable("member_decoy", {
			id: text("id").primaryKey(),
			organizationId: text("organizationId").notNull(),
			userId: text("userId").notNull(),
			role: text("role").notNull(),
		});
		const error = await refusal(() =>
			createDrizzlePostgresAuthBinding({
				db: offlineDb(querySchema({ ...pgSchema, member: decoy })),
				schema: pgSchema,
			}),
		);
		expect(error.code).toBe("IDENTITY_SCHEMA_MISMATCH");
		expect(error.message).toContain('"member"');
		// An alias of the very same table is another table to db.query.
		const aliased = await refusal(() =>
			createDrizzlePostgresAuthBinding({
				db: offlineDb(querySchema({ ...pgSchema, member: alias(pgSchema.member, "member") })),
				schema: pgSchema,
			}),
		);
		expect(aliased.code).toBe("IDENTITY_SCHEMA_MISMATCH");
		expect(aliased.message).toContain('another table under "member"');
		// usePlural: Better Auth tries db.query.member before db.query.members.
		const plural = { ...pgSchema, users: pgSchema.user, members: pgSchema.member };
		const singular = await refusal(() =>
			createDrizzlePostgresAuthBinding({
				db: offlineDb(querySchema({ ...plural, member: decoy })),
				schema: plural,
				usePlural: true,
			}),
		);
		expect(singular.code).toBe("IDENTITY_SCHEMA_MISMATCH");
		// The same schema, or none, is accepted.
		for (const db of [offlineDb(querySchema(pgSchema)), offlineDb()])
			expect(() => createDrizzlePostgresAuthBinding({ db, schema: pgSchema })).not.toThrow();
	});

	test("a database that hides how it names columns, or which tables db.query reads, is ADAPTER_UNSUPPORTED", async () => {
		const unnamed = internalsOf(offlineDb());
		Object.assign(unnamed.dialect, { casing: undefined, codecs: undefined });
		const naming = await refusal(() =>
			createDrizzlePostgresAuthBinding({ db: unnamed, schema: pgSchema }),
		);
		expect(naming.code).toBe("ADAPTER_UNSUPPORTED");
		expect(naming.message).toContain("names and converts columns");
		const unread = Object.assign(offlineDb(), { _: {} });
		const query = await refusal(() =>
			createDrizzlePostgresAuthBinding({ db: unread, schema: pgSchema }),
		);
		expect(query.code).toBe("ADAPTER_UNSUPPORTED");
		expect(query.message).toContain("which tables its db.query reads");
	});

	test("the binding's probe returns the rows of db.execute(), and fails when the result has no rows array", async () => {
		const db = offlineDb();
		const probe = drizzleBindingInternals(
			createDrizzlePostgresAuthBinding({ db, schema: pgSchema }),
		)?.probe;
		if (probe === undefined) throw new Error("the binding is not registered");
		let result: unknown = { rows: [{ one: 1 }] };
		Object.assign(db, { execute: async () => result });
		expect(await probe.query("SELECT 1 AS one")).toEqual([{ one: 1 }]);
		for (result of [undefined, null, [{ one: 1 }], { rows: null }])
			await expect(probe.query("SELECT 1 AS one")).rejects.toThrow(
				"the Drizzle database returned no rows array",
			);
	});

	test("rolebook() refuses a foreign kit and names every kit factory, the Drizzle one included", () => {
		let message = "";
		try {
			rolebook({} as never);
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("createDrizzleBetterAuthSharing()");
	});

	test("a missing schema or option is INVALID_OPTIONS; a schema without the tables or columns Rolebook reads is IDENTITY_SCHEMA_MISMATCH", async () => {
		const db = offlineDb();
		const invalid = (options: unknown) =>
			refusal(() =>
				createDrizzlePostgresAuthBinding(options as CreateDrizzlePostgresAuthBindingOptions),
			);
		expect((await invalid({ db })).code).toBe("INVALID_OPTIONS");
		expect((await invalid({ db, schema: {} })).code).toBe("INVALID_OPTIONS");
		expect((await invalid({ db, schema: pgSchema, usePlural: "yes" })).code).toBe(
			"INVALID_OPTIONS",
		);
		expect(
			(await invalid({ db, schema: pgSchema, models: { user: { modelName: "" } } })).code,
		).toBe("INVALID_OPTIONS");
		const { member: _member, ...withoutMember } = pgSchema;
		expect((await invalid({ db, schema: withoutMember })).code).toBe("IDENTITY_SCHEMA_MISMATCH");
		// usePlural without plural keys.
		expect((await invalid({ db, schema: pgSchema, usePlural: true })).code).toBe(
			"IDENTITY_SCHEMA_MISMATCH",
		);
		// A rename Better Auth would use, but the column is not in the table.
		expect(
			(
				await invalid({
					db,
					schema: pgSchema,
					models: { member: { fields: { organizationId: "orgId" } } },
				})
			).code,
		).toBe("IDENTITY_SCHEMA_MISMATCH");
		// A table name that is not a plain SQL identifier.
		const odd = {
			...pgSchema,
			member: pgTable("member table", {
				id: text("id").primaryKey(),
				organizationId: text("organizationId").notNull(),
				userId: text("userId").notNull(),
				role: text("role").notNull(),
			}),
		};
		expect((await invalid({ db, schema: odd })).code).toBe("IDENTITY_SCHEMA_MISMATCH");
	});

	test("an aliased or wrapped user or member table is IDENTITY_SCHEMA_MISMATCH: Better Auth would read the underlying table", async () => {
		const db = offlineDb();
		const invalid = (schema: Record<string, unknown>) =>
			refusal(() => createDrizzlePostgresAuthBinding({ db, schema }));
		// getTableConfig() names the alias, while Drizzle's SELECT and UPDATE reach the base "member".
		const aliased = alias(pgSchema.member, "member_shadow");
		expect(getTableConfig(aliased).name).toBe("member_shadow");
		const refusedAlias = await invalid({ ...pgSchema, member: aliased });
		expect(refusedAlias.code).toBe("IDENTITY_SCHEMA_MISMATCH");
		expect(refusedAlias.message).toContain("aliased");
		expect((await invalid({ ...pgSchema, user: alias(pgSchema.user, "user_shadow") })).code).toBe(
			"IDENTITY_SCHEMA_MISMATCH",
		);
		// An alias under its own table's name is still a Proxy, and still refused.
		expect((await invalid({ ...pgSchema, member: alias(pgSchema.member, "member") })).code).toBe(
			"IDENTITY_SCHEMA_MISMATCH",
		);
		// Any other Proxy over a table.
		expect((await invalid({ ...pgSchema, member: new Proxy(pgSchema.member, {}) })).code).toBe(
			"IDENTITY_SCHEMA_MISMATCH",
		);
		// A revoked Proxy, whose every trap throws a TypeError: refused before any introspection,
		// under the member key and under a key Better Auth does not address alike.
		const revoked = () => {
			const { proxy, revoke } = Proxy.revocable(pgSchema.member, {});
			revoke();
			return proxy;
		};
		const revokedMember = await invalid({ ...pgSchema, member: revoked() });
		expect(revokedMember.code).toBe("IDENTITY_SCHEMA_MISMATCH");
		expect(revokedMember.message).toContain("schema.member");
		const revokedOther = await invalid({ ...pgSchema, memberShadow: revoked() });
		expect(revokedOther.code).toBe("IDENTITY_SCHEMA_MISMATCH");
		expect(revokedOther.message).toContain(
			"schema.memberShadow is a Proxy that cannot be inspected",
		);
		// An object that inherits from a table is no Proxy, but it is not the base table either.
		const inherited = await invalid({ ...pgSchema, member: Object.create(pgSchema.member) });
		expect(inherited.code).toBe("IDENTITY_SCHEMA_MISMATCH");
		expect(inherited.message).toContain("schema.member is an aliased or wrapped Drizzle table");
		// A view or a subquery is not a table.
		const view = pgView("member_view").as((qb) => qb.select().from(pgSchema.member));
		expect((await invalid({ ...pgSchema, member: view })).code).toBe("IDENTITY_SCHEMA_MISMATCH");
		const subquery = offlineDb().select().from(pgSchema.member).as("member_sq");
		expect((await invalid({ ...pgSchema, member: subquery })).code).toBe(
			"IDENTITY_SCHEMA_MISMATCH",
		);
		// The base tables themselves are accepted.
		expect(
			drizzleBindingInternals(createDrizzlePostgresAuthBinding({ db, schema: pgSchema })),
		).toBeDefined();
	});

	test("the schema's entries are read once: replacing schema.member later changes neither Rolebook's mapping nor the adapter's", async () => {
		const schema: Record<string, unknown> = { ...pgSchema };
		const binding = createDrizzlePostgresAuthBinding({ db: offlineDb(), schema });
		schema.member = pgTable("member_decoy", {
			id: text("id").primaryKey(),
			organizationId: text("organizationId").notNull(),
			userId: text("userId").notNull(),
			role: text("role").notNull(),
		});
		const internals = drizzleBindingInternals(binding);
		expect(internals?.tables.member).toBe("member");
		// The adapter's own schema problems check reads the same snapshot.
		const adapter = (
			binding.database as unknown as (options: unknown) => {
				readonly options?: { schema?: unknown };
			}
		)({ plugins: [organization()] });
		const adapterSchema = adapter.options?.schema as Record<string, unknown> | undefined;
		expect(adapterSchema?.member).toBe(pgSchema.member);
		expect(Object.isFrozen(adapterSchema)).toBe(true);
	});

	test("column names follow the Drizzle casing of the database (0.45) or table (1.0): snake_case maps a key-named emailVerified to email_verified", () => {
		const snakeCase = cased("snake_case");
		const camelCase = cased("camelCase");
		const keyNamed = (table: typeof pgTable) => ({
			...pgSchema,
			user: table("user", {
				id: text().primaryKey(),
				name: text().notNull(),
				email: text().notNull(),
				emailVerified: boolean().notNull(),
			}),
		});
		const snake = drizzleBindingInternals(
			createDrizzlePostgresAuthBinding({
				db: offlineDb(snakeCase.config),
				schema: keyNamed(snakeCase.table),
			}),
		);
		expect(snake?.tables.userEmailVerified).toBe("email_verified");
		// Without casing the key is the name; an explicit name is never recased.
		const plain = drizzleBindingInternals(
			createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: keyNamed(pgTable) }),
		);
		expect(plain?.tables.userEmailVerified).toBe("emailVerified");
		const explicit = drizzleBindingInternals(
			createDrizzlePostgresAuthBinding({
				db: offlineDb(snakeCase.config),
				schema: {
					...pgSchema,
					user: snakeCase.table("user", {
						id: text("id").primaryKey(),
						name: text("name").notNull(),
						email: text("email").notNull(),
						emailVerified: boolean("emailVerified").notNull(),
					}),
				},
			}),
		);
		expect(explicit?.tables.userEmailVerified).toBe("emailVerified");
		// camelCase: a snake_case key (renamed for Better Auth) is sent as emailVerified.
		const snakeKeyed = (table: typeof pgTable) => ({
			...pgSchema,
			user: table("user", {
				id: text().primaryKey(),
				name: text().notNull(),
				email: text().notNull(),
				email_verified: boolean().notNull(),
			}),
		});
		const models = { user: { fields: { emailVerified: "email_verified" } } } as const;
		const camel = drizzleBindingInternals(
			createDrizzlePostgresAuthBinding({
				db: offlineDb(camelCase.config),
				schema: snakeKeyed(camelCase.table),
				models,
			}),
		);
		expect(camel?.tables.userEmailVerified).toBe("emailVerified");
		const uncased = drizzleBindingInternals(
			createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: snakeKeyed(pgTable), models }),
		);
		expect(uncased?.tables.userEmailVerified).toBe("email_verified");
	});

	test("the binding is frozen and its brand cannot be forged: a plain object, a copy or an app-built adapter is refused", async () => {
		const binding = createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: pgSchema });
		expect(Object.isFrozen(binding)).toBe(true);
		expect(Object.keys(binding)).toEqual(["database"]);
		expect(typeof binding.database).toBe("function");
		const forged = [
			{ ...binding },
			Object.freeze({ ...binding }),
			{
				database: drizzleAdapter(offlineDb(), {
					provider: "pg",
					schema: pgSchema,
					transaction: true,
				}),
			},
			Object.create(binding),
		];
		for (const authBinding of forged) {
			const error = await refusal(
				createDrizzleBetterAuthSharing(
					kitOptions(
						{ pool: offlinePool, authBinding: authBinding as DrizzlePostgresAuthBinding },
						"forged",
					),
				),
			);
			expect(error.code).toBe("ADAPTER_UNSUPPORTED");
		}
	});

	test("with a binding: another dialect, teams, an executor, betterAuthTables or a non-pool is refused, and the Kysely factories refuse a binding", async () => {
		const authBinding = createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: pgSchema });
		const storage = { pool: offlinePool, authBinding } as const;
		const code = async (options: unknown) =>
			(await refusal(createDrizzleBetterAuthSharing(options as KitOptions))).code;
		expect(await code(kitOptions({ ...storage, dialect: "sqlite" } as never, "x"))).toBe(
			"ADAPTER_UNSUPPORTED",
		);
		expect(await code({ ...kitOptions(storage, "x"), teams: { enabled: true } })).toBe(
			"INVALID_OPTIONS",
		);
		expect(
			await code(
				kitOptions({ ...storage, executor: { query() {}, transaction() {} } } as never, "x"),
			),
		).toBe("INVALID_OPTIONS");
		expect(
			await code({ ...kitOptions(storage, "x"), betterAuthTables: { member: "member" } }),
		).toBe("INVALID_OPTIONS");
		expect(await code(kitOptions({ ...storage, pool: {} }, "x"))).toBe("INVALID_OPTIONS");
		// The binding belongs to createDrizzleBetterAuthSharing(): the Kysely factories refuse it.
		const kyselyStorage = {
			dialect: "postgres",
			pool: offlinePool,
			executor: { query() {}, transaction() {} },
			authBinding,
		};
		const root = await refusal(
			createBetterAuthSharing({ ...kitOptions(storage, "x"), storage: kyselyStorage } as never),
		);
		expect(root.code).toBe("INVALID_OPTIONS");
		expect(root.message).toContain("createDrizzleBetterAuthSharing");
		expect(
			(
				await refusal(
					createPostgresBetterAuthSharing({
						...kitOptions(storage, "x"),
						storage: kyselyStorage,
					} as never),
				)
			).code,
		).toBe("INVALID_OPTIONS");
	});

	test("a relation the Rolebook migrations create, named in the Drizzle schema, is MODEL_NAME_COLLISION before any I/O", async () => {
		const column = { id: text("id").primaryKey(), flag: boolean("flag") };
		const cases: readonly Record<string, unknown>[] = [
			// The kit's member table for prefix `proj`.
			{ appTable: pgTable("proj_rolebook_member", column) },
			// The delivery origin table every sharing migration creates, though no model is registered for it.
			{ origin: pgTable("rolebook_access_delivery_origin", column) },
			// An index of the application's own table, named like one the migrations create.
			{
				notes: pgTable("notes", column, (table) => [
					index("proj_rolebook_member_subject_idx").on(table.flag),
				]),
			},
			// An enum type: PostgreSQL types and table row types share one namespace, so the kit's
			// CREATE TABLE would fail on it.
			{ appEnum: pgEnum("proj_rolebook_member", ["a", "b"]) },
			// The same in the schema the migrations qualify their tables with.
			{ appEnum: pgSchemaOf("app").enum("proj_rolebook_member", ["a", "b"]) },
			// Views and sequences share the tables' namespace.
			{ appView: pgView("proj_rolebook_member", column).existing() },
			{ appView: pgMaterializedView("proj_rolebook_member", column).existing() },
			{ appSequence: pgSequence("proj_rolebook_member") },
		];
		// An enum named like an index the migrations create is legal: PostgreSQL types share their
		// namespace with table row types, not with indexes.
		const legal = createDrizzlePostgresAuthBinding({
			db: offlineDb(),
			schema: { ...pgSchema, appEnum: pgEnum("proj_rolebook_member_subject_idx", ["a", "b"]) },
		});
		const notCollision = await createDrizzleBetterAuthSharing(
			kitOptions({ pool: offlinePool, authBinding: legal }, "proj"),
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(notCollision).toBeInstanceOf(Error);
		expect((notCollision as { code?: unknown }).code).not.toBe("MODEL_NAME_COLLISION");
		for (const extra of cases) {
			const authBinding = createDrizzlePostgresAuthBinding({
				db: offlineDb(),
				schema: { ...pgSchema, ...extra },
			});
			const error = await refusal(
				createDrizzleBetterAuthSharing(kitOptions({ pool: offlinePool, authBinding }, "proj")),
			);
			expect(error.code).toBe("MODEL_NAME_COLLISION");
		}
	});

	test("Drizzle names are compared as PostgreSQL stores them: clipped to 63 bytes at a whole character; a lone surrogate is IDENTITY_SCHEMA_MISMATCH", async () => {
		const column = { id: text("id").primaryKey() };
		// A 60-byte Rolebook index name, then a four-byte character PostgreSQL drops (64 bytes).
		const prefix = "dz".padEnd(27, "x");
		const created = `${prefix}_rolebook_idempotency_created_idx`;
		expect(new TextEncoder().encode(created).length).toBe(60);
		const kitWith = (extra: Record<string, unknown>, kitPrefix: string) =>
			refusal(
				createDrizzleBetterAuthSharing(
					kitOptions(
						{
							pool: offlinePool,
							authBinding: createDrizzlePostgresAuthBinding({
								db: offlineDb(),
								schema: { ...pgSchema, ...extra },
							}),
						},
						kitPrefix,
					),
				),
			);
		const clipped = await kitWith({ clipped: pgTable(`${created}\u{1F600}`, column) }, prefix);
		expect({ code: clipped.code, named: clipped.message.includes(created) }).toEqual({
			code: "MODEL_NAME_COLLISION",
			named: true,
		});
		// A two-byte character fits (62 bytes): PostgreSQL keeps it, and nothing collides.
		expect((await kitWith({ kept: pgTable(`${created}\u00E9`, column) }, prefix)).code).toBe(
			"DATABASE_MISMATCH",
		);
		const lone = await kitWith({ lone: pgTable("lone_\uD800", column) }, "proj");
		expect({ code: lone.code, message: lone.message }).toEqual({
			code: "IDENTITY_SCHEMA_MISMATCH",
			message: expect.stringContaining("lone UTF-16 surrogate"),
		});
	});

	test("Drizzle schema names are compared as PostgreSQL stores them: a 64-byte schema is the schema of its first 63 bytes; a lone surrogate is IDENTITY_SCHEMA_MISMATCH", async () => {
		// The governance tables are created in the descriptor's schema, here 63 bytes; the enum's
		// schema is 64 bytes, which PostgreSQL stores as those same 63 bytes: one namespace.
		const stored = "s".repeat(63);
		const long = `${stored}x`;
		const other = `${"s".repeat(62)}t`;
		const kitWith = (extra: Record<string, unknown>, rolebookSchema: string) =>
			refusal(
				createDrizzleBetterAuthSharing(
					kitOptions(
						{
							pool: offlinePool,
							authBinding: createDrizzlePostgresAuthBinding({
								db: offlineDb(),
								schema: { ...pgSchema, ...extra },
							}),
						},
						"qg",
						rolebookSchema,
						{
							descriptors: {
								project: {
									...postgresDescriptor(rolebookSchema, "qg"),
									governance: { tablePrefix: "qg" },
								},
							},
						},
					),
				),
			);
		const appEnum = pgSchemaOf(long).enum("qg_governance_request", ["a", "b"]);
		const collision = await kitWith({ appEnum }, stored);
		expect({ code: collision.code, named: collision.message.includes(long) }).toEqual({
			code: "MODEL_NAME_COLLISION",
			named: true,
		});
		// Another schema once clipped (its first 63 bytes differ): no collision, on to the proof.
		expect((await kitWith({ appEnum }, other)).code).toBe("DATABASE_MISMATCH");
		const lone = await kitWith(
			{ appEnum: pgSchemaOf("lone_\uD800").enum("unrelated_enum", ["a"]) },
			stored,
		);
		expect({ code: lone.code, message: lone.message }).toEqual({
			code: "IDENTITY_SCHEMA_MISMATCH",
			message: expect.stringContaining("lone UTF-16 surrogate"),
		});
	});

	test("whether delegated is given is decided once: a getter that sets it after the check builds the kit without delegated operations", async () => {
		const authBinding = createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: pgSchema });
		const { storage, ...rest } = kitOptions({ pool: offlinePool, authBinding }, "proj");
		// `delegated: undefined` (no delegation) after a `storage` getter that sets it: the spread of
		// the options reads the getter first, then the new value.
		const options: Record<string, unknown> = Object.defineProperty({}, "storage", {
			get() {
				options.delegated = { operations: ["check"], resourceType: "project" };
				return storage;
			},
			enumerable: true,
		});
		Object.assign(options, rest, { delegated: undefined });
		const error = await refusal(createDrizzleBetterAuthSharing(options as never));
		// Not the delegated refusal: construction went on, as for any Drizzle kit, to the proof
		// (refused here on the offline pool).
		expect({ code: error.code, delegated: options.delegated !== undefined }).toEqual({
			code: "DATABASE_MISMATCH",
			delegated: true,
		});
	});

	test("the identity comparison refuses a standby on either side first, then any differing name, OID or start time", () => {
		const fails = (pool: Identity, other: Identity) => {
			try {
				compareIdentity(pool, other, "the Drizzle database", DRIZZLE_LABELS);
			} catch (error) {
				expect(error).toBeInstanceOf(RolebookConfigurationError);
				expect((error as RolebookConfigurationError).code).toBe("DATABASE_MISMATCH");
				return (error as Error).message;
			}
			return undefined;
		};
		expect(fails(identity(), identity({ pid: 2 }))).toBeUndefined();
		// Advisory locks work on a hot standby: recovery is refused even when all else agrees.
		expect(fails(identity({ recovery: true }), identity({ recovery: true }))).toContain(
			"storage.pool reaches a server in recovery",
		);
		expect(fails(identity(), identity({ recovery: true }))).toContain(
			"the Drizzle database reaches a server in recovery",
		);
		expect(fails(identity(), identity({ name: "other" }))).toContain('"other"');
		expect(fails(identity(), identity({ oid: "1" }))).toContain("OIDs");
		expect(fails(identity(), identity({ started: "1765000000.123457" }))).toContain("started");
	});
});

/**
 * An offline 0.45 database reshaped to show what a drizzle-orm 1.0 database shows: codecs instead of
 * a casing cache, relations instead of a schema, and no query cache.
 */
function shapedAs1(
	options: {
		readonly codecsOf?: (column: { readonly name: string }) => unknown;
		readonly relations?: Record<string, { readonly name: string; readonly table: unknown }>;
	} = {},
): DatabaseInternals {
	class CodecsCollection {
		static readonly [entityKind] = "CodecsCollection";
		readonly codecsOf = options.codecsOf ?? (() => ({ normalize: undefined }));
	}
	const db = internalsOf(offlineDb());
	delete db.$cache;
	delete db.session.cache;
	db.session.options = {};
	delete db.dialect.casing;
	db.dialect.codecs = new CodecsCollection();
	db._ = { relations: options.relations ?? {} };
	return db;
}

// `drizzle1-cell/refusals.test.ts` covers the same on drizzle-orm 1.0 itself.
describe.skipIf(DRIZZLE_1)("Drizzle binding: a database in the shape of drizzle-orm 1.0", () => {
	const bind = (db: object, schema: Record<string, unknown> = pgSchema) =>
		drizzleBindingInternals(createDrizzlePostgresAuthBinding({ db, schema }));
	const refused = async (db: object, schema?: Record<string, unknown>) => {
		const { code, message } = await refusal(() => bind(db, schema));
		return { code, message };
	};

	test("without a query cache it is accepted; a member named like one, wherever it is, is ADAPTER_UNSUPPORTED", async () => {
		expect(bind(shapedAs1())?.tables.member).toBe("member");
		const places: ((db: DatabaseInternals) => object)[] = [
			(db) => db,
			(db) => db.session,
			(db) => db.session.options as object,
			(db) => db.dialect,
		];
		for (const place of places) {
			const db = shapedAs1();
			Object.assign(place(db), { queryCache: {} });
			expect(await refused(db)).toEqual({
				code: "ADAPTER_UNSUPPORTED",
				message: expect.stringContaining("query cache"),
			});
		}
	});

	test("a column whose codecs are not shown is ADAPTER_UNSUPPORTED; one with a conversion is IDENTITY_SCHEMA_MISMATCH", async () => {
		for (const shown of [undefined, null, "text"])
			expect(await refused(shapedAs1({ codecsOf: () => shown }))).toEqual({
				code: "ADAPTER_UNSUPPORTED",
				message: expect.stringContaining("does not show the codecs"),
			});
		const converting = shapedAs1({
			codecsOf: ({ name }) => ({ normalize: name === "role" ? String : undefined }),
		});
		expect(await refused(converting)).toEqual({
			code: "IDENTITY_SCHEMA_MISMATCH",
			message: expect.stringContaining('"member.role" (member.role) has a codec'),
		});
	});

	test("relations that hold another member table, by key or by relation name, are IDENTITY_SCHEMA_MISMATCH", async () => {
		const decoy = pgTable("member_decoy", { id: text("id").primaryKey() });
		const user = { name: "user", table: pgSchema.user };
		const member = { name: "member", table: pgSchema.member };
		expect(bind(shapedAs1({ relations: { user, member } }))).toBeDefined();
		for (const relations of [
			{ user, member: { ...member, table: decoy } },
			// db.query looks the table up again by the relation's name.
			{ user, member: { ...member, name: "decoy" }, decoy: { name: "decoy", table: decoy } },
		])
			expect(await refused(shapedAs1({ relations }))).toEqual({
				code: "IDENTITY_SCHEMA_MISMATCH",
				message: expect.stringContaining('another table under "member"'),
			});
	});

	test("each customType value mapper is IDENTITY_SCHEMA_MISMATCH; mappers marked isNoop are accepted", async () => {
		const memberWith = (mappers: Record<string, unknown>) => {
			const role = customType<{ data: string }>({ dataType: () => "citext" })("role").notNull();
			const member = pgTable("member", {
				id: text("id").primaryKey(),
				organizationId: text("organizationId").notNull(),
				userId: text("userId").notNull(),
				role,
			});
			const column = member.role as unknown as Record<string, unknown>;
			delete column.mapTo;
			delete column.mapFrom;
			const noop = Object.assign((value: unknown) => value, { isNoop: true });
			Object.assign(column, { mapToDriverValue: noop, mapFromDriverValue: noop, ...mappers });
			return { ...pgSchema, member };
		};
		expect(bind(shapedAs1(), memberWith({}))).toBeDefined();
		for (const mapper of [
			"mapToDriverValue",
			"mapFromDriverValue",
			"mapFromJsonValue",
			"jsonSelectIdentifier",
		])
			expect({
				mapper,
				...(await refused(shapedAs1(), memberWith({ [mapper]: String }))),
			}).toEqual({
				mapper,
				code: "IDENTITY_SCHEMA_MISMATCH",
				message: expect.stringContaining("toDriver or fromDriver"),
			});
	});

	test("unnamed primary keys are inventoried under the names Drizzle Kit 1.0 gives them", () => {
		const keyed = (name: string, columns: 1 | 2, key?: string) =>
			pgTable(name, { a: text("a").notNull(), b: text("b").notNull() }, (t) => [
				primaryKey({
					columns: [t.a, ...(columns === 1 ? [] : [t.b])],
					...(key === undefined ? {} : { name: key }),
				}),
			]);
		const names = bind(shapedAs1(), {
			...pgSchema,
			single: keyed("s".repeat(60), 1),
			composite: keyed("composite", 2),
			named: keyed("named", 2, "named_once"),
		})?.relations.map((relation) => relation.name);
		// PostgreSQL itself names the inline key of one column, and shortens the table's part.
		expect(names).toContain(`${"s".repeat(58)}_pkey`);
		expect(names).toContain("composite_pkey");
		expect(names).not.toContain("composite_a_b_pk");
		expect(names).toContain("named_once");
		expect(names).not.toContain("named_pkey");
	});
});

/** One fresh schema, a pool for Rolebook and a pool for Drizzle, both with that `search_path`. */
interface Ctx {
	readonly schema: string;
	readonly prefix: string;
	readonly admin: pg.Pool;
	readonly pool: pg.Pool;
	readonly dbPool: pg.Pool;
	readonly db: NodePgDatabase<Record<string, unknown>>;
	readonly renamed: boolean;
	/** Release something at the end of the test (newest first, before the schema is dropped). */
	onCleanup(cleanup: () => Promise<unknown>): void;
	binding(overrides?: Partial<CreateDrizzlePostgresAuthBindingOptions>): DrizzlePostgresAuthBinding;
	kit(
		binding: DrizzlePostgresAuthBinding,
		overrides?: Partial<KitOptions> & { readonly pool?: object },
	): Promise<Kit>;
	auth(kit: AnyBetterAuthSharingKit, database: unknown, extra?: Record<string, unknown>): Auth;
	/** Relations in this schema whose name contains `rolebook`. */
	rolebookRelations(): Promise<string[]>;
	/** Advisory locks held in this database. */
	advisoryLocks(): Promise<number>;
	/** A pool to this schema with extra connection options. */
	connect(max: number, options?: string): pg.Pool;
}

async function withSchema<T>(
	run: (ctx: Ctx) => Promise<T>,
	options: { readonly renamed?: boolean; readonly migrate?: boolean } = {},
): Promise<T> {
	if (POSTGRES_URL === undefined) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is not set");
	const id = suffix();
	const schema = `rbdz_${id}`;
	const prefix = `rbdzp_${id}`;
	const renamed = options.renamed === true;
	// Every backend of this test carries the schema's name, so lock assertions see only its own.
	const admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 3, application_name: schema });
	const pools: pg.Pool[] = [];
	const cleanups: (() => Promise<unknown>)[] = [];
	// Every cleanup step runs even when one fails, the schema drop and admin.end() included. A failed
	// cleanup (a scratch role or database left behind) then fails a test that passed; a failing test
	// keeps its own error, with the cleanup failures attached (fixture-cleanup.ts). Cleanup is
	// registered before anything is acquired: a failure anywhere below leaks nothing.
	const outcome = await captureOutcome(async () => {
		await admin.query(`CREATE SCHEMA "${schema}"`);
		return run(await context());
	});
	const failures: unknown[] = [];
	await attemptAll(
		[
			...cleanups.reverse(),
			...pools.map((created) => () => created.end()),
			() => admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`),
			() => admin.end(),
		],
		failures,
	);
	return settleOutcome(`test fixture in ${schema}`, outcome, failures);

	async function context(): Promise<Ctx> {
		const connect = (max: number, extra = "") => {
			const created = new pg.Pool({
				connectionString: POSTGRES_URL,
				max,
				application_name: schema,
				options: `-c search_path=${schema}${extra ? ` ${extra}` : ""}`,
			});
			pools.push(created);
			return created;
		};
		const pool = connect(8);
		const dbPool = connect(6);
		const drizzleSchema = renamed ? renamedPgSchema : pgSchema;
		const db = drizzleNodePg({ client: dbPool, ...querySchema(drizzleSchema) });
		const ctx: Ctx = {
			schema,
			prefix,
			admin,
			pool,
			dbPool,
			db,
			renamed,
			onCleanup: (cleanup) => {
				cleanups.push(cleanup);
			},
			connect,
			binding: (overrides = {}) =>
				createDrizzlePostgresAuthBinding({
					db,
					schema: drizzleSchema,
					...(renamed ? { usePlural: true, models: RENAMED_MODELS } : {}),
					...overrides,
				}),
			kit: async (binding, overrides = {}) => {
				const { pool: storagePool, ...rest } = overrides;
				const kit = await createDrizzleBetterAuthSharing(
					kitOptions({ pool: storagePool ?? pool, authBinding: binding }, prefix, schema, rest),
				);
				cleanups.push(() => kit.close());
				return kit;
			},
			auth: (kit, database, extra = {}) =>
				betterAuth({
					baseURL: BASE,
					secret: SECRET,
					logger: { disabled: true },
					database: database as never,
					emailAndPassword: { enabled: true, requireEmailVerification: false },
					trustedOrigins: [ORIGIN],
					rateLimit: { enabled: false },
					telemetry: { enabled: false },
					...(renamed ? { user: RENAMED_MODELS.user } : {}),
					plugins: [
						organization(renamed ? { schema: { member: RENAMED_MODELS.member } } : {}),
						rolebook(kit),
					],
					...extra,
				} as never) as unknown as Auth,
			rolebookRelations: async () => {
				const { rows } = await admin.query(
					"SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname LIKE '%rolebook%' ORDER BY 1",
					[schema],
				);
				return rows.map((row) => String(row.name));
			},
			advisoryLocks: async () => {
				// Only this test's backends (tagged with the schema name): other test processes on the
				// same server hold their own.
				const { rows } = await admin.query(
					"SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'advisory' AND a.application_name = $1",
					[schema],
				);
				return rows[0].n as number;
			},
		};
		if (options.migrate !== false) {
			// Better Auth's tables (by its own migration) and the application's table exist first.
			await migrateBetterAuth(pool, renamed ? RENAMED_PHYSICAL : {});
			await pool.query(
				"CREATE TABLE project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))",
			);
		}
		return ctx;
	}
}

/** A second database on the server, with a pool to it; dropped by the returned cleanup. */
async function otherDatabase(ctx: Ctx): Promise<{ readonly pool: pg.Pool; drop(): Promise<void> }> {
	// Created and dropped by the setup role (pg-setup.ts); the pool connects as the test role.
	const scratch = await createScratchDatabase(`rbdz_db_${suffix()}`);
	const pool = new pg.Pool({
		connectionString: scratch.url,
		max: 4,
		application_name: ctx.schema,
	});
	return {
		pool,
		drop: async () => {
			try {
				await pool.end();
			} finally {
				await scratch.drop();
			}
		},
	};
}

/** Alice owns p1 in Acme; Bob and Carol are Acme members. */
async function world(ctx: Ctx, kit: Kit, auth: Auth) {
	await getRolebookMigrations(auth as never).apply();
	const alice = new Agent(auth.handler);
	const bob = new Agent(auth.handler);
	const carol = new Agent(auth.handler);
	const aliceUser = await signUp(alice, "Alice", "alice@example.test");
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	const carolUser = await signUp(carol, "Carol", "carol@example.test");
	const acme = await createOrganization(alice, "Acme", `acme-${ctx.prefix}`);
	await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
	await inviteAndAccept(alice, carol, acme.id, "carol@example.test");
	await setActive(bob, acme.id);
	await setActive(carol, acme.id);
	await seedProject(ctx, kit, acme.id, PROJECT.id, aliceUser.id);
	return { alice, bob, carol, aliceUser, bobUser, carolUser, acme };
}

async function seedProject(ctx: Ctx, kit: Kit, tenantId: string, id: string, ownerId: string) {
	await ctx.pool.query("INSERT INTO project (workspace_id, id, version) VALUES ($1, $2, '1')", [
		tenantId,
		id,
	]);
	const owner = { type: "user", id: ownerId };
	expect(
		await kit.adapters.project.initializeResource({
			tenantId,
			resourceId: id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		}),
	).toBe("applied");
}

async function rolebookMembers(ctx: Ctx, subjectId: string): Promise<number> {
	const { rows } = await ctx.pool.query(
		`SELECT count(*)::int AS n FROM "${ctx.prefix}_rolebook_member" WHERE subject_id = $1`,
		[subjectId],
	);
	return rows[0].n as number;
}

/** A promise and its resolver, to hold a transaction open at a known point. */
function gate<T = void>() {
	let open!: (value: T) => void;
	const opened = new Promise<T>((resolve) => {
		open = resolve;
	});
	return { open, opened };
}

/**
 * Wait until PostgreSQL reports a backend of this database blocked (`pg_blocking_pids()`), by
 * `blocker` when given, running a statement that matches `like`. Returns the blocked backend's pid.
 */
async function blocked(
	ctx: Ctx,
	options: { readonly blocker?: number; readonly like?: string } = {},
): Promise<number> {
	for (let attempt = 0; attempt < 1_000; attempt++) {
		const { rows } = await ctx.admin.query(
			`SELECT pid FROM pg_stat_activity
WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0
  AND ($1::int IS NULL OR $1::int = ANY (pg_blocking_pids(pid)))
  AND ($2::text IS NULL OR query ILIKE $2::text)
ORDER BY pid LIMIT 1`,
			[options.blocker ?? null, options.like ?? null],
		);
		if (rows.length > 0) return rows[0].pid as number;
		await Bun.sleep(10);
	}
	throw new Error(`no backend became blocked (${JSON.stringify(options)})`);
}

/**
 * A session advisory lock a test holds on its own connection, which a trigger in Rolebook's
 * transaction waits on: the transaction then holds its fences until the test releases the gate.
 */
async function lockGate(ctx: Ctx) {
	const client = await ctx.admin.connect();
	const key = Math.floor(Math.random() * 2 ** 30);
	await client.query("SELECT pg_advisory_lock($1)", [key]);
	const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
	let released = false;
	const release = async () => {
		if (released) return;
		released = true;
		try {
			await client.query("SELECT pg_advisory_unlock($1)", [key]);
		} finally {
			client.release();
		}
	};
	return { key, pid: rows[0].pid as number, release };
}

describe.skipIf(!WITH_PG)("Drizzle on PostgreSQL: startup proofs", () => {
	test.skipIf(!CAPS.createdb)(
		"two databases on the same server are DATABASE_MISMATCH, and nothing is created in either",
		async () => {
			await withSchema(async (ctx) => {
				const other = await otherDatabase(ctx);
				try {
					// Better Auth's tables exist in the other database too, so only the proof can tell.
					await migrateBetterAuth(other.pool);
					const db = drizzleNodePg({ client: other.pool, ...querySchema(pgSchema) });
					const binding = createDrizzlePostgresAuthBinding({ db, schema: pgSchema });
					const error = await refusal(ctx.kit(binding));
					expect(error.code).toBe("DATABASE_MISMATCH");
					expect(await ctx.rolebookRelations()).toEqual([]);
					const { rows } = await other.pool.query(
						"SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE '%rolebook%'",
					);
					expect(rows[0].n).toBe(0);
					expect(await ctx.advisoryLocks()).toBe(0);
				} finally {
					await other.drop();
				}
			});
		},
		TIMEOUT,
	);

	test.skipIf(!CAPS.createdb)(
		"the advisory-lock proof alone refuses another database that reports this database's identity",
		async () => {
			await withSchema(async (ctx) => {
				const other = await otherDatabase(ctx);
				try {
					const real = drizzleBindingInternals(
						createDrizzlePostgresAuthBinding({
							db: drizzleNodePg({ client: other.pool, ...querySchema(pgSchema) }),
							schema: pgSchema,
						}),
					);
					if (real === undefined) throw new Error("unregistered binding");
					// The other database's handle, answering identity queries with this database's
					// name, OID and start time: only the lock proof can tell them apart.
					const { rows } = await ctx.pool.query(
						"SELECT current_database()::text AS name, d.oid::text AS oid FROM pg_database d WHERE d.datname = current_database()",
					);
					const impersonate =
						(query: DrizzleProbeQuery): DrizzleProbeQuery =>
						async (text, values) => {
							const answer = await query(text, values);
							return text.includes("current_database()::text AS name")
								? answer.map((row) => ({ ...row, name: rows[0].name, oid: rows[0].oid }))
								: answer;
						};
					const liar = {
						...real,
						probe: {
							query: impersonate(real.probe.query),
							transaction: <T>(run: (query: DrizzleProbeQuery) => Promise<T>) =>
								real.probe.transaction((query) => run(impersonate(query))),
						},
					};
					const error = await refusal(proveSameDatabase(ctx.pool, liar));
					expect(error.code).toBe("DATABASE_MISMATCH");
					expect(error.message).toContain("advisory lock");
					// The honest handle over this database passes.
					const honest = drizzleBindingInternals(ctx.binding());
					if (honest === undefined) throw new Error("unregistered binding");
					await proveSameDatabase(ctx.pool, honest);
					expect(await ctx.advisoryLocks()).toBe(0);
				} finally {
					await other.drop();
				}
			});
		},
		TIMEOUT,
	);

	test(
		"sessions with different TimeZone settings on one server are the same database",
		async () => {
			await withSchema(async (ctx) => {
				const utc = ctx.connect(4, "-c TimeZone=UTC");
				const kiribati = ctx.connect(4, "-c TimeZone=Pacific/Kiritimati");
				const binding = createDrizzlePostgresAuthBinding({
					db: drizzleNodePg({ client: kiribati, ...querySchema(pgSchema) }),
					schema: pgSchema,
				});
				const kit = await ctx.kit(binding, { pool: utc });
				expect(kit.dialect).toBe("postgres");
				expect(await ctx.advisoryLocks()).toBe(0);
			});
		},
		TIMEOUT,
	);

	test(
		"a single-connection pool shared by Drizzle and Rolebook cannot be proven: DATABASE_MISMATCH within the deadline, and the pool is usable afterwards",
		async () => {
			await withSchema(async (ctx) => {
				const shared = ctx.connect(1);
				const binding = createDrizzlePostgresAuthBinding({
					db: drizzleNodePg({ client: shared, ...querySchema(pgSchema) }),
					schema: pgSchema,
				});
				useProofTimeout(1_000);
				try {
					const error = await refusal(ctx.kit(binding, { pool: shared }));
					expect(error.code).toBe("DATABASE_MISMATCH");
					expect(error.message).toContain("did not finish");
				} finally {
					useProofTimeout(undefined);
				}
				const { rows } = await shared.query("SELECT 1 AS one");
				expect(rows[0].one).toBe(1);
				expect(await ctx.rolebookRelations()).toEqual([]);
				expect(await ctx.advisoryLocks()).toBe(0);
			});
		},
		TIMEOUT,
	);

	test(
		"a deadline that passes while the Drizzle transaction holds its lock: the proof returns only after that transaction ended, and no lock or pool connection is left",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const internals = drizzleBindingInternals(binding);
				if (internals === undefined) throw new Error("unregistered binding");
				// The pool side's check of the Drizzle transaction's lock stalls on the server.
				const stalling = {
					connect: async () => {
						const client = await ctx.pool.connect();
						return {
							query: (text: string, values?: unknown[]) =>
								client.query(
									text.includes("FROM pg_locks") ? "SELECT pg_sleep(60) AS stalled" : text,
									text.includes("FROM pg_locks") ? [] : values,
								),
							release: (destroy?: boolean | Error) => client.release(destroy),
						};
					},
				};
				let dbTransactionEnded = false;
				const observed = {
					...internals,
					probe: {
						...internals.probe,
						transaction: <T>(run: (query: DrizzleProbeQuery) => Promise<T>) =>
							internals.probe.transaction(run).finally(() => {
								dbTransactionEnded = true;
							}),
					},
				};
				useProofTimeout(1_500);
				try {
					const error = await refusal(proveSameDatabase(stalling, observed));
					expect(error.code).toBe("DATABASE_MISMATCH");
					expect(error.message).toContain("did not finish");
				} finally {
					useProofTimeout(undefined);
				}
				expect(dbTransactionEnded).toBe(true);
				expect(await ctx.advisoryLocks()).toBe(0);
				expect(ctx.pool.totalCount - ctx.pool.idleCount).toBe(0);
				expect(ctx.dbPool.totalCount - ctx.dbPool.idleCount).toBe(0);
			});
		},
		TIMEOUT,
	);

	test(
		"a Drizzle connection that never answers the transaction's first statement: the proof still refuses within its deadline and grace periods",
		async () => {
			await withSchema(async (ctx) => {
				const internals = drizzleBindingInternals(ctx.binding());
				if (internals === undefined) throw new Error("unregistered binding");
				let answer!: () => void;
				const unanswered = new Promise<never>((_resolve, reject) => {
					answer = () => reject(new Error("answered late"));
				});
				const silent = {
					...internals,
					probe: {
						...internals.probe,
						transaction: <T>(run: (query: DrizzleProbeQuery) => Promise<T>) =>
							internals.probe.transaction((query) =>
								run((text, values) =>
									text.includes("set_config") ? unanswered : query(text, values),
								),
							),
					},
				};
				useProofTimeout(500);
				const started = Date.now();
				try {
					const error = await refusal(proveSameDatabase(ctx.pool, silent));
					expect(error.code).toBe("DATABASE_MISMATCH");
					expect(error.message).toContain("did not end");
					// The deadline, then at most the rollback grace and the wait grace (2 s each).
					expect(Date.now() - started).toBeLessThan(500 + 4_000 + 1_000);
				} finally {
					useProofTimeout(undefined);
					answer();
				}
				// The pool side is already back; the late Drizzle transaction rolls back once answered.
				expect(ctx.pool.totalCount - ctx.pool.idleCount).toBe(0);
				for (let i = 0; i < 500 && ctx.dbPool.totalCount !== ctx.dbPool.idleCount; i++)
					await Bun.sleep(10);
				expect(ctx.dbPool.totalCount - ctx.dbPool.idleCount).toBe(0);
				expect(await ctx.advisoryLocks()).toBe(0);
			});
		},
		TIMEOUT,
	);

	test(
		"a Drizzle transaction that resolves Better Auth's tables elsewhere than db on its own is IDENTITY_SCHEMA_MISMATCH",
		async () => {
			await withSchema(async (ctx) => {
				const elsewhere = `${ctx.schema}_t`;
				await ctx.admin.query(`CREATE SCHEMA "${elsewhere}"`);
				const elsewherePool = new pg.Pool({
					connectionString: POSTGRES_URL,
					max: 2,
					application_name: ctx.schema,
					options: `-c search_path=${elsewhere}`,
				});
				ctx.onCleanup(async () => {
					await elsewherePool.end();
					await ctx.admin.query(`DROP SCHEMA "${elsewhere}" CASCADE`);
				});
				await migrateBetterAuth(elsewherePool);
				const internals = drizzleBindingInternals(ctx.binding());
				if (internals === undefined) throw new Error("unregistered binding");
				// Autocommit resolves this schema's tables; only inside a transaction does the path move.
				const shifted = {
					...internals,
					probe: {
						...internals.probe,
						transaction: <T>(run: (query: DrizzleProbeQuery) => Promise<T>) =>
							internals.probe.transaction(async (query) => {
								await query(`SELECT set_config('search_path', '"${elsewhere}"', true)`);
								return run(query);
							}),
					},
				};
				const error = await refusal(verifyIdentitySchema(ctx.pool, shifted));
				expect(error.code).toBe("IDENTITY_SCHEMA_MISMATCH");
				expect(error.message).toContain("a Drizzle transaction resolves");
				await verifyIdentitySchema(ctx.pool, internals);
			});
		},
		TIMEOUT,
	);

	test(
		"uuid ids: Better Auth generating uuid ids, Rolebook's checks and fences work over uuid columns",
		async () => {
			await withSchema(
				async (ctx) => {
					const advanced = { database: { generateId: "uuid" } } as const;
					const migrating = betterAuth({
						baseURL: BASE,
						secret: SECRET,
						logger: { disabled: true },
						database: ctx.pool,
						emailAndPassword: { enabled: true },
						telemetry: { enabled: false },
						advanced,
						plugins: [organization()],
					});
					await (await migrating.$context).runMigrations();
					await ctx.pool.query(
						"CREATE TABLE project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))",
					);
					const { rows } = await ctx.pool.query(
						`SELECT c.relname::text AS rel, a.attname::text AS col, format_type(a.atttypid, a.atttypmod) AS type
FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relname IN ('user', 'member') AND a.attname IN ('id', 'userId', 'organizationId') ORDER BY 1, 2`,
						[ctx.schema],
					);
					expect(rows.map((row) => `${row.rel}.${row.col}:${row.type}`)).toEqual([
						"member.id:uuid",
						"member.organizationId:uuid",
						"member.userId:uuid",
						"user.id:uuid",
					]);
					const uuidSchema = {
						...pgSchema,
						user: pgTable("user", {
							id: uuid("id").primaryKey(),
							name: text("name").notNull(),
							email: text("email").notNull().unique(),
							emailVerified: boolean("emailVerified").notNull(),
							image: text("image"),
							createdAt: timestamp("createdAt").notNull(),
							updatedAt: timestamp("updatedAt").notNull(),
						}),
						member: pgTable("member", {
							id: uuid("id").primaryKey(),
							organizationId: uuid("organizationId").notNull(),
							userId: uuid("userId").notNull(),
							role: text("role").notNull(),
							createdAt: timestamp("createdAt").notNull(),
						}),
					};
					const db = drizzleNodePg({ client: ctx.dbPool, ...querySchema(uuidSchema) });
					const binding = createDrizzlePostgresAuthBinding({ db, schema: uuidSchema });
					const kit = await ctx.kit(binding);
					const auth = ctx.auth(kit, binding.database, { advanced });
					const w = await world(ctx, kit, auth);
					expect(w.bobUser.id).toMatch(/^[0-9a-f-]{36}$/);
					expect(
						(
							await w.alice.sharing(
								"sharing.execute",
								grant({ type: "user", id: w.bobUser.id }, "editor", "uuid"),
							)
						).body,
					).toMatchObject({ ok: true });
					expect(await rolebookMembers(ctx, w.bobUser.id)).toBe(1);
				},
				{ migrate: false },
			);
		},
		TIMEOUT,
	);

	test(
		"a failure at the Drizzle transaction's BEGIN is DATABASE_MISMATCH, and the proof's own pool connection is not left checked out",
		async () => {
			await withSchema(async (ctx) => {
				const failing = new pg.Pool({
					connectionString: POSTGRES_URL,
					max: 4,
					application_name: ctx.schema,
					options: `-c search_path=${ctx.schema}`,
				});
				let fail = true;
				const checkedOut = new Set<pg.PoolClient>();
				failing.on("release", (_error, client) => {
					checkedOut.delete(client);
				});
				failing.on("acquire", (client) => {
					checkedOut.add(client);
					const marked = client as pg.PoolClient & { patched?: boolean };
					if (marked.patched) return;
					marked.patched = true;
					const query = client.query.bind(client) as (...args: unknown[]) => unknown;
					(client as unknown as { query: (...args: unknown[]) => unknown }).query = (
						...args: unknown[]
					) => {
						const first = args[0] as string | { readonly text?: string };
						const text = typeof first === "string" ? first : first?.text;
						if (fail && typeof text === "string" && /^\s*begin/i.test(text))
							return Promise.reject(new Error("injected BEGIN failure"));
						return query(...args);
					};
				});
				const binding = createDrizzlePostgresAuthBinding({
					db: drizzleNodePg({ client: failing, ...querySchema(pgSchema) }),
					schema: pgSchema,
				});
				const error = await refusal(ctx.kit(binding));
				expect(error.code).toBe("DATABASE_MISMATCH");
				expect(error.message).toContain("injected BEGIN failure");
				expect(ctx.pool.totalCount - ctx.pool.idleCount).toBe(0);
				expect(await ctx.advisoryLocks()).toBe(0);
				expect(await ctx.rolebookRelations()).toEqual([]);
				fail = false;
				// drizzle-orm 1.0 releases the client itself. 0.45.4's NodePgSession.transaction() checks a client out of the pool and
				// runs BEGIN before the try/finally that releases it, so when BEGIN fails that client
				// stays checked out of the Drizzle pool. This happens to every Drizzle transaction whose
				// BEGIN fails, Better Auth's included. Rolebook never receives that client and cannot
				// release it, so the test destroys it here to let the pool end.
				if (DRIZZLE_1) expect(checkedOut.size).toBe(0);
				for (const client of checkedOut) client.release(true);
				await failing.end();
			});
		},
		TIMEOUT,
	);

	test(
		"a Drizzle transaction handle as db is ADAPTER_UNSUPPORTED",
		async () => {
			await withSchema(async (ctx) => {
				await ctx.db.transaction(async (tx) => {
					const error = await refusal(() =>
						createDrizzlePostgresAuthBinding({ db: tx, schema: pgSchema }),
					);
					expect(error.code).toBe("ADAPTER_UNSUPPORTED");
					expect(error.message).toContain("transaction");
				});
			});
		},
		TIMEOUT,
	);

	test(
		"the same database with another search_path resolves other tables: IDENTITY_SCHEMA_MISMATCH",
		async () => {
			await withSchema(async (ctx) => {
				// A second schema with Better Auth's own tables; Drizzle resolves "user" and "member" there.
				const elsewhere = `${ctx.schema}_b`;
				await ctx.admin.query(`CREATE SCHEMA "${elsewhere}"`);
				const elsewherePool = new pg.Pool({
					connectionString: POSTGRES_URL,
					max: 4,
					application_name: ctx.schema,
					options: `-c search_path=${elsewhere}`,
				});
				ctx.onCleanup(async () => {
					await elsewherePool.end();
					await ctx.admin.query(`DROP SCHEMA "${elsewhere}" CASCADE`);
				});
				await migrateBetterAuth(elsewherePool);
				const binding = createDrizzlePostgresAuthBinding({
					db: drizzleNodePg({ client: elsewherePool, ...querySchema(pgSchema) }),
					schema: pgSchema,
				});
				const error = await refusal(ctx.kit(binding));
				expect(error.code).toBe("IDENTITY_SCHEMA_MISMATCH");
				expect(error.message).toContain("resolves");
				expect(await ctx.rolebookRelations()).toEqual([]);
			});
		},
		TIMEOUT,
	);

	const breakages: readonly (readonly [string, string, string])[] = [
		["a missing column", 'ALTER TABLE "user" DROP COLUMN "name"', 'no column "name"'],
		[
			"a column of the wrong type",
			'ALTER TABLE "member" ALTER COLUMN "role" TYPE integer USING 0',
			"expected one of",
		],
		[
			"emailVerified stored as text",
			'ALTER TABLE "user" ALTER COLUMN "emailVerified" TYPE text',
			'"emailVerified" is text',
		],
		[
			"a role column of an enum type",
			`CREATE TYPE member_role AS ENUM ('owner', 'admin', 'member'); ALTER TABLE "member" ALTER COLUMN "role" TYPE member_role USING "role"::member_role`,
			"an enum type",
		],
		[
			"a member id that is no longer a key",
			'ALTER TABLE "member" DROP CONSTRAINT "member_pkey"',
			"not a primary key",
		],
		[
			"a member id unique only through a partial index",
			`ALTER TABLE "member" DROP CONSTRAINT "member_pkey"; CREATE UNIQUE INDEX member_id_partial ON "member" ("id") WHERE "role" <> 'gone'`,
			"not a primary key",
		],
		["a missing table", 'ALTER TABLE "member" RENAME TO "member_gone"', "does not exist"],
		[
			"a view in place of the member table",
			'ALTER TABLE "member" RENAME TO "member_base"; CREATE VIEW "member" AS SELECT * FROM "member_base"',
			"is not a table",
		],
	];
	for (const [what, statement, message] of breakages)
		test(
			`${what} in the live catalog is IDENTITY_SCHEMA_MISMATCH at construction`,
			async () => {
				await withSchema(async (ctx) => {
					await ctx.pool.query(statement);
					const error = await refusal(ctx.kit(ctx.binding()));
					expect(error.code).toBe("IDENTITY_SCHEMA_MISMATCH");
					expect(error.message).toContain(message);
					expect(await ctx.rolebookRelations()).toEqual([]);
				});
			},
			TIMEOUT,
		);

	test(
		"a role enum declared with pgEnum in the Drizzle schema is refused by the live catalog check",
		async () => {
			await withSchema(async (ctx) => {
				await ctx.pool.query(
					`CREATE TYPE member_role AS ENUM ('owner', 'admin', 'member'); ALTER TABLE "member" ALTER COLUMN "role" TYPE member_role USING "role"::member_role`,
				);
				const memberRole = pgEnum("member_role", ["owner", "admin", "member"]);
				const schema = {
					...pgSchema,
					member: pgTable("member", {
						id: text("id").primaryKey(),
						organizationId: text("organizationId").notNull(),
						userId: text("userId").notNull(),
						role: memberRole("role").notNull(),
						createdAt: timestamp("createdAt").notNull(),
					}),
				};
				const db = drizzleNodePg({ client: ctx.dbPool, ...querySchema(schema) });
				const error = await refusal(ctx.kit(ctx.binding({ db, schema })));
				expect(error.code).toBe("IDENTITY_SCHEMA_MISMATCH");
				expect(error.message).toContain("an enum type");
			});
		},
		TIMEOUT,
	);

	test(
		"a member id unique through a plain unique index (no constraint) is accepted",
		async () => {
			await withSchema(async (ctx) => {
				await ctx.pool.query(
					'ALTER TABLE "member" DROP CONSTRAINT "member_pkey"; CREATE UNIQUE INDEX member_id_unique ON "member" ("id")',
				);
				const kit = await ctx.kit(ctx.binding());
				expect(kit.dialect).toBe("postgres");
			});
		},
		TIMEOUT,
	);

	test.skipIf(!CAPS.citext)(
		"citext email, name and role columns (a Drizzle customType) are accepted, and Sharing works over them",
		async () => {
			await withSchema(async (ctx) => {
				await ctx.admin.query(`CREATE EXTENSION IF NOT EXISTS citext SCHEMA "${ctx.schema}"`);
				await ctx.pool.query(
					'ALTER TABLE "user" ALTER COLUMN "email" TYPE citext, ALTER COLUMN "name" TYPE citext; ALTER TABLE "member" ALTER COLUMN "role" TYPE citext',
				);
				const citext = customType<{ data: string }>({ dataType: () => "citext" });
				const schema = {
					...pgSchema,
					user: pgTable("user", {
						id: text("id").primaryKey(),
						name: citext("name").notNull(),
						email: citext("email").notNull().unique(),
						emailVerified: boolean("emailVerified").notNull(),
						image: text("image"),
						createdAt: timestamp("createdAt").notNull(),
						updatedAt: timestamp("updatedAt").notNull(),
					}),
					member: pgTable("member", {
						id: text("id").primaryKey(),
						organizationId: text("organizationId").notNull(),
						userId: text("userId").notNull(),
						role: citext("role").notNull(),
						createdAt: timestamp("createdAt").notNull(),
					}),
				};
				const db = drizzleNodePg({ client: ctx.dbPool, ...querySchema(schema) });
				const binding = createDrizzlePostgresAuthBinding({ db, schema });
				const kit = await ctx.kit(binding);
				const auth = ctx.auth(kit, binding.database);
				const w = await world(ctx, kit, auth);
				expect(
					(
						await w.alice.sharing(
							"sharing.execute",
							grant({ type: "user", id: w.bobUser.id }, "editor", "citext"),
						)
					).body,
				).toMatchObject({ ok: true });
			});
		},
		TIMEOUT,
	);

	test(
		"with snake_case casing Rolebook checks the column Drizzle sends: an unused camelCase twin cannot satisfy it",
		async () => {
			await withSchema(async (ctx) => {
				// Both spellings exist; Drizzle (snake_case, key-named columns) reads email_verified.
				await ctx.pool.query('ALTER TABLE "user" ADD COLUMN "email_verified" text');
				const { table, config } = cased("snake_case");
				const keyNamed = {
					...pgSchema,
					user: table("user", {
						id: text().primaryKey(),
						name: text().notNull(),
						email: text().notNull(),
						emailVerified: boolean().notNull(),
					}),
				};
				const db = drizzleNodePg({
					client: ctx.dbPool,
					...querySchema(keyNamed),
					...config,
				});
				const binding = createDrizzlePostgresAuthBinding({ db, schema: keyNamed });
				const error = await refusal(ctx.kit(binding));
				expect(error.code).toBe("IDENTITY_SCHEMA_MISMATCH");
				expect(error.message).toContain('"email_verified" is text');
				// Once the column Drizzle uses has the right type, the same binding is accepted.
				await ctx.pool.query(
					'ALTER TABLE "user" ALTER COLUMN "email_verified" TYPE boolean USING false',
				);
				expect((await ctx.kit(binding)).dialect).toBe("postgres");
			});
		},
		TIMEOUT,
	);

	test.skipIf(!CAPS.createrole)(
		"a pool role without the privileges the fences need is IDENTITY_SCHEMA_MISMATCH",
		async () => {
			await withSchema(async (ctx) => {
				// Created by the setup role and granted to the test role (pg-setup.ts).
				const scratch = await createScratchRole(`rbdz_role_${suffix()}`, ctx.schema);
				const role = scratch.name;
				ctx.onCleanup(() => scratch.drop(ctx.admin));
				const limited = ctx.connect(4, `-c role=${role}`);
				const check = async (expected: string | undefined) => {
					const attempt = ctx.kit(ctx.binding(), { pool: limited });
					if (expected === undefined) return attempt;
					const error = await refusal(attempt);
					expect(error.code).toBe("IDENTITY_SCHEMA_MISMATCH");
					expect(error.message).toContain(expected);
					return undefined;
				};
				// No USAGE on the schema: the role cannot even see Better Auth's tables.
				await check("does not exist");
				await ctx.admin.query(`GRANT USAGE ON SCHEMA "${ctx.schema}" TO "${role}"`);
				await ctx.admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${ctx.schema}" TO "${role}"`);
				// SELECT only: no row lock on user or member.
				await check("FOR SHARE");
				await ctx.admin.query(`GRANT UPDATE ("name") ON "${ctx.schema}"."user" TO "${role}"`);
				await ctx.admin.query(`GRANT UPDATE ("role") ON "${ctx.schema}"."member" TO "${role}"`);
				// Column UPDATE allows FOR SHARE but not member removal's SHARE table lock.
				await check("SHARE lock");
				await ctx.admin.query(`GRANT DELETE ON "${ctx.schema}"."member" TO "${role}"`);
				await ctx.admin.query(`REVOKE SELECT ON "${ctx.schema}"."user" FROM "${role}"`);
				await ctx.admin.query(
					`GRANT SELECT ("id", "email", "emailVerified") ON "${ctx.schema}"."user" TO "${role}"`,
				);
				// A column Rolebook reads is not readable.
				await check('cannot SELECT "user"."name"');
				await ctx.admin.query(`GRANT SELECT ("name") ON "${ctx.schema}"."user" TO "${role}"`);
				// Now the role holds exactly what Rolebook needs.
				expect(await check(undefined)).toBeDefined();
				expect(await ctx.rolebookRelations()).toEqual([]);
			});
		},
		TIMEOUT,
	);

	test(
		"storage.pool is read once: the pool proven at construction is the pool the DDL runs on",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				let reads = 0;
				const storage = {
					get pool() {
						reads += 1;
						// Any later read would get a pool that is not even connected.
						return reads === 1 ? ctx.pool : offlinePool;
					},
					authBinding: binding,
				};
				const kit = await createDrizzleBetterAuthSharing(
					kitOptions(storage, ctx.prefix, ctx.schema),
				);
				ctx.onCleanup(() => kit.close());
				await kit.migrations.apply();
				expect(reads).toBe(1);
				expect(await ctx.rolebookRelations()).toContain(`${ctx.prefix}_rolebook_member`);
			});
		},
		TIMEOUT,
	);

	test.skipIf(!CAPS.createdb)(
		"the proofs run again before migration DDL: a pool that now reaches another database, or a broken catalog, applies nothing",
		async () => {
			await withSchema(async (ctx) => {
				const other = await otherDatabase(ctx);
				try {
					// The kit's pool is a switch: the proven pool at construction, then another.
					let current: { connect(): Promise<unknown> } = ctx.pool;
					const switching = { connect: () => current.connect() };
					const binding = ctx.binding();
					const kit = await ctx.kit(binding, { pool: switching });
					const auth = ctx.auth(kit, binding.database);
					await migrateBetterAuth(other.pool);
					await other.pool.query(`CREATE SCHEMA "${ctx.schema}"`);
					current = other.pool;
					const error = await refusal(getRolebookMigrations(auth as never).apply());
					expect(error.code).toBe("DATABASE_MISMATCH");
					const { rows } = await other.pool.query(
						"SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE '%rolebook%'",
					);
					expect(rows[0].n).toBe(0);
					current = ctx.pool;
					expect(await ctx.rolebookRelations()).toEqual([]);
					await ctx.pool.query('ALTER TABLE "member" DROP COLUMN "role"');
					const broken = await refusal(getRolebookMigrations(auth as never).apply());
					expect(broken.code).toBe("IDENTITY_SCHEMA_MISMATCH");
					expect(await ctx.rolebookRelations()).toEqual([]);
				} finally {
					await other.drop();
				}
			});
		},
		TIMEOUT,
	);

	test(
		"row-level security on Better Auth's user or member table is IDENTITY_SCHEMA_MISMATCH at construction and before any DDL, whichever role would bypass it",
		async () => {
			await withSchema(async (ctx) => {
				// The test role owns the table (and so bypasses plain RLS): refused all the same.
				await ctx.pool.query('ALTER TABLE "member" ENABLE ROW LEVEL SECURITY');
				const enabled = await refusal(ctx.kit(ctx.binding()));
				expect(enabled.code).toBe("IDENTITY_SCHEMA_MISMATCH");
				expect(enabled.message).toContain("row-level security");
				await ctx.pool.query('ALTER TABLE "member" DISABLE ROW LEVEL SECURITY');
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				const auth = ctx.auth(kit, binding.database);
				await ctx.pool.query('ALTER TABLE "user" FORCE ROW LEVEL SECURITY');
				const forced = await refusal(getRolebookMigrations(auth as never).apply());
				expect(forced.code).toBe("IDENTITY_SCHEMA_MISMATCH");
				expect(forced.message).toContain("row-level security");
				expect(await ctx.rolebookRelations()).toEqual([]);
			});
		},
		TIMEOUT,
	);

	test(
		"a Drizzle kit's migration plan needs Better Auth's initialization: without auth.$context apply() is a TypeError and creates nothing",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				const auth = ctx.auth(kit, binding.database);
				const structural = { options: auth.options, api: auth.api };
				let error: unknown;
				try {
					await getRolebookMigrations(structural as never).apply();
				} catch (caught) {
					error = caught;
				}
				expect(error).toBeInstanceOf(TypeError);
				expect((error as Error).message).toContain("auth.$context");
				expect(await ctx.rolebookRelations()).toEqual([]);
			});
		},
		TIMEOUT,
	);

	test(
		"the collision inventory covers every relation the migrations create by name, governance's and delegation's (created in code) included",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await createDrizzleBetterAuthSharing({
					...kitOptions(
						{
							pool: ctx.pool,
							authBinding: binding,
							policyStore: { tablePrefix: `${ctx.prefix}_pol` },
						},
						ctx.prefix,
						ctx.schema,
					),
					descriptors: {
						project: {
							...postgresDescriptor(ctx.schema, ctx.prefix),
							governance: { tablePrefix: `${ctx.prefix}_gov` },
							delegation: { tablePrefix: `${ctx.prefix}_dlg` },
						},
					},
				});
				ctx.onCleanup(() => kit.close());
				const relations = `SELECT c.relname::text AS name, EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = c.oid) AS backs_constraint
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'i', 'I', 'S', 'v', 'm')`;
				const before = new Set(
					(await ctx.admin.query(relations, [ctx.schema])).rows.map((row) => row.name as string),
				);
				await kit.migrations.apply();
				const inventory = new Set(migrationRelations(kit.migrations.steps).map((r) => r.name));
				const sql = kit.migrations.compile();
				const created = (await ctx.admin.query(relations, [ctx.schema])).rows.filter(
					(row) => !before.has(row.name as string),
				);
				expect(created.length).toBeGreaterThan(0);
				for (const row of created) {
					const name = row.name as string;
					// Either named by the migrations (and inventoried), or chosen by PostgreSQL (below).
					if (inventory.has(name)) continue;
					// A name PostgreSQL chose: a constraint's index, named <table>_..._pkey/_key/_excl
					// after a table the migrations create (PostgreSQL shortens both parts to fit 63
					// bytes), and spelled nowhere in their SQL.
					const implicit =
						row.backs_constraint === true &&
						!sql.includes(name) &&
						/_(pkey|key|excl)$/.test(name) &&
						([...inventory].some((table) => name.startsWith(`${table}_`)) ||
							(name.length === 63 && name.startsWith(`${ctx.prefix}_`)));
					expect({ name, implicit }).toEqual({ name, implicit: true });
				}
				// Governance's tables are created in code (no SQL names them) and still inventoried.
				expect(inventory.has(`${ctx.prefix}_gov_governance_request`)).toBe(true);
				// The origin table is shared by every sharing kit and inventoried though no model names it.
				expect(inventory.has("rolebook_access_delivery_origin")).toBe(true);
			});
		},
		TIMEOUT,
	);
});

describe.skipIf(!WITH_PG)("Drizzle on PostgreSQL: Better Auth init", () => {
	test(
		"init accepts only the binding's own adapter: an app-built Drizzle adapter, a wrapper, Prisma, a raw pool or Kysely is refused",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				const code = async (database: unknown) =>
					(await refusal(ctx.auth(kit, database).$context)).code;
				const appBuilt = drizzleAdapter(ctx.db, {
					provider: "pg",
					schema: pgSchema,
					transaction: true,
				});
				expect(await code(appBuilt)).toBe("ADAPTER_UNSUPPORTED");
				const wrapped = (options: never) => binding.database(options);
				expect(await code(wrapped)).toBe("ADAPTER_UNSUPPORTED");
				expect(await code(prismaAdapter({} as never, { provider: "postgresql" }))).toBe(
					"ADAPTER_UNSUPPORTED",
				);
				// The pool itself: Better Auth would run on Kysely, not on the binding.
				expect(await code(ctx.pool)).toBe("DATABASE_MISMATCH");
				// The binding's adapter given to a Better Auth whose kit is a Kysely kit.
				const kyselyKit = await createBetterAuthSharing({
					...kitOptions({ pool: ctx.pool, authBinding: binding }, `${ctx.prefix}k`, ctx.schema),
					storage: { dialect: "postgres", pool: ctx.pool, executor: createPgExecutor(ctx.pool) },
				} as never);
				const kyselyAuth = betterAuth({
					baseURL: BASE,
					secret: SECRET,
					logger: { disabled: true },
					database: binding.database,
					plugins: [organization(), rolebook(kyselyKit)],
				});
				const kysely = await refusal(kyselyAuth.$context);
				expect(kysely.code).toBe("ADAPTER_UNSUPPORTED");
				expect(kysely.message).toContain("createDrizzleBetterAuthSharing");
				// The binding's own adapter is accepted.
				await ctx.auth(kit, binding.database).$context;
			});
		},
		TIMEOUT,
	);

	test(
		"Better Auth renames that the binding was not given are IDENTITY_SCHEMA_MISMATCH at init",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				const renamedRole = ctx.auth(kit, binding.database, {
					plugins: [
						organization({ schema: { member: { fields: { role: "memberRole" } } } }),
						rolebook(kit),
					],
				});
				expect((await refusal(renamedRole.$context)).code).toBe("IDENTITY_SCHEMA_MISMATCH");
				const renamedUser = ctx.auth(kit, binding.database, {
					user: { modelName: "account_holder" },
				});
				expect((await refusal(renamedUser.$context)).code).toBe("IDENTITY_SCHEMA_MISMATCH");
			});
		},
		TIMEOUT,
	);

	test(
		"every Better Auth model the binding's schema holds must be a base pgTable(): an aliased, viewed or subqueried session is IDENTITY_SCHEMA_MISMATCH at init",
		async () => {
			await withSchema(async (ctx) => {
				const viewed = pgView("session_view").as((qb) => qb.select().from(pgSchema.session));
				const subquery = ctx.db.select().from(pgSchema.session).as("session");
				const cases: readonly [string, Record<string, unknown>][] = [
					// Better Auth's session SELECT would reach "session" while its DELETE targets the alias.
					["session", { session: alias(pgSchema.session, "session_shadow") }],
					// An alias under its own table's name is still a Proxy.
					["session", { session: alias(pgSchema.session, "session") }],
					["session", { session: viewed }],
					["session", { session: subquery }],
					["session", { session: new Proxy(pgSchema.session, {}) }],
					// The same rule for every other model Better Auth addresses through the binding.
					["account", { account: alias(pgSchema.account, "account") }],
					["organization", { organization: alias(pgSchema.organization, "organization") }],
					["invitation", { invitation: alias(pgSchema.invitation, "invitation_shadow") }],
					["verification", { verification: alias(pgSchema.verification, "verification") }],
				];
				for (const [model, extra] of cases) {
					const binding = ctx.binding({ schema: { ...pgSchema, ...extra } });
					const kit = await ctx.kit(binding);
					const error = await refusal(ctx.auth(kit, binding.database).$context);
					expect({ model, code: error.code }).toEqual({ model, code: "IDENTITY_SCHEMA_MISMATCH" });
					expect(error.message).toContain(`its ${model} model as schema.${model}`);
				}
				// An alias under a key Better Auth never addresses is not its concern.
				const unused = ctx.binding({
					schema: { ...pgSchema, sessionShadow: alias(pgSchema.session, "session_shadow") },
				});
				await ctx.auth(await ctx.kit(unused), unused.database).$context;
				// A renamed session model is checked under Better Auth's resolved name.
				const renamed = ctx.binding({
					schema: { ...pgSchema, login_session: alias(pgSchema.session, "login_session") },
				});
				const renamedKit = await ctx.kit(renamed);
				const error = await refusal(
					ctx.auth(renamedKit, renamed.database, { session: { modelName: "login_session" } })
						.$context,
				);
				expect(error.code).toBe("IDENTITY_SCHEMA_MISMATCH");
				expect(error.message).toContain("schema.login_session");
				const based = ctx.binding({ schema: { ...pgSchema, login_session: pgSchema.session } });
				await ctx.auth(await ctx.kit(based), based.database, {
					session: { modelName: "login_session" },
				}).$context;
			});
		},
		TIMEOUT,
	);

	test(
		"with usePlural the base-table rule applies to Better Auth's plural keys",
		async () => {
			await withSchema(
				async (ctx) => {
					const binding = ctx.binding({
						schema: { ...renamedPgSchema, sessions: alias(pgSchema.session, "session") },
					});
					const kit = await ctx.kit(binding);
					const error = await refusal(ctx.auth(kit, binding.database).$context);
					expect(error.code).toBe("IDENTITY_SCHEMA_MISMATCH");
					expect(error.message).toContain("its session model as schema.sessions");
					// The singular key is not what Better Auth addresses with usePlural.
					const singular = ctx.binding({
						schema: { ...renamedPgSchema, session: alias(pgSchema.session, "session") },
					});
					await ctx.auth(await ctx.kit(singular), singular.database).$context;
				},
				{ renamed: true },
			);
		},
		TIMEOUT,
	);

	test(
		"Better Auth's native joins (advanced.database.joins) are ADAPTER_UNSUPPORTED at init",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				for (const joins of [true, "false", 1, {}]) {
					const joined = ctx.auth(kit, binding.database, {
						advanced: { database: { joins } },
					});
					const error = await refusal(joined.$context);
					expect(error.code).toBe("ADAPTER_UNSUPPORTED");
					expect(error.message).toContain("advanced.database.joins");
				}
				await ctx.auth(kit, binding.database, { advanced: { database: { joins: false } } })
					.$context;
			});
		},
		TIMEOUT,
	);

	test(
		"a drizzle() schema that maps session to another table than the binding's is refused when joins are on",
		async () => {
			await withSchema(async (ctx) => {
				// The binding and the schema given to drizzle() agree on user and member but not on
				// session: with native joins Better Auth would read sessions from session_shadow and
				// revoke them in session.
				const sessionShadow = pgTable("session_shadow", {
					id: text("id").primaryKey(),
					expiresAt: timestamp("expiresAt").notNull(),
					token: text("token").notNull().unique(),
					createdAt: timestamp("createdAt").notNull(),
					updatedAt: timestamp("updatedAt").notNull(),
					ipAddress: text("ipAddress"),
					userAgent: text("userAgent"),
					userId: text("userId").notNull(),
					activeOrganizationId: text("activeOrganizationId"),
				});
				const binding = createDrizzlePostgresAuthBinding({
					db: drizzleNodePg({
						client: ctx.dbPool,
						...querySchema({ ...pgSchema, session: sessionShadow }),
					}),
					schema: pgSchema,
				});
				const kit = await ctx.kit(binding);
				const joined = ctx.auth(kit, binding.database, {
					advanced: { database: { joins: true } },
				});
				expect((await refusal(joined.$context)).code).toBe("ADAPTER_UNSUPPORTED");
			});
		},
		TIMEOUT,
	);

	test(
		"a second Better Auth on the same binding with another member model cannot redirect the first's transactions",
		async () => {
			await withSchema(async (ctx) => {
				// The alternate member table exists and holds a copy of every membership.
				const memberAlt = pgTable("member_alt", {
					id: text("id").primaryKey(),
					organizationId: text("organizationId").notNull(),
					userId: text("userId").notNull(),
					role: text("role").notNull(),
					createdAt: timestamp("createdAt").notNull(),
				});
				const schema = { ...pgSchema, member_alt: memberAlt };
				const binding = createDrizzlePostgresAuthBinding({
					db: drizzleNodePg({ client: ctx.dbPool, ...querySchema(schema) }),
					schema,
				});
				const kit = await ctx.kit(binding);
				const auth = ctx.auth(kit, binding.database);
				const w = await world(ctx, kit, auth);
				await ctx.pool.query(
					'CREATE TABLE "member_alt" (LIKE "member" INCLUDING ALL); INSERT INTO "member_alt" SELECT * FROM "member"',
				);
				// A second instance (without Rolebook, so init does not refuse it) builds its adapter
				// from the same binding with another member model.
				const second = betterAuth({
					baseURL: BASE,
					secret: SECRET,
					logger: { disabled: true },
					database: binding.database,
					emailAndPassword: { enabled: true },
					telemetry: { enabled: false },
					plugins: [organization({ schema: { member: { modelName: "member_alt" } } })],
				});
				await second.$context;
				// The first instance's transaction still deletes from its own member table.
				const adapter = (await auth.$context).adapter;
				await adapter.transaction(async (trx) => {
					await trx.delete({
						model: "member",
						where: [
							{ field: "organizationId", value: w.acme.id },
							{ field: "userId", value: w.bobUser.id },
						],
					});
				});
				const count = async (table: string) =>
					(
						await ctx.pool.query(
							`SELECT count(*)::int AS n FROM "${table}" WHERE "userId" = $1 AND "organizationId" = $2`,
							[w.bobUser.id, w.acme.id],
						)
					).rows[0].n as number;
				expect(await count("member")).toBe(0);
				expect(await count("member_alt")).toBe(1);
			});
		},
		TIMEOUT,
	);

	test(
		"Better Auth's schema generator plans no Rolebook table on the Drizzle arm",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				const auth = ctx.auth(kit, binding.database);
				// The tables Better Auth's CLI generator (`auth generate`) reads: every Rolebook table is
				// registered with migrations disabled, which the generator skips.
				const tables = getAuthTables((await auth.$context).options) as Record<
					string,
					{ readonly modelName?: string; readonly disableMigrations?: boolean }
				>;
				const rolebookTables = Object.entries(tables).filter(([key]) => key in kit.schema);
				expect(rolebookTables.length).toBe(Object.keys(kit.schema).length);
				for (const [, table] of rolebookTables) expect(table.disableMigrations).toBe(true);
				const planned = Object.entries(tables)
					.filter(([, table]) => table.disableMigrations !== true)
					.map(([, table]) => table.modelName ?? "");
				expect(planned.filter((name) => name.includes("rolebook"))).toEqual([]);
			});
		},
		TIMEOUT,
	);
});

describe.skipIf(!WITH_PG)("Drizzle on PostgreSQL: Sharing", () => {
	test(
		"renamed models and fields with usePlural: Rolebook reads the physical tables and columns",
		async () => {
			await withSchema(
				async (ctx) => {
					const binding = ctx.binding();
					const kit = await ctx.kit(binding);
					const auth = ctx.auth(kit, binding.database);
					const w = await world(ctx, kit, auth);
					// Better Auth wrote through Drizzle into the renamed physical tables.
					const { rows } = await ctx.pool.query(
						'SELECT count(*)::int AS n FROM "app_memberships" WHERE "org_id" = $1',
						[w.acme.id],
					);
					expect(rows[0].n).toBe(3);
					expect(
						(
							await w.alice.sharing(
								"sharing.execute",
								grant({ type: "user", id: w.bobUser.id }, "editor", "g1"),
							)
						).body,
					).toMatchObject({ ok: true });
					expect(
						(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" }))
							.body,
					).toMatchObject({ allowed: true });
					// A member removed through Better Auth (a Drizzle write) loses access at once, and the
					// plugin's removal hook revokes the resource membership.
					const removed = await w.alice.json("/organization/remove-member", {
						body: { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id },
					});
					expect(removed.status).toBe(200);
					expect(await rolebookMembers(ctx, w.bobUser.id)).toBe(0);
					expect(
						(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
					).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
				},
				{ renamed: true },
			);
		},
		TIMEOUT,
	);

	test(
		"the binding's adapter runs Better Auth's multi-write operations in one transaction",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				const auth = ctx.auth(kit, binding.database);
				const w = await world(ctx, kit, auth);
				const adapter = (await auth.$context).adapter;
				let failure: unknown;
				try {
					await adapter.transaction(async (trx) => {
						await trx.delete({
							model: "member",
							where: [
								{ field: "organizationId", value: w.acme.id },
								{ field: "userId", value: w.bobUser.id },
							],
						});
						throw new Error("forced failure after the Better Auth write");
					});
				} catch (error) {
					failure = error;
				}
				expect((failure as Error).message).toBe("forced failure after the Better Auth write");
				const { rows } = await ctx.pool.query(
					'SELECT count(*)::int AS n FROM "member" WHERE "userId" = $1',
					[w.bobUser.id],
				);
				expect(rows[0].n).toBe(1);
			});
		},
		TIMEOUT,
	);

	test(
		"a member removal held open in Better Auth's Drizzle transaction fences a grant: rolled back, the grant commits; committed, it does not",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				const auth = ctx.auth(kit, binding.database);
				const w = await world(ctx, kit, auth);
				const adapter = (await auth.$context).adapter;
				for (const outcome of ["rollback", "commit"] as const) {
					const removed = gate();
					const release = gate();
					try {
						const removal = adapter
							.transaction(async (trx) => {
								await trx.delete({
									model: "member",
									where: [
										{ field: "organizationId", value: w.acme.id },
										{ field: "userId", value: w.bobUser.id },
									],
								});
								removed.open();
								await release.opened;
								if (outcome === "rollback") throw new Error("forced rollback");
							})
							.catch((error: Error) => error.message);
						await removed.opened;
						let settled = false;
						const pending = w.alice
							.sharing(
								"sharing.execute",
								grant({ type: "user", id: w.bobUser.id }, "viewer", `held-${outcome}`),
							)
							.then((result) => {
								settled = true;
								return result;
							});
						// The grant's fence is blocked on the row Better Auth's open transaction deleted.
						await blocked(ctx, { like: "%FOR SHARE%" });
						expect(settled).toBe(false);
						release.open();
						await removal;
						const result = await pending;
						expect(result.status).toBe(200);
						if (outcome === "rollback") {
							expect(result.body).toMatchObject({ ok: true });
							expect(await rolebookMembers(ctx, w.bobUser.id)).toBe(1);
							// Clear the grant for the next round.
							expect(
								(
									await w.alice.sharing("sharing.execute", {
										command: {
											kind: "revokeMember",
											resource: PROJECT,
											subject: { type: "user", id: w.bobUser.id },
											idempotencyKey: "held-reset",
										},
									})
								).body,
							).toMatchObject({ ok: true });
						} else {
							expect(result.body.ok).toBe(false);
							expect(await rolebookMembers(ctx, w.bobUser.id)).toBe(0);
						}
					} finally {
						removed.open();
						release.open();
					}
				}
			});
		},
		TIMEOUT,
	);

	test(
		"Better Auth's /organization/remove-member waits on a grant's FOR SHARE fence, then removes the member and the grant",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				const auth = ctx.auth(kit, binding.database);
				const w = await world(ctx, kit, auth);
				const held = await lockGate(ctx);
				try {
					// Rolebook's grant transaction, after its fences, waits on the gate before committing.
					await ctx.pool.query(`CREATE FUNCTION hold_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(${held.key});
  RETURN NEW;
END $$`);
					await ctx.pool.query(
						`CREATE TRIGGER hold_grant AFTER INSERT ON "${ctx.prefix}_rolebook_member" FOR EACH ROW EXECUTE FUNCTION hold_grant()`,
					);
					const pending = w.alice.sharing(
						"sharing.execute",
						grant({ type: "user", id: w.bobUser.id }, "viewer", "held-by-gate"),
					);
					const grantPid = await blocked(ctx, { blocker: held.pid });
					let removedSettled = false;
					const removal = w.alice
						.json("/organization/remove-member", {
							body: { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id },
						})
						.then((result) => {
							removedSettled = true;
							return result;
						});
					// Better Auth's delete of Bob's member row is blocked by the grant's FOR SHARE lock.
					await blocked(ctx, { blocker: grantPid });
					expect(removedSettled).toBe(false);
					await held.release();
					expect((await pending).body).toMatchObject({ ok: true });
					expect((await removal).status).toBe(200);
					// The removal committed after the grant, and its hook revoked the new membership.
					expect(await rolebookMembers(ctx, w.bobUser.id)).toBe(0);
				} finally {
					await held.release();
				}
			});
		},
		TIMEOUT,
	);

	test(
		"a Rolebook write that fails after writing rolls back whole, and a Better Auth removal waiting on its fence then commits",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				// The forced failure is an internal error by design: not reported to the console.
				const kit = await ctx.kit(binding, { onInternalError: () => {} });
				const auth = ctx.auth(kit, binding.database);
				const w = await world(ctx, kit, auth);
				const adapter = (await auth.$context).adapter;
				const held = await lockGate(ctx);
				try {
					// Rolebook's transaction fails after its membership row is written, once the gate opens.
					await ctx.pool
						.query(`CREATE FUNCTION fail_after_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(${held.key});
  RAISE EXCEPTION 'forced failure after the Rolebook write';
END $$`);
					await ctx.pool.query(
						`CREATE TRIGGER fail_after_write AFTER INSERT ON "${ctx.prefix}_rolebook_member" FOR EACH ROW EXECUTE FUNCTION fail_after_write()`,
					);
					const order: string[] = [];
					const pending = w.alice
						.sharing(
							"sharing.execute",
							grant({ type: "user", id: w.bobUser.id }, "viewer", "fails-after-write"),
						)
						.then((result) => {
							order.push("grant");
							return result;
						});
					// Rolebook's transaction holds Bob's member row FOR SHARE and waits on the gate.
					const grantPid = await blocked(ctx, { blocker: held.pid });
					const removal = adapter
						.deleteMany({
							model: "member",
							where: [
								{ field: "organizationId", value: w.acme.id },
								{ field: "userId", value: w.bobUser.id },
							],
						})
						.then((count) => {
							order.push("removal");
							return count;
						});
					// Better Auth's Drizzle delete is blocked by Rolebook's fence.
					await blocked(ctx, { blocker: grantPid });
					expect(order).toEqual([]);
					await held.release();
					const result = await pending;
					expect(result.body.ok === true).toBe(false);
					// The removal was blocked by the grant's backend until that transaction rolled back.
					expect(await removal).toBe(1);
					expect(await rolebookMembers(ctx, w.bobUser.id)).toBe(0);
					const { rows } = await ctx.pool.query(
						`SELECT count(*)::int AS n FROM "${ctx.prefix}_rolebook_idempotency" WHERE idempotency_key = 'fails-after-write'`,
					);
					expect(rows[0].n).toBe(0);
				} finally {
					await held.release();
				}
			});
		},
		TIMEOUT,
	);

	test(
		"removeMemberAccess after a Better Auth removal holds the fence against a rejoin through Drizzle",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				const auth = ctx.auth(kit, binding.database);
				const w = await world(ctx, kit, auth);
				const adapter = (await auth.$context).adapter;
				expect(
					(
						await w.alice.sharing(
							"sharing.execute",
							grant({ type: "user", id: w.bobUser.id }, "viewer", "rejoin-grant"),
						)
					).body,
				).toMatchObject({ ok: true });
				await adapter.deleteMany({
					model: "member",
					where: [
						{ field: "organizationId", value: w.acme.id },
						{ field: "userId", value: w.bobUser.id },
					],
				});
				// A rejoin in flight in Better Auth's Drizzle transaction: cleanup's SHARE lock waits for
				// it, then sees the member and keeps the grant.
				const inserted = gate();
				const release = gate();
				try {
					const rejoin = adapter.transaction(async (trx) => {
						await trx.create({
							model: "member",
							data: {
								organizationId: w.acme.id,
								userId: w.bobUser.id,
								role: "member",
								createdAt: new Date(),
							},
						});
						inserted.open();
						await release.opened;
					});
					await inserted.opened;
					let settled = false;
					const cleanup = removeMemberAccess(kit, {
						organizationId: w.acme.id,
						userId: w.bobUser.id,
					}).then((summary) => {
						settled = true;
						return summary;
					});
					await blocked(ctx, { like: "%LOCK TABLE%" });
					expect(settled).toBe(false);
					release.open();
					await rejoin;
					expect(await cleanup).toEqual({ revoked: 0, owned: 0, refused: { MEMBER_ACTIVE: 1 } });
					expect(await rolebookMembers(ctx, w.bobUser.id)).toBe(1);
				} finally {
					inserted.open();
					release.open();
				}
			});
		},
		TIMEOUT,
	);

	test(
		"tenant isolation: the same resource ID in two organizations stays separate",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const kit = await ctx.kit(binding);
				const auth = ctx.auth(kit, binding.database);
				const w = await world(ctx, kit, auth);
				// Dave runs Globex, with a project of the same ID p1; Carol is a member of both.
				const dave = new Agent(auth.handler);
				const daveUser = await signUp(dave, "Dave", "dave@example.test");
				const globex = await createOrganization(dave, "Globex", `globex-${ctx.prefix}`);
				await inviteAndAccept(dave, w.carol, globex.id, "carol@example.test");
				await seedProject(ctx, kit, globex.id, PROJECT.id, daveUser.id);
				// Accepting made Globex Carol's active organization; back to Acme.
				await setActive(w.carol, w.acme.id);
				// Alice gives Carol editor on Acme's p1.
				expect(
					(
						await w.alice.sharing(
							"sharing.execute",
							grant({ type: "user", id: w.carolUser.id }, "editor", "acme-carol"),
						)
					).body,
				).toMatchObject({ ok: true });
				expect(
					(await w.carol.sharing("sharing.authorize", { resource: PROJECT, action: "update" }))
						.body,
				).toMatchObject({ allowed: true });
				// In Globex the same ID is another resource: Carol has nothing there.
				await setActive(w.carol, globex.id);
				expect(
					(await w.carol.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
				).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
				const listed = await w.carol.sharing("sharing.listAccessible", {
					type: "project",
					action: "read",
					limit: 10,
				});
				expect(listed.status).toBe(200);
				expect(listed.body.resources).toEqual([]);
				// Dave cannot share Globex's p1 with Bob, who is not a Globex member.
				const refused = await dave.sharing(
					"sharing.execute",
					grant({ type: "user", id: w.bobUser.id }, "viewer", "globex-bob"),
				);
				expect(refused.body.ok).toBe(false);
				// A body naming Acme does not move Dave into it: the answer is about Globex's p1, Dave's own.
				expect(
					(
						await dave.sharing("sharing.authorize", {
							resource: PROJECT,
							action: "update",
							tenantId: w.acme.id,
						})
					).body,
				).toMatchObject({ allowed: true });
				const { rows } = await ctx.pool.query(
					`SELECT tenant_id, subject_id FROM "${ctx.prefix}_rolebook_member" ORDER BY tenant_id`,
				);
				expect(rows).toEqual([{ tenant_id: w.acme.id, subject_id: w.carolUser.id }]);
			});
		},
		TIMEOUT,
	);

	test(
		"a versioned kit (policy store) on Drizzle initializes through apply() and serves operations",
		async () => {
			await withSchema(async (ctx) => {
				const binding = ctx.binding();
				const versioned = await createDrizzleBetterAuthSharing(
					kitOptions(
						{
							pool: ctx.pool,
							authBinding: binding,
							policyStore: { tablePrefix: `${ctx.prefix}_pol` },
						},
						ctx.prefix,
						ctx.schema,
					),
				);
				ctx.onCleanup(() => versioned.close());
				const auth = ctx.auth(versioned, binding.database);
				expect((await refusal(async () => versioned.sharing)).code).toBe("MIGRATIONS_PENDING");
				const w = await world(ctx, versioned, auth);
				expect(versioned.policyLabel()).toMatch(/^1:/);
				expect(
					(await w.alice.sharing("sharing.authorize", { resource: PROJECT, action: "update" }))
						.body,
				).toMatchObject({ allowed: true });
			});
		},
		TIMEOUT,
	);
});
