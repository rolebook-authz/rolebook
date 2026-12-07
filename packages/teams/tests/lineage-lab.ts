/**
 * Public SQLite worker lab for Teams lineage evidence. Opens the real directory, facade, and
 * Core adapter. The acceptance runner delegates the two frozen hop cases to the tests that use
 * this lab; it does not prove them itself.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	createVersionedSharing,
	defineSharing,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	applyPolicyCatalogRegistration,
	createHierarchyControlMigrations,
	createPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqliteGroupGraphControl,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	hierarchyControlTables,
	quoteIdentifier,
	type ParameterizedSqliteExecutor,
	type SqliteResourceDescriptor,
	type SqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";
import { frozenLineageHopCases } from "../../sharing-testkit/prototypes/relationship-acceptance/lineage-hop-cases.js";
import { resolveTeamLineage, withTeamLineage } from "../src/index.js";
import { createSqliteTeamLineageDirectory } from "../src/sqlite.js";

const hops = frozenLineageHopCases();
const tables = hierarchyControlTables();
export const lineageInvitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";
const graphActions = [
	"graph_activate",
	"graph_link",
	"graph_unlink",
	"graph_repair_unlink",
	"graph_height_repair",
	"graph_release",
] as const;
const controlPolicy = definePolicy({
	resources: { tenant_admin: { actions: [...graphActions] } },
	roles: {
		control: {
			scope: "tenant_admin",
			rules: graphActions.map((action) => ({
				effect: "allow" as const,
				permission: `tenant_admin:${action}`,
			})),
		},
		bootstrap_owner: {
			scope: "tenant_admin",
			rules: [{ effect: "allow" as const, permission: "tenant_admin:graph_activate" }],
		},
	},
});
const graphActionNames = {
	activate: "tenant_admin:graph_activate",
	link: "tenant_admin:graph_link",
	unlink: "tenant_admin:graph_unlink",
	repairUnlink: "tenant_admin:graph_repair_unlink",
	heightRepair: "tenant_admin:graph_height_repair",
	release: "tenant_admin:graph_release",
} as const;

export const lineageOwner: ResourceRef = { type: "user", id: "owner" };
export const lineageControl: ResourceRef = { type: "user", id: "ada" };
const admin: ResourceRef = { type: "tenant_admin", id: "admin" };
const directories: string[] = [];

export function closeLineageLabs(): void {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
	directories.length = 0;
}

function decimal(value: unknown, label: string): string {
	if (typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value)) return value;
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
	if (typeof value === "bigint" && value >= 0n) return value.toString();
	throw new Error(`${label} is not a decimal`);
}

export interface LineageLab {
	readonly executor: ParameterizedSqliteExecutor;
	readonly adapter: SqliteSharingAdapter;
	readonly sharing: Awaited<ReturnType<typeof createSharing>>;
	readonly profileId: string;
	activate(tenantId: string): Promise<unknown>;
	link(tenantId: string, child: ResourceRef, parent: ResourceRef): Promise<unknown>;
	linkAs(
		actor: ResourceRef,
		tenantId: string,
		child: ResourceRef,
		parent: ResourceRef,
	): Promise<unknown>;
	resolve(
		tenantId: string,
		subject: ResourceRef,
	): Promise<Awaited<ReturnType<typeof resolveTeamLineage>>>;
	identity(tenantId: string, subject: ResourceRef): Promise<TenantPrincipal>;
	graphState(tenantId: string): Promise<string | undefined>;
	edgeCount(tenantId: string): Promise<number>;
	generation(tenantId: string): Promise<string>;
	plantEdge(tenantId: string, child: ResourceRef, parent: ResourceRef): Promise<void>;
	listCandidates(tenantId: string, subject: ResourceRef): Promise<unknown>;
	readAccess(tenantId: string, resourceId: string, subject: ResourceRef): Promise<unknown>;
	close(): Promise<void>;
	readonly descriptor: SqliteResourceDescriptor;
	readonly projection: ReturnType<typeof createSqliteLocalIdentityProjection>;
	readonly graphOption: NonNullable<Parameters<typeof createSqliteSharingAdapter>[0]["groupGraph"]>;
}

/** One default-worker database with the public team directory and graph facade. */
export async function openLineageLab(input: {
	readonly label: string;
	readonly tenants: readonly string[];
	readonly teams: readonly { readonly tenantId: string; readonly id: string }[];
	readonly members: readonly {
		readonly tenantId: string;
		readonly teamId: string;
		readonly userId: string;
	}[];
	readonly documents: readonly { readonly tenantId: string; readonly id: string }[];
	readonly ancestors: readonly { readonly type: string; readonly id: string }[];
	readonly maxConnections?: number;
}): Promise<LineageLab> {
	const directory = realpathSync(
		mkdtempSync(join(realpathSync(tmpdir()), `rolebook-${input.label}-`)),
	);
	directories.push(directory);
	const filename = join(directory, "graph.sqlite");
	const adminDb = new Database(filename);
	adminDb.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
	adminDb.exec(`CREATE TABLE document (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	adminDb.exec(`CREATE TABLE tenant_admin (
  workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id))`);
	adminDb.exec(`CREATE TABLE team (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, incarnation TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id))`);
	adminDb.exec(`CREATE TABLE team_member (
  tenant_id TEXT NOT NULL, team_id TEXT NOT NULL, user_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, team_id, user_id))`);
	adminDb.exec(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, id TEXT NOT NULL,
  eligible INTEGER NOT NULL, revision INTEGER NOT NULL,
  assignments TEXT NOT NULL, groups TEXT NOT NULL, attributes TEXT NOT NULL,
  expires_at INTEGER, PRIMARY KEY (tenant_id, subject_type, id))`);
	const knownDocuments = new Set(
		input.documents.map((document) => `${document.tenantId}\0${document.id}`),
	);
	const descriptor = {
		resourceType: "document",
		table: "document",
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "document",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) => {
			const id = String(row.id);
			const tenantId = String(row.workspace_id);
			if (!knownDocuments.has(`${tenantId}\0${id}`))
				throw new Error(`unexpected document ${tenantId}:${id}`);
			return trustedResource({ type: "document", id }, input.ancestors, {});
		},
	} as const satisfies SqliteResourceDescriptor;
	for (const migration of createResourceSharingMigrations(descriptor)) adminDb.exec(migration.sql);
	for (const migration of createHierarchyControlMigrations()) adminDb.exec(migration.sql);
	for (const migration of createPolicyStoreMigrations()) adminDb.exec(migration.sql);
	for (const document of input.documents) {
		adminDb.run(`INSERT INTO document (workspace_id, id, version) VALUES (?, ?, '1')`, [
			document.tenantId,
			document.id,
		]);
	}
	for (const tenantId of input.tenants) {
		adminDb.run(
			`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES (?, ?, 'v1', '1')`,
			[tenantId, admin.id],
		);
	}
	for (const team of input.teams) {
		adminDb.run(`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, ?, '1')`, [
			team.tenantId,
			team.id,
		]);
	}
	for (const member of input.members) {
		adminDb.run(`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, ?, ?)`, [
			member.tenantId,
			member.teamId,
			member.userId,
		]);
	}
	const controlAssignment = JSON.stringify([
		{
			subject: lineageControl,
			role: "control",
			scope: { resource: admin, appliesTo: "self" },
		},
	]);
	for (const tenantId of input.tenants) {
		adminDb.run(
			`INSERT INTO identity_projection (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at)
VALUES (?, 'user', ?, 1, 1, ?, '[]', '{}', NULL), (?, 'user', 'alice', 1, 1, '[]', '[]', '{}', NULL)`,
			[tenantId, lineageControl.id, controlAssignment, tenantId],
		);
	}
	adminDb.close();

	const executor = createBunSqliteQueryExecutor({
		filename,
		maxConnections: input.maxConnections ?? 1,
	});
	await applyPolicyCatalogRegistration(executor, {
		policyStore: { tablePrefix: "rolebook" },
		controlPrefixes: [tables.prefix],
	});
	const store = createSqlitePolicyStore({ executor });
	const listed = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const teamDirectory = createSqliteTeamLineageDirectory({
		teamTable: "team",
		memberTable: "team_member",
		identityStability: "registry_incarnation",
		incarnationColumn: "incarnation",
	});
	const registry = (tx: ParameterizedSqliteExecutor, tenantId: string) => ({
		async readEndpoint(group: ResourceRef) {
			return teamDirectory.readEndpoint({ executor: tx, tenantId, group });
		},
	});
	const versioned = await createVersionedSharing({
		definition: defineSharing({
			policy: controlPolicy,
			resources: {
				tenant_admin: {
					adapter: createMemorySharingAdapter({ fencePolicy: () => true }),
					ownershipRole: "bootstrap_owner",
					memberRoles: { control: "control" },
					actions: {
						graph_activate: "tenant_admin:graph_activate",
						graph_link: "tenant_admin:graph_link",
						graph_unlink: "tenant_admin:graph_unlink",
						graph_repair_unlink: "tenant_admin:graph_repair_unlink",
						graph_height_repair: "tenant_admin:graph_height_repair",
						graph_release: "tenant_admin:graph_release",
					},
					management: {
						members: "tenant_admin:graph_link",
						invitations: "tenant_admin:graph_link",
						ownership: "tenant_admin:graph_activate",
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
		invitationTokens: createHmacInvitationTokens(lineageInvitationKey),
		refreshIntervalMs: 60_000,
		maxStalenessMs: 60_000,
	});
	const controlOptions = {
		executor,
		teamType: "team" as const,
		identityStability: "registry_incarnation" as const,
		policy: controlPolicy,
		bootstrapType: "tenant_admin",
		actions: graphActionNames,
		controlBindingId: "control-binding",
		normalBindingId: "graph-binding",
		policyStore: store,
		sharing: versioned,
		identity: listed,
		bootstrap: {
			policyStore: { tablePrefix: "rolebook" },
			descriptor: {
				resourceType: "tenant_admin",
				table: "tenant_admin",
				tenantColumn: "workspace_id",
				idColumn: "id",
				versionColumn: "version",
				incarnationColumn: "incarnation",
			},
		} as const,
		registry,
	};
	const opened = createSqliteGroupGraphControl({ ...controlOptions, actor: lineageControl });
	const node = quoteIdentifier(["main", tables.groupNode]);
	const edge = quoteIdentifier(["main", tables.groupEdge]);
	const graph = quoteIdentifier(["main", tables.groupGraph]);
	const readerFor = (tenantId: string) => ({
		async readNode(group: ResourceRef) {
			const result = await executor.query<{
				down: number | bigint | string;
				parent_set_revision: string | number | bigint;
				registry_incarnation: string | null;
			}>(
				`SELECT down, parent_set_revision, registry_incarnation FROM ${node}
WHERE tenant_id = ? AND group_type = ? AND group_id = ?`,
				[tenantId, group.type, group.id],
			);
			const row = result.rows[0];
			if (!row) return null;
			return {
				tenantId,
				profileId: tables.profileId,
				groupType: group.type,
				groupId: group.id,
				down: Number(row.down),
				parentSetRevision: decimal(row.parent_set_revision, "parent_set_revision"),
				registryIncarnation: row.registry_incarnation,
			};
		},
		async readParentEdges(child: ResourceRef, limit: number) {
			const result = await executor.query<{
				parent_type: string;
				parent_id: string;
				child_down: number | bigint | string;
			}>(
				`SELECT parent_type, parent_id, child_down FROM ${edge}
WHERE tenant_id = ? AND child_type = ? AND child_id = ?
ORDER BY parent_type, parent_id LIMIT ?`,
				[tenantId, child.type, child.id, limit],
			);
			return result.rows.map((row) => ({
				tenantId,
				profileId: tables.profileId,
				childType: child.type,
				childId: child.id,
				parentType: row.parent_type,
				parentId: row.parent_id,
				childDown: Number(row.child_down),
			}));
		},
	});
	async function generation(tenantId: string): Promise<string> {
		const result = await executor.query<{ lifecycle_generation: string | number | bigint }>(
			`SELECT lifecycle_generation FROM ${graph} WHERE tenant_id = ?`,
			[tenantId],
		);
		const row = result.rows[0];
		return row ? decimal(row.lifecycle_generation, "lifecycle") : "absent";
	}
	const source = {
		profileId: tables.profileId,
		teamType: "team",
		identityStability: "registry_incarnation" as const,
		async teamExists(query: { readonly tenantId: string; readonly team: ResourceRef }) {
			const endpoint = await teamDirectory.readEndpoint({
				executor,
				tenantId: query.tenantId,
				group: query.team,
			});
			return endpoint.present;
		},
		async readGraphToken(query: { readonly tenantId: string }) {
			return generation(query.tenantId);
		},
		resolve(query: { readonly tenantId: string; readonly subject: ResourceRef }) {
			return teamDirectory
				.readDirectTeams({ executor, tenantId: query.tenantId, subject: query.subject })
				.then(async (direct) => {
					const token = await generation(query.tenantId);
					const state = await graphState(query.tenantId);
					return resolveTeamLineage({
						profile: {
							tenantId: query.tenantId,
							profileId: tables.profileId,
							groupType: "team",
							identityStability: "registry_incarnation",
						},
						graph:
							token === "absent" ? "absent" : state === "quarantined" ? "quarantined" : "active",
						directGroups: direct,
						reader: readerFor(query.tenantId),
						registry: {
							async readEndpoint(group: ResourceRef) {
								return teamDirectory.readEndpoint({
									executor,
									tenantId: query.tenantId,
									group,
								});
							},
						},
					});
				});
		},
	};
	const identity = withTeamLineage(
		{
			async resolvePrincipal(query): Promise<TenantPrincipal> {
				const known =
					input.tenants.includes(query.tenantId) &&
					query.subject.type === "user" &&
					(query.subject.id === "alice" ||
						query.subject.id === lineageOwner.id ||
						query.subject.id === lineageControl.id);
				return {
					eligible: known,
					subject: { type: query.subject.type, id: query.subject.id },
					tenantScope: { type: "workspace", id: query.tenantId },
					assignments: [],
					authorizationFacts: [],
				};
			},
			async matchesInvitationRecipient() {
				return false;
			},
		} satisfies TenantIdentityAdapter,
		source,
	);
	const graphOption = {
		teamType: "team" as const,
		identityStability: "registry_incarnation" as const,
		integrity: opened.integrity,
		directory: teamDirectory,
	};
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		lockEligibleSubjects: async () => true,
		readEligibleSubjects: listed.readEligibleSubjects,
		groupGraph: graphOption,
	});
	const sharing = createSharing({
		definition: defineSharing({
			policy: definePolicy(hops.policy as never),
			resources: {
				document: {
					adapter,
					ownershipRole: "document_owner",
					memberRoles: { document_viewer: "document_viewer" },
					actions: { read: "document:read" },
					management: {
						members: "document:manage_members",
						invitations: "document:manage_members",
						ownership: "document:manage_members",
					},
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(lineageInvitationKey),
		mutationBackoffMs: () => 0,
	});
	for (const document of input.documents) {
		const initialized = await adapter.initializeResource({
			tenantId: document.tenantId,
			resourceId: document.id,
			owner: lineageOwner,
			actor: lineageOwner,
			occurredAt: new Date("2026-11-16T00:00:00.000Z"),
		});
		if (initialized !== "applied")
			throw new Error(`initialize ${document.tenantId} ${initialized}`);
	}
	async function graphState(tenantId: string): Promise<string | undefined> {
		const result = await executor.query<{ state: string }>(
			`SELECT state FROM ${graph} WHERE tenant_id = ?`,
			[tenantId],
		);
		return result.rows[0]?.state;
	}
	return {
		executor,
		adapter,
		sharing,
		profileId: tables.profileId,
		descriptor,
		projection: listed,
		graphOption,
		async activate(tenantId) {
			return opened.facade.activate(tenantId);
		},
		async link(tenantId, child, parent) {
			return opened.facade.link(tenantId, child, parent);
		},
		async linkAs(actor, tenantId, child, parent) {
			return createSqliteGroupGraphControl({ ...controlOptions, actor }).facade.link(
				tenantId,
				child,
				parent,
			);
		},
		resolve(tenantId, subject) {
			return source.resolve({ tenantId, subject });
		},
		identity(tenantId, subject) {
			return identity.resolvePrincipal({ tenantId, subject });
		},
		graphState,
		generation,
		async edgeCount(tenantId) {
			const result = await executor.query<{ count: number | bigint }>(
				`SELECT count(*) AS count FROM ${edge} WHERE tenant_id = ?`,
				[tenantId],
			);
			return Number(result.rows[0]?.count ?? 0);
		},
		listCandidates(tenantId, subject) {
			return adapter.listCandidates({
				tenantId,
				principals: [subject],
				includeAllTenantResources: false,
				resourceIds: [],
				limit: 10,
			});
		},
		readAccess(tenantId, resourceId, subject) {
			return adapter.readAccess({
				tenantId,
				resourceId,
				requiredEligibleSubjects: [subject],
				requestingPrincipals: [subject],
			});
		},
		async plantEdge(tenantId, child, parent) {
			const height = await executor.query<{ down: number | bigint | string }>(
				`SELECT down FROM ${node} WHERE tenant_id = ? AND group_type = ? AND group_id = ?`,
				[tenantId, child.type, child.id],
			);
			const present = await executor.query<{ group_id: string }>(
				`SELECT group_id FROM ${node} WHERE tenant_id = ? AND group_type = ? AND group_id = ?`,
				[tenantId, parent.type, parent.id],
			);
			if (present.rows.length === 0) {
				await executor.query(
					`INSERT INTO ${node} (tenant_id, group_type, group_id, down, parent_set_revision, registry_incarnation)
VALUES (?, ?, ?, 0, '1', '1')`,
					[tenantId, parent.type, parent.id],
				);
			}
			await executor.query(
				`INSERT INTO ${edge} (tenant_id, child_type, child_id, parent_type, parent_id, child_down)
VALUES (?, ?, ?, ?, ?, ?)`,
				[tenantId, child.type, child.id, parent.type, parent.id, Number(height.rows[0]?.down)],
			);
		},
		async close() {
			await executor.close();
		},
	};
}
