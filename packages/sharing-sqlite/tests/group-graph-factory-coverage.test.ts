/**
 * Source-index construction of the SQLite graph facade. The installed consumer test imports the
 * package root; this file imports `src/index` so the public factory is measured on source.
 */
import { expect, test } from "bun:test";
import { definePolicy, trustedResource, type ResourceRef } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	HierarchyUnavailableError,
} from "@rolebook/sharing";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyPolicyCatalogRegistration,
	createHierarchyControlMigrations,
	createPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqliteGroupGraphControl,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyStore,
	type ParameterizedSqliteExecutor,
	type SqliteResourceDescriptor,
} from "../src/index.js";
import { policyStoreTables } from "../src/policy-store.js";
import { quoteIdentifier } from "../src/schema.js";
import { sqlExec, sqlRun } from "./support.js";

const tenant = "t-factory";
const held = "t-held";
const actor: ResourceRef = { type: "user", id: "ada" };
const child: ResourceRef = { type: "team", id: "child" };
const parent: ResourceRef = { type: "team", id: "parent" };
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

const actions = {
	activate: "tenant_admin:graph_activate",
	link: "tenant_admin:graph_link",
	unlink: "tenant_admin:graph_unlink",
	repairUnlink: "tenant_admin:graph_repair_unlink",
	heightRepair: "tenant_admin:graph_height_repair",
	release: "tenant_admin:graph_release",
} as const;

const policy = definePolicy({
	resources: {
		tenant_admin: {
			actions: [
				"graph_activate",
				"graph_link",
				"graph_unlink",
				"graph_repair_unlink",
				"graph_height_repair",
				"graph_release",
			],
		},
		project: { actions: ["read", "delete", "move", "manage"] },
	},
	roles: {
		control: {
			scope: "tenant_admin",
			rules: (Object.keys(actions) as (keyof typeof actions)[]).map((name) => ({
				effect: "allow" as const,
				permission: actions[name],
			})),
		},
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "allow" as const, permission: "project:delete" },
				{ effect: "allow" as const, permission: "project:move" },
				{ effect: "allow" as const, permission: "project:manage" },
			],
		},
		project_member: {
			scope: "project",
			rules: [{ effect: "allow" as const, permission: "project:read" }],
		},
	},
});

const project = {
	resourceType: "project",
	table: "project",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [], {
			visibility: String(row.visibility),
		}),
} as const satisfies SqliteResourceDescriptor;

async function refused(operation: Promise<unknown>): Promise<unknown> {
	try {
		await operation;
	} catch (error) {
		return error;
	}
	throw new Error("expected the graph operation to be refused");
}

async function open() {
	const database = createBunSqliteExecutor(":memory:");
	await sqlExec(database, "PRAGMA foreign_keys=ON");
	await sqlExec(
		database,
		`CREATE TABLE project (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`,
	);
	await sqlRun(
		database,
		`INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, 'project-a', 'v1', 'private')`,
		[tenant],
	);
	for (const migration of createResourceSharingMigrations(project))
		await sqlExec(database, migration.sql);
	for (const migration of createHierarchyControlMigrations())
		await sqlExec(database, migration.sql);
	for (const migration of createPolicyStoreMigrations()) await sqlExec(database, migration.sql);
	await sqlExec(
		database,
		`CREATE TABLE tenant_admin (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`,
	);
	await sqlRun(
		database,
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[tenant],
	);
	await sqlExec(
		database,
		`CREATE TABLE team (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id))`,
	);
	await sqlRun(
		database,
		`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, 'child', '1'), (?, 'parent', '1')`,
		[tenant, tenant],
	);
	await sqlExec(
		database,
		`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`,
	);
	await sqlRun(
		database,
		`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', 'ada', 1, 1, ?, '[]', '{}', NULL)`,
		[
			tenant,
			JSON.stringify([
				{
					subject: actor,
					role: "control",
					scope: { resource: { type: "tenant_admin", id: "admin" }, appliesTo: "self" },
				},
			]),
		],
	);
	const executor = database;
	const registry = (tx: ParameterizedSqliteExecutor) => ({
		async readEndpoint(group: ResourceRef) {
			const result = await tx.query<{ incarnation: string }>(
				`SELECT incarnation FROM team WHERE tenant_id = ? AND id = ?`,
				[tenant, group.id],
			);
			const row = result.rows[0];
			return row
				? { present: true as const, incarnation: row.incarnation }
				: { present: false as const };
		},
	});
	return { database, executor, registry };
}

async function prepared() {
	const world = await open();
	await applyPolicyCatalogRegistration(world.executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: ["rolebook_control"],
	});
	const store = createSqlitePolicyStore({ executor: world.executor });
	const sharing = await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					adapter: createMemorySharingAdapter({ fencePolicy: () => true }),
					ownershipRole: "project_owner",
					memberRoles: { member: "project_member" },
					actions: { read: "project:read", delete: "project:delete", move: "project:move" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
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
	const bootstrap = {
		policyStore: { tablePrefix: "rolebook" },
		descriptor: {
			resourceType: "tenant_admin",
			table: "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		},
	} as const;
	const control = (
		boundActions: {
			readonly activate: string;
			readonly link: string;
			readonly unlink: string;
			readonly repairUnlink: string;
			readonly heightRepair: string;
			readonly release: string;
		},
		factPaths: readonly string[],
		factTypes: readonly string[],
	) =>
		createSqliteGroupGraphControl({
			executor: world.executor,
			teamType: "team",
			identityStability: "registry_incarnation",
			actor,
			policy,
			bootstrapType: "tenant_admin",
			actions: boundActions,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			providers: [{ id: "local", graphIndependent: true, factPaths, factTypes }],
			policyStore: store,
			sharing,
			identity,
			bootstrap,
			registry: world.registry,
		});
	return { ...world, control };
}

test("the source factory activates a graph and keeps a reordered provider on that digest", async () => {
	const world = await prepared();
	const admitted = world.control(actions, ["z", "a"], ["local", "beta"]);
	expect(await admitted.facade.activate(tenant)).toMatchObject({
		status: "applied",
		effect: "activated",
	});
	const stored = await world.executor.query<{ control_configuration: string }>(
		`SELECT control_configuration FROM ${quoteIdentifier(["main", admitted.tables.groupGraph])} WHERE tenant_id = ?`,
		[tenant],
	);
	expect(stored.rows[0]?.control_configuration).toMatch(/^sha256:[0-9a-f]{64}$/);
	const equivalent = world.control(actions, ["a", "z"], ["beta", "local"]);
	expect(await equivalent.facade.link(tenant, child, parent)).toMatchObject({
		status: "applied",
		effect: "change",
	});
	const swapped = world.control(
		{ ...actions, link: actions.unlink, unlink: actions.link },
		["a"],
		["local"],
	);
	expect(await refused(swapped.facade.link(tenant, parent, child))).toMatchObject({
		reason: "profile_mismatch",
	});
	const edges = await world.executor.query<{ count: number | bigint }>(
		`SELECT count(*) AS count FROM ${quoteIdentifier(["main", admitted.tables.groupEdge])} WHERE tenant_id = ?`,
		[tenant],
	);
	expect(Number(edges.rows[0]?.count ?? 0)).toBe(1);
	await world.database.close();
});

test("a control command refuses a store with no active policy version", async () => {
	const world = await prepared();
	const admitted = world.control(actions, ["a"], ["local"]);
	const active = quoteIdentifier(["main", policyStoreTables().active]);
	await world.executor.query(
		`UPDATE ${active} SET generation = 0, digest = NULL WHERE singleton = 1`,
	);
	expect(await refused(admitted.facade.activate(tenant))).toMatchObject({
		reason: "policy_incompatible",
	});
	const graphs = await world.executor.query<{ count: number | bigint }>(
		`SELECT count(*) AS count FROM ${quoteIdentifier(["main", admitted.tables.groupGraph])}`,
	);
	expect(Number(graphs.rows[0]?.count ?? 0)).toBe(0);
	await world.database.close();
});

test("building and quarantined hierarchy admissions refuse graph activation", async () => {
	const world = await prepared();
	const admitted = world.control(actions, ["a"], ["local"]);
	const barrier = quoteIdentifier(["main", admitted.tables.barrier]);
	const admission = quoteIdentifier(["main", admitted.tables.admission]);
	await world.executor.query(`INSERT INTO ${barrier} (tenant_id, revision) VALUES (?, 0)`, [held]);
	await world.executor.query(
		`INSERT INTO ${admission} (
  tenant_id, state, lifecycle_generation, authority_epoch, protocol_floor, configuration_generation,
  policy_generation, tenant_roles_revision, enrolled_types, bootstrap_type, bootstrap_id,
  bootstrap_incarnation, policy_store_id, policy_control_profile_id, policy_active_digest,
  policy_catalog_generation
) VALUES (?, 'building', 1, 'epoch-1', 1, 'cfg', 0, 0, '[]', 'tenant_admin', 'admin', '1', 'store', ?, 'none', 0)`,
		[held, admitted.tables.profileId],
	);
	const building = await refused(admitted.facade.activate(held));
	expect(building).toBeInstanceOf(HierarchyUnavailableError);
	expect(building).toMatchObject({ reason: "building" });
	await world.executor.query(
		`UPDATE ${admission} SET state = 'quarantined', resumes_state = 'active', quarantine_reason = 'missing_row' WHERE tenant_id = ?`,
		[held],
	);
	const quarantined = await refused(admitted.facade.activate(held));
	expect(quarantined).toBeInstanceOf(HierarchyUnavailableError);
	expect(quarantined).toMatchObject({ reason: "quarantined" });
	const graphs = await world.executor.query<{ count: number | bigint }>(
		`SELECT count(*) AS count FROM ${quoteIdentifier(["main", admitted.tables.groupGraph])} WHERE tenant_id = ?`,
		[held],
	);
	expect(Number(graphs.rows[0]?.count ?? 0)).toBe(0);
	await world.database.close();
});
