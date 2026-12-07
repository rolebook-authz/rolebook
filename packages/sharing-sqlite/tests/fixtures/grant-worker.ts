/**
 * One process of the multi-process concurrency tests. By default it grants `count` memberships on
 * the shared resource from its own connection, re-reading the sharing revision whenever another
 * process won the compare-and-increment, and prints `{ conflicts }` as JSON. With the `replay`
 * mode it applies one shared command (the same idempotency key in every process) and prints
 * `{ status }`.
 */
import { Database } from "bun:sqlite";
import { createBunSqliteExecutor } from "../../src/bun.js";
import {
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	isRetryableBusyError,
} from "../../src/index.js";
import { resource } from "../support.js";

const [path, workerArgument, countArgument, mode] = process.argv.slice(2);
if (!path || workerArgument === undefined || countArgument === undefined) {
	throw new Error("usage: grant-worker <database> <worker> <count>");
}
const worker = Number(workerArgument);
const count = Number(countArgument);
const database = new Database(path);
database.run("PRAGMA busy_timeout = 0");
// Like the test harness: locking is under test, and an fsync per commit only adds disk latency.
database.run("PRAGMA synchronous = OFF");
const adapter = createSqliteSharingAdapter({
	executor: createBunSqliteExecutor(database),
	resource,
	lockEligibleSubjects: createSqliteMembershipEligibilityFence({
		table: "member",
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	}),
	busyRetry: { attempts: 100, backoffMs: () => 1 + Math.floor(Math.random() * 5) },
});
const owner = { type: "user", id: "owner" } as const;

/*
 * The adapter's own busy retry is bounded by attempts (at most 100), which a loaded container can
 * exhaust while the other processes legitimately hold the write lock. The worker therefore retries
 * a call that still failed SQLITE_BUSY until a wall-clock deadline, with the same 1-5 ms jitter.
 * Only busy errors are retried, and a genuine livelock still fails once the deadline passes.
 */
const BUSY_DEADLINE_MS = 30_000;
const deadline = Date.now() + BUSY_DEADLINE_MS;
async function untilDeadline<T>(operation: () => Promise<T>): Promise<T> {
	for (;;) {
		try {
			return await operation();
		} catch (error) {
			if (!isRetryableBusyError(error) || Date.now() >= deadline) throw error;
			await Bun.sleep(1 + Math.floor(Math.random() * 5));
		}
	}
}
if (mode === "replay") {
	const subject = { type: "user", id: "member-0" } as const;
	const result = await untilDeadline(() =>
		adapter.applyMutation({
			tenantId: "tenant-a",
			resourceId: "project-a",
			expectedResourceVersion: "v1",
			expectedSharingRevision: "0",
			actor: owner,
			requiredEligibleSubjects: [owner, subject],
			mutation: { kind: "grantRole", subject, role: "viewer" },
			audit: {
				id: "audit-shared",
				tenantId: "tenant-a",
				resourceType: "project",
				resourceId: "project-a",
				actor: owner,
				action: "member.granted",
				occurredAt: new Date("2026-08-30T00:00:00.000Z"),
				idempotencyKey: "shared",
			},
			idempotencyKey: "shared",
			idempotencyFingerprint: "shared",
		}),
	);
	database.close();
	process.stdout.write(JSON.stringify(result));
	process.exit(0);
}
let conflicts = 0;
for (let index = 0; index < count; index += 1) {
	const subject = { type: "user", id: `member-${worker * count + index}` } as const;
	for (;;) {
		const snapshot = await untilDeadline(() =>
			adapter.readAccess({
				tenantId: "tenant-a",
				resourceId: "project-a",
				requiredEligibleSubjects: [owner],
			}),
		);
		if (!snapshot) throw new Error("resource is not readable");
		const key = `grant-${subject.id}`;
		const result = await untilDeadline(() =>
			adapter.applyMutation({
				tenantId: "tenant-a",
				resourceId: "project-a",
				expectedResourceVersion: snapshot.resourceVersion,
				expectedSharingRevision: snapshot.sharingRevision,
				actor: owner,
				requiredEligibleSubjects: [owner, subject],
				mutation: { kind: "grantRole", subject, role: "viewer" },
				audit: {
					id: `audit-${key}`,
					tenantId: "tenant-a",
					resourceType: "project",
					resourceId: "project-a",
					actor: owner,
					action: "member.granted",
					occurredAt: new Date(),
					idempotencyKey: key,
				},
				idempotencyKey: key,
				idempotencyFingerprint: key,
			}),
		);
		if (result.status === "applied") break;
		if (result.status !== "conflict") throw new Error(`unexpected ${JSON.stringify(result)}`);
		conflicts += 1;
	}
}
database.close();
process.stdout.write(JSON.stringify({ conflicts }));
