/**
 * End-to-end inherited reads through the OWNING public Sharing APIs on real PostgreSQL: a versioned
 * Sharing instance over a qualified policy store, first-party adapters behind the internal
 * readiness gate, a real catalog-registered, enrolled and IN-7-activated tenant with a stored chain.
 * `authorize` and `listAccessible` decide inherited access at one read point; the compiled runtime's
 * issuer/pointer/roles, the admission receipt, epoch and configuration are fenced; ancestor denies
 * and expiry apply; the raw cap and quarantine are unavailable; v2 metadata carries per-link
 * revisions and validUntil and the closed v1 contract rejects it.
 *
 * TEST SETUP NOTE: membership rows on enrolled scopes are inserted by direct SQL as fixture setup.
 * These suites own the READ side; the enrolled membership writers are built and owned by the
 * hierarchy-commands suites. Here the W3 mutation-sentinel cases assert only that an enrolled tenant
 * with no configured enrolled writer raises the typed `enrolled` refusal before any generic gate.
 */
import { expect, test } from "bun:test";
import { canonicalPolicyJson, definePolicy } from "@rolebook/core";
import {
	captureAuthorizationDecisionMetadata,
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type PolicyStore,
	policyDigest,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	evaluateLoadedAccess,
	getVersionedTransactionRuntime,
	HierarchyUnavailableError,
	hierarchyReadRuntime,
	hierarchyTypeGraph,
	inheritedEvidence,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getPostgresAdapterAuthority } from "../src/adapter.js";
import { configurePostgresAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import {
	createPostgresHierarchyStore,
	hierarchyControlTables,
	postgresInheritedReadSession,
} from "../src/hierarchy-store.js";
import {
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	type ParameterizedSqlExecutor,
	type SqlRow,
	withSerializableRetry,
} from "../src/index.js";
import { createPostgresLocalIdentityProjection } from "../src/local-identity-projection.js";
import { getPostgresPolicyAuthority } from "../src/policy-store.js";
import { readAccessInTransaction, readQueryAccessBatchInTransaction } from "../src/reads.js";
import { type BunSql, createHierarchyFixture, executorFor } from "./hierarchy-pg-harness.js";
import { postgresTestUrl } from "./postgres-gate.js";

const postgresTest = postgresTestUrl ? test : test.skip;
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const TENANT = "t1";
const user = (id: string) => ({ type: "user", id });

const policy = definePolicy({
	version: "1",
	resources: {
		tenant_admin: { actions: ["enroll"] },
		folder: { actions: ["read", "manage"] },
		document: { parent: "folder", actions: ["read", "manage"] },
	},
	roles: {
		folder_viewer: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		folder_blocked: { scope: "folder", rules: [{ effect: "deny", permission: "document:read" }] },
		folder_owner: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "folder:manage" },
			],
		},
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		document_owner: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:manage" },
			],
		},
	},
});
const graph = hierarchyTypeGraph(policy.resources);

async function publish(store: PolicyStore, version: ReturnType<typeof definePolicy>) {
	const digest = policyDigest(version);
	const at = new Date();
	await store.saveVersion({
		version: {
			digest,
			document: canonicalPolicyJson(version),
			createdAt: at,
			createdBy: user("op"),
		},
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor: user("op"),
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	return store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: user("op"),
		audit: {
			id: crypto.randomUUID(),
			action: "policy.activated",
			digest,
			actor: user("op"),
			occurredAt: at,
		},
	});
}

async function member(
	sql: BunSql,
	table: string,
	resource: string,
	subject: string,
	role: string,
	expiresAt: string | null = null,
) {
	await sql.unsafe(
		`INSERT INTO "${table}" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, $2, 'user', $3, $4, now(), 'user', 'owner', $5::timestamptz)`,
		[TENANT, resource, subject, role, expiresAt],
	);
}

async function setup() {
	const fixture = await createHierarchyFixture(1);
	const [sql] = fixture.connections;
	if (!sql) throw new Error("connection");
	const executor = executorFor(sql);
	for (const id of ["owner", "alice", "bob", "carol", "dave", "erin"])
		await sql.unsafe("INSERT INTO member (organization_id, user_id) VALUES ($1, $2)", [TENANT, id]);
	// The complete local identity projection (same database, read on the read transaction).
	await sql.unsafe(`CREATE TABLE identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL,
  assignments jsonb NOT NULL, groups jsonb NOT NULL, attributes jsonb NOT NULL,
  expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id))`);
	const folderViewerAtF0 = [
		{
			subject: user("frank"),
			role: "folder_viewer",
			scope: { resource: { type: "folder", id: "f0" }, appliesTo: "descendants" },
		},
	];
	for (const id of ["owner", "alice", "bob", "carol", "dave", "erin", "frank"])
		await sql.unsafe(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', $2, true, 1, $3::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
			[TENANT, id, JSON.stringify(id === "frank" ? folderViewerAtF0 : [])],
		);
	const projection = createPostgresLocalIdentityProjection({
		table: [fixture.schema, "identity_projection"],
	});
	// Every local resolution the configured adapters perform (actor id), for once-per-snapshot proofs.
	const localCalls: string[] = [];
	const countedIdentity = {
		resolveQueryPrincipalInTransaction(
			input: Parameters<typeof projection.identity.resolveQueryPrincipalInTransaction>[0],
		) {
			localCalls.push(input.subject.id);
			return projection.identity.resolveQueryPrincipalInTransaction(input);
		},
	};
	const store = createPostgresPolicyStore({ executor, schema: fixture.schema });
	expect(await publish(store, policy)).toMatchObject({ status: "activated", generation: "1" });
	// The GENERIC identity callback: a stale/remote directory. Dave holds a remote assignment the
	// local projection does not have; frank has none remotely (but one locally). For enrolled
	// inherited reads this callback never contributes to a decision.
	const remote = {
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: { readonly type: string; readonly id: string };
		}): Promise<TenantPrincipal> {
			return {
				eligible: true,
				subject: input.subject,
				tenantScope: { type: "tenant", id: input.tenantId },
				assignments:
					input.subject.id === "dave"
						? [{ ...folderViewerAtF0[0], subject: user("dave") } as never]
						: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const adapterFor = (resource: typeof fixture.resource, configure = true) => {
		const adapter = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			fencePolicy: createPostgresPolicyFence({ schema: fixture.schema }),
			// Strict pages prove the actor from the same local projection inside their snapshot.
			pageIdentity: { source: remote, resolver: projection.identity },
		});
		// The internal readiness gate, with the REQUIRED complete local projection resolver.
		if (configure)
			configurePostgresAdapterHierarchyReads(adapter, {
				bootstrap: fixture.bootstrap,
				authorityEpoch: "epoch-1",
				configurationGeneration: "config-1",
				identity: countedIdentity,
			});
		return adapter;
	};
	const adapters = {
		document: adapterFor(fixture.resource),
		folder: adapterFor(fixture.folderResource as typeof fixture.resource),
	};
	const resources = {
		folder: {
			adapter: adapters.folder,
			memberRoles: { viewer: "folder_viewer", blocked: "folder_blocked" },
			ownershipRole: "folder_owner",
			actions: { read: "folder:read" },
			management: {
				members: "folder:manage",
				invitations: "folder:manage",
				ownership: "folder:manage",
			},
		},
		document: {
			adapter: adapters.document,
			memberRoles: { viewer: "document_viewer" },
			ownershipRole: "document_owner",
			actions: { read: "document:read" },
			management: {
				members: "document:manage",
				invitations: "document:manage",
				ownership: "document:manage",
			},
		},
	} as const;
	const versioned = (policyStore: PolicyStore) =>
		createVersionedSharing({
			definition: defineSharing({ policy, resources }),
			identity: remote,
			invitationTokens: createHmacInvitationTokens(invitationKey),
			policyStore,
			refreshIntervalMs: 100,
			maxStalenessMs: 100,
		});
	const sharing = await versioned(store);
	// Owners and resources exist before enrollment (flat initialization), then the tenant enrolls.
	for (const [table, adapter, id] of [
		["folder", adapters.folder, "f0"],
		["folder", adapters.folder, "f9"],
		["project", adapters.document, "d1"],
		["project", adapters.document, "d2"],
		["project", adapters.document, "d9"],
	] as const) {
		await sql.unsafe(`INSERT INTO ${table} (workspace_id, id, version) VALUES ($1, $2, 'v1')`, [
			TENANT,
			id,
		]);
		expect(
			await adapter.initializeResource({
				tenantId: TENANT,
				resourceId: id,
				owner: user("owner"),
				actor: user("owner"),
				occurredAt: new Date(),
			}),
		).toBe("applied");
	}
	const hierarchy = createPostgresHierarchyStore({
		resources: [fixture.resource, fixture.folderResource],
		executor,
		profile: fixture.profile,
		policyStore: fixture.policyStore,
		bootstrap: fixture.bootstrap,
	});
	await fixture.seedBootstrap(TENANT, "1");
	await hierarchy.enroll(graph, {
		tenantId: TENANT,
		authorityEpoch: "epoch-1",
		configurationGeneration: "config-1",
		policyGeneration: "1",
		tenantRolesRevision: "0",
		enrolledTypes: ["document", "folder"],
		bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
	});
	const activation = {
		tenantId: TENANT,
		authorityEpoch: "epoch-1",
		policy,
		graph,
		inheritingTypes: ["document"],
		configurations: (type: string) =>
			type === "folder" || type === "document"
				? { memberRoles: resources[type].memberRoles, ownershipRole: resources[type].ownershipRole }
				: undefined,
		relations: [
			{ resourceType: "document", sharingTablePrefix: fixture.resource.sharingTablePrefix },
			{ resourceType: "folder", sharingTablePrefix: fixture.folderResource.sharingTablePrefix },
		],
		configurationGeneration: "config-1",
		expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
	};
	expect(await hierarchy.inventoryBatch(activation)).toMatchObject({ status: "complete" });
	const active = { authorityEpoch: "epoch-1", states: ["building"] as const };
	for (const [target, parent] of [
		[{ type: "folder", id: "f0" }, null],
		[{ type: "folder", id: "f9" }, null],
		[
			{ type: "document", id: "d1" },
			{ type: "folder", id: "f0" },
		],
		[
			{ type: "document", id: "d2" },
			{ type: "folder", id: "f0" },
		],
		[
			{ type: "document", id: "d9" },
			{ type: "folder", id: "f9" },
		],
	] as const)
		await hierarchy.structure(
			graph,
			TENANT,
			{ ...active, states: ["building"] },
			{ kind: "create", target, parent },
		);
	expect(await hierarchy.activate(activation)).toMatchObject({ status: "activated" });
	const folderMembers = `${fixture.folderResource.sharingTablePrefix}_rolebook_member`;
	await member(sql, folderMembers, "f0", "alice", "viewer");
	await member(sql, folderMembers, "f0", "bob", "viewer", "2000-01-01T00:00:00Z");
	// Carol: a direct allow on the document, and an ancestor deny at f0 that must win.
	await member(
		sql,
		`${fixture.resource.sharingTablePrefix}_rolebook_member`,
		"d1",
		"carol",
		"viewer",
	);
	await member(sql, folderMembers, "f0", "carol", "blocked");
	await member(sql, folderMembers, "f9", "dave", "viewer");
	await member(sql, folderMembers, "f0", "erin", "viewer", "2099-01-01T00:00:00Z");
	return {
		fixture,
		sql,
		executor,
		store,
		adapters,
		sharing,
		versioned,
		hierarchy,
		folderMembers,
		projection,
		remote,
		adapterFor,
		resources,
		localCalls,
	};
}

const read = (id: string) => ({
	resource: { type: "document" as const, id },
	action: "read" as const,
});

postgresTest(
	"public authorize and listAccessible decide inherited access at one read point",
	async () => {
		const { fixture, sharing } = await setup();
		try {
			const as = (id: string) => sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			// Ancestor membership at its stored scope reaches the document; ownership is self-only.
			expect(await as("alice").authorize(read("d1"))).toMatchObject({ allowed: true });
			expect(await as("owner").authorize(read("d1"))).toMatchObject({ allowed: true });
			// Expired ancestor row: no access. Ancestor deny wins. Unrelated subtree: no access.
			expect(await as("bob").authorize(read("d1"))).toMatchObject({ allowed: false });
			expect(await as("carol").authorize(read("d1"))).toMatchObject({ allowed: false });
			expect(await as("dave").authorize(read("d1"))).toMatchObject({ allowed: false });
			expect(await as("dave").authorize(read("d9"))).toMatchObject({ allowed: true });
			// The page is complete: both documents under f0, with no membership on either document.
			const page = await as("alice").listAccessible({
				type: "document",
				action: "read",
				limit: 10,
			});
			expect(page.resources.map((entry) => entry.resource.id).sort()).toEqual(["d1", "d2"]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"schemaVersion-2 metadata from the compiled runtime: per-link revisions, validUntil; v1 rejects it",
	async () => {
		const { fixture, sql, executor, store, adapters, sharing } = await setup();
		try {
			const bridge = getVersionedTransactionRuntime(sharing);
			const authority = getPostgresPolicyAuthority(store);
			const built = await withSerializableRetry(executor, async (tx) =>
				bridge.buildFromStoredState({
					...(await authority.readInTransaction(tx, TENANT)),
					tenantId: TENANT,
					evaluatedAt: new Date().toISOString(),
				}),
			);
			const runtime = hierarchyReadRuntime(built.runtime.access);
			expect(runtime?.runtime.policyIssuer).toBe(JSON.stringify([fixture.schema, "rolebook"]));
			const snapshot = await adapters.document.readAccess({
				tenantId: TENANT,
				resourceId: "d1",
				// Erin holds the live, expiring ancestor row: it bounds her decision's validUntil.
				requiredEligibleSubjects: [user("erin")],
				...(runtime === undefined ? {} : { hierarchy: runtime }),
			});
			const evidence = snapshot && inheritedEvidence(snapshot);
			expect(snapshot?.resource.ancestors).toEqual([{ type: "folder", id: "f0" }]);
			expect(evidence?.metadata.schemaVersion).toBe(2);
			expect(evidence?.metadata.hierarchy.links.map((link) => link.id)).toEqual(["d1", "f0"]);
			const revisions = [
				...(await sql.unsafe(
					`SELECT resource_id, link_revision::text AS r FROM ${fixture.tables.link} WHERE resource_id IN ('d1','f0') ORDER BY resource_id = 'f0'`,
				)),
			].map((row) => String(row.r));
			expect(evidence?.metadata.hierarchy.links.map((link) => link.linkRevision)).toEqual(
				revisions,
			);
			expect(evidence?.metadata.hierarchy.validUntil).toBe("2099-01-01T00:00:00.000Z");
			expect(() => captureAuthorizationDecisionMetadata(evidence?.metadata)).toThrow();
			// A flat (unconfigured) read of the same tenant without the runtime stays refused.
			await expect(
				adapters.document.readAccess({
					tenantId: TENANT,
					resourceId: "d1",
					requiredEligibleSubjects: [user("alice")],
				}),
			).rejects.toMatchObject({ reason: "enrolled" });
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"stale runtime / receipt, wrong issuer, raw cap and quarantine are unavailable (never flat)",
	async () => {
		const { fixture, sql, executor, store, sharing, versioned, folderMembers } = await setup();
		try {
			const as = (instance: typeof sharing, id: string) =>
				instance.forTenant({ tenantId: TENANT, actor: user(id) });
			// Wrong issuer: a legacy (unqualified) store has no qualified issuer.
			const legacy = await versioned(createPostgresPolicyStore({ executor }));
			await expect(as(legacy, "alice").authorize(read("d1"))).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "policy_profile_mismatch",
			});
			// 300 UNRELATED users on the chain of d9 are never selected: Dave's one grant still decides.
			// A team row whose id equals Dave's user id (blocked) must not match by cross product.
			await sql.unsafe(
				`INSERT INTO "${folderMembers}" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
SELECT $1, 'f9', 'user', 'bulk' || g, 'viewer', now(), 'user', 'owner' FROM generate_series(1, 300) AS g`,
				[TENANT],
			);
			await sql.unsafe(
				`INSERT INTO "${folderMembers}" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, 'f9', 'team', 'dave', 'blocked', now(), 'user', 'owner')`,
				[TENANT],
			);
			expect(await as(sharing, "dave").authorize(read("d9"))).toMatchObject({ allowed: true });
			// The real cap is on EMITTED assignments (identity + ownership + live rows): 256 local
			// identity assignments plus one live inherited row = 257 refuses.
			const many = Array.from({ length: 256 }, (_, index) => ({
				subject: user("gina"),
				role: "document_viewer",
				scope: { resource: { type: "document", id: `x${index}` }, appliesTo: "self" },
			}));
			await sql.unsafe(
				`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', 'gina', true, 1, $2::text::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
				[TENANT, JSON.stringify(many)],
			);
			await member(sql, folderMembers, "f0", "gina", "viewer");
			await expect(as(sharing, "gina").authorize(read("d1"))).rejects.toMatchObject({
				reason: "budget_exhausted",
			});
			// A newer published policy invalidates the admission receipt (and the cached runtime).
			const next = definePolicy({
				...policy,
				version: "2",
				roles: {
					...policy.roles,
					folder_auditor: {
						scope: "folder",
						rules: [{ effect: "allow", permission: "folder:read" }],
					},
				},
			} as never);
			expect(await publish(store, next)).toMatchObject({ status: "activated", generation: "2" });
			await expect(as(sharing, "alice").authorize(read("d1"))).rejects.toMatchObject({
				reason: "policy_incompatible",
			});
			// Quarantine committed between reads: unavailable at the next read point.
			await sql.unsafe(
				`UPDATE ${fixture.tables.admission} SET state = 'quarantined', resumes_state = 'active', quarantine_reason = 'missing_row' WHERE tenant_id = $1`,
				[TENANT],
			);
			await expect(as(sharing, "alice").authorize(read("d2"))).rejects.toMatchObject({
				reason: "quarantined",
			});
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"inherited authorize evaluates ONLY the complete local projection read in the same transaction",
	async () => {
		const { fixture, sql, executor, sharing, projection, remote, adapterFor, resources } =
			await setup();
		try {
			const as = (instance: typeof sharing, id: string) =>
				instance.forTenant({ tenantId: TENANT, actor: user(id) });
			// Remote/stale grant (dave) is ignored; a local-only grant (frank) is evaluated.
			expect(await as(sharing, "dave").authorize(read("d1"))).toMatchObject({ allowed: false });
			expect(await as(sharing, "frank").authorize(read("d1"))).toMatchObject({ allowed: true });
			// Local revocation at the read point wins over an eligible generic answer.
			await sql.unsafe(
				"UPDATE identity_projection SET eligible = false, revision = 2 WHERE tenant_id = $1 AND id = 'alice'",
				[TENANT],
			);
			expect(await as(sharing, "alice").authorize(read("d1"))).toMatchObject({ allowed: false });
			// Local assignment removed: frank loses the inherited grant at the next read point.
			await sql.unsafe(
				"UPDATE identity_projection SET assignments = '[]'::jsonb, revision = 2 WHERE tenant_id = $1 AND id = 'frank'",
				[TENANT],
			);
			expect(await as(sharing, "frank").authorize(read("d1"))).toMatchObject({ allowed: false });
			// A resolver claiming another authority, or a gate without a resolver, refuses.
			const sneaky = {
				async resolveQueryPrincipalInTransaction(
					input: Parameters<typeof projection.identity.resolveQueryPrincipalInTransaction>[0],
				) {
					return {
						...(await projection.identity.resolveQueryPrincipalInTransaction(input)),
						authority: "remote" as never,
					};
				},
			};
			const wrongAuthority = createPostgresSharingAdapter({
				executor,
				resource: fixture.resource,
				lockEligibleSubjects: projection.lockEligibleSubjects,
				fencePolicy: createPostgresPolicyFence({ schema: fixture.schema }),
			});
			configurePostgresAdapterHierarchyReads(wrongAuthority, {
				bootstrap: fixture.bootstrap,
				authorityEpoch: "epoch-1",
				configurationGeneration: "config-1",
				identity: sneaky,
			});
			expect(() =>
				configurePostgresAdapterHierarchyReads(adapterFor(fixture.resource, false), {
					authorityEpoch: "epoch-1",
					configurationGeneration: "config-1",
				} as never),
			).toThrow("Invalid hierarchy read configuration");
			const rewired = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: { ...resources, document: { ...resources.document, adapter: wrongAuthority } },
				}),
				identity: remote,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: createPostgresPolicyStore({ executor, schema: fixture.schema }),
			});
			await expect(as(rewired, "erin").authorize(read("d1"))).rejects.toMatchObject({
				reason: "identity_unavailable",
			});
			// Unconfigured adapters keep refusing the enrolled tenant (no generic fallback).
			const unconfigured = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: {
						...resources,
						document: { ...resources.document, adapter: adapterFor(fixture.resource, false) },
					},
				}),
				identity: remote,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: createPostgresPolicyStore({ executor, schema: fixture.schema }),
			});
			await expect(as(unconfigured, "erin").authorize(read("d1"))).rejects.toMatchObject({
				reason: "enrolled",
			});
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

/** A generic/remote identity that throws, answers ineligible or malformed, or disagrees. */
function hostileIdentity(onCall?: (tenantId: string, id: string) => Promise<void>) {
	const state = {
		mode: "throw" as "throw" | "ineligible" | "malformed" | "disagree" | "ok",
		calls: [] as string[],
	};
	const identity = {
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: { readonly type: string; readonly id: string };
		}): Promise<TenantPrincipal> {
			state.calls.push(`${input.tenantId}:${input.subject.id}`);
			await onCall?.(input.tenantId, input.subject.id);
			if (state.mode === "throw") throw new Error("remote directory unavailable");
			if (state.mode === "malformed") return { eligible: "yes", subject: 42 } as never;
			return {
				eligible: state.mode !== "ineligible",
				subject: input.subject,
				tenantScope: { type: "tenant", id: input.tenantId },
				// "disagree": a remote ancestor deny the local projection does not hold.
				assignments:
					state.mode === "disagree"
						? [
								{
									subject: input.subject,
									role: "folder_blocked",
									scope: { resource: { type: "folder", id: "f0" }, appliesTo: "descendants" },
								} as never,
							]
						: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
		// Bracketed strict-page identity: recorded like every generic call; never reached for an
		// enrolled tenant (routing refuses first).
		async resolvePagePrincipal(input: {
			readonly tenantId: string;
			readonly subject: { readonly type: string; readonly id: string };
		}) {
			state.calls.push(`page:${input.tenantId}:${input.subject.id}`);
			throw new Error("remote directory unavailable");
		},
	};
	return { state, identity };
}

/** Explicit settlement of an expected refusal (the assertion stays exact). */
const refusal = (promise: Promise<unknown>) =>
	promise.then(
		() => new Error("expected a refusal"),
		(reason: unknown) => reason,
	);

postgresTest(
	"orphan classification: a surviving link with its application row deleted is corrupt on authorize, permissions and pages",
	async () => {
		const { fixture, sql, sharing } = await setup();
		try {
			const as = (id: string) => sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			// C1 out-of-band delete of d2's application row; its hierarchy link survives (no FK to the
			// application table; production constraints untouched).
			await sql.unsafe("DELETE FROM project WHERE workspace_id = $1 AND id = 'd2'", [TENANT]);
			expect(
				await sql.unsafe(
					`SELECT 1 FROM ${fixture.tables.link} WHERE tenant_id = $1 AND resource_type = 'document' AND resource_id = 'd2'`,
					[TENANT],
				),
			).toHaveLength(1);
			for (const actor of ["alice", "erin"]) {
				for (const attempt of [
					() => as(actor).authorize(read("d2")),
					() => as(actor).permissions({ resource: { type: "document", id: "d2" } }),
				])
					expect(await refusal(attempt())).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "corrupt",
					});
			}
			// Page candidates come from the physical application rows: the orphan id is never a
			// candidate, so it is neither listed nor privacy-mapped; the healthy linked row still is.
			const orphanPage = await as("alice").listAccessible({
				type: "document",
				action: "read",
				limit: 10,
			});
			expect(orphanPage.resources.map((entry) => entry.resource.id)).toEqual(["d1"]);
			// A healthy linked target is unaffected; a both-absent id stays the ordinary answer.
			expect(await as("alice").authorize(read("d1"))).toMatchObject({ allowed: true });
			expect(await as("alice").authorize(read("never-existed"))).toMatchObject({
				allowed: false,
			});
			// Removing the surviving link too (both absent) restores the ordinary page.
			await sql.unsafe(
				`DELETE FROM ${fixture.tables.link} WHERE tenant_id = $1 AND resource_type = 'document' AND resource_id = 'd2'`,
				[TENANT],
			);
			expect(await as("alice").authorize(read("d2"))).toMatchObject({ allowed: false });
			const page = await as("alice").listAccessible({
				type: "document",
				action: "read",
				limit: 10,
			});
			expect(page.resources.map((entry) => entry.resource.id)).toEqual(["d1"]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"R1 pair on readAccessBatch and strict-page hydration: requested orphans fail closed; absent/absent ordinary; tenant fences first",
	async () => {
		const { fixture, sql, executor, store, adapters, sharing, remote } = await setup();
		try {
			const bridge = getVersionedTransactionRuntime(sharing);
			const authority = getPostgresPolicyAuthority(store);
			const runtimeNow = async () => {
				const built = await withSerializableRetry(executor, async (tx) =>
					bridge.buildFromStoredState({
						...(await authority.readInTransaction(tx, TENANT)),
						tenantId: TENANT,
						evaluatedAt: new Date().toISOString(),
					}),
				);
				const runtime = hierarchyReadRuntime(built.runtime.access);
				if (!runtime) throw new Error("expected a hierarchy runtime");
				return runtime;
			};
			const runtime = await runtimeNow();
			const batch = (ids: readonly string[], actor = "alice") =>
				adapters.document.readAccessBatch({
					tenantId: TENANT,
					resourceIds: ids,
					requiredEligibleSubjects: [user(actor)],
					hierarchy: runtime,
				});
			const run = adapters.document.runConsistentPage as NonNullable<
				typeof adapters.document.runConsistentPage
			>;
			const page = (ids: readonly string[]) =>
				run(
					{
						tenantId: TENANT,
						subject: user("alice"),
						identity: remote,
						policyStore: store,
					} as never,
					(session) =>
						session.readAccessBatch({
							tenantId: TENANT,
							resourceIds: ids,
							requiredEligibleSubjects: [],
							requestingPrincipals: [user("alice")],
							hierarchy: runtime,
						} as never),
				);
			const ids = async (promise: Promise<readonly { readonly resourceId: string }[]>) =>
				(await promise).map((state) => state.resourceId).sort();
			// Healthy baseline.
			expect(await ids(batch(["d1", "d2"]))).toEqual(["d1", "d2"]);
			// absent/absent: ordinary omission on the batch, never HIERARCHY_UNAVAILABLE.
			expect(await ids(batch(["d1", "never-existed"]))).toEqual(["d1"]);
			expect(await refusal(page(["never-existed"]))).not.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
			});
			// absent/present (orphan link: application row deleted out of band; link kept).
			await sql.unsafe("DELETE FROM project WHERE workspace_id = $1 AND id = 'd2'", [TENANT]);
			// present/absent (application row with no link).
			await sql.unsafe(
				"INSERT INTO project (workspace_id, id, version) VALUES ($1, 'd-unlinked', 'v1')",
				[TENANT],
			);
			for (const requested of [["d1", "d2"], ["d2"], ["d1", "d-unlinked"]]) {
				// An explicitly requested orphan is never downgraded to an omission.
				expect(await refusal(batch(requested))).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "corrupt",
				});
				// Strict-page hydration of an accepted candidate (public page session seam): the
				// page's own snapshot cannot interleave the delete, so the candidate is supplied.
				expect(await refusal(page(requested))).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "corrupt",
				});
			}
			expect(await ids(page(["d1"]))).toEqual(["d1"]);
			// Identity precedence on absent/absent: known-ineligible ⇒ ordinary empty; malformed ⇒ typed.
			await sql.unsafe(
				"UPDATE identity_projection SET eligible = false, revision = 2 WHERE tenant_id = $1 AND id = 'erin'",
				[TENANT],
			);
			expect(await ids(batch(["never-existed"], "erin"))).toEqual([]);
			await sql.unsafe(
				`UPDATE identity_projection SET groups = '{"x":1}'::jsonb, revision = 2 WHERE tenant_id = $1 AND id = 'frank'`,
				[TENANT],
			);
			expect(await refusal(batch(["never-existed"], "frank"))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "identity_unavailable",
			});
			// Tenant fences precede the absent/absent answer: protocol floor, replaced bootstrap,
			// bad H (TEST-ONLY: link→H FK dropped so the row can be removed), stale policy receipt.
			const admission = fixture.tables.admission;
			await sql.unsafe(`UPDATE ${admission} SET protocol_floor = 2`);
			for (const attempt of [() => batch(["never-existed"]), () => page(["never-existed"])])
				expect(await refusal(attempt())).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "protocol_floor",
				});
			await sql.unsafe(`UPDATE ${admission} SET protocol_floor = 1`);
			await sql.unsafe("UPDATE tenant_admin SET incarnation = '2'");
			for (const attempt of [() => batch(["never-existed"]), () => page(["never-existed"])])
				expect(await refusal(attempt())).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "corrupt",
				});
			await sql.unsafe("UPDATE tenant_admin SET incarnation = '1'");
			expect(await ids(batch(["d1", "never-existed"]))).toEqual(["d1"]);
			const hTable = fixture.tables.hierarchyTenant;
			for (const row of await sql.unsafe(
				"SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND confrelid = $2::regclass",
				[fixture.tables.link, hTable],
			))
				await sql.unsafe(
					`ALTER TABLE ${fixture.tables.link} DROP CONSTRAINT "${(row as { conname: string }).conname}"`,
				);
			const [savedH] = await sql.unsafe(
				`SELECT row_to_json(h)::text AS row FROM ${hTable} h WHERE tenant_id = $1`,
				[TENANT],
			);
			await sql.unsafe(`DELETE FROM ${hTable} WHERE tenant_id = $1`, [TENANT]);
			expect(await refusal(batch(["never-existed"]))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "corrupt",
			});
			await sql.unsafe(
				`INSERT INTO ${hTable} SELECT * FROM json_populate_record(NULL::${hTable}, $1::text::json)`,
				[(savedH as { row: string }).row],
			);
			expect(await ids(batch(["d1", "never-existed"]))).toEqual(["d1"]);
			// A newer activated policy: the admission receipt is stale for the next runtime.
			// (The digest ignores `version`: a real content change is published.)
			expect(
				await publish(
					store,
					definePolicy({
						...policy,
						version: "2",
						roles: {
							...policy.roles,
							folder_auditor: {
								scope: "folder",
								rules: [{ effect: "allow", permission: "folder:read" }],
							},
						},
					} as never),
				),
			).toMatchObject({ status: "activated", generation: "2" });
			const fresh = await runtimeNow();
			expect(
				await refusal(
					adapters.document.readAccessBatch({
						tenantId: TENANT,
						resourceIds: ["never-existed"],
						requiredEligibleSubjects: [user("alice")],
						hierarchy: fresh,
					}),
				),
			).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
		} finally {
			await fixture.close();
		}
	},
	90_000,
);

postgresTest(
	"inherited reads are entered with the raw actor: generic identity never gates, denies or falls back",
	async () => {
		const { fixture, sql, store, resources, localCalls } = await setup();
		try {
			const hostile = hostileIdentity();
			const sharing = await createVersionedSharing({
				definition: defineSharing({ policy, resources }),
				identity: hostile.identity,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: store,
			});
			const as = (id: string) => sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			for (const mode of ["throw", "ineligible", "malformed", "disagree"] as const) {
				hostile.state.mode = mode;
				// The complete local projection independently governs every enrolled decision.
				expect(await as("alice").authorize(read("d1"))).toMatchObject({ allowed: true });
				expect(await as("frank").authorize(read("d1"))).toMatchObject({ allowed: true });
				expect(await as("dave").authorize(read("d1"))).toMatchObject({ allowed: false });
				expect(
					await as("alice").permissions({ resource: { type: "document", id: "d1" } }),
				).toMatchObject({ ok: true });
				const page = await as("alice").listAccessible({
					type: "document",
					action: "read",
					limit: 10,
				});
				expect(page.resources.map((entry) => entry.resource.id).sort()).toEqual(["d1", "d2"]);
			}
			// The generic callback was never consulted for the enrolled tenant.
			expect(hostile.state.calls).toEqual([]);
			// One local resolution per authoritative snapshot: one authorize, one permissions and
			// one whole strict page (its begin and every hydrated item share it).
			localCalls.length = 0;
			await as("alice").authorize(read("d1"));
			expect(localCalls).toEqual(["alice"]);
			localCalls.length = 0;
			await as("alice").permissions({ resource: { type: "document", id: "d1" } });
			expect(localCalls).toEqual(["alice"]);
			localCalls.length = 0;
			await as("alice").listAccessible({ type: "document", action: "read", limit: 10 });
			expect(localCalls).toEqual(["alice"]);
			// Missing local evidence: the exact closed reason on every entry, never a generic answer.
			hostile.state.mode = "ok";
			await sql.unsafe("DELETE FROM identity_projection WHERE tenant_id = $1 AND id = 'alice'", [
				TENANT,
			]);
			for (const attempt of [
				() => as("alice").authorize(read("d1")),
				() => as("alice").permissions({ resource: { type: "document", id: "d1" } }),
				() => as("alice").listAccessible({ type: "document", action: "read", limit: 10 }),
			])
				expect(await refusal(attempt())).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "identity_unavailable",
				});
			// Structurally malformed local evidence (groups not a list): the same closed reason.
			await sql.unsafe(
				`UPDATE identity_projection SET groups = '{"team": 1}'::jsonb, revision = 3 WHERE tenant_id = $1 AND id = 'frank'`,
				[TENANT],
			);
			expect(await refusal(as("frank").authorize(read("d1")))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "identity_unavailable",
			});
			// A malformed local ASSIGNMENT keeps the ordinary identity contract: Core fails it closed
			// (a denial), exactly as for a flat tenant, without consulting the generic callback.
			await sql.unsafe(
				`UPDATE identity_projection SET groups = '[]'::jsonb, assignments = '[{"role": 7}]'::jsonb, revision = 4 WHERE tenant_id = $1 AND id = 'frank'`,
				[TENANT],
			);
			expect(await as("frank").authorize(read("d1"))).toMatchObject({ allowed: false });
			// A well-formed locally ineligible actor at a VALID read point is the closed denial.
			await sql.unsafe(
				"UPDATE identity_projection SET eligible = false, revision = 2 WHERE tenant_id = $1 AND id = 'erin'",
				[TENANT],
			);
			expect(await as("erin").authorize(read("d1"))).toMatchObject({
				allowed: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			expect(hostile.state.calls).toEqual([]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"tenant unavailability precedes local ineligibility: quarantined, building, stale receipt and wrong issuer",
	async () => {
		const { fixture, sql, executor, store, resources, versioned, localCalls } = await setup();
		try {
			const hostile = hostileIdentity();
			hostile.state.mode = "ineligible";
			const build = (policyStore: PolicyStore) =>
				createVersionedSharing({
					definition: defineSharing({ policy, resources }),
					identity: hostile.identity,
					invitationTokens: createHmacInvitationTokens(invitationKey),
					policyStore,
				});
			const sharing = await build(store);
			// Erin is locally ineligible: at a valid read point that is an ordinary denial.
			await sql.unsafe(
				"UPDATE identity_projection SET eligible = false, revision = 2 WHERE tenant_id = $1 AND id = 'erin'",
				[TENANT],
			);
			const entries = (instance: typeof sharing) => {
				const erin = instance.forTenant({ tenantId: TENANT, actor: user("erin") });
				return [
					() => erin.authorize(read("d1")),
					() => erin.permissions({ resource: { type: "document", id: "d1" } }),
					() => erin.listAccessible({ type: "document", action: "read", limit: 10 }),
				];
			};
			const expectUnavailable = async (instance: typeof sharing, reason: string) => {
				localCalls.length = 0;
				for (const attempt of entries(instance))
					expect(await refusal(attempt())).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason });
				// Refused before any local identity was resolved.
				expect(localCalls).toEqual([]);
			};
			const admission = fixture.tables.admission;
			await sql.unsafe(
				`UPDATE ${admission} SET state = 'quarantined', resumes_state = 'active', quarantine_reason = 'missing_row' WHERE tenant_id = $1`,
				[TENANT],
			);
			await expectUnavailable(sharing, "quarantined");
			await sql.unsafe(
				`UPDATE ${admission} SET state = 'building', resumes_state = NULL, quarantine_reason = NULL WHERE tenant_id = $1`,
				[TENANT],
			);
			await expectUnavailable(sharing, "building");
			await sql.unsafe(`UPDATE ${admission} SET state = 'active' WHERE tenant_id = $1`, [TENANT]);
			// A legacy (unqualified) store names no qualified issuer.
			await expectUnavailable(
				await build(createPostgresPolicyStore({ executor })),
				"policy_profile_mismatch",
			);
			// A newer published policy invalidates the admission receipt.
			const next = definePolicy({
				...policy,
				version: "2",
				roles: {
					...policy.roles,
					folder_auditor: {
						scope: "folder",
						rules: [{ effect: "allow", permission: "folder:read" }],
					},
				},
			} as never);
			expect(await publish(store, next)).toMatchObject({ status: "activated", generation: "2" });
			await expectUnavailable(sharing, "policy_incompatible");
			expect(hostile.state.calls).toEqual([]);
			void versioned;
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"enrolled tenant on an adapter without the internal read configuration: unavailable before generic identity",
	async () => {
		const { fixture, store, resources, adapterFor } = await setup();
		try {
			const hostile = hostileIdentity();
			const unconfigured = {
				folder: {
					...resources.folder,
					adapter: adapterFor(fixture.folderResource as never, false),
				},
				document: { ...resources.document, adapter: adapterFor(fixture.resource, false) },
			};
			for (const mode of ["throw", "ineligible", "ok"] as const) {
				hostile.state.mode = mode;
				const sharing = await createVersionedSharing({
					definition: defineSharing({ policy, resources: unconfigured }),
					identity: hostile.identity,
					invitationTokens: createHmacInvitationTokens(invitationKey),
					policyStore: store,
				});
				const alice = sharing.forTenant({ tenantId: TENANT, actor: user("alice") });
				for (const attempt of [
					() => alice.authorize(read("d1")),
					() => alice.permissions({ resource: { type: "document", id: "d1" } }),
					// Bracketed page identity (the attested source is another object): routed first.
					() => alice.listAccessible({ type: "document", action: "read", limit: 10 }),
				])
					expect(await refusal(attempt())).toMatchObject({
						code: "HIERARCHY_UNAVAILABLE",
						reason: "enrolled",
					});
			}
			expect(hostile.state.calls).toEqual([]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"C0-1: repair_required codec header — listAccessible (in-snapshot and pre-bracket) and authorize raise HIERARCHY_UNAVAILABLE(profile_mismatch), never listing snapshot_unavailable; no generic identity",
	async () => {
		const { fixture, sql, store, resources, adapterFor, sharing } = await setup();
		try {
			const hostile = hostileIdentity();
			hostile.state.mode = "ok";
			const unconfigured = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: {
						folder: {
							...resources.folder,
							adapter: adapterFor(fixture.folderResource as never, false),
						},
						document: { ...resources.document, adapter: adapterFor(fixture.resource, false) },
					},
				}),
				identity: hostile.identity,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: store,
			});
			// TEST-ONLY tamper of the permanent header: the profile is closed for every tenant.
			const header = fixture.tables.tenantKeyCodec;
			await sql.unsafe(`ALTER TABLE ${header} DISABLE TRIGGER USER`);
			await sql.unsafe(`UPDATE ${header} SET state = 'repair_required', codec = NULL`);
			await sql.unsafe(`ALTER TABLE ${header} ENABLE TRIGGER USER`);
			for (const [label, instance] of [
				["configured (identity in snapshot)", sharing],
				["unconfigured (routed before the generic bracket)", unconfigured],
			] as const) {
				const alice = instance.forTenant({ tenantId: TENANT, actor: user("alice") });
				for (const attempt of [
					() => alice.listAccessible({ type: "document", action: "read", limit: 10 }),
					() => alice.authorize(read("d1")),
				]) {
					const outcome = await refusal(attempt());
					expect({ label, outcome }).toMatchObject({
						label,
						outcome: { code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" },
					});
					expect(outcome).toBeInstanceOf(HierarchyUnavailableError);
				}
			}
			// The pre-bracket generic page identity and the ordinary generic identity were never called.
			expect(hostile.state.calls).toEqual([]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"strict-page bracket capability: static precondition precedes routing only on unconfigured adapters",
	async () => {
		const { fixture, store, resources, adapterFor } = await setup();
		try {
			const calls: string[] = [];
			const generic = {
				async resolvePrincipal(input: { readonly tenantId: string }): Promise<TenantPrincipal> {
					calls.push(`generic:${input.tenantId}`);
					throw new Error("remote directory unavailable");
				},
				async matchesInvitationRecipient() {
					return false;
				},
			};
			// Absent and non-callable bracket methods; a callable but hostile one records its calls.
			const absent = { ...generic };
			const nonFunction = { ...generic, resolvePagePrincipal: "not a function" };
			const hostile = hostileIdentity();
			hostile.state.mode = "throw";
			const build = (identity: unknown, configured: boolean) =>
				createVersionedSharing({
					definition: defineSharing({
						policy,
						resources: {
							folder: {
								...resources.folder,
								adapter: adapterFor(fixture.folderResource as never, configured),
							},
							document: {
								...resources.document,
								adapter: adapterFor(fixture.resource, configured),
							},
						},
					}),
					identity: identity as never,
					invitationTokens: createHmacInvitationTokens(invitationKey),
					policyStore: store,
				});
			const page = (sharing: Awaited<ReturnType<typeof build>>, tenantId: string) =>
				sharing
					.forTenant({ tenantId, actor: user("alice") })
					.listAccessible({ type: "document", action: "read", limit: 10 });
			// Row 1: a CONFIGURED adapter proves identity in its snapshot and never reads the generic
			// bracket method: absent, non-callable and hostile providers are all ignored.
			for (const identity of [absent, nonFunction, hostile.identity]) {
				const result = await page(await build(identity, true), TENANT);
				expect(result.resources.map((entry) => entry.resource.id).sort()).toEqual(["d1", "d2"]);
			}
			// Row 2: UNCONFIGURED adapter + callable hostile provider on the enrolled tenant: routed
			// first, typed HIERARCHY_UNAVAILABLE(enrolled), zero provider calls.
			expect(await refusal(page(await build(hostile.identity, false), TENANT))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "enrolled",
			});
			expect(hostile.state.calls).toEqual([]);
			// Row 3: UNCONFIGURED adapter + missing/non-function provider on the ENROLLED tenant: the
			// accepted static, no-I/O generic-bracket capability precondition answers the legacy
			// refusal before routing. (Routing this enrolled tenant always answers `enrolled`, as row 2
			// shows, so this exact legacy reason proves no route query ran.)
			for (const identity of [absent, nonFunction])
				expect(await refusal(page(await build(identity, false), TENANT))).toMatchObject({
					code: "ACCESS_LISTING_UNAVAILABLE",
					reason: "identity_evidence_missing",
				});
			// Row 4: a flat tenant gets the same static refusal on the unconfigured adapter.
			for (const identity of [absent, nonFunction])
				expect(await refusal(page(await build(identity, false), "t2"))).toMatchObject({
					code: "ACCESS_LISTING_UNAVAILABLE",
					reason: "identity_evidence_missing",
				});
			// No generic identity call on any row.
			expect(calls).toEqual([]);
			expect(hostile.state.calls).toEqual([]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"flat tenants keep the generic route; enrollment between routing and the flat read is refused",
	async () => {
		const { fixture, sql, store, resources, adapters, hierarchy } = await setup();
		try {
			const FLAT = "t2";
			await fixture.seedBootstrap(FLAT, "1");
			let enrollOnCall = false;
			const hostile = hostileIdentity(async (tenantId) => {
				// After the adapter proved the tenant flat and before the flat read: enroll it.
				if (!enrollOnCall || tenantId !== FLAT) return;
				enrollOnCall = false;
				await hierarchy.enroll(graph, {
					tenantId: FLAT,
					authorityEpoch: "epoch-1",
					configurationGeneration: "config-1",
					policyGeneration: "1",
					tenantRolesRevision: "0",
					enrolledTypes: ["document", "folder"],
					bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
				});
			});
			const sharing = await createVersionedSharing({
				definition: defineSharing({ policy, resources }),
				identity: hostile.identity,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: store,
			});
			await sql.unsafe(
				`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', 'owner', true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
				[FLAT],
			);
			await sql.unsafe("INSERT INTO member (organization_id, user_id) VALUES ($1, 'owner')", [
				FLAT,
			]);
			await sql.unsafe("INSERT INTO folder (workspace_id, id, version) VALUES ($1, 'p1', 'v1')", [
				FLAT,
			]);
			expect(
				await adapters.folder.initializeResource({
					tenantId: FLAT,
					resourceId: "p1",
					owner: user("owner"),
					actor: user("owner"),
					occurredAt: new Date(),
				}),
			).toBe("applied");
			const owner = sharing.forTenant({ tenantId: FLAT, actor: user("owner") });
			const flatRead = {
				resource: { type: "folder" as const, id: "p1" },
				action: "read" as const,
			};
			hostile.state.mode = "ok";
			expect(await owner.authorize(flatRead)).toMatchObject({ allowed: true });
			hostile.state.mode = "ineligible";
			expect(await owner.authorize(flatRead)).toMatchObject({
				allowed: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			hostile.state.mode = "throw";
			expect(await refusal(owner.authorize(flatRead))).toMatchObject({
				message: "remote directory unavailable",
			});
			expect(hostile.state.calls).toEqual([`${FLAT}:owner`, `${FLAT}:owner`, `${FLAT}:owner`]);
			// Concurrent enrollment after the flat routing token: never a silent flat or inherited
			// decision behind the generic gate.
			hostile.state.mode = "ok";
			enrollOnCall = true;
			expect(await refusal(owner.authorize(flatRead))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "enrolled",
			});
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"local identity resolutions are scoped per transaction AND configuration (no cross-adapter borrowing)",
	async () => {
		const { fixture, executor, store, sharing, projection } = await setup();
		try {
			const bridge = getVersionedTransactionRuntime(sharing);
			const authority = getPostgresPolicyAuthority(store);
			// Two adapters for the same resource, each with its OWN configured local resolver: B answers
			// the same actor at the same instant with another group and another revision.
			const calls = { a: 0, b: 0 };
			const resolverA = {
				resolveQueryPrincipalInTransaction(
					input: Parameters<typeof projection.identity.resolveQueryPrincipalInTransaction>[0],
				) {
					calls.a += 1;
					return projection.identity.resolveQueryPrincipalInTransaction(input);
				},
			};
			const resolverB = {
				async resolveQueryPrincipalInTransaction(
					input: Parameters<typeof projection.identity.resolveQueryPrincipalInTransaction>[0],
				) {
					calls.b += 1;
					const raw = await projection.identity.resolveQueryPrincipalInTransaction(input);
					const team = { type: "team", id: "b-team" };
					const facts = raw.principal.authorizationFacts ?? [];
					return {
						...raw,
						principal: {
							...raw.principal,
							groups: [team],
							authorizationFacts: [...facts, ...facts.map((fact) => ({ ...fact, group: team }))],
						},
						revisions: raw.revisions.map((item) => ({ ...item, revision: "99" })),
					};
				},
			};
			const adapterWith = (identity: typeof resolverA) => {
				const adapter = createPostgresSharingAdapter({
					executor,
					resource: fixture.resource,
					lockEligibleSubjects: projection.lockEligibleSubjects,
					fencePolicy: createPostgresPolicyFence({ schema: fixture.schema }),
				});
				configurePostgresAdapterHierarchyReads(adapter, {
					bootstrap: fixture.bootstrap,
					authorityEpoch: "epoch-1",
					configurationGeneration: "config-1",
					identity,
				});
				return getPostgresAdapterAuthority(adapter);
			};
			const a = adapterWith(resolverA);
			const b = adapterWith(resolverB as typeof resolverA);
			const [first, second, third] = await withSerializableRetry(executor, async (tx) => {
				const built = bridge.buildFromStoredState({
					...(await authority.readInTransaction(tx, TENANT)),
					tenantId: TENANT,
					evaluatedAt: new Date().toISOString(),
				});
				const hierarchy = hierarchyReadRuntime(built.runtime.access);
				if (!hierarchy) throw new Error("runtime");
				const input = {
					tenantId: TENANT,
					resourceId: "d1",
					requiredEligibleSubjects: [user("alice")],
					hierarchy,
				};
				// Same transaction, same actor, same read instant, two configurations.
				return [
					await readAccessInTransaction(a, tx, input),
					await readAccessInTransaction(b, tx, input),
					await readAccessInTransaction(a, tx, input),
				];
			});
			const evidence = [first, second, third].map((snapshot) =>
				snapshot ? inheritedEvidence(snapshot) : undefined,
			);
			expect(evidence[0]?.readPoint.evaluatedAt).toBe(evidence[1]?.readPoint.evaluatedAt);
			expect(evidence[0]?.principal.groups ?? []).toEqual([]);
			expect(evidence[1]?.principal.groups).toEqual([{ type: "team", id: "b-team" }]);
			const identityRevision = (index: number) =>
				evidence[index]?.metadata.revisions.find((item) => item.domain === "identityProjection")
					?.revision;
			expect(identityRevision(0)).toBe("1");
			expect(identityRevision(1)).toBe("99");
			expect(evidence[2]?.principal.groups ?? []).toEqual([]);
			// Once per authoritative transaction AND configuration: A reused its own resolution.
			expect(calls).toEqual({ a: 1, b: 1 });
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"a hostile generic eligibility callback never vetoes inherited reads; flat reads keep it",
	async () => {
		const { fixture, sql, executor, store, resources, projection, remote, adapters } =
			await setup();
		try {
			let mode: "false" | "throw" = "false";
			const generic: string[] = [];
			const hostileLock = async (input: { readonly tenantId: string }) => {
				generic.push(input.tenantId);
				if (mode === "throw") throw new Error("generic eligibility unavailable");
				return false as const;
			};
			const hostileRead = async (input: { readonly tenantId: string }) => {
				generic.push(`page:${input.tenantId}`);
				if (mode === "throw") throw new Error("generic eligibility unavailable");
				return { eligible: false as const, expiryDependencies: [] };
			};
			const hostileAdapter = (resource: typeof fixture.resource) => {
				const adapter = createPostgresSharingAdapter({
					executor,
					resource,
					lockEligibleSubjects: hostileLock as never,
					readEligibleSubjects: hostileRead as never,
					fencePolicy: createPostgresPolicyFence({ schema: fixture.schema }),
					pageIdentity: { source: remote, resolver: projection.identity },
				});
				configurePostgresAdapterHierarchyReads(adapter, {
					bootstrap: fixture.bootstrap,
					authorityEpoch: "epoch-1",
					configurationGeneration: "config-1",
					identity: projection.identity,
				});
				return adapter;
			};
			const sharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: {
						folder: {
							...resources.folder,
							adapter: hostileAdapter(fixture.folderResource as typeof fixture.resource),
						},
						document: { ...resources.document, adapter: hostileAdapter(fixture.resource) },
					},
				}),
				identity: remote,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: store,
			});
			const alice = sharing.forTenant({ tenantId: TENANT, actor: user("alice") });
			for (const current of ["false", "throw"] as const) {
				mode = current;
				expect(await alice.authorize(read("d1"))).toMatchObject({ allowed: true });
				expect(await alice.permissions({ resource: { type: "document", id: "d1" } })).toMatchObject(
					{ ok: true },
				);
				const page = await alice.listAccessible({ type: "document", action: "read", limit: 10 });
				expect(page.resources.map((entry) => entry.resource.id).sort()).toEqual(["d1", "d2"]);
			}
			// The enrolled tenant never reached the generic callback.
			expect(generic).toEqual([]);
			// A flat tenant keeps it: false denies, a throw propagates.
			const FLAT = "t2";
			await sql.unsafe(
				`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', 'owner', true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
				[FLAT],
			);
			await sql.unsafe("INSERT INTO member (organization_id, user_id) VALUES ($1, 'owner')", [
				FLAT,
			]);
			await sql.unsafe("INSERT INTO folder (workspace_id, id, version) VALUES ($1, 'p1', 'v1')", [
				FLAT,
			]);
			expect(
				await adapters.folder.initializeResource({
					tenantId: FLAT,
					resourceId: "p1",
					owner: user("owner"),
					actor: user("owner"),
					occurredAt: new Date(),
				}),
			).toBe("applied");
			const owner = sharing.forTenant({ tenantId: FLAT, actor: user("owner") });
			const flatRead = {
				resource: { type: "folder" as const, id: "p1" },
				action: "read" as const,
			};
			mode = "false";
			expect(await owner.authorize(flatRead)).toMatchObject({
				allowed: false,
				code: "NOT_FOUND_OR_DENIED",
			});
			mode = "throw";
			expect(await refusal(owner.authorize(flatRead))).toMatchObject({
				message: "generic eligibility unavailable",
			});
			expect(generic).toEqual([FLAT, FLAT]);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"millisecond read point: a live sub-millisecond inherited deny is refused, never dropped as expired",
	async () => {
		const { fixture, executor, store, sharing, adapters } = await setup();
		try {
			const bridge = getVersionedTransactionRuntime(sharing);
			const authority = getPostgresPolicyAuthority(store);
			const folderMembers = `"${fixture.schema}"."${fixture.folderResource.sharingTablePrefix}_rolebook_member"`;
			const context = getPostgresAdapterAuthority(adapters.document);
			// Inside ONE transaction: the deny's expiry is placed relative to that transaction's own
			// clock, so the declared millisecond read instant is known exactly (no fake clock).
			const attempt = (offset: "999 microseconds" | "0 microseconds") =>
				withSerializableRetry(executor, async (tx) => {
					await tx.query(
						`INSERT INTO ${folderMembers} (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, 'f0', 'user', 'frank', 'blocked', now(), 'user', 'owner', date_trunc('milliseconds', transaction_timestamp()) + interval '${offset}')`,
						[TENANT],
					);
					const built = bridge.buildFromStoredState({
						...(await authority.readInTransaction(tx, TENANT)),
						tenantId: TENANT,
						evaluatedAt: new Date().toISOString(),
					});
					const hierarchy = hierarchyReadRuntime(built.runtime.access);
					if (!hierarchy) throw new Error("runtime");
					const snapshot = await readAccessInTransaction(context, tx, {
						tenantId: TENANT,
						resourceId: "d1",
						requiredEligibleSubjects: [user("frank")],
						hierarchy,
					});
					const evidence = snapshot && inheritedEvidence(snapshot);
					if (!snapshot || !evidence) throw new Error("no inherited snapshot");
					const decision = evaluateLoadedAccess(
						built.runtime.access,
						{ tenantId: TENANT, actor: user("frank") },
						{ resource: { type: "document", id: "d1" }, action: "read" },
						evidence.principal,
						snapshot,
					);
					// Never commit the test row.
					throw Object.assign(new Error("rollback"), { decision });
				}).catch((error: unknown) => error);
			// Live for 999 µs more at SQL precision, same millisecond as the read point: refused
			// (precision, not corruption: the tenant stays active).
			expect(await attempt("999 microseconds")).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "identity_unavailable",
			});
			// Exactly at the read instant: expired at both precisions; frank's identity allow stands.
			expect(await attempt("0 microseconds")).toMatchObject({
				message: "rollback",
				decision: { allowed: true },
			});
			const [admission] =
				(await fixture.connections[0]?.unsafe(`SELECT state FROM ${fixture.tables.admission}`)) ??
				[];
			expect(admission).toMatchObject({ state: "active" });
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"supplement §1: bootstrap integrity is proved by every public inherited read, before identity",
	async () => {
		const { fixture, sql, store, resources, localCalls } = await setup();
		try {
			const hostile = hostileIdentity();
			const sharing = await createVersionedSharing({
				definition: defineSharing({ policy, resources }),
				identity: hostile.identity,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: store,
			});
			const as = (id: string) => sharing.forTenant({ tenantId: TENANT, actor: user(id) });
			expect(await as("alice").authorize(read("d1"))).toMatchObject({ allowed: true });
			const entries = [
				() => as("alice").authorize(read("d1")),
				() => as("alice").permissions({ resource: { type: "document", id: "d1" } }),
				() => as("alice").listAccessible({ type: "document", action: "read", limit: 10 }),
			];
			for (const [label, change] of [
				[
					"replaced incarnation",
					"UPDATE tenant_admin SET incarnation = '2' WHERE workspace_id = $1",
				],
				["deleted row", "DELETE FROM tenant_admin WHERE workspace_id = $1"],
			] as const) {
				await sql.unsafe(change, [TENANT]);
				localCalls.length = 0;
				for (const attempt of entries)
					expect({ label, outcome: await refusal(attempt()) }).toMatchObject({
						label,
						outcome: { code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" },
					});
				// Refused before the local identity (or any resource row) is read.
				expect(localCalls).toEqual([]);
				await fixture.seedBootstrap(TENANT, "1");
			}
			expect(hostile.state.calls).toEqual([]);
			expect(await as("alice").authorize(read("d1"))).toMatchObject({ allowed: true });
			// A bootstrap fault never quarantines the tenant.
			const [state] = await sql.unsafe(
				`SELECT state FROM ${fixture.tables.admission} WHERE tenant_id = $1`,
				[TENANT],
			);
			expect(state).toEqual({ state: "active" });
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"W3: mutations enter the first-party sentinel before any generic gate; flat stays, races refuse",
	async () => {
		const { fixture, sql, store, resources, adapters, hierarchy } = await setup();
		try {
			const FLAT = "t3";
			const RACE = "t4";
			let enrollOnCall = false;
			const hostile = hostileIdentity(async (tenantId) => {
				if (!enrollOnCall || tenantId !== RACE) return;
				enrollOnCall = false;
				await hierarchy.enroll(graph, {
					tenantId: RACE,
					authorityEpoch: "epoch-1",
					configurationGeneration: "config-1",
					policyGeneration: "1",
					tenantRolesRevision: "0",
					enrolledTypes: ["document", "folder"],
					bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
				});
			});
			const sharing = await createVersionedSharing({
				definition: defineSharing({ policy, resources }),
				identity: hostile.identity,
				invitationTokens: createHmacInvitationTokens(invitationKey),
				policyStore: store,
			});
			const members = `${fixture.folderResource.sharingTablePrefix}_rolebook_member`;
			const count = async () =>
				Number((await sql.unsafe(`SELECT count(*)::int AS n FROM ${members}`))[0]?.n);
			const grant = (tenantId: string, id: string) =>
				sharing.forTenant({ tenantId, actor: user("owner") }).execute({
					kind: "grantRole",
					resource: { type: "folder", id },
					subject: user("bob"),
					role: "viewer",
					idempotencyKey: `grant-${tenantId}-${id}`,
				});
			// Enrolled tenant: no enrolled runner on these adapters ⇒ typed unavailable, BEFORE the
			// generic identity callback, replay lookup or token processing — for every command shape.
			const before = await count();
			for (const mode of ["throw", "ok"] as const) {
				hostile.state.mode = mode;
				// C0-1: the thrown typed refusal keeps its exact reason (HTTP 503 at the boundary).
				expect(await refusal(grant(TENANT, "f0"))).toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "enrolled",
				});
				expect(
					await refusal(
						sharing.forTenant({ tenantId: TENANT, actor: user("bob") }).execute({
							kind: "acceptInvitation",
							resource: { type: "folder", id: "f0" },
							token: "not-a-token",
							idempotencyKey: "accept-1",
						} as never),
					),
				).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "enrolled" });
			}
			expect(hostile.state.calls).toEqual([]);
			expect(await count()).toBe(before);
			// A flat tenant keeps the unchanged generic route (and its generic identity callback).
			hostile.state.mode = "ok";
			for (const tenantId of [FLAT, RACE]) {
				await fixture.seedBootstrap(tenantId, "1");
				for (const id of ["owner", "bob"])
					await sql.unsafe(
						`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES ($1, 'user', $2, true, 1, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NULL)`,
						[tenantId, id],
					);
				for (const id of ["owner", "bob"])
					await sql.unsafe("INSERT INTO member (organization_id, user_id) VALUES ($1, $2)", [
						tenantId,
						id,
					]);
				await sql.unsafe("INSERT INTO folder (workspace_id, id, version) VALUES ($1, 'p1', 'v1')", [
					tenantId,
				]);
				expect(
					await adapters.folder.initializeResource({
						tenantId,
						resourceId: "p1",
						owner: user("owner"),
						actor: user("owner"),
						occurredAt: new Date(),
					}),
				).toBe("applied");
			}
			hostile.state.calls.length = 0;
			expect(await grant(FLAT, "p1")).toMatchObject({ ok: true });
			expect(hostile.state.calls.length).toBeGreaterThan(0);
			// Enrollment between the sentinel's flat proof and the generic writer: refused, no effect.
			const raced = await count();
			enrollOnCall = true;
			expect(await refusal(grant(RACE, "p1"))).toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "enrolled",
			});
			expect(enrollOnCall).toBe(false);
			expect(await count()).toBe(raced);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

const UNAVAILABLE = { code: "CONSISTENCY_UNAVAILABLE", reason: "dependency_unavailable" };
const CORRUPT = { code: "HIERARCHY_UNAVAILABLE", reason: "corrupt" };
const UNBOUND = { code: "HIERARCHY_UNAVAILABLE", reason: "profile_unbound" };

type Rows = readonly SqlRow[];

/**
 * Strict inherited hydration in one checked transaction. `attempt` may run more than once on it;
 * `change` replaces the rows of the presence or the registry statement on their way back.
 */
async function strictHydration(ctx: Awaited<ReturnType<typeof setup>>) {
	const context = getPostgresAdapterAuthority(ctx.adapters.document);
	if (!context) throw new Error("context");
	const bridge = getVersionedTransactionRuntime(ctx.sharing);
	const authority = getPostgresPolicyAuthority(ctx.store);
	if (!authority) throw new Error("authority");
	const evaluatedAt = new Date().toISOString();
	const built = await withSerializableRetry(ctx.executor, async (tx) =>
		bridge.buildFromStoredState({
			...(await authority.readInTransaction(tx, TENANT)),
			tenantId: TENANT,
			evaluatedAt,
		}),
	);
	const hierarchy = hierarchyReadRuntime(built.runtime.access);
	if (!hierarchy) throw new Error("runtime");
	const counts = { application: 0, registry: 0 };
	const attempt = (
		tx: ParameterizedSqlExecutor,
		resourceIds: readonly string[],
		change: (statement: "presence" | "registry", rows: Rows) => Rows = (_statement, rows) => rows,
	) => {
		counts.application = 0;
		counts.registry = 0;
		const recorded: ParameterizedSqlExecutor = {
			...tx,
			async query<TRow extends SqlRow = SqlRow>(
				sql: string,
				values?: Parameters<ParameterizedSqlExecutor["query"]>[1],
			) {
				const result = await tx.query<TRow>(sql, values);
				const changed = (statement: "presence" | "registry") => ({
					...result,
					rows: change(statement, result.rows) as readonly TRow[],
				});
				if (sql.includes(` FROM ${context.resourceTable} `)) {
					counts.application += 1;
					return counts.application === 1 ? changed("presence") : result;
				}
				if (/^SELECT sharing_table_prefix, resource_type\b.* WHERE profile_id = \S+$/.test(sql)) {
					counts.registry += 1;
					return changed("registry");
				}
				return result;
			},
		};
		return readQueryAccessBatchInTransaction(context, recorded, {
			tenantId: TENANT,
			resourceIds,
			principals: [user("alice")],
			evaluatedAt,
			hierarchy,
		});
	};
	return {
		counts,
		attempt,
		read: (ids: readonly string[], change?: Parameters<typeof attempt>[2]) =>
			withSerializableRetry(ctx.executor, (tx) => attempt(tx, ids, change)),
	};
}

postgresTest(
	"strict inherited hydration reads physical existence and the family registry once for 200 targets",
	async () => {
		const context = await setup();
		const { fixture, executor } = context;
		try {
			const ids = Array.from(
				{ length: 200 },
				(_, index) => `k${String(199 - index).padStart(3, "0")}`,
			);
			await executor.query(
				`INSERT INTO project (workspace_id, id, version) SELECT $1, unnest($2::text[]), 'v1'`,
				[TENANT, ids],
			);
			await executor.query(
				`INSERT INTO "${fixture.resource.sharingTablePrefix}_rolebook_owner"
			  (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
			SELECT $1, unnest($2::text[]), 'user', 'owner', now(), 'user', 'owner'`,
				[TENANT, ids],
			);
			await executor.query(
				`INSERT INTO ${fixture.tables.link}
			  (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
			SELECT $1, 'document', id, 'folder', CASE WHEN position % 2 = 1 THEN 'f0' ELSE 'f9' END, 0, 1
			FROM unnest($2::text[]) WITH ORDINALITY AS item(id, position)`,
				[TENANT, ids],
			);
			const { counts, read: hydrate } = await strictHydration(context);
			const states = await hydrate(ids);
			// The presence read and the final hydration; one read per target would make 201 and 200.
			expect(counts).toEqual({ application: 2, registry: 1 });
			expect(states.map((state) => state.resourceId)).toEqual(ids);
			// Reuse carries nothing from one target to the next: chains, owners and scopes stay per target.
			for (const [index, state] of states.entries()) {
				const folder = index % 2 === 0 ? "f0" : "f9";
				const evidence = inheritedEvidence(state);
				expect(state.resource.ancestors).toEqual([{ type: "folder", id: folder }]);
				expect(state.ownership.subject).toEqual(user("owner"));
				expect(evidence?.metadata.hierarchy.links.map((link) => link.id)).toEqual([
					state.resourceId,
					folder,
				]);
				expect(evidence?.snapshot.memberships.map((item) => item.scope.id)).toEqual(
					folder === "f0" ? ["f0"] : [],
				);
			}
			await hydrate(["d1"]);
			expect(counts).toEqual({ application: 2, registry: 1 });
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"strict inherited hydration keeps absent, orphan and foreign-tenant outcomes with one presence read",
	async () => {
		const context = await setup();
		const { fixture, sql } = context;
		try {
			const { counts, read: hydrate } = await strictHydration(context);
			expect((await hydrate(["d2", "d9", "d1"])).map((state) => state.resourceId)).toEqual([
				"d2",
				"d9",
				"d1",
			]);
			expect(counts).toEqual({ application: 2, registry: 1 });
			// Absent on both sides is an ordinary miss, so the final hydration refuses the page. The same
			// ID in another tenant does not make it present.
			await sql.unsafe(
				"INSERT INTO project (workspace_id, id, version) VALUES ('t2', 'never', 'v1')",
			);
			for (const ids of [
				["d1", "never", "d2"],
				["never", "also-never"],
			]) {
				expect(await refusal(hydrate(ids))).toMatchObject(UNAVAILABLE);
				expect(counts.application).toBe(2);
			}
			// Physical row without a link, and a link without its physical row.
			await sql.unsafe(
				"INSERT INTO project (workspace_id, id, version) VALUES ($1, 'd-unlinked', 'v1')",
				[TENANT],
			);
			await sql.unsafe("DELETE FROM project WHERE workspace_id = $1 AND id = 'd2'", [TENANT]);
			for (const orphan of ["d-unlinked", "d2"])
				for (const ids of [[orphan], ["d1", "never", orphan, "d9"]]) {
					expect(await refusal(hydrate(ids))).toMatchObject(CORRUPT);
					expect(counts.application).toBe(1);
				}
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"strict inherited hydration fails closed on presence evidence it did not ask for",
	async () => {
		const context = await setup();
		const { fixture } = context;
		try {
			const { counts, read: hydrate } = await strictHydration(context);
			const faults: Record<string, (rows: Rows) => Rows> = {
				duplicate: (rows) => [...rows, { ...rows[0] }],
				"foreign tenant": (rows) => rows.map((row) => ({ ...row, tenant_id: "T1" })),
				"unrequested ID": (rows) => [...rows, { ...rows[0], resource_id: "d9" }],
				"case-folded ID": (rows) => rows.map((row) => ({ ...row, resource_id: "D1" })),
				"non-string ID": (rows) => [...rows, { ...rows[0], resource_id: 1 }],
			};
			for (const fault of Object.values(faults)) {
				const outcome = await refusal(
					hydrate(["d1", "d2"], (statement, rows) =>
						statement === "presence" ? fault(rows) : rows,
					),
				);
				expect(outcome).toMatchObject(UNAVAILABLE);
				// Refused at the presence read, before the final hydration.
				expect(counts.application).toBe(1);
			}
			// A presence answer that omits a linked target is the orphan-link corruption.
			expect(
				await refusal(
					hydrate(["d1", "d2"], (statement, rows) =>
						statement === "presence" ? rows.filter((row) => row.resource_id !== "d2") : rows,
					),
				),
			).toMatchObject(CORRUPT);
			expect(await hydrate(["d1", "d2"])).toHaveLength(2);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"a strict inherited attempt never reuses the family registry of an earlier attempt",
	async () => {
		const context = await setup();
		const { fixture, sql, executor } = context;
		try {
			const { counts, attempt } = await strictHydration(context);
			// A second folder family: the same owner, and no membership for alice.
			for (const table of ["member", "owner"])
				await sql.unsafe(
					`CREATE TABLE moved_rolebook_${table} AS TABLE "${fixture.folderResource.sharingTablePrefix}_rolebook_${table}"`,
				);
			await sql.unsafe("DELETE FROM moved_rolebook_member");
			await withSerializableRetry(executor, async (tx) => {
				const registry = (change: (rows: Rows) => Rows) =>
					attempt(tx, ["d1", "d2"], (statement, rows) =>
						statement === "registry" ? change(rows) : rows,
					);
				const scopes = async (states: ReturnType<typeof attempt>) =>
					(await states).map((state) =>
						inheritedEvidence(state)?.snapshot.memberships.map((item) => item.scope.id),
					);
				const folder = (rows: Rows) => rows.filter((row) => row.resource_type === "folder");
				const rest = (rows: Rows) => rows.filter((row) => row.resource_type !== "folder");
				// All on one transaction: ambiguous, then corrupt after a good row, then healthy.
				expect(await refusal(registry((rows) => [...rows, ...folder(rows)]))).toMatchObject(
					UNBOUND,
				);
				expect(
					await refusal(
						registry((rows) => [
							...folder(rows),
							...rest(rows).map((row) => ({ ...row, sharing_table_prefix: null })),
						]),
					),
				).toMatchObject(CORRUPT);
				expect(await scopes(registry((rows) => rows))).toEqual([["f0"], ["f0"]]);
				// The registry now names the other family, and the next attempt reads it.
				expect(
					await scopes(
						registry((rows) => [
							...rest(rows),
							...folder(rows).map((row) => ({ ...row, sharing_table_prefix: "moved" })),
						]),
					),
				).toEqual([[], []]);
				expect(counts).toEqual({ application: 2, registry: 1 });
			});
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

test("an inherited read session publishes the family registry only after every row decodes", async () => {
	const good = { sharing_table_prefix: "folder", resource_type: "folder", sharing_schema: "app" };
	const answers: (() => readonly SqlRow[])[] = [
		() => {
			throw new Error("connection lost");
		},
		() => [good, { ...good, resource_type: "document", sharing_schema: null }],
		() => [good],
	];
	let registryReads = 0;
	const executor = {
		async query(sql: string) {
			if (!sql.startsWith("SELECT sharing_table_prefix")) return { rows: [], rowCount: 0 };
			registryReads += 1;
			const rows = answers.shift()?.() ?? [];
			return { rows, rowCount: rows.length };
		},
	} as unknown as ParameterizedSqlExecutor;
	const session = postgresInheritedReadSession(
		executor,
		hierarchyControlTables({ schema: "app", prefix: "rolebook_control" }),
	);
	const owner = () => session.readOwner(TENANT, { type: "folder", id: "f0" });
	expect(await refusal(owner())).toMatchObject({ message: "connection lost" });
	expect(await refusal(owner())).toMatchObject(CORRUPT);
	expect(await owner()).toBeUndefined();
	expect(await owner()).toBeUndefined();
	expect(registryReads).toBe(3);
});
