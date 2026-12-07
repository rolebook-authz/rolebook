import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	AccessListingUnavailableError,
	createHmacInvitationTokens,
	createVersionedSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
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
import { SQLITE_CLOCK_MS } from "../src/authorization-clock.js";
import {
	createBunSqliteQueryExecutor,
	createBunSqliteQueryExecutorWithHost,
	type SqliteQueryExecutor,
} from "../src/bun-query-executor.js";
import { bunQueryWorkerHost, type QueryWorkerHost } from "../src/bun-query-host.js";
import {
	applyPolicyStoreMigrations,
	applyResourceSharingMigrations,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type SqliteResourceDescriptor,
	type SqliteSharingAdapter,
	withImmediateTransaction,
} from "../src/index.js";
import { createSqliteLocalIdentityProjection } from "../src/local-identity-projection.js";
import { APPLICATION_SCHEMA, bunExecutor, temporaryDirectory } from "./support.js";

/*
 * ROLEBOOK-33 strict listing pages on SQLite through the public `listAccess()`/`listAccessible()`
 * API and the production `createSqliteSharingAdapter` `runConsistentPage`: a file-backed WAL
 * database read through the worker query executor (a clock-only lease, then one `BEGIN DEFERRED`
 * data lease per page), the actor bound to its complete local projection through `pageIdentity`,
 * and every writer committing on a SECOND real bun:sqlite connection while a hook inside the page
 * session holds the page open. Every barrier asserts it really ran and that the writer's commit is
 * visible to the next page. The two sensitivity controls run the same schedules through the
 * TEST-ONLY `unfencedPages` stub (no snapshot) and must reproduce the false exhaustion. An
 * in-memory or single-connection database cannot express these barriers and is not used here.
 * Every expiry is written relative to the DATABASE clock (`SQLITE_CLOCK_MS`), the only clock a
 * strict SQLite page judges by.
 */

const KEY = generateListingCursorKey();
const disposers: Array<() => Promise<void> | void> = [];

afterAll(async () => {
	for (const dispose of disposers.splice(0).reverse()) await dispose();
});

const descriptor = {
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

type Value = string | number | bigint | null;
type Query = (sql: string, values?: readonly Value[]) => Promise<void>;
type Resolver = ReturnType<typeof createSqliteLocalIdentityProjection>["identity"];
type StrictTenant = ReturnType<ReturnType<typeof createStrictSharing>["forTenant"]>;

interface Fixture {
	readonly adapter: SqliteSharingAdapter;
	readonly executor: SqliteQueryExecutor;
	readonly identity: TenantIdentityAdapter;
	seed(id: string, isPublic: boolean): Promise<void>;
	seedWorld(extra: string): Promise<void>;
	/** One writer transaction on the second connection. */
	write(statements: (query: Query) => Promise<void>): Promise<void>;
	tenant(hooks?: PageHooks): {
		readonly tenant: StrictTenant;
		readonly observed: ReturnType<typeof observePages>["observed"];
	};
	tenantWithResolver(resolver: Resolver): StrictTenant;
	versioned(
		hooks?: PageHooks,
		policyStore?: ReturnType<typeof createSqlitePolicyStore>,
	): Promise<{
		readonly sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
		readonly observed: ReturnType<typeof observePages>["observed"];
	}>;
	/** The TEST-ONLY unfenced stub over the same adapter: sensitivity controls only. */
	unfenced(hooks: PageHooks): StrictTenant;
}

async function prepare(host?: QueryWorkerHost, maxConnections = 4): Promise<Fixture> {
	const directory = temporaryDirectory();
	const filename = join(directory.path, "acceptance.db");
	const setup = new Database(filename);
	const journal = setup.query<{ journal_mode: string }, []>("PRAGMA journal_mode=WAL").get();
	expect(journal?.journal_mode).toBe("wal");
	setup.close();
	const executor = host
		? createBunSqliteQueryExecutorWithHost({ filename, maxConnections }, host)
		: createBunSqliteQueryExecutor({ filename, maxConnections });
	const writerDatabase = new Database(filename);
	const writer = bunExecutor(writerDatabase);
	disposers.push(async () => {
		await executor.close();
		writerDatabase.close();
		directory.dispose();
	});
	for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
	await applyResourceSharingMigrations(executor, descriptor);
	await executor.query(
		`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`,
	);
	for (const [subject, assignments] of [
		[PROTOTYPE_ACTOR, ACTOR_ASSIGNMENTS],
		[PROTOTYPE_OWNER, []],
	] as const)
		await executor.query(
			`INSERT INTO identity_projection
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, ?, ?, 1, 1, ?, '[]', '{}', NULL)`,
			[PROTOTYPE_TENANT, subject.type, subject.id, JSON.stringify(assignments)],
		);
	await applyPolicyStoreMigrations(executor);
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return (
				await projection.identity.resolveQueryPrincipalInTransaction({
					executor,
					tenantId: input.tenantId,
					subject: input.subject,
					evaluatedAt: new Date().toISOString(),
				})
			).principal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const adapterWith = (resolver: Resolver, fenced = false) =>
		createSqliteSharingAdapter({
			executor,
			resource: descriptor,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			pageIdentity: { source: identity, resolver },
			...(fenced ? { fencePolicy: createSqlitePolicyFence() } : {}),
		});
	const adapter = adapterWith(projection.identity);
	async function seed(id: string, isPublic: boolean): Promise<void> {
		await withImmediateTransaction(executor, async (transaction) => {
			await transaction.query(
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', ?)",
				[PROTOTYPE_TENANT, id, isPublic ? "public" : "private"],
			);
			const initialized = await adapter.initializeResourceInTransaction(transaction, {
				tenantId: PROTOTYPE_TENANT,
				resourceId: id,
				owner: PROTOTYPE_OWNER,
				actor: PROTOTYPE_OWNER,
				occurredAt: new Date(),
			});
			if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
		});
	}
	const forTenant = (sharingAdapter: Parameters<typeof createStrictSharing>[0]["adapter"]) =>
		createStrictSharing({ adapter: sharingAdapter, identity, listingCursorKey: KEY }).forTenant({
			tenantId: PROTOTYPE_TENANT,
			actor: PROTOTYPE_ACTOR,
		});
	return {
		adapter,
		executor,
		identity,
		seed,
		async seedWorld(extra) {
			for (const id of FIXED_IDS) await seed(id, isPublicInWorld(extra, id));
			await seed(extra, true);
		},
		write: (statements) =>
			withImmediateTransaction(writer, async (transaction) => {
				await statements(async (sql, values) => {
					await transaction.query(sql, values ? [...values] : []);
				});
			}),
		tenant(hooks = {}) {
			const observed = observePages(adapter, hooks);
			return { tenant: forTenant(observed), observed: observed.observed };
		},
		tenantWithResolver: (resolver) => forTenant(adapterWith(resolver)),
		async versioned(hooks = {}, policyStore = createSqlitePolicyStore({ executor })) {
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

/** Swap world B to world A in one writer transaction on the second connection. */
async function swapBtoA(fixture: Fixture): Promise<void> {
	await fixture.write(async (query) => {
		await query(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'public')",
			[PROTOTYPE_TENANT, WORLD_A_EXTRA],
		);
		await query(
			`INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
			[
				PROTOTYPE_TENANT,
				WORLD_A_EXTRA,
				PROTOTYPE_OWNER.type,
				PROTOTYPE_OWNER.id,
				PROTOTYPE_OWNER.type,
				PROTOTYPE_OWNER.id,
				`inc-${WORLD_A_EXTRA}`,
			],
		);
		await query("DELETE FROM project WHERE workspace_id = ? AND id = ?", [
			PROTOTYPE_TENANT,
			WORLD_B_EXTRA,
		]);
	});
}

/** Hold the first attempt after its first candidate (or hydration) batch; `ran` proves it fired. */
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

/** Sleep once, inside the first attempt's first hydration batch. */
function sleepOnce(ms: number) {
	const slept = { times: 0 };
	return {
		slept,
		hooks: {
			afterHydrateBatch: async ({ batch }: { readonly batch: number }) => {
				if (batch !== 1 || slept.times > 0) return;
				slept.times += 1;
				await Bun.sleep(ms);
			},
		} satisfies PageHooks,
	};
}

async function membership(
	fixture: Fixture,
	id: string,
	role: string,
	/** Milliseconds from the database clock at write time. */
	offsetMs: number,
): Promise<void> {
	await fixture.write((query) =>
		query(
			`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, ?, 'user', 'alice', ?, 0, 'user', 'owner', (${SQLITE_CLOCK_MS}) + ?)`,
			[PROTOTYPE_TENANT, id, role, offsetMs],
		),
	);
}

describe("SQLite strict pages: one coherent snapshot (file WAL, worker executor, second writer connection)", () => {
	test("stable worlds B then A each return their three", async () => {
		const fixture = await prepare();
		await fixture.seedWorld(WORLD_B_EXTRA);
		const { tenant, observed } = fixture.tenant();
		const stable = await tenant.listAccess({ type: "project", limit: 3 });
		expect(accessPageIds(stable)).toEqual([...WORLD_B_ALLOWED]);
		expect(stable.exhausted).toBe(true);
		expect(observed.pages).toBe(1);
		await swapBtoA(fixture);
		const after = await tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(accessiblePageIds(after)).toEqual([...WORLD_A_ALLOWED]);
	}, 60_000);

	for (const method of ["listAccess", "listAccessible"] as const)
		test(`${method}: a B-to-A swap committed on the second connection mid-page cannot tear it`, async () => {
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
			const next = await fixture.tenant().tenant.listAccess({ type: "project", limit: 3 });
			expect(accessPageIds(next)).toEqual([...WORLD_A_ALLOWED]);
		}, 60_000);

	test("insertion into an empty candidate set mid-page stays absent: empty and exhausted", async () => {
		const fixture = await prepare();
		const gate = barrier();
		const { tenant, observed } = fixture.tenant(gate.hooks);
		const run = tenant.listAccess({ type: "project", limit: 3 });
		await whileHeld(gate, () => fixture.seed("new-candidate", true));
		const old = await run;
		expect(gate.ran.times).toBe(1);
		expect(observed.pages).toBe(1);
		expect(old).toEqual({ resources: [], exhausted: true });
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
				query("DELETE FROM project WHERE workspace_id = ? AND id IN ('r200', ?)", [
					PROTOTYPE_TENANT,
					WORLD_B_EXTRA,
				]),
			),
		);
		expect(accessiblePageIds(await run)).toEqual([...WORLD_B_ALLOWED]);
		expect(gate.ran.times).toBe(1);
		expect(observed.pages).toBe(1);
		const fresh = await fixture
			.tenant()
			.tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(accessiblePageIds(fresh)).toEqual(["r119"]);
	}, 60_000);

	test("a delete and re-create mid-page keeps the snapshot's incarnation for the whole page", async () => {
		const fixture = await prepare();
		await fixture.seed("recreated", true);
		const gate = barrier();
		const { tenant, observed } = fixture.tenant(gate.hooks);
		const run = tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		await whileHeld(gate, () =>
			fixture.write(async (query) => {
				await query("DELETE FROM project WHERE workspace_id = ? AND id = ?", [
					PROTOTYPE_TENANT,
					"recreated",
				]);
				await query(
					"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v2', 'private')",
					[PROTOTYPE_TENANT, "recreated"],
				);
				await query(
					`INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES (?, ?, 'user', 'new-owner', 0, 'user', 'new-owner', 'inc-recreated-2')`,
					[PROTOTYPE_TENANT, "recreated"],
				);
			}),
		);
		expect(accessiblePageIds(await run)).toEqual(["recreated"]);
		expect(gate.ran.times).toBe(1);
		expect(observed.pages).toBe(1);
		const fresh = await fixture
			.tenant()
			.tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(fresh).toEqual({ resources: [], exhausted: true });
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
					"UPDATE project SET visibility = 'private', version = 'v2' WHERE workspace_id = ? AND id = 'r200'",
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
	}, 60_000);

	test("cursor boundary: inserts before the position stay behind it, inserts after it appear live", async () => {
		const fixture = await prepare();
		await fixture.seedWorld(WORLD_B_EXTRA);
		const { tenant } = fixture.tenant();
		const first = await tenant.listAccessible({ type: "project", action: "read", limit: 1 });
		expect(accessiblePageIds(first)).toEqual(["r119"]);
		await fixture.seed("r115a", true);
		await fixture.seed("r250", true);
		const second = await tenant.listAccessible({
			type: "project",
			action: "read",
			limit: 10,
			cursor: first.nextCursor as string,
		});
		expect(accessiblePageIds(second)).toEqual(["r200", "r250", WORLD_B_EXTRA]);
		expect(second.exhausted).toBe(true);
	}, 60_000);
});

describe("SQLite strict pages: local identity projection in the page's data lease", () => {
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
			for (const [eligible, revision] of [
				[0, 2],
				[1, 3],
			] as const)
				await fixture.write((query) =>
					query(
						"UPDATE identity_projection SET eligible = ?, revision = ? WHERE tenant_id = ? AND subject_type = ? AND id = ?",
						[eligible, revision, PROTOTYPE_TENANT, PROTOTYPE_ACTOR.type, PROTOTYPE_ACTOR.id],
					),
				);
		});
		expect(accessPageIds(await run)).toEqual(["identity-aba"]);
		expect(gate.ran.times).toBe(1);
		expect(principals).toHaveLength(1);
	}, 60_000);

	test("an actor made ineligible mid-page keeps the snapshot's eligibility; afterwards an empty page", async () => {
		const fixture = await prepare();
		await fixture.seed("eligible-r", true);
		const gate = barrier();
		const { tenant, observed } = fixture.tenant(gate.hooks);
		const run = tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		await whileHeld(gate, () =>
			fixture.write((query) =>
				query(
					"UPDATE identity_projection SET eligible = 0, revision = 2 WHERE tenant_id = ? AND subject_type = ? AND id = ?",
					[PROTOTYPE_TENANT, PROTOTYPE_ACTOR.type, PROTOTYPE_ACTOR.id],
				),
			),
		);
		expect(accessiblePageIds(await run)).toEqual(["eligible-r"]);
		expect(gate.ran.times).toBe(1);
		expect(observed.pages).toBe(1);
		expect(
			await fixture.tenant().tenant.listAccessible({ type: "project", action: "read", limit: 3 }),
		).toEqual({ resources: [], exhausted: true });
		await fixture.write((query) =>
			query("DELETE FROM identity_projection WHERE tenant_id = ? AND id = ?", [
				PROTOTYPE_TENANT,
				PROTOTYPE_ACTOR.id,
			]),
		);
		expect(await fixture.tenant().tenant.listAccess({ type: "project", limit: 3 })).toEqual({
			resources: [],
			exhausted: true,
		});
	}, 60_000);

	test("malformed projection evidence and a corrupt stored role are identity_evidence_missing", async () => {
		const fixture = await prepare();
		await fixture.seed("r1", true);
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		for (const bad of [
			{ expiryDependencies: null },
			{ expiryDependencies: [null] },
			{ expiryDependencies: ["infinity"] },
			{ expiryDependencies: ["2026-02-30T00:00:00.000Z"] },
			{ expiryDependencies: ["0000-01-01T00:00:00.000Z"] },
			// Microsecond instants are PostgreSQL-only.
			{ expiryDependencies: ["2099-01-01T00:00:00.000000Z"] },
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
		await fixture.write((query) =>
			query(
				"UPDATE identity_projection SET assignments = ?, revision = 9 WHERE tenant_id = ? AND id = ?",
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
				"UPDATE identity_projection SET groups = '{}', revision = 7 WHERE tenant_id = ? AND id = ?",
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

	test("a malformed pageIdentity is refused when the adapter is created", async () => {
		const fixture = await prepare();
		for (const pageIdentity of [
			null,
			{},
			{ source: {}, resolver: {} },
			{ source: null, resolver: { resolveQueryPrincipalInTransaction: async () => undefined } },
		])
			expect(() =>
				createSqliteSharingAdapter({
					executor: fixture.executor,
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

describe("SQLite strict pages: database clock and the expiry seal", () => {
	test("a grant expired at the database's evaluatedAt stays out; a live one lists", async () => {
		const fixture = await prepare();
		for (const id of ["r151", "r152"]) await fixture.seed(id, false);
		await membership(fixture, "r151", "editor", -1_000);
		await membership(fixture, "r152", "editor", 60_000);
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
		await membership(fixture, "r152", "editor", 60_000);
		await membership(fixture, "r150", "editor", 700);
		const sleep = sleepOnce(1_100);
		const { tenant, observed } = fixture.tenant(sleep.hooks);
		const page = await tenant.listAccessible({ type: "project", action: "read", limit: 10 });
		expect(sleep.slept.times).toBe(1);
		expect(observed.pages).toBe(2);
		expect(accessiblePageIds(page)).toEqual(["r152"]);
	}, 60_000);

	test("an expiring DENY is sealed exactly like a grant: the attempt that relied on it is refused", async () => {
		const fixture = await prepare();
		await fixture.seed("r160", true);
		await membership(fixture, "r160", "blocked", 700);
		const sleep = sleepOnce(1_100);
		const { tenant, observed } = fixture.tenant(sleep.hooks);
		const page = await tenant.listAccess({ type: "project", limit: 10 });
		expect(sleep.slept.times).toBe(1);
		expect(observed.pages).toBe(2);
		expect(accessPageIds(page)).toEqual(["r160"]);
	}, 60_000);

	test("an identity projection expiry crossing before the seal refuses the attempt", async () => {
		const fixture = await prepare();
		await fixture.seed("r170", true);
		await fixture.write((query) =>
			query(
				`UPDATE identity_projection SET expires_at = (${SQLITE_CLOCK_MS}) + 700, revision = 5 WHERE tenant_id = ? AND id = ?`,
				[PROTOTYPE_TENANT, PROTOTYPE_ACTOR.id],
			),
		);
		const sleep = sleepOnce(1_100);
		const { tenant, observed } = fixture.tenant(sleep.hooks);
		const page = await tenant.listAccess({ type: "project", limit: 3 });
		expect(sleep.slept.times).toBe(1);
		expect(observed.pages).toBe(2);
		expect(page).toEqual({ resources: [], exhausted: true });
	}, 60_000);

	test("a deny that expires between the clock capture and the data snapshot is sealed, not lost", async () => {
		// The real worker host, with the page's SECOND lease begin (its data lease; the first is the
		// clock-only lease) held back while a deny is committed that is live at evaluatedAt but dead
		// before the data snapshot opens. Hydration filters live memberships at evaluatedAt, so the
		// deny decides attempt 1; its expiry lies in (evaluatedAt, seal] and must refuse it.
		const armed = { leases: 0, on: false, fired: 0 };
		let gap: (() => Promise<void>) | undefined;
		const host: QueryWorkerHost = (filename, events) => {
			const handle = bunQueryWorkerHost(filename, events);
			return {
				...handle,
				post(message) {
					const parsed = JSON.parse(message) as { op?: string; mode?: string };
					if (armed.on && parsed.op === "begin" && parsed.mode === "lease") {
						armed.leases += 1;
						if (armed.leases === 2 && gap) {
							const run = gap;
							gap = undefined;
							armed.fired += 1;
							void run().then(
								() => handle.post(message),
								() => handle.post(message),
							);
							return;
						}
					}
					handle.post(message);
				},
			};
		};
		const fixture = await prepare(host);
		await fixture.seed("clock-gap", true);
		gap = async () => {
			await fixture.write((query) =>
				query(
					`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, 'clock-gap', 'user', 'alice', 'blocked', 0, 'user', 'owner', (${SQLITE_CLOCK_MS}) + 120)`,
					[PROTOTYPE_TENANT],
				),
			);
			await Bun.sleep(250);
		};
		const { tenant, observed } = fixture.tenant();
		armed.on = true;
		const page = await tenant.listAccess({ type: "project", limit: 3 });
		armed.on = false;
		// The barrier really held the data lease once, between the two leases of attempt 1.
		expect(armed.fired).toBe(1);
		// Attempt 1 was refused (the deny crossed before the seal); attempt 2 began after the deny
		// expired and lists the resource through public_reader.
		expect(observed.pages).toBe(2);
		expect(accessPageIds(page)).toEqual(["clock-gap"]);
	}, 60_000);

	test("every page's evaluatedAt is the database clock, never the JS clock of the sharing instance", async () => {
		const fixture = await prepare();
		await fixture.seed("r1", true);
		const { tenant, observed } = fixture.tenant();
		const before = Date.now();
		await tenant.listAccess({ type: "project", limit: 3 });
		const at = Date.parse(observed.evaluatedAt[0] as string);
		// SQLite 'now' is the database's own reading of the same system clock: close to, but not
		// taken from, the JS clock.
		expect(Math.abs(at - before)).toBeLessThan(1_000);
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

describe("SQLite strict pages: versioned policy read in the page's own data lease", () => {
	test("a publish committed by another instance mid-page: the page decides under its snapshot's version", async () => {
		const fixture = await prepare();
		await fixture.seedWorld(WORLD_B_EXTRA);
		const gate = barrier();
		const listing = await fixture.versioned(gate.hooks);
		const publisher = await fixture.versioned();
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
		expect(accessPageIds(page)).toEqual([...WORLD_B_ALLOWED]);
		expect(page.resources[0]?.policyVersion).toStartWith(`${before}:`);
		expect(listing.sharing.current().generation).toBe(before);
		const next = await tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(next).toMatchObject({ resources: [], exhausted: true });
		expect(publishedGeneration).not.toBe(before);
		expect(next.policyVersion).toStartWith(`${publishedGeneration}:`);
	}, 60_000);
});

describe("SQLite strict pages: custom tenant roles, restore and provenance", () => {
	test("a custom-role redefinition mid-page stays out; a restored older revision is refused", async () => {
		const fixture = await prepare();
		await fixture.seed("cr1", false);
		const gate = barrier();
		const listing = await fixture.versioned(gate.hooks);
		const admin = await fixture.versioned();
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
		await fixture.write((query) =>
			query(
				`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'cr1', 'user', 'alice', 'custom:reader', 0, 'user', 'owner')`,
				[PROTOTYPE_TENANT],
			),
		);
		// A backup of the tenant-role state at revision 1, restored later.
		await fixture.write(async (query) => {
			await query("CREATE TABLE tenant_role_backup AS SELECT * FROM rolebook_tenant_role");
			await query(
				"CREATE TABLE tenant_role_revision_backup AS SELECT * FROM rolebook_tenant_role_revision",
			);
		});
		const tenant = listing.sharing.forTenant({
			tenantId: PROTOTYPE_TENANT,
			actor: PROTOTYPE_ACTOR,
		});
		const run = tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		await whileHeld(gate, async () => {
			expect(await define([{ effect: "allow", permission: "project:comment" }], "1")).toBe("2");
		});
		const page = await run;
		expect(gate.ran.times).toBe(1);
		expect(listing.observed.pages).toBe(1);
		expect(accessiblePageIds(page)).toEqual(["cr1"]);
		expect(page.policyVersion).toEndWith(";tenant-roles:1");
		const next = await tenant.listAccessible({ type: "project", action: "read", limit: 3 });
		expect(next).toMatchObject({ resources: [], exhausted: true });
		expect(next.policyVersion).toEndWith(";tenant-roles:2");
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
	}, 60_000);

	test("a decorated policy store has no first-party provenance: policy_evidence_missing", async () => {
		const fixture = await prepare();
		await fixture.seed("r1", true);
		const original = createSqlitePolicyStore({ executor: fixture.executor });
		const decorated = Object.fromEntries(
			Object.entries(original).map(([key, value]) => [
				key,
				typeof value === "function" ? value.bind(original) : value,
			]),
		) as typeof original;
		const { sharing } = await fixture.versioned({}, decorated);
		const tenant = sharing.forTenant({ tenantId: PROTOTYPE_TENANT, actor: PROTOTYPE_ACTOR });
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 3 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 3 }),
		])
			await expect(call()).rejects.toMatchObject({ reason: "policy_evidence_missing" });
		expect(
			(await tenant.authorize({ resource: { type: "project", id: "r1" }, action: "read" })).allowed,
		).toBe(true);
	}, 60_000);
});

describe("SQLite strict pages: session bounds and cleanup", () => {
	test("a stalled callback expires at the deadline, retained methods are refused, leases return", async () => {
		const fixture = await prepare();
		await fixture.seed("r1", true);
		const release = createGate();
		let held = 0;
		const { tenant, observed } = fixture.tenant({
			onPage: async () => {
				held += 1;
				await release.promise;
			},
		});
		const outcome = await tenant
			.listAccess({ type: "project", limit: 3 })
			.catch((error: unknown) => error);
		expect(held).toBeGreaterThanOrEqual(1);
		expect(outcome).toMatchObject({ reason: "session_expired" });
		const retained = observed.last;
		expect(retained).toBeDefined();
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
		expect(await retainedRead()).toMatchObject({ reason: "session_expired" });
		release.release();
		await Bun.sleep(50);
		expect(await retainedRead()).toMatchObject({ reason: "snapshot_unavailable" });
		// Every worker lease was released: fresh pages succeed, more than the pool's connections.
		for (let index = 0; index < 8; index += 1)
			expect(
				accessPageIds(await fixture.tenant().tenant.listAccess({ type: "project", limit: 3 })),
			).toEqual(["r1"]);
	}, 60_000);
});

describe("SQLite strict pages: worker capacity", () => {
	test("a page that finds every worker busy is refused at once, never queued or weakened", async () => {
		const fixture = await prepare(undefined, 1);
		await fixture.seed("r1", true);
		const gate = barrier();
		const held = fixture.tenant(gate.hooks).tenant.listAccess({ type: "project", limit: 3 });
		await gate.reached.promise;
		const started = performance.now();
		const refused = await fixture
			.tenant()
			.tenant.listAccessible({ type: "project", action: "read", limit: 3 })
			.catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(AccessListingUnavailableError);
		expect(refused).toMatchObject({ reason: "snapshot_unavailable" });
		expect(performance.now() - started).toBeLessThan(1_000);
		gate.proceed.release();
		expect(accessPageIds(await held)).toEqual(["r1"]);
		expect(gate.ran.times).toBe(1);
		// The worker is free again: the next page is read.
		expect(
			accessiblePageIds(
				await fixture.tenant().tenant.listAccessible({ type: "project", action: "read", limit: 3 }),
			),
		).toEqual(["r1"]);
	}, 60_000);
});

describe("sensitivity controls: the same schedules without a snapshot (TEST-ONLY unfenced stub)", () => {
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
		}, 60_000);
});
