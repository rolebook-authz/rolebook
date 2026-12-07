/**
 * Hierarchy activation admission on real PostgreSQL: the inventory includes expired reaching grants,
 * refuses on any reaching allow at a would-be inheriting scope, is resumable in bounded batches,
 * requires the complete relation registry (every bound sharing family), and the fenced final switch
 * refuses a changed policy pair, an incomplete inventory, a wrong epoch and a second activation.
 */
import { expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import {
	type ActivationInput,
	hierarchyTypeGraph,
	type InheritedReadInput,
	captureLocalIdentity,
	projectInheritedResource,
	runtimeTenantIdentity,
} from "@rolebook/sharing/internal/transaction-runtime";
import corpus from "../../sharing-testkit/fixtures/hierarchy-readmission-v1.json";
import {
	readmissionPolicies,
	legacyReceiptDigest,
} from "../../sharing-testkit/runner/readmission-policies.js";
import {
	bindPostgresBootstrapRelations,
	createPostgresBootstrapIntegrity,
	provePostgresBootstrapRelation,
} from "../src/hierarchy-bootstrap.js";
import {
	createHierarchyControlMigrations,
	createPostgresHierarchyStore,
} from "../src/hierarchy-store.js";
import { createPolicyStoreMigrations, createResourceSharingMigrations } from "../src/index.js";
import {
	createPostgresLocalIdentityProjection,
	postgresLocalProjectionRelation,
} from "../src/local-identity-projection.js";
import { withSerializableRetry } from "../src/sql.js";
import {
	activateBaselinePolicy,
	type BunSql,
	createHierarchyFixture,
	deferred,
	executorFor,
	fixtureTables,
	type HierarchyFixture,
	qualifiedIdentifier,
} from "./hierarchy-pg-harness.js";
import { postgresTestUrl } from "./postgres-gate.js";

const postgresTest = postgresTestUrl ? test : test.skip;
const tables = fixtureTables;

const policy = definePolicy({
	version: "1",
	resources: {
		tenant_admin: { actions: ["enroll"] },
		folder: { actions: ["read", "share"], recursive: true },
		document: { parent: "folder", actions: ["read"] },
	},
	roles: {
		folder_viewer: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		folder_sharer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:share" }] },
		folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		document_owner: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});
const graph = hierarchyTypeGraph(policy.resources);
const configurations = (type: string) =>
	type === "folder"
		? {
				memberRoles: { viewer: "folder_viewer", sharer: "folder_sharer" },
				ownershipRole: "folder_owner",
			}
		: type === "document"
			? { memberRoles: { viewer: "document_viewer" }, ownershipRole: "document_owner" }
			: undefined;

async function setup() {
	const fixture = await createHierarchyFixture(1);
	const [sql] = fixture.connections;
	if (!sql) throw new Error("connection");
	// The fixture registers both families (document, folder) in its control profile.
	const folderResource = fixture.folderResource;
	for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
	const relations = [
		{ resourceType: "document", sharingTablePrefix: fixture.resource.sharingTablePrefix },
		{ resourceType: "folder", sharingTablePrefix: folderResource.sharingTablePrefix },
	];
	return {
		fixture,
		sql,
		relations,
		folderTable: `${folderResource.sharingTablePrefix}_rolebook_member`,
	};
}

async function member(
	sql: BunSql,
	table: string,
	tenant: string,
	resource: string,
	subject: string,
	role: string,
	expiresAt: string | null = null,
) {
	const parent = table.startsWith("rbf_") ? "folder" : "project";
	await sql.unsafe(
		`INSERT INTO ${parent} (workspace_id, id, version) VALUES ($1, $2, 'v1') ON CONFLICT DO NOTHING`,
		[tenant, resource],
	);
	await sql.unsafe(
		`INSERT INTO "${table}" (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, $2, 'user', $3, $4, now(), 'user', 'admin', $5::timestamptz)`,
		[tenant, resource, subject, role, expiresAt],
	);
}

function input(
	tenantId: string,
	relations: ActivationInput["relations"],
	overrides: Partial<ActivationInput> = {},
): ActivationInput {
	return {
		tenantId,
		authorityEpoch: "epoch-1",
		policy,
		graph,
		inheritingTypes: ["document", "folder"],
		configurations,
		relations,
		configurationGeneration: "config-1",
		expectedPolicy: { generation: "0", tenantRolesRevision: "0" },
		...overrides,
	};
}

/** The owning store: every step uses the real qualified provider over the fixture's policy store. */
function engine(fixture: HierarchyFixture, sql: BunSql) {
	return createPostgresHierarchyStore({
		resources: [fixture.resource, fixture.folderResource],
		executor: executorFor(sql),
		profile: fixture.profile,
		policyStore: fixture.policyStore,
		// The fixture's REAL first-party bootstrap provider (supplement §1).
		bootstrap: fixture.bootstrap,
	});
}

async function enroll(
	fixture: HierarchyFixture,
	sql: BunSql,
	tenantId: string,
	policyGeneration = "0",
) {
	// The application-owned bootstrap authority row the provider proves at enrollment's R slot.
	await fixture.seedBootstrap(tenantId, "1");
	await engine(fixture, sql).enroll(graph, {
		tenantId,
		authorityEpoch: "epoch-1",
		configurationGeneration: "config-1",
		policyGeneration,
		tenantRolesRevision: "0",
		enrolledTypes: ["document", "folder"],
		bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
	});
}

postgresTest(
	"enrollment persists the qualified issuer; inventory and activation bind it in the receipt",
	async () => {
		const { fixture, sql, relations } = await setup();
		try {
			await enroll(fixture, sql, "t1");
			expect([
				...(await sql.unsafe(
					`SELECT policy_store_id, policy_control_profile_id, policy_active_digest, policy_catalog_generation::text AS catalog
FROM ${tables.admission} WHERE tenant_id = 't1'`,
				)),
			]).toEqual([
				{
					policy_store_id: JSON.stringify([fixture.schema, "rolebook"]),
					policy_control_profile_id: fixture.tables.profileId,
					policy_active_digest: "none",
					catalog: "1",
				},
			]);
			const store = engine(fixture, sql);
			expect(await store.inventoryBatch(input("t1", relations))).toMatchObject({
				status: "complete",
			});
			expect(await store.activate(input("t1", relations))).toMatchObject({ status: "activated" });
			// The persisted issuer is immutable.
			await expect(
				(async () => {
					await sql.unsafe(`UPDATE ${tables.admission} SET policy_store_id = '["x","rolebook"]'`);
				})(),
			).rejects.toThrow("immutable");
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"another issuer with equal numbers (same prefix, other schema) is never equivalent",
	async () => {
		const { fixture, sql, relations } = await setup();
		const other = `${fixture.schema}_other`;
		try {
			await enroll(fixture, sql, "t1");
			// A second, fully migrated policy store: same prefix, same generation 0 and revision 0.
			await sql.unsafe(`CREATE SCHEMA "${other}"`);
			await sql.unsafe(`SET search_path TO "${other}", pg_catalog`);
			for (const migration of createPolicyStoreMigrations()) await sql.unsafe(migration.sql);
			await sql.unsafe(`SET search_path TO "${fixture.schema}", pg_catalog`);
			const foreign = createPostgresHierarchyStore({
				executor: executorFor(sql),
				profile: fixture.profile,
				policyStore: { schema: other, tablePrefix: "rolebook" },
				// Its own provider: the digest binds the policy issuer too.
				bootstrap: createPostgresBootstrapIntegrity({
					profile: fixture.profile,
					policyStore: { schema: other, tablePrefix: "rolebook" },
					descriptor: bootstrapDescriptor(fixture),
				}),
			});
			// A provider bound to another issuer can never serve this store.
			expect(() =>
				createPostgresHierarchyStore({
					resources: [fixture.resource, fixture.folderResource],
					executor: executorFor(sql),
					profile: fixture.profile,
					policyStore: { schema: other, tablePrefix: "rolebook" },
					bootstrap: fixture.bootstrap,
				}),
			).toThrow("first-party provider");
			// t2's bootstrap row exists: the R slot passes and the issuer is refused at G/T.
			await fixture.seedBootstrap("t2", "1");
			for (const call of [
				() => foreign.inventoryBatch(input("t1", relations)),
				() => foreign.activate(input("t1", relations)),
				() =>
					foreign.enroll(graph, {
						tenantId: "t2",
						authorityEpoch: "epoch-1",
						configurationGeneration: "config-1",
						policyGeneration: "0",
						tenantRolesRevision: "0",
						enrolledTypes: ["document", "folder"],
						bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
					}),
			])
				await expect(call()).rejects.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "policy_profile_mismatch",
				});
			// The refused enrollment left no admission, hierarchy row or barrier mark.
			expect(
				(await sql.unsafe(`SELECT 1 FROM ${tables.admission} WHERE tenant_id = 't2'`)).length,
			).toBe(0);
			expect(
				(await sql.unsafe(`SELECT 1 FROM ${tables.hierarchyTenant} WHERE tenant_id = 't2'`)).length,
			).toBe(0);
			expect(
				(
					await sql.unsafe(
						`SELECT 1 FROM ${tables.barrier} WHERE tenant_id = 't2' AND enrollment_lifecycle IS NOT NULL`,
					)
				).length,
			).toBe(0);
			expect((await sql.unsafe(`SELECT 1 FROM ${tables.inventory}`)).length).toBe(0);
		} finally {
			await sql.unsafe(`DROP SCHEMA IF EXISTS "${other}" CASCADE`);
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"an expired reaching grant on a would-be inheriting scope blocks activation",
	async () => {
		const { fixture, sql, relations, folderTable } = await setup();
		try {
			await member(sql, folderTable, "t1", "f1", "alice", "viewer", "2000-01-01T00:00:00Z");
			await enroll(fixture, sql, "t1");
			const store = engine(fixture, sql);
			expect(await store.inventoryBatch(input("t1", relations))).toEqual({
				status: "blocked",
				scope: { type: "folder", id: "f1" },
				subject: { type: "user", id: "alice" },
				role: "viewer",
			});
			expect(await store.activate(input("t1", relations))).toEqual({
				status: "inventory_incomplete",
			});
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"a clean inventory is resumable, registry-complete and switches once under the fence",
	async () => {
		const { fixture, sql, relations, folderTable } = await setup();
		try {
			// Only documents inherit here: `sharer` (folder:share) is then local to its folder, and document
			// grants have no inheriting type below them, so all four rows are clear. (With folders also
			// inheriting, folder:share would reach nested folders and block.)
			for (const [resource, subject] of [
				["f1", "a"],
				["f1", "b"],
				["f2", "c"],
			] as const)
				await member(sql, folderTable, "t1", resource, subject, "sharer");
			await member(
				sql,
				`${fixture.resource.sharingTablePrefix}_rolebook_member`,
				"t1",
				"d1",
				"d",
				"viewer",
			);
			// Another tenant's blocking row is not this tenant's inventory.
			await member(sql, folderTable, "t2", "f9", "x", "viewer");
			await enroll(fixture, sql, "t1");
			const store = engine(fixture, sql);
			const documentsOnly = { inheritingTypes: ["document"] };
			expect(await store.inventoryBatch(input("t1", relations))).toMatchObject({
				status: "blocked",
				role: "sharer",
			});
			// Incomplete registration (a bound family missing) is unavailable.
			await expect(store.inventoryBatch(input("t1", relations.slice(0, 1)))).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "policy_incompatible",
			});
			// A proposed inheriting type that is not enrolled is unavailable.
			await expect(
				store.inventoryBatch(input("t1", relations, { inheritingTypes: ["tenant_admin"] })),
			).rejects.toMatchObject({ reason: "policy_incompatible" });
			const results: string[] = [];
			for (let step = 0; step < 10; step += 1) {
				const result = await store.inventoryBatch(input("t1", relations, documentsOnly), 1);
				results.push(`${result.status}:${"rowsScanned" in result ? result.rowsScanned : ""}`);
				if (result.status !== "progress") break;
			}
			expect(results.at(-1)).toBe("complete:4");
			expect(results.length).toBeGreaterThanOrEqual(4);
			// A wrong epoch never activates; the right one does exactly once.
			await expect(
				store.activate(input("t1", relations, { ...documentsOnly, authorityEpoch: "epoch-2" })),
			).rejects.toMatchObject({ reason: "epoch_mismatch" });
			// The inventory is bound to its inheriting types: a different set is not admitted by it.
			expect(await store.activate(input("t1", relations))).toEqual({
				status: "inventory_incomplete",
			});
			expect(await store.activate(input("t1", relations, documentsOnly))).toMatchObject({
				status: "unlinked_resources",
			});
			await expect(
				createPostgresHierarchyStore({
					executor: executorFor(sql),
					bootstrap: fixture.bootstrap,
					profile: fixture.profile,
					policyStore: fixture.policyStore,
				}).activate(input("t1", relations, documentsOnly)),
			).rejects.toMatchObject({ reason: "profile_mismatch" });
			await sql.unsafe(
				`INSERT INTO ${fixture.tables.link}(tenant_id,resource_type,resource_id,parent_type,parent_id,subtree_height,link_revision) VALUES ('t1','folder','f1',NULL,NULL,1,1),('t1','folder','f2',NULL,NULL,0,1),('t1','document','d1','folder','f1',0,1)`,
			);
			const activated = await store.activate(input("t1", relations, documentsOnly));
			expect(activated).toMatchObject({ status: "activated" });
			const admission = await sql.unsafe(
				`SELECT state, inheriting_types, receipt_digest, lifecycle_generation::text AS lifecycle FROM ${tables.admission} WHERE tenant_id = 't1'`,
			);
			expect([...admission]).toEqual([
				{
					state: "active",
					inheriting_types: '["document"]',
					receipt_digest: activated.status === "activated" ? activated.receiptDigest : "",
					lifecycle: activated.status === "activated" ? activated.lifecycleGeneration : "",
				},
			]);
			await expect(store.activate(input("t1", relations, documentsOnly))).rejects.toMatchObject({
				reason: "lifecycle_mismatch",
			});
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"a policy pair change between inventory and switch refuses activation",
	async () => {
		const { fixture, sql, relations } = await setup();
		try {
			await enroll(fixture, sql, "t1");
			const store = engine(fixture, sql);
			expect(await store.inventoryBatch(input("t1", relations))).toMatchObject({
				status: "complete",
			});
			// A custom-role writer (T X) advances the tenant-role revision.
			await sql.unsafe(
				`INSERT INTO rolebook_tenant_role_revision (tenant_id, revision) VALUES ('t1', 1)`,
			);
			await expect(store.activate(input("t1", relations))).rejects.toMatchObject({
				reason: "policy_incompatible",
			});
			// Re-running under the new pair restarts the inventory before the switch is possible.
			const next = input("t1", relations, {
				expectedPolicy: { generation: "0", tenantRolesRevision: "1" },
			});
			expect(await store.activate(next)).toEqual({ status: "inventory_incomplete" });
			expect(await store.inventoryBatch(next)).toMatchObject({ status: "complete" });
			expect(await store.activate(next)).toMatchObject({ status: "activated" });
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"a family mislabeled as another resource type is refused against the persisted registry",
	async () => {
		const { fixture, sql, relations, folderTable } = await setup();
		try {
			await member(sql, folderTable, "t1", "f1", "alice", "viewer");
			await enroll(fixture, sql, "t1");
			const store = engine(fixture, sql);
			// Claiming the folder family is a "document" family would classify its reaching grant as clear.
			const mislabeled = relations.map((relation) => ({ ...relation, resourceType: "document" }));
			await expect(store.inventoryBatch(input("t1", mislabeled))).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "policy_incompatible",
			});
			expect(await store.inventoryBatch(input("t1", relations))).toMatchObject({
				status: "blocked",
			});
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"the inventory is bound to the actual runtime policy and configuration, not generation strings",
	async () => {
		const { fixture, sql, relations } = await setup();
		try {
			await enroll(fixture, sql, "t1");
			const store = engine(fixture, sql);
			expect(await store.inventoryBatch(input("t1", relations))).toMatchObject({
				status: "complete",
			});
			// Same generation strings, different runtime configuration content: not admitted.
			const changed = input("t1", relations, {
				configurations: (type: string) =>
					type === "folder"
						? {
								memberRoles: { viewer: "folder_viewer", sharer: "folder_viewer" },
								ownershipRole: "folder_owner",
							}
						: configurations(type),
			});
			expect(await store.activate(changed)).toEqual({ status: "inventory_incomplete" });
			// Same generation strings, different policy content: not admitted either.
			const raw = JSON.parse(JSON.stringify(policy)) as {
				roles: Record<string, { rules: unknown[] }>;
			};
			raw.roles.folder_sharer = { ...raw.roles.folder_sharer, rules: [] } as { rules: unknown[] };
			const otherPolicy = definePolicy(raw as unknown as Parameters<typeof definePolicy>[0]);
			expect(await store.activate(input("t1", relations, { policy: otherPolicy }))).toEqual({
				status: "inventory_incomplete",
			});
			expect(await store.activate(input("t1", relations))).toMatchObject({ status: "activated" });
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"inherited read at one read point: stored chain, chain-scope memberships, runtime issuer binding, no writer locks",
	async () => {
		const { fixture, sql, relations, folderTable } = await setup();
		const holder = new Bun.SQL({ url: postgresTestUrl as string, max: 1 }) as unknown as BunSql;
		try {
			// C0-3 (store-proof classification): this suite's compatible `policy` is ACTIVE before
			// enrollment and the first structure call; enrollment/activation bind its persisted pointer.
			const pointer = await activateBaselinePolicy(executorFor(sql), fixture.policyStore, policy);
			expect(pointer.generation).toBe("1");
			await enroll(fixture, sql, "t1", pointer.generation);
			const store = engine(fixture, sql);
			const documentsOnly = input("t1", relations, {
				inheritingTypes: ["document", "folder"],
				expectedPolicy: { generation: pointer.generation, tenantRolesRevision: "0" },
			});
			expect(await store.inventoryBatch(documentsOnly)).toMatchObject({ status: "complete" });
			expect(await store.activate(documentsOnly)).toMatchObject({ status: "activated" });
			const active = { authorityEpoch: "epoch-1", states: ["active"] as const };
			for (const [target, parent] of [
				[{ type: "folder", id: "f0" }, null],
				[
					{ type: "folder", id: "f1" },
					{ type: "folder", id: "f0" },
				],
				[
					{ type: "document", id: "d1" },
					{ type: "folder", id: "f1" },
				],
			] as const)
				await store.structure(graph, "t1", active, { kind: "create", target, parent });
			// TEST SETUP (C1 direct SQL; the enrolled membership writer is not built yet): a live and an
			// expired ancestor grant, and a row on an unrelated folder that must not be read.
			// TEST SETUP: every ancestor's resource exists (application row and Sharing owner row), as
			// the public structure commands guarantee; the inherited read proves it per link.
			const ownerTable = folderTable.replace(/_rolebook_member$/, "_rolebook_owner");
			for (const id of ["f0", "f1"]) {
				await sql.unsafe(
					"INSERT INTO folder (workspace_id, id, version) VALUES ('t1', $1, 'v1') ON CONFLICT DO NOTHING",
					[id],
				);
				await sql.unsafe(
					`INSERT INTO "${ownerTable}" (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES ('t1', $1, 'user', 'owner', now(), 'user', 'owner', gen_random_uuid())`,
					[id],
				);
			}
			await member(sql, folderTable, "t1", "f0", "alice", "viewer");
			await member(sql, folderTable, "t1", "f1", "bob", "viewer", "2000-01-01T00:00:00Z");
			await member(sql, folderTable, "t1", "f9", "carol", "viewer");
			const runtimeIdentity = runtimeTenantIdentity({
				policyStoreId: JSON.stringify([fixture.schema, "rolebook"]),
				generation: pointer.generation,
				digest: pointer.digest ?? null,
				tenantRolesRevision: "0",
				controlProfileId: fixture.tables.profileId,
				catalogGeneration: "1",
			});
			const read = (overrides: Partial<InheritedReadInput> = {}) =>
				store.readInherited({
					tenantId: "t1",
					authorityEpoch: "epoch-1",
					target: { type: "document", id: "d1" },
					graph,
					configurationGeneration: "config-1",
					// TEST DOUBLE (engine-level internal read): a fixed complete-local answer for alice. The
					// owning public path resolves the real local projection (hierarchy-public-reads suite).
					identity: async (evaluatedAt: string) =>
						captureLocalIdentity(
							{
								principal: {
									eligible: true,
									subject: { type: "user", id: "alice" },
									tenantScope: { type: "tenant", id: "t1" },
									assignments: [],
									authorizationFacts: [
										{
											type: "test-local-projection",
											tenantId: "t1",
											subject: { type: "user", id: "alice" },
											values: { revision: "1" },
										},
									],
								},
								authority: "complete-local-projection",
								expiryDependencies: [],
								revisions: [{ domain: "identityProjection", scope: "test", revision: "1" }],
							},
							"t1",
							{ type: "user", id: "alice" },
							evaluatedAt,
						),
					runtime: {
						policyIssuer: runtimeIdentity.policyStoreId,
						activeGeneration: runtimeIdentity.activeGeneration,
						activeDigest: runtimeIdentity.activeDigest,
						tenantRolesRevision: runtimeIdentity.tenantRolesRevision,
					},
					...overrides,
				});
			// Writers' locks held elsewhere (EXCLUSIVE) never block the read: it takes none.
			const held = deferred();
			const done = deferred();
			const holding = holder.begin(async (tx) => {
				for (const table of [
					tables.admission,
					tables.link,
					tables.barrier,
					// The bootstrap row is proved in the read's snapshot WITHOUT a lock.
					`${fixture.schema}.tenant_admin`,
					`${fixture.schema}.${folderTable}`,
				])
					await tx.unsafe(`LOCK TABLE ${qualifiedIdentifier(table)} IN EXCLUSIVE MODE`);
				held.resolve();
				await done.promise;
			});
			await held.promise;
			let result: Awaited<ReturnType<typeof read>>;
			try {
				result = await read();
			} finally {
				done.resolve();
				await holding;
			}
			expect(result.snapshot.chain.map((link) => link.ref.id)).toEqual(["d1", "f1", "f0"]);
			expect(
				result.snapshot.memberships.map((m) => `${m.scope.id}:${m.subject.id}`).sort(),
				// Only the ACTOR's exact principal rows are selected (bob's expired row is another principal).
			).toEqual(["f0:alice"]);
			expect(result.readPoint.policyIdentity).toEqual(runtimeIdentity);
			const projected = projectInheritedResource({
				readPoint: result.readPoint,
				snapshot: result.snapshot,
				configurations,
				principals: [{ type: "user", id: "alice" }],
				subject: { type: "user", id: "alice" },
				identityAssignments: [],
			});
			expect(projected).toMatchObject({ status: "ok" });
			if (projected.status === "ok")
				expect(projected.assignments).toContainEqual(
					expect.objectContaining({
						role: "folder_viewer",
						scope: { resource: { type: "folder", id: "f0" }, appliesTo: "descendants" },
					}),
				);
			// Compiled-runtime issuer binding: another issuer (same numbers) or a stale runtime refuses.
			await expect(
				read({
					runtime: {
						policyIssuer: JSON.stringify(["other", "rolebook"]),
						activeGeneration: "0",
						activeDigest: "none",
						tenantRolesRevision: "0",
					},
				}),
			).rejects.toMatchObject({ reason: "policy_profile_mismatch" });
			// Closure F7: derived from the PERSISTED identity of the successful read above; ONLY
			// `tenantRolesRevision` differs (to another valid decimal), so this negative proves that single
			// comparison (the issuer, generation and digest stay the persisted ones).
			const persisted = {
				policyIssuer: runtimeIdentity.policyStoreId,
				activeGeneration: runtimeIdentity.activeGeneration,
				activeDigest: runtimeIdentity.activeDigest,
				tenantRolesRevision: runtimeIdentity.tenantRolesRevision,
			};
			const otherDecimal = (value: string) => (value === "0" ? "1" : "0");
			await expect(
				read({
					runtime: {
						...persisted,
						tenantRolesRevision: otherDecimal(persisted.tenantRolesRevision),
					},
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "policy_incompatible" });
			expect(() =>
				runtimeTenantIdentity({
					policyStoreId: undefined,
					generation: "0",
					digest: null,
					tenantRolesRevision: "0",
					controlProfileId: fixture.tables.profileId,
					catalogGeneration: "1",
				}),
			).toThrow("policy_profile_mismatch");
			await expect(read({ authorityEpoch: "epoch-2" })).rejects.toMatchObject({
				reason: "epoch_mismatch",
			});
			await expect(read({ target: { type: "document", id: "missing" } })).rejects.toMatchObject({
				reason: "not_enrolled",
			});
			// Read metadata v2 carries the bootstrap witness and the CURRENT A membership revision.
			expect(result.metadata.hierarchy.bootstrap).toEqual({
				type: "tenant_admin",
				id: "admin",
				incarnation: "1",
				version: "v1",
				descriptorDigest: fixture.bootstrap.descriptorDigest,
			});
			expect(result.metadata.hierarchy.membershipRevision).toBe("0");
			expect(result.metadata.hierarchy.principalGenerations).toEqual([
				{ type: "user", id: "alice", generation: "0" },
			]);
			// Supplement §1 row proof in the read's own snapshot: replaced incarnation, deleted row.
			await sql.unsafe("UPDATE tenant_admin SET incarnation = '2' WHERE workspace_id = 't1'");
			await expect(read()).rejects.toMatchObject({ reason: "corrupt" });
			await sql.unsafe("DELETE FROM tenant_admin WHERE workspace_id = 't1'");
			await expect(read()).rejects.toMatchObject({ reason: "corrupt" });
			await fixture.seedBootstrap("t1", "1");
			expect((await read()).snapshot.chain.length).toBe(3);
			// The tenant is never quarantined by a bootstrap fault (no structural walk confirmation).
			expect(
				(await sql.unsafe(`SELECT state FROM ${tables.admission} WHERE tenant_id = 't1'`))[0],
			).toEqual({ state: "active" });
		} finally {
			await holder.close();
			await fixture.close();
		}
	},
	60_000,
);

function bootstrapDescriptor(fixture: HierarchyFixture, overrides: Record<string, unknown> = {}) {
	return {
		resourceType: "tenant_admin",
		schema: fixture.schema,
		table: "tenant_admin",
		tenantColumn: "workspace_id",
		idColumn: "id",
		versionColumn: "version",
		incarnationColumn: "incarnation",
		...overrides,
	};
}

postgresTest(
	"supplement §1: unbound (NULL) and mismatched bootstrap digests never activate; nullability binds",
	async () => {
		const { fixture, sql, relations } = await setup();
		try {
			await sql.unsafe("ALTER TABLE tenant_admin ADD COLUMN label text");
			// 1. An admission enrolled without the provider persists NULL and can never activate.
			await fixture.seedBootstrap("t-null", "1");
			await createPostgresHierarchyStore({
				executor: executorFor(sql),
				profile: fixture.profile,
				policyStore: fixture.policyStore,
			}).enroll(graph, {
				tenantId: "t-null",
				authorityEpoch: "epoch-1",
				configurationGeneration: "config-1",
				policyGeneration: "0",
				tenantRolesRevision: "0",
				enrolledTypes: ["document", "folder"],
				bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
			});
			expect(
				(
					await sql.unsafe(
						`SELECT bootstrap_descriptor_digest FROM ${tables.admission} WHERE tenant_id = 't-null'`,
					)
				)[0],
			).toEqual({ bootstrap_descriptor_digest: null });
			const store = engine(fixture, sql);
			expect(await store.inventoryBatch(input("t-null", relations))).toMatchObject({
				status: "complete",
			});
			await expect(store.activate(input("t-null", relations))).rejects.toMatchObject({
				reason: "profile_mismatch",
			});
			// 2. Nullability-only descriptor difference: a different digest, never interchangeable.
			const withLabel = (nullable: boolean) =>
				createPostgresBootstrapIntegrity({
					profile: fixture.profile,
					policyStore: fixture.policyStore,
					descriptor: bootstrapDescriptor(fixture, {
						fields: [{ field: "label", column: "label", codec: "text", nullable }],
					}),
				});
			const strict = withLabel(false);
			const lenient = withLabel(true);
			expect(strict.descriptorDigest).not.toBe(lenient.descriptorDigest);
			// Omitted nullable normalizes to false: one digest for semantically identical inputs.
			expect(
				createPostgresBootstrapIntegrity({
					profile: fixture.profile,
					policyStore: fixture.policyStore,
					descriptor: bootstrapDescriptor(fixture, {
						fields: [{ field: "label", column: "label", codec: "text" }],
					}),
				}).descriptorDigest,
			).toBe(strict.descriptorDigest);
			const storeWith = (bootstrap: ReturnType<typeof withLabel>) =>
				createPostgresHierarchyStore({
					resources: [fixture.resource, fixture.folderResource],
					executor: executorFor(sql),
					profile: fixture.profile,
					policyStore: fixture.policyStore,
					bootstrap,
				});
			await fixture.seedBootstrap("t-nul", "1");
			await sql.unsafe("UPDATE tenant_admin SET label = 'x' WHERE workspace_id = 't-nul'");
			await storeWith(lenient).enroll(graph, {
				tenantId: "t-nul",
				authorityEpoch: "epoch-1",
				configurationGeneration: "config-1",
				policyGeneration: "0",
				tenantRolesRevision: "0",
				enrolledTypes: ["document", "folder"],
				bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
			});
			expect(await storeWith(strict).inventoryBatch(input("t-nul", relations))).toMatchObject({
				status: "complete",
			});
			await expect(storeWith(strict).activate(input("t-nul", relations))).rejects.toMatchObject({
				reason: "profile_mismatch",
			});
			// The persisted digest is write-once.
			await expect(
				(async () => {
					await sql.unsafe(
						`UPDATE ${tables.admission} SET bootstrap_descriptor_digest = $1 WHERE tenant_id = 't-nul'`,
						[strict.descriptorDigest],
					);
				})(),
			).rejects.toThrow("immutable");
			expect(await storeWith(lenient).activate(input("t-nul", relations))).toMatchObject({
				status: "activated",
			});
			const [row] = await sql.unsafe(
				`SELECT bootstrap_descriptor_digest, receipt_bootstrap_digest FROM ${tables.admission} WHERE tenant_id = 't-nul'`,
			);
			expect(row).toEqual({
				bootstrap_descriptor_digest: lenient.descriptorDigest,
				receipt_bootstrap_digest: lenient.descriptorDigest,
			});
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"supplement §1 / W4: a view, a registered resource relation or a Sharing relation is never the bootstrap",
	async () => {
		const { fixture, sql } = await setup();
		try {
			await sql.unsafe("CREATE VIEW admin_view AS SELECT * FROM tenant_admin");
			await sql.unsafe(
				"CREATE TABLE folder_alias (workspace_id text, id text, version text, incarnation text)",
			);
			const enrollWith = (table: string, tenantId: string) =>
				createPostgresHierarchyStore({
					resources: [fixture.resource, fixture.folderResource],
					executor: executorFor(sql),
					profile: fixture.profile,
					policyStore: fixture.policyStore,
					bootstrap: createPostgresBootstrapIntegrity({
						profile: fixture.profile,
						policyStore: fixture.policyStore,
						descriptor: bootstrapDescriptor(fixture, { table }),
					}),
				}).enroll(graph, {
					tenantId,
					authorityEpoch: "epoch-1",
					configurationGeneration: "config-1",
					policyGeneration: "0",
					tenantRolesRevision: "0",
					enrolledTypes: ["document", "folder"],
					bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
				});
			await fixture.seedBootstrap("tv", "1");
			// The registered resource relations (no adapter bound to this provider: the persisted
			// registry alone proves them) and a Sharing relation of a registered family.
			for (const [table, tenant] of [
				["admin_view", "tv"],
				["folder", "tf"],
				["project", "tp"],
				[`${fixture.folderResource.sharingTablePrefix}_rolebook_owner`, "ts"],
				[`${fixture.folderResource.sharingTablePrefix}_rolebook_member`, "tm"],
				[`${fixture.resource.sharingTablePrefix}_rolebook_invitation`, "ti"],
				[`${fixture.resource.sharingTablePrefix}_rolebook_idempotency`, "tq"],
				[`${fixture.resource.sharingTablePrefix}_rolebook_audit`, "ta2"],
				[`${fixture.resource.sharingTablePrefix}_rolebook_lifecycle`, "tl"],
				["rolebook_sharing_descriptor_binding", "tb"],
				["rolebook_policy_header", "th"],
				["rolebook_policy_catalog", "tc"],
				["rolebook_policy_active", "tp2"],
			] as const)
				await expect(enrollWith(table, tenant)).rejects.toMatchObject({
					reason: "profile_mismatch",
				});
			// Nothing was enrolled by any refused attempt.
			expect(
				(await sql.unsafe(`SELECT tenant_id FROM ${tables.admission} ORDER BY 1`)).length,
			).toBe(0);
			// A plain distinct ordinary table is accepted.
			await sql.unsafe("INSERT INTO folder_alias VALUES ('ta', 'admin', 'v1', '1')");
			expect(await enrollWith("folder_alias", "ta")).toMatchObject({ status: "enrolled" });
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"bootstrap provider: invalid options refuse; enrollment decodes the actual row by codec (null, wrong type, unsafe integer ⇒ corrupt, nothing enrolled); a non-schema statement error stays the server's",
	async () => {
		const { fixture, sql } = await setup();
		try {
			// A non-object options value never yields a provider.
			for (const options of [undefined, null, 42, "options"])
				expect(() => createPostgresBootstrapIntegrity(options as never)).toThrow(
					"Invalid hierarchy bootstrap descriptor",
				);
			await sql.unsafe(
				"ALTER TABLE tenant_admin ADD COLUMN label text, ADD COLUMN note text, ADD COLUMN active boolean, ADD COLUMN seats bigint, ADD COLUMN code integer",
			);
			const provider = (fields: readonly Record<string, unknown>[]) =>
				createPostgresBootstrapIntegrity({
					profile: fixture.profile,
					policyStore: fixture.policyStore,
					descriptor: bootstrapDescriptor(fixture, { fields }),
				});
			const fields = [
				{ field: "label", column: "label", codec: "text" },
				{ field: "note", column: "note", codec: "text", nullable: true },
				{ field: "active", column: "active", codec: "boolean" },
				{ field: "seats", column: "seats", codec: "safe-integer" },
				{ field: "code", column: "code", codec: "safe-integer" },
			];
			const enrollWith = (bootstrap: ReturnType<typeof provider>, tenantId: string) =>
				createPostgresHierarchyStore({
					resources: [fixture.resource, fixture.folderResource],
					executor: executorFor(sql),
					profile: fixture.profile,
					policyStore: fixture.policyStore,
					bootstrap,
				}).enroll(graph, {
					tenantId,
					authorityEpoch: "epoch-1",
					configurationGeneration: "config-1",
					policyGeneration: "0",
					tenantRolesRevision: "0",
					enrolledTypes: ["document", "folder"],
					bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
				});
			const seed = async (tenantId: string, row: readonly (string | number | boolean | null)[]) => {
				await fixture.seedBootstrap(tenantId, "1");
				await sql.unsafe(
					"UPDATE tenant_admin SET label = $2, note = $3, active = $4, seats = $5::bigint, code = $6 WHERE workspace_id = $1",
					[tenantId, ...row],
				);
			};
			const enrolled = async (tenantId: string) =>
				(
					await sql.unsafe(`SELECT tenant_id FROM ${tables.admission} WHERE tenant_id = $1`, [
						tenantId,
					])
				).length;
			// Each malformed row value: the actual row cannot be decoded, so the bootstrap is not proven.
			const refused: [
				string,
				ReturnType<typeof provider>,
				readonly (string | number | boolean | null)[],
			][] = [
				// NULL in a non-nullable text field.
				["b-null", provider(fields), [null, null, true, "1", 1]],
				// A safe-integer field holding a bigint beyond 2^53.
				["b-unsafe", provider(fields), ["l", null, true, "9007199254740993", 1]],
				// A boolean codec over a text column (the value is a string).
				[
					"b-bool",
					provider([{ field: "label", column: "label", codec: "boolean" }]),
					["true", null, true, "1", 1],
				],
				// A text codec over an integer column (the value is a number).
				[
					"b-text",
					provider([{ field: "code", column: "code", codec: "text" }]),
					["l", null, true, "1", 7],
				],
			];
			for (const [tenantId, bootstrap, row] of refused) {
				await seed(tenantId, row);
				await expect(enrollWith(bootstrap, tenantId)).rejects.toMatchObject({
					code: "HIERARCHY_UNAVAILABLE",
					reason: "corrupt",
				});
				expect({ tenantId, enrolled: await enrolled(tenantId) }).toEqual({ tenantId, enrolled: 0 });
			}
			// The same descriptor accepts a valid row: a nullable NULL, text, boolean, and both a
			// bigint (decimal text) and an integer (number) safe integer.
			await seed("b-ok", ["l", null, false, "9007199254740991", -3]);
			expect(await enrollWith(provider(fields), "b-ok")).toMatchObject({ status: "enrolled" });
			expect(await enrolled("b-ok")).toBe(1);
			// A statement error that is not a schema mismatch (42703/42P01) is never re-labelled
			// profile_mismatch: the server's own error propagates and nothing is enrolled.
			await seed("b-denied", ["l", null, true, "1", 1]);
			await sql.unsafe("REVOKE SELECT ON tenant_admin FROM CURRENT_USER");
			const denied = await enrollWith(provider(fields), "b-denied").catch((error) => error);
			expect(denied).toMatchObject({ code: "42501" });
			expect(denied).not.toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
			await sql.unsafe("GRANT SELECT ON tenant_admin TO CURRENT_USER");
			expect(await enrolled("b-denied")).toBe(0);
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest("bootstrap provider: nested options are captured once (getter flip)", async () => {
	const { fixture } = await setup();
	try {
		let reads = 0;
		const flipping = {
			get policyStore() {
				reads += 1;
				return reads === 1
					? { schema: fixture.schema, tablePrefix: "rolebook" }
					: { schema: "other_schema", tablePrefix: "other" };
			},
			profile: fixture.profile,
			descriptor: bootstrapDescriptor(fixture),
		};
		const provider = createPostgresBootstrapIntegrity(flipping as never);
		expect(reads).toBe(1);
		expect(provider.policyStoreId).toBe(JSON.stringify([fixture.schema, "rolebook"]));
		expect(provider.descriptorDigest).toBe(fixture.bootstrap.descriptorDigest);
		let schemaReads = 0;
		const store = {
			get schema() {
				schemaReads += 1;
				return schemaReads === 1 ? fixture.schema : "other_schema";
			},
			tablePrefix: "rolebook",
		};
		const coherent = createPostgresBootstrapIntegrity({
			profile: fixture.profile,
			policyStore: store,
			descriptor: bootstrapDescriptor(fixture),
		});
		expect(schemaReads).toBe(1);
		expect(coherent.descriptorDigest).toBe(fixture.bootstrap.descriptorDigest);
	} finally {
		await fixture.close();
	}
});

postgresTest(
	"supplement items 2/4/5: digest guard survives reruns; activation proves the row; typed schema faults",
	async () => {
		const { fixture, sql, relations } = await setup();
		try {
			await enroll(fixture, sql, "t1");
			const store = engine(fixture, sql);
			expect(await store.inventoryBatch(input("t1", relations))).toMatchObject({
				status: "complete",
			});
			// 4. Activation proves the ACTUAL row at R: deleted / replaced ⇒ corrupt, A stays building.
			await sql.unsafe("DELETE FROM tenant_admin WHERE workspace_id = 't1'");
			await expect(store.activate(input("t1", relations))).rejects.toMatchObject({
				reason: "corrupt",
			});
			await fixture.seedBootstrap("t1", "2");
			await expect(store.activate(input("t1", relations))).rejects.toMatchObject({
				reason: "corrupt",
			});
			expect(
				(
					await sql.unsafe(
						`SELECT state, receipt_digest FROM ${tables.admission} WHERE tenant_id = 't1'`,
					)
				)[0],
			).toEqual({ state: "building", receipt_digest: null });
			await fixture.seedBootstrap("t1", "1");
			expect(await store.activate(input("t1", relations))).toMatchObject({ status: "activated" });
			// 2. Rerun EVERY control migration (incl. the base issuer guard): digest stays immutable
			// while permitted updates still succeed.
			for (const descriptor of [fixture.resource, fixture.folderResource])
				for (const migration of createResourceSharingMigrations(descriptor))
					await sql.unsafe(migration.sql);
			await expect(
				(async () => {
					await sql.unsafe(
						`UPDATE ${tables.admission} SET bootstrap_descriptor_digest = NULL WHERE tenant_id = 't1'`,
					);
				})(),
			).rejects.toThrow("immutable");
			await sql.unsafe(
				`UPDATE ${tables.admission} SET membership_revision = membership_revision WHERE tenant_id = 't1'`,
			);
			// 5. A descriptor column the bootstrap table lacks (42703) is typed, not a raw driver error.
			await fixture.seedBootstrap("t5", "1");
			await expect(
				createPostgresHierarchyStore({
					resources: [fixture.resource, fixture.folderResource],
					executor: executorFor(sql),
					profile: fixture.profile,
					policyStore: fixture.policyStore,
					bootstrap: createPostgresBootstrapIntegrity({
						profile: fixture.profile,
						policyStore: fixture.policyStore,
						descriptor: bootstrapDescriptor(fixture, { incarnationColumn: "missing_column" }),
					}),
				}).enroll(graph, {
					tenantId: "t5",
					authorityEpoch: "epoch-1",
					configurationGeneration: "config-1",
					policyGeneration: "0",
					tenantRolesRevision: "0",
					enrolledTypes: ["document", "folder"],
					bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
				}),
			).rejects.toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "profile_mismatch" });
			// An admission relation not migrated for this release (42703) is typed too.
			await sql.unsafe(`ALTER TABLE ${tables.admission} DROP COLUMN receipt_bootstrap_digest`);
			await expect(store.inventoryBatch(input("t1", relations))).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "profile_mismatch",
			});
		} finally {
			await fixture.close();
		}
	},
	60_000,
);

postgresTest(
	"supplement item 1: the local identity projection relation can never be the bootstrap",
	async () => {
		const { fixture, sql } = await setup();
		try {
			await sql.unsafe(`CREATE TABLE identity_projection (tenant_id text NOT NULL, subject_type text NOT NULL,
  id text NOT NULL, revision text NOT NULL, incarnation text NOT NULL, PRIMARY KEY (tenant_id, subject_type, id))`);
			const projection = createPostgresLocalIdentityProjection({
				table: [fixture.schema, "identity_projection"],
			});
			const aliasing = createPostgresBootstrapIntegrity({
				profile: fixture.profile,
				policyStore: fixture.policyStore,
				descriptor: bootstrapDescriptor(fixture, {
					table: "identity_projection",
					tenantColumn: "tenant_id",
					versionColumn: "revision",
				}),
			});
			const relation = postgresLocalProjectionRelation(projection.identity);
			expect(relation).toBeDefined();
			// Static layer: the exact qualified spelling is refused at binding.
			expect(() =>
				bindPostgresBootstrapRelations(aliasing, fixture.tables.profileId, [relation as string]),
			).toThrow("distinct, non-Sharing table");
			// Physical layer: another spelling of the SAME relation passes the static check and is
			// refused by the transaction's OID comparison.
			bindPostgresBootstrapRelations(aliasing, fixture.tables.profileId, [
				`${fixture.schema}.identity_projection`,
			]);
			await expect(
				withSerializableRetry(executorFor(sql), (tx) =>
					provePostgresBootstrapRelation(aliasing, tx),
				),
			).rejects.toMatchObject({ reason: "profile_mismatch" });
			// The fixture's distinct ordinary table is still accepted.
			await withSerializableRetry(executorFor(sql), (tx) =>
				provePostgresBootstrapRelation(fixture.bootstrap, tx),
			);
		} finally {
			await fixture.close();
		}
	},
);

postgresTest("bootstrap provider: the profile object is captured once (getter flip)", async () => {
	const { fixture } = await setup();
	try {
		let reads = 0;
		const options = {
			get profile() {
				reads += 1;
				return reads === 1 ? fixture.profile : { schema: "other_schema", prefix: "other" };
			},
			policyStore: fixture.policyStore,
			descriptor: bootstrapDescriptor(fixture),
		};
		const provider = createPostgresBootstrapIntegrity(options as never);
		expect(reads).toBe(1);
		expect(provider.profileId).toBe(fixture.tables.profileId);
		expect(provider.descriptorDigest).toBe(fixture.bootstrap.descriptorDigest);
	} finally {
		await fixture.close();
	}
});
// Epoch rotation requires a deployed control facade. Its corpus case exercises both
// store and control activation in the control integration suite.
for (const vector of corpus.cases.filter(({ change }) => change !== "rotate-epoch"))
	postgresTest(
		`receipt-bound admission: ${vector.change}`,
		async () => {
			const { fixture, sql, relations, folderTable } = await setup();
			try {
				const store = engine(fixture, sql);
				const run = (statement: string) => sql.unsafe(statement);
				const prepare = (tenant: string) => enroll(fixture, sql, tenant);
				const options = (tenant: string, overrides: Partial<ActivationInput>) =>
					input(tenant, relations, overrides);
				const { change, admitted } = vector;
				const { before, after } = readmissionPolicies(policy, change);
				const prior = options("prior", before);
				const candidate = options("prior", after);
				const activateBaseline = async (tenant: string, settings: Partial<ActivationInput>) => {
					await prepare(tenant);
					const args = options(tenant, settings);
					expect(await store.inventoryBatch(args)).toMatchObject({ status: "complete" });
					expect(await store.activate(args)).toMatchObject({ status: "activated" });
				};
				if (change === "legacy-baseline") {
					await prepare("prior");
					const [header] = await run(`SELECT * FROM ${tables.admission} WHERE tenant_id='prior'`);
					if (!header) throw new Error("Missing enrolled header");
					const digest = legacyReceiptDigest(header, prior, fixture.bootstrap.descriptorDigest);
					await run(`UPDATE ${tables.barrier} SET revision=revision+1 WHERE tenant_id='prior'`);
					await run(`UPDATE ${tables.admission} SET state='active',receipt_digest='${digest}',inheriting_types=enrolled_types,
						lifecycle_generation=lifecycle_generation+1 WHERE tenant_id='prior'`);
					await run(
						`UPDATE ${tables.admission} SET receipt_bootstrap_digest=bootstrap_descriptor_digest WHERE tenant_id='prior'`,
					);
					expect(
						await run(`SELECT * FROM ${tables.authoritySemantics} WHERE tenant_id='prior'`),
					).toHaveLength(0);
				} else await activateBaseline("prior", before);
				await run(
					`UPDATE ${tables.admission} SET state='building',receipt_digest=NULL WHERE tenant_id='prior'`,
				);
				await run(
					`UPDATE ${tables.admission} SET receipt_bootstrap_digest=NULL WHERE tenant_id='prior'`,
				);
				await member(
					sql,
					folderTable,
					"prior",
					"root",
					"reader",
					"viewer",
					change === "expired-reaching-grant" ? "2000-01-01T00:00:00Z" : null,
				);
				await sql.unsafe(
					`INSERT INTO ${fixture.tables.link}(tenant_id,resource_type,resource_id,parent_type,parent_id,subtree_height,link_revision) VALUES ('prior','folder','root',NULL,NULL,0,1)`,
				);
				if (
					change === "management-after-inventory" ||
					change === "swap-receipt-semantics" ||
					change === "stale-writer"
				) {
					expect(await store.inventoryBatch(prior)).toMatchObject({ status: "complete" });
				}
				if (change === "swap-receipt-semantics") {
					await activateBaseline("other", after);
					await run(
						`UPDATE ${tables.authoritySemantics} SET (semantics_json,semantics_digest)=(SELECT semantics_json,semantics_digest FROM ${tables.authoritySemantics} WHERE tenant_id='other') WHERE tenant_id='prior'`,
					);
				}
				if (change === "stale-writer")
					await run(
						`UPDATE ${tables.admission} SET membership_revision=membership_revision+1 WHERE tenant_id='prior'`,
					);
				const link = () =>
					run(
						`SELECT last_admitted_lifecycle_generation,last_admitted_receipt_digest FROM ${tables.admission} WHERE tenant_id='prior'`,
					);
				const previous = await link();
				if (change === "restored-counter") {
					const records = () =>
						run(`SELECT * FROM ${tables.authoritySemantics} WHERE tenant_id='prior'`);
					const original = await records();
					// Complete a second generation, then restore the building header and counter
					// from the first generation while retaining the second persisted receipt.
					expect(await store.inventoryBatch(candidate)).toMatchObject({ status: "complete" });
					const second = await store.activate(candidate);
					if (second.status !== "activated") throw new Error("Missing second receipt");
					const persisted = await records();
					const first = original[0];
					if (!first) throw new Error("Missing first activation");
					await run(`UPDATE ${tables.admission} SET state='building',receipt_digest=NULL,
						lifecycle_generation=${Number(first.lifecycle_generation)},last_admitted_lifecycle_generation=${Number(first.lifecycle_generation)},
						last_admitted_receipt_digest='${first.receipt_digest}' WHERE tenant_id='prior'`);
					expect(await store.inventoryBatch(candidate)).toMatchObject({ status: "complete" });
					await run(
						`UPDATE ${tables.barrier} SET revision=${Number(second.lifecycleGeneration) - 1} WHERE tenant_id='prior'`,
					);
					await expect(store.activate(candidate)).rejects.toMatchObject({
						reason: "lifecycle_mismatch",
					});
					expect(await link()).toEqual(previous);
					expect(await records()).toEqual(persisted);
					return;
				}
				if (change !== "management-after-inventory" && change !== "stale-writer") {
					expect(await store.inventoryBatch(candidate)).toMatchObject({
						status: admitted ? "complete" : "blocked",
					});
				}
				expect(await store.activate(candidate)).toMatchObject({
					status: admitted ? "activated" : "inventory_incomplete",
				});
				if (admitted) expect(await link()).not.toEqual(previous);
				else expect(await link()).toEqual(previous);
			} finally {
				await fixture.close();
			}
		},
		60000,
	);

postgresTest("a drifted receipt-bound semantics table refuses migration", async () => {
	const { fixture, sql } = await setup();
	try {
		await sql.unsafe(`ALTER TABLE ${tables.authoritySemantics} ADD COLUMN extra text`);
		const migration = createHierarchyControlMigrations(fixture.profile).find((m) =>
			m.sql.includes("incompatible hierarchy authority semantics table"),
		);
		if (!migration) throw new Error("Missing semantics migration");
		expect(await sql.unsafe(migration.sql).catch((e: unknown) => String(e))).toContain(
			"incompatible hierarchy authority semantics table",
		);
	} finally {
		await fixture.close();
	}
});
