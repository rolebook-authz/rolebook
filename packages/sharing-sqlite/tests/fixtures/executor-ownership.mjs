import assert from "node:assert/strict";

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
		inTransaction: () => handle.inTransaction,
		isOpen,
	};
}

/**
 * Wraps a connection's handle: records every SQL text the executor prepares, and lets a test act
 * just before one (`before(sql)` may throw, or run statements on the connection itself).
 */
export function traced(connection) {
	const trace = { statements: [], before: undefined };
	trace.handle = {
		prepare(sql) {
			trace.statements.push(sql);
			trace.before?.(sql);
			return connection.handle.prepare(sql);
		},
		get inTransaction() {
			return connection.handle.inTransaction;
		},
		close: () => connection.handle.close(),
	};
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
 * `AggregateError.errors`, `SuppressedError.error`/`suppressed`, or an enumerable property.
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
	walk(error.cause, 0);
	assert.equal(error.cause, undefined);
	assert.ok(!(error instanceof AggregateError));
	for (const key of Object.keys(error)) walk(error[key], 0);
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

function assertRetired(error, cause, api) {
	assert.ok(error instanceof api.SqliteExecutorRetiredError, `expected retired, got ${error}`);
	assert.equal(error.code, "SQLITE_EXECUTOR_RETIRED");
	assert.equal(error.cause, cause);
}

/** Retired: later work rejects with the error that retired the executor as cause, running nothing. */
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
			assert.equal(connection.count("SELECT count(*) FROM rb"), 0);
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
			assert.equal(connection.count("SELECT count(*) FROM app"), 1);
			connection.exec("COMMIT");
			assert.equal(connection.count("SELECT count(*) FROM app"), 1);
			assert.equal(connection.count("SELECT count(*) FROM rb"), saved);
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
			assert.equal(connection.count("SELECT count(*) FROM app"), 0);
			await assertExecutorRetired(executor, trace, error, api);
			await executor.close();
		},
	],
	[
		"6b, 6f: the transaction is first seen gone when the operation fails (application ROLLBACK, then the callback throws): SqliteTransactionEndedError without the callback's error anywhere on it, no ROLLBACK",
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
			assert.equal(connection.count("SELECT count(*) FROM rb"), 1);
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
			assert.equal(
				connection.count("SELECT count(*) FROM app"),
				0,
				"the replacement was rolled back",
			);
			const result = await executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO rb VALUES (1)");
				connection.exec("ROLLBACK");
				connection.exec("BEGIN IMMEDIATE");
				connection.exec("INSERT INTO app VALUES ('joined')");
				await tx.query("INSERT INTO rb VALUES (2)");
				return "done";
			});
			assert.equal(result, "done");
			assert.equal(connection.count("SELECT count(*) FROM app"), 1);
			assert.equal(
				connection.count("SELECT count(*) FROM rb"),
				1,
				"Rolebook's first write was lost",
			);
			await executor.close();
		},
	],
	[
		"5d, item 15 reverse direction: query() while the application holds its own transaction is refused and the application's transaction is untouched; transaction() is refused too; the executor is not retired",
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			connection.exec("BEGIN IMMEDIATE");
			connection.exec("INSERT INTO app VALUES ('mine')");
			const mark = trace.statements.length;
			for (const sql of ["SELECT count(*) AS n FROM app", "INSERT INTO rb VALUES (5)"]) {
				const error = await rejection(executor.query(sql));
				assert.ok(error instanceof api.SqliteForeignTransactionError, String(error));
				assert.equal(error.code, "SQLITE_FOREIGN_TRANSACTION");
			}
			const error = await rejection(
				executor.transaction({ behavior: "deferred" }, async () => "never"),
			);
			assert.ok(error instanceof api.SqliteForeignTransactionError);
			assert.deepEqual(trace.statements.slice(mark), []);
			assert.equal(connection.inTransaction(), true);
			connection.exec("COMMIT");
			assert.equal(connection.count("SELECT count(*) FROM app"), 1);
			assert.equal(connection.count("SELECT count(*) FROM rb"), 0);
			assert.deepEqual(plain(await executor.query("SELECT count(*) AS n FROM app")).rows, [
				{ n: 1 },
			]);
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
			assert.equal(connection.count("SELECT count(*) FROM rb"), 0);
			// An ordinary failure: rolled back, the executor still works.
			assert.deepEqual(plain(await executor.query("SELECT count(*) AS n FROM rb")).rows, [
				{ n: 0 },
			]);
			await executor.close();
		},
	],
	...["INSERT OR ROLLBACK INTO rb VALUES (1)", "INSERT INTO rb VALUES (9)"].map((statement) => [
		`6c, real: Rolebook's own statement fails and SQLite rolls the transaction back by itself (${statement.startsWith("INSERT OR") ? "ON CONFLICT ROLLBACK" : "a trigger's RAISE(ROLLBACK)"}): SQLite's error, no ROLLBACK, the executor is retired`,
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			connection.exec(
				"INSERT INTO rb VALUES (1); CREATE TRIGGER no_nine BEFORE INSERT ON rb WHEN NEW.id = 9 BEGIN SELECT RAISE(ROLLBACK, 'nine refused'); END",
			);
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (2)");
					await tx.query(statement);
				}),
			);
			assert.ok(isDriverError(error), `expected SQLite's own error, got ${error}`);
			assert.ok(!(error instanceof api.SqliteTransactionEndedError));
			assert.ok(!trace.statements.includes("ROLLBACK"));
			assert.equal(api.isRetryableBusyError(error), false);
			await assertExecutorRetired(executor, trace, error, api);
			return sqliteRollbackEvidence(driver, api, connection);
		},
	]),
	...[
		["SQLITE_IOERR", 10],
		["SQLITE_NOMEM", 7],
		["SQLITE_BUSY", 5],
		["SQLITE_INTERRUPT", 9],
		["SQLITE_FULL", 13],
	].map(([name, code]) => [
		`6c, injected: ${name} after SQLite rolled the transaction back by itself: SQLite's error, no ROLLBACK, the executor is retired, and the error is never retried`,
		async (driver, api) => {
			const { connection, trace, executor } = await setup(driver, api);
			const injected = sqliteError(driver, name, code);
			trace.before = (sql) => {
				if (sql !== "INSERT INTO rb VALUES (2)") return;
				connection.exec("ROLLBACK");
				throw injected;
			};
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO rb VALUES (1)");
					await tx.query("INSERT INTO rb VALUES (2)");
				}),
			);
			assert.equal(error, injected);
			assert.ok(!trace.statements.includes("ROLLBACK"));
			assert.equal(api.isRetryableBusyError(error), false);
			// The same code from a failure that did not end the transaction keeps its usual meaning.
			assert.equal(
				api.isRetryableBusyError(sqliteError(driver, name, code)),
				name === "SQLITE_BUSY",
			);
			trace.before = undefined;
			await assertExecutorRetired(executor, trace, error, api);
			await executor.close();
		},
	]),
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
			assert.equal(connection.count("SELECT count(*) FROM rb"), 0);
			await executor.query("INSERT INTO rb VALUES (3)");
			assert.equal(connection.count("SELECT count(*) FROM rb"), 1);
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
			assert.equal(connection.count("SELECT count(*) FROM rb"), 0);
			await executor.transaction({ behavior: "immediate" }, (tx) =>
				tx.query("INSERT INTO rb VALUES (1)"),
			);
			assert.equal(connection.count("SELECT count(*) FROM rb"), 1);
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
			const handle = {
				prepare(sql) {
					if (sql === "ROLLBACK") {
						trace.statements.push(sql);
						if (how === "throws") throw rollbackFailure;
						return realHandle.prepare("SELECT 1 WHERE 0");
					}
					return realHandle.prepare(sql);
				},
				get inTransaction() {
					return realHandle.inTransaction;
				},
				close: () => realHandle.close(),
			};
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
			// retirement (it is kept per connection object), but finds the open transaction foreign.
			assert.ok(
				(await rejection(executor.query("SELECT 1"))) instanceof api.SqliteForeignTransactionError,
			);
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
			assert.equal(connection.count("SELECT count(*) FROM rb"), 0);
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
			assert.deepEqual(plain(await executor.query("SELECT count(*) AS n FROM rb")).rows, [
				{ n: 0 },
			]);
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
];

/**
 * After SQLite rolled a transaction back by itself: the state of the connection, and whether a
 * following transaction on it works, both directly and through a new executor on a new wrapper of
 * the same connection (the retired one rejects everything). Evidence for the report; asserted.
 */
async function sqliteRollbackEvidence(_driver, api, connection) {
	const evidence = { inTransaction: connection.inTransaction() };
	evidence.rowsKept = connection.count("SELECT count(*) FROM rb");
	connection.exec("BEGIN IMMEDIATE; INSERT INTO app VALUES ('direct'); COMMIT");
	evidence.directTransaction =
		connection.count("SELECT count(*) FROM app WHERE id = 'direct'") === 1;
	const fresh = api.createBunSqliteExecutor(() => traced(connection).handle);
	await fresh.transaction({ behavior: "immediate" }, async (tx) => {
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
	assert.equal(evidence.rowsKept, 1, "only the row from before the transaction is left");
	assert.equal(evidence.directTransaction, true);
	assert.equal(evidence.executorTransaction, true);
	assert.equal(evidence.integrity, true);
	await fresh.close();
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
					executor = api.createBunSqliteExecutor(() => ({
						prepare(sql) {
							if (sql === "ROLLBACK") {
								trace.statements.push(sql);
								throw new Error("injected ROLLBACK failure");
							}
							return realHandle.prepare(sql);
						},
						get inTransaction() {
							return realHandle.inTransaction;
						},
						close: () => realHandle.close(),
					}));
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
