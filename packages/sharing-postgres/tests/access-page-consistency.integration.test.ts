import { afterAll, describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	AccessListingUnavailableError,
	createHmacInvitationTokens,
	createVersionedSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool } from "pg";
import { createGate } from "../../sharing-testkit/prototypes/access-page-consistency/contract.js";
import {
	accessPageIds,
	accessiblePageIds,
	ACTOR_ASSIGNMENTS,
	COMMON_TWO,
	createStrictSharing,
	FIXED_IDS,
	isPublicInWorld,
	observePages,
	type PageHooks,
	PROTOTYPE_ACTOR,
	PROTOTYPE_OWNER,
	PROTOTYPE_POLICY,
	PROTOTYPE_TENANT,
	strictDefinition,
	unfencedPages,
	WORLD_A_ALLOWED,
	WORLD_A_EXTRA,
	WORLD_B_ALLOWED,
	WORLD_B_EXTRA,
} from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import {
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type PostgresResourceDescriptor,
	type PostgresSharingAdapter,
} from "../src/index.js";
import { createPostgresLocalIdentityProjection } from "../src/local-identity-projection.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";

/*
 * ROLEBOOK-33 strict listing pages on a real PostgreSQL 18 server, through the public
 * `listAccess()`/`listAccessible()` API and the production `createPostgresSharingAdapter`
 * `runConsistentPage` (one checked SERIALIZABLE READ ONLY transaction per page), with the actor's
 * identity bound to its complete local projection through `pageIdentity`. Every writer commits on
 * a separate pooled connection while a hook inside the page session holds the page open; every
 * barrier asserts it really ran and that the writer's commit is visible to the next page. The two
 * sensitivity controls run the same schedules through the TEST-ONLY `unfencedPages` stub (no
 * snapshot) and must reproduce the false exhaustion. PGlite is deliberately not used: it is not
 * PostgreSQL acceptance evidence (its strict pages are `capability_missing`). Suites skip loudly
 * without ROLEBOOK_POSTGRES_TEST_URL via postgres-gate; a skipped run proves nothing, and CI sets
 * ROLEBOOK_REQUIRE_POSTGRES=1.
 */

const KEY = generateListingCursorKey();
const pools: Pool[] = [];
const schemas: string[] = [];

afterAll(async () => {
	try {
		// One DROP of every schema at once ran out of shared lock memory (SQLSTATE 53200). Drop in
		// sequential groups of at most 8, as the policy concurrency contracts do; a failing group
		// does not stop the rest, and the first failure is rethrown once every group has run.
		const failures: unknown[] = [];
		const admin = pools[0];
		for (let index = 0; admin && index < schemas.length; index += 8) {
			const group = schemas.slice(index, index + 8);
			await admin
				.query(`DROP SCHEMA IF EXISTS ${group.join(", ")} CASCADE`)
				.catch((error: unknown) => failures.push(error));
		}
		if (failures.length > 0) throw failures[0];
	} finally {
		await Promise.all(pools.splice(0).map((pool) => pool.end()));
	}
}, 120_000);

type Query = (sql: string, values?: unknown[]) => Promise<void>;
type Resolver = ReturnType<typeof createPostgresLocalIdentityProjection>["identity"];

interface Fixture {
	readonly pool: Pool;
	readonly schema: string;
	readonly adapter: PostgresSharingAdapter;
	/** The sharing instance's identity: answers from the local projection. */
	readonly identity: TenantIdentityAdapter;
	seed(id: string, isPublic: boolean): Promise<void>;
	seedWorld(extra: string): Promise<void>;
	/** Run `statements` as one writer transaction on its own pooled connection. */
	write(statements: (query: Query) => Promise<void>): Promise<void>;
	/** A sharing instance over the production adapter, its page sessions observed by `hooks`. */
	tenant(hooks?: PageHooks): {
		readonly tenant: ReturnType<ReturnType<typeof createStrictSharing>["forTenant"]>;
		readonly observed: ReturnType<typeof observePages>["observed"];
	};
	/** The same, through an adapter whose `pageIdentity` resolver is `resolver`. */
	tenantWithResolver(resolver: Resolver): ReturnType<Fixture["tenant"]>["tenant"];
	/** A versioned instance over the production adapter and `policyStore`, pages observed. */
	versioned(
		policyStore: Parameters<typeof createVersionedSharing>[0]["policyStore"],
		hooks?: PageHooks,
	): Promise<{
		readonly sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
		readonly observed: ReturnType<typeof observePages>["observed"];
	}>;
	readonly executor: ReturnType<typeof createPgExecutor>;
	/** The TEST-ONLY unfenced stub over the same adapter: sensitivity controls only. */
	unfenced(hooks: PageHooks): ReturnType<ReturnType<typeof createStrictSharing>["forTenant"]>;
}

async function prepare(): Promise<Fixture> {
	const schema = `rb33a_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 6,
		// Idle connections close between tests, so retained fixture pools never crowd the server.
		idleTimeoutMillis: 1_000,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	pools.push(pool);
	schemas.push(schema);
	const executor = createPgExecutor(pool);
	await executor.query(`CREATE SCHEMA ${schema}`);
	const resource: PostgresResourceDescriptor = {
		resourceType: "project",
		table: [schema, "project"],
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
	};
	await executor.query(
		`CREATE TABLE "${schema}".project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL DEFAULT 'private', PRIMARY KEY (workspace_id, id))`,
	);
	for (const migration of createResourceSharingMigrations(resource))
		await pool.query(migration.sql);
	await executor.query(
		`CREATE TABLE "${schema}".identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`,
	);
	for (const [subject, assignments] of [
		[PROTOTYPE_ACTOR, ACTOR_ASSIGNMENTS],
		[PROTOTYPE_OWNER, []],
	] as const)
		await executor.query(
			`INSERT INTO "${schema}".identity_projection
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, $2, $3, true, 1, $4::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
			[PROTOTYPE_TENANT, subject.type, subject.id, JSON.stringify(assignments)],
		);
	const projection = createPostgresLocalIdentityProjection({
		table: [schema, "identity_projection"],
	});
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return (await projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
				.principal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const adapterWith = (resolver: Resolver, fenced = false) =>
		createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			pageIdentity: { source: identity, resolver },
			...(fenced ? { fencePolicy: createPostgresPolicyFence() } : {}),
		});
	const adapter = adapterWith(projection.identity);
	async function seed(id: string, isPublic: boolean): Promise<void> {
		await executor.query(
			`INSERT INTO "${schema}".project (workspace_id, id, version, visibility) VALUES ($1, $2, '1', $3)`,
			[PROTOTYPE_TENANT, id, isPublic ? "public" : "private"],
		);
		const initialized = await adapter.initializeResource({
			tenantId: PROTOTYPE_TENANT,
			resourceId: id,
			owner: PROTOTYPE_OWNER,
			actor: PROTOTYPE_OWNER,
			occurredAt: new Date(),
		});
		if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
	}
	async function write(statements: (query: Query) => Promise<void>): Promise<void> {
		const client = await pool.connect();
		try {
			await client.query("BEGIN");
			await statements(async (sql, values) => {
				await client.query(sql, values);
			});
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		} finally {
			client.release();
		}
	}
	const forTenant = (sharingAdapter: Parameters<typeof createStrictSharing>[0]["adapter"]) =>
		createStrictSharing({ adapter: sharingAdapter, identity, listingCursorKey: KEY }).forTenant({
			tenantId: PROTOTYPE_TENANT,
			actor: PROTOTYPE_ACTOR,
		});
	return {
		pool,
		schema,
		adapter,
		identity,
		seed,
		async seedWorld(extra) {
			for (const id of FIXED_IDS) await seed(id, isPublicInWorld(extra, id));
			await seed(extra, true);
		},
		write,
		tenant(hooks = {}) {
			const observed = observePages(adapter, hooks);
			return { tenant: forTenant(observed), observed: observed.observed };
		},
		tenantWithResolver: (resolver) => forTenant(adapterWith(resolver)),
		executor,
		async versioned(policyStore, hooks = {}) {
			const observed = observePages(adapterWith(projection.identity, true), hooks);
			const sharing = await createVersionedSharing({
				definition: strictDefinition(observed),
				policyStore,
				identity,
				invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
				listingCursorKey: KEY,
			});
			return { sharing, observed: observed.observed };
		},
		unfenced: (hooks) => forTenant(unfencedPages(adapter, hooks)),
	};
}

/** Swap world B to world A in one writer transaction: insert r000 (row + owner), delete r300. */
async function swapBtoA(fixture: Fixture): Promise<void> {
	await fixture.write(async (query) => {
		await query(
			`INSERT INTO "${fixture.schema}".project (workspace_id, id, version, visibility) VALUES ($1, $2, '1', 'public')`,
			[PROTOTYPE_TENANT, WORLD_A_EXTRA],
		);
		await query(
			`INSERT INTO project_rolebook_owner
  (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
VALUES ($1, $2, $3, $4, clock_timestamp(), $3, $4)`,
			[PROTOTYPE_TENANT, WORLD_A_EXTRA, PROTOTYPE_OWNER.type, PROTOTYPE_OWNER.id],
		);
		await query(`DELETE FROM "${fixture.schema}".project WHERE workspace_id = $1 AND id = $2`, [
			PROTOTYPE_TENANT,
			WORLD_B_EXTRA,
		]);
	});
}

/**
 * Hold the page after its first candidate batch until the test releases it. `ran` records that
 * the hook really fired inside the page session (and on which attempt), so a schedule whose
 * writer never ran under an open page cannot pass silently.
 */
function barrier(on: "candidates" | "hydrate" = "candidates") {
	const reached = createGate();
	const proceed = createGate();
	const ran = { times: 0 };
	const hold = async (batch: number) => {
		if (batch !== 1 || ran.times > 0) return;
		ran.times += 1;
		reached.release();
		await proceed.promise;
	};
	const hooks: PageHooks =
		on === "candidates"
			? { afterCandidateBatch: ({ batch }) => hold(batch) }
			: { afterHydrateBatch: ({ batch }) => hold(batch) };
	return { reached, proceed, ran, hooks };
}

/** Run `writer` while the page waits at `gate`, always releasing it. */
async function whileHeld(
	gate: ReturnType<typeof barrier>,
	writer: () => Promise<void>,
): Promise<void> {
	await gate.reached.promise;
	try {
		await writer();
	} finally {
		gate.proceed.release();
	}
}

const server = postgresTestUrl ? describe : describe.skip;

server("PostgreSQL strict pages: one coherent snapshot (production adapter, public API)", () => {
	test("the server is PostgreSQL 18; stable worlds B then A each return their three", async () => {
		const fixture = await prepare();
		const version = await fixture.pool.query<{ v: number }>(
			"SELECT current_setting('server_version_num')::int AS v",
		);
		expect(version.rows[0]?.v).toBeGreaterThanOrEqual(180000);
		expect(version.rows[0]?.v).toBeLessThan(190000);
		await fixture.seedWorld(WORLD_B_EXTRA);
		const { tenant, observed } = fixture.tenant();
		const stable = await tenant.listAccess({ type: "project", limit: 3 });
		expect(accessPageIds(stable)).toEqual([...WORLD_B_ALLOWED]);
		expect(stable.exhausted).toBe(true);
		expect(observed.pages).toBe(1);
		await swapBtoA(fixture);
		const after = await tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(accessiblePageIds(after)).toEqual([...WORLD_A_ALLOWED]);
	}, 120_000);

	for (const method of ["listAccess", "listAccessible"] as const)
		test(`${method}: a B-to-A swap committed on another connection mid-page cannot tear it`, async () => {
			const fixture = await prepare();
			await fixture.seedWorld(WORLD_B_EXTRA);
			const gate = barrier();
			const { tenant, observed } = fixture.tenant(gate.hooks);
			const run =
				method === "listAccess"
					? tenant.listAccess({ type: "project", limit: 3 })
					: tenant.listAccessible({ type: "project", action: "read", limit: 3 });
			await whileHeld(gate, () => swapBtoA(fixture));
			const page = await run;
			expect(gate.ran.times).toBe(1);
			expect(observed.pages).toBe(1);
			expect(page.resources.map((entry) => entry.resource.id)).toEqual([...WORLD_B_ALLOWED]);
			expect(page.exhausted).toBe(true);
			// The writer really committed: the next page sees world A whole.
			const next = await fixture.tenant().tenant.listAccess({ type: "project", limit: 3 });
			expect(accessPageIds(next)).toEqual([...WORLD_A_ALLOWED]);
		}, 120_000);

	test("insertion into an empty candidate set mid-page stays absent: empty and exhausted", async () => {
		const fixture = await prepare();
		const gate = barrier();
		const { tenant, observed } = fixture.tenant(gate.hooks);
		const run = tenant.listAccess({ type: "project", limit: 3 });
		await whileHeld(gate, () => fixture.seed("new-candidate", true));
		const old = await run;
		expect(gate.ran.times).toBe(1);
		expect(observed.pages).toBe(1);
		expect(accessPageIds(old)).toEqual([]);
		expect(old.exhausted).toBe(true);
		const fresh = await fixture.tenant().tenant.listAccess({ type: "project", limit: 3 });
		expect(accessPageIds(fresh)).toEqual(["new-candidate"]);
	}, 60_000);

	test("removal from the candidate set mid-page does not shrink the page or exhaust it early", async () => {
		const fixture = await prepare();
		await fixture.seedWorld(WORLD_B_EXTRA);
		const gate = barrier();
		const { tenant, observed } = fixture.tenant(gate.hooks);
		const run = tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		await whileHeld(gate, () =>
			fixture.write((query) =>
				query(`DELETE FROM project WHERE workspace_id = $1 AND id IN ('r200', $2)`, [
					PROTOTYPE_TENANT,
					WORLD_B_EXTRA,
				]),
			),
		);
		const page = await run;
		expect(gate.ran.times).toBe(1);
		expect(observed.pages).toBe(1);
		expect(accessiblePageIds(page)).toEqual([...WORLD_B_ALLOWED]);
		const fresh = await fixture
			.tenant()
			.tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(accessiblePageIds(fresh)).toEqual(["r119"]);
	}, 120_000);

	test("a delete and re-create mid-page keeps the snapshot's incarnation for the whole page", async () => {
		const fixture = await prepare();
		await fixture.seed("recreated", true);
		const gate = barrier();
		const { tenant, observed } = fixture.tenant(gate.hooks);
		const run = tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		await whileHeld(gate, () =>
			fixture.write(async (query) => {
				await query(`DELETE FROM project WHERE workspace_id = $1 AND id = $2`, [
					PROTOTYPE_TENANT,
					"recreated",
				]);
				await query(
					`INSERT INTO project (workspace_id,id,version,visibility) VALUES ($1,$2,'2','private')`,
					[PROTOTYPE_TENANT, "recreated"],
				);
				await query(
					`INSERT INTO project_rolebook_owner (tenant_id,resource_id,subject_type,subject_id,created_at,created_by_type,created_by_id) VALUES ($1,$2,$3,$4, clock_timestamp(),$3,$4)`,
					[PROTOTYPE_TENANT, "recreated", PROTOTYPE_OWNER.type, "new-owner"],
				);
			}),
		);
		const old = await run;
		expect(gate.ran.times).toBe(1);
		expect(observed.pages).toBe(1);
		expect(accessiblePageIds(old)).toEqual(["recreated"]);
		const fresh = await fixture
			.tenant()
			.tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(accessiblePageIds(fresh)).toEqual([]);
		expect(fresh.exhausted).toBe(true);
	}, 60_000);

	test("hydration decides the snapshot's resource version while a writer flips it private", async () => {
		const fixture = await prepare();
		await fixture.seedWorld(WORLD_B_EXTRA);
		const gate = barrier();
		const { tenant, observed } = fixture.tenant(gate.hooks);
		const run = tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		await whileHeld(gate, () =>
			fixture.write((query) =>
				query(
					`UPDATE project SET visibility = 'private', version = '2' WHERE workspace_id = $1 AND id = 'r200'`,
					[PROTOTYPE_TENANT],
				),
			),
		);
		expect(accessiblePageIds(await run)).toEqual([...WORLD_B_ALLOWED]);
		expect(gate.ran.times).toBe(1);
		// One attempt: the snapshot's version decided the page (a deadline retry would show 2).
		expect(observed.pages).toBe(1);
		const after = await fixture
			.tenant()
			.tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(accessiblePageIds(after)).toEqual(["r119", WORLD_B_EXTRA]);
	}, 120_000);

	test("cursor boundary: inserts before the position stay behind it, inserts after it appear live", async () => {
		const fixture = await prepare();
		await fixture.seedWorld(WORLD_B_EXTRA);
		const { tenant } = fixture.tenant();
		const first = await tenant.listAccessible({ type: "project", action: "read", limit: 1 });
		expect(accessiblePageIds(first)).toEqual(["r119"]);
		expect(first.nextCursor).toBeDefined();
		await fixture.seed("r115a", true);
		await fixture.seed("r250", true);
		const second = await tenant.listAccessible({
			type: "project",
			action: "read",
			limit: 10,
			cursor: first.nextCursor as string,
		});
		// Live pagination between pages: r115a is behind the sealed position and is not revisited;
		// r250 is ahead of it and joins the traversal.
		expect(accessiblePageIds(second)).toEqual(["r200", "r250", WORLD_B_EXTRA]);
		expect(second.exhausted).toBe(true);
	}, 120_000);
});

server("PostgreSQL strict pages: local identity projection in the page transaction", () => {
	test("an identity change-and-restore (ABA) mid-page stays on the captured row", async () => {
		const fixture = await prepare();
		await fixture.seed("identity-aba", true);
		const principals: unknown[] = [];
		const gate = barrier();
		const { tenant } = fixture.tenant({
			...gate.hooks,
			onPage: ({ principal }) => {
				principals.push(principal);
			},
		});
		const run = tenant.listAccess({ type: "project", limit: 3 });
		await whileHeld(gate, async () => {
			// Two commits restore the value while permanently advancing its revision.
			for (const [eligible, revision] of [
				[false, 2],
				[true, 3],
			] as const)
				await fixture.write((query) =>
					query(
						`UPDATE identity_projection SET eligible = $1, revision = $2 WHERE tenant_id = $3 AND subject_type = $4 AND id = $5`,
						[eligible, revision, PROTOTYPE_TENANT, PROTOTYPE_ACTOR.type, PROTOTYPE_ACTOR.id],
					),
				);
		});
		expect(accessPageIds(await run)).toEqual(["identity-aba"]);
		expect(gate.ran.times).toBe(1);
		expect(principals).toHaveLength(1);
		expect(principals[0]).toMatchObject({ eligible: true });
	}, 60_000);

	test("an actor made ineligible mid-page keeps the snapshot's eligibility; the next page is empty", async () => {
		const fixture = await prepare();
		await fixture.seed("eligible-r", true);
		const gate = barrier();
		const { tenant, observed } = fixture.tenant(gate.hooks);
		const run = tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		await whileHeld(gate, () =>
			fixture.write((query) =>
				query(
					`UPDATE identity_projection SET eligible = false, revision = 2 WHERE tenant_id = $1 AND subject_type = $2 AND id = $3`,
					[PROTOTYPE_TENANT, PROTOTYPE_ACTOR.type, PROTOTYPE_ACTOR.id],
				),
			),
		);
		expect(accessiblePageIds(await run)).toEqual(["eligible-r"]);
		expect(gate.ran.times).toBe(1);
		expect(observed.pages).toBe(1);
		// A valid ineligible actor: an ordinary empty page, not unavailable.
		expect(
			await fixture.tenant().tenant.listAccessible({ type: "project", action: "read", limit: 3 }),
		).toEqual({ resources: [], exhausted: true });
		// An absent projection row is ineligible too (empty-to-nonempty is a revision change).
		await fixture.write((query) =>
			query(`DELETE FROM identity_projection WHERE tenant_id = $1 AND id = $2`, [
				PROTOTYPE_TENANT,
				PROTOTYPE_ACTOR.id,
			]),
		);
		expect(await fixture.tenant().tenant.listAccess({ type: "project", limit: 3 })).toEqual({
			resources: [],
			exhausted: true,
		});
	}, 60_000);

	test("malformed projection evidence is identity_evidence_missing on both APIs", async () => {
		const fixture = await prepare();
		await fixture.seed("r1", true);
		const projection = createPostgresLocalIdentityProjection({
			table: [fixture.schema, "identity_projection"],
		});
		for (const bad of [
			{ expiryDependencies: null },
			{ expiryDependencies: [null] },
			{ expiryDependencies: ["infinity"] },
			{ expiryDependencies: ["2026-02-30T00:00:00.000000Z"] },
			{ expiryDependencies: ["0000-01-01T00:00:00.000000Z"] },
			{ revisions: null },
			{ revisions: [null] },
			{ authority: "remote" },
		]) {
			const tenant = fixture.tenantWithResolver({
				...projection.identity,
				async resolveQueryPrincipalInTransaction(input) {
					const valid = await projection.identity.resolveQueryPrincipalInTransaction(input);
					return { ...valid, ...bad } as unknown as typeof valid;
				},
			});
			for (const call of [
				() => tenant.listAccess({ type: "project", limit: 3 }),
				() => tenant.listAccessible({ type: "project", action: "read", limit: 3 }),
			]) {
				const outcome = await call().catch((error: unknown) => error);
				expect(outcome).toBeInstanceOf(AccessListingUnavailableError);
				expect(outcome).toMatchObject({ reason: "identity_evidence_missing" });
			}
		}
		// A corrupt stored row (an unknown assignment role) is unavailable too, not an empty page.
		await fixture.write((query) =>
			query(
				`UPDATE identity_projection SET assignments = $1::jsonb, revision = 9 WHERE tenant_id = $2 AND id = $3`,
				[
					JSON.stringify([
						{
							subject: PROTOTYPE_ACTOR,
							role: "ghost",
							scope: { resource: { type: "workspace", id: PROTOTYPE_TENANT }, appliesTo: "self" },
						},
					]),
					PROTOTYPE_TENANT,
					PROTOTYPE_ACTOR.id,
				],
			),
		);
		await expect(
			fixture.tenant().tenant.listAccess({ type: "project", limit: 3 }),
		).rejects.toMatchObject({ reason: "identity_evidence_missing" });
	}, 60_000);

	test("a corrupt projection row is identity_evidence_missing; a failing projection read is snapshot_unavailable", async () => {
		const fixture = await prepare();
		await fixture.seed("r1", true);
		const tenant = fixture.tenant().tenant;
		await fixture.write((query) =>
			query(
				`UPDATE identity_projection SET groups = '{}'::jsonb, revision = 7 WHERE tenant_id = $1 AND id = $2`,
				[PROTOTYPE_TENANT, PROTOTYPE_ACTOR.id],
			),
		);
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 3 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 3 }),
		])
			await expect(call()).rejects.toMatchObject({ reason: "identity_evidence_missing" });
		// The projection table gone: the page's own database work failed, not the evidence's shape.
		await fixture.write((query) =>
			query("ALTER TABLE identity_projection RENAME TO identity_projection_gone"),
		);
		await expect(tenant.listAccess({ type: "project", limit: 3 })).rejects.toMatchObject({
			reason: "snapshot_unavailable",
		});
	}, 60_000);

	test("a malformed pageIdentity is refused when the adapter is created", () => {
		for (const pageIdentity of [
			null,
			{},
			{ source: {}, resolver: {} },
			{ source: null, resolver: { resolveQueryPrincipalInTransaction: async () => undefined } },
		])
			expect(() =>
				createPostgresSharingAdapter({
					executor: createPgExecutor(new Pool({ connectionString: postgresTestUrl, max: 1 })),
					resource: {
						resourceType: "project",
						table: "project",
						tenantColumn: "workspace_id",
						idColumn: "id",
						resourceVersionColumn: "version",
						sharingTablePrefix: "project",
						resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
							trustedResource({ type: "project", id: String(row.id) }),
					},
					lockEligibleSubjects: async () => true,
					pageIdentity: pageIdentity as never,
				}),
			).toThrow(TypeError);
	});

	test("an identity that is not the attested pageIdentity source is identity_evidence_missing", async () => {
		const fixture = await prepare();
		const other = createStrictSharing({
			adapter: fixture.adapter,
			identity: { ...fixture.identity },
			listingCursorKey: KEY,
		}).forTenant({ tenantId: PROTOTYPE_TENANT, actor: PROTOTYPE_ACTOR });
		await expect(other.listAccess({ type: "project", limit: 3 })).rejects.toMatchObject({
			reason: "identity_evidence_missing",
		});
	}, 60_000);
});

server("PostgreSQL strict pages: database clock and the expiry seal", () => {
	async function membership(
		fixture: Fixture,
		id: string,
		role: string,
		expirySql: string,
	): Promise<void> {
		await fixture.write((query) =>
			query(
				`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, $2, 'user', 'alice', $3, clock_timestamp(), 'user', 'owner', ${expirySql})`,
				[PROTOTYPE_TENANT, id, role],
			),
		);
	}

	test("a grant expired at the database's evaluatedAt stays out; a live one lists", async () => {
		const fixture = await prepare();
		for (const id of ["r151", "r152"]) await fixture.seed(id, false);
		await membership(fixture, "r151", "editor", "clock_timestamp() - interval '1 second'");
		await membership(fixture, "r152", "editor", "clock_timestamp() + interval '60 seconds'");
		const { tenant } = fixture.tenant();
		expect(
			accessiblePageIds(
				await tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
			),
		).toEqual(["r152"]);
	}, 60_000);

	test("a grant that expires before the seal refuses the attempt; the retry decides without it", async () => {
		const fixture = await prepare();
		for (const id of ["r150", "r152"]) await fixture.seed(id, false);
		await membership(fixture, "r152", "editor", "clock_timestamp() + interval '60 seconds'");
		await membership(fixture, "r150", "editor", "clock_timestamp() + interval '700 milliseconds'");
		let slept = 0;
		const { tenant, observed } = fixture.tenant({
			afterHydrateBatch: async ({ batch }) => {
				if (batch !== 1 || slept > 0) return;
				slept += 1;
				await new Promise((resolve) => setTimeout(resolve, 1_100));
			},
		});
		const page = await tenant.listAccessible({ type: "project", action: "read", limit: 10 });
		expect(slept).toBe(1);
		// Attempt 1 examined r150 live and crossed its expiry before the seal; attempt 2 began after
		// it, so r150 is dead at its evaluatedAt and the page decides without it.
		expect(observed.pages).toBe(2);
		expect(accessiblePageIds(page)).toEqual(["r152"]);
	}, 60_000);

	/** Sleep once, inside the first attempt's first hydration batch, past a short expiry. */
	function sleepOnce(ms: number) {
		const slept = { times: 0 };
		return {
			slept,
			hooks: {
				afterHydrateBatch: async ({ batch }: { readonly batch: number }) => {
					if (batch !== 1 || slept.times > 0) return;
					slept.times += 1;
					await new Promise((resolve) => setTimeout(resolve, ms));
				},
			} satisfies PageHooks,
		};
	}

	test("an expiring DENY is sealed exactly like a grant: the attempt that relied on it is refused", async () => {
		const fixture = await prepare();
		await fixture.seed("r160", true);
		await membership(fixture, "r160", "blocked", "clock_timestamp() + interval '700 milliseconds'");
		const sleep = sleepOnce(1_100);
		const { tenant, observed } = fixture.tenant(sleep.hooks);
		const page = await tenant.listAccess({ type: "project", limit: 10 });
		expect(sleep.slept.times).toBe(1);
		// Attempt 1 omitted r160 under the live deny, which crossed before the seal: refused, not
		// returned. Attempt 2 sees the deny dead and lists r160 through public_reader.
		expect(observed.pages).toBe(2);
		expect(accessPageIds(page)).toEqual(["r160"]);
	}, 60_000);

	test("an identity projection expiry crossing before the seal refuses the attempt", async () => {
		const fixture = await prepare();
		await fixture.seed("r170", true);
		await fixture.write((query) =>
			query(
				`UPDATE identity_projection SET expires_at = clock_timestamp() + interval '700 milliseconds', revision = 5 WHERE tenant_id = $1 AND id = $2`,
				[PROTOTYPE_TENANT, PROTOTYPE_ACTOR.id],
			),
		);
		const sleep = sleepOnce(1_100);
		const { tenant, observed } = fixture.tenant(sleep.hooks);
		const page = await tenant.listAccess({ type: "project", limit: 3 });
		expect(sleep.slept.times).toBe(1);
		// Attempt 1 listed under the live identity, whose facts expired before the seal; attempt 2
		// resolves an expired projection: an ineligible actor, an ordinary empty page.
		expect(observed.pages).toBe(2);
		expect(page).toEqual({ resources: [], exhausted: true });
	}, 60_000);
});

/** v2: the actor's public_reader grant reads nothing (comment only on public projects). */
const POLICY_V2 = definePolicy({
	...PROTOTYPE_POLICY,
	version: "rb33-v2",
	roles: {
		...PROTOTYPE_POLICY.roles,
		public_reader: {
			scope: "workspace",
			rules: [
				{
					effect: "allow",
					permission: "project:comment",
					where: { fact: "resource.public", operator: "equals", value: true },
				},
			],
		},
	},
} as never) as typeof PROTOTYPE_POLICY;

server("PostgreSQL strict pages: versioned policy read in the page's own transaction", () => {
	test("a publish committed by another instance mid-page: the page decides under its snapshot's version", async () => {
		const fixture = await prepare();
		for (const migration of createPolicyStoreMigrations())
			await fixture.executor.query(migration.sql);
		await fixture.seedWorld(WORLD_B_EXTRA);
		const gate = barrier();
		const listing = await fixture.versioned(
			createPostgresPolicyStore({ executor: fixture.executor }),
			gate.hooks,
		);
		const publisher = await fixture.versioned(
			createPostgresPolicyStore({ executor: fixture.executor }),
		);
		const before = listing.sharing.current().generation;
		const tenant = listing.sharing.forTenant({
			tenantId: PROTOTYPE_TENANT,
			actor: PROTOTYPE_ACTOR,
		});
		const run = tenant.listAccess({ type: "project", limit: 3 });
		let publishedGeneration = "";
		await whileHeld(gate, async () => {
			const saved = await publisher.sharing.policies.saveDraft({
				policy: POLICY_V2,
				actor: PROTOTYPE_OWNER,
			});
			if (!saved.ok) throw new Error(saved.code);
			const published = await publisher.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: publisher.sharing.current().generation,
				actor: PROTOTYPE_OWNER,
			});
			if (!published.ok) throw new Error(published.code);
			publishedGeneration = published.generation;
		});
		const page = await run;
		expect(gate.ran.times).toBe(1);
		expect(listing.observed.pages).toBe(1);
		// Decided under the version active in the page's snapshot (v1): world B's three.
		expect(accessPageIds(page)).toEqual([...WORLD_B_ALLOWED]);
		expect(page.resources[0]?.policyVersion).toStartWith(`${before}:`);
		// The listing instance's own cache never refreshed; the next page still reads the new
		// version from its own snapshot: v2 grants no read, so nothing lists.
		expect(listing.sharing.current().generation).toBe(before);
		const next = await tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(next).toMatchObject({ resources: [], exhausted: true });
		expect(publishedGeneration).not.toBe(before);
		expect(next.policyVersion).toStartWith(`${publishedGeneration}:`);
	}, 120_000);

	test("custom tenant roles: a redefinition mid-page stays out; a restored older revision is refused", async () => {
		const fixture = await prepare();
		for (const migration of createPolicyStoreMigrations())
			await fixture.executor.query(migration.sql);
		await fixture.seed("cr1", false);
		const gate = barrier();
		const listing = await fixture.versioned(
			createPostgresPolicyStore({ executor: fixture.executor }),
			gate.hooks,
		);
		const admin = await fixture.versioned(
			createPostgresPolicyStore({ executor: fixture.executor }),
		);
		const define = async (
			rules: readonly { effect: "allow"; permission: string }[],
			expectedRevision: string,
		) => {
			const defined = await admin.sharing.customRoles.define({
				tenantId: PROTOTYPE_TENANT,
				resourceType: "project",
				name: "custom:reader",
				template: "editor",
				rules,
				expectedRevision,
				actor: PROTOTYPE_OWNER,
			});
			if (!defined.ok) throw new Error(defined.code);
			return defined.revision;
		};
		expect(await define([{ effect: "allow", permission: "project:read" }], "0")).toBe("1");
		// The actor holds the custom role on cr1 (a membership row, as a grant writes it).
		await fixture.write((query) =>
			query(
				`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'cr1', 'user', 'alice', 'custom:reader', clock_timestamp(), 'user', 'owner')`,
				[PROTOTYPE_TENANT],
			),
		);
		// A backup of the tenant-role state at revision 1, restored later.
		await fixture.executor.query(
			"CREATE TABLE tenant_role_backup AS SELECT * FROM rolebook_tenant_role",
		);
		await fixture.executor.query(
			"CREATE TABLE tenant_role_revision_backup AS SELECT * FROM rolebook_tenant_role_revision",
		);
		const tenant = listing.sharing.forTenant({
			tenantId: PROTOTYPE_TENANT,
			actor: PROTOTYPE_ACTOR,
		});
		const run = tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		await whileHeld(gate, async () => {
			// Redefined by another instance while the page is held: read no longer allowed.
			expect(await define([{ effect: "allow", permission: "project:comment" }], "1")).toBe("2");
		});
		const page = await run;
		expect(gate.ran.times).toBe(1);
		expect(listing.observed.pages).toBe(1);
		expect(accessiblePageIds(page)).toEqual(["cr1"]);
		expect(page.policyVersion).toEndWith(";tenant-roles:1");
		// The next page reads revision 2 in its own snapshot: nothing readable.
		const next = await tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(next).toMatchObject({ resources: [], exhausted: true });
		expect(next.policyVersion).toEndWith(";tenant-roles:2");
		// Restore the revision-1 backup: a store that went backwards is refused, not decided.
		await fixture.write(async (query) => {
			await query("DELETE FROM rolebook_tenant_role");
			await query("DELETE FROM rolebook_tenant_role_revision");
			await query("INSERT INTO rolebook_tenant_role SELECT * FROM tenant_role_backup");
			await query(
				"INSERT INTO rolebook_tenant_role_revision SELECT * FROM tenant_role_revision_backup",
			);
		});
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 3 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 3 }),
		])
			await expect(call()).rejects.toMatchObject({ reason: "policy_evidence_missing" });
	}, 120_000);

	test("a decorated policy store has no first-party provenance: policy_evidence_missing", async () => {
		const fixture = await prepare();
		for (const migration of createPolicyStoreMigrations())
			await fixture.executor.query(migration.sql);
		await fixture.seed("r1", true);
		const original = createPostgresPolicyStore({ executor: fixture.executor });
		// Every method forwarded unchanged: the same answers, but not the store the adapter can read
		// in its own transaction.
		const decorated = Object.fromEntries(
			Object.entries(original).map(([key, value]) => [
				key,
				typeof value === "function" ? value.bind(original) : value,
			]),
		) as typeof original;
		const { sharing } = await fixture.versioned(decorated);
		const tenant = sharing.forTenant({ tenantId: PROTOTYPE_TENANT, actor: PROTOTYPE_ACTOR });
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 3 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 3 }),
		])
			await expect(call()).rejects.toMatchObject({ reason: "policy_evidence_missing" });
		// Ordinary decisions through the decorated store are unaffected.
		expect(
			(await tenant.authorize({ resource: { type: "project", id: "r1" }, action: "read" })).allowed,
		).toBe(true);
	}, 60_000);

	test("a policy store on another executor is policy_evidence_missing, never the cache", async () => {
		const fixture = await prepare();
		for (const migration of createPolicyStoreMigrations())
			await fixture.executor.query(migration.sql);
		await fixture.seed("r1", true);
		const otherPool = new Pool({
			connectionString: postgresTestUrl,
			max: 1,
			options: `-c search_path=${fixture.schema}`,
		});
		pools.push(otherPool);
		const other = createPgExecutor(otherPool);
		const { sharing } = await fixture.versioned(createPostgresPolicyStore({ executor: other }));
		const tenant = sharing.forTenant({ tenantId: PROTOTYPE_TENANT, actor: PROTOTYPE_ACTOR });
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 3 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 3 }),
		])
			await expect(call()).rejects.toMatchObject({ reason: "policy_evidence_missing" });
	}, 60_000);
});

server("PostgreSQL strict pages: session bounds and cleanup", () => {
	test("a stalled callback expires at the deadline, retained methods are refused, connections return", async () => {
		const fixture = await prepare();
		await fixture.seed("r1", true);
		const entered = createGate();
		const release = createGate();
		let held = 0;
		const { tenant, observed } = fixture.tenant({
			onPage: async () => {
				held += 1;
				entered.release();
				await release.promise;
			},
		});
		const started = performance.now();
		const outcome = await tenant
			.listAccess({ type: "project", limit: 3 })
			.catch((error: unknown) => error);
		expect(held).toBeGreaterThanOrEqual(1);
		expect(outcome).toMatchObject({ reason: "session_expired" });
		expect(performance.now() - started).toBeLessThan(8_000);
		const retained = observed.last;
		const retainedRead = () =>
			(retained as NonNullable<typeof retained>)
				.listCandidates({
					tenantId: PROTOTYPE_TENANT,
					principals: [PROTOTYPE_ACTOR],
					limit: 1,
					includeAllTenantResources: true,
					resourceIds: [],
				} as never)
				.catch((error: unknown) => error);
		expect(retained).toBeDefined();
		// Past its deadline, while the callback still holds it: refused as expired.
		expect(await retainedRead()).toMatchObject({ reason: "session_expired" });
		release.release();
		await new Promise((resolve) => setTimeout(resolve, 50));
		// After the callback settled: a retained session, refused as closed.
		expect(await retainedRead()).toMatchObject({ reason: "snapshot_unavailable" });
		// Every page's connection was discarded or returned: a fresh page succeeds, repeatedly.
		for (let index = 0; index < 8; index += 1)
			expect(
				accessPageIds(await fixture.tenant().tenant.listAccess({ type: "project", limit: 3 })),
			).toEqual(["r1"]);
	}, 60_000);
});

server(
	"sensitivity controls: the same schedules without a snapshot (TEST-ONLY unfenced stub)",
	() => {
		for (const method of ["listAccess", "listAccessible"] as const)
			test(`${method} read without a snapshot tears A/B into the common two, falsely exhausted`, async () => {
				const fixture = await prepare();
				await fixture.seedWorld(WORLD_B_EXTRA);
				const gate = barrier();
				const tenant = fixture.unfenced(gate.hooks);
				const run =
					method === "listAccess"
						? tenant.listAccess({ type: "project", limit: 3 })
						: tenant.listAccessible({ type: "project", action: "read", limit: 3 });
				await whileHeld(gate, () => swapBtoA(fixture));
				const page = await run;
				expect(gate.ran.times).toBe(1);
				expect(page.resources.map((entry) => entry.resource.id)).toEqual([...COMMON_TWO]);
				expect(page.exhausted).toBe(true);
				expect(page.nextCursor).toBeUndefined();
			}, 120_000);
	},
);
