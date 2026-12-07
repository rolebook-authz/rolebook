/**
 * Governed apply commits the sharing effect, audit, governance receipt, and the
 * deliverable outbox row in one transaction. Delivery uses the existing journal outbox.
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
	applyProtectedWriteMigrations,
	createResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteOutbox,
	createSqliteSharingAdapter,
} from "../src/index.js";
import { governanceExecutionKey, governanceRequestIds } from "./governance-request-fixture.js";
import { APPLICATION_SCHEMA, resource } from "./support.js";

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
	throw new Error("missing count");
}

test("governed apply commits one deliverable outbox row with the effect", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-governance-outbox-"));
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
		await applyProtectedWriteMigrations(executor, { tablePrefix: "govj" });
		const store = createSqlitePolicyStore({ executor });
		const document = JSON.stringify(policy);
		const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
		await store.saveVersion({
			version: { digest, document, createdAt: at, createdBy: owner },
			audit: { id: "save-outbox-1", action: "policy.version_saved", actor: owner, occurredAt: at },
		});
		const pointer = await store.readActivePointer();
		const activated = await store.activate({
			digest,
			expectedGeneration: pointer.generation,
			activatedAt: at,
			activatedBy: owner,
			audit: { id: "activate-outbox-1", action: "policy.activated", actor: owner, occurredAt: at },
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
			outbox: { tablePrefix: "govj", environmentId: "gov-env" },
		});
		const sharing = createSharing({
			definition: projectSharing(
				createSqliteSharingAdapter({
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
						"SELECT execution_key FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
						["w", requestId],
					)
				).rows,
				requestId,
			);
		const incarnationRow = (
			await executor.query<{ incarnation_id: string }>(
				"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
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

		await executor.query("DROP TABLE main.govj_actions_v1");
		await executor.query("DROP TABLE main.govj_dead_v1");
		await executor.query("DROP TABLE main.govj_outbox_v1");
		expect(await ownerGovernance.apply(ownerIds("req-outbox"))).toEqual({ status: "UNAVAILABLE" });
		expect(
			(
				await executor.query(
					"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
					["w", "p1", "viewer"],
				)
			).rows,
		).toEqual([]);
		expect(
			(
				await executor.query(
					"SELECT action FROM project_rolebook_audit WHERE idempotency_key = ?",
					[outboxKey],
				)
			).rows,
		).toEqual([]);
		expect(
			(
				await executor.query("SELECT kind FROM gov_governance_outcome WHERE execution_key = ?", [
					outboxKey,
				])
			).rows,
		).toEqual([]);
		expect(
			countValue(
				(await executor.query("SELECT COUNT(*) AS n FROM main.govj_receipt_v1")).rows[0]?.n,
			),
		).toBe(0);
		expect(
			(
				await executor.query("SELECT name FROM main.sqlite_schema WHERE name = ?", [
					"govj_outbox_v1",
				])
			).rows,
		).toEqual([]);

		await applyProtectedWriteMigrations(executor, { tablePrefix: "govj" });
		expect(await ownerGovernance.apply(ownerIds("req-outbox"))).toEqual({ status: "APPLIED" });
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
				await executor.query(
					"SELECT action FROM project_rolebook_audit WHERE idempotency_key = ?",
					[outboxKey],
				)
			).rows,
		).toEqual([{ action: "member.granted" }]);
		expect(
			(
				await executor.query("SELECT kind FROM gov_governance_outcome WHERE execution_key = ?", [
					outboxKey,
				])
			).rows,
		).toEqual([{ kind: "receipt" }]);

		const revisionValue = (
			await executor.query(
				"SELECT sharing_revision AS revision FROM main.project_rolebook_revision_floor WHERE tenant_id = ? AND resource_id = ?",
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
			(
				await executor.query(
					"SELECT operation, idempotency_key, receipt_id FROM main.govj_receipt_v1",
				)
			).rows,
		).toEqual([
			{
				operation: "governance.grantRole",
				idempotency_key: outboxKey,
				receipt_id: outboxKey,
			},
		]);
		const stored = (
			await executor.query("SELECT event_id, kind, payload, receipt_id FROM main.govj_outbox_v1")
		).rows;
		expect(stored).toHaveLength(1);
		expect(stored[0]?.event_id).toBe(outboxKey);
		expect(stored[0]?.kind).toBe("governance.grantRole");
		expect(stored[0]?.receipt_id).toBe(outboxKey);
		expect(JSON.parse(String(stored[0]?.payload))).toEqual(payload);

		expect(await ownerGovernance.apply(ownerIds("req-outbox"))).toEqual({ status: "APPLIED" });
		expect(
			countValue(
				(await executor.query("SELECT COUNT(*) AS n FROM main.govj_outbox_v1")).rows[0]?.n,
			),
		).toBe(1);
		expect(
			countValue(
				(await executor.query("SELECT COUNT(*) AS n FROM main.govj_receipt_v1")).rows[0]?.n,
			),
		).toBe(1);

		const delivery = createSqliteProtectedWriteOutbox({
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
				(await executor.query("SELECT COUNT(*) AS n FROM main.govj_outbox_v1")).rows[0]?.n,
			),
		).toBe(1);
		const delivered = (await executor.query("SELECT delivered_at FROM main.govj_outbox_v1")).rows[0]
			?.delivered_at;
		if (typeof delivered !== "number" && typeof delivered !== "bigint")
			throw new Error("outbox row was not delivered");
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
