/**
 * PostgreSQL twin of the SQLite suite (ROLEBOOK-95): the post-lock recheck reads every closure
 * fresh. A group membership that appears after the plan was discovered, here from inside the
 * eligibility callback, grows the closure past the locked plan: the attempt restarts with the union
 * locked first, and the new team's deny is enforced. Skips when ROLEBOOK_POSTGRES_TEST_URL is
 * absent. This file does not print that URL.
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createGovernanceRequestId,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import {
	applyGroupGraphActivation,
	applyGroupGraphLink,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Client, Pool } from "pg";
import type { PostgresEligibilityFence } from "../src/eligibility.js";
import { createPostgresGovernanceAttachment } from "../src/governance-attachment.js";
import { applyPostgresGovernanceMigrations } from "../src/governance-migrations.js";
import type { PostgresGroupGraphOption } from "../src/group-graph-fence.js";
import { postgresGroupGraphProfile, postgresGroupGraphStore } from "../src/group-graph-sql.js";
import { hierarchyControlTables } from "../src/hierarchy-profile.js";
import {
	createHierarchyControlMigrations,
	postgresHierarchySession,
} from "../src/hierarchy-store.js";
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
import type { PgPoolSource } from "../src/pg-executor.js";
import { commitWhileWorkWaits } from "./membership-lock-race.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const; // manager on p1, the approver
const viewer = { type: "user", id: "viewer" } as const; // requester
const crew = { type: "team", id: "crew" } as const; // denied managing p1's members
const DESCRIPTOR = `sha256:${"ce".repeat(32)}`;
const CONTROL = {
	bootstrapType: "tenant_admin",
	bootstrapId: "admin",
	bootstrapIncarnation: "1",
	policyStoreId: "store",
	controlBindingId: "control-binding",
	normalBindingId: "graph-binding",
	configurationId: DESCRIPTOR,
};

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
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:manage_members" }],
		},
	},
});
const projectSharing = {
	memberRoles: { manager: "project_manager", viewer: "project_viewer", blocked: "project_blocked" },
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
const rule = {
	policyRevision: "9",
	tenantRoleRevision: "9",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};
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

/** Count the transactions begun on `pool`. */
function countingPool(pool: Pool, begun: { count: number }): PgPoolSource {
	return {
		async connect() {
			const client = await pool.connect();
			return {
				async query(sql: string, values?: unknown[]) {
					if (/^\s*begin/i.test(sql)) begun.count += 1;
					const result = await client.query(sql, values);
					return { rows: result.rows, rowCount: result.rowCount, command: result.command };
				},
				release: (error?: Error | boolean) => client.release(error),
			};
		},
	};
}

suite("postgres governance narrowed projection closures", () => {
	test("a group membership added after discovery restarts the seal and its deny is enforced", async () => {
		const url = postgresTestUrl;
		if (!url) throw new Error("postgres suite ran without a url");
		const schema = `c${randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const pool = new Pool({
			connectionString: url,
			max: 2,
			idleTimeoutMillis: 1_000,
			connectionTimeoutMillis: 10_000,
			options: `-c search_path=${schema}`,
		});
		const begun = { count: 0 };
		const executor = createPgExecutor(countingPool(pool, begun));
		const q = (name: string) => quoteIdentifier([schema, name]);
		const project: PostgresResourceDescriptor = {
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
		try {
			await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
			await executor.query(
				`CREATE TABLE ${q("member")} (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))`,
			);
			await executor.query(
				`CREATE TABLE ${q("project")} (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id))`,
			);
			await executor.query(
				`CREATE TABLE ${q("gov_direct_group")} (tenant_id text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, group_type text NOT NULL, group_id text NOT NULL)`,
			);
			await executor.query(
				`CREATE TABLE ${q("team_member")} (team_id text NOT NULL, user_id text NOT NULL)`,
			);
			await executor.query(
				`CREATE TABLE ${q("gov_identity_assignment")} (tenant_id text NOT NULL, subject_type text NOT NULL, subject_id text NOT NULL, role text NOT NULL, scope_type text NOT NULL, scope_id text NOT NULL, applies_to text NOT NULL)`,
			);
			for (const migration of createResourceSharingMigrations(project))
				await executor.query(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
			await withSerializableRetry(executor, async (tx) => {
				await applyPostgresGovernanceMigrations(tx, { schema, tablePrefix: "gov" });
			});
			const profile = { schema, prefix: "ggraph" };
			for (const migration of createHierarchyControlMigrations(profile))
				await executor.query(migration.sql);
			for (const id of [owner.id, carol.id, viewer.id, "t1", "t2", "t3", "t4", crew.id])
				await executor.query(
					`INSERT INTO ${q("member")} (organization_id, user_id) VALUES ('w', $1)`,
					[id],
				);
			await executor.query(
				`INSERT INTO ${q("project")} (workspace_id, id, version, visibility) VALUES ('w', 'p1', 'v1', 'private')`,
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
			// An active group graph that knows the team; carol is not in it yet.
			const tables = hierarchyControlTables(profile);
			await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
				await postgresHierarchySession(tx, tables).ensureBarrier("w", "exclusive");
				const graphProfile = postgresGroupGraphProfile(tables, "w", "team", "registry_incarnation");
				if (!graphProfile) throw new Error("graph profile unavailable");
				const graphStore = postgresGroupGraphStore(tx, tables, graphProfile);
				const held = (action: "activate" | "link", barrier: "shared" | "exclusive" = "shared") =>
					Object.freeze({ barrier, graph: "exclusive" as const, authorizedAction: action });
				const graphActivated = await applyGroupGraphActivation(
					{ store: graphStore, profile: graphProfile, held: held("activate", "exclusive") },
					{ bootstrapDescriptor: DESCRIPTOR, control: CONTROL },
				);
				if (graphActivated.status !== "applied") throw new Error(JSON.stringify(graphActivated));
				const linked = await applyGroupGraphLink(
					{
						store: graphStore,
						profile: graphProfile,
						held: held("link"),
						registry: {
							async readEndpoint(group: { type: string; id: string }) {
								return group.type === "team" && ["crew", "root"].includes(group.id)
									? { present: true as const, incarnation: "1" }
									: { present: false as const };
							},
						},
					},
					crew,
					{ type: "team", id: "root" },
				);
				if (linked.status !== "applied") throw new Error(JSON.stringify(linked));
			});
			type Tx = { query: (sql: string, values?: unknown[]) => Promise<unknown> };
			const hook: { onTarget: ((tx: Tx) => Promise<void>) | undefined } = { onTarget: undefined };
			const eligibility: PostgresEligibilityFence = async (input) => {
				const first = input.subjects[0];
				if (hook.onTarget && input.subjects.length === 1 && first?.id.startsWith("t"))
					await hook.onTarget(input.executor as never);
				for (const subject of input.subjects) {
					const result = await input.executor.query(
						`SELECT user_id FROM ${q("member")} WHERE organization_id = $1 AND user_id = $2`,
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
			const seedAdapter = createPostgresSharingAdapter({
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
			for (const [subject, role] of [
				[carol, "manager"],
				[crew, "blocked"],
			] as const)
				expect(
					await plain.execute({
						kind: "grantRole",
						resource: { type: "project", id: "p1" },
						subject,
						role,
						idempotencyKey: `seed-${subject.id}`,
					}),
				).toMatchObject({ ok: true, code: "APPLIED" });
			const openGovernance = (groupGraph?: PostgresGroupGraphOption) => {
				const gate = createPostgresGovernanceAttachment({
					identityAssignmentTable: "gov_identity_assignment",
					groupGraph: {
						tables,
						teamType: "team",
						identityStability: "registry_incarnation",
						directTable: "gov_direct_group",
					},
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
									...(groupGraph ? { groupGraph } : {}),
								}),
							},
						},
					}),
					identity,
					invitationTokens: tokens,
					governance: gate.attachment,
				});
				const as = (actor: { type: string; id: string }) => {
					const g = governed.forTenant({ tenantId: "w", actor }).governance;
					if (!g) throw new Error("no governance");
					return g;
				};
				return Object.assign(as, { attachment: gate.attachment });
			};
			let gov = openGovernance();
			const incarnation = String(
				(
					await executor.query(
						`SELECT incarnation_id FROM ${q("project_rolebook_owner")} WHERE tenant_id = $1 AND resource_id = $2`,
						["w", "p1"],
					)
				).rows[0]?.incarnation_id,
			);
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
			const roleOf = async (subjectId: string) =>
				(
					(
						await executor.query(
							`SELECT role FROM ${q("project_rolebook_member")} WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3`,
							["w", "p1", subjectId],
						)
					).rows[0] as { role?: unknown } | undefined
				)?.role;

			// Control: outside the team, carol's approval seals.
			const control = await ask("t2");
			expect(await gov(carol).approve(control)).toEqual({ status: "PENDING" });
			expect(await gov(viewer).apply(control)).toEqual({ status: "APPLIED" });
			expect(await roleOf("t2")).toBe("viewer");

			// Each attempt discovers carol's closure without the team, and then, inside the seal facts
			// after the lock, carol joins it. The first attempt restarts; the second locks the union up
			// front and sees the team's deny, so her approval no longer counts.
			const requestId = await ask("t1");
			expect(await gov(carol).approve(requestId)).toEqual({ status: "PENDING" });
			let joined = 0;
			hook.onTarget = async (tx) => {
				joined += 1;
				await tx.query(
					`INSERT INTO ${q("gov_direct_group")} (tenant_id, subject_type, subject_id, group_type, group_id) SELECT 'w', 'user', $1, 'team', $2 WHERE NOT EXISTS (SELECT 1 FROM ${q("gov_direct_group")} WHERE subject_id = $1)`,
					[carol.id, crew.id],
				);
			};
			begun.count = 0;
			expect(await gov(viewer).apply(requestId)).toEqual({ status: "PENDING" });
			expect(begun.count).toBe(2);
			expect(joined).toBe(2);
			expect(await roleOf("t1")).toBeUndefined();

			// Governance reads direct teams from its own table, so it locks that table itself: a team
			// joined while the approval or the apply waits is in the snapshot carol is judged from.
			hook.onTarget = undefined;
			const leave = () => executor.query(`DELETE FROM ${q("gov_direct_group")}`);
			const join = `INSERT INTO ${q("gov_direct_group")} VALUES ('w', 'user', '${carol.id}', 'team', '${crew.id}')`;
			const raced = (table: string, change: string, work: () => Promise<unknown>) =>
				commitWhileWorkWaits(q(table), change, work);
			await leave();
			const waited = await ask("t3");
			expect(await raced("gov_direct_group", join, () => gov(carol).approve(waited))).toEqual({
				status: "fulfilled",
				value: { status: "UNKNOWN_REQUEST" },
			});
			await leave();
			expect(await gov(carol).approve(waited)).toEqual({ status: "PENDING" });
			expect(await raced("gov_direct_group", join, () => gov(viewer).apply(waited))).toEqual({
				status: "fulfilled",
				value: { status: "PENDING" },
			});
			expect(await roleOf("t3")).toBeUndefined();
			await leave();

			// A listing never commits, so it does not wait for an uncommitted team change.
			const elsewhere = join.replace("'w'", "'another-tenant'");
			const other = new Client({ connectionString: url });
			await other.connect();
			let listing: Promise<unknown> | undefined;
			try {
				await other.query("BEGIN");
				await other.query(elsewhere);
				const list = gov(viewer).listRequests();
				listing = list;
				const listed = await Promise.race([list, Bun.sleep(3_000).then(() => "blocked" as const)]);
				expect(listed).toMatchObject({ status: "OK" });
				expect(listed !== "blocked" && listed.status === "OK" && listed.items.length).toBe(3);
			} finally {
				await other.query("ROLLBACK");
				// A listing that did wait has to end before the schema is dropped: the drop would
				// deadlock with it and replace the failed expectation above.
				await listing?.catch(() => undefined);
				await other.end();
			}
			expect(await raced("gov_direct_group", elsewhere, () => gov(carol).approve(waited))).toEqual({
				status: "fulfilled",
				value: { status: "PENDING" },
			});
			await expect(
				gov.attachment.run(
					{ tenantId: "w", actor: viewer },
					async () => ({ commit: true, result: "committed" }),
					{ readOnly: true },
				),
			).rejects.toThrow("A read-only governance run cannot commit");

			// The sharing adapter may read teams from a table of its own. Governance locks that one
			// first, then its direct table, so a writer that changes both in that order cannot deadlock.
			gov = openGovernance({
				teamType: "team",
				identityStability: "registry_incarnation",
				directory: {
					async lockMembership({ executor: tx }) {
						await tx.query(`LOCK TABLE ${q("team_member")} IN SHARE MODE`);
					},
					async readDirectTeams({ executor: tx, subject }) {
						const { rows } = await tx.query<{ team_id: string }>(
							`SELECT team_id FROM ${q("team_member")} WHERE user_id = $1`,
							[subject.id],
						);
						return rows.map((row) => ({ type: "team", id: row.team_id }));
					},
					async readEndpoint() {
						return { present: true, incarnation: "1" };
					},
				},
			});
			const separate = await ask("t4");
			const joinBoth = `INSERT INTO ${q("team_member")} VALUES ('${crew.id}', '${carol.id}'); ${join}`;
			for (const [table, change] of [
				["gov_direct_group", join],
				["team_member", joinBoth],
			] as const) {
				expect(await raced(table, change, () => gov(carol).approve(separate))).toEqual({
					status: "fulfilled",
					value: { status: "UNKNOWN_REQUEST" },
				});
				await leave();
			}
			await executor.query(`DELETE FROM ${q("team_member")}`);
			expect(await gov(carol).approve(separate)).toEqual({ status: "PENDING" });
		} finally {
			try {
				await executor.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
			} finally {
				await pool.end();
			}
		}
	}, 120_000);
});
