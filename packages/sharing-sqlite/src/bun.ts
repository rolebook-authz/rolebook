import { AsyncLocalStorage } from "node:async_hooks";
import { registerCheckedLocalExecutor } from "./executor-capability.js";
import {
	assertNotTransactionControl,
	type ParameterizedSqliteExecutor,
	SCHEMA_SNAPSHOT_SQL,
	type SqlResult,
	type SqlRow,
	type SqlValue,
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
	const executor: ParameterizedSqliteExecutor = {
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			assertOutsideTransaction();
			if (closing) throw new Error("SQLite executor is closed");
			return connection(async () => execute<TRow>(database, sql, values));
		},
		async transaction(transactionOptions, operation) {
			assertOutsideTransaction();
			if (closing) throw new Error("SQLite executor is closed");
			const begin =
				transactionOptions.behavior === "immediate"
					? "BEGIN IMMEDIATE"
					: transactionOptions.behavior === "deferred"
						? "BEGIN DEFERRED"
						: undefined;
			if (!begin)
				throw new TypeError('SQLite transaction behavior must be "immediate" or "deferred"');
			return connection(async () => {
				if (database.inTransaction)
					throw new TypeError("SQLite connection already has a transaction");
				execute(database, begin, []);
				let active = true;
				let committing = false;
				let failure: { error: unknown } | undefined;
				const transaction: ParameterizedSqliteExecutor = {
					async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
						if (!active) throw new Error("The SQLite transaction has already finished");
						if (failure) throw failure.error;
						try {
							assertNotTransactionControl(sql);
							return execute<TRow>(database, sql, values);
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
					execute(database, SCHEMA_SNAPSHOT_SQL, []);
					const result = await openTransaction.run(database, () => operation(transaction));
					active = false;
					if (failure) throw failure.error;
					committing = true;
					execute(database, "COMMIT", []);
					return result;
				} catch (error) {
					active = false;
					if (committing && !database.inTransaction)
						throw new SqliteCommitOutcomeUnknownError(error);
					// A failed COMMIT (for example SQLITE_BUSY) leaves the transaction open. A failing
					// cleanup ROLLBACK must never replace the error that caused it.
					try {
						if (database.inTransaction) execute(database, "ROLLBACK", []);
					} catch {
						// The original error below is the one the caller needs.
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
			async close() {
				assertOutsideTransaction();
				closing ??= connection(async () => close());
				await closing;
			},
		});
	registerCheckedLocalExecutor(executor);
	return Object.freeze(executor);
}

export class SqliteCommitOutcomeUnknownError extends Error {
	readonly code = "COMMIT_OUTCOME_UNKNOWN";
	constructor(cause: unknown) {
		super("SQLite commit outcome is unknown; reconcile the durable receipt before retrying", {
			cause,
		});
		this.name = "SqliteCommitOutcomeUnknownError";
	}
}
