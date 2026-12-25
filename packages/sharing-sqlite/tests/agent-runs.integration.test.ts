/**
 * Agent runs on SQLite: the scenarios shared with PostgreSQL, the races between owner and agent on
 * separate connections, and the application binding recipe of the public guide.
 *
 * SQLite has one writer. A race is held open inside an application callback of the transaction that
 * owns the write lock, or before the update begins its transaction. A test that needs one side to
 * wait proves it by the `SQLITE_BUSY` its `BEGIN IMMEDIATE` received, never with a fixed delay.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type TransactionMode } from "@libsql/client";
import { createSharingClient } from "@rolebook/client";
import { trustedResource, type ResourceRef } from "@rolebook/core";
import { createDelegatedDispatch, createSharingHandler } from "@rolebook/server";
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";
import {
	AgentRunBindingConflictError,
	createAgentRuns,
	type AgentRunBinding,
	type RunAttemptHandle,
	type VerifiedRun,
} from "@rolebook/sharing/agent-runs";
import * as delegationRuntime from "@rolebook/sharing/internal/delegation";
import {
	agent,
	agentContext,
	agentRunLifecycleScenarios,
	agentRunScenarios,
	alice,
	control,
	createAgentRunFixture,
	delegatedAttempts,
	documentSharing,
	EDITED,
	FOLDERS,
	IDENTITIES,
	owner,
	policy,
	service,
	state,
	STOPPED,
} from "../../sharing/tests/agent-run-scenarios.js";
import { createBunSqliteQueryExecutorWithHost } from "../src/bun-query-executor.js";
import type { QueryWorkerHost } from "../src/bun-query-host.js";
import { createBunSqliteExecutor, type BunSqliteStatementLike } from "../src/bun.js";
import {
	applyPolicyStoreMigrations,
	applyProtectedWriteMigrations,
	applyResourceSharingMigrations,
	createSqliteLocalIdentityProjection,
	createSqlitePolicyFence,
	createSqlitePolicyStore,
	createSqliteProtectedWriteAdapter,
	createSqliteProtectedWriteReceipts,
	createSqliteSharingAdapter,
	sharingTables,
	withImmediateRetry,
	type ImmediateSqliteTransaction,
	type MutationReceipt,
	type ParameterizedSqliteExecutor,
	type SqliteResourceDescriptor,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { gate, portWorkerHost } from "./bun-query-support.js";

const DELEGATION = "@rolebook/sharing/internal/delegation";
const originalRuntime = { ...delegationRuntime };

interface Hook {
	readonly at: "before" | "after";
	readonly match: RegExp;
	readonly run: () => void;
}

/** One bun:sqlite connection whose statements a test can count and make fail. */
function observedConnection(path: string) {
	const statements = { count: 0, begins: 0 };
	let hooks: Hook[] = [];
	let busy = gate();
	const fire = (at: Hook["at"], sql: string) => {
		const hook = hooks.find((item) => item.at === at && item.match.test(sql));
		if (!hook) return;
		hooks = hooks.filter((item) => item !== hook);
		hook.run();
	};
	const executor = createBunSqliteExecutor(() => {
		const database = new Database(path);
		database.exec("PRAGMA synchronous=FULL; PRAGMA busy_timeout=0");
		return {
			prepare(sql: string): BunSqliteStatementLike {
				const statement = database.prepare(sql);
				const observed = <T>(execute: () => T): T => {
					statements.count += 1;
					if (sql === "BEGIN IMMEDIATE") statements.begins += 1;
					fire("before", sql);
					let result: T;
					try {
						result = execute();
					} catch (error) {
						if (sql === "BEGIN IMMEDIATE" && (error as { code?: unknown }).code === "SQLITE_BUSY")
							busy.open();
						throw error;
					}
					fire("after", sql);
					return result;
				};
				return {
					get columnNames() {
						return statement.columnNames;
					},
					all: (...values) => observed(() => statement.all(...values)),
					run: (...values) => observed(() => statement.run(...values)),
					finalize: () => statement.finalize(),
				};
			},
			get inTransaction() {
				return database.inTransaction;
			},
			close: () => database.close(),
		};
	});
	const on = (at: Hook["at"], match: RegExp, run: () => void) => hooks.push({ at, match, run });
	const failAt = (at: Hook["at"], match: RegExp) => {
		on(at, match, () => {
			throw new Error("injected connection failure");
		});
	};
	return {
		executor,
		statements,
		failAt,
		loseCommitAfter: (match: RegExp) => {
			on("after", match, () => failAt("after", /^COMMIT$/));
		},
		/** Resolves when this connection next finds the write lock taken. */
		blocked() {
			busy = gate();
			return busy.promise;
		},
		reset() {
			hooks = [];
		},
	};
}

/** The application tables and callbacks of the public guide. */
const JOB_SCHEMA = [
	`CREATE TABLE agent_job (
  tenant_id    TEXT NOT NULL,
  job_id       TEXT NOT NULL,
  owner_type   TEXT NOT NULL,
  owner_id     TEXT NOT NULL,
  mandate      TEXT NOT NULL,
  cancelled_at TEXT,
  PRIMARY KEY (tenant_id, job_id)
)`,
	`CREATE TABLE agent_job_binding (
  tenant_id     TEXT NOT NULL,
  job_id        TEXT NOT NULL,
  restore_epoch TEXT NOT NULL,
  audience      TEXT NOT NULL,
  run_id        TEXT NOT NULL,
  PRIMARY KEY (tenant_id, job_id),
  UNIQUE (tenant_id, run_id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES agent_job (tenant_id, job_id)
)`,
];
async function recordBinding(
	tx: ImmediateSqliteTransaction,
	{ owner, idempotencyKey: jobId, run }: AgentRunBinding,
) {
	const { tenantId, actor } = owner;
	const job = await tx.query(
		`SELECT cancelled_at FROM agent_job
       WHERE tenant_id = ? AND job_id = ? AND owner_type = ? AND owner_id = ?`,
		[tenantId, jobId, actor.type, actor.id],
	);
	const [found] = job.rows;
	if (!found) throw new AgentRunBindingConflictError();
	const bindings = await tx.query(
		`SELECT job_id, run_id, restore_epoch, audience FROM agent_job_binding
       WHERE tenant_id = ? AND (job_id = ? OR run_id = ?)`,
		[tenantId, jobId, run.runId],
	);
	const [bound] = bindings.rows;
	if (bound) {
		if (
			bindings.rows.length === 1 &&
			bound.job_id === jobId &&
			bound.run_id === run.runId &&
			bound.restore_epoch === run.restoreEpoch &&
			bound.audience === run.audience
		)
			return;
		throw new AgentRunBindingConflictError();
	}
	if (found.cancelled_at !== null) throw new AgentRunBindingConflictError();
	await tx.query(
		`INSERT INTO agent_job_binding (tenant_id, job_id, restore_epoch, audience, run_id)
       VALUES (?, ?, ?, ?, ?)`,
		[tenantId, jobId, run.restoreEpoch, run.audience, run.runId],
	);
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
const managed = {
	target: {
		schema: "main" as const,
		table: "document",
		userColumns: ["tenant_id", "id", "version", "parent_id", "title", "rolebook_sharing_revision"],
	},
	fields: [{ field: "title", column: "title", codec: "text" as const }],
};
const managedMove = {
	parentIdColumn: "parent_id",
	parent: {
		resourceType: "folder",
		schema: "main" as const,
		table: "folder",
		tenantColumn: "tenant_id",
		idColumn: "id",
		versionColumn: "version",
		incarnationColumn: "incarnation",
		userColumns: ["tenant_id", "id", "version", "incarnation"],
		fields: [],
	},
	sourceAction: "read",
	destinationAction: "read",
};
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
	const incarnationId = rows[0]?.incarnation_id;
	return incarnationId === undefined ? undefined : { incarnationId: String(incarnationId) };
};

async function migrate(path: string) {
	const executor = createBunSqliteExecutor(path);
	for (const sql of [
		"CREATE TABLE folder(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,incarnation TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
		"CREATE TABLE document(tenant_id TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,parent_id TEXT NOT NULL DEFAULT 'home',title TEXT NOT NULL,PRIMARY KEY(tenant_id,id))",
		"CREATE TABLE identity_projection(tenant_id TEXT NOT NULL,subject_type TEXT NOT NULL,id TEXT NOT NULL,eligible INTEGER NOT NULL,revision INTEGER NOT NULL,assignments TEXT NOT NULL,groups TEXT NOT NULL,attributes TEXT NOT NULL,expires_at INTEGER,PRIMARY KEY(tenant_id,subject_type,id))",
		...JOB_SCHEMA,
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
	const delegation = adapter.delegation as NonNullable<typeof adapter.delegation>;
	let sharing: Awaited<ReturnType<typeof createVersionedSharing>>;
	const makeAuthority = (
		over: Partial<Parameters<typeof createSqliteProtectedWriteAdapter>[0]> = {},
	) =>
		createSqliteProtectedWriteAdapter({
			adapter,
			sharing,
			identity: projection.identity,
			environmentId: "test",
			authorityEpoch: "epoch-1",
			journalPrefix: "doc",
			managed,
			delegatedAttempts,
			delegatedWriteAuthority: { service, resolveAnchor },
			...over,
		});
	return {
		adapter,
		delegation,
		projection,
		makeAuthority,
		sharing: () => sharing,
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

const UNOBSERVED = {
	statements: { count: 0, begins: 0 },
	failAt() {
		throw new Error("This driver injects no faults");
	},
	loseCommitAfter() {
		throw new Error("This driver injects no faults");
	},
};

/** The shared fixture over one application and a connection of the test's own. */
function fixtureOf(
	app: ReturnType<typeof application>,
	database: Database,
	observed: Pick<
		ReturnType<typeof observedConnection>,
		"statements" | "failAt" | "loseCommitAfter"
	> = UNOBSERVED,
) {
	const { adapter, delegation, makeAuthority } = app;
	const { grant } = delegation.tables;
	return createAgentRunFixture<ImmediateSqliteTransaction, MutationReceipt>({
		query: async (sql, values = []) =>
			database.prepare<Record<string, unknown>, (string | number | boolean)[]>(sql).all(...values),
		queryIn: async (tx, sql, values) => (await tx.query(sql, values)).rows,
		failAt: observed.failAt,
		loseCommitAfter: observed.loseCommitAfter,
		statements: observed.statements,
		commitOutcomeUnknown: "SqliteCommitOutcomeUnknownError",
		tables,
		delegationTables: delegation.tables,
		now: "CAST(unixepoch('subsec') * 1000 AS INTEGER)",
		resolveAnchor,
		createAuthority: ({ resolveAnchor: resolver, managedMove: moves, ...over } = {}) =>
			makeAuthority({
				...over,
				...(moves && { managedMove }),
				...(resolver && { delegatedWriteAuthority: { service, resolveAnchor: resolver } }),
			}),
		initializeDocument: (tenantId, resourceId) =>
			adapter.initializeResource({
				tenantId,
				resourceId,
				actor: alice,
				owner: alice,
				occurredAt: new Date(),
			}),
		async copyGrant(id) {
			const row = database
				.prepare<Record<string, string | number | null>, [string]>(
					`SELECT * FROM ${grant} WHERE tenant_id='tenant' AND id=?`,
				)
				.get(id);
			const copy = { ...row, tenant_id: "tenant-2" };
			database
				.prepare(
					`INSERT INTO ${grant} (${Object.keys(copy)}) VALUES (${Object.keys(copy).map(() => "?")})`,
				)
				.run(...Object.values(copy));
		},
		lookupReceipt: (_writes, idempotencyKey) =>
			createSqliteProtectedWriteReceipts({ receiptRoute: makeAuthority().receiptRoute() })
				.forScope(agentContext)
				.lookup({ idempotencyKey }),
		resolveOverHttp(dispatch, input, onInternalError) {
			const handler = createSharingHandler({
				sharing: app.sharing(),
				getContext: () => agentContext,
				delegatedDispatch: createDelegatedDispatch(dispatch),
				onInternalError,
			});
			return createSharingClient({
				baseUrl: "http://rolebook.test",
				fetch: (url, init) => handler(new Request(url, init)),
			}).delegated.resolveOutcome(input);
		},
		recordBinding,
	});
}

const directory = mkdtempSync(join(tmpdir(), "rolebook-agent-runs-"));
afterAll(() => {
	mock.module(DELEGATION, () => originalRuntime);
	rmSync(directory, { recursive: true, force: true });
});

describe.each(["libsql", "worker"] as const)("SQLite agent runs on %s", (driver) => {
	const path = join(directory, `${driver}.sqlite`);
	/** Every `BEGIN IMMEDIATE` the driver was asked for, refused ones included. */
	let begins = 0;
	const openClient = () => {
		const client = createClient({ url: `file:${path}` });
		const transaction = client.transaction.bind(client);
		client.transaction = (mode?: TransactionMode) => {
			if (mode === "write") begins += 1;
			return transaction(mode);
		};
		return client;
	};
	const countingHost: QueryWorkerHost = (filename, events) => {
		const handle = portWorkerHost()(filename, events);
		return {
			...handle,
			post(message) {
				const { op, mode } = JSON.parse(message) as { op?: string; mode?: string };
				if (op === "begin" && mode === "immediate") begins += 1;
				handle.post(message);
			},
		};
	};
	const executor =
		driver === "libsql"
			? createLibsqlExecutor(openClient)
			: createBunSqliteQueryExecutorWithHost({ filename: path, maxConnections: 1 }, countingHost);
	const app = application(executor);
	const database = new Database(path);
	const fixture = fixtureOf(app, database);
	const { errors, document, bind } = fixture;
	/**
	 * Takes the write lock on another connection of the driver's own SQLite library. On Linux, two
	 * libraries in one process do not see each other's locks, so `database` cannot block libSQL.
	 */
	const holdWriteLock = async (): Promise<() => Promise<void>> => {
		if (driver === "worker") {
			database.exec("BEGIN IMMEDIATE");
			return async () => {
				database.exec("ROLLBACK");
			};
		}
		const client = createClient({ url: `file:${path}` });
		try {
			const transaction = await client.transaction("write");
			return async () => {
				try {
					await transaction.rollback();
				} finally {
					client.close();
				}
			};
		} catch (error) {
			client.close();
			throw error;
		}
	};
	beforeAll(async () => {
		await migrate(path);
		if (driver === "libsql") {
			await executor.query("PRAGMA foreign_keys=ON");
			await executor.query("PRAGMA synchronous=FULL");
			await executor.query("PRAGMA busy_timeout=0");
		}
		await app.open();
	}, 120_000);
	afterEach(() => fixture.reset());
	afterAll(async () => {
		await executor.close();
		database.close();
	});
	agentRunLifecycleScenarios(fixture);

	test("an update that meets another writer makes one attempt, and a retry commits", async () => {
		const doc = await document();
		const { run } = await bind(doc);
		const rollback = await holdWriteLock();
		let lost: Awaited<ReturnType<typeof run.update>>;
		begins = 0;
		try {
			lost = await run.update("turn-1", doc.update());
		} finally {
			await rollback();
		}
		expect(begins).toBe(1);
		// Compared by value: `toMatchObject` with an asymmetric matcher overwrites the handle.
		expect(typeof lost.attemptHandle).toBe("string");
		expect(lost).toEqual({
			ok: false,
			code: "UNAVAILABLE",
			attemptHandle: lost.attemptHandle as RunAttemptHandle,
		});
		expect(errors.splice(0).map((error) => (error as { code?: unknown }).code)).toEqual([
			"SQLITE_BUSY",
		]);
		expect(await doc.counts()).toEqual(state());
		expect(await run.update("turn-1", doc.update())).toMatchObject({
			ok: true,
			status: "committed",
		});
		expect(await doc.counts()).toEqual(state(EDITED));
		expect(errors).toEqual([]);
	}, 60_000);
});

describe("SQLite agent runs", () => {
	const path = join(directory, "bun.sqlite");
	const connection = observedConnection(path);
	const contender = observedConnection(path);
	const app = application(connection.executor);
	/** A second process of the same application, on its own connection. */
	const other = application(contender.executor);
	const database = new Database(path);
	const fixture = fixtureOf(app, database, connection);
	const {
		errors,
		makeRuns,
		runs,
		document,
		start,
		bind,
		revoked,
		setEligible,
		uncertain,
		insertJob,
		bindingsOf,
		cancelJob,
	} = fixture;
	const open: (() => void)[] = [];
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

	beforeAll(async () => {
		await migrate(path);
		await app.open();
		await other.open();
	}, 120_000);
	afterEach(() => {
		connection.reset();
		contender.reset();
		control.onAdmission = undefined;
		for (const release of open.splice(0)) release();
		fixture.reset();
	});
	afterAll(async () => {
		await connection.executor.close();
		await contender.executor.close();
		database.close();
	});

	agentRunLifecycleScenarios(fixture);
	agentRunScenarios(fixture);

	test("an older Sharing peer cannot build the authority", () => {
		const protectedWrites = app.makeAuthority();
		// Bun merges a module mock into the loaded exports, so an absent helper is `undefined`.
		mock.module(DELEGATION, () => ({
			...originalRuntime,
			createAgentRunAttemptRuntime: undefined,
		}));
		try {
			expect(() => protectedWrites.agentRunAuthority()).toThrow(
				new TypeError("agentRunAuthority requires @rolebook/sharing >= 2.1.0"),
			);
			expect(protectedWrites.delegatedDispatchOptions().service).toBe(service);
		} finally {
			mock.module(DELEGATION, () => originalRuntime);
		}
		expect(protectedWrites.agentRunAuthority().resourceType).toBe("document");
	});

	test("the authority needs every delegated and managed option", () => {
		const MISSING =
			"Agent runs require a grant store, write authority, attempt sealer and managed writes";
		const without = (key: "managed" | "delegatedAttempts" | "delegatedWriteAuthority") =>
			createSqliteProtectedWriteAdapter({
				adapter: app.adapter,
				sharing: app.sharing(),
				identity: app.projection.identity,
				environmentId: "test",
				authorityEpoch: "epoch-1",
				journalPrefix: "doc",
				...(key !== "managed" && { managed }),
				...(key !== "delegatedAttempts" && { delegatedAttempts }),
				...(key !== "delegatedWriteAuthority" && {
					delegatedWriteAuthority: { service, resolveAnchor },
				}),
			});
		for (const key of ["managed", "delegatedAttempts", "delegatedWriteAuthority"] as const)
			expect(() => without(key).agentRunAuthority()).toThrow(MISSING);
		expect(app.makeAuthority().forScope(agentContext)).not.toHaveProperty("agentRunWriter");
	});

	describe("races on separate connections", () => {
		/** The facade of the other process. */
		const otherRuns = (
			over: Partial<
				Parameters<
					typeof createAgentRuns<ImmediateSqliteTransaction, VerifiedRun, MutationReceipt>
				>[0]
			> = {},
		) =>
			createAgentRuns<ImmediateSqliteTransaction, VerifiedRun, MutationReceipt>({
				authority: other.makeAuthority().agentRunAuthority(),
				verifyRun: (run) => run,
				maxRunTtlMs: 600_000,
				onInternalError: (error) => errors.push(error),
				...over,
			});
		/** The run on this process, with its next transaction held while it owns the write lock. */
		const holdingWriteLock = async (ref: Awaited<ReturnType<typeof start>>) => {
			const barrier = held();
			let armed = true;
			const holding = makeRuns({
				authority: app
					.makeAuthority({
						delegatedWriteAuthority: {
							service,
							async resolveAnchor(tx, tenantId, resource) {
								if (armed) {
									armed = false;
									await barrier.hold();
								}
								return resolveAnchor(tx, tenantId, resource);
							},
						},
					})
					.agentRunAuthority(),
			});
			const bound = await holding.bind({ ...ref, agent });
			if (!bound.ok) throw new Error(bound.code);
			return { ...barrier, run: bound.run };
		};
		/** Holds the next update after its attempt is prepared and before its transaction begins. */
		const beforeTransaction = () => {
			const barrier = held();
			control.onAdmission = async () => {
				control.onAdmission = undefined;
				await barrier.hold();
			};
			return barrier;
		};
		const disable = (subject: ResourceRef) =>
			withImmediateRetry(contender.executor, (tx) =>
				tx.query(
					"UPDATE identity_projection SET eligible=0,revision=revision+1 WHERE tenant_id='tenant' AND subject_type=? AND id=?",
					[subject.type, subject.id],
				),
			);

		test("start and start: one grant, one receipt, one run", async () => {
			const doc = await document();
			const mandate = doc.mandate();
			const barrier = held();
			const first = makeRuns({ recordBinding: barrier.hold }).start(owner, mandate);
			await barrier.reached;
			const blocked = contender.blocked();
			const second = otherRuns().start(owner, mandate);
			await blocked;
			barrier.release();
			const [left, right] = await Promise.all([first, second]);
			if (!left.ok || !right.ok) throw new Error("A start failed");
			expect([left.code, right.code]).toEqual(["APPLIED", "ALREADY_APPLIED"]);
			expect(right.run).toEqual(left.run);
			expect(await doc.counts()).toEqual(state());
			expect(errors).toEqual([]);
		}, 60_000);

		test("stop commits before the update's transaction: nothing is written", async () => {
			const doc = await document();
			const { ref, run } = await bind(doc);
			const barrier = beforeTransaction();
			const pending = run.update("turn-1", doc.update());
			await barrier.reached;
			expect(await otherRuns().stop(owner, ref)).toEqual(STOPPED);
			barrier.release();
			const lost = await pending;
			// The transaction begins after the stop, so it reads the revocation itself.
			expect(lost).toMatchObject({ ok: false, code: "REFUSED" });
			expect(await doc.counts()).toEqual(state());
			if (!lost.attemptHandle) throw new Error("Missing handle");
			expect(await run.recover("turn-1", doc.update(), lost.attemptHandle)).toEqual({
				status: "void",
			});
			expect(await run.update("turn-1", doc.update())).toMatchObject({ code: "OUTCOME_VOID" });
			expect(await doc.counts()).toEqual(state({ voids: 1 }));
			expect(errors).toEqual([]);
		}, 60_000);

		test("stop waits for an update that holds the write lock", async () => {
			const doc = await document();
			const ref = await start(doc);
			const holder = await holdingWriteLock(ref);
			const pending = holder.run.update("turn-1", doc.update());
			await holder.reached;
			const blocked = contender.blocked();
			const stopping = otherRuns().stop(owner, ref);
			await blocked;
			expect(await revoked(ref)).toBe(false);
			holder.release();
			expect(await pending).toMatchObject({ ok: true, status: "committed" });
			expect(await stopping).toEqual(STOPPED);
			expect(await holder.run.update("turn-1", doc.update())).toMatchObject({
				status: "replayed",
			});
			expect(await holder.run.update("turn-2", doc.update(2))).toMatchObject({ code: "REFUSED" });
			expect(await doc.counts()).toEqual(state(EDITED));
			expect(errors).toEqual([]);
		}, 60_000);

		test("an update makes one attempt: another writer makes it uncertain, and a retry commits", async () => {
			const doc = await document();
			const { run } = await bind(doc);
			database.exec("BEGIN IMMEDIATE");
			let lost: Awaited<ReturnType<typeof run.update>>;
			connection.statements.begins = 0;
			try {
				lost = await run.update("turn-1", doc.update());
			} finally {
				database.exec("ROLLBACK");
			}
			expect(connection.statements.begins).toBe(1);
			expect(lost).toEqual({
				ok: false,
				code: "UNAVAILABLE",
				attemptHandle: expect.any(String),
			});
			expect(errors.splice(0)).toMatchObject([{ code: "SQLITE_BUSY" }]);
			expect(await doc.counts()).toEqual(state());
			expect(await run.update("turn-1", doc.update())).toMatchObject({ status: "committed" });
			expect(await doc.counts()).toEqual(state(EDITED));
			expect(errors).toEqual([]);
		}, 60_000);

		test("disabling the agent before the update's transaction: nothing is written", async () => {
			const doc = await document();
			const { run } = await bind(doc);
			const barrier = beforeTransaction();
			const pending = run.update("turn-1", doc.update());
			await barrier.reached;
			await disable(agent);
			barrier.release();
			try {
				const lost = await pending;
				expect(lost).toMatchObject({ ok: false, code: "REFUSED" });
				if (!lost.attemptHandle) throw new Error("Missing handle");
				expect(await run.recover("turn-1", doc.update(), lost.attemptHandle)).toEqual({
					status: "unknown",
				});
				expect(await doc.counts()).toEqual(state());
				await setEligible(agent, true);
				expect(await run.recover("turn-1", doc.update(), lost.attemptHandle)).toEqual({
					status: "void",
				});
				expect(await doc.counts()).toEqual(state({ voids: 1 }));
			} finally {
				await setEligible(agent, true);
			}
			expect(errors).toEqual([]);
		}, 60_000);

		test("disabling the agent waits for an update that holds the write lock", async () => {
			const doc = await document();
			const ref = await start(doc);
			const holder = await holdingWriteLock(ref);
			const pending = holder.run.update("turn-1", doc.update());
			await holder.reached;
			const blocked = contender.blocked();
			let disabled = false;
			const disabling = disable(agent).then(() => {
				disabled = true;
			});
			try {
				await blocked;
				expect(disabled).toBe(false);
				holder.release();
				const committed = await pending;
				expect(committed).toMatchObject({ ok: true, status: "committed" });
				await disabling;
				expect(await holder.run.update("turn-2", doc.update(2))).toMatchObject({
					code: "REFUSED",
				});
				// A committed invocation still replays; recovery needs an eligible agent.
				expect(await holder.run.update("turn-1", doc.update())).toMatchObject({
					status: "replayed",
				});
				if (!committed.attemptHandle) throw new Error("Missing handle");
				expect(await holder.run.recover("turn-1", doc.update(), committed.attemptHandle)).toEqual({
					status: "unknown",
				});
				expect(await doc.counts()).toEqual(state(EDITED));
			} finally {
				holder.release();
				await disabling;
				await setEligible(agent, true);
			}
			expect(errors).toEqual([]);
		}, 60_000);

		test("disabling the owner before the update's transaction: nothing is written", async () => {
			const doc = await document();
			const { run } = await bind(doc);
			const barrier = beforeTransaction();
			const pending = run.update("turn-1", doc.update());
			await barrier.reached;
			await disable(alice);
			barrier.release();
			try {
				expect(await pending).toMatchObject({ ok: false, code: "REFUSED" });
				expect(await doc.counts()).toEqual(state());
			} finally {
				await setEligible(alice, true);
			}
			expect(errors).toEqual([]);
		}, 60_000);

		test("recover commits before the update's transaction: a terminal void and no effect", async () => {
			const doc = await document();
			const { ref, run } = await bind(doc);
			const handle = await uncertain(run, "turn-1", doc.update());
			const recovering = await otherRuns().bind({ ...ref, agent });
			if (!recovering.ok) throw new Error(recovering.code);
			const barrier = beforeTransaction();
			const pending = run.update("turn-1", doc.update());
			await barrier.reached;
			expect(await recovering.run.recover("turn-1", doc.update(), handle)).toEqual({
				status: "void",
			});
			barrier.release();
			expect(await pending).toMatchObject({ ok: false, code: "OUTCOME_VOID" });
			expect(await doc.counts()).toEqual(state({ voids: 1 }));
			expect(errors).toEqual([]);
		}, 60_000);

		test("recover waits for an update that holds the write lock: the receipt and no void", async () => {
			const doc = await document();
			const { ref, run } = await bind(doc);
			const handle = await uncertain(run, "turn-1", doc.update());
			const recovering = await otherRuns().bind({ ...ref, agent });
			if (!recovering.ok) throw new Error(recovering.code);
			const holder = await holdingWriteLock(ref);
			const pending = holder.run.update("turn-1", doc.update());
			await holder.reached;
			const blocked = contender.blocked();
			const recovered = recovering.run.recover("turn-1", doc.update(), handle);
			await blocked;
			holder.release();
			const committed = await pending;
			if (!committed.ok) throw new Error(committed.code);
			expect(await recovered).toEqual({ status: "receipt", receipt: committed.receipt });
			expect(await doc.counts()).toEqual(state(EDITED));
			expect(errors).toEqual([]);
		}, 60_000);

		test("cancelling a job waits for the start that binds it, then stops its run", async () => {
			const doc = await document();
			const jobId = await insertJob(doc);
			const mandate = doc.mandate({ idempotencyKey: jobId });
			const barrier = held();
			const pending = makeRuns({
				async recordBinding(tx, binding) {
					await recordBinding(tx, binding);
					await barrier.hold();
				},
			}).start(owner, mandate);
			await barrier.reached;
			const blocked = contender.blocked();
			const cancelled = withImmediateRetry(contender.executor, (tx) =>
				tx.query("UPDATE agent_job SET cancelled_at='now' WHERE job_id=?", [jobId]),
			);
			await blocked;
			expect(await bindingsOf(jobId)).toEqual([]);
			barrier.release();
			const started = await pending;
			if (!started.ok) throw new Error(started.code);
			await cancelled;
			const jobs = makeRuns({ recordBinding });
			await cancelJob(jobs, jobId);
			expect(await revoked(started.run)).toBe(true);
			// A crashed starter that resumes learns which run it started, stopped as it is.
			expect(await jobs.start(owner, mandate)).toEqual({ ...started, code: "ALREADY_APPLIED" });
			// A cancelled job that has no run yet never obtains one.
			const unbound = await insertJob(doc);
			await cancelJob(jobs, unbound);
			expect(await jobs.start(owner, doc.mandate({ idempotencyKey: unbound }))).toEqual({
				ok: false,
				code: "CONFLICT",
			});
			expect(await bindingsOf(unbound)).toEqual([]);
			expect(await doc.counts()).toEqual(state());
			expect(errors).toEqual([]);
		}, 60_000);
	});

	test("the binding recipe refuses a run that another job holds", async () => {
		const doc = await document();
		const jobId = await insertJob(doc);
		const mandate = doc.mandate({ idempotencyKey: jobId });
		// Started without a binding, then claimed by another job.
		const run = await start(doc, mandate);
		const holder = await insertJob(doc);
		database
			.prepare(
				"INSERT INTO agent_job_binding(tenant_id,job_id,restore_epoch,audience,run_id) VALUES ('tenant',?,?,?,?)",
			)
			.run(holder, run.restoreEpoch, run.audience, run.runId);
		const jobs = makeRuns({ recordBinding });
		expect(await jobs.start(owner, mandate)).toEqual({ ok: false, code: "CONFLICT" });
		expect(await bindingsOf(jobId)).toEqual([]);
		expect(await bindingsOf(holder)).toHaveLength(1);
		expect(await revoked(run)).toBe(false);
		expect(await runs.start(owner, mandate)).toMatchObject({ code: "ALREADY_APPLIED" });
		expect(errors).toEqual([]);
	});
});

test("the emitted declarations name neither the agent-runs entry point nor its internals", () => {
	const root = join(import.meta.dir, "..", "dist");
	const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) =>
		file.endsWith(".d.ts"),
	);
	expect(files.length).toBeGreaterThan(20);
	for (const file of files)
		expect([file, readFileSync(join(root, file), "utf8")]).toEqual([
			file,
			expect.not.stringMatching(
				/agent-runs|agent-run-|AgentRun(?!Authority\b)|createAgentRunAttemptRuntime|isAgentRunKey/,
			),
		]);
});
