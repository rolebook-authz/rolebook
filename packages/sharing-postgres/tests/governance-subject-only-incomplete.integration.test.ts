/**
 * End to end with incomplete subject-only evidence (`evidenceSources.groups: "none"` while a team
 * holds a role on the resource): a sealed attempt, an owner's consent, a transfer sponsor and a full
 * decision list each wait, and none is decided on evidence known to be incomplete (ROLEBOOK-110). PostgreSQL twin of the SQLite suite; skips when
 * ROLEBOOK_POSTGRES_TEST_URL is absent. This file does not print that URL.
 *
 * The team's role is an identity assignment on p1, so it can be added and removed without changing
 * p1's sharing revision, which an ownership transfer's prior is bound to.
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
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
import { Pool } from "pg";
import type { PostgresEligibilityFence } from "../src/eligibility.js";
import { createPostgresGovernanceAttachment } from "../src/governance-attachment.js";
import { applyPostgresGovernanceMigrations } from "../src/governance-migrations.js";
import {
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	quoteIdentifier,
	withSerializableRetry,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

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

const projectDescriptor = (schema: string): PostgresResourceDescriptor => ({
	resourceType: "project",
	table: [schema, "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [], {
			visibility: String(row.visibility),
		}),
});

const rule = {
	policyRevision: "9",
	tenantRoleRevision: "9",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};

const suite = postgresTestUrl ? describe : describe.skip;

suite("postgres subject-only incomplete evidence", () => {
	test("incomplete subject-only evidence holds sealed, consent, sponsor and full-list decisions", async () => {
		const url = postgresTestUrl;
		if (!url) throw new Error("postgres suite ran without a url");
		const schema = `i${randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const pool = new Pool({
			connectionString: url,
			max: 2,
			idleTimeoutMillis: 1_000,
			connectionTimeoutMillis: 10_000,
			options: `-c search_path=${schema}`,
		});
		const executor = createPgExecutor(pool);
		const memberTable = quoteIdentifier([schema, "member"]);
		const identityTable = quoteIdentifier([schema, "gov_identity_assignment"]);
		const table = (name: string) => quoteIdentifier([schema, name]);
		const project = projectDescriptor(schema);
		try {
			await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
			await executor.query(`CREATE TABLE ${memberTable} (
	organization_id text NOT NULL,
	user_id text NOT NULL,
	PRIMARY KEY (organization_id, user_id)
)`);
			await executor.query(`CREATE TABLE ${table("project")} (
	workspace_id text NOT NULL,
	id text NOT NULL,
	version text NOT NULL,
	visibility text NOT NULL,
	PRIMARY KEY (workspace_id, id)
)`);
			await executor.query(`CREATE TABLE ${identityTable} (
	tenant_id text NOT NULL,
	subject_type text NOT NULL,
	subject_id text NOT NULL,
	role text NOT NULL,
	scope_type text NOT NULL,
	scope_id text NOT NULL,
	applies_to text NOT NULL
)`);
			for (const migration of createResourceSharingMigrations(project))
				await executor.query(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
			await withSerializableRetry(executor, async (tx) => {
				await applyPostgresGovernanceMigrations(tx, { schema, tablePrefix: "gov" });
			});
			for (const person of people)
				await executor.query(
					`INSERT INTO ${memberTable} (organization_id, user_id) VALUES ($1, $2)`,
					["w", person.id],
				);
			await executor.query(
				`INSERT INTO ${table("project")} (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)`,
				["w", "p1", "v1", "private"],
			);
			const store = createPostgresPolicyStore({ executor, schema });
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
			const eligibility: PostgresEligibilityFence = async (input) => {
				for (const subject of input.subjects) {
					const result = await input.executor.query(
						`SELECT user_id FROM ${memberTable} WHERE organization_id = $1 AND user_id = $2`,
						[input.tenantId, subject.id],
					);
					if (result.rows.length !== 1) return false;
				}
				return true;
			};
			const policyFence = createPostgresPolicyFence({ schema });
			const tokens = createHmacInvitationTokens(
				"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
			);

			// ---- seed: owner owns p1; Carol, Mel and the fillers manage it ----
			const seedAdapter = createPostgresSharingAdapter({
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

			const gate = createPostgresGovernanceAttachment({
				evidenceSources: { groups: "none" },
				identityAssignmentTable: "gov_identity_assignment",
				executor,
				schema,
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
							adapter: createPostgresSharingAdapter({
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
						`SELECT incarnation_id FROM ${table("project_rolebook_owner")} WHERE tenant_id = $1 AND resource_id = $2`,
						["w", "p1"],
					)
				)?.incarnation_id,
			);
			const resource = { type: "project", id: "p1", incarnation };
			const sharingRevision = async () =>
				String(
					(
						await scalar(
							`SELECT rolebook_sharing_revision::text AS revision FROM ${table("project")} WHERE workspace_id = $1 AND id = $2`,
							["w", "p1"],
						)
					)?.revision,
				);
			const roleOf = async (subjectId: string) =>
				(
					await scalar(
						`SELECT role FROM ${table("project_rolebook_member")} WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3`,
						["w", "p1", subjectId],
					)
				)?.role;
			const ownerOf = async () =>
				(
					await scalar(
						`SELECT subject_id FROM ${table("project_rolebook_owner")} WHERE tenant_id = $1 AND resource_id = $2`,
						["w", "p1"],
					)
				)?.subject_id;
			const decisions = async (requestId: string) =>
				(
					await executor.query(
						`SELECT approver_id FROM ${table("gov_governance_approval")} WHERE tenant_id = $1 AND request_id = $2`,
						["w", requestId],
					)
				).rows.length;
			const stored = async (requestId: string) =>
				(await scalar(
					`SELECT status FROM ${table("gov_governance_request")} WHERE tenant_id = $1 AND request_id = $2`,
					["w", requestId],
				)) !== undefined;
			const seal = (requestId: string) =>
				executor.query(
					`UPDATE ${table("gov_governance_request")} SET status = 'sealed', cas_revision = cas_revision + 1 WHERE tenant_id = $1 AND request_id = $2`,
					["w", requestId],
				);
			// The team's role on p1: while it exists, subject-only evidence is incomplete there.
			const teamHoldsRole = async (held: boolean) => {
				await executor.query(`DELETE FROM ${table("gov_identity_assignment")}`);
				if (held)
					await executor.query(
						`INSERT INTO ${table("gov_identity_assignment")} (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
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
			try {
				await executor.query(`DROP SCHEMA ${quoteIdentifier(schema)} CASCADE`);
			} finally {
				await pool.end();
			}
		}
	}, 1_800_000);
});
