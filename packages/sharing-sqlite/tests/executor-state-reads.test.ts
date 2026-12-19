import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	createBunSqliteExecutor,
	SqliteCleanupFailedError,
	SqliteExecutorRetiredError,
	SqliteTransactionStateUnknownError,
} from "../src/bun.js";

/*
 * 6h, the transaction state that cannot be read, at the two points where a fault that does not
 * persist would otherwise go unseen. FAULT INJECTION: each test wraps the connection the factory
 * returns and makes reads of `inTransaction` throw on demand; never copy that pattern.
 */

/** A bun:sqlite connection whose `inTransaction` read throws while `failReads` is above 0. */
function faultyConnection() {
	const database = new Database(":memory:");
	const prepared: string[] = [];
	const control = { failReads: 0, readError: new Error("injected: inTransaction unreadable") };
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
			if (failReadOnce) {
				failReadOnce = false;
				throw control.readError;
			}
			if (control.failReads > 0) {
				control.failReads -= 1;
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
