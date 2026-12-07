/**
 * Two tenants share one resource id and keep independent governance rules.
 * A pending request and the direct gate for one tenant never observe the other
 * rule id, revision, or threshold.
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
const tenants = ["w", "v"] as const;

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

const rules = {
	w: {
		policyRevision: "1",
		tenantRoleRevision: "0",
		governanceRuleId: "rule-w",
		governanceRuleRevision: "rev-w",
		threshold: 2,
	},
	v: {
		policyRevision: "1",
		tenantRoleRevision: "0",
		governanceRuleId: "rule-v",
		governanceRuleRevision: "rev-v",
		threshold: 1,
	},
} as const;

type Seen = {
	tenantId: string;
	resourceId: string;
	command: string;
	governanceRuleId: string;
	governanceRuleRevision: string;
	threshold: number;
};

function ruleFor(tenantId: string) {
	if (tenantId === "w") return rules.w;
	if (tenantId === "v") return rules.v;
	return "unavailable" as const;
}

function attached(tenant: { readonly governance?: GovernedSharing }) {
	const governance = tenant.governance;
	if (!governance) throw new Error("governance is missing");
	return governance;
}

function projectSharing(adapter: ReturnType<typeof createSqliteSharingAdapter>) {
	return defineSharing({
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
				adapter,
			},
		},
	});
}

const tokens = createHmacInvitationTokens("rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb");

test("same resource id keeps each tenant rule, revision, and threshold", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-governance-tenants-"));
	const path = join(directory, "db.sqlite");
	const admin = new Database(path);
	admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
	for (const statement of APPLICATION_SCHEMA) admin.run(statement);
	for (const migration of createResourceSharingMigrations(resource)) admin.run(migration.sql);
	for (const tenantId of tenants)
		for (const id of [owner.id, carol.id, viewer.id])
			admin.run("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [tenantId, id]);
	for (const tenantId of tenants)
		admin.run("INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)", [
			tenantId,
			"p1",
			"v1",
			"private",
		]);
	admin.close();
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
	const seen: Seen[] = [];
	try {
		await applyPolicyStoreMigrations(executor);
		await applySqliteGovernanceMigrations(executor, { tablePrefix: "gov" });
		const store = createSqlitePolicyStore({ executor });
		const document = JSON.stringify(policy);
		const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
		await store.saveVersion({
			version: { digest, document, createdAt: at, createdBy: owner },
			audit: {
				id: "save-tenant-rules",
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
				id: "activate-tenant-rules",
				action: "policy.activated",
				actor: owner,
				occurredAt: at,
			},
		});
		if (activated.status !== "activated") throw new Error("policy activation failed");
		const active = await store.readActivePointer();
		if (active.generation !== "1") throw new Error("policy generation is not 1");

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
			definition: projectSharing(seed),
			identity,
			invitationTokens: tokens,
		});
		for (const tenantId of tenants) {
			expect(
				await seed.initializeResource({
					tenantId,
					resourceId: "p1",
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			expect(
				await seeded.forTenant({ tenantId, actor: owner }).execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: carol,
					role: "manager",
					idempotencyKey: `seed-${tenantId}`,
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
		}

		const governed = createSqliteGovernanceAttachment({
			evidenceSources: { identity: "none", groups: "none" },
			executor,
			tablePrefix: "gov",
			requestTtlMs: 3_600_000,
			restoreEpoch: "epoch-1",
			governingRule(tenantId, resourceId, command) {
				const rule = ruleFor(tenantId);
				if (rule === "unavailable") return rule;
				seen.push({
					tenantId,
					resourceId,
					command,
					governanceRuleId: rule.governanceRuleId,
					governanceRuleRevision: rule.governanceRuleRevision,
					threshold: rule.threshold,
				});
				return rule;
			},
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
			definition: projectSharing(
				createSqliteSharingAdapter({ executor, resource, ...governed.adapterOptions }),
			),
			identity,
			invitationTokens: tokens,
			governance: governed.attachment,
		});
		const ownerOf = (tenantId: (typeof tenants)[number]) =>
			attached(sharing.forTenant({ tenantId, actor: owner }));
		const carolOf = (tenantId: (typeof tenants)[number]) =>
			attached(sharing.forTenant({ tenantId, actor: carol }));
		for (const tenantId of tenants) {
			expect(
				await sharing.forTenant({ tenantId, actor: owner }).execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: viewer,
					role: "viewer",
					idempotencyKey: "direct-viewer",
				}),
			).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
		}
		expect(
			(
				await executor.query(
					"SELECT tenant_id, role FROM project_rolebook_member WHERE resource_id = ? AND subject_id = ?",
					["p1", "viewer"],
				)
			).rows,
		).toEqual([]);
		const direct = seen.slice();
		expect(
			direct.some(
				(call) =>
					call.tenantId === "w" &&
					call.resourceId === "p1" &&
					call.governanceRuleId === "rule-w" &&
					call.governanceRuleRevision === "rev-w" &&
					call.threshold === 2,
			),
		).toBe(true);
		expect(
			direct.some(
				(call) =>
					call.tenantId === "v" &&
					call.resourceId === "p1" &&
					call.governanceRuleId === "rule-v" &&
					call.governanceRuleRevision === "rev-v" &&
					call.threshold === 1,
			),
		).toBe(true);
		expect(
			direct.some(
				(call) =>
					call.tenantId === "w" &&
					(call.governanceRuleId !== "rule-w" ||
						call.governanceRuleRevision !== "rev-w" ||
						call.threshold !== 2),
			),
		).toBe(false);
		expect(
			direct.some(
				(call) =>
					call.tenantId === "v" &&
					(call.governanceRuleId !== "rule-v" ||
						call.governanceRuleRevision !== "rev-v" ||
						call.threshold !== 1),
			),
		).toBe(false);

		const resourceRef = async (tenantId: string) => {
			const incarnation = (
				await executor.query<{ incarnation_id: string }>(
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
					[tenantId, "p1"],
				)
			).rows[0]?.incarnation_id;
			if (typeof incarnation !== "string" || incarnation.length === 0)
				throw new Error("incarnation is missing");
			return { type: "project" as const, id: "p1", incarnation };
		};
		const idsW = governanceRequestIds("w", owner);
		const idsV = governanceRequestIds("v", owner);
		expect(
			await carolOf("w").request({
				requestId: idsW("req-w"),
				resource: await resourceRef("w"),
				target: viewer,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(
			await ownerOf("w").request({
				requestId: idsV("req-v"),
				resource: await resourceRef("w"),
				target: viewer,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await ownerOf("w").apply(idsW("absent"))).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await ownerOf("w").approve(idsW("absent"))).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await ownerOf("v").apply(idsV("absent"))).toEqual({ status: "UNKNOWN_REQUEST" });
		expect((await executor.query("SELECT request_id FROM gov_governance_request")).rows).toEqual(
			[],
		);
		expect(
			await ownerOf("w").request({
				requestId: idsW("req-w"),
				resource: await resourceRef("w"),
				target: viewer,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		expect(
			await ownerOf("v").request({
				requestId: idsV("req-v"),
				resource: await resourceRef("v"),
				target: viewer,
				kind: "grantRole",
				role: "viewer",
				expiresAt: null,
				prior: { kind: "absent" },
			}),
		).toEqual({ status: "PENDING" });
		expect(
			(
				await executor.query(
					"SELECT tenant_id, request_id, resource_id, governance_rule_id, governance_rule_revision, threshold, status FROM gov_governance_request ORDER BY tenant_id",
				)
			).rows,
		).toEqual([
			{
				tenant_id: "v",
				request_id: idsV("req-v"),
				resource_id: "p1",
				governance_rule_id: "rule-v",
				governance_rule_revision: "rev-v",
				threshold: 1,
				status: "open",
			},
			{
				tenant_id: "w",
				request_id: idsW("req-w"),
				resource_id: "p1",
				governance_rule_id: "rule-w",
				governance_rule_revision: "rev-w",
				threshold: 2,
				status: "open",
			},
		]);
		const keyRows = (
			await executor.query<{ tenant_id: string; request_id: string; execution_key: unknown }>(
				"SELECT tenant_id, request_id, execution_key FROM gov_governance_request ORDER BY tenant_id",
			)
		).rows;
		if (keyRows.length !== 2) throw new Error("expected two governance requests");
		const keyV = governanceExecutionKey(
			keyRows.filter((row) => row.tenant_id === "v" && row.request_id === idsV("req-v")),
			idsV("req-v"),
		);
		const keyW = governanceExecutionKey(
			keyRows.filter((row) => row.tenant_id === "w" && row.request_id === idsW("req-w")),
			idsW("req-w"),
		);
		expect(keyV).not.toBe(keyW);
		expect(keyRows.map((row) => row.tenant_id)).toEqual(["v", "w"]);
		expect(await ownerOf("w").apply(idsV("req-v"))).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await ownerOf("w").approve(idsV("req-v"))).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await carolOf("w").approve(idsV("req-v"))).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await ownerOf("v").apply(idsW("req-w"))).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await carolOf("w").approve(idsW("req-w"))).toEqual({ status: "PENDING" });
		expect(await ownerOf("w").apply(idsW("req-w"))).toEqual({ status: "PENDING" });
		const viewerOfV = attached(sharing.forTenant({ tenantId: "v", actor: viewer }));
		expect(await viewerOfV.approve(idsV("req-v"))).toEqual({ status: "UNKNOWN_REQUEST" });
		expect(await ownerOf("v").apply(idsV("req-v"))).toEqual({ status: "PENDING" });
		expect(await carolOf("v").approve(idsV("req-v"))).toEqual({ status: "PENDING" });
		expect(await ownerOf("v").apply(idsV("req-v"))).toEqual({ status: "APPLIED" });
		expect(
			(
				await executor.query(
					"SELECT tenant_id, role FROM project_rolebook_member WHERE resource_id = ? AND subject_id = ?",
					["p1", "viewer"],
				)
			).rows,
		).toEqual([{ tenant_id: "v", role: "viewer" }]);
		expect(
			(
				await executor.query(
					"SELECT tenant_id, governance_rule_id, governance_rule_revision, threshold, status FROM gov_governance_request ORDER BY tenant_id",
				)
			).rows,
		).toEqual([
			{
				tenant_id: "v",
				governance_rule_id: "rule-v",
				governance_rule_revision: "rev-v",
				threshold: 1,
				status: "applied",
			},
			{
				tenant_id: "w",
				governance_rule_id: "rule-w",
				governance_rule_revision: "rev-w",
				threshold: 2,
				status: "open",
			},
		]);
		for (const call of seen) {
			const rule = ruleFor(call.tenantId);
			expect(rule).not.toBe("unavailable");
			if (rule === "unavailable") continue;
			expect(call.resourceId).toBe("p1");
			expect(call.command).toBe("grantRole");
			expect(call.governanceRuleId).toBe(rule.governanceRuleId);
			expect(call.governanceRuleRevision).toBe(rule.governanceRuleRevision);
			expect(call.threshold).toBe(rule.threshold);
		}
		expect(seen.some((call) => call.tenantId === "w" && call.governanceRuleId === "rule-v")).toBe(
			false,
		);
		expect(seen.some((call) => call.tenantId === "v" && call.governanceRuleId === "rule-w")).toBe(
			false,
		);
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
