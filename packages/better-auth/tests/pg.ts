/**
 * PostgreSQL fixtures. Each setup owns one fresh schema `rb17_<random>` and the Rolebook table
 * prefix `rb17p_<random>`; Better Auth's pool and the Rolebook executor share one pool whose
 * `search_path` is that schema. Teardown drops only that schema. Runs only with
 * `ROLEBOOK_POSTGRES_TEST_URL`.
 *
 * With `arm: "drizzle"` the same world runs on the Drizzle storage arm: Better Auth's tables are
 * created first (by its own migration, through a throwaway Kysely instance, since the Drizzle arm
 * verifies them at construction), Better Auth runs on `createDrizzlePostgresAuthBinding()` over a
 * Drizzle node-postgres database on a second pool to the same schema, and the kit gets
 * `createDrizzleBetterAuthSharing({ storage: { pool, authBinding } })`. The spy then records the kit's pool connections (`spyPool`).
 *
 * With `arm: "prisma"` the same world runs on the Prisma storage arm, the same way: Better Auth's
 * tables first, then Better Auth on `createPrismaPostgresAuthBinding()` over the generated client of
 * `tests/orm/prisma/schema.prisma` on `@prisma/adapter-pg` (a second pool, the adapter's `schema`
 * option naming this schema), and the kit from `createPrismaBetterAuthSharing()`.
 */
import { createHmacInvitationTokens } from "@rolebook/sharing";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import {
	type CreateDrizzleBetterAuthSharingOptions,
	createDrizzleBetterAuthSharing,
	createDrizzlePostgresAuthBinding,
} from "../src/drizzle.js";
import {
	type BetterAuthSharingKit,
	type CreateBetterAuthSharingOptions,
	createBetterAuthSharing,
	rolebook,
} from "../src/index.js";
import {
	type CreatePrismaBetterAuthSharingOptions,
	createPrismaBetterAuthSharing,
	createPrismaPostgresAuthBinding,
} from "../src/prisma.js";
import {
	type BetterAuthOptionsOverride,
	BASE,
	createAuth,
	INVITATION_KEY,
	LISTING_KEY,
	policy,
	postgresDescriptor,
	resources,
	SECRET,
} from "./harness.js";
import { querySchema } from "./orm/drizzle-release.js";
import { pgSchema } from "./orm/drizzle-schema.js";
import { type PrismaClientLike, PrismaPg, prismaClient } from "./prisma.js";
import { spyExecutor, spyPool } from "./spy.js";

export const POSTGRES_URL = process.env.ROLEBOOK_POSTGRES_TEST_URL || undefined;

// As in the other PostgreSQL suites: CI sets ROLEBOOK_REQUIRE_POSTGRES=1 so a skip is a failure.
const required = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (required && POSTGRES_URL === undefined)
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty");

function suffix(): string {
	return crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

/** The storage arms the shared PostgreSQL suites run on. */
export const ARMS = ["kysely", "drizzle", "prisma"] as const;
export type Arm = (typeof ARMS)[number];

/** Better Auth's own migration (organization plugin included) on `pool`, through Kysely. */
export async function migrateBetterAuth(
	pool: pg.Pool,
	options: { readonly user?: object; readonly member?: object } = {},
): Promise<void> {
	const auth = betterAuth({
		baseURL: BASE,
		secret: SECRET,
		logger: { disabled: true },
		database: pool,
		emailAndPassword: { enabled: true },
		telemetry: { enabled: false },
		...(options.user === undefined ? {} : { user: options.user as never }),
		plugins: [
			organization(
				options.member === undefined ? {} : { schema: { member: options.member as never } },
			),
		],
	});
	await (await auth.$context).runMigrations();
}

export interface PgSetupOptions {
	/** The storage arm. Defaults to `"kysely"` (Better Auth's built-in database on the pool). */
	readonly arm?: Arm;
	readonly teams?: boolean;
	/**
	 * Give the kit the production executor itself, `createPgExecutor(pool)`, instead of the
	 * recording spy (strict listing pages require the checked executor). The spy then sees nothing.
	 */
	readonly checked?: boolean;
	/** Build a versioned kit over a policy store in this schema, table prefix `<prefix>_pol`. */
	readonly policyStore?: {
		readonly seed?: "activate-if-empty" | "require-active";
		/** Name this schema as the policy store's explicit schema. */
		readonly qualified?: boolean;
	};
	/** The schema's suffix (`rb17_<id>`), so options can name the schema; random by default. */
	readonly id?: string;
	/** Maximum connections on the test pool. Defaults to 12. */
	readonly poolMax?: number;
	/** Optional wrapper around the executor passed to `createBetterAuthSharing`. */
	readonly wrapExecutor?: (
		executor: ReturnType<typeof createPgExecutor>,
	) => ReturnType<typeof createPgExecutor>;
	readonly kit?: Partial<CreateBetterAuthSharingOptions<typeof resources>>;
	readonly auth?: BetterAuthOptionsOverride;
}

export async function pgSetup(options: PgSetupOptions = {}) {
	if (POSTGRES_URL === undefined) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is not set");
	const id = options.id ?? suffix();
	const schema = `rb17_${id}`;
	const prefix = `rb17p_${id}`;
	const admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 2 });
	const pool = new pg.Pool({
		connectionString: POSTGRES_URL,
		max: options.poolMax ?? 12,
		options: `-c search_path=${schema}`,
	});
	let dbPool: pg.Pool | undefined;
	let prisma: PrismaClientLike | undefined;
	const teardown = async () => {
		await prisma?.$disconnect();
		await pool.end();
		await dbPool?.end();
		try {
			await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		} finally {
			await admin.end();
		}
	};
	// Torn down on any failure before the set-up is returned (a failed generate, kit or migration).
	try {
		await admin.query(`CREATE SCHEMA "${schema}"`);
		const drizzleArm = options.arm === "drizzle";
		const prismaArm = options.arm === "prisma";
		let spy: Omit<ReturnType<typeof spyPool>, "pool">;
		let database: unknown = pool;
		let build: (
			common: Omit<CreateBetterAuthSharingOptions<typeof resources>, "storage">,
		) => Promise<BetterAuthSharingKit<typeof resources>>;
		const policyStore =
			options.policyStore === undefined
				? {}
				: {
						policyStore: {
							tablePrefix: `${prefix}_pol`,
							...(options.policyStore.seed === undefined ? {} : { seed: options.policyStore.seed }),
							...(options.policyStore.qualified === true ? { schema } : {}),
						},
					};
		if (drizzleArm) {
			if (options.wrapExecutor !== undefined || options.teams)
				throw new Error("the Drizzle arm takes no executor wrapper and no teams");
			// The Drizzle arm checks Better Auth's tables at construction: they exist first.
			await migrateBetterAuth(pool);
			dbPool = new pg.Pool({
				connectionString: POSTGRES_URL,
				max: 6,
				options: `-c search_path=${schema}`,
			});
			const binding = createDrizzlePostgresAuthBinding({
				db: drizzle({ client: dbPool, ...querySchema(pgSchema) }),
				schema: pgSchema,
			});
			const recorded = spyPool(pool);
			spy = recorded;
			database = binding.database;
			build = async (common) =>
				(await createDrizzleBetterAuthSharing({
					...(common as unknown as Omit<
						CreateDrizzleBetterAuthSharingOptions<typeof resources>,
						"storage"
					>),
					storage: { pool: recorded.pool, authBinding: binding, ...policyStore },
				})) as unknown as BetterAuthSharingKit<typeof resources>;
		} else if (prismaArm) {
			if (options.wrapExecutor !== undefined || options.teams)
				throw new Error("the Prisma arm takes no executor wrapper and no teams");
			// The Prisma arm checks Better Auth's tables at construction: they exist first.
			await migrateBetterAuth(pool);
			dbPool = new pg.Pool({ connectionString: POSTGRES_URL, max: 6 });
			const PrismaClient = await prismaClient();
			prisma = new PrismaClient({ adapter: new PrismaPg(dbPool, { schema }) });
			const binding = createPrismaPostgresAuthBinding({ prisma });
			const recorded = spyPool(pool);
			spy = recorded;
			database = binding.database;
			build = async (common) =>
				(await createPrismaBetterAuthSharing({
					...(common as unknown as Omit<
						CreatePrismaBetterAuthSharingOptions<typeof resources>,
						"storage"
					>),
					storage: { pool: recorded.pool, authBinding: binding, ...policyStore },
				})) as unknown as BetterAuthSharingKit<typeof resources>;
		} else {
			const recorded = spyExecutor(createPgExecutor(pool));
			spy = recorded;
			const baseExecutor = options.checked ? createPgExecutor(pool) : recorded.executor;
			const executor = options.wrapExecutor ? options.wrapExecutor(baseExecutor) : baseExecutor;
			build = (common) =>
				createBetterAuthSharing({
					...common,
					storage: { dialect: "postgres", pool, executor, ...policyStore },
				});
		}
		const kit = await build({
			definition: { policy, resources },
			descriptors: { project: postgresDescriptor(schema, prefix) },
			invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
			listingCursorKey: LISTING_KEY,
			sharingOptions: { mutationBackoffMs: () => 0 },
			...(options.teams ? { teams: { enabled: true } as const } : {}),
			...options.kit,
		});
		const auth = createAuth(kit as BetterAuthSharingKit, database, {
			...options.auth,
			plugins: [organization(options.teams ? { teams: { enabled: true } } : {}), rolebook(kit)],
		});
		return {
			schema,
			prefix,
			admin,
			pool,
			spy,
			kit,
			auth,
			arm: options.arm ?? "kysely",
			/** Better Auth's migration, the application's table, then (unless skipped) Rolebook's plan. */
			async migrate(rolebookPlan = true) {
				// The ORM arms' Better Auth tables were created before the kit (see above).
				if (!drizzleArm && !prismaArm) await (await auth.$context).runMigrations();
				await pool.query(
					"CREATE TABLE project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))",
				);
				if (rolebookPlan) await kit.migrations.apply();
			},
			/** Tables, columns, constraints, indexes and triggers of this schema only. */
			async fingerprint(): Promise<string> {
				const { rows } = await admin.query(
					`SELECT 'r:' || c.relname || ':' || c.relkind::text AS item FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1
UNION ALL SELECT 'c:' || conname || ':' || pg_get_constraintdef(co.oid) FROM pg_constraint co JOIN pg_namespace n ON n.oid = co.connamespace WHERE n.nspname = $1
UNION ALL SELECT 't:' || tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal
ORDER BY 1`,
					[schema],
				);
				return rows.map((row) => row.item).join("\n");
			},
			teardown,
		};
	} catch (error) {
		await teardown().catch(() => {});
		throw error;
	}
}

export type PgSetup = Awaited<ReturnType<typeof pgSetup>>;
