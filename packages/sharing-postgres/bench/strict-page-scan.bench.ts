/**
 * ROLEBOOK-33 strict listing page cost on a real PostgreSQL server (scan-bound measurement).
 *
 * Run: ROLEBOOK_POSTGRES_TEST_URL=... bun bench/strict-page-scan.bench.ts [samples]
 *
 * The production `createPostgresSharingAdapter` strict page (one checked SERIALIZABLE READ ONLY
 * transaction per attempt) under the public `listAccess()`/`listAccessible()` API, over a tenant of
 * 2,000 initialized resources the actor's tenant-wide grant reaches but whose condition denies:
 * - `all-denied`: every candidate is examined and denied (the scan bound is the only stop);
 * - `mostly-denied`: the same, with the last resource (in candidate order) allowed.
 * Both at limit 1 (adaptive batches of 20, 40, 80, 160 then 200: 13 reads) and limit 100 (batches of
 * 200: 10 reads).
 * Recorded per sample: outcome (page or typed unavailability reason), attempts, candidate and
 * hydration reads, SQL statements sent (including `set_config`), wall latency. Then a bounded
 * concurrency run (8 pages at once on a 6-connection pool) and the delay a concurrent writer sees.
 * Results go to stdout as one JSON document; hardware-sensitive evidence, not a pass/fail test.
 */
import { cpus, loadavg, platform, release } from "node:os";
import {
	AccessListingUnavailableError,
	generateListingCursorKey,
	type SharingAdapter,
} from "@rolebook/sharing";
import { Pool, type PoolClient } from "pg";
import {
	createStrictSharing,
	PROTOTYPE_ACTOR,
	PROTOTYPE_TENANT,
} from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import { setupProjects } from "./project-fixture.js";

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL;
if (!url) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is required");
const SAMPLES = Number(process.argv[2] ?? 10);
const RESOURCES = 2_000;

const schema = `rb33m_${crypto.randomUUID().replaceAll("-", "")}`;
let statements = 0;
let setConfigs = 0;
/** Connections checked out of the pool right now, the most at once, and every hold's length. */
const occupancy = { current: 0, peak: 0, holds: [] as number[] };
const acquiredAt = new WeakMap<object, number>();
const pool = new Pool({
	connectionString: url,
	max: 6,
	idleTimeoutMillis: 5_000,
	options: `-c search_path=${schema}`,
});
pool.on("connect", (client: PoolClient) => {
	const query = client.query.bind(client) as (...args: unknown[]) => unknown;
	(client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args) => {
		statements += 1;
		const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
		if (typeof text === "string" && text.includes("set_config")) setConfigs += 1;
		return query(...args);
	};
});
pool.on("acquire", (client: PoolClient) => {
	occupancy.current += 1;
	occupancy.peak = Math.max(occupancy.peak, occupancy.current);
	acquiredAt.set(client, performance.now());
});
pool.on("release", (_error: unknown, client: PoolClient) => {
	occupancy.current -= 1;
	const at = acquiredAt.get(client);
	if (at !== undefined) occupancy.holds.push(performance.now() - at);
});
type Outcome =
	| {
			readonly ok: true;
			readonly returned: number;
			readonly exhausted: boolean;
			readonly nextCursor: boolean;
	  }
	| { readonly ok: false; readonly reason: string };

/** One `runConsistentPage` invocation's own counters, kept apart from every other invocation's. */
interface Invocation {
	opened: boolean;
	candidateReads: number;
	hydrationReads: number;
	examined: number;
}

/**
 * `adapter` with every strict page invocation counted on its own: whether its session opened (a
 * refusal in prepare/open never calls back), and its candidate reads, hydration reads and examined
 * candidates. A late callback of an abandoned attempt still counts against its own invocation.
 */
function instrument(adapter: SharingAdapter): {
	readonly adapter: SharingAdapter;
	readonly invocations: Invocation[];
} {
	const invocations: Invocation[] = [];
	const run = adapter.runConsistentPage as NonNullable<SharingAdapter["runConsistentPage"]>;
	return {
		invocations,
		adapter: {
			...adapter,
			runConsistentPage: (input, operation) => {
				const invocation: Invocation = {
					opened: false,
					candidateReads: 0,
					hydrationReads: 0,
					examined: 0,
				};
				invocations.push(invocation);
				return run.call(adapter, input, (page) => {
					invocation.opened = true;
					return operation({
						...page,
						listCandidates: async (request) => {
							const answer = await page.listCandidates(request);
							invocation.candidateReads += 1;
							return answer;
						},
						readAccessBatch: async (request) => {
							const answer = await page.readAccessBatch(request);
							invocation.hydrationReads += 1;
							invocation.examined += request.resourceIds.length;
							return answer;
						},
					});
				}) as never;
			},
		},
	};
}

async function main() {
	const environment = {
		backend: "postgresql",
		bun: Bun.version,
		platform: `${platform()} ${release()}`,
		cpus: cpus().length,
		cpuModel: cpus()[0]?.model,
		loadAverageStart: loadavg(),
		server: (await pool.query("SELECT current_setting('server_version') AS v")).rows[0]?.v,
		poolMax: 6,
		resources: RESOURCES,
		samples: SAMPLES,
	};
	const { adapter, identity } = await setupProjects(pool, schema, RESOURCES);
	const key = generateListingCursorKey();
	const results: unknown[] = [];
	for (const world of ["all-denied", "mostly-denied"] as const) {
		await pool.query(`UPDATE "${schema}".project SET visibility = $1 WHERE id = 'r2000'`, [
			world === "mostly-denied" ? "public" : "private",
		]);
		for (const method of ["listAccessible", "listAccess"] as const)
			for (const limit of [1, 100]) {
				const samples: unknown[] = [];
				for (let index = 0; index < SAMPLES; index += 1) {
					const instrumented = instrument(adapter);
					const tenant = createStrictSharing({
						adapter: instrumented.adapter,
						identity,
						listingCursorKey: key,
					}).forTenant({ tenantId: PROTOTYPE_TENANT, actor: PROTOTYPE_ACTOR });
					const before = { statements, setConfigs, holds: occupancy.holds.length };
					const started = performance.now();
					let outcome: Outcome;
					try {
						const page =
							method === "listAccess"
								? await tenant.listAccess({ type: "project", limit })
								: await tenant.listAccessible({ type: "project", action: "read", limit });
						outcome = {
							ok: true,
							returned: page.resources.length,
							exhausted: page.exhausted,
							nextCursor: page.nextCursor !== undefined,
						};
					} catch (error) {
						if (!(error instanceof AccessListingUnavailableError)) throw error;
						outcome = { ok: false, reason: error.reason };
					}
					const expected = world === "all-denied" ? 0 : 1;
					// The known fixture outcome: every candidate examined, the expected count, exhausted.
					if (
						outcome.ok &&
						(outcome.returned !== expected ||
							!outcome.exhausted ||
							outcome.nextCursor ||
							instrumented.invocations.at(-1)?.examined !== 2_000 ||
							instrumented.invocations.some((call) => call.examined > 2_000))
					)
						throw new Error(
							`unexpected ${world} ${method} ${limit} outcome: ${JSON.stringify({ outcome, invocations: instrumented.invocations })}`,
						);
					const holds = occupancy.holds.slice(before.holds);
					samples.push({
						latencyMs: Math.round((performance.now() - started) * 10) / 10,
						// The page's connection checkout(s): the snapshot transaction's whole hold.
						connectionHoldMs: holds.map((hold) => Math.round(hold * 10) / 10),
						outcome,
						invocations: instrumented.invocations.length,
						openedSessions: instrumented.invocations.filter((call) => call.opened).length,
						perInvocation: instrumented.invocations,
						statements: statements - before.statements,
						setConfigs: setConfigs - before.setConfigs,
					});
				}
				results.push({ world, method, limit, samples });
			}
	}

	// Bounded concurrency: 8 worst-case pages at once on a 6-connection pool, while a writer commits
	// small transactions on the same pool; the writer's latency shows any blocking or queueing.
	await pool.query(`UPDATE "${schema}".project SET visibility = 'private' WHERE id = 'r2000'`);
	const concurrent = 8;
	const tenant = createStrictSharing({ adapter, identity, listingCursorKey: key }).forTenant({
		tenantId: PROTOTYPE_TENANT,
		actor: PROTOTYPE_ACTOR,
	});
	const writerLatencies: number[] = [];
	let writing = true;
	const writer = (async () => {
		let n = 0;
		while (writing) {
			const started = performance.now();
			await pool.query(
				`UPDATE "${schema}".project SET version = $1 WHERE workspace_id = $2 AND id = 'r0001'`,
				[String(++n), PROTOTYPE_TENANT],
			);
			writerLatencies.push(performance.now() - started);
			await Bun.sleep(5);
		}
	})();
	occupancy.peak = occupancy.current;
	const holdsBefore = occupancy.holds.length;
	const startedAll = performance.now();
	const concurrentOutcomes = await Promise.all(
		Array.from({ length: concurrent }, async () => {
			const started = performance.now();
			try {
				const page = await tenant.listAccessible({ type: "project", action: "read", limit: 1 });
				return {
					latencyMs: Math.round(performance.now() - started),
					ok: true,
					returned: page.resources.length,
				};
			} catch (error) {
				if (!(error instanceof AccessListingUnavailableError)) throw error;
				return {
					latencyMs: Math.round(performance.now() - started),
					ok: false,
					reason: error.reason,
				};
			}
		}),
	);
	const concurrentWallMs = Math.round(performance.now() - startedAll);
	writing = false;
	await writer;
	const sortedWriter = [...writerLatencies].sort((a, b) => a - b);
	const after = (
		await pool.query(
			"SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle'",
		)
	).rows[0]?.n;
	console.log(
		JSON.stringify(
			{
				environment: { ...environment, loadAverageEnd: loadavg() },
				results,
				concurrency: {
					pages: concurrent,
					poolMax: 6,
					wallMs: concurrentWallMs,
					outcomes: concurrentOutcomes,
					writer: {
						commits: sortedWriter.length,
						p50Ms: sortedWriter[Math.floor(sortedWriter.length / 2)],
						maxMs: sortedWriter.at(-1),
					},
					peakCheckedOutConnections: occupancy.peak,
					connectionHoldMsMax: Math.round(Math.max(...occupancy.holds.slice(holdsBefore))),
					checkedOutAfter: occupancy.current,
					// Includes this observing query's own session.
					activeServerSessionsAfter: after,
				},
			},
			null,
			2,
		),
	);
}

try {
	await main();
} finally {
	await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
	await pool.end();
}
