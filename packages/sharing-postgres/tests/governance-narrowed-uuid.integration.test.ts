/**
 * ROLEBOOK-95 on PostgreSQL: the narrowed owner and member reads compare `resource_id` in each
 * table's own SQL type. Projects keyed by `uuid` and documents keyed by `text` share one binding;
 * a governed seal on either reads and locks both kinds of table and seals. Skips when
 * ROLEBOOK_POSTGRES_TEST_URL is absent. This file does not print that URL.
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

const suite = postgresTestUrl ? describe : describe.skip;
const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const; // manager on the project
const dora = { type: "user", id: "dora" } as const; // manager on the document
const viewer = { type: "user", id: "viewer" } as const; // requester
const people = [owner, carol, dora, viewer, { type: "user", id: "t1" }, { type: "user", id: "t2" }];
const projectId = randomUUID();

const actionNames = ["read", "manage_members", "manage_invitations", "transfer_ownership"] as const;
const allows = <Type extends "project" | "document">(type: Type) =>
	actionNames.map((action) => ({
		effect: "allow" as const,
		permission: `${type}:${action}` as `${Type}:${(typeof actionNames)[number]}`,
	}));
const actions = ["read", "manage_members", "manage_invitations", "transfer_ownership"] as const;
const policy = definePolicy({
	resources: {
		project: { actions: [...actions] },
		document: { parent: "project", actions: [...actions] },
	},
	roles: {
		project_owner: { scope: "project", rules: allows("project") },
		project_manager: { scope: "project", rules: allows("project") },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		document_owner: { scope: "document", rules: allows("document") },
		document_manager: { scope: "document", rules: allows("document") },
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});
const sharingOf = (type: "project" | "document") =>
	({
		memberRoles: { manager: `${type}_manager`, viewer: `${type}_viewer` },
		ownershipRole: `${type}_owner`,
		actions: {
			read: `${type}:read`,
			manage_members: `${type}:manage_members`,
			manage_invitations: `${type}:manage_invitations`,
			transfer_ownership: `${type}:transfer_ownership`,
		},
		management: {
			members: `${type}:manage_members`,
			invitations: `${type}:manage_invitations`,
			ownership: `${type}:transfer_ownership`,
		},
	}) as const;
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

suite("postgres governance narrowed projection with uuid resources", () => {
	test("uuid and text resource tables are each read in their own type", async () => {
		const url = postgresTestUrl;
		if (!url) throw new Error("postgres suite ran without a url");
		const schema = `u${randomUUID().replaceAll("-", "").slice(0, 12)}`;
		const pool = new Pool({
			connectionString: url,
			max: 2,
			idleTimeoutMillis: 1_000,
			connectionTimeoutMillis: 10_000,
			options: `-c search_path=${schema}`,
		});
		const executor = createPgExecutor(pool);
		const q = (name: string) => quoteIdentifier([schema, name]);
		const project: PostgresResourceDescriptor = {
			resourceType: "project",
			table: [schema, "project"],
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "project",
			resourceSqlType: "uuid",
			resourceFromRow: (row) =>
				trustedResource({ type: "project", id: String(row.id) }, [], {
					visibility: String(row.visibility),
				}),
		};
		const document: PostgresResourceDescriptor = {
			resourceType: "document",
			table: [schema, "document"],
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "document",
			resourceFromRow: (row) =>
				trustedResource(
					{ type: "document", id: String(row.id) },
					[{ type: "project", id: String(row.project_id) }],
					{ visibility: String(row.visibility) },
				),
		};
		try {
			await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
			await executor.query(
				`CREATE TABLE ${q("member")} (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))`,
			);
			await executor.query(
				`CREATE TABLE ${q("project")} (workspace_id text NOT NULL, id uuid NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id))`,
			);
			await executor.query(
				`CREATE TABLE ${q("document")} (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, project_id uuid NOT NULL, PRIMARY KEY (workspace_id, id))`,
			);
			await executor.query(`CREATE TABLE ${q("gov_identity_assignment")} (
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
			for (const migration of createResourceSharingMigrations(document))
				await executor.query(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
			await withSerializableRetry(executor, async (tx) => {
				await applyPostgresGovernanceMigrations(tx, { schema, tablePrefix: "gov" });
			});
			for (const person of people)
				await executor.query(
					`INSERT INTO ${q("member")} (organization_id, user_id) VALUES ($1, $2)`,
					["w", person.id],
				);
			await executor.query(
				`INSERT INTO ${q("project")} (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)`,
				["w", projectId, "v1", "private"],
			);
			await executor.query(
				`INSERT INTO ${q("document")} (workspace_id, id, version, visibility, project_id) VALUES ($1, $2, $3, $4, $5)`,
				["w", "d1", "v1", "private", projectId],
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
						`SELECT user_id FROM ${q("member")} WHERE organization_id = $1 AND user_id = $2`,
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
			const seeded = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: { ...sharingOf("project"), adapter: seedProject },
						document: { ...sharingOf("document"), adapter: seedDocument },
					},
				}),
				identity,
				invitationTokens: tokens,
			}).forTenant({ tenantId: "w", actor: owner });
			for (const [adapter, id] of [
				[seedProject, projectId],
				[seedDocument, "d1"],
			] as const)
				expect(
					await adapter.initializeResource({
						tenantId: "w",
						resourceId: id,
						owner,
						actor: owner,
						occurredAt: at,
					}),
				).toBe("applied");
			for (const [type, id, subject] of [
				["project", projectId, carol],
				["document", "d1", dora],
			] as const)
				expect(
					await seeded.execute({
						kind: "grantRole",
						resource: { type, id },
						subject,
						role: "manager",
						idempotencyKey: `seed-${subject.id}`,
					}),
				).toMatchObject({ ok: true, code: "APPLIED" });

			const attach = (sharing: PostgresGovernanceSharingConfig) =>
				createPostgresGovernanceAttachment({
					evidenceSources: { groups: "none" },
					identityAssignmentTable: "gov_identity_assignment",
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
			const gates = {
				project: attach({
					resourceType: "project",
					memberRoles: sharingOf("project").memberRoles,
					ownershipRole: "project_owner",
					management: {
						members: "project:manage_members",
						ownership: "project:transfer_ownership",
					},
				}),
				document: attach({
					resourceType: "document",
					memberRoles: sharingOf("document").memberRoles,
					ownershipRole: "document_owner",
					management: {
						members: "document:manage_members",
						ownership: "document:transfer_ownership",
					},
				}),
			};
			const governed = (type: "project" | "document") =>
				createSharing({
					definition: defineSharing({
						policy,
						resources: {
							[type]: {
								...sharingOf(type),
								adapter: createPostgresSharingAdapter({
									executor,
									resource: type === "project" ? project : document,
									...gates[type].adapterOptions,
								}),
							},
						},
					}),
					identity,
					invitationTokens: tokens,
					governance: gates[type].attachment,
				});
			const instances = { project: governed("project"), document: governed("document") };
			const gov = (type: "project" | "document", actor: { type: string; id: string }) => {
				const g = instances[type].forTenant({ tenantId: "w", actor }).governance;
				if (!g) throw new Error("no governance");
				return g;
			};
			const incarnation = async (type: "project" | "document", id: string) =>
				String(
					(
						await executor.query(
							`SELECT incarnation_id FROM ${q(`${type}_rolebook_owner`)} WHERE tenant_id = $1 AND resource_id = $2`,
							["w", id],
						)
					).rows[0]?.incarnation_id,
				);
			const roleOf = async (type: "project" | "document", id: string, subjectId: string) =>
				(
					(
						await executor.query(
							`SELECT role FROM ${q(`${type}_rolebook_member`)} WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3`,
							["w", id, subjectId],
						)
					).rows[0] as { role?: unknown } | undefined
				)?.role;

			// A project keyed by uuid: its own tables compare uuid ids, the document tables text.
			for (const [type, id, approver, target] of [
				["project", projectId, carol, "t1"],
				["document", "d1", dora, "t2"],
			] as const) {
				const requestId = createGovernanceRequestId({ tenantId: "w", actor: viewer });
				expect(
					await gov(type, viewer).request({
						requestId,
						resource: { type, id, incarnation: await incarnation(type, id) },
						target: { type: "user", id: target },
						kind: "grantRole",
						role: "viewer",
						expiresAt: null,
						prior: { kind: "absent" },
					}),
				).toEqual({ status: "PENDING" });
				expect({ type, approved: await gov(type, approver).approve(requestId) }).toEqual({
					type,
					approved: { status: "PENDING" },
				});
				expect({ type, applied: await gov(type, viewer).apply(requestId) }).toEqual({
					type,
					applied: { status: "APPLIED" },
				});
				expect(await roleOf(type, id, target)).toBe("viewer");
			}
		} finally {
			try {
				await executor.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
			} finally {
				await pool.end();
			}
		}
	}, 120_000);
});
