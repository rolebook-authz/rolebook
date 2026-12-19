import assert from "node:assert/strict";
import { retainedHandleForFaultInjection } from "./retained-handle.mjs";

/*
 * The executor's checks (5) and cleanup rule (6) on one driver, through the factory form. Plain
 * JavaScript with node:assert, so the same scenarios run under bun:test for bun:sqlite,
 * better-sqlite3 and Bun's node:sqlite (executor-ownership.test.ts) and under `node --test` for
 * Node's own node:sqlite (executor-ownership.node.mjs).
 *
 * The tests keep a reference to the connection the factory returns and run statements on it, which
 * breaks the rule that only the executor uses its connection: that is the misuse the checks exist
 * to catch, and the only way to provoke it.
 */

/** The executor's structural connection over better-sqlite3, owned through the factory form. */
export function betterSqliteHandle(database) {
	return {
		prepare(sql) {
			const statement = database.prepare(sql);
			return {
				columnNames: statement.reader ? statement.columns().map((column) => column.name) : [],
				all: (...values) => statement.all(...values),
				run: (...values) => statement.run(...values),
			};
		},
		get inTransaction() {
			return database.inTransaction;
		},
		close: () => database.close(),
	};
}

/** The executor's structural connection over node:sqlite, which names the flag `isTransaction`. */
export function nodeSqliteHandle(database) {
	return {
		prepare(sql) {
			const statement = database.prepare(sql);
			return {
				columnNames: statement.columns().map((column) => column.name),
				all: (...values) => statement.all(...values),
				run: (...values) => statement.run(...values),
			};
		},
		get inTransaction() {
			return database.isTransaction;
		},
		close: () => database.close(),
	};
}

/**
 * A driver connection for the scenarios: `handle` is what the factory returns; `exec`, `count`
 * and `inTransaction` are the test's own view of the same connection.
 */
export function driverConnection(database, handle, isOpen) {
	return {
		database,
		handle,
		exec: (sql) => database.exec(sql),
		count(sql) {
			const statement = database.prepare(sql);
			const row = statement.get();
			statement.finalize?.();
			return Number(Object.values(row)[0]);
		},
		/** The ids left in `table`, in order: which rows survived, not only how many. */
		ids(table) {
			const statement = database.prepare(`SELECT id FROM ${table} ORDER BY id`);
			const rows = statement.all();
			statement.finalize?.();
			return rows.map((row) => (typeof row.id === "bigint" ? Number(row.id) : row.id));
		},
		inTransaction: () => handle.inTransaction,
		isOpen,
	};
}

/**
 * Wraps a connection's handle: records every SQL text the executor prepares, and lets a test act
 * just before one (`before(sql)` may throw, return a replacement statement, or run statements on
 * the connection itself). Fault injection: the test keeps the handle (see retained-handle.mjs).
 */
export function traced(connection) {
	const trace = { statements: [], before: undefined, readState: undefined };
	trace.handle = retainedHandleForFaultInjection(connection.handle, {
		prepare(sql) {
			trace.statements.push(sql);
			return trace.before?.(sql);
		},
		// `readState(read)` may throw in place of the read, as a closed connection's flag does.
		inTransaction: (read) => (trace.readState ? trace.readState(read) : read()),
	});
	return trace;
}

function gate() {
	let open;
	const promise = new Promise((resolve) => {
		open = resolve;
	});
	return { promise, open };
}

/**
 * 6f: the terminal error does not expose `value` through any chain a reader walks: `cause`,
 * `AggregateError.errors`, `SuppressedError.error`/`suppressed` (enumerable or not, on the terminal
 * error itself and on everything reached from it), or an enumerable property.
 */
export function assertCarriesNot(error, value) {
	const seen = new Set();
	const walk = (current, depth) => {
		if (!current || typeof current !== "object" || seen.has(current) || depth > 8) return;
		seen.add(current);
		assert.notEqual(current, value, "the terminal error exposes the operation's error");
		walk(current.cause, depth + 1);
		if (Array.isArray(current.errors)) for (const inner of current.errors) walk(inner, depth + 1);
		walk(current.error, depth + 1);
		walk(current.suppressed, depth + 1);
		for (const key of Object.keys(current)) walk(current[key], depth + 1);
	};
	walk(error, 0);
	assert.equal(error.cause, undefined);
	assert.equal(error.errors, undefined);
	assert.equal(error.error, undefined);
	assert.equal(error.suppressed, undefined);
	assert.ok(!(error instanceof AggregateError));
}

/** A result with plain-object rows (node:sqlite returns rows with a null prototype). */
function plain(result) {
	return { rows: result.rows.map((row) => ({ ...row })) };
}

async function rejection(promise) {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	assert.fail("expected the promise to reject");
}

/** A traced connection with Rolebook's table `rb` and the application's table `app`. */
async function setup(driver, api) {
	const connection = driver.open();
	connection.exec(
		"CREATE TABLE rb (id INTEGER PRIMARY KEY); CREATE TABLE app (id TEXT PRIMARY KEY)",
	);
	const trace = traced(connection);
	const executor = api.createBunSqliteExecutor(() => trace.handle);
	return { connection, trace, executor };
}

function assertRetired(error, retiredBy, api) {
	assert.ok(error instanceof api.SqliteExecutorRetiredError, `expected retired, got ${error}`);
	assert.equal(error.code, "SQLITE_EXECUTOR_RETIRED");
	// The retiring error is kept in a non-enumerable retiredBy, never as cause: a reader that walks
	// cause for a busy code must not find SQLite's busy error there and retry.
	assert.equal(error.retiredBy, retiredBy);
	assert.equal(error.cause, undefined);
	assert.equal(Object.keys(error).includes("retiredBy"), false);
}

/** Retired: later work rejects with the error that retired the executor in retiredBy, running nothing. */
async function assertExecutorRetired(executor, trace, cause, api) {
	const before = trace.statements.length;
	assertRetired(await rejection(executor.query("SELECT 1")), cause, api);
	assertRetired(
		await rejection(executor.transaction({ behavior: "immediate" }, async () => "never")),
		cause,
		api,
	);
	assert.equal(trace.statements.length, before, "a retired executor prepared a statement");
}

/** SQLite's own error, as each driver shapes it: a constraint failure ended by ON CONFLICT ROLLBACK. */
function isDriverError(error) {
	return (
		error instanceof Error &&
		!("code" in error && String(error.code).startsWith("SQLITE_EXECUTOR")) &&
		(String(error.code).startsWith("SQLITE_") || error.code === "ERR_SQLITE_ERROR")
	);
}

/** One error with an SQLite code, in the shape this driver gives it. */
function sqliteError(driver, name, code) {
	const error = new Error(`injected ${name}`);
	if (driver.name === "node:sqlite")
		Object.assign(error, { code: "ERR_SQLITE_ERROR", errcode: code });
	else Object.assign(error, { code: name, errno: code });
	return error;
}

/**
 * Every scenario: `[title, run(driver, api)]`. `api` holds `createBunSqliteExecutor`, the error
 * classes and `isRetryableBusyError`. A scenario that gathers evidence returns it.
 */
export const SCENARIOS = [
	[
		"5a: a connection without a boolean inTransaction is refused before any statement, and the factory's connection is closed",
		async (_driver, api) => {
			let prepared = 0;
			let closed = false;
			const handle = {
				prepare() {
					prepared += 1;
					throw new Error("never prepared");
				},
				inTransaction: undefined,
				close() {
					closed = true;
				},
			};
			assert.throws(() => api.createBunSqliteExecutor(() => handle), TypeError);
			assert.equal(prepared, 0);
			assert.equal(closed, true);
		},
	],
	[
		"5b, 6b: application ROLLBACK during the callback; Rolebook's next statement finds the transaction gone: SqliteTransactionEndedError, nothing more runs, the executor is retired",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const paused = gate();
			let detected;
			const outcome = rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					await paused.promise;
					detected = await rejection(tx.query("INSERT INTO rb VALUES (2)"));
					throw detected;
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			connection.exec("ROLLBACK");
			const mark = trace.statements.length;
			paused.open();
			const error = await outcome;
			assert.ok(error instanceof api.SqliteTransactionEndedError);
			assert.equal(error, detected);
			assert.equal(error.code, "SQLITE_TRANSACTION_ENDED");
			assert.deepEqual(trace.statements.slice(mark), [], "ran a statement after the loss");
			assert.deepEqual(connection.ids("rb"), []);
			await assertExecutorRetired(executor, trace, error, api);
			await executor.close();
		},
	],
	...[
		["ROLLBACK", 0],
		["COMMIT", 1],
	].map(([control, saved]) => [
		`item 15, replacement then throw: application ${control} then BEGIN and a write; the callback throws: the replacement and its write survive untouched, SqliteTransactionEndedError, the executor is retired`,
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const paused = gate();
			const outcome = rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					await paused.promise;
					// Rolebook's next statement sees the transaction gone (the callback swallows it) ...
					await rejection(tx.query("INSERT INTO rb VALUES (2)"));
					// ... then the application begins its own transaction on the connection and writes.
					connection.exec("BEGIN IMMEDIATE");
					connection.exec("INSERT INTO app VALUES ('replacement')");
					throw new Error("callback failed");
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			connection.exec(control);
			const mark = trace.statements.length;
			paused.open();
			const error = await outcome;
			assert.ok(error instanceof api.SqliteTransactionEndedError, String(error));
			assert.deepEqual(trace.statements.slice(mark), [], "touched the replacement transaction");
			// The application's transaction is still open, with its write, and commits.
			assert.equal(connection.inTransaction(), true);
			assert.deepEqual(connection.ids("app"), ["replacement"]);
			connection.exec("COMMIT");
			assert.deepEqual(connection.ids("app"), ["replacement"]);
			assert.deepEqual(connection.ids("rb"), saved ? [1] : []);
			await assertExecutorRetired(executor, trace, error, api);
			await executor.close();
		},
	]),
	[
		"6b: the transaction is true again after a check found it gone, and the callback returns normally: no COMMIT of the application's transaction",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const paused = gate();
			const outcome = rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					await paused.promise;
					await rejection(tx.query("INSERT INTO rb VALUES (2)"));
					connection.exec("BEGIN IMMEDIATE");
					connection.exec("INSERT INTO app VALUES ('replacement')");
					return "done";
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			connection.exec("ROLLBACK");
			const mark = trace.statements.length;
			paused.open();
			const error = await outcome;
			assert.ok(error instanceof api.SqliteTransactionEndedError);
			assert.deepEqual(trace.statements.slice(mark), []);
			assert.equal(connection.inTransaction(), true);
			connection.exec("ROLLBACK");
			assert.deepEqual(connection.ids("app"), []);
			await assertExecutorRetired(executor, trace, error, api);
			await executor.close();
		},
	],
	[
		"6b, 6f: the transaction is first seen gone when the operation fails (application ROLLBACK, then the callback throws): SqliteTransactionEndedError with the callback's error only in the non-enumerable originalError, no ROLLBACK",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const failure = new Error("callback failed");
			const outcome = rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					connection.exec("ROLLBACK");
					throw failure;
				}),
			);
			const error = await outcome;
			assert.ok(error instanceof api.SqliteTransactionEndedError);
			assert.equal(error.originalError, failure);
			assertCarriesNot(error, failure);
			assert.ok(!trace.statements.includes("ROLLBACK"));
			await assertExecutorRetired(executor, trace, error, api);
			await executor.close();
		},
	],
	[
		"5c: application COMMIT, then the callback returns: the check before COMMIT reports SqliteTransactionEndedError, not an unknown commit outcome; Rolebook's earlier write stays saved",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					connection.exec("COMMIT");
					return "done";
				}),
			);
			assert.ok(error instanceof api.SqliteTransactionEndedError);
			assert.ok(!(error instanceof api.SqliteCommitOutcomeUnknownError));
			assert.ok(!trace.statements.includes("COMMIT"));
			assert.ok(!trace.statements.includes("ROLLBACK"));
			assert.deepEqual(connection.ids("rb"), [1]);
			await assertExecutorRetired(executor, trace, error, api);
			await executor.close();
		},
	],
	[
		"6e, KNOWN LIMIT: a replacement made with no Rolebook check in between is invisible: rolled back as Rolebook's own when the callback throws, committed with Rolebook's later writes otherwise",
		async (driver, api) => {
			const { connection, executor } = await setup(driver, api);
			const failure = new Error("callback failed");
			const thrown = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					connection.exec("ROLLBACK");
					connection.exec("BEGIN IMMEDIATE");
					connection.exec("INSERT INTO app VALUES ('lost')");
					throw failure;
				}),
			);
			assert.equal(thrown, failure);
			assert.equal(connection.inTransaction(), false);
			assert.deepEqual(connection.ids("app"), [], "the replacement was rolled back");
			const result = await executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO rb VALUES (1)");
				connection.exec("ROLLBACK");
				connection.exec("BEGIN IMMEDIATE");
				connection.exec("INSERT INTO app VALUES ('joined')");
				await tx.query("INSERT INTO rb VALUES (2)");
				return "done";
			});
			assert.equal(result, "done");
			assert.deepEqual(connection.ids("app"), ["joined"]);
			assert.deepEqual(connection.ids("rb"), [2], "Rolebook's first write was lost");
			await executor.close();
		},
	],
	[
		"5d, item 15 reverse direction: query() while the application holds its own transaction is refused, the application's transaction is untouched and the executor is retired (Rolebook does not end that transaction)",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const second = api.createBunSqliteExecutor(() => trace.handle);
			connection.exec("BEGIN IMMEDIATE");
			connection.exec("INSERT INTO app VALUES ('mine')");
			const mark = trace.statements.length;
			const error = await rejection(executor.query("SELECT count(*) AS n FROM app"));
			assert.ok(error instanceof api.SqliteForeignTransactionError, String(error));
			assert.equal(error.code, "SQLITE_FOREIGN_TRANSACTION");
			assert.equal(api.isRetryableBusyError(error), false);
			assert.deepEqual(trace.statements.slice(mark), []);
			// The application's transaction is untouched: still open, with its write, and commits.
			assert.equal(connection.inTransaction(), true);
			assert.deepEqual(connection.ids("app"), ["mine"]);
			connection.exec("COMMIT");
			assert.deepEqual(connection.ids("app"), ["mine"]);
			assert.deepEqual(connection.ids("rb"), []);
			// Retired although the foreign transaction is over; so is every executor on the connection.
			await assertExecutorRetired(executor, trace, error, api);
			await assertExecutorRetired(second, trace, error, api);
			await executor.close();
		},
	],
	[
		"5d: transaction() refused at entry because the application holds its own transaction: no BEGIN, the application's transaction is untouched, the executor is retired",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			connection.exec("BEGIN IMMEDIATE");
			connection.exec("INSERT INTO app VALUES ('mine')");
			const mark = trace.statements.length;
			let ran = false;
			const error = await rejection(
				executor.transaction({ behavior: "deferred" }, async () => {
					ran = true;
				}),
			);
			assert.ok(error instanceof api.SqliteForeignTransactionError, String(error));
			assert.equal(ran, false);
			assert.deepEqual(trace.statements.slice(mark), []);
			assert.equal(connection.inTransaction(), true);
			connection.exec("ROLLBACK");
			assert.deepEqual(connection.ids("app"), []);
			await assertExecutorRetired(executor, trace, error, api);
			await executor.close();
		},
	],
	[
		"5e: transaction-control SQL is refused by query() before it reaches the connection, and by the transaction object",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const mark = trace.statements.length;
			for (const sql of [
				"BEGIN",
				"begin immediate",
				"COMMIT",
				"END",
				"ROLLBACK",
				"SAVEPOINT s",
				"RELEASE s",
				"/* note */ ROLLBACK",
				"; -- note\n COMMIT",
			]) {
				const error = await rejection(executor.query(sql));
				assert.match(error.message, /Transaction-control statements/);
			}
			assert.deepEqual(trace.statements.slice(mark), []);
			assert.equal(connection.inTransaction(), false);
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					await tx.query("SAVEPOINT s");
				}),
			);
			assert.match(error.message, /Transaction-control statements/);
			assert.deepEqual(connection.ids("rb"), []);
			// An ordinary failure: rolled back, the executor still works.
			assert.deepEqual(plain(await executor.query("SELECT count(*) AS n FROM rb")).rows, [
				{ n: 0 },
			]);
			await executor.close();
		},
	],
	...["INSERT OR ROLLBACK INTO rb VALUES (1)", "INSERT INTO rb VALUES (9)"].map((statement) => [
		`6c, real: Rolebook's own statement fails and SQLite rolls the transaction back by itself (${statement.startsWith("INSERT OR") ? "ON CONFLICT ROLLBACK" : "a trigger's RAISE(ROLLBACK)"}): SQLite's error, the transaction is dead (no further statement, COMMIT or ROLLBACK), the executor stays usable`,
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			connection.exec(
				"INSERT INTO rb VALUES (1); CREATE TRIGGER no_nine BEFORE INSERT ON rb WHEN NEW.id = 9 BEGIN SELECT RAISE(ROLLBACK, 'nine refused'); END",
			);
			let first;
			let again;
			let mark;
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (2)");
					first = await rejection(tx.query(statement));
					mark = trace.statements.length;
					// The callback carries on: the dead transaction runs nothing more.
					again = await rejection(tx.query("INSERT INTO rb VALUES (3)"));
					return "swallowed";
				}),
			);
			assert.ok(isDriverError(error), `expected SQLite's own error, got ${error}`);
			assert.equal(error, first);
			assert.equal(again, first);
			assert.ok(!(error instanceof api.SqliteTransactionEndedError));
			assert.deepEqual(trace.statements.slice(mark), [], "ran on after SQLite's rollback");
			assert.ok(!trace.statements.includes("ROLLBACK"));
			assert.ok(!trace.statements.includes("COMMIT"));
			// Classified as SQLite's error always is (a constraint failure: not retried).
			assert.equal(api.isRetryableBusyError(error), false);
			return sqliteRollbackEvidence(driver, api, connection, executor);
		},
	]),
	...[
		["SQLITE_IOERR", 10],
		["SQLITE_NOMEM", 7],
		["SQLITE_BUSY", 5],
		["SQLITE_INTERRUPT", 9],
		["SQLITE_FULL", 13],
	].map(([name, code]) => [
		`6c, simulated: ${name} with the transaction gone after Rolebook's own statement: SQLite's error, no ROLLBACK or COMMIT, the executor stays usable and the error keeps its usual retry meaning`,
		async (driver, api) => {
			// SIMULATED, not reproduced: the test runs ROLLBACK itself and then throws an error shaped
			// like SQLite's, within the same synchronous statement, which the executor cannot tell
			// apart from SQLite's own rollback. That the connection is healthy after a real error of
			// this kind rests on SQLite's documentation, not on this run. Only ON CONFLICT ROLLBACK
			// and RAISE(ROLLBACK) above are real.
			const { connection, trace, executor } = await setup(driver, api);
			const injected = sqliteError(driver, name, code);
			trace.before = (sql) => {
				if (sql !== "INSERT INTO rb VALUES (2)") return undefined;
				connection.exec("ROLLBACK");
				throw injected;
			};
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					await tx.query("INSERT INTO rb VALUES (2)");
				}),
			);
			trace.before = undefined;
			assert.equal(error, injected);
			assert.ok(!trace.statements.includes("ROLLBACK"));
			assert.ok(!trace.statements.includes("COMMIT"));
			assert.equal(api.isRetryableBusyError(error), name === "SQLITE_BUSY");
			assert.equal(connection.inTransaction(), false);
			assert.deepEqual(connection.ids("rb"), []);
			// Not retired: the next transaction on the same executor works.
			await executor.transaction({ behavior: "immediate" }, (tx) =>
				tx.query("INSERT INTO rb VALUES (3)"),
			);
			assert.deepEqual(connection.ids("rb"), [3]);
			await executor.close();
		},
	]),
	[
		"6c, simulated SQLITE_BUSY, retried by withImmediateRetry: the retry begins a fresh transaction on the same executor, and the dead transaction's callback can run nothing after it",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const injected = sqliteError(driver, "SQLITE_BUSY", 5);
			let injectOnce = true;
			trace.before = (sql) => {
				if (sql !== "INSERT INTO rb VALUES (2)" || !injectOnce) return undefined;
				injectOnce = false;
				connection.exec("ROLLBACK");
				throw injected;
			};
			const deadTransactions = [];
			let attempts = 0;
			const result = await api.withImmediateRetry(
				executor,
				async (tx) => {
					attempts += 1;
					deadTransactions.push(tx);
					await tx.query("INSERT INTO rb VALUES (1)");
					await tx.query("INSERT INTO rb VALUES (2)");
					return "done";
				},
				{ attempts: 2, backoffMs: () => 0 },
			);
			assert.equal(result, "done");
			assert.equal(attempts, 2);
			assert.equal(trace.statements.filter((sql) => sql === "BEGIN IMMEDIATE").length, 2);
			assert.ok(!trace.statements.includes("ROLLBACK"));
			assert.deepEqual(connection.ids("rb"), [1, 2]);
			// The first attempt's transaction object stays dead: nothing reaches the connection.
			const mark = trace.statements.length;
			const late = await rejection(deadTransactions[0].query("INSERT INTO rb VALUES (9)"));
			assert.match(late.message, /closed|finished/);
			assert.deepEqual(trace.statements.slice(mark), []);
			assert.deepEqual(connection.ids("rb"), [1, 2]);
			await executor.close();
		},
	],
	[
		"6c, real SQLITE_FULL (max_page_count): SQLite undoes only the statement and keeps the transaction, so it is an ordinary failure: rolled back, SQLite's error, the executor stays usable",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			connection.exec("CREATE TABLE big (id INTEGER PRIMARY KEY, b BLOB)");
			const pages = connection.count("PRAGMA page_count");
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					await tx.query(`PRAGMA max_page_count = ${pages + 1}`);
					await tx.query(
						"WITH RECURSIVE s(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM s WHERE x < 50) INSERT INTO big SELECT x, zeroblob(100000) FROM s",
					);
				}),
			);
			assert.ok(isDriverError(error), String(error));
			assert.match(error.message, /full/i);
			assert.ok(trace.statements.includes("ROLLBACK"));
			assert.equal(connection.inTransaction(), false);
			connection.exec("PRAGMA max_page_count = 1073741823");
			assert.deepEqual(connection.ids("rb"), []);
			await executor.query("INSERT INTO rb VALUES (3)");
			assert.deepEqual(connection.ids("rb"), [3]);
			await executor.close();
		},
	],
	[
		"6d: an ordinary failure is rolled back and reported as it is; the executor stays usable",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const failure = new Error("callback failed");
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					throw failure;
				}),
			);
			assert.equal(error, failure);
			assert.equal(trace.statements.at(-1), "ROLLBACK");
			assert.equal(connection.inTransaction(), false);
			assert.deepEqual(connection.ids("rb"), []);
			await executor.transaction({ behavior: "immediate" }, (tx) =>
				tx.query("INSERT INTO rb VALUES (1)"),
			);
			assert.deepEqual(connection.ids("rb"), [1]);
			await executor.close();
		},
	],
	...["throws", "leaves the transaction open"].map((how) => [
		`6d: the cleanup ROLLBACK ${how}: SqliteCleanupFailedError with the operation's error as originalError (not cause), the executor is retired`,
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const rollbackFailure = new Error("rollback failed");
			const realHandle = trace.handle;
			// A ROLLBACK that throws, or one that runs as a harmless read and so ends nothing.
			const handle = retainedHandleForFaultInjection(realHandle, {
				prepare(sql) {
					if (sql !== "ROLLBACK") return undefined;
					trace.statements.push(sql);
					if (how === "throws") throw rollbackFailure;
					return realHandle.prepare("SELECT 1 WHERE 0");
				},
			});
			const own = api.createBunSqliteExecutor(() => handle);
			const failure = new Error("callback failed");
			const error = await rejection(
				own.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					throw failure;
				}),
			);
			assert.ok(error instanceof api.SqliteCleanupFailedError, String(error));
			assert.equal(error.code, "SQLITE_CLEANUP_FAILED");
			assert.equal(error.originalError, failure);
			assert.equal(error.rollbackError, how === "throws" ? rollbackFailure : undefined);
			// Only in originalError, which is not enumerable: never as cause.
			assertCarriesNot(error, failure);
			assert.equal(connection.inTransaction(), true);
			await assertExecutorRetired(own, trace, error, api);
			// The other executor, on another wrapper object of the same connection, does not share the
			// retirement (it is kept per connection object), but finds the open transaction foreign,
			// which retires it too (5d).
			const foreign = await rejection(executor.query("SELECT 1"));
			assert.ok(foreign instanceof api.SqliteForeignTransactionError);
			await assertExecutorRetired(executor, trace, foreign, api);
			connection.exec("ROLLBACK");
			await own.close();
		},
	]),
	[
		"a COMMIT that fails with the transaction still open (a deferred foreign-key violation) is an ordinary failure: rolled back, SQLite's error, the executor stays usable",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			connection.exec(
				"CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
			);
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					await tx.query("INSERT INTO child VALUES (1, 42)");
				}),
			);
			assert.ok(isDriverError(error), String(error));
			assert.match(error.message, /FOREIGN KEY/i);
			assert.deepEqual(trace.statements.slice(-2), ["COMMIT", "ROLLBACK"]);
			assert.deepEqual(connection.ids("rb"), []);
			await executor.query("INSERT INTO rb VALUES (2)");
			await executor.close();
		},
	],
	[
		"a COMMIT that fails and leaves no transaction (injected): SqliteCommitOutcomeUnknownError, no ROLLBACK; the executor is not retired, so the caller can reconcile through it",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const injected = sqliteError(driver, "SQLITE_IOERR", 10);
			trace.before = (sql) => {
				if (sql !== "COMMIT") return;
				connection.exec("ROLLBACK");
				throw injected;
			};
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, (tx) =>
					tx.query("INSERT INTO rb VALUES (1)"),
				),
			);
			trace.before = undefined;
			assert.ok(error instanceof api.SqliteCommitOutcomeUnknownError, String(error));
			assert.equal(error.cause, injected);
			assert.equal(api.isRetryableBusyError(error), false);
			assert.ok(!trace.statements.includes("ROLLBACK"));
			// Reconciliation runs on the same executor, which is not retired: a read, then a
			// transaction that writes the receipt again.
			assert.deepEqual(plain(await executor.query("SELECT count(*) AS n FROM rb")).rows, [
				{ n: 0 },
			]);
			await executor.transaction({ behavior: "immediate" }, (tx) =>
				tx.query("INSERT INTO rb VALUES (1)"),
			);
			assert.deepEqual(connection.ids("rb"), [1]);
			await executor.close();
		},
	],
	[
		"retirement: work queued behind the transaction and later work reject with SqliteExecutorRetiredError; a second executor on the same connection is retired too; close() still closes the connection",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const second = api.createBunSqliteExecutor(() => trace.handle);
			const paused = gate();
			const outcome = rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					await paused.promise;
					await tx.query("INSERT INTO rb VALUES (2)");
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			const queued = [
				rejection(executor.query("INSERT INTO rb VALUES (3)")),
				rejection(second.query("INSERT INTO rb VALUES (4)")),
				rejection(second.transaction({ behavior: "deferred" }, async () => "never")),
			];
			connection.exec("ROLLBACK");
			const mark = trace.statements.length;
			paused.open();
			const error = await outcome;
			assert.ok(error instanceof api.SqliteTransactionEndedError);
			for (const queuedError of await Promise.all(queued)) assertRetired(queuedError, error, api);
			assert.deepEqual(trace.statements.slice(mark), []);
			await assertExecutorRetired(second, trace, error, api);
			assert.equal(connection.isOpen(), true);
			await executor.close();
			assert.equal(connection.isOpen(), false);
			// After close() the executor reports that it is closed.
			assert.match((await rejection(executor.query("SELECT 1"))).message, /closed/);
		},
	],
	[
		"a COMMIT that saved the transaction and then threw (injected): SqliteCommitOutcomeUnknownError, no ROLLBACK, the saved contents are there and the executor reconciles through itself",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const injected = sqliteError(driver, "SQLITE_IOERR", 10);
			trace.before = (sql) => {
				if (sql !== "COMMIT") return;
				// SIMULATED: the commit happens, then the driver reports an error.
				connection.exec("COMMIT");
				throw injected;
			};
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					await tx.query("INSERT INTO app VALUES ('saved')");
				}),
			);
			trace.before = undefined;
			assert.ok(error instanceof api.SqliteCommitOutcomeUnknownError, String(error));
			assert.equal(error.cause, injected);
			assert.equal(error.readError, undefined);
			assert.equal(api.isRetryableBusyError(error), false);
			assert.ok(!trace.statements.includes("ROLLBACK"));
			assert.equal(connection.inTransaction(), false);
			// Saved: both writes are durable, and the executor (not retired) reads them back.
			assert.deepEqual(connection.ids("rb"), [1]);
			assert.deepEqual(connection.ids("app"), ["saved"]);
			assert.deepEqual(plain(await executor.query("SELECT id FROM app")).rows, [{ id: "saved" }]);
			await executor.close();
		},
	],
	[
		"retirement before initialization: a new executor given a retired connection is refused before any statement (no setup PRAGMA), and the connection is not closed",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			connection.exec("BEGIN IMMEDIATE");
			const foreign = await rejection(executor.query("SELECT 1"));
			assert.ok(foreign instanceof api.SqliteForeignTransactionError);
			connection.exec("ROLLBACK");
			const mark = trace.statements.length;
			let thrown;
			try {
				api.createBunSqliteExecutor(() => trace.handle);
			} catch (error) {
				thrown = error;
			}
			assertRetired(thrown, foreign, api);
			assert.deepEqual(trace.statements.slice(mark), [], "ran a setup statement");
			assert.equal(connection.isOpen(), true, "closed the retired executor's connection");
			await executor.close();
			assert.equal(connection.isOpen(), false);
		},
	],
	...boundValueScenarios(),
	...unreadableStateScenarios(),
	[
		"6h, real: the callback closes the connection and throws: bun:sqlite and node:sqlite throw on reading the flag (cleanup cannot be confirmed: SqliteCleanupFailedError with the read's error), better-sqlite3 reads false (the transaction ended outside Rolebook); either way nothing more is sent and the executor is retired",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const failure = new Error("callback failed");
			let mark;
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					connection.database.close();
					mark = trace.statements.length;
					throw failure;
				}),
			);
			assert.deepEqual(trace.statements.slice(mark), [], "sent a statement after the close");
			if (driver.name === "better-sqlite3") {
				assert.ok(error instanceof api.SqliteTransactionEndedError, String(error));
			} else {
				assert.ok(error instanceof api.SqliteCleanupFailedError, String(error));
				assert.equal(error.rollbackError, undefined);
				assert.ok(error.readError instanceof Error);
			}
			assert.equal(error.originalError, failure);
			assertCarriesNot(error, failure);
			assert.equal(api.isRetryableBusyError(error), false);
			await assertExecutorRetired(executor, trace, error, api);
			// The connection is already closed; closing it again may throw on some drivers.
			await executor.close().catch(() => undefined);
		},
	],
];

/**
 * After SQLite rolled a transaction back by itself: the state of the connection, and whether a
 * following transaction on it works, both directly and through the same executor, which stays
 * usable (6c). Evidence for the report; asserted.
 */
async function sqliteRollbackEvidence(_driver, _api, connection, executor) {
	const evidence = { inTransaction: connection.inTransaction() };
	evidence.rowsKept = connection.ids("rb");
	connection.exec("BEGIN IMMEDIATE; INSERT INTO app VALUES ('direct'); COMMIT");
	evidence.directTransaction =
		connection.count("SELECT count(*) FROM app WHERE id = 'direct'") === 1;
	await executor.transaction({ behavior: "immediate" }, async (tx) => {
		await tx.query("INSERT INTO rb VALUES (2)");
		await tx.query("INSERT INTO app VALUES ('executor')");
	});
	evidence.executorTransaction =
		connection.count("SELECT count(*) FROM rb WHERE id = 2") === 1 &&
		connection.count("SELECT count(*) FROM app WHERE id = 'executor'") === 1;
	evidence.integrity =
		connection.count(
			"SELECT count(*) FROM pragma_integrity_check WHERE integrity_check <> 'ok'",
		) === 0;
	evidence.foreignKeyCheck = connection.count("SELECT count(*) FROM pragma_foreign_key_check");
	assert.equal(evidence.inTransaction, false);
	assert.deepEqual(evidence.rowsKept, [1], "only the row from before the transaction is left");
	assert.equal(evidence.directTransaction, true);
	assert.equal(evidence.executorTransaction, true);
	assert.equal(evidence.integrity, true);
	await executor.close();
	return evidence;
}

/**
 * Item 6f at the executor: each rollback-only signal thrown by the callback, under a failing
 * ROLLBACK and under a transaction the application ended (ROLLBACK or COMMIT on the connection).
 * `signals` are `[name, make()]`; `api.readers` are the classifiers that must not decode them. The
 * executor never inspects what the callback threw, so a signal it cannot construct here (one
 * private to its module) takes the same path; those are covered on real operations in
 * executor-factory-drivers.
 */
export function signalScenarios(signals) {
	return signals.flatMap(([name, make]) =>
		["rollback fails", "application ROLLBACK", "application COMMIT"].map((fault) => [
			`6f: ${name} thrown, ${fault}: the terminal error, never the signal, nothing more runs, the executor is retired`,
			async (driver, api) => {
				const { connection, trace, executor: plainExecutor } = await setup(driver, api);
				let executor = plainExecutor;
				if (fault === "rollback fails") {
					const realHandle = trace.handle;
					executor = api.createBunSqliteExecutor(() =>
						retainedHandleForFaultInjection(realHandle, {
							prepare(sql) {
								if (sql !== "ROLLBACK") return undefined;
								trace.statements.push(sql);
								throw new Error("injected ROLLBACK failure");
							},
						}),
					);
				}
				const signal = make();
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("INSERT INTO rb VALUES (1)");
						if (fault !== "rollback fails")
							connection.exec(fault === "application ROLLBACK" ? "ROLLBACK" : "COMMIT");
						throw signal;
					}),
				);
				const mark = trace.statements.length;
				if (fault === "rollback fails") {
					assert.ok(error instanceof api.SqliteCleanupFailedError, String(error));
					assert.equal(error.originalError, signal);
					assert.equal(trace.statements.at(-1), "ROLLBACK");
				} else {
					assert.ok(error instanceof api.SqliteTransactionEndedError, String(error));
					// 6b: the signal is kept only in the non-enumerable originalError.
					assert.equal(error.originalError, signal);
					assert.ok(!trace.statements.includes("ROLLBACK"));
					assert.ok(!trace.statements.includes("COMMIT"));
				}
				assertCarriesNot(error, signal);
				assert.ok(!(error instanceof signal.constructor) || signal.constructor === Object);
				for (const [reader, classify] of Object.entries(api.readers))
					assert.equal(classify(error), false, `${reader} classified the terminal error`);
				await assertExecutorRetired(executor, trace, error, api);
				assert.equal(trace.statements.length, mark);
				if (connection.inTransaction()) connection.exec("ROLLBACK");
				await executor.close();
			},
		]),
	);
}

/**
 * 5g: values are read once, into the executor's own array, before the checks of 5b. Each attack
 * tries to make SQLite roll the transaction back (an ON CONFLICT ROLLBACK on an existing row)
 * while the values are being read, which used to let the statement run in autocommit.
 */
function boundValueScenarios() {
	const attacks = [
		[
			"a getter on an array element",
			(hit) => {
				const values = [];
				Object.defineProperty(values, 0, {
					enumerable: true,
					get() {
						hit();
						return 2;
					},
				});
				return values;
			},
			"refused",
		],
		[
			"a Proxy around the array",
			(hit) =>
				new Proxy([2], {
					get(target, key, receiver) {
						hit();
						return Reflect.get(target, key, receiver);
					},
					getOwnPropertyDescriptor(target, key) {
						hit();
						return Reflect.getOwnPropertyDescriptor(target, key);
					},
				}),
			"read before the checks",
		],
		[
			"a custom iterator",
			(hit) => {
				const values = [2];
				values[Symbol.iterator] = function* () {
					hit();
					yield 2;
				};
				return values;
			},
			"never called",
		],
		[
			"a named-parameter object with a getter",
			(hit) => [
				{
					get id() {
						hit();
						return 2;
					},
				},
			],
			"refused",
		],
		["a plain object", () => [{ id: 2 }], "refused"],
		["a nested array", () => [[2]], "refused"],
	];
	return attacks
		.map(([name, make, expected]) => [
			`5g: values given as ${name} inside a transaction: ${expected}; no statement runs outside the transaction`,
			async (driver, api) => {
				const { connection, trace, executor } = await setup(driver, api);
				connection.exec("INSERT INTO rb VALUES (1)");
				let hits = 0;
				let outer;
				const outcome = await executor
					.transaction({ behavior: "immediate" }, async (tx) => {
						const hit = () => {
							hits += 1;
							// Makes SQLite roll the transaction back by itself, synchronously.
							tx.query("INSERT OR ROLLBACK INTO rb VALUES (1)").catch(() => undefined);
						};
						outer = await rejection(tx.query("INSERT INTO rb VALUES (?)", make(hit))).catch(
							(error) => error,
						);
						return "returned";
					})
					.then(
						(value) => ({ value }),
						(error) => ({ error }),
					);
				assert.equal(connection.inTransaction(), false);
				if (expected === "never called") {
					// The iterator is never used: the executor reads the elements by index.
					assert.equal(hits, 0);
					assert.equal(outcome.value, "returned");
					assert.deepEqual(connection.ids("rb"), [1, 2]);
				} else {
					assert.ok(outer instanceof Error, "the statement ran");
					if (expected === "refused") {
						assert.equal(hits, 0, "a caller getter ran");
						assert.ok(outer instanceof api.SqliteStatementInputError, String(outer));
						assert.equal(outer.code, "SQLITE_STATEMENT_INPUT");
						assert.equal(outcome.error, outer);
						assert.ok(trace.statements.includes("ROLLBACK"), "an ordinary failure, rolled back");
					} else {
						// The Proxy's traps ran while the values were read, before the checks: the
						// transaction died there, and the statement never ran.
						assert.ok(hits > 0);
						assert.ok(!(outer instanceof api.SqliteStatementInputError));
					}
					// Never saved outside the transaction.
					assert.deepEqual(connection.ids("rb"), [1]);
				}
				// Not retired: the executor still works.
				assert.deepEqual(plain(await executor.query("SELECT count(*) AS n FROM rb")).rows, [
					{ n: expected === "never called" ? 2 : 1 },
				]);
				await executor.close();
			},
		])
		.concat([
			[
				"5g: accepted values are strings, numbers, bigints, booleans (bound as 1 and 0 on every driver), null and Uint8Array (a Buffer is one); everything else is refused before anything runs, on query() and in a transaction",
				async (driver, api) => {
					const { connection, trace, executor } = await setup(driver, api);
					connection.exec("CREATE TABLE v (id INTEGER PRIMARY KEY, x)");
					const accepted = [
						["text", "text", "74657874"],
						[1.5, "real", "312E35"],
						// The value is passed on unchanged; how a whole number is stored is the driver's
						// choice (bun:sqlite: INTEGER; better-sqlite3 and node:sqlite: REAL).
						[7, ...(driver.name === "bun:sqlite" ? ["integer", "37"] : ["real", "372E30"])],
						[2n ** 40n, "integer", "31303939353131363237373736"],
						// node:sqlite and better-sqlite3 refuse a boolean; bun:sqlite binds 1 and 0.
						[true, "integer", "31"],
						[false, "integer", "30"],
						[null, "null", ""],
						[new Uint8Array([1, 2]), "blob", "0102"],
						[Buffer.from([3]), "blob", "03"],
					];
					for (const [index, [value, type, hex]] of accepted.entries()) {
						await executor.query("INSERT INTO v VALUES (?, ?)", [index, value]);
						assert.deepEqual(
							plain(
								await executor.query(
									"SELECT typeof(x) AS type, hex(x) AS hex FROM v WHERE id = ?",
									[index],
								),
							).rows,
							[{ type, hex }],
							`value ${String(value)}`,
						);
					}
					const sparse = [];
					sparse[1] = 1;
					const refused = [
						["undefined", [undefined]],
						["a Date", [new Date(0)]],
						["an ArrayBuffer", [new ArrayBuffer(2)]],
						["a Uint16Array", [new Uint16Array([1])]],
						["a DataView", [new DataView(new ArrayBuffer(1))]],
						["a symbol", [Symbol("s")]],
						["a function", [() => 1]],
						["a hole", sparse],
						["a values object", { 0: 1, length: 1 }],
					];
					const mark = trace.statements.length;
					for (const [name, values] of refused) {
						const error = await rejection(executor.query("INSERT INTO v VALUES (100, ?)", values));
						assert.ok(error instanceof api.SqliteStatementInputError, `${name}: ${error}`);
					}
					const sqlObject = await rejection(executor.query(new String("SELECT 1")));
					assert.ok(sqlObject instanceof api.SqliteStatementInputError);
					assert.deepEqual(trace.statements.slice(mark), [], "a refused statement ran");
					for (const [name, values] of refused) {
						const error = await rejection(
							executor.transaction({ behavior: "immediate" }, (tx) =>
								tx.query("INSERT INTO v VALUES (100, ?)", values),
							),
						);
						assert.ok(error instanceof api.SqliteStatementInputError, `${name}: ${error}`);
					}
					assert.equal(connection.count("SELECT count(*) FROM v WHERE id = 100"), 0);
					await executor.close();
				},
			],
		]);
}

/**
 * 6h: every read of the transaction flag that throws leaves the state unknown: the executor sends
 * nothing further (no ROLLBACK, no COMMIT), retires, and reports the error the rule in force would
 * report, with the read's error in the non-enumerable `readError`. SIMULATED: the wrapper's flag
 * throws on cue; the real case (a closed connection) is the scenario after these.
 */
function unreadableStateScenarios() {
	const readFailure = () => new Error("injected: the transaction state cannot be read");
	return [
		[
			"6h at creation: the first read throws: refused before any statement; the connection is closed",
			async (_driver, api) => {
				let prepared = 0;
				let closed = false;
				const readError = readFailure();
				const handle = {
					prepare() {
						prepared += 1;
						throw new Error("never prepared");
					},
					get inTransaction() {
						throw readError;
					},
					close() {
						closed = true;
					},
				};
				let thrown;
				try {
					api.createBunSqliteExecutor(() => handle);
				} catch (error) {
					thrown = error;
				}
				assert.ok(thrown instanceof api.SqliteTransactionStateUnknownError, String(thrown));
				assert.equal(thrown.readError, readError);
				assert.equal(prepared, 0);
				assert.equal(closed, true);
			},
		],
		...["query()", "transaction()"].map((entry) => [
			`6h at ${entry} entry: the read throws: SqliteTransactionStateUnknownError, nothing runs, the executor is retired`,
			async (driver, api) => {
				const { trace, executor } = await setup(driver, api);
				const readError = readFailure();
				trace.readState = () => {
					throw readError;
				};
				const mark = trace.statements.length;
				const error = await rejection(
					entry === "query()"
						? executor.query("SELECT 1")
						: executor.transaction({ behavior: "immediate" }, async () => "never"),
				);
				assert.ok(error instanceof api.SqliteTransactionStateUnknownError, String(error));
				assert.equal(error.readError, readError);
				assert.equal(error.originalError, undefined);
				assertCarriesNot(error, readError);
				assert.equal(api.isRetryableBusyError(error), false);
				assert.deepEqual(trace.statements.slice(mark), []);
				trace.readState = undefined;
				await assertExecutorRetired(executor, trace, error, api);
				await executor.close();
			},
		]),
		[
			"6h before Rolebook's own statement: SqliteTransactionStateUnknownError; the callback's later statements and its throw send nothing (no ROLLBACK); retired",
			async (driver, api) => {
				const { connection, trace, executor } = await setup(driver, api);
				const readError = readFailure();
				const failure = new Error("callback failed");
				let first;
				let mark;
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("INSERT INTO rb VALUES (1)");
						mark = trace.statements.length;
						trace.readState = () => {
							throw readError;
						};
						first = await rejection(tx.query("INSERT INTO rb VALUES (2)"));
						assert.equal(await rejection(tx.query("INSERT INTO rb VALUES (3)")), first);
						throw failure;
					}),
				);
				trace.readState = undefined;
				assert.equal(error, first);
				assert.ok(error instanceof api.SqliteTransactionStateUnknownError, String(error));
				assert.equal(error.readError, readError);
				assert.deepEqual(trace.statements.slice(mark), [], "sent a statement");
				await assertExecutorRetired(executor, trace, error, api);
				// The transaction the executor began is still open: it sent no ROLLBACK.
				assert.equal(connection.inTransaction(), true);
				connection.exec("ROLLBACK");
				await executor.close();
			},
		],
		[
			"6h after Rolebook's own statement failed: SqliteCleanupFailedError with the statement's error in originalError and the read's in readError, not SQLite's error; no ROLLBACK; retired",
			async (driver, api) => {
				const { connection, trace, executor } = await setup(driver, api);
				const readError = readFailure();
				const injected = sqliteError(driver, "SQLITE_BUSY", 5);
				trace.before = (sql) => {
					if (sql !== "INSERT INTO rb VALUES (2)") return undefined;
					trace.readState = () => {
						throw readError;
					};
					throw injected;
				};
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("INSERT INTO rb VALUES (1)");
						await tx.query("INSERT INTO rb VALUES (2)");
					}),
				);
				trace.before = undefined;
				trace.readState = undefined;
				assert.ok(error instanceof api.SqliteCleanupFailedError, String(error));
				assert.equal(error.originalError, injected);
				assert.equal(error.rollbackError, undefined);
				assert.equal(error.readError, readError);
				assertCarriesNot(error, injected);
				// A busy error inside, but the state is unknown: never retried.
				assert.equal(api.isRetryableBusyError(error), false);
				assert.ok(!trace.statements.includes("ROLLBACK"));
				await assertExecutorRetired(executor, trace, error, api);
				connection.exec("ROLLBACK");
				await executor.close();
			},
		],
		[
			"6h before COMMIT: the callback returned but the state cannot be read: no COMMIT, no ROLLBACK, SqliteTransactionStateUnknownError, retired",
			async (driver, api) => {
				const { connection, trace, executor } = await setup(driver, api);
				const readError = readFailure();
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("INSERT INTO rb VALUES (1)");
						trace.readState = () => {
							throw readError;
						};
						return "done";
					}),
				);
				trace.readState = undefined;
				assert.ok(error instanceof api.SqliteTransactionStateUnknownError, String(error));
				assert.equal(error.readError, readError);
				assert.ok(!trace.statements.includes("COMMIT"));
				assert.ok(!trace.statements.includes("ROLLBACK"));
				await assertExecutorRetired(executor, trace, error, api);
				connection.exec("ROLLBACK");
				assert.deepEqual(connection.ids("rb"), []);
				await executor.close();
			},
		],
		[
			"6h after the callback threw: the state cannot be read: no ROLLBACK, SqliteCleanupFailedError with the callback's error only in originalError and the read's in readError, retired",
			async (driver, api) => {
				const { connection, trace, executor } = await setup(driver, api);
				const readError = readFailure();
				const failure = new Error("callback failed");
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("INSERT INTO rb VALUES (1)");
						trace.readState = () => {
							throw readError;
						};
						throw failure;
					}),
				);
				trace.readState = undefined;
				assert.ok(error instanceof api.SqliteCleanupFailedError, String(error));
				assert.equal(error.originalError, failure);
				assert.equal(error.rollbackError, undefined);
				assert.equal(error.readError, readError);
				assertCarriesNot(error, failure);
				assert.ok(!trace.statements.includes("ROLLBACK"));
				await assertExecutorRetired(executor, trace, error, api);
				connection.exec("ROLLBACK");
				await executor.close();
			},
		],
		[
			"6h after the executor's COMMIT threw: SqliteCommitOutcomeUnknownError with the COMMIT's error as cause and the read's error in readError, and (only here) the executor is retired",
			async (driver, api) => {
				const { connection, trace, executor } = await setup(driver, api);
				const readError = readFailure();
				const injected = sqliteError(driver, "SQLITE_IOERR", 10);
				trace.before = (sql) => {
					if (sql !== "COMMIT") return undefined;
					trace.readState = () => {
						throw readError;
					};
					throw injected;
				};
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, (tx) =>
						tx.query("INSERT INTO rb VALUES (1)"),
					),
				);
				trace.before = undefined;
				trace.readState = undefined;
				assert.ok(error instanceof api.SqliteCommitOutcomeUnknownError, String(error));
				assert.equal(error.cause, injected);
				assert.equal(error.readError, readError);
				assert.equal(Object.keys(error).includes("readError"), false);
				assert.equal(api.isRetryableBusyError(error), false);
				assert.ok(!trace.statements.includes("ROLLBACK"));
				await assertExecutorRetired(executor, trace, error, api);
				connection.exec("ROLLBACK");
				await executor.close();
			},
		],
		[
			"6h after the cleanup ROLLBACK: the state cannot be read: SqliteCleanupFailedError with the callback's error in originalError and the read's in readError; retired",
			async (driver, api) => {
				const { connection, trace, executor } = await setup(driver, api);
				const readError = readFailure();
				const failure = new Error("callback failed");
				trace.before = (sql) => {
					if (sql !== "ROLLBACK") return undefined;
					trace.readState = () => {
						throw readError;
					};
					return undefined;
				};
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("INSERT INTO rb VALUES (1)");
						throw failure;
					}),
				);
				trace.before = undefined;
				trace.readState = undefined;
				assert.ok(error instanceof api.SqliteCleanupFailedError, String(error));
				assert.equal(error.originalError, failure);
				assert.equal(error.rollbackError, undefined);
				assert.equal(error.readError, readError);
				assertCarriesNot(error, failure);
				assert.equal(trace.statements.at(-1), "ROLLBACK");
				await assertExecutorRetired(executor, trace, error, api);
				// The ROLLBACK itself ran: nothing of the transaction is left.
				assert.equal(connection.inTransaction(), false);
				assert.deepEqual(connection.ids("rb"), []);
				await executor.close();
			},
		],
	];
}
