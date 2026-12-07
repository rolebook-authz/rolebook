/**
 * Shared SQLite fixture for the ROLEBOOK-98 governance review regressions: a flat project `p1`, a
 * flat document `d1` under it, a bound group graph with teams `ops` and `core` (the owner belongs
 * to `core`), and one governance attachment per resource type on one binding. The governance clock
 * is a settable instant starting at the real time, so direct seeding and governed effects agree on
 * which memberships are live.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource, type RolebookPolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type GovernedSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	applyGroupGraphActivation,
	applyGroupGraphLink,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import { createSqliteGovernanceAttachment } from "../src/governance-attachment.js";
import { applySqliteGovernanceMigrations } from "../src/governance-migrations.js";
import { sqliteGroupGraphProfile, sqliteGroupGraphStore } from "../src/group-graph-sql.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import {
	createHierarchyControlMigrations,
	sqliteHierarchySession,
} from "../src/hierarchy-store.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type SqliteEligibilityFence,
	type SqliteGovernanceSharingConfig,
} from "../src/index.js";

type Ref = { readonly type: string; readonly id: string };

export const owner = { type: "user", id: "owner" } as const;
/** Manager of the parent project p1 only. */
export const carol = { type: "user", id: "carol" } as const;
/** Second manager of p1. */
export const nora = { type: "user", id: "nora" } as const;
/** Manager of the document d1 only. */
export const dora = { type: "user", id: "dora" } as const;
/** Eligible tenant member with no membership anywhere: the requester. */
export const viewer = { type: "user", id: "viewer" } as const;
export const docuser = { type: "user", id: "docuser" } as const;
export const heir = { type: "user", id: "heir" } as const;
/** Eligible tenant member with no authority anywhere. */
export const eve = { type: "user", id: "eve" } as const;
export const lapsed = { type: "user", id: "lapsed" } as const;
/** A team the owner is not in. */
export const ops = { type: "team", id: "ops" } as const;
/** A team the owner belongs to. */
export const core = { type: "team", id: "core" } as const;
const people = [owner, carol, nora, dora, viewer, docuser, heir, eve, lapsed, ops, core];

const projectAllows = [
	{ effect: "allow" as const, permission: "project:read" },
	{ effect: "allow" as const, permission: "project:manage_members" },
	{ effect: "allow" as const, permission: "project:manage_invitations" },
	{ effect: "allow" as const, permission: "project:transfer_ownership" },
] as const;
const documentAllows = [
	{ effect: "allow" as const, permission: "document:read" },
	{ effect: "allow" as const, permission: "document:manage_members" },
	{ effect: "allow" as const, permission: "document:manage_invitations" },
	{ effect: "allow" as const, permission: "document:transfer_ownership" },
] as const;

export const policy = definePolicy({
	resources: {
		project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
		document: {
			parent: "project",
			actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: { scope: "project", rules: projectAllows },
		// Carries the document rules too: an inheriting document would honour them, a flat one never.
		project_manager: { scope: "project", rules: [...projectAllows, ...documentAllows] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		// Deny-carrying: on a team it reaches every member, so it belongs to the owner.
		project_blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:read" }] },
		document_owner: { scope: "document", rules: documentAllows },
		document_manager: { scope: "document", rules: documentAllows },
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});

const projectSharing = {
	memberRoles: { manager: "project_manager", viewer: "project_viewer", blocked: "project_blocked" },
	ownershipRole: "project_owner",
	actions: {
		read: "project:read",
		manage_members: "project:manage_members",
		manage_invitations: "project:manage_invitations",
		transfer_ownership: "project:transfer_ownership",
	},
	management: {
		members: "project:manage_members",
		invitations: "project:manage_invitations",
		ownership: "project:transfer_ownership",
	},
} as const;
const documentSharing = {
	memberRoles: { manager: "document_manager", viewer: "document_viewer" },
	ownershipRole: "document_owner",
	actions: {
		read: "document:read",
		manage_members: "document:manage_members",
		manage_invitations: "document:manage_invitations",
		transfer_ownership: "document:transfer_ownership",
	},
	management: {
		members: "document:manage_members",
		invitations: "document:manage_invitations",
		ownership: "document:transfer_ownership",
	},
} as const;

const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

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
} as const;
const document = {
	resourceType: "document",
	table: "document",
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource(
			{ type: "document", id: String(row.id) },
			[{ type: "project", id: String(row.project_id) }],
			{ visibility: String(row.visibility) },
		),
} as const;

const DESCRIPTOR = `sha256:${"cd".repeat(32)}`;
const CONTROL = {
	bootstrapType: "tenant_admin",
	bootstrapId: "admin",
	bootstrapIncarnation: "1",
	policyStoreId: "store",
	controlBindingId: "control-binding",
	normalBindingId: "graph-binding",
	configurationId: DESCRIPTOR,
};

const rule = {
	policyRevision: "1",
	tenantRoleRevision: "0",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};

export interface ReviewFixture {
	readonly clock: { now: number };
	readonly projects: (actor: Ref) => GovernedSharing;
	readonly documents: (actor: Ref) => GovernedSharing;
	readonly incarnation: (type: "project" | "document", id: string) => Promise<string>;
	readonly ownershipRevision: (type: "project" | "document", id: string) => Promise<string>;
	readonly member: (
		type: "project" | "document",
		id: string,
		subject: Ref,
	) => Promise<{ readonly role: string; readonly expires_at: unknown } | undefined>;
	readonly insertMember: (
		type: "project" | "document",
		id: string,
		subject: Ref,
		role: string,
		expiresAt: number | null,
	) => Promise<void>;
	readonly seedUninitializedProject: (id: string) => Promise<void>;
	readonly seedManyMembers: (
		type: "project" | "document",
		id: string,
		count: number,
	) => Promise<void>;
	readonly ownerOf: (type: "project" | "document", id: string) => Promise<string | undefined>;
	readonly requestRow: (requestId: string) => Promise<readonly unknown[]>;
	readonly decisions: (requestId: string) => Promise<readonly unknown[]>;
	readonly outcomes: (requestId: string) => Promise<readonly unknown[]>;
	readonly queries: string[];
	readonly close: () => Promise<void>;
}

export async function reviewFixture(
	options: { readonly policy?: RolebookPolicy } = {},
): Promise<ReviewFixture> {
	const activePolicy = options.policy ?? policy;
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-review-"));
	const path = join(directory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
	admin.exec(
		"CREATE TABLE member (organization_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (organization_id, user_id))",
	);
	admin.exec(
		"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	admin.exec(
		"CREATE TABLE document (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
	);
	admin.exec(
		"CREATE TABLE gov_direct_group (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, group_type TEXT NOT NULL, group_id TEXT NOT NULL)",
	);
	for (const migration of createResourceSharingMigrations(project)) admin.run(migration.sql);
	for (const migration of createResourceSharingMigrations(document)) admin.run(migration.sql);
	for (const migration of createHierarchyControlMigrations({ tablePrefix: "ggraph" }))
		admin.run(migration.sql);
	for (const person of people)
		admin.run("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", ["w", person.id]);
	admin.run("INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)", [
		"w",
		"p1",
		"v1",
		"private",
	]);
	admin.run(
		"INSERT INTO document (workspace_id, id, version, visibility, project_id) VALUES (?, ?, ?, ?, ?)",
		["w", "d1", "v1", "private", "p1"],
	);
	admin.run(
		"INSERT INTO gov_direct_group (tenant_id, subject_type, subject_id, group_type, group_id) VALUES (?, ?, ?, ?, ?)",
		["w", "user", owner.id, "team", core.id],
	);
	admin.close();

	const rawExecutor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	const queries: string[] = [];
	const executor: typeof rawExecutor = {
		...rawExecutor,
		query: (sql, values) => {
			queries.push(sql);
			return rawExecutor.query(sql, values);
		},
		transaction: (txOptions, operation) =>
			rawExecutor.transaction(txOptions, (tx) =>
				operation({
					...tx,
					query: (sql, values) => {
						queries.push(sql);
						return tx.query(sql, values);
					},
				}),
			),
	};
	const clock = { now: Date.now() };
	const at = new Date(clock.now);
	const close = async () => {
		await rawExecutor.close();
		rmSync(directory, { recursive: true, force: true });
	};
	try {
		await applyPolicyStoreMigrations(executor);
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "gov" });
		const store = createSqlitePolicyStore({ executor });
		const documentJson = JSON.stringify(activePolicy);
		const digest = `sha256:${createHash("sha256").update(documentJson).digest("hex")}`;
		await store.saveVersion({
			version: { digest, document: documentJson, createdAt: at, createdBy: owner },
			audit: { id: "save-1", action: "policy.version_saved", actor: owner, occurredAt: at },
		});
		const pointer = await store.readActivePointer();
		const activated = await store.activate({
			digest,
			expectedGeneration: pointer.generation,
			activatedAt: at,
			activatedBy: owner,
			audit: { id: "activate-1", action: "policy.activated", actor: owner, occurredAt: at },
		});
		if (activated.status !== "activated") throw new Error("policy was not activated");

		const tables = hierarchyControlTables("ggraph");
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			await sqliteHierarchySession(tx, tables).ensureBarrier("w", "shared");
			const profile = sqliteGroupGraphProfile(tables, "w", "team", "registry_incarnation");
			if (!profile) throw new Error("graph profile unavailable");
			const graphStore = sqliteGroupGraphStore(tx, tables, profile);
			const registry = {
				async readEndpoint(group: { type: string; id: string }) {
					return group.type === "team" && ["ops", "core", "root"].includes(group.id)
						? { present: true as const, incarnation: "1" }
						: { present: false as const };
				},
			};
			const held = (action: "activate" | "link", barrier: "shared" | "exclusive" = "shared") =>
				Object.freeze({ barrier, graph: "exclusive" as const, authorizedAction: action });
			const graphActivated = await applyGroupGraphActivation(
				{ store: graphStore, profile, held: held("activate", "exclusive") },
				{ bootstrapDescriptor: DESCRIPTOR, control: CONTROL },
			);
			if (graphActivated.status !== "applied") throw new Error(JSON.stringify(graphActivated));
			for (const child of ["ops", "core"]) {
				const linked = await applyGroupGraphLink(
					{ store: graphStore, profile, held: held("link"), registry },
					{ type: "team", id: child },
					{ type: "team", id: "root" },
				);
				if (linked.status !== "applied") throw new Error(JSON.stringify(linked));
			}
		});

		const eligibility: SqliteEligibilityFence = async (input) => {
			for (const subject of input.subjects) {
				const result = await input.executor.query(
					"SELECT user_id FROM member WHERE organization_id = ? AND user_id = ?",
					[input.tenantId, subject.id],
				);
				if (result.rows.length !== 1) return false;
			}
			return true;
		};
		const policyFence = createSqlitePolicyFence();
		const binding = { executor, policyFence, identity };
		const tokens = createHmacInvitationTokens(
			"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
		);

		const seedProject = createSqliteSharingAdapter({
			executor,
			resource: project,
			lockEligibleSubjects: eligibility,
		});
		const seedDocument = createSqliteSharingAdapter({
			executor,
			resource: document,
			lockEligibleSubjects: eligibility,
		});
		const seeded = createSharing({
			definition: defineSharing({
				policy: activePolicy,
				resources: {
					project: { ...projectSharing, adapter: seedProject },
					document: { ...documentSharing, adapter: seedDocument },
				},
			}),
			identity,
			invitationTokens: tokens,
		}).forTenant({ tenantId: "w", actor: owner });
		for (const [adapter, id] of [
			[seedProject, "p1"],
			[seedDocument, "d1"],
		] as const)
			if (
				(await adapter.initializeResource({
					tenantId: "w",
					resourceId: id,
					owner,
					actor: owner,
					occurredAt: at,
				})) !== "applied"
			)
				throw new Error(`could not initialize ${id}`);
		for (const [type, subject, role] of [
			["project", carol, "manager"],
			["project", nora, "manager"],
			["document", dora, "manager"],
		] as const) {
			const seededGrant = await seeded.execute({
				kind: "grantRole",
				resource: { type, id: type === "project" ? "p1" : "d1" },
				subject,
				role,
				idempotencyKey: `seed-${type}-${subject.id}`,
			});
			if (!seededGrant.ok) throw new Error(`seed ${subject.id}: ${JSON.stringify(seededGrant)}`);
		}

		const groupGraph = {
			tables,
			teamType: "team",
			identityStability: "registry_incarnation" as const,
			directTable: "gov_direct_group",
		};
		const attach = (sharing: SqliteGovernanceSharingConfig) =>
			createSqliteGovernanceAttachment({
				executor,
				tablePrefix: "gov",
				requestTtlMs: 3_600_000,
				restoreEpoch: "epoch-1",
				governingRule: () => rule,
				binding,
				eligibility,
				policyFence,
				policyStore: store,
				policy: activePolicy,
				sharing,
				groupGraph,
				evidenceSources: { identity: "none" },
				clock: () => clock.now,
			});
		const projectGate = attach({
			resourceType: "project",
			memberRoles: projectSharing.memberRoles,
			ownershipRole: "project_owner",
			management: {
				members: projectSharing.management.members,
				ownership: projectSharing.management.ownership,
			},
		});
		// Flat: no `inheritingTypes`, so the parent project's memberships never reach d1.
		const documentGate = attach({
			resourceType: "document",
			memberRoles: documentSharing.memberRoles,
			ownershipRole: "document_owner",
			management: {
				members: documentSharing.management.members,
				ownership: documentSharing.management.ownership,
			},
		});
		const projects = createSharing({
			definition: defineSharing({
				policy: activePolicy,
				resources: {
					project: {
						...projectSharing,
						adapter: createSqliteSharingAdapter({
							executor,
							resource: project,
							...projectGate.adapterOptions,
						}),
					},
				},
			}),
			identity,
			invitationTokens: tokens,
			governance: projectGate.attachment,
		});
		const documents = createSharing({
			definition: defineSharing({
				policy: activePolicy,
				resources: {
					document: {
						...documentSharing,
						adapter: createSqliteSharingAdapter({
							executor,
							resource: document,
							...documentGate.adapterOptions,
						}),
					},
				},
			}),
			identity,
			invitationTokens: tokens,
			governance: documentGate.attachment,
		});
		const governed = (instance: typeof projects) => (actor: Ref) => {
			const governance = instance.forTenant({ tenantId: "w", actor }).governance;
			if (!governance) throw new Error("governance was not attached");
			return governance;
		};
		const first = async (sql: string, values: readonly (string | number | null)[]) =>
			(await executor.query(sql, values)).rows[0] as Readonly<Record<string, unknown>> | undefined;
		const executionKey = async (requestId: string) =>
			(
				await first(
					"SELECT execution_key FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
					["w", requestId],
				)
			)?.execution_key;
		return {
			clock,
			projects: governed(projects),
			documents: governed(documents),
			async incarnation(type, id) {
				const row = await first(
					`SELECT incarnation_id FROM ${type}_rolebook_owner WHERE tenant_id = ? AND resource_id = ?`,
					["w", id],
				);
				return String(row?.incarnation_id);
			},
			async ownershipRevision(type, id) {
				const row = await first(
					`SELECT CAST(rolebook_sharing_revision AS TEXT) AS sharing_revision FROM ${type} WHERE workspace_id = ? AND id = ?`,
					["w", id],
				);
				return String(row?.sharing_revision);
			},
			async member(type, id, subject) {
				const row = await first(
					`SELECT role, expires_at FROM ${type}_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_type = ? AND subject_id = ?`,
					["w", id, subject.type, subject.id],
				);
				return row === undefined
					? undefined
					: { role: String(row.role), expires_at: row.expires_at };
			},
			async insertMember(type, id, subject, role, expiresAt) {
				await executor.query(
					`INSERT INTO ${type}_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					["w", id, subject.type, subject.id, role, clock.now, "user", owner.id, expiresAt],
				);
			},
			async seedUninitializedProject(id) {
				await executor.query(
					"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)",
					["w", id, "v1", "private"],
				);
			},
			async seedManyMembers(type, id, count) {
				await executor.query(
					`WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n + 1 < ?)
INSERT INTO ${type}_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
SELECT ?, ?, 'user', 'bulk-' || n, 'viewer', ?, 'user', ?, NULL FROM seq`,
					[count, "w", id, clock.now, owner.id],
				);
			},
			async ownerOf(type, id) {
				const row = await first(
					`SELECT subject_id FROM ${type}_rolebook_owner WHERE tenant_id = ? AND resource_id = ?`,
					["w", id],
				);
				return row === undefined ? undefined : String(row.subject_id);
			},
			async requestRow(requestId) {
				return (
					await executor.query(
						"SELECT status, refusal_code FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
						["w", requestId],
					)
				).rows;
			},
			async decisions(requestId) {
				return (
					await executor.query(
						"SELECT approver_id FROM gov_governance_approval WHERE tenant_id = ? AND request_id = ?",
						["w", requestId],
					)
				).rows;
			},
			async outcomes(requestId) {
				const key = await executionKey(requestId);
				if (typeof key !== "string") return [];
				return (
					await executor.query(
						"SELECT kind FROM gov_governance_outcome WHERE tenant_id = ? AND execution_key = ?",
						["w", key],
					)
				).rows;
			},
			queries,
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}
