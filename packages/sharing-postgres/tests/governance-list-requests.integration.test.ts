/**
 * `governance.listRequests()` on the production PostgreSQL governance store (E6.1), in one
 * SERIALIZABLE transaction: restore admission before any request row, current tenant eligibility
 * over requester and approver history, and the explicit `management.governanceInspect` Core grant.
 * Runs against `ROLEBOOK_POSTGRES_TEST_URL`; skipped without it.
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateListingCursorKey,
	type GovernedSharing,
	InvalidCursorError,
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
	type PostgresResourceDescriptor,
	quoteIdentifier,
	withSerializableRetry,
} from "../src/index.js";
import { governanceRequestIds } from "./governance-request-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const auditor = { type: "user", id: "auditor" } as const;
const inspector = { type: "user", id: "inspector" } as const;
const PROJECTS = ["p1", "p2", "p3", "p4", "p5"] as const;
const ALL = PROJECTS.map((id) => `${id}:PENDING`);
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

const MANAGE = [
	{ effect: "allow", permission: "project:read" },
	{ effect: "allow", permission: "project:manage_members" },
	{ effect: "allow", permission: "project:manage_invitations" },
	{ effect: "allow", permission: "project:transfer_ownership" },
] as const;
const policy = definePolicy({
	resources: {
		project: {
			actions: ["read", "manage_members", "manage_invitations", "transfer_ownership", "govern"],
		},
	},
	roles: {
		project_owner: {
			scope: "project",
			rules: [...MANAGE, { effect: "allow", permission: "project:govern" }],
		},
		project_manager: { scope: "project", rules: [...MANAGE] },
		project_auditor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:govern" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

const memberRoles = {
	manager: "project_manager",
	auditor: "project_auditor",
	viewer: "project_viewer",
} as const;
const management = {
	members: "project:manage_members",
	invitations: "project:manage_invitations",
	ownership: "project:transfer_ownership",
} as const;
const actions = {
	read: "project:read",
	manage_members: "project:manage_members",
	manage_invitations: "project:manage_invitations",
	transfer_ownership: "project:transfer_ownership",
} as const;
const tokens = () =>
	createHmacInvitationTokens("rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb");

function attached(tenant: { readonly governance?: GovernedSharing }) {
	const governance = tenant.governance;
	if (!governance) throw new Error("governance was not attached");
	return governance;
}

suite("postgres governance listRequests", () => {
	test("PostgreSQL listRequests: admission, eligibility and per-request visibility in one transaction", async () => {
		const url = postgresTestUrl;
		if (!url) throw new Error("postgres suite ran without a url");
		const schema = `l${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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
				`CREATE TABLE ${member} (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))`,
			);
			await executor.query(
				`CREATE TABLE ${project} (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id))`,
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
			for (const id of [owner.id, carol.id, auditor.id, inspector.id, viewer.id])
				await executor.query(`INSERT INTO ${member} (organization_id, user_id) VALUES ($1, $2)`, [
					"w",
					id,
				]);
			for (const id of PROJECTS)
				await executor.query(
					`INSERT INTO ${project} (workspace_id, id, version, visibility) VALUES ($1, $2, 'v1', 'private')`,
					["w", id],
				);
			const store = createPostgresPolicyStore({ executor, schema });
			const document = JSON.stringify(policy);
			const digest = `sha256:${createHash("sha256").update(document).digest("hex")}`;
			await store.saveVersion({
				version: { digest, document, createdAt: at, createdBy: owner },
				audit: { id: "save-list-1", action: "policy.version_saved", actor: owner, occurredAt: at },
			});
			const pointer = await store.readActivePointer();
			const activated = await store.activate({
				digest,
				expectedGeneration: pointer.generation,
				activatedAt: at,
				activatedBy: owner,
				audit: { id: "activate-list-1", action: "policy.activated", actor: owner, occurredAt: at },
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
					resources: {
						project: {
							memberRoles,
							ownershipRole: "project_owner",
							actions,
							management,
							adapter: seed,
						},
					},
				}),
				identity,
				invitationTokens: tokens(),
			}).forTenant({ tenantId: "w", actor: owner });
			for (const id of PROJECTS)
				expect(
					await seed.initializeResource({
						tenantId: "w",
						resourceId: id,
						owner,
						actor: owner,
						occurredAt: at,
					}),
				).toBe("applied");
			for (const [subject, role, id] of [
				[carol, "manager", "p1"],
				[auditor, "auditor", "p1"],
				...PROJECTS.map((id) => [inspector, "auditor", id] as const),
			] as const)
				expect(
					await seeded.execute({
						kind: "grantRole",
						resource: { type: "project", id },
						subject,
						role,
						idempotencyKey: `seed-${subject.id}-${id}`,
					}),
				).toMatchObject({ ok: true, code: "APPLIED" });

			let epoch: string = "epoch-1";
			const governed = createPostgresGovernanceAttachment({
				schema,
				evidenceSources: { identity: "none", groups: "none" },
				executor,
				tablePrefix: "gov",
				requestTtlMs: 3_600_000,
				restoreEpoch: () => epoch,
				governingRule: () => ({
					policyRevision: "1",
					tenantRoleRevision: "0",
					governanceRuleId: "rule-1",
					governanceRuleRevision: "rev-1",
					threshold: 2,
				}),
				binding,
				eligibility,
				policyFence,
				policyStore: store,
				policy,
				sharing: {
					resourceType: "project",
					memberRoles,
					ownershipRole: "project_owner",
					management: { members: management.members, ownership: management.ownership },
				},
			});
			const build = (governanceInspect: "project:govern" | undefined) =>
				createSharing({
					definition: defineSharing({
						policy,
						resources: {
							project: {
								memberRoles,
								ownershipRole: "project_owner",
								actions,
								management: { ...management, ...(governanceInspect ? { governanceInspect } : {}) },
								adapter: createPostgresSharingAdapter({
									executor,
									resource,
									...governed.adapterOptions,
								}),
							},
						},
					}),
					identity,
					invitationTokens: tokens(),
					listingCursorKey: generateListingCursorKey(),
					governance: governed.attachment,
				});
			const sharing = build("project:govern");
			const as = (actor: { readonly type: string; readonly id: string }) =>
				attached(sharing.forTenant({ tenantId: "w", actor }));
			const ids = governanceRequestIds("w", owner);
			const incarnation = async (id: string) =>
				(
					await executor.query<{ incarnation_id: string }>(
						`SELECT incarnation_id FROM ${quoteIdentifier([schema, "project_rolebook_owner"])} WHERE tenant_id = $1 AND resource_id = $2`,
						["w", id],
					)
				).rows[0]?.incarnation_id ?? "";
			for (const id of PROJECTS)
				expect(
					await as(owner).request({
						requestId: ids(id),
						resource: { type: "project", id, incarnation: await incarnation(id) },
						target: viewer,
						kind: "grantRole",
						role: "viewer",
						expiresAt: null,
						prior: { kind: "absent" },
					}),
				).toEqual({ status: "PENDING" });
			const listed = async (actor: { readonly type: string; readonly id: string }, s = sharing) => {
				const page = await attached(s.forTenant({ tenantId: "w", actor })).listRequests();
				if (page.status !== "OK") return page;
				return page.items.map((item) => `${item.resource.id}:${item.status}`).sort();
			};

			// The requester sees both of its requests, with the stored creation instant.
			expect(await listed(owner)).toEqual(ALL);
			const ownerPage = await as(owner).listRequests({ limit: 1 });
			if (ownerPage.status !== "OK" || ownerPage.nextCursor === null) throw new Error("cursor");
			const first = ownerPage.items[0];
			expect(first?.requester).toEqual(owner);
			expect(first?.threshold).toBe(2);
			expect(first?.approvalCount).toBe(0);
			// The deadline is the authority clock plus the lifetime; the row's creation instant is read
			// in the same transaction, never after the deadline.
			expect((first?.expiresAt ?? 0) - (first?.createdAt ?? 0)).toBeGreaterThan(3_599_000);
			expect((first?.expiresAt ?? 0) - (first?.createdAt ?? 0)).toBeLessThanOrEqual(3_600_000);
			expect(ownerPage.nextCursor.includes(first?.requestId ?? "x")).toBe(false);
			await expect(as(carol).listRequests({ cursor: ownerPage.nextCursor })).rejects.toBeInstanceOf(
				InvalidCursorError,
			);

			// A prospective approver (manager, no govern permission) gets no existence oracle.
			expect(await listed(carol)).toEqual([]);
			// The explicit governanceInspect grant reveals the resources Core allows: auditor on p1 only.
			expect(await listed(auditor)).toEqual(["p1:PENDING"]);
			// Without governanceInspect configured, the auditor's govern permission grants nothing.
			expect(await listed(auditor, build(undefined))).toEqual([]);
			// A tenant member with no role, and a non-member, see nothing.
			expect(await listed(viewer)).toEqual([]);
			expect(await listed(guest)).toEqual([]);
			// Five resources in one listing: inspection reads each from this transaction's snapshot
			// without locking, so it never exhausts the lock-restart bound. The inspector sees all five;
			// a prospective approver and a plain member get an empty page, never UNAVAILABLE.
			expect(await listed(inspector)).toEqual(ALL);
			for (const actor of [carol, viewer])
				expect(await as(actor).listRequests()).toEqual({
					status: "OK",
					items: [],
					nextCursor: null,
					exhausted: true,
				});

			// An approval makes carol an approver of record.
			expect(await as(carol).approve(ids("p1"))).toEqual({ status: "PENDING" });
			expect(await listed(carol)).toEqual(["p1:PENDING"]);
			const approved = await as(owner).listRequests({ resource: { type: "project", id: "p1" } });
			expect(approved.status === "OK" && approved.items[0]?.approvalCount).toBe(1);

			// Status filtering after authorization.
			expect(await as(owner).listRequests({ status: ["APPLIED"] })).toEqual({
				status: "OK",
				items: [],
				nextCursor: null,
				exhausted: true,
			});

			// Removed from the tenant: approver and requester history never bypass eligibility.
			await executor.query(
				`DELETE FROM ${member} WHERE organization_id = 'w' AND user_id IN ($1, $2)`,
				[carol.id, owner.id],
			);
			expect(await as(carol).listRequests()).toEqual({
				status: "OK",
				items: [],
				nextCursor: null,
				exhausted: true,
			});
			expect(await as(owner).listRequests()).toEqual({
				status: "OK",
				items: [],
				nextCursor: null,
				exhausted: true,
			});
			await executor.query(
				`INSERT INTO ${member} (organization_id, user_id) VALUES ('w', $1), ('w', $2)`,
				[carol.id, owner.id],
			);
			expect(await listed(owner)).toEqual(ALL);

			// Restore pending or unavailable: UNAVAILABLE before any request row is read.
			for (const value of ["pending", "unavailable"]) {
				epoch = value;
				expect(await as(owner).listRequests()).toEqual({ status: "UNAVAILABLE" });
			}
			epoch = "epoch-1";
			expect(await listed(owner)).toEqual(ALL);
		} finally {
			await executor
				.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`)
				.catch(() => undefined);
			await pool.end();
		}
	});
});
