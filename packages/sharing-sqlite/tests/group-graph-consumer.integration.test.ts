/**
 * Installed public entry for the SQLite graph facade. Imports only the package root and the
 * supported `./bun` and `./bun-query` subpaths: no branded authority cast and no internal command
 * compiler. `createSqliteGroupGraphControl` is published from the package index. The hierarchy
 * control actor factory is source-module-only and is not used here.
 *
 * The receipt and group-actor cases run on the public default worker (`./bun-query`). Release is
 * called with the tenant only; the facade has no receipt argument.
 */
import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	HierarchyUnavailableError,
} from "@rolebook/sharing";
import {
	applyPolicyCatalogRegistration,
	createHierarchyControlMigrations,
	createPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqliteGroupGraphControl,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	quoteIdentifier,
	type ParameterizedSqliteExecutor,
	type SqliteResourceDescriptor,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";
import { sqlExec, sqlRun } from "./support.js";

const tenant = "t-consumer";
const actor: ResourceRef = { type: "user", id: "ada" };
const child: ResourceRef = { type: "team", id: "child" };
const parent: ResourceRef = { type: "team", id: "parent" };
const root: ResourceRef = { type: "team", id: "root" };
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

const graphActions = [
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;

const policy = definePolicy({
	resources: {
		tenant_admin: { actions: [...graphActions] },
		project: { actions: ["read", "delete", "move", "manage"] },
	},
	roles: {
		control: {
			scope: "tenant_admin",
			rules: [
				{ effect: "allow" as const, permission: "tenant_admin:graph_activate" },
				{ effect: "allow" as const, permission: "tenant_admin:graph_link" },
				{ effect: "allow" as const, permission: "tenant_admin:graph_unlink" },
				{ effect: "allow" as const, permission: "tenant_admin:graph_repair_unlink" },
				{ effect: "allow" as const, permission: "tenant_admin:graph_height_repair" },
				{ effect: "allow" as const, permission: "tenant_admin:graph_release" },
			],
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

const actions = {
	activate: "tenant_admin:graph_activate",
	link: "tenant_admin:graph_link",
	unlink: "tenant_admin:graph_unlink",
	repairUnlink: "tenant_admin:graph_repair_unlink",
	heightRepair: "tenant_admin:graph_height_repair",
	release: "tenant_admin:graph_release",
} as const;

const longPaths = Array.from(
	{ length: 180 },
	(_, index) => `custom.field.${String(index).padStart(4, "0")}`,
);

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
	throw new Error("Expected the graph operation to be refused");
}

test("the public sqlite entry activates a graph facade and binds its configuration digest", async () => {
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
		`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, 'child', '1'), (?, 'parent', '1'), (?, 'root', '1')`,
		[tenant, tenant, tenant],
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
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: ["rolebook_control"],
	});
	const store = createSqlitePolicyStore({ executor });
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
	const controlFor = (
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
			executor,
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
			registry,
		});
	const admitted = controlFor(actions, ["z", "a", ...longPaths], ["local", "beta"]);
	expect(await admitted.facade.activate(tenant)).toMatchObject({
		status: "applied",
		effect: "activated",
	});
	const stored = await executor.query<{ control_configuration: string }>(
		`SELECT control_configuration FROM ${quoteIdentifier(["main", admitted.tables.groupGraph])} WHERE tenant_id = ?`,
		[tenant],
	);
	expect(stored.rows[0]?.control_configuration).toMatch(/^sha256:[0-9a-f]{64}$/);
	expect(stored.rows[0]?.control_configuration.length).toBe(71);
	const equivalent = controlFor(actions, [...longPaths].reverse().concat(["a", "z"]), [
		"beta",
		"local",
	]);
	expect(await equivalent.facade.link(tenant, child, parent)).toMatchObject({
		status: "applied",
		effect: "change",
	});
	const edges = async () => {
		const result = await executor.query<{ count: number | bigint }>(
			`SELECT count(*) AS count FROM ${quoteIdentifier(["main", admitted.tables.groupEdge])} WHERE tenant_id = ?`,
			[tenant],
		);
		return Number(result.rows[0]?.count ?? 0);
	};
	const before = await edges();
	const swapped = controlFor(
		{ ...actions, link: actions.unlink, unlink: actions.link },
		["a", "z"],
		["local"],
	);
	expect(await refused(swapped.facade.link(tenant, parent, root))).toMatchObject({
		reason: "profile_mismatch",
	});
	expect(await edges()).toBe(before);
	const node = quoteIdentifier(["main", admitted.tables.groupNode]);
	await executor.query(
		`UPDATE ${node} SET parent_set_revision = 'nope' WHERE tenant_id = ? AND group_id = ?`,
		[tenant, "child"],
	);
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: project,
		lockEligibleSubjects: async () => true,
		groupGraph: {
			teamType: "team",
			identityStability: "registry_incarnation",
			integrity: admitted.integrity,
			directory: {
				async readDirectTeams() {
					return [child];
				},
				async readEndpoint() {
					return { present: true as const, incarnation: "1" };
				},
			},
		},
	});
	const failure = await refused(
		adapter.readAccess({
			tenantId: tenant,
			resourceId: "project-a",
			requiredEligibleSubjects: [actor],
			requestingPrincipals: [actor],
		}),
	);
	expect(failure).toBeInstanceOf(HierarchyUnavailableError);
	expect(failure).toMatchObject({ reason: "graph_corrupt" });
	const state = await executor.query<{ state: string }>(
		`SELECT state FROM ${quoteIdentifier(["main", admitted.tables.groupGraph])} WHERE tenant_id = ?`,
		[tenant],
	);
	expect(state.rows[0]?.state).toBe("quarantined");
	await database.close();
});

const workerDirectories: string[] = [];
afterAll(() => {
	for (const directory of workerDirectories) rmSync(directory, { recursive: true, force: true });
});

const projectResource = { type: "project", id: "project-a" } as const;
const bea: ResourceRef = { type: "user", id: "bea" };
const zed: ResourceRef = { type: "user", id: "zed" };
const teamActor: ResourceRef = { type: "team", id: "parent" };

function controlAssignment(subject: ResourceRef): string {
	return JSON.stringify([
		{
			subject,
			role: "control",
			scope: { resource: { type: "tenant_admin", id: "admin" }, appliesTo: "self" },
		},
	]);
}

interface RepairProgress {
	readonly phase: string;
	readonly lifecycleGeneration: string;
	readonly structuralAllocator: string;
	readonly profileId: string;
}

async function repairUntilComplete(
	facade: {
		repairBatch(
			tenantId: string,
			start: boolean,
			limit: number,
		): Promise<{ readonly status: string; readonly progress?: RepairProgress }>;
	},
	start: boolean,
): Promise<RepairProgress> {
	let progress: RepairProgress | undefined;
	let resume = start;
	for (let step = 0; step < 48; step += 1) {
		const batch = await facade.repairBatch(tenant, resume, 32);
		resume = false;
		expect(batch.status).toBe("applied");
		if (batch.status !== "applied" || batch.progress === undefined)
			throw new Error("repair batch did not report progress");
		progress = batch.progress;
		if (progress.phase === "complete" || progress.phase === "failed") break;
	}
	expect(progress?.phase).toBe("complete");
	if (progress === undefined) throw new Error("repair progress missing");
	return progress;
}

/**
 * One default-worker database: graph control from the published factory, and a Sharing instance
 * whose project adapter uses that same integrity and the local identity projection.
 */
async function openWorkerGraph() {
	const workerDirectory = mkdtempSync(join(tmpdir(), "rolebook-graph-consumer-"));
	workerDirectories.push(workerDirectory);
	const path = join(workerDirectory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000");
	admin.exec(`CREATE TABLE project (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	admin.run(
		`INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, 'project-a', 'v1', 'private'), (?, 'project-b', 'v1', 'private')`,
		[tenant, tenant],
	);
	for (const migration of createResourceSharingMigrations(project)) admin.exec(migration.sql);
	for (const migration of createHierarchyControlMigrations()) admin.exec(migration.sql);
	for (const migration of createPolicyStoreMigrations()) admin.exec(migration.sql);
	admin.exec(`CREATE TABLE tenant_admin (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	admin.run(
		`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, 'admin', 'v1', '1')`,
		[tenant],
	);
	admin.exec(`CREATE TABLE team (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id))`);
	admin.run(
		`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, 'child', '1'), (?, 'parent', '1')`,
		[tenant, tenant],
	);
	admin.exec(`CREATE TABLE team_member (
  tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`);
	admin.run(`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, 'child', 'bea')`, [
		tenant,
	]);
	admin.exec(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	const identityRow = `INSERT INTO identity_projection
  (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, ?, ?, 1, 1, ?, ?, '{}', NULL)`;
	admin.run(identityRow, [tenant, "user", "ada", controlAssignment(actor), "[]"]);
	admin.run(identityRow, [
		tenant,
		"user",
		"bea",
		"[]",
		JSON.stringify([{ type: "team", id: "child" }]),
	]);
	admin.run(identityRow, [tenant, "user", "zed", "[]", "[]"]);
	admin.run(identityRow, [tenant, "team", "parent", "[]", "[]"]);
	admin.close();

	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 2 });
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: ["rolebook_control"],
	});
	const store = createSqlitePolicyStore({ executor });
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const controlSharing = await createVersionedSharing({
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
	const admitted = createSqliteGroupGraphControl({
		executor,
		teamType: "team",
		identityStability: "registry_incarnation",
		actor,
		policy,
		bootstrapType: "tenant_admin",
		actions,
		controlBindingId: "control-binding",
		normalBindingId: "graph-binding",
		providers: [{ id: "local", graphIndependent: true, factPaths: ["a"], factTypes: ["local"] }],
		policyStore: store,
		sharing: controlSharing,
		identity: projection,
		bootstrap,
		registry: (tx) => ({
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
		}),
	});
	const directory = {
		async readDirectTeams(input: {
			readonly executor: ParameterizedSqliteExecutor;
			readonly tenantId: string;
			readonly subject: ResourceRef;
		}) {
			const result = await input.executor.query<{ team_id: string }>(
				`SELECT team_id FROM team_member WHERE tenant_id = ? AND user_id = ? ORDER BY team_id`,
				[input.tenantId, input.subject.id],
			);
			return result.rows.map((row) => ({ type: "team" as const, id: row.team_id }));
		},
		async readEndpoint(input: {
			readonly executor: ParameterizedSqliteExecutor;
			readonly tenantId: string;
			readonly group: ResourceRef;
		}) {
			const result = await input.executor.query<{ incarnation: string }>(
				`SELECT incarnation FROM team WHERE tenant_id = ? AND id = ?`,
				[input.tenantId, input.group.id],
			);
			const row = result.rows[0];
			return row
				? { present: true as const, incarnation: row.incarnation }
				: { present: false as const };
		},
	};
	const projectAdapter = createSqliteSharingAdapter({
		executor,
		resource: project,
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
		fencePolicy: createSqlitePolicyFence(),
		groupGraph: {
			teamType: "team",
			identityStability: "registry_incarnation",
			integrity: admitted.integrity,
			directory,
		},
	});
	expect(
		await projectAdapter.initializeResource({
			tenantId: tenant,
			resourceId: "project-a",
			owner: actor,
			actor,
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
		}),
	).toBe("applied");
	expect(await admitted.facade.activate(tenant)).toMatchObject({
		status: "applied",
		effect: "activated",
	});
	expect(await admitted.facade.link(tenant, child, parent)).toMatchObject({
		status: "applied",
		effect: "change",
	});
	const decisions = await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					adapter: projectAdapter,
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
			async resolvePrincipal(input) {
				const resolved = await projection.identity.resolvePrincipalInTransaction({
					executor,
					tenantId: input.tenantId,
					subject: input.subject,
				});
				return resolved.principal;
			},
			async matchesInvitationRecipient() {
				return false;
			},
		},
		invitationTokens: createHmacInvitationTokens(invitationKey),
		refreshIntervalMs: 60_000,
		maxStalenessMs: 60_000,
	});
	const nodeTable = quoteIdentifier(["main", admitted.tables.groupNode]);
	const graphTable = quoteIdentifier(["main", admitted.tables.groupGraph]);
	const state = async () => {
		const result = await executor.query<{ state: string }>(
			`SELECT state FROM ${graphTable} WHERE tenant_id = ?`,
			[tenant],
		);
		return result.rows[0]?.state;
	};
	const auditCount = async () => {
		const result = await executor.query<{ count: number | bigint }>(
			`SELECT count(*) AS count FROM project_rolebook_audit WHERE tenant_id = ?`,
			[tenant],
		);
		return Number(result.rows[0]?.count ?? 0);
	};
	const memberCount = async () => {
		const result = await executor.query<{ count: number | bigint }>(
			`SELECT count(*) AS count FROM project_rolebook_member WHERE tenant_id = ?`,
			[tenant],
		);
		return Number(result.rows[0]?.count ?? 0);
	};
	const owners = async (resourceId: string) => {
		const result = await executor.query<{ subject_type: string; subject_id: string }>(
			`SELECT subject_type, subject_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?`,
			[tenant, resourceId],
		);
		return result.rows;
	};
	return {
		executor,
		facade: admitted.facade,
		projectAdapter,
		decisions,
		nodeTable,
		state,
		auditCount,
		memberCount,
		owners,
		close: () => executor.close(),
	};
}

test("a held repair result cannot release after a later run, and a fresh verified repair can", async () => {
	const world = await openWorkerGraph();
	try {
		await world.executor.query(
			`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, 'child', 'ada')`,
			[tenant],
		);
		await world.executor.query(
			`UPDATE ${world.nodeTable} SET down = 9 WHERE tenant_id = ? AND group_id = ?`,
			[tenant, "child"],
		);
		const failure = await refused(
			world.projectAdapter.readAccess({
				tenantId: tenant,
				resourceId: "project-a",
				requiredEligibleSubjects: [actor],
				requestingPrincipals: [actor],
			}),
		);
		expect(failure).toBeInstanceOf(HierarchyUnavailableError);
		expect(failure).toMatchObject({ reason: "graph_corrupt" });
		expect(await world.state()).toBe("quarantined");
		expect(await world.facade.release(tenant)).toMatchObject({
			status: "refused",
			refusal: "not_verified",
		});
		expect(await world.state()).toBe("quarantined");

		const held = await repairUntilComplete(world.facade, true);
		const cached = JSON.parse(JSON.stringify(held)) as {
			phase: string;
			lifecycleGeneration: string;
		};
		cached.phase = "complete";
		cached.lifecycleGeneration = "999";
		const restarted = await world.facade.repairBatch(tenant, true, 32);
		expect(restarted.status).toBe("applied");
		if (restarted.status !== "applied" || restarted.progress === undefined)
			throw new Error("restarted repair did not report progress");
		expect(restarted.progress.phase).not.toBe("complete");
		expect(await world.facade.release(tenant)).toMatchObject({
			status: "refused",
			refusal: "not_verified",
		});
		expect(await world.state()).toBe("quarantined");
		expect(cached.phase).toBe("complete");
		expect(cached.lifecycleGeneration).toBe("999");
		expect(held.phase).toBe("complete");

		const current = await repairUntilComplete(world.facade, false);
		expect(current.lifecycleGeneration).not.toBe(held.lifecycleGeneration);
		expect(await world.facade.release(tenant)).toMatchObject({
			status: "applied",
			effect: "released",
		});
		expect(await world.state()).toBe("active");
	} finally {
		await world.close();
	}
}, 30_000);

test("an active graph lets a member of a child team read and never lets that team act or own", async () => {
	const world = await openWorkerGraph();
	try {
		await world.executor.query(
			`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES (?, 'project-a', 'team', 'parent', 'member', 0, 'user', 'ada')`,
			[tenant],
		);
		const tenantApi = (subject: ResourceRef) =>
			world.decisions.forTenant({ tenantId: tenant, actor: subject });
		expect(
			await tenantApi(bea).authorize({ resource: projectResource, action: "read" }),
		).toMatchObject({ allowed: true });
		expect(
			await tenantApi(bea).authorize({ resource: projectResource, action: "delete" }),
		).toMatchObject({ allowed: false });
		expect(
			await tenantApi(zed).authorize({ resource: projectResource, action: "read" }),
		).toMatchObject({ allowed: false });

		const owners = await world.owners("project-a");
		const members = await world.memberCount();
		const audits = await world.auditCount();
		expect(
			await tenantApi(teamActor).authorize({ resource: projectResource, action: "read" }),
		).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		expect(
			await tenantApi(teamActor).execute({
				kind: "grantRole",
				resource: projectResource,
				subject: zed,
				role: "member",
				idempotencyKey: "team-acts",
			}),
		).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
		expect(
			await tenantApi(actor).execute({
				kind: "transferOwnership",
				resource: projectResource,
				to: teamActor,
				idempotencyKey: "team-owns",
			}),
		).toMatchObject({ ok: false, code: "GROUP_CANNOT_OWN" });
		expect(
			await world.projectAdapter.initializeResource({
				tenantId: tenant,
				resourceId: "project-b",
				owner: teamActor,
				actor,
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
			}),
		).toBe("group_owner");
		expect(await world.owners("project-a")).toEqual(owners);
		expect(await world.owners("project-b")).toEqual([]);
		expect(await world.memberCount()).toBe(members);
		expect(await world.auditCount()).toBe(audits);
		expect(await world.state()).toBe("active");

		expect(await world.facade.unlink(tenant, child, parent)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		expect(
			await tenantApi(bea).authorize({ resource: projectResource, action: "read" }),
		).toMatchObject({ allowed: false });
		expect(await world.memberCount()).toBe(members);
		expect(await world.owners("project-a")).toEqual(owners);
	} finally {
		await world.close();
	}
}, 30_000);
