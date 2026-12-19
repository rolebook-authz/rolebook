import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	createBunSqliteExecutor,
	SqliteCleanupFailedError,
	SqliteCommitOutcomeUnknownError,
	SqliteExecutorRetiredError,
	SqliteTransactionStateUnknownError,
} from "../src/bun.js";
import { isRetryableBusyError } from "../src/sql.js";

/*
 * 6h, the transaction state that cannot be read. FAULT INJECTION: each test wraps the connection
 * the factory returns and makes reads of `inTransaction` fail on demand. Never copy that pattern.
 */

/** A bun:sqlite connection whose `inTransaction` read fails while `failReads` is above 0. */
function faultyConnection() {
	const database = new Database(":memory:");
	const prepared: string[] = [];
	const control = {
		failReads: 0,
		invalid: false,
		readError: new Error("injected: inTransaction unreadable"),
	};
	/** After the next statement that throws, the next read of the state throws, once. */
	let armedAfterFailure = false;
	let failReadOnce = false;
	const handle = {
		prepare(sql: string) {
			prepared.push(sql);
			const statement = database.prepare(sql);
			const guard =
				<T>(run: () => T) =>
				(): T => {
					try {
						return run();
					} catch (error) {
						if (armedAfterFailure) {
							armedAfterFailure = false;
							failReadOnce = true;
						}
						throw error;
					}
				};
			return {
				get columnNames() {
					return statement.columnNames;
				},
				all: (...values: never[]) => guard(() => statement.all(...values))(),
				run: (...values: never[]) => guard(() => statement.run(...values))(),
				finalize: () => statement.finalize(),
			};
		},
		get inTransaction() {
			if (failReadOnce || control.failReads > 0) {
				if (failReadOnce) failReadOnce = false;
				else control.failReads -= 1;
				if (control.invalid) return "invalid" as unknown as boolean;
				throw control.readError;
			}
			return database.inTransaction;
		},
		close: () => database.close(),
	};
	return {
		handle,
		prepared,
		control,
		database,
		armAfterFailure: () => {
			armedAfterFailure = true;
		},
	};
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(error: unknown) => error,
	);
}

describe("6h: an unreadable transaction state", () => {
	for (const site of [
		"entry",
		"statement",
		"before commit",
		"failure",
		"cleanup",
		"commit failure",
		"after rollback",
	] as const)
		test(`FAULT INJECTION: a non-boolean flag at ${site} stops all SQL and retires the connection`, async () => {
			const { handle, control, prepared, database, armAfterFailure } = faultyConnection();
			const executor = createBunSqliteExecutor(() => handle);
			try {
				control.invalid = true;
				await executor.query(
					"CREATE TABLE t(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES t(id) DEFERRABLE INITIALLY DEFERRED)",
				);
				const mark = prepared.length;
				if (site === "entry") control.failReads = 1;
				if (site === "after rollback") {
					const prepare = handle.prepare;
					handle.prepare = (sql: string) => {
						const statement = prepare(sql);
						if (sql === "ROLLBACK") control.failReads = 1;
						return statement;
					};
				}
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, async (tx) => {
						if (site === "statement") control.failReads = 1;
						await tx.query("INSERT INTO t VALUES (1, 2)");
						if (site === "failure" || site === "commit failure") armAfterFailure();
						if (site === "failure") await tx.query("INSERT INTO t VALUES (1, 2)");
						if (site === "before commit" || site === "cleanup") control.failReads = 1;
						if (site === "cleanup" || site === "after rollback") throw new Error("cancel");
					}),
				);
				const sent = prepared.slice(mark);
				if (site === "entry") expect(sent).toEqual([]);
				if (site === "statement") expect(sent.some((sql) => sql.startsWith("INSERT"))).toBe(false);
				expect(sent.includes("COMMIT")).toBe(site === "commit failure");
				expect(sent.includes("ROLLBACK")).toBe(site === "after rollback");
				if (site === "commit failure")
					expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
				else if (site === "failure" || site === "cleanup" || site === "after rollback")
					expect(error).toBeInstanceOf(SqliteCleanupFailedError);
				else expect(error).toBeInstanceOf(SqliteTransactionStateUnknownError);
				expect((error as SqliteTransactionStateUnknownError).readError).toBeInstanceOf(TypeError);
				expect(isRetryableBusyError(error)).toBe(false);
				await expect(executor.query("SELECT 1")).rejects.toBeInstanceOf(SqliteExecutorRetiredError);
				expect(prepared.slice(mark)).toEqual(sent);
			} finally {
				if (database.inTransaction) database.exec("ROLLBACK");
				await executor.close();
			}
		});

	test("FAULT INJECTION: a busy close at creation preserves the state error", () => {
		const { handle, control, database } = faultyConnection();
		const closeError = Object.assign(new Error("busy closing"), { code: "SQLITE_BUSY" });
		handle.close = () => {
			throw closeError;
		};
		control.failReads = 1;
		try {
			createBunSqliteExecutor(() => handle);
			throw new Error("expected factory failure");
		} catch (error) {
			expect(error).toBeInstanceOf(SqliteTransactionStateUnknownError);
			expect((error as SqliteTransactionStateUnknownError).readError).toBe(control.readError);
			expect(Object.getOwnPropertyDescriptor(error, "closeError")).toMatchObject({
				value: closeError,
				enumerable: false,
			});
			expect((error as Error).cause).toBeUndefined();
			expect(isRetryableBusyError(error)).toBe(false);
		} finally {
			database.close();
		}
	});

	for (const next of ["statement", "commit", "rollback"] as const)
		test(`FAULT INJECTION: a second factory retires the shared object before the callback's ${next}`, async () => {
			const { handle, database, control, prepared } = faultyConnection();
			handle.close = () => {};
			const executor = createBunSqliteExecutor(() => handle);
			let mark = 0;
			try {
				const error = await rejection(
					executor.transaction({ behavior: "immediate" }, async (tx) => {
						mark = prepared.length;
						control.failReads = 1;
						expect(() => createBunSqliteExecutor(() => handle)).toThrow(
							SqliteTransactionStateUnknownError,
						);
						if (next === "statement") await tx.query("SELECT 1");
						if (next === "rollback") throw new Error("cancel");
					}),
				);
				expect(error).toBeInstanceOf(SqliteExecutorRetiredError);
				expect(prepared.slice(mark)).toEqual([]);
				expect(database.inTransaction).toBe(true);
			} finally {
				await executor.close();
				database.close();
			}
		});

	test("a read that throws once, right after one of the executor's statements failed, is SqliteCleanupFailedError with readError; nothing more is sent, and the executor retires", async () => {
		const connection = faultyConnection();
		const executor = createBunSqliteExecutor(() => connection.handle);
		await executor.query("CREATE TABLE t (id INTEGER PRIMARY KEY)");
		const error = await rejection(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1)");
				connection.armAfterFailure();
				await tx.query("INSERT INTO t VALUES (1)");
			}),
		);
		const mark = connection.prepared.lastIndexOf("INSERT INTO t VALUES (1)");
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		const cleanup = error as SqliteCleanupFailedError;
		// The read's error, not the statement's: the fault does not persist, yet 6h is what is reported.
		expect(cleanup.readError).toBe(connection.control.readError);
		expect(cleanup.rollbackError).toBeUndefined();
		expect(String((cleanup.originalError as Error).message)).toContain("UNIQUE");
		// Nothing after the failing statement: no ROLLBACK into a state that was not known.
		expect(connection.prepared.slice(mark + 1)).toEqual([]);
		await expect(executor.query("SELECT 1")).rejects.toBeInstanceOf(SqliteExecutorRetiredError);
		// The transaction is still open on the connection: the executor did not end it.
		expect(connection.database.inTransaction).toBe(true);
		connection.database.exec("ROLLBACK");
		await executor.close();
	});

	test("a read that throws at creation is SqliteTransactionStateUnknownError and retires the connection object: a second executor on it is refused as retired", () => {
		const connection = faultyConnection();
		connection.control.failReads = 1;
		let first: unknown;
		try {
			createBunSqliteExecutor(() => connection.handle);
		} catch (error) {
			first = error;
		}
		expect(first).toBeInstanceOf(SqliteTransactionStateUnknownError);
		expect((first as SqliteTransactionStateUnknownError).readError).toBe(
			connection.control.readError,
		);
		// The read would succeed now; the object stays retired, and nothing runs on it.
		const mark = connection.prepared.length;
		let second: unknown;
		try {
			createBunSqliteExecutor(() => connection.handle);
		} catch (error) {
			second = error;
		}
		expect(second).toBeInstanceOf(SqliteExecutorRetiredError);
		expect((second as SqliteExecutorRetiredError).retiredBy).toBe(first);
		expect(connection.prepared.slice(mark)).toEqual([]);
	});
});
