/**
 * Type-surface checks, compiled by `bun run typecheck:tests` (never executed). The Rolebook
 * endpoints are not Better Auth actions: they add nothing to `auth.api` or to path-inferred client
 * methods. The only client surface is `authClient.rolebook` from `getActions`.
 */
import { Database } from "bun:sqlite";
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import { rolebookClient } from "../src/client/index.js";
import { createBetterAuthSharing } from "../src/index.js";
import { createAuth, sqliteKitOptions } from "./harness.js";

export async function surface() {
	const database = new Database(":memory:");
	const kit = await createBetterAuthSharing(sqliteKitOptions(database));
	const auth = createAuth(kit, database);
	// @ts-expect-error the operation endpoints are not on auth.api
	void auth.api.rolebookExecute;
	// @ts-expect-error the operation endpoints are not on auth.api
	void auth.api.rolebookExecuteIfUnchanged;
	// @ts-expect-error the scope endpoint is not on auth.api
	void auth.api.rolebookScope;
	const client = createAuthClient({ plugins: [organizationClient(), rolebookClient()] });
	const read: Promise<import("../src/client/index.js").ScopeRead> = client.rolebook.fetchScope();
	void read;
	// @ts-expect-error no path-inferred scope route
	void client.rolebook.scope;
	// @ts-expect-error no path-inferred Sharing routes
	void client.rolebook.v1;
	// The kit exposes typed adapters for the application's resource lifecycle.
	void kit.adapters.project.initializeResource;
}

/**
 * The local structural storage types (`src/storage-types.ts`) are mutually assignable with the
 * backends' own types, so the root declarations can omit the optional SQL peers without drifting.
 */
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type PgDescriptor = import("@rolebook/sharing-postgres").PostgresResourceDescriptor;
type SqliteDescriptor = import("@rolebook/sharing-sqlite").SqliteResourceDescriptor;
type LocalPg = import("../src/storage-types.js").PostgresTableDescriptor;
type LocalSqlite = import("../src/storage-types.js").SqliteTableDescriptor;
export const descriptorsMatch: [
	Mutual<PgDescriptor, LocalPg>,
	Mutual<SqliteDescriptor, LocalSqlite>,
] = [true, true];
type LocalExecutor = import("../src/storage-types.js").PostgresSqlExecutor;
type PgExecutor = import("@rolebook/sharing-postgres").ParameterizedSqlExecutor;
export const executorAssignable: [PgExecutor] extends [LocalExecutor] ? true : false = true;
/** The protected writer's outcome recovery satisfies the root's local delegated-writer type. */
type PgWriter = ReturnType<
	ReturnType<
		typeof import("@rolebook/sharing-postgres").createPostgresProtectedWriteAdapter
	>["forScope"]
>;
type LocalWriter = import("../src/factory.js").BetterAuthDelegatedWriter;
export const delegatedWriterAssignable: [
	Pick<PgWriter, "resolveOutcome" | "resolveOutcomeForIntent">,
] extends [LocalWriter]
	? true
	: false = true;

/** The common adapter's `initializeResource` input/result equal both backends' own. */
type LocalInit = import("../src/storage-types.js").RolebookInitializeResourceInput;
type LocalInitResult = import("../src/storage-types.js").RolebookInitializeResourceResult;
export const initializeMatches: [
	Mutual<LocalInit, import("@rolebook/sharing-postgres").InitializePostgresSharingResourceInput>,
	Mutual<LocalInit, import("@rolebook/sharing-sqlite").InitializeSqliteSharingResourceInput>,
	Mutual<
		LocalInitResult,
		import("@rolebook/sharing-postgres").InitializePostgresSharingResourceResult
	>,
	Mutual<LocalInitResult, import("@rolebook/sharing-sqlite").InitializeSqliteSharingResourceResult>,
] = [true, true, true, true];

/** Dialect entries: input decides the adapter type; the wrong dialect is a type error. */
export async function dialectEntries(
	pgOptions: import("../src/postgres.js").CreatePostgresBetterAuthSharingOptions<
		typeof import("./harness.js").resources
	>,
	sqliteOptions: import("../src/sqlite.js").CreateSqliteBetterAuthSharingOptions<
		typeof import("./harness.js").resources
	>,
) {
	const { createPostgresBetterAuthSharing } = await import("../src/postgres.js");
	const { createSqliteBetterAuthSharing } = await import("../src/sqlite.js");
	const { rolebook } = await import("../src/index.js");
	const pg = await createPostgresBetterAuthSharing(pgOptions);
	await pg.adapters.project.withLifecycleTransaction((transaction) =>
		pg.adapters.project.initializeResourceInTransaction(transaction, {
			tenantId: "t",
			resourceId: "r",
			owner: { type: "user", id: "u" },
			actor: { type: "user", id: "u" },
			occurredAt: new Date(),
		}),
	);
	const sqlite = await createSqliteBetterAuthSharing(sqliteOptions);
	await sqlite.adapters.project.withLifecycleTransaction((transaction) =>
		sqlite.adapters.project.initializeResourceInTransaction(transaction, {
			tenantId: "t",
			resourceId: "r",
			owner: { type: "user", id: "u" },
			actor: { type: "user", id: "u" },
			occurredAt: new Date(),
		}),
	);
	// Both are ordinary kits for the plugin.
	void rolebook(pg);
	void rolebook(sqlite);
	// @ts-expect-error the PostgreSQL entry refuses SQLite storage
	void createPostgresBetterAuthSharing({ ...pgOptions, storage: sqliteOptions.storage });
	// @ts-expect-error the SQLite entry refuses PostgreSQL storage
	void createSqliteBetterAuthSharing({ ...sqliteOptions, storage: pgOptions.storage });
	// @ts-expect-error a PostgreSQL kit's adapters are not SQLite adapters
	const wrong: import("@rolebook/sharing-sqlite").SqliteSharingAdapter = pg.adapters.project;
	void wrong;
}
