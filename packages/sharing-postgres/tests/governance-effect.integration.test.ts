/**
 * Governed effect identity on a real PostgreSQL adapter. Skips when
 * ROLEBOOK_POSTGRES_TEST_URL is absent. This file does not print that URL.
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
const nora = { type: "user", id: "nora" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const decoy = { type: "user", id: "decoy" } as const;
const plain = { type: "user", id: "plain" } as const;
const late = { type: "user", id: "late" } as const;
const heir = { type: "user", id: "heir" } as const;
const blocked = { type: "user", id: "blocked" } as const;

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

suite("postgres governed effect identity", () => {
	test("idempotency replay, ineligible requester, transfer and receipt stay distinct", async () => {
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
		const request = quoteIdentifier([schema, "gov_governance_request"]);
		const audit = quoteIdentifier([schema, "project_rolebook_audit"]);
		const ownerTable = quoteIdentifier([schema, "project_rolebook_owner"]);
		const memberTable = quoteIdentifier([schema, "project_rolebook_member"]);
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
			for (const id of [
				owner.id,
				carol.id,
				nora.id,
				viewer.id,
				decoy.id,
				plain.id,
				late.id,
				heir.id,
				blocked.id,
			])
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
				audit: {
					id: "save-effect-1",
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
					id: "activate-effect-1",
					action: "policy.activated",
					actor: owner,
					occurredAt: at,
				},
			});
			if (activated.status !== "activated") throw new Error("policy was not activated");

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
			expect(
				await seeded.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: nora,
					role: "manager",
					idempotencyKey: "seed-nora",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(
				await seeded.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: viewer,
					role: "viewer",
					idempotencyKey: "seed-viewer-collide",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(
				await seeded.execute({
					kind: "revokeMember",
					resource: { type: "project", id: "p1" },
					subject: viewer,
					idempotencyKey: "revoke-viewer",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(
				await seeded.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: decoy,
					role: "viewer",
					idempotencyKey: "plain-key",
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
			const directAdapter = createPostgresSharingAdapter({
				executor,
				resource,
				...governed.adapterOptions,
			});
			const sharing = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							...sharingResources,
							adapter: directAdapter,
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
			const noraTenant = sharing.forTenant({ tenantId: "w", actor: nora });
			const ownerGovernance = attached(ownerTenant);
			const carolGovernance = attached(carolTenant);
			const noraGovernance = attached(noraTenant);
			const incarnationRow = (
				await executor.query<{ incarnation_id: string }>(
					`SELECT incarnation_id FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2`,
					["w", "p1"],
				)
			).rows[0]?.incarnation_id;
			if (typeof incarnationRow !== "string" || incarnationRow.length === 0)
				throw new Error("missing incarnation");
			const resourceRef = { type: "project", id: "p1", incarnation: incarnationRow };
			const memberRole = async (subjectId: string) =>
				(
					await executor.query(
						`SELECT role FROM ${memberTable} WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3`,
						["w", "p1", subjectId],
					)
				).rows;
			const outcomes = async (key: string) =>
				(
					await executor.query(
						`SELECT kind FROM ${outcome} WHERE tenant_id = $1 AND execution_key = $2`,
						["w", key],
					)
				).rows;
			const revision = async () => {
				const row = (
					await executor.query<{ revision: string }>(
						`SELECT rolebook_sharing_revision::text AS revision FROM ${project} WHERE workspace_id = $1 AND id = $2`,
						["w", "p1"],
					)
				).rows[0];
				if (!row?.revision) throw new Error("missing sharing revision");
				return row.revision;
			};

			expect(await memberRole("viewer")).toEqual([]);
			expect(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: blocked,
					role: "viewer",
					idempotencyKey: "direct-blocked",
				}),
			).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
			expect(await memberRole("blocked")).toEqual([]);

			const ownerIds = governanceRequestIds("w", owner);
			const noraIds = governanceRequestIds("w", nora);
			const storedKey = async (requestId: string) =>
				governanceExecutionKey(
					(
						await executor.query<{ execution_key: unknown }>(
							`SELECT execution_key FROM ${request} WHERE tenant_id = $1 AND request_id = $2`,
							["w", requestId],
						)
					).rows,
					requestId,
				);
			const auditRows = async (key: string) =>
				(
					await executor.query<{ idempotency_key: string }>(
						`SELECT idempotency_key FROM ${audit} WHERE idempotency_key = $1`,
						[key],
					)
				).rows;

			const idempotency = quoteIdentifier([schema, "project_rolebook_idempotency"]);
			expect(
				await ownerGovernance.request({
					requestId: ownerIds("req-collide"),
					resource: resourceRef,
					target: viewer,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-collide"))).toEqual({ status: "PENDING" });
			const collideKey = await storedKey(ownerIds("req-collide"));
			expect(collideKey).not.toBe("seed-viewer-collide");
			const seededCommand = (
				await executor.query<Record<string, unknown>>(
					`SELECT * FROM ${idempotency} WHERE tenant_id = $1 AND resource_id = $2 AND idempotency_key = $3`,
					["w", "p1", "seed-viewer-collide"],
				)
			).rows;
			const seededIdempotency = seededCommand[0];
			if (seededCommand.length !== 1 || !seededIdempotency)
				throw new Error("missing seeded idempotency command");
			await executor.query(
				`UPDATE ${idempotency} SET idempotency_key = $1 WHERE tenant_id = $2 AND resource_id = $3 AND idempotency_key = $4`,
				[collideKey, "w", "p1", "seed-viewer-collide"],
			);
			const durableIdempotency = async () =>
				(
					await executor.query<Record<string, unknown>>(
						`SELECT * FROM ${idempotency} WHERE tenant_id = $1 AND resource_id = $2 AND idempotency_key = $3`,
						["w", "p1", collideKey],
					)
				).rows;
			const durableBefore = await durableIdempotency();
			const durableRow = durableBefore[0];
			if (durableBefore.length !== 1 || !durableRow)
				throw new Error("missing idempotency collision");
			expect<Record<string, unknown>>({
				...durableRow,
				idempotency_key: "seed-viewer-collide",
			}).toEqual(seededIdempotency);
			expect(durableRow).toMatchObject({
				tenant_id: "w",
				resource_id: "p1",
				idempotency_key: collideKey,
			});
			const collideRevision = await revision();
			expect(await ownerGovernance.apply(ownerIds("req-collide"))).toEqual({
				status: "UNAVAILABLE",
			});
			expect(await revision()).toBe(collideRevision);
			expect(await memberRole("viewer")).toEqual([]);
			expect(await outcomes(collideKey)).toEqual([]);
			expect(await durableIdempotency()).toEqual(durableBefore);
			expect(await auditRows(collideKey)).toEqual([]);
			expect(
				(
					await executor.query(
						`SELECT idempotency_key FROM ${idempotency} WHERE tenant_id = $1 AND resource_id = $2 AND idempotency_key = $3`,
						["w", "p1", "seed-viewer-collide"],
					)
				).rows,
			).toEqual([]);

			expect(
				await ownerGovernance.request({
					requestId: ownerIds("req-audit"),
					resource: resourceRef,
					target: blocked,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-audit"))).toEqual({ status: "PENDING" });
			const auditKey = await storedKey(ownerIds("req-audit"));
			expect(auditKey).not.toBe(collideKey);
			const seededAudit = (
				await executor.query<Record<string, unknown>>(
					`SELECT * FROM ${audit} WHERE idempotency_key = $1`,
					["seed-viewer-collide"],
				)
			).rows;
			const seededAuditRow = seededAudit[0];
			if (seededAudit.length !== 1 || !seededAuditRow)
				throw new Error("missing seeded audit command");
			expect(seededAuditRow.event_id).not.toBe(auditKey);
			await executor.query(`UPDATE ${audit} SET event_id = $1 WHERE idempotency_key = $2`, [
				auditKey,
				"seed-viewer-collide",
			]);
			const durableAudit = async () =>
				(
					await executor.query<Record<string, unknown>>(
						`SELECT * FROM ${audit} WHERE event_id = $1`,
						[auditKey],
					)
				).rows;
			const auditBefore = await durableAudit();
			const auditRow = auditBefore[0];
			if (auditBefore.length !== 1 || !auditRow) throw new Error("missing seeded audit event");
			expect<Record<string, unknown>>({ ...auditRow, event_id: seededAuditRow.event_id }).toEqual(
				seededAuditRow,
			);
			expect(auditRow).toMatchObject({ event_id: auditKey });
			const auditCount = async () => {
				const count = (
					await executor.query<{ n: number | bigint | string }>(
						`SELECT COUNT(*)::int AS n FROM ${audit}`,
					)
				).rows[0];
				if (
					!count ||
					(typeof count.n !== "number" &&
						typeof count.n !== "bigint" &&
						typeof count.n !== "string")
				)
					throw new Error("missing audit count");
				return Number(count.n);
			};
			const auditCountBefore = await auditCount();
			const auditRevision = await revision();
			expect(await ownerGovernance.apply(ownerIds("req-audit"))).toEqual({ status: "UNAVAILABLE" });
			expect(await revision()).toBe(auditRevision);
			expect(await memberRole("blocked")).toEqual([]);
			expect(await outcomes(auditKey)).toEqual([]);
			expect(await auditCount()).toBe(auditCountBefore);
			expect(await durableAudit()).toEqual(auditBefore);
			expect(await auditRows(auditKey)).toEqual([]);
			expect(
				(
					await executor.query(
						`SELECT idempotency_key FROM ${idempotency} WHERE tenant_id = $1 AND resource_id = $2 AND idempotency_key = $3`,
						["w", "p1", auditKey],
					)
				).rows,
			).toEqual([]);

			expect(
				await ownerGovernance.request({
					requestId: ownerIds("req-replay"),
					resource: resourceRef,
					target: plain,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-replay"))).toEqual({ status: "PENDING" });
			expect(await ownerGovernance.apply(ownerIds("req-replay"))).toEqual({ status: "APPLIED" });
			expect(await memberRole("plain")).toEqual([{ role: "viewer" }]);
			const replayKey = await storedKey(ownerIds("req-replay"));
			expect(replayKey).not.toBe("plain-key");
			expect(await outcomes(replayKey)).toEqual([{ kind: "receipt" }]);
			expect(await auditRows("plain-key")).toHaveLength(1);
			expect(await ownerGovernance.apply(ownerIds("req-replay"))).toEqual({ status: "APPLIED" });
			expect(await outcomes(replayKey)).toEqual([{ kind: "receipt" }]);

			expect(
				await noraGovernance.request({
					requestId: noraIds("req-nora"),
					resource: resourceRef,
					target: late,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(noraIds("req-nora"))).toEqual({ status: "PENDING" });
			await executor.query(`DELETE FROM ${member} WHERE organization_id = $1 AND user_id = $2`, [
				"w",
				"nora",
			]);
			expect(await carolGovernance.apply(noraIds("req-nora"))).toEqual({ status: "APPLIED" });
			expect(await memberRole("late")).toEqual([{ role: "viewer" }]);
			const noraKey = await storedKey(noraIds("req-nora"));
			expect(await outcomes(noraKey)).toEqual([{ kind: "receipt" }]);
			expect(
				(
					await executor.query(
						`SELECT requester_id FROM ${request} WHERE tenant_id = $1 AND request_id = $2`,
						["w", noraIds("req-nora")],
					)
				).rows,
			).toEqual([{ requester_id: "nora" }]);
			expect(
				(
					await executor.query(`SELECT actor_id, action FROM ${audit} WHERE idempotency_key = $1`, [
						noraKey,
					])
				).rows,
			).toEqual([{ actor_id: "carol", action: "member.granted" }]);

			const viewerGovernance = attached(sharing.forTenant({ tenantId: "w", actor: viewer }));
			const viewerIds = governanceRequestIds("w", viewer);
			const carolIds = governanceRequestIds("w", carol);
			const missingRef = { type: "project", id: "p-missing", incarnation: "inc-missing" };
			const consent = quoteIdentifier([schema, "gov_governance_owner_consent"]);
			const missing = await ownerGovernance.request({
				requestId: ownerIds("req-missing"),
				resource: missingRef,
				target: heir,
				kind: "transferOwnership",
				formerOwner: { mode: "none" },
				prior: { kind: "ownership", owner, ownershipRevision: "rev-claim" },
			});
			const stranger = await viewerGovernance.request({
				requestId: viewerIds("req-not-owner"),
				resource: resourceRef,
				target: heir,
				kind: "transferOwnership",
				formerOwner: { mode: "none" },
				prior: { kind: "ownership", owner: viewer, ownershipRevision: await revision() },
			});
			const manager = await carolGovernance.request({
				requestId: carolIds("req-manager-owner"),
				resource: resourceRef,
				target: heir,
				kind: "transferOwnership",
				formerOwner: { mode: "none" },
				prior: { kind: "ownership", owner: carol, ownershipRevision: await revision() },
			});
			expect(missing).toEqual({ status: "REFUSED" });
			expect(stranger).toEqual(missing);
			expect(manager).toEqual(missing);
			const requestRows = async (requestId: string) =>
				(
					await executor.query(
						`SELECT request_id FROM ${request} WHERE tenant_id = $1 AND request_id = $2`,
						["w", requestId],
					)
				).rows;
			const consentRows = async (requestId: string) =>
				(
					await executor.query(
						`SELECT request_id FROM ${consent} WHERE tenant_id = $1 AND request_id = $2`,
						["w", requestId],
					)
				).rows;
			for (const requestId of [
				ownerIds("req-missing"),
				viewerIds("req-not-owner"),
				carolIds("req-manager-owner"),
			]) {
				expect(await requestRows(requestId)).toEqual([]);
				expect(await consentRows(requestId)).toEqual([]);
			}
			const domainRequestId = ownerIds("req-domain");
			expect(
				await ownerGovernance.request({
					requestId: domainRequestId,
					resource: resourceRef,
					target: blocked,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			const domainKey = await storedKey(domainRequestId);
			const plant = (auditId: string, idempotencyKey: string) =>
				directAdapter.applyMutation({
					tenantId: "w",
					resourceId: "p1",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					actor: owner,
					requiredEligibleSubjects: [owner],
					mutation: { kind: "grantRole", subject: heir, role: "viewer" },
					audit: {
						id: auditId,
						tenantId: "w",
						resourceType: "project",
						resourceId: "p1",
						actor: owner,
						action: "member.granted",
						occurredAt: at,
						idempotencyKey,
					},
					idempotencyKey,
					idempotencyFingerprint: "fp-direct-plant",
				});
			expect(await plant("audit-plain-reserved-key", domainKey)).toEqual({ status: "not_found" });
			expect(await plant(domainKey, "plain-audit-plant")).toEqual({ status: "not_found" });
			const keyRows = async (key: string) =>
				(
					await executor.query(
						`SELECT idempotency_key FROM ${idempotency} WHERE tenant_id = $1 AND idempotency_key = $2`,
						["w", key],
					)
				).rows;
			expect(await keyRows(domainKey)).toEqual([]);
			expect(await keyRows("plain-audit-plant")).toEqual([]);
			expect(
				(await executor.query(`SELECT event_id FROM ${audit} WHERE event_id = $1`, [domainKey]))
					.rows,
			).toEqual([]);
			expect(await keyRows("plain-key")).toEqual([{ idempotency_key: "plain-key" }]);
			expect(await auditRows("plain-key")).toHaveLength(1);

			expect(
				await ownerGovernance.request({
					requestId: ownerIds("req-transfer"),
					resource: resourceRef,
					target: heir,
					kind: "transferOwnership",
					formerOwner: { mode: "none" },
					prior: { kind: "ownership", owner, ownershipRevision: await revision() },
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-transfer"))).toEqual({
				status: "PENDING",
			});
			expect(await ownerGovernance.apply(ownerIds("req-transfer"))).toEqual({ status: "APPLIED" });
			expect(
				(
					await executor.query(
						`SELECT subject_id FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2`,
						["w", "p1"],
					)
				).rows,
			).toEqual([{ subject_id: "heir" }]);
			const transferKey = await storedKey(ownerIds("req-transfer"));
			expect(await outcomes(transferKey)).toEqual([{ kind: "receipt" }]);
			expect(await ownerGovernance.apply(ownerIds("req-transfer"))).toEqual({ status: "APPLIED" });
			expect(await outcomes(transferKey)).toEqual([{ kind: "receipt" }]);
		} finally {
			try {
				await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
			} catch {
				// The schema is removed when the connection is still open.
			}
			await pool.end();
		}
	});
});
