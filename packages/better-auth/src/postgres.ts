/**
 * `@rolebook/better-auth/postgres`: the PostgreSQL-bound kit factory. Server only. It accepts only
 * PostgreSQL storage and returns the kit with each adapter typed as `@rolebook/sharing-postgres`'s
 * own `PostgresSharingAdapter`, so transaction-bound lifecycle work (`withLifecycleTransaction`,
 * `initializeResourceInTransaction`, deletion and move) uses the backend's branded transaction.
 * The kit is the one `createBetterAuthSharing()` builds; `rolebook(kit)` accepts it.
 */
import type {
	PostgresResourceDescriptor,
	PostgresSharingAdapter,
} from "@rolebook/sharing-postgres";
import { RolebookConfigurationError } from "./errors.js";
import {
	type BetterAuthSharingKit,
	type BetterAuthSharingResources,
	type CreateBetterAuthSharingOptions,
	createBetterAuthSharing,
	type DrizzlePostgresStorage,
	type PostgresStorage,
} from "./factory.js";

export type CreatePostgresBetterAuthSharingOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = Omit<CreateBetterAuthSharingOptions<TResources>, "storage" | "descriptors"> & {
	/** A pool and executor, or with Better Auth on Drizzle a pool and `authBinding`. */
	readonly storage: PostgresStorage | DrizzlePostgresStorage;
	/** One `@rolebook/sharing-postgres` table descriptor per resource type. */
	readonly descriptors: { readonly [K in keyof TResources]: PostgresResourceDescriptor };
};

export type PostgresBetterAuthSharingKit<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = Omit<BetterAuthSharingKit<TResources>, "dialect" | "adapters"> & {
	readonly dialect: "postgres";
	readonly adapters: { readonly [K in keyof TResources]: PostgresSharingAdapter };
};

/** `createBetterAuthSharing()` for PostgreSQL storage only, with the backend's adapter type. */
export async function createPostgresBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(
	options: CreatePostgresBetterAuthSharingOptions<TResources>,
): Promise<PostgresBetterAuthSharingKit<TResources>> {
	if (typeof options !== "object" || options === null || options.storage?.dialect !== "postgres")
		throw new RolebookConfigurationError(
			"INVALID_OPTIONS",
			'createPostgresBetterAuthSharing() requires storage.dialect "postgres"',
		);
	const kit = await createBetterAuthSharing(
		options as unknown as CreateBetterAuthSharingOptions<TResources>,
	);
	// The kit built PostgreSQL adapters (`createPostgresSharingAdapter`) for this storage.
	return kit as unknown as PostgresBetterAuthSharingKit<TResources>;
}
