/**
 * The Drizzle PostgreSQL storage arm: `createDrizzlePostgresAuthBinding()` from
 * `@rolebook/better-auth/drizzle` and the kit on `{ dialect: "postgres", pool, authBinding }`.
 * The shared Sharing behaviour runs on this arm in `server-postgres.test.ts` and
 * `listing-postgres.test.ts`; this file covers what is specific to it: what the binding and the kit
 * refuse before any I/O, the same-database proof, the identity-schema checks against the live
 * catalog, Better Auth renames and `usePlural`, init checks, transaction boundaries between Better
 * Auth's Drizzle writes and Rolebook's fences, member removal and tenant isolation.
 *
 * Every PostgreSQL test owns one fresh schema `rbdz_<random>` (and, where it needs one, a second
 * database or role), all removed at the end. Runs only with `ROLEBOOK_POSTGRES_TEST_URL`; the
 * refusals before I/O run without it.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHmacInvitationTokens } from "@rolebook/sharing";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { organization } from "better-auth/plugins";
import { drizzle as drizzleSqlite } from "drizzle-orm/bun-sqlite";
import { drizzle as drizzleMysqlProxy } from "drizzle-orm/mysql-proxy";
import { drizzle as drizzleNodePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { boolean, pgTable, text, withReplicas } from "drizzle-orm/pg-core";
import { drizzle as drizzlePgProxy } from "drizzle-orm/pg-proxy";
import pg from "pg";
import { drizzleBindingInternals, type DrizzleProbeQuery } from "../src/drizzle-binding.js";
import { proveSameDatabase, useDrizzleProofTimeout } from "../src/drizzle-proof.js";
import {
	type CreateDrizzlePostgresAuthBindingOptions,
	createDrizzlePostgresAuthBinding,
	type DrizzlePostgresAuthBinding,
} from "../src/drizzle.js";
import {
	type BetterAuthSharingKit,
	type CreateBetterAuthSharingOptions,
	createBetterAuthSharing,
	getRolebookMigrations,
	RolebookConfigurationError,
	removeMemberAccess,
	rolebook,
} from "../src/index.js";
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
import {
	pgSchema,
	RENAMED_MODELS,
	RENAMED_PHYSICAL,
	renamedPgSchema,
	sqliteSchema,
} from "./orm/drizzle-schema.js";
import { migrateBetterAuth, POSTGRES_URL } from "./pg.js";

const TIMEOUT = 60_000;
const PROJECT = { type: "project", id: "p1" } as const;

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

type KitOptions = CreateBetterAuthSharingOptions<typeof resources>;
type Kit = BetterAuthSharingKit<typeof resources>;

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

/** A Drizzle PostgreSQL database that never reaches a server: construction refusals only. */
function offlineDb() {
	return drizzlePgProxy(async () => {
		throw new Error("no database in this test");
	});
}

const offlinePool = {
	connect: async () => {
		throw new Error("no database in this test");
	},
};

function grant(subject: { type: string; id: string }, role: string, idempotencyKey: string) {
	return { command: { kind: "grantRole", resource: PROJECT, subject, role, idempotencyKey } };
}

describe("Drizzle binding and kit: refusals before any I/O", () => {
	test("a SQLite or MySQL Drizzle database, or SQLite tables, is ADAPTER_UNSUPPORTED", async () => {
		const sqlite = drizzleSqlite({ client: new Database(":memory:"), schema: sqliteSchema });
		expect(
			(await refusal(() => createDrizzlePostgresAuthBinding({ db: sqlite, schema: sqliteSchema })))
				.code,
		).toBe("ADAPTER_UNSUPPORTED");
		const mysql = drizzleMysqlProxy(async () => ({ rows: [] }));
		expect(
			(await refusal(() => createDrizzlePostgresAuthBinding({ db: mysql, schema: pgSchema }))).code,
		).toBe("ADAPTER_UNSUPPORTED");
		// A PostgreSQL database with a SQLite schema.
		expect(
			(
				await refusal(() =>
					createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: sqliteSchema }),
				)
			).code,
		).toBe("ADAPTER_UNSUPPORTED");
		// A replica-routing handle would let Better Auth read sessions from a replica.
		const routed = withReplicas(offlineDb(), [offlineDb()]);
		expect(
			(await refusal(() => createDrizzlePostgresAuthBinding({ db: routed, schema: pgSchema })))
				.code,
		).toBe("ADAPTER_UNSUPPORTED");
		// Not a Drizzle database at all.
		expect(
			(await refusal(() => createDrizzlePostgresAuthBinding({ db: {}, schema: pgSchema }))).code,
		).toBe("ADAPTER_UNSUPPORTED");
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
		// emailVerified declared as text.
		const wrongType = {
			...pgSchema,
			user: pgTable("user", {
				id: text("id").primaryKey(),
				name: text("name").notNull(),
				email: text("email").notNull(),
				emailVerified: text("emailVerified").notNull(),
			}),
		};
		expect((await invalid({ db, schema: wrongType })).code).toBe("IDENTITY_SCHEMA_MISMATCH");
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

	test("the binding is frozen and its brand cannot be forged: a plain object, a copy or an app-built adapter is refused", async () => {
		const binding = createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: pgSchema });
		expect(Object.isFrozen(binding)).toBe(true);
		expect(binding.provider).toBe("pg");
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
				provider: "pg",
			},
			Object.create(binding),
		];
		for (const authBinding of forged) {
			const error = await refusal(
				createBetterAuthSharing(
					kitOptions(
						{
							dialect: "postgres",
							pool: offlinePool,
							authBinding: authBinding as DrizzlePostgresAuthBinding,
						},
						"forged",
					),
				),
			);
			expect(error.code).toBe("ADAPTER_UNSUPPORTED");
		}
	});

	test("with a binding: SQLite storage, teams, an executor or betterAuthTables are refused", async () => {
		const authBinding = createDrizzlePostgresAuthBinding({ db: offlineDb(), schema: pgSchema });
		const sqlite = await refusal(
			createBetterAuthSharing(
				kitOptions(
					{ dialect: "sqlite", database: new Database(":memory:"), authBinding } as never,
					"x",
				),
			),
		);
		expect(sqlite.code).toBe("ADAPTER_UNSUPPORTED");
		const storage = { dialect: "postgres", pool: offlinePool, authBinding } as const;
		expect(
			(
				await refusal(
					createBetterAuthSharing(kitOptions(storage, "x", "app", { teams: { enabled: true } })),
				)
			).code,
		).toBe("INVALID_OPTIONS");
		expect(
			(
				await refusal(
					createBetterAuthSharing(
						kitOptions({ ...storage, executor: { query() {}, transaction() {} } } as never, "x"),
					),
				)
			).code,
		).toBe("INVALID_OPTIONS");
		expect(
			(
				await refusal(
					createBetterAuthSharing(
						kitOptions(storage, "x", "app", { betterAuthTables: { member: "member" } }),
					),
				)
			).code,
		).toBe("INVALID_OPTIONS");
		expect(
			(await refusal(createBetterAuthSharing(kitOptions({ ...storage, pool: {} } as never, "x"))))
				.code,
		).toBe("INVALID_OPTIONS");
	});

	test("a Rolebook table named like a table of the Drizzle schema is MODEL_NAME_COLLISION, before any I/O", async () => {
		const schema = {
			...pgSchema,
			// The application's own table, named like the kit's member table for prefix `proj`.
			appTable: pgTable("proj_rolebook_member", {
				id: text("id").primaryKey(),
				flag: boolean("flag"),
			}),
		};
		const authBinding = createDrizzlePostgresAuthBinding({ db: offlineDb(), schema });
		const error = await refusal(
			createBetterAuthSharing(
				kitOptions({ dialect: "postgres", pool: offlinePool, authBinding }, "proj"),
			),
		);
		expect(error.code).toBe("MODEL_NAME_COLLISION");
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
	auth(kit: Kit, database: unknown, extra?: Record<string, unknown>): Auth;
	/** Relations in this schema whose name contains `rolebook`. */
	rolebookRelations(): Promise<string[]>;
}

async function withSchema<T>(
	run: (ctx: Ctx) => Promise<T>,
	options: { readonly renamed?: boolean } = {},
): Promise<T> {
	if (POSTGRES_URL === undefined) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is not set");
	const id = suffix();
	const schema = `rbdz_${id}`;
	const prefix = `rbdzp_${id}`;
	const renamed = options.renamed === true;
	const admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 2 });
	await admin.query(`CREATE SCHEMA "${schema}"`);
	const connect = (max: number) =>
		new pg.Pool({ connectionString: POSTGRES_URL, max, options: `-c search_path=${schema}` });
	const pool = connect(8);
	const dbPool = connect(6);
	const cleanups: (() => Promise<unknown>)[] = [];
	const drizzleSchema = renamed ? renamedPgSchema : pgSchema;
	const db = drizzleNodePg({ client: dbPool, schema: drizzleSchema });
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
		binding: (overrides = {}) =>
			createDrizzlePostgresAuthBinding({
				db,
				schema: drizzleSchema,
				...(renamed ? { usePlural: true, models: RENAMED_MODELS } : {}),
				...overrides,
			}),
		kit: async (binding, overrides = {}) => {
			const { pool: storagePool, ...rest } = overrides;
			const kit = await createBetterAuthSharing(
				kitOptions(
					{ dialect: "postgres", pool: storagePool ?? pool, authBinding: binding },
					prefix,
					schema,
					rest,
				),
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
	};
	try {
		// Better Auth's tables (by its own migration) and the application's table exist first.
		await migrateBetterAuth(pool, renamed ? RENAMED_PHYSICAL : {});
		await pool.query(
			"CREATE TABLE project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))",
		);
		return await run(ctx);
	} finally {
		while (cleanups.length > 0) {
			try {
				await cleanups.pop()?.();
			} catch {
				// Best effort.
			}
		}
		await pool.end();
		await dbPool.end();
		try {
			await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
		} finally {
			await admin.end();
		}
	}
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

describe.skipIf(POSTGRES_URL === undefined)("Drizzle on PostgreSQL: startup proofs", () => {
	test(
		"two databases on the same server are DATABASE_MISMATCH, and nothing is created in either",
		async () => {
			await withSchema(async (ctx) => {
				const other = `rbdz_db_${suffix()}`;
				try {
					await ctx.admin.query(`CREATE DATABASE "${other}"`);
				} catch (error) {
					if ((error as { code?: string }).code === "42501") {
						console.log("SKIP two-database proof: the test role may not create databases");
						return;
					}
					throw error;
				}
				const url = new URL(POSTGRES_URL as string);
				url.pathname = `/${other}`;
				const otherPool = new pg.Pool({ connectionString: url.toString(), max: 4 });
				try {
					// Better Auth's tables exist in the other database too, so only the proof can tell.
					await migrateBetterAuth(otherPool);
					const db = drizzleNodePg({ client: otherPool, schema: pgSchema });
					const binding = createDrizzlePostgresAuthBinding({ db, schema: pgSchema });
					const error = await refusal(ctx.kit(binding));
					expect(error.code).toBe("DATABASE_MISMATCH");
					expect(await ctx.rolebookRelations()).toEqual([]);
					const { rows } = await otherPool.query(
						"SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE '%rolebook%'",
					);
					expect(rows[0].n).toBe(0);
					// No advisory lock and no connection was left behind.
					const { rows: locks } = await ctx.admin.query(
						"SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'",
					);
					expect(locks[0].n).toBe(0);
				} finally {
					await otherPool.end();
					await ctx.admin.query(`DROP DATABASE IF EXISTS "${other}" WITH (FORCE)`);
				}
			});
		},
		TIMEOUT,
	);

	test(
		"the advisory-lock proof alone refuses another database that reports this database's identity",
		async () => {
			await withSchema(async (ctx) => {
				const other = `rbdz_db_${suffix()}`;
				try {
					await ctx.admin.query(`CREATE DATABASE "${other}"`);
				} catch (error) {
					if ((error as { code?: string }).code === "42501") {
						console.log("SKIP impersonation proof: the test role may not create databases");
						return;
					}
					throw error;
				}
				const url = new URL(POSTGRES_URL as string);
				url.pathname = `/${other}`;
				const otherPool = new pg.Pool({ connectionString: url.toString(), max: 4 });
				try {
					const real = drizzleBindingInternals(
						createDrizzlePostgresAuthBinding({
							db: drizzleNodePg({ client: otherPool, schema: pgSchema }),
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
					const { rows: locks } = await ctx.admin.query(
						"SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'",
					);
					expect(locks[0].n).toBe(0);
				} finally {
					await otherPool.end();
					await ctx.admin.query(`DROP DATABASE IF EXISTS "${other}" WITH (FORCE)`);
				}
			});
		},
		TIMEOUT,
	);

	test(
		"a single-connection pool shared by Drizzle and Rolebook cannot be proven: DATABASE_MISMATCH within the deadline, and the pool is usable afterwards",
		async () => {
			await withSchema(async (ctx) => {
				const shared = new pg.Pool({
					connectionString: POSTGRES_URL,
					max: 1,
					options: `-c search_path=${ctx.schema}`,
				});
				ctx.onCleanup(() => shared.end());
				const binding = createDrizzlePostgresAuthBinding({
					db: drizzleNodePg({ client: shared, schema: pgSchema }),
					schema: pgSchema,
				});
				useDrizzleProofTimeout(1_000);
				try {
					const error = await refusal(ctx.kit(binding, { pool: shared }));
					expect(error.code).toBe("DATABASE_MISMATCH");
					expect(error.message).toContain("did not finish");
				} finally {
					useDrizzleProofTimeout(undefined);
				}
				const { rows } = await shared.query("SELECT 1 AS one");
				expect(rows[0].one).toBe(1);
				expect(await ctx.rolebookRelations()).toEqual([]);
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
					options: `-c search_path=${elsewhere}`,
				});
				ctx.onCleanup(async () => {
					await elsewherePool.end();
					await ctx.admin.query(`DROP SCHEMA "${elsewhere}" CASCADE`);
				});
				await migrateBetterAuth(elsewherePool);
				const binding = createDrizzlePostgresAuthBinding({
					db: drizzleNodePg({ client: elsewherePool, schema: pgSchema }),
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
			"a member id that is no longer a key",
			'ALTER TABLE "member" DROP CONSTRAINT "member_pkey"',
			"not a primary key",
		],
		["a missing table", 'ALTER TABLE "member" RENAME TO "member_gone"', "does not exist"],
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
		"a pool role without the privileges the fences need is IDENTITY_SCHEMA_MISMATCH",
		async () => {
			await withSchema(async (ctx) => {
				const role = `rbdz_role_${suffix()}`;
				try {
					await ctx.admin.query(`CREATE ROLE "${role}" NOLOGIN`);
					await ctx.admin.query(`GRANT "${role}" TO CURRENT_USER`);
				} catch (error) {
					if ((error as { code?: string }).code === "42501") {
						console.log("SKIP privilege proof: the test role may not create roles");
						return;
					}
					throw error;
				}
				ctx.onCleanup(async () => {
					await ctx.admin.query(`DROP OWNED BY "${role}"`);
					await ctx.admin.query(`DROP ROLE "${role}"`);
				});
				await ctx.admin.query(`GRANT USAGE ON SCHEMA "${ctx.schema}" TO "${role}"`);
				await ctx.admin.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${ctx.schema}" TO "${role}"`);
				const limited = new pg.Pool({
					connectionString: POSTGRES_URL,
					max: 4,
					options: `-c search_path=${ctx.schema} -c role=${role}`,
				});
				ctx.onCleanup(() => limited.end());
				const check = async (expected: string | undefined) => {
					const attempt = ctx.kit(ctx.binding(), { pool: limited });
					if (expected === undefined) return attempt;
					const error = await refusal(attempt);
					expect(error.code).toBe("IDENTITY_SCHEMA_MISMATCH");
					expect(error.message).toContain(expected);
					return undefined;
				};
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
		"the proofs run again before migration DDL: a pool that now reaches another database, or a broken catalog, applies nothing",
		async () => {
			await withSchema(async (ctx) => {
				const other = `rbdz_db_${suffix()}`;
				let otherPool: pg.Pool | undefined;
				try {
					await ctx.admin.query(`CREATE DATABASE "${other}"`);
					const url = new URL(POSTGRES_URL as string);
					url.pathname = `/${other}`;
					otherPool = new pg.Pool({ connectionString: url.toString(), max: 4 });
				} catch (error) {
					if ((error as { code?: string }).code !== "42501") throw error;
				}
				// The kit's pool is a switch: the proven pool at construction, then (maybe) another.
				let current: { connect(): Promise<unknown> } = ctx.pool;
				const switching = { connect: () => current.connect() };
				const binding = ctx.binding();
				const kit = await ctx.kit(binding, { pool: switching });
				const auth = ctx.auth(kit, binding.database);
				if (otherPool !== undefined) {
					await migrateBetterAuth(otherPool);
					await otherPool.query(`CREATE SCHEMA "${ctx.schema}"`);
					current = otherPool;
					const error = await refusal(getRolebookMigrations(auth as never).apply());
					expect(error.code).toBe("DATABASE_MISMATCH");
					const { rows } = await otherPool.query(
						"SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE '%rolebook%'",
					);
					expect(rows[0].n).toBe(0);
					current = ctx.pool;
				} else console.log("SKIP database switch: the test role may not create databases");
				expect(await ctx.rolebookRelations()).toEqual([]);
				await ctx.pool.query('ALTER TABLE "member" DROP COLUMN "role"');
				const broken = await refusal(getRolebookMigrations(auth as never).apply());
				expect(broken.code).toBe("IDENTITY_SCHEMA_MISMATCH");
				expect(await ctx.rolebookRelations()).toEqual([]);
				await otherPool?.end();
				await ctx.admin.query(`DROP DATABASE IF EXISTS "${other}" WITH (FORCE)`).catch(() => {});
			});
		},
		TIMEOUT,
	);
});

describe.skipIf(POSTGRES_URL === undefined)("Drizzle on PostgreSQL: Better Auth init", () => {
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
				// The binding's adapter given to a Better Auth whose kit is not a Drizzle kit.
				const kyselyKit = await createBetterAuthSharing(
					kitOptions(
						{
							dialect: "postgres",
							pool: ctx.pool,
							executor: (await import("@rolebook/sharing-postgres")).createPgExecutor(ctx.pool),
						},
						`${ctx.prefix}k`,
						ctx.schema,
					),
				);
				const kyselyAuth = betterAuth({
					baseURL: BASE,
					secret: SECRET,
					logger: { disabled: true },
					database: binding.database,
					plugins: [organization(), rolebook(kyselyKit)],
				});
				expect((await refusal(kyselyAuth.$context)).code).toBe("ADAPTER_UNSUPPORTED");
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
});

describe.skipIf(POSTGRES_URL === undefined)("Drizzle on PostgreSQL: Sharing", () => {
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
					await Bun.sleep(300);
					// The grant's fence waits on the row Better Auth's open transaction deleted.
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
				// Fail Rolebook's transaction after its membership row is written, after a pause in which
				// the test starts a Better Auth removal of the same member.
				await ctx.pool
					.query(`CREATE FUNCTION fail_after_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_sleep(1.5);
  RAISE EXCEPTION 'forced failure after the Rolebook write';
END $$`);
				await ctx.pool.query(
					`CREATE TRIGGER fail_after_write AFTER INSERT ON "${ctx.prefix}_rolebook_member" FOR EACH ROW EXECUTE FUNCTION fail_after_write()`,
				);
				const pending = w.alice.sharing(
					"sharing.execute",
					grant({ type: "user", id: w.bobUser.id }, "viewer", "fails-after-write"),
				);
				// Once Rolebook's transaction holds Bob's member row FOR SHARE and sleeps in the trigger,
				// Better Auth removes Bob through its Drizzle adapter.
				for (let waited = 0; ; waited += 25) {
					const { rows } = await ctx.admin.query(
						"SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND datname = current_database()",
					);
					if (rows[0].n > 0) break;
					if (waited > 10_000) throw new Error("the Rolebook write never reached its trigger");
					await Bun.sleep(25);
				}
				let removedAt = 0;
				const removal = adapter
					.deleteMany({
						model: "member",
						where: [
							{ field: "organizationId", value: w.acme.id },
							{ field: "userId", value: w.bobUser.id },
						],
					})
					.then((count) => {
						removedAt = Date.now();
						return count;
					});
				await Bun.sleep(300);
				// The removal waits on the row lock Rolebook's fence holds.
				expect(removedAt).toBe(0);
				const result = await pending;
				const failedAt = Date.now();
				expect(result.body.ok === true).toBe(false);
				expect(await removal).toBe(1);
				// The removal committed only after Rolebook's transaction ended.
				expect(removedAt).toBeGreaterThanOrEqual(failedAt - 50);
				expect(await rolebookMembers(ctx, w.bobUser.id)).toBe(0);
				const { rows } = await ctx.pool.query(
					`SELECT count(*)::int AS n FROM "${ctx.prefix}_rolebook_idempotency" WHERE idempotency_key = 'fails-after-write'`,
				);
				expect(rows[0].n).toBe(0);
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
				await Bun.sleep(300);
				expect(settled).toBe(false);
				release.open();
				await rejoin;
				expect(await cleanup).toEqual({ revoked: 0, owned: 0, refused: { MEMBER_ACTIVE: 1 } });
				expect(await rolebookMembers(ctx, w.bobUser.id)).toBe(1);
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
				const versioned = await createBetterAuthSharing(
					kitOptions(
						{
							dialect: "postgres",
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
