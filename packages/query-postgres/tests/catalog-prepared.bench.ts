/**
 * Whole-operation cost of naming the catalog statement, against the unchanged path.
 * bun packages/query-postgres/tests/catalog-prepared.bench.ts [--smoke] [--wait-minutes N] [--out FILE]
 * Needs ROLEBOOK_POSTGRES_TEST_URL and ROLEBOOK_QUERY_READER_URL on a disposable PostgreSQL 18.
 * Both arms share one physical session. The rules are in catalog-prepared-plan.ts.
 * --resume FILE continues with the confirmations that a busy host left pending.
 * --memory-only repeats the memory phase alone, for a reader that may see server memory.
 * A smoke run checks the harness with two pairs and withholds every timing.
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { parseArgs } from "node:util";
import { Pool, type PoolClient } from "pg";
import { quote } from "../src/sql.js";
import {
	type Call,
	context,
	direct,
	DOCUMENTS,
	drain,
	type Executor,
	FOREIGN,
	grantedKeys,
	isCatalog,
	type Mode,
	observe,
	PAGE,
	pageInput,
	register,
	seed,
	statements,
	view,
} from "./catalog-prepared-harness.js";
import {
	CONFIRMATION,
	judge,
	MINIMUM_IDLE,
	NOISE_CEILING,
	rank,
	REGRESSION_LIMIT,
	SCREENING,
	TARGET_RATIO,
	WARMUPS,
	workStops,
} from "./catalog-prepared-plan.js";

const { values: args } = parseArgs({
	options: {
		smoke: { type: "boolean", default: false },
		"wait-minutes": { type: "string", default: "60" },
		out: { type: "string" },
		resume: { type: "string" },
		memory: { type: "string" },
		"memory-only": { type: "boolean", default: false },
		schema: { type: "string" },
	},
});
const url = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
const readerUrl = process.env.ROLEBOOK_QUERY_READER_URL?.trim();
ok(url && readerUrl, "Both PostgreSQL test URLs are required");
// The session outlives any wait for a quiet host.
const open = () => new Pool({ connectionString: readerUrl, max: 1, idleTimeoutMillis: 0 });
const progress = (step: string) => console.error(new Date().toISOString(), step);
const round = (value: number) => Number(value.toFixed(3));
async function time(work: () => Promise<unknown>) {
	const start = performance.now();
	await work();
	return performance.now() - start;
}

function cpuTimes() {
	const all = cpus().map(({ times }) => times);
	const idle = all.reduce((n, t) => n + t.idle, 0);
	return { idle, total: all.reduce((n, t) => n + t.user + t.nice + t.sys + t.idle + t.irq, 0) };
}
function idleSince(start: ReturnType<typeof cpuTimes>) {
	const end = cpuTimes();
	return round((end.idle - start.idle) / (end.total - start.total));
}
// Timed work starts only on a quiet host, judged by CPU idle time because the load
// average resets on a saturated machine. Waiting never discards a sample. A host
// that stays busy leaves the comparison unrun.
async function quietHost() {
	if (args.smoke) return [];
	const deadline = Date.now() + Number(args["wait-minutes"]) * 60_000;
	const windows: number[] = [];
	progress("waiting for a quiet host");
	while (windows.length < 3) {
		const start = cpuTimes();
		await Bun.sleep(10_000);
		const idle = idleSince(start);
		if (idle >= MINIMUM_IDLE) windows.push(idle);
		else windows.length = 0;
		if (Date.now() > deadline) return undefined;
	}
	progress(`quiet, idle ${windows.join(" ")}`);
	return windows;
}

interface Workload {
	readonly name: string;
	readonly mode: Mode;
	readonly target: boolean;
	readonly run: (executor: Executor) => Promise<unknown>;
}
async function workloads(executors: Record<Mode, Executor>): Promise<Workload[]> {
	const list: Workload[] = [];
	for (const mode of ["database", "checked"] as const) {
		const target = mode === "database";
		const pages = await drain(executors[mode]);
		const second = pageInput(pages[0]?.cursor);
		const deep = pageInput(pages[13]?.cursor);
		ok(second.after && deep.after);
		const add = (name: string, gate: boolean, run: Workload["run"]) =>
			list.push({ name: `${mode} ${name}`, mode, target: gate, run });
		add("checkKey", target, (e) => e.checkKey(context, "19950"));
		add("second page", target, (e) => e.page(second));
		add("second pageWithTotal", target, (e) => e.pageWithTotal(second));
		add("first page", false, (e) => e.page(pageInput()));
		add("deep continuation", false, (e) => e.page(deep));
		add("complete traversal", false, (e) => drain(e));
	}
	return list;
}

type Arms = Record<"original" | "named" | "control", Record<Mode, Executor>>;
// The control is a second handle on the unchanged path.
async function arms(schema: string, pool: Pool): Promise<Arms> {
	const both = async (session?: typeof direct) => ({
		database: await register(schema, view(pool, session), "database"),
		checked: await register(schema, view(pool, session), "checked"),
	});
	return { original: await both(), named: await both(direct), control: await both() };
}

// Every round has one comparison pair and one control pair. The order inside the
// pairs and between them alternates, so drift falls on all four arms alike.
async function sample({ mode, run }: Workload, handles: Arms, pairs: number, warmups: number) {
	const samples = {
		original: [] as number[],
		named: [] as number[],
		controlA: [] as number[],
		controlB: [] as number[],
	};
	const order = [
		["original", handles.original],
		["named", handles.named],
		["controlA", handles.original],
		["controlB", handles.control],
	] as const;
	for (let i = -warmups; i < pairs; i++)
		for (const [arm, handle] of i % 2 ? order.toReversed() : order) {
			const ms = await time(() => run(handle[mode]));
			if (i >= 0) samples[arm].push(round(ms));
		}
	return samples;
}

function bucket({ text }: Call) {
	if (/^(BEGIN|COMMIT|ROLLBACK)/.test(text)) return "transactionControl";
	if (isCatalog(text)) return "other: catalog revalidation";
	if (text.includes("LIMIT 4097")) return "authority";
	return text.startsWith("SELECT") ? "candidate" : "unclassified";
}

interface Report {
	Plan: Record<string, unknown>;
	"Planning Time": number;
	"Execution Time": number;
}
// Replay each read under the operation's own transaction settings. A named call
// replays the plan its session holds, an unnamed one is planned as it was.
async function replay(client: PoolClient, calls: readonly Call[]) {
	const [preamble, ...rest] = calls;
	ok(preamble);
	await client.query(preamble.text);
	const work = { rootBlocks: 0, catalogBlocks: 0, catalogPlanningMs: 0, catalogExecutionMs: 0 };
	let plan: unknown;
	try {
		for (const { text, name, values } of rest) {
			if (text === "COMMIT") continue;
			const explain = "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ";
			const literals = values.map((v) => (v === null ? "NULL" : client.escapeLiteral(String(v))));
			const { rows } = await (name
				? client.query(`${explain}EXECUTE ${name}(${literals.join(",")})`)
				: client.query(explain + text, [...values]));
			const [report] = rows[0]["QUERY PLAN"] as Report[];
			ok(report);
			const root = report.Plan;
			const blocks = Number(root["Shared Hit Blocks"]) + Number(root["Shared Read Blocks"]);
			work.rootBlocks += blocks;
			if (!isCatalog(text)) continue;
			work.catalogBlocks += blocks;
			work.catalogPlanningMs = report["Planning Time"];
			work.catalogExecutionMs = report["Execution Time"];
			plan = report;
		}
	} finally {
		await client.query("ROLLBACK");
	}
	return { work, plan };
}
const medians = <T extends Record<string, number>>(all: readonly T[]) =>
	Object.fromEntries(
		Object.keys(all[0] ?? {}).map((k) => [
			k,
			round(
				rank(
					all.map((one) => one[k] ?? 0),
					0.5,
				),
			),
		]),
	) as T;

// Untimed. Same session and same warmed statement as the timed comparison.
async function counters(schema: string, pool: Pool, list: readonly Workload[]) {
	const report = [];
	const plans: Record<string, unknown> = {};
	const catalogMs = { original: [] as number[], named: [] as number[] };
	const observed = { original: observe(pool), named: observe(pool, direct) };
	const handles = {} as Record<keyof typeof observed, Record<Mode, Executor>>;
	for (const arm of ["original", "named"] as const)
		handles[arm] = {
			database: await register(schema, observed[arm].pool, "database"),
			checked: await register(schema, observed[arm].pool, "checked"),
		};
	for (const { name, mode, target, run } of list) {
		const arms: Record<string, any> = {};
		for (const arm of ["original", "named"] as const) {
			const { calls } = observed[arm];
			const counts: { calls: number; rows: number; bytes: number; failed: number }[] = [];
			for (let i = 0; i < (args.smoke ? 1 : 5); i++) {
				calls.length = 0;
				await run(handles[arm][mode]);
				counts.push({
					calls: calls.length,
					rows: calls.reduce((n, c) => n + c.rows, 0),
					bytes: calls.reduce((n, c) => n + c.bytes, 0),
					failed: calls.filter((c) => c.failed).length,
				});
			}
			const buckets: Record<string, number> = {};
			for (const call of calls) buckets[bucket(call)] = (buckets[bucket(call)] ?? 0) + 1;
			strictEqual(
				Object.values(buckets).reduce((a, b) => a + b, 0),
				calls.length,
			);
			ok(!buckets.unclassified);
			// One transaction per operation, replayed one by one.
			const operations: Call[][] = [];
			for (const call of calls) {
				if (call.text.startsWith("BEGIN")) operations.push([]);
				operations.at(-1)?.push(call);
			}
			const client = await pool.connect();
			try {
				const replays = [];
				for (let i = 0; i < (args.smoke ? 1 : name.includes("traversal") ? 1 : 5); i++) {
					const all = [];
					for (const operation of operations) {
						const { work, plan } = await replay(client, operation);
						all.push(work);
						plans[arm] ??= plan;
					}
					replays.push({
						...medians(all),
						rootBlocks: all.reduce((n, w) => n + w.rootBlocks, 0),
						catalogBlocks: all.reduce((n, w) => n + w.catalogBlocks, 0),
					});
				}
				arms[arm] = { ...medians(counts), buckets, ...medians(replays) };
			} finally {
				client.release();
			}
		}
		const { original, named } = arms;
		report.push({
			workload: name,
			original,
			named,
			stop:
				named.calls > original.calls ||
				workStops(original.calls, named.calls, target) ||
				workStops(original.rootBlocks, named.rootBlocks, target),
		});
	}
	// The catalog call alone, at the driver boundary.
	const [first] = list;
	ok(first);
	for (let i = -WARMUPS; i < (args.smoke ? 2 : SCREENING); i++)
		for (const arm of i % 2 ? (["named", "original"] as const) : (["original", "named"] as const)) {
			observed[arm].calls.length = 0;
			await first.run(handles[arm].database);
			const call = observed[arm].calls.find((c) => isCatalog(c.text));
			ok(call);
			if (i >= 0) catalogMs[arm].push(round(call.ms));
		}
	return { report, plans, catalogMs };
}

// Fresh sessions. Registration always runs unnamed, so report it apart from the
// first operation on that session and the first one on a session it never touched.
async function cold(schema: string) {
	const samples: Record<string, { registration: number[]; first: number[]; coldClient: number[] }> =
		{};
	for (let i = 0; i < (args.smoke ? 1 : SCREENING); i++)
		for (const arm of i % 2 ? ["named", "original"] : ["original", "named"]) {
			let pool = open();
			const own = { connect: () => pool.connect() } as unknown as Pool;
			const handle = view(own, arm === "named" ? direct : undefined);
			samples[arm] ??= { registration: [], first: [], coldClient: [] };
			const into = samples[arm];
			try {
				let executor: Executor | undefined;
				into.registration.push(
					round(
						await time(async () => {
							executor = await register(schema, handle, "database");
						}),
					),
				);
				into.first.push(round(await time(async () => executor?.page(pageInput()))));
				await pool.end();
				pool = open();
				into.coldClient.push(round(await time(async () => executor?.page(pageInput()))));
			} finally {
				await pool.end();
			}
		}
	return Object.fromEntries(
		Object.entries(samples).map(([arm, phases]) => [
			arm,
			Object.fromEntries(
				Object.entries(phases).map(([phase, ms]) => [
					phase,
					{ p50: rank(ms, 0.5), p95: rank(ms, 0.95), samples: ms },
				]),
			),
		]),
	);
}

// One process and one session per arm, so the peaks do not mix.
async function memory(schema: string, arm: string) {
	const pool = open();
	try {
		const executor = await register(
			schema,
			view(pool, arm === "named" ? direct : undefined),
			"database",
		);
		const { cursor } = await executor.page(pageInput());
		for (let i = 0; i < (args.smoke ? 2 : 200); i++) {
			await executor.checkKey(context, "19950");
			await executor.page(pageInput(cursor));
			await executor.pageWithTotal(pageInput(cursor));
		}
		Bun.gc(true);
		const {
			rows: [backend],
		} = await pool.query("select pg_backend_pid() as pid");
		let serverContexts: unknown;
		try {
			const result = await pool.query(
				"select sum(total_bytes)::float8 total,sum(total_bytes) filter (where name like 'CachedPlan%')::float8 plans from pg_backend_memory_contexts",
			);
			serverContexts = result.rows[0];
		} catch {
			serverContexts = "unrun: the restricted reader may not read pg_backend_memory_contexts";
		}
		let serverRssKiB: unknown;
		try {
			serverRssKiB = Number(
				execFileSync("ps", ["-o", "rss=", "-p", String(backend.pid)], { encoding: "utf8" }),
			);
		} catch {
			serverRssKiB = "unrun: no local server process is visible";
		}
		return {
			arm,
			clientPeakRssKiB: process.resourceUsage().maxRSS,
			clientRetainedHeapBytes: process.memoryUsage().heapUsed,
			serverRssKiB,
			serverContexts,
		};
	} finally {
		await pool.end();
	}
}
function memoryByArm(schema: string) {
	return (["original", "named"] as const).map((arm) =>
		JSON.parse(
			execFileSync(
				process.execPath,
				[import.meta.path, "--memory", arm, "--schema", schema, ...(args.smoke ? ["--smoke"] : [])],
				{ encoding: "utf8" },
			),
		),
	);
}

// PostgreSQL compares the generic plan with the running average of custom plans.
// Growing catalogs raise the first but not the second, so a warm session can plan
// every call again for a while. Runs last because it adds unrelated tables.
async function planChoice(schema: string, owner: Pool) {
	const pool = open();
	const extra = `${schema}_x`;
	const steps: { operations: number; tables: number; generic: number; custom: number }[] = [];
	try {
		const executor = await register(schema, view(pool, direct), "database");
		let operations = 0;
		const advance = async (count: number, tables: number) => {
			for (let i = 0; i < count; i++) await executor.checkKey(context, "19950");
			operations += count;
			const [statement] = await withClient(pool, statements);
			const step = {
				operations,
				tables,
				generic: Number(statement?.generic),
				custom: Number(statement?.custom),
			};
			steps.push(step);
			return step;
		};
		let last = await advance(20, 0);
		await owner.query(`create schema ${extra}`);
		for (const tables of args.smoke ? [10] : [100, 300, 900]) {
			const create = [];
			for (let i = steps.at(-1)?.tables ?? 0; i < tables; i++)
				create.push(`create table ${extra}.t${i}(a int primary key,b text)`);
			for (let i = 0; i < create.length; i += 50)
				await owner.query(create.slice(i, i + 50).join(";"));
			// Continue until ten operations in a row used the generic plan again.
			for (let round = 0; round < 100; round++) {
				const next = await advance(10, tables);
				const settled = next.custom === last.custom;
				last = next;
				if (settled) break;
			}
		}
	} finally {
		await pool.end();
		const { rows } = await owner.query("select tablename from pg_tables where schemaname=$1", [
			extra,
		]);
		for (let i = 0; i < rows.length; i += 50)
			await owner.query(
				`drop table ${rows
					.slice(i, i + 50)
					.map((r) => `${extra}.${r.tablename}`)
					.join(",")}`,
			);
		await owner.query(`drop schema if exists ${extra}`);
	}
	return steps;
}

async function environment(client: PoolClient, schema: string) {
	const one = async (sql: string) => (await client.query(sql)).rows;
	const git = (...command: string[]) => execFileSync("git", command, { encoding: "utf8" }).trim();
	// The reproducer runs a copy that is not a repository, and names its source instead.
	const revision = process.env.ROLEBOOK_206_REVISION;
	const source = [import.meta.dir, `${import.meta.dir}/../src`];
	return {
		revision: revision ?? git("rev-parse", "HEAD"),
		uncommittedSource: revision ? "" : git("status", "--porcelain", "--", ...source),
		runtime: `Bun ${Bun.version}`,
		driver: `pg ${direct.driver}`,
		host: `${platform()} ${release()} ${arch()}, ${cpus()[0]?.model}, ${cpus().length} CPUs, ${round(totalmem() / 2 ** 30)} GiB`,
		server: (await one("select version()"))[0].version,
		database: (
			await one(
				"select pg_encoding_to_char(encoding) encoding,datcollate,datctype,datlocprovider from pg_database where datname=current_database()",
			)
		)[0],
		settings: await one(
			"select name,setting,source from pg_settings where source not in ('default','client') and name !~ '(file|directory|socket)' or name in ('plan_cache_mode','jit','autovacuum','shared_buffers','work_mem','random_page_cost') order by name",
		),
		role: (
			await one(
				"select rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolinherit from pg_roles where rolname=current_user",
			)
		)[0],
		indexes: (
			await one(`select indexdef from pg_indexes where schemaname='${schema}' order by 1`)
		).map((r) => r.indexdef.replaceAll(schema, "fixture")),
		transaction: "REPEATABLE READ READ ONLY, one per operation",
		connection: "one direct loopback TCP session, pg.Pool max 1, no pooler, no reset query",
		rows: { tenantA: DOCUMENTS, grantedToAlice: grantedKeys.length, foreignTenant: FOREIGN },
		pageSize: PAGE,
	};
}

async function prepare(schema: string, owner: Pool) {
	const pool = open();
	try {
		const role = (await pool.query("select current_user as name")).rows[0].name as string;
		await owner.query(`create schema ${schema};grant usage on schema ${schema} to ${quote(role)};
 alter default privileges in schema ${schema} grant select on tables to ${quote(role)};
 set search_path=${schema};${seed()}`);
		await owner.query("vacuum (analyze) documents");
		await owner.query("vacuum (analyze) members");
	} finally {
		await pool.end();
	}
}

async function screen(schema: string) {
	const pool = open();
	pool.on("error", () => {});
	try {
		const { pid, env } = await withClient(pool, async (client) => ({
			pid: (await client.query("select pg_backend_pid() pid")).rows[0].pid as number,
			env: await environment(client, schema),
		}));
		const idleCpu: Record<string, number[] | undefined> = { beforeCold: await quietHost() };
		ok(idleCpu.beforeCold, "the host stayed busy, the comparison is unrun");
		const coldStart = await cold(schema);

		const handles = await arms(schema, pool);
		const list = await workloads(handles.original);
		// Equal results before any timing, including every key of the complete walks.
		for (const { name, run, mode } of list) {
			const [a, b] = [await run(handles.original[mode]), await run(handles.named[mode])];
			const comparable = (value: unknown) =>
				JSON.stringify(value, (k, v) =>
					typeof v === "bigint" ? `${v}n` : k === "cursor" && v ? "cursor" : v,
				);
			strictEqual(comparable(b), comparable(a), name);
			if (name.includes("traversal"))
				deepStrictEqual(
					(b as { keys: string[] }[]).flatMap((p) => p.keys),
					grantedKeys,
				);
		}

		const comparisons = [];
		idleCpu.beforeScreening = await quietHost();
		ok(idleCpu.beforeScreening, "the host stayed busy, the comparison is unrun");
		const before = await withClient(pool, statements);
		const pairs = args.smoke ? 2 : SCREENING;
		for (const workload of list) {
			progress(`screening ${workload.name}`);
			const start = cpuTimes();
			const samples = await sample(workload, handles, pairs, args.smoke ? 1 : WARMUPS);
			comparisons.push({
				workload: workload.name,
				target: workload.target,
				idleCpu: idleSince(start),
				screening: args.smoke ? undefined : { ...judge(samples, workload.target, false), samples },
			});
		}
		const after = await withClient(pool, statements);
		progress("untimed counters");
		const work = await counters(schema, pool, list);
		const preparation = await withClient(pool, async (client) => {
			strictEqual((await client.query("select pg_backend_pid() pid")).rows[0].pid, pid);
			return {
				beforeScreening: before,
				afterScreening: after,
				afterCounters: await statements(client),
			};
		});

		const state: State = {
			verdict: "PENDING",
			rules: {
				warmups: WARMUPS,
				screeningPairs: SCREENING,
				confirmationPairs: CONFIRMATION,
				regressionLimit: REGRESSION_LIMIT,
				noiseCeiling: NOISE_CEILING,
				targetMedianRatio: TARGET_RATIO,
				minimumIdleCpuToStart: MINIMUM_IDLE,
			},
			environment: env,
			idleCpuBeforeStart: idleCpu,
			results: comparisons.map((comparison) => ({
				...comparison,
				outcome: comparison.screening?.outcome ?? "withheld",
			})),
			work: work.report,
			catalogOnlyMs: args.smoke
				? undefined
				: Object.fromEntries(
						Object.entries(work.catalogMs).map(([arm, ms]) => [
							arm,
							{ p50: rank(ms, 0.5), p95: rank(ms, 0.95), samples: ms },
						]),
					),
			preparation,
			cold: args.smoke ? undefined : coldStart,
			memory: memoryByArm(schema),
			plans: work.plans,
		};
		save(state, schema);
		return state;
	} finally {
		await pool.end();
	}
}

interface Result {
	workload: string;
	target: boolean;
	confirmation?: unknown;
	outcome: string;
}
interface State {
	verdict: string;
	idleCpuBeforeStart: Record<string, number[] | undefined>;
	results: Result[];
	work: { stop: boolean }[];
	planChoice?: unknown;
	[phase: string]: unknown;
}
// Every finished step reaches the file before the next one starts.
function save(state: State, schema: string) {
	const outcomes = state.results.map((r) => r.outcome);
	state.verdict = args.smoke
		? "SMOKE"
		: state.work.some((r) => r.stop) || outcomes.includes("stop")
			? "STOP"
			: outcomes.includes("confirm") || !state.planChoice
				? "PENDING"
				: outcomes.some((o) => o !== "pass")
					? "INCONCLUSIVE"
					: "GO";
	const json = JSON.stringify(state, null, "\t").replaceAll(schema, "fixture");
	if (args.out) writeFileSync(args.out, `${json}\n`);
}

// One clean session for each confirmation, and only one attempt. A started run that
// left no samples was interrupted. It stays unrun and is never repeated.
async function confirm(state: State, schema: string) {
	const pool = open();
	let list: Workload[];
	try {
		list = await workloads((await arms(schema, pool)).original);
	} finally {
		await pool.end();
	}
	for (const result of state.results) {
		if (result.outcome !== "confirm") continue;
		if (result.confirmation === "started") {
			result.outcome = "unrun";
			save(state, schema);
			continue;
		}
		const workload = list.find((w) => w.name === result.workload);
		ok(workload);
		const idle = await quietHost();
		if (!idle) return;
		state.idleCpuBeforeStart[`before confirming ${workload.name}`] = idle;
		result.confirmation = "started";
		save(state, schema);
		progress(`confirming ${workload.name}`);
		const clean = open();
		try {
			const start = cpuTimes();
			const samples = await sample(workload, await arms(schema, clean), CONFIRMATION, WARMUPS);
			const verdict = judge(samples, workload.target, true);
			result.confirmation = {
				...verdict,
				idleCpu: idleSince(start),
				preparation: await withClient(clean, statements),
				samples,
			};
			result.outcome = verdict.outcome;
			save(state, schema);
		} finally {
			await clean.end();
		}
	}
}

function print(state: State) {
	const { plans: _plans, ...summary } = state;
	console.log(JSON.stringify(summary, (k, v) => (k === "samples" ? undefined : v), 2));
}
async function withClient<T>(pool: Pool, work: (client: PoolClient) => Promise<T>) {
	const client = await pool.connect();
	try {
		return await work(client);
	} finally {
		client.release();
	}
}

if (args.memory) {
	ok(args.schema);
	console.log(JSON.stringify(await memory(args.schema, args.memory)));
} else {
	const owner = new Pool({ connectionString: url, max: 1 });
	const schema = `q_${crypto.randomUUID().replaceAll("-", "")}`;
	try {
		await prepare(schema, owner);
		if (args["memory-only"]) console.log(JSON.stringify(memoryByArm(schema), null, 2));
		else {
			const state: State = args.resume
				? JSON.parse(readFileSync(args.resume, "utf8"))
				: await screen(schema);
			await confirm(state, schema);
			if (!state.results.some((r) => r.outcome === "confirm") && !state.planChoice)
				state.planChoice = await planChoice(schema, owner);
			save(state, schema);
			print(state);
		}
	} finally {
		try {
			await owner.query(`drop schema if exists ${schema} cascade`);
		} finally {
			await owner.end();
		}
	}
}
