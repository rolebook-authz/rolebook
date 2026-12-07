/**
 * Nested graph facade on the public default SQLite worker (`createBunSqliteQueryExecutor`).
 * The descriptor, policy and control identity come from the bound bootstrap provider, the qualified
 * policy store and the local projection. Confirmation is a fresh adapter-owned transaction.
 */
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalPolicyJson, definePolicy, type ResourceRef } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	HierarchyUnavailableError,
	policyDigest,
	type PolicyStore,
} from "@rolebook/sharing";
import {
	bindHierarchyCommandConfiguration,
	defineGroupGraphCommands,
	hierarchyCommandConfigurationGeneration,
	requireTenantPolicyIdentity,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	confirmSqliteGroupGraphIntegrity,
	createSqliteGroupGraphFacade,
} from "../src/group-graph-commands.js";
import { createSqliteBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import {
	createSqliteHierarchyControl,
	sqliteHierarchyControlOperations,
} from "../src/hierarchy-control.js";
import { configureSqliteAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import { hierarchyControlTables, sqliteHierarchySession } from "../src/hierarchy-store.js";
import {
	createResourceSharingMigrations,
	createPolicyStoreMigrations,
	createSqliteSharingAdapter,
} from "../src/index.js";
import { createSqliteLocalIdentityProjection } from "../src/local-identity-projection.js";
import {
	applyPolicyCatalogRegistration,
	sqliteQualifiedPolicyProvider,
} from "../src/policy-catalog.js";
import { createSqlitePolicyFence, createSqlitePolicyStore } from "../src/policy-store.js";
import { quoteIdentifier } from "../src/schema.js";
import { APPLICATION_SCHEMA, hierarchyFamily } from "./support.js";

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const tenant = "t-worker";
const actor: ResourceRef = { type: "user", id: "ada" };
const admin: ResourceRef = { type: "tenant_admin", id: "admin" };
const child: ResourceRef = { type: "team", id: "child" };
const parent: ResourceRef = { type: "team", id: "parent" };
const root: ResourceRef = { type: "team", id: "root" };
const tables = hierarchyControlTables();
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

function gate() {
	let resolve: () => void = () => undefined;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

/** Bun 1.4.2 blocks worker delivery inside `expect().rejects`. Await the refusal, then assert. */
async function workerRefusal(operation: Promise<unknown>): Promise<unknown> {
	try {
		await operation;
	} catch (error) {
		return error;
	}
	throw new Error("Expected the worker operation to be refused");
}

const graphActions = [
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;

const controlPolicy = definePolicy({
	resources: {
		tenant_admin: { actions: [...graphActions] },
		folder: { actions: ["read", "delete", "move", "manage"] },
	},
	roles: {
		control: {
			scope: "tenant_admin",
			rules: graphActions.map((action) => ({
				effect: "allow" as const,
				permission: `tenant_admin:${action}`,
			})),
		},
		folder_owner: {
			scope: "folder",
			rules: [
				{ effect: "allow" as const, permission: "folder:read" },
				{ effect: "allow" as const, permission: "folder:delete" },
				{ effect: "allow" as const, permission: "folder:move" },
				{ effect: "allow" as const, permission: "folder:manage" },
			],
		},
		folder_member: {
			scope: "folder",
			rules: [{ effect: "allow" as const, permission: "folder:read" }],
		},
	},
});

const commands = defineGroupGraphCommands(controlPolicy, {
	bootstrapType: "tenant_admin",
	actions: {
		activate: "tenant_admin:graph_activate",
		link: "tenant_admin:graph_link",
		unlink: "tenant_admin:graph_unlink",
		repairUnlink: "tenant_admin:graph_repair_unlink",
		heightRepair: "tenant_admin:graph_height_repair",
		release: "tenant_admin:graph_release",
	},
	controlBindingId: "control-binding",
	normalBindingId: "graph-binding",
	providers: [{ id: "local", graphIndependent: true, factPaths: [], factTypes: ["local"] }],
});

function assignment(subject: ResourceRef) {
	return JSON.stringify([
		{ subject, role: "control", scope: { resource: admin, appliesTo: "self" } },
	]);
}

async function openWorker(
	options: { readonly admit?: boolean; readonly inProcess?: boolean } = {},
) {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-graph-worker-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const adminDb = new Database(path);
	adminDb.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000");
	for (const statement of APPLICATION_SCHEMA) adminDb.run(statement);
	for (const type of ["folder", "document"]) {
		const family = hierarchyFamily(type);
		adminDb.run(family.schema);
		for (const migration of createResourceSharingMigrations(family.descriptor))
			adminDb.run(migration.sql);
	}
	for (const migration of createPolicyStoreMigrations()) adminDb.run(migration.sql);
	adminDb.run(`CREATE TABLE tenant_admin (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	adminDb.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[tenant],
	);
	adminDb.run(`CREATE TABLE team (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id))`);
	adminDb.run(
		`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, 'child', '1'), (?, 'parent', '1'), (?, 'root', '1')`,
		[tenant, tenant, tenant],
	);
	adminDb.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	adminDb.run(
		`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'ada', 1, 1, ?, '[]', '{}', NULL)`,
		[tenant, assignment(actor)],
	);
	adminDb.close();

	const inProcessDatabase = options.inProcess ? new Database(path) : undefined;
	const queryExecutor = inProcessDatabase
		? undefined
		: createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	const executor =
		queryExecutor ??
		createBunSqliteExecutor(inProcessDatabase as Database, { allowBusyTimeout: true });
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [tables.prefix],
	});
	const bootstrap = createSqliteBootstrapIntegrity({
		controlPrefix: tables.prefix,
		policyStore: { tablePrefix: "rolebook" },
		descriptor: {
			resourceType: "tenant_admin",
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		},
	});
	const store = createSqlitePolicyStore({ executor });
	const folder = createMemorySharingAdapter({ fencePolicy: () => true });
	const sharing = await createVersionedSharing({
		definition: defineSharing({
			policy: controlPolicy,
			resources: {
				folder: {
					adapter: folder,
					ownershipRole: "folder_owner",
					memberRoles: { member: "folder_member" },
					actions: { read: "folder:read", delete: "folder:delete", move: "folder:move" },
					management: {
						members: "folder:manage",
						invitations: "folder:manage",
						ownership: "folder:manage",
					},
				},
			},
		}),
		policyStore: store,
		identity: {
			async resolvePrincipal() {
				throw new Error("External identity forbidden");
			},
			async matchesInvitationRecipient() {
				throw new Error("External identity forbidden");
			},
		},
		invitationTokens: createHmacInvitationTokens(invitationKey),
		refreshIntervalMs: 60_000,
		maxStalenessMs: 60_000,
	});
	const identity = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const facadeFor = (subject: ResourceRef) =>
		createSqliteGroupGraphFacade({
			executor,
			tables,
			teamType: "team",
			identityStability: "registry_incarnation",
			authority: {
				actor: subject,
				commands,
				integrity: bootstrap,
				policyStore: store,
				sharing,
				identity,
				registry: (tx) => ({
					async readEndpoint(group) {
						const result = await tx.query<{ incarnation: string }>(
							`SELECT incarnation FROM team WHERE tenant_id = ? AND id = ?`,
							[tenant, group.id],
						);
						const row = result.rows[0];
						return row
							? { present: true as const, incarnation: row.incarnation }
							: { present: false as const };
					},
				}),
			},
		});
	if (options.admit !== false) {
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			const read = requireTenantPolicyIdentity(
				await sqliteQualifiedPolicyProvider(
					tx,
					tables,
					{ tablePrefix: "rolebook" },
					"locking",
				).readTenantIdentity({ tenantId: tenant, controlProfileId: tables.profileId }),
				tables.profileId,
			);
			const session = sqliteHierarchySession(tx, tables);
			await session.ensureBarrier(tenant, "exclusive");
			await session.insertAdmission({
				tenantId: tenant,
				state: "active",
				resumes: null,
				lifecycleGeneration: "1",
				authorityEpoch: "epoch-1",
				protocolFloor: 1,
				configurationGeneration: "cfg-1",
				policyGeneration: "0",
				tenantRolesRevision: "0",
				enrolledTypes: ["folder"],
				inheritingTypes: [],
				bootstrap: { type: admin.type, id: admin.id, incarnation: "1" },
				bootstrapDescriptorDigest: bootstrap.descriptorDigest,
				membershipRevision: "0",
				receiptDigest: null,
				quarantine: null,
			});
			expect(
				await session.bindAdmissionPolicy(tenant, {
					policyStoreId: read.policyStoreId,
					controlProfileId: read.controlProfileId,
					activeDigest: read.activeDigest,
					catalogGeneration: read.catalogGeneration,
					activeGeneration: read.activeGeneration,
					tenantRolesRevision: read.tenantRolesRevision,
				}),
			).toBe(true);
		});
	}
	return {
		executor,
		bootstrap,
		store,
		sharing,
		identity,
		facade: facadeFor(actor),
		facadeFor,
		async close() {
			if (queryExecutor) await queryExecutor.close();
			else inProcessDatabase?.close();
		},
	};
}

async function publish(store: PolicyStore, version: ReturnType<typeof definePolicy>) {
	const digest = policyDigest(version);
	const at = new Date();
	const publisher = { type: "user", id: "op" };
	await store.saveVersion({
		version: {
			digest,
			document: canonicalPolicyJson(version),
			createdAt: at,
			createdBy: publisher,
		},
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor: publisher,
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	return store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: publisher,
		audit: {
			id: crypto.randomUUID(),
			action: "policy.activated",
			digest,
			actor: publisher,
			occurredAt: at,
		},
	});
}

test("public default worker binds graph control to the bootstrap row and current policy", async () => {
	const opened = await openWorker();
	const { executor, facade, bootstrap } = opened;
	try {
		expect(await facade.activate(tenant)).toMatchObject({ status: "applied", effect: "activated" });
		const floor = await executor.query<{ protocol_floor: number | bigint }>(
			`SELECT protocol_floor FROM ${quoteIdentifier(["main", tables.admission])} WHERE tenant_id = ?`,
			[tenant],
		);
		expect(Number(floor.rows[0]?.protocol_floor)).toBe(2);
		expect(await facade.link(tenant, parent, root)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		expect(await facade.link(tenant, parent, root)).toMatchObject({
			status: "applied",
			effect: "noop",
		});
		expect(await facade.link(tenant, child, parent)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		expect(await facade.link(tenant, parent, child)).toMatchObject({ status: "refused" });
		expect(await facade.unlink(tenant, child, parent)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		const before = await executor.query<{ down: number | bigint }>(
			`SELECT down FROM ${quoteIdentifier(["main", tables.groupNode])} WHERE tenant_id = ? AND group_id = ?`,
			[tenant, "parent"],
		);
		const down = Number(before.rows[0]?.down);
		await executor.query(
			`UPDATE ${quoteIdentifier(["main", tables.groupNode])} SET down = 9 WHERE tenant_id = ? AND group_id = ?`,
			[tenant, "parent"],
		);
		await executor.query(
			`UPDATE ${quoteIdentifier(["main", tables.groupNode])} SET down = ? WHERE tenant_id = ? AND group_id = ?`,
			[down, tenant, "parent"],
		);
		expect(
			await confirmSqliteGroupGraphIntegrity(
				{
					executor,
					tables,
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity: bootstrap,
				},
				{ tenantId: tenant, starts: [parent] },
			),
		).toMatchObject({ status: "applied", effect: "unchanged" });
		let rolledBack = false;
		try {
			await executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query(
					`UPDATE ${quoteIdentifier(["main", tables.groupNode])} SET down = 9 WHERE tenant_id = ? AND group_id = ?`,
					[tenant, "parent"],
				);
				await tx.query(
					`UPDATE ${quoteIdentifier(["main", tables.groupGraph])} SET state = 'quarantined' WHERE tenant_id = ?`,
					[tenant],
				);
				throw new Error("detecting transaction");
			});
		} catch (error) {
			rolledBack = error instanceof Error && error.message === "detecting transaction";
		}
		expect(rolledBack).toBe(true);
		const state = await executor.query<{ state: string; down: number | bigint }>(
			`SELECT graph.state AS state, node.down AS down
FROM ${quoteIdentifier(["main", tables.groupGraph])} AS graph
JOIN ${quoteIdentifier(["main", tables.groupNode])} AS node
  ON node.tenant_id = graph.tenant_id
WHERE graph.tenant_id = ? AND node.group_id = ?`,
			[tenant, "parent"],
		);
		expect(state.rows[0]?.state).toBe("active");
		expect(Number(state.rows[0]?.down)).toBe(down);
		await executor.query(
			`UPDATE ${quoteIdentifier(["main", tables.groupNode])} SET down = 9 WHERE tenant_id = ? AND group_id = ?`,
			[tenant, "parent"],
		);
		expect(
			await confirmSqliteGroupGraphIntegrity(
				{
					executor,
					tables,
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity: bootstrap,
				},
				{ tenantId: tenant, starts: [parent] },
			),
		).toMatchObject({ status: "applied", effect: "quarantined" });
		expect(await workerRefusal(facade.link(tenant, child, parent))).toMatchObject({
			reason: "graph_quarantined",
		});
		expect(await facade.repairUnlink(tenant, parent, root)).toMatchObject({ status: "applied" });
		let phase = "";
		let start = true;
		for (let step = 0; step < 40 && phase !== "complete" && phase !== "failed"; step += 1) {
			const batch = await facade.repairBatch(tenant, start, 8);
			start = false;
			expect(batch.status).toBe("applied");
			phase = batch.status === "applied" && batch.progress ? batch.progress.phase : "";
		}
		expect(phase).toBe("complete");
		expect(await facade.release(tenant)).toMatchObject({ status: "applied", effect: "released" });
	} finally {
		await opened.close();
	}
});

test("graph-only admission, revocation, and a wrong profile never borrow caller authority", async () => {
	const opened = await openWorker({ admit: false });
	try {
		expect(await opened.facade.activate(tenant)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		expect(await opened.facade.link(tenant, parent, root)).toMatchObject({ effect: "change" });
		await opened.executor.query(
			`UPDATE identity_projection SET eligible = 0, revision = revision + 1 WHERE tenant_id = ? AND id = ?`,
			[tenant, "ada"],
		);
		expect(await opened.facade.link(tenant, child, parent)).toMatchObject({ status: "denied" });
		await opened.executor.query(
			`UPDATE identity_projection SET eligible = 1, revision = revision + 1 WHERE tenant_id = ? AND id = ?`,
			[tenant, "ada"],
		);
		await opened.executor.query(
			`UPDATE identity_projection SET groups = ?, revision = revision + 1 WHERE tenant_id = ? AND id = ?`,
			[JSON.stringify([{ type: "team", id: "root" }]), tenant, "ada"],
		);
		expect(await workerRefusal(opened.facade.link(tenant, child, parent))).toMatchObject({
			reason: "identity_unavailable",
		});
		await opened.executor.query(
			`UPDATE identity_projection SET groups = '[]', assignments = '[]', revision = revision + 1 WHERE tenant_id = ? AND id = ?`,
			[tenant, "ada"],
		);
		expect(await opened.facade.link(tenant, child, parent)).toMatchObject({ status: "denied" });
		expect(() =>
			createSqliteGroupGraphFacade({
				executor: opened.executor,
				tables: { ...tables, profileId: "other-profile" },
				teamType: "team",
				identityStability: "registry_incarnation",
				authority: {
					actor,
					commands,
					integrity: opened.bootstrap,
					policyStore: opened.store,
					sharing: opened.sharing,
					identity: opened.identity,
					registry: () => ({
						readEndpoint: async () => ({ present: false as const }),
					}),
				},
			}),
		).toThrow(TypeError);
		expect(await workerRefusal(opened.facade.activate("other-tenant"))).toMatchObject({
			reason: "corrupt",
		});
		const other = createSqliteBootstrapIntegrity({
			controlPrefix: tables.prefix,
			policyStore: { tablePrefix: "rolebook" },
			descriptor: {
				resourceType: "tenant_admin",
				table: "missing_admin",
				tenantColumn: "workspace_id",
				idColumn: "id",
				versionColumn: "version",
				incarnationColumn: "incarnation",
			},
		});
		const alternate = createSqliteGroupGraphFacade({
			executor: opened.executor,
			tables,
			teamType: "team",
			identityStability: "registry_incarnation",
			authority: {
				actor,
				commands,
				integrity: other,
				policyStore: opened.store,
				sharing: opened.sharing,
				identity: opened.identity,
				registry: () => ({ readEndpoint: async () => ({ present: false as const }) }),
			},
		});
		expect(await workerRefusal(alternate.link(tenant, child, parent))).toBeInstanceOf(
			HierarchyUnavailableError,
		);
	} finally {
		await opened.close();
	}
});

test("an incompatible control publication and parent overflow do not authorize or quarantine", async () => {
	const opened = await openWorker({ admit: false });
	try {
		expect(await opened.facade.activate(tenant)).toMatchObject({ effect: "activated" });
		expect(await opened.facade.link(tenant, parent, root)).toMatchObject({ effect: "change" });
		const incompatible = definePolicy({
			resources: controlPolicy.resources,
			roles: {
				control: {
					scope: "tenant_admin",
					rules: [
						{ effect: "allow", permission: "tenant_admin:graph_activate" },
						{ effect: "allow", permission: "tenant_admin:graph_link" },
						{ effect: "allow", permission: "tenant_admin:graph_unlink" },
						{ effect: "allow", permission: "tenant_admin:graph_repair_unlink" },
						{ effect: "allow", permission: "tenant_admin:graph_height_repair" },
						{ effect: "allow", permission: "tenant_admin:graph_release" },
						{
							effect: "deny",
							permission: "tenant_admin:graph_link",
							where: { fact: "subject.groupLineage", operator: "equals", value: "x" },
						},
					],
				},
				folder_owner: {
					scope: "folder",
					rules: [
						{ effect: "allow", permission: "folder:read" },
						{ effect: "allow", permission: "folder:delete" },
						{ effect: "allow", permission: "folder:move" },
						{ effect: "allow", permission: "folder:manage" },
					],
				},
				folder_member: {
					scope: "folder",
					rules: [{ effect: "allow", permission: "folder:read" }],
				},
			},
		});
		expect(await publish(opened.store, incompatible)).toMatchObject({ status: "activated" });
		expect(await workerRefusal(opened.facade.link(tenant, child, parent))).toMatchObject({
			reason: "policy_incompatible",
		});
	} finally {
		await opened.close();
	}

	const overflow = await openWorker({ admit: false });
	try {
		expect(await overflow.facade.activate(tenant)).toMatchObject({ effect: "activated" });
		const node = quoteIdentifier(["main", tables.groupNode]);
		const edge = quoteIdentifier(["main", tables.groupEdge]);
		await overflow.executor.query(
			`INSERT INTO ${node} (tenant_id, group_type, group_id, down, parent_set_revision, registry_incarnation)
VALUES (?, 'team', 'child', 0, '1', '1')`,
			[tenant],
		);
		for (let index = 0; index < 65; index += 1) {
			const id = `p${String(index).padStart(2, "0")}`;
			await overflow.executor.query(
				`INSERT INTO ${node} (tenant_id, group_type, group_id, down, parent_set_revision, registry_incarnation)
VALUES (?, 'team', ?, 0, '1', '1')`,
				[tenant, id],
			);
			await overflow.executor.query(
				`INSERT INTO ${edge} (tenant_id, child_type, child_id, parent_type, parent_id, child_down)
VALUES (?, 'team', 'child', 'team', ?, 0)`,
				[tenant, id],
			);
		}
		expect(
			await confirmSqliteGroupGraphIntegrity(
				{
					executor: overflow.executor,
					tables,
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity: overflow.bootstrap,
				},
				{ tenantId: tenant, starts: [child] },
			),
		).toMatchObject({ effect: "unchanged" });
		const state = await overflow.executor.query<{ state: string }>(
			`SELECT state FROM ${quoteIdentifier(["main", tables.groupGraph])} WHERE tenant_id = ?`,
			[tenant],
		);
		expect(state.rows[0]?.state).toBe("active");
	} finally {
		await overflow.close();
	}
});

test("hierarchy lifecycle uses the graph control projection once Gg exists", async () => {
	const hierarchyActions = [
		"root_create",
		"root_place",
		"enroll",
		"activate",
		"release",
		"repair",
	] as const;
	const combined = definePolicy({
		resources: {
			tenant_admin: { actions: [...graphActions, ...hierarchyActions] },
			folder: { actions: ["read", "delete", "move", "manage"] },
		},
		roles: {
			control: {
				scope: "tenant_admin",
				rules: [...graphActions, ...hierarchyActions].map((action) => ({
					effect: "allow" as const,
					permission: `tenant_admin:${action}`,
				})),
			},
			folder_owner: {
				scope: "folder",
				rules: [
					{ effect: "allow" as const, permission: "folder:read" },
					{ effect: "allow" as const, permission: "folder:delete" },
					{ effect: "allow" as const, permission: "folder:move" },
					{ effect: "allow" as const, permission: "folder:manage" },
				],
			},
			folder_member: {
				scope: "folder",
				rules: [{ effect: "allow" as const, permission: "folder:read" }],
			},
			folder_lead: {
				scope: "folder",
				rules: [
					{ effect: "allow" as const, permission: "folder:read" },
					{ effect: "allow" as const, permission: "folder:manage" },
				],
			},
			folder_sealed: {
				scope: "folder",
				rules: [
					{ effect: "deny" as const, permission: "folder:read" },
					{ effect: "deny" as const, permission: "folder:manage" },
				],
			},
		},
	});
	const graphCommands = defineGroupGraphCommands(combined, {
		bootstrapType: "tenant_admin",
		actions: commands.actions,
		controlBindingId: "control-binding",
		normalBindingId: "graph-binding",
		providers: commands.providers,
	});
	const hierarchyCommands = {
		bootstrap: {
			type: "tenant_admin",
			actions: {
				rootCreate: "tenant_admin:root_create",
				rootPlacement: "tenant_admin:root_place",
				enrollment: "tenant_admin:enroll",
				activation: "tenant_admin:activate",
				quarantineRelease: "tenant_admin:release",
				heightRepair: "tenant_admin:repair",
			},
		},
		types: { folder: { delete: "folder:delete", move: "folder:move" } },
	} as const;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-graph-hierarchy-"));
	directories.push(directory);
	const path = join(directory, "db.sqlite");
	const adminDb = new Database(path);
	adminDb.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000");
	const family = hierarchyFamily("folder");
	adminDb.run(family.schema);
	for (const migration of createResourceSharingMigrations(family.descriptor))
		adminDb.run(migration.sql);
	for (const migration of createPolicyStoreMigrations()) adminDb.run(migration.sql);
	adminDb.run(`CREATE TABLE tenant_admin (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	adminDb.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[tenant],
	);
	adminDb.run(`CREATE TABLE team (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (tenant_id, id))`);
	adminDb.run(
		`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, 'parent', '1'), (?, 'root', '1')`,
		[tenant, tenant],
	);
	adminDb.run(`CREATE TABLE team_member (
  tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`);
	adminDb.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	adminDb.run(
		`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'ada', 1, 1, ?, '[]', '{}', NULL)`,
		[tenant, assignment(actor)],
	);
	adminDb.close();
	// Two workers: a deferred read can keep its snapshot while a public link commits
	// on the other connection. WAL still lets a second writer observe the grant's
	// BEGIN IMMEDIATE as busy.
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 2 });
	try {
		await applyPolicyCatalogRegistration(executor, {
			policyStore: { tablePrefix: "rolebook" },
			controlPrefixes: [tables.prefix],
		});
		const bootstrap = createSqliteBootstrapIntegrity({
			controlPrefix: tables.prefix,
			policyStore: { tablePrefix: "rolebook" },
			descriptor: {
				resourceType: "tenant_admin",
				table: "tenant_admin",
				tenantColumn: "workspace_id",
				idColumn: "id",
				versionColumn: "version",
				incarnationColumn: "incarnation",
			},
		});
		const store = createSqlitePolicyStore({ executor });
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		const bound = bindHierarchyCommandConfiguration(
			combined,
			{ folder: { management: { members: "folder:manage" } } },
			hierarchyCommands,
		);
		const generation = hierarchyCommandConfigurationGeneration("config-1", bound);
		let holdDirect:
			| {
					readonly subjectId: string;
					readonly held: { resolve: () => void };
					readonly release: Promise<void>;
			  }
			| undefined;
		const folderAdapter = createSqliteSharingAdapter({
			executor,
			resource: family.descriptor,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			fencePolicy: createSqlitePolicyFence(),
			groupGraph: {
				teamType: "team",
				identityStability: "registry_incarnation",
				integrity: bootstrap,
				directory: {
					async readDirectTeams(input) {
						const pause = holdDirect;
						if (pause && input.subject.id === pause.subjectId) {
							holdDirect = undefined;
							pause.held.resolve();
							await pause.release;
						}
						const result = await input.executor.query<{ team_id: string }>(
							`SELECT team_id FROM team_member WHERE tenant_id = ? AND user_id = ? ORDER BY team_id`,
							[input.tenantId, input.subject.id],
						);
						return result.rows.map((row) => ({ type: "team" as const, id: row.team_id }));
					},
					async readEndpoint(input) {
						const result = await input.executor.query<{ incarnation: string }>(
							`SELECT incarnation FROM team WHERE tenant_id = ? AND id = ?`,
							[input.tenantId, input.group.id],
						);
						const row = result.rows[0];
						return row
							? { present: true as const, incarnation: row.incarnation }
							: { present: false as const };
					},
				},
			},
		});
		configureSqliteAdapterHierarchyReads(folderAdapter, {
			authorityEpoch: "epoch-1",
			configurationGeneration: generation,
			identity: projection.identity,
			fences: projection,
			bootstrap,
		});
		const sharing = await createVersionedSharing({
			definition: defineSharing({
				policy: combined,
				resources: {
					folder: {
						adapter: folderAdapter,
						ownershipRole: "folder_owner",
						memberRoles: {
							member: "folder_member",
							lead: "folder_lead",
							sealed: "folder_sealed",
						},
						actions: { read: "folder:read", delete: "folder:delete", move: "folder:move" },
						management: {
							members: "folder:manage",
							invitations: "folder:manage",
							ownership: "folder:manage",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal() {
					throw new Error("External identity forbidden");
				},
				async matchesInvitationRecipient() {
					throw new Error("External identity forbidden");
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
			refreshIntervalMs: 60_000,
			maxStalenessMs: 60_000,
		});
		const control = createSqliteHierarchyControl({
			sharing,
			policy: combined,
			commands: hierarchyCommands,
			bootstrap,
			authorityEpoch: "epoch-1",
			configurationGeneration: generation,
		});
		const actorControl = control.forTenant({ tenantId: tenant, actor });
		const operations = sqliteHierarchyControlOperations(control);
		if (!operations) throw new Error("missing hierarchy operations");
		expect(await actorControl.enroll({ idempotencyKey: "enroll-1" })).toMatchObject({
			status: "enrolled",
		});
		expect(await operations.runInventoryBatch(tenant)).toEqual({ status: "complete" });
		expect(await actorControl.activate({ idempotencyKey: "activate-1" })).toMatchObject({
			status: "activated",
		});
		expect(
			await actorControl.structure.create({
				resource: { type: "folder", id: "folder-1" },
				parent: null,
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				createResource: async (tx) => {
					await tx.query(
						`INSERT INTO folder (workspace_id, id, version, visibility) VALUES (?, 'folder-1', 'v1', 'private')`,
						[tenant],
					);
					return "applied";
				},
			}),
		).toMatchObject({ status: "applied" });
		const facade = createSqliteGroupGraphFacade({
			executor,
			tables,
			teamType: "team",
			identityStability: "registry_incarnation",
			authority: {
				actor,
				commands: graphCommands,
				integrity: bootstrap,
				policyStore: store,
				sharing,
				identity: projection,
				registry: (tx) => ({
					async readEndpoint(group) {
						const result = await tx.query<{ incarnation: string }>(
							`SELECT incarnation FROM team WHERE tenant_id = ? AND id = ?`,
							[tenant, group.id],
						);
						const row = result.rows[0];
						return row
							? { present: true as const, incarnation: row.incarnation }
							: { present: false as const };
					},
				}),
			},
		});
		expect(await facade.activate(tenant)).toMatchObject({ effect: "activated" });
		const floor = await executor.query<{ protocol_floor: number | bigint }>(
			`SELECT protocol_floor FROM ${quoteIdentifier(["main", tables.admission])} WHERE tenant_id = ?`,
			[tenant],
		);
		expect(Number(floor.rows[0]?.protocol_floor)).toBe(2);
		await executor.query(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'bea', 1, 1, '[]', '[]', '{}', NULL)`,
			[tenant],
		);
		const reached = await sharing.forTenant({ tenantId: tenant, actor }).execute({
			kind: "grantRole",
			resource: { type: "folder", id: "folder-1" },
			subject: { type: "user", id: "bea" },
			role: "member",
			idempotencyKey: "grant-before-quarantine",
		});
		expect(reached).toMatchObject({ ok: true });
		for (const id of ["left", "right", "unrelated", "invited"]) {
			await executor.query(`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, ?, '1')`, [
				tenant,
				id,
			]);
			await executor.query(
				`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'team', ?, 1, 1, '[]', '[]', '{}', NULL)`,
				[tenant, id],
			);
		}
		for (const teamId of ["left", "right", "unrelated"]) {
			await executor.query(
				`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, ?, 'bea')`,
				[tenant, teamId],
			);
		}
		const invited = { type: "team" as const, id: "invited" };
		expect(await facade.link(tenant, { type: "team", id: "left" }, invited)).toMatchObject({
			effect: "change",
		});
		expect(await facade.link(tenant, { type: "team", id: "right" }, invited)).toMatchObject({
			effect: "change",
		});
		const issued = await sharing.forTenant({ tenantId: tenant, actor }).execute({
			kind: "issueInvitation",
			resource: { type: "folder", id: "folder-1" },
			recipient: { type: "subject", subject: invited },
			role: "member",
			expiresAt: new Date(Date.now() + 3_600_000),
			idempotencyKey: "invite-team",
		});
		expect(issued).toMatchObject({ ok: true });
		if (!issued.ok || !issued.invitation) throw new Error("invitation was not issued");
		const accepted = await sharing
			.forTenant({ tenantId: tenant, actor: { type: "user", id: "bea" } })
			.execute({
				kind: "acceptInvitation",
				resource: { type: "folder", id: "folder-1" },
				token: issued.invitation.token,
				idempotencyKey: "accept-team",
			});
		expect(accepted).toMatchObject({ ok: true, code: "APPLIED" });
		const replayed = await sharing
			.forTenant({ tenantId: tenant, actor: { type: "user", id: "bea" } })
			.execute({
				kind: "acceptInvitation",
				resource: { type: "folder", id: "folder-1" },
				token: issued.invitation.token,
				idempotencyKey: "accept-team",
			});
		expect(replayed).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		const consumedAgain = await sharing
			.forTenant({ tenantId: tenant, actor: { type: "user", id: "bea" } })
			.execute({
				kind: "acceptInvitation",
				resource: { type: "folder", id: "folder-1" },
				token: issued.invitation.token,
				idempotencyKey: "accept-team-again",
			});
		expect(consumedAgain).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		const members = await executor.query<{ subject_type: string; subject_id: string }>(
			`SELECT subject_type, subject_id FROM ${quoteIdentifier(["main", "folder_rolebook_member"])} WHERE tenant_id = ? AND resource_id = 'folder-1' ORDER BY subject_type, subject_id`,
			[tenant],
		);
		expect(members.rows).toEqual([
			{ subject_type: "team", subject_id: "invited" },
			{ subject_type: "user", subject_id: "bea" },
		]);
		const audits = await executor.query<{
			action: string;
			lineage_direct: string | null;
			lineage_witness: string | null;
		}>(
			`SELECT action, lineage_direct, lineage_witness FROM ${quoteIdentifier(["main", "folder_rolebook_audit"])} WHERE tenant_id = ? AND action IN ('invitation.issued', 'invitation.consumed') ORDER BY action`,
			[tenant],
		);
		const issuedRows = audits.rows.filter((row) => row.action === "invitation.issued");
		const consumedRows = audits.rows.filter((row) => row.action === "invitation.consumed");
		expect(issuedRows).toHaveLength(1);
		expect(consumedRows).toHaveLength(1);
		expect(audits.rows).toHaveLength(2);
		const issuedAudit = issuedRows[0];
		const acceptedAudit = consumedRows[0];
		expect(issuedAudit?.lineage_direct ?? null).toBeNull();
		expect(issuedAudit?.lineage_witness).toBe("[]");
		expect(JSON.parse(issuedAudit?.lineage_witness ?? "null")).toEqual([]);
		expect(acceptedAudit?.lineage_direct).toBe(JSON.stringify(["left", "right"]));
		const witness = JSON.parse(acceptedAudit?.lineage_witness ?? "null") as [
			string,
			string | null,
		][];
		expect(witness).toEqual([
			["invited", expect.any(String)],
			["left", expect.any(String)],
			["right", expect.any(String)],
			["unrelated", null],
		]);
		const revoked = await sharing.forTenant({ tenantId: tenant, actor }).execute({
			kind: "revokeInvitation",
			resource: { type: "folder", id: "folder-1" },
			invitationId: issued.invitation.id,
			idempotencyKey: "revoke-team",
		});
		expect(revoked).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		const afterRevoke = await executor.query<{ subject_id: string }>(
			`SELECT subject_id FROM ${quoteIdentifier(["main", "folder_rolebook_member"])} WHERE tenant_id = ? AND resource_id = 'folder-1' AND subject_type = 'team'`,
			[tenant],
		);
		expect(afterRevoke.rows.map((row) => row.subject_id)).toEqual(["invited"]);

		const folderResource = { type: "folder" as const, id: "folder-1" };
		const memberRows = quoteIdentifier(["main", "folder_rolebook_member"]);
		const auditRows = quoteIdentifier(["main", "folder_rolebook_audit"]);
		const idempotencyRows = quoteIdentifier(["main", "folder_rolebook_idempotency"]);
		const invitationRows = quoteIdentifier(["main", "folder_rolebook_invitation"]);
		const edgeRows = quoteIdentifier(["main", tables.groupEdge]);
		const countRows = async (sql: string, parameters: readonly unknown[]) => {
			const result = await executor.query<{ n: number | bigint }>(sql, parameters as never[]);
			return Number(result.rows[0]?.n ?? 0);
		};
		const parentsOf = async (child: string) => {
			const result = await executor.query<{ parent_id: string }>(
				`SELECT parent_id FROM ${edgeRows} WHERE tenant_id = ? AND child_id = ? ORDER BY parent_id`,
				[tenant, child],
			);
			return result.rows.map((row) => row.parent_id);
		};
		const insertIdentity = async (subjectType: string, id: string) => {
			await executor.query(
				`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, ?, ?, 1, 1, '[]', '[]', '{}', NULL)`,
				[tenant, subjectType, id],
			);
		};
		for (const id of ["open", "fresh", "blocker", "pit"]) {
			await executor.query(`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, ?, '1')`, [
				tenant,
				id,
			]);
			await insertIdentity("team", id);
		}
		for (const id of ["cy", "rio", "gio", "iva", "vex"]) await insertIdentity("user", id);
		await executor.query(
			`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, 'open', 'cy'), (?, 'fresh', 'cy'), (?, 'pit', 'rio')`,
			[tenant, tenant, tenant],
		);
		const teamRef = (id: string) => ({ type: "team" as const, id });
		expect(
			await sharing.forTenant({ tenantId: tenant, actor }).execute({
				kind: "grantRole",
				resource: folderResource,
				subject: teamRef("open"),
				role: "lead",
				idempotencyKey: "grant-open-lead",
			}),
		).toMatchObject({ ok: true });
		expect(
			await sharing.forTenant({ tenantId: tenant, actor }).execute({
				kind: "grantRole",
				resource: folderResource,
				subject: teamRef("pit"),
				role: "lead",
				idempotencyKey: "grant-pit-lead",
			}),
		).toMatchObject({ ok: true });
		expect(
			await sharing.forTenant({ tenantId: tenant, actor }).execute({
				kind: "grantRole",
				resource: folderResource,
				subject: teamRef("blocker"),
				role: "sealed",
				idempotencyKey: "grant-blocker-sealed",
			}),
		).toMatchObject({ ok: true });
		expect(await parentsOf("pit")).toEqual([]);
		await executor.query(
			`DELETE FROM team_member WHERE tenant_id = ? AND team_id = 'pit' AND user_id = 'rio'`,
			[tenant],
		);
		expect(await facade.link(tenant, teamRef("pit"), teamRef("blocker"))).toMatchObject({
			effect: "change",
		});
		const rio = { type: "user" as const, id: "rio" };
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: rio }).execute({
				kind: "grantRole",
				resource: folderResource,
				subject: { type: "user", id: "iva" },
				role: "member",
				idempotencyKey: "grant-iva",
			}),
		).toMatchObject({ ok: false });
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: rio }).execute({
				kind: "grantRole",
				resource: folderResource,
				subject: { type: "user", id: "iva" },
				role: "member",
				idempotencyKey: "grant-iva",
			}),
		).toMatchObject({ ok: false });
		expect(
			await countRows(
				`SELECT count(*) AS n FROM ${memberRows} WHERE tenant_id = ? AND resource_id = 'folder-1' AND subject_id = 'iva'`,
				[tenant],
			),
		).toBe(0);
		expect(
			await countRows(
				`SELECT count(*) AS n FROM ${idempotencyRows} WHERE tenant_id = ? AND idempotency_key = 'grant-iva'`,
				[tenant],
			),
		).toBe(0);
		expect(
			await countRows(
				`SELECT count(*) AS n FROM ${auditRows} WHERE tenant_id = ? AND idempotency_key = 'grant-iva'`,
				[tenant],
			),
		).toBe(0);
		expect(await parentsOf("pit")).toEqual(["blocker"]);

		// span has no parent yet, so pio cannot read. The authorize pauses inside its
		// deferred snapshot, after the lock-free graph read. The public link commits
		// on the other worker before that read resumes. The in-flight decision keeps
		// the earlier point; the following read sees the edge.
		await executor.query(`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, 'span', '1')`, [
			tenant,
		]);
		await insertIdentity("team", "span");
		await insertIdentity("user", "pio");
		await executor.query(
			`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, 'span', 'pio')`,
			[tenant],
		);
		const pio = { type: "user" as const, id: "pio" };
		expect(await parentsOf("span")).toEqual([]);
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: pio }).authorize({
				resource: folderResource,
				action: "read",
			}),
		).toMatchObject({ allowed: false });
		const readHeld = gate();
		const readRelease = gate();
		holdDirect = { subjectId: "pio", held: readHeld, release: readRelease.promise };
		const reading = sharing
			.forTenant({ tenantId: tenant, actor: pio })
			.authorize({ resource: folderResource, action: "read" })
			.then(
				(result) => ({ ok: true as const, result }),
				(error: unknown) => ({ ok: false as const, error }),
			);
		try {
			const readDeadline = Date.now() + 8_000;
			for (;;) {
				const ready = await Promise.race([
					readHeld.promise.then(() => true as const),
					Bun.sleep(20).then(() => false as const),
				]);
				if (ready) break;
				if (Date.now() >= readDeadline)
					throw new Error("timed out waiting for the checked read to reach its directory snapshot");
			}
			let linkFinished = false;
			const linking = facade.link(tenant, teamRef("span"), teamRef("invited")).then(
				(result) => {
					linkFinished = true;
					return { ok: true as const, result };
				},
				(error: unknown) => {
					linkFinished = true;
					return { ok: false as const, error };
				},
			);
			const linkDeadline = Date.now() + 8_000;
			while (!linkFinished && Date.now() < linkDeadline) await Bun.sleep(15);
			const committedWhileOpen = linkFinished;
			readRelease.resolve();
			const readOutcome = await reading;
			const linkOutcome = await linking;
			expect(committedWhileOpen).toBe(true);
			if (!linkOutcome.ok) throw linkOutcome.error;
			expect(linkOutcome.result).toMatchObject({ effect: "change" });
			if (!readOutcome.ok) throw readOutcome.error;
			expect(readOutcome.result).toMatchObject({ allowed: false });
		} finally {
			readRelease.resolve();
			holdDirect = undefined;
			await reading;
		}
		expect(await parentsOf("span")).toEqual(["invited"]);
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: pio }).authorize({
				resource: folderResource,
				action: "read",
			}),
		).toMatchObject({ allowed: true });

		expect(await parentsOf("open")).toEqual([]);
		const cy = { type: "user" as const, id: "cy" };
		const held = gate();
		const release = gate();
		holdDirect = { subjectId: "cy", held, release: release.promise };
		const granting = sharing
			.forTenant({ tenantId: tenant, actor: cy })
			.execute({
				kind: "grantRole",
				resource: folderResource,
				subject: { type: "user", id: "gio" },
				role: "member",
				idempotencyKey: "grant-gio",
			})
			.then(
				(result) => ({ ok: true as const, result }),
				(error: unknown) => ({ ok: false as const, error }),
			);
		try {
			const grantDeadline = Date.now() + 8_000;
			for (;;) {
				const ready = await Promise.race([
					held.promise.then(() => true as const),
					Bun.sleep(20).then(() => false as const),
				]);
				if (ready) break;
				if (Date.now() >= grantDeadline)
					throw new Error("timed out waiting for the grant to reach its directory read");
			}
			const side = new Database(path);
			try {
				side.exec("PRAGMA busy_timeout = 0");
				let busy: unknown;
				try {
					// Second writer. The grant already holds BEGIN IMMEDIATE; a deferred read
					// would not reserve this lock.
					side.exec("BEGIN IMMEDIATE");
				} catch (error) {
					busy = error;
				}
				expect(busy).toBeTruthy();
				expect(String(busy)).toMatch(/busy|locked/i);
			} finally {
				side.close();
			}
		} finally {
			release.resolve();
			holdDirect = undefined;
			await granting;
		}
		const granted = await granting;
		if (!granted.ok) throw granted.error;
		expect(granted.result).toMatchObject({ ok: true });
		expect(
			await countRows(
				`SELECT count(*) AS n FROM ${memberRows} WHERE tenant_id = ? AND resource_id = 'folder-1' AND subject_id = 'gio'`,
				[tenant],
			),
		).toBe(1);
		expect(await facade.link(tenant, teamRef("open"), teamRef("blocker"))).toMatchObject({
			effect: "change",
		});
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: cy }).authorize({
				resource: folderResource,
				action: "read",
			}),
		).toMatchObject({ allowed: false });
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: cy }).execute({
				kind: "grantRole",
				resource: folderResource,
				subject: { type: "user", id: "iva" },
				role: "member",
				idempotencyKey: "grant-cy-after",
			}),
		).toMatchObject({ ok: false });
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: cy }).execute({
				kind: "grantRole",
				resource: folderResource,
				subject: { type: "user", id: "gio" },
				role: "member",
				idempotencyKey: "grant-gio",
			}),
		).toMatchObject({ ok: true });
		expect(
			await countRows(
				`SELECT count(*) AS n FROM ${memberRows} WHERE tenant_id = ? AND resource_id = 'folder-1' AND subject_id = 'gio'`,
				[tenant],
			),
		).toBe(1);

		const issuedFresh = await sharing.forTenant({ tenantId: tenant, actor }).execute({
			kind: "issueInvitation",
			resource: folderResource,
			recipient: { type: "subject", subject: teamRef("fresh") },
			role: "member",
			expiresAt: new Date(Date.now() + 3_600_000),
			idempotencyKey: "invite-fresh",
		});
		expect(issuedFresh).toMatchObject({ ok: true });
		if (!issuedFresh.ok || !issuedFresh.invitation) throw new Error("fresh invitation missing");
		expect(await parentsOf("fresh")).toEqual([]);
		expect(await facade.link(tenant, teamRef("fresh"), teamRef("blocker"))).toMatchObject({
			effect: "change",
		});
		await executor.query(
			`UPDATE identity_projection SET eligible = 0 WHERE tenant_id = ? AND subject_type = 'user' AND id = 'ada'`,
			[tenant],
		);
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: cy }).execute({
				kind: "acceptInvitation",
				resource: folderResource,
				token: issuedFresh.invitation.token,
				idempotencyKey: "accept-fresh",
			}),
		).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: cy }).execute({
				kind: "acceptInvitation",
				resource: folderResource,
				token: issuedFresh.invitation.token,
				idempotencyKey: "accept-fresh",
			}),
		).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		expect(
			await countRows(
				`SELECT count(*) AS n FROM ${invitationRows} WHERE tenant_id = ? AND invitation_id = ? AND consumed_by_id IS NULL`,
				[tenant, issuedFresh.invitation.id],
			),
		).toBe(1);
		expect(
			await countRows(
				`SELECT count(*) AS n FROM ${auditRows} WHERE tenant_id = ? AND idempotency_key = 'accept-fresh'`,
				[tenant],
			),
		).toBe(0);
		await executor.query(
			`UPDATE identity_projection SET eligible = 1 WHERE tenant_id = ? AND subject_type = 'user' AND id = 'ada'`,
			[tenant],
		);
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: cy }).execute({
				kind: "acceptInvitation",
				resource: folderResource,
				token: issuedFresh.invitation.token,
				idempotencyKey: "accept-fresh",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: cy }).execute({
				kind: "acceptInvitation",
				resource: folderResource,
				token: issuedFresh.invitation.token,
				idempotencyKey: "accept-fresh",
			}),
		).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		expect(
			await sharing.forTenant({ tenantId: tenant, actor: cy }).execute({
				kind: "acceptInvitation",
				resource: folderResource,
				token: issuedFresh.invitation.token,
				idempotencyKey: "accept-fresh-again",
			}),
		).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		expect(
			await countRows(
				`SELECT count(*) AS n FROM ${auditRows} WHERE tenant_id = ? AND idempotency_key = 'accept-fresh-again'`,
				[tenant],
			),
		).toBe(0);
		const freshAudits = await executor.query<{ action: string; lineage_witness: string | null }>(
			`SELECT action, lineage_witness FROM ${auditRows}
WHERE tenant_id = ? AND idempotency_key IN ('invite-fresh', 'accept-fresh') ORDER BY action`,
			[tenant],
		);
		expect(freshAudits.rows.map((row) => row.action)).toEqual([
			"invitation.consumed",
			"invitation.issued",
		]);
		expect(freshAudits.rows).toHaveLength(2);
		expect(freshAudits.rows[1]?.lineage_witness).toBe("[]");
		expect(JSON.parse(freshAudits.rows[1]?.lineage_witness ?? "null")).toEqual([]);
		const freshWitness = JSON.parse(freshAudits.rows[0]?.lineage_witness ?? "null") as [
			string,
			string | null,
		][];
		expect(freshWitness).toContainEqual(["fresh", expect.any(String)]);
		expect(freshWitness).toContainEqual(["blocker", expect.any(String)]);

		const flatAdapter = createSqliteSharingAdapter({
			executor,
			resource: family.descriptor,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			fencePolicy: createSqlitePolicyFence(),
		});
		configureSqliteAdapterHierarchyReads(flatAdapter, {
			authorityEpoch: "epoch-1",
			configurationGeneration: generation,
			identity: projection.identity,
			fences: projection,
			bootstrap,
		});
		const flatSharing = await createVersionedSharing({
			definition: defineSharing({
				policy: combined,
				resources: {
					folder: {
						adapter: flatAdapter,
						ownershipRole: "folder_owner",
						memberRoles: {
							member: "folder_member",
							lead: "folder_lead",
							sealed: "folder_sealed",
						},
						actions: { read: "folder:read", delete: "folder:delete", move: "folder:move" },
						management: {
							members: "folder:manage",
							invitations: "folder:manage",
							ownership: "folder:manage",
						},
					},
				},
			}),
			policyStore: store,
			identity: {
				async resolvePrincipal() {
					throw new Error("External identity forbidden");
				},
				async matchesInvitationRecipient() {
					throw new Error("External identity forbidden");
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
			refreshIntervalMs: 60_000,
			maxStalenessMs: 60_000,
		});
		expect(
			await workerRefusal(
				flatSharing.forTenant({ tenantId: tenant, actor }).execute({
					kind: "grantRole",
					resource: folderResource,
					subject: { type: "user", id: "vex" },
					role: "member",
					idempotencyKey: "flat-skip",
				}),
			),
		).toMatchObject({ reason: "profile_mismatch" });
		expect(
			await countRows(
				`SELECT count(*) AS n FROM ${memberRows} WHERE tenant_id = ? AND subject_id = 'vex'`,
				[tenant],
			),
		).toBe(0);
		expect(
			await workerRefusal(
				flatSharing.forTenant({ tenantId: tenant, actor: cy }).authorize({
					resource: folderResource,
					action: "read",
				}),
			),
		).toMatchObject({ reason: "profile_mismatch" });

		await executor.query(`DELETE FROM team WHERE tenant_id = ? AND id = 'blocker'`, [tenant]);
		await executor.query(
			`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, 'blocker', '2'), ('other-tenant', 'blocker', '1')`,
			[tenant],
		);
		expect(
			await workerRefusal(
				sharing.forTenant({ tenantId: tenant, actor: cy }).authorize({
					resource: folderResource,
					action: "read",
				}),
			),
		).toMatchObject({ reason: "registry_unavailable" });
		const graphNow = await executor.query<{ state: string }>(
			`SELECT state FROM ${quoteIdentifier(["main", tables.groupGraph])} WHERE tenant_id = ?`,
			[tenant],
		);
		expect(graphNow.rows).toEqual([{ state: "active" }]);
		expect(
			await sharing.forTenant({ tenantId: tenant, actor }).authorize({
				resource: folderResource,
				action: "read",
			}),
		).toMatchObject({ allowed: true });
		const isolated = await executor.query<{ incarnation: string }>(
			`SELECT incarnation FROM team WHERE tenant_id = 'other-tenant' AND id = 'blocker'`,
		);
		expect(isolated.rows).toEqual([{ incarnation: "1" }]);

		expect(await facade.link(tenant, parent, root)).toMatchObject({ effect: "change" });
		await executor.query(
			`UPDATE ${quoteIdentifier(["main", tables.groupNode])} SET down = 9 WHERE tenant_id = ? AND group_id = ?`,
			[tenant, "parent"],
		);
		expect(
			await confirmSqliteGroupGraphIntegrity(
				{
					executor,
					tables,
					teamType: "team",
					identityStability: "registry_incarnation",
					integrity: bootstrap,
				},
				{ tenantId: tenant, starts: [parent] },
			),
		).toMatchObject({ effect: "quarantined" });
		expect(await actorControl.enroll({ idempotencyKey: "enroll-2" })).toMatchObject({
			status: "already_enrolled",
		});
		expect(await facade.repairUnlink(tenant, parent, root)).toMatchObject({ status: "applied" });
		expect(
			await workerRefusal(
				sharing.forTenant({ tenantId: tenant, actor }).execute({
					kind: "grantRole",
					resource: { type: "folder", id: "folder-1" },
					subject: { type: "user", id: "bea" },
					role: "member",
					idempotencyKey: "grant-while-quarantined",
				}),
			),
		).toMatchObject({ reason: "graph_quarantined" });
		await executor.query(
			`UPDATE identity_projection SET groups = ?, revision = revision + 1 WHERE tenant_id = ? AND id = ?`,
			[JSON.stringify([{ type: "team", id: "root" }]), tenant, "ada"],
		);
		expect(await workerRefusal(actorControl.enroll({ idempotencyKey: "enroll-3" }))).toMatchObject({
			reason: "identity_unavailable",
		});
	} finally {
		await executor.close();
	}
}, 60_000);

function graphAdapter(
	opened: Awaited<ReturnType<typeof openWorker>>,
	direct: readonly ResourceRef[],
) {
	return createSqliteSharingAdapter({
		executor: opened.executor,
		resource: hierarchyFamily("folder").descriptor,
		lockEligibleSubjects: async () => true,
		groupGraph: {
			teamType: "team",
			identityStability: "registry_incarnation",
			integrity: opened.bootstrap,
			directory: {
				async readDirectTeams() {
					return direct;
				},
				async readEndpoint() {
					return { present: true as const, incarnation: "1" };
				},
			},
		},
	});
}

async function graphState(opened: Awaited<ReturnType<typeof openWorker>>): Promise<string> {
	const result = await opened.executor.query<{ state: string }>(
		`SELECT state FROM ${quoteIdentifier(["main", tables.groupGraph])} WHERE tenant_id = ?`,
		[tenant],
	);
	return result.rows[0]?.state ?? "";
}

async function memberCount(opened: Awaited<ReturnType<typeof openWorker>>): Promise<number> {
	const result = await opened.executor.query<{ count: number | bigint }>(
		`SELECT count(*) AS count FROM ${quoteIdentifier(["main", "folder_rolebook_member"])}`,
	);
	return Number(result.rows[0]?.count ?? 0);
}

test.each([
	["worker", false],
	["sqlite", true],
] as const)(
	"%s public adapter quarantines a decoder-malformed structural row and leaves overflow and repaired graphs active",
	async (_label, inProcess) => {
		const malformed = await openWorker({ admit: false, inProcess });
		try {
			expect(await malformed.facade.activate(tenant)).toMatchObject({
				status: "applied",
				effect: "activated",
			});
			expect(await malformed.facade.link(tenant, child, parent)).toMatchObject({
				status: "applied",
				effect: "change",
			});
			const node = quoteIdentifier(["main", tables.groupNode]);
			await malformed.executor.query(
				`UPDATE ${node} SET parent_set_revision = 'nope' WHERE tenant_id = ? AND group_id = ?`,
				[tenant, "child"],
			);
			const adapter = graphAdapter(malformed, [child]);
			const before = await memberCount(malformed);
			expect(
				await workerRefusal(
					adapter.readAccess({
						tenantId: tenant,
						resourceId: "folder-1",
						requiredEligibleSubjects: [actor],
						requestingPrincipals: [actor],
					}),
				),
			).toMatchObject({ reason: "graph_corrupt" });
			expect(await graphState(malformed)).toBe("quarantined");
			expect(
				await workerRefusal(
					adapter.applyMutation({
						tenantId: tenant,
						resourceId: "folder-1",
						expectedResourceVersion: "v1",
						expectedSharingRevision: "0",
						actor,
						requiredEligibleSubjects: [actor],
						requiredAuthorizationFacts: [],
						mutation: { kind: "grantRole", subject: { type: "user", id: "bea" }, role: "member" },
						audit: {
							id: "event-malformed",
							tenantId: tenant,
							resourceType: "folder",
							resourceId: "folder-1",
							actor,
							action: "member.granted",
							occurredAt: new Date("2026-01-01T00:00:00.000Z"),
							idempotencyKey: "grant-malformed",
						},
						idempotencyKey: "grant-malformed",
						idempotencyFingerprint: "fingerprint-malformed",
					}),
				),
			).toMatchObject({ reason: "graph_quarantined" });
			expect(await memberCount(malformed)).toBe(before);
		} finally {
			await malformed.close();
		}

		const overflow = await openWorker({ admit: false, inProcess });
		try {
			expect(await overflow.facade.activate(tenant)).toMatchObject({ status: "applied" });
			expect(await overflow.facade.link(tenant, child, parent)).toMatchObject({
				status: "applied",
			});
			const node = quoteIdentifier(["main", tables.groupNode]);
			const edge = quoteIdentifier(["main", tables.groupEdge]);
			await overflow.executor.transaction({ behavior: "immediate" }, async (tx) => {
				for (let index = 0; index < 64; index += 1) {
					const id = `extra-${index}`;
					await tx.query(
						`INSERT INTO ${node} (tenant_id, group_type, group_id, down, parent_set_revision, registry_incarnation)
VALUES (?, 'team', ?, 0, '1', '1')`,
						[tenant, id],
					);
					await tx.query(
						`INSERT INTO ${edge} (tenant_id, child_type, child_id, parent_type, parent_id, child_down)
VALUES (?, 'team', 'child', 'team', ?, 0)`,
						[tenant, id],
					);
				}
			});
			const adapter = graphAdapter(overflow, [child]);
			const refused = await workerRefusal(
				adapter.readAccess({
					tenantId: tenant,
					resourceId: "folder-1",
					requiredEligibleSubjects: [actor],
					requestingPrincipals: [actor],
				}),
			);
			expect(refused).toBeInstanceOf(HierarchyUnavailableError);
			expect((refused as HierarchyUnavailableError).reason).not.toBe("graph_corrupt");
			expect(
				await confirmSqliteGroupGraphIntegrity(
					{
						executor: overflow.executor,
						tables,
						teamType: "team",
						identityStability: "registry_incarnation",
						integrity: overflow.bootstrap,
					},
					{ tenantId: tenant, starts: [child] },
				),
			).toMatchObject({ effect: "unchanged" });
			expect(await graphState(overflow)).toBe("active");
		} finally {
			await overflow.close();
		}

		const repaired = await openWorker({ admit: false, inProcess });
		try {
			expect(await repaired.facade.activate(tenant)).toMatchObject({ status: "applied" });
			expect(await repaired.facade.link(tenant, child, parent)).toMatchObject({
				status: "applied",
			});
			const node = quoteIdentifier(["main", tables.groupNode]);
			await repaired.executor.query(
				`UPDATE ${node} SET parent_set_revision = 'nope' WHERE tenant_id = ? AND group_id = ?`,
				[tenant, "child"],
			);
			await repaired.executor.query(
				`UPDATE ${node} SET parent_set_revision = '1' WHERE tenant_id = ? AND group_id = ?`,
				[tenant, "child"],
			);
			const adapter = graphAdapter(repaired, [child]);
			expect(
				await adapter.readAccess({
					tenantId: tenant,
					resourceId: "folder-1",
					requiredEligibleSubjects: [actor],
					requestingPrincipals: [actor],
				}),
			).toBeUndefined();
			expect(
				await confirmSqliteGroupGraphIntegrity(
					{
						executor: repaired.executor,
						tables,
						teamType: "team",
						identityStability: "registry_incarnation",
						integrity: repaired.bootstrap,
					},
					{ tenantId: tenant, starts: [child] },
				),
			).toMatchObject({ effect: "unchanged" });
			expect(await graphState(repaired)).toBe("active");
		} finally {
			await repaired.close();
		}
	},
);

test("a public worker facade admits a four-link chain and refuses the fifth", async () => {
	const opened = await openWorker({ admit: false });
	try {
		expect(await opened.facade.activate(tenant)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		for (const id of ["n0", "n1", "n2", "n3", "n4", "n5", "d-left", "d-right", "d-bottom"]) {
			await opened.executor.query(
				`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, ?, '1')`,
				[tenant, id],
			);
		}
		const team = (id: string) => ({ type: "team" as const, id });
		for (let index = 1; index <= 4; index += 1) {
			expect(
				await opened.facade.link(tenant, team(`n${index}`), team(`n${index - 1}`)),
			).toMatchObject({ status: "applied", effect: "change" });
		}
		expect(await opened.facade.link(tenant, team("n5"), team("n4"))).toMatchObject({
			status: "refused",
		});
		expect(await opened.facade.link(tenant, team("d-left"), team("n0"))).toMatchObject({
			effect: "change",
		});
		expect(await opened.facade.link(tenant, team("d-right"), team("n0"))).toMatchObject({
			effect: "change",
		});
		expect(await opened.facade.link(tenant, team("d-bottom"), team("d-left"))).toMatchObject({
			effect: "change",
		});
		expect(await opened.facade.link(tenant, team("d-bottom"), team("d-right"))).toMatchObject({
			effect: "change",
		});
		const state = await opened.executor.query<{ state: string }>(
			`SELECT state FROM ${quoteIdentifier(["main", tables.groupGraph])} WHERE tenant_id = ?`,
			[tenant],
		);
		expect(state.rows[0]?.state).toBe("active");
		const edges = await opened.executor.query<{ count: number | bigint }>(
			`SELECT count(*) AS count FROM ${quoteIdentifier(["main", tables.groupEdge])} WHERE tenant_id = ?`,
			[tenant],
		);
		expect(Number(edges.rows[0]?.count ?? 0)).toBe(8);
		expect(
			await workerRefusal(opened.facade.link("other-tenant", team("n1"), team("n0"))),
		).toMatchObject({
			reason: "profile_unbound",
		});
	} finally {
		await opened.close();
	}
});

test("a second facade sharing control ids but not the action map cannot mutate the admitted graph", async () => {
	const opened = await openWorker({ admit: false });
	const { executor, bootstrap, store, sharing, identity } = opened;
	try {
		const longPaths = Array.from(
			{ length: 180 },
			(_, index) => `custom.field.${String(index).padStart(4, "0")}`,
		);
		const declared = defineGroupGraphCommands(controlPolicy, {
			bootstrapType: "tenant_admin",
			actions: commands.actions,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			providers: [
				{
					id: "local",
					graphIndependent: true,
					factPaths: ["z", "a", ...longPaths],
					factTypes: ["local", "beta"],
				},
			],
		});
		const same = defineGroupGraphCommands(controlPolicy, {
			bootstrapType: "tenant_admin",
			actions: commands.actions,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			providers: [
				{
					id: "local",
					graphIndependent: true,
					factPaths: [...longPaths].reverse().concat(["a", "z"]),
					factTypes: ["beta", "local"],
				},
			],
		});
		const swapped = defineGroupGraphCommands(controlPolicy, {
			bootstrapType: "tenant_admin",
			actions: {
				...commands.actions,
				link: "tenant_admin:graph_unlink",
				unlink: "tenant_admin:graph_link",
			},
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			providers: [
				{ id: "local", graphIndependent: true, factPaths: ["a", "z"], factTypes: ["local"] },
			],
		});
		const registry = () => ({
			async readEndpoint() {
				return { present: true as const, incarnation: "1" };
			},
		});
		const facadeFor = (bound: typeof declared) =>
			createSqliteGroupGraphFacade({
				executor,
				tables,
				teamType: "team",
				identityStability: "registry_incarnation",
				authority: {
					actor,
					commands: bound,
					integrity: bootstrap,
					policyStore: store,
					sharing,
					identity,
					registry,
				},
			});
		const admitted = facadeFor(declared);
		expect(await admitted.activate(tenant)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		const stored = await executor.query<{ control_configuration: string }>(
			`SELECT control_configuration FROM ${quoteIdentifier(["main", tables.groupGraph])} WHERE tenant_id = ?`,
			[tenant],
		);
		expect(stored.rows[0]?.control_configuration).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(await facadeFor(same).link(tenant, child, parent)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		const edges = async () => {
			const result = await executor.query<{ count: number | bigint }>(
				`SELECT count(*) AS count FROM ${quoteIdentifier(["main", tables.groupEdge])} WHERE tenant_id = ?`,
				[tenant],
			);
			return Number(result.rows[0]?.count ?? 0);
		};
		const before = await edges();
		expect(await workerRefusal(facadeFor(swapped).link(tenant, parent, root))).toMatchObject({
			reason: "profile_mismatch",
		});
		expect(await edges()).toBe(before);
		expect(await graphState(opened)).toBe("active");
	} finally {
		await opened.close();
	}
});
