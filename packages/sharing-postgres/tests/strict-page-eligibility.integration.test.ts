import { afterAll, describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import { Pool } from "pg";
import { createGate } from "../../sharing-testkit/prototypes/access-page-consistency/contract.js";
import { observePages } from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import {
	type CreatePostgresSharingAdapterOptions,
	createPostgresMembershipEligibilityFence,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import { createPostgresLocalIdentityProjection } from "../src/local-identity-projection.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";

/*
 * ROLEBOOK-33 on a real PostgreSQL 18 server: a strict listing page proves the adapter's own tenant
 * eligibility authority (`lockEligibleSubjects`) in its snapshot, exactly as every ordinary read
 * does, whatever identity evidence it holds. A qualifying identity (a static bracket or a complete
 * local projection) is not proof of that separate authority: when the authority refuses, both
 * listing APIs answer an empty page, as `authorize()` denies. The read-only equivalent runs in the
 * page's SERIALIZABLE READ ONLY transaction; a custom fence without one cannot prove a page.
 */

const TENANT = "tenant_a";
const ACTOR = Object.freeze({ type: "user", id: "alice" });
const KEY = generateListingCursorKey();
const pools: Pool[] = [];
const schemas: string[] = [];
afterAll(async () => {
	try {
		if (schemas.length > 0 && pools[0])
			await pools[0].query(`DROP SCHEMA IF EXISTS ${schemas.join(", ")} CASCADE`);
	} finally {
		await Promise.all(pools.splice(0).map((pool) => pool.end()));
	}
}, 120_000);

const policy = definePolicy({
	resources: { project: { actions: ["read"] } },
	roles: {
		owner: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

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

async function prepare() {
	const schema = `rb33e_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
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
			trustedResource({ type: "project", id: String(row.id) }),
	};
	await executor.query(
		`CREATE TABLE "${schema}".project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`,
	);
	await executor.query(
		`CREATE TABLE "${schema}".member (workspace_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (workspace_id, user_id))`,
	);
	await executor.query(
		`CREATE TABLE "${schema}".identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`,
	);
	await executor.query(
		`INSERT INTO "${schema}".identity_projection VALUES ($1, 'user', 'alice', true, 1, '[]', '[]', '{}', NULL)`,
		[TENANT],
	);
	for (const migration of createResourceSharingMigrations(resource))
		await pool.query(migration.sql);
	await executor.query(`INSERT INTO "${schema}".member VALUES ($1, 'alice')`, [TENANT]);
	const membership = createPostgresMembershipEligibilityFence({
		table: [schema, "member"],
		tenantColumn: "workspace_id",
		subjectIdColumn: "user_id",
	});
	const projection = createPostgresLocalIdentityProjection({
		table: [schema, "identity_projection"],
	});
	const projectedIdentity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return (await projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
				.principal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	function tenant(
		options: Partial<CreatePostgresSharingAdapterOptions> & {
			readonly identity?: TenantIdentityAdapter;
			readonly onCandidates?: () => Promise<void>;
		} = {},
	) {
		const { identity = staticIdentity, onCandidates, ...rest } = options;
		const adapter = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: membership,
			...rest,
		});
		const observed = observePages(
			adapter,
			onCandidates ? { afterCandidateBatch: onCandidates } : {},
		);
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						adapter: observed,
						ownershipRole: "owner",
						memberRoles: { viewer: "viewer" },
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
		};
	}
	// Owned by the actor; initialized while the actor's member row exists.
	await executor.query(`INSERT INTO "${schema}".project VALUES ($1, 'p1', '1')`, [TENANT]);
	const initialized = await tenant().adapter.initializeResource({
		tenantId: TENANT,
		resourceId: "p1",
		owner: ACTOR,
		actor: ACTOR,
		occurredAt: new Date(),
	});
	if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
	return {
		schema,
		pool,
		executor,
		projection,
		projectedIdentity,
		tenant,
		revoke: () =>
			pool.query(`DELETE FROM member WHERE workspace_id = $1 AND user_id = 'alice'`, [TENANT]),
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

const server = postgresTestUrl ? describe : describe.skip;

server("PostgreSQL strict pages prove the adapter's eligibility authority", () => {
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

	test("a custom fence without a read-only equivalent cannot prove a page: identity_evidence_missing", async () => {
		const fixture = await prepare();
		const membership = createPostgresMembershipEligibilityFence({
			table: [fixture.schema, "member"],
			tenantColumn: "workspace_id",
			subjectIdColumn: "user_id",
		});
		const custom: CreatePostgresSharingAdapterOptions["lockEligibleSubjects"] = (input) =>
			membership(input);
		const { tenant } = fixture.tenant({ lockEligibleSubjects: custom });
		expect(await outcomes(tenant)).toEqual({
			authorize: true,
			listAccess: { reason: "identity_evidence_missing" },
			listAccessible: { reason: "identity_evidence_missing" },
		});
	}, 60_000);

	test("an explicit read-only equivalent is used; only a literal true is eligible", async () => {
		const fixture = await prepare();
		let answer: unknown = true;
		let reads = 0;
		const { tenant } = fixture.tenant({
			lockEligibleSubjects: async () => answer === true,
			readEligibleSubjects: async ({ subjects, evaluatedAt }) => {
				reads += 1;
				expect(subjects).toEqual([ACTOR]);
				expect(Date.parse(evaluatedAt)).toBeGreaterThan(0);
				// The read-only equivalent states the fence's fail-closed answer as a boolean.
				return { eligible: answer === true, expiryDependencies: [] };
			},
		});
		expect(await outcomes(tenant)).toMatchObject({ listAccess: ["p1"], listAccessible: ["p1"] });
		expect(reads).toBe(2);
		for (const nonBoolean of ["true", 1, undefined, false]) {
			answer = nonBoolean;
			expect(await outcomes(tenant)).toEqual({
				authorize: false,
				listAccess: [],
				listAccessible: [],
			});
		}
	}, 60_000);

	test("the read-only equivalent cannot lock or write: the page stays READ ONLY and refuses", async () => {
		const fixture = await prepare();
		const { tenant } = fixture.tenant({
			readEligibleSubjects: async ({ executor }) => {
				await executor.query(`SELECT 1 FROM member FOR SHARE`);
				return { eligible: true, expiryDependencies: [] };
			},
		});
		expect(await outcomes(tenant)).toMatchObject({
			listAccess: { reason: "snapshot_unavailable" },
			listAccessible: { reason: "snapshot_unavailable" },
		});
	}, 60_000);

	test("static external identity + the projection as the separate storage authority: its expiry is sealed", async () => {
		const fixture = await prepare();
		// The projection is used ONLY as the eligibility fence; the page's identity is the static
		// bracket, which has no expiry. The storage authority's own expiry must reach the seal.
		await fixture.pool.query(
			`UPDATE identity_projection SET expires_at = clock_timestamp() + interval '700 milliseconds', revision = 2 WHERE id = 'alice'`,
		);
		let held = 0;
		const { tenant, pages } = fixture.tenant({
			lockEligibleSubjects: fixture.projection.lockEligibleSubjects,
			onCandidates: async () => {
				if (held++ === 0) await new Promise((resolve) => setTimeout(resolve, 1_100));
			},
		});
		const page = await tenant.listAccess({ type: "project", limit: 10 });
		// Attempt 1 listed p1 under eligibility that expired before the seal: refused. Attempt 2
		// reads the expired row at its evaluatedAt: ineligible, an empty page.
		expect(held).toBeGreaterThanOrEqual(1);
		expect(pages()).toBe(2);
		expect(page.resources).toEqual([]);
		expect(await outcomes(tenant)).toEqual({
			authorize: false,
			listAccess: [],
			listAccessible: [],
		});
	}, 60_000);

	test("a custom reader's time dependency is sealed too, deny-like conditions included", async () => {
		const fixture = await prepare();
		let held = 0;
		let reads = 0;
		const { tenant, pages } = fixture.tenant({
			lockEligibleSubjects: async () => true,
			// Eligible now, but a refusing condition (say a scheduled suspension) starts in 300 ms.
			readEligibleSubjects: async ({ evaluatedAt }) => {
				reads += 1;
				return {
					eligible: true,
					expiryDependencies: [
						reads === 1
							? new Date(Date.parse(evaluatedAt) + 300).toISOString()
							: "9999-01-01T00:00:00.000Z",
					],
				};
			},
			onCandidates: async () => {
				if (held++ === 0) await new Promise((resolve) => setTimeout(resolve, 600));
			},
		});
		expect(
			(await tenant.listAccessible({ type: "project", action: "read", limit: 10 })).resources,
		).toHaveLength(1);
		expect(pages()).toBe(2);
		expect(reads).toBe(2);
	}, 60_000);

	test("malformed or boolean-only evidence is identity_evidence_missing, never a page", async () => {
		const fixture = await prepare();
		for (const evidence of [
			true,
			false,
			null,
			{ eligible: true },
			{ expiryDependencies: [] },
			{ eligible: "false", expiryDependencies: [] },
			{ eligible: 1, expiryDependencies: [] },
			{ eligible: true, expiryDependencies: null },
			{ eligible: true, expiryDependencies: [null] },
			{ eligible: true, expiryDependencies: ["infinity"] },
			{ eligible: true, expiryDependencies: ["2026-02-30T00:00:00.000Z"] },
			{ eligible: true, expiryDependencies: [1_900_000_000_000] },
			new Proxy({ eligible: true, expiryDependencies: [] }, {}),
		]) {
			const { tenant } = fixture.tenant({
				lockEligibleSubjects: async () => true,
				readEligibleSubjects: async () => evidence as never,
			});
			expect(await outcomes(tenant)).toEqual({
				authorize: true,
				listAccess: { reason: "identity_evidence_missing" },
				listAccessible: { reason: "identity_evidence_missing" },
			});
		}
	}, 60_000);

	test("a microsecond eligibility expiry is compared in SQL at full precision", async () => {
		const fixture = await prepare();
		const { tenant } = fixture.tenant({
			lockEligibleSubjects: async () => true,
			readEligibleSubjects: async () => ({
				eligible: true,
				expiryDependencies: ["2999-01-01T00:00:00.000001Z"],
			}),
		});
		expect(await outcomes(tenant)).toMatchObject({ listAccess: ["p1"], listAccessible: ["p1"] });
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
		await fixture.executor.query(
			`INSERT INTO "${fixture.schema}".project VALUES ($1, 'p_uninit', '1')`,
			[TENANT],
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
		await fixture.executor.query(
			`INSERT INTO "${fixture.schema}".project VALUES ($1, 'p_orphan', '1')`,
			[TENANT],
		);
		await fixture.executor.query(
			`INSERT INTO "${fixture.schema}".project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'p_orphan', 'user', 'alice', 'viewer', now(), 'user', 'alice')`,
			[TENANT],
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
});
