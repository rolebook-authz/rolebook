import { describe, expect, test } from "bun:test";
import {
	applyResourceSharingMigrations,
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
	withImmediateTransaction,
	type SqliteSharingAdapter,
} from "../src/index.js";
import { APPLICATION_SCHEMA, ContractClock, memoryExecutor, resource, sqlRun } from "./support.js";

/**
 * `readCommandPreviewFacts` answers three different things: the stored-state facts, `null`
 * for a resource that is gone or has no sharing owner (changed evidence, which the preview
 * answers as `CONFLICT`), and `undefined` for evidence that cannot be established (a
 * malformed or duplicate row, answered as `PREVIEW_UNAVAILABLE`).
 */

const tenantId = "tenant_a";
const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const projectId = "project_1";

async function setup() {
	const database = memoryExecutor();
	const executor = database;
	for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
	await applyResourceSharingMigrations(executor, resource);
	await executor.query("INSERT INTO member (organization_id, user_id) VALUES (?, ?)", [
		tenantId,
		owner.id,
	]);
	const clock = new ContractClock();
	const membershipFence = createSqliteMembershipEligibilityFence({
		table: "member",
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});
	const adapter: SqliteSharingAdapter = createSqliteSharingAdapter({
		clock,
		executor,
		resource,
		lockEligibleSubjects: membershipFence,
		readEligibleSubjects: async (input) => ({
			eligible: (await membershipFence(input)) === true,
			expiryDependencies: [],
		}),
	});
	await withImmediateTransaction(executor, async (transaction) => {
		await transaction.query(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)",
			[tenantId, projectId, "v1", "private"],
		);
		const initialized = await adapter.initializeResourceInTransaction(transaction, {
			tenantId,
			resourceId: projectId,
			owner,
			actor: owner,
			occurredAt: clock.now(),
		});
		if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
	});
	const facts = () =>
		adapter.readCommandPreviewFacts?.({
			tenantId,
			resourceId: projectId,
			resourceVersion: "v1",
			sharingRevision: "1",
			mutationKind: "changeRole",
			subject: viewer,
		});
	return { adapter, database, executor, facts };
}

describe("SQLite readCommandPreviewFacts evidence classes", () => {
	test("a healthy resource returns the stored-state facts", async () => {
		const { facts } = await setup();
		await expect(facts()).resolves.toMatchObject({
			resourceVersion: "v1",
			membership: { stored: null, live: false },
		});
	});

	test("no sharing owner after delete and same-id reinsert is null, not undefined", async () => {
		const { executor, facts } = await setup();
		await executor.query(
			"DELETE FROM project_rolebook_owner WHERE tenant_id = ? AND resource_id = ?",
			[tenantId, projectId],
		);
		await executor.query("DELETE FROM project WHERE workspace_id = ? AND id = ?", [
			tenantId,
			projectId,
		]);
		await executor.query(
			"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, ?, ?)",
			[tenantId, projectId, "v1", "private"],
		);
		await expect(facts()).resolves.toBeNull();
	});

	test("a malformed owner row is undefined, not null", async () => {
		const { executor, facts } = await setup();
		await executor.query(
			"UPDATE project_rolebook_owner SET subject_id = '' WHERE tenant_id = ? AND resource_id = ?",
			[tenantId, projectId],
		);
		await expect(facts()).resolves.toBeUndefined();
	});

	test("duplicate resource rows are undefined, not the first row", async () => {
		const { database, facts } = await setup();
		// The application schema's primary key forbids duplicates; rebuild the table without
		// it to prove preview evidence still fails closed on a damaged database. Ordinary
		// reads keep their first-row behavior: this refusal is preview-only.
		await sqlRun(database, "PRAGMA foreign_keys=OFF");
		await sqlRun(database, "PRAGMA legacy_alter_table=ON");
		await sqlRun(database, "ALTER TABLE project RENAME TO project_pk");
		await sqlRun(database, "CREATE TABLE project AS SELECT * FROM project_pk");
		await sqlRun(database, "INSERT INTO project SELECT * FROM project_pk");
		await expect(facts()).resolves.toBeUndefined();
	});

	test("duplicate owner rows are undefined, not null", async () => {
		const { database, facts } = await setup();
		// The shipped schema's primary key forbids duplicates; rebuild the table without it
		// to prove the read still refuses duplicate evidence on a damaged database.
		await sqlRun(
			database,
			"ALTER TABLE project_rolebook_owner RENAME TO project_rolebook_owner_pk",
		);
		await sqlRun(
			database,
			"CREATE TABLE project_rolebook_owner AS SELECT * FROM project_rolebook_owner_pk",
		);
		await sqlRun(
			database,
			"INSERT INTO project_rolebook_owner SELECT * FROM project_rolebook_owner_pk",
		);
		await expect(facts()).resolves.toBeUndefined();
	});

	test("a proposed expiry is judged at the adapter clock, boundary included", async () => {
		const { adapter } = await setup();
		const at = (proposedExpiresAt?: Date) =>
			adapter.readCommandPreviewFacts?.({
				tenantId,
				resourceId: projectId,
				resourceVersion: "v1",
				sharingRevision: "1",
				mutationKind: "grantRole",
				subject: viewer,
				...(proposedExpiresAt ? { proposedExpiresAt } : {}),
			});
		// The adapter clock reads 2025-01-01T00:00:00.000Z; liveness is a strict `>`.
		await expect(at(new Date("2025-01-01T00:00:00.000Z"))).resolves.toMatchObject({
			proposedExpiryLive: false,
		});
		await expect(at(new Date("2025-01-01T00:00:00.001Z"))).resolves.toMatchObject({
			proposedExpiryLive: true,
		});
		const unasked = await at();
		expect(unasked && "proposedExpiryLive" in unasked).toBe(false);
	});
});
