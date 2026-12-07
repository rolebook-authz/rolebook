/**
 * PostgreSQL twin: two tenants share one resource id and keep independent governance rules.
 * Skips when ROLEBOOK_POSTGRES_TEST_URL is absent. This file does not print that URL.
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type GovernedSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool } from "pg";
import { applyPostgresGovernanceMigrations } from "../src/governance-migrations.js";
import {
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresGovernanceAttachment,
	createPostgresMembershipEligibilityFence,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	quoteIdentifier,
	withSerializableRetry,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import { governanceExecutionKey, governanceRequestIds } from "./governance-request-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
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

function projectSharing(adapter: ReturnType<typeof createPostgresSharingAdapter>) {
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

suite("postgres tenant scoped governance rules", () => {
	test("same resource id keeps each tenant rule, revision, and threshold", async () => {
		const url = postgresTestUrl;
		if (!url) throw new Error("postgres suite ran without a url");
		const schema = `g${randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const pool = new Pool({
			connectionString: url,
			max: 2,
			idleTimeoutMillis: 1_000,
			connectionTimeoutMillis: 10_000,
			options: `-c search_path=${schema}`,
		});
		const executor = createPgExecutor(pool);
		const member = quoteIdentifier([schema, "member"]);
		const project = quoteIdentifier([schema, "project"]);
		const requests = quoteIdentifier([schema, "gov_governance_request"]);
		const seen: Seen[] = [];
		try {
			await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
			await executor.query(
				`CREATE TABLE ${member} (
	organization_id text NOT NULL,
	user_id text NOT NULL,
	PRIMARY KEY (organization_id, user_id)
)`,
			);
			await executor.query(
				`CREATE TABLE ${project} (
	workspace_id text NOT NULL,
	id text NOT NULL,
	version text NOT NULL,
	visibility text NOT NULL,
	PRIMARY KEY (workspace_id, id)
)`,
			);
			const resource: PostgresResourceDescriptor = {
				resourceType: "project",
				table: [schema, "project"],
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "project",
				resourceFromRow: (row) =>
					trustedResource({ type: "project", id: String(row.id) }, [], {
						visibility: String(row.visibility),
					}),
			};
			for (const migration of createResourceSharingMigrations(resource))
				await executor.query(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
			await withSerializableRetry(executor, async (tx) => {
				await applyPostgresGovernanceMigrations(tx, { schema, tablePrefix: "gov" });
			});
			for (const tenantId of tenants)
				for (const id of [owner.id, carol.id, viewer.id])
					await executor.query(`INSERT INTO ${member} (organization_id, user_id) VALUES ($1, $2)`, [
						tenantId,
						id,
					]);
			for (const tenantId of tenants)
				await executor.query(
					`INSERT INTO ${project} (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)`,
					[tenantId, "p1", "v1", "private"],
				);
			const store = createPostgresPolicyStore({ executor, schema });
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

			const eligibility = createPostgresMembershipEligibilityFence({
				table: [schema, "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			});
			const policyFence = createPostgresPolicyFence({ schema });
			const binding = { executor, policyFence, identity };
			const seed = createPostgresSharingAdapter({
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

			const governed = createPostgresGovernanceAttachment({
				evidenceSources: { identity: "none", groups: "none" },
				executor,
				schema,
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
					createPostgresSharingAdapter({
						executor,
						resource,
						...governed.adapterOptions,
					}),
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
						idempotencyKey: `direct-${tenantId}`,
					}),
				).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
			}
			expect(
				(
					await executor.query(
						"SELECT tenant_id, role FROM project_rolebook_member WHERE resource_id = $1 AND subject_id = $2",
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
						"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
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
			expect((await executor.query(`SELECT request_id FROM ${requests}`)).rows).toEqual([]);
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
						`SELECT tenant_id, request_id, resource_id, governance_rule_id, governance_rule_revision, threshold, status FROM ${requests} ORDER BY tenant_id`,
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
					`SELECT tenant_id, request_id, execution_key FROM ${requests} ORDER BY tenant_id`,
				)
			).rows;
			const requestV = keyRows[0];
			const requestW = keyRows[1];
			if (!requestV || !requestW || keyRows.length !== 2)
				throw new Error("expected two governance requests");
			const keyV = governanceExecutionKey([requestV], idsV("req-v"));
			const keyW = governanceExecutionKey([requestW], idsW("req-w"));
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
						"SELECT tenant_id, role FROM project_rolebook_member WHERE resource_id = $1 AND subject_id = $2",
						["p1", "viewer"],
					)
				).rows,
			).toEqual([{ tenant_id: "v", role: "viewer" }]);
			expect(
				(
					await executor.query(
						`SELECT tenant_id, governance_rule_id, governance_rule_revision, threshold, status FROM ${requests} ORDER BY tenant_id`,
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
			try {
				await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
			} catch {
				// cleanup
			}
			await pool.end();
		}
	});
});
