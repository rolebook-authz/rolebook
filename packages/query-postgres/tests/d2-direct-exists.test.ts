import { expect, test } from "bun:test";
import {
	type AuthorizationDecision,
	createAuthorizer,
	type RolebookPolicy,
	trustedResource,
} from "@rolebook/core";
import type { Pool, PoolClient } from "pg";
import type { Axis } from "../src/axes.js";
import { enumerate, resolvePlan } from "../src/domain.js";
import {
	type ListContext,
	ListError,
	type PointExecutor,
	type QuerySource,
	registerQuerySource,
	type RelationshipFact,
} from "../src/index.js";
import { inverse, type Partition } from "../src/inverse.js";
import { registerDatabase, type Snapshot } from "../src/lease.js";
import { occurring } from "../src/occurring.js";
import { captureRequest } from "../src/request.js";
import type { DatabaseOptions, Scalar } from "../src/types.js";
import {
	type Actor,
	type BenchmarkRow,
	cleanupBenchmarkResources,
	createDirectExistsExecutor,
	type DirectExistsEvent,
	type DirectExistsFixture,
	explaining,
	isDataStatement,
	type Measurement,
	percentile,
	permission,
	type PlanEvidence,
	policy,
	renderDirectPositiveExists,
	type Scopes,
	seedSparseRelationshipFixture,
	stopReasons,
} from "./d2-direct-exists.js";
import { col } from "./fixtures.js";
import { instrument } from "./lease-fixtures.js";
import { type Fixture, postgres } from "./postgres.js";

type Rule = RolebookPolicy["roles"][string]["rules"][number];
const specialized = { specialized: true, reason: "direct_positive_exists" };

// ---- Synthetic partitions ----

const text = col("tenant");
const linked: RelationshipFact = {
	schema: "s",
	table: "edges",
	tenant: text,
	fact: "linked",
	left: col("l"),
	leftValue: { from: "actor", type: "user" },
	right: col("r"),
	rightValue: { from: "key" },
	coverage: "authoritative-table",
};
const scope = (name: string, depth: number, names: string[]): Axis => ({
	kind: "scope",
	depth,
	column: col(name),
	names,
});
const relationship: Axis = { kind: "relationship", names: [], fact: linked };

function synthetic(axes: Axis[], allow: (tuple: readonly string[]) => boolean) {
	let tuples: string[][] = [[]];
	for (const axis of axes) {
		const tags =
			axis.kind === "relationship"
				? ["false", "true"]
				: ["0", ...axis.names.map((_, i) => `${i + 1}`)];
		tuples = tuples.flatMap((tuple) => tags.map((tag) => [...tuple, tag]));
	}
	const plan = { axes, pairs: [] };
	const partition = {
		plan,
		classes: tuples.map((tuple) => ({ tuple, decision: { allowed: allow(tuple) } })),
	} satisfies Partition;
	const snapshot = {
		certified: true,
		context: { tenant: "a", actor: { type: "user", id: "u" }, session: "s" },
		source: {
			tenant: text,
			key: col("doc"),
			relationships: [linked],
		},
		admission: {
			storageCertified: true,
			scans: { '"s"."edges"': 'ONLY "s"."edges"' },
			enumTypes: { '"s"."edges"': {} },
		},
	};
	const resolved = { strategy: "domain", plan, dimensions: [], product: tuples.length };
	return { partition, snapshot, resolved };
}
type Synthetic = ReturnType<typeof synthetic>;

function render(input: { partition: unknown; snapshot: unknown; resolved: unknown }) {
	const events: DirectExistsEvent[] = [];
	const values: Scalar[] = ["a"];
	const sql = renderDirectPositiveExists(
		input.partition as Partition,
		{},
		values,
		input.snapshot as Snapshot,
		input.resolved as ReturnType<typeof resolvePlan>,
		(event) => {
			// The legacy renderer owns the bind vector from the start on refusal.
			if (!event.specialized) expect(values).toEqual(["a"]);
			events.push(event);
		},
	);
	return { sql, values, events };
}
const edgeSql =
	'EXISTS (SELECT 1 FROM ONLY "s"."edges" AS e0 WHERE (e0."tenant"::pg_catalog.text COLLATE pg_catalog."C") = (r."tenant"::pg_catalog.text COLLATE pg_catalog."C") AND (e0."l"::pg_catalog.text COLLATE pg_catalog."C") = ($2::pg_catalog.text COLLATE pg_catalog."C") AND (e0."r"::pg_catalog.text COLLATE pg_catalog."C") = (r."doc"::pg_catalog.text COLLATE pg_catalog."C"))';
const c = (sql: string) => `(${sql}::pg_catalog.text COLLATE pg_catalog."C")`;

test("a complete partition renders one EXISTS, factored exclusions and ordered binds", () => {
	const axes = [
		scope("project", 1, ["p1", "p2"]),
		scope("workspace", 2, ["w1", "w2"]),
		relationship,
	];
	const input = synthetic(axes, ([p, w, edge]) => p === "0" && w !== "0" && edge === "true");
	const { sql, values, events } = render(input);
	expect(events).toEqual([specialized]);
	expect(values).toEqual(["a", "u", "p1", "p2", "w1", "w2"]);
	expect(sql).toBe(
		`(${edgeSql} AND ${c('r."project"')} NOT IN (${c("$3")}, ${c("$4")}) AND ((${c('r."workspace"')} = ${c("$5")}) OR (${c('r."workspace"')} = ${c("$6")})))`,
	);
	// An exclusion that only some grants share stays inside those grants.
	const mixed = render(synthetic(axes.slice(1), ([w, edge]) => w !== "1" && edge === "true"));
	expect(mixed.events).toEqual([specialized]);
	expect(mixed.sql).toBe(
		`(${edgeSql} AND ((${c('r."workspace"')} NOT IN (${c("$3")}, ${c("$4")})) OR (${c('r."workspace"')} = ${c("$4")})))`,
	);
});

test("no scope axis and an axis without names need no scope binds", () => {
	const none = render(synthetic([relationship], ([edge]) => edge === "true"));
	expect(none).toEqual({ sql: `(${edgeSql})`, values: ["a", "u"], events: [specialized] });
	const empty = render(synthetic([scope("project", 1, []), relationship], (t) => t[1] === "true"));
	expect(empty).toEqual({
		sql: `(${edgeSql} AND ((TRUE)))`,
		values: ["a", "u"],
		events: [specialized],
	});
});

test("every provenance or completeness failure keeps the exact legacy SQL and binds", () => {
	const axes = () => [scope("project", 1, ["p1", "p2"]), relationship];
	const base = () => synthetic(axes(), ([p, edge]) => p !== "0" && edge === "true");
	expect(render(base()).events).toEqual([specialized]);
	const withTuple = (input: Synthetic, index: number, tuple: string[]) => {
		const classes = input.partition.classes.map((entry, i) =>
			i === index ? { ...entry, tuple } : entry,
		);
		return { ...input, partition: { ...input.partition, classes } };
	};
	// classes are [0,false] [0,true] [1,false] [1,true] [2,false] [2,true]
	const cases: [string, (input: Synthetic) => Parameters<typeof render>[0]][] = [
		[
			"strategy_not_domain",
			(i) => ({ ...i, resolved: { strategy: "occurring", plan: i.partition.plan } }),
		],
		[
			"plan_mismatch",
			(i) => ({ ...i, resolved: { ...i.resolved, plan: { axes: axes(), pairs: [] } } }),
		],
		["snapshot_not_certified", (i) => ({ ...i, snapshot: { ...i.snapshot, certified: false } })],
		[
			"storage_not_certified",
			(i) => ({
				...i,
				snapshot: {
					...i.snapshot,
					admission: { ...i.snapshot.admission, storageCertified: false },
				},
			}),
		],
		[
			"relationship_count",
			(i) => ({
				...i,
				snapshot: {
					...i.snapshot,
					source: { ...i.snapshot.source, relationships: [linked, { ...linked, fact: "other" }] },
				},
			}),
		],
		["product_mismatch", (i) => ({ ...i, resolved: { ...i.resolved, product: 4 } })],
		[
			"class_count",
			(i) => ({
				...i,
				partition: { ...i.partition, classes: i.partition.classes.slice(1) },
			}),
		],
		["scope_tag", (i) => withTuple(i, 0, ["3", "false"])],
		["scope_tag", (i) => withTuple(i, 0, ["00", "false"])],
		["scope_tag", (i) => withTuple(i, 0, ["-1", "false"])],
		["scope_tag", (i) => withTuple(i, 0, ["1.0", "false"])],
		["duplicate_tuple", (i) => withTuple(i, 0, ["0", "true"])],
		["duplicate_tuple", (i) => withTuple(i, 2, ["0", "false"])],
		["no_grants", () => synthetic(axes(), () => false)],
		["negative_grant", () => synthetic(axes(), ([p, edge]) => p === "1" && edge === "false")],
		["negative_grant", () => synthetic(axes(), ([p, edge]) => (p === "1") === (edge === "true"))],
	];
	for (const [reason, change] of cases) {
		const input = change(base());
		const legacy: Scalar[] = ["a"];
		const sql = inverse(input.partition as Partition, {}, legacy, input.snapshot as Snapshot);
		expect(render(input)).toEqual({
			sql,
			values: legacy,
			events: [{ specialized: false, reason }],
		});
	}
});

test("shapes the legacy renderer also refuses fall back before touching the binds", () => {
	const base = synthetic(
		[scope("project", 1, ["p1"]), relationship],
		([, edge]) => edge === "true",
	);
	const { partition, snapshot } = base;
	const swap = (tuple: (string | null)[]) => ({
		...partition,
		classes: partition.classes.map((entry, i) => (i === 1 ? { ...entry, tuple } : entry)),
	});
	const paired = {
		...partition.plan,
		pairs: [
			[
				{ fact: "a", value: text },
				{ fact: "b", value: text },
			],
		],
	};
	const foreign = {
		axes: [scope("project", 1, ["p1"]), { ...relationship, fact: { ...linked } }],
		pairs: [],
	};
	const unobserved = synthetic([scope("project", 1, ["p1"])], () => true);
	const scalar = { ...linked, scalar: { column: col("status") } };
	const extraAxis = synthetic(
		[
			scope("project", 1, ["p1"]),
			{ kind: "exact", fact: { fact: "status", value: col("status") }, names: ["a"] },
			relationship,
		],
		([, , edge]) => edge === "true",
	);
	const sparseScopeNames: string[] = [];
	sparseScopeNames.length = 1;
	const holeAxis = synthetic(
		[scope("project", 1, sparseScopeNames), relationship],
		([, edge]) => edge === "true",
	);
	const duplicateAxis = synthetic(
		[scope("project", 1, ["p1", "p1"]), relationship],
		([, edge]) => edge === "true",
	);
	const emptyAxis = synthetic(
		[scope("project", 1, ["", "p1"]), relationship],
		([, edge]) => edge === "true",
	);
	const cases: [string, Parameters<typeof render>[0]][] = [
		["tuple_width", { ...base, partition: swap(["0"]) }],
		["tuple_width", { ...base, partition: swap(["0", "true", "0"]) }],
		["scope_tag", { ...base, partition: swap([null, "true"]) }],
		["relationship_tag", { ...base, partition: swap(["0", "TRUE"]) }],
		["relationship_tag", { ...base, partition: swap(["0", null]) }],
		["extra_axis", extraAxis],
		["scope_names", holeAxis],
		["scope_names", duplicateAxis],
		["scope_names", emptyAxis],
		[
			"comparison_pairs",
			{
				...base,
				partition: { ...partition, plan: paired },
				resolved: { ...base.resolved, plan: paired },
			},
		],
		[
			"relationship_axis",
			{
				...base,
				partition: { ...partition, plan: foreign },
				resolved: { ...base.resolved, plan: foreign },
			},
		],
		["relationship_axis", unobserved],
		[
			"scalar_relationship",
			{
				...base,
				snapshot: { ...snapshot, source: { ...snapshot.source, relationships: [scalar] } },
			},
		],
	];
	type RenderOutcome =
		| { readonly ok: true; readonly sql: string; readonly values: readonly Scalar[] }
		| {
				readonly ok: false;
				readonly name: string;
				readonly message: string;
				readonly code?: string;
		  };
	const captureOutcome = (fn: () => string, values: Scalar[]): RenderOutcome => {
		try {
			return { ok: true, sql: fn(), values: [...values] };
		} catch (error) {
			if (error instanceof ListError)
				return { ok: false, name: error.name, message: error.message, code: error.code };
			if (error instanceof Error) return { ok: false, name: error.name, message: error.message };
			return { ok: false, name: typeof error, message: String(error) };
		}
	};
	for (const [reason, input] of cases) {
		const events: DirectExistsEvent[] = [];
		const values: Scalar[] = ["a"];
		const legacyValues: Scalar[] = ["a"];
		const legacy = captureOutcome(
			() => inverse(input.partition as Partition, {}, legacyValues, input.snapshot as Snapshot),
			legacyValues,
		);
		const direct = captureOutcome(
			() =>
				renderDirectPositiveExists(
					input.partition as Partition,
					{},
					values,
					input.snapshot as Snapshot,
					input.resolved as ReturnType<typeof resolvePlan>,
					(event) => {
						expect(values).toEqual(["a"]);
						events.push(event);
					},
				),
			values,
		);
		expect(events).toEqual([{ specialized: false, reason }]);
		expect(direct).toEqual(legacy);
	}
});

test("benchmark cleanup ends readers, drops every schema, and closes owner without hanging", async () => {
	const order: string[] = [];
	const owner = {
		async query(sql: string) {
			order.push(`drop:${sql}`);
			if (sql.includes("s1")) throw new Error("drop s1 failed");
			return { rows: [] };
		},
		async end() {
			order.push("owner:end");
		},
	};
	const readers = [
		{
			async end() {
				order.push("reader1:end");
			},
		},
		{
			async end() {
				order.push("reader2:end");
				throw new Error("reader2 end failed");
			},
		},
	];
	await expect(
		cleanupBenchmarkResources({
			owner,
			readers,
			schemas: ["s1", "s2"],
			primaryFailed: false,
		}),
	).rejects.toThrow("reader2 end failed");
	expect(order.slice(0, 2)).toEqual(["reader1:end", "reader2:end"]);
	expect(order.slice(2)).toEqual([
		'drop:drop schema if exists "s1" cascade',
		'drop:drop schema if exists "s2" cascade',
		"owner:end",
	]);

	order.length = 0;
	await expect(
		cleanupBenchmarkResources({
			owner,
			readers,
			schemas: ["s1", "s2"],
			primaryFailed: true,
		}),
	).resolves.toBeUndefined();
	expect(order).toEqual([
		"reader1:end",
		"reader2:end",
		'drop:drop schema if exists "s1" cascade',
		'drop:drop schema if exists "s2" cascade',
		"owner:end",
	]);
});

test("nearest-rank percentiles and the frozen stop criteria", () => {
	const samples = Array.from({ length: 21 }, (_, i) => 21 - i);
	expect([percentile(samples, 50), percentile(samples, 95), percentile([7], 95)]).toEqual([
		11, 20, 7,
	]);
	const m = (change: Partial<Measurement> = {}): Measurement => ({
		firstMs: 1,
		p50Ms: 10,
		p95Ms: 10,
		driverCalls: 5,
		buffers: 100,
		planningMs: 1,
		executionMs: 1,
		nodes: [],
		...change,
	});
	const row = (
		profile: BenchmarkRow["profile"],
		direct: Partial<Measurement>,
		legacy: Partial<Measurement> = {},
	): BenchmarkRow => ({
		codec: "text",
		profile,
		operation: "page",
		legacy: m(legacy),
		direct: m(direct),
	});
	expect(
		stopReasons([row("sparse", { buffers: 99 }), row("dense", { p50Ms: 11, buffers: 110 })]),
	).toEqual([]);
	expect(
		stopReasons([
			row("sparse", {}),
			row("dense", { p50Ms: 11.1 }),
			row("clustered", { p95Ms: 11.1 }),
			row("zero", { buffers: 1 }, { buffers: 0 }),
			row("multi", { driverCalls: 6 }),
		]),
	).toEqual([
		"text/sparse/page: buffers did not drop",
		"text/dense/page: p50Ms",
		"text/clustered/page: p95Ms",
		"text/zero/page: buffers",
		"text/multi/page: driver calls",
	]);
});

// ---- Real PostgreSQL ----

interface Reference {
	readonly keys: readonly string[];
	readonly decisions: ReadonlyMap<string, AuthorizationDecision>;
}

// Load roots and edges separately and decide in Core. No adapter SQL, mapper or
// partition takes part. Every edge in the large fixture is active and open.
async function oracle(
	admin: PoolClient,
	fixture: DirectExistsFixture,
	actor: Actor,
	scopes: Scopes,
): Promise<Reference> {
	const context = fixture.context(actor);
	const roots = await admin.query(
		"select doc, project_id, workspace_id from documents where tenant = $1 order by doc",
		[fixture.tenant],
	);
	const edges = await admin.query("select r from edges where tenant = $1 and l = $2", [
		fixture.tenant,
		context.actor.id,
	]);
	const targets = new Set(edges.rows.map((row) => row.r));
	return decide(
		{ policy, binding: fixture.binding(scopes, context.actor) },
		roots.rows.map((row) => ({ ...row, linked: targets.has(row.doc) })),
		fixture.tenant,
	);
}
function decide(
	authority: { policy: RolebookPolicy; binding: ReturnType<DirectExistsFixture["binding"]> },
	rows: readonly { doc: string; project_id: string; workspace_id: string; linked: boolean }[],
	tenant: string,
): Reference {
	const bound = createAuthorizer(authority.policy).bind(authority.binding);
	const decisions = new Map(
		rows.map((row) => [
			row.doc,
			bound.check({
				permission,
				resource: trustedResource(
					{ type: "document", id: row.doc },
					[
						{ type: "project", id: row.project_id },
						{ type: "workspace", id: row.workspace_id },
						{ type: "organization", id: tenant },
					],
					{ linked: row.linked },
				),
			}),
		]),
	);
	return { decisions, keys: [...decisions].filter(([, d]) => d.allowed).map(([key]) => key) };
}

async function executors(
	fixture: DirectExistsFixture,
	pool: Pool,
	scopes: Scopes = "single",
	source: QuerySource = fixture.source,
) {
	const base = { ...fixture.options(pool, scopes), source };
	// Only the checked comparison has a budget. Database plans never take one.
	const database = { ...base, mode: "database", strategy: "domain" } as const;
	const events: DirectExistsEvent[] = [];
	// In turn, because a driver hook may share one instrumentation client.
	const checked = await registerQuerySource({ ...base, mode: "checked", scanBudget: 20_000 });
	const legacy = await registerQuerySource(database);
	const direct = await createDirectExistsExecutor(database, (event) => events.push(event));
	return { checked, legacy, direct, events, database, base };
}

async function walk(executor: PointExecutor, context: ListContext, size: number, start?: string) {
	const pages: { keys: readonly string[]; state: string }[] = [];
	const cursors: string[] = [];
	let after = start;
	do {
		const page = await executor.page({ context, size, ...(after ? { after } : {}) });
		expect(page.state === "end").toBe(page.cursor === null);
		pages.push({ keys: page.keys, state: page.state });
		if (page.cursor) cursors.push(page.cursor);
		after = page.cursor ?? undefined;
	} while (after && pages.length <= 20_000);
	return { pages, cursors, keys: pages.flatMap((page) => page.keys) };
}

/** Findings of one executor against the reference. Empty means exact parity. */
async function findings(
	executor: PointExecutor,
	context: ListContext,
	reference: Reference,
	size: number,
	points: readonly string[],
	walked?: Awaited<ReturnType<typeof walk>>,
) {
	const found: string[] = [];
	const check = (name: string, actual: unknown, expected: unknown) => {
		if (!Bun.deepEquals(actual, expected, true)) found.push(name);
	};
	const total = BigInt(reference.keys.length);
	const { keys } = walked ?? (await walk(executor, context, size));
	check("page", keys, reference.keys);
	check("count", await executor.count({ context }), total);
	const first = await executor.pageWithTotal({ context, size });
	check("pageWithTotal", first.page.keys, reference.keys.slice(0, size));
	check("total", first.total, total);
	for (const key of points)
		check(
			`checkKey ${key}`,
			await executor.checkKey(context, key),
			reference.decisions.get(key) ?? null,
		);
	return found;
}

const evidence = (record: Record<string, unknown>) =>
	console.info(`D2_RECORD ${JSON.stringify(record)}`);

function profile(
	name: string,
	actor: Actor,
	expected: number,
	scopes: Scopes,
	uuid: boolean,
	extra?: (
		env: Fixture,
		fixture: DirectExistsFixture,
		run: Awaited<ReturnType<typeof executors>>,
		reference: Reference,
	) => Promise<void>,
) {
	postgres(
		`direct EXISTS parity: ${name}, ${uuid ? "uuid" : "text"} keys, 20,000 roots`,
		async (env) => {
			const { admin, pool, schema } = env;
			const fixture = await seedSparseRelationshipFixture(admin, { schema, uuid });
			const context = fixture.context(actor);
			const reference = await oracle(admin, fixture, actor, scopes);
			expect([reference.decisions.size, reference.keys.length]).toEqual([20_000, expected]);
			const run = await executors(fixture, pool, scopes);
			const { checked, legacy, direct, events } = run;
			const denied = [...reference.decisions].find(([, d]) => !d.allowed)?.[0] as string;
			const points = [
				...new Set([1, 9_999, 10_001, 19_990, 19_991, 20_000, 20_001].map(fixture.id)),
				denied,
				...reference.keys.slice(0, 2),
				...reference.keys.slice(-1),
			];
			const { keys } = reference;
			const [own, before, after] = await Promise.all(
				([checked, legacy, direct] as const).map((executor) => walk(executor, context, 100)),
			);
			if (!own || !before || !after) throw Error("missing walk");
			for (const [executor, walked] of [
				[checked, own],
				[legacy, before],
				[direct, after],
			] as const)
				expect(await findings(executor, context, reference, 100, points, walked)).toEqual([]);

			// The two database plans agree page by page and accept each other's cursors.
			expect(after.pages).toEqual(before.pages);
			const resumes = [0, Math.floor(before.cursors.length / 2), before.cursors.length - 1];
			for (const index of new Set(resumes)) {
				const [mine, cursor, twin] = [own, before, after].map((w) => w.cursors[index]);
				if (!mine || !cursor || !twin) continue;
				const next = keys.slice((index + 1) * 100);
				for (const [executor, position] of [
					[checked, mine],
					[legacy, twin],
					[direct, twin],
					[direct, cursor],
				] as const) {
					const page = await executor.page({ context, size: 1, after: position });
					expect(page.keys).toEqual(next.slice(0, 1));
					const totals = await executor.pageWithTotal({ context, size: 100, after: position });
					expect(totals.page.keys).toEqual(next.slice(0, 100));
					expect(totals.total).toBe(BigInt(keys.length));
				}
			}
			const singles = [];
			for (const executor of [checked, legacy, direct]) {
				const page = await executor.page({ context, size: 1 });
				expect(page.keys).toEqual(keys.slice(0, 1));
				singles.push(page.state);
			}
			expect(singles[2]).toBe(singles[1] as string);

			await extra?.(env, fixture, run, reference);
			expect(events.length).toBeGreaterThan(0);
			expect(events.every((event) => Bun.deepEquals(event, specialized))).toBe(true);
			// The renderer emits the complete predicate, so no row is left to a
			// second evaluation outside PostgreSQL.
			evidence({
				profile: name,
				codec: fixture.codec,
				matches: keys.length,
				fixed: ["tenant", "actor", "scope ids", "edge terms", "transaction instant", "decisions"],
				varying: ["root key", "project_id", "workspace_id", "edge presence"],
				residual: null,
			});
		},
		"reader",
	);
}
for (const uuid of [false, true]) {
	profile("zero matches", "zero", 0, "single", uuid);
	profile("clustered 200", "clustered", 200, "single", uuid, async (_, fixture, run) => {
		const context = fixture.context("clustered");
		const sizes = async (executor: PointExecutor) =>
			(await walk(executor, context, 100)).pages.map((page) => page.keys.length);
		// A checked page stops at its last grant without looking for another one.
		expect(await sizes(run.checked)).toEqual([100, 100, 0]);
		expect(await sizes(run.legacy)).toEqual([100, 100]);
		expect(await sizes(run.direct)).toEqual([100, 100]);
	});
	profile("dense 10,000", "dense", 10_000, "single", uuid);
	// Rows 1..10,000 linked: both workspace 1 (minus project 3) and workspace 2
	// (minus project 6) contribute 2,000 observable grants each.
	profile(
		"multiple scopes with common denials",
		"multi",
		4_000,
		"multi",
		uuid,
		async (_, f, run, reference) => {
			expect(reference.keys).toContain(f.id(1));
			expect(reference.keys).toContain(f.id(2));
			expect(reference.keys).not.toContain(f.id(13));
			expect(reference.keys).not.toContain(f.id(6));
			const statements: string[] = [];
			const driver = instrument(run.database.pool, async (sql, _client, send) => {
				if (isDataStatement(sql)) statements.push(sql);
				return send();
			});
			const executor = await createDirectExistsExecutor(
				{ ...run.database, pool: driver.pool },
				() => {},
			);
			expect(await executor.count({ context: f.context("multi") })).toBe(4_000n);
			expect(statements).toHaveLength(1);
			expect(statements[0]?.match(/ NOT IN \(/g)).toHaveLength(1);
			expect(statements[0]?.match(/EXISTS \(/g)).toHaveLength(1);
			expect(statements[0]).not.toContain("OFFSET 0");
		},
	);
	profile("sparse 10 at the end", "sparse", 10, "single", uuid, async ({ pool }, fixture, run) => {
		const context = fixture.context("sparse");
		const plans: Record<string, PlanEvidence[]> = { legacy: [], direct: [] };
		const observed = (name: string) => ({
			...run.database,
			pool: explaining(pool, plans[name] as PlanEvidence[]).pool,
		});
		for (const executor of [
			await registerQuerySource(observed("legacy")),
			await createDirectExistsExecutor(observed("direct"), () => {}),
		])
			expect((await executor.pageWithTotal({ context, size: 25 })).total).toBe(10n);
		// Page then count. Ten matches must not cost one probe for each root.
		for (const index of [0, 1]) {
			const [before, after] = [plans.legacy?.[index], plans.direct?.[index]];
			if (!before || !after) throw Error("missing plan");
			expect(before.buffers).toBeGreaterThan(20_000);
			expect(after.buffers).toBeLessThan(before.buffers / 10);
			expect(before.nodes.some((node) => /^SubPlan \d+:/.test(node))).toBe(true);
			expect(after.nodes.some((node) => /^SubPlan \d+:/.test(node))).toBe(false);
			evidence({ explain: index ? "count" : "page", codec: fixture.codec, before, after });
		}
	});
}

for (const uuid of [false, true])
	postgres(
		`scan budgets bound only the checked list, ${uuid ? "uuid" : "text"} keys`,
		async ({ schema, admin, pool }) => {
			const fixture = await seedSparseRelationshipFixture(admin, { schema, uuid });
			const context = fixture.context("sparse");
			const q = { context, size: 25 };
			const expected = Array.from({ length: 10 }, (_, i) => fixture.id(19_991 + i));
			const base = { ...fixture.options(pool), mode: "checked" } as const;
			for (const [scanBudget, firstPage] of [
				[undefined, 0],
				[19_999, 9],
				[20_000, 10],
			] as const) {
				const checked = await registerQuerySource({
					...base,
					...(scanBudget === undefined ? {} : { scanBudget }),
				});
				const first = await checked.page(q);
				expect(first.keys).toEqual(expected.slice(0, firstPage));
				const complete = scanBudget === 20_000;
				expect(first.state).toBe(complete ? "end" : "incomplete");
				if (complete) {
					expect(await checked.count({ context })).toBe(10n);
					expect(await checked.pageWithTotal(q)).toEqual({ page: first, total: 10n });
				} else {
					if (!first.cursor) throw Error("missing cursor");
					const rest = await checked.page({ ...q, after: first.cursor });
					expect(rest).toEqual({ keys: expected.slice(firstPage), state: "end", cursor: null });
					await expect(checked.count({ context })).rejects.toThrow("BUDGET_EXCEEDED");
					await expect(checked.pageWithTotal(q)).rejects.toThrow("BUDGET_EXCEEDED");
					await expect(checked.pageWithTotal({ ...q, after: first.cursor })).rejects.toThrow(
						"BUDGET_EXCEEDED",
					);
				}
				expect((await checked.checkKey(context, fixture.id(20_000)))?.allowed).toBe(true);
				expect((await checked.checkKey(context, fixture.id(1)))?.allowed).toBe(false);
			}
			const { legacy, direct, events } = await executors(fixture, pool);
			for (const executor of [legacy, direct])
				expect(await executor.pageWithTotal(q)).toEqual({
					page: { keys: expected, state: "end", cursor: null },
					total: 10n,
				});
			expect(events).toEqual([specialized]);
		},
		"reader",
	);

const all = (executor: PointExecutor, context: ListContext, key: string) => [
	() => executor.page({ context, size: 5 }),
	() => executor.count({ context }),
	() => executor.pageWithTotal({ context, size: 5 }),
	() => executor.checkKey(context, key),
];

for (const uuid of [false, true])
	postgres(
		`edge duplicates, windows, tenants and refusals, ${uuid ? "uuid" : "text"} keys`,
		async ({ schema, admin, reader, pool }) => {
			const fixture = await seedSparseRelationshipFixture(admin, { schema, uuid, rows: 12 });
			const { id, tenant, foreign } = fixture;
			const context = fixture.context("sparse");
			const [me, other] = [fixture.actor("sparse"), fixture.actor("other")];
			// Start and expiry are microsecond offsets from the reader's own
			// transaction instant. The driver hook applies them before its snapshot.
			await admin.query("alter table edges add s int, add x int");
			const rows = [
				{ doc: 1, s: -1, x: 1 },
				{ doc: 1, s: -1, x: 1 },
				{ doc: 2, s: 0, x: 1 },
				{ doc: 3, s: 1, x: 2 },
				{ doc: 4, s: -2, x: -1 },
				{ doc: 5, s: -1, x: 0 },
				{ doc: 6, s: null, x: null },
				{ doc: 7, s: null, x: 1 },
				{ doc: 8, s: -1, x: null },
				{ doc: 9, s: -1, x: 1, status: "inactive" },
				// Document 10 has no edge at all.
				{ doc: 11, s: -1, x: 1, tenant: foreign },
				{ doc: 12, s: -1, x: 1, l: other },
			].map((row) => ({ tenant, l: me, status: "active", ...row }));
			for (const row of rows)
				await admin.query(
					"insert into edges(tenant, l, r, status, s, x) values ($1,$2,$3,$4,$5,$6)",
					[row.tenant, row.l, id(row.doc), row.status, row.s, row.x],
				);
			const driver = instrument(pool, async (sql, client, send) => {
				if (!sql.startsWith("BEGIN")) return send();
				const { pid } = (await client.query("select pg_backend_pid() pid")).rows[0];
				const result = await send();
				const { t } = (
					await reader.query("select xact_start::text t from pg_stat_activity where pid = $1", [
						pid,
					])
				).rows[0];
				await admin.query(
					"update edges set starts = $1::timestamptz + s * interval '1 microsecond', expires = $1::timestamptz + x * interval '1 microsecond'",
					[t],
				);
				return result;
			});
			const roots = (
				await admin.query(
					"select doc, project_id, workspace_id from documents where tenant = $1 order by doc",
					[tenant],
				)
			).rows;
			for (const open of [true, false]) {
				const { starts, expires, ...rest } = fixture.edge;
				const edge = open
					? fixture.edge
					: {
							...rest,
							starts: { column: col("starts", "timestamptz") },
							expires: { column: col("expires", "timestamptz") },
						};
				const reference = decide(
					{ policy, binding: fixture.binding("single", context.actor) },
					roots.map((root) => ({
						...root,
						linked: rows.some(
							(e) =>
								e.tenant === tenant &&
								e.l === me &&
								id(e.doc) === root.doc &&
								e.status === "active" &&
								(e.s === null ? open : e.s <= 0) &&
								(e.x === null ? open : e.x > 0),
						),
					})),
					tenant,
				);
				expect(reference.keys).toEqual((open ? [1, 2, 6, 7, 8] : [1, 2]).map(id));
				const source = { ...fixture.source, relationships: [edge] };
				const run = await executors(fixture, driver.pool, "single", source);
				const points = Array.from({ length: 14 }, (_, i) => id(i));
				for (const executor of [run.checked, run.legacy, run.direct])
					for (const size of [1, 2, 20])
						expect(await findings(executor, context, reference, size, points)).toEqual([]);
				// Exhaustive size 1, including the total of every continuation.
				const [before, after] = [
					await walk(run.legacy, context, 1),
					await walk(run.direct, context, 1),
				];
				expect(after.pages).toEqual(before.pages);
				for (const [i, cursor] of before.cursors.entries()) {
					const { page, total } = await run.direct.pageWithTotal({
						context,
						size: 20,
						after: cursor,
					});
					expect([page.keys, total]).toEqual([
						reference.keys.slice(i + 1),
						BigInt(reference.keys.length),
					]);
				}
				expect(run.events.every((event) => event.specialized)).toBe(true);

				// Same total, one allowed key replaced by a denied one.
				const [allowed, denied] = [id(2), id(3)];
				const swap = (keys: readonly string[]) => keys.map((k) => (k === allowed ? denied : k));
				const mutant: PointExecutor = {
					...run.direct,
					page: async (query) => {
						const page = await run.direct.page(query);
						return { ...page, keys: swap(page.keys) };
					},
				};
				expect(await findings(mutant, context, reference, 20, points)).toEqual(["page"]);
			}

			const run = await executors(fixture, driver.pool);
			const three = [run.checked, run.legacy, run.direct];
			if (!uuid) {
				// An endpoint column without a CHECK is validated for each request.
				await admin.query(
					"alter table edges add raw text collate \"C\" not null default 'x'; update edges set raw = r",
				);
				const source = {
					...fixture.source,
					relationships: [{ ...fixture.edge, right: col("raw") }],
				};
				const loose = await executors(fixture, driver.pool, "single", source);
				expect(await loose.direct.count({ context })).toBe(5n);
				for (const invalid of ["''", "repeat('x', 129)"]) {
					await admin.query(
						`update edges set raw = ${invalid} where r = $1 and status = 'inactive'`,
						[id(9)],
					);
					for (const executor of [loose.checked, loose.legacy, loose.direct])
						for (const call of all(executor, context, id(1)))
							await expect(call()).rejects.toThrow("RESOURCE_INVALID");
				}
			}
			for (const executor of three) expect(await executor.count({ context })).toBe(5n);
			for (const setup of [
				"update coverage set ready = false where tenant = $1",
				"delete from coverage where tenant = $1",
			]) {
				await admin.query(setup, [tenant]);
				for (const executor of three)
					for (const call of all(executor, context, id(1)))
						await expect(call()).rejects.toThrow("AUTHORITY_INVALID");
			}
		},
		"reader",
	);

const where = (value: boolean, fact = "linked") =>
	({ fact: `resource.${fact}`, operator: "equals", value }) as const;
const allow = (condition: ReturnType<typeof where>): Rule => ({
	effect: "allow",
	permission,
	where: condition,
});

postgres(
	"ineligible shapes keep the exact legacy statements, binds and results",
	async ({ schema, admin, pool }) => {
		const fixture = await seedSparseRelationshipFixture(admin, { schema, rows: 12 });
		const { id, tenant, workspace, edge } = fixture;
		const context = fixture.context("sparse");
		const me = context.actor.id;
		await admin.query(`alter table documents add archived boolean not null default false;
create table flags(tenant text collate "C" not null, l text collate "C" not null, r text collate "C" not null, flag boolean not null, primary key(tenant, l, r));`);
		for (const doc of [1, 2, 5, 6]) {
			await admin.query("insert into edges(tenant, l, r) values ($1,$2,$3)", [tenant, me, id(doc)]);
			await admin.query("insert into flags values ($1,$2,$3,$4)", [tenant, me, id(doc), doc > 1]);
		}
		await admin.query("update documents set archived = true where doc = $1", [id(2)]);

		const authority = (
			first: readonly Rule[],
			second?: readonly Rule[],
		): Pick<DatabaseOptions, "resolve"> => ({
			resolve: async () => ({
				policy: {
					...policy,
					roles: {
						first: { scope: "workspace", rules: [...first] },
						second: { scope: "workspace", rules: [...(second ?? first)] },
					},
				},
				binding: {
					subject: context.actor,
					assignments: ["first", "second"].map((role, i) => ({
						subject: context.actor,
						role,
						scope: {
							resource: { type: "workspace", id: workspace(i + 1) },
							appliesTo: "descendants",
						},
					})),
				},
			}),
		});
		const { source } = fixture;
		const database = { ...fixture.options(pool), mode: "database", strategy: "domain" } as const;
		const { terms, starts, expires, ...plain } = edge;
		const cases: [string, readonly number[], Partial<DatabaseOptions>][] = [
			// Workspaces 1 and 2 hold documents 1, 5, 9 and 2, 6, 10.
			[
				"strategy_not_domain",
				[1, 2, 5, 6],
				{ strategy: "occurring", ...authority([allow(where(true))]) },
			],
			["negative_grant", [9, 10], authority([allow(where(false))])],
			["negative_grant", [1, 5, 10], authority([allow(where(true))], [allow(where(false))])],
			[
				"no_grants",
				[],
				authority([allow(where(true)), { effect: "deny", permission, where: where(true) }]),
			],
			[
				"extra_axis",
				[1, 5, 6],
				{
					source: { ...source, facts: [{ fact: "archived", value: col("archived", "boolean") }] },
					...authority([
						{
							effect: "allow",
							permission,
							where: { all: [where(true), where(false, "archived")] },
						},
					]),
				},
			],
			[
				"relationship_count",
				[1, 2, 5, 6],
				{
					source: { ...source, relationships: [edge, { ...edge, fact: "unused" }] },
					...authority([allow(where(true))]),
				},
			],
			[
				"scalar_relationship",
				[2, 5, 6],
				{
					source: {
						...source,
						relationships: [
							{
								...plain,
								table: "flags",
								fact: "flag",
								scalar: { column: col("flag", "boolean") },
								coverage: "authoritative-table",
							},
						],
					},
					...authority([allow(where(true, "flag"))]),
				},
			],
		];
		for (const [reason, documents, change] of cases) {
			const events: DirectExistsEvent[] = [];
			const logs: unknown[][] = [];
			const results: unknown[] = [];
			for (const direct of [false, true]) {
				const log: unknown[] = [];
				const driver = instrument(pool, async (sql, _client, send, values) => {
					log.push([sql, structuredClone(values)]);
					return send();
				});
				const input = { ...database, ...change, pool: driver.pool };
				const executor = direct
					? await createDirectExistsExecutor(input, (event) => events.push(event))
					: await registerQuerySource(input);
				const { page, total } = await executor.pageWithTotal({ context, size: 20 });
				expect(page.keys).toEqual(documents.map(id));
				expect(total).toBe(BigInt(documents.length));
				expect(await executor.count({ context })).toBe(total);
				const first = await executor.page({ context, size: 1 });
				results.push([page, first.keys, first.state]);
				logs.push(log);
				const data = driver.log.filter(isDataStatement);
				expect(data.length).toBeGreaterThan(0);
				if (reason === "no_grants")
					for (const sql of data)
						expect(sql.includes("OFFSET 0") || sql.includes("EXISTS")).toBe(false);
			}
			expect(results[1]).toEqual(results[0]);
			expect(logs[1]).toEqual(logs[0] as unknown[]);
			expect(events).toEqual(Array(3).fill({ specialized: false, reason }));
		}

		// Discovery finds both states, so the occurring control is refused for its
		// provenance alone. An incomplete domain partition is refused too.
		const run = await registerDatabase({ ...database, ...authority([allow(where(true))]) });
		await run(context, async (snapshot) => {
			const resolved = resolvePlan(snapshot, "domain");
			if (resolved.strategy !== "domain") throw Error("expected domain");
			const complete = enumerate(snapshot, resolved);
			const { request } = captureRequest(run.source, run.major, { context }, false);
			const discovered = await occurring(snapshot, request);
			for (const { classes } of [complete, discovered])
				expect(new Set(classes.map(({ tuple }) => tuple.at(-1)))).toEqual(
					new Set(["true", "false"]),
				);
			for (const [classes, event] of [
				[complete.classes, specialized],
				[complete.classes.slice(1), { specialized: false, reason: "class_count" }],
			] as const) {
				const partition = { plan: complete.plan, classes };
				const events: DirectExistsEvent[] = [];
				const [values, legacy]: Scalar[][] = [[tenant], [tenant]];
				const sql = renderDirectPositiveExists(
					partition,
					{},
					values as Scalar[],
					snapshot,
					resolved,
					(e) => events.push(e),
				);
				const expected = inverse(partition, {}, legacy as Scalar[], snapshot);
				expect(events).toEqual([event]);
				if (event.specialized) expect(sql).not.toBe(expected);
				else expect([sql, values]).toEqual([expected, legacy as Scalar[]]);
			}
		});
	},
	"reader",
);
