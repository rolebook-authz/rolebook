import type { AuthorizationDecision, BindInput, RolebookPolicy } from "@rolebook/core";
import type { Pool } from "pg";

export type KeyCodec = "text" | "uuid" | "int4" | "int8";
export type ColumnCodec =
	| KeyCodec
	| "boolean"
	| "jsonb"
	| "enum"
	| "numeric"
	| "date"
	| "timestamptz";
export interface QueryColumn {
	readonly name: string;
	readonly codec: ColumnCodec;
}
export interface QueryTable {
	readonly schema: string;
	readonly table: string;
	readonly tenant: QueryColumn;
}
export interface FactColumn {
	readonly fact: string;
	readonly value: QueryColumn;
	readonly present?: string;
	readonly as?: "id";
}
export interface ObservableColumn {
	readonly searchConfig?: { readonly schema: string; readonly name: string };
	readonly aggregates?: readonly ("sum" | "min" | "max")[];
	readonly name: string;
	readonly column: QueryColumn;
}
export interface SortPart {
	readonly column: string;
	readonly direction: "asc" | "desc";
	readonly nulls: "first" | "last";
}
export interface SortOrder {
	readonly name: string;
	readonly parts: readonly SortPart[];
	readonly cursorBytes?: 1024 | 2048 | 8192 | 65536;
}
export type EdgeEndpoint =
	| { readonly from: "actor"; readonly type: string }
	| { readonly from: "key" }
	| { readonly from: "column"; readonly column: QueryColumn };
export interface EdgeTerm {
	readonly column: QueryColumn;
	readonly values: readonly Exclude<Scalar, null>[];
}
export interface EdgeTime {
	readonly column: QueryColumn;
	readonly nullIsOpen?: true;
}
export interface RelationshipFact extends QueryTable {
	readonly fact: string;
	readonly left: QueryColumn;
	readonly leftValue: EdgeEndpoint;
	readonly right?: QueryColumn;
	readonly rightValue?: EdgeEndpoint;
	readonly terms?: readonly EdgeTerm[];
	readonly starts?: EdgeTime;
	readonly expires?: EdgeTime;
	readonly scalar?: { readonly column: QueryColumn; readonly as?: "id" };
	readonly coverage: "authoritative-table" | (QueryTable & { readonly ready: string });
}
export interface QuerySource extends QueryTable {
	readonly relationships?: readonly RelationshipFact[];
	readonly name: string;
	readonly revision: string;
	readonly key: QueryColumn;
	readonly type: string;
	readonly permission: string;
	readonly ancestors:
		| readonly { readonly type: string; readonly id: QueryColumn }[]
		| { readonly jsonb: string };
	readonly orders?: readonly SortOrder[];
	readonly facts: readonly FactColumn[];
	readonly observable: readonly ObservableColumn[];
}
export interface AuthorityTable extends QueryTable {
	readonly name: string;
	readonly columns: readonly QueryColumn[];
}
export type Scalar = string | boolean | null;
export type Term =
	| { readonly column: string; readonly equals: Scalar }
	| {
			readonly column: string;
			readonly op: "gt" | "gte" | "lt" | "lte";
			readonly value: Exclude<Scalar, null>;
	  };
export type AuthorityTerm =
	| Term
	| {
			readonly column: string;
			readonly op: "gt" | "gte" | "lt" | "lte";
			readonly at: "instant";
			readonly orNull?: true;
	  };
export interface ListContext {
	readonly tenant: string;
	readonly actor: { readonly type: string; readonly id: string };
	readonly session: string;
}
export interface QueryLease {
	readonly context: ListContext;
	readonly instantMicros: bigint;
	read(
		table: string,
		where: readonly AuthorityTerm[],
	): Promise<readonly Readonly<Record<string, unknown>>[]>;
}
export type ResolveAuthority = (lease: QueryLease) => Promise<{
	readonly policy: RolebookPolicy;
	readonly binding: BindInput;
}>;
export interface QueryOptions {
	readonly pool: Pool;
	readonly source: QuerySource;
	readonly authorityTables: readonly AuthorityTable[];
	readonly resolve: ResolveAuthority;
	readonly mode: "checked";
	readonly tenantSetting?: string;
	readonly cursorKey: Uint8Array;
	readonly scanBudget?: number;
}
export type ListErrorCode =
	| "SOURCE_INVALID"
	| "SOURCE_CHANGED"
	| "REQUEST_INVALID"
	| "CURSOR_INVALID"
	| "AUTHORITY_INVALID"
	| "RESOURCE_INVALID"
	| "LEASE_CLOSED"
	| "BUDGET_EXCEEDED"
	| "TRANSACTION_FAILED"
	| "PLAN_UNSUPPORTED";
export class ListError extends Error {
	constructor(readonly code: ListErrorCode) {
		super(code);
	}
}

export function requireSource(ok: unknown): asserts ok {
	if (!ok) throw new ListError("SOURCE_INVALID");
}

export interface ListQuery {
	readonly context: ListContext;
	readonly where?: readonly Term[];
}
export interface ListPageQuery extends ListQuery {
	readonly size: number;
	readonly after?: string;
	readonly order?: string;
}
export type ListPage =
	| { readonly keys: readonly string[]; readonly state: "end"; readonly cursor: null }
	| {
			readonly keys: readonly string[];
			readonly state: "more" | "incomplete";
			readonly cursor: string;
	  };
export interface QueryExecutor {
	page(q: ListPageQuery): Promise<ListPage>;
	count(q: ListQuery): Promise<bigint>;
	pageWithTotal(q: ListPageQuery): Promise<{ readonly page: ListPage; readonly total: bigint }>;
}
export interface PointExecutor extends QueryExecutor {
	checkKey(context: ListContext, key: string): Promise<AuthorizationDecision | null>;
}

export interface DatabaseOptions extends Omit<QueryOptions, "mode" | "scanBudget"> {
	readonly mode: "database";
	readonly strategy: "domain" | "occurring" | "auto";
	readonly equalityFacts?: readonly string[];
}
