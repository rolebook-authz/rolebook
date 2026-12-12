import type {
	DatabaseOptions,
	ListPageQuery,
	ListQuery,
	ObservableColumn,
	PointExecutor,
	QueryColumn,
	QueryOptions,
	QueryTable,
	Scalar,
	SortOrder,
	Term,
} from "./types.js";

export type Aggregate = "sum" | "min" | "max";
export type { ObservableColumn } from "./types.js";
export interface Dimension extends QueryTable {
	readonly name: string;
	readonly key: QueryColumn;
	readonly from: string;
	readonly observable: readonly ObservableColumn[];
}
type Disclosures = {
	readonly dimensions: readonly Dimension[];
	readonly selectCursorBytes?: NonNullable<SortOrder["cursorBytes"]>;
};
type DatabaseSelect = DatabaseOptions & Disclosures;
type CheckedSelect = QueryOptions & Disclosures;
export type SelectOptions =
	| (DatabaseSelect & { readonly scanBudget?: never })
	| (CheckedSelect & { readonly strategy?: never; readonly equalityFacts?: never });
export type CapturedOptions = Required<DatabaseSelect | CheckedSelect>;
type Entry<S extends string, O extends ObservableColumn> = O extends ObservableColumn
	? { field: `${S}.${O["name"]}`; col: O }
	: never;
type DimEntry<D extends Dimension> = D extends Dimension
	? Entry<D["name"], D["observable"][number]>
	: never;
export type Registry<O extends SelectOptions> =
	| Entry<"root", O["source"]["observable"][number]>
	| DimEntry<O["dimensions"][number]>;
type ColEntry = { field: string; col: ObservableColumn };
type CodecOf<R extends ColEntry, F> = R extends ColEntry
	? F extends R["field"]
		? R["col"]["column"]["codec"]
		: never
	: never;
type Wire<C> = C extends "boolean" ? boolean : string;
type AllowedAgg<R extends ColEntry> = R extends ColEntry
	? R["col"] extends { readonly aggregates: readonly (infer A extends string)[] }
		? `${A}:${R["field"]}`
		: never
	: never;
type Expr<R extends ColEntry> = R["field"] | "rank" | "count" | AllowedAgg<R>;
// Distribute over expression unions too (e.g. a variable choosing rank or a field).
type Result<R extends ColEntry, E> = E extends "count"
	? bigint
	: E extends "rank"
		? number
		: E extends R["field"]
			? Wire<CodecOf<R, E>> | null
			: string | null;
export type SelectRow<R extends ColEntry, P> = { readonly [K in keyof P]: Result<R, P[K]> };
export type SelectPage<T> = { readonly rows: readonly T[] } & (
	| { readonly state: "end"; readonly cursor: null }
	| { readonly state: "more"; readonly cursor: string }
);
export type AggregateResult<T> = {
	readonly rows: readonly T[];
	readonly state: "end" | "truncated";
};
export type ProjectedPage<T> = { readonly rows: readonly T[] } & (
	| { readonly state: "end"; readonly cursor: null }
	| { readonly state: "more" | "incomplete"; readonly cursor: string }
);
type SelectTerm<F> =
	| { readonly column: F; readonly equals: Scalar }
	| {
			readonly column: F;
			readonly op: "gt" | "gte" | "lt" | "lte" | "prefix" | "substring";
			readonly value: string;
	  }
	| { readonly column: F; readonly op: "isNull" | "isNotNull" };
type RootName<F> = F extends `root.${infer N}` ? N : never;
type RootQuery<R extends ColEntry> = Omit<ListQuery, "where"> & {
	readonly where?: readonly (Term & { readonly column: RootName<R["field"]> })[];
};
type SearchField<R extends ColEntry> = Extract<
	R,
	{ col: { readonly searchConfig: { readonly name: string } } }
>["field"];
type Shape<R extends ColEntry, P, E extends string> = {
	readonly project: P;
	readonly where?: readonly SelectTerm<R["field"]>[];
	readonly search?: { readonly field: SearchField<R>; readonly text: string };
	readonly order?: readonly {
		readonly field: E;
		readonly direction: "asc" | "desc";
		readonly nulls: "first" | "last";
	}[];
	readonly limit?: number;
};
export interface TypedSelect<R extends ColEntry> extends PointExecutor {
	select<const P extends Readonly<Record<string, R["field"] | "rank">>>(
		q: RootQuery<R>,
		shape: Shape<R, P, R["field"] | "rank"> & { readonly after?: string; readonly group?: never },
	): Promise<SelectPage<SelectRow<R, P>>>;
	aggregate<const P extends Readonly<Record<string, Exclude<Expr<R>, "rank">>>>(
		q: RootQuery<R>,
		shape: Shape<R, P, Exclude<Expr<R>, "rank">> & {
			readonly group: readonly R["field"][];
			readonly after?: never;
		},
	): Promise<AggregateResult<SelectRow<R, P>>>;
}
export interface CheckedProjection<R extends ColEntry> extends PointExecutor {
	projectPage<const P extends Readonly<Record<string, R["field"]>>>(
		q: Omit<ListPageQuery, "where"> & RootQuery<R>,
		project: P,
	): Promise<ProjectedPage<SelectRow<R, P>>>;
}
