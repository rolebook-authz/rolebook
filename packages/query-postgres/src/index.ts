import { pointMethod, exact, page, type CheckedPage } from "./checked.js";
import { cursorFor } from "./cursor.js";
import { selection } from "./database.js";
import { resolvePlan } from "./domain.js";
import { registerExecutor } from "./lease.js";
import { capturePage, captureRequest, type Frontier } from "./request.js";
import { selectMethods } from "./select-execute.js";
import type { SelectOptions, TypedSelect, CheckedProjection, Registry } from "./select-types.js";
import type {
	DatabaseOptions,
	ListQuery,
	ListPage,
	ListPageQuery,
	PointExecutor,
	QueryOptions,
} from "./types.js";

export type {
	AggregateResult,
	CheckedProjection,
	Dimension,
	ProjectedPage,
	Registry,
	SelectOptions,
	SelectPage,
	SelectRow,
	TypedSelect,
} from "./select-types.js";
export { ListError } from "./types.js";
export type {
	AuthorityTable,
	AuthorityTerm,
	ColumnCodec,
	DatabaseOptions,
	EdgeEndpoint,
	EdgeTerm,
	EdgeTime,
	RelationshipFact,
	FactColumn,
	KeyCodec,
	ListContext,
	ListErrorCode,
	ListPage,
	ListPageQuery,
	ListQuery,
	ObservableColumn,
	PointExecutor,
	QueryColumn,
	QueryExecutor,
	QueryLease,
	QueryOptions,
	QuerySource,
	QueryTable,
	ResolveAuthority,
	Scalar,
	SortOrder,
	SortPart,
	Term,
} from "./types.js";

function sealed(result: CheckedPage, seal: (position: Frontier) => string): ListPage {
	if (result.state === "end") return result;
	return Object.freeze({ ...result, cursor: seal(result.cursor) });
}

type PlainRegistration = { readonly dimensions?: never; readonly selectCursorBytes?: never };
export function registerQuerySource<const O extends SelectOptions & { mode: "database" }>(
	options: O,
): Promise<TypedSelect<Registry<O>>>;
export function registerQuerySource<const O extends SelectOptions & { mode: "checked" }>(
	options: O,
): Promise<CheckedProjection<Registry<O>>>;
export function registerQuerySource(
	options: DatabaseOptions & PlainRegistration & { readonly scanBudget?: never },
): Promise<PointExecutor>;
export function registerQuerySource(
	options: QueryOptions &
		PlainRegistration & { readonly strategy?: never; readonly equalityFacts?: never },
): Promise<PointExecutor>;
export async function registerQuerySource(
	input: QueryOptions | DatabaseOptions,
): Promise<PointExecutor> {
	const run = await registerExecutor(input);
	const { source, major, options } = run;

	// Resolve auto before opening the token. No cursor can influence discovery
	// or the complete count, and pageWithTotal shares one set of decisions.
	async function list(input: ListPageQuery, total: boolean) {
		const captured = capturePage(source, major, input);
		return run(captured.context, async (snapshot) => {
			const resolved =
				options.mode === "database" ? resolvePlan(snapshot, options.strategy) : options;
			const { after, seal } = cursorFor(
				options,
				snapshot,
				captured,
				"strategy" in resolved ? resolved.strategy : undefined,
			);
			const request = Object.freeze({ ...captured.request, after });
			const finish = (page: CheckedPage, total = 0n) =>
				Object.freeze({ page: sealed(page, seal), total });
			if ("strategy" in resolved) {
				const query = await selection(snapshot, request, resolved);
				return finish(await query.page(), total ? await query.count() : 0n);
			}
			if (!total) return finish(await page(snapshot, request, resolved.scanBudget));
			const result = await exact(snapshot, request, resolved.scanBudget, true);
			return finish(result.page, result.total);
		});
	}
	return Object.freeze({
		checkKey: pointMethod(run),
		...("dimensions" in options ? selectMethods(run, options) : {}),
		async count(input: ListQuery) {
			const { context, request } = captureRequest(source, major, input, false);
			return run(context, async (snapshot) => {
				if (options.mode === "checked")
					return (await exact(snapshot, request, options.scanBudget, false)).total;
				return (
					await selection(snapshot, request, resolvePlan(snapshot, options.strategy))
				).count();
			});
		},
		async page(input: ListPageQuery) {
			const result = await list(input, false);
			return result.page;
		},
		async pageWithTotal(input: ListPageQuery) {
			return list(input, true);
		},
	});
}
