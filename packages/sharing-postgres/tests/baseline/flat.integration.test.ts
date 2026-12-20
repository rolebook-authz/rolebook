import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createAuthorizer, type RoleAssignment, trustedResource } from "@rolebook/core";
import {
	AccessListingUnavailableError,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool, type PoolClient } from "pg";
import { createPostgresSharingAdapter, type PostgresResourceDescriptor } from "../../src/index.js";
import { createPgExecutor } from "../../src/pg-executor.js";
import { postgresTestUrl } from "../postgres-gate.js";
import {
	FLAT_ACTOR,
	FLAT_MEMBER_ROLES,
	FLAT_OWNERSHIP_ROLE,
	FLAT_POLICY,
	FLAT_TENANT,
	type FlatSeed,
	flatAllIds,
	flatExpectedGrants,
	seedFlat,
} from "./flat.js";

/*
 * GS: the flat legacy strict Sharing baseline on real PostgreSQL. A plain `createSharing` over the
 * production `createPostgresSharingAdapter` (checked `createPgExecutor`, complete local identity
 * projection as both the eligibility fence and the transaction-local page identity) lists
 * 13,000 projects whose first 3,000 memberships expired in 2020. The expected grants are the
 * hand-written interval proj_03001 to proj_13000 in `flat.ts`; nothing expected is read from SQL.
 *
 * Each run records the database's actual collation and labels itself by it: on a C (or POSIX)
 * database it is the C-order reference run, on any other it is that database's own order. The
 * fixture IDs are fixed-width ASCII, so both orders expect the same sequence, but neither run is
 * reported as the other.
 *
 * Suites skip loudly without ROLEBOOK_POSTGRES_TEST_URL via postgres-gate; a skipped run leaves
 * GS unrun. Run with:
 *   ROLEBOOK_REQUIRE_POSTGRES=1 bun test --timeout 180000 packages/sharing-postgres/tests/baseline/flat.integration.test.ts
 */

const PAGE_LIMIT = 25;
const CANDIDATE_LIMIT = 200;
const MAX_PAGES = 1_000;

const open = new Set<Fixture>();

afterAll(async () => {
	await Promise.all([...open].map((fixture) => fixture.dispose()));
}, 120_000);

type Tenant = ReturnType<ReturnType<typeof createSharing>["forTenant"]>;

interface Fixture {
	readonly pool: Pool;
	readonly schema: string;
	readonly seed: FlatSeed;
	readonly environment: RunEnvironment;
	readonly identity: TenantIdentityAdapter;
	adapter(descriptor?: PostgresResourceDescriptor): ReturnType<typeof createPostgresSharingAdapter>;
	/** A legacy (unversioned, unbound) Sharing instance for alice over `adapter`. */
	tenant(adapter: ReturnType<typeof createPostgresSharingAdapter>, cursorKey: string): Tenant;
	/** Release every client and drop only this fixture's schema. */
	dispose(): Promise<void>;
}

async function prepare(expiredPrefix: boolean): Promise<Fixture> {
	const schema = `rbgs_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 6,
		idleTimeoutMillis: 1_000,
		connectionTimeoutMillis: 10_000,
		// Every connection of the fixture, seeding and adapter alike, has the same search path.
		options: `-c search_path=${schema}`,
	});
	let disposed = false;
	const dispose = async () => {
		if (disposed) return;
		disposed = true;
		open.delete(fixture);
		try {
			await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
		} finally {
			await pool.end();
		}
	};
	const fixture = { dispose } as Fixture;
	open.add(fixture);
	const seed = await seedFlat(pool, { schema, expiredPrefix });
	const executor = createPgExecutor(pool);
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return (await seed.projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
				.principal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	return Object.assign(fixture, {
		environment: await environment(pool, schema),
		pool,
		schema,
		seed,
		identity,
		adapter: (descriptor = seed.descriptor) =>
			createPostgresSharingAdapter({
				executor,
				resource: descriptor,
				lockEligibleSubjects: seed.projection.lockEligibleSubjects,
				pageIdentity: { source: identity, resolver: seed.projection.identity },
			}),
		tenant: (adapter: ReturnType<typeof createPostgresSharingAdapter>, cursorKey: string) =>
			createSharing({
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
							adapter,
						},
					},
				}),
				identity,
				invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
				listingCursorKey: cursorKey,
			}).forTenant({ tenantId: FLAT_TENANT, actor: FLAT_ACTOR }),
	});
}

interface RunEnvironment {
	readonly serverVersion: string;
	readonly serverVersionNum: number;
	readonly encoding: string;
	readonly datcollate: string;
	readonly datctype: string;
	readonly idCollation: string;
	readonly provider: string;
	readonly locale: string;
	/** "C-order reference" on a C or POSIX database, else "database order (<collation>)". */
	readonly order: string;
}

async function environment(pool: Pool, schema: string): Promise<RunEnvironment> {
	const result = await pool.query<{
		version: string;
		num: number;
		encoding: string;
		datcollate: string;
		datctype: string;
		id_collation: string | null;
		provider: string;
		locale: string | null;
	}>(
		`SELECT current_setting('server_version') AS version,
  current_setting('server_version_num')::int AS num,
  current_setting('server_encoding') AS encoding,
  d.datcollate, d.datctype,
  COALESCE(to_jsonb(d)->>'datlocprovider', 'c') AS provider,
  COALESCE(to_jsonb(d)->>'datlocale', to_jsonb(d)->>'daticulocale') AS locale,
  (SELECT c.collname FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_collation c ON c.oid = a.attcollation
   WHERE a.attrelid = to_regclass($1) AND a.attname = 'id') AS id_collation
FROM pg_catalog.pg_database d WHERE d.datname = current_database()`,
		[`"${schema}".project`],
	);
	const row = result.rows[0];
	if (!row) throw new Error("the database row is missing");
	// The fixture creates a text column without COLLATE. On 13–14 only libc is available.
	if (row.id_collation !== "default") throw new Error("expected the database default ID collation");
	const locale = row.provider === "c" ? row.datcollate : row.locale;
	if (!locale) throw new Error("missing provider locale");
	return Object.freeze({
		serverVersion: row.version,
		serverVersionNum: row.num,
		encoding: row.encoding,
		datcollate: row.datcollate,
		datctype: row.datctype,
		idCollation: row.id_collation,
		provider: row.provider,
		locale,
		order:
			(row.provider === "c" || row.provider === "b") && (locale === "C" || locale === "POSIX")
				? "C-order reference"
				: `database order (${locale})`,
	});
}

const fixtureSource = await Bun.file(new URL("./flat.ts", import.meta.url)).text();

function fixtureDigest(options: { readonly expiredPrefix: boolean }): string {
	return createHash("sha256").update(fixtureSource).update(JSON.stringify(options)).digest("hex");
}

/** One aggregate record per case: no row data, identifiers or connection details. */
function record(
	runEnvironment: RunEnvironment,
	caseId: string,
	options: { readonly expiredPrefix: boolean },
	expected: unknown,
	actual: unknown,
	status: "passed" | "failed",
): void {
	console.log(
		`GS_RECORD ${JSON.stringify({
			suite: "GS",
			caseId,
			configuration: runEnvironment.order,
			backend: "postgresql",
			driver: "pg",
			runtime: `bun ${Bun.version}`,
			serverVersion: runEnvironment.serverVersion,
			encoding: runEnvironment.encoding,
			provider: runEnvironment.provider,
			locale: runEnvironment.locale,
			collation: `${runEnvironment.datcollate}/${runEnvironment.datctype}/${runEnvironment.idCollation}`,
			fixtureDigest: fixtureDigest(options),
			expected,
			actual,
			status,
		})}`,
	);
}

/** The private test shape of one returned page. */
interface CapturedPage {
	readonly ids: readonly string[];
	readonly continuation: string | undefined;
	readonly exhausted: boolean;
}

/**
 * Walk listAccessible at limit 25 to exhaustion. A refusal propagates and fails the case; a
 * repeated continuation, a missing continuation on a non-exhausted page, a continuation on an
 * exhausted page and a walk past MAX_PAGES each stop it as a failed traversal, never as an
 * exhaustion.
 */
async function walkAccessible(
	tenant: Tenant,
	onPage?: (page: CapturedPage, index: number) => void,
): Promise<readonly CapturedPage[]> {
	const pages: CapturedPage[] = [];
	const continuations = new Set<string>();
	let cursor: string | undefined;
	for (;;) {
		if (pages.length >= MAX_PAGES) throw new Error(`traversal failed: over ${MAX_PAGES} pages`);
		const page = await tenant.listAccessible({
			type: "project",
			action: "read",
			limit: PAGE_LIMIT,
			...(cursor === undefined ? {} : { cursor }),
		});
		const captured: CapturedPage = Object.freeze({
			ids: Object.freeze(page.resources.map((entry) => entry.resource.id)),
			continuation: page.nextCursor,
			exhausted: page.exhausted,
		});
		onPage?.(captured, pages.length);
		pages.push(captured);
		if (captured.exhausted) {
			if (captured.continuation !== undefined)
				throw new Error("traversal failed: an exhausted page carried a continuation");
			return pages;
		}
		if (captured.continuation === undefined)
			throw new Error("traversal failed: a non-exhausted page had no continuation");
		if (continuations.has(captured.continuation))
			throw new Error("traversal failed: a continuation repeated");
		continuations.add(captured.continuation);
		cursor = captured.continuation;
	}
}

/** Walk the legacy adapter's candidate stream for alice and her groups, without hints. */
async function walkCandidates(
	fixture: Fixture,
	adapter: ReturnType<typeof createPostgresSharingAdapter>,
): Promise<readonly string[]> {
	const ids: string[] = [];
	const cursors = new Set<string>();
	let cursor: string | undefined;
	for (let batch = 0; ; batch += 1) {
		if (batch >= MAX_PAGES) throw new Error("candidate traversal failed: too many batches");
		const page = await adapter.listCandidates({
			tenantId: FLAT_TENANT,
			principals: [FLAT_ACTOR, ...fixture.seed.groups],
			includeAllTenantResources: false,
			resourceIds: [],
			limit: CANDIDATE_LIMIT,
			...(cursor === undefined ? {} : { cursor }),
		});
		for (const candidate of page.candidates) ids.push(candidate.resourceId);
		if (page.exhausted) return ids;
		if (page.nextCursor === undefined || cursors.has(page.nextCursor))
			throw new Error("candidate traversal failed: missing or repeated cursor");
		cursors.add(page.nextCursor);
		cursor = page.nextCursor;
	}
}

const server = postgresTestUrl ? describe : describe.skip;

server("GS flat legacy strict Sharing baseline (13,000 projects, expired prefix)", () => {
	let shared: Fixture | undefined;
	const main = async () => {
		shared ??= await prepare(true);
		return shared;
	};
	let walked: readonly string[] | undefined;

	test("environment: UTF-8, the actual collation recorded, one search path on every connection", async () => {
		const fixture = await main();
		const runEnvironment = fixture.environment;
		console.log(`GS_ENVIRONMENT ${JSON.stringify(runEnvironment)}`);
		expect(runEnvironment.encoding).toBe("UTF8");
		expect(runEnvironment.serverVersionNum).toBeGreaterThanOrEqual(130000);
		const clients: PoolClient[] = [];
		try {
			for (let i = 0; i < 6; i++) clients.push(await fixture.pool.connect());
			for (const client of clients) {
				const path = await client.query<{ path: string }>(
					"SELECT current_setting('search_path') AS path",
				);
				expect(path.rows[0]?.path).toBe(fixture.schema);
			}
		} finally {
			for (const client of clients) client.release();
		}
		record(
			fixture.environment,
			"gs.flat.environment",
			{ expiredPrefix: true },
			"UTF8",
			runEnvironment.encoding,
			"passed",
		);
	}, 180_000);

	test("the hand-written interval: proj_03001 to proj_13000, ascending, 10,000 entries", () => {
		const expected = flatExpectedGrants();
		expect(expected.length).toBe(10_000);
		expect(expected[0]).toBe("proj_03001");
		expect(expected[24]).toBe("proj_03025");
		expect(expected[49]).toBe("proj_03050");
		expect(expected.at(-1)).toBe("proj_13000");
		for (let i = 1; i < expected.length; i += 1)
			expect((expected[i - 1] as string) < (expected[i] as string)).toBe(true);
		expect(new Set(expected).size).toBe(expected.length);
	});

	test("legacy candidate stream: all 13,000 IDs in order, the expired prefix included", async () => {
		const fixture = await main();
		const ids = await walkCandidates(fixture, fixture.adapter());
		const expected = flatAllIds();
		expect(ids.length).toBe(expected.length);
		expect(ids).toEqual([...expected]);
		record(
			fixture.environment,
			"gs.flat.candidate-stream",
			{ expiredPrefix: true },
			{ count: expected.length, first: expected[0], last: expected.at(-1) },
			{ count: ids.length, first: ids[0], last: ids.at(-1) },
			"passed",
		);
	}, 180_000);

	test("listAccessible at limit 25: empty first page, then 3001-3025, 3026-3050, 10,000 grants in order", async () => {
		const fixture = await main();
		const tenant = fixture.tenant(fixture.adapter(), generateListingCursorKey());
		// The reference check: order as pages arrive, skipping no empty continuation page.
		const expected = Array.from(
			{ length: 10000 },
			(_, i) => `proj_${String(3001 + i).padStart(5, "0")}`,
		);
		expect(expected).toEqual([...fixture.seed.expectedGrants]);
		let offset = 0;
		const seen = new Set<string>();
		const capturedPages = await walkAccessible(tenant, (page) => {
			for (const id of page.ids) {
				expect(seen.has(id)).toBe(false);
				seen.add(id);
				expect(id).toBe(expected[offset++] as string);
			}
			// No false exhaustion: exhaustion only once every expected grant has arrived.
			if (page.exhausted) expect(offset).toBe(expected.length);
		});
		expect(offset).toBe(expected.length);

		const [first, second, third] = capturedPages;
		expect(first?.ids).toEqual([]);
		expect(first?.exhausted).toBe(false);
		expect(first?.continuation).toBeDefined();
		expect(second?.ids).toEqual(expected.slice(0, 25));
		expect(third?.ids).toEqual(expected.slice(25, 50));
		expect(capturedPages.at(-1)?.exhausted).toBe(true);
		const ids = capturedPages.flatMap((page) => page.ids);
		expect(ids.length).toBe(10_000);
		expect(new Set(ids).size).toBe(10_000);
		walked = ids;
		const emptyPages = capturedPages.filter((page) => page.ids.length === 0).length;
		record(
			fixture.environment,
			"gs.flat.list-accessible",
			{ expiredPrefix: true },
			{ grants: 10_000, firstPage: "empty+continuation", second: "3001-3025", third: "3026-3050" },
			{ grants: ids.length, pages: capturedPages.length, emptyPages },
			"passed",
		);
	}, 180_000);

	test("real Core on each row's effective assignments agrees with the interval and the listing", async () => {
		const fixture = await main();
		const principal = await fixture.identity.resolvePrincipal({
			tenantId: FLAT_TENANT,
			subject: FLAT_ACTOR,
		});
		expect(principal.eligible).toBe(true);
		expect(principal.assignments).toEqual([]);
		expect(principal.groups).toEqual([...fixture.seed.groups]);
		// The stored facts and the database instant they are judged at, read in one statement.
		const facts = await fixture.pool.query<{
			now: Date;
			kind: "owner" | "member";
			resource_id: string;
			subject_type: string;
			subject_id: string;
			role: string | null;
			expires_at: Date | null;
		}>(
			`SELECT transaction_timestamp() AS now, 'owner' AS kind, resource_id, subject_type, subject_id, NULL::text AS role, NULL::timestamptz AS expires_at
   FROM "${fixture.schema}".project_rolebook_owner WHERE tenant_id = $1
 UNION ALL
 SELECT transaction_timestamp(), 'member', resource_id, subject_type, subject_id, role, expires_at
   FROM "${fixture.schema}".project_rolebook_member WHERE tenant_id = $1`,
			[FLAT_TENANT],
		);
		const now = facts.rows[0]?.now;
		if (!now) throw new Error("no stored facts");
		type FlatRole =
			| typeof FLAT_OWNERSHIP_ROLE
			| (typeof FLAT_MEMBER_ROLES)[keyof typeof FLAT_MEMBER_ROLES];
		const labels: Readonly<Record<string, FlatRole>> = FLAT_MEMBER_ROLES;
		const live = new Map<string, RoleAssignment<FlatRole>[]>();
		const withExpired = new Map<string, RoleAssignment<FlatRole>[]>();
		let expiredMemberships = 0;
		for (const row of facts.rows) {
			const role = row.kind === "owner" ? FLAT_OWNERSHIP_ROLE : labels[row.role ?? ""];
			if (!role) throw new Error("unknown member role label");
			const assignment: RoleAssignment<FlatRole> = {
				subject: { type: row.subject_type, id: row.subject_id },
				role,
				scope: { resource: { type: "project", id: row.resource_id }, appliesTo: "self" },
			};
			const expired = row.expires_at !== null && row.expires_at.getTime() <= now.getTime();
			if (expired) expiredMemberships += 1;
			else live.set(row.resource_id, [...(live.get(row.resource_id) ?? []), assignment]);
			withExpired.set(row.resource_id, [...(withExpired.get(row.resource_id) ?? []), assignment]);
		}
		expect(expiredMemberships).toBe(3_000);
		const authorizer = createAuthorizer(FLAT_POLICY);
		const decide = (assignments: Map<string, RoleAssignment<FlatRole>[]>) =>
			flatAllIds().filter(
				(id) =>
					authorizer
						.bind({
							subject: principal.subject,
							principals: principal.groups ?? [],
							assignments: assignments.get(id) ?? [],
						})
						.check({
							permission: "project:read",
							resource: trustedResource({ type: "project", id }, [], {}),
						}).allowed,
			);
		const core = decide(live);
		expect(core).toEqual([...fixture.seed.expectedGrants]);
		// Sensitivity: without the expiry contract Core would also grant the expired prefix.
		expect(decide(withExpired)).toEqual([...flatAllIds()]);
		if (walked) expect(walked).toEqual(core);
		record(
			fixture.environment,
			"gs.flat.core-parity",
			{ expiredPrefix: true },
			{ grants: 10_000, ignoringExpiry: 13_000 },
			{ grants: core.length, listingCompared: walked !== undefined },
			"passed",
		);
	}, 180_000);
});

server("GS flat fixture without the expired prefix", () => {
	test("candidates and the first page start at proj_03001", async () => {
		const fixture = await prepare(false);
		try {
			const ids = await walkCandidates(fixture, fixture.adapter());
			expect(ids).toEqual(flatAllIds().slice(3_000));
			const tenant = fixture.tenant(fixture.adapter(), generateListingCursorKey());
			const page = await tenant.listAccessible({
				type: "project",
				action: "read",
				limit: PAGE_LIMIT,
			});
			expect(page.resources.map((entry) => entry.resource.id)).toEqual(
				fixture.seed.expectedGrants.slice(0, 25),
			);
			expect(page.exhausted).toBe(false);
			record(
				fixture.environment,
				"gs.flat.no-prefix",
				{ expiredPrefix: false },
				{ candidates: 10_000, firstPage: "3001-3025" },
				{ candidates: ids.length, firstPage: page.resources.length },
				"passed",
			);
		} finally {
			await fixture.dispose();
		}
	}, 180_000);
});

/** The refusal a strict listing answers, or a description of what it answered instead. */
async function refusal(run: () => Promise<unknown>): Promise<string> {
	try {
		const page = await run();
		return `page:${JSON.stringify((page as { exhausted?: unknown }).exhausted)}`;
	} catch (error) {
		return error instanceof AccessListingUnavailableError
			? `AccessListingUnavailableError:${error.reason}`
			: `other:${error instanceof Error ? error.constructor.name : typeof error}`;
	}
}

// Corrupt examined data is `snapshot_unavailable` (docs/site/sharing/listing.mdx), never a page.
const CORRUPT = "AccessListingUnavailableError:snapshot_unavailable";

server("GS legacy failure controls (a fresh fixture each)", () => {
	test("an expired-only resource without its owner row: explicit legacy failure", async () => {
		const fixture = await prepare(true);
		try {
			const tenant = fixture.tenant(fixture.adapter(), generateListingCursorKey());
			const before = await tenant.listAccessible({
				type: "project",
				action: "read",
				limit: PAGE_LIMIT,
			});
			expect(before.resources).toEqual([]);
			expect(before.exhausted).toBe(false);
			const removed = await fixture.pool.query(
				`DELETE FROM "${fixture.schema}".project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2`,
				[FLAT_TENANT, "proj_00001"],
			);
			expect(removed.rowCount).toBe(1);
			const outcome = await refusal(() =>
				tenant.listAccessible({ type: "project", action: "read", limit: PAGE_LIMIT }),
			);
			record(
				fixture.environment,
				"gs.flat.control.missing-owner",
				{ expiredPrefix: true },
				CORRUPT,
				outcome,
				outcome === CORRUPT ? "passed" : "failed",
			);
			expect(outcome).toBe(CORRUPT);
		} finally {
			await fixture.dispose();
		}
	}, 180_000);

	test("a throwing decoder on an expired-only row: explicit legacy failure", async () => {
		const fixture = await prepare(true);
		try {
			const key = generateListingCursorKey();
			const before = await fixture
				.tenant(fixture.adapter(), key)
				.listAccessible({ type: "project", action: "read", limit: PAGE_LIMIT });
			expect(before.resources).toEqual([]);
			expect(before.exhausted).toBe(false);
			const decoded = { target: 0 };
			const throwing: PostgresResourceDescriptor = {
				...fixture.seed.descriptor,
				resourceFromRow: (row) => {
					if (row.id === "proj_00002") {
						decoded.target += 1;
						throw new Error("injected decoder failure");
					}
					return fixture.seed.descriptor.resourceFromRow(row);
				},
			};
			const outcome = await refusal(() =>
				fixture
					.tenant(fixture.adapter(throwing), key)
					.listAccessible({ type: "project", action: "read", limit: PAGE_LIMIT }),
			);
			record(
				fixture.environment,
				"gs.flat.control.throwing-decoder",
				{ expiredPrefix: true },
				CORRUPT,
				{ outcome, decoderCalls: decoded.target },
				outcome === CORRUPT && decoded.target > 0 ? "passed" : "failed",
			);
			expect(decoded.target).toBeGreaterThan(0);
			expect(outcome).toBe(CORRUPT);
		} finally {
			await fixture.dispose();
		}
	}, 180_000);
});
