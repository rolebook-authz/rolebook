import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { definePolicy, type ResourceRef, type Subject, trustedResource } from "@rolebook/core";
import {
	type ApplyMutationRequest,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	InvalidCursorError,
	type SharingAdapter,
	type SharingClock,
	type SharingIdGenerator,
	type TenantIdentityAdapter,
	type TenantPrincipal,
	type TransactionalAuthorizationFact,
} from "@rolebook/sharing";
import {
	type SharingAdapterContractFactory,
	type SharingAdapterContractMembership,
	sharingAdapterContract,
	sharingOwnerInventoryContract,
	sharingAdapterContractSubjects,
	sharingListAccessContract,
	sharingPreviewContract,
	sharingAdapterContractTenants,
} from "@rolebook/sharing-testkit";
import { unfencedPages } from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import {
	asSerializablePostgresTransaction,
	createPgExecutor,
	createPostgresEmailInvitationRecipientFence,
	createPostgresMembershipEligibilityFence,
	createPostgresSharingAdapter,
	createPostgresWorkspaceRoleAuthorizationFactFence,
	createResourceSharingMigrations,
	createResourceSharingRollbackMigrations,
	type DeletePostgresResourceInTransactionInput,
	InvalidPostgresCursorError,
	type ParameterizedSqlExecutor,
	PostgresLifecycleConflictError,
	type PostgresSharingAdapter,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { utf16UnitCountSql } from "../src/reads.js";

function queryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			const result = await queryable.query<TRow>(sql, [...values]);
			return {
				rows: result.rows,
				rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0),
			};
		},
		transaction,
	};
}

function pgliteExecutor(database: PGlite): ParameterizedSqlExecutor {
	const transaction: ParameterizedSqlExecutor["transaction"] = async <T>(
		_options: PostgresTransactionOptions,
		operation: (executor: SerializablePostgresTransaction) => Promise<T>,
	) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			const nested: ParameterizedSqlExecutor["transaction"] = async () => {
				throw new Error("Nested transactions are not supported by the test executor");
			};
			return operation(asSerializablePostgresTransaction(queryExecutor(current, nested)));
		});
	return queryExecutor(database, transaction);
}

const database = new PGlite();
const executor = pgliteExecutor(database);
const contractDatabases: PGlite[] = [];
const resource = {
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }, [], {
			visibility: String(row.visibility),
		}),
} as const;

afterAll(async () => {
	await database.close();
	await Promise.all(contractDatabases.map((contractDatabase) => contractDatabase.close()));
});

describe("PGlite PostgreSQL integration", () => {
	test("checks invitation expiry at consumption time instead of trusting a preflight timestamp", async () => {
		const expiryDatabase = new PGlite();
		try {
			const expiryExecutor = pgliteExecutor(expiryDatabase);
			await expiryDatabase.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));
INSERT INTO app.project VALUES ('workspace', 'project', '1', 'private');`);
			for (const migration of createResourceSharingMigrations(resource)) {
				await expiryDatabase.exec(migration.sql);
			}
			const owner = { type: "user", id: "owner" };
			const invitee = { type: "user", id: "invitee" };
			const wallTime = Date.now();
			const beforeExpiry = new Date(wallTime - 120_000);
			const expiredAt = new Date(wallTime - 60_000);
			let currentTime = beforeExpiry;
			let advanceDuringFence = false;
			const adapter = createPostgresSharingAdapter({
				executor: expiryExecutor,
				resource,
				lockEligibleSubjects: async () => true,
			});
			await adapter.initializeResource({
				tenantId: "workspace",
				resourceId: "project",
				owner,
				actor: owner,
				occurredAt: beforeExpiry,
			});
			const request: ApplyMutationRequest = {
				tenantId: "workspace",
				resourceId: "project",
				expectedResourceVersion: "1",
				expectedSharingRevision: "0",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: "issue",
				idempotencyFingerprint: "issue",
				mutation: {
					kind: "issueInvitation",
					invitation: {
						id: "expired",
						recipient: { type: "subject", subject: invitee },
						role: "viewer",
						tokenDigest: "digest",
						expiresAt: expiredAt,
						createdAt: beforeExpiry,
						createdBy: owner,
					},
				},
				audit: {
					id: "issue",
					tenantId: "workspace",
					resourceType: "project",
					resourceId: "project",
					actor: owner,
					action: "invitation.issued",
					occurredAt: beforeExpiry,
					idempotencyKey: "issue",
				},
			};
			await expect(adapter.applyMutation(request)).resolves.toMatchObject({ status: "applied" });
			const consume: ApplyMutationRequest = {
				...request,
				actor: invitee,
				expectedSharingRevision: "1",
				requiredEligibleSubjects: [invitee],
				idempotencyKey: "consume",
				idempotencyFingerprint: "consume",
				mutation: {
					kind: "consumeInvitation",
					invitationId: "expired",
					recipient: { type: "subject", subject: invitee },
					subject: invitee,
					tokenDigest: "digest",
					consumedAt: beforeExpiry,
				},
				audit: {
					...request.audit,
					id: "consume",
					action: "invitation.consumed",
					actor: invitee,
					idempotencyKey: "consume",
				},
			};
			await expect(adapter.applyMutation(consume)).resolves.toEqual({
				status: "invalid",
				reason: "invitation_unavailable",
			});
			const clocked = createPostgresSharingAdapter({
				executor: expiryExecutor,
				resource,
				clock: { now: () => new Date(currentTime) },
				lockEligibleSubjects: async () => {
					if (advanceDuringFence) currentTime = expiredAt;
					return true;
				},
			});
			advanceDuringFence = true;
			await expect(clocked.applyMutation(consume)).resolves.toEqual({
				status: "invalid",
				reason: "invitation_unavailable",
			});
			await expect(
				adapter.readInvitation({
					tenantId: "workspace",
					resourceId: "project",
					invitationId: "expired",
				}),
			).resolves.not.toHaveProperty("consumedAt");
			expect(
				(await expiryDatabase.query("SELECT * FROM project_rolebook_member")).rows,
			).toHaveLength(0);
			expect(
				(await expiryDatabase.query("SELECT * FROM project_rolebook_idempotency")).rows,
			).toHaveLength(1);
			expect(
				(await expiryDatabase.query("SELECT * FROM project_rolebook_audit")).rows,
			).toHaveLength(2);
			// The deterministic clock can still authorize an unexpired consumption and replay it.
			advanceDuringFence = false;
			currentTime = beforeExpiry;
			await expect(clocked.applyMutation(consume)).resolves.toMatchObject({ status: "applied" });
			currentTime = expiredAt;
			await expect(clocked.applyMutation(consume)).resolves.toMatchObject({
				status: "already_applied",
			});
		} finally {
			await expiryDatabase.close();
		}
	});

	test("applies a grant and revocation with custom resource-version and revision projections", async () => {
		const customDatabase = new PGlite();
		try {
			const customExecutor = pgliteExecutor(customDatabase);
			const customResource = {
				...resource,
				table: ["app", "custom_project"],
				sharingRevisionColumn: "sharing_version",
				resourceVersion: (row: Readonly<Record<string, unknown>>) =>
					`${String(row.version)}:${String(row.version_suffix)}`,
			} as const;
			await customDatabase.exec(`
CREATE SCHEMA app;
CREATE SCHEMA auth;
CREATE TABLE auth.member (
  organization_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE app.custom_project (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  version_suffix text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
			for (const migration of createResourceSharingMigrations(customResource)) {
				await customDatabase.exec(migration.sql);
			}
			await customDatabase.query(
				"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2), ($1, $3)",
				["workspace-custom", "owner", "viewer"],
			);
			await customDatabase.query(
				"INSERT INTO app.custom_project (workspace_id, id, version, version_suffix, visibility) VALUES ($1, $2, $3, $4, $5)",
				["workspace-custom", "project-custom", "v1", "published", "private"],
			);
			const adapter = createPostgresSharingAdapter({
				executor: customExecutor,
				resource: customResource,
				lockEligibleSubjects: createPostgresMembershipEligibilityFence({
					table: ["auth", "member"],
					tenantColumn: "organization_id",
					subjectIdColumn: "user_id",
				}),
			});
			await customExecutor.transaction({ isolationLevel: "serializable" }, (transaction) =>
				adapter.initializeResourceInTransaction(transaction, {
					tenantId: "workspace-custom",
					resourceId: "project-custom",
					owner: { type: "user", id: "owner" },
					actor: { type: "user", id: "owner" },
					occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				}),
			);

			const grant: ApplyMutationRequest = {
				tenantId: "workspace-custom",
				resourceId: "project-custom",
				expectedResourceVersion: "v1:published",
				expectedSharingRevision: "0",
				actor: { type: "user", id: "owner" },
				requiredEligibleSubjects: [
					{ type: "user", id: "owner" },
					{ type: "user", id: "viewer" },
				],
				mutation: { kind: "grantRole", subject: { type: "user", id: "viewer" }, role: "viewer" },
				audit: {
					id: "custom-event-grant",
					tenantId: "workspace-custom",
					resourceType: "project",
					resourceId: "project-custom",
					actor: { type: "user", id: "owner" },
					action: "member.granted",
					subject: { type: "user", id: "viewer" },
					occurredAt: new Date("2026-01-01T00:00:01.000Z"),
					idempotencyKey: "custom-grant",
				},
				idempotencyKey: "custom-grant",
				idempotencyFingerprint: "custom-grant-fingerprint",
			};
			await expect(adapter.applyMutation(grant)).resolves.toEqual({
				status: "applied",
				sharingRevision: "1",
			});

			const granted = await adapter.readAccess({
				tenantId: "workspace-custom",
				resourceId: "project-custom",
				requiredEligibleSubjects: [{ type: "user", id: "owner" }],
			});
			expect(granted?.resourceVersion).toBe("v1:published");
			expect(granted?.sharingRevision).toBe("1");
			await expect(
				adapter.applyMutation({
					...grant,
					expectedSharingRevision: granted?.sharingRevision ?? "",
					idempotencyKey: "custom-revoke",
					idempotencyFingerprint: "custom-revoke-fingerprint",
					mutation: { kind: "revokeMember", subject: { type: "user", id: "viewer" } },
					audit: {
						...grant.audit,
						id: "custom-event-revoke",
						action: "member.revoked",
						idempotencyKey: "custom-revoke",
					},
				}),
			).resolves.toEqual({ status: "applied", sharingRevision: "2" });
		} finally {
			await customDatabase.close();
		}
	});

	test("limits high-fanout memberships before snapshot hydration and preserves full reads", async () => {
		const projectionDatabase = new PGlite();
		try {
			const projectionExecutor = pgliteExecutor(projectionDatabase);
			await projectionDatabase.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
INSERT INTO app.project VALUES ('workspace-projection', 'project-projection', '1', 'private');`);
			for (const migration of createResourceSharingMigrations(resource)) {
				await projectionDatabase.exec(migration.sql);
			}
			const adapter = createPostgresSharingAdapter({
				executor: projectionExecutor,
				resource,
				lockEligibleSubjects: async () => true,
			});
			const owner = { type: "user", id: "owner" } as const;
			const requester = { type: "user", id: "same-id" } as const;
			await expect(
				adapter.initializeResource({
					tenantId: "workspace-projection",
					resourceId: "project-projection",
					owner,
					actor: owner,
					occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				}),
			).resolves.toBe("applied");
			const createdAt = new Date("2026-01-01T00:00:00.000Z");
			await projectionDatabase.query(
				`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8), ($1, $2, $9, $4, $5, $6, $7, $8)`,
				[
					"workspace-projection",
					"project-projection",
					"user",
					"same-id",
					"viewer",
					createdAt,
					"user",
					"owner",
					"service",
				],
			);
			const unrelatedIds = Array.from({ length: 300 }, (_, index) => `unrelated-${index}`);
			await projectionDatabase.query(
				`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
SELECT $1, $2, 'user', subject_id, 'viewer', $3, 'user', 'owner'
FROM unnest(CAST($4 AS text[])) AS members(subject_id)`,
				["workspace-projection", "project-projection", createdAt, unrelatedIds],
			);

			const projected = await adapter.readAccess({
				tenantId: "workspace-projection",
				resourceId: "project-projection",
				requiredEligibleSubjects: [],
				requestingPrincipals: [requester],
			});
			expect(projected?.memberships.map(({ subject }) => subject)).toEqual([requester]);
			const projectedBatch = await adapter.readAccessBatch({
				tenantId: "workspace-projection",
				resourceIds: ["project-projection"],
				requiredEligibleSubjects: [],
				requestingPrincipals: [requester],
			});
			expect(projectedBatch[0]?.memberships.map(({ subject }) => subject)).toEqual([requester]);

			const full = await adapter.readAccess({
				tenantId: "workspace-projection",
				resourceId: "project-projection",
				requiredEligibleSubjects: [],
			});
			expect(full?.memberships).toHaveLength(302);
			expect(full?.memberships).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ subject: requester }),
					expect.objectContaining({ subject: { type: "service", id: "same-id" } }),
				]),
			);
		} finally {
			await projectionDatabase.close();
		}
	});

	test("observes changed email verification at the transactional recipient fence", async () => {
		const identityDatabase = new PGlite();
		try {
			const identityExecutor = pgliteExecutor(identityDatabase);
			await identityDatabase.exec(`
CREATE SCHEMA auth;
CREATE TABLE auth.member (
  organization_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE auth.user (
  id text PRIMARY KEY,
  email text NOT NULL,
  email_verified boolean NOT NULL
);`);
			await identityDatabase.query(
				"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2)",
				["workspace-fence", "invitee"],
			);
			await identityDatabase.query(
				"INSERT INTO auth.user (id, email, email_verified) VALUES ($1, $2, $3)",
				["invitee", "invitee@example.test", true],
			);
			const preflight = await identityDatabase.query(
				"SELECT 1 FROM auth.user WHERE id = $1 AND email_verified = TRUE",
				["invitee"],
			);
			expect(preflight.rows).toHaveLength(1);
			await identityDatabase.query("UPDATE auth.user SET email_verified = FALSE WHERE id = $1", [
				"invitee",
			]);
			const fence = createPostgresEmailInvitationRecipientFence({
				membershipTable: ["auth", "member"],
				membershipTenantColumn: "organization_id",
				membershipSubjectIdColumn: "user_id",
				userTable: ["auth", "user"],
				userIdColumn: "id",
				userEmailColumn: "email",
				userEmailVerifiedColumn: "email_verified",
			});
			await expect(
				identityExecutor.transaction({ isolationLevel: "serializable" }, (transaction) =>
					fence({
						executor: transaction,
						verification: {
							tenantId: "workspace-fence",
							resourceId: "project-fence",
							invitationId: "invitation-fence",
							tokenDigest: "digest-fence",
							recipient: { type: "email", email: "invitee@example.test" },
							subject: { type: "user", id: "invitee" },
						},
					}),
				),
			).resolves.toBe(false);
		} finally {
			await identityDatabase.close();
		}
	});

	test("fences initialization identities and serializes exact retries without replacing ownership", async () => {
		const initializationDatabase = new PGlite();
		try {
			const initializationExecutor = pgliteExecutor(initializationDatabase);
			await initializationDatabase.exec(`
CREATE SCHEMA app;
CREATE SCHEMA auth;
CREATE TABLE auth.member (
  organization_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE app.project (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
			for (const migration of createResourceSharingMigrations(resource)) {
				await initializationDatabase.exec(migration.sql);
			}
			await initializationDatabase.query(
				"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2), ($1, $3), ($1, $4)",
				["workspace-a", "actor", "owner", "other-owner"],
			);
			for (const id of [
				"actor-ineligible",
				"owner-ineligible",
				"retry",
				"concurrent",
				"different-concurrent",
			]) {
				await initializationDatabase.query(
					"INSERT INTO app.project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
					["workspace-a", id, "v1", "private"],
				);
			}
			const adapter = createPostgresSharingAdapter({
				executor: initializationExecutor,
				resource,
				lockEligibleSubjects: createPostgresMembershipEligibilityFence({
					table: ["auth", "member"],
					tenantColumn: "organization_id",
					subjectIdColumn: "user_id",
				}),
			});
			const initialize = (resourceId: string, actor = "actor", owner = "owner") =>
				adapter.initializeResource({
					tenantId: "workspace-a",
					resourceId,
					owner: { type: "user", id: owner },
					actor: { type: "user", id: actor },
					occurredAt: new Date("2026-01-01T00:00:00.000Z"),
				});

			await expect(initialize("actor-ineligible", "ineligible")).resolves.toBe(
				"identity_ineligible",
			);
			await expect(initialize("owner-ineligible", "actor", "ineligible")).resolves.toBe(
				"identity_ineligible",
			);
			await expect(initialize("retry")).resolves.toBe("applied");
			await expect(initialize("retry")).resolves.toBe("already_initialized");
			await expect(initialize("retry", "actor", "other-owner")).resolves.toBe("owner_mismatch");
			await expect(
				initializationDatabase.query(
					"SELECT subject_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
					["workspace-a", "retry"],
				),
			).resolves.toMatchObject({ rows: [{ subject_id: "owner" }] });
			await expect(
				initializationDatabase.query(
					"SELECT action FROM project_rolebook_audit WHERE tenant_id = $1 AND resource_id = $2",
					["workspace-a", "retry"],
				),
			).resolves.toMatchObject({ rows: [{ action: "resource.initialized" }] });
			await expect(
				initializationDatabase.query(
					"SELECT action FROM project_rolebook_audit WHERE tenant_id = $1 AND resource_id = $2",
					["workspace-a", "actor-ineligible"],
				),
			).resolves.toMatchObject({ rows: [] });

			const concurrent = await Promise.all([initialize("concurrent"), initialize("concurrent")]);
			expect(concurrent.sort()).toEqual(["already_initialized", "applied"]);
			await expect(
				initializationDatabase.query(
					"SELECT COUNT(*)::text AS count FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
					["workspace-a", "concurrent"],
				),
			).resolves.toMatchObject({ rows: [{ count: "1" }] });

			const differentConcurrent = await Promise.all([
				initialize("different-concurrent", "actor", "owner"),
				initialize("different-concurrent", "actor", "other-owner"),
			]);
			expect(differentConcurrent.sort()).toEqual(["applied", "owner_mismatch"]);
			const persistedOwner = await initializationDatabase.query<{ subject_id: string }>(
				"SELECT subject_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
				["workspace-a", "different-concurrent"],
			);
			expect(persistedOwner.rows).toHaveLength(1);
			const ownerId = persistedOwner.rows[0]?.subject_id;
			if (ownerId !== "owner" && ownerId !== "other-owner") {
				throw new Error("Concurrent initialization persisted an unexpected owner");
			}
			await expect(initialize("different-concurrent", "actor", ownerId)).resolves.toBe(
				"already_initialized",
			);
		} finally {
			await initializationDatabase.close();
		}
	});

	test("upgrades legacy delete-only and update-cascading live foreign keys to update restrict", async () => {
		const upgradeDatabase = new PGlite();
		try {
			await upgradeDatabase.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));`);
			for (const migration of createResourceSharingMigrations(resource)) {
				await upgradeDatabase.exec(migration.sql);
			}
			await upgradeDatabase.exec(`
ALTER TABLE project_rolebook_member DROP CONSTRAINT project_rolebook_member_resource_fk;
ALTER TABLE project_rolebook_member ADD CONSTRAINT legacy_member_resource_fk
  FOREIGN KEY (tenant_id, resource_id) REFERENCES app.project (workspace_id, id) ON DELETE CASCADE;`);
			const upgrade = createResourceSharingMigrations(resource).find(
				(migration) => migration.name === "project_rolebook_owner:live-fk-upgrade",
			);
			expect(upgrade).toBeDefined();
			await upgradeDatabase.exec(upgrade?.sql ?? "");
			const actions = await upgradeDatabase.query(
				`SELECT conname, confdeltype, confupdtype FROM pg_constraint
WHERE conrelid = 'project_rolebook_member'::regclass AND contype = 'f'`,
			);
			expect(actions.rows).toEqual([
				{ conname: "legacy_member_resource_fk", confdeltype: "c", confupdtype: "r" },
			]);
			await upgradeDatabase.exec(`
ALTER TABLE project_rolebook_member DROP CONSTRAINT legacy_member_resource_fk;
ALTER TABLE project_rolebook_member ADD CONSTRAINT renamed_member_resource_fk
  FOREIGN KEY (tenant_id, resource_id) REFERENCES app.project (workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE;`);
			await upgradeDatabase.exec(upgrade?.sql ?? "");
			expect(
				await upgradeDatabase.query(
					`SELECT conname, confdeltype, confupdtype FROM pg_constraint
WHERE conrelid = 'project_rolebook_member'::regclass AND contype = 'f'`,
				),
			).toMatchObject({
				rows: [{ conname: "renamed_member_resource_fk", confdeltype: "c", confupdtype: "r" }],
			});
			await upgradeDatabase.exec(
				"CREATE TABLE app.invoice (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));",
			);
			const collisionMigrations = createResourceSharingMigrations({
				...resource,
				table: ["app", "invoice"],
			});
			await expect(upgradeDatabase.exec(collisionMigrations[0]?.sql ?? "")).rejects.toThrow();
			const invoiceRevision = await upgradeDatabase.query(
				`SELECT 1 FROM information_schema.columns
WHERE table_schema = 'app' AND table_name = 'invoice' AND column_name = 'rolebook_sharing_revision'`,
			);
			expect(invoiceRevision.rows).toEqual([]);
			expect(
				await upgradeDatabase.query(
					`SELECT 1 FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE i.indrelid = 'app.invoice'::regclass
  AND c.relname = 'project_rolebook_owner_resource_key'`,
				),
			).toMatchObject({ rows: [] });
		} finally {
			await upgradeDatabase.close();
		}
	});

	test("reapplies the exact descriptor after default rollback while preserving audit history", async () => {
		const rollbackDatabase = new PGlite();
		try {
			await rollbackDatabase.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
			const migrations = createResourceSharingMigrations(resource);
			for (const migration of migrations) {
				await rollbackDatabase.exec(migration.sql);
			}
			await rollbackDatabase.query(
				`INSERT INTO project_rolebook_audit
  (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
				[
					"retained-audit-event",
					"workspace-a",
					"project-a",
					"user",
					"owner",
					"member.granted",
					new Date("2026-01-01T00:00:00.000Z"),
					"retained-audit-key",
				],
			);
			for (const rollback of createResourceSharingRollbackMigrations(resource)) {
				await rollbackDatabase.exec(rollback.sql);
			}
			expect(
				await rollbackDatabase.query(
					"SELECT event_id FROM project_rolebook_audit WHERE event_id = 'retained-audit-event'",
				),
			).toMatchObject({ rows: [{ event_id: "retained-audit-event" }] });
			expect(
				await rollbackDatabase.query(
					"SELECT to_regclass('project_rolebook_owner') AS owner, to_regclass('project_rolebook_member') AS member",
				),
			).toMatchObject({ rows: [{ owner: null, member: null }] });

			for (const migration of migrations) {
				await rollbackDatabase.exec(migration.sql);
			}
			expect(
				await rollbackDatabase.query(
					"SELECT event_id FROM project_rolebook_audit WHERE event_id = 'retained-audit-event'",
				),
			).toMatchObject({ rows: [{ event_id: "retained-audit-event" }] });
			expect(
				await rollbackDatabase.query(
					`SELECT to_regclass('project_rolebook_owner') AS owner,
  to_regclass('project_rolebook_member') AS member,
  to_regclass('project_rolebook_invitation') AS invitation,
  to_regclass('project_rolebook_idempotency') AS idempotency,
  to_regclass('project_rolebook_lifecycle') AS lifecycle`,
				),
			).toMatchObject({
				rows: [
					{
						owner: "project_rolebook_owner",
						member: "project_rolebook_member",
						invitation: "project_rolebook_invitation",
						idempotency: "project_rolebook_idempotency",
						lifecycle: "project_rolebook_lifecycle",
					},
				],
			});
		} finally {
			await rollbackDatabase.close();
		}
	});

	test("rejects retained audit residue without its exact descriptor binding before application DDL", async () => {
		const absentBindingDatabase = new PGlite();
		try {
			await absentBindingDatabase.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));
CREATE TABLE project_rolebook_audit (event_id text NOT NULL);`);
			const migrations = createResourceSharingMigrations(resource);
			await expect(absentBindingDatabase.exec(migrations[0]?.sql ?? "")).rejects.toThrow(
				"audit/lifecycle residue requires its exact descriptor binding",
			);
			expect(
				await absentBindingDatabase.query(`SELECT 1 FROM information_schema.columns
WHERE table_schema = 'app' AND table_name = 'project' AND column_name = 'rolebook_sharing_revision'`),
			).toMatchObject({ rows: [] });
			expect(
				await absentBindingDatabase.query(
					"SELECT to_regclass('project_rolebook_owner') AS owner_table",
				),
			).toMatchObject({ rows: [{ owner_table: null }] });
		} finally {
			await absentBindingDatabase.close();
		}

		const mismatchedBindingDatabase = new PGlite();
		try {
			await mismatchedBindingDatabase.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));
CREATE TABLE app.invoice (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));`);
			for (const migration of createResourceSharingMigrations(resource)) {
				await mismatchedBindingDatabase.exec(migration.sql);
			}
			for (const rollback of createResourceSharingRollbackMigrations(resource)) {
				await mismatchedBindingDatabase.exec(rollback.sql);
			}
			const mismatched = createResourceSharingMigrations({
				...resource,
				table: ["app", "invoice"],
			});
			await expect(mismatchedBindingDatabase.exec(mismatched[0]?.sql ?? "")).rejects.toThrow(
				"prefix is already bound to another concrete descriptor",
			);
			expect(
				await mismatchedBindingDatabase.query(`SELECT 1 FROM information_schema.columns
WHERE table_schema = 'app' AND table_name = 'invoice' AND column_name = 'rolebook_sharing_revision'`),
			).toMatchObject({ rows: [] });
			expect(
				await mismatchedBindingDatabase.query(
					"SELECT to_regclass('project_rolebook_owner') AS owner_table",
				),
			).toMatchObject({ rows: [{ owner_table: null }] });
		} finally {
			await mismatchedBindingDatabase.close();
		}
	}, 30_000);

	describe("malformed live composite FKs", () => {
		let malformedDatabase: PGlite;
		beforeAll(async () => {
			malformedDatabase = new PGlite();
			await malformedDatabase.waitReady;
		}, 30_000);
		afterAll(async () => {
			await malformedDatabase?.close();
		});
		const upgrade = createResourceSharingMigrations(resource).find(
			(migration) => migration.name === "project_rolebook_owner:live-fk-upgrade",
		);
		const cases = [
			{
				name: "duplicate",
				sql: `ALTER TABLE project_rolebook_member ADD CONSTRAINT duplicate_member_resource_fk
  FOREIGN KEY (tenant_id, resource_id) REFERENCES app.project (workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE;`,
			},
			{
				name: "partial",
				sql: `ALTER TABLE project_rolebook_member DROP CONSTRAINT project_rolebook_member_resource_fk;
CREATE UNIQUE INDEX project_workspace_only ON app.project (workspace_id);
ALTER TABLE project_rolebook_member ADD CONSTRAINT partial_member_resource_fk
  FOREIGN KEY (tenant_id) REFERENCES app.project (workspace_id) ON DELETE CASCADE ON UPDATE CASCADE;`,
			},
			{
				name: "reversed",
				sql: `ALTER TABLE project_rolebook_member DROP CONSTRAINT project_rolebook_member_resource_fk;
CREATE UNIQUE INDEX project_reverse_pair ON app.project (id, workspace_id);
ALTER TABLE project_rolebook_member ADD CONSTRAINT reversed_member_resource_fk
  FOREIGN KEY (resource_id, tenant_id) REFERENCES app.project (id, workspace_id) ON DELETE CASCADE ON UPDATE CASCADE;`,
			},
			{
				name: "wrong parent",
				sql: `ALTER TABLE project_rolebook_member DROP CONSTRAINT project_rolebook_member_resource_fk;
CREATE TABLE app.other_project (workspace_id text NOT NULL, id text NOT NULL, PRIMARY KEY (workspace_id, id));
ALTER TABLE project_rolebook_member ADD CONSTRAINT wrong_parent_member_resource_fk
  FOREIGN KEY (tenant_id, resource_id) REFERENCES app.other_project (workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE;`,
			},
			{
				name: "not valid",
				sql: `ALTER TABLE project_rolebook_member DROP CONSTRAINT project_rolebook_member_resource_fk;
ALTER TABLE project_rolebook_member ADD CONSTRAINT not_valid_member_resource_fk
  FOREIGN KEY (tenant_id, resource_id) REFERENCES app.project (workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;`,
			},
			{
				name: "deferrable initially deferred",
				sql: `ALTER TABLE project_rolebook_member DROP CONSTRAINT project_rolebook_member_resource_fk;
ALTER TABLE project_rolebook_member ADD CONSTRAINT deferred_member_resource_fk
					FOREIGN KEY (tenant_id, resource_id) REFERENCES app.project (workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;`,
			},
			{
				name: "match full",
				sql: `ALTER TABLE project_rolebook_member DROP CONSTRAINT project_rolebook_member_resource_fk;
ALTER TABLE project_rolebook_member ADD CONSTRAINT match_full_member_resource_fk
  FOREIGN KEY (tenant_id, resource_id) REFERENCES app.project (workspace_id, id) MATCH FULL ON DELETE CASCADE ON UPDATE CASCADE;`,
			},
		] as const;
		test.each(cases.map(({ name, sql }) => [name, sql] as const))(
			"rejects %s before changing the catalog",
			async (_name, sql) => {
				expect(upgrade).toBeDefined();
				// Reuse the engine, but rebuild its private schemas so each case starts clean.
				await malformedDatabase.exec(`
DROP SCHEMA IF EXISTS app CASCADE;
DROP SCHEMA public CASCADE;
CREATE SCHEMA public;
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));`);
				for (const migration of createResourceSharingMigrations(resource)) {
					await malformedDatabase.exec(migration.sql);
				}
				await malformedDatabase.exec(sql);
				const before = await malformedDatabase.query(
					`SELECT conname, conkey, confrelid, confkey, convalidated, condeferrable, condeferred, confmatchtype, confdeltype, confupdtype
FROM pg_constraint WHERE conrelid = 'project_rolebook_member'::regclass AND contype = 'f' ORDER BY conname`,
				);
				await expect(malformedDatabase.exec(upgrade?.sql ?? "")).rejects.toThrow();
				expect(
					await malformedDatabase.query(
						`SELECT conname, conkey, confrelid, confkey, convalidated, condeferrable, condeferred, confmatchtype, confdeltype, confupdtype
FROM pg_constraint WHERE conrelid = 'project_rolebook_member'::regclass AND contype = 'f' ORDER BY conname`,
					),
				).toEqual(before);
			},
			30_000,
		);
	});

	test("rejects a colliding canonical resource-index name before revision or sharing DDL", async () => {
		const indexDatabase = new PGlite();
		try {
			await indexDatabase.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL);
CREATE INDEX project_rolebook_owner_resource_key ON app.project (version);`);
			const migrations = createResourceSharingMigrations(resource);
			await indexDatabase.exec(migrations[0]?.sql ?? "");
			await expect(indexDatabase.exec(migrations[1]?.sql ?? "")).rejects.toThrow();
			expect(
				await indexDatabase.query(`SELECT 1 FROM information_schema.columns
WHERE table_schema = 'app' AND table_name = 'project' AND column_name = 'rolebook_sharing_revision'`),
			).toMatchObject({ rows: [] });
			expect(
				await indexDatabase.query(`SELECT to_regclass('project_rolebook_owner') AS owner_table`),
			).toMatchObject({ rows: [{ owner_table: null }] });
		} finally {
			await indexDatabase.close();
		}
	});

	test("accepts a pre-existing exact unique resource index on reruns without creating the canonical name", async () => {
		const indexDatabase = new PGlite();
		try {
			await indexDatabase.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL);
CREATE UNIQUE INDEX existing_project_pair ON app.project (workspace_id, id);`);
			const migrations = createResourceSharingMigrations(resource);
			for (const migration of migrations) {
				await indexDatabase.exec(migration.sql);
			}
			for (const migration of migrations) {
				await indexDatabase.exec(migration.sql);
			}
			expect(
				await indexDatabase.query(
					`SELECT to_regclass('app.project_rolebook_owner_resource_key') AS canonical_index`,
				),
			).toMatchObject({ rows: [{ canonical_index: null }] });
		} finally {
			await indexDatabase.close();
		}
	});

	test("rejects drifted existing sharing tables before a rerun silently accepts them", async () => {
		const driftDatabase = new PGlite();
		try {
			await driftDatabase.exec(`
CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));`);
			const migrations = createResourceSharingMigrations(resource);
			for (const migration of migrations) await driftDatabase.exec(migration.sql);
			const validation = migrations.find(
				(migration) => migration.name === "project_rolebook_owner:existing-schema-validation",
			);
			const revisionValidation = migrations.find(
				(migration) => migration.name === "project_rolebook_owner:existing-revision-validation",
			);
			const lifecycleValidation = migrations.find(
				(migration) => migration.name === "project_rolebook_owner:lifecycle-schema-validation",
			);
			const expectedRevisionValidation = migrations.find(
				(migration) =>
					migration.name ===
					"project_rolebook_owner:existing-lifecycle-expected-revision-validation",
			);
			expect(validation).toBeDefined();
			expect(revisionValidation).toBeDefined();
			expect(lifecycleValidation).toBeDefined();
			expect(expectedRevisionValidation).toBeDefined();

			const expectDrift = async (
				alteration: string,
				migration: { readonly sql: string } | undefined,
				message: string,
			) => {
				await driftDatabase.exec("BEGIN");
				try {
					await driftDatabase.exec(alteration);
					await expect(driftDatabase.exec(migration?.sql ?? "")).rejects.toThrow(message);
				} finally {
					await driftDatabase.exec("ROLLBACK");
				}
			};

			await expectDrift(
				"ALTER TABLE project_rolebook_member DROP CONSTRAINT project_rolebook_member_pkey",
				validation,
				"project_rolebook_member is missing its required primary key",
			);
			await expectDrift(
				`ALTER TABLE project_rolebook_member DROP CONSTRAINT project_rolebook_member_pkey;
ALTER TABLE project_rolebook_member ADD PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id) DEFERRABLE INITIALLY DEFERRED`,
				validation,
				"project_rolebook_member is missing its required primary key",
			);
			await expectDrift(
				"ALTER TABLE project_rolebook_member ALTER COLUMN role TYPE bigint USING 1",
				validation,
				"project_rolebook_member has incompatible required column role",
			);
			await expectDrift(
				"ALTER TABLE project_rolebook_member ALTER COLUMN role DROP NOT NULL",
				validation,
				"project_rolebook_member has incompatible required column role",
			);
			await expectDrift(
				`ALTER TABLE project_rolebook_invitation DROP CONSTRAINT project_rolebook_invitation_check;
ALTER TABLE project_rolebook_invitation ADD CONSTRAINT permissive_recipient_check CHECK (
  (recipient_email IS NULL OR recipient_email IS NOT NULL)
  AND (recipient_subject_type IS NULL OR recipient_subject_type IS NOT NULL)
  AND (recipient_subject_id IS NULL OR recipient_subject_id IS NOT NULL)
)`,
				validation,
				"project_rolebook_invitation is missing its required recipient check constraint",
			);
			await expectDrift(
				"ALTER TABLE app.project ALTER COLUMN rolebook_sharing_revision TYPE text USING rolebook_sharing_revision::text",
				revisionValidation,
				"revision column has incompatible type or nullability",
			);
			await expectDrift(
				"ALTER TABLE project_rolebook_lifecycle ALTER COLUMN idempotency_fingerprint TYPE bigint USING 1",
				lifecycleValidation,
				"project_rolebook_lifecycle has incompatible required column idempotency_fingerprint",
			);
			// The expected revision is checked before any DDL by its own step, and again after.
			for (const drift of [
				"ALTER TABLE project_rolebook_lifecycle ALTER COLUMN expected_sharing_revision TYPE text USING expected_sharing_revision::text",
				"ALTER TABLE project_rolebook_lifecycle ALTER COLUMN expected_sharing_revision SET NOT NULL",
			]) {
				for (const step of [expectedRevisionValidation, lifecycleValidation]) {
					await expectDrift(
						drift,
						step,
						"project_rolebook_lifecycle has incompatible required column expected_sharing_revision",
					);
				}
			}
			await expectDrift(
				"ALTER TABLE project_rolebook_revision_floor ALTER COLUMN sharing_revision TYPE text USING sharing_revision::text",
				validation,
				"project_rolebook_revision_floor has incompatible required column sharing_revision",
			);
			await expectDrift(
				"ALTER TABLE project_rolebook_revision_floor DROP CONSTRAINT project_rolebook_revision_floor_pkey",
				validation,
				"project_rolebook_revision_floor is missing its required primary key",
			);
		} finally {
			await driftDatabase.close();
		}
	});

	test("executes concrete-FK migrations, eligibility fencing, CAS, and revocation", async () => {
		await database.exec(`
CREATE SCHEMA app;
CREATE SCHEMA auth;
CREATE TABLE auth.member (
  organization_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE app.project (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
		for (const migration of createResourceSharingMigrations(resource)) {
			await database.exec(migration.sql);
		}
		await database.query(
			"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2), ($1, $3)",
			["workspace-a", "owner", "viewer"],
		);
		await database.query(
			"INSERT INTO app.project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
			["workspace-a", "project-a", "v1", "private"],
		);
		const adapter = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: createPostgresMembershipEligibilityFence({
				table: ["auth", "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			}),
		});
		await executor.transaction({ isolationLevel: "serializable" }, (transaction) =>
			adapter.initializeResourceInTransaction(transaction, {
				tenantId: "workspace-a",
				resourceId: "project-a",
				owner: { type: "user", id: "owner" },
				actor: { type: "user", id: "owner" },
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
			}),
		);
		await database.query(
			"INSERT INTO app.project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
			["workspace-a", "project-b", "v1", "private"],
		);
		await executor.transaction({ isolationLevel: "serializable" }, (transaction) =>
			adapter.initializeResourceInTransaction(transaction, {
				tenantId: "workspace-a",
				resourceId: "project-b",
				owner: { type: "user", id: "owner" },
				actor: { type: "user", id: "owner" },
				occurredAt: new Date("2026-01-01T00:00:00.000Z"),
			}),
		);

		const grant: ApplyMutationRequest = {
			tenantId: "workspace-a",
			resourceId: "project-a",
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
			actor: { type: "user", id: "owner" },
			requiredEligibleSubjects: [
				{ type: "user", id: "owner" },
				{ type: "user", id: "viewer" },
			],
			mutation: { kind: "grantRole", subject: { type: "user", id: "viewer" }, role: "viewer" },
			audit: {
				id: "event-grant",
				tenantId: "workspace-a",
				resourceType: "project",
				resourceId: "project-a",
				actor: { type: "user", id: "owner" },
				action: "member.granted",
				subject: { type: "user", id: "viewer" },
				occurredAt: new Date("2026-01-01T00:00:01.000Z"),
				idempotencyKey: "grant-viewer",
			},
			idempotencyKey: "grant-viewer",
			idempotencyFingerprint: "grant-fingerprint",
		};
		await expect(adapter.applyMutation(grant)).resolves.toEqual({
			status: "applied",
			sharingRevision: "1",
		});
		const duplicateMember: ApplyMutationRequest = {
			...grant,
			expectedSharingRevision: "1",
			idempotencyKey: "duplicate-member",
			idempotencyFingerprint: "duplicate-member-fingerprint",
			audit: {
				...grant.audit,
				id: "event-duplicate-member",
				idempotencyKey: "duplicate-member",
			},
		};
		await expect(adapter.applyMutation(duplicateMember)).resolves.toEqual({
			status: "invalid",
			reason: "member_exists",
		});
		await expect(
			adapter.applyMutation({
				...duplicateMember,
				idempotencyKey: "grant-owner",
				idempotencyFingerprint: "grant-owner-fingerprint",
				mutation: { kind: "grantRole", subject: { type: "user", id: "owner" }, role: "viewer" },
				audit: {
					...duplicateMember.audit,
					id: "event-grant-owner",
					idempotencyKey: "grant-owner",
					subject: { type: "user", id: "owner" },
				},
			}),
		).resolves.toEqual({ status: "invalid", reason: "last_owner" });
		expect(
			(
				await database.query(
					"SELECT rolebook_sharing_revision FROM app.project WHERE workspace_id = $1 AND id = $2",
					["workspace-a", "project-a"],
				)
			).rows,
		).toEqual([{ rolebook_sharing_revision: 1 }]);
		expect(
			(
				await database.query(
					"SELECT action, idempotency_key FROM project_rolebook_audit ORDER BY occurred_at, event_id",
				)
			).rows,
		).toEqual([
			{ action: "resource.initialized", idempotency_key: "resource.initialized" },
			{ action: "resource.initialized", idempotency_key: "resource.initialized" },
			{ action: "member.granted", idempotency_key: "grant-viewer" },
		]);
		expect(
			(
				await database.query(
					"SELECT idempotency_key FROM project_rolebook_idempotency ORDER BY idempotency_key",
				)
			).rows,
		).toEqual([{ idempotency_key: "grant-viewer" }]);
		const granted = await adapter.readAccess({
			tenantId: "workspace-a",
			resourceId: "project-a",
			requiredEligibleSubjects: [{ type: "user", id: "owner" }],
		});
		expect(granted?.memberships.map(({ subject }) => subject.id)).toEqual(["viewer"]);
		const batch = await adapter.readAccessBatch({
			tenantId: "workspace-a",
			resourceIds: ["project-a", "project-b"],
			requiredEligibleSubjects: [{ type: "user", id: "owner" }],
		});
		expect(batch.map(({ resourceId }) => resourceId).sort()).toEqual(["project-a", "project-b"]);
		expect(batch.find(({ resourceId }) => resourceId === "project-a")?.memberships).toHaveLength(1);
		const directAndHinted = await adapter.listCandidates({
			tenantId: "workspace-a",
			principals: [{ type: "user", id: "viewer" }],
			includeAllTenantResources: false,
			resourceIds: ["project-b"],
			limit: 10,
		});
		expect(directAndHinted.candidates.map(({ resourceId }) => resourceId).sort()).toEqual([
			"project-a",
			"project-b",
		]);
		expect(
			await adapter.readAccess({
				tenantId: "workspace-b",
				resourceId: "project-a",
				requiredEligibleSubjects: [{ type: "user", id: "owner" }],
			}),
		).toBeUndefined();

		await database.query(
			"UPDATE app.project SET rolebook_sharing_revision = $3 WHERE workspace_id = $1 AND id = $2",
			["workspace-a", "project-a", "9007199254740993"],
		);
		const highRevisionChange: ApplyMutationRequest = {
			...grant,
			expectedSharingRevision: "9007199254740993",
			idempotencyKey: "high-revision-change",
			idempotencyFingerprint: "high-revision-fingerprint",
			mutation: {
				kind: "changeRole",
				subject: { type: "user", id: "viewer" },
				role: "editor",
			},
			audit: {
				...grant.audit,
				id: "event-high-revision",
				action: "member.role_changed",
				idempotencyKey: "high-revision-change",
			},
		};
		await expect(adapter.applyMutation(highRevisionChange)).resolves.toEqual({
			status: "applied",
			sharingRevision: "9007199254740994",
		});
		await expect(adapter.applyMutation(highRevisionChange)).resolves.toEqual({
			status: "already_applied",
			sharingRevision: "9007199254740994",
		});

		await database.query("DELETE FROM auth.member WHERE organization_id = $1 AND user_id = $2", [
			"workspace-a",
			"owner",
		]);
		await expect(
			adapter.readAccess({
				tenantId: "workspace-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [{ type: "user", id: "owner" }],
			}),
		).resolves.toBeUndefined();
		await expect(
			adapter.applyMutation({
				...grant,
				expectedSharingRevision: "9007199254740994",
				idempotencyKey: "change-viewer",
				idempotencyFingerprint: "change-fingerprint",
				mutation: {
					kind: "changeRole",
					subject: { type: "user", id: "viewer" },
					role: "editor",
				},
				audit: {
					...grant.audit,
					id: "event-change",
					action: "member.role_changed",
					idempotencyKey: "change-viewer",
				},
			}),
		).resolves.toEqual({ status: "invalid", reason: "identity_ineligible" });
	});

	test.each([
		["C", "on", "UTF8"],
		["unicode", "on", "UTF8"],
		["C", "off", "UTF8"],
		["C", "on", "SQL_ASCII"],
	])(
		"paginates past unrepresentable stored text IDs before limits and lookahead (%s collation, standard_conforming_strings %s, %s encoding)",
		async (collation, standardConformingStrings, encoding) => {
			const listingDatabase = new PGlite({
				initDbStartParams: [`--encoding=${encoding}`, "--locale=C"],
			});
			try {
				const semantics = await listingDatabase.query<{ encoding: string; characters: number }>(
					"SELECT current_setting('server_encoding') AS encoding, length($1::text) AS characters",
					["😀".repeat(64)],
				);
				expect(semantics.rows).toEqual([
					{ encoding, characters: encoding === "SQL_ASCII" ? 256 : 64 },
				]);
				// Legacy string handling must not break the SQL that counts UTF-16 units.
				await listingDatabase.exec(`
SET standard_conforming_strings = ${standardConformingStrings};
SET escape_string_warning = off;
CREATE SCHEMA app;
CREATE TABLE app.project (
  workspace_id text NOT NULL,
  id text COLLATE "${collation}" NOT NULL,
  version text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
				for (const migration of createResourceSharingMigrations(resource)) {
					await listingDatabase.exec(migration.sql);
				}
				// Boundary IDs include BMP characters and both ends of the supplementary
				// Unicode range, which occupy two UTF-16 units.
				const validIds = [
					"b-first",
					"d".repeat(128),
					`f${"😀".repeat(63)}`,
					"\uffff".repeat(128),
					"\u{10000}".repeat(64),
					"😀".repeat(64),
					"\u{10ffff}".repeat(64),
				];
				const invalidIds = [
					"",
					"a".repeat(129),
					`c${"😀".repeat(64)}`,
					"e".repeat(129),
					"\u{10000}".repeat(65),
					"😀".repeat(65),
					"\u{10ffff}".repeat(65),
				];
				const allIds = [...validIds, ...invalidIds];
				await listingDatabase.query(
					`INSERT INTO app.project (workspace_id, id, version, visibility)
SELECT 'workspace-a', id, '1', 'private' FROM unnest($1::text[]) AS id`,
					[allIds],
				);
				await listingDatabase.exec(`
INSERT INTO app.project (workspace_id, id, version, visibility) VALUES ('other-workspace', 'b-other', '1', 'private');
INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
SELECT workspace_id, id, 'user', 'owner', now(), 'user', 'owner' FROM app.project;
INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
SELECT workspace_id, id, 'user', 'member', 'viewer', now(), 'user', 'owner' FROM app.project;`);
				// Only the length predicate uses C collation: continuation and ordering must
				// still match the application's own collation, including a non-C ICU one.
				const expectedRows = await listingDatabase.query<{ id: string }>(
					"SELECT id FROM app.project WHERE workspace_id = 'workspace-a' AND id = ANY($1::text[]) ORDER BY id ASC",
					[validIds],
				);
				const orderedIds = expectedRows.rows.map(({ id }) => id);
				expect(orderedIds).toHaveLength(validIds.length);
				const adapter = createPostgresSharingAdapter({
					executor: pgliteExecutor(listingDatabase),
					resource,
					lockEligibleSubjects: async () => true,
				});
				for (const source of ["tenant", "owner", "member", "hint"] as const) {
					const input = {
						tenantId: "workspace-a",
						principals: [{ type: "user", id: source }],
						includeAllTenantResources: source === "tenant",
						resourceIds: source === "hint" ? allIds : [],
					};
					for (const limit of [1, 2, 128]) {
						let cursor: string | undefined;
						const seen: string[] = [];
						for (let offset = 0; offset < orderedIds.length; offset += limit) {
							const expectedIds = orderedIds.slice(offset, offset + limit);
							const exhausted = offset + limit >= orderedIds.length;
							const page = await adapter.listCandidates({
								...input,
								limit,
								...(cursor === undefined ? {} : { cursor }),
							});
							expect(page).toEqual({
								candidates: expectedIds.map((resourceId) => ({ resourceId, cursor: resourceId })),
								...(!exhausted ? { nextCursor: expectedIds.at(-1) ?? "" } : {}),
								exhausted,
							});
							seen.push(...page.candidates.map(({ resourceId }) => resourceId));
							cursor = page.nextCursor;
						}
						expect(seen).toEqual(orderedIds);
					}
					// Invalid rows beyond the final valid ID must not create a phantom next page.
					await expect(
						adapter.listCandidates({ ...input, cursor: orderedIds.at(-1) ?? "", limit: 1 }),
					).resolves.toEqual({ candidates: [], exhausted: true });
				}
			} finally {
				await listingDatabase.close();
			}
		},
	);

	test.each(["on", "off"])(
		"counts UTF-16 units from UTF-8 bytes alone, independent of server text semantics (standard_conforming_strings %s)",
		async (standardConformingStrings) => {
			// Exercise the byte counter independently of database setup; the SQL_ASCII adapter
			// path, where length() counts bytes, is covered above. PGlite cannot initialize
			// EUC_JIS_2004, so the か゚ fixtures cover the converted UTF-8 bytes of its mapped
			// characters (one stored character becomes two Unicode code points).
			const fixtures = [
				"",
				"a",
				"abc",
				"é",
				"€",
				"￿",
				"😀",
				"a😀b",
				"\u{10000}",
				"\u{10ffff}",
				"か゚",
				"か゚".repeat(65),
				`c${"😀".repeat(64)}`,
				"\u{10000}".repeat(64),
				"d".repeat(128),
				"e".repeat(129),
				"🇳🇱 é 👨‍👩‍👧",
			];
			const countingDatabase = new PGlite();
			try {
				await countingDatabase.exec(
					`SET standard_conforming_strings = ${standardConformingStrings}; SET escape_string_warning = off`,
				);
				for (const fixture of fixtures) {
					const hex = Buffer.from(fixture, "utf8").toString("hex");
					const { rows } = await countingDatabase.query<{ units: number }>(
						`SELECT ${utf16UnitCountSql("decode($1, 'hex')")}::integer AS units`,
						[hex],
					);
					expect(rows[0]?.units).toBe(fixture.length);
				}
			} finally {
				await countingDatabase.close();
			}
		},
	);

	test("validates public UUID and text cursors before PGlite queries while preserving UUID pagination", async () => {
		const cursorDatabase = new PGlite();
		try {
			const baseExecutor = pgliteExecutor(cursorDatabase);
			let queryCount = 0;
			const trackedExecutor: ParameterizedSqlExecutor = {
				async query<TRow extends SqlRow = SqlRow>(
					sql: string,
					values: readonly SqlValue[] = [],
				): Promise<SqlResult<TRow>> {
					queryCount += 1;
					return baseExecutor.query<TRow>(sql, values);
				},
				transaction: baseExecutor.transaction,
			};
			const uuidResource = {
				...resource,
				resourceType: "uuid_project",
				table: ["app", "uuid_project"] as const,
				resourceSqlType: "uuid" as const,
			};
			await cursorDatabase.exec(`
CREATE SCHEMA app;
CREATE TABLE app.uuid_project (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  version text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
			for (const migration of createResourceSharingMigrations(uuidResource)) {
				await cursorDatabase.exec(migration.sql);
			}
			await cursorDatabase.query(
				"INSERT INTO app.uuid_project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4), ($1, $5, $3, $4)",
				[
					"workspace-a",
					"11111111-1111-1111-1111-111111111111",
					"v1",
					"private",
					"22222222-2222-2222-2222-222222222222",
				],
			);
			// The tenant-wide candidate query keeps only rows that have an ownership row.
			await cursorDatabase.exec(
				`INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
SELECT workspace_id, id, 'user', 'owner', now(), 'user', 'owner' FROM app.uuid_project;`,
			);
			const uuidAdapter = createPostgresSharingAdapter({
				executor: trackedExecutor,
				resource: uuidResource,
				lockEligibleSubjects: async () => true,
			});
			await expect(
				uuidAdapter.listCandidates({
					tenantId: "workspace-a",
					principals: [{ type: "user", id: "member" }],
					includeAllTenantResources: true,
					resourceIds: [],
					cursor: "{0000-00000000-00000000000000000000}",
					limit: 1,
				}),
			).resolves.toEqual({
				candidates: [
					{
						resourceId: "11111111-1111-1111-1111-111111111111",
						cursor: "11111111-1111-1111-1111-111111111111",
					},
				],
				nextCursor: "11111111-1111-1111-1111-111111111111",
				exhausted: false,
			});
			queryCount = 0;
			await expect(
				uuidAdapter.listCandidates({
					tenantId: "workspace-a",
					principals: [{ type: "user", id: "member" }],
					includeAllTenantResources: true,
					resourceIds: [],
					cursor: "not-a-uuid",
					limit: 1,
				}),
			).rejects.toBeInstanceOf(InvalidPostgresCursorError);
			expect(queryCount).toBe(0);
			const uuidTenant = contractSharing(uuidAdapter, new ContractClock()).forTenant({
				tenantId: contractTenant,
				actor: sharingAdapterContractSubjects.viewer,
			});
			// Core opens only cursors it sealed, so a raw position, valid UUID or not, is rejected
			// before the adapter runs; the adapter's own UUID check is asserted on listCandidates().
			await expect(
				uuidTenant.listAccessible({ type: "project", action: "read", limit: 1, cursor: "" }),
			).rejects.toMatchObject({ name: "InvalidCursorError", code: "INVALID_CURSOR" });
			expect(queryCount).toBe(0);
			const uuidListing = uuidTenant.listAccessible({
				type: "project",
				action: "read",
				limit: 1,
				cursor: "not-a-uuid",
			});
			await expect(uuidListing).rejects.toBeInstanceOf(InvalidCursorError);
			await expect(uuidListing).rejects.toMatchObject({ code: "INVALID_CURSOR" });
			expect(queryCount).toBe(0);

			const textAdapter = createPostgresSharingAdapter({
				executor: trackedExecutor,
				resource: { ...resource, table: ["app", "text_project"] },
				lockEligibleSubjects: async () => true,
			});
			await expect(
				textAdapter.listCandidates({
					tenantId: "workspace-a",
					principals: [{ type: "user", id: "member" }],
					includeAllTenantResources: true,
					resourceIds: [],
					cursor: "a".repeat(129),
					limit: 1,
				}),
			).rejects.toBeInstanceOf(InvalidPostgresCursorError);
			expect(queryCount).toBe(0);
			const textTenant = contractSharing(textAdapter, new ContractClock()).forTenant({
				tenantId: contractTenant,
				actor: sharingAdapterContractSubjects.viewer,
			});
			await expect(
				textTenant.listAccessible({ type: "project", action: "read", limit: 1, cursor: "" }),
			).rejects.toBeInstanceOf(InvalidCursorError);
			expect(queryCount).toBe(0);
			const listAccessibleUnchecked = textTenant.listAccessible as unknown as (input: {
				readonly type: "project";
				readonly action: "read";
				readonly limit: number;
				readonly cursor: unknown;
			}) => Promise<unknown>;
			for (const cursor of [null, 0]) {
				await expect(
					listAccessibleUnchecked({ type: "project", action: "read", limit: 1, cursor }),
				).rejects.toBeInstanceOf(InvalidCursorError);
				expect(queryCount).toBe(0);
			}
		} finally {
			await cursorDatabase.close();
		}
	});

	test("commits or rolls back application lifecycle mutations, sharing state, idempotency, and audit together", async () => {
		const adapter = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: createPostgresMembershipEligibilityFence({
				table: ["auth", "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			}),
		});
		const owner = { type: "user", id: "owner" } as const;
		const at = new Date("2026-01-02T00:00:00.000Z");
		await database.query(
			"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2), ($3, $2) ON CONFLICT DO NOTHING",
			["workspace-a", owner.id, "workspace-b"],
		);

		async function seedLifecycleProject(id: string): Promise<void> {
			await database.query(
				"INSERT INTO app.project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
				["workspace-a", id, "v1", "private"],
			);
			await adapter.withLifecycleTransaction((transaction) =>
				adapter.initializeResourceInTransaction(transaction, {
					tenantId: "workspace-a",
					resourceId: id,
					owner,
					actor: owner,
					occurredAt: at,
				}),
			);
		}

		await seedLifecycleProject("project-delete");
		const deleted = await adapter.withLifecycleTransaction((transaction) =>
			adapter.resourceDeletedInTransaction(transaction, {
				tenantId: "workspace-a",
				resourceId: "project-delete",
				expectedResourceVersion: "v1",
				expectedSharingRevision: "0",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: "delete-project",
				idempotencyFingerprint: "delete-project:v1",
				occurredAt: at,
				deleteResource: async (current) => {
					const result = await current.query(
						"DELETE FROM app.project WHERE workspace_id = $1 AND id = $2 AND version = $3",
						["workspace-a", "project-delete", "v1"],
					);
					return result.rowCount === 1 ? "applied" : "conflict";
				},
			}),
		);
		expect(deleted).toBe("applied");
		expect(
			await database.query("SELECT * FROM project_rolebook_owner WHERE resource_id = $1", [
				"project-delete",
			]),
		).toMatchObject({ rows: [] });
		expect(
			await database.query(
				"SELECT action FROM project_rolebook_audit WHERE resource_id = $1 ORDER BY event_id",
				["project-delete"],
			),
		).toMatchObject({
			rows: [{ action: "resource.deleted" }, { action: "resource.initialized" }],
		});
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceDeletedInTransaction(transaction, {
					tenantId: "workspace-a",
					resourceId: "project-delete",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "delete-project",
					idempotencyFingerprint: "delete-project:v1",
					occurredAt: at,
					deleteResource: async () => "conflict",
				}),
			),
		).resolves.toBe("already_applied");

		// The same lifecycle key for a different command is a conflict, never a replay.
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceDeletedInTransaction(transaction, {
					tenantId: "workspace-a",
					resourceId: "project-delete",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "delete-project",
					idempotencyFingerprint: "delete-project:another-command",
					occurredAt: at,
					deleteResource: async () => "applied",
				}),
			),
		).resolves.toBe("conflict");

		// A callback that reports a delete it did not perform aborts before sharing state changes.
		await seedLifecycleProject("project-still-live");
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceDeletedInTransaction(transaction, {
					tenantId: "workspace-a",
					resourceId: "project-still-live",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "delete-still-live",
					idempotencyFingerprint: "delete-still-live:v1",
					occurredAt: at,
					deleteResource: async () => "applied",
				}),
			),
		).rejects.toThrow("Resource deletion callback left the authoritative resource row live");
		expect(
			await database.query(
				"SELECT resource_id FROM project_rolebook_owner WHERE resource_id = $1",
				["project-still-live"],
			),
		).toMatchObject({ rows: [{ resource_id: "project-still-live" }] });

		await seedLifecycleProject("project-rollback");
		await expect(
			adapter.withLifecycleTransaction(async (transaction) => {
				const result = await adapter.resourceDeletedInTransaction(transaction, {
					tenantId: "workspace-a",
					resourceId: "project-rollback",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "rollback-project",
					idempotencyFingerprint: "rollback-project:v1",
					occurredAt: at,
					deleteResource: async (current) => {
						const removed = await current.query(
							"DELETE FROM app.project WHERE workspace_id = $1 AND id = $2 AND version = $3",
							["workspace-a", "project-rollback", "v1"],
						);
						return removed.rowCount === 1 ? "applied" : "conflict";
					},
				});
				expect(result).toBe("applied");
				throw new Error("later application failure");
			}),
		).rejects.toThrow("later application failure");
		expect(
			await database.query("SELECT id FROM app.project WHERE workspace_id = $1 AND id = $2", [
				"workspace-a",
				"project-rollback",
			]),
		).toMatchObject({ rows: [{ id: "project-rollback" }] });
		expect(
			await database.query(
				"SELECT resource_id FROM project_rolebook_lifecycle WHERE resource_id = $1",
				["project-rollback"],
			),
		).toMatchObject({ rows: [] });

		await seedLifecycleProject("project-same-version-move");
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					fromTenantId: "workspace-a",
					toTenantId: "workspace-a",
					resourceId: "project-same-version-move",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					resultingResourceVersion: "v1",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "same-version-move",
					idempotencyFingerprint: "same-version-move:v1:v1",
					occurredAt: at,
					moveResource: async (current) => {
						const changed = await current.query(
							"UPDATE app.project SET visibility = $3 WHERE workspace_id = $1 AND id = $2",
							["workspace-a", "project-same-version-move", "mutated"],
						);
						return changed.rowCount === 1 ? "applied" : "conflict";
					},
				}),
			),
		).rejects.toMatchObject({
			name: "RangeError",
			message: "Resource move must write a new authoritative resource version",
		});
		expect(
			await database.query(
				"SELECT version, visibility FROM app.project WHERE workspace_id = $1 AND id = $2",
				["workspace-a", "project-same-version-move"],
			),
		).toMatchObject({ rows: [{ version: "v1", visibility: "private" }] });
		expect(
			await database.query(
				"SELECT resource_id FROM project_rolebook_lifecycle WHERE resource_id = $1",
				["project-same-version-move"],
			),
		).toMatchObject({ rows: [] });

		await seedLifecycleProject("project-move");
		await database.query(
			`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
			["workspace-a", "project-move", "user", "viewer", "viewer", at, owner.type, owner.id],
		);
		await database.query(
			`INSERT INTO project_rolebook_invitation
  (tenant_id, resource_id, invitation_id, recipient_subject_type, recipient_subject_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, $11)`,
			[
				"workspace-a",
				"project-move",
				"old-tenant-invite",
				"user",
				"viewer",
				"viewer",
				"digest",
				new Date("2026-02-01T00:00:00.000Z"),
				at,
				owner.type,
				owner.id,
			],
		);
		const moved = await adapter.withLifecycleTransaction((transaction) =>
			adapter.resourceMovedInTransaction(transaction, {
				fromTenantId: "workspace-a",
				toTenantId: "workspace-b",
				resourceId: "project-move",
				expectedResourceVersion: "v1",
				expectedSharingRevision: "0",
				resultingResourceVersion: "v2",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: "move-project",
				idempotencyFingerprint: "move-project:v1:v2",
				occurredAt: at,
				moveResource: async (current) => {
					const changed = await current.query(
						"UPDATE app.project SET workspace_id = $3, version = $4 WHERE workspace_id = $1 AND id = $2 AND version = $5",
						["workspace-a", "project-move", "workspace-b", "v2", "v1"],
					);
					return changed.rowCount === 1 ? "applied" : "conflict";
				},
			}),
		);
		expect(moved).toBe("applied");
		expect(
			await database.query("SELECT tenant_id FROM project_rolebook_owner WHERE resource_id = $1", [
				"project-move",
			]),
		).toMatchObject({ rows: [{ tenant_id: "workspace-b" }] });
		expect(
			await database.query(
				"SELECT version, rolebook_sharing_revision FROM app.project WHERE workspace_id = $1 AND id = $2",
				["workspace-b", "project-move"],
			),
		).toMatchObject({ rows: [{ version: "v2", rolebook_sharing_revision: 1 }] });
		expect(
			await adapter.readAccess({
				tenantId: "workspace-a",
				resourceId: "project-move",
				requiredEligibleSubjects: [owner],
			}),
		).toBeUndefined();
		expect(
			await adapter.readAccess({
				tenantId: "workspace-b",
				resourceId: "project-move",
				requiredEligibleSubjects: [owner],
			}),
		).toMatchObject({
			tenantId: "workspace-b",
			resourceVersion: "v2",
			sharingRevision: "1",
			memberships: [],
		});
		await expect(
			adapter.readInvitation({
				tenantId: "workspace-b",
				resourceId: "project-move",
				invitationId: "old-tenant-invite",
			}),
		).resolves.toBeUndefined();
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					fromTenantId: "workspace-a",
					toTenantId: "workspace-b",
					resourceId: "project-move",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					resultingResourceVersion: "v2",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "move-project",
					idempotencyFingerprint: "move-project:v1:v2",
					occurredAt: at,
					moveResource: async () => "conflict",
				}),
			),
		).resolves.toBe("already_applied");

		await seedLifecycleProject("project-duplicate");
		await database.query(
			"INSERT INTO app.project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
			["workspace-b", "project-duplicate", "independent", "private"],
		);
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					fromTenantId: "workspace-a",
					toTenantId: "workspace-b",
					resourceId: "project-duplicate",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					resultingResourceVersion: "v2",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "duplicate-move",
					idempotencyFingerprint: "duplicate-move:v1:v2",
					occurredAt: at,
					moveResource: async (current) => {
						try {
							const changed = await current.query(
								"UPDATE app.project SET workspace_id = $3, version = $4 WHERE workspace_id = $1 AND id = $2 AND version = $5",
								["workspace-a", "project-duplicate", "workspace-b", "v2", "v1"],
							);
							return changed.rowCount === 1 ? "applied" : "conflict";
						} catch {
							return "conflict";
						}
					},
				}),
			),
		).rejects.toMatchObject({ code: "POSTGRES_LIFECYCLE_CONFLICT" });
		expect(
			await database.query(
				"SELECT tenant_id FROM project_rolebook_owner WHERE resource_id = $1 ORDER BY tenant_id",
				["project-duplicate"],
			),
		).toMatchObject({ rows: [{ tenant_id: "workspace-a" }] });

		await seedLifecycleProject("project-bad-postcondition");
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					fromTenantId: "workspace-a",
					toTenantId: "workspace-a",
					resourceId: "project-bad-postcondition",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					resultingResourceVersion: "v2",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "bad-postcondition",
					idempotencyFingerprint: "bad-postcondition:v1:v2",
					occurredAt: at,
					moveResource: async (current) => {
						const changed = await current.query(
							"UPDATE app.project SET version = $3 WHERE workspace_id = $1 AND id = $2 AND version = $4",
							["workspace-a", "project-bad-postcondition", "wrong", "v1"],
						);
						return changed.rowCount === 1 ? "applied" : "conflict";
					},
				}),
			),
		).rejects.toMatchObject({ code: "POSTGRES_LIFECYCLE_CONFLICT" });
		expect(
			await database.query("SELECT version FROM app.project WHERE workspace_id = $1 AND id = $2", [
				"workspace-a",
				"project-bad-postcondition",
			]),
		).toMatchObject({ rows: [{ version: "v1" }] });
		expect(
			await database.query(
				"SELECT resource_id FROM project_rolebook_lifecycle WHERE resource_id = $1",
				["project-bad-postcondition"],
			),
		).toMatchObject({ rows: [] });

		await seedLifecycleProject("project-owner-postcondition");
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					fromTenantId: "workspace-a",
					toTenantId: "workspace-a",
					resourceId: "project-owner-postcondition",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					resultingResourceVersion: "v2",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "owner-postcondition",
					idempotencyFingerprint: "owner-postcondition:v1:v2",
					occurredAt: at,
					moveResource: async (current) => {
						await current.query(
							"UPDATE app.project SET version = $3 WHERE workspace_id = $1 AND id = $2",
							["workspace-a", "project-owner-postcondition", "v2"],
						);
						await current.query(
							"DELETE FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
							["workspace-a", "project-owner-postcondition"],
						);
						return "applied";
					},
				}),
			),
		).rejects.toMatchObject({ code: "POSTGRES_LIFECYCLE_CONFLICT" });
		expect(
			await database.query(
				"SELECT subject_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
				["workspace-a", "project-owner-postcondition"],
			),
		).toMatchObject({ rows: [{ subject_id: owner.id }] });

		await seedLifecycleProject("project-callback-conflict");
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceDeletedInTransaction(transaction, {
					tenantId: "workspace-a",
					resourceId: "project-callback-conflict",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "callback-conflict",
					idempotencyFingerprint: "callback-conflict:v1",
					occurredAt: at,
					deleteResource: async (current) => {
						await current.query(
							"UPDATE app.project SET version = $3 WHERE workspace_id = $1 AND id = $2",
							["workspace-a", "project-callback-conflict", "mutated-before-conflict"],
						);
						return "conflict";
					},
				}),
			),
		).rejects.toMatchObject({ code: "POSTGRES_LIFECYCLE_CONFLICT" });
		expect(
			await database.query("SELECT version FROM app.project WHERE workspace_id = $1 AND id = $2", [
				"workspace-a",
				"project-callback-conflict",
			]),
		).toMatchObject({ rows: [{ version: "v1" }] });

		await seedLifecycleProject("project-swallowed-conflict");
		await expect(
			adapter.withLifecycleTransaction(async (transaction) => {
				try {
					await adapter.resourceDeletedInTransaction(transaction, {
						tenantId: "workspace-a",
						resourceId: "project-swallowed-conflict",
						expectedResourceVersion: "v1",
						expectedSharingRevision: "0",
						actor: owner,
						requiredEligibleSubjects: [owner],
						idempotencyKey: "swallowed-conflict",
						idempotencyFingerprint: "swallowed-conflict:v1",
						occurredAt: at,
						deleteResource: async (current) => {
							await current.query(
								"UPDATE app.project SET version = $3 WHERE workspace_id = $1 AND id = $2",
								["workspace-a", "project-swallowed-conflict", "changed"],
							);
							return "conflict";
						},
					});
				} catch {
					// The wrapper must still reject and roll back after a swallowed error.
				}
				return "swallowed";
			}),
		).rejects.toMatchObject({ code: "POSTGRES_LIFECYCLE_CONFLICT" });
		expect(
			await database.query("SELECT version FROM app.project WHERE workspace_id = $1 AND id = $2", [
				"workspace-a",
				"project-swallowed-conflict",
			]),
		).toMatchObject({ rows: [{ version: "v1" }] });

		for (const operation of ["delete", "move"] as const) {
			for (const thrown of [new Error("callback failed after SQL"), undefined, null]) {
				const id = `project-callback-${operation}-${thrown === undefined ? "undefined" : thrown === null ? "null" : "error"}`;
				await seedLifecycleProject(id);
				let caught = false;
				let wrapperRejected = false;
				try {
					await adapter.withLifecycleTransaction(async (transaction) => {
						const input = {
							resourceId: id,
							expectedResourceVersion: "v1",
							expectedSharingRevision: "0",
							actor: owner,
							requiredEligibleSubjects: [owner],
							idempotencyKey: id,
							idempotencyFingerprint: id,
							occurredAt: at,
						};
						try {
							if (operation === "delete") {
								await adapter.resourceDeletedInTransaction(transaction, {
									...input,
									tenantId: "workspace-a",
									deleteResource: async (current) => {
										await current.query(
											"DELETE FROM app.project WHERE workspace_id = $1 AND id = $2 AND version = $3",
											["workspace-a", id, "v1"],
										);
										throw thrown;
									},
								});
							} else {
								await adapter.resourceMovedInTransaction(transaction, {
									...input,
									fromTenantId: "workspace-a",
									toTenantId: "workspace-b",
									resultingResourceVersion: "v2",
									moveResource: async (current) => {
										await current.query(
											"UPDATE app.project SET workspace_id = $4, version = $5 WHERE workspace_id = $1 AND id = $2 AND version = $3",
											["workspace-a", id, "v1", "workspace-b", "v2"],
										);
										throw thrown;
									},
								});
							}
						} catch (error) {
							caught = true;
							expect(error).toBe(thrown);
						}
					});
				} catch (error) {
					wrapperRejected = true;
					expect(error).toBe(thrown);
				}
				expect(caught).toBe(true);
				expect(wrapperRejected).toBe(true);
				expect(
					await database.query("SELECT workspace_id, version FROM app.project WHERE id = $1", [id]),
				).toMatchObject({ rows: [{ workspace_id: "workspace-a", version: "v1" }] });
				expect(
					await database.query(
						"SELECT tenant_id, subject_id FROM project_rolebook_owner WHERE resource_id = $1",
						[id],
					),
				).toMatchObject({ rows: [{ tenant_id: "workspace-a", subject_id: owner.id }] });
				expect(
					await database.query(
						"SELECT operation FROM project_rolebook_lifecycle WHERE resource_id = $1",
						[id],
					),
				).toMatchObject({ rows: [] });
				expect(
					await database.query("SELECT action FROM project_rolebook_audit WHERE resource_id = $1", [
						id,
					]),
				).toMatchObject({ rows: [{ action: "resource.initialized" }] });
			}
		}

		await seedLifecycleProject("project-stale");
		let callbackCalled = false;
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					fromTenantId: "workspace-a",
					toTenantId: "workspace-b",
					resourceId: "project-stale",
					expectedResourceVersion: "stale",
					expectedSharingRevision: "0",
					resultingResourceVersion: "v2",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "stale-move",
					idempotencyFingerprint: "stale-move",
					occurredAt: at,
					moveResource: async () => {
						callbackCalled = true;
						return "applied";
					},
				}),
			),
		).resolves.toBe("conflict");
		expect(callbackCalled).toBe(false);

		await seedLifecycleProject("project-revoked-delete");
		const revokedDeleteActor = { type: "user", id: "revoked-delete-actor" } as const;
		await database.query("INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2)", [
			"workspace-a",
			revokedDeleteActor.id,
		]);
		await database.query("DELETE FROM auth.member WHERE organization_id = $1 AND user_id = $2", [
			"workspace-a",
			revokedDeleteActor.id,
		]);
		let revokedDeleteCallbackCalled = false;
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceDeletedInTransaction(transaction, {
					tenantId: "workspace-a",
					resourceId: "project-revoked-delete",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					actor: revokedDeleteActor,
					// Deliberately omit the actor: the adapter must union it into the fence.
					requiredEligibleSubjects: [owner],
					idempotencyKey: "revoked-delete",
					idempotencyFingerprint: "revoked-delete:v1",
					occurredAt: at,
					deleteResource: async () => {
						revokedDeleteCallbackCalled = true;
						return "applied";
					},
				}),
			),
		).resolves.toBe("identity_ineligible");
		expect(revokedDeleteCallbackCalled).toBe(false);
		expect(
			await database.query("SELECT id FROM app.project WHERE workspace_id = $1 AND id = $2", [
				"workspace-a",
				"project-revoked-delete",
			]),
		).toMatchObject({ rows: [{ id: "project-revoked-delete" }] });
		expect(
			await database.query(
				"SELECT subject_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
				["workspace-a", "project-revoked-delete"],
			),
		).toMatchObject({ rows: [{ subject_id: owner.id }] });
		expect(
			await database.query(
				"SELECT * FROM project_rolebook_lifecycle WHERE tenant_id = $1 AND resource_id = $2",
				["workspace-a", "project-revoked-delete"],
			),
		).toMatchObject({ rows: [] });
		expect(
			await database.query(
				"SELECT action FROM project_rolebook_audit WHERE tenant_id = $1 AND resource_id = $2",
				["workspace-a", "project-revoked-delete"],
			),
		).toMatchObject({ rows: [{ action: "resource.initialized" }] });

		await seedLifecycleProject("project-revoked-move");
		const revokedMoveActor = { type: "user", id: "revoked-move-actor" } as const;
		await database.query("INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2)", [
			"workspace-a",
			revokedMoveActor.id,
		]);
		await database.query("DELETE FROM auth.member WHERE organization_id = $1 AND user_id = $2", [
			"workspace-a",
			revokedMoveActor.id,
		]);
		let revokedMoveCallbackCalled = false;
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					fromTenantId: "workspace-a",
					toTenantId: "workspace-b",
					resourceId: "project-revoked-move",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					resultingResourceVersion: "v2",
					actor: revokedMoveActor,
					// Deliberately omit the actor: the adapter must union it into the fence.
					requiredEligibleSubjects: [owner],
					idempotencyKey: "revoked-move",
					idempotencyFingerprint: "revoked-move:v1:v2",
					occurredAt: at,
					moveResource: async () => {
						revokedMoveCallbackCalled = true;
						return "applied";
					},
				}),
			),
		).resolves.toBe("identity_ineligible");
		expect(revokedMoveCallbackCalled).toBe(false);
		expect(
			await database.query("SELECT id FROM app.project WHERE workspace_id = $1 AND id = $2", [
				"workspace-a",
				"project-revoked-move",
			]),
		).toMatchObject({ rows: [{ id: "project-revoked-move" }] });
		expect(
			await database.query("SELECT id FROM app.project WHERE workspace_id = $1 AND id = $2", [
				"workspace-b",
				"project-revoked-move",
			]),
		).toMatchObject({ rows: [] });
		expect(
			await database.query(
				"SELECT tenant_id, subject_id FROM project_rolebook_owner WHERE resource_id = $1",
				["project-revoked-move"],
			),
		).toMatchObject({ rows: [{ tenant_id: "workspace-a", subject_id: owner.id }] });
		expect(
			await database.query(
				"SELECT * FROM project_rolebook_lifecycle WHERE tenant_id = $1 AND resource_id = $2",
				["workspace-a", "project-revoked-move"],
			),
		).toMatchObject({ rows: [] });
		expect(
			await database.query(
				"SELECT action FROM project_rolebook_audit WHERE tenant_id = $1 AND resource_id = $2",
				["workspace-a", "project-revoked-move"],
			),
		).toMatchObject({ rows: [{ action: "resource.initialized" }] });

		const customVersionAdapter = createPostgresSharingAdapter({
			executor,
			resource: {
				...resource,
				resourceVersion: (row) => `custom:${String(row.version)}`,
			},
			lockEligibleSubjects: createPostgresMembershipEligibilityFence({
				table: ["auth", "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			}),
		});
		await database.query(
			"INSERT INTO app.project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
			["workspace-a", "project-custom-version", "v1", "private"],
		);
		await customVersionAdapter.withLifecycleTransaction((transaction) =>
			customVersionAdapter.initializeResourceInTransaction(transaction, {
				tenantId: "workspace-a",
				resourceId: "project-custom-version",
				owner,
				actor: owner,
				occurredAt: at,
			}),
		);
		await expect(
			customVersionAdapter.withLifecycleTransaction((transaction) =>
				customVersionAdapter.resourceDeletedInTransaction(transaction, {
					tenantId: "workspace-a",
					resourceId: "project-custom-version",
					expectedResourceVersion: "custom:v1",
					expectedSharingRevision: "0",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "custom-version-delete",
					idempotencyFingerprint: "custom-version-delete:v1",
					occurredAt: at,
					deleteResource: async (current) => {
						const removed = await current.query(
							"DELETE FROM app.project WHERE workspace_id = $1 AND id = $2 AND version = $3",
							["workspace-a", "project-custom-version", "v1"],
						);
						return removed.rowCount === 1 ? "applied" : "conflict";
					},
				}),
			),
		).resolves.toBe("applied");
	});

	test("reinitializes a same-id resource after delete without colliding on retained audit", async () => {
		const adapter = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: createPostgresMembershipEligibilityFence({
				table: ["auth", "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			}),
		});
		const owner = { type: "user", id: "owner" } as const;
		const at = new Date("2026-01-03T00:00:00.000Z");
		const resourceId = "project-reinit";
		await database.query(
			"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
			["workspace-a", owner.id],
		);
		await database.query(
			"INSERT INTO app.project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
			["workspace-a", resourceId, "v1", "private"],
		);
		const firstInit = await adapter.withLifecycleTransaction((transaction) =>
			adapter.initializeResourceInTransaction(transaction, {
				tenantId: "workspace-a",
				resourceId,
				owner,
				actor: owner,
				occurredAt: at,
			}),
		);
		expect(firstInit).toBe("applied");
		const deleted = await adapter.withLifecycleTransaction((transaction) =>
			adapter.resourceDeletedInTransaction(transaction, {
				tenantId: "workspace-a",
				resourceId,
				expectedResourceVersion: "v1",
				expectedSharingRevision: "0",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: "delete-reinit-project",
				idempotencyFingerprint: "delete-reinit-project:v1",
				occurredAt: at,
				deleteResource: async (current) => {
					const result = await current.query(
						"DELETE FROM app.project WHERE workspace_id = $1 AND id = $2 AND version = $3",
						["workspace-a", resourceId, "v1"],
					);
					return result.rowCount === 1 ? "applied" : "conflict";
				},
			}),
		);
		expect(deleted).toBe("applied");
		await database.query(
			"INSERT INTO app.project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
			["workspace-a", resourceId, "v1", "private"],
		);
		const secondInit = await adapter.withLifecycleTransaction((transaction) =>
			adapter.initializeResourceInTransaction(transaction, {
				tenantId: "workspace-a",
				resourceId,
				owner,
				actor: owner,
				occurredAt: at,
			}),
		);
		expect(secondInit).toBe("applied");
		const audit = await database.query<{ action: string; event_id: string }>(
			"SELECT action, event_id FROM project_rolebook_audit WHERE resource_id = $1 ORDER BY action, event_id",
			[resourceId],
		);
		expect(audit.rows.map((row) => row.action)).toEqual([
			"resource.deleted",
			"resource.initialized",
			"resource.initialized",
		]);
		const initializedIds = audit.rows
			.filter((row) => row.action === "resource.initialized")
			.map((row) => row.event_id);
		expect(initializedIds).toHaveLength(2);
		expect(initializedIds[0]).toMatch(/^resource\.initialized:[0-9a-f-]{36}$/);
		expect(initializedIds[1]).toMatch(/^resource\.initialized:[0-9a-f-]{36}$/);
		expect(initializedIds[0]).not.toBe(initializedIds[1]);
	});
});

describe("PGlite PostgreSQL application column projection", () => {
	test("shares, lists, moves, and deletes while reading only the descriptor's columns", async () => {
		const projectionDatabase = new PGlite();
		try {
			const projectionExecutor = pgliteExecutor(projectionDatabase);
			// Keys of every application row handed to a descriptor callback, from every read path.
			const rowKeys = new Set<string>();
			const recordKeys = (row: Readonly<Record<string, unknown>>) =>
				rowKeys.add(Object.keys(row).sort().join(","));
			const projectedResource = {
				resourceType: "project",
				table: ["app", "project"],
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "project",
				resourceColumns: ["title", "visibility", "version_suffix"],
				resourceVersion: (row: Readonly<Record<string, unknown>>) => {
					recordKeys(row);
					return `${String(row.version)}:${String(row.version_suffix)}`;
				},
				resourceFromRow: (row: Readonly<Record<string, unknown>>) => {
					recordKeys(row);
					return trustedResource({ type: "project", id: String(row.id) }, [], {
						title: String(row.title),
						visibility: String(row.visibility),
					});
				},
			} as const;
			await projectionDatabase.exec(`
CREATE SCHEMA app;
CREATE SCHEMA auth;
CREATE TABLE auth.member (
  organization_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE app.project (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  version_suffix text NOT NULL,
  title text NOT NULL,
  visibility text NOT NULL,
  body text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
			for (const migration of createResourceSharingMigrations(projectedResource)) {
				await projectionDatabase.exec(migration.sql);
			}
			await projectionDatabase.query(
				"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2), ($1, $3)",
				["workspace-a", "owner", "viewer"],
			);
			for (const [id, title] of [
				["project-a", "Roadmap"],
				["project-b", "Budget"],
			] as const) {
				await projectionDatabase.query(
					"INSERT INTO app.project (workspace_id, id, version, version_suffix, title, visibility, body) VALUES ($1, $2, $3, $4, $5, $6, $7)",
					["workspace-a", id, "v1", "published", title, "private", "x".repeat(10_000)],
				);
			}
			const adapter = createPostgresSharingAdapter({
				executor: projectionExecutor,
				resource: projectedResource,
				lockEligibleSubjects: createPostgresMembershipEligibilityFence({
					table: ["auth", "member"],
					tenantColumn: "organization_id",
					subjectIdColumn: "user_id",
				}),
			});
			const owner = { type: "user", id: "owner" } as const;
			const viewer = { type: "user", id: "viewer" } as const;
			for (const resourceId of ["project-a", "project-b"]) {
				await expect(
					adapter.initializeResource({
						tenantId: "workspace-a",
						resourceId,
						owner,
						actor: owner,
						occurredAt: new Date("2026-01-01T00:00:00.000Z"),
					}),
				).resolves.toBe("applied");
			}
			const sharing = createSharing({
				definition: defineSharing({
					policy: definePolicy({
						resources: { project: { actions: ["read", "manage"] } },
						roles: {
							project_owner: {
								scope: "project",
								rules: [{ effect: "allow", permission: "project:*" }],
							},
							project_viewer: {
								scope: "project",
								rules: [{ effect: "allow", permission: "project:read" }],
							},
						},
					}),
					resources: {
						project: {
							memberRoles: { viewer: "project_viewer" },
							ownershipRole: "project_owner",
							actions: { read: "project:read" },
							management: {
								members: "project:manage",
								invitations: "project:manage",
								ownership: "project:manage",
							},
							// TEST-ONLY unfenced stub: PGlite offers no strict listing page.
							adapter: unfencedPages(adapter),
						},
					},
				}),
				identity: {
					async resolvePrincipal(input) {
						return {
							eligible:
								input.tenantId === "workspace-a" &&
								(input.subject.id === owner.id || input.subject.id === viewer.id),
							subject: input.subject,
							tenantScope: { type: "workspace", id: input.tenantId },
							assignments: [],
						};
					},
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: createHmacInvitationTokens(
					"rbk1_5OotO39hLI6l-SoOD_a0ZU8ZL3UkXloZw4R7iJLn3s0CfBJG0",
				),
			});

			await expect(
				sharing.forTenant({ tenantId: "workspace-a", actor: owner }).execute({
					kind: "grantRole",
					resource: { type: "project", id: "project-a" },
					subject: viewer,
					role: "viewer",
					idempotencyKey: "projected-grant",
				}),
			).resolves.toEqual({ ok: true, code: "APPLIED", sharingRevision: "1" });
			const viewerSharing = sharing.forTenant({ tenantId: "workspace-a", actor: viewer });
			await expect(
				viewerSharing.authorize({ resource: { type: "project", id: "project-a" }, action: "read" }),
			).resolves.toMatchObject({ allowed: true, code: "ALLOWED" });
			const page = await viewerSharing.listAccessible({
				type: "project",
				action: "read",
				limit: 10,
			});
			expect(page.resources.map(({ resource }) => resource.id)).toEqual(["project-a"]);
			expect(page.resources[0]?.snapshot.attributes).toEqual({
				title: "Roadmap",
				visibility: "private",
			});
			await expect(
				adapter.readAccess({
					tenantId: "workspace-a",
					resourceId: "project-a",
					requiredEligibleSubjects: [owner],
				}),
			).resolves.toMatchObject({ resourceVersion: "v1:published", sharingRevision: "1" });

			await expect(
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceMovedInTransaction(transaction, {
						fromTenantId: "workspace-a",
						toTenantId: "workspace-a",
						resourceId: "project-b",
						expectedResourceVersion: "v1:published",
						expectedSharingRevision: "0",
						resultingResourceVersion: "v2:published",
						actor: owner,
						requiredEligibleSubjects: [owner],
						idempotencyKey: "projected-move",
						idempotencyFingerprint: "projected-move",
						occurredAt: new Date("2026-01-01T00:00:01.000Z"),
						moveResource: async (current) => {
							const changed = await current.query(
								"UPDATE app.project SET version = $3 WHERE workspace_id = $1 AND id = $2 AND version = $4",
								["workspace-a", "project-b", "v2", "v1"],
							);
							return changed.rowCount === 1 ? "applied" : "conflict";
						},
					}),
				),
			).resolves.toBe("applied");
			await expect(
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceDeletedInTransaction(transaction, {
						tenantId: "workspace-a",
						resourceId: "project-a",
						expectedResourceVersion: "v1:published",
						expectedSharingRevision: "1",
						actor: owner,
						requiredEligibleSubjects: [owner],
						idempotencyKey: "projected-delete",
						idempotencyFingerprint: "projected-delete",
						occurredAt: new Date("2026-01-01T00:00:02.000Z"),
						deleteResource: async (current) => {
							const removed = await current.query(
								"DELETE FROM app.project WHERE workspace_id = $1 AND id = $2 AND version = $3",
								["workspace-a", "project-a", "v1"],
							);
							return removed.rowCount === 1 ? "applied" : "conflict";
						},
					}),
				),
			).resolves.toBe("applied");

			// The unlisted `body` column never reached a callback on any read path.
			expect([...rowKeys]).toEqual([
				"id,rolebook_sharing_revision,title,version,version_suffix,visibility,workspace_id",
			]);
		} finally {
			await projectionDatabase.close();
		}
	}, 30_000);
});

describe("PGlite PostgreSQL multiple concrete resource descriptors", () => {
	test("keeps same-ID project and folder sharing rows isolated", async () => {
		const multiResourceDatabase = new PGlite();
		try {
			const multiResourceExecutor = pgliteExecutor(multiResourceDatabase);
			const projectResource = {
				resourceType: "project",
				table: ["app", "project"],
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "project",
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "project", id: String(row.id) }, [], {}),
			} as const;
			const folderResource = {
				resourceType: "folder",
				table: ["app", "folder"],
				tenantColumn: "workspace_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "folder",
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "folder", id: String(row.id) }, [], {}),
			} as const;
			await multiResourceDatabase.exec(`
CREATE SCHEMA app;
CREATE SCHEMA auth;
CREATE TABLE auth.member (
  organization_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE app.project (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE TABLE app.folder (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
			for (const descriptor of [projectResource, folderResource]) {
				for (const migration of createResourceSharingMigrations(descriptor)) {
					await multiResourceDatabase.exec(migration.sql);
				}
			}
			for (const tenantId of ["workspace-a", "workspace-b"]) {
				for (const userId of ["owner", "editor", "contributor"]) {
					await multiResourceDatabase.query(
						"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2)",
						[tenantId, userId],
					);
				}
			}
			await multiResourceDatabase.query(
				"INSERT INTO app.project (workspace_id, id, version) VALUES ($1, $2, $3), ($1, $4, $3), ($5, $2, $3)",
				["workspace-a", "same-id", "v1", "project-two", "workspace-b"],
			);
			await multiResourceDatabase.query(
				"INSERT INTO app.folder (workspace_id, id, version) VALUES ($1, $2, $3), ($1, $4, $3), ($5, $2, $3)",
				["workspace-a", "same-id", "v1", "folder-two", "workspace-b"],
			);
			const eligibility = createPostgresMembershipEligibilityFence({
				table: ["auth", "member"],
				tenantColumn: "organization_id",
				subjectIdColumn: "user_id",
			});
			const projectAdapter = createPostgresSharingAdapter({
				executor: multiResourceExecutor,
				resource: projectResource,
				lockEligibleSubjects: eligibility,
			});
			const folderAdapter = createPostgresSharingAdapter({
				executor: multiResourceExecutor,
				resource: folderResource,
				lockEligibleSubjects: eligibility,
			});
			const owner = { type: "user", id: "owner" } as const;
			for (const [adapter, tenantId, resourceId] of [
				[projectAdapter, "workspace-a", "same-id"],
				[projectAdapter, "workspace-a", "project-two"],
				[projectAdapter, "workspace-b", "same-id"],
				[folderAdapter, "workspace-a", "same-id"],
				[folderAdapter, "workspace-a", "folder-two"],
				[folderAdapter, "workspace-b", "same-id"],
			] as const) {
				await expect(
					adapter.initializeResource({
						tenantId,
						resourceId,
						owner,
						actor: owner,
						occurredAt: new Date("2026-01-01T00:00:00.000Z"),
					}),
				).resolves.toBe("applied");
			}

			const policy = definePolicy({
				resources: {
					project: {
						actions: ["view", "manage_members", "manage_invitations", "transfer_ownership"],
					},
					folder: {
						actions: ["browse", "manage_members", "manage_invitations", "transfer_ownership"],
					},
				},
				roles: {
					project_owner: {
						scope: "project",
						rules: [{ effect: "allow", permission: "project:*" }],
					},
					project_editor: {
						scope: "project",
						rules: [{ effect: "allow", permission: "project:view" }],
					},
					folder_owner: {
						scope: "folder",
						rules: [{ effect: "allow", permission: "folder:*" }],
					},
					folder_contributor: {
						scope: "folder",
						rules: [{ effect: "allow", permission: "folder:browse" }],
					},
				},
			});
			const knownSubjects = [
				owner,
				{ type: "user", id: "editor" },
				{ type: "user", id: "contributor" },
			] as const;
			const sharing = createSharing({
				definition: defineSharing({
					policy,
					resources: {
						project: {
							memberRoles: { editor: "project_editor" },
							ownershipRole: "project_owner",
							actions: { view: "project:view" },
							management: {
								members: "project:manage_members",
								invitations: "project:manage_invitations",
								ownership: "project:transfer_ownership",
							},
							// TEST-ONLY unfenced stub: PGlite offers no strict listing page.
							adapter: unfencedPages(projectAdapter),
						},
						folder: {
							memberRoles: { contributor: "folder_contributor" },
							ownershipRole: "folder_owner",
							actions: { browse: "folder:browse" },
							management: {
								members: "folder:manage_members",
								invitations: "folder:manage_invitations",
								ownership: "folder:transfer_ownership",
							},
							// TEST-ONLY unfenced stub: PGlite offers no strict listing page.
							adapter: unfencedPages(folderAdapter),
						},
					},
				}),
				identity: {
					async resolvePrincipal(input) {
						const subject = knownSubjects.find(
							(candidate) =>
								candidate.type === input.subject.type && candidate.id === input.subject.id,
						);
						return {
							eligible:
								(input.tenantId === "workspace-a" || input.tenantId === "workspace-b") &&
								subject !== undefined,
							subject: subject ?? input.subject,
							tenantScope: { type: "workspace", id: input.tenantId },
							assignments: [],
						};
					},
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: createHmacInvitationTokens(
					"rbk1_yOSrDzSZYNWOBVqDsL7fNWx2ES1E1fPyDw_yUmDIsaUIAnR3b",
				),
			});
			const editor = { type: "user", id: "editor" } as const;
			const contributor = { type: "user", id: "contributor" } as const;
			const ownerInTenantA = sharing.forTenant({ tenantId: "workspace-a", actor: owner });
			await expect(
				ownerInTenantA.execute({
					kind: "grantRole",
					resource: { type: "project", id: "same-id" },
					subject: editor,
					role: "editor",
					idempotencyKey: "postgres-grant-project",
				}),
			).resolves.toMatchObject({ ok: true });
			await expect(
				ownerInTenantA.execute({
					kind: "grantRole",
					resource: { type: "folder", id: "folder-two" },
					subject: contributor,
					role: "contributor",
					idempotencyKey: "postgres-grant-folder-two",
				}),
			).resolves.toMatchObject({ ok: true });
			await expect(
				ownerInTenantA.execute({
					kind: "grantRole",
					resource: { type: "folder", id: "same-id" },
					subject: contributor,
					role: "contributor",
					idempotencyKey: "postgres-grant-folder",
				}),
			).resolves.toMatchObject({ ok: true });
			await expect(
				sharing.forTenant({ tenantId: "workspace-a", actor: editor }).authorize({
					resource: { type: "project", id: "same-id" },
					action: "view",
				}),
			).resolves.toMatchObject({ allowed: true });
			await expect(
				sharing.forTenant({ tenantId: "workspace-a", actor: editor }).authorize({
					resource: { type: "folder", id: "same-id" },
					action: "browse",
				}),
			).resolves.toMatchObject({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
			await expect(
				sharing.forTenant({ tenantId: "workspace-b", actor: editor }).authorize({
					resource: { type: "project", id: "same-id" },
					action: "view",
				}),
			).resolves.toMatchObject({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
			await expect(
				sharing.forTenant({ tenantId: "workspace-a", actor: contributor }).authorize({
					resource: { type: "folder", id: "folder-two" },
					action: "browse",
				}),
			).resolves.toMatchObject({ allowed: true });
			await expect(
				sharing.forTenant({ tenantId: "workspace-b", actor: contributor }).authorize({
					resource: { type: "folder", id: "same-id" },
					action: "browse",
				}),
			).resolves.toMatchObject({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
			await expect(
				sharing
					.forTenant({ tenantId: "workspace-a", actor: contributor })
					.listAccessible({ type: "folder", action: "browse", limit: 10 }),
			).resolves.toMatchObject({
				resources: [
					{ resource: { type: "folder", id: "folder-two" } },
					{ resource: { type: "folder", id: "same-id" } },
				],
			});

			await expect(
				multiResourceDatabase.query(
					"SELECT resource_id FROM project_rolebook_member WHERE tenant_id = $1 AND subject_id = $2",
					["workspace-a", "editor"],
				),
			).resolves.toMatchObject({ rows: [{ resource_id: "same-id" }] });
			await expect(
				multiResourceDatabase.query(
					"SELECT resource_id FROM folder_rolebook_member WHERE tenant_id = $1 AND subject_id = $2",
					["workspace-a", "editor"],
				),
			).resolves.toMatchObject({ rows: [] });
			await multiResourceDatabase.query(
				"DELETE FROM app.project WHERE workspace_id = $1 AND id = $2",
				["workspace-a", "same-id"],
			);
			await expect(
				multiResourceDatabase.query(
					"SELECT * FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
					["workspace-a", "same-id"],
				),
			).resolves.toMatchObject({ rows: [] });
			await expect(
				multiResourceDatabase.query(
					"SELECT subject_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
					["workspace-b", "same-id"],
				),
			).resolves.toMatchObject({ rows: [{ subject_id: "owner" }] });
			await expect(
				multiResourceDatabase.query(
					"SELECT subject_id FROM project_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
					["workspace-a", "project-two"],
				),
			).resolves.toMatchObject({ rows: [{ subject_id: "owner" }] });
			await expect(
				multiResourceDatabase.query(
					"SELECT * FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2",
					["workspace-a", "same-id"],
				),
			).resolves.toMatchObject({ rows: [] });
			await expect(
				multiResourceDatabase.query(
					"SELECT subject_id FROM folder_rolebook_owner WHERE tenant_id = $1 AND resource_id = $2",
					["workspace-a", "same-id"],
				),
			).resolves.toMatchObject({ rows: [{ subject_id: "owner" }] });
		} finally {
			await multiResourceDatabase.close();
		}
	}, 10_000);
});

class ContractClock implements SharingClock {
	private value = new Date("2025-01-01T00:00:00.000Z");

	now(): Date {
		return new Date(this.value);
	}

	set(value: Date): void {
		this.value = new Date(value);
	}
}

class ContractIds implements SharingIdGenerator {
	private sequence = 0;

	next(): string {
		this.sequence += 1;
		return `postgres_contract_${this.sequence}`;
	}
}

const { primary: contractTenant } = sharingAdapterContractTenants;
const contractSubjects = Object.values(sharingAdapterContractSubjects);

class ContractIdentity implements TenantIdentityAdapter {
	async resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<TenantPrincipal> {
		const known = contractSubjects.find(
			(subject) => subject.type === input.subject.type && subject.id === input.subject.id,
		);
		return Object.freeze({
			eligible:
				input.tenantId === contractTenant &&
				known !== undefined &&
				known.id !== sharingAdapterContractSubjects.outsider.id,
			subject: (known ?? input.subject) as Subject,
			tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
			assignments: Object.freeze([]),
		});
	}

	async matchesInvitationRecipient(
		input: Parameters<TenantIdentityAdapter["matchesInvitationRecipient"]>[0],
	): Promise<boolean> {
		return input.recipient.type === "subject"
			? input.recipient.subject.type === input.principal.subject.type &&
					input.recipient.subject.id === input.principal.subject.id
			: input.principal.subject.attributes?.email === input.recipient.email;
	}
}

function contractSharing(adapter: SharingAdapter, clock: ContractClock) {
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
			project_editor: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		},
	});
	return createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { editor: "project_editor", viewer: "project_viewer" },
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
		}),
		identity: new ContractIdentity(),
		invitationTokens: createHmacInvitationTokens(
			"rbk1_2v-vN9QeVkvJnR9-60CF6S0heKT2ERoClSC1i3SrmigCvNhtS",
		),
		clock,
		ids: new ContractIds(),
	});
}

describe("PGlite PostgreSQL sharing-state integrity", () => {
	const owner = { type: "user", id: "owner" } as const;
	const alice = { type: "user", id: "alice" } as const;
	const mallory = { type: "user", id: "mallory" } as const;
	const at = new Date("2026-03-01T00:00:00.000Z");
	const fence = createPostgresMembershipEligibilityFence({
		table: ["auth", "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});

	/** A fresh database in which `owner` and `alice` are eligible in tenants A and B. */
	async function integrityFixture(db = new PGlite()): Promise<{
		readonly db: PGlite;
		readonly adapter: PostgresSharingAdapter;
	}> {
		await db.exec(`
CREATE SCHEMA app;
CREATE SCHEMA auth;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));
CREATE TABLE auth.member (organization_id text NOT NULL, user_id text NOT NULL, PRIMARY KEY (organization_id, user_id));
INSERT INTO auth.member VALUES ('A', 'owner'), ('A', 'alice'), ('B', 'owner'), ('B', 'alice');`);
		for (const migration of createResourceSharingMigrations(resource)) await db.exec(migration.sql);
		const adapter = createPostgresSharingAdapter({
			executor: pgliteExecutor(db),
			resource,
			lockEligibleSubjects: fence,
		});
		return { db, adapter };
	}

	function mutationRequest(
		tenantId: string,
		resourceId: string,
		expectedSharingRevision: string,
		key: string,
		mutation: ApplyMutationRequest["mutation"],
		action: ApplyMutationRequest["audit"]["action"],
	): ApplyMutationRequest {
		return {
			tenantId,
			resourceId,
			expectedResourceVersion: "v1",
			expectedSharingRevision,
			actor: owner,
			requiredEligibleSubjects: [owner, alice],
			idempotencyKey: key,
			idempotencyFingerprint: key,
			mutation,
			audit: {
				id: key,
				tenantId,
				resourceType: "project",
				resourceId,
				actor: owner,
				action,
				occurredAt: at,
				idempotencyKey: key,
			},
		};
	}

	/**
	 * Create and initialize `id` in tenant A, then grant alice a role and issue an invitation through
	 * the adapter, so the owner, member, invitation, and idempotency tables all hold rows for it.
	 */
	async function seedShared(
		db: PGlite,
		adapter: PostgresSharingAdapter,
		id: string,
	): Promise<void> {
		await db.query("INSERT INTO app.project VALUES ('A', $1, 'v1', 'private')", [id]);
		expect(
			await adapter.initializeResource({
				tenantId: "A",
				resourceId: id,
				owner,
				actor: owner,
				occurredAt: at,
			}),
		).toBe("applied");
		expect(
			await adapter.applyMutation(
				mutationRequest(
					"A",
					id,
					"0",
					`${id}-grant`,
					{ kind: "grantRole", subject: alice, role: "editor" },
					"member.granted",
				),
			),
		).toEqual({ status: "applied", sharingRevision: "1" });
		expect(
			await adapter.applyMutation(
				mutationRequest(
					"A",
					id,
					"1",
					`${id}-invite`,
					{
						kind: "issueInvitation",
						invitation: {
							id: `${id}-invitation`,
							recipient: { type: "email", email: "bob@example.test" },
							role: "viewer",
							tokenDigest: "digest",
							expiresAt: new Date("2027-01-01T00:00:00.000Z"),
							createdAt: at,
							createdBy: owner,
						},
					},
					"invitation.issued",
				),
			),
		).toEqual({ status: "applied", sharingRevision: "2" });
	}

	/** Every live sharing row for an ID, as `table:tenant`, to compare before and after. */
	async function sharingRows(db: PGlite, id: string): Promise<readonly string[]> {
		const rows = await db.query<{ readonly row: string }>(
			`SELECT 'owner:' || tenant_id AS row FROM project_rolebook_owner WHERE resource_id = $1
UNION ALL SELECT 'member:' || tenant_id FROM project_rolebook_member WHERE resource_id = $1
UNION ALL SELECT 'invitation:' || tenant_id FROM project_rolebook_invitation WHERE resource_id = $1
UNION ALL SELECT 'idempotency:' || tenant_id FROM project_rolebook_idempotency WHERE resource_id = $1
ORDER BY 1`,
			[id],
		);
		return rows.rows.map((entry) => entry.row);
	}

	/** Recreate every live foreign key as earlier releases did, like an install not yet upgraded. */
	async function restoreUpdateCascade(db: PGlite): Promise<void> {
		for (const table of ["owner", "member", "invitation", "idempotency"]) {
			await db.exec(`ALTER TABLE project_rolebook_${table} DROP CONSTRAINT project_rolebook_${table}_resource_fk;
ALTER TABLE project_rolebook_${table} ADD CONSTRAINT project_rolebook_${table}_resource_fk
  FOREIGN KEY (tenant_id, resource_id) REFERENCES app.project (workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE;`);
		}
	}

	test("refuses an application key change that would carry sharing rows to another key", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			await seedShared(db, adapter, "p1");
			await db.query("INSERT INTO app.project VALUES ('A', 'p2', 'v1', 'private')");
			const before = await sharingRows(db, "p1");
			for (const statement of [
				"UPDATE app.project SET workspace_id = 'B' WHERE workspace_id = 'A' AND id = 'p1'",
				"UPDATE app.project SET id = 'p9' WHERE workspace_id = 'A' AND id = 'p1'",
				// One statement hands p1's key to another row, which ON UPDATE NO ACTION accepts.
				"UPDATE app.project SET id = CASE id WHEN 'p1' THEN 'p9' ELSE 'p1' END WHERE workspace_id = 'A' AND id IN ('p1', 'p2')",
			]) {
				await expect(db.exec(statement)).rejects.toMatchObject({ code: "23001" });
			}
			expect(await sharingRows(db, "p1")).toEqual(before);
			await expect(
				adapter.readAccess({
					tenantId: "B",
					resourceId: "p1",
					requiredEligibleSubjects: [alice],
					requestingPrincipals: [alice],
				}),
			).resolves.toBeUndefined();
			// Nothing references a resource without sharing rows, so its key may still change.
			await db.exec(
				"UPDATE app.project SET workspace_id = 'B' WHERE workspace_id = 'A' AND id = 'p2'",
			);
		} finally {
			await db.close();
		}
	});

	test("fails a deletion whose callback re-keys the resource instead of deleting it", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			await seedShared(db, adapter, "p1");
			const before = await sharingRows(db, "p1");
			const deletion = (
				key: string,
				deleteResource: DeletePostgresResourceInTransactionInput["deleteResource"],
			) =>
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceDeletedInTransaction(transaction, {
						tenantId: "A",
						resourceId: "p1",
						expectedResourceVersion: "v1",
						expectedSharingRevision: "2",
						actor: owner,
						requiredEligibleSubjects: [owner],
						idempotencyKey: key,
						idempotencyFingerprint: key,
						occurredAt: at,
						deleteResource,
					}),
				);
			const moveInstead: DeletePostgresResourceInTransactionInput["deleteResource"] = async (
				current,
			) => {
				const moved = await current.query(
					"UPDATE app.project SET workspace_id = 'B' WHERE workspace_id = 'A' AND id = 'p1' AND version = 'v1'",
				);
				return moved.rowCount === 1 ? "applied" : "conflict";
			};
			// The restricting foreign keys refuse the key change itself.
			await expect(deletion("restricted", moveInstead)).rejects.toMatchObject({ code: "23001" });
			expect(await sharingRows(db, "p1")).toEqual(before);
			// An install still on update-cascading keys lets it through; the survivor check refuses it.
			await restoreUpdateCascade(db);
			await expect(deletion("cascaded", moveInstead)).rejects.toMatchObject({
				code: "POSTGRES_LIFECYCLE_CONFLICT",
				message: "Resource deletion callback left the resource's sharing state live",
			});
			expect(await sharingRows(db, "p1")).toEqual(before);
			expect(await db.query("SELECT workspace_id FROM app.project WHERE id = 'p1'")).toMatchObject({
				rows: [{ workspace_id: "A" }],
			});
			// Another tenant's own resource with the same ID is not a survivor of this one.
			await db.query("INSERT INTO app.project VALUES ('B', 'p1', 'v1', 'private')");
			expect(
				await adapter.initializeResource({
					tenantId: "B",
					resourceId: "p1",
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			await expect(
				deletion("deleted", async (current) => {
					const removed = await current.query(
						"DELETE FROM app.project WHERE workspace_id = 'A' AND id = 'p1' AND version = 'v1'",
					);
					return removed.rowCount === 1 ? "applied" : "conflict";
				}),
			).resolves.toBe("applied");
			expect(await sharingRows(db, "p1")).toEqual(["owner:B"]);
		} finally {
			await db.close();
		}
	});

	test("forces a rollback when a move finds its resource already in the destination tenant", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			await seedShared(db, adapter, "p1");
			const before = await sharingRows(db, "p1");
			const moveAfterEarlyUpdate = (key: string) =>
				adapter.withLifecycleTransaction(async (transaction) => {
					await transaction.query(
						"UPDATE app.project SET workspace_id = 'B', version = 'v2' WHERE workspace_id = 'A' AND id = 'p1'",
					);
					return adapter.resourceMovedInTransaction(transaction, {
						fromTenantId: "A",
						toTenantId: "B",
						resourceId: "p1",
						expectedResourceVersion: "v1",
						expectedSharingRevision: "2",
						resultingResourceVersion: "v2",
						actor: owner,
						requiredEligibleSubjects: [owner],
						idempotencyKey: key,
						idempotencyFingerprint: key,
						occurredAt: at,
						moveResource: async () => "applied",
					});
				});
			// The restricting foreign keys refuse the early update itself.
			await expect(moveAfterEarlyUpdate("restricted")).rejects.toMatchObject({ code: "23001" });
			// On update-cascading keys the early update succeeds, and the move seam must not commit it.
			await restoreUpdateCascade(db);
			await expect(moveAfterEarlyUpdate("cascaded")).rejects.toMatchObject({
				code: "POSTGRES_LIFECYCLE_CONFLICT",
				message:
					"Resource already sits in the destination tenant; it was moved outside the lifecycle seam",
			});
			expect(await sharingRows(db, "p1")).toEqual(before);
			expect(
				await db.query("SELECT workspace_id, version FROM app.project WHERE id = 'p1'"),
			).toMatchObject({ rows: [{ workspace_id: "A", version: "v1" }] });
		} finally {
			await db.close();
		}
	});

	test("re-keys only the retained owner on a move, whichever foreign keys are installed", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			const move = (
				id: string,
				afterUpdate?: (current: SerializablePostgresTransaction) => Promise<unknown>,
			) =>
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceMovedInTransaction(transaction, {
						fromTenantId: "A",
						toTenantId: "B",
						resourceId: id,
						expectedResourceVersion: "v1",
						expectedSharingRevision: "2",
						resultingResourceVersion: "v2",
						actor: owner,
						requiredEligibleSubjects: [owner],
						idempotencyKey: `${id}-move`,
						idempotencyFingerprint: `${id}-move`,
						occurredAt: at,
						moveResource: async (current) => {
							const moved = await current.query(
								"UPDATE app.project SET workspace_id = 'B', version = 'v2' WHERE workspace_id = 'A' AND id = $1 AND version = 'v1'",
								[id],
							);
							await afterUpdate?.(current);
							return moved.rowCount === 1 ? "applied" : "conflict";
						},
					}),
				);
			await seedShared(db, adapter, "p1");
			// Microseconds a JavaScript Date cannot hold must survive the re-attachment.
			await db.exec(
				"UPDATE project_rolebook_owner SET created_at = '2026-03-01 00:00:00.123456+00' WHERE resource_id = 'p1'",
			);
			const before = await sharingRows(db, "p1");
			// A grant the callback writes at the destination is refused, and everything rolls back.
			await expect(
				move("p1", (current) =>
					current.query(
						`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id)
VALUES ('B', 'p1', 'user', 'alice', 'editor', now(), 'user', 'owner')`,
					),
				),
			).rejects.toMatchObject({
				code: "POSTGRES_LIFECYCLE_CONFLICT",
				message: "Resource move callback wrote sharing grants at the destination",
			});
			expect(await sharingRows(db, "p1")).toEqual(before);
			await expect(move("p1")).resolves.toBe("applied");
			expect(await sharingRows(db, "p1")).toEqual(["owner:B"]);
			expect(
				await db.query(
					"SELECT created_at = '2026-03-01 00:00:00.123456+00'::timestamptz AS exact FROM project_rolebook_owner WHERE resource_id = 'p1'",
				),
			).toMatchObject({ rows: [{ exact: true }] });
			// An install still on update-cascading keys moves only the owner too.
			await restoreUpdateCascade(db);
			await seedShared(db, adapter, "p2");
			await expect(move("p2")).resolves.toBe("applied");
			expect(await sharingRows(db, "p2")).toEqual(["owner:B"]);
			await expect(
				adapter.readAccess({
					tenantId: "B",
					resourceId: "p2",
					requiredEligibleSubjects: [alice],
					requestingPrincipals: [alice],
				}),
			).resolves.toMatchObject({ memberships: [], sharingRevision: "3" });
		} finally {
			await db.close();
		}
	});

	test("rolls back a mutation that stops after it has written", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			await seedShared(db, adapter, "p1");
			const state = async () =>
				(
					await db.query(`SELECT
  (SELECT string_agg(subject_id || ':' || role, ',' ORDER BY subject_id, role) FROM project_rolebook_member) AS members,
  (SELECT rolebook_sharing_revision::text FROM app.project WHERE id = 'p1') AS revision,
  (SELECT count(*)::int FROM project_rolebook_audit) AS audits,
  (SELECT count(*)::int FROM project_rolebook_idempotency) AS idempotency`)
				).rows[0];
			// Drift that leaves two rows for one membership makes a single-row write touch both.
			await db.exec(`ALTER TABLE project_rolebook_member DROP CONSTRAINT project_rolebook_member_pkey;
INSERT INTO project_rolebook_member SELECT * FROM project_rolebook_member;`);
			const drifted = await state();
			expect(drifted).toMatchObject({ members: "alice:editor,alice:editor", revision: "2" });
			await expect(
				adapter.applyMutation(
					mutationRequest(
						"A",
						"p1",
						"2",
						"revoke",
						{ kind: "revokeMember", subject: alice },
						"member.revoked",
					),
				),
			).resolves.toEqual({ status: "not_found" });
			await expect(
				adapter.applyMutation(
					mutationRequest(
						"A",
						"p1",
						"2",
						"change",
						{ kind: "changeRole", subject: alice, role: "viewer" },
						"member.role_changed",
					),
				),
			).resolves.toEqual({ status: "not_found" });
			expect(await state()).toEqual(drifted);
			await db.exec(`DELETE FROM project_rolebook_member;
ALTER TABLE project_rolebook_member ADD PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id);`);
			// A closing compare-and-swap that matches no row must not commit the grant written before it.
			await db.exec(`CREATE FUNCTION app.skip_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.rolebook_sharing_revision <> OLD.rolebook_sharing_revision THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER skip_revision BEFORE UPDATE ON app.project FOR EACH ROW EXECUTE FUNCTION app.skip_revision();`);
			const unchanged = await state();
			await expect(
				adapter.applyMutation(
					mutationRequest(
						"A",
						"p1",
						"2",
						"grant",
						{ kind: "grantRole", subject: mallory, role: "viewer" },
						"member.granted",
					),
				),
			).resolves.toEqual({ status: "conflict" });
			expect(await state()).toEqual(unchanged);
		} finally {
			await db.close();
		}
	});

	test("a gate SQL failure rolls back and returns governance_required through the pg executor", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			await seedShared(db, adapter, "p1");
			let rejectRollback = false;
			let discarded = false;
			const guarded = createPostgresSharingAdapter({
				resource,
				lockEligibleSubjects: fence,
				executor: createPgExecutor({
					async connect() {
						return {
							async query(sql, values) {
								if (rejectRollback && sql === "ROLLBACK") throw new Error("rollback failed");
								const result = await db.query<Record<string, unknown>>(sql, values);
								return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
							},
							release(discard) {
								discarded = discard === true;
							},
						};
					},
				}),
				governanceGate: {
					async beforeMutation(tx) {
						await (tx as ParameterizedSqlExecutor).query("SELECT * FROM app.missing_gate_table");
						return "clear" as const;
					},
				},
			});
			const mutate = () =>
				guarded.applyMutation(
					mutationRequest(
						"A",
						"p1",
						"2",
						"gate-failure",
						{ kind: "grantRole", subject: mallory, role: "viewer" },
						"member.granted",
					),
				);
			await expect(mutate()).resolves.toEqual({ status: "invalid", reason: "governance_required" });
			rejectRollback = true;
			await expect(mutate()).rejects.toThrow("rollback failed");
			expect(discarded).toBe(true);
		} finally {
			await db.close();
		}
	});

	test("a conflict from the authorization-fact fence rolls the mutation back and returns conflict", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			await seedShared(db, adapter, "p1");
			await db.exec("CREATE TABLE app.fence_log (n int)");
			let answer: unknown = "conflict";
			const fenced = createPostgresSharingAdapter({
				executor: pgliteExecutor(db),
				resource,
				lockEligibleSubjects: fence,
				revalidateAuthorizationFacts: async (input) => {
					// Written in the mutation transaction, so it survives only a committed mutation.
					await input.executor.query("INSERT INTO app.fence_log VALUES (1)");
					return answer as never;
				},
			});
			const state = async () =>
				(
					await db.query(`SELECT
  (SELECT string_agg(subject_id || ':' || role, ',' ORDER BY subject_id) FROM project_rolebook_member) AS members,
  (SELECT rolebook_sharing_revision::text FROM app.project WHERE id = 'p1') AS revision,
  (SELECT count(*)::int FROM project_rolebook_audit) AS audits,
  (SELECT count(*)::int FROM project_rolebook_idempotency) AS idempotency,
  (SELECT count(*)::int FROM app.fence_log) AS fenced`)
				).rows[0];
			const before = await state();
			const grant = {
				...mutationRequest(
					"A",
					"p1",
					"2",
					"fenced-grant",
					{ kind: "grantRole", subject: mallory, role: "viewer" },
					"member.granted",
				),
				requiredAuthorizationFacts: [
					{ type: "app.team-set", tenantId: "A", subject: owner, values: {} },
				],
			};
			await expect(fenced.applyMutation(grant)).resolves.toEqual({ status: "conflict" });
			expect(await state()).toEqual(before);
			// Only `true` applies; the same key is no replay, since the conflict recorded nothing.
			answer = true;
			await expect(fenced.applyMutation(grant)).resolves.toEqual({
				status: "applied",
				sharingRevision: "3",
			});
			expect(await state()).toMatchObject({
				members: "alice:editor,mallory:viewer",
				revision: "3",
				fenced: 1,
			});
		} finally {
			await db.close();
		}
	});

	test("reads sharing revisions as text rather than through a lossy bigint decoding", async () => {
		// Like `pg.types.setTypeParser(20, Number)`: bigint decodes to a number, exact only below 2^53.
		const { db, adapter } = await integrityFixture(
			new PGlite({ parsers: { 20: (value: string) => Number(value) } }),
		);
		try {
			await seedShared(db, adapter, "p1");
			await db.exec(
				"UPDATE app.project SET rolebook_sharing_revision = 9007199254740991 WHERE id = 'p1'",
			);
			await expect(
				adapter.readAccess({ tenantId: "A", resourceId: "p1", requiredEligibleSubjects: [owner] }),
			).resolves.toMatchObject({ sharingRevision: "9007199254740991" });
			await expect(
				adapter.applyMutation(
					mutationRequest(
						"A",
						"p1",
						"9007199254740991",
						"past-2-53",
						{ kind: "changeRole", subject: alice, role: "viewer" },
						"member.role_changed",
					),
				),
			).resolves.toEqual({ status: "applied", sharingRevision: "9007199254740992" });
			// Past 2^53 the decoded number rounds to a neighbour; the text read stays exact.
			await db.exec(
				"UPDATE project_rolebook_idempotency SET resulting_sharing_revision = 9007199254740993 WHERE idempotency_key = 'past-2-53'",
			);
			await expect(
				adapter.readMutationIdempotency({
					tenantId: "A",
					resourceId: "p1",
					idempotencyKey: "past-2-53",
					idempotencyFingerprint: "past-2-53",
				}),
			).resolves.toEqual({ status: "already_applied", sharingRevision: "9007199254740993" });
			// A row revision the driver could only have rounded reads as absent, never as a neighbour.
			await db.exec(
				"UPDATE app.project SET rolebook_sharing_revision = 9007199254740993 WHERE id = 'p1'",
			);
			await expect(
				adapter.readAccess({ tenantId: "A", resourceId: "p1", requiredEligibleSubjects: [owner] }),
			).resolves.toBeUndefined();
		} finally {
			await db.close();
		}
	});

	test("never repeats a deleted or moved resource's revision when its ID is reused", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			const recreate = async (): Promise<string | undefined> => {
				await db.query("INSERT INTO app.project VALUES ('A', 'p1', 'v1', 'private')");
				expect(
					await adapter.initializeResource({
						tenantId: "A",
						resourceId: "p1",
						owner: alice,
						actor: alice,
						occurredAt: at,
					}),
				).toBe("applied");
				return (
					await adapter.readAccess({
						tenantId: "A",
						resourceId: "p1",
						requiredEligibleSubjects: [alice],
					})
				)?.sharingRevision;
			};
			const staleGrant = (revision: string, key: string) =>
				adapter.applyMutation(
					mutationRequest(
						"A",
						"p1",
						revision,
						key,
						{ kind: "grantRole", subject: mallory, role: "editor" },
						"member.granted",
					),
				);
			const lifecycle = {
				expectedResourceVersion: "v1",
				actor: alice,
				requiredEligibleSubjects: [alice],
				occurredAt: at,
			} as const;
			// A key that never held a resource still starts at revision zero.
			await seedShared(db, adapter, "p1");
			// Deleted through the lifecycle seam, then re-created with the same ID and version.
			await expect(
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceDeletedInTransaction(transaction, {
						...lifecycle,
						tenantId: "A",
						resourceId: "p1",
						expectedSharingRevision: "2",
						actor: owner,
						requiredEligibleSubjects: [owner],
						idempotencyKey: "delete",
						idempotencyFingerprint: "delete",
						deleteResource: async (current) =>
							(
								await current.query(
									"DELETE FROM app.project WHERE workspace_id = 'A' AND id = 'p1' AND version = 'v1'",
								)
							).rowCount === 1
								? "applied"
								: "conflict",
					}),
				),
			).resolves.toBe("applied");
			expect(await recreate()).toBe("3");
			for (const revision of ["0", "1", "2"]) {
				await expect(staleGrant(revision, `stale-${revision}`)).resolves.toEqual({
					status: "conflict",
				});
			}
			// Deleted directly by the application, as a tenant deletion cascade would.
			await db.exec("DELETE FROM app.project WHERE workspace_id = 'A' AND id = 'p1'");
			expect(await recreate()).toBe("4");
			await expect(staleGrant("3", "stale-3")).resolves.toEqual({ status: "conflict" });
			// Moved to tenant B, after which a new resource takes its key in tenant A.
			await expect(
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceMovedInTransaction(transaction, {
						...lifecycle,
						fromTenantId: "A",
						toTenantId: "B",
						resourceId: "p1",
						expectedSharingRevision: "4",
						resultingResourceVersion: "v2",
						idempotencyKey: "move",
						idempotencyFingerprint: "move",
						moveResource: async (current) =>
							(
								await current.query(
									"UPDATE app.project SET workspace_id = 'B', version = 'v2' WHERE workspace_id = 'A' AND id = 'p1' AND version = 'v1'",
								)
							).rowCount === 1
								? "applied"
								: "conflict",
					}),
				),
			).resolves.toBe("applied");
			expect(await recreate()).toBe("5");
			await expect(staleGrant("4", "stale-4")).resolves.toEqual({ status: "conflict" });
			expect(
				await db.query(
					"SELECT tenant_id, resource_id, sharing_revision::text AS revision FROM project_rolebook_revision_floor ORDER BY tenant_id",
				),
			).toMatchObject({
				rows: [
					{ tenant_id: "A", resource_id: "p1", revision: "5" },
					{ tenant_id: "B", resource_id: "p1", revision: "5" },
				],
			});
		} finally {
			await db.close();
		}
	});

	test("refuses a stale mutation against a re-created resource nobody has initialized", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			await db.query("INSERT INTO app.project VALUES ('A', 'p1', 'v1', 'private')");
			expect(
				await adapter.initializeResource({
					tenantId: "A",
					resourceId: "p1",
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			await expect(
				adapter.readAccess({ tenantId: "A", resourceId: "p1", requiredEligibleSubjects: [owner] }),
			).resolves.toMatchObject({ resourceVersion: "v1", sharingRevision: "0" });
			await expect(
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceDeletedInTransaction(transaction, {
						tenantId: "A",
						resourceId: "p1",
						expectedResourceVersion: "v1",
						expectedSharingRevision: "0",
						actor: owner,
						requiredEligibleSubjects: [owner],
						idempotencyKey: "delete",
						idempotencyFingerprint: "delete",
						occurredAt: at,
						deleteResource: async (current) =>
							(
								await current.query(
									"DELETE FROM app.project WHERE workspace_id = 'A' AND id = 'p1' AND version = 'v1'",
								)
							).rowCount === 1
								? "applied"
								: "conflict",
					}),
				),
			).resolves.toBe("applied");
			// The application row is back at the column default revision, with no owner yet.
			await db.query("INSERT INTO app.project VALUES ('A', 'p1', 'v1', 'private')");
			await expect(
				adapter.applyMutation(
					mutationRequest(
						"A",
						"p1",
						"0",
						"stale",
						{ kind: "grantRole", subject: mallory, role: "editor" },
						"member.granted",
					),
				),
			).resolves.toEqual({ status: "conflict" });
			expect(await sharingRows(db, "p1")).toEqual([]);
			// Its eventual owner starts without the grant the stale request tried to make.
			expect(
				await adapter.initializeResource({
					tenantId: "A",
					resourceId: "p1",
					owner: alice,
					actor: alice,
					occurredAt: at,
				}),
			).toBe("applied");
			await expect(
				adapter.readAccess({ tenantId: "A", resourceId: "p1", requiredEligibleSubjects: [alice] }),
			).resolves.toMatchObject({ ownership: { subject: alice }, memberships: [] });
		} finally {
			await db.close();
		}
	});

	test("refuses a stale deletion of a re-created resource nobody has initialized, while a never-initialized first generation still deletes", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			let callbacks = 0;
			const remove = (resourceId: string, key: string, expectedSharingRevision = "0") =>
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceDeletedInTransaction(transaction, {
						tenantId: "A",
						resourceId,
						expectedResourceVersion: "v1",
						expectedSharingRevision,
						actor: owner,
						requiredEligibleSubjects: [owner],
						idempotencyKey: key,
						idempotencyFingerprint: key,
						occurredAt: at,
						deleteResource: async (current) => {
							callbacks += 1;
							return (
								await current.query(
									"DELETE FROM app.project WHERE workspace_id = 'A' AND id = $1 AND version = 'v1'",
									[resourceId],
								)
							).rowCount === 1
								? "applied"
								: "conflict";
						},
					}),
				);
			const create = (resourceId: string) =>
				db.query("INSERT INTO app.project VALUES ('A', $1, 'v1', 'private')", [resourceId]);
			const live = async (resourceId: string) =>
				(
					await db.query("SELECT 1 FROM app.project WHERE workspace_id = 'A' AND id = $1", [
						resourceId,
					])
				).rows.length === 1;
			const initialize = (resourceId: string, subject: ResourceRef) =>
				adapter.initializeResource({
					tenantId: "A",
					resourceId,
					owner: subject,
					actor: subject,
					occurredAt: at,
				});
			await create("p1");
			expect(await initialize("p1", owner)).toBe("applied");
			// Two deletions are authorized against the never-mutated resource: version v1, revision 0.
			// The first applies through the seam and leaves the key's revision floor behind.
			await expect(remove("p1", "first")).resolves.toBe("applied");
			expect(callbacks).toBe(1);
			// The application re-creates the key at the same version. Until it is initialized the
			// row sits at the column-default revision with no owner: exactly what the delayed
			// deletion, under its own fresh key, was authorized against. It conflicts before its
			// callback, and the replacement stays.
			await create("p1");
			await expect(remove("p1", "delayed")).resolves.toBe("conflict");
			expect(callbacks).toBe(1);
			expect(await live("p1")).toBe(true);
			expect(await sharingRows(db, "p1")).toEqual([]);
			expect(
				await db.query(
					"SELECT 1 FROM project_rolebook_lifecycle WHERE idempotency_key = 'delayed'",
				),
			).toMatchObject({ rows: [] });
			// Once initialized, the new generation starts past the floor, so the stale deletion still
			// conflicts on its revision, and one authorized against the new generation applies.
			expect(await initialize("p1", alice)).toBe("applied");
			await expect(remove("p1", "delayed-again")).resolves.toBe("conflict");
			await expect(remove("p1", "current", "1")).resolves.toBe("applied");
			expect(callbacks).toBe(2);
			expect(await live("p1")).toBe(false);
			// A first generation nobody initialized has no floor row and may still be deleted here;
			// that deletion records a floor, so a resource re-created under the key is a later
			// generation and its uninitialized row is protected like any other.
			await create("p2");
			await expect(remove("p2", "uninitialized")).resolves.toBe("applied");
			expect(await live("p2")).toBe(false);
			await create("p2");
			await expect(remove("p2", "uninitialized-again")).resolves.toBe("conflict");
			expect(await live("p2")).toBe(true);
			expect(callbacks).toBe(3);
		} finally {
			await db.close();
		}
	});

	test("rolls back an initialization under a key whose revision floor is exhausted instead of committing an owner at a reused revision", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			const initialization = {
				tenantId: "A",
				resourceId: "p1",
				owner: alice,
				actor: alice,
				occurredAt: at,
			} as const;
			const remove = (key: string, expectedSharingRevision: string) =>
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceDeletedInTransaction(transaction, {
						tenantId: "A",
						resourceId: "p1",
						expectedResourceVersion: "v1",
						expectedSharingRevision,
						actor: owner,
						requiredEligibleSubjects: [owner],
						idempotencyKey: key,
						idempotencyFingerprint: key,
						occurredAt: at,
						deleteResource: async (current) =>
							(
								await current.query(
									"DELETE FROM app.project WHERE workspace_id = 'A' AND id = 'p1' AND version = 'v1'",
								)
							).rowCount === 1
								? "applied"
								: "conflict",
					}),
				);
			await db.query("INSERT INTO app.project VALUES ('A', 'p1', 'v1', 'private')");
			expect(await adapter.initializeResource({ ...initialization, owner, actor: owner })).toBe(
				"applied",
			);
			// The resource reaches the largest bigint revision and is deleted there, so the key's
			// floor has no successor.
			await db.exec(
				"UPDATE app.project SET rolebook_sharing_revision = 9223372036854775807 WHERE id = 'p1'",
			);
			await expect(remove("delete", "9223372036854775807")).resolves.toBe("applied");
			expect(
				await db.query(
					"SELECT sharing_revision::text AS revision FROM project_rolebook_revision_floor",
				),
			).toMatchObject({ rows: [{ revision: "9223372036854775807" }] });
			// The application re-creates the key. No revision past the floor is representable, so
			// the new generation cannot be initialized, and nothing of the attempt commits: in the
			// adapter's own transaction...
			await db.query("INSERT INTO app.project VALUES ('A', 'p1', 'v1', 'private')");
			await expect(adapter.initializeResource(initialization)).rejects.toBeInstanceOf(
				PostgresLifecycleConflictError,
			);
			// ...in a caller-owned lifecycle transaction, whose own write rolls back with it even when
			// the caller swallows the error...
			let caught: unknown;
			await adapter
				.withLifecycleTransaction(async (transaction) => {
					await transaction.query("UPDATE app.project SET visibility = 'public' WHERE id = 'p1'");
					try {
						await adapter.initializeResourceInTransaction(transaction, initialization);
					} catch (error) {
						caught = error;
					}
				})
				.catch((error: unknown) => {
					expect(error).toBe(caught);
				});
			expect(caught).toBeInstanceOf(PostgresLifecycleConflictError);
			expect(await db.query("SELECT visibility FROM app.project WHERE id = 'p1'")).toMatchObject({
				rows: [{ visibility: "private" }],
			});
			// ...and in a transaction the application opened itself, which the error ends.
			await expect(
				pgliteExecutor(db).transaction({ isolationLevel: "serializable" }, (transaction) =>
					adapter.initializeResourceInTransaction(transaction, initialization),
				),
			).rejects.toBeInstanceOf(PostgresLifecycleConflictError);
			expect(await sharingRows(db, "p1")).toEqual([]);
			expect(
				await db.query(
					"SELECT count(*)::int AS count FROM project_rolebook_audit WHERE action = 'resource.initialized'",
				),
			).toMatchObject({ rows: [{ count: 1 }] });
			expect(
				await db.query(
					"SELECT rolebook_sharing_revision::text AS revision FROM app.project WHERE id = 'p1'",
				),
			).toMatchObject({ rows: [{ revision: "0" }] });
			// The uninitialized replacement is a later generation under the key, so a deletion
			// authorized at the column-default revision conflicts rather than removing it.
			await expect(remove("stale", "0")).resolves.toBe("conflict");
			expect(
				await db.query("SELECT count(*)::int AS count FROM app.project WHERE id = 'p1'"),
			).toMatchObject({ rows: [{ count: 1 }] });
		} finally {
			await db.close();
		}
	});

	test("backfills revision floors from initialized resources when the floor table is created", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			await seedShared(db, adapter, "p1");
			await db.query("INSERT INTO app.project VALUES ('A', 'uninitialized', 'v1', 'private')");
			// An install from before the floor table existed.
			await db.exec("DROP TABLE project_rolebook_revision_floor");
			for (const migration of createResourceSharingMigrations(resource))
				await db.exec(migration.sql);
			expect(
				await db.query(
					"SELECT tenant_id, resource_id, sharing_revision::text AS revision FROM project_rolebook_revision_floor",
				),
			).toMatchObject({ rows: [{ tenant_id: "A", resource_id: "p1", revision: "2" }] });
			// A rerun keeps the table's contents rather than backfilling again.
			await db.exec("UPDATE project_rolebook_revision_floor SET sharing_revision = 7");
			for (const migration of createResourceSharingMigrations(resource))
				await db.exec(migration.sql);
			await db.exec("DELETE FROM app.project WHERE id = 'p1'");
			await db.query("INSERT INTO app.project VALUES ('A', 'p1', 'v1', 'private')");
			await adapter.initializeResource({
				tenantId: "A",
				resourceId: "p1",
				owner,
				actor: owner,
				occurredAt: at,
			});
			await expect(
				adapter.readAccess({ tenantId: "A", resourceId: "p1", requiredEligibleSubjects: [owner] }),
			).resolves.toMatchObject({ sharingRevision: "8" });
		} finally {
			await db.close();
		}
	});

	test("treats IDs their columns cannot hold as absent instead of raising cast errors", async () => {
		const db = new PGlite();
		try {
			await db.exec(`CREATE SCHEMA app;
CREATE TABLE app.doc (workspace_id uuid NOT NULL, id uuid NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));`);
			const uuidResource = {
				resourceType: "doc",
				table: ["app", "doc"],
				tenantColumn: "workspace_id",
				idColumn: "id",
				tenantSqlType: "uuid",
				resourceSqlType: "uuid",
				resourceVersionColumn: "version",
				sharingTablePrefix: "doc",
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "doc", id: String(row.id) }, []),
			} as const;
			for (const migration of createResourceSharingMigrations(uuidResource))
				await db.exec(migration.sql);
			const tenant = "6f0c1f9e-0000-4000-8000-000000000001";
			const doc = "6f0c1f9e-0000-4000-8000-0000000000aa";
			await db.query("INSERT INTO app.doc VALUES ($1, $2, 'v1')", [tenant, doc]);
			const adapter = createPostgresSharingAdapter({
				executor: pgliteExecutor(db),
				resource: uuidResource,
				lockEligibleSubjects: async () => true,
			});
			expect(
				await adapter.initializeResource({
					tenantId: tenant,
					resourceId: doc,
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			let callbacks = 0;
			const lifecycle = {
				expectedResourceVersion: "v1",
				expectedSharingRevision: "0",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: "lifecycle",
				idempotencyFingerprint: "lifecycle",
				occurredAt: at,
			} as const;
			for (const [tenantId, resourceId] of [
				[tenant, "not-a-uuid"],
				["not-a-uuid", doc],
				[tenant, "\u0000"],
			] as const) {
				await expect(
					adapter.readAccess({ tenantId, resourceId, requiredEligibleSubjects: [owner] }),
				).resolves.toBeUndefined();
				await expect(
					adapter.readInvitation({ tenantId, resourceId, invitationId: "invitation" }),
				).resolves.toBeUndefined();
				await expect(
					adapter.readMutationIdempotency({
						tenantId,
						resourceId,
						idempotencyKey: "key",
						idempotencyFingerprint: "key",
					}),
				).resolves.toEqual({ status: "missing" });
				const grant = mutationRequest(
					tenantId,
					resourceId,
					"0",
					"key",
					{ kind: "grantRole", subject: alice, role: "editor" },
					"member.granted",
				);
				await expect(adapter.applyMutation(grant)).resolves.toEqual({ status: "not_found" });
				// An invalid date is refused first, as in the memory and SQLite stores.
				await expect(
					adapter.applyMutation({
						...grant,
						audit: { ...grant.audit, occurredAt: "2026-01-01T00:00:00Z" as never },
					}),
				).rejects.toThrow(new RangeError("Expected a valid Date"));
				await expect(
					adapter.initializeResource({ tenantId, resourceId, owner, actor: owner, occurredAt: at }),
				).resolves.toBe("not_found");
				await expect(
					adapter.withLifecycleTransaction((transaction) =>
						adapter.resourceDeletedInTransaction(transaction, {
							...lifecycle,
							tenantId,
							resourceId,
							deleteResource: async () => {
								callbacks += 1;
								return "applied";
							},
						}),
					),
				).resolves.toBe("not_found");
				// A malformed source, or a malformed destination for a well-formed source.
				for (const [fromTenantId, toTenantId, movedId] of [
					[tenantId, tenant, resourceId],
					[tenant, tenantId === tenant ? "not-a-uuid" : tenantId, doc],
				] as const) {
					await expect(
						adapter.withLifecycleTransaction((transaction) =>
							adapter.resourceMovedInTransaction(transaction, {
								...lifecycle,
								fromTenantId,
								toTenantId,
								resourceId: movedId,
								resultingResourceVersion: "v2",
								moveResource: async () => {
									callbacks += 1;
									return "applied";
								},
							}),
						),
					).resolves.toBe("not_found");
				}
			}
			expect(callbacks).toBe(0);
			// A batch leaves out only the IDs its column rejects; a rejected tenant holds nothing.
			await expect(
				adapter.readAccessBatch({
					tenantId: tenant,
					resourceIds: ["not-a-uuid", doc],
					requiredEligibleSubjects: [owner],
				}),
			).resolves.toMatchObject([{ resourceId: doc }]);
			await expect(
				adapter.readAccessBatch({
					tenantId: "not-a-uuid",
					resourceIds: [doc],
					requiredEligibleSubjects: [owner],
				}),
			).resolves.toEqual([]);
			await expect(
				adapter.listCandidates({
					tenantId: "not-a-uuid",
					principals: [owner],
					includeAllTenantResources: false,
					resourceIds: [],
					limit: 5,
				}),
			).resolves.toEqual({ candidates: [], exhausted: true });
			await expect(
				adapter.listCandidates({
					tenantId: tenant,
					principals: [alice],
					includeAllTenantResources: false,
					resourceIds: ["not-a-uuid", doc],
					limit: 5,
				}),
			).resolves.toEqual({ candidates: [{ resourceId: doc, cursor: doc }], exhausted: true });
		} finally {
			await db.close();
		}
		// PostgreSQL text cannot hold NUL, which would otherwise surface as a raw encoding error.
		const { db: textDb, adapter: textAdapter } = await integrityFixture();
		try {
			await expect(
				textAdapter.readAccess({
					tenantId: "A",
					resourceId: "p\u0000",
					requiredEligibleSubjects: [owner],
				}),
			).resolves.toBeUndefined();
			await expect(
				textAdapter.readAccessBatch({
					tenantId: "A\u0000",
					resourceIds: ["p1"],
					requiredEligibleSubjects: [owner],
				}),
			).resolves.toEqual([]);
		} finally {
			await textDb.close();
		}
	});

	test("binds a lifecycle record to the revision it was authorized against, so a same-key retry against a re-created resource conflicts", async () => {
		for (const removal of ["delete", "move"] as const) {
			const { db, adapter } = await integrityFixture();
			try {
				// Owner plus alice's membership and an invitation: revision 2.
				await seedShared(db, adapter, "p1");
				const command = {
					expectedResourceVersion: "v1",
					actor: owner,
					requiredEligibleSubjects: [owner],
					occurredAt: at,
					idempotencyKey: "remove",
					// A fingerprint built from the key and application version, which the re-created
					// resource shares, cannot tell the two generations apart.
					idempotencyFingerprint: "remove:A:p1:v1",
				} as const;
				const remove = (expectedSharingRevision: string) =>
					adapter.withLifecycleTransaction((transaction) =>
						removal === "delete"
							? adapter.resourceDeletedInTransaction(transaction, {
									...command,
									expectedSharingRevision,
									tenantId: "A",
									resourceId: "p1",
									deleteResource: async (current) =>
										(
											await current.query(
												"DELETE FROM app.project WHERE workspace_id = 'A' AND id = 'p1' AND version = 'v1'",
											)
										).rowCount === 1
											? "applied"
											: "conflict",
								})
							: adapter.resourceMovedInTransaction(transaction, {
									...command,
									expectedSharingRevision,
									fromTenantId: "A",
									toTenantId: "B",
									resourceId: "p1",
									resultingResourceVersion: "v2",
									moveResource: async (current) =>
										(
											await current.query(
												"UPDATE app.project SET workspace_id = 'B', version = 'v2' WHERE workspace_id = 'A' AND id = 'p1' AND version = 'v1'",
											)
										).rowCount === 1
											? "applied"
											: "conflict",
								}),
					);
				await expect(remove("2")).resolves.toBe("applied");
				// A genuine retry, authorized against the resource that is gone, replays as applied.
				await expect(remove("2")).resolves.toBe("already_applied");
				// The application re-creates the resource under the same key and version, shares it,
				// and reads the new generation: its revision started past the old one's.
				await db.query("INSERT INTO app.project VALUES ('A', 'p1', 'v1', 'private')");
				expect(
					await adapter.initializeResource({
						tenantId: "A",
						resourceId: "p1",
						owner,
						actor: owner,
						occurredAt: at,
					}),
				).toBe("applied");
				expect(
					await adapter.applyMutation(
						mutationRequest(
							"A",
							"p1",
							"3",
							"regrant",
							{ kind: "grantRole", subject: alice, role: "viewer" },
							"member.granted",
						),
					),
				).toEqual({ status: "applied", sharingRevision: "4" });
				const read = () =>
					adapter.readAccess({
						tenantId: "A",
						resourceId: "p1",
						requiredEligibleSubjects: [owner],
					});
				const current = await read();
				expect(current).toMatchObject({
					sharingRevision: "4",
					ownership: { subject: owner },
					memberships: [{ subject: alice, role: "viewer" }],
				});
				// The same key and fingerprint authorized against the new generation is another
				// command: it conflicts, and the new generation keeps its row, owner, and grant.
				await expect(remove("4")).resolves.toBe("conflict");
				// The stale retry still replays, and still touches nothing.
				await expect(remove("2")).resolves.toBe("already_applied");
				await expect(read()).resolves.toEqual(current);
				expect(
					await db.query("SELECT version FROM app.project WHERE workspace_id = 'A' AND id = 'p1'"),
				).toMatchObject({ rows: [{ version: "v1" }] });
				expect(await sharingRows(db, "p1")).toEqual(
					removal === "delete"
						? ["idempotency:A", "member:A", "owner:A"]
						: ["idempotency:A", "member:A", "owner:A", "owner:B"],
				);
				expect(
					await db.query(
						"SELECT operation, expected_sharing_revision::text AS revision FROM project_rolebook_lifecycle",
					),
				).toMatchObject({ rows: [{ operation: removal, revision: "2" }] });
			} finally {
				await db.close();
			}
		}
	});

	test("a legacy lifecycle record from before the upgrade vouches for a replay only while the row it removed is gone", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			// Owner plus alice's membership and an invitation: revision 2.
			await seedShared(db, adapter, "p1");
			let callbacks = 0;
			const remove = (expectedSharingRevision: string) =>
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceDeletedInTransaction(transaction, {
						tenantId: "A",
						resourceId: "p1",
						expectedResourceVersion: "v1",
						expectedSharingRevision,
						actor: owner,
						requiredEligibleSubjects: [owner],
						occurredAt: at,
						idempotencyKey: "delete",
						idempotencyFingerprint: "delete:A:p1:v1",
						deleteResource: async (current) => {
							callbacks += 1;
							return (
								await current.query(
									"DELETE FROM app.project WHERE workspace_id = 'A' AND id = 'p1' AND version = 'v1'",
								)
							).rowCount === 1
								? "applied"
								: "conflict";
						},
					}),
				);
			await expect(remove("2")).resolves.toBe("applied");
			expect(callbacks).toBe(1);
			// An install that deleted before the revision was recorded and upgraded afterwards: the
			// record comes through the migration with NULL.
			await db.exec("ALTER TABLE project_rolebook_lifecycle DROP COLUMN expected_sharing_revision");
			for (const migration of createResourceSharingMigrations(resource))
				await db.exec(migration.sql);
			expect(
				await db.query("SELECT expected_sharing_revision FROM project_rolebook_lifecycle"),
			).toMatchObject({ rows: [{ expected_sharing_revision: null }] });
			// While the row is gone the record still replays, whatever revision the retry names.
			await expect(remove("2")).resolves.toBe("already_applied");
			await expect(remove("9")).resolves.toBe("already_applied");
			// The application re-creates the resource under the same key and version and shares it.
			await db.query("INSERT INTO app.project VALUES ('A', 'p1', 'v1', 'private')");
			expect(
				await adapter.initializeResource({
					tenantId: "A",
					resourceId: "p1",
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			expect(
				await adapter.applyMutation(
					mutationRequest(
						"A",
						"p1",
						"3",
						"regrant",
						{ kind: "grantRole", subject: alice, role: "viewer" },
						"member.granted",
					),
				),
			).toEqual({ status: "applied", sharingRevision: "4" });
			const read = () =>
				adapter.readAccess({ tenantId: "A", resourceId: "p1", requiredEligibleSubjects: [owner] });
			const current = await read();
			expect(current).toMatchObject({
				sharingRevision: "4",
				ownership: { subject: owner },
				memberships: [{ subject: alice, role: "viewer" }],
			});
			// The record cannot tell which generation a retry belongs to, so with a row under the key
			// the same key and fingerprint conflict at the old and the new revision alike, and the new
			// generation keeps its row, owner, and grant.
			await expect(remove("2")).resolves.toBe("conflict");
			await expect(remove("4")).resolves.toBe("conflict");
			expect(callbacks).toBe(1);
			await expect(read()).resolves.toEqual(current);
			expect(await sharingRows(db, "p1")).toEqual(["idempotency:A", "member:A", "owner:A"]);
		} finally {
			await db.close();
		}
	});

	test("replays a legacy lifecycle record without a recorded revision by fingerprint alone while its row is gone", async () => {
		const { db, adapter } = await integrityFixture();
		try {
			// Records from before the revision was stored: the upgrade leaves them NULL.
			await db.exec(`INSERT INTO project_rolebook_lifecycle
(tenant_id, resource_id, operation, idempotency_key, idempotency_fingerprint, occurred_at)
VALUES ('A', 'gone', 'delete', 'legacy', 'legacy:gone', now()), ('A', 'gone', 'move', 'legacy', 'legacy:gone', now())`);
			let callbacks = 0;
			const command = {
				expectedResourceVersion: "v1",
				expectedSharingRevision: "7",
				actor: owner,
				requiredEligibleSubjects: [owner],
				occurredAt: at,
				resourceId: "gone",
				idempotencyKey: "legacy",
			} as const;
			const deletion = (idempotencyFingerprint: string) =>
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceDeletedInTransaction(transaction, {
						...command,
						idempotencyFingerprint,
						tenantId: "A",
						deleteResource: async () => {
							callbacks += 1;
							return "applied";
						},
					}),
				);
			const move = (idempotencyFingerprint: string, toTenantId = "B") =>
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceMovedInTransaction(transaction, {
						...command,
						idempotencyFingerprint,
						fromTenantId: "A",
						toTenantId,
						resultingResourceVersion: "v2",
						moveResource: async () => {
							callbacks += 1;
							return "applied";
						},
					}),
				);
			await expect(deletion("legacy:gone")).resolves.toBe("already_applied");
			await expect(move("legacy:gone")).resolves.toBe("already_applied");
			await expect(deletion("another command")).resolves.toBe("conflict");
			await expect(move("another command")).resolves.toBe("conflict");
			expect(callbacks).toBe(0);
			// The resource the records name comes back under the same key: they can no longer vouch
			// for a replay, so the same key and fingerprint conflict for a delete, a cross-tenant
			// move, and a same-tenant move alike, and the new generation stays untouched.
			await db.query("INSERT INTO app.project VALUES ('A', 'gone', 'v1', 'private')");
			expect(
				await adapter.initializeResource({
					tenantId: "A",
					resourceId: "gone",
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			await expect(deletion("legacy:gone")).resolves.toBe("conflict");
			await expect(move("legacy:gone")).resolves.toBe("conflict");
			await expect(move("legacy:gone", "A")).resolves.toBe("conflict");
			expect(callbacks).toBe(0);
			await expect(
				adapter.readAccess({
					tenantId: "A",
					resourceId: "gone",
					requiredEligibleSubjects: [owner],
				}),
			).resolves.toMatchObject({ sharingRevision: "0", ownership: { subject: owner } });
		} finally {
			await db.close();
		}
	});

	test("reads a uuid resource through any input form and returns its canonical ID", async () => {
		const db = new PGlite();
		try {
			await db.exec(`CREATE SCHEMA app;
CREATE TABLE app.doc (workspace_id uuid NOT NULL, id uuid NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));`);
			const uuidResource = {
				resourceType: "doc",
				table: ["app", "doc"],
				tenantColumn: "workspace_id",
				idColumn: "id",
				tenantSqlType: "uuid",
				resourceSqlType: "uuid",
				resourceVersionColumn: "version",
				sharingTablePrefix: "doc",
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "doc", id: String(row.id) }, []),
			} as const;
			for (const migration of createResourceSharingMigrations(uuidResource))
				await db.exec(migration.sql);
			const tenant = "6f0c1f9e-0000-4000-8000-000000000001";
			const doc = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
			await db.query("INSERT INTO app.doc VALUES ($1, $2, 'v1')", [tenant, doc]);
			const adapter = createPostgresSharingAdapter({
				executor: pgliteExecutor(db),
				resource: uuidResource,
				lockEligibleSubjects: async () => true,
			});
			expect(
				await adapter.initializeResource({
					tenantId: tenant,
					resourceId: doc,
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			// Every input form PostgreSQL accepts names the same row; the snapshot carries the
			// stored (canonical lowercase hyphenated) form, as the batch read always has.
			for (const form of [doc, doc.toUpperCase(), `{${doc}}`, doc.replaceAll("-", "")]) {
				const snapshot = await adapter.readAccess({
					tenantId: tenant,
					resourceId: form,
					requiredEligibleSubjects: [owner],
				});
				expect(snapshot).toMatchObject({
					tenantId: tenant,
					resourceId: doc,
					resource: { ref: { type: "doc", id: doc } },
					resourceVersion: "v1",
					sharingRevision: "0",
					ownership: { subject: owner },
					memberships: [],
				});
				await expect(
					adapter.readAccessBatch({
						tenantId: tenant,
						resourceIds: [form],
						requiredEligibleSubjects: [owner],
					}),
				).resolves.toMatchObject([{ resourceId: doc }]);
			}
		} finally {
			await db.close();
		}
	});

	test("treats a move between two spellings of one uuid tenant as a same-tenant move and keeps its grants", async () => {
		const db = new PGlite();
		try {
			await db.exec(`CREATE SCHEMA app;
CREATE TABLE app.doc (workspace_id uuid NOT NULL, id uuid NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));`);
			const uuidResource = {
				resourceType: "doc",
				table: ["app", "doc"],
				tenantColumn: "workspace_id",
				idColumn: "id",
				tenantSqlType: "uuid",
				resourceSqlType: "uuid",
				resourceVersionColumn: "version",
				sharingTablePrefix: "doc",
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "doc", id: String(row.id) }, []),
			} as const;
			for (const migration of createResourceSharingMigrations(uuidResource))
				await db.exec(migration.sql);
			const tenant = "6f0c1f9e-0000-4000-8000-000000000001";
			const doc = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
			await db.query("INSERT INTO app.doc VALUES ($1, $2, 'v1')", [tenant, doc]);
			const adapter = createPostgresSharingAdapter({
				executor: pgliteExecutor(db),
				resource: uuidResource,
				lockEligibleSubjects: async () => true,
			});
			expect(
				await adapter.initializeResource({
					tenantId: tenant,
					resourceId: doc,
					owner,
					actor: owner,
					occurredAt: at,
				}),
			).toBe("applied");
			expect(
				await adapter.applyMutation(
					mutationRequest(
						tenant,
						doc,
						"0",
						"grant",
						{ kind: "grantRole", subject: alice, role: "editor" },
						"member.granted",
					),
				),
			).toEqual({ status: "applied", sharingRevision: "1" });
			// Each destination spelling names the source tenant itself. Compared as strings they
			// differ, which would detach the grants as for a cross-tenant move and then fail on the
			// source row that, correctly, never left.
			let version = 1;
			let revision = 1;
			for (const destination of [
				tenant.toUpperCase(),
				`{${tenant.toUpperCase()}}`,
				tenant.replaceAll("-", ""),
			]) {
				const from = `v${version}`;
				version += 1;
				await expect(
					adapter.withLifecycleTransaction((transaction) =>
						adapter.resourceMovedInTransaction(transaction, {
							fromTenantId: tenant,
							toTenantId: destination,
							resourceId: doc,
							expectedResourceVersion: from,
							expectedSharingRevision: String(revision),
							resultingResourceVersion: `v${version}`,
							actor: owner,
							requiredEligibleSubjects: [owner],
							idempotencyKey: `move-${version}`,
							idempotencyFingerprint: `move-${version}`,
							occurredAt: at,
							moveResource: async (current) =>
								(
									await current.query(
										"UPDATE app.doc SET version = $3 WHERE workspace_id = $1 AND id = $2 AND version = $4",
										[tenant, doc, `v${version}`, from],
									)
								).rowCount === 1
									? "applied"
									: "conflict",
						}),
					),
				).resolves.toBe("applied");
				revision += 1;
				await expect(
					adapter.readAccess({
						tenantId: tenant,
						resourceId: doc,
						requiredEligibleSubjects: [owner],
					}),
				).resolves.toMatchObject({
					resourceVersion: `v${version}`,
					sharingRevision: String(revision),
					ownership: { subject: owner },
					memberships: [{ subject: alice, role: "editor" }],
				});
			}
			expect(
				await db.query(
					"SELECT count(*)::integer AS total FROM doc_rolebook_member WHERE tenant_id = $1",
					[tenant],
				),
			).toMatchObject({ rows: [{ total: 1 }] });
		} finally {
			await db.close();
		}
	});
});

describe("PGlite case-insensitive identity columns", () => {
	const owner = { type: "user", id: "owner" } as const;
	const bob = { type: "user", id: "bob" } as const;
	const carol = { type: "user", id: "carol" } as const;
	const at = new Date("2026-04-01T00:00:00.000Z");
	const clock = { now: () => new Date(at) };
	const membershipFence = createPostgresMembershipEligibilityFence({
		table: ["auth", "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});
	const roleFence = createPostgresWorkspaceRoleAuthorizationFactFence({
		table: ["auth", "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
		memberIdColumn: "id",
		roleColumn: "role",
		factType: "workspace-role",
	});
	const recipientFence = createPostgresEmailInvitationRecipientFence({
		membershipTable: ["auth", "member"],
		membershipTenantColumn: "organization_id",
		membershipSubjectIdColumn: "user_id",
		userTable: ["auth", "user"],
		userIdColumn: "id",
		userEmailColumn: "email",
		userEmailVerifiedColumn: "email_verified",
		emailNormalization: "exact",
	});
	/** Bob's membership row and role, as his identity adapter read them at preflight. */
	const bobsRole: TransactionalAuthorizationFact = {
		type: "workspace-role",
		tenantId: "A",
		subject: bob,
		values: { memberId: "m1", role: "admin" },
	};

	/**
	 * Identity tables whose subject and user columns are `citext`, and whose email column carries a
	 * nondeterministic (case-insensitive) collation, so SQL `=` folds case: `bob` and `BOB` are
	 * distinct subjects to the sharing layer but one value to the database. (A `citext` email would
	 * not do for the recipient fence, which binds the address as `text`: PostgreSQL then compares
	 * as text, case-sensitively; the column's own collation applies to that comparison regardless.)
	 */
	async function citextFixture(): Promise<{
		readonly db: PGlite;
		readonly adapter: PostgresSharingAdapter;
	}> {
		const db = new PGlite({ extensions: { citext } });
		await db.exec(`
CREATE EXTENSION citext;
CREATE SCHEMA app;
CREATE SCHEMA auth;
CREATE COLLATION app.ci (provider = icu, locale = '@colStrength=secondary', deterministic = false);
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, visibility text NOT NULL, PRIMARY KEY (workspace_id, id));
CREATE TABLE auth.member (id text PRIMARY KEY, organization_id text NOT NULL, user_id citext NOT NULL, role text NOT NULL);
CREATE TABLE auth.user (id citext PRIMARY KEY, email text COLLATE app.ci NOT NULL, email_verified boolean NOT NULL);
INSERT INTO auth.member VALUES ('m0', 'A', 'owner', 'admin'), ('m1', 'A', 'bob', 'admin'), ('m2', 'A', 'carol', 'member');
INSERT INTO auth.user VALUES ('owner', 'owner@example.test', TRUE), ('bob', 'bob@example.test', TRUE), ('carol', 'Carol@Example.test', TRUE);
INSERT INTO app.project VALUES ('A', 'p1', 'v1', 'private');`);
		for (const migration of createResourceSharingMigrations(resource)) await db.exec(migration.sql);
		const adapter = createPostgresSharingAdapter({
			executor: pgliteExecutor(db),
			resource,
			lockEligibleSubjects: membershipFence,
			revalidateAuthorizationFacts: roleFence,
			lockInvitationRecipient: recipientFence,
			clock,
		});
		expect(
			await adapter.initializeResource({
				tenantId: "A",
				resourceId: "p1",
				owner,
				actor: owner,
				occurredAt: at,
			}),
		).toBe("applied");
		return { db, adapter };
	}

	function mutationBy(
		actor: ResourceRef,
		key: string,
		expectedSharingRevision: string,
		mutation: ApplyMutationRequest["mutation"],
		action: ApplyMutationRequest["audit"]["action"],
		facts: readonly TransactionalAuthorizationFact[] = [],
	): ApplyMutationRequest {
		return {
			tenantId: "A",
			resourceId: "p1",
			expectedResourceVersion: "v1",
			expectedSharingRevision,
			actor,
			requiredEligibleSubjects: [actor, carol],
			requiredAuthorizationFacts: facts,
			idempotencyKey: key,
			idempotencyFingerprint: key,
			mutation,
			audit: {
				id: key,
				tenantId: "A",
				resourceType: "project",
				resourceId: "p1",
				actor,
				action,
				occurredAt: at,
				idempotencyKey: key,
			},
		};
	}

	test("a membership reassigned to a case-confusable subject after preflight satisfies neither the eligibility fence nor the role fact", async () => {
		const { db, adapter } = await citextFixture();
		try {
			const changeRole = (key: string, revision: string) =>
				mutationBy(
					bob,
					key,
					revision,
					{ kind: "changeRole", subject: carol, role: "editor" },
					"member.role_changed",
					[bobsRole],
				);
			// Before the reassignment bob's membership and role fact hold, and his grant applies.
			await expect(
				adapter.applyMutation(
					mutationBy(
						bob,
						"grant",
						"0",
						{ kind: "grantRole", subject: carol, role: "viewer" },
						"member.granted",
						[bobsRole],
					),
				),
			).resolves.toEqual({ status: "applied", sharingRevision: "1" });
			// Membership m1 is reassigned to the distinct subject BOB after bob's preflight read. The
			// citext column still matches `bob` in SQL; the fences compare the row's text exactly.
			await db.exec("UPDATE auth.member SET user_id = 'BOB' WHERE id = 'm1'");
			await expect(adapter.applyMutation(changeRole("change", "1"))).resolves.toEqual({
				status: "invalid",
				reason: "identity_ineligible",
			});
			// With the eligibility fence standing aside, the role fact alone is refused as well.
			const factsOnly = createPostgresSharingAdapter({
				executor: pgliteExecutor(db),
				resource,
				lockEligibleSubjects: async () => true,
				revalidateAuthorizationFacts: roleFence,
			});
			await expect(factsOnly.applyMutation(changeRole("facts", "1"))).resolves.toEqual({
				status: "invalid",
				reason: "identity_ineligible",
			});
			await expect(
				adapter.readAccess({ tenantId: "A", resourceId: "p1", requiredEligibleSubjects: [owner] }),
			).resolves.toMatchObject({
				sharingRevision: "1",
				memberships: [{ subject: carol, role: "viewer" }],
			});
			// Each fence answers for the spelling the row now holds, and for that one only.
			const executor = pgliteExecutor(db);
			for (const [id, member] of [
				["BOB", true],
				["bob", false],
				["Bob", false],
			] as const) {
				await expect(
					membershipFence({ executor, tenantId: "A", subjects: [{ type: "user", id }] }),
				).resolves.toBe(member);
				await expect(
					roleFence({
						executor,
						tenantId: "A",
						facts: [{ ...bobsRole, subject: { type: "user", id } }],
					}),
				).resolves.toBe(member);
			}
		} finally {
			await db.close();
		}
	});

	test("an email invitation is consumed only by the subject whose membership and verified address are exactly the recipient's", async () => {
		const { db, adapter } = await citextFixture();
		try {
			// The eligibility fence stands aside so that the recipient fence alone decides.
			const recipientOnly = createPostgresSharingAdapter({
				executor: pgliteExecutor(db),
				resource,
				lockEligibleSubjects: async () => true,
				lockInvitationRecipient: recipientFence,
				clock,
			});
			const issue = (id: string, email: string, revision: string) =>
				adapter.applyMutation(
					mutationBy(
						owner,
						`issue-${id}`,
						revision,
						{
							kind: "issueInvitation",
							invitation: {
								id,
								recipient: { type: "email", email },
								role: "viewer",
								tokenDigest: `digest-${id}`,
								expiresAt: new Date("2027-01-01T00:00:00.000Z"),
								createdAt: at,
								createdBy: owner,
							},
						},
						"invitation.issued",
					),
				);
			const consume = (id: string, email: string, revision: string, key = id) =>
				recipientOnly.applyMutation(
					mutationBy(
						carol,
						`consume-${key}`,
						revision,
						{
							kind: "consumeInvitation",
							invitationId: id,
							tokenDigest: `digest-${id}`,
							recipient: { type: "email", email },
							subject: carol,
							consumedAt: at,
						},
						"invitation.consumed",
					),
				);
			await expect(issue("lower", "carol@example.test", "0")).resolves.toEqual({
				status: "applied",
				sharingRevision: "1",
			});
			await expect(issue("stored", "Carol@Example.test", "1")).resolves.toEqual({
				status: "applied",
				sharingRevision: "2",
			});
			// Carol's stored address is `Carol@Example.test`. Under `exact` normalization the
			// column's collation matches the lower-case recipient in SQL; the fence compares the text.
			await expect(consume("lower", "carol@example.test", "2")).resolves.toEqual({
				status: "invalid",
				reason: "invitation_recipient_mismatch",
			});
			// Membership m2 is reassigned to the distinct subject CAROL after carol's preflight read.
			// The citext column still matches `carol` in SQL; the fence compares the row's text.
			await db.exec("UPDATE auth.member SET user_id = 'CAROL' WHERE id = 'm2'");
			await expect(consume("stored", "Carol@Example.test", "2", "reassigned")).resolves.toEqual({
				status: "invalid",
				reason: "invitation_recipient_mismatch",
			});
			await db.exec("UPDATE auth.member SET user_id = 'carol' WHERE id = 'm2'");
			await expect(consume("stored", "Carol@Example.test", "2")).resolves.toEqual({
				status: "applied",
				sharingRevision: "3",
			});
			await expect(
				adapter.readAccess({ tenantId: "A", resourceId: "p1", requiredEligibleSubjects: [owner] }),
			).resolves.toMatchObject({ memberships: [{ subject: carol, role: "viewer" }] });
		} finally {
			await db.close();
		}
	});
});

const postgresContractFactory: SharingAdapterContractFactory = {
	async create() {
		// Each case builds a fresh PGlite instance. Retire the ones already finished with -
		// keeping the newest, since one case holds two fixtures - so the WASM heaps do not
		// accumulate across the whole contract and slow every later case down.
		for (const retired of contractDatabases.splice(0, contractDatabases.length - 1)) {
			await retired.close();
		}
		const contractDatabase = new PGlite();
		contractDatabases.push(contractDatabase);
		const contractExecutor = pgliteExecutor(contractDatabase);
		await contractDatabase.exec(`
CREATE SCHEMA app;
CREATE SCHEMA auth;
CREATE TABLE auth.member (
  organization_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE app.project (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  visibility text NOT NULL,
  PRIMARY KEY (workspace_id, id)
);`);
		for (const migration of createResourceSharingMigrations(resource)) {
			await contractDatabase.exec(migration.sql);
		}
		for (const subjectId of new Set(
			contractSubjects
				.filter((subject) => subject.id !== sharingAdapterContractSubjects.outsider.id)
				.map((subject) => subject.id),
		)) {
			await contractDatabase.query(
				"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2)",
				[contractTenant, subjectId],
			);
		}
		const clock = new ContractClock();
		// The contract flips this to prove that only a literal `true` passes a fence.
		let nonBooleanFences = false;
		let nonBooleanFactRevalidation = false;
		const membershipFence = createPostgresMembershipEligibilityFence({
			table: ["auth", "member"],
			tenantColumn: "organization_id",
			subjectIdColumn: "user_id",
		});
		// PGlite is not the checked `createPgExecutor` pool and offers no strict listing page
		// (asserted as capability_missing in list-access.integration.test.ts). This contract run
		// lists through the TEST-ONLY unfenced stub so the adapter's own reads and the canonical
		// scan stay exercised here; it is never strict-page evidence (real PostgreSQL 18 is).
		const adapter = unfencedPages(
			createPostgresSharingAdapter({
				clock,
				executor: contractExecutor,
				resource,
				lockEligibleSubjects: async (input) =>
					nonBooleanFences ? ("false" as unknown as boolean) : membershipFence(input),
				// Facts stay unverifiable in this fixture (false), as before the toggle existed.
				revalidateAuthorizationFacts: async () =>
					nonBooleanFences || nonBooleanFactRevalidation ? ("false" as unknown as boolean) : false,
				lockInvitationRecipient: async ({ verification }) => {
					const recipient = verification.recipient;
					return recipient.type === "subject"
						? recipient.subject.type === verification.subject.type &&
								recipient.subject.id === verification.subject.id
						: contractSubjects.some(
								(subject) =>
									subject.type === verification.subject.type &&
									subject.id === verification.subject.id &&
									subject.attributes?.email === recipient.email,
							);
				},
			}),
		);
		const seedInTenant = async (tenantId: string, id: string) => {
			await contractDatabase.query(
				"INSERT INTO app.project (workspace_id, id, version, visibility) VALUES ($1, $2, $3, $4)",
				[tenantId, id, "v1", "private"],
			);
			// Initialization fences the owner in its tenant; the second tenant's principals stay
			// ineligible outside this call, so the eligibility row lives only while it runs.
			const ownerId = sharingAdapterContractSubjects.owner.id;
			const eligible = await contractDatabase.query(
				"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
				[tenantId, ownerId],
			);
			try {
				const initialized = await contractExecutor.transaction(
					{ isolationLevel: "serializable" },
					(transaction) =>
						adapter.initializeResourceInTransaction(transaction, {
							tenantId,
							resourceId: id,
							owner: sharingAdapterContractSubjects.owner,
							actor: sharingAdapterContractSubjects.owner,
							occurredAt: clock.now(),
						}),
				);
				if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
			} finally {
				if (eligible.rowCount === 1)
					await contractDatabase.query(
						"DELETE FROM auth.member WHERE organization_id = $1 AND user_id = $2",
						[tenantId, ownerId],
					);
			}
		};
		return {
			adapter,
			sharing: contractSharing(adapter, clock),
			async readAudits() {
				const events = await contractDatabase.query<{
					readonly action: ApplyMutationRequest["audit"]["action"];
					readonly invitation_id: string | null;
					readonly idempotency_key: string;
				}>("SELECT action, invitation_id, idempotency_key FROM project_rolebook_audit");
				return events.rows
					.filter((event) => event.action !== "resource.initialized")
					.map((event) => ({
						action: event.action,
						...(event.invitation_id ? { invitationId: event.invitation_id } : {}),
						idempotencyKey: event.idempotency_key,
					}));
			},
			now: () => clock.now(),
			setNow: (value: Date) => clock.set(value),
			useNonBooleanFences() {
				nonBooleanFences = true;
			},
			useNonBooleanFactRevalidation() {
				nonBooleanFactRevalidation = true;
			},
			async deleteApplicationResource(resourceId: string, transaction: unknown) {
				await (transaction as SerializablePostgresTransaction).query(
					"DELETE FROM app.project WHERE workspace_id = $1 AND id = $2",
					[contractTenant, resourceId],
				);
			},
			async moveApplicationResource(input) {
				const transaction = input.transaction as SerializablePostgresTransaction;
				const moved = await transaction.query(
					"UPDATE app.project SET workspace_id = $1, version = $2 WHERE workspace_id = $3 AND id = $4 RETURNING 1",
					[input.toTenantId, input.resultingResourceVersion, contractTenant, input.resourceId],
				);
				return moved.rows.length === 1 ? "applied" : "conflict";
			},
			async grantTenantEligibility(tenantId, subject) {
				await contractDatabase.query(
					"INSERT INTO auth.member (organization_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
					[tenantId, subject.id],
				);
			},
			async storeSnapshot() {
				const tables = await contractDatabase.query<{ readonly name: string }>(
					`SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) AS name
FROM information_schema.tables
WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
ORDER BY 1`,
				);
				const dump: unknown[] = [];
				for (const { name } of tables.rows) {
					const rows = await contractDatabase.query(`SELECT * FROM ${name}`);
					dump.push([
						name,
						rows.rows
							.map((row) =>
								JSON.stringify(row, (_key, value) =>
									typeof value === "bigint" ? `${value}n` : value,
								),
							)
							.sort(),
					]);
				}
				return JSON.stringify(dump);
			},
			async revokeTenantEligibility(subject) {
				// The authoritative row the adapter's FOR SHARE fence locks.
				await contractDatabase.query(
					"DELETE FROM auth.member WHERE organization_id = $1 AND user_id = $2",
					[contractTenant, subject.id],
				);
			},
			seedInTenant,
			async seed(id = "project_1", memberships: readonly SharingAdapterContractMembership[] = []) {
				await seedInTenant(contractTenant, id);
				for (const membership of memberships) {
					await contractDatabase.query(
						`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
						[
							contractTenant,
							id,
							membership.subject.type,
							membership.subject.id,
							membership.role,
							clock.now(),
							sharingAdapterContractSubjects.owner.type,
							sharingAdapterContractSubjects.owner.id,
							membership.expiresAt ?? null,
						],
					);
				}
			},
		};
	},
};

describe("PostgreSQL reusable sharing adapter contract", () => {
	for (const contract of sharingOwnerInventoryContract(postgresContractFactory)) {
		test(contract.name, contract.run, 30_000);
	}
	for (const contract of sharingAdapterContract(postgresContractFactory)) {
		// Contracts include fresh WASM database initialization, sometimes for two fixtures.
		// Allow startup headroom on loaded workers while retaining a bounded test deadline.
		test(contract.name, contract.run, 30_000);
	}
});

describe("PostgreSQL execution lookup", () => {
	const grant = {
		kind: "grantRole" as const,
		resource: { type: "project", id: "project_1" },
		subject: sharingAdapterContractSubjects.viewer,
		role: "viewer",
		idempotencyKey: "lookup-postgres",
	};
	const owner = sharingAdapterContractSubjects.owner;
	const probe = {
		tenantId: "tenant_a",
		resourceId: "project_1",
		idempotencyKey: "lookup-postgres",
		idempotencyFingerprint: "not-the-fingerprint",
	};
	async function committed() {
		const fixture = await postgresContractFactory.create();
		const database = contractDatabases[contractDatabases.length - 1] as PGlite;
		await fixture.seed();
		const applied = await fixture.sharing
			.forTenant({ tenantId: "tenant_a", actor: owner })
			.execute(grant);
		expect(applied.ok).toBe(true);
		return { fixture, database };
	}

	test("reads in read-only transactions, where the replay read cannot run", async () => {
		const { fixture, database } = await committed();
		await database.exec("SET default_transaction_read_only = on");
		try {
			expect(await fixture.adapter.lookupMutationIdempotency?.(probe)).toEqual({
				status: "conflict",
			});
			expect(
				await fixture.adapter.lookupMutationIdempotency?.({ ...probe, tenantId: "tenant_fresh" }),
			).toEqual({ status: "missing" });
			// The replay read runs the writer barrier, which writes.
			await expect(
				fixture.adapter.readMutationIdempotency({ ...probe, tenantId: "tenant_fresh" }),
			).rejects.toThrow();
		} finally {
			await database.exec("SET default_transaction_read_only = off");
		}
	}, 30_000);

	test("answers an actor without access the same for a recorded and an unused key in a read-only transaction", async () => {
		const { fixture, database } = await committed();
		const invitee = sharingAdapterContractSubjects.invitee;
		const lookup = fixture.sharing.forTenant({
			tenantId: "tenant_a",
			actor: invitee,
		}).lookupExecution;
		if (!lookup) throw new Error("createSharing tenants offer lookupExecution");
		await database.exec("SET default_transaction_read_only = on");
		try {
			// The membership fence behind the access check locks rows, which a read-only
			// transaction refuses: the lookup must not answer differently because of it.
			expect(await lookup(grant)).toEqual({ status: "not_found" });
			expect(await lookup({ ...grant, idempotencyKey: "never-used" })).toEqual({
				status: "not_found",
			});
		} finally {
			await database.exec("SET default_transaction_read_only = off");
		}
	}, 30_000);

	test("refuses a tenant whose hierarchy enrollment has started, writing nothing", async () => {
		const { fixture, database } = await committed();
		await database.query(
			"UPDATE app.rolebook_control_tenant_writer_barrier SET enrollment_lifecycle = 1 WHERE tenant_id = $1",
			["tenant_a"],
		);
		const before = await fixture.storeSnapshot?.();
		const refused = await fixture.adapter.lookupMutationIdempotency?.(probe).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect((refused as { reason?: unknown } | undefined)?.reason).toBe("enrolled");
		// Whatever the resource ID, as on SQLite: the tenant is probed before the key is judged.
		const invalidResource = await fixture.adapter
			.lookupMutationIdempotency?.({ ...probe, resourceId: "" })
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect((invalidResource as { reason?: unknown } | undefined)?.reason).toBe("enrolled");
		const lookup = fixture.sharing.forTenant({
			tenantId: "tenant_a",
			actor: owner,
		}).lookupExecution;
		expect(await lookup?.(grant)).toEqual({ status: "refused", code: "HIERARCHY_UNAVAILABLE" });
		expect(await fixture.storeSnapshot?.()).toBe(before);
	}, 30_000);
});

describe("PostgreSQL listAccess contract", () => {
	for (const contract of sharingListAccessContract(postgresContractFactory)) {
		test(contract.name, contract.run, 30_000);
	}
});

describe("PostgreSQL preview contract", () => {
	for (const contract of sharingPreviewContract(postgresContractFactory)) {
		test(contract.name, contract.run, 30_000);
	}
});
