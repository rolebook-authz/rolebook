import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type GovernanceCommand,
	type GovernedSharing,
} from "@rolebook/sharing";
import {
	applyGroupGraphActivation,
	applyGroupGraphLink,
	governanceMembershipWitnessId,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import type { SqliteEligibilityFence } from "../src/eligibility.js";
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
} from "../src/index.js";
import type { ParameterizedSqliteExecutor, SqlRow, SqlValue } from "../src/sql.js";
import { governanceExecutionKey, governanceRequestIds } from "./governance-request-fixture.js";
const APPLICATION_SCHEMA = [
	`CREATE TABLE member (
  organization_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (organization_id, user_id)
)`,
	`CREATE TABLE project (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`,
] as const;
const resource = {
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

const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const bob = { type: "user", id: "bob" } as const;
const dan = { type: "user", id: "dan" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const denied = { type: "user", id: "denied" } as const;
const erin = { type: "user", id: "erin" } as const;
const nextOwner = { type: "user", id: "nextowner" } as const;
const bump = { type: "user", id: "bump" } as const;
const rita = { type: "user", id: "rita" } as const;
const rita2 = { type: "user", id: "rita2" } as const;
const capA = { type: "user", id: "cap-a" } as const;
const capB = { type: "user", id: "cap-b" } as const;
const capOver = { type: "user", id: "cap-over" } as const;
const clocked = { type: "user", id: "clocked" } as const;
const thresh = { type: "user", id: "thresh" } as const;
const zero = { type: "user", id: "zero" } as const;
const pairUser = { type: "user", id: "pair" } as const;
const inca = { type: "user", id: "inca" } as const;
const parentTeam = { type: "team", id: "parent" } as const;
const outsiderTeam = { type: "team", id: "outsider" } as const;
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
const memberRoles = {
	manager: "project_manager",
	editor: "project_viewer",
	viewer: "project_viewer",
	reader: "project_reader",
	blocked: "project_blocked",
	manage_deny: "project_manage_deny",
} as const;
const actions = {
	read: "project:read",
	manage_members: "project:manage_members",
	manage_invitations: "project:manage_invitations",
	transfer_ownership: "project:transfer_ownership",
} as const;
const management = {
	members: "project:manage_members",
	invitations: "project:manage_invitations",
	ownership: "project:transfer_ownership",
} as const;
const projectAllows = [
	{ effect: "allow" as const, permission: "project:read" },
	{ effect: "allow" as const, permission: "project:manage_members" },
	{ effect: "allow" as const, permission: "project:manage_invitations" },
	{ effect: "allow" as const, permission: "project:transfer_ownership" },
] as const;
const documentAllow = { effect: "allow" as const, permission: "document:read" } as const;
const policy = definePolicy({
	resources: {
		project: {
			actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
		},
		document: { parent: "project", actions: ["read"] },
	},
	roles: {
		project_owner: { scope: "project", rules: projectAllows },
		project_manager: { scope: "project", rules: [...projectAllows, documentAllow] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_reader: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		project_blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:read" }] },
		project_manage_deny: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:manage_members" }],
		},
		project_document_deny: {
			scope: "project",
			rules: [{ effect: "deny", permission: "document:read" }],
		},
	},
});
const sessionWhere = { fact: "context.session.active" as const, operator: "exists" as const };
const sessionPolicy = definePolicy({
	resources: {
		project: {
			actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
		},
		document: { parent: "project", actions: ["read"] },
	},
	roles: {
		project_owner: { scope: "project", rules: projectAllows },
		project_manager: {
			scope: "project",
			rules: [{ ...documentAllow, where: sessionWhere }],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_reader: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		project_blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:read" }] },
		project_manage_deny: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:manage_members" }],
		},
		project_document_deny: {
			scope: "project",
			rules: [{ effect: "deny", permission: "document:read" }],
		},
	},
});
const tokens = createHmacInvitationTokens("rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb");

function attached(tenant: { readonly governance?: GovernedSharing }): GovernedSharing {
	const governance = tenant.governance;
	if (!governance) throw new Error("governance was not attached");
	return governance;
}

const eligibility: SqliteEligibilityFence = async (input) => {
	for (const subject of input.subjects) {
		if (subject.type !== "user" && subject.type !== "team") return false;
		const result = await input.executor.query<{ user_id: string }>(
			"SELECT user_id FROM member WHERE organization_id = ? AND user_id = ?",
			[input.tenantId, subject.id],
		);
		const row = result.rows[0];
		if (!row || row.user_id !== subject.id) return false;
	}
	return true;
};

test(
	"sqlite governed evidence seals grant, revoke, transfer, groups and bounds",
	{ timeout: 30_000 },
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "rolebook-governance-evidence-"));
		const path = join(directory, "db.sqlite");
		const admin = new Database(path);
		admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
		for (const statement of APPLICATION_SCHEMA) admin.run(statement);
		for (const migration of createResourceSharingMigrations(resource)) admin.run(migration.sql);
		for (const migration of createHierarchyControlMigrations({ tablePrefix: "ggraph" }))
			admin.run(migration.sql);
		admin.exec(`CREATE TABLE gov_direct_group (
  tenant_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  group_type TEXT NOT NULL,
  group_id TEXT NOT NULL
)`);
		admin.exec(`CREATE TABLE gov_identity_assignment (
  tenant_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  role TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  applies_to TEXT NOT NULL
)`);
		const people = [
			owner.id,
			carol.id,
			bob.id,
			dan.id,
			viewer.id,
			denied.id,
			erin.id,
			nextOwner.id,
			bump.id,
			rita.id,
			rita2.id,
			capA.id,
			capB.id,
			capOver.id,
			clocked.id,
			thresh.id,
			zero.id,
			pairUser.id,
			inca.id,
			parentTeam.id,
			outsiderTeam.id,
		];
		for (const id of people)
			admin.run("INSERT INTO member (organization_id, user_id) VALUES (\u0027w\u0027, ?)", [id]);
		admin.run(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (\u0027w\u0027, \u0027p1\u0027, \u0027v1\u0027, \u0027private\u0027)",
		);
		admin.run(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (\u0027w\u0027, \u0027p2\u0027, \u0027v1\u0027, \u0027private\u0027)",
		);
		admin.close();
		const worker = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
		let afterWrite: (() => void) | undefined;
		const executor: ParameterizedSqliteExecutor = {
			query: worker.query.bind(worker),
			transaction: (options, operation) =>
				worker.transaction(options, (tx) =>
					operation({
						transaction: tx.transaction.bind(tx),
						async query<Row extends SqlRow = SqlRow>(sql: string, values?: readonly SqlValue[]) {
							const result = await tx.query<Row>(sql, values);
							if (/^\s*insert\s+into\s+(?:"?main"?\.)?"?project_rolebook_member\b/i.test(sql))
								afterWrite?.();
							return result;
						},
					}),
				),
		};
		const rule = {
			policyRevision: "1",
			tenantRoleRevision: "0",
			governanceRuleId: "rule-1",
			governanceRuleRevision: "rev-1",
			threshold: 1,
		};
		let ruleCleared = false;
		let sessionGeneration = rule.policyRevision;
		let clockNow = at.getTime();
		let clockTick: () => number = () => clockNow;
		try {
			await applyPolicyStoreMigrations(executor);
			await applySqliteGovernanceMigrations(executor, { tablePrefix: "gov" });
			const store = createSqlitePolicyStore({ executor });
			const document = JSON.stringify(policy);
			const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
			await store.saveVersion({
				version: { digest, document, createdAt: at, createdBy: owner },
				audit: {
					id: "save-evidence-1",
					action: "policy.version_saved",
					actor: owner,
					occurredAt: at,
				},
			});
			const pointer = await store.readActivePointer();
			const activated = await store.activate({
				digest,
				expectedGeneration: pointer.generation,
				activatedAt: at,
				activatedBy: owner,
				audit: {
					id: "activate-evidence-1",
					action: "policy.activated",
					actor: owner,
					occurredAt: at,
				},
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
						const known =
							group.type === "team" && ["shared", "child", "parent", "root"].includes(group.id);
						return known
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
				for (const [child, parent] of [
					["parent", "root"],
					["child", "parent"],
					["shared", "root"],
				] as const) {
					const linked = await applyGroupGraphLink(
						{ store: graphStore, profile, held: held("link"), registry },
						{ type: "team", id: child },
						{ type: "team", id: parent },
					);
					if (linked.status !== "applied") throw new Error(JSON.stringify(linked));
				}
			});
			await executor.query(
				"INSERT INTO gov_direct_group (tenant_id, subject_type, subject_id, group_type, group_id) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)",
				[
					"w",
					"user",
					"carol",
					"team",
					"shared",
					"w",
					"user",
					"bob",
					"team",
					"shared",
					"w",
					"user",
					"carol",
					"team",
					"child",
				],
			);
			const policyFence = createSqlitePolicyFence();
			const binding = { executor, policyFence, identity: evidenceIdentity };
			const groupGraph = {
				tables,
				teamType: "team",
				identityStability: "registry_incarnation" as const,
				directTable: "gov_direct_group",
			};
			const sharingConfig = {
				resourceType: "project",
				memberRoles,
				ownershipRole: "project_owner",
				management: { members: management.members, ownership: management.ownership },
				inheritingTypes: ["document"],
			};
			const seed = createSqliteSharingAdapter({
				executor,
				resource,
				lockEligibleSubjects: eligibility,
			});
			const seeded = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							memberRoles,
							ownershipRole: "project_owner",
							actions,
							management,
							adapter: seed,
						},
					},
				}),
				identity: evidenceIdentity,
				invitationTokens: tokens,
			}).forTenant({ tenantId: "w", actor: owner });
			expect(
				await seed.initializeResource({
					tenantId: "w",
					resourceId: "p1",
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			expect(
				await seeded.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: carol,
					role: "manager",
					idempotencyKey: "seed-carol",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(
				await seeded.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: dan,
					role: "manager",
					idempotencyKey: "seed-dan",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			const governed = createSqliteGovernanceAttachment({
				executor,
				tablePrefix: "gov",
				requestTtlMs: 3_600_000,
				restoreEpoch: "epoch-1",
				governingRule: () => (ruleCleared ? "clear" : rule),
				binding,
				eligibility,
				policyFence,
				policyStore: store,
				policy,
				sharing: sharingConfig,
				groupGraph,
				identityAssignmentTable: "gov_identity_assignment",
				clock: () => clockTick(),
			});
			const plain = createSqliteGovernanceAttachment({
				evidenceSources: { identity: "none", groups: "none" },
				executor,
				tablePrefix: "gov",
				requestTtlMs: 3_600_000,
				restoreEpoch: "epoch-1",
				governingRule: () => (ruleCleared ? "clear" : rule),
				binding,
				eligibility,
				policyFence,
				policyStore: store,
				policy,
				sharing: {
					resourceType: "project",
					memberRoles,
					ownershipRole: "project_owner",
					management: sharingConfig.management,
				},
				clock: () => clockNow,
			});
			const sessionAttachment = createSqliteGovernanceAttachment({
				evidenceSources: { identity: "none", groups: "none" },
				executor,
				tablePrefix: "gov",
				requestTtlMs: 3_600_000,
				restoreEpoch: "epoch-1",
				governingRule: () => ({
					policyRevision: sessionGeneration,
					tenantRoleRevision: rule.tenantRoleRevision,
					governanceRuleId: rule.governanceRuleId,
					governanceRuleRevision: rule.governanceRuleRevision,
					threshold: rule.threshold,
				}),
				binding,
				eligibility,
				policyFence,
				policyStore: store,
				policy: sessionPolicy,
				sharing: {
					resourceType: "project",
					memberRoles: { manager: "project_manager", viewer: "project_viewer" },
					ownershipRole: "project_owner",
					management: sharingConfig.management,
				},
				clock: () => clockNow,
			});
			const sharing = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							memberRoles,
							ownershipRole: "project_owner",
							actions,
							management,
							adapter: createSqliteSharingAdapter({
								executor,
								resource,
								...governed.adapterOptions,
							}),
						},
					},
				}),
				identity: evidenceIdentity,
				invitationTokens: tokens,
				governance: governed.attachment,
			});
			const plainSharing = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							memberRoles,
							ownershipRole: "project_owner",
							actions,
							management,
							adapter: createSqliteSharingAdapter({ executor, resource, ...plain.adapterOptions }),
						},
					},
				}),
				identity: evidenceIdentity,
				invitationTokens: tokens,
				governance: plain.attachment,
			});
			const sessionSharing = createSharing({
				definition: defineSharing({
					policy: sessionPolicy,
					resources: {
						project: {
							memberRoles: { manager: "project_manager", viewer: "project_viewer" },
							ownershipRole: "project_owner",
							actions,
							management,
							adapter: createSqliteSharingAdapter({
								executor,
								resource,
								...sessionAttachment.adapterOptions,
							}),
						},
					},
				}),
				identity: evidenceIdentity,
				invitationTokens: tokens,
				governance: sessionAttachment.attachment,
			});
			const ownerTenant = sharing.forTenant({ tenantId: "w", actor: owner });
			const carolTenant = sharing.forTenant({ tenantId: "w", actor: carol });
			const bobTenant = sharing.forTenant({ tenantId: "w", actor: bob });
			const danTenant = sharing.forTenant({ tenantId: "w", actor: dan });
			const erinTenant = sharing.forTenant({ tenantId: "w", actor: erin });
			const ownerGovernance = attached(ownerTenant);
			const carolGovernance = attached(carolTenant);
			const bobGovernance = attached(bobTenant);
			const danGovernance = attached(danTenant);
			const erinGovernance = attached(erinTenant);
			const plainOwner = attached(plainSharing.forTenant({ tenantId: "w", actor: owner }));
			const plainCarol = attached(plainSharing.forTenant({ tenantId: "w", actor: carol }));
			const sessionOwner = attached(sessionSharing.forTenant({ tenantId: "w", actor: owner }));
			const incarnationRow = (
				await executor.query<{ incarnation_id: string }>(
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
					["w", "p1"],
				)
			).rows[0]?.incarnation_id;
			if (typeof incarnationRow !== "string" || incarnationRow.length === 0)
				throw new Error("missing incarnation");
			const resourceRef = { type: "project", id: "p1", incarnation: incarnationRow };

			const ownerIds = governanceRequestIds("w", owner);
			const carolIds = governanceRequestIds("w", carol);
			const erinIds = governanceRequestIds("w", erin);
			const executionKey = async (requestId: string) =>
				governanceExecutionKey(
					(
						await executor.query<{ execution_key: unknown }>(
							"SELECT execution_key FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
							["w", requestId],
						)
					).rows,
					requestId,
				);
			const decisions = async (requestId: string) =>
				(
					await executor.query<{ approver_id: string }>(
						"SELECT approver_id FROM gov_governance_approval WHERE tenant_id = ? AND request_id = ?",
						["w", requestId],
					)
				).rows;
			const noEffect = async (
				requestId: string,
				expectedOutcomes: readonly { kind: string }[] = [],
			) => {
				const storedKey = await executionKey(requestId);
				expect(
					(
						await executor.query(
							"SELECT kind FROM gov_governance_outcome WHERE tenant_id = ? AND execution_key = ?",
							["w", storedKey],
						)
					).rows,
				).toEqual(expectedOutcomes);
				expect(
					(
						await executor.query(
							"SELECT event_id FROM project_rolebook_audit WHERE tenant_id = ? AND event_id = ? AND resource_id = ?",
							["w", storedKey, "p1"],
						)
					).rows,
				).toEqual([]);
			};
			const sharingRevision = async (): Promise<string> => {
				const row = (
					await executor.query<{ revision: string }>(
						"SELECT CAST(rolebook_sharing_revision AS TEXT) AS revision FROM project WHERE workspace_id = ? AND id = ?",
						["w", "p1"],
					)
				).rows[0];
				if (!row || typeof row.revision !== "string" || row.revision.length === 0)
					throw new Error("missing sharing revision");
				return row.revision;
			};
			const memberAt = async (resourceId: string, subjectId: string): Promise<string | undefined> =>
				(
					await executor.query<{ role: string }>(
						"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
						["w", resourceId, subjectId],
					)
				).rows[0]?.role;
			const ownerId = async (): Promise<string> => {
				const row = (
					await executor.query<{ subject_id: string }>(
						"SELECT subject_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
						["w", "p1"],
					)
				).rows[0];
				if (!row) throw new Error("missing owner");
				return row.subject_id;
			};
			const grant = (
				requestId: string,
				target: { type: string; id: string },
				role: string,
				expiresAt: number | null = null,
			): GovernanceCommand => ({
				kind: "grantRole",
				requestId,
				resource: resourceRef,
				target,
				role,
				expiresAt,
				prior: { kind: "absent" },
			});
			const requestsBeforeDirect = (
				await executor.query("SELECT request_id FROM gov_governance_request WHERE tenant_id = ?", [
					"w",
				])
			).rows.length;
			expect(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: viewer,
					role: "viewer",
					idempotencyKey: "direct-viewer",
				}),
			).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
			expect(
				(
					await executor.query(
						"SELECT request_id FROM gov_governance_request WHERE tenant_id = ?",
						["w"],
					)
				).rows.length,
			).toBe(requestsBeforeDirect);
			expect(await memberAt("p1", "viewer")).toBeUndefined();
			const recoveredRejection = ownerIds("req-recovered-rejection");
			expect(await ownerGovernance.request(grant(recoveredRejection, bob, "viewer"))).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.reject(recoveredRejection)).toEqual({ status: "PENDING" });
			// Model a durable sealed row from an interrupted attempt, then reacquire through the public API.
			await executor.query(
				"UPDATE gov_governance_request SET status = 'sealed', cas_revision = cas_revision + 1 WHERE tenant_id = ? AND request_id = ?",
				["w", recoveredRejection],
			);
			expect(await ownerGovernance.apply(recoveredRejection)).toEqual({ status: "REJECTED" });
			expect(await ownerGovernance.apply(recoveredRejection)).toEqual({ status: "REJECTED" });
			await noEffect(recoveredRejection);
			expect(await memberAt("p1", "bob")).toBeUndefined();
			expect(await ownerGovernance.request(grant(ownerIds("req-bob"), bob, "viewer"))).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-bob"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-bob"))).toEqual({ status: "APPLIED" });
			expect(await memberAt("p1", "bob")).toBe("viewer");
			expect(
				await ownerGovernance.request(grant(ownerIds("req-identity-deny"), bump, "viewer")),
			).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-identity-deny"))).toEqual({
				status: "PENDING",
			});
			await executor.query(
				"INSERT INTO gov_identity_assignment (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to) VALUES (?, ?, ?, ?, ?, ?, ?)",
				["w", "user", "carol", "project_manage_deny", "project", "p1", "self"],
			);
			expect(await ownerGovernance.apply(ownerIds("req-identity-deny"))).toEqual({
				status: "PENDING",
			});
			expect(await memberAt("p1", "bump")).toBeUndefined();
			expect(
				(
					await executor.query(
						"SELECT kind FROM gov_governance_outcome WHERE tenant_id = ? AND execution_key = ?",
						["w", await executionKey(ownerIds("req-identity-deny"))],
					)
				).rows,
			).toEqual([]);
			await executor.query(
				"DELETE FROM gov_identity_assignment WHERE tenant_id = ? AND subject_id = ? AND role = ?",
				["w", "carol", "project_manage_deny"],
			);
			expect(
				await ownerGovernance.request(grant(ownerIds("req-group-deny"), bump, "viewer")),
			).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-group-deny"))).toEqual({
				status: "PENDING",
			});
			await executor.query(
				"INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
				["w", "p1", "team", "parent", "manage_deny", at.getTime(), "user", "owner"],
			);
			expect(await ownerGovernance.apply(ownerIds("req-group-deny"))).toEqual({
				status: "PENDING",
			});
			expect(await memberAt("p1", "bump")).toBeUndefined();
			expect(
				(
					await executor.query(
						"SELECT kind FROM gov_governance_outcome WHERE tenant_id = ? AND execution_key = ?",
						["w", await executionKey(ownerIds("req-group-deny"))],
					)
				).rows,
			).toEqual([]);
			await executor.query(
				"DELETE FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_type = ? AND subject_id = ? AND role = ?",
				["w", "p1", "team", "parent", "manage_deny"],
			);
			expect(
				await ownerGovernance.request({
					kind: "changeRole",
					requestId: ownerIds("req-bob-manager"),
					resource: resourceRef,
					target: bob,
					role: "manager",
					expiresAt: null,
					prior: {
						kind: "membership",
						membershipId: governanceMembershipWitnessId(bob),
						role: "viewer",
						expiresAt: null,
					},
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-bob-manager"))).toEqual({
				status: "PENDING",
			});
			expect(await ownerGovernance.apply(ownerIds("req-bob-manager"))).toEqual({
				status: "APPLIED",
			});
			expect(await memberAt("p1", "bob")).toBe("manager");
			expect(
				await ownerGovernance.request(grant(ownerIds("req-parent"), parentTeam, "viewer")),
			).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-parent"))).toEqual({
				status: "UNKNOWN_REQUEST",
			});
			expect(await decisions(ownerIds("req-parent"))).toEqual([]);
			expect(await danGovernance.approve(ownerIds("req-parent"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-parent"))).toEqual({ status: "APPLIED" });
			expect(await memberAt("p1", "parent")).toBe("viewer");
			expect(
				await plainOwner.request(grant(ownerIds("req-outsider"), outsiderTeam, "viewer")),
			).toEqual({
				status: "PENDING",
			});
			// Subject-only evidence: team "parent" now holds a row on p1, so Carol's standing cannot be
			// confirmed (a hidden team could deny her) and she is answered as for an unknown request,
			// as for a user target (ROLEBOOK-94). The group target alone no longer hides that answer
			// behind UNAVAILABLE (ROLEBOOK-107). Nothing is recorded and nothing applies.
			expect(await plainCarol.approve(ownerIds("req-outsider"))).toEqual({
				status: "UNKNOWN_REQUEST",
			});
			expect(await decisions(ownerIds("req-outsider"))).toEqual([]);
			expect(await plainOwner.apply(ownerIds("req-outsider"))).toEqual({ status: "UNAVAILABLE" });
			expect(await memberAt("p1", "outsider")).toBeUndefined();
			await noEffect(ownerIds("req-outsider"));
			expect(await ownerGovernance.request(grant(ownerIds("req-rita"), rita, "reader"))).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-rita"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-rita"))).toEqual({ status: "APPLIED" });
			expect(await memberAt("p1", "rita")).toBe("reader");
			await executor.query(
				"INSERT INTO gov_identity_assignment (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to) VALUES (?, ?, ?, ?, ?, ?, ?)",
				["w", "user", "carol", "project_document_deny", "project", "p1", "descendants"],
			);
			expect(
				await ownerGovernance.request(grant(ownerIds("req-rita2-deny"), rita2, "reader")),
			).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-rita2-deny"))).toEqual({
				status: "UNKNOWN_REQUEST",
			});
			expect(await decisions(ownerIds("req-rita2-deny"))).toEqual([]);
			expect(await ownerGovernance.apply(ownerIds("req-rita2-deny"))).toEqual({
				status: "PENDING",
			});
			expect(await memberAt("p1", "rita2")).toBeUndefined();
			await noEffect(ownerIds("req-rita2-deny"));
			await executor.query("DELETE FROM gov_identity_assignment WHERE subject_id = ?", ["carol"]);
			expect(await ownerGovernance.request(grant(ownerIds("req-rita2"), rita2, "reader"))).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-rita2"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-rita2"))).toEqual({ status: "APPLIED" });
			expect(await memberAt("p1", "rita2")).toBe("reader");
			expect(
				await ownerGovernance.request(grant(ownerIds("req-viewer"), viewer, "viewer")),
			).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-viewer"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-viewer"))).toEqual({ status: "APPLIED" });
			expect(
				await ownerGovernance.request({
					kind: "changeRole",
					requestId: ownerIds("req-editor"),
					resource: resourceRef,
					target: viewer,
					role: "editor",
					expiresAt: null,
					prior: {
						kind: "membership",
						membershipId: governanceMembershipWitnessId(viewer),
						role: "viewer",
						expiresAt: null,
					},
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-editor"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-editor"))).toEqual({ status: "APPLIED" });
			expect(await memberAt("p1", "viewer")).toBe("editor");
			await executor.query(
				"INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
				["w", "p2", "user", "viewer", "blocked", at.getTime(), "user", "owner"],
			);
			expect(
				await ownerGovernance.request({
					kind: "revokeMember",
					requestId: ownerIds("req-revoke-viewer"),
					resource: resourceRef,
					target: viewer,
					prior: {
						kind: "membership",
						membershipId: governanceMembershipWitnessId(viewer),
						role: "editor",
						expiresAt: null,
					},
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-revoke-viewer"))).toEqual({
				status: "PENDING",
			});
			expect(await ownerGovernance.apply(ownerIds("req-revoke-viewer"))).toEqual({
				status: "APPLIED",
			});
			expect(await memberAt("p1", "viewer")).toBeUndefined();
			expect(await memberAt("p2", "viewer")).toBe("blocked");
			expect(
				await ownerGovernance.request(grant(ownerIds("req-denied"), denied, "blocked")),
			).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-denied"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-denied"))).toEqual({ status: "APPLIED" });
			expect(
				await carolGovernance.request({
					kind: "revokeMember",
					requestId: carolIds("req-recover"),
					resource: resourceRef,
					target: denied,
					prior: {
						kind: "membership",
						membershipId: governanceMembershipWitnessId(denied),
						role: "blocked",
						expiresAt: null,
					},
				}),
			).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.approve(carolIds("req-recover"))).toEqual({ status: "PENDING" });
			expect(await carolGovernance.apply(carolIds("req-recover"))).toEqual({ status: "APPLIED" });
			expect(await memberAt("p1", "denied")).toBeUndefined();
			expect(
				await ownerGovernance.request(grant(ownerIds("req-denied-2"), denied, "blocked")),
			).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-denied-2"))).toEqual({
				status: "PENDING",
			});
			expect(await ownerGovernance.apply(ownerIds("req-denied-2"))).toEqual({ status: "APPLIED" });
			expect(
				await ownerGovernance.request({
					kind: "revokeMember",
					requestId: ownerIds("req-owner-revoke"),
					resource: resourceRef,
					target: denied,
					prior: {
						kind: "membership",
						membershipId: governanceMembershipWitnessId(denied),
						role: "blocked",
						expiresAt: null,
					},
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-owner-revoke"))).toEqual({
				status: "PENDING",
			});
			expect(await ownerGovernance.apply(ownerIds("req-owner-revoke"))).toEqual({
				status: "REFUSED",
			});
			await noEffect(ownerIds("req-owner-revoke"));
			expect(await memberAt("p1", "denied")).toBe("blocked");
			expect(
				await ownerGovernance.request({
					kind: "transferOwnership",
					requestId: ownerIds("req-transfer-deny"),
					resource: resourceRef,
					target: denied,
					formerOwner: { mode: "none" },
					prior: { kind: "ownership", owner, ownershipRevision: await sharingRevision() },
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-transfer-deny"))).toEqual({
				status: "PENDING",
			});
			expect(await ownerGovernance.apply(ownerIds("req-transfer-deny"))).toEqual({
				status: "REFUSED",
			});
			await noEffect(ownerIds("req-transfer-deny"));
			expect(await ownerId()).toBe("owner");
			expect(await memberAt("p1", "denied")).toBe("blocked");
			expect(
				await ownerGovernance.request({
					kind: "transferOwnership",
					requestId: ownerIds("req-group-own"),
					resource: resourceRef,
					target: parentTeam,
					formerOwner: { mode: "none" },
					prior: { kind: "ownership", owner, ownershipRevision: await sharingRevision() },
				}),
			).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-group-own"))).toEqual({ status: "REFUSED" });
			await noEffect(ownerIds("req-group-own"));
			expect(await ownerId()).toBe("owner");
			expect(
				await carolGovernance.request({
					kind: "transferOwnership",
					requestId: carolIds("req-sponsor"),
					resource: resourceRef,
					target: erin,
					formerOwner: { mode: "none" },
					prior: { kind: "ownership", owner, ownershipRevision: await sharingRevision() },
				}),
			).toEqual({ status: "PENDING" });
			expect(await bobGovernance.approve(carolIds("req-sponsor"))).toEqual({ status: "PENDING" });
			expect(await carolGovernance.apply(carolIds("req-sponsor"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.approve(carolIds("req-sponsor"))).toEqual({ status: "PENDING" });
			expect(await carolGovernance.apply(carolIds("req-sponsor"))).toEqual({ status: "APPLIED" });
			expect(await ownerId()).toBe("erin");
			expect(
				await erinGovernance.request({
					kind: "transferOwnership",
					requestId: erinIds("req-consent"),
					resource: resourceRef,
					target: owner,
					formerOwner: { mode: "none" },
					prior: { kind: "ownership", owner: erin, ownershipRevision: await sharingRevision() },
				}),
			).toEqual({ status: "PENDING" });
			expect(await erinGovernance.apply(erinIds("req-consent"))).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(erinIds("req-consent"))).toEqual({ status: "PENDING" });

			const staleOwnerConsent = erinIds("req-stale-actual-owner");
			expect(
				await erinGovernance.request({
					kind: "transferOwnership",
					requestId: staleOwnerConsent,
					resource: resourceRef,
					target: nextOwner,
					formerOwner: { mode: "none" },
					prior: { kind: "ownership", owner: erin, ownershipRevision: await sharingRevision() },
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(staleOwnerConsent)).toEqual({ status: "PENDING" });
			expect(await erinGovernance.apply(erinIds("req-consent"))).toEqual({ status: "APPLIED" });
			expect(await erinGovernance.apply(staleOwnerConsent)).toEqual({ status: "REFUSED" });
			expect(await erinGovernance.apply(staleOwnerConsent)).toEqual({ status: "REFUSED" });
			await noEffect(staleOwnerConsent);
			expect(
				(
					await executor.query(
						`SELECT r.refusal_code, c.invalidation_reason FROM gov_governance_request r JOIN gov_governance_owner_consent c ON c.tenant_id = r.tenant_id AND c.request_id = r.request_id WHERE r.tenant_id = ? AND r.request_id = ?`,
						["w", staleOwnerConsent],
					)
				).rows,
			).toEqual([
				{ refusal_code: "PRIOR_STATE_MISMATCH", invalidation_reason: "PRIOR_STATE_MISMATCH" },
			]);

			expect(await ownerId()).toBe("owner");
			const witnessedRevision = await sharingRevision();
			const consentTerminal = ownerIds("req-consent-terminal");
			expect(witnessedRevision.length).toBeGreaterThan(0);
			expect(
				await ownerGovernance.request({
					kind: "transferOwnership",
					requestId: consentTerminal,
					resource: resourceRef,
					target: nextOwner,
					formerOwner: { mode: "none" },
					prior: { kind: "ownership", owner, ownershipRevision: witnessedRevision },
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(consentTerminal)).toEqual({ status: "PENDING" });
			expect(
				(
					await executor.query<{
						resource_type: string;
						resource_id: string;
						resource_incarnation: string;
						owner_type: string;
						owner_id: string;
						ownership_revision: string;
						invalidation_reason: string | null;
						requester_id: string;
					}>(
						`SELECT c.resource_type, c.resource_id, c.resource_incarnation, c.owner_type, c.owner_id, c.ownership_revision, c.invalidation_reason, r.requester_id
FROM gov_governance_owner_consent c
JOIN gov_governance_request r ON r.tenant_id = c.tenant_id AND r.request_id = c.request_id
WHERE c.tenant_id = ? AND c.request_id = ?`,
						["w", consentTerminal],
					)
				).rows,
			).toEqual([
				{
					resource_type: "project",
					resource_id: "p1",
					resource_incarnation: resourceRef.incarnation,
					owner_type: owner.type,
					owner_id: owner.id,
					ownership_revision: witnessedRevision,
					invalidation_reason: null,
					requester_id: owner.id,
				},
			]);
			expect(await ownerId()).toBe(owner.id);
			expect(await sharingRevision()).toBe(witnessedRevision);
			const mismatchedWitness = witnessedRevision === "1" ? "2" : "1";
			expect(mismatchedWitness).not.toBe(witnessedRevision);
			expect(mismatchedWitness.length).toBeGreaterThan(0);
			await executor.query(
				"UPDATE gov_governance_owner_consent SET ownership_revision = ? WHERE tenant_id = ? AND request_id = ?",
				[mismatchedWitness, "w", consentTerminal],
			);
			expect(await ownerGovernance.apply(consentTerminal)).toEqual({ status: "REFUSED" });
			expect(
				(
					await executor.query(
						`SELECT r.status, r.refusal_code, c.invalidation_reason
FROM gov_governance_request r
JOIN gov_governance_owner_consent c ON c.tenant_id = r.tenant_id AND c.request_id = r.request_id
WHERE r.tenant_id = ? AND r.request_id = ?`,
						["w", consentTerminal],
					)
				).rows,
			).toEqual([
				{
					status: "refused",
					refusal_code: "OWNER_CONSENT_MISMATCH",
					invalidation_reason: "OWNER_CONSENT_MISMATCH",
				},
			]);
			expect(await ownerId()).toBe("owner");
			expect(await sharingRevision()).toBe(witnessedRevision);
			await noEffect(consentTerminal);
			expect(await ownerGovernance.apply(consentTerminal)).toEqual({ status: "REFUSED" });
			await noEffect(consentTerminal);
			const staleRevision = await sharingRevision();
			expect(
				await ownerGovernance.request({
					kind: "transferOwnership",
					requestId: ownerIds("req-stale"),
					resource: resourceRef,
					target: nextOwner,
					formerOwner: { mode: "none" },
					prior: { kind: "ownership", owner, ownershipRevision: staleRevision },
				}),
			).toEqual({ status: "PENDING" });
			expect(
				await seeded.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: bump,
					role: "viewer",
					idempotencyKey: "seed-bump",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(await sharingRevision()).not.toBe(staleRevision);
			expect(await carolGovernance.approve(ownerIds("req-stale"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-stale"))).toEqual({ status: "REFUSED" });
			await noEffect(ownerIds("req-stale"));
			expect(await ownerId()).toBe("owner");
			expect(
				await ownerGovernance.request(grant(ownerIds("req-thresh"), thresh, "viewer")),
			).toEqual({
				status: "PENDING",
			});
			rule.threshold = 2;
			expect(await carolGovernance.approve(ownerIds("req-thresh"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-thresh"))).toEqual({ status: "PENDING" });
			rule.threshold = 1;
			expect(await ownerGovernance.apply(ownerIds("req-thresh"))).toEqual({ status: "APPLIED" });
			expect(await memberAt("p1", "thresh")).toBe("viewer");
			expect(await ownerGovernance.request(grant(ownerIds("req-zero"), zero, "viewer"))).toEqual({
				status: "PENDING",
			});
			rule.threshold = 0;
			expect(await carolGovernance.approve(ownerIds("req-zero"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-zero"))).toEqual({ status: "REFUSED" });
			await noEffect(ownerIds("req-zero"));
			rule.threshold = 1;
			expect(await memberAt("p1", "zero")).toBeUndefined();
			expect(
				await ownerGovernance.request(grant(ownerIds("req-pair"), pairUser, "viewer")),
			).toEqual({
				status: "PENDING",
			});
			rule.governanceRuleId = "rule-2";
			expect(await carolGovernance.approve(ownerIds("req-pair"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-pair"))).toEqual({ status: "REFUSED" });
			await noEffect(ownerIds("req-pair"));
			rule.governanceRuleId = "rule-1";
			expect(await memberAt("p1", "pair")).toBeUndefined();
			for (const state of ["open", "sealed"] as const) {
				const clearedRuleRequest = ownerIds(`req-cleared-rule-${state}`);
				expect(
					await ownerGovernance.request(grant(clearedRuleRequest, pairUser, "viewer")),
				).toEqual({
					status: "PENDING",
				});
				expect(await carolGovernance.approve(clearedRuleRequest)).toEqual({ status: "PENDING" });
				if (state === "sealed")
					await executor.query(
						"UPDATE gov_governance_request SET status = 'sealed', cas_revision = cas_revision + 1 WHERE tenant_id = ? AND request_id = ?",
						["w", clearedRuleRequest],
					);
				ruleCleared = true;
				expect(await ownerGovernance.apply(clearedRuleRequest)).toEqual({ status: "REFUSED" });
				expect(await ownerGovernance.apply(clearedRuleRequest)).toEqual({ status: "REFUSED" });
				await noEffect(clearedRuleRequest);
				expect(
					(
						await executor.query(
							"SELECT refusal_code FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
							["w", clearedRuleRequest],
						)
					).rows,
				).toEqual([{ refusal_code: "POLICY_INCOMPATIBLE" }]);
				ruleCleared = false;
			}

			for (const outcome of ["policy", "expiry", "unavailable"] as const) {
				const requestId = ownerIds(`req-unreadable-${outcome}`);
				expect(
					await ownerGovernance.request({
						kind: "transferOwnership",
						requestId,
						resource: resourceRef,
						target: nextOwner,
						formerOwner: { mode: "none" },
						prior: { kind: "ownership", owner, ownershipRevision: await sharingRevision() },
					}),
				).toEqual({ status: "PENDING" });
				expect(await carolGovernance.approve(requestId)).toEqual({ status: "PENDING" });
				const savedVersion = (
					await executor.query("SELECT version FROM project WHERE workspace_id = ? AND id = ?", [
						"w",
						"p1",
					])
				).rows[0]?.version;
				if (typeof savedVersion !== "string") throw new Error("missing resource version");
				await executor.query("UPDATE project SET version = ? WHERE workspace_id = ? AND id = ?", [
					"",
					"w",
					"p1",
				]);
				if (outcome === "policy") rule.governanceRuleId = "changed-with-unreadable-resource";
				if (outcome === "expiry") clockNow = at.getTime() + 3_600_001;
				const expected =
					outcome === "policy" ? "REFUSED" : outcome === "expiry" ? "VOID" : "UNAVAILABLE";
				expect(await ownerGovernance.apply(requestId)).toEqual({ status: expected });
				expect(await ownerGovernance.apply(requestId)).toEqual({ status: expected });
				if (outcome === "policy")
					expect(
						(
							await executor.query(
								`SELECT r.refusal_code, c.invalidation_reason FROM gov_governance_request r JOIN gov_governance_owner_consent c ON c.tenant_id = r.tenant_id AND c.request_id = r.request_id WHERE r.tenant_id = ? AND r.request_id = ?`,
								["w", requestId],
							)
						).rows,
					).toEqual([
						{ refusal_code: "POLICY_INCOMPATIBLE", invalidation_reason: "POLICY_INCOMPATIBLE" },
					]);
				await noEffect(requestId, outcome === "expiry" ? [{ kind: "void" }] : []);
				await executor.query("UPDATE project SET version = ? WHERE workspace_id = ? AND id = ?", [
					savedVersion,
					"w",
					"p1",
				]);
				rule.governanceRuleId = "rule-1";
				clockNow = at.getTime();
			}
			expect(await ownerGovernance.request(grant(ownerIds("req-inca"), inca, "viewer"))).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-inca"))).toEqual({ status: "PENDING" });
			await executor.query(
				"UPDATE project_rolebook_owner SET incarnation_id = ? WHERE tenant_id = ? AND resource_id = ?",
				["inc-shifted", "w", "p1"],
			);
			expect(await ownerGovernance.apply(ownerIds("req-inca"))).toEqual({ status: "REFUSED" });
			await noEffect(ownerIds("req-inca"));
			await executor.query(
				"UPDATE project_rolebook_owner SET incarnation_id = ? WHERE tenant_id = ? AND resource_id = ?",
				[incarnationRow, "w", "p1"],
			);
			expect(await memberAt("p1", "inca")).toBeUndefined();
			expect(
				await ownerGovernance.request(grant(ownerIds("req-clock"), clocked, "viewer")),
			).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-clock"))).toEqual({ status: "PENDING" });
			clockNow = at.getTime() + 3_600_001;
			expect(await ownerGovernance.apply(ownerIds("req-clock"))).toEqual({ status: "VOID" });
			clockNow = at.getTime();
			expect(await memberAt("p1", "clocked")).toBeUndefined();
			const stored = Number(
				(
					await executor.query<{ n: number | bigint | string }>(
						"SELECT COUNT(*) AS n FROM project_rolebook_member WHERE tenant_id = ?",
						["w"],
					)
				).rows[0]?.n,
			);
			if (!Number.isSafeInteger(stored)) throw new Error("missing membership count");
			const fillers = 254 - stored;
			if (fillers < 0) throw new Error("membership count already above 254");
			await executor.transaction({ behavior: "immediate" }, async (tx) => {
				for (let index = 0; index < fillers; index += 1) {
					await tx.query(
						"INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
						["w", "p1", "user", `fill-${index}`, "viewer", at.getTime(), "user", "owner"],
					);
				}
			});
			expect(await ownerGovernance.request(grant(ownerIds("req-cap-a"), capA, "viewer"))).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-cap-a"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-cap-a"))).toEqual({ status: "APPLIED" });
			expect(await memberAt("p1", "cap-a")).toBe("viewer");
			expect(await ownerGovernance.request(grant(ownerIds("req-cap-b"), capB, "viewer"))).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-cap-b"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-cap-b"))).toEqual({ status: "APPLIED" });
			expect(await memberAt("p1", "cap-b")).toBe("viewer");
			await executor.transaction({ behavior: "immediate" }, async (tx) => {
				for (let index = 0; index < 255; index += 1) {
					const resourceId = `cap-over-${index}`;
					await tx.query(
						"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)",
						["w", resourceId, "v1", "private"],
					);
					await tx.query(
						"INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
						["w", resourceId, "user", capOver.id, "viewer", at.getTime(), "user", capOver.id],
					);
				}
			});
			expect(
				await ownerGovernance.request(grant(ownerIds("req-cap-over"), capOver, "viewer")),
			).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(ownerIds("req-cap-over"))).toEqual({
				status: "PENDING",
			});
			expect(await ownerGovernance.apply(ownerIds("req-cap-over"))).toEqual({ status: "REFUSED" });
			expect(await memberAt("p1", "cap-over")).toBeUndefined();
			await noEffect(ownerIds("req-cap-over"));
			// A membership used by Carol's proof must still be live at the fresh receipt seal.
			// The same principal's p2 membership is deliberately unrelated to p1 and must not be
			// carried as a dependency.
			const sealExpiry = at.getTime() + 10_000;
			const carolP1 = await executor.query<{ readonly n: number }>(
				"SELECT COUNT(*) AS n FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_type = ? AND subject_id = ?",
				["w", "p1", carol.type, carol.id],
			);
			expect(Number(carolP1.rows[0]?.n)).toBe(1);
			await executor.query(
				"INSERT INTO project_rolebook_member (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id,expires_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,resource_id,subject_type,subject_id) DO UPDATE SET expires_at=excluded.expires_at",
				[
					"w",
					"p2",
					carol.type,
					carol.id,
					"manager",
					at.getTime(),
					owner.type,
					owner.id,
					sealExpiry,
				],
			);
			const unrelatedExpiry = ownerIds("req-unrelated-expiry");
			expect(await ownerGovernance.request(grant(unrelatedExpiry, clocked, "viewer"))).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(unrelatedExpiry)).toEqual({ status: "PENDING" });
			clockTick = () => sealExpiry;
			expect(await ownerGovernance.apply(unrelatedExpiry)).toEqual({ status: "APPLIED" });
			expect(await memberAt("p1", clocked.id)).toBe("viewer");
			clockTick = () => clockNow;
			await executor.query(
				"UPDATE project_rolebook_member SET expires_at = ? WHERE tenant_id = ? AND resource_id = ? AND subject_type = ? AND subject_id = ?",
				[sealExpiry, "w", "p1", carol.type, carol.id],
			);
			const relevantExpiry = ownerIds("req-relevant-expiry");
			expect(
				await ownerGovernance.request(grant(relevantExpiry, inca, "viewer", sealExpiry)),
			).toEqual({
				status: "PENDING",
			});
			expect(await carolGovernance.approve(relevantExpiry)).toEqual({ status: "PENDING" });
			let staged = false;
			afterWrite = () => {
				staged = true;
			};
			clockTick = () => (staged ? sealExpiry : sealExpiry - 1);
			const expiredResult = await ownerGovernance.apply(relevantExpiry);
			expect(staged).toBe(true);
			expect(expiredResult).toEqual({ status: "UNAVAILABLE" });
			afterWrite = undefined;
			expect(await memberAt("p1", inca.id)).toBeUndefined();
			await noEffect(relevantExpiry);
			clockTick = () => clockNow;
			const sessionDocument = JSON.stringify(sessionPolicy);
			const sessionDigest = `sha256:${createHash("sha256").update(sessionDocument).digest("hex")}`;
			const sessionAt = new Date(at.getTime() + 1000);
			await store.saveVersion({
				version: {
					digest: sessionDigest,
					document: sessionDocument,
					createdAt: sessionAt,
					createdBy: owner,
				},
				audit: {
					id: "save-evidence-session",
					action: "policy.version_saved",
					actor: owner,
					occurredAt: sessionAt,
				},
			});
			const sessionPointer = await store.readActivePointer();
			const sessionActivated = await store.activate({
				digest: sessionDigest,
				expectedGeneration: sessionPointer.generation,
				activatedAt: sessionAt,
				activatedBy: owner,
				audit: {
					id: "activate-evidence-session",
					action: "policy.activated",
					actor: owner,
					occurredAt: sessionAt,
				},
			});
			expect(sessionActivated.status).toBe("activated");
			if (sessionActivated.status !== "activated")
				throw new Error("session policy was not activated");
			expect(sessionActivated.generation).toBe("2");
			sessionGeneration = sessionActivated.generation;
			expect(
				await sessionOwner.request(grant(ownerIds("req-session-unrelated-role"), viewer, "viewer")),
			).toEqual({ status: "PENDING" });
			const sessionRequestId = ownerIds("req-session");
			expect(await sessionOwner.request(grant(sessionRequestId, viewer, "manager"))).toEqual({
				status: "UNAVAILABLE",
			});
			expect(
				(
					await executor.query(
						"SELECT request_id FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
						["w", sessionRequestId],
					)
				).rows,
			).toEqual([]);
		} finally {
			await worker.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

const evidenceIdentity = {
	async resolvePrincipal(input: { tenantId: string; subject: { type: string; id: string } }) {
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
