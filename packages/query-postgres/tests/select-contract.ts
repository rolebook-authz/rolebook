import { registerQuerySource as register, type SelectOptions } from "../src/index.js";
import type { ListContext, QueryOptions } from "../src/types.js";

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
declare function exact<_T extends true>(): void;

// Compile only. Exercise inference through registration, without supplying registry generics.
export async function contract(base: QueryOptions, context: ListContext) {
	const source = {
		...base.source,
		observable: [
			{ name: "flag", column: { name: "flag", codec: "boolean" } },
			{ name: "created", column: { name: "created", codec: "timestamptz" }, aggregates: ["min"] },
			{ name: "amount", column: { name: "amount", codec: "numeric" }, aggregates: ["sum"] },
			{ name: "title", column: { name: "title", codec: "text" } },
			{ name: "owner", column: { name: "owner", codec: "int8" } },
		],
	} as const;
	const common = {
		pool: base.pool,
		resolve: base.resolve,
		cursorKey: base.cursorKey,
		authorityTables: [],
		source,
	};
	const budgeted = {
		...common,
		mode: "database",
		strategy: "auto",
		dimensions: [],
		scanBudget: 5,
	} as const;
	// @ts-expect-error a scan budget only applies to checked mode
	register(budgeted);
	const strategy = { ...common, mode: "checked", dimensions: [], strategy: "auto" } as const;
	const facts = { ...common, mode: "checked", dimensions: [], equalityFacts: [] } as const;
	// @ts-expect-error strategies require database mode
	register(strategy);
	// @ts-expect-error equality facts require database mode
	register(facts);
	const db = await register({
		...common,
		mode: "database",
		strategy: "auto",
		dimensions: [
			{
				schema: "app",
				table: "people",
				tenant: source.tenant,
				key: { name: "id", codec: "int8" },
				name: "people",
				from: "owner",
				observable: [
					{ name: "flag", column: { name: "born", codec: "date" }, aggregates: ["max"] },
					{
						name: "title",
						column: { name: "name", codec: "text" },
						searchConfig: { schema: "pg_catalog", name: "simple" },
					},
				],
			},
			{
				schema: "app",
				table: "staff",
				tenant: source.tenant,
				key: { name: "id", codec: "int8" },
				name: "staff",
				from: "owner",
				observable: [{ name: "flag", column: { name: "on_call", codec: "boolean" } }],
			},
		],
	});
	const q = { context };
	const page = await db.select(
		{ context, where: [{ column: "flag", equals: true }] },
		{
			project: {
				active: "root.flag",
				time: "root.created",
				money: "root.amount",
				date: "people.flag",
				staffed: "staff.flag",
				score: "rank",
			},
			search: { field: "people.title", text: "hello" },
			where: [{ column: "staff.flag", op: "isNull" }],
		},
	);
	exact<
		Equal<
			(typeof page.rows)[number],
			{
				readonly active: boolean | null;
				readonly time: string | null;
				readonly money: string | null;
				readonly date: string | null;
				readonly staffed: boolean | null;
				readonly score: number;
			}
		>
	>();
	for (const row of page.rows) {
		// @ts-expect-error immutable aliases
		row.active = true;
	}
	const grouped = await db.aggregate(q, {
		project: {
			flag: "staff.flag",
			n: "count",
			first: "min:root.created",
			total: "sum:root.amount",
			last: "max:people.flag",
		},
		group: ["staff.flag"],
	});
	exact<
		Equal<
			(typeof grouped.rows)[number],
			{
				readonly flag: boolean | null;
				readonly n: bigint;
				readonly first: string | null;
				readonly total: string | null;
				readonly last: string | null;
			}
		>
	>();
	exact<Equal<typeof grouped.state, "end" | "truncated">>();
	// @ts-expect-error aggregates expose truncation but have no continuation
	void grouped.cursor;
	// @ts-expect-error the result envelope is immutable
	grouped.state = "end";
	// @ts-expect-error the result array is immutable
	grouped.rows.pop();
	const metric = context.session ? "count" : "sum:root.amount";
	const dynamic = await db.aggregate(q, { project: { metric }, group: [] });
	exact<Equal<(typeof dynamic.rows)[number]["metric"], bigint | string | null>>();
	// @ts-expect-error no unknown namespaces
	db.select(q, { project: { a: "foreign.flag" } });
	// @ts-expect-error no cross-product of namespaces and fields
	db.select(q, { project: { a: "staff.title" } });
	// @ts-expect-error disclosure belongs to people.title alone
	db.select(q, { project: { a: "root.flag" }, search: { field: "root.title", text: "a" } });
	db.select(
		// @ts-expect-error root universe uses unqualified root names
		{ context, where: [{ column: "people.flag", equals: null }] },
		{ project: { a: "root.flag" } },
	);
	db.select(q, {
		project: { a: "root.flag" },
		// @ts-expect-error hidden order
		order: [{ field: "root.private", direction: "asc", nulls: "last" }],
	});
	// @ts-expect-error hidden where
	db.select(q, { project: { a: "root.flag" }, where: [{ column: "staff.title", equals: null }] });
	// @ts-expect-error count is aggregate only
	db.select(q, { project: { a: "count" } });
	// @ts-expect-error min was not registered on amount
	db.aggregate(q, { project: { a: "min:root.amount" }, group: [] });
	// @ts-expect-error max was not registered on staff.flag
	db.aggregate(q, { project: { a: "max:staff.flag" }, group: [] });
	// @ts-expect-error rank cannot be aggregated
	db.aggregate(q, { project: { a: "rank" }, group: [] });
	// @ts-expect-error group by fields only
	db.aggregate(q, { project: { a: "count" }, group: ["count"] });
	// @ts-expect-error no aggregate cursors
	db.aggregate(q, { project: { a: "count" }, group: [], after: "cursor" });
	// @ts-expect-error checked only
	db.projectPage({ ...q, size: 1 }, { flag: "root.flag" });
	const literal = { ...common, mode: "checked", dimensions: [] } as const satisfies SelectOptions;
	const checked = await register(literal);
	const projected = await checked.projectPage({ ...q, size: 1 }, { renamed: "root.flag" });
	exact<Equal<(typeof projected.rows)[number], { readonly renamed: boolean | null }>>();
	exact<Equal<typeof projected.state, "more" | "incomplete" | "end">>();
	// @ts-expect-error checked has no select
	checked.select(q, { project: { flag: "root.flag" } });
	// @ts-expect-error checked has no aggregate
	checked.aggregate(q, { project: { a: "count" }, group: [] });
	// @ts-expect-error no rank on checked page
	checked.projectPage({ ...q, size: 1 }, { score: "rank" });
	// @ts-expect-error empty dimensions
	checked.projectPage({ ...q, size: 1 }, { flag: "people.flag" });
	// @ts-expect-error selectCursorBytes requires dimensions
	register({ ...common, mode: "checked", selectCursorBytes: 1024 });
	const plain = await register(base);
	// @ts-expect-error plain has no projection
	plain.projectPage({ ...q, size: 1 }, { flag: "root.flag" });
}
