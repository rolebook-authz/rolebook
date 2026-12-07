/**
 * Production PostgreSQL proof that a governed seal uses the policy and tenant-role rows
 * loaded in the mutation transaction. Skips when ROLEBOOK_POSTGRES_TEST_URL is absent.
 * This file does not print that URL.
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { canonicalValueJson, definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool } from "pg";
import {
	createPostgresGovernanceAttachment,
	type PostgresGovernanceRuleScope,
} from "../src/governance-attachment.js";
import { applyPostgresGovernanceMigrations } from "../src/governance-migrations.js";
import {
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresMembershipEligibilityFence,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	quoteIdentifier,
	withSerializableRetry,
} from "../src/index.js";
import { governanceExecutionKey, governanceRequestIds } from "./governance-request-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;

const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const nora = { type: "user", id: "nora" } as const;
const gina = { type: "user", id: "gina" } as const;
const dina = { type: "user", id: "dina" } as const;
const uma = { type: "user", id: "uma" } as const;
const tina = { type: "user", id: "tina" } as const;
const docuser = { type: "user", id: "docuser" } as const;
const people = [owner, carol, viewer, nora, gina, dina, uma, tina, docuser];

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
const projectManagerDeny = [
	{ effect: "allow" as const, permission: "project:read" },
	{ effect: "deny" as const, permission: "project:manage_members" },
] as const;

function policyFor(managerDeniesMembers: boolean) {
	const managerRules = managerDeniesMembers ? projectManagerDeny : projectAllows;
	return definePolicy({
		resources: {
			project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
			document: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
		},
		roles: {
			project_owner: { scope: "project", rules: projectAllows },
			project_manager: { scope: "project", rules: managerRules },
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
			document_owner: { scope: "document", rules: documentAllows },
			document_manager: { scope: "document", rules: documentAllows },
			document_viewer: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
		},
	});
}

const allowPolicy = policyFor(false);
const denyPolicy = policyFor(true);
const projectSharing = {
	memberRoles: { manager: "project_manager", viewer: "project_viewer" },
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

function descriptor(schema: string, type: "project" | "document") {
	return {
		resourceType: type,
		table: [schema, type] as [string, string],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: type,
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type, id: String(row.id) }, [], { visibility: String(row.visibility) }),
	} as const;
}

suite("postgres live policy generation", () => {
	test("live generation and tenant role override a permissive construction policy", async () => {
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
		const project = descriptor(schema, "project");
		const document = descriptor(schema, "document");
		try {
			await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
			await executor.query(
				"CREATE TABLE member (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))",
			);
			await executor.query(
				"CREATE TABLE project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id))",
			);
			await executor.query(
				"CREATE TABLE document (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id))",
			);
			for (const migration of createResourceSharingMigrations(project))
				await executor.query(migration.sql);
			for (const migration of createResourceSharingMigrations(document))
				await executor.query(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
			await withSerializableRetry(executor, async (tx) => {
				await applyPostgresGovernanceMigrations(tx, { schema, tablePrefix: "gov" });
			});
			for (const person of people)
				await executor.query("INSERT INTO member (organization_id, user_id) VALUES ($1, $2)", [
					"w",
					person.id,
				]);
			await executor.query(
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
				["w", "p1", "v1", "private"],
			);
			await executor.query(
				"INSERT INTO document (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
				["w", "p1", "v1", "private"],
			);
			await executor.query(
				"CREATE TABLE gov_live_rule (tenant_id text NOT NULL, resource_type text NOT NULL, resource_id text NOT NULL, rule_id text NOT NULL, rule_revision text NOT NULL, threshold integer NOT NULL, PRIMARY KEY (tenant_id, resource_type, resource_id))",
			);
			await executor.query(
				"INSERT INTO gov_live_rule (tenant_id, resource_type, resource_id, rule_id, rule_revision, threshold) VALUES ($1, $2, $3, $4, $5, $6)",
				["w", "project", "p1", "rule-1", "rev-1", 1],
			);
			const store = createPostgresPolicyStore({ executor, schema });
			const allowDocument = JSON.stringify(allowPolicy);
			const allowDigest = `sha256:${createHash("sha256").update(allowDocument).digest("hex")}`;
			await store.saveVersion({
				version: { digest: allowDigest, document: allowDocument, createdAt: at, createdBy: owner },
				audit: { id: "save-live-1", action: "policy.version_saved", actor: owner, occurredAt: at },
			});
			const first = await store.readActivePointer();
			const activated = await store.activate({
				digest: allowDigest,
				expectedGeneration: first.generation,
				activatedAt: at,
				activatedBy: owner,
				audit: { id: "activate-live-1", action: "policy.activated", actor: owner, occurredAt: at },
			});
			if (activated.status !== "activated" || activated.generation !== "1")
				throw new Error("generation 1 was not activated");
			const eligibility = createPostgresMembershipEligibilityFence({
				table: [schema, "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			});
			const policyFence = createPostgresPolicyFence({ schema });
			const projectBinding = { executor, policyFence, identity };
			const documentBinding = { executor, policyFence, identity };
			const tokens = createHmacInvitationTokens(
				"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
			);
			const seedProject = createPostgresSharingAdapter({
				executor,
				resource: project,
				lockEligibleSubjects: eligibility,
			});
			const seeded = createSharing({
				definition: defineSharing({
					policy: allowPolicy,
					resources: { project: { ...projectSharing, adapter: seedProject } },
				}),
				identity,
				invitationTokens: tokens,
			}).forTenant({ tenantId: "w", actor: owner });
			expect(
				await seedProject.initializeResource({
					tenantId: "w",
					resourceId: "p1",
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			const seedDocument = createPostgresSharingAdapter({
				executor,
				resource: document,
				lockEligibleSubjects: eligibility,
			});
			expect(
				await seedDocument.initializeResource({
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
			const seen: string[] = [];
			const governingRule = async (
				tenantId: string,
				resourceId: string,
				command: PostgresGovernanceRuleScope["command"],
				scope: PostgresGovernanceRuleScope,
			) => {
				seen.push(`${scope.resourceType}:${resourceId}:${command}`);
				const found = await scope.executor.query<{
					rule_id: string;
					rule_revision: string;
					threshold: number;
				}>(
					"SELECT rule_id, rule_revision, threshold FROM gov_live_rule WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3",
					[tenantId, scope.resourceType, resourceId],
				);
				const row = found.rows[0];
				seen.push(`${scope.resourceType}:${resourceId}:${row ? row.rule_revision : "clear"}`);
				if (!row) return "clear" as const;
				return {
					policyRevision: "9",
					tenantRoleRevision: "9",
					governanceRuleId: String(row.rule_id),
					governanceRuleRevision: String(row.rule_revision),
					threshold: Number(row.threshold),
				};
			};
			const projectGate = createPostgresGovernanceAttachment({
				evidenceSources: { identity: "none", groups: "none" },
				executor,
				schema,
				tablePrefix: "gov",
				requestTtlMs: 3_600_000,
				restoreEpoch: "epoch-1",
				governingRule,
				binding: projectBinding,
				eligibility,
				policyFence,
				policyStore: store,
				policy: allowPolicy,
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
			const documentGate = createPostgresGovernanceAttachment({
				evidenceSources: { identity: "none", groups: "none" },
				executor,
				schema,
				tablePrefix: "gov",
				requestTtlMs: 3_600_000,
				restoreEpoch: "epoch-1",
				governingRule,
				binding: documentBinding,
				eligibility,
				policyFence,
				policyStore: store,
				policy: allowPolicy,
				sharing: {
					resourceType: "document",
					memberRoles: documentSharing.memberRoles,
					ownershipRole: "document_owner",
					management: {
						members: documentSharing.management.members,
						ownership: documentSharing.management.ownership,
					},
				},
			});
			const sharing = createSharing({
				definition: defineSharing({
					policy: allowPolicy,
					resources: {
						project: {
							...projectSharing,
							adapter: createPostgresSharingAdapter({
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
					policy: allowPolicy,
					resources: {
						document: {
							...documentSharing,
							adapter: createPostgresSharingAdapter({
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
			const ownerTenant = sharing.forTenant({ tenantId: "w", actor: owner });
			const carolTenant = sharing.forTenant({ tenantId: "w", actor: carol });
			const documentTenant = documents.forTenant({ tenantId: "w", actor: owner });
			const governance = ownerTenant.governance;
			const carolGovernance = carolTenant.governance;
			if (!governance || !carolGovernance) throw new Error("governance was not attached");
			expect(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: viewer,
					role: "viewer",
					idempotencyKey: "direct-project",
				}),
			).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
			expect(
				await documentTenant.execute({
					kind: "grantRole",
					resource: { type: "document", id: "p1" },
					subject: docuser,
					role: "viewer",
					idempotencyKey: "direct-document",
				}),
			).toEqual({ ok: false, code: "POLICY_UNAVAILABLE" });
			expect(
				(
					await executor.query(
						"SELECT role FROM document_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p1", "docuser"],
					)
				).rows,
			).toEqual([]);
			expect(seen).toContain("project:p1:rev-1");
			expect(seen).toContain("document:p1:clear");
			const incarnation = (
				await executor.query<{ incarnation_id: string }>(
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
					["w", "p1"],
				)
			).rows[0]?.incarnation_id;
			if (typeof incarnation !== "string" || incarnation.length === 0)
				throw new Error("missing incarnation");
			const resourceRef = { type: "project" as const, id: "p1", incarnation };
			const ownerIds = governanceRequestIds("w", owner);
			const executionKey = async (requestId: string) =>
				governanceExecutionKey(
					(
						await executor.query<{ execution_key: unknown }>(
							"SELECT execution_key FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2",
							["w", requestId],
						)
					).rows,
					requestId,
				);
			const request = (scope: string, target: { readonly type: "user"; readonly id: string }) =>
				governance.request({
					requestId: ownerIds(scope),
					resource: resourceRef,
					target,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				});
			const member = async (subjectId: string) =>
				(
					await executor.query<{ role: string }>(
						"SELECT role FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p1", subjectId],
					)
				).rows;
			const receipt = async (scope: string) =>
				(
					await executor.query<{ kind: string }>(
						"SELECT kind FROM gov_governance_outcome WHERE execution_key = $1",
						[await executionKey(ownerIds(scope))],
					)
				).rows;

			expect(await member("viewer")).toEqual([]);
			expect((await executor.query("SELECT request_id FROM gov_governance_request")).rows).toEqual(
				[],
			);
			expect(await request("req-live-ok", viewer)).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-live-ok"))).toEqual({ status: "PENDING" });
			expect(await governance.apply(ownerIds("req-live-ok"))).toEqual({ status: "APPLIED" });
			expect(await member("viewer")).toEqual([{ role: "viewer" }]);
			expect(await receipt("req-live-ok")).toEqual([{ kind: "receipt" }]);

			expect(await request("req-live-rule", nora)).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-live-rule"))).toEqual({
				status: "PENDING",
			});
			await executor.query(
				"UPDATE gov_live_rule SET rule_revision = $1 WHERE tenant_id = $2 AND resource_type = $3 AND resource_id = $4",
				["rev-2", "w", "project", "p1"],
			);
			expect(await governance.apply(ownerIds("req-live-rule"))).toEqual({ status: "REFUSED" });
			expect(await member("nora")).toEqual([]);
			expect(await receipt("req-live-rule")).toEqual([]);

			expect(await request("req-live-gen", gina)).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-live-gen"))).toEqual({
				status: "PENDING",
			});
			const denyDocument = JSON.stringify(denyPolicy);
			const denyDigest = `sha256:${createHash("sha256").update(denyDocument).digest("hex")}`;
			const later = new Date(at.getTime() + 1000);
			await store.saveVersion({
				version: { digest: denyDigest, document: denyDocument, createdAt: later, createdBy: owner },
				audit: {
					id: "save-live-deny",
					action: "policy.version_saved",
					actor: owner,
					occurredAt: later,
				},
			});
			const second = await store.readActivePointer();
			const denied = await store.activate({
				digest: denyDigest,
				expectedGeneration: second.generation,
				activatedAt: later,
				activatedBy: owner,
				audit: {
					id: "activate-live-deny",
					action: "policy.activated",
					actor: owner,
					occurredAt: later,
				},
			});
			if (denied.status !== "activated" || denied.generation !== "2")
				throw new Error(`deny generation ${denied.status}`);
			expect(await governance.apply(ownerIds("req-live-gen"))).toEqual({ status: "REFUSED" });
			expect(await member("gina")).toEqual([]);
			expect(await receipt("req-live-gen")).toEqual([]);

			expect(await request("req-live-deny", dina)).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-live-deny"))).toEqual({
				status: "UNKNOWN_REQUEST",
			});
			const dinaGovernance = sharing.forTenant({ tenantId: "w", actor: dina }).governance;
			if (!dinaGovernance) throw new Error("governance was not attached");
			expect(await dinaGovernance.approve(ownerIds("req-live-deny"))).toEqual({
				status: "UNKNOWN_REQUEST",
			});
			expect(await governance.apply(ownerIds("req-live-deny"))).toEqual({ status: "PENDING" });
			expect(
				(
					await executor.query<{ status: string }>(
						"SELECT status FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2",
						["w", ownerIds("req-live-deny")],
					)
				).rows,
			).toEqual([{ status: "open" }]);
			expect(await member("dina")).toEqual([]);
			expect(await receipt("req-live-deny")).toEqual([]);

			const restoredAt = new Date(at.getTime() + 2000);
			const restored = await store.activate({
				digest: allowDigest,
				expectedGeneration: "2",
				activatedAt: restoredAt,
				activatedBy: owner,
				audit: {
					id: "activate-live-restore",
					action: "policy.activated",
					actor: owner,
					occurredAt: restoredAt,
				},
			});
			if (restored.status !== "activated" || restored.generation !== "3")
				throw new Error(`restore generation ${restored.status}`);
			expect(await request("req-live-back", uma)).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-live-back"))).toEqual({
				status: "PENDING",
			});
			expect(await governance.apply(ownerIds("req-live-back"))).toEqual({ status: "APPLIED" });
			expect(await member("uma")).toEqual([{ role: "viewer" }]);
			expect(await receipt("req-live-back")).toEqual([{ kind: "receipt" }]);

			const roleAt = new Date(at.getTime() + 3000);
			const pointer = await store.readActivePointer();
			const written = await store.writeTenantRole({
				role: {
					tenantId: "w",
					resourceType: "project",
					name: "custom:blocker",
					template: "manager",
					rules: canonicalValueJson([{ effect: "deny", permission: "project:manage_members" }]),
					createdAt: roleAt,
					createdBy: owner,
					updatedAt: roleAt,
					updatedBy: owner,
				},
				expectedRevision: await store.readTenantRolesRevision({ tenantId: "w" }),
				expectedGeneration: pointer.generation,
				audit: {
					id: "role-live-1",
					action: "custom_role.defined",
					actor: owner,
					occurredAt: roleAt,
					tenantId: "w",
				},
			});
			if (written.status !== "applied") throw new Error(`tenant role ${written.status}`);
			expect(await request("req-live-role", tina)).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-live-role"))).toEqual({
				status: "PENDING",
			});
			await executor.query(
				"UPDATE project_rolebook_member SET role = $1 WHERE tenant_id = $2 AND resource_id = $3 AND subject_id = $4",
				["custom:blocker", "w", "p1", "carol"],
			);
			expect(await governance.apply(ownerIds("req-live-role"))).toEqual({ status: "PENDING" });
			expect(await member("tina")).toEqual([]);
			expect(await receipt("req-live-role")).toEqual([]);
			await executor.query(
				"UPDATE project_rolebook_member SET role = $1 WHERE tenant_id = $2 AND resource_id = $3 AND subject_id = $4",
				["manager", "w", "p1", "carol"],
			);
			const removedRoleRequest = ownerIds("req-removed-custom-role");
			expect(
				await governance.request({
					requestId: removedRoleRequest,
					resource: resourceRef,
					target: tina,
					kind: "grantRole",
					role: "custom:blocker",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(removedRoleRequest)).toEqual({ status: "PENDING" });
			const removed = await store.deleteTenantRole({
				tenantId: "w",
				resourceType: "project",
				name: "custom:blocker",
				expectedRevision: await store.readTenantRolesRevision({ tenantId: "w" }),
				deletedAt: roleAt,
				deletedBy: owner,
				audit: {
					id: "role-live-remove",
					action: "custom_role.deleted",
					actor: owner,
					occurredAt: roleAt,
					tenantId: "w",
				},
			});
			expect(removed.status).toBe("applied");
			expect(await governance.apply(removedRoleRequest)).toEqual({ status: "REFUSED" });
			expect(await governance.apply(removedRoleRequest)).toEqual({ status: "REFUSED" });
			expect(
				(
					await executor.query(
						"SELECT refusal_code FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2",
						["w", removedRoleRequest],
					)
				).rows,
			).toEqual([{ refusal_code: "POLICY_INCOMPATIBLE" }]);
			expect(await member("tina")).toEqual([]);
			expect(await receipt("req-removed-custom-role")).toEqual([]);
		} finally {
			try {
				await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
			} catch {
				// The schema is private to this test.
			}
			await pool.end();
		}
	});
});
