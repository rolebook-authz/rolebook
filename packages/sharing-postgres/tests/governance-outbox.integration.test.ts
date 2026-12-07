/**
 * PostgreSQL twin: governed apply commits the effect, audit, governance receipt, and
 * deliverable outbox row in one transaction. Skips when ROLEBOOK_POSTGRES_TEST_URL is
 * absent. This file does not print that URL.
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
	applyPostgresMigrations,
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresGovernanceAttachment,
	createPostgresMembershipEligibilityFence,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresProtectedWriteOutbox,
	createPostgresSharingAdapter,
	createProtectedWriteMigrations,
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
const tokens = createHmacInvitationTokens("rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb");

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

function effectPayload(sharingRevision: string, requestId: string) {
	return {
		tenantId: "w",
		requestId,
		command: "grantRole",
		resourceId: "p1",
		resourceType: "project",
		actorType: "user",
		actorId: "owner",
		sharingRevision,
	};
}

function countValue(value: unknown): number {
	if (typeof value === "number" && Number.isSafeInteger(value)) return value;
	if (typeof value === "bigint" && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER))
		return Number(value);
	if (typeof value === "string" && /^[0-9]+$/.test(value)) return Number(value);
	throw new Error("missing count");
}

suite("postgres governance outbox", () => {
	test("governed apply commits one deliverable outbox row with the effect", async () => {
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
			await applyPostgresMigrations(
				executor,
				createProtectedWriteMigrations({ tablePrefix: "govj" }),
			);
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
				audit: {
					id: "save-outbox-1",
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
					id: "activate-outbox-1",
					action: "policy.activated",
					actor: owner,
					occurredAt: at,
				},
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
				definition: projectSharing(seed),
				identity,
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
				outbox: { tablePrefix: "govj", environmentId: "gov-env" },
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
			const ownerTenant = sharing.forTenant({ tenantId: "w", actor: owner });
			const carolTenant = sharing.forTenant({ tenantId: "w", actor: carol });
			const ownerGovernance = attached(ownerTenant);
			const carolGovernance = attached(carolTenant);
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
			const incarnationRow = (
				await executor.query<{ incarnation_id: string }>(
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
					["w", "p1"],
				)
			).rows[0]?.incarnation_id;
			if (typeof incarnationRow !== "string" || incarnationRow.length === 0)
				throw new Error("missing incarnation");

			expect(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: viewer,
					role: "viewer",
					idempotencyKey: "direct-viewer",
				}),
			).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
			expect((await executor.query("SELECT request_id FROM gov_governance_request")).rows).toEqual(
				[],
			);
			expect(
				await ownerGovernance.request({
					requestId: ownerIds("req-outbox"),
					resource: { type: "project", id: "p1", incarnation: incarnationRow },
					target: viewer,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await carolGovernance.approve(ownerIds("req-outbox"))).toEqual({ status: "PENDING" });
			const outboxKey = await executionKey(ownerIds("req-outbox"));

			await executor.query(
				"DROP TABLE IF EXISTS govj_actions_v1, govj_dead_v1, govj_outbox_v1 CASCADE",
			);
			expect(await ownerGovernance.apply(ownerIds("req-outbox"))).toEqual({
				status: "UNAVAILABLE",
			});
			expect(
				(
					await executor.query(
						"SELECT role FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p1", "viewer"],
					)
				).rows,
			).toEqual([]);
			expect(
				(
					await executor.query(
						"SELECT action FROM project_rolebook_audit WHERE idempotency_key = $1",
						[outboxKey],
					)
				).rows,
			).toEqual([]);
			expect(
				(
					await executor.query("SELECT kind FROM gov_governance_outcome WHERE execution_key = $1", [
						outboxKey,
					])
				).rows,
			).toEqual([]);
			expect(
				countValue(
					(await executor.query("SELECT COUNT(*)::int AS n FROM govj_receipt_v1")).rows[0]?.n,
				),
			).toBe(0);
			const absent = (await executor.query("SELECT to_regclass('govj_outbox_v1') AS relation"))
				.rows[0]?.relation;
			if (absent != null) throw new Error("outbox table still present");

			await applyPostgresMigrations(
				executor,
				createProtectedWriteMigrations({ tablePrefix: "govj" }),
			);
			expect(await ownerGovernance.apply(ownerIds("req-outbox"))).toEqual({ status: "APPLIED" });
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
					await executor.query(
						"SELECT action FROM project_rolebook_audit WHERE idempotency_key = $1",
						[outboxKey],
					)
				).rows,
			).toEqual([{ action: "member.granted" }]);
			expect(
				(
					await executor.query("SELECT kind FROM gov_governance_outcome WHERE execution_key = $1", [
						outboxKey,
					])
				).rows,
			).toEqual([{ kind: "receipt" }]);

			const revisionValue = (
				await executor.query(
					"SELECT sharing_revision AS revision FROM project_rolebook_revision_floor WHERE tenant_id = $1 AND resource_id = $2",
					["w", "p1"],
				)
			).rows[0]?.revision;
			if (
				typeof revisionValue !== "string" &&
				typeof revisionValue !== "number" &&
				typeof revisionValue !== "bigint"
			)
				throw new Error("missing sharing revision");
			const sharingRevision = String(revisionValue);
			const payload = effectPayload(sharingRevision, ownerIds("req-outbox"));
			expect(
				(await executor.query("SELECT operation, idempotency_key, receipt_id FROM govj_receipt_v1"))
					.rows,
			).toEqual([
				{
					operation: "governance.grantRole",
					idempotency_key: outboxKey,
					receipt_id: outboxKey,
				},
			]);
			const stored = (
				await executor.query("SELECT event_id, kind, payload, receipt_id FROM govj_outbox_v1")
			).rows;
			const storedRow = stored[0];
			if (!storedRow) throw new Error("missing outbox row");
			expect(stored).toHaveLength(1);
			expect(storedRow.event_id).toBe(outboxKey);
			expect(storedRow.kind).toBe("governance.grantRole");
			expect(storedRow.receipt_id).toBe(outboxKey);
			const storedPayload = storedRow.payload;
			expect(typeof storedPayload === "string" ? JSON.parse(storedPayload) : storedPayload).toEqual(
				payload,
			);

			expect(await ownerGovernance.apply(ownerIds("req-outbox"))).toEqual({ status: "APPLIED" });
			expect(
				countValue(
					(await executor.query("SELECT COUNT(*)::int AS n FROM govj_outbox_v1")).rows[0]?.n,
				),
			).toBe(1);
			expect(
				countValue(
					(await executor.query("SELECT COUNT(*)::int AS n FROM govj_receipt_v1")).rows[0]?.n,
				),
			).toBe(1);

			const delivery = createPostgresProtectedWriteOutbox({
				executor,
				tablePrefix: "govj",
				environmentId: "gov-env",
			});
			const claimed = await delivery.claim({ limit: 1, leaseMs: 30_000 });
			const first = claimed[0];
			if (!first) throw new Error("missing outbox claim");
			expect(claimed).toHaveLength(1);
			expect(first.eventId).toBe(outboxKey);
			expect(first.kind).toBe("governance.grantRole");
			expect(first.payload).toEqual(payload);
			expect(first.deliveryToken).toEqual({
				environmentId: "gov-env",
				eventId: outboxKey,
				generation: "1",
			});
			expect(await delivery.acknowledge(first.deliveryToken)).toBe(true);
			expect(await delivery.claim({ limit: 1, leaseMs: 30_000 })).toEqual([]);
			expect(
				countValue(
					(await executor.query("SELECT COUNT(*)::int AS n FROM govj_outbox_v1")).rows[0]?.n,
				),
			).toBe(1);
			const delivered = (await executor.query("SELECT delivered_at FROM govj_outbox_v1")).rows[0]
				?.delivered_at;
			if (delivered == null) throw new Error("outbox row was not delivered");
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
