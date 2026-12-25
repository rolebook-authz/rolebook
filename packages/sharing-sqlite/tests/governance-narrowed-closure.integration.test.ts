/**
 * ROLEBOOK-95: the post-lock recheck reads every closure fresh. A group membership that appears
 * after the plan was discovered, here from inside the eligibility callback, grows the closure past
 * the locked plan: the attempt restarts with the union locked first, and the new team's deny is
 * enforced instead of a closure read before the lock.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createGovernanceRequestId,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	applyGroupGraphActivation,
	applyGroupGraphLink,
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
import type { ParameterizedSqliteExecutor } from "../src/sql.js";

const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const; // manager on p1, the approver
const viewer = { type: "user", id: "viewer" } as const; // requester
const crew = { type: "team", id: "crew" } as const; // denied managing p1's members
const DESCRIPTOR = `sha256:${"ce".repeat(32)}`;
const CONTROL = {
	bootstrapType: "tenant_admin",
	bootstrapId: "admin",
	bootstrapIncarnation: "1",
	policyStoreId: "store",
	controlBindingId: "control-binding",
	normalBindingId: "graph-binding",
	configurationId: DESCRIPTOR,
};

const projectAllows = [
	{ effect: "allow" as const, permission: "project:read" },
	{ effect: "allow" as const, permission: "project:manage_members" },
	{ effect: "allow" as const, permission: "project:manage_invitations" },
	{ effect: "allow" as const, permission: "project:transfer_ownership" },
] as const;
const policy = definePolicy({
	resources: {
		project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
	},
	roles: {
		project_owner: { scope: "project", rules: projectAllows },
		project_manager: { scope: "project", rules: projectAllows },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:manage_members" }],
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
const rule = {
	policyRevision: "9",
	tenantRoleRevision: "9",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};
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

test("a group membership added after discovery restarts the seal and its deny is enforced", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-narrowed-closure-"));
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
		"CREATE TABLE gov_direct_group (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, group_type TEXT NOT NULL, group_id TEXT NOT NULL)",
	);
	admin.exec(
		"CREATE TABLE gov_identity_assignment (tenant_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, role TEXT NOT NULL, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL, applies_to TEXT NOT NULL)",
	);
	for (const migration of createResourceSharingMigrations(project)) admin.run(migration.sql);
	for (const migration of createHierarchyControlMigrations({ tablePrefix: "ggraph" }))
		admin.run(migration.sql);
	for (const id of [owner.id, carol.id, viewer.id, "t1", "t2", crew.id])
		admin.run("INSERT INTO member (organization_id, user_id) VALUES ('w', ?)", [id]);
	admin.run(
		"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('w', 'p1', 'v1', 'private')",
	);
	admin.close();
	const worker = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	let attempts = 0;
	const executor: ParameterizedSqliteExecutor = {
		query: worker.query.bind(worker),
		transaction: (options, operation) => {
			attempts += 1;
			return worker.transaction(options, operation);
		},
	};
	try {
		await applyPolicyStoreMigrations(executor);
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "gov" });
		const store = createSqlitePolicyStore({ executor });
		const documentJson = JSON.stringify(policy);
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
		if (activated.status !== "activated") throw new Error("not activated");
		// An active group graph that knows the team; carol is not in it yet.
		const tables = hierarchyControlTables("ggraph");
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			await sqliteHierarchySession(tx, tables).ensureBarrier("w", "shared");
			const profile = sqliteGroupGraphProfile(tables, "w", "team", "registry_incarnation");
			if (!profile) throw new Error("graph profile unavailable");
			const graphStore = sqliteGroupGraphStore(tx, tables, profile);
			const held = (action: "activate" | "link", barrier: "shared" | "exclusive" = "shared") =>
				Object.freeze({ barrier, graph: "exclusive" as const, authorizedAction: action });
			const graphActivated = await applyGroupGraphActivation(
				{ store: graphStore, profile, held: held("activate", "exclusive") },
				{ bootstrapDescriptor: DESCRIPTOR, control: CONTROL },
			);
			if (graphActivated.status !== "applied") throw new Error(JSON.stringify(graphActivated));
			const linked = await applyGroupGraphLink(
				{
					store: graphStore,
					profile,
					held: held("link"),
					registry: {
						async readEndpoint(group: { type: string; id: string }) {
							return group.type === "team" && ["crew", "root"].includes(group.id)
								? { present: true as const, incarnation: "1" }
								: { present: false as const };
						},
					},
				},
				crew,
				{ type: "team", id: "root" },
			);
			if (linked.status !== "applied") throw new Error(JSON.stringify(linked));
		});
		const hook: { onTarget: ((tx: ParameterizedSqliteExecutor) => Promise<void>) | undefined } = {
			onTarget: undefined,
		};
		const eligibility: SqliteEligibilityFence = async (input) => {
			const first = input.subjects[0];
			if (hook.onTarget && input.subjects.length === 1 && first?.id.startsWith("t"))
				await hook.onTarget(input.executor);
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
		const tokens = createHmacInvitationTokens(
			"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
		);
		const seedAdapter = createSqliteSharingAdapter({
			executor,
			resource: project,
			lockEligibleSubjects: eligibility,
		});
		const plain = createSharing({
			definition: defineSharing({
				policy,
				resources: { project: { ...projectSharing, adapter: seedAdapter } },
			}),
			identity,
			invitationTokens: tokens,
		}).forTenant({ tenantId: "w", actor: owner });
		expect(
			await seedAdapter.initializeResource({
				tenantId: "w",
				resourceId: "p1",
				owner,
				actor: owner,
				occurredAt: at,
			}),
		).toBe("applied");
		for (const [subject, role] of [
			[carol, "manager"],
			[crew, "blocked"],
		] as const)
			expect(
				await plain.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject,
					role,
					idempotencyKey: `seed-${subject.id}`,
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
		const gate = createSqliteGovernanceAttachment({
			identityAssignmentTable: "gov_identity_assignment",
			groupGraph: {
				tables,
				teamType: "team",
				identityStability: "registry_incarnation",
				directTable: "gov_direct_group",
			},
			executor,
			tablePrefix: "gov",
			requestTtlMs: 3_600_000,
			restoreEpoch: "epoch-1",
			governingRule: () => rule,
			binding: { executor, policyFence, identity },
			eligibility,
			policyFence,
			policyStore: store,
			policy,
			sharing: {
				resourceType: "project",
				memberRoles: projectSharing.memberRoles,
				ownershipRole: "project_owner",
				management: {
					members: projectSharing.management.members,
					ownership: projectSharing.management.ownership,
				},
			},
		});
		const governed = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						...projectSharing,
						adapter: createSqliteSharingAdapter({
							executor,
							resource: project,
							...gate.adapterOptions,
						}),
					},
				},
			}),
			identity,
			invitationTokens: tokens,
			governance: gate.attachment,
		});
		const gov = (actor: { type: string; id: string }) => {
			const g = governed.forTenant({ tenantId: "w", actor }).governance;
			if (!g) throw new Error("no governance");
			return g;
		};
		const incarnation = String(
			(
				await executor.query(
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
					["w", "p1"],
				)
			).rows[0]?.incarnation_id,
		);
		const ask = async (target: string) => {
			const requestId = createGovernanceRequestId({ tenantId: "w", actor: viewer });
			expect(
				await gov(viewer).request({
					requestId,
					resource: { type: "project", id: "p1", incarnation },
					target: { type: "user", id: target },
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			return requestId;
		};
		const roleOf = async (subjectId: string) =>
			(
				(
					await executor.query(
						"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
						["w", "p1", subjectId],
					)
				).rows[0] as { role?: unknown } | undefined
			)?.role;

		// Control: outside the team, carol's approval seals.
		const control = await ask("t2");
		expect(await gov(carol).approve(control)).toEqual({ status: "PENDING" });
		expect(await gov(viewer).apply(control)).toEqual({ status: "APPLIED" });
		expect(await roleOf("t2")).toBe("viewer");

		// Each attempt discovers carol's closure without the team, and then, inside the seal facts after
		// the lock, carol joins it. Her fresh closure is past the held plan: the first attempt restarts,
		// the second locks the union up front and sees the team's deny, so her approval no longer counts.
		// A closure kept from discovery would have sealed the first attempt with the deny unseen.
		const requestId = await ask("t1");
		expect(await gov(carol).approve(requestId)).toEqual({ status: "PENDING" });
		let joined = 0;
		hook.onTarget = async (tx) => {
			joined += 1;
			await tx.query(
				"INSERT INTO gov_direct_group (tenant_id, subject_type, subject_id, group_type, group_id) SELECT 'w', 'user', ?, 'team', ? WHERE NOT EXISTS (SELECT 1 FROM gov_direct_group WHERE subject_id = ?)",
				[carol.id, crew.id, carol.id],
			);
		};
		attempts = 0;
		expect(await gov(viewer).apply(requestId)).toEqual({ status: "PENDING" });
		expect(attempts).toBe(2);
		expect(joined).toBe(2);
		expect(await roleOf("t1")).toBeUndefined();
		const refused = await gate.attachment
			.run({ tenantId: "w", actor: viewer }, async () => ({ commit: true, result: "committed" }), {
				readOnly: true,
			})
			.catch((error: unknown) => error);
		expect(refused).toEqual(new TypeError("A read-only governance run cannot commit"));
	} finally {
		await worker.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);
