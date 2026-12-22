import {
	definePolicy,
	type BindInput,
	type PolicyCondition,
	type RolebookPolicy,
} from "@rolebook/core";
import type { Pool } from "pg";
import { checkInt4PolicyOperands } from "../src/axes.js";
import { exact, page as checkedPage, type CheckedPage } from "../src/checked.js";
import { selection } from "../src/database.js";
import { resolvePlan } from "../src/domain.js";
import { captureInt4Fact, type Int4NumberFact } from "../src/int4-proof.js";
import { registerInt4Checked, registerInt4Database } from "../src/lease.js";
import { captureRequest, type ListQuery, type PageQuery } from "../src/request.js";
import { lookup } from "../src/scan.js";
import { ListError, type DatabaseOptions, type QuerySource } from "../src/types.js";
import { col, options, simple } from "./fixtures.js";
import { context } from "./lease-fixtures.js";

export const extremes = [-2147483648, -1, 0, 1, 2, 10, 2147483647] as const;
export const orderedOps = [
	["lt", "lessThan", (a: number, b: number) => a < b],
	["le", "lessThanOrEqual", (a: number, b: number) => a <= b],
	["gt", "greaterThan", (a: number, b: number) => a > b],
	["ge", "greaterThanOrEqual", (a: number, b: number) => a >= b],
] as const;

export const levelFact = (values: readonly number[]): Int4NumberFact => ({
	fact: "level",
	value: { name: "level", codec: "int4" },
	as: "number",
	values,
});
export const inList = (values: readonly number[]) =>
	`level in (${values.map((v) => (v < 0 ? `'${v}'::int4` : v)).join(",")})`;

// Every other int4 input keeps the ordinary string mapping beside the number.
export const columns = `tenant text not null,doc int not null,project int not null,
 ref_id int,sort_tie int not null,primary key(tenant,doc)`;
export const int4Table = (values: readonly number[], table = "documents") =>
	`create table ${table}(${columns},level int4 not null constraint level_domain check(${inList(values)}))`;

export function int4Source(schema: string, table = "documents"): QuerySource {
	return {
		...simple(schema),
		table,
		key: col("doc", "int4"),
		ancestors: [{ type: "project", id: col("project", "int4") }],
		facts: [{ fact: "refId", value: col("ref_id", "int4"), as: "id" }],
		observable: [{ name: "sort_tie", column: col("sort_tie", "int4") }],
		orders: [
			{ name: "tied", parts: [{ column: "sort_tie", direction: "asc", nulls: "last" }] },
			{ name: "tied_desc", parts: [{ column: "sort_tie", direction: "desc", nulls: "last" }] },
		],
	};
}

type Rule = { effect: "allow" | "deny"; where?: PolicyCondition };
export function int4Authority(rules: readonly Rule[], project = "7") {
	const policy: RolebookPolicy = {
		resources: {
			document: { actions: ["read"], parent: "project" },
			project: { actions: ["read"] },
		},
		roles: {
			reader: {
				scope: "project",
				rules: rules.map((rule) => ({ permission: "document:read", ...rule })),
			},
		},
	};
	const binding: BindInput = {
		subject: context.actor,
		assignments: [
			{
				subject: context.actor,
				role: "reader",
				scope: { resource: { type: "project", id: project }, appliesTo: "descendants" },
			},
		],
		context: { limit: 1 },
	};
	return { policy, binding };
}

function frozen<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		Object.values(value).forEach(frozen);
		Object.freeze(value);
	}
	return value;
}

export interface Int4Fixture {
	readonly pool: Pool;
	readonly source: QuerySource;
	readonly fact: Int4NumberFact;
	readonly policy: RolebookPolicy;
	readonly binding: BindInput;
	readonly strategy?: DatabaseOptions["strategy"];
	readonly equalityFacts?: readonly string[];
}

// One immutable policy and binding for the whole fixture. The number is only
// supported by the finite plan, so never let a caller select another one.
export async function int4Harness(fixture: Int4Fixture) {
	const { pool, source, fact, strategy = "domain", equalityFacts = [] } = fixture;
	if (strategy !== "domain") throw new ListError("PLAN_UNSUPPORTED");
	const rawPolicy = frozen(structuredClone(fixture.policy));
	const binding = frozen(structuredClone(fixture.binding));
	const capturedFact = captureInt4Fact(fact, source);
	let policy: RolebookPolicy = rawPolicy;
	try {
		checkInt4PolicyOperands(rawPolicy, capturedFact);
		policy = definePolicy(rawPolicy as Parameters<typeof definePolicy>[0]);
	} catch (error) {
		if (!(error instanceof ListError && error.code === "PLAN_UNSUPPORTED")) throw error;
	}
	const common = { ...options(source), pool, resolve: async () => ({ policy, binding }) };
	const checkedRun = await registerInt4Checked(common, fact);
	const databaseRun = await registerInt4Database(
		{ ...common, mode: "database", strategy, equalityFacts },
		fact,
	);
	const { scanBudget } = checkedRun;
	const capture = (input: ListQuery, page: boolean) =>
		captureRequest(checkedRun.source, checkedRun.major, input, page);
	const point = (run: typeof checkedRun | typeof databaseRun) => (key: string) =>
		run(context, async (snapshot) => lookup(snapshot, key));
	const walk = (input: ListQuery, includePage: boolean) => {
		const { request } = capture(input, includePage);
		return checkedRun(input.context, async (snapshot) =>
			exact(snapshot, request, scanBudget, includePage),
		);
	};
	function query<T>(
		input: ListQuery,
		page: boolean,
		read: (query: Awaited<ReturnType<typeof selection>>) => Promise<T>,
	) {
		const { request } = capture(input, page);
		return databaseRun(input.context, async (snapshot) =>
			read(await selection(snapshot, request, resolvePlan(snapshot, strategy))),
		);
	}
	return Object.freeze({
		checkedRun,
		databaseRun,
		checked: Object.freeze({
			point: point(checkedRun),
			async page(input: PageQuery) {
				const { request } = capture(input, true);
				return checkedRun(input.context, async (snapshot) =>
					checkedPage(snapshot, request, scanBudget),
				);
			},
			count: async (input: ListQuery) => (await walk(input, false)).total,
			pageWithTotal: (input: PageQuery) => walk(input, true),
		}),
		database: Object.freeze({
			point: point(databaseRun),
			page: async (input: PageQuery) => query(input, true, (q) => q.page()),
			count: async (input: ListQuery) => query(input, false, (q) => q.count()),
			pageWithTotal: async (input: PageQuery) =>
				query(input, true, async (q) => ({ page: await q.page(), total: await q.count() })),
		}),
	});
}
export type Int4Harness = Awaited<ReturnType<typeof int4Harness>>;

export async function traverse(
	executor: Int4Harness["checked" | "database"],
	size: number,
	order?: string,
) {
	const keys: string[] = [];
	let after: PageQuery["after"] = null;
	do {
		const { page, total }: { page: CheckedPage; total: bigint } = await executor.pageWithTotal({
			context,
			size,
			after,
			...(order ? { order } : {}),
		});
		keys.push(...page.keys);
		if (page.state === "end" && total !== BigInt(keys.length)) throw Error("count mismatch");
		after = page.cursor;
	} while (after);
	return keys;
}
