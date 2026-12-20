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
	type BetterAuthTenancyMode,
	type BoundTenancyMarker,
	buildBuiltInTenancyKit,
	type CreateBetterAuthSharingOptions,
	captureStorage,
	createKyselyBetterAuthSharing,
	type PostgresStorage,
} from "./factory.js";
import { boundTenancyMode } from "./tenancy-options.js";
import type {
	PostgresBoundOptions as CreatePostgresTenancyBetterAuthSharingOptions,
	Single as BetterAuthSingleTenancy,
	Table as BetterAuthMembershipTableTenancy,
} from "./tenancy-types.js";

export type CreatePostgresBetterAuthSharingOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = Omit<CreateBetterAuthSharingOptions<TResources>, "storage" | "descriptors"> & {
	readonly storage: PostgresStorage;
	/** One `@rolebook/sharing-postgres` table descriptor per resource type. */
	readonly descriptors: { readonly [K in keyof TResources]: PostgresResourceDescriptor };
};

export type PostgresBetterAuthSharingKit<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
	TMode extends BetterAuthTenancyMode = "organization",
> = Omit<BetterAuthSharingKit<TResources, TMode>, "dialect" | "adapters"> & {
	readonly dialect: "postgres";
	readonly adapters: { readonly [K in keyof TResources]: PostgresSharingAdapter };
} & (TMode extends "single" | "membership-table" ? BoundTenancyMarker<TMode> : unknown);

/** `createBetterAuthSharing()` for PostgreSQL storage only, with the backend's adapter type. */
export async function createPostgresBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(
	options: CreatePostgresBetterAuthSharingOptions<TResources>,
): Promise<PostgresBetterAuthSharingKit<TResources>>;
export async function createPostgresBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
	const TTenancy extends BetterAuthSingleTenancy | BetterAuthMembershipTableTenancy,
>(
	options: CreatePostgresTenancyBetterAuthSharingOptions<TResources> & {
		readonly tenancy: TTenancy;
	},
): Promise<PostgresBetterAuthSharingKit<TResources, TTenancy["mode"]>>;
export async function createPostgresBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(
	options: CreatePostgresBetterAuthSharingOptions<TResources>,
): Promise<PostgresBetterAuthSharingKit<TResources>>;
export async function createPostgresBetterAuthSharing<
	const TResources extends BetterAuthSharingResources,
>(
	options: CreatePostgresBetterAuthSharingOptions<TResources>,
): Promise<PostgresBetterAuthSharingKit<TResources>> {
	// A single or membership-table tenancy: the tenancy composition root, this dialect only.
	if (boundTenancyMode(options) !== undefined)
		return buildBuiltInTenancyKit(options, "postgres") as never;
	// `storage` and its dialect are read once, here, and the kit is built from what was checked.
	const captured =
		typeof options === "object" && options !== null ? captureStorage(options) : undefined;
	if (captured?.dialect !== "postgres")
		throw new RolebookConfigurationError(
			"INVALID_OPTIONS",
			'createPostgresBetterAuthSharing() requires storage.dialect "postgres"',
		);
	const kit = await createKyselyBetterAuthSharing(
		options as unknown as CreateBetterAuthSharingOptions<TResources>,
		captured,
	);
	// The kit built PostgreSQL adapters (`createPostgresSharingAdapter`) for this storage.
	return kit as unknown as PostgresBetterAuthSharingKit<TResources>;
}
