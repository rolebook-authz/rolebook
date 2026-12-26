import { afterEach, expect, test } from "bun:test";
import { refusesInvalidMutationDates } from "../../sharing-testkit/runner/mutation-dates.js";
import { applyResourceSharingMigrations, createSqliteSharingAdapter } from "../src/index.js";
import { APPLICATION_SCHEMA, memoryExecutor, resource } from "./support.js";

const owner = { type: "user", id: "owner" };
const key = { tenantId: "tenant", resourceId: "p1" };
const at = new Date("2026-01-01T00:00:00.000Z");
const invalid = ["2026-01-01T00:00:00Z", 0, null, undefined, new Date(Number.NaN)] as never[];

let database: ReturnType<typeof memoryExecutor> | undefined;
afterEach(() => database?.close());

async function world() {
	database = memoryExecutor();
	for (const statement of APPLICATION_SCHEMA) await database.query(statement);
	await applyResourceSharingMigrations(database, resource);
	await database.query(
		"INSERT INTO project (workspace_id, id, version, visibility) VALUES ('tenant', 'p1', 'v1', 'private')",
	);
	return createSqliteSharingAdapter({
		executor: database,
		resource,
		lockEligibleSubjects: async () => true,
	});
}

test("the SQLite store refuses a mutation date that is not a valid Date", async () => {
	const adapter = await world();
	await adapter.initializeResource({ ...key, owner, actor: owner, occurredAt: at });
	await refusesInvalidMutationDates({
		adapter,
		...key,
		resourceVersion: "v1",
		owner,
		hooked: true,
	});
});

test("the SQLite store refuses a lifecycle date that is not a valid Date", async () => {
	const adapter = await world();
	for (const occurredAt of invalid)
		await expect(
			// Here and below, a key that names nothing: the date is refused before the store looks.
			adapter.initializeResource({
				...key,
				resourceId: "absent",
				owner,
				actor: owner,
				occurredAt,
			}),
		).rejects.toThrow(new RangeError("Expected a valid Date"));
	expect(await adapter.initializeResource({ ...key, owner, actor: owner, occurredAt: at })).toBe(
		"applied",
	);
	for (const occurredAt of invalid)
		await expect(
			adapter.withLifecycleTransaction((transaction) =>
				adapter.resourceDeletedInTransaction(transaction, {
					...key,
					resourceId: "absent",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					actor: owner,
					requiredEligibleSubjects: [owner],
					idempotencyKey: "delete",
					idempotencyFingerprint: "delete",
					occurredAt,
					deleteResource: async () => "applied",
				}),
			),
		).rejects.toThrow(new RangeError("Expected a valid Date"));
});
