/**
 * The public option types of the `single` and `membership-table` kits (types only, no runtime).
 *
 * The single source of these shapes: `tenancy-options.ts` re-exports them for its capture, and the
 * root entry exports them under their public names. This module imports no
 * membership module, so no public declaration reaches one.
 */
import type { BetterAuthSharingResources, CreateBetterAuthSharingOptions } from "./factory.js";
import type { BunSqliteRawDatabase } from "./sqlite-file.js";
import type {
	PostgresSqlExecutor,
	PostgresTableDescriptor,
	SqliteTableDescriptor,
} from "./storage-types.js";
import type { RolebookLifecycleHooks } from "./tenancy-lifecycle-types.js";

/** An exact, time-independent equality check on one column. */
export type BetterAuthTenancyCheck = Readonly<{ column: string; equals: string | boolean }>;
/** Optional user evidence: an account incarnation column and an eligibility check. */
export type BetterAuthTenancyUser = Readonly<{
	incarnation?: string;
	eligibility?: BetterAuthTenancyCheck;
}>;
/** One pinned tenant. */
export type BetterAuthSingleTenancy = Readonly<{
	mode: "single";
	tenantId: string;
	user?: BetterAuthTenancyUser;
	activation?: string;
	lifecycle?: RolebookLifecycleHooks;
	runtimeRole?: string;
	membership?: never;
}>;
/** An application membership relation. `schema` is PostgreSQL only. */
export type BetterAuthMembershipTableTenancy = Readonly<{
	mode: "membership-table";
	tenantId?: never;
	user?: BetterAuthTenancyUser;
	activation?: string;
	lifecycle?: RolebookLifecycleHooks;
	runtimeRole?: string;
	membership: Readonly<{
		schema?: string;
		table: string;
		tenant: string;
		subject: string;
		tenure: string;
		eligibility?: BetterAuthTenancyCheck;
	}>;
}>;
/** An application membership relation on SQLite: always `main`, so no `schema`. */
export type BetterAuthSqliteMembershipTableTenancy = Readonly<{
	mode: "membership-table";
	tenantId?: never;
	user?: BetterAuthTenancyUser;
	activation?: string;
	lifecycle?: RolebookLifecycleHooks;
	runtimeRole?: never;
	membership: Readonly<{
		schema?: never;
		table: string;
		tenant: string;
		subject: string;
		tenure: string;
		eligibility?: BetterAuthTenancyCheck;
	}>;
}>;
/** The three ledger relations. `schema` is PostgreSQL only. */
export type BetterAuthMembershipLedger = Readonly<{
	schema?: string;
	deployment: string;
	families: string;
	bindings: string;
}>;
/** The Better Auth names a bound kit may override: only the user's. */
export type BetterAuthBoundTables = Readonly<{
	schema?: string;
	user?: string;
	fields?: Readonly<{
		userId?: string;
		userEmail?: string;
		userEmailVerified?: string;
		userName?: string;
	}>;
}>;
/** A bound kit's resource configurations: inherited access is not available. */
export type BetterAuthBoundResources<TResources extends BetterAuthSharingResources> = {
	readonly [K in keyof TResources]: TResources[K] & { readonly inheritance?: never };
};

/** A bound PostgreSQL kit: an explicit user schema and one Sharing schema. */
export type CreatePostgresTenancyBetterAuthSharingOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = Pick<
	CreateBetterAuthSharingOptions<TResources>,
	| "invitationTokens"
	| "listingCursorKey"
	| "inspection"
	| "maxBodyBytes"
	| "onInternalError"
	| "sharingOptions"
> &
	Readonly<{
		definition: Readonly<{
			policy: CreateBetterAuthSharingOptions<TResources>["definition"]["policy"];
			resources: BetterAuthBoundResources<TResources>;
		}>;
		tenancy: BetterAuthSingleTenancy | BetterAuthMembershipTableTenancy;
		deploymentId: string;
		ledger: BetterAuthMembershipLedger;
		catalog: { readonly sharingSchema: string };
		storage: Readonly<{
			dialect: "postgres";
			pool: object;
			executor: PostgresSqlExecutor;
			policyStore?: never;
			database?: never;
			maxConnections?: never;
		}>;
		descriptors: { readonly [K in keyof TResources]: PostgresTableDescriptor };
		betterAuthTables: BetterAuthBoundTables & { readonly schema: string };
		teams?: never;
		delegated?: never;
		mapWorkspaceAssignments?: never;
	}>;

/** A bound SQLite kit: durable `main` only, `catalog: {}`. */
export type CreateSqliteTenancyBetterAuthSharingOptions<
	TResources extends BetterAuthSharingResources = BetterAuthSharingResources,
> = Pick<
	CreateBetterAuthSharingOptions<TResources>,
	| "invitationTokens"
	| "listingCursorKey"
	| "inspection"
	| "maxBodyBytes"
	| "onInternalError"
	| "sharingOptions"
> &
	Readonly<{
		definition: Readonly<{
			policy: CreateBetterAuthSharingOptions<TResources>["definition"]["policy"];
			resources: BetterAuthBoundResources<TResources>;
		}>;
		tenancy: (BetterAuthSingleTenancy | BetterAuthSqliteMembershipTableTenancy) & {
			runtimeRole?: never;
		};
		deploymentId: string;
		ledger: Readonly<Omit<BetterAuthMembershipLedger, "schema"> & { schema?: never }>;
		catalog: { readonly sharingSchema?: never };
		storage: Readonly<{
			dialect: "sqlite";
			database: BunSqliteRawDatabase;
			pool?: never;
			executor?: never;
			policyStore?: never;
			maxConnections?: number;
		}>;
		descriptors: {
			readonly [K in keyof TResources]: SqliteTableDescriptor & {
				readonly tenantSqlType?: never;
				readonly resourceSqlType?: never;
			};
		};
		betterAuthTables?: Readonly<Omit<BetterAuthBoundTables, "schema"> & { schema?: never }>;
		teams?: never;
		delegated?: never;
		mapWorkspaceAssignments?: never;
	}>;

/** The organization arm: the default, with no binding field. */
export type Organization = Readonly<{
	tenancy?: {
		readonly mode: "organization";
		activation?: never;
		runtimeRole?: never;
		lifecycle?: never;
	};
	deploymentId?: never;
	ledger?: never;
	catalog?: never;
}>;

// The internal names the option capture uses, by identity with the public ones.
export type Check = BetterAuthTenancyCheck;
export type User = BetterAuthTenancyUser;
export type Single = BetterAuthSingleTenancy;
export type Table = BetterAuthMembershipTableTenancy;
export type SqliteTable = BetterAuthSqliteMembershipTableTenancy;
export type Ledger = BetterAuthMembershipLedger;
export type BoundBetterAuthTables = BetterAuthBoundTables;
export type BoundResources<R extends BetterAuthSharingResources> = BetterAuthBoundResources<R>;
export type PostgresBoundOptions<R extends BetterAuthSharingResources> =
	CreatePostgresTenancyBetterAuthSharingOptions<R>;
export type SqliteBoundOptions<R extends BetterAuthSharingResources> =
	CreateSqliteTenancyBetterAuthSharingOptions<R>;
/** The bound arm of dialect `D`: its tenancy, ledger and catalog fields. */
export type Bound<D extends "postgres" | "sqlite"> = Pick<
	D extends "postgres"
		? CreatePostgresTenancyBetterAuthSharingOptions
		: CreateSqliteTenancyBetterAuthSharingOptions,
	| "tenancy"
	| "deploymentId"
	| "ledger"
	| "catalog"
	| "teams"
	| "delegated"
	| "mapWorkspaceAssignments"
>;
