// Private experiment. One relationship and one positive edge state can use a
// plain correlated EXISTS, which PostgreSQL may turn into a semi-join. Only
// d2-direct-exists.test.ts and d2-direct-exists.bench.ts import this module.
import type { BindInput, RolebookPolicy } from "@rolebook/core";
import { Pool, type PoolClient } from "pg";
import type { Axis } from "../src/axes.js";
import { pointMethod, type CheckedPage } from "../src/checked.js";
import { cursorFor } from "../src/cursor.js";
import { selection } from "../src/database.js";
import { resolvePlan } from "../src/domain.js";
import { registerQuerySource } from "../src/index.js";
import { inverse, type Partition } from "../src/inverse.js";
import { registerDatabase, type Snapshot } from "../src/lease.js";
import { renderer } from "../src/observations.js";
import { existence } from "../src/relationship-sql.js";
import { capturePage, captureRequest } from "../src/request.js";
import { quote } from "../src/sql.js";
import type {
	DatabaseOptions,
	ListContext,
	ListPage,
	ListPageQuery,
	PointExecutor,
	QuerySource,
	RelationshipFact,
	Scalar,
} from "../src/types.js";
import { col } from "./fixtures.js";
import { instrument } from "./lease-fixtures.js";

type Resolved = ReturnType<typeof resolvePlan>;
type ScopeAxis = Extract<Axis, { kind: "scope" }>;
export interface DirectExistsEvent {
	readonly specialized: boolean;
	readonly reason: string;
}
export type Observe = (event: DirectExistsEvent) => void;

// Returns the reason to keep the legacy renderer, or the proven parts. Reads
// only. The caller must not touch the bind vector before this has passed.
function prove(partition: Partition, snapshot: Snapshot, resolved: Resolved) {
	const { plan, classes } = partition;
	if (resolved.strategy !== "domain") return "strategy_not_domain";
	if (resolved.plan !== plan) return "plan_mismatch";
	if (!snapshot.certified) return "snapshot_not_certified";
	if (!snapshot.admission.storageCertified) return "storage_not_certified";
	const relationships = snapshot.source.relationships ?? [];
	const [edge] = relationships;
	if (relationships.length !== 1 || !edge) return "relationship_count";
	if (edge.scalar !== undefined) return "scalar_relationship";
	if (plan.pairs.length !== 0) return "comparison_pairs";
	const observed = plan.axes.filter((axis) => axis.kind === "relationship");
	if (observed.length !== 1 || observed[0]?.fact !== edge) return "relationship_axis";
	const linked = plan.axes.findIndex((axis) => axis.kind === "relationship");
	const scopes: { axis: ScopeAxis; position: number }[] = [];
	for (const [position, axis] of plan.axes.entries()) {
		if (axis.kind === "scope") scopes.push({ axis, position });
		else if (axis.kind !== "relationship") return "extra_axis";
	}
	for (const { axis } of scopes) {
		if (!Array.isArray(axis.names)) return "scope_names";
		const seen = new Set<string>();
		for (let index = 0; index < axis.names.length; index++) {
			if (!Object.hasOwn(axis.names, index)) return "scope_names";
			const name = axis.names[index];
			if (typeof name !== "string" || name.length === 0 || seen.has(name)) return "scope_names";
			seen.add(name);
		}
	}
	const expectedScopes = scopes.reduce((n, { axis }) => n * (axis.names.length + 1), 1);
	if (resolved.product !== expectedScopes * 2) return "product_mismatch";
	if (classes.length !== resolved.product) return "class_count";
	if (classes.some(({ tuple }) => tuple.length !== plan.axes.length)) return "tuple_width";
	for (const { tuple } of classes)
		for (const { axis, position } of scopes) {
			const tag = tuple[position];
			if (typeof tag !== "string" || !/^(0|[1-9]\d*)$/.test(tag) || Number(tag) > axis.names.length)
				return "scope_tag";
		}
	if (classes.some(({ tuple }) => tuple[linked] !== "true" && tuple[linked] !== "false"))
		return "relationship_tag";
	const tuples = new Set(classes.map(({ tuple }) => JSON.stringify(tuple)));
	if (tuples.size !== classes.length) return "duplicate_tuple";
	for (const { tuple } of classes)
		for (const state of ["true", "false"])
			if (!tuples.has(JSON.stringify(tuple.with(linked, state)))) return "missing_state";
	const allowed = classes.filter((c) => c.decision.allowed);
	if (!allowed.length) return "no_grants";
	if (allowed.some(({ tuple }) => tuple[linked] !== "true")) return "negative_grant";
	return { edge, scopes, allowed };
}

export function renderDirectPositiveExists(
	partition: Partition,
	enums: Readonly<Record<string, string>>,
	values: Scalar[],
	snapshot: Snapshot,
	resolved: Resolved,
	observe: Observe,
): string {
	const proof = prove(partition, snapshot, resolved);
	if (typeof proof === "string") {
		observe({ specialized: false, reason: proof });
		return inverse(partition, enums, values, snapshot);
	}
	const { edge, scopes, allowed } = proof;
	const edgeSql = existence(snapshot, edge, values);
	let sql: string;
	if (!scopes.length) {
		sql = `(${edgeSql})`;
	} else {
		const { bind, column } = renderer(enums, values, "r.", snapshot);
		const excluded = ({ column: c, names }: ScopeAxis) =>
			`${column(c)} NOT IN (${names.map((name) => bind(c, name)).join(", ")})`;
		// The same factoring as the legacy renderer: an exclusion shared by every
		// grant is written once. An axis without names has only the remainder.
		const common = new Set(
			scopes
				.filter(({ position }) => allowed.every(({ tuple }) => tuple[position] === "0"))
				.map(({ position }) => position),
		);
		const conjuncts = [edgeSql];
		for (const { axis, position } of scopes)
			if (common.has(position) && axis.names.length) conjuncts.push(excluded(axis));
		const grants = allowed.map(({ tuple }) => {
			const tests: string[] = [];
			for (const { axis, position } of scopes) {
				if (common.has(position)) continue;
				const tag = Number(tuple[position]);
				tests.push(
					tag === 0
						? excluded(axis)
						: `${column(axis.column)} = ${bind(axis.column, axis.names[tag - 1] as string)}`,
				);
			}
			return `(${tests.join(" AND ") || "TRUE"})`;
		});
		conjuncts.push(`(${grants.join(" OR ")})`);
		sql = `(${conjuncts.join(" AND ")})`;
	}
	observe({ specialized: true, reason: "direct_positive_exists" });
	return sql;
}

/** The database-mode list methods with the private renderer. Everything else is the real adapter. */
export async function createDirectExistsExecutor(
	input: DatabaseOptions,
	observe: Observe,
): Promise<PointExecutor> {
	const run = await registerDatabase(input);
	const { source, major, options } = run;
	const render = (
		partition: Partition,
		enums: Readonly<Record<string, string>>,
		values: Scalar[],
		snapshot: Snapshot,
		resolved: Resolved,
	) => renderDirectPositiveExists(partition, enums, values, snapshot, resolved, observe);
	async function list(query: ListPageQuery, total: boolean) {
		const captured = capturePage(source, major, query);
		return run(captured.context, async (snapshot) => {
			const resolved = resolvePlan(snapshot, options.strategy);
			const { after, seal } = cursorFor(options, snapshot, captured, resolved.strategy);
			const request = Object.freeze({ ...captured.request, after });
			const rows = await selection(snapshot, request, resolved, render);
			const sealed = (page: CheckedPage): ListPage =>
				page.state === "end" ? page : Object.freeze({ ...page, cursor: seal(page.cursor) });
			const page = sealed(await rows.page());
			return Object.freeze({ page, total: total ? await rows.count() : 0n });
		});
	}
	return Object.freeze({
		checkKey: pointMethod(run),
		async count(query) {
			const { context, request } = captureRequest(source, major, query, false);
			return run(context, async (snapshot) =>
				(
					await selection(snapshot, request, resolvePlan(snapshot, options.strategy), render)
				).count(),
			);
		},
		async page(query) {
			return (await list(query, false)).page;
		},
		async pageWithTotal(query) {
			return list(query, true);
		},
	} satisfies PointExecutor);
}

export const actors = ["zero", "sparse", "clustered", "dense", "multi", "other"] as const;
export type Actor = (typeof actors)[number];
/** One organization grant, or two workspace grants with two denied projects. */
export type Scopes = "single" | "multi";
export const permission = "document:read";

export const policy: RolebookPolicy = {
	resources: {
		document: { parent: "project", actions: ["read"] },
		project: { parent: "workspace", actions: ["read"] },
		workspace: { parent: "organization", actions: ["read"] },
		organization: { actions: ["read"] },
	},
	roles: {
		...Object.fromEntries(
			["organization", "workspace"].map((scope) => [
				`${scope}Reader`,
				{
					scope,
					rules: [
						{
							effect: "allow" as const,
							permission,
							where: { fact: "resource.linked", operator: "equals" as const, value: true },
						},
					],
				},
			]),
		),
		blocked: { scope: "project", rules: [{ effect: "deny", permission }] },
	},
};

export type DirectExistsFixture = Awaited<ReturnType<typeof seedSparseRelationshipFixture>>;

/**
 * Seed deterministic documents and one actor per edge profile into an existing
 * empty schema. With fewer than 20,000 rows the caller supplies its own edges.
 */
export async function seedSparseRelationshipFixture(
	admin: PoolClient,
	{ schema, uuid = false, rows = 20_000 }: { schema: string; uuid?: boolean; rows?: number },
) {
	const codec = uuid ? "uuid" : "text";
	const prefix = uuid ? "aaaaaaaa-0000-0000-0000-" : "k";
	const width = uuid ? 12 : 8;
	const id = (n: number) => `${prefix}${String(n).padStart(width, "0")}`;
	const sqlId = (n: string) => `('${prefix}'||lpad((${n})::text,${width},'0'))::${codec}`;
	const tenant = uuid ? id(90_000_001) : "t1";
	const foreign = uuid ? id(90_000_002) : "t2";
	const project = (n: number) => id(10_000_000 + n);
	const workspace = (n: number) => id(20_000_000 + n);
	const actor = (name: Actor) => id(30_000_000 + actors.indexOf(name));
	// The adapter compares text under "C". Declare it so that its indexes apply.
	const type = uuid ? "uuid not null" : 'text collate "C" not null';
	const bound = (name: string) =>
		uuid ? "" : ` check (octet_length(${name}) >= 1 and octet_length(${name}) <= 128)`;
	const s = quote(schema);
	await admin.query(`create table ${s}.documents(tenant ${type}, doc ${type}${bound("doc")},
 project_id ${type}${bound("project_id")}, workspace_id ${type}${bound("workspace_id")}, primary key(tenant, doc));
create table ${s}.edges(tenant ${type}, l ${type}${bound("l")}, r ${type}${bound("r")},
 status text not null default 'active', starts timestamptz, expires timestamptz) partition by list(tenant);
create table ${s}.edges_local partition of ${s}.edges for values in ('${tenant}');
create table ${s}.edges_other partition of ${s}.edges default;
create index edges_lookup on ${s}.edges(tenant, l, r);
create table ${s}.coverage(tenant ${type} primary key, ready boolean not null);
insert into ${s}.coverage values ('${tenant}', true), ('${foreign}', true);
${["edges", "coverage"]
	.map(
		(t) =>
			`alter table ${s}.${t} enable row level security; create policy scoped on ${s}.${t} using (tenant = current_setting('app.tenant_id')${uuid ? "::uuid" : ""});`,
	)
	.join("\n")}
insert into ${s}.documents select t.id, ${sqlId("i")}, ${sqlId("10000000 + i % 10")}, ${sqlId("20000000 + i % 4")}
 from (values ('${tenant}'::${codec}, ${rows}), ('${foreign}'::${codec}, ${Math.min(rows, 2000)})) t(id, n), generate_series(1, t.n) i order by t.id, i;`);
	if (rows === 20_000)
		await admin.query(`insert into ${s}.edges(tenant, l, r)
 select '${tenant}'::${codec}, a.l::${codec}, ${sqlId("i")} from (values
 ('${actor("sparse")}', 19991, 20000, 1), ('${actor("clustered")}', 10001, 10200, 1),
 ('${actor("dense")}', 2, 20000, 2), ('${actor("multi")}', 1, 10000, 1)) a(l, low, high, step), generate_series(a.low, a.high, a.step) i order by a.l, i;
insert into ${s}.edges(tenant, l, r) select '${foreign}'::${codec}, a.l::${codec}, ${sqlId("i")}
 from (values ('${actor("zero")}'), ('${actor("sparse")}')) a(l), generate_series(1, 500) i;`);
	// VACUUM cannot run in the implicit transaction of a multi-statement string.
	for (const table of ["documents", "edges", "coverage"])
		await admin.query(`vacuum (analyze) ${s}.${table}`);

	const tenantColumn = col("tenant", codec);
	const edge: RelationshipFact = {
		schema,
		table: "edges",
		tenant: tenantColumn,
		fact: "linked",
		left: col("l", codec),
		leftValue: { from: "actor", type: "user" },
		right: col("r", codec),
		rightValue: { from: "key" },
		terms: [{ column: col("status"), values: ["active"] }],
		starts: { column: col("starts", "timestamptz"), nullIsOpen: true },
		expires: { column: col("expires", "timestamptz"), nullIsOpen: true },
		coverage: { schema, table: "coverage", tenant: tenantColumn, ready: "ready" },
	};
	const source: QuerySource = {
		schema,
		table: "documents",
		name: "documents",
		revision: "v1",
		tenant: tenantColumn,
		key: col("doc", codec),
		type: "document",
		permission,
		ancestors: [
			{ type: "project", id: col("project_id", codec) },
			{ type: "workspace", id: col("workspace_id", codec) },
			{ type: "organization", id: tenantColumn },
		],
		facts: [],
		observable: [],
		relationships: [edge],
	};
	const context = (name: Actor): ListContext => ({
		tenant,
		actor: { type: "user", id: actor(name) },
		session: "session",
	});
	function binding(scopes: Scopes, subject: ListContext["actor"]): BindInput {
		const assign = (role: string, type: string, scope: string) => ({
			subject,
			role,
			scope: { resource: { type, id: scope }, appliesTo: "descendants" as const },
		});
		return {
			subject,
			assignments:
				scopes === "single"
					? [assign("organizationReader", "organization", tenant)]
					: [
							...[1, 2].map((n) => assign("workspaceReader", "workspace", workspace(n))),
							...[3, 6].map((n) => assign("blocked", "project", project(n))),
						],
		};
	}
	const cursorKey = new Uint8Array(32).fill(0x42);
	/** Registration options shared by every executor. The caller adds the mode. */
	const options = (pool: Pool, scopes: Scopes = "single") => ({
		pool,
		source,
		authorityTables: [],
		cursorKey,
		resolve: async ({ context }: { context: ListContext }) => ({
			policy,
			binding: binding(scopes, context.actor),
		}),
	});
	return {
		schema,
		uuid,
		rows,
		codec,
		id,
		tenant,
		foreign,
		project,
		workspace,
		actor,
		source,
		edge,
		context,
		binding,
		options,
	} as const;
}

/** Only the statements that read the root table, whatever is joined to it. */
export function isDataStatement(sql: string) {
	return sql.includes('" AS r ');
}

export interface PlanEvidence {
	readonly buffers: number;
	readonly planningMs: number;
	readonly executionMs: number;
	readonly nodes: readonly string[];
}
type PlanNode = {
	"Node Type": string;
	"Join Type"?: string;
	"Subplan Name"?: string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Shared Hit Blocks": number;
	"Shared Read Blocks": number;
	Plans?: PlanNode[];
};

/** Explain each data statement on the operation's own transaction, then run it. */
export function explaining(pool: Pool, plans: PlanEvidence[]) {
	return instrument(pool, async (sql, client, send, values) => {
		if (isDataStatement(sql)) {
			const { rows } = await client.query({
				text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
				values,
			});
			const [result] = rows[0]["QUERY PLAN"] as [
				{ Plan: PlanNode; "Planning Time": number; "Execution Time": number },
			];
			const nodes: string[] = [];
			const visit = (node: PlanNode) => {
				nodes.push(
					[
						node["Subplan Name"] && `${node["Subplan Name"]}:`,
						node["Join Type"],
						node["Node Type"],
						node["Index Name"] ?? node["Relation Name"],
					]
						.filter(Boolean)
						.join(" "),
				);
				node.Plans?.forEach(visit);
			};
			visit(result.Plan);
			// A parent already includes its children, so read the root only.
			plans.push({
				buffers: result.Plan["Shared Hit Blocks"] + result.Plan["Shared Read Blocks"],
				planningMs: result["Planning Time"],
				executionMs: result["Execution Time"],
				nodes,
			});
		}
		return send();
	});
}

/** Nearest rank: the smallest sample with at least p percent at or below it. */
export function percentile(samples: readonly number[], p: number) {
	const sorted = samples.toSorted((a, b) => a - b);
	return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? Number.NaN;
}

export const thresholds = Object.freeze({
	warmups: 5,
	pairs: 21,
	explains: 5,
	pageSize: 25,
	regression: 1.1,
});
export const benchmarkProfiles = ["zero", "sparse", "clustered", "dense", "multi"] as const;
type Profile = (typeof benchmarkProfiles)[number];
type Variant = "legacy" | "direct";
const variants = ["legacy", "direct"] as const;
const operations = ["page", "count"] as const;
type Operation = (typeof operations)[number];

export interface Measurement {
	readonly firstMs: number;
	readonly p50Ms: number;
	readonly p95Ms: number;
	readonly driverCalls: number;
	readonly buffers: number;
	readonly planningMs: number;
	readonly executionMs: number;
	readonly nodes: readonly string[];
}
export interface BenchmarkRow {
	readonly codec: "text" | "uuid";
	readonly profile: Profile;
	readonly operation: Operation;
	readonly legacy: Measurement;
	readonly direct: Measurement;
}

/** The frozen stop criteria. An empty result means go. */
export function stopReasons(rows: readonly BenchmarkRow[]) {
	const reasons: string[] = [];
	const worse = (before: number, after: number) =>
		before === 0 ? after > 0 : after > before * thresholds.regression;
	for (const { codec, profile, operation, legacy, direct } of rows) {
		const name = `${codec}/${profile}/${operation}`;
		if (direct.driverCalls > legacy.driverCalls) reasons.push(`${name}: driver calls`);
		if (profile === "sparse" && !(direct.buffers < legacy.buffers))
			reasons.push(`${name}: buffers did not drop`);
		// The multi-scope profile is reported, but the criteria do not name it.
		if (profile === "sparse" || profile === "multi") continue;
		for (const metric of ["p50Ms", "p95Ms", "buffers"] as const)
			if (worse(legacy[metric], direct[metric])) reasons.push(`${name}: ${metric}`);
	}
	return reasons;
}

export async function cleanupBenchmarkResources({
	owner,
	readers,
	schemas,
	primaryFailed,
}: {
	owner: { query: (sql: string) => Promise<unknown>; end: () => Promise<void> };
	readers: readonly { end: () => Promise<void> }[];
	schemas: readonly string[];
	primaryFailed: boolean;
}) {
	const errors: unknown[] = [];
	for (const outcome of await Promise.allSettled(readers.map((pool) => pool.end())))
		if (outcome.status === "rejected") errors.push(outcome.reason);
	for (const schema of schemas) {
		try {
			await owner.query(`drop schema if exists ${quote(schema)} cascade`);
		} catch (error) {
			errors.push(error);
		}
	}
	try {
		await owner.end();
	} catch (error) {
		errors.push(error);
	}
	if (!primaryFailed && errors.length > 0) throw errors[0];
}

export async function runDirectExistsBenchmark({
	ownerUrl,
	readerUrl,
	log,
}: {
	ownerUrl: string;
	readerUrl: string;
	log: (record: Record<string, unknown>) => void;
}) {
	const owner = new Pool({ connectionString: ownerUrl, max: 1 });
	const schemas: string[] = [];
	const readers: Pool[] = [];
	const rows: BenchmarkRow[] = [];
	const failures: string[] = [];
	let primaryFailed = false;
	try {
		const admin = await owner.connect();
		try {
			const reader = new Pool({ connectionString: readerUrl, max: 1 });
			readers.push(reader);
			const { rows: environment } = await reader.query(
				`select name, setting, unit from pg_settings where name = any($1) order by name`,
				[
					[
						"server_version",
						"server_version_num",
						"shared_buffers",
						"work_mem",
						"effective_cache_size",
						"random_page_cost",
						"jit",
						"max_parallel_workers_per_gather",
						"plan_cache_mode",
						"lc_messages",
					],
				],
			);
			const setting = (name: string) =>
				environment.find((e: { name: string }) => e.name === name)?.setting as string;
			if (Math.floor(Number(setting("server_version_num")) / 10_000) !== 18)
				throw Error("the benchmark requires PostgreSQL 18");
			const {
				rows: [role],
			} = await reader.query(
				"select current_user as name, rolsuper or rolbypassrls as unsafe, (select datcollate from pg_database where datname = current_database()) as collation from pg_roles where rolname = current_user",
			);
			if (role.unsafe) throw Error("the benchmark reader must not bypass row security");
			log({
				environment: Object.fromEntries(
					environment.map((e: { name: string; setting: string; unit: string | null }) => [
						e.name,
						e.setting + (e.unit ? ` x ${e.unit}` : ""),
					]),
				),
				databaseCollation: role.collation,
				columnCollation: "C",
				runtime: `bun ${Bun.version} ${process.platform}-${process.arch}`,
				isolation: "REPEATABLE READ READ ONLY",
				rows: 20_000,
				thresholds,
			});
			for (const uuid of [false, true]) {
				const schema = `d2_${crypto.randomUUID().replaceAll("-", "")}`;
				schemas.push(schema);
				await admin.query(
					`create schema ${schema}; grant usage on schema ${schema} to ${quote(role.name)}; alter default privileges in schema ${schema} grant select on tables to ${quote(role.name)}`,
				);
				const fixture = await seedSparseRelationshipFixture(admin, { schema, uuid });
				const {
					rows: [rls],
				} = await reader.query(
					"select row_security_active($1::regclass) as edges, row_security_active($2::regclass) as coverage",
					[`${quote(schema)}.edges`, `${quote(schema)}.coverage`],
				);
				if (!rls?.edges || !rls?.coverage)
					throw Error("row level security is not active for the benchmark reader");
				const indexes = await admin.query(
					"select indexdef from pg_indexes where schemaname = $1 order by indexname",
					[schema],
				);
				log({
					codec: fixture.codec,
					indexes: indexes.rows.map((r: { indexdef: string }) =>
						r.indexdef.replaceAll(`${schema}.`, ""),
					),
				});
				for (const profile of benchmarkProfiles)
					rows.push(...(await measure(fixture, profile, readerUrl, readers, failures)));
			}
		} finally {
			admin.release(true);
		}
	} catch (error) {
		primaryFailed = true;
		throw error;
	} finally {
		await cleanupBenchmarkResources({ owner, readers, schemas, primaryFailed });
	}
	const reasons = [...failures, ...stopReasons(rows)];
	return { rows, recommendation: reasons.length ? "stop" : "go", reasons } as const;
}

async function measure(
	fixture: DirectExistsFixture,
	profile: Profile,
	readerUrl: string,
	readers: Pool[],
	failures: string[],
): Promise<BenchmarkRow[]> {
	const context = fixture.context(profile);
	const scopes = profile === "multi" ? "multi" : "single";
	const name = `${fixture.codec}/${profile}`;
	const events: DirectExistsEvent[] = [];
	const register = (variant: Variant, pool: Pool) => {
		const input = {
			...fixture.options(pool, scopes),
			mode: "database",
			strategy: "domain",
		} as const;
		return variant === "legacy"
			? registerQuerySource(input)
			: createDirectExistsExecutor(input, (event) => events.push(event));
	};
	const call = async (executor: PointExecutor, operation: Operation) =>
		operation === "count"
			? String(await executor.count({ context }))
			: JSON.stringify(
					await executor
						.page({ context, size: thresholds.pageSize })
						.then(({ keys, state }) => [keys, state]),
				);
	const setup = async (variant: Variant) => {
		const pool = new Pool({ connectionString: readerUrl, max: 1 });
		readers.push(pool);
		const plans: PlanEvidence[] = [];
		const driver = instrument(pool);
		return {
			driver,
			plans,
			executor: await register(variant, driver.pool),
			explained: await register(variant, explaining(pool, plans).pool),
		};
	};
	const lanes = { legacy: await setup("legacy"), direct: await setup("direct") };
	const result: BenchmarkRow[] = [];
	for (const operation of operations) {
		const samples = { legacy: [] as number[], direct: [] as number[] };
		const calls = { legacy: [] as number[], direct: [] as number[] };
		const first = { legacy: 0, direct: 0 };
		for (let i = -thresholds.warmups - 1; i < thresholds.pairs; i++) {
			const outcomes: string[] = [];
			for (const variant of i % 2 ? variants : variants.toReversed()) {
				const { driver, executor } = lanes[variant];
				const before = driver.log.length;
				const start = performance.now();
				outcomes.push(await call(executor, operation));
				const elapsed = performance.now() - start;
				if (i === -thresholds.warmups - 1) first[variant] = elapsed;
				if (i < 0) continue;
				samples[variant].push(elapsed);
				calls[variant].push(driver.log.length - before);
			}
			if (outcomes[0] !== outcomes[1]) failures.push(`${name}/${operation}: parity`);
		}
		const summary = {} as Record<Variant, Measurement>;
		for (const variant of variants) {
			const { plans, explained } = lanes[variant];
			plans.length = 0;
			for (let i = 0; i < thresholds.explains; i++) await call(explained, operation);
			const median = (values: number[]) => percentile(values, 50);
			summary[variant] = {
				firstMs: first[variant],
				p50Ms: median(samples[variant]),
				p95Ms: percentile(samples[variant], 95),
				driverCalls: median(calls[variant]),
				buffers: median(plans.map((p) => p.buffers)),
				planningMs: median(plans.map((p) => p.planningMs)),
				executionMs: median(plans.map((p) => p.executionMs)),
				nodes: plans[0]?.nodes ?? [],
			};
			if (plans.length !== thresholds.explains) failures.push(`${name}/${operation}: plan count`);
		}
		result.push({ codec: fixture.codec, profile, operation, ...summary });
	}
	if (!events.length || events.some((event) => !event.specialized))
		failures.push(`${name}: domain planning did not produce the admitted shape`);
	return result;
}
