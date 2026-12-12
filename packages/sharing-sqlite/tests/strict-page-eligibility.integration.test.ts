import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	type ConsistentPage,
	type ConsistentPageInput,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type SharingAdapter,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { createGate } from "../../sharing-testkit/prototypes/access-page-consistency/contract.js";
import { observePages } from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import { SQLITE_CLOCK_MS } from "../src/authorization-clock.js";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import {
	applyResourceSharingMigrations,
	type CreateSqliteSharingAdapterOptions,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	type SqliteResourceDescriptor,
	withImmediateTransaction,
} from "../src/index.js";
import { createSqliteLocalIdentityProjection } from "../src/local-identity-projection.js";
import { walFile } from "./bun-query-support.js";
import { bunExecutor } from "./support.js";

/*
 * ROLEBOOK-33 on a file-backed WAL database through the worker executor: a strict listing page
 * proves the adapter's own tenant eligibility authority (`lockEligibleSubjects`) inside its
 * read-only data lease, exactly as every ordinary read does, whatever identity evidence it holds.
 * A qualifying identity (a static bracket or a complete local projection) is not proof of that
 * separate authority: when the authority refuses, both listing APIs answer an empty page, as
 * `authorize()` denies. Writers commit on a second connection.
 */

const TENANT = "tenant_a";
const ACTOR = Object.freeze({ type: "user", id: "alice" });
const KEY = generateListingCursorKey();
const disposers: Array<() => Promise<void> | void> = [];
afterAll(async () => {
	for (const dispose of disposers.splice(0).reverse()) await dispose();
});

const policy = definePolicy({
	resources: { project: { actions: ["read"] } },
	roles: {
		owner: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:read" }] },
	},
});

const resource = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }),
} as const satisfies SqliteResourceDescriptor;

const staticPrincipal = (input: {
	readonly tenantId: string;
	readonly subject: ResourceRef;
}): TenantPrincipal => ({
	eligible: true,
	subject: input.subject,
	tenantScope: { type: "workspace", id: input.tenantId },
	assignments: [],
});

/** An immutable external identity: one epoch and revision honestly cover every answer it gives. */
const staticIdentity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return staticPrincipal(input);
	},
	async resolvePagePrincipal(input) {
		return {
			principal: staticPrincipal(input),
			expiryDependencies: [],
			epoch: "static-external-identity",
			revision: "1",
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

async function prepare(maxConnections = 2) {
	const file = walFile([
		"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
		"CREATE TABLE member (workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (workspace_id, user_id))",
		`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`,
		`INSERT INTO identity_projection VALUES ('${TENANT}', 'user', 'alice', 1, 1, '[]', '[]', '{}', NULL)`,
		`INSERT INTO member VALUES ('${TENANT}', 'alice')`,
	]);
	const executor = createBunSqliteQueryExecutor({ filename: file.filename, maxConnections });
	const writerDatabase = new Database(file.filename);
	const writer = bunExecutor(writerDatabase);
	// Idempotent: a manual dispose removes its own afterAll entry, so nothing is closed twice.
	let disposal: Promise<void> | undefined;
	const dispose = (): Promise<void> => {
		disposal ??= (async () => {
			const index = disposers.indexOf(dispose);
			if (index >= 0) disposers.splice(index, 1);
			await executor.close();
			writerDatabase.close();
			file.dispose();
		})();
		return disposal;
	};
	disposers.push(dispose);
	await applyResourceSharingMigrations(executor, resource);
	const membership = createSqliteMembershipEligibilityFence({
		table: "member",
		tenantColumn: "workspace_id",
		subjectIdColumn: "user_id",
	});
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const projectedIdentity: TenantIdentityAdapter = {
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
	function tenant(
		options: Partial<CreateSqliteSharingAdapterOptions> & {
			readonly identity?: TenantIdentityAdapter;
			readonly onCandidates?: () => Promise<void>;
		} = {},
	) {
		const { identity = staticIdentity, onCandidates, ...rest } = options;
		const adapter = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: membership,
			...rest,
		});
		const observed = observePages(
			adapter,
			onCandidates ? { afterCandidateBatch: onCandidates } : {},
		);
		// Every runConsistentPage invocation and how it settled, including attempts that refuse
		// before their session opens (which `observed.pages` never sees).
		const invocations: Array<{ settled?: string }> = [];
		const run = observed.runConsistentPage;
		if (!run) throw new TypeError("the SQLite adapter offers strict pages");
		const counted: SharingAdapter = {
			...observed,
			runConsistentPage<T>(
				input: ConsistentPageInput,
				operation: (page: ConsistentPage) => Promise<T>,
			) {
				const entry: { settled?: string } = {};
				invocations.push(entry);
				return run
					.call<SharingAdapter, [ConsistentPageInput, typeof operation], Promise<T>>(
						observed,
						input,
						operation,
					)
					.then(
						(value) => {
							entry.settled = "ok";
							return value;
						},
						(error: unknown) => {
							entry.settled = String((error as { reason?: unknown }).reason ?? "error");
							throw error;
						},
					);
			},
		};
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						adapter: counted,
						ownershipRole: "owner",
						memberRoles: { viewer: "viewer", blocked: "blocked" },
						actions: { read: "project:read" },
						management: {
							members: "project:read",
							invitations: "project:read",
							ownership: "project:read",
						},
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			listingCursorKey: KEY,
		});
		return {
			tenant: sharing.forTenant({ tenantId: TENANT, actor: ACTOR }),
			adapter,
			pages: () => observed.observed.pages,
			invocations,
		};
	}
	const { adapter } = tenant();
	await withImmediateTransaction(executor, async (transaction) => {
		await transaction.query(
			"INSERT INTO project (workspace_id, id, version) VALUES (?, 'p1', 'v1')",
			[TENANT],
		);
		const initialized = await adapter.initializeResourceInTransaction(transaction, {
			tenantId: TENANT,
			resourceId: "p1",
			owner: ACTOR,
			actor: ACTOR,
			occurredAt: new Date(),
		});
		if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
	});
	return {
		projection,
		projectedIdentity,
		membership,
		tenant,
		revoke: () =>
			writer.query("DELETE FROM member WHERE workspace_id = ? AND user_id = 'alice'", [TENANT]),
		write: (sql: string) => writer.query(sql, []),
		dispose,
	};
}

type Tenant = ReturnType<Awaited<ReturnType<typeof prepare>>["tenant"]>["tenant"];

async function outcomes(tenant: Tenant) {
	const settle = (
		promise: Promise<{ readonly resources: readonly { resource: { id: string } }[] }>,
	) =>
		promise.then(
			(page) => page.resources.map((entry) => entry.resource.id),
			(error: unknown) => ({ reason: (error as { reason?: unknown }).reason }),
		);
	return {
		authorize: (await tenant.authorize({ resource: { type: "project", id: "p1" }, action: "read" }))
			.allowed,
		listAccess: await settle(tenant.listAccess({ type: "project", limit: 10 })),
		listAccessible: await settle(
			tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		),
	};
}

describe("SQLite strict pages prove the adapter's eligibility authority", () => {
	test("a directory team deny also binds an owner with bracketed identity", async () => {
		const fixture = await prepare();
		const { tenant } = fixture.tenant({
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation",
				directory: {
					async readDirectTeams() {
						return [{ type: "team", id: "crew" }];
					},
					async readEndpoint() {
						return { present: true as const, incarnation: "1" };
					},
				},
			},
		});
		expect((await outcomes(tenant)).listAccessible).toEqual(["p1"]);
		await fixture.write(
			`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ('${TENANT}', 'p1', 'team', 'crew', 'blocked', 0, 'user', 'alice')`,
		);
		expect(await outcomes(tenant)).toEqual({
			authorize: false,
			listAccessible: [],
			listAccess: [],
		});
	});

	test("static bracketed identity: revoking the member row empties both listings, as authorize() denies", async () => {
		const fixture = await prepare();
		const { tenant } = fixture.tenant();
		expect(await outcomes(tenant)).toEqual({
			authorize: true,
			listAccess: ["p1"],
			listAccessible: ["p1"],
		});
		await fixture.revoke();
		expect(await outcomes(tenant)).toEqual({
			authorize: false,
			listAccess: [],
			listAccessible: [],
		});
	}, 60_000);

	test("a complete local projection that is eligible does not override the refusing fence", async () => {
		const fixture = await prepare();
		await fixture.revoke();
		const { tenant } = fixture.tenant({
			identity: fixture.projectedIdentity,
			pageIdentity: { source: fixture.projectedIdentity, resolver: fixture.projection.identity },
		});
		expect(await outcomes(tenant)).toEqual({
			authorize: false,
			listAccess: [],
			listAccessible: [],
		});
	}, 60_000);

	test("a revocation committed mid-page stays out of the open page; the next page is empty", async () => {
		const fixture = await prepare();
		const reached = createGate();
		const proceed = createGate();
		let held = 0;
		const { tenant } = fixture.tenant({
			onCandidates: async () => {
				if (held > 0) return;
				held += 1;
				reached.release();
				await proceed.promise;
			},
		});
		const run = tenant.listAccess({ type: "project", limit: 10 });
		await reached.promise;
		try {
			await fixture.revoke();
		} finally {
			proceed.release();
		}
		expect((await run).resources.map((entry) => entry.resource.id)).toEqual(["p1"]);
		expect(held).toBe(1);
		expect(await outcomes(tenant)).toEqual({
			authorize: false,
			listAccess: [],
			listAccessible: [],
		});
	}, 60_000);

	test("only a literal true from the fence is eligible on every path", async () => {
		const fixture = await prepare();
		let answer: unknown = true;
		const { tenant } = fixture.tenant({
			lockEligibleSubjects: async (input) =>
				answer === true ? fixture.membership(input) : (answer as boolean),
			// The read-only equivalent states the fence's fail-closed answer as a boolean.
			readEligibleSubjects: async (input) => ({
				eligible: answer === true ? (await fixture.membership(input)) === true : false,
				expiryDependencies: [],
			}),
		});
		expect(await outcomes(tenant)).toMatchObject({ listAccess: ["p1"], listAccessible: ["p1"] });
		for (const nonBoolean of ["true", 1, undefined, false]) {
			answer = nonBoolean;
			expect(await outcomes(tenant)).toEqual({
				authorize: false,
				listAccess: [],
				listAccessible: [],
			});
		}
	}, 60_000);

	test("a custom fence without strict-page evidence cannot prove a page: identity_evidence_missing", async () => {
		const fixture = await prepare();
		const { tenant } = fixture.tenant({
			lockEligibleSubjects: (input) => fixture.membership(input),
		});
		expect(await outcomes(tenant)).toEqual({
			authorize: true,
			listAccess: { reason: "identity_evidence_missing" },
			listAccessible: { reason: "identity_evidence_missing" },
		});
	}, 60_000);

	test("the evidence reader runs in the read-only lease: one that writes refuses the page", async () => {
		const fixture = await prepare();
		const { tenant } = fixture.tenant({
			readEligibleSubjects: async ({ executor }) => {
				await executor.query("INSERT INTO member VALUES ('tenant_z', 'mallory')");
				return { eligible: true, expiryDependencies: [] };
			},
		});
		const page = await tenant
			.listAccess({ type: "project", limit: 10 })
			.catch((error: unknown) => error);
		expect(page).toMatchObject({ code: "ACCESS_LISTING_UNAVAILABLE" });
	}, 60_000);

	test("static external identity + the projection as the separate storage authority: its expiry is sealed", async () => {
		const fixture = await prepare();
		await fixture.write(
			`UPDATE identity_projection SET expires_at = (${SQLITE_CLOCK_MS}) + 700, revision = 2 WHERE id = 'alice'`,
		);
		let held = 0;
		const { tenant, pages } = fixture.tenant({
			lockEligibleSubjects: fixture.projection.lockEligibleSubjects,
			onCandidates: async () => {
				if (held++ === 0) await Bun.sleep(1_100);
			},
		});
		const page = await tenant.listAccess({ type: "project", limit: 10 });
		expect(held).toBeGreaterThanOrEqual(1);
		expect(pages()).toBe(2);
		expect(page.resources).toEqual([]);
		expect(await outcomes(tenant)).toEqual({
			authorize: false,
			listAccess: [],
			listAccessible: [],
		});
	}, 60_000);

	test("the projection's evidence is judged at evaluatedAt and is malformed-safe", async () => {
		const fixture = await prepare();
		const { tenant } = fixture.tenant({
			lockEligibleSubjects: fixture.projection.lockEligibleSubjects,
		});
		expect(await outcomes(tenant)).toMatchObject({ listAccess: ["p1"], listAccessible: ["p1"] });
		// A stored REAL expiry is corrupt evidence, not an ineligible actor.
		await fixture.write(
			"UPDATE identity_projection SET expires_at = 4102444800000.5 WHERE id = 'alice'",
		);
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({ reason: "identity_evidence_missing" });
	}, 60_000);

	test("malformed or boolean-only evidence is identity_evidence_missing, never a page", async () => {
		// Each evidence variant and each listing API gets its own executor with a single slot,
		// disposed before the next case. A refused page aborts its session without waiting for the
		// backend's rollback, and the lease never queues: sharing one executor across back-to-back
		// refusals could find the slot still held (snapshot_unavailable). Isolated, one bounded slot
		// suffices for authorize() and then the listing.
		const refusal = async (evidence: unknown, api: "listAccess" | "listAccessible") => {
			const fixture = await prepare(1);
			try {
				const { tenant } = fixture.tenant({
					lockEligibleSubjects: async () => true,
					readEligibleSubjects: async () => evidence as never,
				});
				const authorize = (
					await tenant.authorize({ resource: { type: "project", id: "p1" }, action: "read" })
				).allowed;
				const listing =
					api === "listAccess"
						? tenant.listAccess({ type: "project", limit: 10 })
						: tenant.listAccessible({ type: "project", action: "read", limit: 10 });
				return {
					authorize,
					[api]: await listing.then(
						(page) => page.resources.map((entry) => entry.resource.id),
						(error: unknown) => ({ reason: (error as { reason?: unknown }).reason }),
					),
				};
			} finally {
				await fixture.dispose();
			}
		};
		for (const evidence of [
			true,
			null,
			{ eligible: true },
			{ expiryDependencies: [] },
			{ eligible: "false", expiryDependencies: [] },
			{ eligible: 1, expiryDependencies: [] },
			{ eligible: true, expiryDependencies: [null] },
			{ eligible: true, expiryDependencies: ["2026-02-30T00:00:00.000Z"] },
			// Microsecond instants are PostgreSQL-only.
			{ eligible: true, expiryDependencies: ["2999-01-01T00:00:00.000001Z"] },
			new Proxy({ eligible: true, expiryDependencies: [] }, {}),
		]) {
			expect(await refusal(evidence, "listAccess")).toEqual({
				authorize: true,
				listAccess: { reason: "identity_evidence_missing" },
			});
			expect(await refusal(evidence, "listAccessible")).toEqual({
				authorize: true,
				listAccessible: { reason: "identity_evidence_missing" },
			});
		}
	}, 60_000);

	test("the public page session refuses a required subject it cannot prove; a revoked actor reads nothing", async () => {
		const fixture = await prepare();
		const { adapter } = fixture.tenant();
		const run = adapter.runConsistentPage as NonNullable<typeof adapter.runConsistentPage>;
		const read = (requiredEligibleSubjects: readonly { type: string; id: string }[]) =>
			run({ tenantId: TENANT, subject: ACTOR, identity: staticIdentity }, (page) =>
				page.readAccessBatch({
					tenantId: TENANT,
					resourceIds: ["p1"],
					requiredEligibleSubjects,
					requestingPrincipals: [ACTOR],
				}),
			).then(
				(states) => states.map((state) => state.resourceId),
				(error: unknown) => ({ reason: (error as { reason?: unknown }).reason }),
			);
		expect(await read([{ type: "user", id: "bob" }])).toEqual({
			reason: "identity_evidence_missing",
		});
		expect(await read([ACTOR])).toEqual(["p1"]);
		await fixture.revoke();
		expect(await read([ACTOR])).toEqual([]);
	}, 60_000);

	test("a hinted application row Sharing never initialized is no candidate: both listings omit it", async () => {
		const fixture = await prepare();
		// A valid partial-adoption state: the row exists, no Sharing owner row was ever written.
		await fixture.write(
			"INSERT INTO project (workspace_id, id, version) VALUES ('tenant_a', 'p_uninit', 'v1')",
		);
		const hinted = (input: { readonly tenantId: string; readonly subject: ResourceRef }) => ({
			...staticPrincipal(input),
			assignments: [
				{
					subject: input.subject,
					role: "viewer",
					scope: { resource: { type: "project", id: "p_uninit" }, appliesTo: "self" as const },
				},
			],
		});
		const identity: TenantIdentityAdapter = {
			...staticIdentity,
			async resolvePrincipal(input) {
				return hinted(input);
			},
			async resolvePagePrincipal(input) {
				return {
					principal: hinted(input),
					expiryDependencies: [],
					epoch: "static-hinted-identity",
					revision: "1",
				};
			},
		};
		const { tenant } = fixture.tenant({ identity });
		expect(await outcomes(tenant)).toEqual({
			authorize: true,
			listAccess: ["p1"],
			listAccessible: ["p1"],
		});
		expect(
			(await tenant.authorize({ resource: { type: "project", id: "p_uninit" }, action: "read" }))
				.allowed,
		).toBe(false);
	}, 60_000);

	test("a member row on an application row with no owner is corrupt: both listings refuse", async () => {
		// The negative control for the hinted-row fix: only the hinted branch drops never-initialized
		// rows. A membership for the actor on an ownerless row reaches the actor's own member branch
		// and is corrupt examined data, never an omitted candidate.
		const fixture = await prepare();
		const { tenant } = fixture.tenant();
		// The initialized control resource lists before the orphan exists.
		expect(await outcomes(tenant)).toEqual({
			authorize: true,
			listAccess: ["p1"],
			listAccessible: ["p1"],
		});
		await fixture.write(
			`INSERT INTO project (workspace_id, id, version) VALUES ('${TENANT}', 'p_orphan', 'v1')`,
		);
		await fixture.write(
			`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ('${TENANT}', 'p_orphan', 'user', 'alice', 'viewer', 0, 'user', 'alice', NULL)`,
		);
		expect(await outcomes(tenant)).toEqual({
			authorize: true,
			listAccess: { reason: "snapshot_unavailable" },
			listAccessible: { reason: "snapshot_unavailable" },
		});
		expect(
			(await tenant.authorize({ resource: { type: "project", id: "p_orphan" }, action: "read" }))
				.allowed,
		).toBe(false);
	}, 60_000);

	test("a bracketed identity's expiry dependencies are sealed by the database clock", async () => {
		const fixture = await prepare();
		let expiry = "2999-01-01T00:00:00.000Z";
		const bracketed: TenantIdentityAdapter = {
			...staticIdentity,
			async resolvePagePrincipal(input) {
				return {
					principal: staticPrincipal(input),
					expiryDependencies: [expiry],
					epoch: "static-external-identity",
					revision: "1",
				};
			},
		};
		const { tenant, invocations } = fixture.tenant({ identity: bracketed });
		expect(await outcomes(tenant)).toMatchObject({ listAccess: ["p1"], listAccessible: ["p1"] });
		// A bracketed fact that has already ended by the seal can never seal: every attempt refuses.
		expiry = "2000-01-01T00:00:00.000Z";
		const before = invocations.length;
		// Awaited directly, not through `expect(promise).rejects`: with that matcher on Bun 1.4.2 the
		// first attempt was observed to stall before its session opened until the 2 s deadline
		// (session_expired); awaited directly, every attempt settled within milliseconds. The cause
		// was not established.
		expect(
			await tenant.listAccess({ type: "project", limit: 10 }).catch((error: unknown) => error),
		).toMatchObject({ reason: "expiry_crossed" });
		expect(
			await tenant
				.listAccessible({ type: "project", action: "read", limit: 10 })
				.catch((error: unknown) => error),
		).toMatchObject({ reason: "expiry_crossed" });
		// Each call made its three bounded attempts; every one settled, none succeeded.
		expect(invocations.slice(before).map((entry) => entry.settled)).toEqual(
			Array(6).fill("expiry_crossed"),
		);
		// Live again: the next page seals and lists.
		expiry = "2999-01-01T00:00:00.000Z";
		expect(await outcomes(tenant)).toMatchObject({ listAccess: ["p1"], listAccessible: ["p1"] });
	}, 60_000);
});
