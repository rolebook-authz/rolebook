import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { definePolicy, type Subject, trustedResource } from "@rolebook/core";
import {
	type ApplyMutationRequest,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	InvalidCursorError,
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_AUDIT_EVENT_ID_LENGTH,
	MAX_OPAQUE_ID_LENGTH,
	type SharingAuditEvent,
} from "@rolebook/sharing";
import {
	bindMutationHooks,
	type MutationTransactionHooks,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	asSerializablePostgresTransaction,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	InvalidPostgresAuditCursorError,
	type ParameterizedSqlExecutor,
	PostgresLifecycleConflictError,
	type PostgresSharingAdapter,
	PostgresSharingRowError,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { lifecycleEventId } from "../src/lifecycle.js";

/*
 * Targeted PGlite coverage for time-limited memberships against the database clock, the pending
 * invitation listing, and audit history paging. The reusable contract covers the same features
 * through a fixture clock; these cases exercise what only PostgreSQL decides.
 */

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

/** A list read the test expects to answer: `undefined` (a stale incarnation) fails the test. */
async function present<T>(read: Promise<T | undefined>): Promise<T> {
	const value = await read;
	if (value === undefined) throw new Error("the list read answered undefined");
	return value;
}

const resource = {
	resourceType: "project",
	table: ["app", "project"],
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "project",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type: "project", id: String(row.id) }),
} as const;

const owner = Object.freeze({ type: "user", id: "owner" });
const member = Object.freeze({ type: "user", id: "member" });
const lapsed = Object.freeze({ type: "user", id: "lapsed" });

const database = new PGlite();
const executor = pgliteExecutor(database);
/** No `clock` option: every expiry comparison uses the database's `clock_timestamp()`. */
const adapter: PostgresSharingAdapter = createPostgresSharingAdapter({
	executor,
	resource,
	lockEligibleSubjects: async () => true,
});

/**
 * Run a case against direct SQL and the adapter's non-transactional reads, then undo it. The
 * adapter's own transactions would commit the outer one, so cases that call `applyMutation`,
 * `readAccess`, or `readAccessBatch` use a fresh resource from `freshProject` instead.
 */
async function withRollback(operation: () => Promise<void>): Promise<void> {
	await database.exec("BEGIN");
	try {
		await operation();
	} finally {
		await database.exec("ROLLBACK");
	}
}

beforeAll(async () => {
	await database.exec(`CREATE SCHEMA app;
CREATE TABLE app.project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));
INSERT INTO app.project VALUES ('workspace', 'project', '1'), ('workspace', 'other', '1'), ('elsewhere', 'project', '1');`);
	for (const migration of createResourceSharingMigrations(resource)) {
		await database.exec(migration.sql);
	}
	for (const [tenantId, resourceId] of [
		["workspace", "project"],
		["workspace", "other"],
		["elsewhere", "project"],
	] as const) {
		await adapter.initializeResource({
			tenantId,
			resourceId,
			owner,
			actor: owner,
			occurredAt: new Date("2026-01-01T00:00:00.000Z"),
		});
	}
});

afterAll(() => database.close());

/** A new initialized resource in `workspace`, so a case's committed writes touch nothing else. */
async function freshProject(resourceId: string): Promise<void> {
	await database.query("INSERT INTO app.project VALUES ('workspace', $1, '1')", [resourceId]);
	await adapter.initializeResource({
		tenantId: "workspace",
		resourceId,
		owner,
		actor: owner,
		occurredAt: new Date("2026-01-01T00:00:00.000Z"),
	});
}

describe("PGlite membership expiry against the database clock", () => {
	/** A membership expiring `offset` from the database's current time; `null` is permanent. */
	async function seedMember(
		resourceId: string,
		subjectId: string,
		offset: string | null,
	): Promise<void> {
		await database.query(
			`INSERT INTO project_rolebook_member
(tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ('workspace', $1, 'user', $2, 'viewer', now(), 'user', 'owner',
  CASE WHEN $3::text IS NULL THEN NULL ELSE clock_timestamp() + $3::interval END)`,
			[resourceId, subjectId, offset],
		);
	}

	async function revision(resourceId: string): Promise<string> {
		const result = await database.query<{ revision: string }>(
			"SELECT rolebook_sharing_revision::text AS revision FROM app.project WHERE workspace_id = 'workspace' AND id = $1",
			[resourceId],
		);
		return result.rows[0]?.revision ?? "missing";
	}

	async function grant(
		resourceId: string,
		subject: { readonly type: string; readonly id: string },
		key: string,
	): Promise<ApplyMutationRequest> {
		const occurredAt = new Date();
		return {
			tenantId: "workspace",
			resourceId,
			expectedResourceVersion: "1",
			expectedSharingRevision: await revision(resourceId),
			actor: owner,
			requiredEligibleSubjects: [owner, subject],
			idempotencyKey: key,
			idempotencyFingerprint: key,
			mutation: { kind: "grantRole", subject, role: "editor" },
			audit: {
				id: key,
				tenantId: "workspace",
				resourceType: "project",
				resourceId,
				actor: owner,
				action: "member.granted",
				subject,
				occurredAt,
				idempotencyKey: key,
			},
		};
	}

	test("reads leave out a membership the database clock has passed", async () => {
		await freshProject("expiry-read");
		await freshProject("expiry-empty");
		await seedMember("expiry-read", "member", "1 hour");
		await seedMember("expiry-read", "lapsed", "-1 second");
		await seedMember("expiry-read", "permanent", null);
		const unprojected = await adapter.readAccess({
			tenantId: "workspace",
			resourceId: "expiry-read",
			requiredEligibleSubjects: [owner],
		});
		expect(unprojected?.memberships.map(({ subject }) => subject.id)).toEqual([
			"member",
			"permanent",
		]);
		expect(unprojected?.memberships[0]?.expiresAt).toBeInstanceOf(Date);
		expect(unprojected?.memberships[1]).not.toHaveProperty("expiresAt");
		const projected = await adapter.readAccess({
			tenantId: "workspace",
			resourceId: "expiry-read",
			requiredEligibleSubjects: [lapsed],
			requestingPrincipals: [lapsed, member],
		});
		expect(projected?.memberships.map(({ subject }) => subject.id)).toEqual(["member"]);
		const batch = await adapter.readAccessBatch({
			tenantId: "workspace",
			resourceIds: ["expiry-read", "expiry-empty"],
			requiredEligibleSubjects: [lapsed],
		});
		expect(
			batch
				.map((snapshot) => [
					snapshot.resourceId,
					snapshot.memberships.map(({ subject }) => subject.id),
				])
				.sort(),
		).toEqual([
			["expiry-empty", []],
			["expiry-read", ["member", "permanent"]],
		]);
		const projectedBatch = await adapter.readAccessBatch({
			tenantId: "workspace",
			resourceIds: ["expiry-read"],
			requiredEligibleSubjects: [lapsed],
			requestingPrincipals: [lapsed],
		});
		expect(projectedBatch[0]?.memberships).toEqual([]);
	});

	test("a grant replaces a membership the database clock has passed and refuses a live one", async () => {
		await freshProject("expiry-grant");
		await seedMember("expiry-grant", "member", "1 hour");
		await seedMember("expiry-grant", "lapsed", "-1 second");
		await expect(
			adapter.applyMutation(await grant("expiry-grant", member, "live")),
		).resolves.toEqual({ status: "invalid", reason: "member_exists" });
		await expect(
			adapter.applyMutation(await grant("expiry-grant", lapsed, "lapsed")),
		).resolves.toMatchObject({ status: "applied" });
		expect(
			(
				await database.query(
					"SELECT subject_id, role, expires_at FROM project_rolebook_member WHERE resource_id = 'expiry-grant' ORDER BY subject_id",
				)
			).rows,
		).toMatchObject([
			{ subject_id: "lapsed", role: "editor", expires_at: null },
			{ subject_id: "member", role: "viewer" },
		]);
	});

	test("acceptance replaces a lapsed membership with the invitation's membership expiry", async () => {
		await freshProject("expiry-accept");
		await seedMember("expiry-accept", "lapsed", "-1 second");
		const membershipExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000);
		const issuedAt = new Date();
		const issued = await adapter.applyMutation({
			...(await grant("expiry-accept", lapsed, "issue")),
			mutation: {
				kind: "issueInvitation",
				invitation: {
					id: "invitation",
					recipient: { type: "subject", subject: lapsed },
					role: "editor",
					tokenDigest: "digest",
					expiresAt: new Date(issuedAt.getTime() + 60 * 60 * 1_000),
					createdAt: issuedAt,
					createdBy: owner,
					membershipExpiresAt,
				},
			},
		});
		expect(issued).toMatchObject({ status: "applied" });
		await expect(
			adapter.readInvitation({
				tenantId: "workspace",
				resourceId: "expiry-accept",
				invitationId: "invitation",
			}),
		).resolves.toMatchObject({ membershipExpiresAt });
		const consumed = await adapter.applyMutation({
			...(await grant("expiry-accept", lapsed, "consume")),
			actor: lapsed,
			mutation: {
				kind: "consumeInvitation",
				invitationId: "invitation",
				tokenDigest: "digest",
				recipient: { type: "subject", subject: lapsed },
				subject: lapsed,
				consumedAt: new Date(),
			},
		});
		expect(consumed).toMatchObject({ status: "applied" });
		const state = await adapter.readAccess({
			tenantId: "workspace",
			resourceId: "expiry-accept",
			requiredEligibleSubjects: [owner],
		});
		expect(state?.memberships).toMatchObject([
			{ subject: lapsed, role: "editor", expiresAt: membershipExpiresAt },
		]);
	});
});

describe("PGlite missing verified-email fence diagnosis", () => {
	async function revision(resourceId: string): Promise<string> {
		const result = await database.query<{ revision: string }>(
			"SELECT rolebook_sharing_revision::text AS revision FROM app.project WHERE workspace_id = 'workspace' AND id = $1",
			[resourceId],
		);
		return result.rows[0]?.revision ?? "missing";
	}

	async function issue(
		on: PostgresSharingAdapter,
		resourceId: string,
		key: string,
		recipient: { type: "email"; email: string } | { type: "subject"; subject: typeof member },
		extra: Record<string, unknown> = {},
		hooks?: MutationTransactionHooks,
	) {
		const occurredAt = new Date();
		const request: ApplyMutationRequest = {
			tenantId: "workspace",
			resourceId,
			expectedResourceVersion: "1",
			expectedSharingRevision: await revision(resourceId),
			actor: owner,
			requiredEligibleSubjects: [owner],
			idempotencyKey: key,
			idempotencyFingerprint: key,
			...extra,
			mutation: {
				kind: "issueInvitation",
				invitation: {
					id: key,
					recipient,
					role: "viewer",
					tokenDigest: `digest-${key}`,
					expiresAt: new Date(Date.now() + 60 * 60 * 1_000),
					createdAt: occurredAt,
					createdBy: owner,
				},
			},
			audit: {
				id: key,
				tenantId: "workspace",
				resourceType: "project",
				resourceId,
				actor: owner,
				action: "invitation.issued",
				invitationId: key,
				occurredAt,
				idempotencyKey: key,
			},
		};
		return on.applyMutation(bindMutationHooks(request, hooks));
	}

	function captureWarnings(): { warnings: string[]; restore: () => void } {
		const warnings: string[] = [];
		const original = console.warn;
		console.warn = (message: unknown) => {
			warnings.push(String(message));
		};
		return {
			warnings,
			restore: () => {
				console.warn = original;
			},
		};
	}

	test("a resource missing at the preview facts read is distinguishable from unavailable evidence", async () => {
		const facts = await adapter.readCommandPreviewFacts?.({
			tenantId: "workspace",
			resourceId: "gone",
			resourceVersion: "1",
			sharingRevision: "0",
			mutationKind: "grantRole",
		});
		expect(facts).toBeNull();
	});

	test("a hooked email issue warns only after a successful commit", async () => {
		const id = "hooked-email";
		await freshProject(id);
		const on = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: async () => true,
		});
		const send = (hooks: MutationTransactionHooks) =>
			issue(on, id, id, { type: "email", email: "member@example.test" }, {}, hooks);
		const hooks = {
			deadline: { remainingMs: () => 10000 },
			enter: async () => {},
			beforeCommit: async () => {},
		};
		const captured = captureWarnings();
		try {
			await expect(
				send({
					...hooks,
					beforeCommit: async () => {
						throw new Error("rollback");
					},
				}),
			).rejects.toThrow("rollback");
			expect(captured.warnings).toEqual([]);
			expect(await send(hooks)).toMatchObject({ status: "applied" });
			expect(await send(hooks)).toMatchObject({ status: "already_applied" });
			expect(captured.warnings).toHaveLength(1);
		} finally {
			captured.restore();
		}
	});

	test("warns once on the first fresh email issue, never for subject issues, replays, or a configured fence", async () => {
		await freshProject("email-diagnosis");
		const captured = captureWarnings();
		try {
			await expect(
				issue(adapter, "email-diagnosis", "subject-invitation", {
					type: "subject",
					subject: member,
				}),
			).resolves.toMatchObject({ status: "applied" });
			expect(captured.warnings).toEqual([]);
			await expect(
				issue(adapter, "email-diagnosis", "email-invitation", {
					type: "email",
					email: "member@example.test",
				}),
			).resolves.toMatchObject({ status: "applied" });
			expect(captured.warnings).toHaveLength(1);
			const message = captured.warnings[0] as string;
			expect(message).toContain("PostgreSQL sharing adapter");
			expect(message).toContain("lockInvitationRecipient is not configured");
			expect(message).toContain('requireCapabilities: ["emailInvitations"]');
			expect(message).not.toContain("member@example.test");
			expect(message).not.toContain("email-invitation");
			expect(message).not.toContain("digest-email-invitation");
			await expect(
				issue(adapter, "email-diagnosis", "email-invitation-2", {
					type: "email",
					email: "member@example.test",
				}),
			).resolves.toMatchObject({ status: "applied" });
			await expect(
				issue(adapter, "email-diagnosis", "email-invitation", {
					type: "email",
					email: "member@example.test",
				}),
			).resolves.toMatchObject({ status: "already_applied" });
			expect(captured.warnings).toHaveLength(1);
		} finally {
			captured.restore();
		}
		// A separately configured issuing instance with the fence stays silent.
		const fenced = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: async () => true,
			lockInvitationRecipient: async () => true,
		});
		const silent = captureWarnings();
		try {
			await expect(
				issue(fenced, "email-diagnosis", "fenced-invitation", {
					type: "email",
					email: "member@example.test",
				}),
			).resolves.toMatchObject({ status: "applied" });
			expect(silent.warnings).toEqual([]);
		} finally {
			silent.restore();
		}
	});

	test("both diagnostics latch independently, in either order", async () => {
		for (const factsFirst of [true, false]) {
			const resourceId = `email-diagnosis-order-${factsFirst}`;
			await freshProject(resourceId);
			const fresh = createPostgresSharingAdapter({
				executor,
				resource,
				lockEligibleSubjects: async () => true,
			});
			const captured = captureWarnings();
			try {
				const email = () =>
					issue(fresh, resourceId, `order-email-${factsFirst}`, {
						type: "email",
						email: "member@example.test",
					});
				const factGrant = async () => {
					const occurredAt = new Date();
					return fresh.applyMutation({
						tenantId: "workspace",
						resourceId,
						expectedResourceVersion: "1",
						expectedSharingRevision: await revision(resourceId),
						actor: owner,
						requiredEligibleSubjects: [owner, member],
						requiredAuthorizationFacts: [
							{ type: "workspace-role", tenantId: "workspace", subject: owner, values: {} },
						],
						idempotencyKey: `order-grant-${factsFirst}`,
						idempotencyFingerprint: `order-grant-${factsFirst}`,
						mutation: { kind: "grantRole", subject: member, role: "viewer" },
						audit: {
							id: `order-grant-${factsFirst}`,
							tenantId: "workspace",
							resourceType: "project",
							resourceId,
							actor: owner,
							action: "member.granted",
							subject: member,
							occurredAt,
							idempotencyKey: `order-grant-${factsFirst}`,
						},
					});
				};
				if (factsFirst) {
					await factGrant();
					await email();
				} else {
					await email();
					await factGrant();
				}
				await email();
				await factGrant();
			} finally {
				captured.restore();
			}
			expect(captured.warnings).toHaveLength(2);
			const factWarning = captured.warnings.findIndex((entry) =>
				entry.includes("revalidateAuthorizationFacts is not configured"),
			);
			const emailWarning = captured.warnings.findIndex((entry) =>
				entry.includes("lockInvitationRecipient is not configured"),
			);
			expect(factWarning).toBeGreaterThanOrEqual(0);
			expect(emailWarning).toBeGreaterThanOrEqual(0);
			expect(factsFirst ? factWarning < emailWarning : emailWarning < factWarning).toBe(true);
		}
	});
});

describe("PGlite pending invitation listing", () => {
	async function seedInvitation(
		tenantId: string,
		resourceId: string,
		invitationId: string,
		createdAt: string,
		state: "pending" | "consumed" | "revoked" = "pending",
	): Promise<void> {
		await database.query(
			`INSERT INTO project_rolebook_invitation
(tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id,
 consumed_at, consumed_by_type, consumed_by_id, revoked_at, revoked_by_type, revoked_by_id)
VALUES ($1, $2, $3, 'invitee@example.test', 'viewer', 'digest', '2020-01-01T00:00:00Z', $4::timestamptz, 'user', 'owner',
  CASE WHEN $5 = 'consumed' THEN $4::timestamptz END, CASE WHEN $5 = 'consumed' THEN 'user' END, CASE WHEN $5 = 'consumed' THEN 'invitee' END,
  CASE WHEN $5 = 'revoked' THEN $4::timestamptz END, CASE WHEN $5 = 'revoked' THEN 'user' END, CASE WHEN $5 = 'revoked' THEN 'owner' END)`,
			[tenantId, resourceId, invitationId, createdAt, state],
		);
	}

	test("bounded reads return every pending invitation or refuse the whole read", async () => {
		await withRollback(async () => {
			const key = { tenantId: "workspace", resourceId: "project" };
			const add = (i: number) =>
				seedInvitation(key.tenantId, key.resourceId, String(i), "2026-01-03T00:00:00Z");
			for (let i = 0; i < 256; i++) await add(i);
			expect(await adapter.listPendingInvitations({ ...key, bounded: true })).toHaveLength(256);
			await add(256);
			expect(await adapter.listPendingInvitations({ ...key, bounded: true })).toBeUndefined();
			expect(await adapter.listPendingInvitations(key)).toHaveLength(257);
		});
	});

	test("lists the resource's unconsumed, unrevoked invitations by creation time then ID, expired ones included", async () => {
		await withRollback(async () => {
			await seedInvitation("workspace", "project", "c-late", "2026-01-03T00:00:00Z");
			await seedInvitation("workspace", "project", "b-tied", "2026-01-02T00:00:00Z");
			await seedInvitation("workspace", "project", "a-tied", "2026-01-02T00:00:00Z");
			await seedInvitation("workspace", "project", "consumed", "2026-01-01T00:00:00Z", "consumed");
			await seedInvitation("workspace", "project", "revoked", "2026-01-01T00:00:00Z", "revoked");
			await seedInvitation("workspace", "other", "other-resource", "2026-01-01T00:00:00Z");
			await seedInvitation("elsewhere", "project", "other-tenant", "2026-01-01T00:00:00Z");
			const pending = await present(
				adapter.listPendingInvitations({
					tenantId: "workspace",
					resourceId: "project",
				}),
			);
			expect(Object.isFrozen(pending)).toBe(true);
			expect(pending.map((invitation) => invitation.id)).toEqual(["a-tied", "b-tied", "c-late"]);
			expect(pending[0]).toMatchObject({
				recipient: { type: "email", email: "invitee@example.test" },
				tokenDigest: "digest",
				expiresAt: new Date("2020-01-01T00:00:00Z"),
			});
			await expect(
				adapter.listPendingInvitations({ tenantId: "elsewhere", resourceId: "project" }),
			).resolves.toMatchObject([{ id: "other-tenant" }]);
			await expect(
				adapter.listPendingInvitations({ tenantId: "workspace", resourceId: "missing" }),
			).resolves.toEqual([]);
			// A key the columns reject names no row, so nothing reaches PostgreSQL to fail on.
			await expect(
				adapter.listPendingInvitations({ tenantId: "work\u0000space", resourceId: "project" }),
			).resolves.toEqual([]);
		});
	});

	test("throws PostgresSharingRowError when any pending row does not decode", async () => {
		await withRollback(async () => {
			await seedInvitation("workspace", "project", "valid", "2026-01-02T00:00:00Z");
			await seedInvitation("workspace", "project", "broken", "2026-01-03T00:00:00Z");
			await database.exec(
				"UPDATE project_rolebook_invitation SET role = '' WHERE invitation_id = 'broken'",
			);
			const attempt = adapter.listPendingInvitations({
				tenantId: "workspace",
				resourceId: "project",
			});
			await expect(attempt).rejects.toBeInstanceOf(PostgresSharingRowError);
			await expect(attempt).rejects.toMatchObject({
				name: "PostgresSharingRowError",
				code: "POSTGRES_SHARING_ROW_INVALID",
				table: "project_rolebook_invitation",
				reason: "a pending invitation row does not decode",
			});
			// Only the resource's own pending rows are read: another resource still lists.
			await expect(
				adapter.listPendingInvitations({ tenantId: "workspace", resourceId: "other" }),
			).resolves.toEqual([]);
		});
	});
});

describe("PGlite audit history paging", () => {
	async function seedEvent(
		eventId: string,
		occurredAt: string,
		options: {
			readonly tenantId?: string;
			readonly resourceId?: string;
			readonly action?: string;
			/** The row's incarnation; by default the key's live owner row's, as the adapter stamps. */
			readonly incarnationId?: string | null;
		} = {},
	): Promise<void> {
		await database.query(
			`INSERT INTO project_rolebook_audit
(event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key, incarnation_id)
VALUES ($1, $2, $3, 'user', 'owner', $4, 'user', 'member', $5::timestamptz, $1,
  CASE WHEN $6 THEN $7::text ELSE (SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = $2 AND resource_id = $3) END)`,
			[
				eventId,
				options.tenantId ?? "workspace",
				options.resourceId ?? "project",
				options.action ?? "member.granted",
				occurredAt,
				options.incarnationId !== undefined,
				options.incarnationId ?? null,
			],
		);
	}

	/** Walk every page at `limit`, returning the event IDs of each page in order. */
	async function walk(limit: number): Promise<string[][]> {
		const pages: string[][] = [];
		let cursor: string | undefined;
		for (;;) {
			const page = await present(
				adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "project",
					limit,
					...(cursor === undefined ? {} : { cursor }),
				}),
			);
			pages.push(page.events.map((event) => event.id));
			if (page.exhausted) {
				expect(page).not.toHaveProperty("nextCursor");
				return pages;
			}
			expect(typeof page.nextCursor).toBe("string");
			cursor = page.nextCursor;
		}
	}

	async function clearAudit(): Promise<void> {
		// `initializeResource` writes one event per resource; these cases seed their own.
		await database.exec("DELETE FROM project_rolebook_audit");
	}

	test("pages newest first by occurred_at then event ID, exact to the microsecond", async () => {
		await withRollback(async () => {
			await clearAudit();
			await seedEvent("e-1", "2026-01-01T00:00:00.000001Z");
			// Three events at one instant, and one a microsecond later that a JavaScript Date
			// cannot tell apart from them: only the database's own precision orders them.
			await seedEvent("e-2", "2026-01-01T00:00:01.000500Z");
			await seedEvent("e-4", "2026-01-01T00:00:01.000500Z");
			await seedEvent("e-3", "2026-01-01T00:00:01.000500Z");
			await seedEvent("e-5", "2026-01-01T00:00:01.000501Z");
			await seedEvent("e-6", "2026-01-02T00:00:00Z");
			await seedEvent("other", "2026-01-03T00:00:00Z", { resourceId: "other" });
			await seedEvent("tenant", "2026-01-03T00:00:00Z", { tenantId: "elsewhere" });
			expect(await walk(2)).toEqual([
				["e-6", "e-5"],
				["e-4", "e-3"],
				["e-2", "e-1"],
			]);
			expect(await walk(1)).toEqual([["e-6"], ["e-5"], ["e-4"], ["e-3"], ["e-2"], ["e-1"]]);
			expect(await walk(100)).toEqual([["e-6", "e-5", "e-4", "e-3", "e-2", "e-1"]]);
			const first = await present(
				adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "project",
					limit: 3,
				}),
			);
			expect(first.nextCursor).toBe(JSON.stringify(["2026-01-01T00:00:01.000500Z", "e-4"]));
			expect(first.events[0]).toEqual({
				id: "e-6",
				tenantId: "workspace",
				resourceType: "project",
				resourceId: "project",
				actor: owner,
				action: "member.granted",
				subject: member,
				occurredAt: new Date("2026-01-02T00:00:00Z"),
				idempotencyKey: "e-6",
			} satisfies SharingAuditEvent);
			expect(Object.isFrozen(first)).toBe(true);
			expect(Object.isFrozen(first.events)).toBe(true);
		});
	});

	test("keeps its cursor exact whatever the session's TimeZone", async () => {
		await withRollback(async () => {
			await clearAudit();
			await seedEvent("e-1", "2026-03-04T05:06:07.890123Z");
			await seedEvent("e-2", "2026-03-04T05:06:07.890124Z");
			// Drivers decode timestamps in the ISO DateStyle, so only the zone varies here; the cursor
			// is rendered in UTC either way.
			await database.exec("SET LOCAL TimeZone = 'Asia/Kolkata'");
			const first = await present(
				adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "project",
					limit: 1,
				}),
			);
			expect(first.nextCursor).toBe(JSON.stringify(["2026-03-04T05:06:07.890124Z", "e-2"]));
			const second = await present(
				adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "project",
					limit: 1,
					cursor: first.nextCursor as string,
				}),
			);
			expect(second.events.map((event) => event.id)).toEqual(["e-1"]);
			expect(second.exhausted).toBe(true);
		});
	});

	test("refuses a cursor that does not open, or that names no event of this tenant and resource", async () => {
		await withRollback(async () => {
			await clearAudit();
			await seedEvent("e-1", "2026-01-01T00:00:00Z");
			await seedEvent("e-2", "2026-01-02T00:00:00Z");
			await seedEvent("b-1", "2026-01-01T00:00:00Z", { tenantId: "elsewhere" });
			await seedEvent("b-2", "2026-01-02T00:00:00Z", { tenantId: "elsewhere" });
			const foreign = await present(
				adapter.listAuditEvents({
					tenantId: "elsewhere",
					resourceId: "project",
					limit: 1,
				}),
			);
			expect(foreign.nextCursor).toBe(JSON.stringify(["2026-01-02T00:00:00.000000Z", "b-2"]));
			const issued = (
				await present(
					adapter.listAuditEvents({ tenantId: "workspace", resourceId: "project", limit: 1 }),
				)
			).nextCursor as string;
			const malformed: readonly unknown[] = [
				42,
				null,
				"",
				"x".repeat(MAX_AUDIT_CURSOR_LENGTH + 1),
				"[",
				"{}",
				'"e-1"',
				"[]",
				'["2026-01-01T00:00:00.000000Z"]',
				'["2026-01-01T00:00:00.000000Z","e-1","extra"]',
				'[1767225600000,"e-1"]',
				'["2026-01-01 00:00:00+00","e-1"]',
				'["2026-01-01T00:00:00Z","e-1"]',
				'["2026-02-29T00:00:00.000000Z","e-1"]',
				'["2026-13-01T00:00:00.000000Z","e-1"]',
				'["2026-01-00T00:00:00.000000Z","e-1"]',
				'["2026-01-01T24:00:00.000000Z","e-1"]',
				'["2026-01-01T00:60:00.000000Z","e-1"]',
				'["2026-01-01T00:00:60.000000Z","e-1"]',
				'["0000-01-01T00:00:00.000000Z","e-1"]',
				'["2026-01-01T00:00:00.000000Z",""]',
				'["2026-01-01T00:00:00.000000Z",7]',
				'["2026-01-01T00:00:00.000000Z","e\\u0000"]',
				JSON.stringify(["2026-01-01T00:00:00.000000Z", "e".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1)]),
				// Wider than an opaque ID but within the event ID bound: it opens, and names nothing.
				JSON.stringify(["2026-01-01T00:00:00.000000Z", "e".repeat(MAX_AUDIT_EVENT_ID_LENGTH)]),
				// Well formed, but naming nothing here: another tenant's, a wrong time, an unknown ID.
				foreign.nextCursor,
				JSON.stringify(["2026-01-02T00:00:00.000001Z", "e-2"]),
				JSON.stringify(["2026-01-02T00:00:00.000000Z", "e-9"]),
			];
			for (const cursor of malformed) {
				const attempt = adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "project",
					limit: 1,
					cursor: cursor as string,
				});
				await expect(attempt).rejects.toBeInstanceOf(InvalidPostgresAuditCursorError);
				await expect(attempt).rejects.toBeInstanceOf(InvalidCursorError);
				await expect(attempt).rejects.toMatchObject({ code: "INVALID_CURSOR" });
			}
			// A leap day exists in a leap year, so its shape alone is not refused.
			await expect(
				adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "project",
					limit: 1,
					cursor: JSON.stringify(["2028-02-29T00:00:00.000000Z", "e-1"]),
				}),
			).rejects.toThrow("audit cursor does not name an event of this resource");
			// The cursor that was issued for this key still opens.
			await expect(
				adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "project",
					limit: 1,
					cursor: issued,
				}),
			).resolves.toMatchObject({ events: [{ id: "e-1" }], exhausted: true });
		});
	});

	test("refuses a limit outside 1 to MAX_AUDIT_PAGE_LIMIT", async () => {
		for (const limit of [0, -1, 101, 1.5, Number.NaN]) {
			const attempt = adapter.listAuditEvents({
				tenantId: "workspace",
				resourceId: "project",
				limit,
			});
			await expect(attempt).rejects.toBeInstanceOf(RangeError);
			await expect(attempt).rejects.not.toBeInstanceOf(InvalidCursorError);
		}
	});

	test("answers an empty exhausted page for a key no row can have, and refuses any cursor there", async () => {
		await expect(
			adapter.listAuditEvents({ tenantId: "work\u0000space", resourceId: "project", limit: 10 }),
		).resolves.toEqual({ events: [], exhausted: true });
		await expect(
			adapter.listAuditEvents({
				tenantId: "workspace",
				resourceId: "pro\u0000ject",
				limit: 10,
				cursor: JSON.stringify(["2026-01-01T00:00:00.000000Z", "e-1"]),
			}),
		).rejects.toBeInstanceOf(InvalidPostgresAuditCursorError);
	});

	test("throws PostgresSharingRowError when a row does not decode or its position cannot be issued", async () => {
		const auditTable = "project_rolebook_audit";
		for (const [eventId, action] of [
			["e-2", "bogus"],
			["e-2", "member.renamed"],
			["e".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1), "member.granted"],
		] as const) {
			await withRollback(async () => {
				await clearAudit();
				await seedEvent("e-1", "2026-01-01T00:00:00Z");
				await seedEvent(eventId, "2026-01-02T00:00:00Z", { action });
				for (const limit of [1, 10]) {
					const attempt = adapter.listAuditEvents({
						tenantId: "workspace",
						resourceId: "project",
						limit,
					});
					await expect(attempt).rejects.toBeInstanceOf(PostgresSharingRowError);
					await expect(attempt).rejects.toMatchObject({
						table: auditTable,
						reason: "an audit row does not decode",
					});
				}
			});
		}
		await withRollback(async () => {
			await clearAudit();
			await seedEvent("e-1", "2026-01-01T00:00:00Z");
			// The widest event ID a row may hold decodes, and a cursor can carry it.
			const widest = "w".repeat(MAX_AUDIT_EVENT_ID_LENGTH);
			await seedEvent(widest, "2026-01-02T00:00:00Z");
			const first = await present(
				adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "project",
					limit: 1,
				}),
			);
			expect(first).toMatchObject({ events: [{ id: widest }], exhausted: false });
			await expect(
				adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "project",
					limit: 1,
					cursor: first.nextCursor as string,
				}),
			).resolves.toMatchObject({ events: [{ id: "e-1" }], exhausted: true });
		});
		await withRollback(async () => {
			await clearAudit();
			await seedEvent("e-1", "2026-01-01T00:00:00Z");
			// A valid event ID whose JSON encoding exceeds MAX_AUDIT_CURSOR_LENGTH cannot be the
			// position a next page starts after, so the page is refused rather than cut short.
			await seedEvent("\u0001".repeat(128), "2026-01-02T00:00:00Z");
			const attempt = adapter.listAuditEvents({
				tenantId: "workspace",
				resourceId: "project",
				limit: 1,
			});
			await expect(attempt).rejects.toBeInstanceOf(PostgresSharingRowError);
			await expect(attempt).rejects.toMatchObject({
				table: auditTable,
				reason: `the position after the page's last event cannot be issued as a cursor of at most ${MAX_AUDIT_CURSOR_LENGTH} characters`,
			});
			// The same row as the last of an exhausted page needs no cursor and is listed.
			await expect(
				adapter.listAuditEvents({ tenantId: "workspace", resourceId: "project", limit: 2 }),
			).resolves.toMatchObject({ exhausted: true, events: [{ id: "\u0001".repeat(128) }, {}] });
		});
	});

	test("lists only rows stamped with the live owner's incarnation, whatever their times", async () => {
		await withRollback(async () => {
			await clearAudit();
			const live = (
				await database.query<{ incarnation_id: string }>(
					"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = 'workspace' AND resource_id = 'project'",
				)
			).rows[0]?.incarnation_id as string;
			expect(live).toMatch(/^[0-9a-f-]{36}$/);
			await seedEvent("a-earlier", "2026-01-01T00:00:00Z", { incarnationId: "earlier" });
			// An earlier incarnation's event written by a clock running ahead is still not listed.
			await seedEvent("a-earlier-skewed", "2026-09-01T00:00:00Z", { incarnationId: "earlier" });
			await seedEvent("a-legacy", "2026-01-02T00:00:00Z", { incarnationId: null });
			await seedEvent("b-live-1", "2026-01-03T00:00:00Z");
			// The live incarnation's event written by a clock running behind is listed in time order.
			await seedEvent("b-live-skewed", "2025-06-01T00:00:00Z");
			// Same instant as an earlier incarnation's event: only the stamp decides.
			await seedEvent("b-live-tied", "2026-01-01T00:00:00Z");
			expect(await walk(100)).toEqual([["b-live-1", "b-live-tied", "b-live-skewed"]]);
			expect(await walk(1)).toEqual([["b-live-1"], ["b-live-tied"], ["b-live-skewed"]]);
			// A cursor naming a row of another incarnation, or an unstamped one, is refused.
			for (const cursor of [
				JSON.stringify(["2026-01-01T00:00:00.000000Z", "a-earlier"]),
				JSON.stringify(["2026-09-01T00:00:00.000000Z", "a-earlier-skewed"]),
				JSON.stringify(["2026-01-02T00:00:00.000000Z", "a-legacy"]),
			]) {
				const attempt = adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "project",
					limit: 10,
					cursor,
				});
				await expect(attempt).rejects.toBeInstanceOf(InvalidPostgresAuditCursorError);
				await expect(attempt).rejects.toMatchObject({ code: "INVALID_CURSOR" });
			}
			// A key with no owner row lists nothing, even rows stamped for it, and anchors no cursor.
			await seedEvent("c-ownerless", "2026-01-01T00:00:00Z", {
				resourceId: "ownerless",
				incarnationId: live,
			});
			await expect(
				adapter.listAuditEvents({ tenantId: "workspace", resourceId: "ownerless", limit: 10 }),
			).resolves.toEqual({ events: [], exhausted: true });
			await expect(
				adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "ownerless",
					limit: 10,
					cursor: JSON.stringify(["2026-01-01T00:00:00.000000Z", "c-ownerless"]),
				}),
			).rejects.toThrow("audit cursor does not name an event of this resource");
		});
	});

	test("orders and compares tied event IDs in code-unit order whatever the column collation", async () => {
		await withRollback(async () => {
			await clearAudit();
			// The ICU root collation sorts "_" < "a" < "b" < "B"; code-unit order is "B" < "_" < "a" < "b".
			await database.exec(
				'ALTER TABLE project_rolebook_audit ALTER COLUMN event_id TYPE text COLLATE "und-x-icu"',
			);
			for (const id of ["a", "B", "b", "_"]) await seedEvent(id, "2026-01-01T00:00:00Z");
			// The column's own order differs, so only COLLATE "C" in the query gives the one below.
			expect(
				(
					await database.query<{ id: string }>(
						"SELECT event_id AS id FROM project_rolebook_audit ORDER BY event_id DESC",
					)
				).rows.map((row) => row.id),
			).toEqual(["B", "b", "a", "_"]);
			expect(await walk(100)).toEqual([["b", "a", "_", "B"]]);
			expect(await walk(1)).toEqual([["b"], ["a"], ["_"], ["B"]]);
		});
	});

	test("reads back the events the adapter's own mutations commit", async () => {
		await freshProject("audited");
		{
			await expect(
				adapter.applyMutation({
					tenantId: "workspace",
					resourceId: "audited",
					expectedResourceVersion: "1",
					expectedSharingRevision: "0",
					actor: owner,
					requiredEligibleSubjects: [owner, member],
					idempotencyKey: "grant-other",
					idempotencyFingerprint: "grant-other",
					mutation: { kind: "grantRole", subject: member, role: "viewer" },
					audit: {
						id: "grant-other",
						tenantId: "workspace",
						resourceType: "project",
						resourceId: "audited",
						actor: owner,
						action: "member.granted",
						subject: member,
						occurredAt: new Date("2026-02-01T00:00:00.000Z"),
						idempotencyKey: "grant-other",
					},
				}),
			).resolves.toMatchObject({ status: "applied" });
			const page = await present(
				adapter.listAuditEvents({
					tenantId: "workspace",
					resourceId: "audited",
					limit: 10,
				}),
			);
			expect(page.exhausted).toBe(true);
			expect(page.events.map((event) => event.action)).toEqual([
				"member.granted",
				"resource.initialized",
			]);
			expect(page.events[0]).toMatchObject({ id: "grant-other", subject: member });
		}
	});
});

describe("PGlite lifecycle event IDs and re-created resources", () => {
	const at = (day: number) => new Date(`2026-05-${String(day).padStart(2, "0")}T00:00:00.000Z`);
	const longKey = "k".repeat(200);
	const hashed = createHash("sha256").update(longKey, "utf8").digest("hex");

	async function history(resourceId: string): Promise<readonly SharingAuditEvent[]> {
		const page = await present(
			adapter.listAuditEvents({ tenantId: "workspace", resourceId, limit: 100 }),
		);
		expect(page.exhausted).toBe(true);
		return page.events;
	}

	test("bounds a long lifecycle key's event ID by its digest, and lists only the re-created resource", async () => {
		await freshProject("reborn");
		const before = await present(
			adapter.listAuditEvents({
				tenantId: "workspace",
				resourceId: "reborn",
				limit: 1,
			}),
		);
		const deleted = await adapter.withLifecycleTransaction((transaction) =>
			adapter.resourceDeletedInTransaction(transaction, {
				tenantId: "workspace",
				resourceId: "reborn",
				expectedResourceVersion: "1",
				expectedSharingRevision: "0",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: longKey,
				idempotencyFingerprint: "delete-reborn",
				occurredAt: at(1),
				deleteResource: async (current) => {
					const result = await current.query(
						"DELETE FROM app.project WHERE workspace_id = 'workspace' AND id = 'reborn' AND version = '1'",
					);
					return result.rowCount === 1 ? "applied" : "conflict";
				},
			}),
		);
		expect(deleted).toBe("applied");
		const stored = await database.query<{ event_id: string }>(
			"SELECT event_id FROM project_rolebook_audit WHERE resource_id = 'reborn' AND action = 'resource.deleted'",
		);
		expect(stored.rows).toEqual([{ event_id: `resource.deleted:${hashed}` }]);
		// The deleted resource's history stays in storage but is no longer listed.
		expect(await history("reborn")).toEqual([]);

		await database.query("INSERT INTO app.project VALUES ('workspace', 'reborn', '1')");
		await expect(
			adapter.initializeResource({
				tenantId: "workspace",
				resourceId: "reborn",
				owner,
				actor: owner,
				occurredAt: at(2),
			}),
		).resolves.toBe("applied");
		const reborn = await history("reborn");
		expect(reborn.map((event) => event.action)).toEqual(["resource.initialized"]);
		expect(reborn[0]?.occurredAt).toEqual(at(2));
		await expect(
			adapter.listAuditEvents({
				tenantId: "workspace",
				resourceId: "reborn",
				limit: 1,
				cursor: before.nextCursor ?? JSON.stringify(["2026-01-01T00:00:00.000000Z", "x"]),
			}),
		).rejects.toBeInstanceOf(InvalidPostgresAuditCursorError);

		const state = await adapter.readAccess({
			tenantId: "workspace",
			resourceId: "reborn",
			requiredEligibleSubjects: [owner],
		});
		const moved = await adapter.withLifecycleTransaction((transaction) =>
			adapter.resourceMovedInTransaction(transaction, {
				fromTenantId: "workspace",
				toTenantId: "workspace",
				resourceId: "reborn",
				expectedResourceVersion: "1",
				expectedSharingRevision: state?.sharingRevision as string,
				resultingResourceVersion: "2",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: longKey,
				idempotencyFingerprint: "move-reborn",
				occurredAt: at(3),
				moveResource: async (current) => {
					const result = await current.query(
						"UPDATE app.project SET version = '2' WHERE workspace_id = 'workspace' AND id = 'reborn' AND version = '1'",
					);
					return result.rowCount === 1 ? "applied" : "conflict";
				},
			}),
		);
		expect(moved).toBe("applied");
		// A same-tenant move keeps the resource live: its event is listed, and bounds nothing.
		expect(await history("reborn")).toMatchObject([
			{ id: `resource.moved:${hashed}`, action: "resource.moved", idempotencyKey: longKey },
			{ action: "resource.initialized" },
		]);
	});

	/** Create the application row and initialize sharing for it at `occurredAt`. */
	async function create(tenantId: string, resourceId: string, occurredAt: Date): Promise<void> {
		await database.query("INSERT INTO app.project VALUES ($1, $2, '1')", [tenantId, resourceId]);
		await expect(
			adapter.initializeResource({ tenantId, resourceId, owner, actor: owner, occurredAt }),
		).resolves.toBe("applied");
	}

	async function current(tenantId: string, resourceId: string) {
		const state = await adapter.readAccess({
			tenantId,
			resourceId,
			requiredEligibleSubjects: [owner],
		});
		if (!state) throw new Error(`${tenantId}/${resourceId} is not readable`);
		return state;
	}

	/** Grant `subject` through the adapter, the event written with `occurredAt` and `eventId`. */
	async function grant(
		tenantId: string,
		resourceId: string,
		subject: { readonly type: string; readonly id: string },
		eventId: string,
		occurredAt: Date,
	): Promise<void> {
		const state = await current(tenantId, resourceId);
		await expect(
			adapter.applyMutation({
				tenantId,
				resourceId,
				expectedResourceVersion: state.resourceVersion,
				expectedSharingRevision: state.sharingRevision,
				actor: owner,
				requiredEligibleSubjects: [owner, subject],
				idempotencyKey: eventId,
				idempotencyFingerprint: eventId,
				mutation: { kind: "grantRole", subject, role: "viewer" },
				audit: {
					id: eventId,
					tenantId,
					resourceType: "project",
					resourceId,
					actor: owner,
					action: "member.granted",
					subject,
					occurredAt,
					idempotencyKey: eventId,
				},
			}),
		).resolves.toMatchObject({ status: "applied" });
	}

	async function remove(
		tenantId: string,
		resourceId: string,
		key: string,
		occurredAt: Date,
	): Promise<void> {
		const state = await current(tenantId, resourceId);
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceDeletedInTransaction(transaction, {
					tenantId,
					resourceId,
					expectedResourceVersion: state.resourceVersion,
					expectedSharingRevision: state.sharingRevision,
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: key,
					idempotencyFingerprint: key,
					occurredAt,
					deleteResource: async (inner) => {
						const result = await inner.query(
							"DELETE FROM app.project WHERE workspace_id = $1 AND id = $2",
							[tenantId, resourceId],
						);
						return result.rowCount === 1 ? "applied" : "conflict";
					},
				}),
			),
		).resolves.toBe("applied");
	}

	async function move(
		fromTenantId: string,
		toTenantId: string,
		resourceId: string,
		key: string,
		occurredAt: Date,
	): Promise<void> {
		const state = await current(fromTenantId, resourceId);
		const next = String(Number(state.resourceVersion) + 1);
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceMovedInTransaction(transaction, {
					fromTenantId,
					toTenantId,
					resourceId,
					expectedResourceVersion: state.resourceVersion,
					expectedSharingRevision: state.sharingRevision,
					resultingResourceVersion: next,
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: key,
					idempotencyFingerprint: key,
					occurredAt,
					moveResource: async (inner) => {
						const result = await inner.query(
							"UPDATE app.project SET workspace_id = $3, version = $4 WHERE workspace_id = $1 AND id = $2",
							[fromTenantId, resourceId, toTenantId, next],
						);
						return result.rowCount === 1 ? "applied" : "conflict";
					},
				}),
			),
		).resolves.toBe("applied");
	}

	async function listed(tenantId: string, resourceId: string): Promise<string[]> {
		const page = await present(adapter.listAuditEvents({ tenantId, resourceId, limit: 100 }));
		expect(page.exhausted).toBe(true);
		return page.events.map((event) =>
			event.action === "resource.initialized" ? "init" : event.id,
		);
	}

	test("deletes and re-creates at one instant: only the new resource's events list", async () => {
		const instant = at(10);
		await create("workspace", "same-instant", instant);
		await grant("workspace", "same-instant", member, "same-instant-old", instant);
		const stale = await present(
			adapter.listAuditEvents({
				tenantId: "workspace",
				resourceId: "same-instant",
				limit: 1,
			}),
		);
		expect(stale.exhausted).toBe(false);
		await remove("workspace", "same-instant", "same-instant-delete", instant);
		expect(await listed("workspace", "same-instant")).toEqual([]);
		await create("workspace", "same-instant", instant);
		await grant("workspace", "same-instant", lapsed, "same-instant-new", instant);
		expect(await listed("workspace", "same-instant")).toEqual(["same-instant-new", "init"]);
		// A cursor taken in the deleted incarnation names an event that is still stored, at the
		// same instant, and is still refused.
		await expect(
			adapter.listAuditEvents({
				tenantId: "workspace",
				resourceId: "same-instant",
				limit: 1,
				cursor: stale.nextCursor as string,
			}),
		).rejects.toBeInstanceOf(InvalidPostgresAuditCursorError);
		const stamps = await database.query<{ event_id: string; incarnation_id: string }>(
			"SELECT event_id, incarnation_id FROM project_rolebook_audit WHERE resource_id = 'same-instant' AND action <> 'resource.initialized' ORDER BY event_id",
		);
		const byId = Object.fromEntries(stamps.rows.map((row) => [row.event_id, row.incarnation_id]));
		// The deletion carries the removed owner row's identifier, like the events before it.
		expect(byId["resource.deleted:same-instant-delete"]).toBe(byId["same-instant-old"]);
		expect(byId["same-instant-new"]).not.toBe(byId["same-instant-old"]);
	});

	test("ignores clock skew: the incarnation, not the time, decides what lists", async () => {
		await create("workspace", "skewed", at(10));
		// An instance whose clock runs ahead writes into the first incarnation after the re-creation instant.
		await grant("workspace", "skewed", member, "skewed-ahead", at(20));
		await remove("workspace", "skewed", "skewed-delete", at(11));
		await create("workspace", "skewed", at(12));
		// An instance whose clock runs behind writes into the new incarnation before its creation.
		await grant("workspace", "skewed", lapsed, "skewed-behind", at(1));
		expect(await listed("workspace", "skewed")).toEqual(["init", "skewed-behind"]);
	});

	test("moves away and re-creates: neither key shows the other resource's history", async () => {
		await create("workspace", "travelled", at(10));
		await grant("workspace", "travelled", member, "travelled-before", at(11));
		await move("workspace", "elsewhere", "travelled", "travelled-move", at(12));
		// The moved resource keeps its incarnation at the destination and lists its new events there.
		await grant("elsewhere", "travelled", lapsed, "travelled-after", at(13));
		expect(await listed("elsewhere", "travelled")).toEqual(["travelled-after"]);
		// The source key has no owner until it is re-created, then only the new resource lists.
		expect(await listed("workspace", "travelled")).toEqual([]);
		await create("workspace", "travelled", at(14));
		expect(await listed("workspace", "travelled")).toEqual(["init"]);
		const owners = await database.query<{ tenant_id: string; incarnation_id: string }>(
			"SELECT tenant_id, incarnation_id FROM project_rolebook_owner WHERE resource_id = 'travelled' ORDER BY tenant_id",
		);
		const moved = await database.query<{ incarnation_id: string }>(
			"SELECT incarnation_id FROM project_rolebook_audit WHERE event_id = 'resource.moved:travelled-move'",
		);
		expect(moved.rows[0]?.incarnation_id).toBe(owners.rows[0]?.incarnation_id);
		expect(owners.rows[0]?.tenant_id).toBe("elsewhere");
		expect(owners.rows[1]?.incarnation_id).not.toBe(owners.rows[0]?.incarnation_id);
	});

	test("moves in over an earlier occupant that moved away: its history stays hidden", async () => {
		// The earlier occupant of elsewhere/occupied never wrote a deletion there.
		await create("elsewhere", "occupied", at(10));
		await grant("elsewhere", "occupied", member, "occupant-grant", at(11));
		await move("elsewhere", "third", "occupied", "occupant-move", at(12));
		await create("workspace", "occupied", at(13));
		await move("workspace", "elsewhere", "occupied", "arrival-move", at(14));
		expect(await listed("elsewhere", "occupied")).toEqual([]);
		await grant("elsewhere", "occupied", lapsed, "arrival-grant", at(15));
		expect(await listed("elsewhere", "occupied")).toEqual(["arrival-grant"]);
		await expect(
			adapter.listAuditEvents({
				tenantId: "elsewhere",
				resourceId: "occupied",
				limit: 1,
				cursor: JSON.stringify(["2026-05-11T00:00:00.000000Z", "occupant-grant"]),
			}),
		).rejects.toBeInstanceOf(InvalidPostgresAuditCursorError);
		expect(await listed("third", "occupied")).toEqual([]);
	});

	test("keeps the incarnation across an ownership transfer", async () => {
		await create("workspace", "handed-over", at(10));
		await grant("workspace", "handed-over", member, "handed-over-grant", at(11));
		const state = await current("workspace", "handed-over");
		await expect(
			adapter.applyMutation({
				tenantId: "workspace",
				resourceId: "handed-over",
				expectedResourceVersion: state.resourceVersion,
				expectedSharingRevision: state.sharingRevision,
				actor: owner,
				requiredEligibleSubjects: [owner, member],
				idempotencyKey: "handed-over-transfer",
				idempotencyFingerprint: "handed-over-transfer",
				mutation: { kind: "transferOwnership", to: member, formerOwnerRole: "editor" },
				audit: {
					id: "handed-over-transfer",
					tenantId: "workspace",
					resourceType: "project",
					resourceId: "handed-over",
					actor: owner,
					action: "ownership.transferred",
					subject: member,
					occurredAt: at(12),
					idempotencyKey: "handed-over-transfer",
				},
			}),
		).resolves.toMatchObject({ status: "applied" });
		expect(await listed("workspace", "handed-over")).toEqual([
			"handed-over-transfer",
			"handed-over-grant",
			"init",
		]);
	});

	test("refuses an audit event ID outside 1 to MAX_AUDIT_EVENT_ID_LENGTH at write time", async () => {
		await create("workspace", "bounded", at(10));
		// Short enough, but its JSON-escaped cursor would not fit: refused like an over-long one.
		for (const id of ["", "e".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1), 7, "\u0001".repeat(120)]) {
			const state = await current("workspace", "bounded");
			const attempt = adapter.applyMutation({
				tenantId: "workspace",
				resourceId: "bounded",
				expectedResourceVersion: state.resourceVersion,
				expectedSharingRevision: state.sharingRevision,
				actor: owner,
				requiredEligibleSubjects: [owner, member],
				idempotencyKey: "bounded-grant",
				idempotencyFingerprint: "bounded-grant",
				mutation: { kind: "grantRole", subject: member, role: "viewer" },
				audit: {
					id: id as string,
					tenantId: "workspace",
					resourceType: "project",
					resourceId: "bounded",
					actor: owner,
					action: "member.granted",
					subject: member,
					occurredAt: at(11),
					idempotencyKey: "bounded-grant",
				},
			});
			await expect(attempt).rejects.toBeInstanceOf(RangeError);
			await expect(attempt).rejects.toThrow(
				`audit event id must be a string of 1 to ${MAX_AUDIT_EVENT_ID_LENGTH} characters`,
			);
		}
		// Nothing of the refused mutations was written; the widest ID is accepted.
		await expect(current("workspace", "bounded")).resolves.toMatchObject({ memberships: [] });
		await grant("workspace", "bounded", member, "w".repeat(MAX_AUDIT_EVENT_ID_LENGTH), at(12));
		expect(await listed("workspace", "bounded")).toEqual([
			"w".repeat(MAX_AUDIT_EVENT_ID_LENGTH),
			"init",
		]);
	});

	test("carries the owner's incarnation in snapshots and answers list reads only for it", async () => {
		await create("workspace", "pinned", at(10));
		await grant("workspace", "pinned", member, "pinned-grant", at(11));
		await database.query(
			`INSERT INTO project_rolebook_invitation
(tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES ('workspace', 'pinned', 'pinned-invitation', 'invitee@example.test', 'viewer', 'digest', '2030-01-01T00:00:00Z', '2026-05-11T00:00:00Z', 'user', 'owner')`,
		);
		const first = await current("workspace", "pinned");
		const stored = (
			await database.query<{ incarnation_id: string }>(
				"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = 'workspace' AND resource_id = 'pinned'",
			)
		).rows[0]?.incarnation_id;
		expect(first.incarnationId).toBe(stored as string);
		const batch = await adapter.readAccessBatch({
			tenantId: "workspace",
			resourceIds: ["pinned", "project"],
			requiredEligibleSubjects: [owner],
		});
		expect(batch.find((snapshot) => snapshot.resourceId === "pinned")?.incarnationId).toBe(
			first.incarnationId as string,
		);
		expect(batch.find((snapshot) => snapshot.resourceId === "project")?.incarnationId).toMatch(
			/^[0-9a-f-]{36}$/,
		);
		const incarnationId = first.incarnationId as string;
		const key = { tenantId: "workspace", resourceId: "pinned" };
		await expect(
			adapter.listAuditEvents({ ...key, limit: 100, incarnationId }),
		).resolves.toMatchObject({ events: [{ id: "pinned-grant" }, {}], exhausted: true });
		await expect(adapter.listPendingInvitations({ ...key, incarnationId })).resolves.toMatchObject([
			{ id: "pinned-invitation" },
		]);
		const kept = (await present(adapter.listAuditEvents({ ...key, limit: 1, incarnationId }))) as {
			readonly nextCursor: string;
		};
		// A stale or foreign identifier answers undefined, cursor or not.
		for (const stale of ["another", ""]) {
			await expect(
				adapter.listAuditEvents({ ...key, limit: 100, incarnationId: stale }),
			).resolves.toBeUndefined();
			await expect(
				adapter.listAuditEvents({
					...key,
					limit: 1,
					cursor: kept.nextCursor,
					incarnationId: stale,
				}),
			).resolves.toBeUndefined();
			await expect(
				adapter.listPendingInvitations({ ...key, incarnationId: stale }),
			).resolves.toBeUndefined();
		}

		// The identifier survives an ownership transfer.
		await expect(
			adapter.applyMutation({
				tenantId: "workspace",
				resourceId: "pinned",
				expectedResourceVersion: first.resourceVersion,
				expectedSharingRevision: first.sharingRevision,
				actor: owner,
				requiredEligibleSubjects: [owner, member],
				idempotencyKey: "pinned-transfer",
				idempotencyFingerprint: "pinned-transfer",
				mutation: { kind: "transferOwnership", to: member, formerOwnerRole: "editor" },
				audit: {
					id: "pinned-transfer",
					tenantId: "workspace",
					resourceType: "project",
					resourceId: "pinned",
					actor: owner,
					action: "ownership.transferred",
					subject: member,
					occurredAt: at(12),
					idempotencyKey: "pinned-transfer",
				},
			}),
		).resolves.toMatchObject({ status: "applied" });
		const transferred = await adapter.readAccess({
			...key,
			requiredEligibleSubjects: [member],
		});
		expect(transferred?.incarnationId).toBe(incarnationId);

		// A deletion leaves no live owner: the old identifier answers undefined, without one the
		// list is empty, and a key the columns reject has no incarnation either.
		await database.query(
			"DELETE FROM project_rolebook_owner WHERE tenant_id = 'workspace' AND resource_id = 'pinned'",
		);
		await expect(
			adapter.listAuditEvents({ ...key, limit: 100, incarnationId }),
		).resolves.toBeUndefined();
		await expect(
			adapter.listPendingInvitations({ ...key, incarnationId }),
		).resolves.toBeUndefined();
		await expect(adapter.listAuditEvents({ ...key, limit: 100 })).resolves.toEqual({
			events: [],
			exhausted: true,
		});
		await expect(adapter.listPendingInvitations(key)).resolves.toMatchObject([
			{ id: "pinned-invitation" },
		]);
		const rejected = { tenantId: "work\u0000space", resourceId: "pinned", incarnationId };
		await expect(adapter.listAuditEvents({ ...rejected, limit: 10 })).resolves.toBeUndefined();
		await expect(adapter.listPendingInvitations(rejected)).resolves.toBeUndefined();

		// A re-created resource gets a new identifier; a cursor from the old one is still refused
		// when the caller names the live incarnation.
		await database.query(
			"DELETE FROM app.project WHERE workspace_id = 'workspace' AND id = 'pinned'",
		);
		await create("workspace", "pinned", at(13));
		const recreated = await current("workspace", "pinned");
		expect(recreated.incarnationId).not.toBe(incarnationId);
		await expect(
			adapter.listAuditEvents({
				...key,
				limit: 1,
				cursor: kept.nextCursor,
				incarnationId: recreated.incarnationId as string,
			}),
		).rejects.toBeInstanceOf(InvalidPostgresAuditCursorError);
	});

	test("refuses a cross-tenant move whose callback writes a destination owner of another incarnation", async () => {
		await create("workspace", "usurped", at(10));
		const state = await current("workspace", "usurped");
		const attempt = adapter.withLifecycleTransaction((transaction) =>
			adapter.resourceMovedInTransaction(transaction, {
				fromTenantId: "workspace",
				toTenantId: "elsewhere",
				resourceId: "usurped",
				expectedResourceVersion: state.resourceVersion,
				expectedSharingRevision: state.sharingRevision,
				resultingResourceVersion: "2",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: "usurped-move",
				idempotencyFingerprint: "usurped-move",
				occurredAt: at(11),
				moveResource: async (inner) => {
					await inner.query(
						"UPDATE app.project SET workspace_id = 'elsewhere', version = '2' WHERE workspace_id = 'workspace' AND id = 'usurped'",
					);
					// What an older instance's move does: re-insert the owner without its identifier.
					await inner.query(
						"INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES ('elsewhere', 'usurped', $1, $2, now(), $1, $2)",
						[owner.type, owner.id],
					);
					return "applied";
				},
			}),
		);
		await expect(attempt).rejects.toBeInstanceOf(PostgresLifecycleConflictError);
		await expect(attempt).rejects.toThrow("did not preserve the retained owner");
		// Nothing moved.
		await expect(current("workspace", "usurped")).resolves.toMatchObject({
			incarnationId: state.incarnationId,
		});
	});

	test("keeps a short lifecycle key's event ID as prefix and key unless it looks like a digest", () => {
		expect(lifecycleEventId("resource.deleted", "delete-1")).toBe("resource.deleted:delete-1");
		expect(lifecycleEventId("resource.moved", "move-1")).toBe("resource.moved:move-1");
		// The longest ID that still fits is kept; one unit more switches to the digest.
		const fits = "f".repeat(MAX_OPAQUE_ID_LENGTH - "resource.moved:".length);
		expect(lifecycleEventId("resource.moved", fits)).toBe(`resource.moved:${fits}`);
		expect(lifecycleEventId("resource.moved", `${fits}f`)).toBe(
			`resource.moved:${createHash("sha256").update(`${fits}f`, "utf8").digest("hex")}`,
		);
		expect(lifecycleEventId("resource.deleted", longKey)).toBe(`resource.deleted:${hashed}`);
		expect(lifecycleEventId("resource.deleted", longKey)).toHaveLength(
			"resource.deleted:".length + 64,
		);
		// A key already in the digest form is digested too, so it cannot pose as a long key's ID.
		expect(lifecycleEventId("resource.deleted", hashed)).toBe(
			`resource.deleted:${createHash("sha256").update(hashed, "utf8").digest("hex")}`,
		);
		// A readable form whose JSON encoding would not fit a cursor is digested too.
		const control = "\u0001".repeat(100);
		expect(lifecycleEventId("resource.moved", control)).toBe(
			`resource.moved:${createHash("sha256").update(control, "utf8").digest("hex")}`,
		);
		for (const nearDigest of [
			hashed.toUpperCase(),
			hashed.slice(1),
			`${hashed}0`,
			`${hashed.slice(1)}g`,
		])
			expect(lifecycleEventId("resource.moved", nearDigest)).toBe(`resource.moved:${nearDigest}`);
	});
});

describe("PGlite list reads echo the caller's uuid spelling", () => {
	const tenantId = "6f0c1f9e-0000-4000-8000-0000000000ab";
	const resourceId = "6f0c1f9e-0000-4000-8000-0000000000cd";
	const upperTenant = tenantId.toUpperCase();
	const upperResource = resourceId.toUpperCase();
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
			trustedResource({ type: "doc", id: String(row.id) }),
	} as const;

	test("answers every read alike for an uppercase tenant and resource uuid", async () => {
		const db = new PGlite();
		try {
			await db.exec(`CREATE SCHEMA app;
CREATE TABLE app.doc (workspace_id uuid NOT NULL, id uuid NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));`);
			for (const migration of createResourceSharingMigrations(uuidResource))
				await db.exec(migration.sql);
			await db.query("INSERT INTO app.doc VALUES ($1, $2, '1')", [tenantId, resourceId]);
			const uuidAdapter = createPostgresSharingAdapter({
				executor: pgliteExecutor(db),
				resource: uuidResource,
				lockEligibleSubjects: async () => true,
			});
			const clock = { now: () => new Date("2026-06-01T00:00:00.000Z") };
			await expect(
				uuidAdapter.initializeResource({
					tenantId,
					resourceId,
					owner,
					actor: owner,
					occurredAt: clock.now(),
				}),
			).resolves.toBe("applied");
			await db.query(
				`INSERT INTO doc_rolebook_invitation
(tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id)
VALUES ($1, $2, 'invitation-1', 'invitee@example.test', 'viewer', 'digest', '2027-01-01T00:00:00Z', '2026-06-01T00:00:00Z', 'user', 'owner')`,
				[tenantId, resourceId],
			);

			// Adapter level: the list reads carry the caller's spelling, not the column's.
			const page = await present(
				uuidAdapter.listAuditEvents({
					tenantId: upperTenant,
					resourceId: upperResource,
					limit: 10,
				}),
			);
			expect(page.events).toMatchObject([
				{ action: "resource.initialized", tenantId: upperTenant, resourceId: upperResource },
			]);
			await expect(
				uuidAdapter.listAuditEvents({ tenantId, resourceId, limit: 10 }),
			).resolves.toMatchObject({ events: [{ tenantId, resourceId }] });
			await expect(
				uuidAdapter.listPendingInvitations({ tenantId: upperTenant, resourceId: upperResource }),
			).resolves.toMatchObject([{ id: "invitation-1" }]);

			// Module level: every read succeeds alike under either tenant spelling. The resource ID
			// keeps its canonical spelling here, because the application's `resourceFromRow` returns
			// the row's and the module requires the resource it reads to be the one requested.
			const sharing = createSharing({
				definition: defineSharing({
					policy: definePolicy({
						resources: { doc: { actions: ["read", "manage_members", "manage_invitations"] } },
						roles: {
							doc_owner: {
								scope: "doc",
								rules: [
									{ effect: "allow", permission: "doc:read" },
									{ effect: "allow", permission: "doc:manage_members" },
									{ effect: "allow", permission: "doc:manage_invitations" },
								],
							},
							doc_viewer: {
								scope: "doc",
								rules: [{ effect: "allow", permission: "doc:read" }],
							},
						},
					}),
					resources: {
						doc: {
							memberRoles: { viewer: "doc_viewer" },
							ownershipRole: "doc_owner",
							actions: {
								read: "doc:read",
								manage_members: "doc:manage_members",
								manage_invitations: "doc:manage_invitations",
							},
							management: {
								members: "doc:manage_members",
								invitations: "doc:manage_invitations",
								ownership: "doc:manage_members",
							},
							adapter: uuidAdapter,
						},
					},
				}),
				identity: {
					async resolvePrincipal(input) {
						return Object.freeze({
							eligible: true,
							subject: input.subject as Subject,
							tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
							assignments: Object.freeze([]),
						});
					},
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
				clock,
				ids: { next: () => "unused" },
			});
			for (const [tenant, id] of [
				[tenantId, resourceId],
				[upperTenant, resourceId],
			] as const) {
				const scoped = sharing.forTenant({ tenantId: tenant, actor: owner });
				const doc = { type: "doc" as const, id };
				await expect(scoped.authorize({ resource: doc, action: "read" })).resolves.toMatchObject({
					allowed: true,
				});
				await expect(scoped.permissions({ resource: doc })).resolves.toMatchObject({
					ok: true,
					permissions: { allowed: { read: true, manage_members: true } },
				});
				await expect(scoped.describeAccess({ resource: doc })).resolves.toMatchObject({
					ok: true,
					access: { owner: { subject: owner }, invitations: [{ id: "invitation-1" }] },
				});
				const audit = await scoped.auditHistory({ resource: doc, limit: 10 });
				expect(audit).toMatchObject({
					ok: true,
					page: {
						events: [{ action: "resource.initialized", tenantId: tenant, resourceId: id }],
						exhausted: true,
					},
				});
			}
		} finally {
			await db.close();
		}
	});
});
