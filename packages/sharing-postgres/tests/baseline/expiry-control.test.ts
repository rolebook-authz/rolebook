import { afterAll, describe, expect, test } from "bun:test";
import {
	AccessListingUnavailableError,
	type SharingAdapter,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool, type PoolClient } from "pg";
import {
	observePages,
	type PageHooks,
	type PageObservations,
} from "../../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import { createPostgresSharingAdapter, type PostgresResourceDescriptor } from "../../src/index.js";
import { createPgExecutor } from "../../src/pg-executor.js";
import { postgresTestUrl } from "../postgres-gate.js";
import {
	bucketSum,
	countingPoolSource,
	counterexampleCandidateSql,
	type DriverCounts,
	originalCandidateSql,
	trustedTable,
} from "./expiry-control.js";
import {
	FLAT_ACTOR,
	FLAT_MEMBER_ROLES,
	FLAT_OWNERSHIP_ROLE,
	FLAT_POLICY,
	FLAT_ROWS,
	FLAT_TEAM,
	FLAT_TENANT,
	type FlatSeed,
	flatAllIds,
	flatExpectedGrants,
	flatId,
	seedFlat,
} from "./flat.js";

/*
 * Expiry controls over the GS flat fixture on real PostgreSQL (the 13,000-project tenant whose first
 * 3,000 memberships expired in 2020). Everything runs through the original legacy `createSharing`
 * listing over the production adapter; nothing here changes runtime SQL or answers a request.
 *
 * - ec.original.*: the full ordered walk at limits 25 and 100, with request and driver counts
 *   pinned separately. Driver calls are counted at the test-owned pool, below `createPgExecutor`.
 * - ec.fail.*: ten corrupt-evidence cases on fresh seeds (five faults at an expired-only target and
 *   at a live one). Each walk must reach `snapshot_unavailable`. The refused request exposes no data.
 * - ec.counterexample: beside each refusal, a hand-written candidate query with the rejected expiry
 *   filter on the member branch, at the refused page's own instant. It skips four of the five
 *   expired-only corrupt targets the original path refuses, so the filter stays rejected.
 * - ec.boundary.*: the filter's microsecond boundary in SQL, and the listing-level overlap, live
 *   group deny and seal-crossing retry, with uuid-page-evidence.integration.test.ts as the oracle.
 *
 * Records are aggregate counts and outcomes only: no row data, identifiers or connection details.
 * Only a complete passing run with ec.environment.referenceGate = "eligible" qualifies.
 * Run (requires a disposable restricted PostgreSQL 18 database with C order for the full gate):
 *   ROLEBOOK_REQUIRE_POSTGRES=1 bun test packages/sharing-postgres/tests/baseline/expiry-control.test.ts --timeout 120000
 */

const WALK_TIMEOUT = 300_000;
const CASE_TIMEOUT = 180_000;
const MAX_REQUESTS = 1_000;
const C_ORDER = "C-order reference";

interface Environment {
	readonly order: string;
	readonly serverVersion: string;
	readonly provider: string;
	readonly locale: string;
	readonly encoding: string;
	readonly reference: boolean;
}

const open = new Set<{ dispose(): Promise<void> }>();

afterAll(async () => {
	await Promise.all([...open].map((fixture) => fixture.dispose()));
}, 120_000);

type Tenant = ReturnType<ReturnType<typeof createSharing>["forTenant"]>;

interface DecoderProbe {
	/** The target ID whose decoder invocations are counted. */
	readonly target: string;
	/** Throw from the decoder on the target. */
	readonly fail: boolean;
	calls: number;
}

// The page observer counts completed operations independently of the test pool.
// Candidate reads return one list per query. Hydration can fail after reading its rows.
function observeBatches(hooks: PageHooks) {
	let candidates = 0;
	let hydrated = 0;
	return {
		hooks: {
			...hooks,
			afterCandidateBatch(info) {
				candidates++;
				return hooks.afterCandidateBatch?.(info);
			},
			afterHydrateBatch(info) {
				hydrated++;
				return hooks.afterHydrateBatch?.(info);
			},
		} satisfies PageHooks,
		evidence(counts: DriverCounts, retries: number) {
			// This fixture counts attempts at the SQL boundary. Failures before a query
			// is dispatched are outside that measurement.
			expect(candidates + counts.failedBuckets.candidate).toBe(counts.buckets.candidate);
			expect(counts.hydrationStarts).toBeGreaterThanOrEqual(hydrated);
			return {
				pageRetries: retries,
				candidate: {
					attempts: counts.buckets.candidate,
					failures: counts.failedBuckets.candidate,
					rows: counts.rows.candidate,
				},
				hydration: {
					attempts: counts.hydrationStarts,
					failures: counts.hydrationStarts - hydrated,
					rows: counts.rows.hydration,
				},
			};
		},
	};
}

interface Fixture {
	readonly pool: Pool;
	readonly schema: string;
	readonly seed: FlatSeed;
	readonly ids: readonly string[];
	readonly grants: readonly string[];
	readonly reordered: boolean;
	readonly environment: Environment;
	readonly counter: ReturnType<typeof countingPoolSource>;
	/** A legacy (unversioned, unbound) listing for alice over a fresh observed adapter. */
	listing(
		hooks?: PageHooks,
		decoder?: DecoderProbe,
	): {
		readonly tenant: Tenant;
		readonly observed: PageObservations;
		readonly outcomes: readonly (AccessListingUnavailableError["reason"] | "success")[];
		readonly batches: ReturnType<typeof observeBatches>;
	};
	dispose(): Promise<void>;
}

async function prepare(): Promise<Fixture> {
	const schema = `rbec_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 6,
		idleTimeoutMillis: 1_000,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	let disposed = false;
	const fixture = {
		async dispose() {
			if (disposed) return;
			disposed = true;
			open.delete(fixture);
			try {
				await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
			} finally {
				await pool.end();
			}
		},
	};
	open.add(fixture);
	const seed = await seedFlat(pool, { schema, expiredPrefix: true });
	// Order only the independent fixture IDs here. Neither the candidate query nor the
	// production listing supplies the expected grant set.
	const environment = await databaseEnvironment(pool);
	const numeric = flatAllIds();
	const ids = environment.reference
		? numeric
		: (
				await pool.query<{ id: string }>(
					"SELECT id FROM unnest($1::text[]) AS ids(id) ORDER BY id",
					[numeric],
				)
			).rows.map((row) => row.id);
	const reordered = ids.some((id, i) => id !== numeric[i]);
	const allowed = new Set(flatExpectedGrants());
	const grants = ids.filter((id) => allowed.has(id));
	const counter = countingPoolSource(pool);
	const executor = createPgExecutor(counter.source);
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return (await seed.projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
				.principal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const cursorKey = generateListingCursorKey();
	const listing = (hooks: PageHooks = {}, decoder?: DecoderProbe) => {
		const descriptor: PostgresResourceDescriptor = decoder
			? {
					...seed.descriptor,
					resourceFromRow: (row) => {
						if (row.id === decoder.target) {
							decoder.calls += 1;
							if (decoder.fail) throw new Error("injected decoder failure");
						}
						return seed.descriptor.resourceFromRow(row);
					},
				}
			: seed.descriptor;
		const batches = observeBatches(hooks);
		const adapter = observePages(
			createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: seed.projection.lockEligibleSubjects,
				pageIdentity: { source: identity, resolver: seed.projection.identity },
			}),
			batches.hooks,
		);
		const outcomes: (AccessListingUnavailableError["reason"] | "success")[] = [];
		const run = adapter.runConsistentPage?.bind(adapter);
		if (!run) throw new Error("Missing consistent page runner");
		const observedRun: NonNullable<SharingAdapter["runConsistentPage"]> = async (
			input,
			operation,
		) => {
			try {
				const result = await run(input, operation);
				outcomes.push("success");
				return result;
			} catch (error) {
				if (error instanceof AccessListingUnavailableError) outcomes.push(error.reason);
				throw error;
			}
		};
		const tenant = createSharing({
			definition: defineSharing({
				policy: FLAT_POLICY,
				resources: {
					project: {
						memberRoles: FLAT_MEMBER_ROLES,
						ownershipRole: FLAT_OWNERSHIP_ROLE,
						actions: { read: "project:read", manage: "project:manage" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
						adapter: { ...adapter, runConsistentPage: observedRun },
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			listingCursorKey: cursorKey,
		}).forTenant({ tenantId: FLAT_TENANT, actor: FLAT_ACTOR });
		return { tenant, observed: adapter.observed, outcomes, batches };
	};
	return Object.assign(fixture, {
		pool,
		schema,
		seed,
		environment,
		ids,
		grants,
		reordered,
		counter,
		listing,
	});
}

/** A fallback can verify the workload, but only PostgreSQL 18 with C order qualifies as reference. */
async function databaseEnvironment(pool: Pool): Promise<Environment> {
	const result = await pool.query<{
		version: string;
		major: number;
		encoding: string;
		provider: string;
		datcollate: string;
		locale: string | null;
	}>(
		`SELECT current_setting('server_version') AS version,
  current_setting('server_version_num')::int / 10000 AS major,
  current_setting('server_encoding') AS encoding,
  COALESCE(to_jsonb(d)->>'datlocprovider', 'c') AS provider, d.datcollate,
  COALESCE(to_jsonb(d)->>'datlocale', to_jsonb(d)->>'daticulocale') AS locale
FROM pg_catalog.pg_database d WHERE d.datname = current_database()`,
	);
	const row = result.rows[0];
	if (!row || row.encoding !== "UTF8") throw new Error("expected a UTF8 database");
	const locale = row.provider === "c" ? row.datcollate : row.locale;
	if (!locale) throw new Error("missing provider locale");
	const reference =
		row.major === 18 &&
		(row.provider === "c" || row.provider === "b") &&
		(locale === "C" || locale === "POSIX");
	return {
		serverVersion: row.version,
		encoding: row.encoding,
		provider: row.provider,
		locale,
		reference,
		order: reference ? C_ORDER : `fallback (PostgreSQL ${row.major}, ${row.provider}, ${locale})`,
	};
}

function record(caseId: string, environment: Environment, fields: Record<string, unknown>): void {
	console.log(
		`EC_RECORD ${JSON.stringify({
			suite: "expiry-control",
			caseId,
			configuration: environment.order,
			reference: environment.reference,
			runtime: `bun ${Bun.version}`,
			driver: "pg",
			...fields,
		})}`,
	);
}

interface CapturedPage {
	readonly ids: readonly string[];
	readonly continuation: string | undefined;
	readonly exhausted: boolean;
}

function list(tenant: Tenant, limit: number, cursor: string | undefined) {
	return tenant.listAccessible({
		type: "project",
		action: "read",
		limit,
		...(cursor === undefined ? {} : { cursor }),
	});
}

async function request(tenant: Tenant, limit: number, cursor?: string): Promise<CapturedPage> {
	const page = await list(tenant, limit, cursor);
	expect(typeof page.exhausted).toBe("boolean");
	expect(
		page.exhausted
			? page.nextCursor === undefined
			: typeof page.nextCursor === "string" && page.nextCursor.length > 0,
	).toBe(true);
	if (page.resources.length === 0) {
		// Check the unversioned page before projecting it. Do not print an unexpected payload.
		expect(
			Reflect.ownKeys(page).every(
				(key) => key === "resources" || key === "nextCursor" || key === "exhausted",
			),
		).toBe(true);
		expect(Reflect.ownKeys(page.resources).every((key) => key === "length")).toBe(true);
	}
	return Object.freeze({
		ids: Object.freeze(page.resources.map((entry) => entry.resource.id)),
		continuation: page.nextCursor,
		exhausted: page.exhausted,
	});
}

/** Walk to exhaustion; a refusal, a repeated or missing continuation or a runaway walk fails. */
async function walk(tenant: Tenant, limit: number, counter: Fixture["counter"]) {
	const checkpoints: Record<string, { requests: number; driverCalls: number; elapsedMs: number }> =
		{};
	let granted = 0;
	const started = performance.now();
	const pages: CapturedPage[] = [];
	const continuations = new Set<string>();
	let cursor: string | undefined;
	for (;;) {
		if (pages.length >= MAX_REQUESTS) throw new Error("traversal failed: too many requests");
		const page = await request(tenant, limit, cursor);
		pages.push(page);
		granted += page.ids.length;
		const progress = {
			requests: pages.length,
			driverCalls: counter.counts().total,
			elapsedMs: Math.round(performance.now() - started),
		};
		checkpoints.first ??= progress;
		if (granted > 0) checkpoints.firstUseful ??= progress;
		if (granted >= 5_000) checkpoints.halfway ??= progress;
		if (page.exhausted) checkpoints.complete = progress;
		if (page.exhausted) {
			if (page.continuation !== undefined)
				throw new Error("traversal failed: an exhausted page carried a continuation");
			return { pages, checkpoints };
		}
		if (page.continuation === undefined || continuations.has(page.continuation))
			throw new Error("traversal failed: a missing or repeated continuation");
		continuations.add(page.continuation);
		cursor = page.continuation;
	}
}

interface Drained {
	/** Requests made, the refused one included. */
	readonly requests: number;
	/** Grants returned by earlier successful requests. */
	readonly priorGrants: readonly string[];
	readonly error: unknown;
}

/** Drain past empty continuations until the listing refuses or the walk ends without one. */
async function drain(tenant: Tenant, limit: number): Promise<Drained> {
	const priorGrants: string[] = [];
	let cursor: string | undefined;
	for (let requests = 1; requests <= MAX_REQUESTS; requests += 1) {
		let page: CapturedPage;
		try {
			page = await request(tenant, limit, cursor);
		} catch (error) {
			return { requests, priorGrants, error };
		}
		priorGrants.push(...page.ids);
		if (page.exhausted || page.continuation === undefined)
			return { requests, priorGrants, error: undefined };
		cursor = page.continuation;
	}
	throw new Error("drain failed: too many requests");
}

/** Reject extra payloads, even non-enumerable or nested ones, without printing their contents. */
function assertRedacted(error: AccessListingUnavailableError): void {
	const builtins = new Set(Reflect.ownKeys(new Error("")));
	expect(
		Reflect.ownKeys(error).every(
			(key) => builtins.has(key) || key === "name" || key === "code" || key === "reason",
		),
	).toBe(true);
	expect(error.name === "AccessListingUnavailableError").toBe(true);
	expect(error.code === REFUSAL.code && error.reason === REFUSAL.reason).toBe(true);
	expect(error.message === "access listing unavailable: snapshot_unavailable").toBe(true);
	expect(error.cause === undefined).toBe(true);
	expect(error.stack?.includes("proj_") ?? false).toBe(false);
}

/** Counts of one walk: requests, driver calls by bucket, and page sessions. */
function walkEvidence(requests: number, counts: DriverCounts, pages: number) {
	return {
		requests,
		pageSessions: pages,
		driverCalls: counts.total,
		driverFailures: counts.failures,
		buckets: counts.buckets,
	};
}

const server = postgresTestUrl ? describe : describe.skip;

/** The member-role labels the listing's candidate plan passes for project:read. */
const READ_MEMBER_ROLES = ["viewer"] as const;
const PRINCIPAL_TYPES = [FLAT_ACTOR.type, FLAT_TEAM.type];
const PRINCIPAL_IDS = [FLAT_ACTOR.id, FLAT_TEAM.id];

/** Two candidate lists from the same snapshot. No hydration or listing is run here. */
async function candidatePair(fixture: Fixture, instant: string, sql: PoolClient) {
	const base = [
		FLAT_TENANT,
		null,
		PRINCIPAL_TYPES,
		PRINCIPAL_IDS,
		[],
		FLAT_ROWS + 1,
		READ_MEMBER_ROLES,
	];
	const original = await sql.query<{ resource_id: string }>(
		originalCandidateSql(fixture.schema),
		base,
	);
	const counterexample = await sql.query<{ resource_id: string }>(
		counterexampleCandidateSql(fixture.schema),
		[...base, instant],
	);
	return {
		original: original.rows.map((row) => row.resource_id),
		counterexample: counterexample.rows.map((row) => row.resource_id),
	};
}

async function inSnapshot<T>(
	fixture: Fixture,
	run: (client: PoolClient) => Promise<T>,
): Promise<T> {
	const own = await fixture.pool.connect();
	try {
		await own.query("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
		const result = await run(own);
		await own.query("COMMIT");
		return result;
	} catch (error) {
		await own.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		own.release();
	}
}

test("driver accounting waits for the last rollback failure and discarded client", async () => {
	const failure = new Error("late rollback failure");
	let failRollback!: () => void;
	const counter = countingPoolSource({
		async connect() {
			return {
				query() {
					return new Promise<never>((_, reject) => {
						failRollback = () => reject(failure);
					});
				},
				release() {},
			};
		},
	});
	const client = await counter.source.connect();
	const rollback = client.query("ROLLBACK");
	const snapshot = counter.settledCounts();
	failRollback();
	try {
		await expect(rollback).rejects.toBe(failure);
	} finally {
		client.release(true);
	}
	const counts = await snapshot;
	expect(counts.total).toBe(1);
	expect(counts.failures).toBe(1);
	expect(counts.failedBuckets.transaction).toBe(1);
});

server("expiry controls: the original full path over the GS fixture", () => {
	let shared: Fixture | undefined;
	const main = async () => {
		shared ??= await prepare();
		return shared;
	};

	test(
		"ec.environment: distinguish the PostgreSQL 18 reference from fallback checks",
		async () => {
			const fixture = await main();
			const env = fixture.environment;
			record("ec.environment", env, {
				serverVersion: env.serverVersion,
				encoding: env.encoding,
				provider: env.provider,
				locale: env.locale,
				reordered: fixture.reordered,
				referenceGate: env.reference ? "eligible" : "unrun",
			});
			expect(env.encoding).toBe("UTF8");
		},
		CASE_TIMEOUT,
	);

	test(
		"ec.driver: one call can return multiple result sets",
		async () => {
			const fixture = await main();
			const counter = countingPoolSource(fixture.pool);
			const client = await counter.source.connect();
			try {
				const response: unknown = await client.query("SELECT 1 AS n; SELECT 2 AS n", []);
				expect(response).toMatchObject([{ rows: [{ n: 1 }] }, { rows: [{ n: 2 }] }]);
				const counts = counter.counts();
				expect(counts.total).toBe(1);
				expect(bucketSum(counts)).toBe(1);
				expect(counts.rows.unclassified).toBe(2);
				expect(counts.failures).toBe(0);
				record("ec.driver", fixture.environment, {
					calls: counts.total,
					rows: counts.rows.unclassified,
					failures: counts.failures,
				});
			} finally {
				client.release();
			}
		},
		CASE_TIMEOUT,
	);

	for (const limit of [25, 100] as const) {
		test(
			`ec.original.limit-${limit}: the ordered 10,000 live grants, counts pinned`,
			async () => {
				const fixture = await main();
				const offered: (readonly string[])[] = [];
				const { tenant, observed, batches } = fixture.listing({
					afterCandidateBatch({ candidateIds }) {
						offered.push(candidateIds);
					},
				});
				fixture.counter.reset();
				const { pages, checkpoints } = await walk(tenant, limit, fixture.counter);
				const counts = await fixture.counter.settledCounts();
				// Compare after the measured walk. Listings can fetch overlapping batches
				// when the page fills before its last candidate.
				const instant = observed.evaluatedAt[0];
				if (!instant) throw new Error("no page instant was captured");
				const { original } = await inSnapshot(fixture, (client) =>
					candidatePair(fixture, instant, client),
				);
				expect(original).toEqual([...fixture.ids]);
				const positions = new Map(original.map((id, i) => [id, i]));
				const seen = new Set<string>();
				for (const batch of offered) {
					const start = positions.get(batch[0] ?? "");
					if (start === undefined || !batch.every((id, i) => original[start + i] === id))
						throw new Error("candidate batch differs from the original union");
					for (const id of batch) seen.add(id);
				}
				expect(seen.size).toBe(FLAT_ROWS);
				const ids = pages.flatMap((page) => page.ids);
				const expected = fixture.grants;
				expect(ids.slice(0, 50)).toEqual(expected.slice(0, 50));
				expect(ids).toEqual([...expected]);
				expect(new Set(ids).size).toBe(ids.length);
				if (fixture.environment.reference && limit === 25) {
					expect(pages[0]?.ids).toEqual([]);
					expect(pages[0]?.exhausted).toBe(false);
					expect(pages[0]?.continuation).toBeDefined();
					expect(pages[1]?.ids).toEqual(expected.slice(0, 25));
				}
				expect(bucketSum(counts)).toBe(counts.total);
				const logical = batches.evidence(counts, observed.pages - pages.length);
				expect(logical.hydration.failures).toBe(0);
				const evidence = walkEvidence(pages.length, counts, observed.pages);
				record(`ec.original.limit-${limit}`, fixture.environment, {
					...evidence,
					logical,
					checkpoints,
					distinctCandidates: seen.size,
					grants: ids.length,
					emptyPages: pages.filter((page) => page.ids.length === 0).length,
				});
				expect(counts.failures).toBe(0);
				expect(counts.buckets.unclassified).toBe(0);
				if (!fixture.environment.reference) return;
				expect(evidence).toEqual(PINNED_WALKS[limit]);
				expect(pages[0]?.ids.length).toBe(0);
				expect(pages.slice(1).every((page) => page.ids.length === limit)).toBe(true);
				// One page costs 21 calls plus 22 per batch. At limit 25 the first batch
				// holds 100 candidates, then 200. At limit 100 every batch holds 200.
				expect(checkpoints.first?.driverCalls).toBe(limit === 25 ? 263 : 241);
				expect(checkpoints.firstUseful?.driverCalls).toBe(limit === 25 ? 416 : 394);
			},
			WALK_TIMEOUT,
		);
	}
});

/**
 * Pinned on PostgreSQL 18 with C order. A change is a regression to explain before re-pinning.
 * Limit 25: one empty prefix page, then 400 full pages; limit 100: one empty, then 100 full.
 */
const PINNED_WALKS: Readonly<Record<25 | 100, ReturnType<typeof walkEvidence>>> = {
	25: {
		requests: 401,
		pageSessions: 401,
		driverCalls: 17_573,
		driverFailures: 0,
		buckets: {
			transaction: 10_591,
			authority: 4_917,
			candidate: 416,
			hydration: 1_248,
			seal: 401,
			other: 0,
			unclassified: 0,
		},
	},
	100: {
		requests: 101,
		pageSessions: 101,
		driverCalls: 4_651,
		driverFailures: 0,
		buckets: {
			transaction: 2_780,
			authority: 1_310,
			candidate: 115,
			hydration: 345,
			seal: 101,
			other: 0,
			unclassified: 0,
		},
	},
};

type Fault =
	| "owner-deleted"
	| "owner-empty-subject"
	| "revision-negative"
	| "app-row-removed"
	| "decoder-throws";

const FAULTS: readonly Fault[] = [
	"owner-deleted",
	"owner-empty-subject",
	"revision-negative",
	"app-row-removed",
	"decoder-throws",
];

/** proj_00001 is expired-only (owner_other, alice's membership expired); proj_03001 is live. */
const TARGETS = { expired: flatId(1), live: flatId(3001) } as const;

async function applyFault(fixture: Fixture, fault: Fault, target: string): Promise<void> {
	const table = (name: string) => trustedTable(fixture.schema, name);
	const key = [FLAT_TENANT, target];
	const one = async (sql: string) => {
		const result = await fixture.pool.query(sql, key);
		expect(result.rowCount).toBe(1);
	};
	switch (fault) {
		case "owner-deleted":
			return one(
				`DELETE FROM ${table("project_rolebook_owner")} WHERE tenant_id = $1 AND resource_id = $2`,
			);
		case "owner-empty-subject":
			return one(
				`UPDATE ${table("project_rolebook_owner")} SET subject_id = '' WHERE tenant_id = $1 AND resource_id = $2`,
			);
		case "revision-negative":
			return one(
				`UPDATE ${table("project")} SET rolebook_sharing_revision = -1 WHERE tenant_id = $1 AND id = $2`,
			);
		case "app-row-removed": {
			// Both resource foreign keys cascade; drop them in this isolated schema only, so the
			// owner and membership rows outlive the application row.
			const keys = await fixture.pool.query<{ relation: string; name: string }>(
				`SELECT c.conrelid::regclass::text AS relation, c.conname AS name
FROM pg_catalog.pg_constraint c
WHERE c.contype = 'f' AND c.confrelid = to_regclass($1)
  AND c.conrelid IN (to_regclass($2), to_regclass($3))
ORDER BY c.conname`,
				[table("project"), table("project_rolebook_owner"), table("project_rolebook_member")],
			);
			expect(keys.rows.length).toBe(2);
			for (const row of keys.rows)
				await fixture.pool.query(
					`ALTER TABLE ${row.relation} DROP CONSTRAINT "${row.name.replaceAll('"', '""')}"`,
				);
			return one(`DELETE FROM ${table("project")} WHERE tenant_id = $1 AND id = $2`);
		}
		case "decoder-throws":
			return;
	}
}

const REFUSAL = { code: "ACCESS_LISTING_UNAVAILABLE", reason: "snapshot_unavailable" } as const;

/** Only validated refusals whose fixture cleanup also succeeded enter the summary. */
const results = new Map<
	string,
	{ state: "expired" | "live"; skipped: boolean; environment: Environment }
>();

server("expiry controls: ten corrupt-evidence cases and the rejected filter", () => {
	for (const [state, target] of Object.entries(TARGETS) as ["expired" | "live", string][]) {
		for (const fault of FAULTS) {
			const caseId = `ec.fail.${fault}.${state}`;
			test(
				`${caseId}: drains to snapshot_unavailable, refused request exposes no data`,
				async () => {
					const fixture = await prepare();
					let skipped: boolean;
					try {
						await applyFault(fixture, fault, target);
						const decoder: DecoderProbe = { target, fail: fault === "decoder-throws", calls: 0 };
						let lastOffered: readonly string[] = [];
						let targetHydrated = false;
						const { tenant, observed, batches } = fixture.listing(
							{
								onPage: () => {
									lastOffered = [];
								},
								afterCandidateBatch: ({ candidateIds }) => {
									lastOffered = candidateIds;
								},
								afterHydrateBatch: ({ resourceIds }) => {
									targetHydrated ||= resourceIds.includes(target);
								},
							},
							decoder,
						);
						fixture.counter.reset();
						const start = performance.now();
						const drained = await drain(tenant, 25);
						const elapsedMs = Math.round(performance.now() - start);
						const counts = await fixture.counter.settledCounts();
						if (!(drained.error instanceof AccessListingUnavailableError)) {
							// Only controlled labels and counts belong in failure output.
							const outcome = drained.error === undefined ? "answered" : "unexpected failure";
							throw new Error(
								`${caseId}: ${outcome} after ${drained.requests} requests and ${drained.priorGrants.length} grants`,
							);
						}
						assertRedacted(drained.error);
						// Earlier successful requests may return legitimate grants on other collations.
						// Their results must be the exact ordered prefix strictly before the fault.
						const prior = drained.priorGrants;
						if (!fixture.reordered) expect(prior.length).toBe(0);
						expect(prior.every((id, i) => id === fixture.grants[i])).toBe(true);
						const last = prior.at(-1);
						if (last !== undefined)
							expect(fixture.ids.indexOf(last)).toBeLessThan(fixture.ids.indexOf(target));

						// The rejected filter at the refused page's own instant, examined IDs compared directly.
						const instant = observed.evaluatedAt.at(-1);
						if (instant === undefined) throw new Error("no page instant was captured");
						const pair = await inSnapshot(fixture, (client) =>
							candidatePair(fixture, instant, client),
						);
						skipped = !pair.counterexample.includes(target);
						const expectSkipped = state === "expired" && fault !== "owner-deleted";

						const logical = batches.evidence(counts, observed.pages - drained.requests);
						expect(logical.hydration.failures).toBe(3);
						expect(bucketSum(counts)).toBe(counts.total);
						expect(counts.failures).toBe(0);
						expect(counts.buckets.unclassified).toBe(0);
						expect(lastOffered.includes(target)).toBe(true);
						expect(targetHydrated).toBe(false);
						const pinned: FailureCounts = {
							requests: drained.requests,
							pageSessions: observed.pages,
							decoderCalls: decoder.calls,
							driverCalls: counts.total,
						};
						if (fixture.environment.reference)
							expect(pinned).toEqual(PINNED_FAILURES[caseId] as FailureCounts);
						else {
							expect(observed.pages).toBe(drained.requests + 2);
							expect(decoder.calls).toBe(fault === "app-row-removed" ? 0 : 3);
						}

						// The original union examines every row; the filter keeps only what it cannot prove dead.
						expect(pair.original).toEqual([...fixture.ids]);
						expect(skipped).toBe(expectSkipped);
						const kept = new Set(fixture.grants);
						if (fault === "owner-deleted") kept.add(target);
						expect(pair.counterexample).toEqual(fixture.ids.filter((id) => kept.has(id)));
						record(caseId, fixture.environment, {
							outcome: REFUSAL,
							logical,
							elapsedMs,
							requests: drained.requests,
							priorGrants: drained.priorGrants.length,
							pageSessions: observed.pages,
							decoderCalls: decoder.calls,
							driverCalls: counts.total,
							driverFailures: counts.failures,
							buckets: counts.buckets,
							counterexample: {
								originalCandidates: pair.original.length,
								filteredCandidates: pair.counterexample.length,
								targetSkipped: skipped,
								lostRejection: skipped,
							},
						});
					} finally {
						await fixture.dispose();
					}
					results.set(caseId, { state, skipped, environment: fixture.environment });
				},
				CASE_TIMEOUT,
			);
		}
	}

	afterAll(() => {
		// A filtered or incomplete run supplies no aggregate verdict. Test order is immaterial.
		const first = results.values().next().value;
		if (!first || results.size !== FAULTS.length * 2) return;
		const lost: string[] = [];
		const keptByAntiJoin: string[] = [];
		let liveTargetsKept = 0;
		for (const [id, result] of results) {
			if (result.skipped) lost.push(id);
			else if (result.state === "expired") keptByAntiJoin.push(id);
			else liveTargetsKept++;
		}
		expect(keptByAntiJoin).toEqual(["ec.fail.owner-deleted.expired"]);
		expect(liveTargetsKept).toBe(FAULTS.length);
		expect(lost.sort()).toEqual(
			FAULTS.filter((fault) => fault !== "owner-deleted")
				.map((fault) => `ec.fail.${fault}.expired`)
				.sort(),
		);
		record("ec.counterexample.stop", first.environment, {
			status: "stopped",
			decision: "expiry filter on the member branch rejected",
			lostRejections: lost,
			keptByAntiJoin,
			liveTargetsKept,
			timing: "not measured",
		});
	});
});

interface FailureCounts {
	readonly requests: number;
	readonly pageSessions: number;
	readonly decoderCalls: number;
	readonly driverCalls: number;
}

/**
 * Pinned on PostgreSQL 18 with C order. Each refused request is three page sessions (the listing
 * makes at most three strict page attempts); the live target is reached by the second request. The decoder runs
 * once per session on the target, except when its application row is gone.
 */
const PINNED_FAILURES: Readonly<Record<string, FailureCounts>> = {
	"ec.fail.owner-deleted.expired": {
		requests: 1,
		pageSessions: 3,
		decoderCalls: 3,
		driverCalls: 120,
	},
	"ec.fail.owner-empty-subject.expired": {
		requests: 1,
		pageSessions: 3,
		decoderCalls: 3,
		driverCalls: 120,
	},
	"ec.fail.revision-negative.expired": {
		requests: 1,
		pageSessions: 3,
		decoderCalls: 3,
		driverCalls: 120,
	},
	"ec.fail.app-row-removed.expired": {
		requests: 1,
		pageSessions: 3,
		decoderCalls: 0,
		driverCalls: 120,
	},
	"ec.fail.decoder-throws.expired": {
		requests: 1,
		pageSessions: 3,
		decoderCalls: 3,
		driverCalls: 120,
	},
	"ec.fail.owner-deleted.live": { requests: 2, pageSessions: 4, decoderCalls: 3, driverCalls: 713 },
	"ec.fail.owner-empty-subject.live": {
		requests: 2,
		pageSessions: 4,
		decoderCalls: 3,
		driverCalls: 713,
	},
	"ec.fail.revision-negative.live": {
		requests: 2,
		pageSessions: 4,
		decoderCalls: 3,
		driverCalls: 713,
	},
	"ec.fail.app-row-removed.live": {
		requests: 2,
		pageSessions: 4,
		decoderCalls: 0,
		driverCalls: 713,
	},
	"ec.fail.decoder-throws.live": {
		requests: 2,
		pageSessions: 4,
		decoderCalls: 3,
		driverCalls: 713,
	},
};

server("expiry controls: boundary precision, overlap, group deny and seal crossing", () => {
	let shared: Fixture | undefined;
	const main = async () => {
		if (shared) return shared;
		shared = await prepare();
		// If the two target grants are far apart, use just the seven precision rows
		// and both live rows for the boundary controls. Both targets must fit in the
		// first batch before the seal timer starts. Walks and faults always use all rows.
		if (shared.reordered) {
			const keep = [...flatAllIds().slice(0, 7), flatId(3001), flatId(3002)];
			const removed = await shared.pool.query(
				`DELETE FROM ${trustedTable(shared.schema, "project")} WHERE tenant_id=$1 AND NOT (id=ANY($2::text[]))`,
				[FLAT_TENANT, keep],
			);
			expect(removed.rowCount).toBe(FLAT_ROWS - keep.length);
		}
		return shared;
	};

	test(
		"ec.boundary.precision: seven candidates, five survive the filter at T",
		async () => {
			const fixture = await main();
			const member = trustedTable(fixture.schema, "project_rolebook_member");
			const owner = trustedTable(fixture.schema, "project_rolebook_owner");
			// Fixed and millisecond-aligned. Every comparison stays in SQL as timestamptz.
			const T = "2030-06-15T12:00:00.000Z";
			const ids = Array.from({ length: 7 }, (_, i) => flatId(i + 1));
			const client = await fixture.pool.connect();
			const pick = (rows: readonly string[]) => rows.filter((id) => ids.includes(id)).sort();
			const outcomes: Record<string, { original: number; filtered: number }> = {};
			try {
				await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
				const expiry = async (id: string, offset: string | null) => {
					const result = await client.query(
						`UPDATE ${member} SET expires_at = CASE WHEN $6::interval IS NULL THEN NULL ELSE $5::timestamptz + $6::interval END
WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
						[FLAT_TENANT, id, FLAT_ACTOR.type, FLAT_ACTOR.id, T, offset],
					);
					expect(result.rowCount).toBe(1);
				};
				// Five owned by someone else, expiring around T; the prefix rows are expired in 2020.
				await expiry(flatId(1), "-1 microsecond");
				await expiry(flatId(2), "0");
				await expiry(flatId(3), "1 microsecond");
				await expiry(flatId(4), "1 millisecond");
				await expiry(flatId(5), null);
				// The sixth: expired, its owner row missing. The seventh: expired, owned by the caller.
				const gone = await client.query(
					`DELETE FROM ${owner} WHERE tenant_id = $1 AND resource_id = $2`,
					[FLAT_TENANT, flatId(6)],
				);
				expect(gone.rowCount).toBe(1);
				const mine = await client.query(
					`UPDATE ${owner} SET subject_id = $3 WHERE tenant_id = $1 AND resource_id = $2`,
					[FLAT_TENANT, flatId(7), FLAT_ACTOR.id],
				);
				expect(mine.rowCount).toBe(1);
				const atBoundary = await client.query<{ id: string; after: boolean }>(
					`SELECT resource_id AS id, expires_at > $3::timestamptz AS after FROM ${member}
WHERE tenant_id = $1 AND subject_id = $2 AND resource_id = ANY($4::text[]) AND expires_at IS NOT NULL
ORDER BY resource_id`,
					[FLAT_TENANT, FLAT_ACTOR.id, T, ids.slice(0, 4)],
				);
				const byId = new Map(atBoundary.rows.map((row) => [row.id, row.after]));
				expect(ids.slice(0, 4).map((id) => byId.get(id))).toEqual([false, false, true, true]);

				const variant = async (name: string, expected: readonly string[]) => {
					const pair = await candidatePair(fixture, T, client);
					expect(pick(pair.original)).toEqual(ids);
					expect(pick(pair.counterexample)).toEqual([...expected]);
					outcomes[name] = {
						original: pick(pair.original).length,
						filtered: pick(pair.counterexample).length,
					};
				};
				await variant("base", ids.slice(2));

				// Overlapping grants: a live team membership keeps the T-1µs and T resources as candidates.
				await client.query("SAVEPOINT overlap");
				await client.query(
					`INSERT INTO ${member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT $1, id, $2, $3, 'viewer', $5::timestamptz, 'user', 'sys', NULL FROM unnest($4::text[]) AS id`,
					[FLAT_TENANT, FLAT_TEAM.type, FLAT_TEAM.id, ids.slice(0, 2), T],
				);
				await variant("overlap", ids);
				await client.query("ROLLBACK TO SAVEPOINT overlap");

				// A live group deny is no candidate source for read: the filter still drops T-1µs.
				await client.query("SAVEPOINT deny");
				await client.query(
					`INSERT INTO ${member} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, $2, $3, $4, 'blocked', $5::timestamptz, 'user', 'sys', NULL)`,
					[FLAT_TENANT, flatId(1), FLAT_TEAM.type, FLAT_TEAM.id, T],
				);
				await variant("group-deny", ids.slice(2));
				await client.query("ROLLBACK TO SAVEPOINT deny");
				await client.query("ROLLBACK");
			} catch (error) {
				await client.query("ROLLBACK").catch(() => undefined);
				throw error;
			} finally {
				client.release();
			}
			record("ec.boundary.precision", fixture.environment, { variants: outcomes });
		},
		CASE_TIMEOUT,
	);

	test(
		"ec.boundary.overlap-and-group-deny: one entry per resource, a live group deny withholds",
		async () => {
			const fixture = await main();
			const member = trustedTable(fixture.schema, "project_rolebook_member");
			const denied = flatId(3002);
			const changed = await fixture.pool.query(
				`UPDATE ${member} SET role = 'blocked' WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
				[FLAT_TENANT, denied, FLAT_TEAM.type, FLAT_TEAM.id],
			);
			expect(changed.rowCount).toBe(1);
			try {
				const { tenant, observed } = fixture.listing();
				const first = await request(tenant, 25);
				let result = first;
				let requests = 1;
				if (fixture.reordered) {
					expect(first.exhausted).toBe(true);
					expect(first.continuation).toBeUndefined();
				} else {
					expect(first.ids).toEqual([]);
					expect(first.exhausted).toBe(false);
					expect(first.continuation).toBeDefined();
					result = await request(tenant, 25, first.continuation);
					expect(result.exhausted).toBe(false);
					requests++;
				}
				// The overlap lists 3001 once. The live deny withholds 3002 despite ownership.
				const expected = fixture.reordered
					? [flatId(3001)]
					: fixture.grants.filter((id) => id !== denied).slice(0, 25);
				expect(result.ids).toEqual(expected);
				expect(observed.pages).toBe(requests);
				record("ec.boundary.overlap-and-group-deny", fixture.environment, {
					requests,
					pageSessions: observed.pages,
					listed: result.ids.length,
					compactFixture: fixture.reordered,
				});
			} finally {
				await fixture.pool.query(
					`UPDATE ${member} SET role = 'viewer' WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
					[FLAT_TENANT, denied, FLAT_TEAM.type, FLAT_TEAM.id],
				);
			}
		},
		CASE_TIMEOUT,
	);

	// The oracle: uuid-page-evidence.integration.test.ts, "expiry between hydration and the seal".
	for (const role of ["viewer", "blocked"] as const) {
		test(
			`ec.boundary.crossing.${role}: expiry between hydration and the seal forces one fresh page`,
			async () => {
				const fixture = await main();
				const member = trustedTable(fixture.schema, "project_rolebook_member");
				// viewer: alice's own membership is proj_00001's only grant. blocked: alice owns
				// proj_03001, and her team's blocked membership withholds it until it expires.
				const target = role === "viewer" ? flatId(1) : flatId(3001);
				const subject = role === "viewer" ? FLAT_ACTOR : FLAT_TEAM;
				let waited = false;
				const { tenant, observed, outcomes } = fixture.listing({
					async afterHydrateBatch({ resourceIds }) {
						if (waited || !resourceIds.includes(target)) return;
						const wait = await fixture.pool.query(
							`SELECT pg_sleep_until(expires_at + interval '1 millisecond') FROM ${member} WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
							[FLAT_TENANT, target, subject.type, subject.id],
						);
						waited = wait.rowCount === 1;
					},
				});
				// Only the full, prefix-ordered fixture needs a request before the blocked target.
				const before =
					role === "blocked" && !fixture.reordered ? await request(tenant, 25) : undefined;
				if (before) {
					expect(before.ids).toEqual([]);
					expect(before.exhausted).toBe(false);
					expect(before.continuation).toBeDefined();
				}
				const sessionsBefore = observed.pages;
				const attemptsBefore = outcomes.length;
				const prior = await fixture.counter.settledCounts();
				const original = await fixture.pool.query<{ role: string; expires_at: string | null }>(
					`SELECT role, expires_at::text AS expires_at FROM ${member} WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
					[FLAT_TENANT, target, subject.type, subject.id],
				);
				const row = original.rows[0];
				if (!row) throw new Error("crossing fixture membership missing");
				try {
					const changed = await fixture.pool.query(
						`UPDATE ${member} SET role = $5, expires_at = date_trunc('milliseconds', clock_timestamp()) + interval '700001 microseconds'
WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
						[FLAT_TENANT, target, subject.type, subject.id, role],
					);
					expect(changed.rowCount).toBe(1);
					const page = await request(tenant, 25, before?.continuation);
					expect(waited).toBe(true);
					// One sealed attempt crossed the expiry and one fresh page answered.
					expect(observed.pages - sessionsBefore).toBe(2);
					expect(outcomes.slice(attemptsBefore)).toEqual(["expiry_crossed", "success"]);
					const counts = await fixture.counter.settledCounts();
					const seals = counts.buckets.seal - prior.buckets.seal;
					expect(seals).toBe(2);
					expect(counts.failedBuckets.seal - prior.failedBuckets.seal).toBe(0);
					const [sealed, fresh] = observed.evaluatedAt.slice(sessionsBefore);
					const crossing = await fixture.pool.query(
						`SELECT $5::timestamptz < expires_at AND expires_at <= $6::timestamptz AS crossed
FROM ${member} WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
						[FLAT_TENANT, target, subject.type, subject.id, sealed, fresh],
					);
					expect(crossing.rows).toEqual([{ crossed: true }]);
					if (sealed === undefined || fresh === undefined)
						throw new Error("expected both page instants");
					// Compare candidates separately, after the real listing has answered. Expiry
					// removes the viewer from the filtered union, but never removes ownership.
					const filtered = await inSnapshot(fixture, async (client) => {
						const kept: boolean[] = [];
						for (const instant of [sealed, fresh]) {
							const pair = await candidatePair(fixture, instant, client);
							expect(pair.original.includes(target)).toBe(true);
							kept.push(pair.counterexample.includes(target));
						}
						return kept;
					});
					expect(filtered).toEqual([true, role === "blocked"]);
					if (fixture.reordered) {
						expect(page.exhausted).toBe(true);
						expect(page.continuation).toBeUndefined();
						expect(page.ids).toEqual(
							fixture.grants.filter((id) => id === flatId(3001) || id === flatId(3002)),
						);
					} else if (role === "viewer") {
						// The fresh page sees the membership expired: the prefix answer is unchanged.
						expect(page.ids).toEqual([]);
						expect(page.exhausted).toBe(false);
						expect(page.continuation).toBeDefined();
					} else {
						// The fresh page sees the deny expired: alice's ownership lists proj_03001 again.
						expect(page.ids).toEqual(flatExpectedGrants().slice(0, 25));
						expect(page.exhausted).toBe(false);
					}
					record(`ec.boundary.crossing.${role}`, fixture.environment, {
						pageSessions: observed.pages - sessionsBefore,
						firstRefusal: outcomes[attemptsBefore],
						seals,
						crossed: true,
						filteredTargetAtEachInstant: filtered,
						compactFixture: fixture.reordered,
						listed: page.ids.length,
					});
				} finally {
					await fixture.pool.query(
						`UPDATE ${member} SET role = $5, expires_at = $6 WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
						[FLAT_TENANT, target, subject.type, subject.id, row.role, row.expires_at],
					);
				}
			},
			CASE_TIMEOUT,
		);
	}
});
