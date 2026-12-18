import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { applySqliteApprovalStoreMigrations } from "../src/approval-store.js";
import {
	createBunSqliteExecutor,
	SqliteSharedConnectionGuardError,
	SqliteTransactionEndedError,
} from "../src/bun.js";
import { applySqliteDelegationMigrations } from "../src/delegation-migrations.js";
import { applySqliteGovernanceMigrations } from "../src/governance-migrations.js";
import {
	applyPolicyStoreMigrations,
	applyResourceSharingMigrations,
	isRetryableBusyError,
	withImmediateTransaction,
} from "../src/index.js";
import {
	MEMBER,
	OWNER,
	openWorld,
	resource,
	TENANT,
	type World,
} from "./shared-connection-world.js";

/*
 * The shared-connection guard of the bun:sqlite executor (`guardSharedConnection`). An application
 * that hands its own connection to Rolebook and keeps writing on it must never be told a write
 * succeeded that a Rolebook rollback then discards: while a Rolebook transaction is open such a
 * write, made between Rolebook's statements, is refused with SQLITE_READONLY and not saved. What the
 * guard cannot catch is pinned in shared-connection-drivers.test.ts and below. Driver wrappers for
 * better-sqlite3 and node:sqlite are in shared-connection-drivers.test.ts, failure injection at
 * every step of the guard in shared-connection-guard-failures.test.ts.
 */

const READONLY = { code: "SQLITE_READONLY" };

function errorOf(value: unknown): Error {
	if (value instanceof Error) return value;
	throw new Error(`expected an Error, got ${String(value)}`);
}

const initInput = (id: string) => ({
	tenantId: TENANT,
	resourceId: id,
	owner: OWNER,
	actor: OWNER,
	occurredAt: new Date(),
});

async function migrated(w: World) {
	await applyResourceSharingMigrations(w.executor, resource);
}

function insertProject(w: World, id: string) {
	w.raw.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, 'v1')", [TENANT, id]);
}

async function withProject(w: World) {
	await migrated(w);
	insertProject(w, "p1");
	expect(await w.adapter.initializeResource(initInput("p1"))).toBe("applied");
}

const grant = (w: World, idempotencyKey = "grant-1") =>
	w.tenant().execute({
		kind: "grantRole",
		resource: { type: "project", id: "p1" },
		subject: MEMBER,
		role: "viewer",
		idempotencyKey,
	});

interface Operation {
	readonly name: string;
	prepare?(w: World): Promise<void>;
	run(w: World): Promise<unknown>;
}

/** Every operation of the earlier shared-handle investigation, on this repository's code. */
const OPERATIONS: readonly Operation[] = [
	{ name: "applyResourceSharingMigrations", run: (w) => migrated(w) },
	{ name: "applyPolicyStoreMigrations", run: (w) => applyPolicyStoreMigrations(w.executor) },
	{
		name: "applySqliteApprovalStoreMigrations",
		run: (w) => applySqliteApprovalStoreMigrations(w.executor),
	},
	{
		name: "applySqliteGovernanceMigrations",
		run: (w) => applySqliteGovernanceMigrations(w.executor, { tablePrefix: "gov" }),
	},
	{
		name: "applySqliteDelegationMigrations",
		run: (w) => applySqliteDelegationMigrations(w.executor, { tablePrefix: "dlg" }),
	},
	{
		name: "adapter.initializeResource",
		prepare: async (w) => {
			await migrated(w);
			insertProject(w, "p1");
		},
		run: (w) => w.adapter.initializeResource(initInput("p1")),
	},
	{
		name: "lifecycle initialize",
		prepare: migrated,
		run: (w) =>
			w.adapter.withLifecycleTransaction(async (tx) => {
				await tx.query("INSERT INTO project (workspace_id, id, version) VALUES (?, 'p1', 'v1')", [
					TENANT,
				]);
				return w.adapter.initializeResourceInTransaction(tx, initInput("p1"));
			}),
	},
	{
		name: "lifecycle delete",
		prepare: withProject,
		run: (w) =>
			w.adapter.withLifecycleTransaction((tx) =>
				w.adapter.resourceDeletedInTransaction(tx, {
					tenantId: TENANT,
					resourceId: "p1",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					actor: OWNER,
					requiredEligibleSubjects: [],
					idempotencyKey: "delete-1",
					idempotencyFingerprint: "delete-1",
					occurredAt: new Date(),
					deleteResource: async () => {
						const rows = await tx.query(
							"DELETE FROM project WHERE workspace_id = ? AND id = 'p1' AND version = 'v1' RETURNING id",
							[TENANT],
						);
						return rows.rows.length === 1 ? "applied" : "conflict";
					},
				}),
			),
	},
	{
		name: "lifecycle move",
		prepare: async (w) => {
			await withProject(w);
			w.raw.run("INSERT INTO member VALUES ('globex', ?)", [OWNER.id]);
		},
		run: (w) =>
			w.adapter.withLifecycleTransaction((tx) =>
				w.adapter.resourceMovedInTransaction(tx, {
					fromTenantId: TENANT,
					toTenantId: "globex",
					resourceId: "p1",
					expectedResourceVersion: "v1",
					expectedSharingRevision: "0",
					resultingResourceVersion: "v2",
					actor: OWNER,
					requiredEligibleSubjects: [OWNER],
					idempotencyKey: "move-1",
					idempotencyFingerprint: "move-1",
					occurredAt: new Date(),
					moveResource: async () => {
						const rows = await tx.query(
							"UPDATE project SET workspace_id = 'globex', version = 'v2' WHERE workspace_id = ? AND id = 'p1' AND version = 'v1' RETURNING id",
							[TENANT],
						);
						return rows.rows.length === 1 ? "applied" : "conflict";
					},
				} as never),
			),
	},
	{ name: "command grantRole", prepare: withProject, run: (w) => grant(w) },
	{
		name: "command issueInvitation",
		prepare: withProject,
		run: (w) =>
			w.tenant().execute({
				kind: "issueInvitation",
				resource: { type: "project", id: "p1" },
				recipient: { type: "subject", subject: MEMBER },
				role: "viewer",
				expiresAt: new Date(Date.now() + 3_600_000),
				idempotencyKey: "invite-1",
			}),
	},
	{
		name: "command refused (unknown resource)",
		prepare: withProject,
		run: (w) =>
			w.tenant().execute({
				kind: "grantRole",
				resource: { type: "project", id: "missing" },
				subject: MEMBER,
				role: "viewer",
				idempotencyKey: "grant-2",
			}),
	},
	{
		name: "authorize",
		prepare: withProject,
		run: (w) => w.tenant().authorize({ resource: { type: "project", id: "p1" }, action: "read" }),
	},
	{
		name: "adapter.pruneSettledRecords",
		prepare: withProject,
		run: (w) =>
			w.adapter.pruneSettledRecords({
				scope: { tenantId: TENANT },
				kinds: ["idempotency"],
				idempotencyRetentionMs: 7 * 86_400_000,
				limit: 10,
			} as never),
	},
	{
		name: "lifecycle initialize, callback awaits a timer",
		prepare: migrated,
		run: (w) =>
			w.adapter.withLifecycleTransaction(async (tx) => {
				await tx.query("INSERT INTO project (workspace_id, id, version) VALUES (?, 'p1', 'v1')", [
					TENANT,
				]);
				await new Promise((resolve) => setTimeout(resolve, 2));
				return w.adapter.initializeResourceInTransaction(tx, initInput("p1"));
			}),
	},
	{
		name: "command grantRole, fence and identity await a timer",
		prepare: async (w) => {
			await withProject(w);
			w.controls.slow = true;
		},
		run: (w) => grant(w, "grant-3"),
	},
	{
		name: "withImmediateTransaction",
		prepare: migrated,
		run: (w) =>
			withImmediateTransaction(w.executor, async (tx) => {
				await tx.query("INSERT INTO project (workspace_id, id, version) VALUES (?, 'p9', 'v1')", [
					TENANT,
				]);
				await tx.query("SELECT 1");
			}),
	},
];

type Where = "microtask" | "event loop";
type Outcome = "succeeds" | "fails";

const turn = (where: Where) =>
	where === "microtask" ? Promise.resolve() : new Promise<void>((resolve) => setImmediate(resolve));

/** How an operation ended, without values that differ from run to run. */
function ending(settled: { readonly value?: unknown; readonly error?: unknown }): string {
	if ("error" in settled) return `rejected ${errorOf(settled.error).message}`;
	const value = settled.value as { ok?: unknown; code?: unknown; allowed?: unknown } | undefined;
	if (typeof value !== "object" || value === null) return `resolved ${String(value)}`;
	return `resolved ${JSON.stringify({ ok: value.ok, code: value.code, allowed: value.allowed })}`;
}

/**
 * Runs `operation` while the application writes once on the same connection as soon as it sees a
 * Rolebook transaction open, between microtasks or between event-loop turns. When `outcome` is
 * "fails", the next Rolebook statement after the application's write throws.
 */
async function attempt(operation: Operation, where: Where, outcome: Outcome, guard: boolean) {
	const w = openWorld({ guardSharedConnection: guard });
	try {
		await operation.prepare?.(w);
		let done = false;
		const running = Promise.resolve()
			.then(() => operation.run(w))
			.then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			)
			.finally(() => {
				done = true;
			});
		let window = false;
		let write: unknown = "not attempted";
		for (let i = 0; i < 200_000 && !done; i += 1) {
			await turn(where);
			if (done || !w.raw.inTransaction) continue;
			window = true;
			try {
				w.raw.run("INSERT INTO app_note VALUES ('note')");
				write = "acknowledged";
			} catch (error) {
				write = error;
			}
			if (outcome === "fails") w.controls.failNextStatement = true;
			break;
		}
		const settled = await running;
		w.controls.failNextStatement = false;
		const kept = w.count("SELECT count(*) FROM app_note") === 1;
		const queryOnly = w.queryOnly();
		const inTransaction = w.raw.inTransaction;
		w.raw.run("INSERT INTO app_note VALUES ('later')");
		return { window, write, ended: ending(settled), kept, queryOnly, inTransaction };
	} finally {
		w.dispose();
	}
}

describe("shared connection guard: every operation", () => {
	test("refuses the application's write during each operation, loses nothing, and ends each operation as without the guard", async () => {
		const lines: string[] = [];
		let lostWithoutGuard = 0;
		let refused = 0;
		for (const operation of OPERATIONS) {
			for (const where of ["microtask", "event loop"] as const) {
				for (const outcome of ["succeeds", "fails"] as const) {
					const label = `${operation.name} | ${where} | ${outcome}`;
					const unguarded = await attempt(operation, where, outcome, false);
					const guarded = await attempt(operation, where, outcome, true);
					if (unguarded.window && unguarded.write === "acknowledged" && !unguarded.kept)
						lostWithoutGuard += 1;
					// The guard adds no await, so the application gets the same chance to write.
					expect({ label, window: guarded.window }).toEqual({ label, window: unguarded.window });
					expect({ label, ended: guarded.ended }).toEqual({ label, ended: unguarded.ended });
					if (guarded.window) {
						expect(guarded.write).toMatchObject(READONLY);
						expect({ label, kept: guarded.kept }).toEqual({ label, kept: false });
						refused += 1;
					}
					expect({
						label,
						queryOnly: guarded.queryOnly,
						inTransaction: guarded.inTransaction,
					}).toEqual({
						label,
						queryOnly: 0,
						inTransaction: false,
					});
					lines.push(
						`${label} | window ${guarded.window} | unguarded write ${unguarded.write === "acknowledged" ? (unguarded.kept ? "kept" : "LOST") : "-"} | guarded write ${guarded.window ? "refused" : "-"} | ${guarded.ended}`,
					);
				}
			}
		}
		// Without the guard the same runs lose acknowledged writes; with it none is lost.
		expect(lostWithoutGuard).toBeGreaterThan(0);
		expect(refused).toBeGreaterThan(OPERATIONS.length);
		if (process.env.ROLEBOOK_PRINT_GUARD_MATRIX) console.log(lines.join("\n"));
	}, 300_000);
});

describe("shared connection guard: the smallest reproduction", () => {
	async function reproduce(guardSharedConnection?: boolean) {
		const database = new Database(":memory:");
		database.run("CREATE TABLE app_note (id TEXT PRIMARY KEY)");
		const executor = createBunSqliteExecutor(
			database,
			guardSharedConnection === undefined ? {} : { guardSharedConnection },
		);
		const rolebookWork = withImmediateTransaction(executor, async (tx) => {
			await tx.query("SELECT 1");
			await tx.query("SELECT 1");
			throw new Error("any failure inside the Rolebook transaction");
		}).catch((error: unknown) => `rolled back: ${errorOf(error).message}`);
		await Promise.resolve();
		const inTransaction = database.inTransaction;
		let write: unknown = "acknowledged";
		try {
			database.run("INSERT INTO app_note VALUES ('saved?')");
		} catch (error) {
			write = error;
		}
		const ended = await rolebookWork;
		const rows = (database.query("SELECT count(*) AS n FROM app_note").get() as { n: number }).n;
		database.close();
		return { inTransaction, write, ended, rows };
	}

	test("the write throws SQLITE_READONLY and nothing is saved or lost", async () => {
		const result = await reproduce();
		expect(result.inTransaction).toBe(true);
		expect(result.write).toMatchObject(READONLY);
		expect(result.ended).toBe("rolled back: any failure inside the Rolebook transaction");
		expect(result.rows).toBe(0);
	});

	test("with guardSharedConnection: false the write is acknowledged and then rolled back, as in 1.2.1", async () => {
		const result = await reproduce(false);
		expect(result.inTransaction).toBe(true);
		expect(result.write).toBe("acknowledged");
		expect(result.ended).toBe("rolled back: any failure inside the Rolebook transaction");
		expect(result.rows).toBe(0);
	});
});

describe("shared connection guard: settings", () => {
	test("refuses to start when query_only is already on, and leaves the setting alone", async () => {
		const database = new Database(":memory:");
		const prepared: string[] = [];
		const executor = createBunSqliteExecutor({
			prepare: (sql) => {
				prepared.push(sql);
				return database.prepare(sql);
			},
			get inTransaction() {
				return database.inTransaction;
			},
		});
		database.run("PRAGMA query_only = ON");
		prepared.length = 0;
		let ran = false;
		const error = await executor
			.transaction({ behavior: "immediate" }, async () => {
				ran = true;
			})
			.catch(errorOf);
		expect(error).toBeInstanceOf(SqliteSharedConnectionGuardError);
		expect(error).toMatchObject({ code: "SQLITE_SHARED_CONNECTION_GUARD" });
		expect(errorOf(error).message).toContain("query_only is already on");
		expect(ran).toBe(false);
		expect(prepared).toEqual(["PRAGMA query_only"]);
		expect(database.inTransaction).toBe(false);
		expect(database.prepare("PRAGMA query_only").get()).toEqual({ query_only: 1 });
		// A guard refusal is never retried as a busy error.
		expect(isRetryableBusyError(error)).toBe(false);
		database.close();
	});

	test("a read-only operation such as authorize() on a connection the application keeps read-only throws by default; guardSharedConnection: false restores it", async () => {
		const outcomes: unknown[] = [];
		for (const options of [{}, { guardSharedConnection: false }]) {
			const world = openWorld(options);
			try {
				await withProject(world);
				world.raw.run("PRAGMA query_only = ON");
				outcomes.push(
					await world
						.tenant()
						.authorize({ resource: { type: "project", id: "p1" }, action: "read" })
						.then(
							(decision: { allowed?: boolean }) => ({ allowed: decision.allowed }),
							(error: unknown) => error,
						),
				);
				expect(world.queryOnly()).toBe(1);
			} finally {
				world.dispose();
			}
		}
		expect(outcomes[0]).toBeInstanceOf(SqliteSharedConnectionGuardError);
		expect(errorOf(outcomes[0]).message).toContain("query_only is already on");
		expect(outcomes[1]).toEqual({ allowed: true });
	});

	test("refuses a connection that does not report inTransaction as a boolean, before running anything on it", () => {
		const database = new Database(":memory:");
		const prepared: string[] = [];
		const handle = {
			prepare: (sql: string) => {
				prepared.push(sql);
				return database.prepare(sql);
			},
		};
		for (const options of [{}, { guardSharedConnection: false }])
			expect(() => createBunSqliteExecutor(handle as never, options)).toThrow(
				"must report inTransaction as a boolean",
			);
		expect(prepared).toEqual([]);
		database.close();
	});

	test("refuses to start while the application has its own transaction open", async () => {
		const database = new Database(":memory:");
		const executor = createBunSqliteExecutor(database);
		database.run("BEGIN");
		await expect(
			executor.transaction({ behavior: "immediate" }, async () => undefined),
		).rejects.toThrow("SQLite connection already has a transaction");
		expect(database.prepare("PRAGMA query_only").get()).toEqual({ query_only: 0 });
		database.run("ROLLBACK");
		database.close();
	});

	test("guards the connection a caller passes, not the one the factory form opens", async () => {
		const prepared: string[] = [];
		const tracing = (database: Database) => ({
			prepare: (sql: string) => {
				prepared.push(sql);
				return database.prepare(sql);
			},
			get inTransaction() {
				return database.inTransaction;
			},
			close: () => database.close(),
		});
		const owned = createBunSqliteExecutor(() => tracing(new Database(":memory:")));
		await owned.transaction({ behavior: "immediate" }, (tx) => tx.query("SELECT 1"));
		expect(prepared.filter((sql) => sql.startsWith("PRAGMA query_only"))).toEqual([]);
		await owned.close();

		// Asked for explicitly, the factory form is guarded too.
		prepared.length = 0;
		const guardedOwned = createBunSqliteExecutor(() => tracing(new Database(":memory:")), {
			guardSharedConnection: true,
		});
		await guardedOwned.transaction({ behavior: "immediate" }, (tx) => tx.query("SELECT 1"));
		expect(prepared.filter((sql) => sql.startsWith("PRAGMA query_only"))).toEqual([
			"PRAGMA query_only",
			"PRAGMA query_only = ON",
			"PRAGMA query_only",
			// Still on before COMMIT: nobody switched it off.
			"PRAGMA query_only",
			"PRAGMA query_only = OFF",
			"PRAGMA query_only",
		]);
		await guardedOwned.close();
	});

	test("reads run with query_only on; each other statement checks it is still on, then switches it off and on around itself", async () => {
		const database = new Database(":memory:");
		database.run("CREATE TABLE item (value TEXT)");
		const prepared: string[] = [];
		const executor = createBunSqliteExecutor({
			prepare: (sql) => {
				prepared.push(sql);
				return database.prepare(sql);
			},
			get inTransaction() {
				return database.inTransaction;
			},
		});
		prepared.length = 0;
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("SELECT count(*) FROM item");
			await tx.query("/* read */ select 1");
			await tx.query("INSERT INTO item VALUES ('a')");
			await tx.query("WITH v AS (SELECT 'b') INSERT INTO item SELECT * FROM v");
		});
		expect(prepared).toEqual([
			"PRAGMA query_only",
			"BEGIN IMMEDIATE",
			"PRAGMA query_only = ON",
			"PRAGMA query_only",
			"SELECT 1 FROM main.sqlite_schema LIMIT 1",
			"SELECT count(*) FROM item",
			"/* read */ select 1",
			"PRAGMA query_only",
			"PRAGMA query_only = OFF",
			"INSERT INTO item VALUES ('a')",
			"PRAGMA query_only = ON",
			// A statement that does not start with SELECT is switched for, reads in WITH included.
			"PRAGMA query_only",
			"PRAGMA query_only = OFF",
			"WITH v AS (SELECT 'b') INSERT INTO item SELECT * FROM v",
			"PRAGMA query_only = ON",
			"PRAGMA query_only",
			"PRAGMA query_only = OFF",
			"PRAGMA query_only",
			"COMMIT",
		]);
		expect(database.prepare("SELECT count(*) AS n FROM item").get()).toEqual({ n: 2 });
		database.close();
	});

	test("SQLite applies a flag pragma when it is prepared, so running a kept statement again does not reliably re-apply it", () => {
		// Why every switch prepares its own statement (see bun.ts). Same results on node:sqlite and
		// better-sqlite3 in shared-connection-drivers.test.ts.
		const database = new Database(":memory:");
		const read = () => {
			const statement = database.prepare("PRAGMA query_only");
			try {
				return (statement.get() as { query_only: number }).query_only;
			} finally {
				statement.finalize();
			}
		};
		// Switched off by preparing (never running) another pragma statement: the kept ON does nothing.
		const on = database.prepare("PRAGMA query_only = ON");
		expect(read()).toBe(1);
		const off = database.prepare("PRAGMA query_only = OFF");
		expect(read()).toBe(0);
		on.run();
		expect(read()).toBe(0);
		// Switched off by running the other statement: now the kept ON is recompiled and applies.
		off.run();
		expect(read()).toBe(0);
		on.run();
		expect(read()).toBe(1);
		on.finalize();
		off.finalize();
		database.close();
	});
});

describe("shared connection guard: lifecycle callbacks that bypass their transaction object", () => {
	test("a callback that writes on the connection fails with guidance, and nothing is saved", async () => {
		const w = openWorld();
		try {
			await migrated(w);
			const error = await w.adapter
				.withLifecycleTransaction(async (tx) => {
					// Wrong: the application's own connection, not `tx`.
					insertProject(w, "p1");
					return w.adapter.initializeResourceInTransaction(tx, initInput("p1"));
				})
				.catch(errorOf);
			expect(error).toBeInstanceOf(SqliteSharedConnectionGuardError);
			expect(errorOf(error).message).toContain("write through the transaction object it receives");
			expect(errorOf(error).cause).toMatchObject(READONLY);
			expect(isRetryableBusyError(error)).toBe(false);
			expect(w.count("SELECT count(*) FROM project")).toBe(0);
			expect(w.count("SELECT count(*) FROM project_rolebook_owner")).toBe(0);
			expect(w.queryOnly()).toBe(0);
			expect(w.raw.inTransaction).toBe(false);
		} finally {
			w.dispose();
		}
	});

	test("a delete callback that deletes on the connection fails with guidance, and nothing changes", async () => {
		const w = openWorld();
		try {
			await withProject(w);
			const error = await w.adapter
				.withLifecycleTransaction((tx) =>
					w.adapter.resourceDeletedInTransaction(tx, {
						tenantId: TENANT,
						resourceId: "p1",
						expectedResourceVersion: "v1",
						expectedSharingRevision: "0",
						actor: OWNER,
						requiredEligibleSubjects: [],
						idempotencyKey: "delete-1",
						idempotencyFingerprint: "delete-1",
						occurredAt: new Date(),
						deleteResource: async () => {
							w.raw.run("DELETE FROM project WHERE id = 'p1'");
							return "applied";
						},
					}),
				)
				.catch(errorOf);
			expect(error).toBeInstanceOf(SqliteSharedConnectionGuardError);
			expect(errorOf(error).message).toContain("write through the transaction object it receives");
			expect(w.count("SELECT count(*) FROM project")).toBe(1);
			expect(w.count("SELECT count(*) FROM project_rolebook_owner")).toBe(1);
			expect(w.count("SELECT count(*) FROM project_rolebook_lifecycle")).toBe(0);
			expect(w.queryOnly()).toBe(0);
		} finally {
			w.dispose();
		}
	});

	test("with guardSharedConnection: false the same callback commits its write, as in 1.2.1", async () => {
		const w = openWorld({ guardSharedConnection: false });
		try {
			await migrated(w);
			expect(
				await w.adapter.withLifecycleTransaction(async (tx) => {
					insertProject(w, "p1");
					return w.adapter.initializeResourceInTransaction(tx, initInput("p1"));
				}),
			).toBe("applied");
			expect(w.count("SELECT count(*) FROM project")).toBe(1);
		} finally {
			w.dispose();
		}
	});
});

/** Polls between microtasks and runs `verb` on the connection once `ready()` holds. */
async function foreignControl(
	w: World,
	verb: "COMMIT" | "ROLLBACK",
	ready: () => boolean,
	operation: () => Promise<unknown>,
) {
	let done = false;
	let fired = false;
	const running = operation()
		.then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		)
		.finally(() => {
			done = true;
		});
	while (!done) {
		await Promise.resolve();
		if (!fired && w.raw.inTransaction && ready()) {
			fired = true;
			w.raw.run(verb);
		}
	}
	return { fired, settled: await running };
}

function schemaOf(w: World): string[] {
	return (
		w.raw
			.query(
				"SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
			)
			.all() as { type: string; name: string; sql: string | null }[]
	).map((row) => `${row.type} ${row.name} ${row.sql ?? ""}`);
}

const DDL = /^\s*(CREATE|ALTER|DROP)\b/i;
const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i;

describe("shared connection guard: a foreign COMMIT or ROLLBACK", () => {
	test("in migrations fails with SqliteTransactionEndedError; a rerun completes the schema", async () => {
		const clean = openWorld();
		await migrated(clean);
		const expected = schemaOf(clean);
		clean.dispose();
		for (const verb of ["COMMIT", "ROLLBACK"] as const) {
			for (const after of [1, 4, 8]) {
				const w = openWorld();
				try {
					let ddl = 0;
					w.controls.onPrepare = (sql) => {
						if (DDL.test(sql)) ddl += 1;
					};
					const { fired, settled } = await foreignControl(
						w,
						verb,
						() => ddl >= after,
						() => migrated(w),
					);
					expect(fired).toBe(true);
					expect("error" in settled && settled.error).toBeInstanceOf(SqliteTransactionEndedError);
					expect(settled).toMatchObject({ error: { code: "SQLITE_TRANSACTION_ENDED" } });
					const saved = schemaOf(w).length - 3; // the application's three tables
					// After COMMIT, the objects created before it stay; after ROLLBACK, none do.
					if (verb === "COMMIT") expect(saved).toBeGreaterThan(0);
					else expect(saved).toBe(0);
					expect(w.queryOnly()).toBe(0);
					expect(w.raw.inTransaction).toBe(false);
					w.controls.onPrepare = undefined;
					await migrated(w);
					expect(schemaOf(w)).toEqual(expected);
				} finally {
					w.dispose();
				}
			}
		}
	}, 60_000);

	/*
	 * KNOWN LIMITATION, documented rather than hidden: a foreign COMMIT in the middle of a command's
	 * write transaction saves the command's writes made so far, and rerunning the command does NOT
	 * repair them. The guard cannot refuse COMMIT (SQLite allows it under query_only); it only stops
	 * Rolebook at its next statement. The rows below are what this repository's grantRole leaves.
	 */
	test("in grantRole after k of its writes: what stays saved, and what a retry with the same key does", async () => {
		const state = (w: World) => ({
			members: w.count("SELECT count(*) FROM project_rolebook_member"),
			audit: w.count("SELECT count(*) FROM project_rolebook_audit"),
			idempotency: w.count("SELECT count(*) FROM project_rolebook_idempotency"),
			revision: w.count("SELECT rolebook_sharing_revision FROM project WHERE id = 'p1'"),
		});
		const complete = { members: 1, audit: 2, idempotency: 1, revision: 1 };
		const untouched = { members: 0, audit: 1, idempotency: 0, revision: 0 };
		// k: writes of the command's mutation transaction before the foreign COMMIT (its writes are
		// the writer barrier, member, revision, revision floor, idempotency record, audit event).
		const commit = [
			{ k: 0, saved: untouched, retry: "APPLIED", final: complete },
			{ k: 1, saved: untouched, retry: "APPLIED", final: complete },
			// Half-applied: a member without its audit event, idempotency record or revision.
			{
				k: 2,
				saved: { members: 1, audit: 1, idempotency: 0, revision: 0 },
				retry: "MEMBER_ALREADY_EXISTS",
				final: { members: 1, audit: 1, idempotency: 0, revision: 0 },
			},
			{
				k: 3,
				saved: { members: 1, audit: 1, idempotency: 0, revision: 1 },
				retry: "MEMBER_ALREADY_EXISTS",
				final: { members: 1, audit: 1, idempotency: 0, revision: 1 },
			},
			{
				k: 4,
				saved: { members: 1, audit: 1, idempotency: 0, revision: 1 },
				retry: "MEMBER_ALREADY_EXISTS",
				final: { members: 1, audit: 1, idempotency: 0, revision: 1 },
			},
			// Half-applied: the retry replays the idempotency record; the audit event stays missing.
			{
				k: 5,
				saved: { members: 1, audit: 1, idempotency: 1, revision: 1 },
				retry: "ALREADY_APPLIED",
				final: { members: 1, audit: 1, idempotency: 1, revision: 1 },
			},
			{ k: 6, saved: complete, retry: "ALREADY_APPLIED", final: complete },
		];
		for (const verb of ["COMMIT", "ROLLBACK"] as const) {
			for (const expected of commit) {
				const w = openWorld();
				try {
					await withProject(w);
					let begins = 0;
					let writes = 0;
					w.controls.onPrepare = (sql) => {
						if (sql.startsWith("BEGIN")) begins += 1;
						// The command's third transaction is the one that writes the grant.
						else if (begins >= 3 && WRITE.test(sql)) writes += 1;
					};
					const { fired, settled } = await foreignControl(
						w,
						verb,
						() => begins >= 3 && writes >= expected.k,
						() => grant(w),
					);
					w.controls.onPrepare = undefined;
					const label = `${verb} after ${expected.k} writes`;
					expect({ label, fired }).toEqual({ label, fired: true });
					expect({ label, error: "error" in settled && settled.error }).toEqual({
						label,
						error: expect.any(SqliteTransactionEndedError),
					});
					expect(w.queryOnly()).toBe(0);
					expect(w.raw.inTransaction).toBe(false);
					const saved = state(w);
					const retry = (await grant(w)) as { code: string };
					if (verb === "COMMIT") {
						expect({ label, saved }).toEqual({ label, saved: expected.saved });
						expect({ label, retry: retry.code, final: state(w) }).toEqual({
							label,
							retry: expected.retry,
							final: expected.final,
						});
					} else {
						// A foreign ROLLBACK discards everything; the retry applies the grant whole.
						expect({ label, saved }).toEqual({ label, saved: untouched });
						expect({ label, retry: retry.code, final: state(w) }).toEqual({
							label,
							retry: "APPLIED",
							final: complete,
						});
					}
				} finally {
					w.dispose();
				}
			}
		}
	}, 60_000);

	test("ROLLBACK then BEGIN by the application between two Rolebook statements is not detected", async () => {
		// The in-transaction flag is all SQLite offers; a transaction the application reopened looks
		// like Rolebook's. With the guard on, the application still cannot write in it, and Rolebook's
		// earlier statements were rolled back with the application's ROLLBACK.
		const database = new Database(":memory:");
		database.run("CREATE TABLE item (value TEXT)");
		const executor = createBunSqliteExecutor(database);
		const work = executor.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("INSERT INTO item VALUES ('first')");
			await new Promise((resolve) => setTimeout(resolve, 1));
			await tx.query("INSERT INTO item VALUES ('second')");
		});
		while (!database.inTransaction) await Promise.resolve();
		await Promise.resolve();
		database.run("ROLLBACK");
		database.run("BEGIN");
		expect(() => database.run("INSERT INTO item VALUES ('application')")).toThrow(
			"attempt to write a readonly database",
		);
		await work;
		// Widened: the polling loop above narrowed the flag to true.
		expect(database.inTransaction as boolean).toBe(false);
		expect(database.prepare("SELECT value FROM item").all()).toEqual([{ value: "second" }]);
		database.close();
	});
});

describe("shared connection guard: transaction ownership in the factory form", () => {
	test("a COMMIT on the connection by other code fails the transaction with SqliteTransactionEndedError", async () => {
		let opened: Database | undefined;
		const executor = createBunSqliteExecutor(() => {
			opened = new Database(":memory:");
			opened.run("CREATE TABLE item (value TEXT)");
			return opened;
		});
		const database = opened as unknown as Database;
		const error = await executor
			.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO item VALUES ('a')");
				database.run("COMMIT");
				await tx.query("INSERT INTO item VALUES ('b')");
			})
			.catch(errorOf);
		expect(error).toBeInstanceOf(SqliteTransactionEndedError);
		expect(isRetryableBusyError(error)).toBe(false);
		// The statement before the foreign COMMIT stays saved; none ran after it.
		expect(database.prepare("SELECT value FROM item").all()).toEqual([{ value: "a" }]);
		const beforeCommit = await executor
			.transaction({ behavior: "immediate" }, async () => {
				database.run("ROLLBACK");
			})
			.catch(errorOf);
		expect(beforeCommit).toBeInstanceOf(SqliteTransactionEndedError);
		await executor.close();
	});
});
