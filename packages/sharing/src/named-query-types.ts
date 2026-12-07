/**
 * Public shapes of named authorized queries (ROLEBOOK-69). They are declared once here and
 * re-exported, as types only, from each first-party driver root; `@rolebook/sharing` itself does not
 * export them from its root.
 */
import type { ResourceRef } from "@rolebook/core";
import type { AuthorityRevision } from "./decision-metadata.js";
import type { ResourceKey, TenantPrincipal } from "./types.js";

/** The registered SQL value type of a source column. Every column may be nullable. */
export type ColumnType = "integer" | "string" | "boolean";

export type QueryFilterOperator = "eq" | "in" | "gt" | "gte" | "lt" | "lte" | "isNull";

/** One registered filter: a trusted column the caller may select by the filter's name. */
export interface FilterColumn {
	readonly column: string;
	readonly type: ColumnType;
	/** Unique and non-empty. Range operators are invalid for `boolean`. */
	readonly operators: readonly QueryFilterOperator[];
	/**
	 * Attests that observing this column through filtering is permitted to every subject who may
	 * invoke the query and receive this action's resources. Filtering can infer a hidden value.
	 */
	readonly disclosable: true;
}

/** The one declared sort. Resource IDs always break ties in ascending binary order. */
export interface QuerySort {
	readonly column: string;
	readonly type: ColumnType;
	readonly direction: "asc" | "desc";
	readonly nulls: "first" | "last";
	/** Attests that the sort order may be observed, like `FilterColumn.disclosable`. */
	readonly disclosable: true;
}

/** One trusted, server-registered named query over the adapter's own resource table. */
export interface QueryDefinition {
	readonly name: string;
	readonly version: string;
	readonly resourceType: string;
	readonly action: string;
	readonly schemaVersion: string;
	readonly table: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly filters: Readonly<Record<string, FilterColumn>>;
	readonly sort: QuerySort;
}

export type QueryScalar = string | number | boolean;

/** One conjunctive predicate. `isNull` takes a boolean; `in` takes 1 to 32 distinct values. */
export type QueryPredicate =
	| {
			readonly field: string;
			readonly op: "eq" | "gt" | "gte" | "lt" | "lte";
			readonly value: QueryScalar;
	  }
	| { readonly field: string; readonly op: "in"; readonly value: readonly QueryScalar[] }
	| { readonly field: string; readonly op: "isNull"; readonly value: boolean };

export interface QueryRequest {
	readonly name: string;
	readonly filters?: readonly QueryPredicate[];
	/** Integer 1 to 100. Defaults to 25. */
	readonly limit?: number;
	readonly cursor?: string;
}

export type QueryErrorCode =
	| "INVALID_REQUEST"
	| "INVALID_CURSOR"
	| "CURSOR_STALE_RESTART"
	| "QUERY_UNAVAILABLE";

export type QueryResult =
	| {
			readonly ok: true;
			readonly page: {
				readonly items: readonly ResourceKey[];
				readonly nextCursor?: string;
				readonly exhausted: boolean;
				readonly completion: "complete" | "budget_limited";
				/** Database evaluation time of the page, epoch milliseconds. */
				readonly evaluatedAt: number;
				readonly queryVersion: string;
				readonly schemaVersion: string;
				readonly consistency: "local-snapshot";
				readonly traversal: "live";
			};
	  }
	| { readonly ok: false; readonly code: QueryErrorCode };

/** The trusted server binding of one tenant query facade. */
export interface QueryTenantBinding {
	readonly tenantId: string;
	readonly actor: ResourceRef;
	/** Trusted plain JSON within Core's context bounds. Defaults to `{}`. */
	readonly context?: Readonly<Record<string, unknown>>;
	/** Trusted session or authority incarnation, 1 to 128 UTF-16 units. Never returned. */
	readonly sessionBinding: string;
}

export interface TenantAuthorizedQueries {
	/** Never throws for an operational failure: every failure is a coded result. */
	query(request: QueryRequest): Promise<QueryResult>;
}

export interface AuthorizedQueries {
	/** Captures the binding synchronously; throws `QueryConfigurationError` when it is invalid. */
	forTenant(binding: QueryTenantBinding): TenantAuthorizedQueries;
	/** Rejects new requests and drains owned pages within 1000 ms, else `QueryCloseError`. */
	close(): Promise<void>;
}

/** What a query identity resolver returns: the existing complete local projection contract. */
export interface QueryPrincipalResolution {
	readonly principal: TenantPrincipal;
	readonly authority: "complete-local-projection";
	readonly expiryDependencies: readonly string[];
	readonly revisions: readonly AuthorityRevision[];
}

/**
 * Resolves the actor inside the page transaction. `executor` is the driver's transaction executor;
 * `evaluatedAt` is the page's captured database time (ISO 8601 UTC, milliseconds), which the
 * resolver must use for every expiry it filters.
 */
export interface QueryIdentityResolver<TExecutor = unknown> {
	resolveQueryPrincipalInTransaction(input: {
		readonly executor: TExecutor;
		readonly tenantId: string;
		readonly subject: ResourceRef;
		readonly evaluatedAt: string;
	}): Promise<QueryPrincipalResolution>;
}
