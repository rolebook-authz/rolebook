/**
 * Public option types stay source-compatible: code written against the PostgreSQL and SQLite
 * storage arms (narrowing `BetterAuthSharingStorage` by `dialect`, reading `storage.executor`)
 * compiles unchanged. The Drizzle and Prisma arms have their own options types and factories in
 * `@rolebook/better-auth/drizzle` and `@rolebook/better-auth/prisma`. `bun run typecheck:tests` is the real assertion here.
 */
import { expect, test } from "bun:test";
import type {
	CreateDrizzleBetterAuthSharingOptions,
	DrizzlePostgresStorage,
} from "../src/drizzle.js";
import type { BetterAuthSharingStorage, PostgresStorage } from "../src/index.js";
import type { CreatePostgresBetterAuthSharingOptions } from "../src/postgres.js";
import type {
	CreatePrismaBetterAuthSharingOptions,
	PrismaPostgresAuthBinding,
	PrismaPostgresStorage,
} from "../src/prisma.js";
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

// The Prisma arm likewise: its own storage type, and its binding is not the Drizzle one.
const prismaStorage: Equal<CreatePrismaBetterAuthSharingOptions["storage"], PrismaPostgresStorage> =
	true;
const prismaBinding: Equal<PrismaPostgresStorage["authBinding"], PrismaPostgresAuthBinding> = true;
const prismaNotDrizzle: Equal<
	CreatePrismaBetterAuthSharingOptions,
	CreateDrizzleBetterAuthSharingOptions
> = false;

test("the PostgreSQL and SQLite storage option types are unchanged by the Drizzle and Prisma arms", () => {
	expect([
		storageIsPostgres,
		executorRequired,
		drizzleSeparate,
		drizzleStorage,
		prismaStorage,
		prismaBinding,
		prismaNotDrizzle,
	]).toEqual([true, true, true, true, true, true, false]);
	expect(typeof executorOf).toBe("function");
	expect(typeof postgresExecutor).toBe("function");
});
