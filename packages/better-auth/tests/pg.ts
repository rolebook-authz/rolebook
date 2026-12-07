/**
 * PostgreSQL fixtures. Each setup owns one fresh schema `rb17_<random>` and the Rolebook table
 * prefix `rb17p_<random>`; Better Auth's pool and the Rolebook executor share one pool whose
 * `search_path` is that schema. Teardown drops only that schema. Runs only with
 * `ROLEBOOK_POSTGRES_TEST_URL`.
 */
import { createHmacInvitationTokens } from "@rolebook/sharing";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { organization } from "better-auth/plugins";
import pg from "pg";
import {
	type BetterAuthSharingKit,
	type CreateBetterAuthSharingOptions,
	createBetterAuthSharing,
	rolebook,
} from "../src/index.js";
import {
	type BetterAuthOptionsOverride,
	createAuth,
	INVITATION_KEY,
	LISTING_KEY,
	policy,
	postgresDescriptor,
	resources,
} from "./harness.js";
import { spyExecutor } from "./spy.js";

export const POSTGRES_URL = process.env.ROLEBOOK_POSTGRES_TEST_URL || undefined;

// As in the other PostgreSQL suites: CI sets ROLEBOOK_REQUIRE_POSTGRES=1 so a skip is a failure.
const required = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (required && POSTGRES_URL === undefined)
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty");

function suffix(): string {
	return crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

export interface PgSetupOptions {
	readonly teams?: boolean;
	/**
	 * Give the kit the production executor itself, `createPgExecutor(pool)`, instead of the
	 * recording spy (strict listing pages require the checked executor). The spy then sees nothing.
	 */
	readonly checked?: boolean;
	/** Build a versioned kit over a policy store in this schema, table prefix `<prefix>_pol`. */
	readonly policyStore?: { readonly seed?: "activate-if-empty" | "require-active" };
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
	const id = suffix();
	const schema = `rb17_${id}`;
	const prefix = `rb17p_${id}`;
	const admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 2 });
	await admin.query(`CREATE SCHEMA "${schema}"`);
	const pool = new pg.Pool({
		connectionString: POSTGRES_URL,
		max: options.poolMax ?? 12,
		options: `-c search_path=${schema}`,
	});
	const spy = spyExecutor(createPgExecutor(pool));
	const baseExecutor = options.checked ? createPgExecutor(pool) : spy.executor;
	const executor = options.wrapExecutor ? options.wrapExecutor(baseExecutor) : baseExecutor;
	const kit = await createBetterAuthSharing({
		storage: {
			dialect: "postgres",
			pool,
			executor,
			...(options.policyStore === undefined
				? {}
				: { policyStore: { tablePrefix: `${prefix}_pol`, ...options.policyStore } }),
		},
		definition: { policy, resources },
		descriptors: { project: postgresDescriptor(schema, prefix) },
		invitationTokens: createHmacInvitationTokens(INVITATION_KEY),
		listingCursorKey: LISTING_KEY,
		sharingOptions: { mutationBackoffMs: () => 0 },
		...(options.teams ? { teams: { enabled: true } as const } : {}),
		...options.kit,
	});
	const auth = createAuth(kit as BetterAuthSharingKit, pool, {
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
		/** Better Auth's migration, the application's table, then (unless skipped) Rolebook's plan. */
		async migrate(rolebookPlan = true) {
			await (await auth.$context).runMigrations();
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
		async teardown() {
			await pool.end();
			try {
				await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
			} finally {
				await admin.end();
			}
		},
	};
}

export type PgSetup = Awaited<ReturnType<typeof pgSetup>>;
