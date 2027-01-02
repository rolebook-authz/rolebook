import { Database, type SQLQueryBindings } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import type { ResourceRef } from "@rolebook/core";
import {
	type ApplyMutationRequest,
	MAX_OPAQUE_ID_LENGTH,
	type TransactionalAuthorizationFact,
} from "@rolebook/sharing";
import {
	createBunSqliteExecutor,
	type OwnedExecutor,
	SqliteCleanupFailedError,
	SqliteExecutorRetiredError,
	SqliteExecutorSourceError,
} from "../src/bun.js";
import {
	applyResourceSharingMigrations,
	asImmediateSqliteTransaction,
	createResourceSharingMigrations,
	createSqliteEmailInvitationRecipientFence,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	createSqliteWorkspaceRoleAuthorizationFactFence,
	type ParameterizedSqliteExecutor,
	SqliteForeignKeysDisabledError,
	SqliteJournalModeError,
	SqliteLifecycleConflictError,
	type SqliteSharingAdapter,
	isRetryableBusyError,
	withImmediateTransaction,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { utf16UnitCountSql } from "../src/reads.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";
import {
	APPLICATION_SCHEMA,
	applyStatements,
	memoryExecutor,
	resource,
	sqlAll,
	sqlGet,
	sqlRun,
	temporaryDirectory,
} from "./support.js";

const owner: ResourceRef = Object.freeze({ type: "user", id: "owner" });
const viewer: ResourceRef = Object.freeze({ type: "user", id: "viewer" });
const invitee: ResourceRef = Object.freeze({ type: "user", id: "invitee" });
const occurredAt = new Date("2026-01-01T00:00:00.000Z");

const membershipFence = createSqliteMembershipEligibilityFence({
	table: "member",
	tenantColumn: "organization_id",
	subjectIdColumn: "user_id",
});

interface Setup {
	readonly executor: OwnedExecutor;
	readonly adapter: SqliteSharingAdapter;
}

async function setup(
	options: { readonly executor?: OwnedExecutor; readonly clock?: { now(): Date } } = {},
): Promise<Setup> {
	const executor = options.executor ?? memoryExecutor();
	await applyStatements(executor, APPLICATION_SCHEMA);
	await applyResourceSharingMigrations(executor, resource);
	for (const tenant of ["tenant-a", "tenant-b"]) {
		for (const subject of [owner, viewer, invitee]) {
			await executor.query("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [
				tenant,
				subject.id,
			]);
		}
	}
	const adapter = createSqliteSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: membershipFence,
		...(options.clock ? { clock: options.clock } : {}),
	});
	return { executor, adapter };
}

async function seed(
	{ executor, adapter }: Setup,
	id = "project-a",
	tenantId = "tenant-a",
): Promise<void> {
	await withImmediateTransaction(executor, async (transaction) => {
		await transaction.query(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')",
			[tenantId, id],
		);
		await adapter.initializeResourceInTransaction(transaction, {
			tenantId,
			resourceId: id,
			owner,
			actor: owner,
			occurredAt,
		});
	});
}

function request(
	input: Pick<ApplyMutationRequest, "mutation" | "expectedSharingRevision" | "idempotencyKey"> & {
		readonly actor?: ResourceRef;
		readonly subjects?: readonly ResourceRef[];
		readonly action?: ApplyMutationRequest["audit"]["action"];
	},
): ApplyMutationRequest {
	const actor = input.actor ?? owner;
	return {
		tenantId: "tenant-a",
		resourceId: "project-a",
		expectedResourceVersion: "v1",
		expectedSharingRevision: input.expectedSharingRevision,
		actor,
		requiredEligibleSubjects: input.subjects ?? [actor],
		mutation: input.mutation,
		audit: {
			id: `audit-${input.idempotencyKey}`,
			tenantId: "tenant-a",
			resourceType: "project",
			resourceId: "project-a",
			actor,
			action: input.action ?? "member.granted",
			occurredAt,
			idempotencyKey: input.idempotencyKey,
		},
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint: `fingerprint-${input.idempotencyKey}`,
	};
}

async function count(executor: ParameterizedSqliteExecutor, sql: string): Promise<number> {
	return Number((await sqlGet<{ count: number }>(executor, sql))?.count);
}

/**
 * The connection is outside any transaction: a bare query is refused inside a transaction the
 * executor did not begin (5d), so one that succeeds shows that none is open.
 */
async function expectOutsideTransaction(executor: ParameterizedSqliteExecutor): Promise<void> {
	expect(await sqlGet(executor, "SELECT 1 AS outside")).toEqual({ outside: 1 });
}

describe("SQLite integration", () => {
	test("flat gate SQL failure rolls back its writes and returns governance_required", async () => {
		const sqlite = await setup();
		await seed(sqlite);
		await sqlRun(sqlite.executor, "CREATE TABLE gate_probe (n INTEGER)");
		const guarded = createSqliteSharingAdapter({
			resource,
			executor: sqlite.executor,
			lockEligibleSubjects: membershipFence,
			governanceGate: {
				async beforeMutation(tx) {
					const connection = tx as ParameterizedSqliteExecutor;
					await connection.query("INSERT INTO gate_probe VALUES (1)");
					await connection.query("SELECT * FROM missing_gate_table");
					return "clear" as const;
				},
			},
		});
		expect(
			await guarded.applyMutation(
				request({
					expectedSharingRevision: "0",
					idempotencyKey: "gate",
					mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
				}),
			),
		).toEqual({ status: "invalid", reason: "governance_required" });
		expect(await count(sqlite.executor, "SELECT count(*) AS count FROM gate_probe")).toBe(0);
	});
	test("checks invitation expiry with the database clock at consumption instead of a client timestamp", async () => {
		const sqlite = await setup();
		await seed(sqlite);
		const wallTime = Date.now();
		const staleClientTime = new Date(wallTime - 120_000);
		for (const [id, expiresAt] of [
			["expired", new Date(wallTime - 60_000)],
			["current", new Date(wallTime + 60_000)],
		] as const) {
			await sqlite.adapter.applyMutation(
				request({
					expectedSharingRevision: id === "expired" ? "0" : "1",
					idempotencyKey: `issue-${id}`,
					action: "invitation.issued",
					mutation: {
						kind: "issueInvitation",
						invitation: {
							id,
							recipient: { type: "subject", subject: invitee },
							role: "viewer",
							tokenDigest: `digest-${id}`,
							expiresAt,
							createdAt: staleClientTime,
							createdBy: owner,
						},
					},
				}),
			);
		}
		const consume = (id: string, key: string) =>
			sqlite.adapter.applyMutation(
				request({
					expectedSharingRevision: "2",
					actor: invitee,
					idempotencyKey: key,
					action: "invitation.consumed",
					mutation: {
						kind: "consumeInvitation",
						invitationId: id,
						tokenDigest: `digest-${id}`,
						recipient: { type: "subject", subject: invitee },
						subject: invitee,
						// The stale client timestamp precedes expiry; only the database clock rejects it.
						consumedAt: staleClientTime,
					},
				}),
			);
		await expect(consume("expired", "consume-expired")).resolves.toEqual({
			status: "invalid",
			reason: "invitation_unavailable",
		});
		await expect(consume("current", "consume-current")).resolves.toEqual({
			status: "applied",
			sharingRevision: "3",
		});
		// Only token digests are stored; the invitation rows hold no raw secret.
		expect(
			await sqlAll(
				sqlite.executor,
				"SELECT token_digest FROM project_rolebook_invitation ORDER BY invitation_id",
			),
		).toEqual([{ token_digest: "digest-current" }, { token_digest: "digest-expired" }]);
	});

	test("refuses to reissue an existing invitation ID", async () => {
		const sqlite = await setup();
		await seed(sqlite);
		const issue = (revision: string, key: string) =>
			sqlite.adapter.applyMutation(
				request({
					expectedSharingRevision: revision,
					idempotencyKey: key,
					action: "invitation.issued",
					mutation: {
						kind: "issueInvitation",
						invitation: {
							id: "invite",
							recipient: { type: "email", email: "someone@example.test" },
							role: "viewer",
							tokenDigest: key,
							expiresAt: new Date(Date.now() + 60_000),
							createdAt: occurredAt,
							createdBy: owner,
						},
					},
				}),
			);
		await expect(issue("0", "first")).resolves.toEqual({ status: "applied", sharingRevision: "1" });
		await expect(issue("1", "second")).resolves.toEqual({
			status: "invalid",
			reason: "invitation_unavailable",
		});
		expect(
			await sqlAll(sqlite.executor, "SELECT token_digest FROM project_rolebook_invitation"),
		).toEqual([{ token_digest: "first" }]);
	});

	test("uses an injected clock for expiry when one is configured", async () => {
		let now = new Date("2020-01-01T00:00:00.000Z");
		const sqlite = await setup({ clock: { now: () => now } });
		await seed(sqlite);
		const expiresAt = new Date("2020-01-02T00:00:00.000Z");
		await sqlite.adapter.applyMutation(
			request({
				expectedSharingRevision: "0",
				idempotencyKey: "issue",
				action: "invitation.issued",
				mutation: {
					kind: "issueInvitation",
					invitation: {
						id: "invite",
						recipient: { type: "subject", subject: invitee },
						role: "viewer",
						tokenDigest: "digest",
						expiresAt,
						createdAt: now,
						createdBy: owner,
					},
				},
			}),
		);
		now = new Date("2020-01-03T00:00:00.000Z");
		await expect(
			sqlite.adapter.applyMutation(
				request({
					expectedSharingRevision: "1",
					actor: invitee,
					idempotencyKey: "consume",
					action: "invitation.consumed",
					mutation: {
						kind: "consumeInvitation",
						invitationId: "invite",
						tokenDigest: "digest",
						recipient: { type: "subject", subject: invitee },
						subject: invitee,
						consumedAt: new Date("2020-01-01T12:00:00.000Z"),
					},
				}),
			),
		).resolves.toEqual({ status: "invalid", reason: "invitation_unavailable" });
	});

	test("checks database-local email recipients under the write lock", async () => {
		const sqlite = await setup();
		await sqlRun(
			sqlite.executor,
			"CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT NOT NULL, email_verified INTEGER NOT NULL)",
		);
		await sqlRun(
			sqlite.executor,
			"INSERT INTO user VALUES ('invitee', ' Invitee@Example.test ', 1)",
		);
		const adapter = createSqliteSharingAdapter({
			executor: sqlite.executor,
			resource,
			lockEligibleSubjects: membershipFence,
			lockInvitationRecipient: createSqliteEmailInvitationRecipientFence({
				membershipTable: "member",
				membershipTenantColumn: "organization_id",
				membershipSubjectIdColumn: "user_id",
				userTable: "user",
				userIdColumn: "id",
				userEmailColumn: "email",
				userEmailVerifiedColumn: "email_verified",
			}),
		});
		await seed(sqlite);
		const expiresAt = new Date(Date.now() + 86_400_000);
		await adapter.applyMutation(
			request({
				expectedSharingRevision: "0",
				idempotencyKey: "issue",
				action: "invitation.issued",
				mutation: {
					kind: "issueInvitation",
					invitation: {
						id: "invite",
						recipient: { type: "email", email: "invitee@example.test" },
						role: "editor",
						tokenDigest: "digest",
						expiresAt,
						createdAt: occurredAt,
						createdBy: owner,
					},
				},
			}),
		);
		const consume = (key: string) =>
			adapter.applyMutation(
				request({
					expectedSharingRevision: "1",
					actor: invitee,
					idempotencyKey: key,
					action: "invitation.consumed",
					mutation: {
						kind: "consumeInvitation",
						invitationId: "invite",
						tokenDigest: "digest",
						recipient: { type: "email", email: "invitee@example.test" },
						subject: invitee,
						consumedAt: new Date(),
					},
				}),
			);
		await sqlRun(sqlite.executor, "UPDATE user SET email_verified = 0");
		await expect(consume("unverified")).resolves.toEqual({
			status: "invalid",
			reason: "invitation_recipient_mismatch",
		});
		await sqlRun(sqlite.executor, "UPDATE user SET email_verified = 1");
		await expect(consume("verified")).resolves.toEqual({ status: "applied", sharingRevision: "2" });
		await expect(
			adapter.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [invitee],
				requestingPrincipals: [invitee],
			}),
		).resolves.toMatchObject({ memberships: [{ subject: invitee, role: "editor" }] });
	});

	test("keeps sharing revisions exact beyond 2^53 and refuses to overflow the INTEGER range", async () => {
		const sqlite = await setup();
		await seed(sqlite);
		await sqlRun(
			sqlite.executor,
			"UPDATE project SET rolebook_sharing_revision = 9007199254740993",
		);
		const snapshot = await sqlite.adapter.readAccess({
			tenantId: "tenant-a",
			resourceId: "project-a",
			requiredEligibleSubjects: [owner],
		});
		expect(snapshot?.sharingRevision).toBe("9007199254740993");
		await expect(
			sqlite.adapter.applyMutation(
				request({
					expectedSharingRevision: "9007199254740993",
					subjects: [owner, viewer],
					idempotencyKey: "grant",
					mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
				}),
			),
		).resolves.toEqual({ status: "applied", sharingRevision: "9007199254740994" });
		await expect(
			sqlite.adapter.readMutationIdempotency({
				tenantId: "tenant-a",
				resourceId: "project-a",
				idempotencyKey: "grant",
				idempotencyFingerprint: "fingerprint-grant",
			}),
		).resolves.toEqual({ status: "already_applied", sharingRevision: "9007199254740994" });
		await sqlRun(
			sqlite.executor,
			"UPDATE project SET rolebook_sharing_revision = 9223372036854775807",
		);
		await expect(
			sqlite.adapter.applyMutation(
				request({
					expectedSharingRevision: "9223372036854775807",
					subjects: [owner, viewer],
					idempotencyKey: "overflow",
					mutation: { kind: "changeRole", subject: viewer, role: "editor" },
				}),
			),
		).resolves.toEqual({ status: "conflict" });
		expect(await sqlGet(sqlite.executor, "SELECT role FROM project_rolebook_member")).toEqual({
			role: "viewer",
		});
	});

	test("compares INTEGER resource versions beyond 2^53 exactly", async () => {
		const database = memoryExecutor();
		await applyStatements(database, [
			APPLICATION_SCHEMA[0],
			`CREATE TABLE project (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`,
			"INSERT INTO member VALUES ('tenant-a', 'owner'), ('tenant-a', 'viewer')",
			"INSERT INTO project VALUES ('tenant-a', 'project-a', 9007199254740992, 'public')",
		]);
		const executor = database;
		await applyResourceSharingMigrations(executor, resource);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: membershipFence,
		});
		await adapter.initializeResource({
			tenantId: "tenant-a",
			resourceId: "project-a",
			owner,
			actor: owner,
			occurredAt,
		});
		const read = () =>
			adapter.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [owner],
			});
		const authorized = await read();
		expect(authorized?.resourceVersion).toBe("9007199254740992");
		// The application changes an authorization fact and bumps the version by one, which a
		// JavaScript number cannot represent.
		await sqlRun(database, "UPDATE project SET visibility = 'private', version = version + 1");
		await expect(
			adapter.applyMutation({
				...request({
					expectedSharingRevision: "0",
					subjects: [owner, viewer],
					idempotencyKey: "stale",
					mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
				}),
				expectedResourceVersion: "9007199254740992",
			}),
		).resolves.toEqual({ status: "conflict" });
		expect(await count(database, "SELECT count(*) AS count FROM project_rolebook_member")).toBe(0);
		await expect(read()).resolves.toMatchObject({ resourceVersion: "9007199254740993" });
		await expect(
			adapter.applyMutation({
				...request({
					expectedSharingRevision: "0",
					subjects: [owner, viewer],
					idempotencyKey: "current",
					mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
				}),
				expectedResourceVersion: "9007199254740993",
			}),
		).resolves.toEqual({ status: "applied", sharingRevision: "1" });
	});

	test("rolls back a mutation that stops after its handler wrote", async () => {
		const sqlite = await setup();
		await seed(sqlite);
		// Drift: the member table rebuilt without its primary key, then a duplicated membership, so
		// the handlers' single-row statements match two rows and stop with not_found. The rebuild
		// follows the documented procedure: the key guard reads the member table, so it is dropped
		// first (SQLite with legacy_alter_table off refuses the rename while a trigger names a
		// missing table) and recreated from the generated step afterwards.
		const keyGuard = createResourceSharingMigrations(resource).find((step) =>
			step.name.endsWith(":key-guard"),
		);
		await applyStatements(sqlite.executor, [
			"DROP TRIGGER project_rolebook_delete_cleanup",
			"DROP TRIGGER project_rolebook_key_guard",
			`CREATE TABLE member_copy (tenant_id TEXT NOT NULL, resource_id TEXT NOT NULL, subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL, created_by_type TEXT NOT NULL, created_by_id TEXT NOT NULL, expires_at INTEGER,
  FOREIGN KEY (tenant_id, resource_id) REFERENCES project (workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE) STRICT`,
			"DROP TABLE project_rolebook_member",
			"ALTER TABLE member_copy RENAME TO project_rolebook_member",
			keyGuard?.sql ?? "",
			createResourceSharingMigrations(resource).find((step) =>
				step.name.endsWith(":delete-cleanup"),
			)?.sql ?? "",
			"INSERT INTO project_rolebook_member VALUES ('tenant-a', 'project-a', 'user', 'viewer', 'editor', 0, 'user', 'owner', NULL), ('tenant-a', 'project-a', 'user', 'viewer', 'editor', 0, 'user', 'owner', NULL)",
		]);
		for (const [key, mutation] of [
			["change", { kind: "changeRole", subject: viewer, role: "viewer" }],
			["revoke", { kind: "revokeMember", subject: viewer }],
		] as const) {
			await expect(
				sqlite.adapter.applyMutation(
					request({ expectedSharingRevision: "0", idempotencyKey: key, mutation }),
				),
			).resolves.toEqual({ status: "not_found" });
			expect(await sqlAll(sqlite.executor, "SELECT role FROM project_rolebook_member")).toEqual([
				{ role: "editor" },
				{ role: "editor" },
			]);
		}
		expect(await sqlGet(sqlite.executor, "SELECT rolebook_sharing_revision FROM project")).toEqual({
			rolebook_sharing_revision: 0,
		});
	});

	test("keys application rows by name even through a driver that caches column names", async () => {
		// A structural driver over bun's statement cache. `Database.query()` keeps the column names
		// of a statement's first run, so after an ALTER TABLE it labels a cached `SELECT *` with the
		// old names; the adapter must not depend on any driver getting this right.
		const database = createBunSqliteExecutor(() => {
			const connection = new Database(":memory:");
			return {
				prepare(sql: string) {
					const statement = connection.query(sql);
					return {
						columnNames: statement.columnNames,
						all: (...values: SQLQueryBindings[]) => statement.all(...values),
						run: (...values: SQLQueryBindings[]) => statement.run(...values),
					};
				},
				get inTransaction() {
					return connection.inTransaction;
				},
				close: () => connection.close(),
			};
		});
		await applyStatements(database, [
			APPLICATION_SCHEMA[0],
			// `legacy` sits before `visibility`, so dropping it shifts every later column.
			`CREATE TABLE project (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  legacy TEXT,
  visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`,
			"INSERT INTO member VALUES ('tenant-a', 'owner')",
			"INSERT INTO project VALUES ('tenant-a', 'project-a', 'v1', 'old', 'restricted')",
		]);
		const executor = database;
		await applyResourceSharingMigrations(executor, resource);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: membershipFence,
		});
		await adapter.initializeResource({
			tenantId: "tenant-a",
			resourceId: "project-a",
			owner,
			actor: owner,
			occurredAt,
		});
		const read = () =>
			adapter.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [owner],
			});
		const before = { resource: { attributes: { visibility: "restricted" } }, sharingRevision: "0" };
		await expect(read()).resolves.toMatchObject(before);
		await sqlRun(database, "ALTER TABLE project DROP COLUMN legacy");
		await sqlRun(database, "ALTER TABLE project ADD COLUMN archived TEXT NOT NULL DEFAULT 'no'");
		await expect(read()).resolves.toMatchObject({ ...before, resourceVersion: "v1" });
	});

	test.each([
		["another connection", "another"],
		["the adapter's own connection", "same"],
	] as const)(
		"reads application rows by their current column names after %s alters the table",
		async (_label, migrator) => {
			const directory = temporaryDirectory();
			const path = join(directory.path, "online-migration.db");
			const database = createBunSqliteExecutor(path);
			try {
				await applyStatements(database, [
					APPLICATION_SCHEMA[0],
					// `legacy` sits before `visibility`, so dropping it shifts every later column.
					`CREATE TABLE project (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  legacy TEXT,
  visibility TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`,
					"INSERT INTO member VALUES ('tenant-a', 'owner')",
					"INSERT INTO project VALUES ('tenant-a', 'project-a', 'v1', 'old', 'restricted')",
				]);
				const executor = database;
				await applyResourceSharingMigrations(executor, resource);
				const adapter = createSqliteSharingAdapter({
					executor,
					resource,
					lockEligibleSubjects: membershipFence,
				});
				await adapter.initializeResource({
					tenantId: "tenant-a",
					resourceId: "project-a",
					owner,
					actor: owner,
					occurredAt,
				});
				const read = () =>
					adapter.readAccess({
						tenantId: "tenant-a",
						resourceId: "project-a",
						requiredEligibleSubjects: [owner],
					});
				await expect(read()).resolves.toMatchObject({
					resource: { attributes: { visibility: "restricted" } },
					sharingRevision: "0",
				});
				const alter = [
					"ALTER TABLE project DROP COLUMN legacy",
					"ALTER TABLE project ADD COLUMN archived TEXT NOT NULL DEFAULT 'no'",
				];
				if (migrator === "another") {
					const another = new Database(path);
					for (const statement of alter) another.run(statement);
					another.close();
				} else await applyStatements(executor, alter);
				// A statement cached before the change would label the revision column `visibility`.
				await expect(read()).resolves.toMatchObject({
					resource: { attributes: { visibility: "restricted" } },
					resourceVersion: "v1",
					sharingRevision: "0",
				});
			} finally {
				await database.close();
				directory.dispose();
			}
		},
	);

	test("refuses a file database outside WAL mode, in migrations and in writes", async () => {
		const directory = temporaryDirectory();
		// The factory form leaves the file in SQLite's default rollback journal; the path form would
		// switch it to WAL.
		const database = createBunSqliteExecutor(
			() => new Database(join(directory.path, "rollback-journal.db")),
		);
		try {
			expect(await sqlGet(database, "PRAGMA journal_mode")).toEqual({ journal_mode: "delete" });
			await applyStatements(database, APPLICATION_SCHEMA);
			const executor = database;
			await expect(applyResourceSharingMigrations(executor, resource)).rejects.toBeInstanceOf(
				SqliteJournalModeError,
			);
			expect(
				await sqlGet(
					database,
					"SELECT count(*) AS count FROM sqlite_master WHERE name LIKE 'project_rolebook_%'",
				),
			).toEqual({ count: 0 });
			await sqlRun(database, "PRAGMA journal_mode = WAL");
			await applyResourceSharingMigrations(executor, resource);
			await sqlRun(database, "PRAGMA journal_mode = DELETE");
			const adapter = createSqliteSharingAdapter({
				executor,
				resource,
				lockEligibleSubjects: membershipFence,
			});
			await expect(
				adapter.initializeResource({
					tenantId: "tenant-a",
					resourceId: "project-a",
					owner,
					actor: owner,
					occurredAt,
				}),
			).rejects.toMatchObject({ code: "SQLITE_JOURNAL_MODE_UNSUPPORTED" });
		} finally {
			await database.close();
			directory.dispose();
		}
	});

	test("refuses to write on a real connection without foreign-key enforcement", async () => {
		const sqlite = await setup();
		await seed(sqlite);
		const executor = createBunSqliteExecutor(() => new Database(":memory:"), {
			enableForeignKeys: false,
		});
		const adapter = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: membershipFence,
		});
		await expect(
			adapter.applyMutation(
				request({
					expectedSharingRevision: "0",
					idempotencyKey: "grant",
					mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
				}),
			),
		).rejects.toBeInstanceOf(SqliteForeignKeysDisabledError);
	});

	describe("lifecycle transactions", () => {
		const lifecycle = {
			actor: owner,
			requiredEligibleSubjects: [],
			occurredAt,
			expectedResourceVersion: "v1",
			expectedSharingRevision: "1",
		} as const;

		async function shared(): Promise<Setup> {
			const sqlite = await setup();
			await seed(sqlite);
			await sqlite.adapter.applyMutation(
				request({
					expectedSharingRevision: "0",
					subjects: [owner, viewer],
					idempotencyKey: "grant",
					mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
				}),
			);
			return sqlite;
		}

		test("deleting with foreign keys disabled clears live authority before ID reuse", async () => {
			const { executor: database, adapter } = await shared();
			await sqlRun(
				database,
				"INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id) VALUES ('tenant-a','project-a','i','u@example.test','viewer','digest',1,0,'user','owner')",
			);
			await sqlRun(database, "PRAGMA foreign_keys = OFF");
			await sqlRun(
				database,
				"DELETE FROM project WHERE workspace_id = 'tenant-a' AND id = 'project-a'",
			);
			await sqlRun(
				database,
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a','project-a','v1','private')",
			);
			for (const table of ["owner", "member", "invitation", "idempotency"]) {
				expect(
					await sqlGet(database, `SELECT count(*) AS n FROM project_rolebook_${table}`),
				).toEqual({ n: 0 });
			}
			await sqlRun(database, "PRAGMA foreign_keys = ON");
			expect(
				await adapter.readAccess({
					tenantId: "tenant-a",
					resourceId: "project-a",
					requiredEligibleSubjects: [owner],
				}),
			).toBeUndefined();
		});

		test("readAccess projects only the principals captured at entry", async () => {
			const { adapter } = await shared();
			let reads = 0;
			const state = await adapter.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [owner],
				get requestingPrincipals() {
					return ++reads === 1 ? [invitee] : [viewer];
				},
			});
			expect(state?.memberships).toEqual([]);
			expect(reads).toBe(1);
		});

		test("cascades a deletion into live sharing state, keeps history, and replays idempotently", async () => {
			const sqlite = await shared();
			const deletion = {
				...lifecycle,
				tenantId: "tenant-a",
				resourceId: "project-a",
				idempotencyKey: "delete",
				idempotencyFingerprint: "delete",
				deleteResource: async (transaction: ParameterizedSqliteExecutor) => {
					const deleted = await transaction.query(
						"DELETE FROM project WHERE workspace_id = 'tenant-a' AND id = 'project-a' AND version = 'v1' RETURNING 1",
					);
					return deleted.rows.length === 1 ? ("applied" as const) : ("conflict" as const);
				},
			};
			const run = (input: typeof deletion) =>
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceDeletedInTransaction(transaction, input),
				);
			await expect(run(deletion)).resolves.toBe("applied");
			for (const table of ["owner", "member", "invitation", "idempotency"]) {
				expect(
					await count(sqlite.executor, `SELECT count(*) AS count FROM project_rolebook_${table}`),
				).toBe(0);
			}
			expect(
				await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_lifecycle"),
			).toBe(1);
			expect(
				await count(
					sqlite.executor,
					"SELECT count(*) AS count FROM project_rolebook_audit WHERE action = 'resource.deleted'",
				),
			).toBe(1);
			await expect(run(deletion)).resolves.toBe("already_applied");
			await expect(run({ ...deletion, idempotencyFingerprint: "other" })).resolves.toBe("conflict");
			await expect(run({ ...deletion, idempotencyKey: "delete-again" })).resolves.toBe("not_found");
		});

		test("rejects a stale version or an ineligible actor before the deletion callback runs", async () => {
			const sqlite = await shared();
			let called = false;
			const deleteResource = async () => {
				called = true;
				return "applied" as const;
			};
			await expect(
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceDeletedInTransaction(transaction, {
						...lifecycle,
						expectedSharingRevision: "0",
						tenantId: "tenant-a",
						resourceId: "project-a",
						idempotencyKey: "stale",
						idempotencyFingerprint: "stale",
						deleteResource,
					}),
				),
			).resolves.toBe("conflict");
			await expect(
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceDeletedInTransaction(transaction, {
						...lifecycle,
						actor: { type: "user", id: "stranger" },
						tenantId: "tenant-a",
						resourceId: "project-a",
						idempotencyKey: "stranger",
						idempotencyFingerprint: "stranger",
						deleteResource,
					}),
				),
			).resolves.toBe("identity_ineligible");
			expect(called).toBe(false);
		});

		test.each([
			[
				"reports a non-applied result",
				async () => "conflict" as const,
				"did not report a completed conditional delete",
			],
			[
				"leaves the row live",
				async () => "applied" as const,
				"left the authoritative resource row live",
			],
		])(
			"rolls back a deletion whose callback %s even when the caller swallows the error",
			async (_label, outcome, message) => {
				const sqlite = await shared();
				let caught: unknown;
				await sqlite.adapter
					.withLifecycleTransaction(async (transaction) => {
						try {
							await sqlite.adapter.resourceDeletedInTransaction(transaction, {
								...lifecycle,
								tenantId: "tenant-a",
								resourceId: "project-a",
								idempotencyKey: "delete",
								idempotencyFingerprint: "delete",
								deleteResource: async (inner) => {
									await inner.query("UPDATE project SET visibility = 'public'");
									return outcome();
								},
							});
						} catch (error) {
							caught = error;
						}
					})
					.catch((error: unknown) => {
						expect(error).toBe(caught);
					});
				expect(caught).toBeInstanceOf(SqliteLifecycleConflictError);
				expect((caught as Error).message).toContain(message);
				// The swallowed failure still rolled back the application's own write.
				expect(await sqlGet(sqlite.executor, "SELECT visibility FROM project")).toEqual({
					visibility: "private",
				});
				expect(
					await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_lifecycle"),
				).toBe(0);
			},
		);

		test("refuses a raw COMMIT that would make a swallowed lifecycle conflict durable", async () => {
			const sqlite = await shared();
			let commit: unknown;
			await sqlite.adapter
				.withLifecycleTransaction(async (transaction) => {
					await sqlite.adapter
						.resourceDeletedInTransaction(transaction, {
							...lifecycle,
							tenantId: "tenant-a",
							resourceId: "project-a",
							idempotencyKey: "delete",
							idempotencyFingerprint: "delete",
							deleteResource: async (inner) => {
								await inner.query("UPDATE project SET visibility = 'public'");
								return "conflict";
							},
						})
						.catch(() => undefined);
					// The caller tries to commit the partial state itself.
					await transaction.query("COMMIT").catch((error: unknown) => {
						commit = error;
					});
				})
				.catch(() => undefined);
			expect((commit as Error).message).toContain("Transaction-control statements cannot run");
			await expectOutsideTransaction(sqlite.executor);
			expect(await sqlGet(sqlite.executor, "SELECT visibility FROM project")).toEqual({
				visibility: "private",
			});
		});

		test("rolls back when the caller hides a COMMIT behind empty statements", async () => {
			for (const sql of ["; COMMIT", ";\n-- c\nCOMMIT"]) {
				const sqlite = await shared();
				let commit: unknown;
				await sqlite.adapter
					.withLifecycleTransaction(async (transaction) => {
						await sqlite.adapter
							.resourceDeletedInTransaction(transaction, {
								...lifecycle,
								tenantId: "tenant-a",
								resourceId: "project-a",
								idempotencyKey: "delete",
								idempotencyFingerprint: "delete",
								deleteResource: async (inner) => {
									await inner.query("UPDATE project SET visibility = 'public'");
									return "conflict";
								},
							})
							.catch(() => undefined);
						await transaction.query(sql).catch((error: unknown) => {
							commit = error;
						});
					})
					.catch(() => undefined);
				expect((commit as Error).message).toContain("Transaction-control statements cannot run");
				await expectOutsideTransaction(sqlite.executor);
				expect(await sqlGet(sqlite.executor, "SELECT visibility FROM project")).toEqual({
					visibility: "private",
				});
			}
		});

		test("rolls back after a callback throws a non-Error value that the caller swallows", async () => {
			const sqlite = await shared();
			await expect(
				sqlite.adapter.withLifecycleTransaction(async (transaction) => {
					await sqlite.adapter
						.resourceDeletedInTransaction(transaction, {
							...lifecycle,
							tenantId: "tenant-a",
							resourceId: "project-a",
							idempotencyKey: "delete",
							idempotencyFingerprint: "delete",
							deleteResource: async (inner) => {
								await inner.query("DELETE FROM project");
								throw "application failure";
							},
						})
						.catch(() => undefined);
					return "swallowed";
				}),
			).rejects.toBe("application failure");
			expect(await count(sqlite.executor, "SELECT count(*) AS count FROM project")).toBe(1);
			expect(
				await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_member"),
			).toBe(1);
		});

		test("moves across tenants, re-attaching only the eligible owner", async () => {
			const sqlite = await shared();
			const move = {
				...lifecycle,
				fromTenantId: "tenant-a",
				toTenantId: "tenant-b",
				resourceId: "project-a",
				resultingResourceVersion: "v2",
				idempotencyKey: "move",
				idempotencyFingerprint: "move",
				moveResource: async (transaction: ParameterizedSqliteExecutor) => {
					const moved = await transaction.query(
						"UPDATE project SET workspace_id = 'tenant-b', version = 'v2' WHERE workspace_id = 'tenant-a' AND id = 'project-a' AND version = 'v1' RETURNING 1",
					);
					return moved.rows.length === 1 ? ("applied" as const) : ("conflict" as const);
				},
			};
			await expect(
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceMovedInTransaction(transaction, move),
				),
			).resolves.toBe("applied");
			await expect(
				sqlite.adapter.readAccess({
					tenantId: "tenant-b",
					resourceId: "project-a",
					requiredEligibleSubjects: [owner],
				}),
			).resolves.toMatchObject({
				tenantId: "tenant-b",
				sharingRevision: "2",
				resourceVersion: "v2",
				// Re-attached with its original provenance.
				ownership: { subject: owner, createdAt: occurredAt, createdBy: owner },
				memberships: [],
			});
			await expect(
				sqlite.adapter.readAccess({
					tenantId: "tenant-a",
					resourceId: "project-a",
					requiredEligibleSubjects: [owner],
				}),
			).resolves.toBeUndefined();
			expect(
				await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_idempotency"),
			).toBe(0);
			await expect(
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceMovedInTransaction(transaction, move),
				),
			).resolves.toBe("already_applied");
		});

		test("rejects a move whose owner is not eligible in the destination before the callback runs", async () => {
			const sqlite = await shared();
			await sqlRun(
				sqlite.executor,
				"DELETE FROM member WHERE organization_id = 'tenant-b' AND user_id = 'owner'",
			);
			let called = false;
			await expect(
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceMovedInTransaction(transaction, {
						...lifecycle,
						fromTenantId: "tenant-a",
						toTenantId: "tenant-b",
						resourceId: "project-a",
						resultingResourceVersion: "v2",
						idempotencyKey: "move",
						idempotencyFingerprint: "move",
						moveResource: async () => {
							called = true;
							return "applied";
						},
					}),
				),
			).resolves.toBe("identity_ineligible");
			expect(called).toBe(false);
		});

		test.each([
			[
				"reports a non-applied result",
				"SELECT 1",
				"conflict",
				"did not report a completed conditional update",
			],
			["leaves the source row", "SELECT 1", "applied", "left the source tenant resource row live"],
			[
				"skips the destination version",
				"UPDATE project SET workspace_id = 'tenant-b'",
				"applied",
				"did not satisfy the destination version contract",
			],
			[
				"loses the destination row",
				"DELETE FROM project",
				"applied",
				"did not create the destination row",
			],
			[
				"writes another owner at the destination",
				"UPDATE project SET workspace_id = 'tenant-b', version = 'v2'; INSERT INTO project_rolebook_owner VALUES ('tenant-b', 'project-a', 'user', 'viewer', 0, 'user', 'owner', 'callback-incarnation')",
				"applied",
				"did not preserve the retained owner",
			],
			[
				"writes a membership at the destination",
				"UPDATE project SET workspace_id = 'tenant-b', version = 'v2'; INSERT INTO project_rolebook_member VALUES ('tenant-b', 'project-a', 'user', 'viewer', 'viewer', 0, 'user', 'owner', NULL)",
				"applied",
				"wrote sharing grants at the destination",
			],
			[
				"revokes the owner's destination membership",
				"UPDATE project SET workspace_id = 'tenant-b', version = 'v2'; DELETE FROM member WHERE organization_id = 'tenant-b' AND user_id = 'owner'",
				"applied",
				"no longer eligible in the destination tenant",
			],
			[
				"advances the sharing revision itself",
				"UPDATE project SET workspace_id = 'tenant-b', version = 'v2', rolebook_sharing_revision = 7",
				"applied",
				"did not satisfy the destination version contract",
			],
		] as const)(
			"rolls back a move whose callback %s",
			async (_label, statements, outcome, message) => {
				const sqlite = await shared();
				await expect(
					sqlite.adapter.withLifecycleTransaction((transaction) =>
						sqlite.adapter.resourceMovedInTransaction(transaction, {
							...lifecycle,
							fromTenantId: "tenant-a",
							toTenantId: "tenant-b",
							resourceId: "project-a",
							resultingResourceVersion: "v2",
							idempotencyKey: "move",
							idempotencyFingerprint: "move",
							moveResource: async (inner) => {
								for (const statement of statements.split("; ")) await inner.query(statement);
								return outcome;
							},
						}),
					),
				).rejects.toThrow(message);
				expect(await sqlAll(sqlite.executor, "SELECT workspace_id, version FROM project")).toEqual([
					{ workspace_id: "tenant-a", version: "v1" },
				]);
				expect(await count(sqlite.executor, "SELECT count(*) AS count FROM member")).toBe(6);
				expect(
					await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_member"),
				).toBe(1);
			},
		);

		test("refuses to change the key of a resource with sharing state outside the move seam", async () => {
			const sqlite = await shared();
			const refused = "changes only through resourceMovedInTransaction";
			for (const statement of [
				"UPDATE project SET workspace_id = 'tenant-b' WHERE id = 'project-a'",
				"UPDATE project SET id = 'project-b' WHERE id = 'project-a'",
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', 'project-a', 'v9', 'public') ON CONFLICT (workspace_id, id) DO UPDATE SET workspace_id = 'tenant-b'",
			]) {
				expect(async () => await sqlRun(sqlite.executor, statement)).toThrow(refused);
			}
			// A trigger fires on every connection, also one that never enabled foreign keys.
			await sqlRun(sqlite.executor, "PRAGMA foreign_keys = OFF");
			expect(
				async () =>
					await sqlRun(
						sqlite.executor,
						"UPDATE project SET workspace_id = 'tenant-b' WHERE id = 'project-a'",
					),
			).toThrow(refused);
			await sqlRun(sqlite.executor, "PRAGMA foreign_keys = ON");
			// Rewriting the same key, or any other column, still works.
			await sqlRun(
				sqlite.executor,
				"UPDATE project SET workspace_id = 'tenant-a', visibility = 'public'",
			);
			expect(
				await sqlAll(sqlite.executor, "SELECT tenant_id, subject_id FROM project_rolebook_member"),
			).toEqual([{ tenant_id: "tenant-a", subject_id: "viewer" }]);
			// A resource with no sharing state changes key freely.
			await sqlRun(
				sqlite.executor,
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', 'draft', 'v1', 'private')",
			);
			await sqlRun(
				sqlite.executor,
				"UPDATE project SET workspace_id = 'tenant-b' WHERE id = 'draft'",
			);
		});

		test("rolls back a deletion whose callback re-keys the row instead of deleting it", async () => {
			const sqlite = await shared();
			await expect(
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceDeletedInTransaction(transaction, {
						...lifecycle,
						tenantId: "tenant-a",
						resourceId: "project-a",
						idempotencyKey: "delete",
						idempotencyFingerprint: "delete",
						deleteResource: async (inner) => {
							const moved = await inner.query(
								"UPDATE project SET workspace_id = 'tenant-b' WHERE workspace_id = 'tenant-a' AND id = 'project-a' AND version = 'v1' RETURNING 1",
							);
							return moved.rows.length === 1 ? "applied" : "conflict";
						},
					}),
				),
			).rejects.toThrow("changes only through resourceMovedInTransaction");
			expect(await sqlAll(sqlite.executor, "SELECT workspace_id FROM project")).toEqual([
				{ workspace_id: "tenant-a" },
			]);
			expect(
				await sqlAll(sqlite.executor, "SELECT tenant_id FROM project_rolebook_member"),
			).toEqual([{ tenant_id: "tenant-a" }]);
			expect(
				await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_lifecycle"),
			).toBe(0);
		});

		test.each([
			["missing key guard", "DROP TRIGGER IF EXISTS project_rolebook_key_guard"],
			["missing delete cleanup", "DROP TRIGGER project_rolebook_delete_cleanup"],
			[
				"altered key guard",
				"DROP TRIGGER IF EXISTS project_rolebook_key_guard; CREATE TRIGGER project_rolebook_key_guard BEFORE UPDATE OF workspace_id, id ON project BEGIN SELECT 1; END",
			],
		])("fails a deletion closed before its callback with a %s", async (_label, drift) => {
			const sqlite = await shared();
			await sqlRun(sqlite.executor, drift);
			let called = false;
			await expect(
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceDeletedInTransaction(transaction, {
						...lifecycle,
						tenantId: "tenant-a",
						resourceId: "project-a",
						idempotencyKey: "delete",
						idempotencyFingerprint: "delete",
						deleteResource: async () => {
							called = true;
							return "applied";
						},
					}),
				),
			).rejects.toThrow("is missing or altered; rerun applyResourceSharingMigrations()");
			expect(called).toBe(false);
		});

		test("rolls back a move called after the application already changed the key", async () => {
			const sqlite = await shared();
			// Without the guard (an install whose migrations have not been rerun), the early UPDATE
			// carries the grants to tenant-b through the cascading foreign keys.
			await sqlRun(sqlite.executor, "DROP TRIGGER IF EXISTS project_rolebook_key_guard");
			await expect(
				sqlite.adapter.withLifecycleTransaction(async (transaction) => {
					await transaction.query(
						"UPDATE project SET workspace_id = 'tenant-b', version = 'v2' WHERE workspace_id = 'tenant-a' AND id = 'project-a'",
					);
					return sqlite.adapter.resourceMovedInTransaction(transaction, {
						...lifecycle,
						fromTenantId: "tenant-a",
						toTenantId: "tenant-b",
						resourceId: "project-a",
						resultingResourceVersion: "v2",
						idempotencyKey: "move",
						idempotencyFingerprint: "move",
						moveResource: async () => "applied",
					});
				}),
			).rejects.toThrow("it was moved outside the lifecycle seam");
			expect(await sqlAll(sqlite.executor, "SELECT workspace_id, version FROM project")).toEqual([
				{ workspace_id: "tenant-a", version: "v1" },
			]);
			expect(
				await sqlAll(sqlite.executor, "SELECT tenant_id FROM project_rolebook_member"),
			).toEqual([{ tenant_id: "tenant-a" }]);
		});

		test("never lets a stale mutation apply to a resource re-created under a deleted or moved resource's ID", async () => {
			for (const removal of ["delete", "move"] as const) {
				for (const initializeFirst of [true, false]) {
					const sqlite = await setup();
					await seed(sqlite);
					// Authorized against the original resource, which was never mutated: revision 0.
					const stale = await sqlite.adapter.readAccess({
						tenantId: "tenant-a",
						resourceId: "project-a",
						requiredEligibleSubjects: [owner],
					});
					expect(stale?.sharingRevision).toBe("0");
					const removed = await sqlite.adapter.withLifecycleTransaction((transaction) =>
						removal === "delete"
							? sqlite.adapter.resourceDeletedInTransaction(transaction, {
									...lifecycle,
									expectedSharingRevision: "0",
									tenantId: "tenant-a",
									resourceId: "project-a",
									idempotencyKey: "remove",
									idempotencyFingerprint: "remove",
									deleteResource: async (inner) =>
										(await inner.query("DELETE FROM project RETURNING 1")).rows.length === 1
											? "applied"
											: "conflict",
								})
							: sqlite.adapter.resourceMovedInTransaction(transaction, {
									...lifecycle,
									expectedSharingRevision: "0",
									fromTenantId: "tenant-a",
									toTenantId: "tenant-b",
									resourceId: "project-a",
									resultingResourceVersion: "v2",
									idempotencyKey: "remove",
									idempotencyFingerprint: "remove",
									moveResource: async (inner) =>
										(
											await inner.query(
												"UPDATE project SET workspace_id = 'tenant-b', version = 'v2' RETURNING 1",
											)
										).rows.length === 1
											? "applied"
											: "conflict",
								}),
					);
					expect(removed).toBe("applied");
					// The application re-creates a resource under the same key and version.
					await sqlRun(
						sqlite.executor,
						"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', 'project-a', 'v1', 'private')",
					);
					const initialize = () =>
						sqlite.adapter.initializeResource({
							tenantId: "tenant-a",
							resourceId: "project-a",
							owner: viewer,
							actor: viewer,
							occurredAt,
						});
					if (initializeFirst) await expect(initialize()).resolves.toBe("applied");
					await expect(
						sqlite.adapter.applyMutation({
							...request({
								expectedSharingRevision: "0",
								subjects: [owner, invitee],
								idempotencyKey: "stale",
								mutation: { kind: "grantRole", subject: invitee, role: "editor" },
							}),
							expectedResourceVersion: stale?.resourceVersion ?? "",
						}),
					).resolves.toEqual({ status: "conflict" });
					if (!initializeFirst) await expect(initialize()).resolves.toBe("applied");
					await expect(
						sqlite.adapter.readAccess({
							tenantId: "tenant-a",
							resourceId: "project-a",
							requiredEligibleSubjects: [viewer],
						}),
					).resolves.toMatchObject({
						sharingRevision: "1",
						ownership: { subject: viewer },
						memberships: [],
					});
				}
			}
		});

		test("refuses a stale deletion of a re-created resource nobody has initialized, while a never-initialized first generation still deletes", async () => {
			const sqlite = await setup();
			let callbacks = 0;
			const remove = (resourceId: string, key: string, expectedSharingRevision = "0") =>
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceDeletedInTransaction(transaction, {
						...lifecycle,
						expectedSharingRevision,
						tenantId: "tenant-a",
						resourceId,
						idempotencyKey: key,
						idempotencyFingerprint: key,
						deleteResource: async (inner) => {
							callbacks += 1;
							return (
								await inner.query(
									"DELETE FROM project WHERE workspace_id = 'tenant-a' AND id = ? AND version = 'v1' RETURNING 1",
									[resourceId],
								)
							).rows.length === 1
								? "applied"
								: "conflict";
						},
					}),
				);
			const create = async (resourceId: string) =>
				await sqlRun(
					sqlite.executor,
					"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', ?, 'v1', 'private')",
					[resourceId],
				);
			const live = async (resourceId: string) =>
				(await count(
					sqlite.executor,
					`SELECT count(*) AS count FROM project WHERE workspace_id = 'tenant-a' AND id = '${resourceId}'`,
				)) === 1;
			const initialize = (resourceId: string, subject: ResourceRef) =>
				sqlite.adapter.initializeResource({
					tenantId: "tenant-a",
					resourceId,
					owner: subject,
					actor: subject,
					occurredAt,
				});
			await seed(sqlite);
			// Two deletions are authorized against the never-mutated resource: version v1, revision 0.
			// The first applies through the seam and leaves the key's revision floor behind.
			await expect(remove("project-a", "first")).resolves.toBe("applied");
			expect(callbacks).toBe(1);
			// The application re-creates the key at the same version. Until it is initialized the
			// row sits at the column-default revision with no owner: exactly what the delayed
			// deletion, under its own fresh key, was authorized against. It conflicts before its
			// callback, and the replacement stays.
			await create("project-a");
			await expect(remove("project-a", "delayed")).resolves.toBe("conflict");
			expect(callbacks).toBe(1);
			expect(await live("project-a")).toBe(true);
			expect(
				await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_owner"),
			).toBe(0);
			expect(
				await count(
					sqlite.executor,
					"SELECT count(*) AS count FROM project_rolebook_lifecycle WHERE idempotency_key = 'delayed'",
				),
			).toBe(0);
			// Once initialized, the new generation starts past the floor, so the stale deletion still
			// conflicts on its revision, and one authorized against the new generation applies.
			await expect(initialize("project-a", viewer)).resolves.toBe("applied");
			await expect(remove("project-a", "delayed-again")).resolves.toBe("conflict");
			await expect(remove("project-a", "current", "1")).resolves.toBe("applied");
			expect(callbacks).toBe(2);
			expect(await live("project-a")).toBe(false);
			// A first generation nobody initialized has no floor row and may still be deleted here;
			// that deletion records a floor, so a resource re-created under the key is a later
			// generation and its uninitialized row is protected like any other.
			await create("project-b");
			await expect(remove("project-b", "uninitialized")).resolves.toBe("applied");
			expect(await live("project-b")).toBe(false);
			await create("project-b");
			await expect(remove("project-b", "uninitialized-again")).resolves.toBe("conflict");
			expect(await live("project-b")).toBe(true);
			expect(callbacks).toBe(3);
		});

		test("rolls back an initialization under a key whose revision floor is exhausted instead of committing an owner at a reused revision", async () => {
			const sqlite = await setup();
			await seed(sqlite);
			const initialization = {
				tenantId: "tenant-a",
				resourceId: "project-a",
				owner: viewer,
				actor: viewer,
				occurredAt,
			} as const;
			const remove = (key: string, expectedSharingRevision: string) =>
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceDeletedInTransaction(transaction, {
						...lifecycle,
						expectedSharingRevision,
						tenantId: "tenant-a",
						resourceId: "project-a",
						idempotencyKey: key,
						idempotencyFingerprint: key,
						deleteResource: async (inner) =>
							(
								await inner.query(
									"DELETE FROM project WHERE workspace_id = 'tenant-a' AND id = 'project-a' AND version = 'v1' RETURNING 1",
								)
							).rows.length === 1
								? "applied"
								: "conflict",
					}),
				);
			// The resource reaches SQLite's largest INTEGER revision and is deleted there, so the
			// key's floor has no successor.
			await sqlRun(
				sqlite.executor,
				"UPDATE project SET rolebook_sharing_revision = 9223372036854775807",
			);
			await expect(remove("delete", "9223372036854775807")).resolves.toBe("applied");
			expect(
				await sqlAll(
					sqlite.executor,
					"SELECT CAST(sharing_revision AS TEXT) AS revision FROM project_rolebook_revision_floor",
				),
			).toEqual([{ revision: "9223372036854775807" }]);
			// The application re-creates the key. No revision past the floor is representable, so
			// the new generation cannot be initialized, and nothing of the attempt commits: in the
			// adapter's own transaction...
			await sqlRun(
				sqlite.executor,
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', 'project-a', 'v1', 'private')",
			);
			await expect(sqlite.adapter.initializeResource(initialization)).rejects.toBeInstanceOf(
				SqliteLifecycleConflictError,
			);
			// ...in a caller-owned lifecycle transaction, whose own write rolls back with it even when
			// the caller swallows the error...
			let caught: unknown;
			await sqlite.adapter
				.withLifecycleTransaction(async (transaction) => {
					await transaction.query("UPDATE project SET visibility = 'public'");
					try {
						await sqlite.adapter.initializeResourceInTransaction(transaction, initialization);
					} catch (error) {
						caught = error;
					}
				})
				.catch((error: unknown) => {
					expect(error).toBe(caught);
				});
			expect(caught).toBeInstanceOf(SqliteLifecycleConflictError);
			expect(await sqlGet(sqlite.executor, "SELECT visibility FROM project")).toEqual({
				visibility: "private",
			});
			// ...and in a transaction the application opened itself, which the error ends.
			await expect(
				sqlite.executor.transaction({ behavior: "immediate" }, (transaction) =>
					sqlite.adapter.initializeResourceInTransaction(
						asImmediateSqliteTransaction(transaction),
						initialization,
					),
				),
			).rejects.toBeInstanceOf(SqliteLifecycleConflictError);
			expect(
				await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_owner"),
			).toBe(0);
			expect(
				await count(
					sqlite.executor,
					"SELECT count(*) AS count FROM project_rolebook_audit WHERE action = 'resource.initialized'",
				),
			).toBe(1);
			expect(
				await sqlGet(
					sqlite.executor,
					"SELECT CAST(rolebook_sharing_revision AS TEXT) AS revision FROM project",
				),
			).toEqual({ revision: "0" });
			// The uninitialized replacement is a later generation under the key, so a deletion
			// authorized at the column-default revision conflicts rather than removing it.
			await expect(remove("stale", "0")).resolves.toBe("conflict");
			expect(await count(sqlite.executor, "SELECT count(*) AS count FROM project")).toBe(1);
		});

		test("moves within a tenant and keeps its grants", async () => {
			const sqlite = await shared();
			await expect(
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceMovedInTransaction(transaction, {
						...lifecycle,
						fromTenantId: "tenant-a",
						toTenantId: "tenant-a",
						resourceId: "project-a",
						resultingResourceVersion: "v2",
						idempotencyKey: "rename",
						idempotencyFingerprint: "rename",
						moveResource: async (inner) => {
							await inner.query("UPDATE project SET version = 'v2'");
							return "applied";
						},
					}),
				),
			).resolves.toBe("applied");
			expect(
				await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_member"),
			).toBe(1);
		});

		test("binds a lifecycle record to the revision it was authorized against, so a same-key retry against a re-created resource conflicts", async () => {
			for (const removal of ["delete", "move"] as const) {
				const sqlite = await setup();
				await seed(sqlite);
				const command = {
					...lifecycle,
					idempotencyKey: "remove",
					// A fingerprint built from the key and application version, which the re-created
					// resource shares, cannot tell the two generations apart.
					idempotencyFingerprint: "remove:tenant-a:project-a:v1",
				} as const;
				const remove = (expectedSharingRevision: string) =>
					sqlite.adapter.withLifecycleTransaction((transaction) =>
						removal === "delete"
							? sqlite.adapter.resourceDeletedInTransaction(transaction, {
									...command,
									expectedSharingRevision,
									tenantId: "tenant-a",
									resourceId: "project-a",
									deleteResource: async (inner) =>
										(
											await inner.query(
												"DELETE FROM project WHERE workspace_id = 'tenant-a' AND id = 'project-a' AND version = 'v1' RETURNING 1",
											)
										).rows.length === 1
											? "applied"
											: "conflict",
								})
							: sqlite.adapter.resourceMovedInTransaction(transaction, {
									...command,
									expectedSharingRevision,
									fromTenantId: "tenant-a",
									toTenantId: "tenant-b",
									resourceId: "project-a",
									resultingResourceVersion: "v2",
									moveResource: async (inner) =>
										(
											await inner.query(
												"UPDATE project SET workspace_id = 'tenant-b', version = 'v2' WHERE workspace_id = 'tenant-a' AND id = 'project-a' AND version = 'v1' RETURNING 1",
											)
										).rows.length === 1
											? "applied"
											: "conflict",
								}),
					);
				await expect(remove("0")).resolves.toBe("applied");
				// A genuine retry, authorized against the resource that is gone, replays as applied.
				await expect(remove("0")).resolves.toBe("already_applied");
				// The application re-creates the resource under the same key and version and shares it.
				await sqlRun(
					sqlite.executor,
					"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', 'project-a', 'v1', 'private')",
				);
				await expect(
					sqlite.adapter.initializeResource({
						tenantId: "tenant-a",
						resourceId: "project-a",
						owner,
						actor: owner,
						occurredAt,
					}),
				).resolves.toBe("applied");
				await expect(
					sqlite.adapter.applyMutation(
						request({
							expectedSharingRevision: "1",
							subjects: [owner, viewer],
							idempotencyKey: "grant-again",
							mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
						}),
					),
				).resolves.toEqual({ status: "applied", sharingRevision: "2" });
				const read = () =>
					sqlite.adapter.readAccess({
						tenantId: "tenant-a",
						resourceId: "project-a",
						requiredEligibleSubjects: [owner],
					});
				const current = await read();
				expect(current).toMatchObject({
					sharingRevision: "2",
					ownership: { subject: owner },
					memberships: [{ subject: viewer, role: "viewer" }],
				});
				// The same key and fingerprint authorized against the new generation is another
				// command: it conflicts, and the new generation keeps its row, owner, and grant.
				await expect(remove("2")).resolves.toBe("conflict");
				// The stale retry still replays, and still touches nothing.
				await expect(remove("0")).resolves.toBe("already_applied");
				await expect(read()).resolves.toEqual(current);
				expect(
					await sqlAll(
						sqlite.executor,
						"SELECT version FROM project WHERE workspace_id = 'tenant-a' AND id = 'project-a'",
					),
				).toEqual([{ version: "v1" }]);
				expect(
					await sqlAll(
						sqlite.executor,
						"SELECT operation, CAST(expected_sharing_revision AS TEXT) AS revision FROM project_rolebook_lifecycle",
					),
				).toEqual([{ operation: removal, revision: "0" }]);
			}
		});

		test("records the authorized revision exactly beyond 2^53", async () => {
			const sqlite = await shared();
			// 2^53 + 1: as a JavaScript number it equals 2^53, so a rounded record would replay a
			// command authorized against the neighbouring revision.
			await sqlRun(
				sqlite.executor,
				"UPDATE project SET rolebook_sharing_revision = 9007199254740993 WHERE id = 'project-a'",
			);
			const remove = (expectedSharingRevision: string) =>
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceDeletedInTransaction(transaction, {
						...lifecycle,
						expectedSharingRevision,
						tenantId: "tenant-a",
						resourceId: "project-a",
						idempotencyKey: "delete",
						idempotencyFingerprint: "delete",
						deleteResource: async (inner) =>
							(await inner.query("DELETE FROM project RETURNING 1")).rows.length === 1
								? "applied"
								: "conflict",
					}),
				);
			await expect(remove("9007199254740993")).resolves.toBe("applied");
			expect(
				await sqlGet(
					sqlite.executor,
					"SELECT CAST(expected_sharing_revision AS TEXT) AS revision FROM project_rolebook_lifecycle",
				),
			).toEqual({ revision: "9007199254740993" });
			await expect(remove("9007199254740993")).resolves.toBe("already_applied");
			await expect(remove("9007199254740992")).resolves.toBe("conflict");
		});

		test("a legacy lifecycle record from before the upgrade vouches for a replay only while the row it removed is gone", async () => {
			const sqlite = await shared();
			let callbacks = 0;
			const remove = (expectedSharingRevision: string) =>
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceDeletedInTransaction(transaction, {
						...lifecycle,
						expectedSharingRevision,
						tenantId: "tenant-a",
						resourceId: "project-a",
						idempotencyKey: "delete",
						idempotencyFingerprint: "delete:tenant-a:project-a:v1",
						deleteResource: async (inner) => {
							callbacks += 1;
							return (
								await inner.query(
									"DELETE FROM project WHERE workspace_id = 'tenant-a' AND id = 'project-a' AND version = 'v1' RETURNING 1",
								)
							).rows.length === 1
								? "applied"
								: "conflict";
						},
					}),
				);
			await expect(remove("1")).resolves.toBe("applied");
			expect(callbacks).toBe(1);
			// An install that deleted before the revision was recorded and upgraded afterwards: the
			// record comes through the migration with NULL.
			await sqlRun(
				sqlite.executor,
				"ALTER TABLE project_rolebook_lifecycle DROP COLUMN expected_sharing_revision",
			);
			await applyResourceSharingMigrations(sqlite.executor, resource);
			expect(
				await sqlAll(
					sqlite.executor,
					"SELECT expected_sharing_revision FROM project_rolebook_lifecycle",
				),
			).toEqual([{ expected_sharing_revision: null }]);
			// While the row is gone the record still replays, whatever revision the retry names.
			await expect(remove("1")).resolves.toBe("already_applied");
			await expect(remove("9")).resolves.toBe("already_applied");
			// The application re-creates the resource under the same key and version and shares it.
			await sqlRun(
				sqlite.executor,
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', 'project-a', 'v1', 'private')",
			);
			await expect(
				sqlite.adapter.initializeResource({
					tenantId: "tenant-a",
					resourceId: "project-a",
					owner,
					actor: owner,
					occurredAt,
				}),
			).resolves.toBe("applied");
			await expect(
				sqlite.adapter.applyMutation(
					request({
						expectedSharingRevision: "2",
						subjects: [owner, viewer],
						idempotencyKey: "grant-again",
						mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
					}),
				),
			).resolves.toEqual({ status: "applied", sharingRevision: "3" });
			const read = () =>
				sqlite.adapter.readAccess({
					tenantId: "tenant-a",
					resourceId: "project-a",
					requiredEligibleSubjects: [owner],
				});
			const current = await read();
			expect(current).toMatchObject({
				sharingRevision: "3",
				ownership: { subject: owner },
				memberships: [{ subject: viewer, role: "viewer" }],
			});
			// The record cannot tell which generation a retry belongs to, so with a row under the key
			// the same key and fingerprint conflict at the old and the new revision alike, and the new
			// generation keeps its row, owner, and grant.
			await expect(remove("1")).resolves.toBe("conflict");
			await expect(remove("3")).resolves.toBe("conflict");
			expect(callbacks).toBe(1);
			await expect(read()).resolves.toEqual(current);
			expect(await count(sqlite.executor, "SELECT count(*) AS count FROM project")).toBe(1);
			expect(
				await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_member"),
			).toBe(1);
		});

		test("replays a legacy lifecycle record without a recorded revision by fingerprint alone while its row is gone", async () => {
			const sqlite = await setup();
			// Records from before the revision was stored: the upgrade leaves them NULL.
			await sqlRun(
				sqlite.executor,
				"INSERT INTO project_rolebook_lifecycle (tenant_id, resource_id, operation, idempotency_key, idempotency_fingerprint, expected_sharing_revision, occurred_at) VALUES ('tenant-a', 'gone', 'delete', 'legacy', 'legacy:gone', NULL, 0), ('tenant-a', 'gone', 'move', 'legacy', 'legacy:gone', NULL, 0)",
			);
			let called = false;
			const command = {
				...lifecycle,
				expectedSharingRevision: "7",
				resourceId: "gone",
				idempotencyKey: "legacy",
			} as const;
			const deletion = (idempotencyFingerprint: string) =>
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceDeletedInTransaction(transaction, {
						...command,
						idempotencyFingerprint,
						tenantId: "tenant-a",
						deleteResource: async () => {
							called = true;
							return "applied";
						},
					}),
				);
			const move = (idempotencyFingerprint: string, toTenantId = "tenant-b") =>
				sqlite.adapter.withLifecycleTransaction((transaction) =>
					sqlite.adapter.resourceMovedInTransaction(transaction, {
						...command,
						idempotencyFingerprint,
						fromTenantId: "tenant-a",
						toTenantId,
						resultingResourceVersion: "v2",
						moveResource: async () => {
							called = true;
							return "applied";
						},
					}),
				);
			await expect(deletion("legacy:gone")).resolves.toBe("already_applied");
			await expect(move("legacy:gone")).resolves.toBe("already_applied");
			await expect(deletion("another command")).resolves.toBe("conflict");
			await expect(move("another command")).resolves.toBe("conflict");
			expect(called).toBe(false);
			// The resource the records name comes back under the same key: they can no longer vouch
			// for a replay, so the same key and fingerprint conflict for a delete, a cross-tenant
			// move, and a same-tenant move alike, and the new generation stays untouched.
			await sqlRun(
				sqlite.executor,
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', 'gone', 'v1', 'private')",
			);
			await expect(
				sqlite.adapter.initializeResource({
					tenantId: "tenant-a",
					resourceId: "gone",
					owner,
					actor: owner,
					occurredAt,
				}),
			).resolves.toBe("applied");
			await expect(deletion("legacy:gone")).resolves.toBe("conflict");
			await expect(move("legacy:gone")).resolves.toBe("conflict");
			await expect(move("legacy:gone", "tenant-a")).resolves.toBe("conflict");
			expect(called).toBe(false);
			await expect(
				sqlite.adapter.readAccess({
					tenantId: "tenant-a",
					resourceId: "gone",
					requiredEligibleSubjects: [owner],
				}),
			).resolves.toMatchObject({ sharingRevision: "0", ownership: { subject: owner } });
		});
	});
});

describe("case-insensitive identity columns", () => {
	const clock = { now: () => new Date(occurredAt) };
	const bob: ResourceRef = Object.freeze({ type: "user", id: "bob" });
	const carol: ResourceRef = Object.freeze({ type: "user", id: "carol" });
	const roleFence = createSqliteWorkspaceRoleAuthorizationFactFence({
		table: "member",
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
		memberIdColumn: "id",
		roleColumn: "role",
		factType: "workspace-role",
	});
	const recipientFence = createSqliteEmailInvitationRecipientFence({
		membershipTable: "member",
		membershipTenantColumn: "organization_id",
		membershipSubjectIdColumn: "user_id",
		userTable: "user",
		userIdColumn: "id",
		userEmailColumn: "email",
		userEmailVerifiedColumn: "email_verified",
		emailNormalization: "exact",
	});
	/** Bob's membership row and role, as his identity adapter read them at preflight. */
	const bobsRole: TransactionalAuthorizationFact = {
		type: "workspace-role",
		tenantId: "tenant-a",
		subject: bob,
		values: { memberId: "m1", role: "admin" },
	};

	/**
	 * Identity tables whose subject, user, and email columns are `TEXT COLLATE NOCASE`, as an
	 * application may declare them (the migration probes the sharing tables, never these), so SQL
	 * `=` folds case: `bob` and `BOB` are distinct subjects to the sharing layer but one value to
	 * the database.
	 */
	async function nocaseFixture(): Promise<Setup> {
		const executor = memoryExecutor();
		await applyStatements(executor, [
			"CREATE TABLE member (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id TEXT COLLATE NOCASE NOT NULL, role TEXT NOT NULL)",
			"CREATE TABLE user (id TEXT COLLATE NOCASE PRIMARY KEY, email TEXT COLLATE NOCASE NOT NULL, email_verified INTEGER NOT NULL)",
			"INSERT INTO member VALUES ('m0', 'tenant-a', 'owner', 'admin'), ('m1', 'tenant-a', 'bob', 'admin'), ('m2', 'tenant-a', 'carol', 'member')",
			"INSERT INTO user VALUES ('owner', 'owner@example.test', 1), ('bob', 'bob@example.test', 1), ('carol', 'Carol@Example.test', 1)",
			APPLICATION_SCHEMA[1],
		]);
		await applyResourceSharingMigrations(executor, resource);
		const adapter = createSqliteSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: membershipFence,
			revalidateAuthorizationFacts: roleFence,
			lockInvitationRecipient: recipientFence,
			clock,
		});
		const sqlite = { executor, adapter };
		await seed(sqlite);
		return sqlite;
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
			...request({ expectedSharingRevision, idempotencyKey: key, mutation, actor, action }),
			requiredEligibleSubjects: [actor, carol],
			requiredAuthorizationFacts: facts,
		};
	}

	test("a membership reassigned to a case-confusable subject after preflight satisfies neither the eligibility fence nor the role fact", async () => {
		const sqlite = await nocaseFixture();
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
			sqlite.adapter.applyMutation(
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
		// NOCASE column still matches `bob` in SQL; the fences compare the row's text exactly.
		await sqlRun(sqlite.executor, "UPDATE member SET user_id = 'BOB' WHERE id = 'm1'");
		await expect(sqlite.adapter.applyMutation(changeRole("change", "1"))).resolves.toEqual({
			status: "invalid",
			reason: "identity_ineligible",
		});
		// With the eligibility fence standing aside, the role fact alone is refused as well.
		const factsOnly = createSqliteSharingAdapter({
			executor: sqlite.executor,
			resource,
			lockEligibleSubjects: async () => true,
			revalidateAuthorizationFacts: roleFence,
		});
		await expect(factsOnly.applyMutation(changeRole("facts", "1"))).resolves.toEqual({
			status: "invalid",
			reason: "identity_ineligible",
		});
		await expect(
			sqlite.adapter.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [owner],
			}),
		).resolves.toMatchObject({
			sharingRevision: "1",
			memberships: [{ subject: carol, role: "viewer" }],
		});
		// Each fence answers for the spelling the row now holds, and for that one only.
		for (const [id, member] of [
			["BOB", true],
			["bob", false],
			["Bob", false],
		] as const) {
			await expect(
				membershipFence({
					executor: sqlite.executor,
					tenantId: "tenant-a",
					subjects: [{ type: "user", id }],
				}),
			).resolves.toBe(member);
			await expect(
				roleFence({
					executor: sqlite.executor,
					tenantId: "tenant-a",
					facts: [{ ...bobsRole, subject: { type: "user", id } }],
				}),
			).resolves.toBe(member);
		}
	});

	test("an email invitation is consumed only by the subject whose membership and verified address are exactly the recipient's", async () => {
		const sqlite = await nocaseFixture();
		// The eligibility fence stands aside so that the recipient fence alone decides.
		const recipientOnly = createSqliteSharingAdapter({
			executor: sqlite.executor,
			resource,
			lockEligibleSubjects: async () => true,
			lockInvitationRecipient: recipientFence,
			clock,
		});
		const issue = (id: string, email: string, revision: string) =>
			sqlite.adapter.applyMutation(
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
							createdAt: occurredAt,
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
						consumedAt: occurredAt,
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
		// Carol's stored address is `Carol@Example.test`. Under `exact` normalization the NOCASE
		// column matches the lower-case recipient in SQL; the fence compares the stored text.
		await expect(consume("lower", "carol@example.test", "2")).resolves.toEqual({
			status: "invalid",
			reason: "invitation_recipient_mismatch",
		});
		// Membership m2 is reassigned to the distinct subject CAROL after carol's preflight read.
		// The NOCASE column still matches `carol` in SQL; the fence compares the row's text.
		await sqlRun(sqlite.executor, "UPDATE member SET user_id = 'CAROL' WHERE id = 'm2'");
		await expect(consume("stored", "Carol@Example.test", "2", "reassigned")).resolves.toEqual({
			status: "invalid",
			reason: "invitation_recipient_mismatch",
		});
		await sqlRun(sqlite.executor, "UPDATE member SET user_id = 'carol' WHERE id = 'm2'");
		await expect(consume("stored", "Carol@Example.test", "2")).resolves.toEqual({
			status: "applied",
			sharingRevision: "3",
		});
		await expect(
			sqlite.adapter.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [owner],
			}),
		).resolves.toMatchObject({ memberships: [{ subject: carol, role: "viewer" }] });
	});
});

describe("fence results must be exactly true", () => {
	/** A fence that answers a truthy non-boolean wherever `answer` says so. */
	type Answer = (input: { readonly tenantId: string; readonly call: number }) => unknown;

	async function fenced(answer: Answer, facts?: () => unknown) {
		const sqlite = await setup();
		await seed(sqlite);
		await sqlite.adapter.applyMutation(
			request({
				expectedSharingRevision: "0",
				subjects: [owner, viewer],
				idempotencyKey: "grant",
				mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			}),
		);
		let call = 0;
		const adapter = createSqliteSharingAdapter({
			executor: sqlite.executor,
			resource,
			lockEligibleSubjects: (async (input) => {
				call += 1;
				const real = await membershipFence(input);
				return real ? answer({ tenantId: input.tenantId, call }) : false;
			}) as typeof membershipFence,
			...(facts ? { revalidateAuthorizationFacts: (async () => facts()) as never } : {}),
		});
		return { sqlite, adapter };
	}

	const always: Answer = () => "false";
	const lifecycle = {
		actor: owner,
		requiredEligibleSubjects: [],
		occurredAt,
		expectedResourceVersion: "v1",
		expectedSharingRevision: "1",
	} as const;

	test("a truthy non-boolean eligibility answer rejects a mutation", async () => {
		const { sqlite, adapter } = await fenced(always);
		await expect(
			adapter.applyMutation(
				request({
					expectedSharingRevision: "1",
					subjects: [owner, invitee],
					idempotencyKey: "grant-invitee",
					mutation: { kind: "grantRole", subject: invitee, role: "viewer" },
				}),
			),
		).resolves.toEqual({ status: "invalid", reason: "identity_ineligible" });
		expect(
			await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_member"),
		).toBe(1);
	});

	test("a truthy non-boolean authorization-fact answer rejects a mutation", async () => {
		const { sqlite, adapter } = await fenced(
			() => true,
			() => "false",
		);
		await expect(
			adapter.applyMutation({
				...request({
					expectedSharingRevision: "1",
					subjects: [owner, invitee],
					idempotencyKey: "grant-invitee",
					mutation: { kind: "grantRole", subject: invitee, role: "viewer" },
				}),
				requiredAuthorizationFacts: [
					{
						type: "workspace-role",
						tenantId: "tenant-a",
						subject: owner,
						values: { memberId: "m", role: "admin" },
					},
				],
			}),
		).resolves.toEqual({ status: "invalid", reason: "identity_ineligible" });
		expect(
			await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_member"),
		).toBe(1);
	});

	test("a conflict from the authorization-fact fence rolls the mutation back and returns conflict", async () => {
		const sqlite = await setup();
		await seed(sqlite);
		await sqlRun(sqlite.executor, "CREATE TABLE fence_log (n INTEGER)");
		let answer: unknown = "conflict";
		const adapter = createSqliteSharingAdapter({
			executor: sqlite.executor,
			resource,
			lockEligibleSubjects: membershipFence,
			revalidateAuthorizationFacts: async (input) => {
				// Written in the mutation transaction, so it survives only a committed mutation.
				await input.executor.query("INSERT INTO fence_log VALUES (1)");
				return answer as never;
			},
		});
		const grant = {
			...request({
				expectedSharingRevision: "0",
				subjects: [owner, viewer],
				idempotencyKey: "grant",
				mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			}),
			requiredAuthorizationFacts: [
				{ type: "app.team-set", tenantId: "tenant-a", subject: owner, values: {} },
			],
		};
		const written = async () =>
			await Promise.all(
				[
					"SELECT count(*) AS count FROM project_rolebook_member",
					"SELECT count(*) AS count FROM project_rolebook_idempotency",
					"SELECT count(*) AS count FROM fence_log",
				].map(async (sql) => await count(sqlite.executor, sql)),
			);
		await expect(adapter.applyMutation(grant)).resolves.toEqual({ status: "conflict" });
		expect(await written()).toEqual([0, 0, 0]);
		// Only `true` applies; the same key is no replay, since the conflict recorded nothing.
		answer = true;
		await expect(adapter.applyMutation(grant)).resolves.toEqual({
			status: "applied",
			sharingRevision: "1",
		});
		expect(await written()).toEqual([1, 1, 1]);
	});

	test("a truthy non-boolean eligibility answer rejects initialization", async () => {
		const { sqlite, adapter } = await fenced(always);
		await sqlRun(
			sqlite.executor,
			"INSERT INTO project VALUES ('tenant-a', 'project-b', 'v1', 'private', 0)",
		);
		await expect(
			adapter.initializeResource({
				tenantId: "tenant-a",
				resourceId: "project-b",
				owner,
				actor: owner,
				occurredAt,
			}),
		).resolves.toBe("identity_ineligible");
		expect(
			await count(sqlite.executor, "SELECT count(*) AS count FROM project_rolebook_owner"),
		).toBe(1);
	});

	test("a truthy non-boolean eligibility answer fails reads closed", async () => {
		const { adapter } = await fenced(always);
		await expect(
			adapter.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [owner],
			}),
		).resolves.toBeUndefined();
		await expect(
			adapter.readAccessBatch({
				tenantId: "tenant-a",
				resourceIds: ["project-a"],
				requiredEligibleSubjects: [owner],
			}),
		).resolves.toEqual([]);
	});

	test("a truthy non-boolean eligibility answer rejects a deletion before its callback", async () => {
		const { sqlite, adapter } = await fenced(always);
		let called = false;
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceDeletedInTransaction(transaction, {
					...lifecycle,
					tenantId: "tenant-a",
					resourceId: "project-a",
					idempotencyKey: "delete",
					idempotencyFingerprint: "delete",
					deleteResource: async () => {
						called = true;
						return "applied";
					},
				}),
			),
		).resolves.toBe("identity_ineligible");
		expect(called).toBe(false);
		expect(await count(sqlite.executor, "SELECT count(*) AS count FROM project")).toBe(1);
	});

	const move = (moveResource: () => Promise<"applied">) => ({
		...lifecycle,
		fromTenantId: "tenant-a",
		toTenantId: "tenant-b",
		resourceId: "project-a",
		resultingResourceVersion: "v2",
		idempotencyKey: "move",
		idempotencyFingerprint: "move",
		moveResource,
	});

	test.each([
		[
			"the source tenant",
			(input: { tenantId: string }) => (input.tenantId === "tenant-a" ? "false" : true),
		],
		[
			"the destination owner",
			(input: { tenantId: string }) => (input.tenantId === "tenant-b" ? "false" : true),
		],
	])(
		"a truthy non-boolean answer for %s rejects a move before its callback",
		async (_label, answer) => {
			const { sqlite, adapter } = await fenced(answer);
			let called = false;
			await expect(
				adapter.withLifecycleTransaction((transaction) =>
					adapter.resourceMovedInTransaction(
						transaction,
						move(async () => {
							called = true;
							return "applied";
						}),
					),
				),
			).resolves.toBe("identity_ineligible");
			expect(called).toBe(false);
			expect(await sqlGet(sqlite.executor, "SELECT workspace_id FROM project")).toEqual({
				workspace_id: "tenant-a",
			});
		},
	);

	test("a truthy non-boolean destination answer after the callback rolls the move back", async () => {
		// Calls: 1 checks the source tenant, 2 the destination owner before the callback, 3 the
		// destination owner again after it.
		const { sqlite, adapter } = await fenced(({ call }) => (call === 3 ? "false" : true));
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(
					transaction,
					move(async () => {
						await transaction.query(
							"UPDATE project SET workspace_id = 'tenant-b', version = 'v2' WHERE id = 'project-a'",
						);
						return "applied";
					}),
				),
			),
		).rejects.toThrow("no longer eligible in the destination tenant");
		expect(await sqlGet(sqlite.executor, "SELECT workspace_id, version FROM project")).toEqual({
			workspace_id: "tenant-a",
			version: "v1",
		});
	});
});

describe("UTF-16 candidate filtering", () => {
	const supplementaryLow = "\u{10000}";
	const supplementaryHigh = "\u{10FFFF}";
	const candidates: readonly (readonly [label: string, id: string])[] = [
		["empty", ""],
		["128 ASCII units", "a".repeat(128)],
		["129 ASCII units", "b".repeat(129)],
		["64 lowest supplementary characters (128 units)", supplementaryLow.repeat(64)],
		["65 lowest supplementary characters (130 units)", `c${supplementaryLow.repeat(64)}`],
		["64 highest supplementary characters (128 units)", supplementaryHigh.repeat(64)],
		["127 ASCII + 1 highest supplementary (129 units)", `${"d".repeat(127)}${supplementaryHigh}`],
		["126 ASCII + 1 lowest supplementary (128 units)", `${"e".repeat(126)}${supplementaryLow}`],
		["128 two-byte characters", "é".repeat(128)],
		["129 two-byte characters", `f${"é".repeat(128)}`],
		["128 three-byte characters", "中".repeat(128)],
		["129 three-byte characters", `g${"中".repeat(128)}`],
		["1 unit", "h"],
	];
	const representable = candidates
		.map(([, id]) => id)
		.filter((id) => id.length > 0 && id.length <= MAX_OPAQUE_ID_LENGTH);

	/** BINARY collation compares the stored bytes; sort the expected IDs the same way. */
	function binaryOrder(ids: readonly string[], encoding: "utf8" | "utf16le" = "utf8"): string[] {
		return [...ids].sort((left, right) =>
			Buffer.compare(Buffer.from(left, encoding), Buffer.from(right, encoding)),
		);
	}

	test("the SQL unit count matches JavaScript string length", async () => {
		const database = memoryExecutor();
		for (const [label, id] of candidates) {
			const row = (await sqlGet(
				database,
				`WITH RECURSIVE rolebook_byte(position) AS (SELECT 1 UNION ALL SELECT position + 1 FROM rolebook_byte WHERE position < 512)
SELECT ${utf16UnitCountSql("value")} AS units FROM (SELECT ? AS value)`,
				id,
			)) as { units: number };
			expect({ label, units: row.units }).toEqual({ label, units: id.length });
		}
	});

	async function pageThrough(adapter: SqliteSharingAdapter, mode: "tenant" | "subject" | "hints") {
		const seen: string[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 50; page += 1) {
			const result = await adapter.listCandidates({
				tenantId: "tenant-a",
				principals: [mode === "subject" ? viewer : owner],
				includeAllTenantResources: mode === "tenant",
				resourceIds: mode === "hints" ? candidates.map(([, id]) => id).slice(0, 100) : [],
				limit: 1,
				...(cursor ? { cursor } : {}),
			});
			seen.push(...result.candidates.map((candidate) => candidate.resourceId));
			if (result.exhausted) return seen;
			cursor = result.nextCursor;
		}
		throw new Error("pagination did not terminate");
	}

	async function filteredDatabase(executor: OwnedExecutor) {
		const sqlite = await setup({ executor });
		await sqlRun(sqlite.executor, "PRAGMA foreign_keys = OFF");
		for (const [, id] of candidates) {
			await sqlRun(
				sqlite.executor,
				"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', ?, 'v1', 'private')",
				[id],
			);
			for (const table of ["owner", "member"]) {
				await sqlRun(
					sqlite.executor,
					`INSERT INTO project_rolebook_${table} (tenant_id, resource_id, subject_type, subject_id, ${table === "member" ? "role, " : ""}created_at, created_by_type, created_by_id) VALUES ('tenant-a', ?, 'user', ?, ${table === "member" ? "'viewer', " : ""}0, 'user', 'owner')`,
					[id, table === "owner" ? "owner" : "viewer"],
				);
			}
		}
		// A non-STRICT application table can hold a blob in its TEXT column; it is never a cursor.
		await sqlRun(
			sqlite.executor,
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', X'00ff', 'v1', 'private')",
		);
		await sqlRun(sqlite.executor, "PRAGMA foreign_keys = ON");
		return sqlite;
	}

	test.each(["tenant", "subject", "hints"] as const)(
		"skips unrepresentable IDs, including the lookahead row, on the %s path",
		async (mode) => {
			const sqlite = await filteredDatabase(memoryExecutor());
			await expect(pageThrough(sqlite.adapter, mode)).resolves.toEqual(binaryOrder(representable));
		},
	);

	test("counts units the same way in a UTF-16 database", async () => {
		const database = memoryExecutor();
		await sqlRun(database, "PRAGMA encoding = 'UTF-16le'");
		const sqlite = await filteredDatabase(database);
		expect(await sqlGet(sqlite.executor, "SELECT encoding FROM pragma_encoding")).toEqual({
			encoding: "UTF-16le",
		});
		await expect(pageThrough(sqlite.adapter, "tenant")).resolves.toEqual(
			binaryOrder(representable, "utf16le"),
		);
	});
});

describe("bun:sqlite executor", () => {
	test("queues statements behind an open transaction on the same connection", async () => {
		const executor = memoryExecutor();
		await executor.query("CREATE TABLE item (value TEXT)");
		const order: string[] = [];
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const transaction = executor.transaction({ behavior: "immediate" }, async (inner) => {
			await inner.query("INSERT INTO item VALUES ('inside')");
			order.push("transaction wrote");
			await held;
			return "committed";
		});
		const outside = executor
			.query<{ count: number }>("SELECT count(*) AS count FROM item")
			.then((result) => {
				order.push("outside read");
				return result.rows[0]?.count;
			});
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(order).toEqual(["transaction wrote"]);
		release();
		await expect(transaction).resolves.toBe("committed");
		await expect(outside).resolves.toBe(1);
		expect(order).toEqual(["transaction wrote", "outside read"]);
	});

	test("fails fast when code inside a transaction uses the outer executor", async () => {
		const executor = memoryExecutor();
		await expect(
			executor.transaction({ behavior: "immediate" }, () => executor.query("SELECT 1")),
		).rejects.toThrow("use the transaction executor passed to the callback");
		await expect(
			executor.transaction({ behavior: "deferred" }, () =>
				executor.transaction({ behavior: "immediate" }, async () => undefined),
			),
		).rejects.toThrow("use the transaction executor passed to the callback");
		await expect(
			executor.transaction({ behavior: "immediate" }, (inner) =>
				inner.transaction({ behavior: "immediate" }, async () => undefined),
			),
		).rejects.toThrow("Nested SQLite transactions are not supported");
		await expect(
			executor.transaction({ behavior: "exclusive" } as never, async () => undefined),
		).rejects.toThrow('SQLite transaction behavior must be "immediate" or "deferred"');
	});

	test("rejects statements on a finished transaction and rolls back a failed one", async () => {
		const executor = memoryExecutor();
		await executor.query("CREATE TABLE item (value TEXT)");
		let leaked: ParameterizedSqliteExecutor | undefined;
		await executor.transaction({ behavior: "deferred" }, async (inner) => {
			leaked = inner;
		});
		await expect(leaked?.query("SELECT 1")).rejects.toThrow("already finished");
		await expect(
			executor.transaction({ behavior: "immediate" }, async (inner) => {
				await inner.query("INSERT INTO item VALUES ('rolled back')");
				throw new Error("application failure");
			}),
		).rejects.toThrow("application failure");
		await expectOutsideTransaction(executor);
		await expect(executor.query("SELECT count(*) AS count FROM item")).resolves.toEqual({
			rows: [{ count: 0 }],
			rowCount: 1,
		});
	});

	test("a cleanup ROLLBACK that fails retires the executor and keeps the operation's error as originalError, not cause", async () => {
		const database = new Database(":memory:");
		let failRollback = true;
		// Fault injection: a connection whose ROLLBACK fails, kept by the test to see what the
		// failed ROLLBACK left (see retained-handle.mjs).
		const executor = createBunSqliteExecutor(() =>
			retainedHandleForFaultInjection(database, {
				prepare(sql) {
					if (sql === "ROLLBACK" && failRollback) throw new Error("rollback failed");
					return undefined;
				},
			}),
		);
		const original = new Error("operation failed");
		const error = await executor
			.transaction({ behavior: "immediate" }, async () => {
				throw original;
			})
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).originalError).toBe(original);
		expect((error as SqliteCleanupFailedError).cause).toBeUndefined();
		expect(((error as SqliteCleanupFailedError).rollbackError as Error).message).toBe(
			"rollback failed",
		);
		// The connection is left as the failed ROLLBACK left it, and the executor runs nothing more.
		expect(database.inTransaction).toBe(true);
		const retired = await executor.query("SELECT 1").catch((caught: unknown) => caught);
		expect(retired).toBeInstanceOf(SqliteExecutorRetiredError);
		expect((retired as SqliteExecutorRetiredError).retiredBy).toBe(error);
		expect((retired as Error).cause).toBeUndefined();
		failRollback = false;
		if (database.inTransaction) database.run("ROLLBACK");
		await executor.close();
	});

	test("keys rows by the current columns after the table changes, inside and outside transactions", async () => {
		const directory = temporaryDirectory();
		const path = join(directory.path, "columns.db");
		const executor = createBunSqliteExecutor(path);
		try {
			await executor.query("CREATE TABLE item (id TEXT, secret TEXT, visibility TEXT)");
			await executor.query("INSERT INTO item VALUES ('a', 'S3CRET', 'private')");
			const sql = "SELECT * FROM item WHERE id = ?";
			const outside = () => executor.query(sql, ["a"]);
			const inside = () =>
				executor.transaction({ behavior: "deferred" }, (transaction) =>
					transaction.query(sql, ["a"]),
				);
			for (const read of [outside, inside]) await read();
			// Another connection reorders the columns, then this connection appends one.
			const other = new Database(path);
			other.run(`CREATE TABLE item_new (id TEXT, visibility TEXT, secret TEXT);
INSERT INTO item_new SELECT id, 'public', secret FROM item;
DROP TABLE item;
ALTER TABLE item_new RENAME TO item`);
			other.close();
			const reordered = { id: "a", visibility: "public", secret: "S3CRET" };
			await expect(outside()).resolves.toEqual({ rows: [reordered], rowCount: 1 });
			await expect(inside()).resolves.toEqual({ rows: [reordered], rowCount: 1 });
			await executor.query("ALTER TABLE item ADD COLUMN extra TEXT DEFAULT 'x'");
			for (const read of [outside, inside]) {
				await expect(read()).resolves.toEqual({
					rows: [{ ...reordered, extra: "x" }],
					rowCount: 1,
				});
			}
		} finally {
			await executor.close();
			directory.dispose();
		}
	});

	test("rejects transaction-control statements inside its transactions", async () => {
		const executor = memoryExecutor();
		for (const sql of ["COMMIT", "ROLLBACK", "BEGIN", "SAVEPOINT s"]) {
			await expect(
				executor.transaction({ behavior: "immediate" }, (inner) => inner.query(sql)),
			).rejects.toThrow("Transaction-control statements cannot run");
		}
		await expectOutsideTransaction(executor);
	});

	// Only the first-use checks run on the client's idle connection in these rollback tests.
	async function verifyFileConnection(sql: string) {
		if (sql === "PRAGMA database_list")
			return {
				columns: ["seq", "name", "file"],
				rows: [{ seq: 0, name: "main", file: "/fixture.db" }],
				rowsAffected: 0,
			};
		if (sql !== "BEGIN DEFERRED" && sql !== "COMMIT")
			throw new Error(`Unexpected idle connection statement: ${sql}`);
		return { columns: [], rows: [], rowsAffected: 0 };
	}

	test("the libSQL executor reports a failed ROLLBACK as SqliteCleanupFailedError, sends nothing more and retires (6d)", async () => {
		const original = new Error("operation failed");
		let closed = false;
		const client = {
			protocol: "file",
			execute: verifyFileConnection,
			async transaction() {
				return {
					get closed() {
						return closed;
					},
					// Only the executor's schema snapshot read runs before the operation throws.
					async execute() {
						return { columns: [], rows: [], rowsAffected: 0 };
					},
					async commit() {},
					async rollback() {
						throw new Error("rollback failed");
					},
					close() {
						closed = true;
					},
				};
			},
		};
		// FAULT INJECTION: a stand-in client whose ROLLBACK fails.
		const executor = createLibsqlExecutor(() => client as never);
		const error = await executor
			.transaction({ behavior: "immediate" }, async () => {
				throw original;
			})
			.then(
				() => undefined,
				(caught: unknown) => caught,
			);
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).originalError).toBe(original);
		expect(((error as SqliteCleanupFailedError).rollbackError as Error).message).toBe(
			"rollback failed",
		);
		expect((error as { cause?: unknown }).cause).toBeUndefined();
		expect(isRetryableBusyError(error)).toBe(false);
		// The transaction is unconfirmed: close() would ROLLBACK again, so it is not called.
		expect(closed).toBe(false);
		await expect(executor.query("SELECT 1")).rejects.toBeInstanceOf(SqliteExecutorRetiredError);
	});

	test("the libSQL executor never lets a failed ROLLBACK pass as the operation's busy error", async () => {
		// A busy error the retry must still recognize once the executor is done with it.
		const original = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
		const cleanup: string[] = [];
		const client = {
			protocol: "file",
			execute: verifyFileConnection,
			async transaction() {
				return {
					// The failed ROLLBACK leaves the connection in its transaction, so libSQL's close()
					// issues ROLLBACK again and fails the same way.
					closed: false,
					async execute() {
						return { columns: [], rows: [], rowsAffected: 0 };
					},
					async commit() {},
					async rollback() {
						cleanup.push("rollback");
						throw new Error("rollback failed");
					},
					close() {
						cleanup.push("close");
						throw new Error("close failed");
					},
				};
			},
		};
		// FAULT INJECTION: a stand-in client whose ROLLBACK fails.
		const executor = createLibsqlExecutor(() => client as never);
		const error = await executor
			.transaction({ behavior: "immediate" }, async () => {
				throw original;
			})
			.then(
				() => undefined,
				(caught: unknown) => caught,
			);
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).originalError).toBe(original);
		// The busy error is kept for diagnosis only: the retry must not take it for a busy failure.
		expect(isRetryableBusyError(error)).toBe(false);
		expect(cleanup).toEqual(["rollback"]);
	});

	test("requires busy_timeout 0 unless the connection is alone in its process", async () => {
		const opened: Database[] = [];
		const open = () => {
			const database = new Database(":memory:");
			database.run("PRAGMA busy_timeout = 5000");
			opened.push(database);
			return database;
		};
		expect(() => createBunSqliteExecutor(open)).toThrow("busy_timeout must be 0");
		// The refused connection was closed by the executor, not left to the caller.
		expect(() => opened[0]?.query("SELECT 1").get()).toThrow();
		const executor = createBunSqliteExecutor(open, { allowBusyTimeout: true });
		await executor.close();
	});

	test("rolls back when COMMIT itself fails", async () => {
		const executor = memoryExecutor();
		await executor.query("CREATE TABLE parent (id TEXT PRIMARY KEY)");
		await executor.query(
			"CREATE TABLE child (parent_id TEXT REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)",
		);
		await expect(
			executor.transaction({ behavior: "immediate" }, async (inner) => {
				await inner.query("INSERT INTO child VALUES ('missing')");
			}),
		).rejects.toThrow("FOREIGN KEY constraint failed");
		await expectOutsideTransaction(executor);
		await expect(executor.query("SELECT count(*) AS count FROM child")).resolves.toMatchObject({
			rows: [{ count: 0 }],
		});
	});

	test("reports changed rows for statements without results", async () => {
		const executor = memoryExecutor();
		await executor.query("CREATE TABLE item (value TEXT)");
		await expect(executor.query("INSERT INTO item VALUES (?), (?)", ["a", "b"])).resolves.toEqual({
			rows: [],
			rowCount: 2,
		});
		await expect(executor.query("UPDATE item SET value = 'c' RETURNING value")).resolves.toEqual({
			rows: [{ value: "c" }, { value: "c" }],
			rowCount: 2,
		});
	});
});

describe("libSQL executor", () => {
	test("runs migrations, mutations, reads, and listing against a libSQL file database", async () => {
		const directory = temporaryDirectory();
		const executor = createLibsqlExecutor(() =>
			createClient({ url: `file:${join(directory.path, "libsql.db")}` }),
		);
		try {
			await executor.query("PRAGMA journal_mode = WAL");
			for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
			await applyResourceSharingMigrations(executor, resource);
			await executor.query(
				"INSERT INTO member VALUES ('tenant-a', 'owner'), ('tenant-a', 'viewer')",
			);
			const adapter = createSqliteSharingAdapter({
				executor,
				resource,
				lockEligibleSubjects: membershipFence,
			});
			await withImmediateTransaction(executor, async (transaction) => {
				await transaction.query(
					"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', 'project-a', 'v1', 'private')",
				);
				await expect(
					adapter.initializeResourceInTransaction(transaction, {
						tenantId: "tenant-a",
						resourceId: "project-a",
						owner,
						actor: owner,
						occurredAt,
					}),
				).resolves.toBe("applied");
			});
			await expect(
				adapter.applyMutation(
					request({
						expectedSharingRevision: "0",
						subjects: [owner, viewer],
						idempotencyKey: "grant",
						mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
					}),
				),
			).resolves.toEqual({ status: "applied", sharingRevision: "1" });
			await expect(
				adapter.readAccess({
					tenantId: "tenant-a",
					resourceId: "project-a",
					requiredEligibleSubjects: [viewer],
				}),
			).resolves.toMatchObject({
				sharingRevision: "1",
				ownership: { subject: owner, createdAt: occurredAt },
				memberships: [{ subject: viewer, role: "viewer" }],
			});
			await expect(
				adapter.listCandidates({
					tenantId: "tenant-a",
					principals: [viewer],
					includeAllTenantResources: false,
					resourceIds: [],
					limit: 10,
				}),
			).resolves.toEqual({
				candidates: [{ resourceId: "project-a", cursor: "project-a" }],
				exhausted: true,
			});
			await expect(
				executor.transaction({ behavior: "deferred" }, async (inner) => {
					await inner.query("UPDATE project SET visibility = 'public'");
					throw new Error("roll back");
				}),
			).rejects.toThrow("roll back");
			await expect(executor.query("SELECT visibility FROM project")).resolves.toEqual({
				rows: [{ visibility: "private" }],
				rowCount: 1,
			});
		} finally {
			await executor.close();
			directory.dispose();
		}
	});

	test("guards transaction scope and behavior", async () => {
		// FAULT INJECTION: the test keeps the client to hand it to a second executor inside a
		// transaction, which an application must not do.
		const directory = temporaryDirectory();
		const client = createClient({ url: `file:${join(directory.path, "scope.db")}` });
		const executor = createLibsqlExecutor(() => client);
		try {
			let leaked: ParameterizedSqliteExecutor | undefined;
			await expect(
				executor.transaction({ behavior: "immediate" }, async (inner) => {
					leaked = inner;
					await expect(
						inner.transaction({ behavior: "immediate" }, async () => undefined),
					).rejects.toThrow("Nested SQLite transactions are not supported");
				}),
			).rejects.toThrow("Nested SQLite transactions are not supported");
			await executor.transaction({ behavior: "immediate" }, async () => {
				const secondWrapper = createLibsqlExecutor(() => client);
				await expect(secondWrapper.query("SELECT 1")).rejects.toThrow(
					"callback transaction executor",
				);
				await expect(
					secondWrapper.transaction({ behavior: "immediate" }, async () => undefined),
				).rejects.toThrow("callback transaction executor");
			});
			await expect(leaked?.query("SELECT 1")).rejects.toThrow("already finished");
			await expect(
				executor.transaction({ behavior: "immediate" }, (inner) => inner.query("COMMIT")),
			).rejects.toThrow("Transaction-control statements cannot run");
			await expect(
				executor.transaction({ behavior: "exclusive" } as never, async () => undefined),
			).rejects.toThrow('SQLite transaction behavior must be "immediate" or "deferred"');
			// Integral numbers bind as INTEGER, so LIMIT and INTEGER comparisons see integers.
			await expect(
				executor.query("SELECT typeof(?) AS whole, typeof(?) AS fraction", [3, 0.5]),
			).resolves.toEqual({ rows: [{ whole: "integer", fraction: "real" }], rowCount: 1 });
		} finally {
			await executor.close();
			directory.dispose();
		}
	});

	test("refuses a remote libSQL client when the executor is created", () => {
		// An HTTP client connects lazily, so creating one sends nothing.
		const remote = createClient({ url: "http://127.0.0.1:9" });
		try {
			expect(() => createLibsqlExecutor(() => remote)).toThrow(
				'createLibsqlExecutor requires a local libSQL client (protocol "file"); remote libSQL (protocol "http") is not supported',
			);
		} finally {
			remote.close();
		}
		for (const protocol of ["ws", "wss", "https", "libsql", undefined]) {
			expect(() => createLibsqlExecutor(() => ({ protocol }) as never)).toThrow(
				"createLibsqlExecutor requires a local libSQL client",
			);
		}
		const local = createClient({ url: ":memory:" });
		try {
			// A client object is refused: the executor must create its own.
			expect(() => createLibsqlExecutor(local as never)).toThrow(SqliteExecutorSourceError);
			expect(() => createLibsqlExecutor(() => local)).not.toThrow();
		} finally {
			local.close();
		}
	});

	test("keys rows by the current columns after another connection changes the table", async () => {
		const directory = temporaryDirectory();
		const path = join(directory.path, "columns.db");
		const executor = createLibsqlExecutor(() => createClient({ url: `file:${path}` }));
		let version = 0;
		// Each change drops the column before `visibility` and appends a new one, so a statement
		// labeled with the previous schema puts every later value under the wrong name. The other
		// connection is a second libSQL client: a bun:sqlite connection would be a second copy of
		// SQLite in this process, and closing it deletes the WAL and shared memory that libSQL still
		// has mapped, leaving libSQL on an old snapshot (see the README).
		const alterFromAnotherConnection = async () => {
			const other = createClient({ url: `file:${path}` });
			try {
				await other.execute(`ALTER TABLE item DROP COLUMN c${version}`);
				version += 1;
				await other.execute(`ALTER TABLE item ADD COLUMN c${version} TEXT DEFAULT 'new'`);
			} finally {
				other.close();
			}
		};
		try {
			await executor.query("PRAGMA journal_mode = WAL");
			await executor.query("CREATE TABLE item (id TEXT, c0 TEXT, visibility TEXT)");
			await executor.query("INSERT INTO item VALUES ('a', 'old', 'restricted')");
			const sql = "SELECT * FROM item WHERE id = ?";
			const current = () => ({
				rows: [{ id: "a", visibility: "restricted", [`c${version}`]: "new" }],
				rowCount: 1,
			});
			for (const read of [
				() => executor.query(sql, ["a"]),
				...(["deferred", "immediate"] as const).map(
					(behavior) => () =>
						executor.transaction({ behavior }, (transaction) => transaction.query(sql, ["a"])),
				),
			]) {
				// Load the client connection's schema; a transaction takes over that connection.
				await executor.query(sql, ["a"]);
				await alterFromAnotherConnection();
				await expect(read()).resolves.toEqual(current());
			}
		} finally {
			await executor.close();
			directory.dispose();
		}
	});

	test("retries busy writers across two libSQL clients on one WAL file", async () => {
		const directory = temporaryDirectory();
		const path = join(directory.path, "contended.db");
		const firstExecutor = createLibsqlExecutor(() => createClient({ url: `file:${path}` }));
		const secondExecutor = createLibsqlExecutor(() => createClient({ url: `file:${path}` }));
		try {
			await firstExecutor.query("PRAGMA journal_mode = WAL");
			for (const statement of APPLICATION_SCHEMA) await firstExecutor.query(statement);
			await applyResourceSharingMigrations(firstExecutor, resource);
			await firstExecutor.query(
				"INSERT INTO member VALUES ('tenant-a', 'owner'), ('tenant-a', 'viewer')",
			);
			const adapters = [firstExecutor, secondExecutor].map((executor) =>
				createSqliteSharingAdapter({
					executor,
					resource,
					lockEligibleSubjects: membershipFence,
					busyRetry: { attempts: 100, backoffMs: () => 2 },
				}),
			);
			await withImmediateTransaction(firstExecutor, async (transaction) => {
				await transaction.query(
					"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', 'project-a', 'v1', 'private')",
				);
				await adapters[0]?.initializeResourceInTransaction(transaction, {
					tenantId: "tenant-a",
					resourceId: "project-a",
					owner,
					actor: owner,
					occurredAt,
				});
			});
			const grant = request({
				expectedSharingRevision: "0",
				subjects: [owner, viewer],
				idempotencyKey: "grant",
				mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			});
			const results = await Promise.all(
				[...adapters, ...adapters].map((adapter) => adapter.applyMutation(grant)),
			);
			expect(results.filter((result) => result.status === "applied")).toHaveLength(1);
			expect(results.filter((result) => result.status === "already_applied")).toHaveLength(3);
		} finally {
			await firstExecutor.close();
			await secondExecutor.close();
			directory.dispose();
		}
	});
});

test("a private Bun connection rolls back independently of direct application writes", async () => {
	const directory = temporaryDirectory();
	const path = join(directory.path, "app.sqlite");
	const app = new Database(path);
	app.exec("PRAGMA journal_mode=WAL; CREATE TABLE log(value TEXT)");
	const executor = createBunSqliteExecutor(() => new Database(path));
	try {
		await expect(
			executor.transaction({ behavior: "deferred" }, async () => {
				app.run("INSERT INTO log VALUES ('app')");
				throw new Error("rollback");
			}),
		).rejects.toThrow("rollback");
		expect(app.query("SELECT value FROM log").all()).toEqual([{ value: "app" }]);
		await executor.close();
		await expect(executor.query("SELECT 1")).rejects.toThrow("closed");
	} finally {
		await executor.close();
		app.close();
		directory.dispose();
	}
});
