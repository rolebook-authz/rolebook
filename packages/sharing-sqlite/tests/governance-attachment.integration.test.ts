/**
 * Production SQLite governance on the default worker. The in-memory service tests do not
 * open this store, so this file is the proof that request, approval, apply, receipt, audit
 * and the direct gate share one immediate transaction.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type GovernedSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	governanceMembershipWitnessId,
	governanceRoleClosure,
} from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import { createSqliteGovernanceAttachment } from "../src/governance-attachment.js";
import { applySqliteGovernanceMigrations } from "../src/governance-migrations.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
} from "../src/index.js";
import { governanceExecutionKey, governanceRequestIds } from "./governance-request-fixture.js";
import { APPLICATION_SCHEMA, resource } from "./support.js";

const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const guest = { type: "user", id: "guest" } as const;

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

const policy = definePolicy({
	resources: {
		project: {
			actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
				{ effect: "allow", permission: "project:transfer_ownership" },
			],
		},
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
				{ effect: "allow", permission: "project:transfer_ownership" },
			],
		},
		project_viewer: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	},
});

const rule = {
	policyRevision: "1",
	tenantRoleRevision: "0",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
} as const;

function attached(tenant: { readonly governance?: GovernedSharing }) {
	const governance = tenant.governance;
	if (!governance) throw new Error("governance was not attached");
	return governance;
}

test("default worker applies a governed grant on the store transaction", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-governance-"));
	const path = join(directory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
	for (const statement of APPLICATION_SCHEMA) admin.run(statement);
	for (const migration of createResourceSharingMigrations(resource)) admin.run(migration.sql);
	for (const id of [owner.id, carol.id, viewer.id])
		admin.run("INSERT INTO member (organization_id, user_id) VALUES ('w', ?)", [id]);
	admin.run(
		"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('w', 'p1', 'v1', 'private')",
	);
	admin.close();
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	try {
		await applyPolicyStoreMigrations(executor);
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "gov" });
		const store = createSqlitePolicyStore({ executor });
		const document = JSON.stringify(policy);
		const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
		await store.saveVersion({
			version: { digest, document, createdAt: at, createdBy: owner },
			audit: { id: "save-gov-1", action: "policy.version_saved", actor: owner, occurredAt: at },
		});
		const pointer = await store.readActivePointer();
		const activated = await store.activate({
			digest,
			expectedGeneration: pointer.generation,
			activatedAt: at,
			activatedBy: owner,
			audit: { id: "activate-gov-1", action: "policy.activated", actor: owner, occurredAt: at },
		});
		if (activated.status !== "activated") throw new Error("policy was not activated");
		const active = await store.readActivePointer();
		if (active.generation !== "1") throw new Error("policy generation was not 1");

		const eligibility = createSqliteMembershipEligibilityFence({
			table: "member",
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
		});
		const policyFence = createSqlitePolicyFence();
		const binding = { executor, policyFence, identity };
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
						memberRoles: {
							manager: "project_manager",
							editor: "project_viewer",
							viewer: "project_viewer",
						},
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
						adapter: seed,
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
			),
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

		const governed = createSqliteGovernanceAttachment({
			evidenceSources: { identity: "none", groups: "none" },
			executor,
			tablePrefix: "gov",
			requestTtlMs: 3_600_000,
			restoreEpoch: "epoch-1",
			governingRule: () => rule,
			binding,
			eligibility,
			policyFence,
			policyStore: store,
			policy,
			sharing: {
				resourceType: "project",
				memberRoles: {
					manager: "project_manager",
					editor: "project_viewer",
					viewer: "project_viewer",
				},
				ownershipRole: "project_owner",
				management: {
					members: "project:manage_members",
					ownership: "project:transfer_ownership",
				},
			},
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: {
							manager: "project_manager",
							editor: "project_viewer",
							viewer: "project_viewer",
						},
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
						adapter: createSqliteSharingAdapter({
							executor,
							resource,
							...governed.adapterOptions,
						}),
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
			),
			governance: governed.attachment,
		});
		const ownerTenant = sharing.forTenant({ tenantId: "w", actor: owner });
		const carolTenant = sharing.forTenant({ tenantId: "w", actor: carol });
		const ownerGovernance = attached(ownerTenant);
		const carolGovernance = attached(carolTenant);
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
		const requestRows = async (requestId: string) =>
			(
				await executor.query<{ request_id: string }>(
					"SELECT request_id FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
					["w", requestId],
				)
			).rows;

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
					"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
					["w", "p1", "viewer"],
				)
			).rows,
		).toEqual([]);

		expect((await executor.query("SELECT request_id FROM gov_governance_request")).rows).toEqual(
			[],
		);
		expect(
			await ownerGovernance.request({
				requestId: "req-ok",
				resource: resourceRef,
				target: viewer,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "REFUSED" });
		expect(await requestRows("req-ok")).toEqual([]);
		expect(await ownerGovernance.apply("req-ok")).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await ownerGovernance.approve("req-ok")).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await carolGovernance.approve("req-ok")).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(
			await carolGovernance.request({
				requestId: ownerIds("req-ok"),
				resource: resourceRef,
				target: viewer,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await requestRows(ownerIds("req-ok"))).toEqual([]);
		expect(await ownerGovernance.apply(ownerIds("absent"))).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await ownerGovernance.approve(ownerIds("absent"))).toEqual({
			status: "UNKNOWN_REQUEST",
		});
		expect(await carolGovernance.approve(ownerIds("absent"))).toEqual({
			status: "UNKNOWN_REQUEST",
		});
		expect(await requestRows(ownerIds("absent"))).toEqual([]);
		expect(
			(
				await executor.query(
					"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
					["w", "p1", "viewer"],
				)
			).rows,
		).toEqual([]);
		expect(
			await ownerGovernance.request({
				requestId: ownerIds("req-ok"),
				resource: resourceRef,
				target: viewer,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		expect((await requestRows(ownerIds("req-ok"))).length).toBe(1);
		const viewerGovernance = attached(sharing.forTenant({ tenantId: "w", actor: viewer }));
		expect(await viewerGovernance.approve(ownerIds("req-ok"))).toEqual({
			status: "UNKNOWN_REQUEST",
		});
		expect(
			await viewerGovernance.request({
				requestId: ownerIds("req-ok"),
				resource: resourceRef,
				target: viewer,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await ownerGovernance.apply(ownerIds("req-ok"))).toEqual({ status: "PENDING" });
		expect(
			(
				await executor.query<{ status: string }>(
					"SELECT status FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
					["w", ownerIds("req-ok")],
				)
			).rows,
		).toEqual([{ status: "open" }]);
		expect(
			(
				await executor.query(
					"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
					["w", "p1", "viewer"],
				)
			).rows,
		).toEqual([]);
		expect(await carolGovernance.approve(ownerIds("req-ok"))).toEqual({ status: "PENDING" });
		expect(await ownerGovernance.apply(ownerIds("req-ok"))).toEqual({ status: "APPLIED" });
		expect(
			(
				await executor.query<{ status: string }>(
					"SELECT status FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
					["w", ownerIds("req-ok")],
				)
			).rows,
		).toEqual([{ status: "applied" }]);
		expect(
			(
				await executor.query(
					"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
					["w", "p1", "viewer"],
				)
			).rows,
		).toEqual([{ role: "viewer" }]);
		expect(
			(
				await executor.query("SELECT kind FROM gov_governance_outcome WHERE execution_key = ?", [
					await executionKey(ownerIds("req-ok")),
				])
			).rows,
		).toEqual([{ kind: "receipt" }]);
		expect(
			(
				await executor.query(
					"SELECT action FROM project_rolebook_audit WHERE idempotency_key = ?",
					[await executionKey(ownerIds("req-ok"))],
				)
			).rows,
		).toEqual([{ action: "member.granted" }]);
		expect(await ownerGovernance.apply(ownerIds("req-ok"))).toEqual({ status: "APPLIED" });
		expect(
			(
				await executor.query("SELECT kind FROM gov_governance_outcome WHERE execution_key = ?", [
					await executionKey(ownerIds("req-ok")),
				])
			).rows,
		).toEqual([{ kind: "receipt" }]);

		expect(
			await ownerGovernance.request({
				requestId: ownerIds("req-change"),
				resource: resourceRef,
				target: viewer,
				kind: "changeRole",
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
		expect(await carolGovernance.approve(ownerIds("req-change"))).toEqual({ status: "PENDING" });
		expect(await ownerGovernance.apply(ownerIds("req-change"))).toEqual({ status: "APPLIED" });
		expect(
			(
				await executor.query(
					"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
					["w", "p1", "viewer"],
				)
			).rows,
		).toEqual([{ role: "editor" }]);
		expect(
			(
				await executor.query("SELECT kind FROM gov_governance_outcome WHERE execution_key = ?", [
					await executionKey(ownerIds("req-change")),
				])
			).rows,
		).toEqual([{ kind: "receipt" }]);
		expect(
			(
				await executor.query(
					"SELECT action FROM project_rolebook_audit WHERE idempotency_key = ?",
					[await executionKey(ownerIds("req-change"))],
				)
			).rows,
		).toEqual([{ action: "member.role_changed" }]);

		expect(
			await ownerGovernance.request({
				requestId: ownerIds("req-guest"),
				resource: resourceRef,
				target: guest,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		expect(await carolGovernance.approve(ownerIds("req-guest"))).toEqual({ status: "PENDING" });
		expect(await ownerGovernance.apply(ownerIds("req-guest"))).toEqual({ status: "REFUSED" });
		expect(
			(
				await executor.query(
					"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
					["w", "p1", "guest"],
				)
			).rows,
		).toEqual([]);
		expect(
			(
				await executor.query("SELECT kind FROM gov_governance_outcome WHERE execution_key = ?", [
					await executionKey(ownerIds("req-guest")),
				])
			).rows,
		).toEqual([]);
		expect(
			(
				await executor.query(
					"SELECT action FROM project_rolebook_audit WHERE idempotency_key = ?",
					[await executionKey(ownerIds("req-guest"))],
				)
			).rows,
		).toEqual([]);
		expect(governanceRoleClosure(policy, "viewer", "project_viewer")).toEqual([
			{ role: "viewer", effects: ["allow"] },
		]);
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
