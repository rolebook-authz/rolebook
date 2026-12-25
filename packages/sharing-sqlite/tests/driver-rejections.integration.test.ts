/**
 * What a driver rejects a read with. Every read that retries a busy database decides by looking at
 * the rejection, and looking must never replace it: a rejection that is not a readable busy error
 * reaches the caller as the same value after one attempt.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { hierarchyReadEntry } from "@rolebook/sharing/internal/transaction-runtime";
import { hostileRejections } from "../../sharing-testkit/runner/audit-reader-rejections.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import { registerCheckedLocalExecutor } from "../src/executor-capability.js";
import { createSqliteHierarchyStore } from "../src/hierarchy-store.js";
import {
	applyPolicyStoreMigrations,
	applyResourceSharingMigrations,
	createSqlitePolicyStore,
	createSqliteProtectedWriteReceipts,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
} from "../src/index.js";
import { isRetryableBusyError, withDeferredRetry, withImmediateRetry } from "../src/sql.js";
import { walFile } from "./bun-query-support.js";
import { admissionOn, protectedWorld, scope } from "./protected-worker-support.js";
import { APPLICATION_SCHEMA, memoryExecutor, resource } from "./support.js";

const tenantId = "tenant_a";
const resourceId = "project_1";
const owner = { type: "user", id: "owner" } as const;
const digest = `sha256:${"a".repeat(64)}`;
const at = new Date("2026-01-01T00:00:00.000Z");
const busyRetry = { attempts: 2, backoffMs: () => 0 };

/** Where the driver fails: opening the transaction, its first statement, or after its commit. */
const PLACES = ["begin", "statement", "commit"] as const;

interface Fault {
	readonly place: (typeof PLACES)[number];
	readonly rejection: unknown;
	/** How many transactions fail; the ones after them run. */
	readonly times: number;
}

/** `executor` whose deferred transactions fail as `fault` says. */
function faulty(executor: ParameterizedSqliteExecutor) {
	let fault: Fault | undefined;
	let attempts = 0;
	const wrapped: ParameterizedSqliteExecutor = {
		query: (sql, values) => executor.query(sql, values),
		async transaction(options, operation) {
			attempts += 1;
			const failing = fault !== undefined && attempts <= fault.times ? fault : undefined;
			if (failing?.place === "begin") throw failing.rejection;
			const result = await executor.transaction(options, (tx) =>
				operation(
					failing?.place === "statement"
						? { query: () => Promise.reject(failing.rejection), transaction: tx.transaction }
						: tx,
				),
			);
			if (failing?.place === "commit") throw failing.rejection;
			return result;
		},
	};
	return {
		executor: wrapped,
		/** How the read settled, boxed: a promise resolved to a hostile value would read its `then`. */
		async run(read: () => Promise<unknown>, next?: Fault) {
			fault = next;
			attempts = 0;
			const settled = await read().then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
			return { settled, attempts };
		},
	};
}

/** The error the driver really raises while another connection holds the write lock. */
async function realBusyError(): Promise<unknown> {
	const file = walFile(["CREATE TABLE t (x)"]);
	const holder = new Database(file.filename);
	const blocked = createBunSqliteExecutor(file.filename);
	try {
		holder.exec("BEGIN IMMEDIATE");
		return await blocked
			.transaction({ behavior: "immediate" }, async () => undefined)
			.then(
				() => undefined,
				(error: unknown) => error,
			);
	} finally {
		holder.exec("ROLLBACK");
		holder.close();
		await blocked.close();
		file.dispose();
	}
}

const database = memoryExecutor();
const driver = faulty(database);
const adapter = createSqliteSharingAdapter({
	executor: driver.executor,
	resource,
	busyRetry,
	clock: { now: () => at },
	lockEligibleSubjects: async () => true,
	readEligibleSubjects: async () => ({ eligible: true, expiryDependencies: [] }),
});
const policies = createSqlitePolicyStore({ executor: driver.executor, busyRetry });
const hierarchy = createSqliteHierarchyStore({
	executor: driver.executor,
	policyStore: { tablePrefix: "rolebook" },
	immediateRetry: busyRetry,
});
const key = { tenantId, resourceId };

const adapterReads: readonly (readonly [name: string, read: () => Promise<unknown> | undefined])[] =
	[
		["readAccess", () => adapter.readAccess({ ...key, requiredEligibleSubjects: [owner] })],
		[
			"readAccessBatch",
			() =>
				adapter.readAccessBatch({
					tenantId,
					resourceIds: [resourceId],
					requiredEligibleSubjects: [owner],
				}),
		],
		["listPendingInvitations", () => adapter.listPendingInvitations(key)],
		["listAuditEvents", () => adapter.listAuditEvents({ ...key, limit: 10 })],
		[
			"listCandidates",
			() =>
				adapter.listCandidates({
					tenantId,
					principals: [owner],
					includeAllTenantResources: false,
					resourceIds: [],
					limit: 10,
				}),
		],
		[
			"readCommandPreviewFacts",
			() =>
				adapter.readCommandPreviewFacts?.({
					...key,
					resourceVersion: "v1",
					sharingRevision: "0",
					mutationKind: "changeRole",
					subject: owner,
				}),
		],
		["countRoleUsage", () => adapter.countRoleUsage?.({ tenantId, roles: ["viewer"] })],
		[
			"readOwnerInventory",
			() => adapter.readOwnerInventory?.({ tenantId, type: "project", owner, limit: 10 }),
		],
		[
			"the routed decision read",
			() => hierarchyReadEntry(adapter)?.read({ ...key, actor: owner, hierarchy: undefined }),
		],
		["the routed preview read", () => hierarchyReadEntry(adapter)?.previewEnrolled?.(tenantId)],
	];

const policyReads: typeof adapterReads = [
	["readActivePointer", () => policies.readActivePointer()],
	["readVersion", () => policies.readVersion({ digest })],
	["listVersions", () => policies.listVersions({ limit: 10 })],
	["listActivations", () => policies.listActivations({ limit: 10 })],
	["readTenantRolesRevision", () => policies.readTenantRolesRevision({ tenantId })],
	["readTenantRoles", () => policies.readTenantRoles({ tenantId })],
	["listAudit", () => policies.listAudit({ limit: 10 })],
	["listTenantsWithCustomRoles", () => policies.listTenantsWithCustomRoles({ limit: 10 })],
];

const notBusy = hostileRejections().filter(([name]) => name !== "a busy error");

/** Every rejection reaches the caller as the same value, after one attempt. */
async function passesOn(
	through: ReturnType<typeof faulty>,
	read: () => Promise<unknown>,
	places: readonly Fault["place"][] = PLACES,
): Promise<void> {
	for (const place of places)
		for (const [name, rejection] of notBusy) {
			const { settled, attempts } = await through.run(read, {
				place,
				rejection,
				times: Number.POSITIVE_INFINITY,
			});
			// Compared with `===` first: a matcher that prints such a value reads all of it.
			const same = "error" in settled && settled.error === rejection;
			expect({ place, name, same, attempts }).toEqual({ place, name, same: true, attempts: 1 });
		}
}

let busy: unknown;
beforeAll(async () => {
	busy = await realBusyError();
	for (const statement of APPLICATION_SCHEMA) await database.query(statement);
	await applyResourceSharingMigrations(database, resource);
	await applyPolicyStoreMigrations(database);
	await database.query(
		"INSERT INTO project (workspace_id, id, version, visibility) VALUES (?, ?, 'v1', 'private')",
		[tenantId, resourceId],
	);
	expect(await adapter.initializeResource({ ...key, owner, actor: owner, occurredAt: at })).toBe(
		"applied",
	);
	await policies.saveVersion({
		version: { digest, document: "{}", createdAt: at, createdBy: owner },
		audit: { id: "saved", action: "policy.version_saved", digest, actor: owner, occurredAt: at },
	});
});
afterAll(() => database.close());

describe("a rejection that is not a readable busy error", () => {
	test("is not retryable, and deciding so never throws", () => {
		for (const [name, rejection] of notBusy) {
			expect([name, isRetryableBusyError(rejection)]).toEqual([name, false]);
			// Nor when it hides behind a busy wrapper: a terminal error there cannot be ruled out.
			const wrapped = isRetryableBusyError({ code: "SQLITE_BUSY", cause: rejection });
			expect([name, wrapped]).toEqual([
				name,
				// These end the chain or are readable, so the wrapper's own code decides.
				["an ordinary error", "a serialization failure", "null", "undefined"].includes(name) ||
					/whose (name|message) throws/.test(name),
			]);
		}
	});

	for (const [name, helper] of [
		["withDeferredRetry", withDeferredRetry],
		["withImmediateRetry", withImmediateRetry],
	] as const)
		test(`${name} passes it on unchanged`, () =>
			passesOn(driver, () => helper(driver.executor, (tx) => tx.query("SELECT 1"), busyRetry)));

	for (const [name, read] of [...adapterReads, ...policyReads])
		test(`${name} passes it on unchanged`, () => passesOn(driver, async () => read()));

	test("the hierarchy store's inherited read passes it on unchanged", () =>
		// The read is refused before it looks at its input.
		passesOn(driver, () => hierarchy.readInherited({ tenantId } as never), ["begin"]));

	test("a protected receipt lookup passes it on unchanged", async () => {
		const world = await protectedWorld();
		const direct = createBunSqliteExecutor(world.file.filename);
		try {
			const through = faulty(direct);
			registerCheckedLocalExecutor(through.executor);
			const authority = await admissionOn(through.executor);
			const receipts = createSqliteProtectedWriteReceipts({
				receiptRoute: authority().receiptRoute(),
			}).forScope(scope);
			await passesOn(through, () => receipts.lookup({ idempotencyKey: "key" }));
		} finally {
			await direct.close();
			await world.dispose();
		}
	});
});

describe("the driver's own busy error", () => {
	test("is one", () => {
		expect(busy).toMatchObject({ code: "SQLITE_BUSY" });
		expect(isRetryableBusyError(busy)).toBe(true);
	});

	for (const [name, read] of [...adapterReads, ...policyReads])
		test(`${name} retries it, and passes the last one on`, async () => {
			const undisturbed = await driver.run(async () => read());
			expect(undisturbed).toMatchObject({ settled: { value: expect.anything() }, attempts: 1 });
			for (const place of PLACES) {
				const retried = await driver.run(async () => read(), { place, rejection: busy, times: 1 });
				expect(retried).toEqual({ settled: undisturbed.settled, attempts: 2 });
				const exhausted = await driver.run(async () => read(), {
					place,
					rejection: busy,
					times: Number.POSITIVE_INFINITY,
				});
				expect("error" in exhausted.settled && exhausted.settled.error === busy).toBe(true);
				expect(exhausted.attempts).toBe(2);
			}
		});
});
