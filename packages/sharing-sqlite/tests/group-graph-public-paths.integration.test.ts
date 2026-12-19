/**
 * Public graph-first hierarchy enrollment, and graph-only (no hierarchy admission) Sharing
 * mutations. The enrolled runner is not on these paths.
 */
import { expect, test } from "bun:test";
import {
	canonicalPolicyJson,
	definePolicy,
	type ResourceRef,
	trustedResource,
} from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	createVersionedSharing,
	defineSharing,
	policyDigest,
	type PolicyStore,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	bindHierarchyCommandConfiguration,
	defineGroupGraphCommands,
	hierarchyCommandConfigurationGeneration,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteExecutor } from "../src/bun.js";
import { createSqliteGroupGraphFacade } from "../src/group-graph-commands.js";
import { createSqliteBootstrapIntegrity } from "../src/hierarchy-bootstrap.js";
import { createSqliteHierarchyControl } from "../src/hierarchy-control.js";
import { configureSqliteAdapterHierarchyReads } from "../src/hierarchy-reads.js";
import { hierarchyControlTables } from "../src/hierarchy-store.js";
import {
	applyPolicyCatalogRegistration,
	createHierarchyControlMigrations,
	createPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	quoteIdentifier,
	type ParameterizedSqliteExecutor,
} from "../src/index.js";
import type { SqliteResourceDescriptor } from "../src/schema.js";
import { sqlExec, sqlRun } from "./support.js";

const tenant = "t-public";
const ada: ResourceRef = { type: "user", id: "ada" };
const cy: ResourceRef = { type: "user", id: "cy" };
const iva: ResourceRef = { type: "user", id: "iva" };
const parent: ResourceRef = { type: "team", id: "parent" };
const child: ResourceRef = { type: "team", id: "child" };
const admin: ResourceRef = { type: "tenant_admin", id: "admin" };
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const tables = hierarchyControlTables();

const graphActions = [
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;
const hierarchyActions = [
	"root_create",
	"root_place",
	"enroll",
	"activate",
	"release",
	"repair",
] as const;

const policy = definePolicy({
	resources: {
		tenant_admin: { actions: [...graphActions, ...hierarchyActions] },
		project: { actions: ["read", "delete", "move", "manage"] },
	},
	roles: {
		control: {
			scope: "tenant_admin",
			rules: [...graphActions, ...hierarchyActions].map((action) => ({
				effect: "allow" as const,
				permission: `tenant_admin:${action}`,
			})),
		},
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "allow" as const, permission: "project:manage" },
				{ effect: "allow" as const, permission: "project:delete" },
				{ effect: "allow" as const, permission: "project:move" },
			],
		},
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow" as const, permission: "project:read" },
				{ effect: "allow" as const, permission: "project:manage" },
			],
		},
		project_member: {
			scope: "project",
			rules: [{ effect: "allow" as const, permission: "project:read" }],
		},
	},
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
	types: { project: { delete: "project:delete", move: "project:move" } },
} as const;

const graphCommands = defineGroupGraphCommands(policy, {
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

function principal(subject: ResourceRef, group = false): TenantPrincipal {
	return Object.freeze({
		eligible: true,
		subject,
		tenantScope: Object.freeze({ type: "workspace", id: tenant }),
		assignments: Object.freeze(
			subject.id === "ada"
				? [
						{
							subject: ada,
							role: "control",
							scope: { resource: admin, appliesTo: "self" as const },
						},
					]
				: [],
		),
		groups: Object.freeze(subject.id === "cy" ? [{ type: "crew", id: "crew-1" }] : []),
		...(group ? { group: true } : {}),
	});
}

async function publish(store: PolicyStore) {
	const digest = policyDigest(policy);
	const at = new Date("2026-01-01T00:00:00.000Z");
	const publisher = { type: "user", id: "op" };
	await store.saveVersion({
		version: {
			digest,
			document: canonicalPolicyJson(policy),
			createdAt: at,
			createdBy: publisher,
		},
		audit: {
			id: "audit-policy",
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
			id: "audit-activate",
			action: "policy.activated",
			digest,
			actor: publisher,
			occurredAt: at,
		},
	});
}

async function openDatabase(seedProject = true) {
	const database = createBunSqliteExecutor(":memory:");
	await sqlExec(database, "PRAGMA foreign_keys=ON");
	await sqlExec(
		database,
		`CREATE TABLE project (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`,
	);
	if (seedProject)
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
		`CREATE TABLE team_member (
  tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`,
	);
	await sqlRun(
		database,
		`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, 'child', 'cy')`,
		[tenant],
	);
	await sqlExec(
		database,
		`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`,
	);
	const assignment = JSON.stringify([
		{ subject: ada, role: "control", scope: { resource: admin, appliesTo: "self" } },
	]);
	for (const [type, id, assignments] of [
		["user", "ada", assignment],
		["user", "cy", "[]"],
		["user", "iva", "[]"],
		["team", "parent", "[]"],
		["team", "child", "[]"],
	] as const)
		await sqlRun(
			database,
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, ?, ?, 1, 1, ?, '[]', '{}', NULL)`,
			[tenant, type, id, assignments],
		);
	return database;
}

test("graph-first public enroll uses protocol floor 2 and rolls a mismatched digest back", async () => {
	const database = await openDatabase(false);
	const executor = database;
	try {
		await applyPolicyCatalogRegistration(executor, {
			policyStore: { tablePrefix: "rolebook" },
			controlPrefixes: [tables.prefix],
		});
		const store = createSqlitePolicyStore({ executor });
		expect(await publish(store)).toMatchObject({ status: "activated" });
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
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
		const bound = bindHierarchyCommandConfiguration(
			policy,
			{ project: { management: { members: "project:manage" } } },
			hierarchyCommands,
		);
		const generation = hierarchyCommandConfigurationGeneration("config-1", bound);
		const other = createSqliteBootstrapIntegrity({
			controlPrefix: tables.prefix,
			policyStore: { tablePrefix: "rolebook" },
			descriptor: {
				resourceType: "tenant_admin",
				table: "tenant_admin_other",
				tenantColumn: "workspace_id",
				idColumn: "id",
				versionColumn: "version",
				incarnationColumn: "incarnation",
			},
		});
		const hierarchyAdapter = (integrity: typeof bootstrap) => {
			const adapter = createSqliteSharingAdapter({
				executor,
				resource: project,
				fencePolicy: createSqlitePolicyFence(),
				lockEligibleSubjects: projection.lockEligibleSubjects,
				revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			});
			configureSqliteAdapterHierarchyReads(adapter, {
				authorityEpoch: "epoch-1",
				configurationGeneration: generation,
				identity: projection.identity,
				fences: projection,
				bootstrap: integrity,
			});
			return adapter;
		};
		const versionedFor = (adapter: ReturnType<typeof hierarchyAdapter>) =>
			createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							adapter,
							ownershipRole: "project_owner",
							memberRoles: { member: "project_member" },
							actions: { read: "project:read" },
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
						throw new TypeError("Transaction runtimes require transaction-loaded authority");
					},
					async matchesInvitationRecipient() {
						throw new TypeError("Transaction runtimes require transaction-loaded authority");
					},
				},
				invitationTokens: createHmacInvitationTokens(invitationKey),
				refreshIntervalMs: 60_000,
				maxStalenessMs: 60_000,
			});
		const facade = createSqliteGroupGraphFacade({
			executor,
			tables,
			teamType: "team",
			identityStability: "registry_incarnation",
			authority: {
				actor: ada,
				commands: graphCommands,
				integrity: bootstrap,
				policyStore: store,
				sharing: await versionedFor(hierarchyAdapter(bootstrap)),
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
		expect(await facade.activate(tenant)).toMatchObject({ status: "applied", effect: "activated" });
		const mismatch = createSqliteHierarchyControl({
			sharing: await versionedFor(hierarchyAdapter(other)),
			policy,
			commands: hierarchyCommands,
			bootstrap: other,
			authorityEpoch: "epoch-1",
			configurationGeneration: generation,
		});
		await expect(
			mismatch.forTenant({ tenantId: tenant, actor: ada }).enroll({ idempotencyKey: "mismatch" }),
		).rejects.toMatchObject({ reason: "profile_mismatch" });
		const admission = quoteIdentifier(["main", tables.admission]);
		expect(
			Number(
				(
					await executor.query<{ n: number }>(
						`SELECT count(*) AS n FROM ${admission} WHERE tenant_id = ?`,
						[tenant],
					)
				).rows[0]?.n ?? 0,
			),
		).toBe(0);
		const enrolled = createSqliteHierarchyControl({
			sharing: await versionedFor(hierarchyAdapter(bootstrap)),
			policy,
			commands: hierarchyCommands,
			bootstrap,
			authorityEpoch: "epoch-1",
			configurationGeneration: generation,
		});
		expect(
			await enrolled
				.forTenant({ tenantId: tenant, actor: ada })
				.enroll({ idempotencyKey: "enroll" }),
		).toMatchObject({ status: "enrolled" });
		expect(
			Number(
				(
					await executor.query<{ protocol_floor: number | bigint }>(
						`SELECT protocol_floor FROM ${admission} WHERE tenant_id = ?`,
						[tenant],
					)
				).rows[0]?.protocol_floor,
			),
		).toBe(2);
		expect(
			Number(
				(
					await executor.query<{ n: number }>(
						`SELECT count(*) AS n FROM ${quoteIdentifier(["main", tables.controlReceipt])} WHERE tenant_id = ?`,
						[tenant],
					)
				).rows[0]?.n ?? 0,
			),
		).toBe(1);
	} finally {
		await database.close();
	}
});

test("graph-only public grant and invitation qualify the snapshot, and replay stays behind admission", async () => {
	const database = await openDatabase();
	const executor = database;
	try {
		await applyPolicyCatalogRegistration(executor, {
			policyStore: { tablePrefix: "rolebook" },
			controlPrefixes: [tables.prefix],
		});
		const store = createSqlitePolicyStore({ executor });
		expect(await publish(store)).toMatchObject({ status: "activated" });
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
		const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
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
		const graphOption = {
			teamType: "team" as const,
			identityStability: "registry_incarnation" as const,
			integrity: bootstrap,
			directory,
		};
		const plainAdapter = createSqliteSharingAdapter({
			executor,
			resource: project,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			groupGraph: graphOption,
		});
		const versionedAdapter = createSqliteSharingAdapter({
			executor,
			resource: project,
			fencePolicy: createSqlitePolicyFence(),
			lockEligibleSubjects: projection.lockEligibleSubjects,
			revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
			groupGraph: graphOption,
		});
		const identity = {
			async resolvePrincipal(input: { readonly subject: ResourceRef }) {
				return principal(input.subject, input.subject.type === "team");
			},
			async matchesInvitationRecipient(input: {
				readonly principal: TenantPrincipal;
				readonly recipient: { readonly type: string; readonly subject?: ResourceRef };
			}) {
				if (input.recipient.type !== "subject" || !input.recipient.subject) return false;
				const target = input.recipient.subject;
				return (
					(input.principal.subject.type === target.type &&
						input.principal.subject.id === target.id) ||
					(input.principal.groups ?? []).some(
						(group) => group.type === target.type && group.id === target.id,
					)
				);
			},
		};
		const resourceFor = (adapter: ReturnType<typeof createSqliteSharingAdapter>) => ({
			adapter,
			ownershipRole: "project_owner" as const,
			memberRoles: { editor: "project_editor" as const, member: "project_member" as const },
			actions: { read: "project:read" as const },
			management: {
				members: "project:manage" as const,
				invitations: "project:manage" as const,
				ownership: "project:manage" as const,
			},
		});
		const versioned = await createVersionedSharing({
			definition: defineSharing({
				policy,
				resources: { project: resourceFor(versionedAdapter) },
			}),
			policyStore: store,
			identity,
			invitationTokens: createHmacInvitationTokens(invitationKey),
			refreshIntervalMs: 60_000,
			maxStalenessMs: 60_000,
		});
		const plain = createSharing({
			definition: defineSharing({ policy, resources: { project: resourceFor(plainAdapter) } }),
			identity,
			invitationTokens: createHmacInvitationTokens(invitationKey),
		});
		const facade = createSqliteGroupGraphFacade({
			executor,
			tables,
			teamType: "team",
			identityStability: "registry_incarnation",
			authority: {
				actor: ada,
				commands: graphCommands,
				integrity: bootstrap,
				policyStore: store,
				sharing: versioned,
				identity: projection,
				registry: (tx) => ({
					async readEndpoint(group) {
						return directory.readEndpoint({ executor: tx, tenantId: tenant, group });
					},
				}),
			},
		});
		await expect(
			plainAdapter.initializeResource({
				tenantId: tenant,
				resourceId: "project-a",
				owner: ada,
				actor: ada,
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
			}),
		).resolves.toBe("applied");
		expect(await facade.activate(tenant)).toMatchObject({ effect: "activated" });
		expect(await facade.link(tenant, child, parent)).toMatchObject({ effect: "change" });
		const granted = await plain.forTenant({ tenantId: tenant, actor: ada }).execute({
			kind: "grantRole",
			resource: { type: "project", id: "project-a" },
			subject: parent,
			role: "editor",
			idempotencyKey: "grant-parent",
		});
		expect(granted).toMatchObject({ ok: true, code: "APPLIED" });
		const nested = await plain.forTenant({ tenantId: tenant, actor: cy }).execute({
			kind: "grantRole",
			resource: { type: "project", id: "project-a" },
			subject: iva,
			role: "member",
			idempotencyKey: "grant-iva",
		});
		expect(nested).toMatchObject({ ok: true, code: "APPLIED" });
		expect(
			await plain.forTenant({ tenantId: tenant, actor: cy }).execute({
				kind: "grantRole",
				resource: { type: "project", id: "project-a" },
				subject: iva,
				role: "member",
				idempotencyKey: "grant-iva",
			}),
		).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		const versionedGrant = await versioned.forTenant({ tenantId: tenant, actor: ada }).execute({
			kind: "grantRole",
			resource: { type: "project", id: "project-a" },
			subject: { type: "user", id: "cy" },
			role: "member",
			idempotencyKey: "grant-cy",
		});
		expect(versionedGrant).toMatchObject({ ok: true, code: "APPLIED" });
		expect(
			await versioned.forTenant({ tenantId: tenant, actor: ada }).execute({
				kind: "grantRole",
				resource: { type: "project", id: "project-a" },
				subject: cy,
				role: "member",
				idempotencyKey: "grant-cy",
			}),
		).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		const issued = await versioned.forTenant({ tenantId: tenant, actor: ada }).execute({
			kind: "issueInvitation",
			resource: { type: "project", id: "project-a" },
			recipient: { type: "subject", subject: child },
			role: "member",
			expiresAt: new Date(Date.now() + 3_600_000),
			idempotencyKey: "invite-child",
		});
		expect(issued).toMatchObject({ ok: true });
		if (!issued.ok || !issued.invitation) throw new Error("invitation was not issued");
		const accepted = await versioned.forTenant({ tenantId: tenant, actor: cy }).execute({
			kind: "acceptInvitation",
			resource: { type: "project", id: "project-a" },
			token: issued.invitation.token,
			idempotencyKey: "accept-child",
		});
		expect(accepted).toMatchObject({ ok: true, code: "APPLIED" });
		expect(
			await versioned.forTenant({ tenantId: tenant, actor: cy }).execute({
				kind: "acceptInvitation",
				resource: { type: "project", id: "project-a" },
				token: issued.invitation.token,
				idempotencyKey: "accept-child",
			}),
		).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		const again = await versioned.forTenant({ tenantId: tenant, actor: cy }).execute({
			kind: "acceptInvitation",
			resource: { type: "project", id: "project-a" },
			token: issued.invitation.token,
			idempotencyKey: "accept-other",
		});
		expect(again).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		const members = await executor.query<{ subject_type: string; subject_id: string }>(
			`SELECT subject_type, subject_id FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = 'project-a' ORDER BY subject_type, subject_id`,
			[tenant],
		);
		expect(members.rows).toEqual([
			{ subject_type: "team", subject_id: "child" },
			{ subject_type: "team", subject_id: "parent" },
			{ subject_type: "user", subject_id: "cy" },
			{ subject_type: "user", subject_id: "iva" },
		]);
		const projected = await plainAdapter.readAccessBatch({
			tenantId: tenant,
			resourceIds: ["project-a"],
			requiredEligibleSubjects: [cy],
			requestingPrincipals: [cy],
		});
		expect(
			projected[0]?.memberships.some(
				(member) => member.subject.type === "team" && member.subject.id === "parent",
			),
		).toBe(true);
		const unprojected = await plainAdapter.readAccess({
			tenantId: tenant,
			resourceId: "project-a",
			requiredEligibleSubjects: [],
		});
		expect(unprojected?.resourceId).toBe("project-a");
		expect(unprojected?.memberships.length).toBeGreaterThan(0);
	} finally {
		await database.close();
	}
});
