import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ResourceRef } from "@rolebook/core";
import type { ApplyMutationRequest } from "@rolebook/sharing";
import { createBunSqliteExecutor, type OwnedExecutor } from "../src/bun.js";
import {
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	isRetryableBusyError,
	type ParameterizedSqliteExecutor,
	type SqliteEligibilityFence,
	type SqliteSharingAdapter,
	withImmediateRetry,
	withImmediateTransaction,
} from "../src/index.js";
import { APPLICATION_SCHEMA, deferred, resource, temporaryDirectory } from "./support.js";

/*
 * Real multi-connection contention: every connection is its own bun:sqlite `Database` on one
 * temp-file database in WAL mode, with `busy_timeout` 0 so a writer that finds the lock held gets
 * SQLITE_BUSY immediately and the adapter's asynchronous retry has to wait it out. A gate inside
 * the first writer's identity fence holds the write lock open across real event-loop turns while
 * the competing connection is observed failing with SQLITE_BUSY.
 *
 * Every connection runs with `synchronous = OFF`. These tests exercise locking, which syncing does
 * not change, and each WAL commit's fsync blocks the event loop: on a shared CI disk a few
 * multi-second fsyncs while migrating and seeding pushed a test past its timeout before any
 * contention began, and the timed-out test's work then ran into the next test's closed databases.
 */

const now = new Date("2026-08-30T00:00:00.000Z");
const fastRetry = { attempts: 100, backoffMs: () => 2 } as const;

function ref(id: string): ResourceRef {
	return Object.freeze({ type: "user", id });
}

function mutationRequest(input: {
	readonly expectedSharingRevision: string;
	readonly actor: ResourceRef;
	readonly subjects: readonly ResourceRef[];
	readonly mutation: ApplyMutationRequest["mutation"];
	readonly action: ApplyMutationRequest["audit"]["action"];
	readonly idempotencyKey: string;
}): ApplyMutationRequest {
	return {
		tenantId: "tenant-a",
		resourceId: "project-a",
		expectedResourceVersion: "v1",
		expectedSharingRevision: input.expectedSharingRevision,
		actor: input.actor,
		requiredEligibleSubjects: input.subjects,
		mutation: input.mutation,
		audit: {
			id: `audit-${input.idempotencyKey}`,
			tenantId: "tenant-a",
			resourceType: "project",
			resourceId: "project-a",
			actor: input.actor,
			action: input.action,
			occurredAt: now,
			idempotencyKey: input.idempotencyKey,
		},
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint: `fingerprint-${input.idempotencyKey}`,
	};
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

/** Counts the transactions on one connection that failed because another held the lock. */
function observeBusy(executor: ParameterizedSqliteExecutor) {
	let busy = 0;
	const observed: ParameterizedSqliteExecutor = {
		query: (sql, values) => executor.query(sql, values),
		async transaction(options, operation) {
			try {
				return await executor.transaction(options, operation);
			} catch (error) {
				if (isRetryableBusyError(error)) busy += 1;
				throw error;
			}
		},
	};
	return { executor: observed, busy: () => busy };
}

const baseFence = createSqliteMembershipEligibilityFence({
	table: "member",
	tenantColumn: "organization_id",
	subjectIdColumn: "user_id",
});

/**
 * Holds the write lock of the first mutation that passes its identity fence until `release`.
 * Whichever connection takes the lock first is the one held.
 */
function gatedFence() {
	const locked = deferred();
	const release = deferred();
	let armed = false;
	let used = false;
	const fence: SqliteEligibilityFence = async (input) => {
		const current = await baseFence(input);
		if (armed && !used && current) {
			used = true;
			locked.resolve();
			await release.promise;
		}
		return current;
	};
	return {
		fence,
		locked,
		release,
		arm() {
			armed = true;
		},
	};
}

interface Harness {
	readonly path: string;
	connection(): Database;
	executor(): ReturnType<typeof observeBusy>;
	adapter(
		executor: ParameterizedSqliteExecutor,
		fence?: SqliteEligibilityFence,
	): SqliteSharingAdapter;
	count(sql: string, values?: readonly string[]): Promise<number>;
	seed(owner: ResourceRef, members: readonly ResourceRef[]): Promise<void>;
	dispose(): void;
}

async function createHarness(): Promise<Harness> {
	const directory = temporaryDirectory();
	const path = join(directory.path, "sharing.db");
	const connections: Database[] = [];
	const executors: OwnedExecutor[] = [];
	/** A new connection to the file; the executors below each open their own and hold it alone. */
	const open = () => {
		const database = new Database(path);
		database.run("PRAGMA busy_timeout = 0");
		database.run("PRAGMA synchronous = OFF");
		return database;
	};
	const connection = () => {
		const database = open();
		connections.push(database);
		return database;
	};
	const ownExecutor = () => {
		const executor = createBunSqliteExecutor(open);
		executors.push(executor);
		return executor;
	};
	const setup = connection();
	expect(setup.query("PRAGMA journal_mode = WAL").get()).toEqual({ journal_mode: "wal" });
	for (const statement of APPLICATION_SCHEMA) setup.run(statement);
	const setupExecutor = ownExecutor();
	await applyResourceSharingMigrations(setupExecutor, resource);
	const harness: Harness = {
		path,
		connection,
		executor: () => observeBusy(ownExecutor()),
		adapter: (executor, fence = baseFence) =>
			createSqliteSharingAdapter({
				executor,
				resource,
				lockEligibleSubjects: fence,
				busyRetry: fastRetry,
			}),
		async count(sql, values = []) {
			const row = (await setupExecutor.query<{ readonly count: number }>(sql, values)).rows[0];
			return Number(row?.count);
		},
		async seed(owner, members) {
			for (const subject of [owner, ...members]) {
				await setupExecutor.query("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [
					"tenant-a",
					subject.id,
				]);
			}
			const adapter = harness.adapter(setupExecutor);
			await withImmediateTransaction(setupExecutor, async (transaction) => {
				await transaction.query(
					"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant-a', 'project-a', 'v1', 'private')",
				);
				await expect(
					adapter.initializeResourceInTransaction(transaction, {
						tenantId: "tenant-a",
						resourceId: "project-a",
						owner,
						actor: owner,
						occurredAt: now,
					}),
				).resolves.toBe("applied");
			});
		},
		dispose() {
			for (const executor of executors.splice(0)) void executor.close();
			for (const database of connections.splice(0)) database.close();
			directory.dispose();
		},
	};
	return harness;
}

const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.dispose();
});

async function harness(): Promise<Harness> {
	const created = await createHarness();
	harnesses.push(created);
	return created;
}

describe("SQLite multi-connection concurrency contract (WAL, temp file)", () => {
	test("a membership delete waits for an in-flight grant, and the grant's fence fails closed afterwards", async () => {
		const test = await harness();
		const owner = ref("owner");
		const viewer = ref("viewer");
		await test.seed(owner, [viewer]);
		const gate = gatedFence();
		const granting = test.executor();
		const adapter = test.adapter(granting.executor, gate.fence);
		const grant = mutationRequest({
			expectedSharingRevision: "0",
			actor: owner,
			subjects: [owner, viewer],
			mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			action: "member.granted",
			idempotencyKey: "grant-viewer",
		});
		gate.arm();
		const applying = adapter.applyMutation(grant);
		await gate.locked.promise;

		// Another connection revokes the viewer's workspace membership while the grant holds the lock.
		const deleting = test.executor();
		let deleted = false;
		const deletion = withImmediateRetry(
			deleting.executor,
			async (transaction) => {
				const removed = await transaction.query(
					"DELETE FROM member WHERE organization_id = ? AND user_id = ?",
					["tenant-a", viewer.id],
				);
				deleted = true;
				return removed.rowCount;
			},
			fastRetry,
		);
		await waitFor(() => deleting.busy() >= 3, "the deleting connection to observe SQLITE_BUSY");
		expect(deleted).toBe(false);
		gate.release.resolve();
		await expect(applying).resolves.toEqual({ status: "applied", sharingRevision: "1" });
		await expect(deletion).resolves.toBe(1);

		// The grant committed before the revocation; every later read and write now fails closed.
		const reader = test.adapter(test.executor().executor);
		await expect(
			reader.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [viewer],
			}),
		).resolves.toBeUndefined();
		await expect(
			reader.applyMutation(
				mutationRequest({
					expectedSharingRevision: "1",
					actor: owner,
					subjects: [owner, viewer],
					mutation: { kind: "changeRole", subject: viewer, role: "editor" },
					action: "member.role_changed",
					idempotencyKey: "promote-viewer",
				}),
			),
		).resolves.toEqual({ status: "invalid", reason: "identity_ineligible" });
		expect(
			await test.count(
				"SELECT count(*) AS count FROM project_rolebook_audit WHERE action = 'member.granted'",
			),
		).toBe(1);
		expect(
			await test.count(
				"SELECT count(*) AS count FROM project_rolebook_idempotency WHERE idempotency_key = ?",
				[grant.idempotencyKey],
			),
		).toBe(1);
	}, 15_000);

	test("a grant waiting behind a membership delete sees the revocation and is rejected", async () => {
		const test = await harness();
		const owner = ref("owner");
		const viewer = ref("viewer");
		await test.seed(owner, [viewer]);
		const deleting = test.executor();
		const locked = deferred();
		const release = deferred();
		const deletion = withImmediateRetry(
			deleting.executor,
			async (transaction) => {
				await transaction.query("DELETE FROM member WHERE organization_id = ? AND user_id = ?", [
					"tenant-a",
					viewer.id,
				]);
				locked.resolve();
				await release.promise;
			},
			fastRetry,
		);
		await locked.promise;
		const granting = test.executor();
		const applying = test.adapter(granting.executor).applyMutation(
			mutationRequest({
				expectedSharingRevision: "0",
				actor: owner,
				subjects: [owner, viewer],
				mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
				action: "member.granted",
				idempotencyKey: "grant-viewer",
			}),
		);
		await waitFor(() => granting.busy() >= 3, "the granting connection to observe SQLITE_BUSY");
		release.resolve();
		await deletion;
		await expect(applying).resolves.toEqual({ status: "invalid", reason: "identity_ineligible" });
		expect(await test.count("SELECT count(*) AS count FROM project_rolebook_member")).toBe(0);
		expect(await test.count("SELECT count(*) AS count FROM project_rolebook_idempotency")).toBe(0);
	}, 15_000);

	test("permits one concurrent ownership transfer and preserves ownership, audit, and idempotency", async () => {
		const test = await harness();
		const owner = ref("owner");
		const editor = ref("editor");
		const viewer = ref("viewer");
		await test.seed(owner, [editor, viewer]);
		const gate = gatedFence();
		const first = test.executor();
		const second = test.executor();
		const transferA = test.adapter(first.executor, gate.fence);
		const transferB = test.adapter(second.executor, gate.fence);
		const toEditor = mutationRequest({
			expectedSharingRevision: "0",
			actor: owner,
			subjects: [owner, editor],
			mutation: { kind: "transferOwnership", to: editor, formerOwnerRole: "viewer" },
			action: "ownership.transferred",
			idempotencyKey: "transfer-editor",
		});
		const toViewer = mutationRequest({
			expectedSharingRevision: "0",
			actor: owner,
			subjects: [owner, viewer],
			mutation: { kind: "transferOwnership", to: viewer, formerOwnerRole: "viewer" },
			action: "ownership.transferred",
			idempotencyKey: "transfer-viewer",
		});
		gate.arm();
		const racing = Promise.all([
			transferA.applyMutation(toEditor),
			transferB.applyMutation(toViewer),
		]);
		await gate.locked.promise;
		await waitFor(
			() => first.busy() + second.busy() >= 3,
			"the second transfer to observe SQLITE_BUSY",
		);
		gate.release.resolve();
		const results = await racing;
		expect(results.filter((result) => result.status === "applied")).toEqual([
			{ status: "applied", sharingRevision: "1" },
		]);
		expect(results.filter((result) => result.status === "conflict")).toHaveLength(1);
		const editorWon = results[0]?.status === "applied";
		const snapshot = await transferA.readAccess({
			tenantId: "tenant-a",
			resourceId: "project-a",
			requiredEligibleSubjects: [owner],
		});
		expect(snapshot?.sharingRevision).toBe("1");
		expect(snapshot?.ownership.subject).toEqual(editorWon ? editor : viewer);
		expect(snapshot?.memberships.filter((member) => member.subject.id === owner.id)).toEqual([
			expect.objectContaining({ role: "viewer" }),
		]);
		const winner = editorWon ? toEditor : toViewer;
		const loser = editorWon ? toViewer : toEditor;
		for (const adapter of [transferA, transferB]) {
			await expect(adapter.applyMutation(winner)).resolves.toEqual({
				status: "already_applied",
				sharingRevision: "1",
			});
		}
		expect(
			await test.count(
				"SELECT count(*) AS count FROM project_rolebook_audit WHERE action = 'ownership.transferred'",
			),
		).toBe(1);
		expect(
			await test.count(
				"SELECT count(*) AS count FROM project_rolebook_idempotency WHERE idempotency_key = ?",
				[loser.idempotencyKey],
			),
		).toBe(0);
		expect(await test.count("SELECT count(*) AS count FROM project_rolebook_owner")).toBe(1);
	}, 15_000);

	test.each([
		["consume", true],
		["revoke", false],
	])(
		"lets the invitation %s that takes the lock first win, then makes it replay-safe",
		async (_winner, consumeFirst) => {
			const test = await harness();
			const owner = ref("owner");
			const invitee = ref("invitee");
			await test.seed(owner, [invitee]);
			await expect(
				test.adapter(test.executor().executor).applyMutation(
					mutationRequest({
						expectedSharingRevision: "0",
						actor: owner,
						subjects: [owner],
						mutation: {
							kind: "issueInvitation",
							invitation: {
								id: "invite-1",
								recipient: { type: "subject", subject: invitee },
								role: "viewer",
								tokenDigest: "digest-invite-1",
								expiresAt: new Date(Date.now() + 86_400_000),
								createdAt: now,
								createdBy: owner,
							},
						},
						action: "invitation.issued",
						idempotencyKey: "issue-invite-1",
					}),
				),
			).resolves.toEqual({ status: "applied", sharingRevision: "1" });
			const consume = mutationRequest({
				expectedSharingRevision: "1",
				actor: invitee,
				subjects: [invitee],
				mutation: {
					kind: "consumeInvitation",
					invitationId: "invite-1",
					tokenDigest: "digest-invite-1",
					subject: invitee,
					recipient: { type: "subject", subject: invitee },
					consumedAt: now,
				},
				action: "invitation.consumed",
				idempotencyKey: "consume-invite-1",
			});
			const revoke = mutationRequest({
				expectedSharingRevision: "1",
				actor: owner,
				subjects: [owner],
				mutation: {
					kind: "revokeInvitation",
					invitationId: "invite-1",
					revokedAt: now,
					revokedBy: owner,
				},
				action: "invitation.revoked",
				idempotencyKey: "revoke-invite-1",
			});
			await raceInvitation(test, consume, revoke, consumeFirst);
		},
		15_000,
	);

	test("duplicate deliveries of one command from several connections commit exactly once", async () => {
		const test = await harness();
		const owner = ref("owner");
		const viewer = ref("viewer");
		await test.seed(owner, [viewer]);
		const grant = mutationRequest({
			expectedSharingRevision: "0",
			actor: owner,
			subjects: [owner, viewer],
			mutation: { kind: "grantRole", subject: viewer, role: "viewer" },
			action: "member.granted",
			idempotencyKey: "grant-viewer",
		});
		const connections = Array.from({ length: 6 }, () => test.executor());
		const results = await Promise.all(
			connections.map((connection) => test.adapter(connection.executor).applyMutation(grant)),
		);
		expect(results.filter((result) => result.status === "applied")).toEqual([
			{ status: "applied", sharingRevision: "1" },
		]);
		expect(results.filter((result) => result.status === "already_applied")).toHaveLength(5);
		expect(
			await test.count(
				"SELECT count(*) AS count FROM project_rolebook_audit WHERE action = 'member.granted'",
			),
		).toBe(1);
	}, 15_000);

	test("a reader on another connection keeps its WAL snapshot while a write is held, then sees the commit", async () => {
		const test = await harness();
		const owner = ref("owner");
		await test.seed(owner, []);
		const writing = test.executor();
		const locked = deferred();
		const release = deferred();
		const write = writing.executor.transaction({ behavior: "immediate" }, async (transaction) => {
			await transaction.query(
				"UPDATE project SET visibility = 'public', rolebook_sharing_revision = 1 WHERE id = 'project-a'",
			);
			locked.resolve();
			await release.promise;
		});
		await locked.promise;
		const reading = test.executor();
		const reader = test.adapter(reading.executor);
		const read = () =>
			reader.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [owner],
			});
		// The read neither waits nor fails while the writer holds the lock.
		await expect(read()).resolves.toMatchObject({
			sharingRevision: "0",
			resource: { attributes: { visibility: "private" } },
		});
		expect(reading.busy()).toBe(0);
		release.resolve();
		await write;
		await expect(read()).resolves.toMatchObject({
			sharingRevision: "1",
			resource: { attributes: { visibility: "public" } },
		});
		expect(reading.busy()).toBe(0);
	}, 15_000);

	test("one command replayed from separate processes commits exactly once", async () => {
		const test = await harness();
		const owner = ref("owner");
		await test.seed(owner, [ref("member-0")]);
		const worker = join(import.meta.dir, "fixtures", "grant-worker.ts");
		const processes = Array.from({ length: 4 }, (_, index) =>
			Bun.spawn([process.execPath, worker, test.path, String(index), "1", "replay"], {
				stdout: "pipe",
				stderr: "pipe",
			}),
		);
		const outcomes = await Promise.all(
			processes.map(async (child) => ({
				code: await child.exited,
				stdout: await new Response(child.stdout).text(),
				stderr: await new Response(child.stderr).text(),
			})),
		);
		for (const outcome of outcomes) {
			expect({ code: outcome.code, stderr: outcome.stderr }).toEqual({ code: 0, stderr: "" });
		}
		const results = outcomes.map((outcome) => JSON.parse(outcome.stdout));
		expect(results.filter((result) => result.status === "applied")).toEqual([
			{ status: "applied", sharingRevision: "1" },
		]);
		expect(results.filter((result) => result.status === "already_applied")).toEqual(
			Array.from({ length: 3 }, () => ({ status: "already_applied", sharingRevision: "1" })),
		);
		expect(
			await test.count(
				"SELECT count(*) AS count FROM project_rolebook_audit WHERE action = 'member.granted'",
			),
		).toBe(1);
		expect(await test.count("SELECT count(*) AS count FROM project_rolebook_member")).toBe(1);
	}, 60_000);

	// Workers retry SQLITE_BUSY until a 30 s deadline; the 60 s test timeout lets that deadline,
	// not the runner, report a genuine livelock.
	test("concurrent grants from separate processes serialize through the write lock", async () => {
		const test = await harness();
		const owner = ref("owner");
		const workers = 4;
		const grantsPerWorker = 5;
		const subjects = Array.from({ length: workers * grantsPerWorker }, (_, index) =>
			ref(`member-${index}`),
		);
		await test.seed(owner, subjects);
		const worker = join(import.meta.dir, "fixtures", "grant-worker.ts");
		const processes = Array.from({ length: workers }, (_, index) =>
			Bun.spawn([process.execPath, worker, test.path, String(index), String(grantsPerWorker)], {
				stdout: "pipe",
				stderr: "pipe",
			}),
		);
		const outcomes = await Promise.all(
			processes.map(async (child) => ({
				code: await child.exited,
				stdout: await new Response(child.stdout).text(),
				stderr: await new Response(child.stderr).text(),
			})),
		);
		for (const outcome of outcomes) {
			expect({ code: outcome.code, stderr: outcome.stderr }).toEqual({ code: 0, stderr: "" });
		}
		const report = outcomes.map((outcome) => JSON.parse(outcome.stdout) as { conflicts: number });
		const total = workers * grantsPerWorker;
		const revisions = await test.count(
			"SELECT rolebook_sharing_revision AS count FROM project WHERE workspace_id = 'tenant-a' AND id = 'project-a'",
		);
		expect(revisions).toBe(total);
		expect(await test.count("SELECT count(*) AS count FROM project_rolebook_member")).toBe(total);
		expect(
			await test.count(
				"SELECT count(DISTINCT resulting_sharing_revision) AS count FROM project_rolebook_idempotency",
			),
		).toBe(total);
		expect(
			await test.count(
				"SELECT count(*) AS count FROM project_rolebook_audit WHERE action = 'member.granted'",
			),
		).toBe(total);
		// Each worker re-reads the revision after a lost compare-and-increment; the counts are
		// reported for diagnosis only, since scheduling decides how many races there are.
		expect(report.every((entry) => entry.conflicts >= 0)).toBe(true);
	}, 60_000);
});

async function raceInvitation(
	test: Harness,
	consume: ApplyMutationRequest,
	revoke: ApplyMutationRequest,
	consumeFirst: boolean,
): Promise<void> {
	const gate = gatedFence();
	const consuming = test.executor();
	const revoking = test.executor();
	const consumeAdapter = test.adapter(consuming.executor, gate.fence);
	const revokeAdapter = test.adapter(revoking.executor, gate.fence);
	gate.arm();
	const [firstAdapter, firstRequest, secondAdapter, secondRequest] = consumeFirst
		? ([consumeAdapter, consume, revokeAdapter, revoke] as const)
		: ([revokeAdapter, revoke, consumeAdapter, consume] as const);
	const firstResult = firstAdapter.applyMutation(firstRequest);
	await gate.locked.promise;
	const secondResult = secondAdapter.applyMutation(secondRequest);
	await waitFor(
		() => consuming.busy() + revoking.busy() >= 3,
		"the losing invitation transaction to observe SQLITE_BUSY",
	);
	gate.release.resolve();
	await expect(firstResult).resolves.toEqual({ status: "applied", sharingRevision: "2" });
	await expect(secondResult).resolves.toEqual({ status: "conflict" });
	const invitation = await consumeAdapter.readInvitation({
		tenantId: "tenant-a",
		resourceId: "project-a",
		invitationId: "invite-1",
	});
	expect(Boolean(invitation?.consumedAt)).toBe(consumeFirst);
	expect(Boolean(invitation?.revokedAt)).toBe(!consumeFirst);
	// The winner replays from either connection; the loser, retried at the new revision, cannot
	// undo the winner because the invitation is no longer pending.
	for (const adapter of [consumeAdapter, revokeAdapter]) {
		await expect(adapter.applyMutation(firstRequest)).resolves.toEqual({
			status: "already_applied",
			sharingRevision: "2",
		});
	}
	await expect(
		secondAdapter.applyMutation({ ...secondRequest, expectedSharingRevision: "2" }),
	).resolves.toEqual({ status: "invalid", reason: "invitation_unavailable" });
	expect(
		await test.count(
			"SELECT count(*) AS count FROM project_rolebook_member WHERE subject_id = 'invitee'",
		),
	).toBe(consumeFirst ? 1 : 0);
	expect(
		await test.count(
			"SELECT count(*) AS count FROM project_rolebook_audit WHERE action IN ('invitation.consumed', 'invitation.revoked')",
		),
	).toBe(1);
}
