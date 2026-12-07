import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import type { ResourceRef } from "@rolebook/core";
import {
	type ApplyMutationRequest,
	InvalidCursorError,
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_AUDIT_EVENT_ID_LENGTH,
	MAX_AUDIT_PAGE_LIMIT,
	MAX_OPAQUE_ID_LENGTH,
} from "@rolebook/sharing";
import { sharingAdapterContractSubjects } from "@rolebook/sharing-testkit";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	InvalidSqliteAuditCursorError,
	type ParameterizedSqliteExecutor,
	type SqliteSharingAdapter,
	SqliteSharingRowError,
	type SqlRow,
	type SqlValue,
	withImmediateTransaction,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { lifecycleEventId } from "../src/lifecycle.js";
import {
	APPLICATION_SCHEMA,
	ContractClock,
	contractSharing,
	contractTenant,
	memoryDatabase,
	resource,
	temporaryDirectory,
} from "./support.js";

/*
 * Time-limited memberships, pending invitations, and audit history against a real database:
 * the expiry clock rule, the replace-on-expiry upserts, the invitation listing, and the audit
 * keyset with its strict cursor.
 */

const owner: ResourceRef = Object.freeze({ type: "user", id: "owner" });
const viewer: ResourceRef = Object.freeze({ type: "user", id: "viewer" });
const invitee: ResourceRef = Object.freeze({ type: "user", id: "invitee" });
const HOUR = 60 * 60 * 1_000;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

const membershipFence = createSqliteMembershipEligibilityFence({
	table: "member",
	tenantColumn: "organization_id",
	subjectIdColumn: "user_id",
});

class Clock {
	constructor(private value: number) {}

	now(): Date {
		return new Date(this.value);
	}

	set(value: number): void {
		this.value = value;
	}
}

interface Setup {
	readonly database: Database;
	readonly executor: ParameterizedSqliteExecutor;
	readonly adapter: SqliteSharingAdapter;
}

async function prepare(
	executor: ParameterizedSqliteExecutor,
	clock: Clock | undefined,
): Promise<SqliteSharingAdapter> {
	for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
	await applyResourceSharingMigrations(executor, resource);
	for (const tenant of ["tenant-a", "tenant-b"]) {
		for (const subject of [owner, viewer, invitee]) {
			await executor.query("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [
				tenant,
				subject.id,
			]);
		}
	}
	return createSqliteSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: membershipFence,
		...(clock ? { clock } : {}),
	});
}

async function setup(clock?: Clock): Promise<Setup> {
	const database = memoryDatabase();
	const executor = createBunSqliteExecutor(database);
	const adapter = await prepare(executor, clock);
	return { database, executor, adapter };
}

async function seed(
	executor: ParameterizedSqliteExecutor,
	adapter: SqliteSharingAdapter,
	id = "project-a",
	tenantId = "tenant-a",
	at = T0,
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
			occurredAt: new Date(at),
		});
	});
}

async function insertMember(
	executor: ParameterizedSqliteExecutor,
	subject: ResourceRef,
	role: string,
	expiresAt: number | null,
	resourceId = "project-a",
): Promise<void> {
	await executor.query(
		`INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ('tenant-a', ?, ?, ?, ?, ?, 'user', 'owner', ?)`,
		[resourceId, subject.type, subject.id, role, T0, expiresAt],
	);
}

async function revision(adapter: SqliteSharingAdapter, resourceId = "project-a"): Promise<string> {
	const state = await adapter.readAccess({
		tenantId: "tenant-a",
		resourceId,
		requiredEligibleSubjects: [owner],
	});
	if (!state) throw new Error("the resource must be readable");
	return state.sharingRevision;
}

async function members(adapter: SqliteSharingAdapter) {
	const state = await adapter.readAccess({
		tenantId: "tenant-a",
		resourceId: "project-a",
		requiredEligibleSubjects: [owner],
	});
	return (state?.memberships ?? []).map((membership) => ({
		id: membership.subject.id,
		role: membership.role,
		expiresAt: membership.expiresAt?.getTime(),
	}));
}

let sequence = 0;

async function apply(
	adapter: SqliteSharingAdapter,
	mutation: ApplyMutationRequest["mutation"],
	options: { readonly actor?: ResourceRef; readonly at?: number } = {},
) {
	sequence += 1;
	const actor = options.actor ?? owner;
	const key = `key-${sequence}`;
	const occurredAt = new Date(options.at ?? T0);
	return adapter.applyMutation({
		tenantId: "tenant-a",
		resourceId: "project-a",
		expectedResourceVersion: "v1",
		expectedSharingRevision: await revision(adapter),
		actor,
		requiredEligibleSubjects: [actor],
		mutation,
		audit: {
			id: `audit-${sequence}`,
			tenantId: "tenant-a",
			resourceType: "project",
			resourceId: "project-a",
			actor,
			action: "member.granted",
			occurredAt,
			idempotencyKey: key,
		},
		idempotencyKey: key,
		idempotencyFingerprint: `fingerprint-${key}`,
	});
}

describe("SQLite membership expiry", () => {
	test("compares expiry with the process clock when no clock is configured", async () => {
		const { executor, adapter } = await setup();
		await seed(executor, adapter);
		await seed(executor, adapter, "project-b");
		const now = Date.now();
		await insertMember(executor, viewer, "viewer", now - HOUR);
		await insertMember(executor, invitee, "editor", now + HOUR);
		await insertMember(executor, viewer, "viewer", now - 1, "project-b");
		expect(await members(adapter)).toEqual([
			{ id: "invitee", role: "editor", expiresAt: now + HOUR },
		]);
		const projected = await adapter.readAccess({
			tenantId: "tenant-a",
			resourceId: "project-a",
			requiredEligibleSubjects: [viewer],
			requestingPrincipals: [viewer],
		});
		expect(projected?.memberships).toEqual([]);
		const batch = await adapter.readAccessBatch({
			tenantId: "tenant-a",
			resourceIds: ["project-a", "project-b"],
			requiredEligibleSubjects: [owner],
		});
		expect(
			batch.map((state) => [state.resourceId, state.memberships.map(({ subject }) => subject.id)]),
		).toEqual([
			["project-a", ["invitee"]],
			["project-b", []],
		]);
		// The grant compares with the same process clock: the expired row is replaced, permanently.
		expect(await apply(adapter, { kind: "grantRole", subject: viewer, role: "editor" })).toEqual({
			status: "applied",
			sharingRevision: expect.any(String),
		});
		expect(await members(adapter)).toEqual([
			{ id: "invitee", role: "editor", expiresAt: now + HOUR },
			{ id: "viewer", role: "editor", expiresAt: undefined },
		]);
	});

	test("replaces only an expired row on grant, overwriting every column", async () => {
		const clock = new Clock(T0);
		const { database, executor, adapter } = await setup(clock);
		await seed(executor, adapter);
		await insertMember(executor, viewer, "viewer", T0 + HOUR);
		const before = await revision(adapter);
		expect(await apply(adapter, { kind: "grantRole", subject: viewer, role: "editor" })).toEqual({
			status: "invalid",
			reason: "member_exists",
		});
		expect(await revision(adapter)).toBe(before);
		// At the expiry instant the row has expired: `expires_at <= now` replaces it.
		clock.set(T0 + HOUR);
		expect(await members(adapter)).toEqual([]);
		const expiresAt = new Date(T0 + 3 * HOUR);
		expect(
			await apply(
				adapter,
				{ kind: "grantRole", subject: viewer, role: "editor", expiresAt },
				{ actor: owner, at: T0 + HOUR },
			),
		).toEqual({ status: "applied", sharingRevision: expect.any(String) });
		expect(
			database
				.query(
					"SELECT role, created_at, created_by_type, created_by_id, expires_at FROM project_rolebook_member",
				)
				.all(),
		).toEqual([
			{
				role: "editor",
				created_at: T0 + HOUR,
				created_by_type: "user",
				created_by_id: "owner",
				expires_at: T0 + 3 * HOUR,
			},
		]);
	});

	test("keeps, sets, and clears an expiry through changeRole, also on an expired row", async () => {
		const clock = new Clock(T0);
		const { executor, adapter } = await setup(clock);
		await seed(executor, adapter);
		await insertMember(executor, viewer, "viewer", T0 + HOUR);
		await apply(adapter, { kind: "changeRole", subject: viewer, role: "editor" });
		expect(await members(adapter)).toEqual([
			{ id: "viewer", role: "editor", expiresAt: T0 + HOUR },
		]);
		await apply(adapter, {
			kind: "changeRole",
			subject: viewer,
			role: "editor",
			expiresAt: new Date(T0 + 2 * HOUR),
		});
		expect(await members(adapter)).toEqual([
			{ id: "viewer", role: "editor", expiresAt: T0 + 2 * HOUR },
		]);
		clock.set(T0 + 2 * HOUR);
		expect(await members(adapter)).toEqual([]);
		await apply(adapter, { kind: "changeRole", subject: viewer, role: "viewer", expiresAt: null });
		expect(await members(adapter)).toEqual([
			{ id: "viewer", role: "viewer", expiresAt: undefined },
		]);
		expect(
			await apply(adapter, {
				kind: "changeRole",
				subject: invitee,
				role: "viewer",
				expiresAt: null,
			}),
		).toEqual({ status: "not_found" });
	});

	test("revokes an expired row, and a transfer makes the former owner's membership permanent", async () => {
		const clock = new Clock(T0 + 2 * HOUR);
		const { database, executor, adapter } = await setup(clock);
		await seed(executor, adapter);
		await insertMember(executor, viewer, "viewer", T0 + HOUR);
		expect(await apply(adapter, { kind: "revokeMember", subject: viewer })).toEqual({
			status: "applied",
			sharingRevision: expect.any(String),
		});
		expect(database.query("SELECT count(*) AS count FROM project_rolebook_member").get()).toEqual({
			count: 0,
		});
		// Drift: the owner also holds an expiring member row. The transfer's upsert replaces its
		// role and clears its expiry, so the former owner's membership is permanent.
		await insertMember(executor, owner, "viewer", T0 + 3 * HOUR);
		expect(
			await apply(adapter, { kind: "transferOwnership", to: invitee, formerOwnerRole: "editor" }),
		).toEqual({ status: "applied", sharingRevision: expect.any(String) });
		expect(
			database
				.query(
					"SELECT subject_id, role, expires_at FROM project_rolebook_member ORDER BY subject_id",
				)
				.all(),
		).toEqual([{ subject_id: "owner", role: "editor", expires_at: null }]);
	});

	test("stores an invitation's membership expiry and carries it onto the accepted membership", async () => {
		const clock = new Clock(T0);
		const { database, executor, adapter } = await setup(clock);
		await seed(executor, adapter);
		const invitation = (id: string, membershipExpiresAt?: number) => ({
			id,
			recipient: { type: "subject" as const, subject: invitee },
			role: "editor",
			tokenDigest: `digest-${id}`,
			expiresAt: new Date(T0 + HOUR),
			createdAt: new Date(T0),
			createdBy: owner,
			...(membershipExpiresAt === undefined
				? {}
				: { membershipExpiresAt: new Date(membershipExpiresAt) }),
		});
		const consume = (id: string) =>
			apply(
				adapter,
				{
					kind: "consumeInvitation",
					invitationId: id,
					tokenDigest: `digest-${id}`,
					recipient: { type: "subject", subject: invitee },
					subject: invitee,
					consumedAt: new Date(T0),
				},
				{ actor: invitee },
			);
		await apply(adapter, {
			kind: "issueInvitation",
			invitation: invitation("timed", T0 + 2 * HOUR),
		});
		await apply(adapter, { kind: "issueInvitation", invitation: invitation("permanent") });
		expect(
			database
				.query(
					"SELECT invitation_id, membership_expires_at FROM project_rolebook_invitation ORDER BY invitation_id",
				)
				.all(),
		).toEqual([
			{ invitation_id: "permanent", membership_expires_at: null },
			{ invitation_id: "timed", membership_expires_at: T0 + 2 * HOUR },
		]);
		expect(
			(
				await adapter.readInvitation({
					tenantId: "tenant-a",
					resourceId: "project-a",
					invitationId: "timed",
				})
			)?.membershipExpiresAt,
		).toEqual(new Date(T0 + 2 * HOUR));
		await consume("timed");
		expect(await members(adapter)).toEqual([
			{ id: "invitee", role: "editor", expiresAt: T0 + 2 * HOUR },
		]);
		// A live membership is left exactly as it is by a second acceptance.
		await consume("permanent");
		expect(await members(adapter)).toEqual([
			{ id: "invitee", role: "editor", expiresAt: T0 + 2 * HOUR },
		]);
	});

	test("refuses to accept an invitation whose stored membership expiry is not an instant", async () => {
		const clock = new Clock(T0);
		const { database, executor, adapter } = await setup(clock);
		await seed(executor, adapter);
		// Beyond the largest Date: an INTEGER the column accepts that no timestamp decodes from.
		await executor.query(
			`INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_subject_type, recipient_subject_id, role, token_digest, expires_at, created_at, created_by_type, created_by_id, membership_expires_at)
VALUES ('tenant-a', 'project-a', 'broken', 'user', 'invitee', 'editor', 'digest-broken', ?, ?, 'user', 'owner', 9000000000000000)`,
			[T0 + HOUR, T0],
		);
		expect(
			await adapter.readInvitation({
				tenantId: "tenant-a",
				resourceId: "project-a",
				invitationId: "broken",
			}),
		).toBeUndefined();
		expect(
			await apply(
				adapter,
				{
					kind: "consumeInvitation",
					invitationId: "broken",
					tokenDigest: "digest-broken",
					recipient: { type: "subject", subject: invitee },
					subject: invitee,
					consumedAt: new Date(T0),
				},
				{ actor: invitee },
			),
		).toEqual({ status: "invalid", reason: "invitation_unavailable" });
		// The consumption rolled back with everything else.
		expect(database.query("SELECT consumed_at FROM project_rolebook_invitation").all()).toEqual([
			{ consumed_at: null },
		]);
		expect(await members(adapter)).toEqual([]);
	});

	test("fails a read closed on a stored membership expiry that does not decode", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter);
		await insertMember(executor, viewer, "viewer", 9_000_000_000_000_000);
		expect(
			await adapter.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [owner],
			}),
		).toBeUndefined();
	});
});

async function insertInvitation(
	executor: ParameterizedSqliteExecutor,
	row: {
		readonly id: string;
		readonly createdAt: number;
		readonly tenantId?: string;
		readonly resourceId?: string;
		readonly consumed?: boolean;
		readonly revoked?: boolean;
		readonly membershipExpiresAt?: number;
		readonly consumedByType?: string | null;
	},
): Promise<void> {
	const consumed = row.consumed || row.consumedByType === null;
	await executor.query(
		`INSERT INTO project_rolebook_invitation (tenant_id, resource_id, invitation_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id, consumed_at, consumed_by_type, consumed_by_id, revoked_at, revoked_by_type, revoked_by_id, membership_expires_at)
VALUES (?, ?, ?, 'invitee@example.test', 'viewer', ?, ?, ?, 'user', 'owner', ?, ?, ?, ?, ?, ?, ?)`,
		[
			row.tenantId ?? "tenant-a",
			row.resourceId ?? "project-a",
			row.id,
			`digest-${row.id}`,
			row.createdAt + HOUR,
			row.createdAt,
			row.consumed ? row.createdAt : null,
			consumed ? (row.consumedByType === undefined ? "user" : row.consumedByType) : null,
			consumed ? "invitee" : null,
			row.revoked ? row.createdAt : null,
			row.revoked ? "user" : null,
			row.revoked ? "owner" : null,
			row.membershipExpiresAt ?? null,
		],
	);
}

describe("SQLite pending invitations", () => {
	test("bounded reads return every pending invitation or refuse the whole read", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter);
		const key = { tenantId: "tenant-a", resourceId: "project-a" };
		const add = (i: number) => insertInvitation(executor, { id: String(i), createdAt: T0 });
		for (let i = 0; i < 256; i++) await add(i);
		expect(await adapter.listPendingInvitations({ ...key, bounded: true })).toHaveLength(256);
		await add(256);
		expect(await adapter.listPendingInvitations({ ...key, bounded: true })).toBeUndefined();
		expect(await adapter.listPendingInvitations(key)).toHaveLength(257);
	});

	test("lists unconsumed, unrevoked invitations of one resource in (createdAt, id) order", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter);
		await seed(executor, adapter, "project-b");
		await seed(executor, adapter, "project-a", "tenant-b");
		await insertInvitation(executor, { id: "late", createdAt: T0 + 2 });
		await insertInvitation(executor, { id: "b-tie", createdAt: T0 + 1 });
		await insertInvitation(executor, {
			id: "a-tie",
			createdAt: T0 + 1,
			membershipExpiresAt: T0 + 5 * HOUR,
		});
		// An invitation whose own expiry has passed is still listed: the module filters expiry.
		await insertInvitation(executor, { id: "expired", createdAt: T0 - 2 * HOUR });
		await insertInvitation(executor, { id: "consumed", createdAt: T0, consumed: true });
		await insertInvitation(executor, { id: "revoked", createdAt: T0, revoked: true });
		await insertInvitation(executor, { id: "other", createdAt: T0, resourceId: "project-b" });
		await insertInvitation(executor, { id: "foreign", createdAt: T0, tenantId: "tenant-b" });
		const pending = await adapter.listPendingInvitations({
			tenantId: "tenant-a",
			resourceId: "project-a",
		});
		expect(Object.isFrozen(pending)).toBe(true);
		expect(pending.map((invitation) => invitation.id)).toEqual([
			"expired",
			"a-tie",
			"b-tie",
			"late",
		]);
		expect(pending[1]).toEqual({
			id: "a-tie",
			recipient: { type: "email", email: "invitee@example.test" },
			role: "viewer",
			tokenDigest: "digest-a-tie",
			expiresAt: new Date(T0 + 1 + HOUR),
			createdAt: new Date(T0 + 1),
			createdBy: owner,
			membershipExpiresAt: new Date(T0 + 5 * HOUR),
		});
		expect(pending[2]?.membershipExpiresAt).toBeUndefined();
		expect(
			(await adapter.listPendingInvitations({ tenantId: "tenant-a", resourceId: "project-b" })).map(
				(invitation) => invitation.id,
			),
		).toEqual(["other"]);
		expect(
			(await adapter.listPendingInvitations({ tenantId: "tenant-b", resourceId: "project-a" })).map(
				(invitation) => invitation.id,
			),
		).toEqual(["foreign"]);
		expect(
			await adapter.listPendingInvitations({ tenantId: "tenant-a", resourceId: "missing" }),
		).toEqual([]);
	});

	test("throws SqliteSharingRowError on one row that does not decode, never an empty list", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter);
		await insertInvitation(executor, { id: "fine", createdAt: T0 });
		await insertInvitation(executor, {
			id: "broken",
			createdAt: T0 + 1,
			membershipExpiresAt: 9_000_000_000_000_000,
		});
		const error = await adapter
			.listPendingInvitations({ tenantId: "tenant-a", resourceId: "project-a" })
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(SqliteSharingRowError);
		expect(error).toMatchObject({
			name: "SqliteSharingRowError",
			code: "SQLITE_SHARING_ROW_INVALID",
			table: "project_rolebook_invitation",
			reason: "a pending invitation row does not decode",
		});
		// A row with no role at all is just as loud.
		await executor.query(
			"UPDATE project_rolebook_invitation SET membership_expires_at = NULL, role = '' WHERE invitation_id = 'broken'",
		);
		await expect(
			adapter.listPendingInvitations({ tenantId: "tenant-a", resourceId: "project-a" }),
		).rejects.toBeInstanceOf(SqliteSharingRowError);
		await executor.query(
			"UPDATE project_rolebook_invitation SET role = 'viewer' WHERE invitation_id = 'broken'",
		);
		expect(
			(await adapter.listPendingInvitations({ tenantId: "tenant-a", resourceId: "project-a" })).map(
				(invitation) => invitation.id,
			),
		).toEqual(["fine", "broken"]);
	});
});

/**
 * Insert one audit row directly. Unless `incarnation` is given, the row is stamped with the live
 * owner's incarnation identifier, and a key with no owner first gets an application row and an
 * owner row with the identifier `inc-1`, so the row is listed like one the adapter wrote.
 */
async function insertAudit(
	executor: ParameterizedSqliteExecutor,
	row: {
		readonly id: string;
		readonly at: number;
		readonly tenantId?: string;
		readonly resourceId?: string;
		readonly action?: string;
		readonly subject?: readonly [string | null, string | null];
		readonly invitationId?: string;
		readonly incarnation?: string | null;
	},
): Promise<void> {
	const tenantId = row.tenantId ?? "tenant-a";
	const resourceId = row.resourceId ?? "history";
	if (row.incarnation === undefined) await ensureOwner(executor, tenantId, resourceId);
	await executor.query(
		`INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, invitation_id, from_tenant_id, to_tenant_id, occurred_at, idempotency_key, incarnation_id)
VALUES (?, ?, ?, 'user', 'owner', ?, ?, ?, ?, NULL, NULL, ?, ?, ${row.incarnation === undefined ? "(SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?)" : "?"})`,
		[
			row.id,
			tenantId,
			resourceId,
			row.action ?? "member.granted",
			row.subject?.[0] ?? null,
			row.subject?.[1] ?? null,
			row.invitationId ?? null,
			row.at,
			`key-${row.id}`,
			...(row.incarnation === undefined ? [tenantId, resourceId] : [row.incarnation]),
		],
	);
}

/** An application row and an owner row for the key, with the incarnation `inc-1`, unless present. */
async function ensureOwner(
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
): Promise<void> {
	await executor.query(
		"INSERT OR IGNORE INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')",
		[tenantId, resourceId],
	);
	await executor.query(
		`INSERT OR IGNORE INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES (?, ?, 'user', 'owner', ?, 'user', 'owner', 'inc-1')`,
		[tenantId, resourceId, T0],
	);
}

async function walk(adapter: SqliteSharingAdapter, limit: number, resourceId = "history") {
	const pages: { readonly ids: readonly string[]; readonly exhausted: boolean }[] = [];
	let cursor: string | undefined;
	for (;;) {
		const page = await adapter.listAuditEvents({
			tenantId: "tenant-a",
			resourceId,
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
		pages.push({ ids: page.events.map((event) => event.id), exhausted: page.exhausted });
		if (page.exhausted) {
			expect(page.nextCursor).toBeUndefined();
			return pages;
		}
		expect(typeof page.nextCursor).toBe("string");
		cursor = page.nextCursor;
	}
}

describe("SQLite audit history", () => {
	test("pages newest first by (occurred_at, event_id) through equal timestamps", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await insertAudit(executor, { id: "e1", at: T0 });
		await insertAudit(executor, { id: "e2", at: T0 + 10 });
		await insertAudit(executor, { id: "e3", at: T0 + 10 });
		await insertAudit(executor, { id: "e4", at: T0 + 10 });
		await insertAudit(executor, { id: "e5", at: T0 + 20 });
		await insertAudit(executor, { id: "elsewhere", at: T0 + 15, resourceId: "other" });
		await insertAudit(executor, { id: "foreign", at: T0 + 15, tenantId: "tenant-b" });
		expect(await walk(adapter, 2)).toEqual([
			{ ids: ["e5", "e4"], exhausted: false },
			{ ids: ["e3", "e2"], exhausted: false },
			{ ids: ["e1"], exhausted: true },
		]);
		expect(await walk(adapter, 1)).toHaveLength(5);
		// A page that ends exactly at the last event is still told apart by the lookahead row.
		expect(await walk(adapter, 5)).toEqual([
			{ ids: ["e5", "e4", "e3", "e2", "e1"], exhausted: true },
		]);
		const first = await adapter.listAuditEvents({
			tenantId: "tenant-a",
			resourceId: "history",
			limit: 2,
		});
		// The cursor is the stored integer and the event ID, as JSON.
		expect(first.nextCursor).toBe(JSON.stringify([T0 + 10, "e4"]));
		expect(
			await adapter.listAuditEvents({ tenantId: "tenant-a", resourceId: "missing", limit: 10 }),
		).toEqual({ events: [], exhausted: true });
	});

	test("decodes every event field that the mutations write", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter);
		await apply(adapter, { kind: "grantRole", subject: viewer, role: "viewer" }, { at: T0 + 1 });
		await insertAudit(executor, {
			id: "issued",
			at: T0 + 2,
			resourceId: "project-a",
			action: "invitation.issued",
			invitationId: "invitation-1",
		});
		await executor.query(
			`INSERT INTO project_rolebook_audit (event_id, tenant_id, resource_id, actor_type, actor_id, action, from_tenant_id, to_tenant_id, occurred_at, idempotency_key, incarnation_id)
VALUES ('moved', 'tenant-a', 'project-a', 'user', 'owner', 'resource.moved', 'tenant-z', 'tenant-a', ?, 'key-moved', (SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = 'tenant-a' AND resource_id = 'project-a'))`,
			[T0 + 3],
		);
		const page = await adapter.listAuditEvents({
			tenantId: "tenant-a",
			resourceId: "project-a",
			limit: MAX_AUDIT_PAGE_LIMIT,
		});
		expect(Object.isFrozen(page) && Object.isFrozen(page.events)).toBe(true);
		expect(page).toEqual({
			exhausted: true,
			events: [
				{
					id: "moved",
					tenantId: "tenant-a",
					resourceType: "project",
					resourceId: "project-a",
					actor: owner,
					action: "resource.moved",
					fromTenantId: "tenant-z",
					toTenantId: "tenant-a",
					occurredAt: new Date(T0 + 3),
					idempotencyKey: "key-moved",
				},
				{
					id: "issued",
					tenantId: "tenant-a",
					resourceType: "project",
					resourceId: "project-a",
					actor: owner,
					action: "invitation.issued",
					invitationId: "invitation-1",
					occurredAt: new Date(T0 + 2),
					idempotencyKey: "key-issued",
				},
				{
					id: expect.stringMatching(/^audit-/),
					tenantId: "tenant-a",
					resourceType: "project",
					resourceId: "project-a",
					actor: owner,
					action: "member.granted",
					occurredAt: new Date(T0 + 1),
					idempotencyKey: expect.any(String),
				},
				{
					id: expect.any(String),
					tenantId: "tenant-a",
					resourceType: "project",
					resourceId: "project-a",
					actor: owner,
					action: "resource.initialized",
					subject: owner,
					occurredAt: new Date(T0),
					idempotencyKey: expect.any(String),
				},
			],
		});
	});

	test("rejects a limit outside 1..MAX_AUDIT_PAGE_LIMIT", async () => {
		const { adapter } = await setup(new Clock(T0));
		for (const limit of [0, MAX_AUDIT_PAGE_LIMIT + 1, 1.5, Number.NaN]) {
			const error = await adapter
				.listAuditEvents({ tenantId: "tenant-a", resourceId: "history", limit })
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(RangeError);
			expect(error).not.toBeInstanceOf(InvalidCursorError);
		}
	});

	test("rejects every cursor it did not issue for this tenant and resource", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await insertAudit(executor, { id: "e1", at: T0 });
		await insertAudit(executor, { id: "e2", at: T0 + 1 });
		await insertAudit(executor, { id: "b1", at: T0, tenantId: "tenant-b" });
		await insertAudit(executor, { id: "b2", at: T0 + 1, tenantId: "tenant-b" });
		const foreign = await adapter.listAuditEvents({
			tenantId: "tenant-b",
			resourceId: "history",
			limit: 1,
		});
		expect(foreign.nextCursor).toBe(JSON.stringify([T0 + 1, "b2"]));
		const cursors: readonly unknown[] = [
			"",
			"x".repeat(MAX_AUDIT_CURSOR_LENGTH + 1),
			42,
			null,
			"not json",
			"{}",
			JSON.stringify({ 0: T0, 1: "e1" }),
			JSON.stringify([T0]),
			JSON.stringify([T0, "e1", "extra"]),
			JSON.stringify([T0 + 0.5, "e1"]),
			JSON.stringify([String(T0), "e1"]),
			JSON.stringify([Number.MAX_SAFE_INTEGER + 1, "e1"]),
			JSON.stringify([T0, ""]),
			JSON.stringify([T0, 7]),
			JSON.stringify([T0, "x".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1)]),
			// Well formed, but naming another tenant's event, a missing event, or a wrong instant.
			foreign.nextCursor,
			JSON.stringify([T0, "missing"]),
			JSON.stringify([T0 + 5, "e2"]),
			JSON.stringify([T0, "x".repeat(MAX_AUDIT_EVENT_ID_LENGTH)]),
		];
		for (const cursor of cursors) {
			const error = await adapter
				.listAuditEvents({
					tenantId: "tenant-a",
					resourceId: "history",
					limit: 1,
					cursor: cursor as string,
				})
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(InvalidSqliteAuditCursorError);
			expect(error).toBeInstanceOf(InvalidCursorError);
			expect(error).toBeInstanceOf(RangeError);
			expect((error as InvalidCursorError).code).toBe("INVALID_CURSOR");
		}
		// The same position is accepted where it was issued.
		expect(
			(
				await adapter.listAuditEvents({
					tenantId: "tenant-b",
					resourceId: "history",
					limit: 1,
					cursor: foreign.nextCursor as string,
				})
			).events.map((event) => event.id),
		).toEqual(["b1"]);
	});

	test.each([
		["an unknown action", { action: "bogus" }],
		["a subject type without its ID", { subject: ["user", null] as const }],
		["an empty event ID", { id: "" }],
		["an event ID longer than MAX_AUDIT_EVENT_ID_LENGTH", { id: "x".repeat(257) }],
	])("throws SqliteSharingRowError for a page row with %s", async (_label, broken) => {
		const { executor, adapter } = await setup(new Clock(T0));
		await insertAudit(executor, { id: "e1", at: T0 });
		await insertAudit(executor, { id: "e2", at: T0 + 2 });
		await insertAudit(executor, { id: "broken", at: T0 + 1, ...broken });
		const error = await adapter
			.listAuditEvents({ tenantId: "tenant-a", resourceId: "history", limit: 10 })
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(SqliteSharingRowError);
		expect(error).toMatchObject({
			table: "project_rolebook_audit",
			reason: "an audit row does not decode",
		});
		// A page that does not reach the malformed row still reads.
		expect(
			(
				await adapter.listAuditEvents({ tenantId: "tenant-a", resourceId: "history", limit: 1 })
			).events.map((event) => event.id),
		).toEqual(["e2"]);
	});

	test("throws when a page's last row has an ID whose JSON escapes exceed the cursor bound", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		const id = "\u0001".repeat(MAX_OPAQUE_ID_LENGTH);
		await insertAudit(executor, { id: "e1", at: T0 });
		await insertAudit(executor, { id, at: T0 + 1 });
		const error = await adapter
			.listAuditEvents({ tenantId: "tenant-a", resourceId: "history", limit: 1 })
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(SqliteSharingRowError);
		expect((error as SqliteSharingRowError).reason).toContain(String(MAX_AUDIT_CURSOR_LENGTH));
		// As the final row of an exhausted page it needs no cursor and reads.
		expect(
			(
				await adapter.listAuditEvents({ tenantId: "tenant-a", resourceId: "history", limit: 2 })
			).events.map((event) => event.id),
		).toEqual([id, "e1"]);
	});

	test.each([
		["wider than an opaque ID", "x".repeat(200)],
		["of exactly MAX_AUDIT_EVENT_ID_LENGTH units", "y".repeat(MAX_AUDIT_EVENT_ID_LENGTH)],
	])("reads and pages through an event ID %s", async (_label, id) => {
		const { executor, adapter } = await setup(new Clock(T0));
		await insertAudit(executor, { id: "e1", at: T0 });
		await insertAudit(executor, { id, at: T0 + 1 });
		expect(await walk(adapter, 1)).toEqual([
			{ ids: [id], exhausted: false },
			{ ids: ["e1"], exhausted: true },
		]);
	});

	test("issues exact cursors from a driver that returns integers as bigints", async () => {
		const database = memoryDatabase();
		const executor = bigintExecutor(createBunSqliteExecutor(database));
		const adapter = await prepare(executor, new Clock(T0));
		await insertAudit(executor, { id: "e1", at: T0 });
		await insertAudit(executor, { id: "e2", at: T0 + 1 });
		await insertAudit(executor, { id: "far", at: T0 + 2, resourceId: "far" });
		await insertAudit(executor, { id: "far-2", at: T0 + 3, resourceId: "far" });
		expect(await walk(adapter, 1)).toEqual([
			{ ids: ["e2"], exhausted: false },
			{ ids: ["e1"], exhausted: true },
		]);
		// Beyond the safe range a bigint cannot be issued as an exact cursor.
		await executor.query(
			"UPDATE project_rolebook_audit SET occurred_at = 9007199254740993 WHERE event_id = 'far-2'",
		);
		await expect(
			adapter.listAuditEvents({ tenantId: "tenant-a", resourceId: "far", limit: 1 }),
		).rejects.toBeInstanceOf(SqliteSharingRowError);
	});
});

/** Wrap an executor so every INTEGER `occurred_at` it returns is a bigint, as safe-integer drivers do. */
function bigintExecutor(inner: ParameterizedSqliteExecutor): ParameterizedSqliteExecutor {
	const convert = (rows: readonly SqlRow[]) =>
		rows.map((row) =>
			typeof row.occurred_at === "number" ? { ...row, occurred_at: BigInt(row.occurred_at) } : row,
		);
	const wrap = (executor: ParameterizedSqliteExecutor): ParameterizedSqliteExecutor => ({
		async query<TRow extends SqlRow = SqlRow>(sql: string, values?: readonly SqlValue[]) {
			const result = await executor.query<TRow>(sql, values);
			return { ...result, rows: convert(result.rows) as TRow[] };
		},
		transaction: (options, operation) =>
			executor.transaction(options, (transaction) => operation(wrap(transaction))),
	});
	return wrap(inner);
}

const MINUTE = 60 * 1_000;

/** Delete the application row and its sharing state through the lifecycle transaction. */
async function deleteResource(
	adapter: SqliteSharingAdapter,
	input: {
		readonly tenantId?: string;
		readonly resourceId: string;
		readonly idempotencyKey: string;
		readonly at: number;
		readonly actor?: ResourceRef;
	},
) {
	const tenantId = input.tenantId ?? "tenant-a";
	const actor = input.actor ?? owner;
	const state = await adapter.readAccess({
		tenantId,
		resourceId: input.resourceId,
		requiredEligibleSubjects: [actor],
	});
	if (!state) throw new Error("the resource must be readable before it is deleted");
	return adapter.withLifecycleTransaction((transaction) =>
		adapter.resourceDeletedInTransaction(transaction, {
			tenantId,
			resourceId: input.resourceId,
			actor,
			requiredEligibleSubjects: [],
			idempotencyKey: input.idempotencyKey,
			idempotencyFingerprint: `fingerprint-${input.idempotencyKey}`,
			occurredAt: new Date(input.at),
			expectedResourceVersion: "v1",
			expectedSharingRevision: state.sharingRevision,
			deleteResource: async (inner) => {
				const deleted = await inner.query(
					"DELETE FROM project WHERE workspace_id = ? AND id = ? AND version = 'v1' RETURNING 1",
					[tenantId, input.resourceId],
				);
				return deleted.rows.length === 1 ? "applied" : "conflict";
			},
		}),
	);
}

async function auditIds(executor: ParameterizedSqliteExecutor, action: string) {
	return (
		await executor.query<{ readonly event_id: string }>(
			"SELECT event_id FROM project_rolebook_audit WHERE action = ? ORDER BY event_id",
			[action],
		)
	).rows.map((row) => row.event_id);
}

/** Grant `subject` through `applyMutation` with an explicit event ID and instant. */
async function grantAt(
	adapter: SqliteSharingAdapter,
	input: {
		readonly tenantId?: string;
		readonly resourceId?: string;
		readonly version?: string;
		readonly subject: ResourceRef;
		readonly at: number;
		readonly id: string;
	},
) {
	const tenantId = input.tenantId ?? "tenant-a";
	const resourceId = input.resourceId ?? "project-a";
	const state = await adapter.readAccess({
		tenantId,
		resourceId,
		requiredEligibleSubjects: [owner],
	});
	if (!state) throw new Error("the resource must be readable before a grant");
	return adapter.applyMutation({
		tenantId,
		resourceId,
		expectedResourceVersion: input.version ?? "v1",
		expectedSharingRevision: state.sharingRevision,
		actor: owner,
		requiredEligibleSubjects: [owner],
		mutation: { kind: "grantRole", subject: input.subject, role: "viewer" },
		audit: {
			id: input.id,
			tenantId,
			resourceType: "project",
			resourceId,
			actor: owner,
			action: "member.granted",
			subject: input.subject,
			occurredAt: new Date(input.at),
			idempotencyKey: input.id,
		},
		idempotencyKey: input.id,
		idempotencyFingerprint: `fingerprint-${input.id}`,
	});
}

/** Move `project-a` from one tenant to another through the lifecycle seam. */
async function moveProject(
	adapter: SqliteSharingAdapter,
	input: { readonly from: string; readonly to: string; readonly at: number; readonly key: string },
) {
	const state = await adapter.readAccess({
		tenantId: input.from,
		resourceId: "project-a",
		requiredEligibleSubjects: [owner],
	});
	if (!state) throw new Error("the resource must be readable before a move");
	return adapter.withLifecycleTransaction((transaction) =>
		adapter.resourceMovedInTransaction(transaction, {
			fromTenantId: input.from,
			toTenantId: input.to,
			resourceId: "project-a",
			actor: owner,
			requiredEligibleSubjects: [],
			idempotencyKey: input.key,
			idempotencyFingerprint: `fingerprint-${input.key}`,
			occurredAt: new Date(input.at),
			expectedResourceVersion: "v1",
			expectedSharingRevision: state.sharingRevision,
			resultingResourceVersion: "v2",
			moveResource: async (inner) => {
				const moved = await inner.query(
					"UPDATE project SET workspace_id = ?, version = 'v2' WHERE workspace_id = ? AND id = 'project-a' AND version = 'v1' RETURNING 1",
					[input.to, input.from],
				);
				return moved.rows.length === 1 ? "applied" : "conflict";
			},
		}),
	);
}

async function history(
	adapter: SqliteSharingAdapter,
	tenantId = "tenant-a",
	cursor?: string,
): Promise<readonly string[]> {
	const page = await adapter.listAuditEvents({
		tenantId,
		resourceId: "project-a",
		limit: 100,
		...(cursor === undefined ? {} : { cursor }),
	});
	expect(page.exhausted).toBe(true);
	return page.events.map((event) => event.id);
}

/** Every event ID of the key's live incarnation except `resource.initialized`, newest first. */
async function mutationHistory(adapter: SqliteSharingAdapter, tenantId = "tenant-a") {
	return (await history(adapter, tenantId)).filter((id) => !id.startsWith("resource.initialized:"));
}

async function stored(executor: ParameterizedSqliteExecutor, tenantId: string) {
	return (
		await executor.query<{ readonly incarnation_id: string | null }>(
			"SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = 'project-a'",
			[tenantId],
		)
	).rows[0]?.incarnation_id;
}

describe("SQLite audit history incarnations", () => {
	test("stamps every event with the owner's identifier, kept across a transfer", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter);
		const incarnation = await stored(executor, "tenant-a");
		expect(incarnation).toMatch(/^[0-9a-f-]{36}$/);
		await grantAt(adapter, { subject: viewer, at: T0 + 1, id: "grant" });
		const state = await adapter.readAccess({
			tenantId: "tenant-a",
			resourceId: "project-a",
			requiredEligibleSubjects: [owner],
		});
		expect(
			await adapter.applyMutation({
				tenantId: "tenant-a",
				resourceId: "project-a",
				expectedResourceVersion: "v1",
				expectedSharingRevision: state?.sharingRevision as string,
				actor: owner,
				requiredEligibleSubjects: [owner, viewer],
				mutation: { kind: "transferOwnership", to: viewer },
				audit: {
					id: "transfer",
					tenantId: "tenant-a",
					resourceType: "project",
					resourceId: "project-a",
					actor: owner,
					action: "ownership.transferred",
					subject: viewer,
					occurredAt: new Date(T0 + 2),
					idempotencyKey: "transfer",
				},
				idempotencyKey: "transfer",
				idempotencyFingerprint: "transfer",
			}),
		).toMatchObject({ status: "applied" });
		expect(await stored(executor, "tenant-a")).toBe(incarnation);
		// The snapshot carries the same identifier after the transfer.
		expect(
			(
				await adapter.readAccess({
					tenantId: "tenant-a",
					resourceId: "project-a",
					requiredEligibleSubjects: [viewer],
				})
			)?.incarnationId,
		).toBe(incarnation as string);
		expect(
			(
				await executor.query<{ readonly incarnation_id: string }>(
					"SELECT DISTINCT incarnation_id FROM project_rolebook_audit",
				)
			).rows,
		).toEqual([{ incarnation_id: incarnation as string }]);
		expect(await mutationHistory(adapter)).toEqual(["transfer", "grant"]);
	});

	test("starts a same-instant re-creation from its own history", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter, "project-a", "tenant-a", T0);
		await grantAt(adapter, { subject: viewer, at: T0, id: "z-old-grant" });
		const kept = (
			await adapter.listAuditEvents({ tenantId: "tenant-a", resourceId: "project-a", limit: 1 })
		).nextCursor;
		expect(
			await deleteResource(adapter, { resourceId: "project-a", idempotencyKey: "delete", at: T0 }),
		).toBe("applied");
		// Deleted and not re-created: no live incarnation, so nothing lists and no cursor names one.
		expect(await history(adapter)).toEqual([]);
		await expect(history(adapter, "tenant-a", kept)).rejects.toBeInstanceOf(
			InvalidSqliteAuditCursorError,
		);
		await seed(executor, adapter, "project-a", "tenant-a", T0);
		await grantAt(adapter, { subject: invitee, at: T0, id: "a-new-grant" });
		expect(await mutationHistory(adapter)).toEqual(["a-new-grant"]);
		expect(await history(adapter)).toHaveLength(2);
		await expect(history(adapter, "tenant-a", kept)).rejects.toBeInstanceOf(
			InvalidSqliteAuditCursorError,
		);
		// The earlier incarnation's rows, the deletion included, are kept with their own identifier.
		expect(
			(
				await executor.query<{ readonly count: number }>(
					"SELECT count(DISTINCT incarnation_id) AS count FROM project_rolebook_audit",
				)
			).rows[0]?.count,
		).toBe(2);
	});

	test("lists a clock-skewed earlier event of the live incarnation and hides a later one of the earlier", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		// The first incarnation ran on an instance whose clock was two hours ahead.
		await seed(executor, adapter, "project-a", "tenant-a", T0 + 2 * HOUR);
		await grantAt(adapter, { subject: viewer, at: T0 + 2 * HOUR, id: "ahead" });
		await deleteResource(adapter, {
			resourceId: "project-a",
			idempotencyKey: "delete",
			at: T0 + 2 * HOUR,
		});
		await seed(executor, adapter, "project-a", "tenant-a", T0);
		await grantAt(adapter, { subject: invitee, at: T0 - HOUR, id: "behind" });
		expect(await mutationHistory(adapter)).toEqual(["behind"]);
		const page = await adapter.listAuditEvents({
			tenantId: "tenant-a",
			resourceId: "project-a",
			limit: 1,
		});
		expect(page.events.map((event) => event.action)).toEqual(["resource.initialized"]);
		expect(await history(adapter, "tenant-a", page.nextCursor)).toEqual(["behind"]);
	});

	test("moves an incarnation away, re-creates the source key, and moves in over an earlier occupant", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		// An earlier occupant of tenant-b's key, deleted before the move in.
		await seed(executor, adapter, "project-a", "tenant-b", T0);
		await grantAt(adapter, { tenantId: "tenant-b", subject: viewer, at: T0 + 1, id: "b-occupant" });
		await deleteResource(adapter, {
			tenantId: "tenant-b",
			resourceId: "project-a",
			idempotencyKey: "delete-b",
			at: T0 + 2,
		});
		await seed(executor, adapter, "project-a", "tenant-a", T0 + 3);
		await grantAt(adapter, { subject: viewer, at: T0 + 4, id: "a-grant" });
		const moving = await stored(executor, "tenant-a");
		expect(
			await moveProject(adapter, { from: "tenant-a", to: "tenant-b", at: T0 + 5, key: "move" }),
		).toBe("applied");
		// The moved owner row keeps its identifier at the destination.
		expect(await stored(executor, "tenant-b")).toBe(moving);
		expect(await stored(executor, "tenant-a")).toBeUndefined();
		expect(await history(adapter, "tenant-a")).toEqual([]);
		// The earlier occupant's history under tenant-b is not inherited.
		expect(await history(adapter, "tenant-b")).toEqual([]);
		await grantAt(adapter, {
			tenantId: "tenant-b",
			version: "v2",
			subject: invitee,
			at: T0 + 6,
			id: "b-after-move",
		});
		expect(await history(adapter, "tenant-b")).toEqual(["b-after-move"]);
		// Re-created at the source after the move away: only its own events.
		await seed(executor, adapter, "project-a", "tenant-a", T0 + 7);
		await grantAt(adapter, { subject: invitee, at: T0 + 8, id: "a-recreated" });
		expect(await mutationHistory(adapter)).toEqual(["a-recreated"]);
		// The move event sits under the source key with the moved incarnation, and is not listed.
		expect(
			(
				await executor.query<{ readonly tenant_id: string; readonly incarnation_id: string }>(
					"SELECT tenant_id, incarnation_id FROM project_rolebook_audit WHERE action = 'resource.moved'",
				)
			).rows,
		).toEqual([{ tenant_id: "tenant-a", incarnation_id: moving as string }]);
	});

	test("refuses a cursor of another incarnation, and a missing or empty owner identifier", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await insertAudit(executor, { id: "e1", at: T0 });
		await insertAudit(executor, { id: "e2", at: T0 + 1 });
		await insertAudit(executor, { id: "stale", at: T0 + 2, incarnation: "inc-0" });
		await insertAudit(executor, { id: "legacy", at: T0 + 3, incarnation: null });
		expect(await walk(adapter, 1)).toEqual([
			{ ids: ["e2"], exhausted: false },
			{ ids: ["e1"], exhausted: true },
		]);
		for (const cursor of [JSON.stringify([T0 + 2, "stale"]), JSON.stringify([T0 + 3, "legacy"])]) {
			await expect(
				adapter.listAuditEvents({ tenantId: "tenant-a", resourceId: "history", limit: 1, cursor }),
			).rejects.toBeInstanceOf(InvalidSqliteAuditCursorError);
		}
		for (const incarnation of [null, ""]) {
			await executor.query(
				"UPDATE project_rolebook_owner SET incarnation_id = ? WHERE resource_id = 'history'",
				[incarnation],
			);
			const error = await adapter
				.listAuditEvents({ tenantId: "tenant-a", resourceId: "history", limit: 1 })
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(SqliteSharingRowError);
			expect(error).toMatchObject({ table: "project_rolebook_owner" });
		}
	});

	test("hides the earlier incarnation from the adapter and the module after a delete and re-creation", async () => {
		const database = memoryDatabase();
		const executor = createBunSqliteExecutor(database);
		for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
		await applyResourceSharingMigrations(executor, resource);
		const { owner: contractOwner, editor, viewer: contractViewer } = sharingAdapterContractSubjects;
		for (const subject of [contractOwner, editor, contractViewer]) {
			await executor.query("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [
				contractTenant,
				subject.id,
			]);
		}
		const clock = new ContractClock();
		const adapter = createSqliteSharingAdapter({
			clock,
			executor,
			resource,
			lockEligibleSubjects: membershipFence,
		});
		const sharing = contractSharing(adapter, clock);
		const ownerTenant = sharing.forTenant({ tenantId: contractTenant, actor: contractOwner });
		const project = { type: "project", id: "project_1" } as const;
		const seedProject = () =>
			withImmediateTransaction(executor, async (transaction) => {
				await transaction.query(
					"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, 'project_1', 'v1', 'private')",
					[contractTenant],
				);
				await adapter.initializeResourceInTransaction(transaction, {
					tenantId: contractTenant,
					resourceId: project.id,
					owner: contractOwner,
					actor: contractOwner,
					occurredAt: clock.now(),
				});
			});
		const list = (cursor?: string) =>
			adapter.listAuditEvents({
				tenantId: contractTenant,
				resourceId: project.id,
				limit: 100,
				...(cursor === undefined ? {} : { cursor }),
			});

		await seedProject();
		clock.set(new Date(clock.now().getTime() + 1_000));
		expect(
			(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: project,
					subject: editor,
					role: "editor",
					idempotencyKey: "grant-editor",
				})
			).code,
		).toBe("APPLIED");
		const adapterCursor = (
			await adapter.listAuditEvents({ tenantId: contractTenant, resourceId: project.id, limit: 1 })
		).nextCursor;
		const before = await ownerTenant.auditHistory({ resource: project, limit: 1 });
		if (!before.ok || !before.page.nextCursor) throw new Error("a partial history needs a cursor");
		const moduleCursor = before.page.nextCursor;

		expect(
			await deleteResource(adapter, {
				tenantId: contractTenant,
				resourceId: project.id,
				idempotencyKey: "delete-project",
				at: clock.now().getTime(),
				actor: contractOwner,
			}),
		).toBe("applied");
		clock.set(new Date(clock.now().getTime() + MINUTE));
		const reseededAt = clock.now().getTime();
		await seedProject();
		expect(
			(
				await ownerTenant.execute({
					kind: "grantRole",
					resource: project,
					subject: contractViewer,
					role: "viewer",
					idempotencyKey: "grant-viewer",
				})
			).code,
		).toBe("APPLIED");

		const current = await list();
		expect(current.exhausted).toBe(true);
		expect(current.events.map((event) => [event.action, event.subject?.id])).toEqual([
			["member.granted", contractViewer.id],
			["resource.initialized", contractOwner.id],
		]);
		expect(current.events.every((event) => event.occurredAt.getTime() >= reseededAt)).toBe(true);
		const error = await list(adapterCursor).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(RangeError);
		expect((error as InvalidCursorError).code).toBe("INVALID_CURSOR");

		const history = await ownerTenant.auditHistory({ resource: project, limit: 100 });
		if (!history.ok) throw new Error("the owner must read the history");
		expect(history.page.events.map((event) => event.id)).toEqual(
			current.events.map((event) => event.id),
		);
		await expect(
			ownerTenant.auditHistory({ resource: project, limit: 100, cursor: moduleCursor }),
		).rejects.toBeInstanceOf(InvalidCursorError);
	});
});

/** Wrap an executor to keep every statement it runs, with its values. */
function recordingExecutor(inner: ParameterizedSqliteExecutor) {
	const statements: { readonly sql: string; readonly values: readonly SqlValue[] }[] = [];
	const wrap = (executor: ParameterizedSqliteExecutor): ParameterizedSqliteExecutor => ({
		query<TRow extends SqlRow = SqlRow>(sql: string, values?: readonly SqlValue[]) {
			statements.push({ sql, values: values ?? [] });
			return executor.query<TRow>(sql, values);
		},
		transaction: (options, operation) =>
			executor.transaction(options, (transaction) => operation(wrap(transaction))),
	});
	return { executor: wrap(inner), statements };
}

describe("SQLite incarnation snapshots and index-served pages", () => {
	test("pages every tie and gap exactly once with the range bound in front of the keyset", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		const expected: string[] = [];
		// Ties at every instant, written in an order unrelated to their IDs, and gaps between.
		for (const at of [T0 + 40, T0 + 30, T0 + 10, T0]) {
			for (const id of ["m", "z", "a"]) {
				await insertAudit(executor, { id: `${at - T0}-${id}`, at });
			}
			expected.push(`${at - T0}-z`, `${at - T0}-m`, `${at - T0}-a`);
		}
		for (const limit of [1, 2, 3, 4, 5, 11, 12]) {
			const pages = await walk(adapter, limit);
			expect(pages.flatMap((page) => page.ids)).toEqual(expected);
		}
	});

	test("bounds the page scan by the incarnation index", async () => {
		const database = memoryDatabase();
		const recorded = recordingExecutor(createBunSqliteExecutor(database));
		const adapter = await prepare(recorded.executor, new Clock(T0));
		await insertAudit(recorded.executor, { id: "e1", at: T0 });
		await insertAudit(recorded.executor, { id: "e2", at: T0 + 1 });
		const first = await adapter.listAuditEvents({
			tenantId: "tenant-a",
			resourceId: "history",
			limit: 1,
		});
		recorded.statements.length = 0;
		await adapter.listAuditEvents({
			tenantId: "tenant-a",
			resourceId: "history",
			limit: 1,
			cursor: first?.nextCursor as string,
		});
		const page = recorded.statements.find((statement) => statement.sql.includes("ORDER BY"));
		if (!page) throw new Error("expected the page statement");
		expect(page.sql).toContain(
			"AND occurred_at <= ? AND (occurred_at < ? OR (occurred_at = ? AND event_id < ? COLLATE BINARY))",
		);
		const plan = database
			.query<{ readonly detail: string }, SqlValue[]>(`EXPLAIN QUERY PLAN ${page.sql}`)
			.all(...(page.values as SqlValue[]))
			.map((row) => row.detail);
		expect(plan[0]).toBe(
			"SEARCH main.project_rolebook_audit USING INDEX project_rolebook_audit_incarnation_idx (tenant_id=? AND resource_id=? AND incarnation_id=? AND occurred_at<?)",
		);
	});

	test("carries the incarnation on snapshots, kept by a transfer and replaced by a re-creation", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter);
		const snapshot = async () =>
			(
				await adapter.readAccess({
					tenantId: "tenant-a",
					resourceId: "project-a",
					requiredEligibleSubjects: [owner],
				})
			)?.incarnationId;
		const batch = async () =>
			(
				await adapter.readAccessBatch({
					tenantId: "tenant-a",
					resourceIds: ["project-a"],
					requiredEligibleSubjects: [owner],
				})
			)[0]?.incarnationId;
		const first = await snapshot();
		expect(first).toBe((await stored(executor, "tenant-a")) as string);
		expect(await batch()).toBe(first as string);
		await grantAt(adapter, { subject: viewer, at: T0 + 1, id: "grant" });
		expect(await snapshot()).toBe(first as string);
		const list = (incarnationId: string | undefined, cursor?: string) =>
			adapter.listAuditEvents({
				tenantId: "tenant-a",
				resourceId: "project-a",
				limit: 1,
				...(incarnationId === undefined ? {} : { incarnationId }),
				...(cursor === undefined ? {} : { cursor }),
			});
		const pending = (incarnationId: string) =>
			adapter.listPendingInvitations({
				tenantId: "tenant-a",
				resourceId: "project-a",
				incarnationId,
			});
		const page = await list(first);
		expect(page?.events.map((event) => event.id)).toEqual(["grant"]);
		expect(await pending(first as string)).toEqual([]);
		expect(await list("stale")).toBeUndefined();
		expect(await list("stale", page?.nextCursor)).toBeUndefined();
		expect(await pending("stale")).toBeUndefined();

		await deleteResource(adapter, {
			resourceId: "project-a",
			idempotencyKey: "delete",
			at: T0 + 2,
		});
		// No live owner: a list read for the authorized incarnation answers undefined.
		expect(await list(first)).toBeUndefined();
		expect(await pending(first as string)).toBeUndefined();
		await seed(executor, adapter, "project-a", "tenant-a", T0 + 2);
		const second = await snapshot();
		expect(second).toMatch(/^[0-9a-f-]{36}$/);
		expect(second).not.toBe(first);
		expect(await list(first)).toBeUndefined();
		expect((await list(second))?.events.map((event) => event.action)).toEqual([
			"resource.initialized",
		]);
		// A cursor of the earlier incarnation with the live identifier is still refused.
		await expect(list(second, page?.nextCursor)).rejects.toBeInstanceOf(
			InvalidSqliteAuditCursorError,
		);
	});

	test("omits a missing identifier from a snapshot and mints one in the next write", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter);
		// An owner row an older instance wrote during a rollout.
		await executor.query(
			"UPDATE project_rolebook_owner SET incarnation_id = NULL WHERE resource_id = 'project-a'",
		);
		const state = await adapter.readAccess({
			tenantId: "tenant-a",
			resourceId: "project-a",
			requiredEligibleSubjects: [owner],
		});
		expect(state && Object.hasOwn(state, "incarnationId")).toBe(false);
		await expect(
			adapter.listPendingInvitations({
				tenantId: "tenant-a",
				resourceId: "project-a",
				incarnationId: "any",
			}),
		).rejects.toBeInstanceOf(SqliteSharingRowError);
		await grantAt(adapter, { subject: viewer, at: T0 + 1, id: "grant" });
		const minted = await stored(executor, "tenant-a");
		expect(minted).toMatch(/^[0-9a-f-]{36}$/);
		expect(
			(
				await executor.query<{ readonly incarnation_id: string }>(
					"SELECT incarnation_id FROM project_rolebook_audit WHERE event_id = 'grant'",
				)
			).rows,
		).toEqual([{ incarnation_id: minted as string }]);
		expect(await mutationHistory(adapter)).toEqual(["grant"]);
		// An empty identifier is repaired the same way.
		await executor.query(
			"UPDATE project_rolebook_owner SET incarnation_id = '' WHERE resource_id = 'project-a'",
		);
		await grantAt(adapter, { subject: invitee, at: T0 + 2, id: "second" });
		expect(await stored(executor, "tenant-a")).toMatch(/^[0-9a-f-]{36}$/);
		expect(await mutationHistory(adapter)).toEqual(["second"]);
	});
});

describe("SQLite lifecycle audit event IDs", () => {
	test("keeps prefix:key within MAX_OPAQUE_ID_LENGTH and digests a longer key", () => {
		const longKey = "k".repeat(200);
		const digest = createHash("sha256").update(longKey, "utf8").digest("hex");
		for (const prefix of ["resource.deleted", "resource.moved"] as const) {
			expect(lifecycleEventId(prefix, "short")).toBe(`${prefix}:short`);
			const exact = "e".repeat(MAX_OPAQUE_ID_LENGTH - prefix.length - 1);
			expect(lifecycleEventId(prefix, exact)).toBe(`${prefix}:${exact}`);
			expect(lifecycleEventId(prefix, `${exact}e`)).toBe(
				`${prefix}:${createHash("sha256").update(`${exact}e`, "utf8").digest("hex")}`,
			);
			expect(lifecycleEventId(prefix, longKey)).toBe(`${prefix}:${digest}`);
			expect(lifecycleEventId(prefix, longKey)).toHaveLength(prefix.length + 65);
		}
	});

	test("takes the digest form for a key whose readable ID could not be issued as a cursor", () => {
		const key = "\u0001".repeat(100);
		expect(`resource.deleted:${key}`.length).toBeLessThanOrEqual(MAX_OPAQUE_ID_LENGTH);
		expect(lifecycleEventId("resource.deleted", key)).toBe(
			`resource.deleted:${createHash("sha256").update(key, "utf8").digest("hex")}`,
		);
		// Escapes that still leave room for a cursor keep the readable form.
		expect(lifecycleEventId("resource.moved", "\u0001".repeat(10))).toBe(
			`resource.moved:${"\u0001".repeat(10)}`,
		);
	});

	test("takes the digest form for a key that already reads as a digest", () => {
		const digestShaped = "a".repeat(64);
		const digest = createHash("sha256").update(digestShaped, "utf8").digest("hex");
		expect(lifecycleEventId("resource.deleted", digestShaped)).toBe(`resource.deleted:${digest}`);
		expect(lifecycleEventId("resource.moved", "0".repeat(64))).not.toBe(
			`resource.moved:${"0".repeat(64)}`,
		);
		// One character short, or not lowercase hex: the readable form.
		for (const key of ["a".repeat(63), "A".repeat(64), `${"a".repeat(63)}g`, "a".repeat(65)]) {
			expect(lifecycleEventId("resource.deleted", key)).toBe(`resource.deleted:${key}`);
		}
	});

	test.each([
		["an empty", ""],
		["an over-long", "x".repeat(MAX_AUDIT_EVENT_ID_LENGTH + 1)],
		["a cursor-poisoning", "\u0001".repeat(120)],
	])("refuses %s mutation event ID at write time and writes nothing", async (_label, id) => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter);
		const before = await revision(adapter);
		const error = await grantAt(adapter, { subject: viewer, at: T0 + 1, id }).catch(
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(RangeError);
		expect((error as Error).message).toBe(
			`audit event id must be a string of 1 to ${MAX_AUDIT_EVENT_ID_LENGTH} characters that can be issued as a cursor`,
		);
		expect(await revision(adapter)).toBe(before);
		expect(await members(adapter)).toEqual([]);
		expect(await auditIds(executor, "member.granted")).toEqual([]);
		// The widest ID is written and listed.
		const widest = "w".repeat(MAX_AUDIT_EVENT_ID_LENGTH);
		await grantAt(adapter, { subject: viewer, at: T0 + 1, id: widest });
		expect(await mutationHistory(adapter)).toEqual([widest]);
	});

	test("writes a deletion event under a digest ID for a 200-character key and replays it", async () => {
		const { executor, adapter } = await setup(new Clock(T0));
		await seed(executor, adapter, "short-key");
		await seed(executor, adapter, "long-key");
		const longKey = "k".repeat(200);
		expect(
			await deleteResource(adapter, {
				resourceId: "short-key",
				idempotencyKey: "delete",
				at: T0 + 1,
			}),
		).toBe("applied");
		expect(
			await deleteResource(adapter, {
				resourceId: "long-key",
				idempotencyKey: longKey,
				at: T0 + 1,
			}),
		).toBe("applied");
		const digestId = `resource.deleted:${createHash("sha256").update(longKey, "utf8").digest("hex")}`;
		expect(await auditIds(executor, "resource.deleted")).toEqual(
			["resource.deleted:delete", digestId].sort(),
		);
		// A replay of the same command is idempotent and writes no second event.
		await seed(executor, adapter, "long-key", "tenant-a", T0 + 2);
		expect(
			await adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceDeletedInTransaction(transaction, {
					tenantId: "tenant-a",
					resourceId: "long-key",
					actor: owner,
					requiredEligibleSubjects: [],
					idempotencyKey: longKey,
					idempotencyFingerprint: `fingerprint-${longKey}`,
					occurredAt: new Date(T0 + 3),
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					deleteResource: async () => "applied",
				}),
			),
		).toBe("already_applied");
		expect(await auditIds(executor, "resource.deleted")).toHaveLength(2);
	});
});

describe("SQLite expiry and history through libSQL", () => {
	test("replaces an expired row, keeps a live one, and pages audit history", async () => {
		const directory = temporaryDirectory();
		const client = createClient({ url: `file:${join(directory.path, "libsql.db")}` });
		try {
			const executor = createLibsqlExecutor(client);
			await executor.query("PRAGMA journal_mode = WAL");
			const clock = new Clock(T0);
			const adapter = await prepare(executor, clock);
			await seed(executor, adapter);
			await insertMember(executor, viewer, "viewer", T0 + HOUR);
			expect(await apply(adapter, { kind: "grantRole", subject: viewer, role: "editor" })).toEqual({
				status: "invalid",
				reason: "member_exists",
			});
			clock.set(T0 + HOUR);
			expect(
				await apply(adapter, {
					kind: "grantRole",
					subject: viewer,
					role: "editor",
					expiresAt: new Date(T0 + 2 * HOUR),
				}),
			).toEqual({ status: "applied", sharingRevision: expect.any(String) });
			expect(await members(adapter)).toEqual([
				{ id: "viewer", role: "editor", expiresAt: T0 + 2 * HOUR },
			]);
			await apply(adapter, {
				kind: "changeRole",
				subject: viewer,
				role: "viewer",
				expiresAt: null,
			});
			expect(await members(adapter)).toEqual([
				{ id: "viewer", role: "viewer", expiresAt: undefined },
			]);
			const pages = await walk(adapter, 1, "project-a");
			expect(pages.map((page) => page.ids.length)).toEqual([1, 1, 1]);
			expect(pages.at(-1)?.exhausted).toBe(true);
		} finally {
			client.close();
			directory.dispose();
		}
	});
});
