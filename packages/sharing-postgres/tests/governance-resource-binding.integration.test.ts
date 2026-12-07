/**
 * Two governed resource types share one binding. Each effect writes only its own rows.
 * A mismatched executor, fence, or gate fails at adapter construction.
 * Skips when ROLEBOOK_POSTGRES_TEST_URL is absent. This file does not print that URL.
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool } from "pg";
import { createPostgresGovernanceAttachment } from "../src/governance-attachment.js";
import { applyPostgresGovernanceMigrations } from "../src/governance-migrations.js";
import {
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresMembershipEligibilityFence,
	createPostgresPolicyFence,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	quoteIdentifier,
	withSerializableRetry,
} from "../src/index.js";
import { governanceExecutionKey, governanceRequestIds } from "./governance-request-fixture.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;

const at = new Date("2026-11-16T12:00:00.000Z");
const owner = { type: "user", id: "owner" } as const;
const carol = { type: "user", id: "carol" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const docuser = { type: "user", id: "docuser" } as const;
const people = [owner, carol, viewer, docuser];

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
		document: { actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"] },
	},
	roles: {
		project_owner: { scope: "project", rules: projectAllows },
		project_manager: { scope: "project", rules: projectAllows },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		document_owner: { scope: "document", rules: documentAllows },
		document_manager: { scope: "document", rules: documentAllows },
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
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

function descriptor(schema: string, type: "project" | "document") {
	return {
		resourceType: type,
		table: [schema, type] as [string, string],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: type,
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type, id: String(row.id) }, [], { visibility: String(row.visibility) }),
	} as const;
}

const rule = {
	policyRevision: "9",
	tenantRoleRevision: "9",
	governanceRuleId: "rule-1",
	governanceRuleRevision: "rev-1",
	threshold: 1,
};

suite("postgres resource binding", () => {
	test("one binding keeps each resource type on its own adapter", async () => {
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
		const otherPool = new Pool({
			connectionString: url,
			max: 1,
			idleTimeoutMillis: 1_000,
			connectionTimeoutMillis: 10_000,
		});
		const executor = createPgExecutor(pool);
		const other = createPgExecutor(otherPool);
		const project = descriptor(schema, "project");
		const document = descriptor(schema, "document");
		try {
			await executor.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
			await executor.query(
				"CREATE TABLE member (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id))",
			);
			await executor.query(
				"CREATE TABLE project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id))",
			);
			await executor.query(
				"CREATE TABLE document (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id))",
			);
			for (const migration of createResourceSharingMigrations(project))
				await executor.query(migration.sql);
			for (const migration of createResourceSharingMigrations(document))
				await executor.query(migration.sql);
			for (const migration of createPolicyStoreMigrations()) await executor.query(migration.sql);
			await withSerializableRetry(executor, async (tx) => {
				await applyPostgresGovernanceMigrations(tx, { schema, tablePrefix: "gov" });
			});
			for (const person of people)
				await executor.query("INSERT INTO member (organization_id, user_id) VALUES ($1, $2)", [
					"w",
					person.id,
				]);
			await executor.query(
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
				["w", "p1", "v1", "private"],
			);
			await executor.query(
				"INSERT INTO document (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
				["w", "p1", "v1", "private"],
			);
			const store = createPostgresPolicyStore({ executor, schema });
			const documentJson = JSON.stringify(policy);
			const digest = `sha256:${createHash("sha256").update(documentJson).digest("hex")}`;
			await store.saveVersion({
				version: { digest, document: documentJson, createdAt: at, createdBy: owner },
				audit: { id: "save-bind-1", action: "policy.version_saved", actor: owner, occurredAt: at },
			});
			const pointer = await store.readActivePointer();
			const activated = await store.activate({
				digest,
				expectedGeneration: pointer.generation,
				activatedAt: at,
				activatedBy: owner,
				audit: { id: "activate-bind-1", action: "policy.activated", actor: owner, occurredAt: at },
			});
			if (activated.status !== "activated" || activated.generation !== "1")
				throw new Error("generation 1 was not activated");
			const eligibility = createPostgresMembershipEligibilityFence({
				table: [schema, "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			});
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
						project: { ...projectSharing, adapter: seedProject },
						document: { ...documentSharing, adapter: seedDocument },
					},
				}),
				identity,
				invitationTokens: tokens,
			}).forTenant({ tenantId: "w", actor: owner });
			expect(
				await seedProject.initializeResource({
					tenantId: "w",
					resourceId: "p1",
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			expect(
				await seedDocument.initializeResource({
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
					idempotencyKey: "seed-carol-project",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			expect(
				await seeded.execute({
					kind: "grantRole",
					resource: { type: "document", id: "p1" },
					subject: carol,
					role: "manager",
					idempotencyKey: "seed-carol-document",
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
			const sharing = {
				project: {
					resourceType: "project",
					memberRoles: projectSharing.memberRoles,
					ownershipRole: "project_owner",
					management: {
						members: projectSharing.management.members,
						ownership: projectSharing.management.ownership,
					},
				},
				document: {
					resourceType: "document",
					memberRoles: documentSharing.memberRoles,
					ownershipRole: "document_owner",
					management: {
						members: documentSharing.management.members,
						ownership: documentSharing.management.ownership,
					},
				},
			} as const;
			let projectRuleReads = 0;
			let documentRuleReads = 0;
			const projectGate = createPostgresGovernanceAttachment({
				evidenceSources: { identity: "none", groups: "none" },
				executor,
				schema,
				tablePrefix: "gov",
				requestTtlMs: 3_600_000,
				restoreEpoch: "epoch-1",
				governingRule: () => {
					projectRuleReads += 1;
					return rule;
				},
				binding,
				eligibility,
				policyFence,
				policyStore: store,
				policy,
				sharing: sharing.project,
			});
			const documentGate = createPostgresGovernanceAttachment({
				evidenceSources: { identity: "none", groups: "none" },
				executor,
				schema,
				tablePrefix: "gov",
				requestTtlMs: 3_600_000,
				restoreEpoch: "epoch-1",
				governingRule: () => {
					documentRuleReads += 1;
					return rule;
				},
				binding,
				eligibility,
				policyFence,
				policyStore: store,
				policy,
				sharing: sharing.document,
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
			expect(() =>
				createPostgresSharingAdapter({
					executor: other,
					resource: project,
					...projectGate.adapterOptions,
				}),
			).toThrow("governance binding executor does not match the sharing adapter");
			expect(() =>
				createPostgresSharingAdapter({
					executor,
					resource: project,
					...projectGate.adapterOptions,
					fencePolicy: createPostgresPolicyFence({ schema }),
				}),
			).toThrow("governance binding policy fence does not match the sharing adapter");
			expect(() =>
				createPostgresSharingAdapter({
					executor,
					resource: project,
					...projectGate.adapterOptions,
					governanceGate: documentGate.adapterOptions.governanceGate,
				}),
			).toThrow("governance gate does not match the resource binding");
			expect(() =>
				createPostgresSharingAdapter({
					executor,
					resource: { ...project, sharingTablePrefix: "other_project" },
					...projectGate.adapterOptions,
				}),
			).toThrow("governance resource is already bound to a different adapter");
			const projectMember = async (subjectId: string) =>
				(
					await executor.query<{ role: string }>(
						"SELECT role FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p1", subjectId],
					)
				).rows;
			const documentMember = async (subjectId: string) =>
				(
					await executor.query<{ role: string }>(
						"SELECT role FROM document_rolebook_member WHERE tenant_id = $1 AND resource_id = $2 AND subject_id = $3",
						["w", "p1", subjectId],
					)
				).rows;
			const projectOwner = projects.forTenant({ tenantId: "w", actor: owner });
			const projectCarol = projects.forTenant({ tenantId: "w", actor: carol });
			const documentOwner = documents.forTenant({ tenantId: "w", actor: owner });
			const documentCarol = documents.forTenant({ tenantId: "w", actor: carol });
			if (
				!projectOwner.governance ||
				!projectCarol.governance ||
				!documentOwner.governance ||
				!documentCarol.governance
			)
				throw new Error("governance was not attached");
			expect(
				await projectOwner.execute({
					kind: "grantRole",
					resource: { type: "project", id: "p1" },
					subject: viewer,
					role: "viewer",
					idempotencyKey: "direct-project",
				}),
			).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
			expect(
				await documentOwner.execute({
					kind: "grantRole",
					resource: { type: "document", id: "p1" },
					subject: docuser,
					role: "viewer",
					idempotencyKey: "direct-document",
				}),
			).toEqual({ ok: false, code: "GOVERNANCE_REQUIRED" });
			expect(await projectMember("viewer")).toEqual([]);
			expect(await documentMember("docuser")).toEqual([]);
			const projectIncarnation = (
				await executor.query<{ incarnation_id: string }>(
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
					["w", "p1"],
				)
			).rows[0]?.incarnation_id;
			const documentIncarnation = (
				await executor.query<{ incarnation_id: string }>(
					"SELECT incarnation_id FROM document_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
					["w", "p1"],
				)
			).rows[0]?.incarnation_id;
			if (typeof projectIncarnation !== "string" || typeof documentIncarnation !== "string")
				throw new Error("missing incarnation");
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
			expect((await executor.query("SELECT request_id FROM gov_governance_request")).rows).toEqual(
				[],
			);
			expect(
				await projectOwner.governance.request({
					requestId: ownerIds("req-project"),
					resource: { type: "project", id: "p1", incarnation: projectIncarnation },
					target: viewer,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await projectCarol.governance.approve(ownerIds("req-project"))).toEqual({
				status: "PENDING",
			});
			expect(await projectOwner.governance.apply(ownerIds("req-project"))).toEqual({
				status: "APPLIED",
			});
			expect(await projectMember("viewer")).toEqual([{ role: "viewer" }]);
			expect(await projectMember("docuser")).toEqual([]);
			expect(await documentMember("viewer")).toEqual([]);
			expect(await documentMember("carol")).toEqual([{ role: "manager" }]);
			expect(
				await documentOwner.governance.request({
					requestId: ownerIds("req-document"),
					resource: { type: "document", id: "p1", incarnation: documentIncarnation },
					target: docuser,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			expect(await documentCarol.governance.approve(ownerIds("req-document"))).toEqual({
				status: "PENDING",
			});
			expect(await documentOwner.governance.apply(ownerIds("req-document"))).toEqual({
				status: "APPLIED",
			});
			const projectKey = await executionKey(ownerIds("req-project"));
			const documentKey = await executionKey(ownerIds("req-document"));
			expect(projectKey).not.toBe(documentKey);
			expect(await documentMember("docuser")).toEqual([{ role: "viewer" }]);
			expect(await documentMember("viewer")).toEqual([]);
			expect(await projectMember("viewer")).toEqual([{ role: "viewer" }]);
			expect(await projectMember("docuser")).toEqual([]);
			expect(projectRuleReads).toBeGreaterThan(0);
			expect(documentRuleReads).toBeGreaterThan(0);
			const projectRules = projectRuleReads;
			const documentRules = documentRuleReads;
			const stored = (await executor.query("SELECT request_id FROM gov_governance_request")).rows
				.length;
			expect(
				await projectOwner.governance.request({
					requestId: ownerIds("req-wrong-type"),
					resource: { type: "document", id: "p1", incarnation: documentIncarnation },
					target: docuser,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "UNAVAILABLE" });
			expect(projectRuleReads).toBe(projectRules);
			expect(documentRuleReads).toBe(documentRules);
			expect(
				(await executor.query("SELECT request_id FROM gov_governance_request")).rows,
			).toHaveLength(stored);
			expect(await documentMember("docuser")).toEqual([{ role: "viewer" }]);
			// A request of the other type (one shared store) is out of this attachment's scope: every
			// request-id operation answers exactly as for a request that does not exist, and changes nothing.
			expect(
				await documentOwner.governance.request({
					requestId: ownerIds("req-cross-type"),
					resource: { type: "document", id: "p1", incarnation: documentIncarnation },
					target: viewer,
					kind: "grantRole",
					role: "viewer",
					expiresAt: null,
					prior: { kind: "absent" },
				}),
			).toEqual({ status: "PENDING" });
			const crossState = async () =>
				(
					await executor.query(
						"SELECT status, cas_revision::text AS cas FROM gov_governance_request WHERE request_id = $1",
						[ownerIds("req-cross-type")],
					)
				).rows;
			const before = await crossState();
			const call = (
				facade: unknown,

				operation: string,

				requestId: string,
			) => (facade as Record<string, (id: string) => Promise<unknown>>)[operation]?.(requestId);

			const unrelated = projects.forTenant({ tenantId: "w", actor: docuser }).governance;

			for (const operation of ["cancel", "approve", "reject", "apply", "resolve"] as const) {
				expect({
					operation,

					result: await call(projectOwner.governance, operation, ownerIds("req-cross-type")),
				}).toEqual({
					operation,

					result: await call(projectOwner.governance, operation, ownerIds("req-never-created")),
				});

				// An eligible member who is neither requester nor approver gets the same answer too.

				expect({
					operation,

					result: await call(unrelated, operation, ownerIds("req-cross-type")),
				}).toEqual({
					operation,

					result: await call(unrelated, operation, ownerIds("req-never-created")),
				});
			}
			expect(await crossState()).toEqual(before);
			expect(await projectMember("docuser")).toEqual([]);
			expect(
				(
					await executor.query<{ subject_id: string }>(
						"SELECT subject_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
						["w", "p1"],
					)
				).rows,
			).toEqual([{ subject_id: "owner" }]);
			expect(
				(
					await executor.query<{ subject_id: string }>(
						"SELECT subject_id FROM document_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
						["w", "p1"],
					)
				).rows,
			).toEqual([{ subject_id: "owner" }]);
		} finally {
			try {
				await pool.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
			} catch {
				// The schema is private to this test.
			}
			await otherPool.end();
			await pool.end();
		}
	});
});
