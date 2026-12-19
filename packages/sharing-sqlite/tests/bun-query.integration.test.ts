import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { QueryConfigurationError } from "@rolebook/sharing/internal/transaction-runtime";
import {
	createBunSqliteQueryExecutorWithHost,
	runSqliteQueryLease,
} from "../src/bun-query-executor.js";
import { MAX_QUERY_IPC_BYTES } from "../src/bun-query-protocol.js";
import {
	createBunSqliteQueryExecutor,
	QueryCloseError,
	type SqliteQueryExecutor,
} from "../src/bun-query.js";
import { createBunSqliteExecutor, SqliteCommitOutcomeUnknownError } from "../src/bun.js";
import { QueryUnavailableError } from "../src/query-errors.js";
import type { ParameterizedSqliteExecutor } from "../src/sql.js";
import { isRetryableBusyError } from "../src/sql.js";
import {
	eventually,
	type Gate,
	HeldWork,
	holdWalRecovery,
	nextTurn,
	recordingHost,
	rejectionOf,
	type WalFile,
	walFile,
	walRecoveryNotInduced,
} from "./bun-query-support.js";
import { executorContract } from "./executor-contract.js";
import { temporaryDirectory } from "./support.js";

/*
 * The worker executor against real Bun worker threads and real WAL files. Blocking is made
 * deterministic with SQLite's own locks: the test holds a lock on another connection while the
 * worker's connection waits for it in SQLite's busy handler, a synchronous native wait no
 * terminate() can interrupt, until the test releases the lock.
 */

const LONG = 120_000;
const executors: SqliteQueryExecutor[] = [];
const files: WalFile[] = [];
afterEach(async () => {
	for (const executor of executors.splice(0)) await executor.close().catch(() => undefined);
	for (const file of files.splice(0)) file.dispose();
});

function file(statements: readonly string[] = ["CREATE TABLE item (v TEXT)"]): WalFile {
	const created = walFile(statements);
	files.push(created);
	return created;
}

function open(filename: string, maxConnections = 1, host = recordingHost()) {
	const executor = createBunSqliteQueryExecutorWithHost({ filename, maxConnections }, host.host);
	executors.push(executor);
	return { executor, events: host.events };
}

/** Make the (single) worker wait in SQLite's busy handler instead of failing fast. */
async function waitForLocks(executor: ParameterizedSqliteExecutor): Promise<void> {
	await executor.query("PRAGMA busy_timeout = 600000");
}

/** Hold the database write lock on another connection until `release()`, which is idempotent. */
function holdLock(connection: Database) {
	connection.run("BEGIN IMMEDIATE");
	connection.run("INSERT INTO item VALUES ('holder')");
	return {
		release: () => {
			if (connection.inTransaction) connection.run("ROLLBACK");
		},
	};
}

const LONG_STATEMENT =
	"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 20000000) SELECT count(*) AS n FROM c";

/** Close, retrying while a worker is still finishing a statement it could not be stopped in. */
async function closeEventually(executor: SqliteQueryExecutor): Promise<void> {
	for (;;) {
		try {
			await executor.close();
			return;
		} catch (error) {
			expect(error).toBeInstanceOf(QueryCloseError);
		}
	}
}

function count(target: WalFile): number {
	const connection = target.connect();
	return (connection.query("SELECT count(*) AS n FROM item").get() as { n: number }).n;
}

const contractExecutors = new Map<ParameterizedSqliteExecutor, () => Promise<void>>();
const subjects = [
	{
		name: "bun:sqlite executor",
		serializes: true,
		open(filename: string) {
			const executor = createBunSqliteExecutor(filename);
			contractExecutors.set(executor, () => executor.close());
			return executor;
		},
	},
	{ name: "worker executor, one connection", serializes: true, maxConnections: 1 },
	{ name: "worker executor, three connections", serializes: false, maxConnections: 3 },
].map((subject) => ({
	name: subject.name,
	serializes: subject.serializes,
	open:
		"open" in subject && subject.open
			? subject.open
			: (filename: string) => {
					const executor = createBunSqliteQueryExecutor({
						filename,
						maxConnections: "maxConnections" in subject ? subject.maxConnections : 1,
					});
					contractExecutors.set(executor, () => executor.close());
					return executor;
				},
	async close(executor: ParameterizedSqliteExecutor) {
		await contractExecutors.get(executor)?.();
		contractExecutors.delete(executor);
	},
}));

describe("ParameterizedSqliteExecutor contract on every executor", () => {
	for (const subject of subjects) {
		for (const contract of executorContract(subject)) test(contract.name, contract.run, LONG);
	}
});

describe("ordinary immediate writer queue", () => {
	const immediate = { behavior: "immediate" } as const;

	test(
		"commits 400 concurrent writes on the default pool in submission order",
		async () => {
			const target = file();
			const executor = createBunSqliteQueryExecutor({ filename: target.filename });
			executors.push(executor);
			const values = Array.from({ length: 400 }, (_, i) => String(i));
			await Promise.all(
				values.map((value) =>
					executor.transaction(immediate, (tx) => tx.query("INSERT INTO item VALUES (?)", [value])),
				),
			);
			expect((await executor.query("SELECT v FROM item ORDER BY rowid")).rows).toEqual(
				values.map((v) => ({ v })),
			);
		},
		LONG,
	);

	test("rejects re-entry before waiting and passes the turn on after rollback", async () => {
		const { executor } = open(file().filename, 2);
		const failed = executor.transaction(immediate, async (tx) => {
			await tx.query("INSERT INTO item VALUES ('discard')");
			expect((await rejectionOf(executor.transaction(immediate, async () => 0))).message).toContain(
				"use the transaction executor",
			);
			throw new Error("callback failed");
		});
		const next = executor.transaction(immediate, (tx) =>
			tx.query("INSERT INTO item VALUES ('keep')"),
		);
		expect((await rejectionOf(failed)).message).toBe("callback failed");
		await next;
		expect((await executor.query("SELECT v FROM item")).rows).toEqual([{ v: "keep" }]);
	});

	test("admits deferred reads and leases while writers wait, and rejects the queue on close", async () => {
		const { executor } = open(file().filename, 2);
		const held = new HeldWork();
		const hold = held.gate();
		const entered = held.gate();
		try {
			const active = held.add(
				executor.transaction(immediate, async (tx) => {
					await tx.query("INSERT INTO item VALUES ('uncommitted')");
					entered.open();
					await hold.promise;
				}),
			);
			await entered.promise;
			let callbacks = 0;
			const queued = [1, 2, 3].map(() =>
				rejectionOf(held.add(executor.transaction(immediate, async () => ++callbacks))),
			);
			const read = (tx: ParameterizedSqliteExecutor) => tx.query("SELECT v FROM item");
			expect((await executor.transaction({ behavior: "deferred" }, read)).rows).toEqual([]);
			expect((await runSqliteQueryLease(executor, { remainingMs: 2000 }, read)).rows).toEqual([]);
			await executor.close();
			for (const error of await Promise.all(queued))
				expect(error).toBeInstanceOf(QueryUnavailableError);
			expect(callbacks).toBe(0);
			hold.open();
			expect(await rejectionOf(active)).toBeInstanceOf(QueryUnavailableError);
		} finally {
			await held.drain(executor);
		}
	});

	test("releases the writer turn once on confirmed worker exit while the callback stays pending", async () => {
		const target = file();
		const inner = recordingHost();
		const handles: Array<{ terminate(): void }> = [];
		const executor = createBunSqliteQueryExecutorWithHost(
			{ filename: target.filename, maxConnections: 2 },
			(filename, listeners) => {
				const handle = inner.host(filename, listeners);
				handles.push(handle);
				return handle;
			},
		);
		executors.push(executor);
		const held = new HeldWork();
		const firstEntered = held.gate();
		const holdFirst = held.gate();
		const secondEntered = held.gate();
		const holdSecond = held.gate();
		try {
			const first = held.add(
				executor.transaction(immediate, async (tx) => {
					await tx.query("INSERT INTO item VALUES ('aborted')");
					firstEntered.open();
					await holdFirst.promise;
				}),
			);
			await firstEntered.promise;
			expect(handles.length).toBe(1);

			// Kill the active writer's worker while its callback is awaiting an application promise.
			handles[0]?.terminate();
			let secondStarted = false;
			const second = held.add(
				executor.transaction(immediate, async (tx) => {
					secondStarted = true;
					await tx.query("INSERT INTO item VALUES ('second')");
					secondEntered.open();
					await holdSecond.promise;
				}),
			);
			// Second writer must enter immediately without waiting for the first callback to settle.
			await secondEntered.promise;
			expect(secondStarted).toBe(true);

			// Settling the first callback after its worker already exited must NOT double-release the
			// second writer's turn, so a third writer must still wait for the second writer.
			holdFirst.open();
			expect(await rejectionOf(first)).toBeInstanceOf(QueryUnavailableError);

			let thirdEntered = false;
			const third = held.add(
				executor.transaction(immediate, async (tx) => {
					thirdEntered = true;
					await tx.query("INSERT INTO item VALUES ('third')");
				}),
			);
			await nextTurn(30);
			expect(thirdEntered).toBe(false);

			holdSecond.open();
			await second;
			await third;
			expect(thirdEntered).toBe(true);
			expect((await executor.query("SELECT v FROM item ORDER BY rowid")).rows).toEqual([
				{ v: "second" },
				{ v: "third" },
			]);
		} finally {
			await held.drain(executor);
		}
	});

	test("rejects cross-executor re-entry (A -> B -> A) immediately before queueing", async () => {
		const { executor: executorA } = open(file().filename, 2);
		const { executor: executorB } = open(file().filename, 2);
		await executorA.transaction(immediate, async () => {
			await executorB.transaction({ behavior: "deferred" }, async () => {
				const error = await rejectionOf(executorA.transaction(immediate, async () => 0));
				expect(error.message).toContain("use the transaction executor");
			});
		});
	});

	test("rejects a timed-out writer with QueryUnavailableError and hands the turn to later live writers", async () => {
		const target = file();
		const executor = createBunSqliteQueryExecutorWithHost(
			{ filename: target.filename, maxConnections: 2 },
			recordingHost().host,
			{ writerWaitMs: 35 },
		);
		executors.push(executor);
		const held = new HeldWork();
		const entered = held.gate();
		const hold = held.gate();
		try {
			const first = held.add(
				executor.transaction(immediate, async (tx) => {
					await tx.query("INSERT INTO item VALUES ('first')");
					entered.open();
					await hold.promise;
				}),
			);
			await entered.promise;
			let expiredCallbacks = 0;
			const timedOut = rejectionOf(
				held.add(executor.transaction(immediate, async () => ++expiredCallbacks)),
			);
			expect(await timedOut).toBeInstanceOf(QueryUnavailableError);
			expect(expiredCallbacks).toBe(0);

			hold.open();
			await first;
			await executor.transaction(immediate, (tx) => tx.query("INSERT INTO item VALUES ('third')"));
			expect((await executor.query("SELECT v FROM item ORDER BY rowid")).rows).toEqual([
				{ v: "first" },
				{ v: "third" },
			]);
		} finally {
			await held.drain(executor);
		}
	});

	test("skips overdue waiters at handoff using monotonic deadlines before their timer fires", async () => {
		const target = file();
		let now = 1_000;
		const executor = createBunSqliteQueryExecutorWithHost(
			{ filename: target.filename, maxConnections: 2 },
			recordingHost().host,
			{ writerWaitMs: 10_000, now: () => now },
		);
		executors.push(executor);
		const held = new HeldWork();
		const entered = held.gate();
		const hold = held.gate();
		try {
			const first = held.add(
				executor.transaction(immediate, async (tx) => {
					await tx.query("INSERT INTO item VALUES ('first')");
					entered.open();
					await hold.promise;
				}),
			);
			await entered.promise;
			let overdueCallbacks = 0;
			// Enqueued at t = 1_000 -> deadline 11_000.
			const overdue = rejectionOf(
				held.add(executor.transaction(immediate, async () => ++overdueCallbacks)),
			);
			// Enqueued at t = 6_000 -> deadline 16_000.
			now = 6_000;
			const live = held.add(
				executor.transaction(immediate, (tx) => tx.query("INSERT INTO item VALUES ('live')")),
			);
			// Advance monotonic clock past overdue's deadline while live is still within deadline,
			// long before the real 10s timer fires.
			now = 11_000;
			hold.open();
			await first;
			expect(await overdue).toBeInstanceOf(QueryUnavailableError);
			expect(overdueCallbacks).toBe(0);
			await live;
			expect((await executor.query("SELECT v FROM item ORDER BY rowid")).rows).toEqual([
				{ v: "first" },
				{ v: "live" },
			]);
		} finally {
			await held.drain(executor);
		}
	});

	test("passes the writer turn on when BEGIN IMMEDIATE fails busy under an external lock", async () => {
		const target = file();
		const { executor } = open(target.filename, 2);
		const blocker = target.connect();
		const lock = holdLock(blocker);
		try {
			const busy = await rejectionOf(
				executor.transaction(immediate, (tx) => tx.query("INSERT INTO item VALUES ('busy')")),
			);
			expect(isRetryableBusyError(busy)).toBe(true);
		} finally {
			lock.release();
		}
		await executor.transaction(immediate, (tx) => tx.query("INSERT INTO item VALUES ('after')"));
		expect((await executor.query("SELECT v FROM item")).rows).toEqual([{ v: "after" }]);
	});
});

describe("worker executor on real worker threads", () => {
	test("refuses a space-suffixed filename before opening a worker, whether the file exists or not", async () => {
		const neighbor = file([
			"CREATE TABLE marker (v TEXT)",
			"INSERT INTO marker VALUES ('neighbor')",
		]);
		const suffixed = `${neighbor.filename} `;
		expect(existsSync(suffixed)).toBe(false);
		expect(() => createBunSqliteQueryExecutor({ filename: suffixed })).toThrow(
			QueryConfigurationError,
		);
		const distinct = file([
			"CREATE TABLE marker (v TEXT)",
			"INSERT INTO marker VALUES ('distinct')",
		]);
		renameSync(distinct.filename, suffixed);
		expect(() => createBunSqliteQueryExecutor({ filename: suffixed })).toThrow(
			QueryConfigurationError,
		);
		const { executor } = open(neighbor.filename);
		expect((await executor.query("SELECT v FROM marker")).rows).toEqual([{ v: "neighbor" }]);
		renameSync(suffixed, distinct.filename);
		expect(distinct.connect().query("SELECT v FROM marker").get()).toEqual({ v: "distinct" });
	});

	test(
		"provisioning refuses a UTF-16, non-WAL or missing database without changing it",
		async () => {
			const directory = temporaryDirectory();
			try {
				const { Database: Driver } = require("bun:sqlite") as typeof import("bun:sqlite");
				const utf16 = join(directory.path, "utf16.db");
				const wide = new Driver(utf16);
				wide.run("PRAGMA encoding = 'UTF-16le'");
				wide.run("PRAGMA journal_mode = WAL");
				wide.run("CREATE TABLE item (v TEXT)");
				wide.close();
				const rollback = join(directory.path, "rollback.db");
				const journal = new Driver(rollback);
				journal.run("CREATE TABLE item (v TEXT)");
				journal.close();
				for (const filename of [utf16, rollback, join(directory.path, "missing.db")]) {
					const { executor, events } = open(filename);
					expect(await rejectionOf(executor.query("SELECT 1"))).toBeInstanceOf(
						QueryConfigurationError,
					);
					// The refused worker holds its slot until its exit is confirmed.
					await eventually(() => events.includes("exit"));
					expect(
						await rejectionOf(runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => 1)),
					).toBeInstanceOf(QueryConfigurationError);
					await eventually(() => events.filter((event) => event === "exit").length === 2);
				}
				const check = new Driver(rollback);
				expect(check.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
				check.close();
				const checkWide = new Driver(utf16);
				expect(checkWide.query("PRAGMA encoding").get()).toEqual({ encoding: "UTF-16le" });
				checkWide.close();
				expect([...new Bun.Glob("missing*").scanSync(directory.path)]).toEqual([]);
			} finally {
				directory.dispose();
			}
		},
		LONG,
	);

	test(
		"keeps one persistent worker per connection and enforces foreign keys",
		async () => {
			const target = file([
				"CREATE TABLE parent (id TEXT PRIMARY KEY)",
				"CREATE TABLE child (parent_id TEXT REFERENCES parent (id))",
			]);
			const { executor, events } = open(target.filename, 2);
			for (let index = 0; index < 5; index += 1) await executor.query("SELECT 1");
			expect(events).toEqual(["spawn"]);
			expect(
				(await rejectionOf(executor.query("INSERT INTO child VALUES ('x')"))).message,
			).toContain("FOREIGN KEY constraint failed");
			const pages = await Promise.all(
				[1, 2].map(() =>
					runSqliteQueryLease(executor, { remainingMs: 2000 }, async (tx) => {
						await nextTurn(20);
						return (await tx.query("PRAGMA foreign_keys")).rows;
					}),
				),
			);
			expect(pages).toEqual([[{ foreign_keys: 1 }], [{ foreign_keys: 1 }]]);
			expect(events).toEqual(["spawn", "spawn"]);
		},
		LONG,
	);

	test(
		"a lease never waits for a worker: unavailable while every connection is leased",
		async () => {
			const target = file();
			const { executor, events } = open(target.filename, 2);
			const held = new HeldWork();
			const inside: number[] = [];
			const settled = new Set<number>();
			const lease = (index: number, gate: Gate) =>
				held.add(
					runSqliteQueryLease(executor, { remainingMs: 2000 }, async (tx) => {
						await tx.query("SELECT 1");
						inside.push(index);
						await gate.promise;
						return index;
					}).finally(() => settled.add(index)),
				);
			const entered = async (index: number) => {
				await eventually(() => inside.includes(index) || held.failures.length > 0);
				expect(held.failures).toEqual([]);
			};
			try {
				// The subject is capacity, not workers starting together: each lease is inside its
				// operation, its worker started and provisioned, before the next is requested.
				const gates = [held.gate(), held.gate()] as const;
				const first = lease(0, gates[0]);
				await entered(0);
				const second = lease(1, gates[1]);
				await entered(1);
				expect(events).toEqual(["spawn", "spawn"]);
				// Both connections are leased and neither lease can end: the third is refused at once.
				const refused = await rejectionOf(
					runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => "third"),
				);
				expect(refused).toBeInstanceOf(QueryUnavailableError);
				expect([...settled]).toEqual([]);
				// Once one connection is free again, the same request is admitted on it.
				gates[0].open();
				expect(await first).toBe(0);
				expect(
					await runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => "third"),
				).toBe("third");
				gates[1].open();
				expect(await second).toBe(1);
				expect(events).toEqual(["spawn", "spawn"]);
			} finally {
				await held.drain(executor);
			}
		},
		LONG,
	);

	test(
		"workers that start while another process recovers the WAL wait for it",
		async () => {
			const target = file();
			// Release is scheduled 30 ms after the fixture observes this process map the WAL shared
			// memory: inside the 191 ms retry budget. That timing does NOT establish which worker, if
			// any, saw or retried SQLITE_BUSY_RECOVERY.
			const hold = await holdWalRecovery(target.filename, { releaseAfterFirstReaderMs: 30 });
			const { executor, events } = open(target.filename, 2);
			const unlocking = `${target.filename}.release.unlocking`;
			const leases = [0, 1].map((index) =>
				runSqliteQueryLease(executor, { remainingMs: 2000 }, async (tx) => {
					await tx.query("SELECT count(*) FROM item");
					// Fixture precondition (one-way): a callback completing before release began read
					// while the locks were held, so the fixture is invalid. Completing after does NOT
					// prove this worker received SQLITE_BUSY_RECOVERY or retried.
					if (!existsSync(unlocking))
						throw walRecoveryNotInduced(`worker ${index} read before the holder released`);
					return index;
				}).then(
					(value) => ({ value }),
					(error: unknown) => ({ error }),
				),
			);
			try {
				expect(await Promise.all(leases)).toEqual([{ value: 0 }, { value: 1 }]);
				expect(events).toEqual(["spawn", "spawn"]);
				expect(await hold.exited).toBe(0);
			} finally {
				hold.releaseSync();
				await Promise.allSettled(leases);
				await closeEventually(executor);
			}
		},
		LONG,
	);

	test(
		"a recovery that outlasts the retry budget is reported as the busy error",
		async () => {
			const target = file();
			const hold = await holdWalRecovery(target.filename);
			const { executor, events } = open(target.filename, 2);
			try {
				const outcomes = await Promise.all(
					[0, 1].map((index) =>
						runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => index).then(
							(value) => ({ resolved: value }),
							(error: unknown) => ({ rejected: error }),
						),
					),
				);
				// Fixture precondition: a lease that RESOLVED read the file without meeting the held
				// recovery (any rejection is then judged by the unchanged assertions below).
				if (outcomes.some((outcome) => "resolved" in outcome))
					throw walRecoveryNotInduced(`lease outcomes ${JSON.stringify(outcomes)}`);
				const errors = outcomes.map((outcome) => (outcome as { rejected: unknown }).rejected);
				for (const error of errors) {
					expect(error).toMatchObject({ name: "SQLiteError", code: "SQLITE_BUSY_RECOVERY" });
				}
				const ordinary = await rejectionOf(executor.query("SELECT 1"));
				expect(ordinary).toMatchObject({ code: "SQLITE_BUSY_RECOVERY" });
				expect(isRetryableBusyError(ordinary)).toBe(true);
				hold.releaseSync();
				expect(await hold.exited).toBe(0);
				// Once the recovery is over, a replacement provisions normally.
				await eventually(() => events.filter((event) => event === "exit").length === 3);
				expect((await executor.query("SELECT count(*) AS n FROM item")).rows).toEqual([{ n: 0 }]);
			} finally {
				hold.releaseSync();
				await closeEventually(executor);
			}
		},
		LONG,
	);

	test(
		"a lease's snapshot opens at BEGIN, before its first read",
		async () => {
			const target = file();
			const { executor } = open(target.filename);
			const writer = target.connect();
			const seen = await runSqliteQueryLease(executor, { remainingMs: 2000 }, async (tx) => {
				writer.run("INSERT INTO item VALUES ('after begin')");
				return (await tx.query("SELECT count(*) AS n FROM item")).rows;
			});
			expect(seen).toEqual([{ n: 0 }]);
			const write = await rejectionOf(
				runSqliteQueryLease(executor, { remainingMs: 2000 }, (tx) =>
					tx.query("INSERT INTO item VALUES ('lease')"),
				),
			);
			expect(write).toMatchObject({ code: "SQLITE_READONLY" });
			// The same worker writes normally once the lease ended.
			await executor.query("INSERT INTO item VALUES ('after lease')");
			expect(count(target)).toBe(2);
		},
		LONG,
	);

	test(
		"an elapsed deadline during a long recursive CTE terminates the worker after the statement",
		async () => {
			const target = file();
			const { executor, events } = open(target.filename);
			await executor.query("SELECT 1");
			let statement: unknown;
			const lease = runSqliteQueryLease(executor, { remainingMs: 100 }, async (tx) => {
				await tx.query("SELECT 1");
				statement = await tx.query(LONG_STATEMENT).catch((error: unknown) => error);
			});
			expect(await rejectionOf(lease)).toBeInstanceOf(QueryUnavailableError);
			expect(events.slice(0, 2)).toEqual(["spawn", "terminate"]);
			// Capacity stays charged until the exit; ordinary work queues, a lease is refused.
			const queued = executor.query("SELECT 3 AS three");
			expect(
				await rejectionOf(runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => 1)),
			).toBeInstanceOf(QueryUnavailableError);
			// Whenever the statement ends, the exit comes first and only then a replacement.
			expect((await queued).rows).toEqual([{ three: 3 }]);
			expect(events).toEqual(["spawn", "terminate", "exit", "spawn"]);
			// The statement's result was never delivered.
			expect(statement).toBeInstanceOf(QueryUnavailableError);
		},
		LONG,
	);

	test(
		"close during a blocked BEGIN rejects until the worker exits and commits nothing",
		async () => {
			const target = file();
			const { executor, events } = open(target.filename);
			await waitForLocks(executor);
			const lock = holdLock(target.connect());
			let ran = false;
			const transaction = executor.transaction({ behavior: "immediate" }, async (tx) => {
				ran = true;
				await tx.query("INSERT INTO item VALUES ('never')");
			});
			const failure = rejectionOf(transaction);
			try {
				await nextTurn(100);
				const first = await rejectionOf(executor.close());
				expect(first).toBeInstanceOf(QueryCloseError);
				expect(first).toMatchObject({ code: "QUERY_CLOSE_FAILED" });
				expect(await failure).toBeInstanceOf(QueryUnavailableError);
				const second = executor.close();
				lock.release();
				await second;
				await executor.close();
				expect(ran).toBe(false);
				expect(count(target)).toBe(0);
				expect(events).toEqual(["spawn", "terminate", "exit"]);
			} finally {
				// The worker waits in SQLite for this lock; without it, it could never exit.
				lock.release();
				await Promise.allSettled([transaction]);
				await closeEventually(executor);
			}
		},
		LONG,
	);

	test(
		"close during a blocked statement outside a transaction reports an unknown outcome",
		async () => {
			const target = file();
			const { executor } = open(target.filename);
			await waitForLocks(executor);
			const lock = holdLock(target.connect());
			const statement = executor.query("INSERT INTO item VALUES ('maybe')");
			const write = rejectionOf(statement);
			try {
				await nextTurn(100);
				const closing = executor.close().catch((error: unknown) => error);
				expect(await write).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
				lock.release();
				// The statement was waiting, not cancelled: it committed once the lock was free, so
				// reporting a rollback because the worker was killed would have been false.
				await eventually(() => count(target) === 1);
				await closing;
				await executor.close();
			} finally {
				lock.release();
				await Promise.allSettled([statement]);
				await closeEventually(executor);
			}
		},
		LONG,
	);

	test(
		"close during a running transaction statement never commits the transaction",
		async () => {
			const target = file();
			const { executor } = open(target.filename);
			const started = Promise.withResolvers<undefined>();
			const transaction = rejectionOf(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO item VALUES ('in transaction')");
					started.resolve(undefined);
					await tx.query(LONG_STATEMENT);
				}),
			);
			await started.promise;
			await nextTurn(50);
			const closing = executor.close().catch(() => undefined);
			expect(await transaction).toBeInstanceOf(QueryUnavailableError);
			await closing;
			await closeEventually(executor);
			expect(count(target)).toBe(0);
			// The killed worker's connection released the write lock with it.
			const probe = target.connect();
			probe.run("BEGIN IMMEDIATE");
			probe.run("ROLLBACK");
		},
		LONG,
	);

	test(
		"a database reached through a symlinked directory is one database for every connection",
		async () => {
			// The filename is canonical for path.resolve but goes through a directory link, as a
			// path under macOS's /var does. SQLite resolves the link: one WAL, one set of locks.
			const real = temporaryDirectory();
			const links = temporaryDirectory();
			const { Database: Driver } = require("bun:sqlite") as typeof import("bun:sqlite");
			try {
				const linked = join(links.path, "data");
				symlinkSync(real.path, linked, "dir");
				const filename = join(linked, "app.db");
				const setup = new Driver(filename);
				setup.run("PRAGMA journal_mode = WAL");
				setup.run("CREATE TABLE item (v TEXT)");
				setup.close();
				const { executor } = open(filename, 2);
				const direct = new Driver(join(real.path, "app.db"));
				try {
					await executor.query("INSERT INTO item VALUES ('through the link')");
					expect(direct.query("SELECT v FROM item").all()).toEqual([{ v: "through the link" }]);
					expect((await executor.query("SELECT file FROM pragma_database_list")).rows).toEqual([
						{ file: join(real.path, "app.db") },
					]);
					// A lease's snapshot excludes a commit made through the real path after BEGIN.
					const seen = await runSqliteQueryLease(executor, { remainingMs: 2000 }, async (tx) => {
						direct.run("INSERT INTO item VALUES ('through the real path')");
						return (await tx.query("SELECT count(*) AS n FROM item")).rows;
					});
					expect(seen).toEqual([{ n: 1 }]);
					expect((await executor.query("SELECT count(*) AS n FROM item")).rows).toEqual([{ n: 2 }]);
					// The write lock is shared: a writer through the real path makes BEGIN IMMEDIATE busy.
					direct.run("BEGIN IMMEDIATE");
					const busy = await rejectionOf(
						executor.transaction({ behavior: "immediate" }, async () => undefined),
					);
					expect(isRetryableBusyError(busy)).toBe(true);
					direct.run("ROLLBACK");
					expect([...new Bun.Glob("*").scanSync(real.path)].sort()).toEqual([
						"app.db",
						"app.db-shm",
						"app.db-wal",
					]);
				} finally {
					if (direct.inTransaction) direct.run("ROLLBACK");
					direct.close();
					await closeEventually(executor);
				}
			} finally {
				links.dispose();
				real.dispose();
			}
		},
		LONG,
	);

	test(
		"enforces both IPC caps on a real worker without retiring it",
		async () => {
			const target = file();
			const { executor, events } = open(target.filename);
			expect(
				await rejectionOf(executor.query("SELECT ? AS v", ["x".repeat(MAX_QUERY_IPC_BYTES)])),
			).toBeInstanceOf(QueryUnavailableError);
			expect(
				await rejectionOf(
					executor.query("SELECT printf('%.*c', ?, 'x') AS v", [MAX_QUERY_IPC_BYTES + 1]),
				),
			).toBeInstanceOf(QueryUnavailableError);
			const fits = MAX_QUERY_IPC_BYTES - 1024;
			expect((await executor.query("SELECT length(?) AS n", ["x".repeat(fits)])).rows).toEqual([
				{ n: fits },
			]);
			expect(
				(await executor.query("SELECT printf('%.*c', ?, 'x') AS v", [fits])).rows[0]?.v,
			).toHaveLength(fits);
			expect(events).toEqual(["spawn"]);
		},
		LONG,
	);
});

describe("worker executor and its parent process", () => {
	const fixture = join(import.meta.dir, "fixtures", "bun-query-process.ts");

	async function readLine(stream: ReadableStream<Uint8Array>): Promise<string> {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let text = "";
		while (!text.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
		reader.releaseLock();
		return text.trim();
	}

	test(
		"workers and their connections die with the parent process",
		async () => {
			const target = file();
			const child = Bun.spawn([process.execPath, fixture, "hold", target.filename], {
				stdout: "pipe",
				stderr: "inherit",
			});
			try {
				expect(await readLine(child.stdout)).toBe("HOLDING");
				const probe = target.connect();
				expect(() => probe.run("BEGIN IMMEDIATE")).toThrow("database is locked");
				child.kill("SIGKILL");
				await child.exited;
				probe.run("BEGIN IMMEDIATE");
				probe.run("ROLLBACK");
				expect(count(target)).toBe(0);
			} finally {
				child.kill("SIGKILL");
			}
		},
		LONG,
	);

	test(
		"idle workers do not keep the parent process alive",
		async () => {
			const target = file();
			const child = Bun.spawn([process.execPath, fixture, "idle", target.filename], {
				stdout: "pipe",
				stderr: "inherit",
			});
			try {
				expect(await readLine(child.stdout)).toBe("DONE");
				expect(await child.exited).toBe(0);
			} finally {
				child.kill("SIGKILL");
			}
		},
		LONG,
	);
});
