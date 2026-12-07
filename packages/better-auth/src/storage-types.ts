import type { ResourceRef, TrustedResource } from "@rolebook/core";
/**
 * Local structural copies of the storage types the public construction surface names, so the root
 * declaration graph never imports an optional SQL peer (`@rolebook/sharing-postgres` or
 * `@rolebook/sharing-sqlite`): a PostgreSQL-only or SQLite-only application type-checks without the
 * other backend installed. Each copy is checked, in both directions, against the backend's own
 * type (`tests/types.typecheck.ts`), so the two cannot drift apart.
 */
import type { OwnerRef, SharingAdapter } from "@rolebook/sharing";

/** A parameter value of a PostgreSQL statement (`@rolebook/sharing-postgres` `SqlValue`). */
export type PostgresSqlValue = string | number | boolean | Date | null | readonly string[];

/**
 * The Rolebook PostgreSQL executor (`@rolebook/sharing-postgres` `ParameterizedSqlExecutor`),
 * normally `createPgExecutor(pool)`.
 */
export interface PostgresSqlExecutor {
	query<TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(
		sql: string,
		values?: readonly PostgresSqlValue[],
	): Promise<{ readonly rows: readonly TRow[]; readonly rowCount: number }>;
	transaction<T>(
		options: { readonly isolationLevel: "serializable" },
		operation: (transaction: PostgresSqlExecutor) => Promise<T>,
	): Promise<T>;
}

/** A PostgreSQL resource table (`@rolebook/sharing-postgres` `PostgresResourceDescriptor`). */
export interface PostgresTableDescriptor {
	readonly resourceType: string;
	readonly table: string | readonly string[];
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly tenantSqlType?: "text" | "uuid";
	readonly resourceSqlType?: "text" | "uuid";
	readonly resourceVersionColumn: string;
	readonly sharingRevisionColumn?: string;
	readonly resourceFromRow: (row: Readonly<Record<string, unknown>>) => TrustedResource;
	readonly resourceVersion?: (row: Readonly<Record<string, unknown>>) => string;
	readonly resourceColumns?: readonly string[];
	readonly sharingTablePrefix: string;
	readonly hierarchyControl?: { readonly schema: string; readonly prefix?: string };
}

/** A SQLite resource table (`@rolebook/sharing-sqlite` `SqliteResourceDescriptor`). */
export interface SqliteTableDescriptor {
	readonly resourceType: string;
	readonly table: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly resourceVersionColumn: string;
	readonly sharingRevisionColumn?: string;
	readonly resourceFromRow: (row: Readonly<Record<string, unknown>>) => TrustedResource;
	readonly resourceVersion?: (row: Readonly<Record<string, unknown>>) => string;
	readonly resourceColumns?: readonly string[];
	readonly sharingTablePrefix: string;
	readonly hierarchyControl?: { readonly prefix?: string };
}

/**
 * `initializeResource` input, the same for both backends (`InitializePostgresSharingResourceInput`,
 * `InitializeSqliteSharingResourceInput`).
 */
export interface RolebookInitializeResourceInput {
	readonly tenantId: string;
	readonly resourceId: string;
	/** A group principal can never own a resource. */
	readonly owner: OwnerRef;
	readonly actor: ResourceRef;
	readonly occurredAt: Date;
}

/** `initializeResource` result, the same for both backends. */
export type RolebookInitializeResourceResult =
	| "applied"
	| "already_initialized"
	| "identity_ineligible"
	| "owner_mismatch"
	| "group_owner"
	| "not_found";

/**
 * What every kit adapter offers on both backends: the Sharing storage adapter and
 * `initializeResource`, to call after inserting the application's resource row. Transaction-bound
 * lifecycle work (`withLifecycleTransaction`, `initializeResourceInTransaction`, deletion and move)
 * has dialect-specific transaction types: use `createPostgresBetterAuthSharing()` from
 * `@rolebook/better-auth/postgres` or `createSqliteBetterAuthSharing()` from
 * `@rolebook/better-auth/sqlite`, whose kits expose the backend's own adapter type.
 */
export interface RolebookResourceAdapter extends SharingAdapter {
	initializeResource(
		input: RolebookInitializeResourceInput,
	): Promise<RolebookInitializeResourceResult>;
}
