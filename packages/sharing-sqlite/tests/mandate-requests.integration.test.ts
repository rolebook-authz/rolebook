/**
 * Mandate requests on SQLite: the store contract, the scenarios shared with PostgreSQL, the races
 * between deciders on separate connections, and the migration.
 *
 * SQLite has one writer. A race is held open inside the application callback of the transaction that
 * owns the write lock. The other side proves that it waits by the `SQLITE_BUSY` its
 * `BEGIN IMMEDIATE` received, never with a fixed delay.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustedResource, type ResourceRef } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";
import { mandateRequestStoreContract } from "@rolebook/sharing-testkit/mandate-requests";
import {
	alice,
	control,
	createAgentRunFixture,
	delegatedAttempts,
	documentSharing,
	FOLDERS,
	IDENTITIES,
	owner,
	policy,
	service,
	state,
	STOPPED,
} from "../../sharing/tests/agent-run-scenarios.js";
import {
	CONFLICT,
	createMandateRequestFixture,
	databaseClock,
	issued,
	mandateRequestScenarios,
	readDatabaseClock,
	REFUSED,
	REJECTED,
	UNUSED_STORAGE,
} from "../../sharing/tests/mandate-request-scenarios.js";
import { createBunSqliteExecutor, type BunSqliteStatementLike } from "../src/bun.js";
import {
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	applyResourceSharingMigrations,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteAdapter,
	createSqliteSharingAdapter,
	sharingTables,
	withImmediateRetry,
	type ImmediateSqliteTransaction,
	type MutationReceipt,
	type ParameterizedSqliteExecutor,
	type SqliteResourceDescriptor,
} from "../src/index.js";
import {
	applySqliteMandateRequestMigrations,
	createSqliteMandateRequestMigrations,
	createSqliteMandateRequestStore,
} from "../src/mandate-requests.js";
import { gate } from "./bun-query-support.js";

const TABLE = "rolebook_mandate_request_v1";
const directory = mkdtempSync(join(tmpdir(), "rolebook-mandate-requests-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** A connection that tells when it next finds the write lock taken. */
function observedConnection(path: string) {
	let busy = gate();
	const executor = createBunSqliteExecutor(() => {
		const database = new Database(path);
		database.exec("PRAGMA synchronous=FULL; PRAGMA busy_timeout=0");
		return {
			prepare(sql: string): BunSqliteStatementLike {
				const statement = database.prepare(sql);
				return {
					get columnNames() {
						return statement.columnNames;
					},
					all: (...values) => [...readDatabaseClock(sql, statement.all(...values))],
					run(...values) {
						try {
							return statement.run(...values);
						} catch (error) {
							if (sql === "BEGIN IMMEDIATE" && (error as { code?: unknown }).code === "SQLITE_BUSY")
								busy.open();
							throw error;
						}
					},
					finalize: () => statement.finalize(),
				};
			},
			get inTransaction() {
				return database.inTransaction;
			},
			close: () => database.close(),
		};
	});
	return {
		executor,
		blocked() {
			busy = gate();
			return busy.promise;
		},
	};
}

const descriptor: SqliteResourceDescriptor & { readonly delegation: { tablePrefix: string } } = {
	delegation: { tablePrefix: "dg" },
	resourceType: "document",
	table: "document",
	tenantColumn: "tenant_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	resourceFromRow: (row) =>
		trustedResource(
			{ type: "document", id: String(row.id) },
			[{ type: "folder", id: String(row.parent_id) }],
			{ title: row.title },
		),
};
const tables = sharingTables(descriptor);
const resolveAnchor = async (
	tx: ImmediateSqliteTransaction,
	tenantId: string,
	ref: ResourceRef,
) => {
	const { rows } = await tx.query(
		ref.type === "folder"
			? "SELECT incarnation AS incarnation_id FROM folder WHERE tenant_id=? AND id=?"
			: `SELECT incarnation_id FROM ${tables.owner} WHERE tenant_id=? AND resource_id=?`,
		[tenantId, ref.id],
	);
	return rows[0] && { incarnationId: String(rows[0].incarnation_id) };
};

async function migrate(path: string) {
	const executor = createBunSqliteExecutor(path);
	for (const sql of [
		"CREATE TABLE folder(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,incarnation TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
		"CREATE TABLE document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,parent_id TEXT NOT NULL DEFAULT 'home',title TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
		"CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible INTEGER NOT NULL,revision INTEGER NOT NULL,assignments TEXT NOT NULL,groups TEXT NOT NULL,attributes TEXT NOT NULL,expires_at INTEGER,PRIMARY KEY(tenant_id,subject_type,id))",
		"CREATE TABLE agent_job(tenant_id TEXT NOT NULL,job_id TEXT NOT NULL,owner_type TEXT NOT NULL,owner_id TEXT NOT NULL,mandate TEXT NOT NULL,PRIMARY KEY(tenant_id,job_id))",
	])
		await executor.query(sql);
	for (const folder of FOLDERS)
		await executor.query("INSERT INTO folder VALUES (?,?,?,?)", [...folder]);
	for (const identity of IDENTITIES)
		await executor.query("INSERT INTO identity_projection VALUES (?,?,?,1,1,'[]','[]','{}',NULL)", [
			...identity,
		]);
	await applyResourceSharingMigrations(executor, descriptor);
	await applyPolicyStoreMigrations(executor);
	await applyProtectedWriteMigrations(executor, { tablePrefix: "doc" });
	await executor.close();
}

/** One process of the application: its own connection, adapter, Sharing and protected writes. */
function application(executor: ParameterizedSqliteExecutor) {
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const adapter = createSqliteSharingAdapter({
		executor,
		resource: descriptor,
		fencePolicy: createSqlitePolicyFence(),
		lockEligibleSubjects: projection.lockEligibleSubjects,
		revalidateAuthorizationFacts: projection.revalidateAuthorizationFacts,
	});
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	return {
		adapter,
		delegation: adapter.delegation as NonNullable<typeof adapter.delegation>,
		createAuthority: () =>
			createSqliteProtectedWriteAdapter({
				adapter,
				sharing,
				identity: projection.identity,
				environmentId: "test",
				authorityEpoch: "epoch-1",
				journalPrefix: "doc",
				managed: {
					target: {
						schema: "main",
						table: "document",
						userColumns: [
							"tenant_id",
							"id",
							"version",
							"parent_id",
							"title",
							"rolebook_sharing_revision",
						],
					},
					fields: [{ field: "title", column: "title", codec: "text" }],
				},
				delegatedAttempts,
				delegatedWriteAuthority: { service, resolveAnchor },
			}),
		async open() {
			sharing = await createVersionedSharing({
				definition: defineSharing({
					policy,
					resources: { document: { adapter, ...documentSharing } },
				}),
				policyStore: createSqlitePolicyStore({ executor }),
				identity: {
					async resolvePrincipal() {
						throw new Error("External identity forbidden");
					},
					async matchesInvitationRecipient() {
						return false;
					},
				},
				invitationTokens: createHmacInvitationTokens(
					"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
				),
			});
		},
	};
}

describe("SQLite mandate requests", () => {
	const path = join(directory, "requests.sqlite");
	const connection = observedConnection(path);
	const contender = observedConnection(path);
	const app = application(connection.executor);
	/** A second process of the same application, on its own connection. */
	const other = application(contender.executor);
	const database = new Database(path);
	const runs = createAgentRunFixture<ImmediateSqliteTransaction, MutationReceipt>({
		...UNUSED_STORAGE,
		failAt: UNUSED_STORAGE.loseCommitAfter,
		query: async (sql, values = []) =>
			database.prepare<Record<string, unknown>, (string | number | boolean)[]>(sql).all(...values),
		queryIn: async (tx, sql, values) => (await tx.query(sql, values)).rows,
		tables,
		delegationTables: app.delegation.tables,
		now: "CAST(unixepoch('subsec') * 1000 AS INTEGER)",
		resolveAnchor,
		createAuthority: app.createAuthority,
		initializeDocument: (tenantId, resourceId) =>
			app.adapter.initializeResource({
				tenantId,
				resourceId,
				actor: alice,
				owner: alice,
				occurredAt: new Date(),
			}),
	});
	const store = createSqliteMandateRequestStore();
	const fixture = createMandateRequestFixture(runs, store, TABLE);
	const { makeRequests, stopRun, filed, stored, bindRun } = fixture;
	const { errors } = runs;
	const open: (() => void)[] = [];

	beforeAll(async () => {
		await migrate(path);
		await applySqliteMandateRequestMigrations(connection.executor);
		await app.open();
		await other.open();
	}, 120_000);
	afterEach(() => {
		control.onAdmission = undefined;
		databaseClock.ahead = 0;
		for (const release of open.splice(0)) release();
		runs.reset();
	});
	afterAll(async () => {
		await connection.executor.close();
		await contender.executor.close();
		database.close();
	});

	describe("store contract", () => {
		const cases = mandateRequestStoreContract<ImmediateSqliteTransaction>({
			async create() {
				const tablePrefix = `case_${crypto.randomUUID().slice(0, 8)}`;
				await applySqliteMandateRequestMigrations(connection.executor, { tablePrefix });
				return {
					store: createSqliteMandateRequestStore({ tablePrefix }),
					transaction: (work) => withImmediateRetry(connection.executor, work),
				};
			},
		});
		for (const item of cases) test(item.name, () => item.run(), 60_000);
	});

	mandateRequestScenarios(fixture, {
		async withoutChecks(work) {
			database.exec("PRAGMA ignore_check_constraints=ON");
			try {
				await work();
			} finally {
				database.exec("PRAGMA ignore_check_constraints=OFF");
			}
		},
		refusal: "Error: Stored mandate request is unreadable",
		instant: (at) => at,
	});

	describe("races on separate connections", () => {
		const isIssued = { ok: true, decision: "issue", code: "APPLIED" };
		/** The facade of the other process. */
		const otherRequests = () =>
			makeRequests({ authority: other.createAuthority().agentRunAuthority() });
		const held = () => {
			const [reached, released] = [gate(), gate()];
			open.push(released.open);
			return {
				reached: reached.promise,
				release: released.open,
				async hold() {
					reached.open();
					await released.promise;
				},
			};
		};
		/** Holds the next operation after its epoch is admitted and before its transaction begins. */
		const beforeTransaction = () => {
			const barrier = held();
			control.onAdmission = async () => {
				control.onAdmission = undefined;
				await barrier.hold();
			};
			return barrier;
		};
		/** An approval that has issued its grant and holds the write lock, not yet settled. */
		const heldApproval = async (requestId: string) => {
			const barrier = held();
			const approval = makeRequests({ recordBinding: barrier.hold }).decide(
				owner,
				requestId,
				"issue",
			);
			await barrier.reached;
			return { approval, release: barrier.release };
		};

		test("issue and issue: the second waits and answers with the same run", async () => {
			const { doc, requestId } = await filed();
			const { approval, release } = await heldApproval(requestId);
			const blocked = contender.blocked();
			const second = otherRequests().decide(owner, requestId, "issue");
			await blocked;
			release();
			const [one, two] = await Promise.all([approval, second]);
			expect(one).toMatchObject(isIssued);
			expect(two).toEqual({ ...one, code: "ALREADY_APPLIED" } as typeof two);
			expect(await doc.counts()).toEqual(issued());
			expect(errors).toEqual([]);
		}, 60_000);

		test("issue and reject, issue and cancel: the approval that holds the lock wins", async () => {
			for (const kind of ["reject", "cancel"] as const) {
				const { doc, origin, requestId } = await filed();
				const { approval, release } = await heldApproval(requestId);
				const blocked = contender.blocked();
				const second =
					kind === "reject"
						? otherRequests().decide(owner, requestId, "reject")
						: otherRequests().cancel(origin, requestId);
				await blocked;
				release();
				expect(await approval).toMatchObject(isIssued);
				expect(await second).toEqual(kind === "reject" ? CONFLICT : REFUSED);
				expect(await stored(requestId)).toMatchObject({ state: "issued" });
				expect(await doc.counts()).toEqual(issued());
			}
			expect(errors).toEqual([]);
		}, 60_000);

		test("a request settled, lapsed or stopped before the approval begins issues nothing", async () => {
			type Filed = Awaited<ReturnType<typeof filed>>;
			for (const [settle, answer, requests] of [
				[
					async ({ requestId }: Filed) =>
						expect(await otherRequests().decide(owner, requestId, "reject")).toEqual(REJECTED),
					CONFLICT,
				],
				[
					async ({ origin, requestId }: Filed) =>
						expect(await otherRequests().cancel(origin, requestId)).toEqual(STOPPED),
					CONFLICT,
				],
				[
					async ({ ack }: Filed) => {
						expect(Date.now()).toBeLessThan(ack.expiresAt);
						await Bun.sleep(ack.expiresAt - Date.now() + 10);
					},
					CONFLICT,
					makeRequests({ requestTtlMs: 3000 }),
				],
				[async ({ origin }: Filed) => expect(await stopRun(origin)).toEqual(STOPPED), REFUSED],
			] as const) {
				const request = await filed(requests);
				const barrier = beforeTransaction();
				const deciding = makeRequests().decide(owner, request.requestId, "issue");
				await barrier.reached;
				await settle(request);
				barrier.release();
				expect(await deciding).toEqual(answer);
				expect(await stored(request.requestId)).toMatchObject({ grant_id: null });
				expect(await request.doc.counts()).toEqual(state());
			}
			expect(errors).toEqual([]);
		}, 60_000);

		test("stopping the origin run after its approval leaves the new run working", async () => {
			const { doc, origin, requestId } = await filed();
			const decided = await makeRequests().decide(owner, requestId, "issue");
			if (!decided.ok || decided.decision !== "issue") throw new Error("Not issued");
			expect(await stopRun(origin)).toEqual(STOPPED);
			const run = await bindRun(decided.run);
			expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
			expect(errors).toEqual([]);
		}, 60_000);
	});

	describe("migration", () => {
		const schema = () =>
			database
				.prepare<{ name: string; sql: string | null; rootpage: number }, []>(
					"SELECT name, sql, rootpage FROM sqlite_schema ORDER BY rowid",
				)
				.all();

		test("only adds its table and indexes, and running it again changes nothing", async () => {
			const { doc, requestId } = await filed();
			const before = schema();
			const options = { tablePrefix: "added" };
			await applySqliteMandateRequestMigrations(connection.executor, options);
			const after = schema();
			expect(after.slice(0, before.length)).toEqual(before);
			expect(after.slice(before.length).map(({ name }) => name)).toEqual([
				"added_mandate_request_v1",
				"sqlite_autoindex_added_mandate_request_v1_1",
				"added_mandate_request_run_key",
				"added_mandate_request_owner_idx",
			]);
			await applySqliteMandateRequestMigrations(connection.executor, options);
			expect(schema()).toEqual(after);
			expect(await stored(requestId)).toMatchObject({ state: "pending" });
			expect(await doc.counts()).toEqual(state());
		}, 60_000);

		test("the migration and the store refuse an installed table that differs", async () => {
			const executor = createBunSqliteExecutor(":memory:");
			const other = createSqliteMandateRequestStore({ tablePrefix: "drift" });
			const steps = createSqliteMandateRequestMigrations({ tablePrefix: "drift" });
			const use = () =>
				withImmediateRetry(executor, async (tx) => (await other.session(tx)).read("t", "r"));
			await expect(use()).rejects.toThrow("dependency_unavailable");
			for (const change of [
				"ALTER TABLE drift_mandate_request_v1 ADD COLUMN extra TEXT",
				"DROP INDEX drift_mandate_request_run_key",
				"CREATE TRIGGER t AFTER INSERT ON drift_mandate_request_v1 BEGIN SELECT 1; END",
				"CREATE TEMP TABLE drift_mandate_request_v1 (tenant_id TEXT)",
			]) {
				for (const step of steps) await executor.query(step.sql);
				expect(await use()).toBeUndefined();
				await executor.query(change);
				await expect(use()).rejects.toThrow("dependency_unavailable");
				await expect(
					applySqliteMandateRequestMigrations(executor, { tablePrefix: "drift" }),
				).rejects.toThrow();
				await executor.query("DROP TABLE IF EXISTS temp.drift_mandate_request_v1");
				await executor.query("DROP TABLE main.drift_mandate_request_v1");
			}
			await executor.close();
		}, 60_000);

		test("refuses a transaction it does not know and an unsafe prefix", async () => {
			await expect(
				store.session({
					query: connection.executor.query,
				} as unknown as ImmediateSqliteTransaction),
			).rejects.toThrow(TypeError);
			for (const tablePrefix of ['x"; DROP TABLE document; --', "Upper", ""]) {
				expect(() => createSqliteMandateRequestStore({ tablePrefix })).toThrow(TypeError);
				expect(() => createSqliteMandateRequestMigrations({ tablePrefix })).toThrow(TypeError);
			}
		});
	});
});
