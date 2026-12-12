/**
 * `@rolebook/better-auth/sqlite`: the SQLite-bound kit factory. Server only. It accepts only SQLite
 * storage and returns the kit with each adapter typed as `@rolebook/sharing-sqlite`'s own
 * `SqliteSharingAdapter`, so transaction-bound lifecycle work (`withLifecycleTransaction`,
 * `initializeResourceInTransaction`, deletion and move) uses the backend's immediate transaction.
 * The kit is the one `createBetterAuthSharing()` builds; `rolebook(kit)` accepts it.
 */
import type { SqliteResourceDescriptor, SqliteSharingAdapter } from "@rolebook/sharing-sqlite";
import { RolebookConfigurationError } from "./errors.js";
import {
	type BetterAuthSharingKit,
	type BetterAuthSharingResources,
	type CreateBetterAuthSharingOptions,
	captureStorage,
	createKyselyBetterAuthSharing,
	type SqliteStorage,
} from "./factory.js";

export type CreateSqliteBetterAuthSharingOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = Omit<CreateBetterAuthSharingOptions<TResources>, "storage" | "descriptors" | "teams"> & {
	readonly storage: SqliteStorage;
	/** One `@rolebook/sharing-sqlite` table descriptor per resource type. */
	readonly descriptors: { readonly [K in keyof TResources]: SqliteResourceDescriptor };
};

export type SqliteBetterAuthSharingKit<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = Omit<BetterAuthSharingKit<TResources>, "dialect" | "adapters"> & {
	readonly dialect: "sqlite";
	readonly adapters: { readonly [K in keyof TResources]: SqliteSharingAdapter };
};

/** `createBetterAuthSharing()` for SQLite storage only, with the backend's adapter type. */
export async function createSqliteBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(
	options: CreateSqliteBetterAuthSharingOptions<TResources>,
): Promise<SqliteBetterAuthSharingKit<TResources>> {
	// `storage` and its dialect are read once, here, and the kit is built from what was checked.
	const captured =
		typeof options === "object" && options !== null ? captureStorage(options) : undefined;
	if (captured?.dialect !== "sqlite")
		throw new RolebookConfigurationError(
			"INVALID_OPTIONS",
			'createSqliteBetterAuthSharing() requires storage.dialect "sqlite"',
		);
	const kit = await createKyselyBetterAuthSharing(
		options as unknown as CreateBetterAuthSharingOptions<TResources>,
		captured,
	);
	// The kit built SQLite adapters (`createSqliteSharingAdapter`) for this storage.
	return kit as unknown as SqliteBetterAuthSharingKit<TResources>;
}
