import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { isRetryableTransactionError } from "../../sharing/src/delegated-grant-service.js";
import {
	createBunSqliteExecutor,
	SqliteCleanupFailedError,
	SqliteExecutorRetiredError,
	SqliteForeignTransactionError,
	SqliteTransactionEndedError,
} from "../src/bun.js";
import { isRetryableBusyError, withImmediateRetry } from "../src/sql.js";
import { retainedHandleForFaultInjection } from "./fixtures/retained-handle.mjs";

/*
 * @rolebook/sharing's isRetryableTransactionError walks `cause` by code. The terminal errors (6b,
 * 6d, a retired executor) carry SQLite's busy errors only in non-enumerable named properties, never
 * as `cause`, so neither it nor the package's own busy check retries them.
 */

const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });

function expectNeverRetried(error: unknown) {
	expect((error as Error).cause).toBeUndefined();
	expect(isRetryableTransactionError(error)).toBe(false);
	expect(isRetryableTransactionError({ message: "wrapped", cause: error })).toBe(false);
	expect(isRetryableBusyError(error)).toBe(false);
}

function setup(hooks: Parameters<typeof retainedHandleForFaultInjection>[1] = {}) {
	const database = new Database(":memory:");
	database.run("CREATE TABLE t (x INTEGER)");
	// Fault injection: the test keeps the handle its factory returns (see retained-handle.mjs).
	const executor = createBunSqliteExecutor(() => retainedHandleForFaultInjection(database, hooks));
	return { database, executor };
}

test("6d: a cleanup ROLLBACK that fails with SQLITE_BUSY after a busy operation: the cleanup error and the retired error are never retried", async () => {
	const operationBusy = busy();
	const rollbackBusy = busy();
	const { executor, database } = setup({
		prepare(sql) {
			if (sql === "ROLLBACK") throw rollbackBusy;
			return undefined;
		},
	});
	const failed = await executor
		.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("INSERT INTO t VALUES (1)");
			throw operationBusy;
		})
		.catch((error: unknown) => error);
	expect(failed).toBeInstanceOf(SqliteCleanupFailedError);
	expect((failed as SqliteCleanupFailedError).originalError).toBe(operationBusy);
	expect((failed as SqliteCleanupFailedError).rollbackError).toBe(rollbackBusy);
	expectNeverRetried(failed);
	const retired = await executor.query("SELECT 1").catch((error: unknown) => error);
	expect(retired).toBeInstanceOf(SqliteExecutorRetiredError);
	expect((retired as SqliteExecutorRetiredError).retiredBy).toBe(failed);
	expectNeverRetried(retired);
	database.run("ROLLBACK");
	await executor.close();
});

test("6b: the transaction ended outside Rolebook and the callback threw SQLITE_BUSY: the ended error and the retired error are never retried", async () => {
	const operationBusy = busy();
	const { executor, database } = setup();
	const failed = await executor
		.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("INSERT INTO t VALUES (1)");
			database.run("ROLLBACK");
			throw operationBusy;
		})
		.catch((error: unknown) => error);
	expect(failed).toBeInstanceOf(SqliteTransactionEndedError);
	expect((failed as SqliteTransactionEndedError).originalError).toBe(operationBusy);
	expect(Object.keys(failed as object)).not.toContain("originalError");
	expectNeverRetried(failed);
	const retired = await executor.query("SELECT 1").catch((error: unknown) => error);
	expect(retired).toBeInstanceOf(SqliteExecutorRetiredError);
	expect((retired as SqliteExecutorRetiredError).retiredBy).toBe(failed);
	expectNeverRetried(retired);
	await executor.close();
});

test("5d: the refusal inside a foreign transaction and the retired error are never retried", async () => {
	const { executor, database } = setup();
	database.run("BEGIN IMMEDIATE");
	const refused = await executor.query("SELECT 1").catch((error: unknown) => error);
	expect(refused).toBeInstanceOf(SqliteForeignTransactionError);
	expectNeverRetried(refused);
	database.run("ROLLBACK");
	const retired = await executor.query("SELECT 1").catch((error: unknown) => error);
	expect(retired).toBeInstanceOf(SqliteExecutorRetiredError);
	expect((retired as SqliteExecutorRetiredError).retiredBy).toBe(refused);
	expectNeverRetried(retired);
	await executor.close();
});

test("6c: SQLite's own busy error after it rolled the transaction back keeps its usual meaning, and the executor stays usable", async () => {
	// Simulated: the hook runs ROLLBACK and throws inside the statement, which the executor cannot
	// tell apart from SQLite's own rollback.
	const operationBusy = busy();
	let inject = true;
	const { executor, database } = setup({
		prepare(sql) {
			if (sql !== "INSERT INTO t VALUES (1)" || !inject) return undefined;
			inject = false;
			database.run("ROLLBACK");
			throw operationBusy;
		},
	});
	const failed = await executor
		.transaction({ behavior: "immediate" }, (tx) => tx.query("INSERT INTO t VALUES (1)"))
		.catch((error: unknown) => error);
	expect(failed).toBe(operationBusy);
	expect(isRetryableTransactionError(failed)).toBe(true);
	expect(isRetryableBusyError(failed)).toBe(true);
	await executor.transaction({ behavior: "immediate" }, (tx) =>
		tx.query("INSERT INTO t VALUES (1)"),
	);
	expect(database.query("SELECT count(*) AS n FROM t").get()).toEqual({ n: 1 });
	await executor.close();
});

test("callable causes cannot hide terminal errors, cycles or a truncated chain", async () => {
	const wrap = (cause: unknown) => Object.assign(() => {}, { cause });
	const terminal = wrap({ code: "SQLITE_TRANSACTION_STATE_UNKNOWN" });
	const cycle = wrap(undefined);
	cycle.cause = cycle;
	let deep: unknown = undefined;
	for (let i = 0; i < 9; i++) deep = wrap(deep);
	expect(isRetryableBusyError(Object.assign(busy(), { cause: wrap(null) }))).toBe(true);
	const { executor } = setup();
	try {
		for (const cause of [terminal, cycle, deep]) {
			const error = Object.assign(busy(), { cause });
			expect(isRetryableBusyError(error)).toBe(false);
			let attempts = 0;
			await expect(
				withImmediateRetry(
					executor,
					async () => {
						attempts++;
						throw error;
					},
					{ attempts: 3, backoffMs: () => 0 },
				),
			).rejects.toBe(error);
			expect(attempts).toBe(1);
		}
	} finally {
		await executor.close();
	}
});
