/**
 * Production PostgreSQL governance on a real SERIALIZABLE transaction.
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
import {
	governanceMembershipWitnessId,
	governanceRoleClosure,
} from "@rolebook/sharing/internal/transaction-runtime";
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

const sharingResources = {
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
} as const;

function attached(tenant: { readonly governance?: GovernedSharing }) {
	const governance = tenant.governance;
	if (!governance) throw new Error("governance was not attached");
	return governance;
}

suite("postgres governance attachment", () => {
	test("serializable transaction applies a governed grant and one receipt", async () => {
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
		const outcome = quoteIdentifier([schema, "gov_governance_outcome"]);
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
			for (const id of [owner.id, carol.id, viewer.id])
				await executor.query(`INSERT INTO ${member} (organization_id, user_id) VALUES ($1, $2)`, [
					"w",
					id,
				]);
			await executor.query(
				`INSERT INTO ${project} (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)`,
				["w", "p1", "v1", "private"],
			);
			const store = createPostgresPolicyStore({ executor, schema });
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
				definition: defineSharing({
					policy,
					resources: { project: { ...sharingResources, adapter: seed } },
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

			const governed = createPostgresGovernanceAttachment({
				evidenceSources: { identity: "none", groups: "none" },
				executor,
				schema,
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
					memberRoles: sharingResources.memberRoles,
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
							...sharingResources,
							adapter: createPostgresSharingAdapter({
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
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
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
							"SELECT execution_key FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2",
							["w", requestId],
						)
					).rows,
					requestId,
				);
			const requestRows = async (requestId: string) =>
				(
					await executor.query<{ request_id: string }>(
						"SELECT request_id FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2",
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
						"SELECT role FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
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
			expect(await ownerGovernance.apply(ownerIds("absent"))).toEqual({
				status: "UNKNOWN_REQUEST",
			});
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
						"SELECT role FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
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
						"SELECT status FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2",
						["w", ownerIds("req-ok")],
					)
				).rows,
			).toEqual([{ status: "open" }]);
			expect(
				(
					await executor.query(
						"SELECT role FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p1", "viewer"],
					)
				).rows,
			).toEqual([]);
			expect(await carolGovernance.approve(ownerIds("req-ok"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-ok"))).toEqual({ status: "APPLIED" });
			expect(
				(
					await executor.query<{ status: string }>(
						"SELECT status FROM gov_governance_request WHERE tenant_id = $1 AND request_id = $2",
						["w", ownerIds("req-ok")],
					)
				).rows,
			).toEqual([{ status: "applied" }]);
			expect(
				(
					await executor.query(
						"SELECT role FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p1", "viewer"],
					)
				).rows,
			).toEqual([{ role: "viewer" }]);
			expect(
				(
					await executor.query(`SELECT kind FROM ${outcome} WHERE execution_key = $1`, [
						await executionKey(ownerIds("req-ok")),
					])
				).rows,
			).toEqual([{ kind: "receipt" }]);
			expect(
				(
					await executor.query(
						"SELECT action FROM project_rolebook_audit WHERE idempotency_key = $1",
						[await executionKey(ownerIds("req-ok"))],
					)
				).rows,
			).toEqual([{ action: "member.granted" }]);
			expect(await ownerGovernance.apply(ownerIds("req-ok"))).toEqual({ status: "APPLIED" });
			expect(
				(
					await executor.query(`SELECT kind FROM ${outcome} WHERE execution_key = $1`, [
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
						"SELECT role FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p1", "viewer"],
					)
				).rows,
			).toEqual([{ role: "editor" }]);
			expect(
				(
					await executor.query(`SELECT kind FROM ${outcome} WHERE execution_key = $1`, [
						await executionKey(ownerIds("req-change")),
					])
				).rows,
			).toEqual([{ kind: "receipt" }]);
			expect(
				(
					await executor.query(
						"SELECT action FROM project_rolebook_audit WHERE idempotency_key = $1",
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
						"SELECT role FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p1", "guest"],
					)
				).rows,
			).toEqual([]);
			expect(
				(
					await executor.query(`SELECT kind FROM ${outcome} WHERE execution_key = $1`, [
						await executionKey(ownerIds("req-guest")),
					])
				).rows,
			).toEqual([]);
			expect(
				(
					await executor.query(
						"SELECT action FROM project_rolebook_audit WHERE idempotency_key = $1",
						[await executionKey(ownerIds("req-guest"))],
					)
				).rows,
			).toEqual([]);
			expect(governanceRoleClosure(policy, "viewer", "project_viewer")).toEqual([
				{ role: "viewer", effects: ["allow"] },
			]);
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
