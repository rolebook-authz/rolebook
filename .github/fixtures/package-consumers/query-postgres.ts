import type { AuthorizationDecision } from "@rolebook/core";
import {
	registerQuerySource,
	type AggregateResult,
	type CheckedProjection,
	type DatabaseOptions,
	type EdgeEndpoint,
	type EdgeTerm,
	type EdgeTime,
	type RelationshipFact,
	type ListContext,
	type ListPage,
	type PointExecutor,
	type QueryExecutor,
	type QueryOptions,
	type Registry,
	type ProjectedPage,
	type SelectOptions,
	type SelectPage,
	type SelectRow,
	type TypedSelect,
} from "@rolebook/query-postgres";
import { Pool } from "pg";

// Existing list adapters need no point method.
const adapter: QueryExecutor = {
	async page() {
		return { keys: [], state: "end", cursor: null };
	},
	async count() {
		return 0n;
	},
	async pageWithTotal(q) {
		return { page: await this.page(q), total: await this.count(q) };
	},
};
declare const options: Omit<QueryOptions, "pool">, context: ListContext;
const executor: PointExecutor = await registerQuerySource({ ...options, pool: new Pool() });
const decision: AuthorizationDecision | null = await executor.checkKey(context, "42");
const page: ListPage = await executor.page({ context, size: 1 });
if (page.state !== "end") {
	const { total } = await executor.pageWithTotal({ context, size: 10, after: page.cursor });
	const count: bigint = total;
	void count;
}
// @ts-expect-error a list-only adapter has no point capability
adapter.checkKey(context, "42");
// @ts-expect-error decoded positions are private
executor.page({ context, size: 1, after: { key: "42", values: [] } });
// @ts-expect-error count never takes an order
executor.count({ context, order: "newest" });
// @ts-expect-error keys are immutable
page.keys.push("extra");
// @ts-expect-error database strategy is required
registerQuerySource({ ...options, pool: new Pool(), mode: "database" });
void decision;

declare const database: DatabaseOptions;
for (const strategy of ["auto", "domain", "occurring"] as const) {
	const db: PointExecutor = await registerQuerySource({
		...database,
		strategy,
		equalityFacts: ["ownerId"],
	});
	const n: bigint = await db.count({ context });
	void n;
}
// @ts-expect-error database execution has no scan budget
registerQuerySource({ ...database, scanBudget: 1 });
// @ts-expect-error no implicit fallback
registerQuerySource({ ...database, strategy: "checked" });

const actor: EdgeEndpoint = { from: "actor", type: "user" };
const term: EdgeTerm = { column: { name: "status", codec: "text" }, values: ["active"] };
const expires: EdgeTime = { column: { name: "expires", codec: "timestamptz" }, nullIsOpen: true };
const link: RelationshipFact = {
	schema: "app",
	table: "contacts",
	tenant: database.source.tenant,
	fact: "linked",
	left: { name: "viewer", codec: "int8" },
	leftValue: actor,
	right: { name: "contact", codec: "int8" },
	rightValue: { from: "column", column: { name: "person", codec: "int8" } },
	terms: [term],
	expires,
	coverage: "authoritative-table",
};
const role = {
	...link,
	fact: "memberRole",
	scalar: { column: { name: "role", codec: "text" } },
} as const satisfies RelationshipFact;
const parent = {
	schema: "app",
	table: "people",
	tenant: database.source.tenant,
	left: { name: "id", codec: "int8" },
	leftValue: { from: "column", column: { name: "person", codec: "int8" } },
	fact: "manager",
	scalar: { column: { name: "manager_id", codec: "int8" }, as: "id" },
	coverage: "authoritative-table",
} as const satisfies RelationshipFact;
const registered = {
	...database,
	source: {
		...database.source,
		relationships: [link, role, parent],
		observable: [
			{ name: "active", column: { name: "active", codec: "boolean" } },
			{ name: "amount", column: { name: "amount", codec: "numeric" }, aggregates: ["sum"] },
			{
				name: "title",
				column: { name: "title", codec: "text" },
				searchConfig: { schema: "pg_catalog", name: "english" },
			},
			{ name: "author", column: { name: "person", codec: "int8" } },
		],
	},
	dimensions: [
		{
			name: "people",
			schema: "app",
			table: "people",
			tenant: database.source.tenant,
			key: { name: "id", codec: "int8" },
			from: "author",
			observable: [{ name: "name", column: { name: "label", codec: "text" } }],
		},
	],
} as const satisfies SelectOptions;
type Fields = Registry<typeof registered>;
const feed = (await registerQuerySource(registered)) satisfies TypedSelect<Fields>;
const point: AuthorizationDecision | null = await feed.checkKey(context, "42");
void point;
// @ts-expect-error relationship facts are private
feed.select({ context }, { project: { private: "root.linked" } });
// @ts-expect-error scalar outputs are not registered fields
feed.select({ context }, { project: { private: "root.memberRole" } });
feed.select(
	// @ts-expect-error a lookup does not disclose its output for filtering
	{ context, where: [{ column: "manager", equals: "1" }] },
	{ project: { name: "people.name" } },
);
type FeedRow = SelectRow<Fields, { name: "people.name"; visible: "root.active"; score: "rank" }>;
const results = (await feed.select(
	{ context },
	{
		project: { name: "people.name", visible: "root.active", score: "rank" },
		search: { field: "root.title", text: "run" },
	},
)) satisfies SelectPage<FeedRow>;
for (const row of results.rows) {
	const entry: readonly [string | null, boolean | null, number] = [
		row.name,
		row.visible,
		row.score,
	];
	void entry;
	// @ts-expect-error projected aliases are readonly
	row.name = "changed";
}
const totals = (await feed.aggregate(
	{ context },
	{ project: { total: "count", sum: "sum:root.amount" }, group: [] },
)) satisfies AggregateResult<SelectRow<Fields, { total: "count"; sum: "sum:root.amount" }>>;
for (const row of totals.rows) {
	const entry: readonly [bigint, string | null] = [row.total, row.sum];
	void entry;
}
// @ts-expect-error no disclosure for people.secret
feed.select({ context }, { project: { name: "people.secret" } });
feed.select(
	{ context },
	// @ts-expect-error no search configuration
	{ project: { id: "root.active" }, search: { field: "people.name", text: "run" } },
);
// @ts-expect-error no min disclosure
feed.aggregate({ context }, { project: { low: "min:root.amount" }, group: [] });
const invalid = { ...registered, scanBudget: 1 };
// @ts-expect-error variables cannot fall through to a plain overload
registerQuerySource(invalid);
const checkedInput = {
	...options,
	pool: new Pool(),
	source: registered.source,
	mode: "checked",
	dimensions: registered.dimensions,
} as const;
const projection = (await registerQuerySource(checkedInput)) satisfies CheckedProjection<
	Registry<typeof checkedInput>
>;
const projected: ProjectedPage<{ readonly flag: boolean | null }> = await projection.projectPage(
	{ context, size: 1 },
	{ flag: "root.active" },
);
void projected;
const checkedPoint: AuthorizationDecision | null = await projection.checkKey(context, "42");
const labels: ProjectedPage<{ readonly label: string | null }> = await projection.projectPage(
	{ context, size: 1 },
	{ label: "people.name" },
);
void [checkedPoint, labels];
// @ts-expect-error private lookup column
projection.projectPage({ context, size: 1 }, { raw: "root.role" });

// Declaration emit must also work when the registration loses literal precision.
const wideDatabase: SelectOptions = registered;
const wideChecked: SelectOptions = checkedInput;
export const databaseExecutor = await registerQuerySource(wideDatabase);
export const checkedExecutor = await registerQuerySource(wideChecked);
// @ts-expect-error no checked select
projection.select({ context }, { project: { flag: "root.active" } });
const mixed = { ...checkedInput, strategy: "domain" } as const;
// @ts-expect-error no strategy on checked projection
registerQuerySource(mixed);
