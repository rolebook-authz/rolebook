/**
 * ROLEBOOK-111 on the enrolled writer: with a `groupGraph` adapter, an enrolled tenant's
 * `changeRole`/`revokeMember` of a team the manager is not in reads that team's own row (attested
 * on the snapshot's graph decision), runs the delegation ceiling, and never treats the target as
 * one of the manager's groups (no `SELF_PROMOTION`).
 *
 * TEST SETUP NOTE: the tenant is enrolled, activated and its roots created through the internal
 * hierarchy store fixture API (as in `hierarchy-commands.integration.test.ts`). Every Sharing
 * command below goes through the public `execute` and the enrolled writer.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalPolicyJson, definePolicy, type ResourceRef } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type PolicyStore,
	policyDigest,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	bindHierarchyCommandConfiguration,
	graphSnapshotDecision,
	hierarchyCommandConfigurationGeneration,
	hierarchyTypeGraph,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import { configureSqliteAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import { createSqliteHierarchyStore, hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
} from "../src/index.js";
import { createSqliteLocalIdentityProjection } from "../src/local-identity-projection.js";
import { applyPolicyCatalogRegistration } from "../src/policy-catalog.js";
import { createSqlitePolicyFence } from "../src/policy-store.js";
import { hierarchyFamily } from "./support.js";

const TENANT = "t1";
const EPOCH = "epoch-1";
const tables = hierarchyControlTables();
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const owner: ResourceRef = { type: "user", id: "owner" };
const manager: ResourceRef = { type: "user", id: "manager" };
const contractors: ResourceRef = { type: "team", id: "contractors" };
const writers: ResourceRef = { type: "team", id: "writers" };
const readers: ResourceRef = { type: "team", id: "readers" };
const crew: ResourceRef = { type: "team", id: "crew" };
const workspace = { type: "workspace", id: "w1" } as const;

const policy = definePolicy({
	version: "1",
	resources: {
		tenant_admin: {
			actions: ["root_create", "root_place", "enroll", "activate", "release", "repair"],
		},
		workspace: {
			actions: ["read", "write", "export", "manage", "delete", "move", "create", "add", "remove"],
		},
		// An inheriting child type: activation needs one. No folder is created.
		folder: { parent: "workspace", actions: ["read", "manage", "delete", "move"] },
	},
	roles: {
		workspace_owner: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:read" },
				{ effect: "allow", permission: "workspace:write" },
				{ effect: "allow", permission: "workspace:export" },
				{ effect: "allow", permission: "workspace:manage" },
			],
		},
		workspace_manager: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:read" },
				{ effect: "allow", permission: "workspace:manage" },
			],
		},
		workspace_contractor: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:read" },
				{ effect: "deny", permission: "workspace:export" },
			],
		},
		workspace_writer: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:read" },
				{ effect: "allow", permission: "workspace:write" },
			],
		},
		workspace_viewer: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "workspace:read" }],
		},
		folder_owner: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "folder:manage" },
			],
		},
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
});
const graph = hierarchyTypeGraph(policy.resources);
const commandMap = {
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
	types: {
		workspace: {
			delete: "workspace:delete",
			move: "workspace:move",
			createChild: "workspace:create",
			addChild: "workspace:add",
			removeChild: "workspace:remove",
		},
		folder: { delete: "folder:delete", move: "folder:move" },
	},
} as const;
const memberRoles = {
	manager: "workspace_manager",
	contractor: "workspace_contractor",
	writer: "workspace_writer",
	viewer: "workspace_viewer",
} as const;
const sharingConfig = (adapter: unknown) => ({
	adapter,
	memberRoles,
	ownershipRole: "workspace_owner",
	actions: { read: "workspace:read", write: "workspace:write", export: "workspace:export" },
	management: {
		members: "workspace:manage",
		invitations: "workspace:manage",
		ownership: "workspace:manage",
	},
});
const folderRoles = { viewer: "folder_viewer" } as const;
const folderConfig = (adapter: unknown) => ({
	adapter,
	memberRoles: folderRoles,
	ownershipRole: "folder_owner",
	actions: { read: "folder:read" },
	management: {
		members: "folder:manage",
		invitations: "folder:manage",
		ownership: "folder:manage",
	},
});

/** Directory membership: the manager is in `crew` only, never in the teams it tries to manage. */
const directTeams: Readonly<Record<string, readonly ResourceRef[]>> = { manager: [crew] };

async function publish(store: PolicyStore) {
	const digest = policyDigest(policy);
	const at = new Date();
	const actor = { type: "user", id: "op" };
	await store.saveVersion({
		version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: actor },
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor,
			occurredAt: at,
		},
	});
	const pointer = await store.readActivePointer();
	return store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: at,
		activatedBy: actor,
		audit: { id: crypto.randomUUID(), action: "policy.activated", digest, actor, occurredAt: at },
	});
}

const directories: string[] = [];
afterAll(() => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

async function setup(options: { readonly managerHints?: readonly ResourceRef[] } = {}) {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-graph-enrolled-ceiling-"));
	directories.push(directory);
	// The test's own admin connection for schema and seed rows; the executor opens its own.
	const db = new Database(join(directory, "db.sqlite"));
	db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0");
	const family = hierarchyFamily("workspace");
	const folders = hierarchyFamily("folder");
	for (const each of [family, folders]) {
		db.run(each.schema);
		for (const migration of createResourceSharingMigrations(each.descriptor)) db.run(migration.sql);
	}
	db.run(`CREATE TABLE tenant_admin (workspace_id TEXT NOT NULL, id TEXT NOT NULL,
  version TEXT NOT NULL, incarnation TEXT NOT NULL, PRIMARY KEY (workspace_id, id))`);
	db.run(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	const executor = createBunSqliteExecutor(join(directory, "db.sqlite"));
	await applyPolicyStoreMigrations(executor);
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [tables.prefix],
	});
	const store = createSqlitePolicyStore({ executor });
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
	expect(await publish(store)).toMatchObject({ status: "activated", generation: "1" });
	const identity = (subject: ResourceRef, groups: readonly ResourceRef[] = []) =>
		db.run(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, ?, ?, 1, 1, '[]', ?, '{}', NULL)`,
			[TENANT, subject.type, subject.id, JSON.stringify(groups)],
		);
	identity(owner);
	// The local projection's team hints for the manager; the directory supersedes them.
	identity(manager, options.managerHints ?? []);
	for (const team of [contractors, writers, readers, crew]) identity(team);
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const bound = bindHierarchyCommandConfiguration(
		policy,
		{ workspace: sharingConfig({}), folder: folderConfig({}) } as never,
		commandMap as never,
	);
	const generation = hierarchyCommandConfigurationGeneration("config-1", bound);
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: family.descriptor,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		fencePolicy: createSqlitePolicyFence(),
		groupGraph: {
			teamType: "team",
			identityStability: "registry_incarnation",
			integrity: bootstrap,
			directory: {
				async readDirectTeams(input: { readonly subject: ResourceRef }) {
					return directTeams[input.subject.id] ?? [];
				},
				async readEndpoint() {
					return { present: true as const, incarnation: "1" };
				},
			},
		},
	});
	const folderAdapter = createSqliteSharingAdapter({
		executor,
		resource: folders.descriptor,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		fencePolicy: createSqlitePolicyFence(),
	});
	for (const each of [adapter, folderAdapter])
		configureSqliteAdapterHierarchyReads(each, {
			authorityEpoch: EPOCH,
			configurationGeneration: generation,
			identity: projection.identity,
			fences: projection,
			bootstrap,
		});
	const sharing = await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				workspace: sharingConfig(adapter),
				folder: folderConfig(folderAdapter),
			} as never,
		}),
		identity: {
			async resolvePrincipal(): Promise<TenantPrincipal> {
				throw new Error("remote directory unavailable");
			},
			async matchesInvitationRecipient() {
				return false;
			},
		},
		invitationTokens: createHmacInvitationTokens(invitationKey),
		policyStore: store,
	});
	db.run(
		`INSERT INTO workspace (workspace_id, id, version, visibility) VALUES (?, 'w1', 'v1', 'private')`,
		[TENANT],
	);
	expect(
		await adapter.initializeResource({
			tenantId: TENANT,
			resourceId: workspace.id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		}),
	).toBe("applied");
	db.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[TENANT],
	);
	const hierarchy = createSqliteHierarchyStore({
		resources: ["workspace", "folder"].map((t) => hierarchyFamily(t).descriptor),
		executor,
		policyStore: { tablePrefix: "rolebook" },
		bootstrap,
	});
	await hierarchy.enroll(graph, {
		tenantId: TENANT,
		authorityEpoch: EPOCH,
		configurationGeneration: generation,
		policyGeneration: "1",
		tenantRolesRevision: "0",
		enrolledTypes: ["folder", "workspace"],
		bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
	});
	const activation = {
		tenantId: TENANT,
		authorityEpoch: EPOCH,
		policy,
		graph,
		inheritingTypes: ["folder"],
		configurations: (type: string) =>
			type === "workspace"
				? { memberRoles, ownershipRole: "workspace_owner" }
				: type === "folder"
					? { memberRoles: folderRoles, ownershipRole: "folder_owner" }
					: undefined,
		relations: [
			{ resourceType: "workspace", sharingTablePrefix: "workspace" },
			{ resourceType: "folder", sharingTablePrefix: "folder" },
		],
		configurationGeneration: generation,
		expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
	};
	expect(await hierarchy.inventoryBatch(activation as never)).toMatchObject({ status: "complete" });
	expect(
		await hierarchy.structure(
			graph,
			TENANT,
			{ authorityEpoch: EPOCH, states: ["building"] },
			{ kind: "create", target: workspace, parent: null },
		),
	).toMatchObject({ status: "applied" });
	expect(await hierarchy.activate(activation as never)).toMatchObject({ status: "activated" });
	const as = (actor: ResourceRef) => sharing.forTenant({ tenantId: TENANT, actor });
	for (const [subject, role] of [
		[manager, "manager"],
		[contractors, "contractor"],
		[writers, "writer"],
		[readers, "viewer"],
		[crew, "viewer"],
	] as const) {
		expect(
			await as(owner).execute({
				kind: "grantRole",
				resource: workspace,
				subject,
				role,
				idempotencyKey: `grant-${subject.id}`,
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
	}
	const memberRole = (subject: ResourceRef) =>
		(
			db
				.query(
					`SELECT role FROM workspace_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_type = ? AND subject_id = ?`,
				)
				.get(TENANT, workspace.id, subject.type, subject.id) as { role: string } | null
		)?.role;
	return {
		db: {
			async close() {
				await executor.close();
				db.close();
			},
		},
		adapter,
		as,
		memberRole,
	};
}

describe("enrolled group graph delegation ceiling (ROLEBOOK-111)", () => {
	for (const variant of [
		{ name: "directory lineage", hints: [] },
		{ name: "stale projection team hints", hints: [contractors, writers] },
	] as const) {
		test(`${variant.name}: an outside team's deny or higher role is FORBIDDEN, not SELF_PROMOTION`, async () => {
			const { db, as, memberRole } = await setup({ managerHints: variant.hints });
			try {
				for (const team of [contractors, writers]) {
					expect(
						await as(manager).execute({
							kind: "changeRole",
							resource: workspace,
							subject: team,
							role: "viewer",
							idempotencyKey: `change-${team.id}`,
						}),
					).toMatchObject({ ok: false, code: "FORBIDDEN" });
					expect(
						await as(manager).execute({
							kind: "revokeMember",
							resource: workspace,
							subject: team,
							idempotencyKey: `revoke-${team.id}`,
						}),
					).toMatchObject({ ok: false, code: "FORBIDDEN" });
				}
				expect(memberRole(contractors)).toBe("contractor");
				expect(memberRole(writers)).toBe("writer");
				// A role within the manager's ceiling still changes and revokes.
				expect(
					await as(manager).execute({
						kind: "changeRole",
						resource: workspace,
						subject: readers,
						role: "manager",
						idempotencyKey: "change-readers",
					}),
				).toMatchObject({ ok: true, code: "APPLIED" });
				expect(memberRole(readers)).toBe("manager");
				expect(
					await as(manager).execute({
						kind: "revokeMember",
						resource: workspace,
						subject: readers,
						idempotencyKey: "revoke-readers",
					}),
				).toMatchObject({ ok: true, code: "APPLIED" });
				expect(memberRole(readers)).toBeUndefined();
				// The manager's own directory team is still its group: changing it is self-promotion.
				expect(
					await as(manager).execute({
						kind: "changeRole",
						resource: workspace,
						subject: crew,
						role: "viewer",
						idempotencyKey: "change-crew",
					}),
				).toMatchObject({ ok: false, code: "SELF_PROMOTION" });
			} finally {
				await db.close();
			}
		}, 60_000);
	}

	test("the flat entry is never served for an enrolled tenant", async () => {
		const { db, adapter } = await setup();
		try {
			// A writer-shaped flat read without the evaluating runtime is not served (enrolled tenants
			// are read only through the hierarchy), so no snapshot or graph decision leaks from it.
			const state = await adapter
				.readAccess({
					tenantId: TENANT,
					resourceId: workspace.id,
					requiredEligibleSubjects: [manager],
					requestingPrincipals: [manager, contractors],
				})
				.then(
					(value) => value,
					(error: unknown) => error,
				);
			expect(state).toMatchObject({ code: "HIERARCHY_UNAVAILABLE" });
			expect(graphSnapshotDecision(state as object)).toBeUndefined();
		} finally {
			await db.close();
		}
	});
});

test("enrolled upgrades respect the management deadline", async () => {
	const { as, db } = await setup();
	try {
		const end = new Date(Date.now() + 3600000);
		expect(
			await as(owner).execute({
				kind: "changeRole",
				resource: workspace,
				subject: manager,
				role: "manager",
				expiresAt: end,
				idempotencyKey: "bound-manager",
			}),
		).toMatchObject({ code: "APPLIED" });
		const change = {
			kind: "changeRole",
			resource: workspace,
			subject: readers,
			role: "manager",
		} as const;
		expect(
			await as(manager).execute({ ...change, idempotencyKey: "upgrade-permanent" }),
		).toMatchObject({ code: "FORBIDDEN" });
		expect(
			await as(manager).execute({ ...change, expiresAt: end, idempotencyKey: "upgrade-bounded" }),
		).toMatchObject({ code: "APPLIED" });
	} finally {
		await db.close();
	}
});
