/**
 * Governance and the direct check count a party's role assignments the same way on a resource
 * that does not inherit: the owner row, the live memberships on the resource, and every identity
 * assignment wherever it applies, against Core's 256-entry binding bound (ROLEBOOK-108). Roles a
 * team holds may be a party's too: subject-only evidence leaves a party unconfirmed when they
 * could carry the count over the bound. A party over the bound stops counting, so a rejection it
 * recorded no longer holds the request.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePolicy, trustedResource, type RoleAssignment } from "@rolebook/core";
import {
	createGovernanceRequestId,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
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
const mia = { type: "user", id: "mia" } as const; // manager on p1, with many identity roles
const viewer = { type: "user", id: "viewer" } as const; // requester
const max = { type: "user", id: "max" } as const; // a second manager on p1
const outsider = { type: "user", id: "outsider" } as const; // holds nothing on p1
const team = { type: "team", id: "eng" } as const; // Mia's team, which subject-only evidence cannot see
const targets = ["t255", "t256", "t257", "u256", "u257", "held", "released", "hidden"] as const;
const people = [owner, mia, max, outsider, viewer, ...targets.map((id) => ({ type: "user", id }))];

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

/**
 * Mia's identity roles: viewer on other projects, none of which reaches p1. `offChain` are her
 * own and `teamHeld` belong to her team.
 */
let offChain = 0;
let teamHeld = 0;
const elsewhere = (subject: { type: string; id: string }, count: number): RoleAssignment[] =>
	Array.from({ length: count }, (_, index) => ({
		subject: { type: subject.type, id: subject.id },
		role: "project_viewer",
		scope: {
			resource: { type: "project", id: `${subject.type}-${index}` },
			appliesTo: "self" as const,
		},
	}));
const miaIdentity = (): RoleAssignment[] => [
	...elsewhere(mia, offChain),
	...elsewhere(team, teamHeld),
];
const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: input.subject.id === mia.id ? miaIdentity() : [],
			...(input.subject.id === mia.id && teamHeld > 0 ? { groups: [team] } : {}),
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

const directory = mkdtempSync(join(tmpdir(), "rolebook-gov-assignment-bound-"));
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

test("governance refuses a party at the same assignment count the direct check does", async () => {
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

		// ---- seed: owner owns p1, Mia manages it ----
		const seedAdapter = createSqliteSharingAdapter({
			executor,
			resource: project,
			lockEligibleSubjects: eligibility,
		});
		const plain = createSharing({
			definition: defineSharing({
				policy,
				resources: { project: { ...projectSharing, adapter: seedAdapter } },
			}),
			identity,
			invitationTokens: tokens,
		});
		expect(
			await seedAdapter.initializeResource({
				tenantId: "w",
				resourceId: "p1",
				owner,
				actor: owner,
				occurredAt: at,
			}),
		).toBe("applied");
		expect(
			await plain.forTenant({ tenantId: "w", actor: owner }).execute({
				kind: "grantRole",
				resource: { type: "project", id: "p1" },
				subject: mia,
				role: "manager",
				idempotencyKey: "seed-mia",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });

		expect(
			await plain.forTenant({ tenantId: "w", actor: owner }).execute({
				kind: "grantRole",
				resource: { type: "project", id: "p1" },
				subject: max,
				role: "manager",
				idempotencyKey: "seed-max",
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
		const incarnation = String(
			(
				await executor.query(
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
					["w", "p1"],
				)
			).rows[0]?.incarnation_id,
		);
		const roleOf = async (subjectId: string) =>
			(
				(
					await executor.query(
						"SELECT role FROM project_rolebook_member WHERE tenant_id = ? AND resource_id = ? AND subject_id = ?",
						["w", "p1", subjectId],
					)
				).rows[0] as { role?: unknown } | undefined
			)?.role;
		// Both paths read the same identity roles: the adapter for the direct check, the table for
		// governance.
		const setOffChain = async (count: number, held = 0) => {
			offChain = count;
			teamHeld = held;
			await executor.query("DELETE FROM gov_identity_assignment");
			for (const assignment of miaIdentity())
				await executor.query(
					"INSERT INTO gov_identity_assignment (tenant_id, subject_type, subject_id, role, scope_type, scope_id, applies_to) VALUES (?, ?, ?, ?, ?, ?, ?)",
					[
						"w",
						assignment.subject.type,
						assignment.subject.id,
						assignment.role,
						assignment.scope.resource.type,
						assignment.scope.resource.id,
						assignment.scope.appliesTo,
					],
				);
		};

		// Mia's binding: her manager membership on p1 plus `offChain` identity roles elsewhere.
		for (const [total, target] of [
			[255, "t255"],
			[256, "t256"],
			[257, "t257"],
		] as const) {
			await setOffChain(total - 1);
			const direct = await plain
				.forTenant({ tenantId: "w", actor: mia })
				.authorize({ resource: { type: "project", id: "p1" }, action: "manage_members" });
			const requestId = createGovernanceRequestId({ tenantId: "w", actor: viewer });
			expect(
				await gov(viewer).request({
					requestId,
					resource: { type: "project", id: "p1", incarnation },
					target: { type: "user", id: target },
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			const approved = await gov(mia).approve(requestId);
			const applied = await gov(viewer).apply(requestId);
			if (total <= 256) {
				// Within the bound on both paths: Mia manages p1 and her approval applies the grant.
				expect({ total, allowed: direct.allowed }).toEqual({ total, allowed: true });
				expect({ total, approved, applied }).toEqual({
					total,
					approved: { status: "PENDING" },
					applied: { status: "APPLIED" },
				});
				expect(await roleOf(target)).toBe("viewer");
			} else {
				// One over: Core refuses the direct binding, and governance does not count her. Her
				// answer is that of a party without standing, and nothing is applied.
				expect({ total, allowed: direct.allowed }).toEqual({ total, allowed: false });
				expect(direct.decision?.code).toBe("INVALID_ASSIGNMENT");
				expect({ total, approved, applied }).toEqual({
					total,
					approved: { status: "UNKNOWN_REQUEST" },
					applied: { status: "PENDING" },
				});
				expect(await roleOf(target)).toBeUndefined();
			}
		}

		const ask = async (target: string) => {
			const requestId = createGovernanceRequestId({ tenantId: "w", actor: viewer });
			expect(
				await gov(viewer).request({
					requestId,
					resource: { type: "project", id: "p1", incarnation },
					target: { type: "user", id: target },
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			return requestId;
		};
		const directly = () =>
			plain
				.forTenant({ tenantId: "w", actor: mia })
				.authorize({ resource: { type: "project", id: "p1" }, action: "manage_members" });

		// ---- ten of the roles belong to Mia's team ----
		// The direct check binds a team's roles for its members. Subject-only evidence reads the rows
		// but not who is in the team, so they may or may not be Mia's.
		for (const [total, target] of [
			[256, "u256"],
			[257, "u257"],
		] as const) {
			await setOffChain(total - 1 - 10, 10);
			const direct = await directly();
			const requestId = await ask(target);
			const approved = await gov(mia).approve(requestId);
			// Someone with no role on p1 is refused whatever the count, so the request stays hidden.
			const probed = await gov(outsider).approve(requestId);
			const applied = await gov(viewer).apply(requestId);
			expect({ total, probed }).toEqual({ total, probed: { status: "UNKNOWN_REQUEST" } });
			if (total <= 256) {
				expect({ total, allowed: direct.allowed }).toEqual({ total, allowed: true });
				expect({ total, approved, applied }).toEqual({
					total,
					approved: { status: "PENDING" },
					applied: { status: "APPLIED" },
				});
				expect(await roleOf(target)).toBe("viewer");
			} else {
				// The team's roles would carry Mia over the bound, as they do on the direct check.
				// Whether they are hers cannot be confirmed, so she is not counted. Her answer is that
				// of any party this evidence cannot confirm.
				expect({ total, allowed: direct.allowed }).toEqual({ total, allowed: false });
				expect(direct.decision?.code).toBe("INVALID_ASSIGNMENT");
				expect({ total, approved, applied }).toEqual({
					total,
					approved: { status: "UNKNOWN_REQUEST" },
					applied: { status: "PENDING" },
				});
				expect(await roleOf(target)).toBeUndefined();
			}
		}

		// ---- a rejection recorded by a party who later goes over the bound ----
		// Within the bound, Mia's rejection holds the request against Max's approval.
		await setOffChain(255);
		const held = await ask("held");
		expect(await gov(mia).reject(held)).toEqual({ status: "PENDING" });
		expect(await gov(max).approve(held)).toEqual({ status: "PENDING" });
		expect(await gov(viewer).apply(held)).toEqual({ status: "REJECTED" });
		expect(await roleOf("held")).toBeUndefined();
		// One role more and Mia is no longer a manager on either path. Her rejection stops counting,
		// and the request applies on Max's approval alone.
		const released = await ask("released");
		expect(await gov(mia).reject(released)).toEqual({ status: "PENDING" });
		expect(await gov(max).approve(released)).toEqual({ status: "PENDING" });
		await setOffChain(256);
		expect((await directly()).allowed).toBe(false);
		expect(await gov(viewer).apply(released)).toEqual({ status: "APPLIED" });
		expect(await roleOf("released")).toBe("viewer");

		// ---- a recorded decision whose count can no longer be confirmed ----
		// The request must stay hidden from someone with no role on p1, whatever happens to the
		// parties who already decided. Only the team's roles change below.
		const probe = async (requestId: string) => [
			await gov(outsider).approve(requestId),
			await gov(outsider).reject(requestId),
		];
		const hiddenAnswers = [
			{ status: "UNKNOWN_REQUEST" as const },
			{ status: "UNKNOWN_REQUEST" as const },
		];
		const transferTo = async (actor: { type: string; id: string }) => {
			const requestId = createGovernanceRequestId({ tenantId: "w", actor });
			const revision = String(
				(
					await executor.query(
						"SELECT CAST(rolebook_sharing_revision AS TEXT) AS revision FROM project WHERE workspace_id = ? AND id = ?",
						["w", "p1"],
					)
				).rows[0]?.revision,
			);
			expect(
				await gov(actor).request({
					requestId,
					resource: { type: "project", id: "p1", incarnation },
					target: max,
					kind: "transferOwnership",
					formerOwner: { mode: "none" },
					prior: { kind: "ownership", owner, ownershipRevision: revision },
				}),
			).toEqual({ status: "PENDING" });
			return requestId;
		};

		// Mia rejects within the bound; then one more team role makes her count unconfirmable.
		await setOffChain(245, 10);
		const hidden = await ask("hidden");
		expect(await gov(mia).reject(hidden)).toEqual({ status: "PENDING" });
		expect(await probe(hidden)).toEqual(hiddenAnswers);
		await setOffChain(245, 11);
		expect(await probe(hidden)).toEqual(hiddenAnswers);
		// Her rejection may still be a veto, so the request cannot apply on Max's approval.
		expect(await gov(max).approve(hidden)).toEqual({ status: "PENDING" });
		expect(await gov(viewer).apply(hidden)).toEqual({ status: "UNAVAILABLE" });
		expect(await roleOf("hidden")).toBeUndefined();

		// The owner asks to transfer p1, which needs the owner's own consent.
		await setOffChain(0, 10);
		const consented = await transferTo(owner);
		expect(await probe(consented)).toEqual(hiddenAnswers);
		await setOffChain(0, 256);
		expect(await probe(consented)).toEqual(hiddenAnswers);

		// The viewer asks to transfer p1 and the owner sponsors it.
		await setOffChain(0, 10);
		const sponsored = await transferTo(viewer);
		expect(await gov(owner).approve(sponsored)).toEqual({ status: "PENDING" });
		expect(await probe(sponsored)).toEqual(hiddenAnswers);
		await setOffChain(0, 256);
		expect(await probe(sponsored)).toEqual(hiddenAnswers);
	} finally {
		await executor.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 60_000);
