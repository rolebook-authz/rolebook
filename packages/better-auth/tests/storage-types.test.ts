/**
 * Public option types stay source-compatible: code written against the PostgreSQL and SQLite
 * storage arms (narrowing `BetterAuthSharingStorage` by `dialect`, reading `storage.executor`)
 * compiles unchanged. The Drizzle arm has its own options type and factory in
 * `@rolebook/better-auth/drizzle`. `bun run typecheck:tests` is the real assertion here.
 */
import { expect, test } from "bun:test";
import type {
	CreateDrizzleBetterAuthSharingOptions,
	DrizzlePostgresStorage,
} from "../src/drizzle.js";
import type { BetterAuthSharingStorage, PostgresStorage } from "../src/index.js";
import type { CreatePostgresBetterAuthSharingOptions } from "../src/postgres.js";
import type { PostgresSqlExecutor } from "../src/storage-types.js";

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/** A pre-existing consumer: narrow by dialect, then use the executor without a guard. */
function executorOf(storage: BetterAuthSharingStorage): PostgresSqlExecutor | undefined {
	if (storage.dialect === "postgres") {
		void storage.executor.query;
		return storage.executor;
	}
	return undefined;
}

/** Another: the PostgreSQL factory's storage, its executor required. */
function postgresExecutor(options: CreatePostgresBetterAuthSharingOptions): PostgresSqlExecutor {
	return options.storage.executor;
}

const storageIsPostgres: Equal<CreatePostgresBetterAuthSharingOptions["storage"], PostgresStorage> =
	true;
const executorRequired: Equal<PostgresStorage["executor"], PostgresSqlExecutor> = true;
// The Drizzle arm is a separate type: not part of the root storage union.
const drizzleSeparate: Equal<
	Extract<BetterAuthSharingStorage, { readonly authBinding: unknown }>,
	never
> = true;
const drizzleStorage: Equal<
	CreateDrizzleBetterAuthSharingOptions["storage"],
	DrizzlePostgresStorage
> = true;

test("the PostgreSQL and SQLite storage option types are unchanged by the Drizzle arm", () => {
	expect([storageIsPostgres, executorRequired, drizzleSeparate, drizzleStorage]).toEqual([
		true,
		true,
		true,
		true,
	]);
	expect(typeof executorOf).toBe("function");
	expect(typeof postgresExecutor).toBe("function");
});
