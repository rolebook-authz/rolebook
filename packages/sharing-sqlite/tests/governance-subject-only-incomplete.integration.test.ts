/**
 * End to end with incomplete subject-only evidence (`evidenceSources.groups: "none"` while a team
 * holds a role on the resource): a sealed attempt, an owner's consent, a transfer sponsor and a full
 * decision list each wait, and none is decided on evidence known to be incomplete (ROLEBOOK-110).
 *
 * The team's role is an identity assignment on p1, so it can be added and removed without changing
 * p1's sharing revision, which an ownership transfer's prior is bound to.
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
	type GovernanceCommand,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { GOVERNANCE_FOUNDATION_LIMITS } from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteQueryExecutor } from "../src/bun-query-executor.js";
import { createSqliteGovernanceAttachment } from "../src/governance-attachment.js";
import { applySqliteGovernanceMigrations } from "../src/governance-migrations.js";
import {
	applyPolicyStoreMigrations,
	createResourceSharingMigrations,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteSharingAdapter,
	type SqliteEligibilityFence,
} from "../src/index.js";

const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const; // manager
const mel = { type: "user", id: "mel" } as const; // manager
const viewer = { type: "user", id: "viewer" } as const; // requester, no memberships
const eve = { type: "user", id: "eve" } as const; // no authority anywhere
const next = { type: "user", id: "next" } as const; // transfer target
const team = { type: "team", id: "t1" } as const;
const targets = ["doc-limit", "doc-sealed", "doc-rejected"] as const;
/** Enough managers to fill a request's decision list. */
const fillers = Array.from({ length: GOVERNANCE_FOUNDATION_LIMITS.maxDecisions }, (_, index) => ({
	type: "user",
	id: `m${String(index).padStart(2, "0")}`,
}));
const people = [
	owner,
	carol,
	mel,
	viewer,
	eve,
	next,
	team,
	...targets.map((id) => ({ type: "user", id })),
	...fillers,
];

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
	},
});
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

const rule = {
	policyRevision: "9",
	tenantRoleRevision: "9",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};

const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-subject-only-incomplete-"));
const path = join(directory, "db.sqlite");
const admin = new Database(path);
admin.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000");
admin.exec(
	"CREATE TABLE member (organization_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (organization_id, user_id))",
);
admin.exec(
	"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, visibility TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
);
admin.exec(`CREATE TABLE gov_identity_assignment (
  tenant_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  role TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  applies_to TEXT NOT NULL
)`);
for (const migration of createResourceSharingMigrations(project)) admin.run(migration.sql);
for (const person of people)
	admin.run("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", ["w", person.id]);
admin.run("INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)", [
	"w",
	"p1",
	"v1",
	"private",
]);
admin.close();

test("incomplete subject-only evidence holds sealed, consent, sponsor and full-list decisions", async () => {
	const executor = createBunSqliteQueryExecutor({ filename: path, maxConnections: 1 });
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
		const eligibility: SqliteEligibilityFence = async (input) => {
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

		// ---- seed: owner owns p1; Carol, Mel and the fillers manage it ----
		const seedAdapter = createSqliteSharingAdapter({
			executor,
			resource: project,
			lockEligibleSubjects: eligibility,
		});
		const seeded = createSharing({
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
		for (const manager of [carol, mel, ...fillers])
			expect(
				await seeded.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: manager,
					role: "manager",
					idempotencyKey: `seed-${manager.id}`,
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });

		const gate = createSqliteGovernanceAttachment({
			evidenceSources: { groups: "none" },
			identityAssignmentTable: "gov_identity_assignment",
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
		const scalar = async (sql: string, values: readonly string[]) =>
			(await executor.query(sql, values)).rows[0] as Record<string, unknown> | undefined;
		const incarnation = String(
			(
				await scalar(
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
					["w", "p1"],
				)
			)?.incarnation_id,
		);
		const resource = { type: "project", id: "p1", incarnation };
		const sharingRevision = async () =>
			String(
				(
					await scalar(
						"SELECT CAST(rolebook_sharing_revision AS TEXT) AS revision FROM project WHERE workspace_id = ? AND id = ?",
						["w", "p1"],
					)
				)?.revision,
			);
		const roleOf = async (subjectId: string) =>
			(
				await scalar(
					"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
					["w", "p1", subjectId],
				)
			)?.role;
		const ownerOf = async () =>
			(
				await scalar(
					"SELECT subject_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
					["w", "p1"],
				)
			)?.subject_id;
		const decisions = async (requestId: string) =>
			(
				await executor.query(
					"SELECT approver_id FROM gov_governance_approval WHERE tenant_id = ? AND request_id = ?",
					["w", requestId],
				)
			).rows.length;
		const stored = async (requestId: string) =>
			(await scalar(
				"SELECT status FROM gov_governance_request WHERE tenant_id = ? AND request_id = ?",
				["w", requestId],
			)) !== undefined;
		const seal = (requestId: string) =>
			executor.query(
				"UPDATE gov_governance_request SET status = 'sealed', cas_revision = cas_revision + 1 WHERE tenant_id = ? AND request_id = ?",
				["w", requestId],
			);
		// The team's role on p1: while it exists, subject-only evidence is incomplete there.
		const teamHoldsRole = async (held: boolean) => {
			await executor.query("DELETE FROM gov_identity_assignment");
			if (held)
				await executor.query(
					"INSERT INTO gov_identity_assignment (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to) VALUES (?, ?, ?, ?, ?, ?, ?)",
					["w", team.type, team.id, "project_viewer", "project", "p1", "self"],
				);
		};
		const grant = (
			requester: { type: string; id: string },
			target: string,
		): GovernanceCommand & { requestId: string } => ({
			requestId: createGovernanceRequestId({ tenantId: "w", actor: requester }),
			resource,
			target: { type: "user", id: target },
			kind: "grantRole",
			role: "viewer",
			expiresAt: null,
			prior: { kind: "absent" },
		});
		const transfer = async (requester: {
			type: string;
			id: string;
		}): Promise<GovernanceCommand & { requestId: string }> => ({
			requestId: createGovernanceRequestId({ tenantId: "w", actor: requester }),
			resource,
			target: next,
			kind: "transferOwnership",
			formerOwner: { mode: "none" },
			prior: { kind: "ownership", owner, ownershipRevision: await sharingRevision() },
		});

		// ---- decision_limit: a full decision list ----
		// Every filler approves while evidence is complete, filling the list.
		const full = grant(viewer, "doc-limit");
		expect(await gov(viewer).request(full)).toEqual({ status: "PENDING" });
		for (const filler of fillers)
			expect(await gov(filler).approve(full.requestId)).toEqual({ status: "PENDING" });
		expect(await decisions(full.requestId)).toBe(GOVERNANCE_FOUNDATION_LIMITS.maxDecisions);
		// With the team's role in place, Carol's standing cannot be confirmed, so she must not learn
		// the list is full: her answer is that of an unknown request, like an outsider's.
		await teamHoldsRole(true);
		const unknown = createGovernanceRequestId({ tenantId: "w", actor: viewer });
		for (const caller of [carol, eve])
			for (const id of [full.requestId, unknown])
				expect({ caller: caller.id, id, answer: await gov(caller).approve(id) }).toEqual({
					caller: caller.id,
					id,
					answer: { status: "UNKNOWN_REQUEST" },
				});
		expect(await decisions(full.requestId)).toBe(GOVERNANCE_FOUNDATION_LIMITS.maxDecisions);
		// With complete evidence she qualifies, and only then learns the list is full.
		await teamHoldsRole(false);
		expect(await gov(carol).approve(full.requestId)).toEqual({ status: "REFUSED" });
		expect(await gov(eve).approve(full.requestId)).toEqual({ status: "UNKNOWN_REQUEST" });

		// ---- sealed phase: a durable sealed attempt is reacquired ----
		// Carol's approval was counted on complete evidence. Reacquired while the team holds a role,
		// it cannot be confirmed: the attempt waits and nothing applies.
		const sealedGrant = grant(viewer, "doc-sealed");
		expect(await gov(viewer).request(sealedGrant)).toEqual({ status: "PENDING" });
		expect(await gov(carol).approve(sealedGrant.requestId)).toEqual({ status: "PENDING" });
		await seal(sealedGrant.requestId);
		await teamHoldsRole(true);
		expect(await gov(viewer).apply(sealedGrant.requestId)).toEqual({ status: "UNAVAILABLE" });
		expect(await roleOf("doc-sealed")).toBeUndefined();
		await teamHoldsRole(false);
		expect(await gov(viewer).apply(sealedGrant.requestId)).toEqual({ status: "APPLIED" });
		expect(await roleOf("doc-sealed")).toBe("viewer");
		// A rejection recorded on complete evidence is a veto, but reacquired on incomplete evidence
		// it is neither a veto nor ignorable: the attempt waits instead of being rejected.
		const sealedReject = grant(viewer, "doc-rejected");
		expect(await gov(viewer).request(sealedReject)).toEqual({ status: "PENDING" });
		expect(await gov(mel).reject(sealedReject.requestId)).toEqual({ status: "PENDING" });
		await seal(sealedReject.requestId);
		await teamHoldsRole(true);
		expect(await gov(viewer).apply(sealedReject.requestId)).toEqual({ status: "UNAVAILABLE" });
		await teamHoldsRole(false);
		expect(await gov(viewer).apply(sealedReject.requestId)).toEqual({ status: "REJECTED" });
		expect(await roleOf("doc-rejected")).toBeUndefined();

		// ---- sponsor: Carol asks to transfer p1; the owner must sponsor it ----
		const sponsored = await transfer(carol);
		expect(await gov(carol).request(sponsored)).toEqual({ status: "PENDING" });
		await teamHoldsRole(true);
		// The owner's standing as sponsor cannot be confirmed: answered as for an unknown request,
		// and no decision is recorded.
		expect(await gov(owner).approve(sponsored.requestId)).toEqual({
			status: "UNKNOWN_REQUEST",
		});
		expect(await decisions(sponsored.requestId)).toBe(0);
		expect(await gov(carol).apply(sponsored.requestId)).toEqual({ status: "PENDING" });
		await teamHoldsRole(false);
		expect(await gov(owner).approve(sponsored.requestId)).toEqual({ status: "PENDING" });
		expect(await decisions(sponsored.requestId)).toBe(1);
		expect(await gov(carol).cancel(sponsored.requestId)).toEqual({ status: "REFUSED" });
		expect(await ownerOf()).toBe(owner.id);

		// ---- owner consent: the owner asks to transfer p1 ----
		// The consent cannot be confirmed while the team holds a role, so no request is created.
		await teamHoldsRole(true);
		const refusedConsent = await transfer(owner);
		expect(await gov(owner).request(refusedConsent)).toEqual({ status: "UNAVAILABLE" });
		expect(await stored(refusedConsent.requestId)).toBe(false);
		// Consent given on complete evidence and then re-checked on incomplete evidence is neither
		// confirmed nor refused as a mismatch: the request waits, and completes once evidence is
		// complete again.
		await teamHoldsRole(false);
		const consented = await transfer(owner);
		expect(await gov(owner).request(consented)).toEqual({ status: "PENDING" });
		expect(await gov(mel).approve(consented.requestId)).toEqual({ status: "PENDING" });
		await teamHoldsRole(true);
		expect(await gov(owner).apply(consented.requestId)).toEqual({ status: "UNAVAILABLE" });
		expect(await ownerOf()).toBe(owner.id);
		await teamHoldsRole(false);
		expect(await gov(owner).apply(consented.requestId)).toEqual({ status: "APPLIED" });
		expect(await ownerOf()).toBe(next.id);
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);
