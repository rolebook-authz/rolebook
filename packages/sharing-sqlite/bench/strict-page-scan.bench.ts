/**
 * ROLEBOOK-33 strict listing page cost on SQLite (scan-bound measurement).
 *
 * Run: bun bench/strict-page-scan.bench.ts [samples]
 *
 * The production `createSqliteSharingAdapter` strict page (a clock-only worker lease, then one
 * `BEGIN DEFERRED` data lease per attempt, both inside the 2 s page) under the public
 * `listAccess()`/`listAccessible()` API, over a file-backed WAL database in `$TMPDIR` (recorded),
 * with 2,000 initialized resources the actor's tenant-wide grant reaches but whose condition denies:
 * `all-denied`, and `mostly-denied` (the last resource allowed). Both at limit 1 and limit 100.
 * Recorded per sample: outcome (page or typed unavailability reason), attempts, candidate and
 * hydration reads, worker leases and statements, wall latency. Then 8 concurrent worst-case pages
 * on a 4-worker executor while a second bun:sqlite connection commits small writes (the WAL
 * writer's latency). Results go to stdout as JSON: hardware-sensitive evidence, not a test.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, loadavg, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { trustedResource } from "@rolebook/core";
import {
	AccessListingUnavailableError,
	generateListingCursorKey,
	type SharingAdapter,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	ACTOR_ASSIGNMENTS,
	createStrictSharing,
	PROTOTYPE_ACTOR,
	PROTOTYPE_TENANT,
} from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import { createBunSqliteQueryExecutorWithHost } from "../src/bun-query-executor.js";
import { bunQueryWorkerHost, type QueryWorkerHost } from "../src/bun-query-host.js";
import {
	applyResourceSharingMigrations,
	createSqliteSharingAdapter,
	type SqliteResourceDescriptor,
} from "../src/index.js";
import { createSqliteLocalIdentityProjection } from "../src/local-identity-projection.js";

const SAMPLES = Number(process.argv[2] ?? 10);
const RESOURCES = 2_000;
const WORKERS = 4;

const directory = mkdtempSync(join(tmpdir(), "rolebook-33-scan-"));
const filename = join(directory, "scan.db");
const counts = { leases: 0, statements: 0 };
const host: QueryWorkerHost = (file, events) => {
	const handle = bunQueryWorkerHost(file, events);
	return {
		...handle,
		post(message) {
			const parsed = JSON.parse(message) as { op?: string; mode?: string };
			if (parsed.op === "begin" && parsed.mode === "lease") counts.leases += 1;
			if (parsed.op === "query" || parsed.op === "tx-query") counts.statements += 1;
			handle.post(message);
		},
	};
};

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
	const setup = new Database(filename);
	setup.run("PRAGMA journal_mode = WAL");
	setup.run(
		"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'private', PRIMARY KEY (workspace_id, id))",
	);
	setup.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	setup.run(
		"INSERT INTO identity_projection VALUES (?, 'user', 'alice', 1, 1, ?, '[]', '{}', NULL), (?, 'user', 'owner', 1, 1, '[]', '[]', '{}', NULL)",
		[PROTOTYPE_TENANT, JSON.stringify(ACTOR_ASSIGNMENTS), PROTOTYPE_TENANT],
	);
	setup.close();
	const executor = createBunSqliteQueryExecutorWithHost(
		{ filename, maxConnections: WORKERS },
		host,
	);
	// Every worker and the writer connection close whatever happens, setup errors included.
	let writer: Database | undefined;
	try {
		const resource = {
			resourceType: "project",
			table: "project",
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "project",
			resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
				trustedResource(
					{ type: "project", id: String(row.id) },
					[{ type: "workspace", id: String(row.workspace_id) }],
					{ public: row.visibility === "public" },
				),
		} as const satisfies SqliteResourceDescriptor;
		await applyResourceSharingMigrations(executor, resource);
		const db = new Database(filename);
		writer = db;
		db.run("PRAGMA busy_timeout = 5000");
		db.transaction(() => {
			const project = db.prepare(
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')",
			);
			const owner = db.prepare(
				"INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id) VALUES (?, ?, 'user', 'owner', 0, 'user', 'owner', ?)",
			);
			for (let n = 1; n <= RESOURCES; n += 1) {
				const id = `r${String(n).padStart(4, "0")}`;
				project.run(PROTOTYPE_TENANT, id);
				owner.run(PROTOTYPE_TENANT, id, `inc-${id}`);
			}
		})();
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		const identity: TenantIdentityAdapter = {
			async resolvePrincipal(input) {
				return (
					await projection.identity.resolveQueryPrincipalInTransaction({
						executor,
						...input,
						evaluatedAt: new Date().toISOString(),
					})
				).principal;
			},
			async matchesInvitationRecipient() {
				return false;
			},
		};
		const adapter = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			pageIdentity: { source: identity, resolver: projection.identity },
		});
		const environment = {
			backend: "sqlite (file WAL, worker query executor)",
			bun: Bun.version,
			sqlite: db.query<{ v: string }, []>("SELECT sqlite_version() AS v").get()?.v,
			platform: `${platform()} ${release()}`,
			cpus: cpus().length,
			cpuModel: cpus()[0]?.model,
			storage: filename,
			workers: WORKERS,
			loadAverageStart: loadavg(),
			resources: RESOURCES,
			samples: SAMPLES,
		};
		const key = generateListingCursorKey();
		const results: unknown[] = [];
		for (const world of ["all-denied", "mostly-denied"] as const) {
			db.run("UPDATE project SET visibility = ? WHERE id = 'r2000'", [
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
						const before = { ...counts };
						const started = performance.now();
						let outcome:
							| { ok: true; returned: number; exhausted: boolean; nextCursor: boolean }
							| { ok: false; reason: string };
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
						samples.push({
							latencyMs: Math.round((performance.now() - started) * 10) / 10,
							outcome,
							invocations: instrumented.invocations.length,
							openedSessions: instrumented.invocations.filter((call) => call.opened).length,
							perInvocation: instrumented.invocations,
							leases: counts.leases - before.leases,
							statements: counts.statements - before.statements,
						});
					}
					results.push({ world, method, limit, samples });
				}
		}

		db.run("UPDATE project SET visibility = 'private' WHERE id = 'r2000'");
		const concurrent = 8;
		const tenant = createStrictSharing({ adapter, identity, listingCursorKey: key }).forTenant({
			tenantId: PROTOTYPE_TENANT,
			actor: PROTOTYPE_ACTOR,
		});
		const writerLatencies: number[] = [];
		let writing = true;
		const write = db.prepare("UPDATE project SET version = ? WHERE id = 'r0001'");
		const writerLoop = (async () => {
			let n = 0;
			while (writing) {
				const started = performance.now();
				write.run(`v${++n}`);
				writerLatencies.push(performance.now() - started);
				await Bun.sleep(5);
			}
		})();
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
		await writerLoop;
		const sortedWriter = [...writerLatencies].sort((a, b) => a - b);
		console.log(
			JSON.stringify(
				{
					environment: { ...environment, loadAverageEnd: loadavg() },
					results,
					concurrency: {
						pages: concurrent,
						workers: WORKERS,
						wallMs: concurrentWallMs,
						outcomes: concurrentOutcomes,
						walWriter: {
							commits: sortedWriter.length,
							p50Ms: sortedWriter[Math.floor(sortedWriter.length / 2)],
							maxMs: sortedWriter.at(-1),
						},
					},
				},
				null,
				2,
			),
		);
	} finally {
		writer?.close();
		await executor.close();
	}
}

try {
	await main();
} finally {
	rmSync(directory, { recursive: true, force: true });
}
