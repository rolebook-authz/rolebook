import { AsyncLocalStorage } from "node:async_hooks";
import { registerCheckedLocalExecutor } from "./executor-capability.js";
import { markRetiringError } from "./retiring-errors.js";
import {
	assertNotTransactionControl,
	type ParameterizedSqliteExecutor,
	SCHEMA_SNAPSHOT_SQL,
	type SqlResult,
	type SqlRow,
	type SqlValue,
	TRANSACTION_CONTROL,
} from "./sql.js";

/*
 * A thin executor for bun:sqlite. It is typed structurally, so this module never imports
 * bun:sqlite and type-checks without bun-types; pass a `Database` from `bun:sqlite`.
 */

export interface BunSqliteStatementLike {
	readonly columnNames: readonly string[];
	all(...values: SqlValue[]): unknown[];
	run(...values: SqlValue[]): { readonly changes: number | bigint };
	/** Releases the statement. The executor calls it after the statement's only execution. */
	finalize?(): void;
}

export interface BunSqliteDatabaseLike {
	/**
	 * Prepares a new statement on every call; never return a cached one. A cached statement keeps
	 * the column names it read when it first ran, so after a schema change it labels values with
	 * the old names.
	 */
	prepare(sql: string): BunSqliteStatementLike;
	readonly inTransaction: boolean;
}

export interface BunSqliteExecutorOptions {
	/**
	 * Run `PRAGMA foreign_keys = ON` on the connection when the executor is created. Defaults to
	 * true; the adapter refuses to write without foreign-key enforcement.
	 */
	readonly enableForeignKeys?: boolean;
	/**
	 * Accept a connection whose `PRAGMA busy_timeout` is not 0. Defaults to false: with several
	 * connections in one process a synchronous busy wait blocks the event loop the lock holder needs
	 * to finish. Set it only when this process holds the database's only connection, for example
	 * one connection per worker process.
	 */
	readonly allowBusyTimeout?: boolean;
}

type ConnectionQueue = <T>(operation: () => Promise<T>) => Promise<T>;

/** Serializes everything one connection runs, so concurrent callers never share a transaction. */
function connectionQueue(): ConnectionQueue {
	let tail: Promise<unknown> = Promise.resolve();
	const settled = () => undefined;
	return (operation) => {
		const result = tail.then(operation);
		tail = result.then(settled, settled);
		return result;
	};
}

const queues = new WeakMap<BunSqliteDatabaseLike, ConnectionQueue>();
/**
 * The error that retired a connection. Every executor on that connection, and all work queued on
 * it, then rejects with `SqliteExecutorRetiredError`: the state of the connection is no longer
 * known to be what Rolebook left it in.
 */
const retired = new WeakMap<BunSqliteDatabaseLike, unknown>();
const openTransaction = new AsyncLocalStorage<BunSqliteDatabaseLike>();

/**
 * Runs one statement on a statement prepared for this call alone. bun's `Database.query()` caches
 * statements by SQL text and keeps the column names it read on their first run. After an `ALTER
 * TABLE` on any connection, SQLite re-prepares the cached statement against the new schema but
 * bun still labels the values with the old names, so `SELECT *` would put one column's value
 * under another column's name. A statement that runs once names its columns from the schema it
 * actually ran against.
 */
function execute<TRow extends SqlRow>(
	database: BunSqliteDatabaseLike,
	sql: string,
	values: readonly SqlValue[],
): SqlResult<TRow> {
	const statement = database.prepare(sql);
	try {
		if (statement.columnNames.length > 0) {
			const rows = statement.all(...values) as TRow[];
			return { rows, rowCount: rows.length };
		}
		return { rows: [], rowCount: Number(statement.run(...values).changes) };
	} finally {
		statement.finalize?.();
	}
}

export type OwnedDatabase = BunSqliteDatabaseLike & { close(): void };
export type OwnedExecutor = ParameterizedSqliteExecutor & { close(): Promise<void> };

/**
 * bun:sqlite is synchronous and one `Database` is one connection. This executor queues every
 * statement and transaction on that connection behind the transaction in progress, and fails fast
 * instead of deadlocking when code inside a transaction calls the outer executor. Open one
 * `Database` (and executor) per concurrent writer you want; with several connections to one file,
 * leave `PRAGMA busy_timeout` at 0 in a single process, because a synchronous busy wait blocks the
 * event loop that the lock holder needs to finish. The adapter's busy retry waits asynchronously.
 *
 * Only the executor may run statements on its connection: pass a function that opens a connection
 * nobody else holds. Inside a transaction the executor checks before each of its statements and
 * before COMMIT that the connection is still in a transaction; once it finds the transaction gone
 * it runs nothing further on it (no ROLLBACK either) and retires: this executor, every executor on
 * the same connection and all work queued on it then reject with `SqliteExecutorRetiredError`.
 */
export function createBunSqliteExecutor(
	open: () => OwnedDatabase,
	options?: BunSqliteExecutorOptions,
): OwnedExecutor;
export function createBunSqliteExecutor(
	database: BunSqliteDatabaseLike,
	options?: BunSqliteExecutorOptions,
): ParameterizedSqliteExecutor;
export function createBunSqliteExecutor(
	source: BunSqliteDatabaseLike | (() => OwnedDatabase),
	options: BunSqliteExecutorOptions = {},
): ParameterizedSqliteExecutor {
	if (typeof source !== "function") return connectionExecutor(source, options);
	const owned = source();
	try {
		return connectionExecutor(owned, options, () => owned.close());
	} catch (error) {
		owned.close();
		throw error;
	}
}

function connectionExecutor(
	database: BunSqliteDatabaseLike,
	options: BunSqliteExecutorOptions,
	close?: () => void,
): ParameterizedSqliteExecutor {
	// Read afresh at every check: other code, or SQLite itself, may have ended the transaction.
	const inTransaction = (): unknown => database.inTransaction;
	// Every check below reads this flag: it is how the executor sees a COMMIT or ROLLBACK by other
	// code or by SQLite itself. Without it (node:sqlite before Node 22.16.0 has no `isTransaction` to
	// map) refuse the connection before running anything on it.
	if (typeof inTransaction() !== "boolean")
		throw new TypeError(
			"The SQLite connection must report inTransaction as a boolean (on node:sqlite, map it from isTransaction, available from Node 22.16.0 and 24.0.0)",
		);
	let queue = queues.get(database);
	if (!queue) {
		queue = connectionQueue();
		queues.set(database, queue);
	}
	const connection = queue;
	if (options.enableForeignKeys ?? true) execute(database, "PRAGMA foreign_keys = ON", []);
	if (!options.allowBusyTimeout) {
		const [setting] = execute<{ timeout?: unknown }>(database, "PRAGMA busy_timeout", []).rows;
		if (Number(setting?.timeout) !== 0) {
			throw new Error(
				"bun:sqlite busy_timeout must be 0 for the asynchronous busy retry; pass allowBusyTimeout only for a connection that is alone in its process",
			);
		}
	}
	const assertOutsideTransaction = () => {
		if (openTransaction.getStore() === database) {
			throw new Error(
				"This bun:sqlite connection has a transaction open; use the transaction executor passed to the callback",
			);
		}
	};
	let closing: Promise<void> | undefined;
	/** Checked when a call is made and again when its turn in the queue comes. */
	const assertUsable = () => {
		if (closing) throw new Error("SQLite executor is closed");
		if (retired.has(database)) throw new SqliteExecutorRetiredError(retired.get(database));
	};
	/** A transaction the executor did not begin: never run in it, never end it. */
	const assertNoForeignTransaction = () => {
		if (inTransaction() !== false) throw new SqliteForeignTransactionError();
	};
	const retire = (error: unknown) => {
		if (!retired.has(database)) retired.set(database, error);
	};
	const executor: ParameterizedSqliteExecutor = {
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			assertOutsideTransaction();
			assertUsable();
			// Transactions belong to transaction(); a BEGIN here would leave one open that no
			// check of the executor's knows about, and a COMMIT or ROLLBACK would end someone else's.
			if (TRANSACTION_CONTROL.test(sql))
				throw new Error("Transaction-control statements must use the executor's transaction()");
			return connection(async () => {
				assertUsable();
				assertNoForeignTransaction();
				return execute<TRow>(database, sql, values);
			});
		},
		async transaction(transactionOptions, operation) {
			assertOutsideTransaction();
			assertUsable();
			const begin =
				transactionOptions.behavior === "immediate"
					? "BEGIN IMMEDIATE"
					: transactionOptions.behavior === "deferred"
						? "BEGIN DEFERRED"
						: undefined;
			if (!begin)
				throw new TypeError('SQLite transaction behavior must be "immediate" or "deferred"');
			return connection(async () => {
				assertUsable();
				assertNoForeignTransaction();
				execute(database, begin, []);
				let active = true;
				let committing = false;
				let failure: { error: unknown } | undefined;
				/**
				 * Set once a check found the transaction gone. It is dead from then on: no further
				 * statement, COMMIT or ROLLBACK runs on the connection for it, even if the connection is
				 * in a transaction again later (that one is someone else's), and the connection is
				 * retired. Holds the error the caller gets.
				 */
				let ended: { error: unknown } | undefined;
				const end = (error: unknown) => {
					ended ??= { error };
					retire(ended.error);
					return ended.error;
				};
				/** One of the executor's own statements, inside the transaction. */
				const own = <TRow extends SqlRow>(sql: string, values: readonly SqlValue[]) => {
					if (ended) throw ended.error;
					// Other code may have run COMMIT or ROLLBACK on the connection; never run on in
					// autocommit, and never in a transaction someone else began after that.
					if (inTransaction() !== true) throw end(new SqliteTransactionEndedError());
					try {
						return execute<TRow>(database, sql, values);
					} catch (error) {
						// The statement failed and SQLite rolled the transaction back by itself (for
						// example after SQLITE_FULL, SQLITE_IOERR, SQLITE_NOMEM, SQLITE_BUSY,
						// SQLITE_INTERRUPT or a constraint with ON CONFLICT ROLLBACK): no other code ran
						// in between, so the caller gets SQLite's error.
						if (inTransaction() !== true) {
							markRetiringError(error);
							throw end(error);
						}
						throw error;
					}
				};
				const transaction: ParameterizedSqliteExecutor = {
					async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
						if (!active) throw new Error("The SQLite transaction has already finished");
						if (failure) throw failure.error;
						try {
							assertNotTransactionControl(sql);
							return own<TRow>(sql, values);
						} catch (error) {
							failure ??= { error };
							throw error;
						}
					},
					async transaction() {
						const error = new Error("Nested SQLite transactions are not supported");
						failure ??= { error };
						throw error;
					},
				};
				try {
					// bun names columns after the first step and needs no snapshot read; node:sqlite,
					// wrapped through this executor, counts them before it.
					own(SCHEMA_SNAPSHOT_SQL, []);
					const result = await openTransaction.run(database, () => operation(transaction));
					active = false;
					if (failure) throw failure.error;
					if (ended) throw ended.error;
					// A COMMIT here would commit whatever transaction the connection is in.
					if (inTransaction() !== true) throw end(new SqliteTransactionEndedError());
					committing = true;
					execute(database, "COMMIT", []);
					return result;
				} catch (error) {
					active = false;
					// Dead: nothing more runs for this transaction, ROLLBACK included.
					if (ended) throw ended.error;
					// The executor's own COMMIT threw and ended the transaction: it may or may not be
					// saved. No other code is shown to have touched the connection, and the caller
					// reconciles through this executor (the durable receipt), so it is not retired.
					if (committing && inTransaction() !== true)
						throw new SqliteCommitOutcomeUnknownError(error);
					// The operation failed and the transaction ended without any check seeing it: other
					// code ended it, so it is not Rolebook's to roll back. The operation's error is not
					// carried: it may be a signal that asked for a rollback that never happened as asked.
					if (inTransaction() !== true) throw end(new SqliteTransactionEndedError());
					// An ordinary failure, including a failed COMMIT (for example SQLITE_BUSY) that
					// leaves the transaction open: roll back the transaction Rolebook began. A failing
					// ROLLBACK must never replace the error that caused it.
					let rollbackError: { error: unknown } | undefined;
					try {
						execute(database, "ROLLBACK", []);
					} catch (caught) {
						rollbackError = { error: caught };
					}
					if (rollbackError || inTransaction() !== false) {
						const cleanup = new SqliteCleanupFailedError(error, rollbackError?.error);
						retire(cleanup);
						throw cleanup;
					}
					throw error;
				} finally {
					active = false;
				}
			});
		},
	};
	if (close)
		Object.assign(executor, {
			// Closes the connection also once the executor is retired: it is the executor's own, and
			// closing it is the only way to release it.
			async close() {
				assertOutsideTransaction();
				closing ??= connection(async () => close());
				await closing;
			},
		});
	registerCheckedLocalExecutor(executor);
	return Object.freeze(executor);
}

/**
 * The executor's own COMMIT failed and the connection is no longer in the transaction: whether it
 * was saved is unknown. Reconcile through the durable receipt before retrying.
 */
export class SqliteCommitOutcomeUnknownError extends Error {
	readonly code = "COMMIT_OUTCOME_UNKNOWN";
	constructor(cause: unknown) {
		super("SQLite commit outcome is unknown; reconcile the durable receipt before retrying", {
			cause,
		});
		this.name = "SqliteCommitOutcomeUnknownError";
	}
}

/**
 * Thrown when the executor finds its transaction gone before one of its own statements, before
 * its COMMIT, or when the operation fails: something else ran COMMIT or ROLLBACK on the
 * connection. The executor ran nothing further on the connection for that transaction, no
 * ROLLBACK either, and is retired. Statements it ran before a foreign COMMIT stay saved; after a
 * ROLLBACK nothing of the transaction is. Terminal: never retried, and it carries no `cause`, so no
 * error the operation threw (a routing answer or other signal that asked for a rollback) can be
 * read out of it.
 */
export class SqliteTransactionEndedError extends Error {
	readonly code = "SQLITE_TRANSACTION_ENDED" as const;

	constructor() {
		super(
			"The SQLite transaction was ended outside Rolebook (a COMMIT or ROLLBACK on the same connection); Rolebook ran nothing further on it, work before a foreign COMMIT may already be saved, and the executor is retired",
		);
		this.name = "SqliteTransactionEndedError";
	}
}

/**
 * The executor's ROLLBACK after a failed operation threw, or left the connection in a transaction.
 * The executor is retired. Terminal: never retried, and it has no `cause`. `originalError` is the
 * error the operation failed with, kept for diagnosis only: when it is a signal that asked for a
 * rollback (such as a routing answer), that rollback did not happen as asked, so the signal must
 * not be acted on. It is not enumerable, so generic walkers of an error's properties skip it.
 * `rollbackError` is the ROLLBACK's own error, if it threw.
 */
export class SqliteCleanupFailedError extends Error {
	readonly code = "SQLITE_CLEANUP_FAILED" as const;
	declare readonly originalError: unknown;
	declare readonly rollbackError: unknown;

	constructor(originalError: unknown, rollbackError?: unknown) {
		super(
			"The Rolebook operation failed (see originalError) and rolling its transaction back failed too; the connection may still be inside the transaction, and the executor is retired",
		);
		this.name = "SqliteCleanupFailedError";
		Object.defineProperties(this, {
			originalError: { value: originalError, enumerable: false },
			rollbackError: { value: rollbackError, enumerable: false },
		});
	}
}

/**
 * The executor is retired: a transaction of its connection ended outside Rolebook, SQLite rolled
 * it back by itself after one of the executor's statements, or its cleanup failed. It runs nothing
 * further, and neither does any other executor on the same connection. `cause` is the error that
 * retired it. Create a new executor on a new connection.
 */
export class SqliteExecutorRetiredError extends Error {
	readonly code = "SQLITE_EXECUTOR_RETIRED" as const;

	constructor(cause: unknown) {
		super(
			"This SQLite executor is retired and runs nothing further (its cause says why); create a new executor on a new connection",
			{ cause },
		);
		this.name = "SqliteExecutorRetiredError";
	}
}

/**
 * The connection is inside a transaction the executor did not begin, so the executor runs nothing
 * on it: neither a statement through `query()`, which would join that transaction, nor a new
 * transaction.
 */
export class SqliteForeignTransactionError extends TypeError {
	readonly code = "SQLITE_FOREIGN_TRANSACTION" as const;

	constructor() {
		super(
			"SQLite connection already has a transaction that Rolebook did not begin; only the executor may run statements on its connection",
		);
		this.name = "SqliteForeignTransactionError";
	}
}
