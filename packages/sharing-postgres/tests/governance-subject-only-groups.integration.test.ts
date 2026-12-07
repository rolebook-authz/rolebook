/**
 * PostgreSQL mirror of the SQLite subject-only suite: with `evidenceSources.groups: "none"`
 * governance cannot see a party's teams, so where a team holds a role on the resource no party can
 * be confirmed, and its approval answers as for an unknown request; resources the team row does not
 * reach keep working (ROLEBOOK-94, ROLEBOOK-109). Skips when ROLEBOOK_POSTGRES_TEST_URL is absent.
 * This file does not print that URL.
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
	type PostgresGovernanceSharingConfig,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const; // manager on PROJECT p1 only
const dan = { type: "user", id: "dan" } as const; // manager on project p1, but his team is denied
const viewer = { type: "user", id: "viewer" } as const; // eligible tenant member, no memberships
const docuser = { type: "user", id: "docuser" } as const;
const team = { type: "team", id: "t1" } as const;
const crew = { type: "team", id: "t2" } as const; // holds no role anywhere
const dora = { type: "user", id: "dora" } as const; // manager of document d1 only
const eve = { type: "user", id: "eve" } as const; // eligible, no authority anywhere
const leaver = { type: "user", id: "leaver" } as const; // leaves the tenant
const people = [owner, carol, dan, viewer, docuser, team, crew, dora, eve, leaver];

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

const policy = definePolicy({
	resources: {
		project: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
		document: {
			parent: "project",
			actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: { scope: "project", rules: projectAllows },
		// A project role may carry rules for the descendant type; flat sharing never applies them
		// to a document because flat sharing projects only the document's own memberships.
		project_manager: { scope: "project", rules: [...projectAllows, ...documentAllows] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:manage_members" }],
		},
		document_owner: { scope: "document", rules: documentAllows },
		document_manager: { scope: "document", rules: documentAllows },
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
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

// Flat teams: dan belongs to team t1 (as `withTeams()` would report). No nested group graph.
const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
			...(input.subject.id === "dan" ? { groups: [team] } : {}),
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
const documentDescriptor = (schema: string): PostgresResourceDescriptor => ({
	resourceType: "document",
	table: [schema, "document"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource(
			{ type: "document", id: String(row.id) },
			[{ type: "project", id: String(row.project_id) }],
			{ visibility: String(row.visibility) },
		),
});

const rule = {
	policyRevision: "9",
	tenantRoleRevision: "9",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};

const suite = postgresTestUrl ? describe : describe.skip;

suite("postgres subject-only governance", () => {
	test("a team row on the resource leaves subject-only governance unable to count anyone there", async () => {
		const url = postgresTestUrl;
		if (!url) throw new Error("postgres suite ran without a url");
		const schema = `s${randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const pool = new Pool({
			connectionString: url,
			max: 2,
			idleTimeoutMillis: 1_000,
			connectionTimeoutMillis: 10_000,
			options: `-c search_path=${schema}`,
		});
		const executor = createPgExecutor(pool);
		const memberTable = quoteIdentifier([schema, "member"]);
		const project = projectDescriptor(schema);
		const document = documentDescriptor(schema);
		const out: Record<string, unknown> = {};
		try {
			await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
			await executor.query(`CREATE TABLE ${memberTable} (
	organization_id text NOT NULL,
	user_id text NOT NULL,
	PRIMARY KEY (organization_id, user_id)
)`);
			await executor.query(`CREATE TABLE ${quoteIdentifier([schema, "project"])} (
	workspace_id text NOT NULL,
	id text NOT NULL,
	version text NOT NULL,
	visibility text NOT NULL,
	PRIMARY KEY (workspace_id, id)
)`);
			await executor.query(`CREATE TABLE ${quoteIdentifier([schema, "document"])} (
	workspace_id text NOT NULL,
	id text NOT NULL,
	version text NOT NULL,
	visibility text NOT NULL,
	project_id text NOT NULL,
	PRIMARY KEY (workspace_id, id)
)`);
			for (const migration of createResourceSharingMigrations(project))
				await executor.query(migration.sql);
			for (const migration of createResourceSharingMigrations(document))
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
				`INSERT INTO ${quoteIdentifier([schema, "project"])} (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)`,
				["w", "p1", "v1", "private"],
			);
			await executor.query(
				`INSERT INTO ${quoteIdentifier([schema, "document"])} (workspace_id, id, version, visibility, project_id) VALUES ($1, $2, $3, $4, $5)`,
				["w", "d1", "v1", "private", "p1"],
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
			// Eligibility: any subject listed in `member` (users and the team id) is tenant-eligible.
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
			const binding = { executor, policyFence, identity };
			const tokens = createHmacInvitationTokens(
				"rbk1_nnp4djeOc3My1vODidzdtgClbzPdLw1rj9vAlrAg7PE1GnqQb",
			);
			// ---- seed through plain (ungoverned) adapters ----
			const seedProject = createPostgresSharingAdapter({
				executor,
				resource: project,
				lockEligibleSubjects: eligibility,
			});
			const seedDocument = createPostgresSharingAdapter({
				executor,
				resource: document,
				lockEligibleSubjects: eligibility,
			});
			const plain = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: { ...projectSharing, adapter: seedProject },
						document: { ...documentSharing, adapter: seedDocument },
					},
				}),
				identity,
				invitationTokens: tokens,
			});
			const seeded = plain.forTenant({ tenantId: "w", actor: owner });
			for (const [adapter, id] of [
				[seedProject, "p1"],
				[seedDocument, "d1"],
			] as const)
				await adapter.initializeResource({
					tenantId: "w",
					resourceId: id,
					owner,
					actor: owner,
					occurredAt: at,
				});
			const grant = async (
				subject: { type: string; id: string },
				role: "manager" | "viewer" | "blocked",
				key: string,
			) =>
				seeded.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject,
					role,
					idempotencyKey: key,
				});
			out.seedCarolProjectManager = await grant(carol, "manager", "seed-carol");
			out.seedDanProjectManager = await grant(dan, "manager", "seed-dan");
			out.seedTeamDenied = await grant(team, "blocked", "seed-team");
			out.seedDoraDocumentManager = await seeded.execute({
				kind: "grantRole",
				resource: { type: "document", id: "d1" },
				subject: dora,
				role: "manager",
				idempotencyKey: "seed-dora",
			});

			// ---- baseline: what the FLAT direct path says about the same actors ----
			const plainCarol = plain.forTenant({ tenantId: "w", actor: carol });
			const plainDan = plain.forTenant({ tenantId: "w", actor: dan });
			out.direct_carol_authorize_document_manage_members = await plainCarol.authorize({
				resource: { type: "document", id: "d1" },
				action: "manage_members",
			});
			out.direct_carol_grant_on_document = await plainCarol.execute({
				kind: "grantRole",
				resource: { type: "document", id: "d1" },
				subject: docuser,
				role: "viewer",
				idempotencyKey: "direct-carol-doc",
			});
			out.direct_dan_authorize_project_manage_members = await plainDan.authorize({
				resource: { type: "project", id: "p1" },
				action: "manage_members",
			});
			out.direct_dan_grant_on_project = await plainDan.execute({
				kind: "grantRole",
				resource: { type: "project", id: "p1" },
				subject: docuser,
				role: "viewer",
				idempotencyKey: "direct-dan-proj",
			});

			// ---- governed instances (both types on one binding) ----
			const attach = (sharing: PostgresGovernanceSharingConfig) =>
				createPostgresGovernanceAttachment({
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
					sharing,
				});
			const projectGate = attach({
				resourceType: "project",
				memberRoles: projectSharing.memberRoles,
				ownershipRole: "project_owner",
				management: {
					members: projectSharing.management.members,
					ownership: projectSharing.management.ownership,
				},
			});
			const documentGate = attach({
				resourceType: "document",
				memberRoles: documentSharing.memberRoles,
				ownershipRole: "document_owner",
				management: {
					members: documentSharing.management.members,
					ownership: documentSharing.management.ownership,
				},
			});
			const projects = createSharing({
				definition: defineSharing({
					policy,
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
					policy,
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
			const gov = (instance: typeof documents, actor: { type: string; id: string }) => {
				const g = instance.forTenant({ tenantId: "w", actor }).governance;
				if (!g) throw new Error("no governance");
				return g;
			};
			const incarnation = async (table: string, id: string) =>
				String(
					(
						await executor.query(
							`SELECT incarnation_id FROM ${quoteIdentifier([schema, table])} WHERE tenant_id = $1 AND resource_id = $2`,
							["w", id],
						)
					).rows[0]?.incarnation_id,
				);
			const docIncarnation = await incarnation("document_rolebook_owner", "d1");
			const projIncarnation = await incarnation("project_rolebook_owner", "p1");
			const members = async (table: string, id: string) =>
				(
					await executor.query(
						`SELECT subject_id, role FROM ${quoteIdentifier([schema, table])} WHERE tenant_id = $1 AND resource_id = $2 ORDER BY subject_id`,
						["w", id],
					)
				).rows;

			for (const seed of [
				out.seedCarolProjectManager,
				out.seedDanProjectManager,
				out.seedTeamDenied,
				out.seedDoraDocumentManager,
			])
				expect(seed).toMatchObject({ ok: true, code: "APPLIED" });
			// Dan manages p1 directly, but his team t1 holds a deny on managing members: the direct
			// path refuses him because of that team.
			expect(out.direct_dan_authorize_project_manage_members).toMatchObject({
				allowed: false,
				decision: { code: "EXPLICIT_DENY" },
			});
			expect(out.direct_dan_grant_on_project).toMatchObject({ ok: false, code: "FORBIDDEN" });

			const request = async (
				instance: typeof projects,
				type: "project" | "document",
				id: string,
				incarnationId: string,
				target: { type: string; id: string },
			) => {
				const requestId = createGovernanceRequestId({ tenantId: "w", actor: viewer });
				expect(
					await gov(instance, viewer).request({
						requestId,
						resource: { type, id, incarnation: incarnationId },
						target,
						kind: "grantRole",
						role: "viewer",
						expiresAt: null,
						prior: { kind: "absent" },
					}),
				).toEqual({ status: "PENDING" });
				return requestId;
			};

			// p1 has a deny-carrying team row. Subject-only evidence cannot tell whether a manager is in
			// that team, so a manager who would otherwise qualify is not counted.
			const onP1 = await request(projects, "project", "p1", projIncarnation, docuser);
			// Their answer is the same as for an unknown request: whether they may act cannot be
			// established, and a distinct answer would reveal that the request exists.
			expect(await gov(projects, dan).approve(onP1)).toEqual({ status: "UNKNOWN_REQUEST" });
			expect(await gov(projects, carol).approve(onP1)).toEqual({ status: "UNKNOWN_REQUEST" });
			expect(await gov(projects, carol).reject(onP1)).toEqual({ status: "UNKNOWN_REQUEST" });
			expect(await gov(projects, viewer).apply(onP1)).toEqual({ status: "PENDING" });
			expect(
				(await members("project_rolebook_member", "p1")).some(
					(row) => (row as { subject_id?: unknown }).subject_id === "docuser",
				),
			).toBe(false);

			// An outsider without authority still cannot tell a real request from an unknown one.
			const unknown = createGovernanceRequestId({ tenantId: "w", actor: viewer });
			expect(await gov(projects, eve).approve(onP1)).toEqual({ status: "UNKNOWN_REQUEST" });
			expect(await gov(projects, eve).approve(unknown)).toEqual({ status: "UNKNOWN_REQUEST" });

			// A terminal refusal is still final: a grant to someone who left the tenant is refused, not
			// left open as unavailable.
			const toLeaver = await request(projects, "project", "p1", projIncarnation, leaver);
			await executor.query(
				`DELETE FROM ${memberTable} WHERE organization_id = $1 AND user_id = $2`,
				["w", leaver.id],
			);
			expect(await gov(projects, viewer).apply(toLeaver)).toEqual({ status: "REFUSED" });

			// The team row sits on the parent project, which does not pass memberships down to its
			// documents: it cannot bind anyone on d1, so a document manager's approval counts.
			const onD1 = await request(documents, "document", "d1", docIncarnation, docuser);
			expect(await gov(documents, dora).approve(onD1)).toEqual({ status: "PENDING" });
			expect(await gov(documents, viewer).apply(onD1)).toEqual({ status: "APPLIED" });

			// A grant to a team on d1, where no team row reaches (ROLEBOOK-107). Without a bound group graph
			// nobody's membership of that team can be seen, so no approver can be shown independent of it and
			// the request cannot seal. A caller with no standing must still not learn that it exists: every
			// command answers exactly as for an unknown request.
			const toCrew = await request(documents, "document", "d1", docIncarnation, crew);
			const unknownCrew = createGovernanceRequestId({ tenantId: "w", actor: viewer });
			const verbs = ["approve", "reject", "resolve", "cancel", "apply"] as const;
			// Eve holds nothing; Carol manages the parent project, whose roles flat sharing never applies to
			// a document; Dan's team is denied on p1 only.
			for (const outsider of [eve, carol, dan])
				for (const verb of verbs) {
					const real = await gov(documents, outsider)[verb](toCrew);
					const unknown = await gov(documents, outsider)[verb](unknownCrew);
					expect({ outsider: outsider.id, verb, real }).toEqual({
						outsider: outsider.id,
						verb,
						real: unknown,
					});
					expect(real).toEqual({ status: "UNKNOWN_REQUEST" });
				}
			// Dora manages d1: she would count but for the unseen team, so she gets the accurate answer, and
			// nothing is recorded or applied.
			expect(await gov(documents, dora).approve(toCrew)).toEqual({ status: "UNAVAILABLE" });
			expect(await gov(documents, dora).reject(toCrew)).toEqual({ status: "UNAVAILABLE" });
			expect(await gov(documents, viewer).apply(toCrew)).toEqual({ status: "UNAVAILABLE" });
			expect(
				(await members("document_rolebook_member", "d1")).some(
					(row) => (row as { subject_id?: unknown }).subject_id === crew.id,
				),
			).toBe(false);
		} finally {
			try {
				await executor.query(`DROP SCHEMA ${quoteIdentifier(schema)} CASCADE`);
			} finally {
				await pool.end();
			}
		}
	}, 120_000);
});
