import { AsyncLocalStorage } from "node:async_hooks";
import { registerCheckedLocalExecutor } from "./executor-capability.js";
import {
	assertNotTransactionControl,
	leadingKeywordPattern,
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
	/**
	 * Refuse the application's own writes on this connection while one of the executor's
	 * transactions is open. Defaults to true when you pass a connection
	 * (`createBunSqliteExecutor(database)`), and to false when you pass a function that opens one
	 * only the executor holds.
	 *
	 * While the transaction is open the executor keeps `PRAGMA query_only` on, switching it off only
	 * around its own statements that do not start with SELECT, synchronously, and leaving it off when
	 * the transaction ends. A write made on the same connection between its statements (an insert,
	 * update, delete or schema change, including one through a statement prepared earlier and one
	 * inside a lifecycle callback that bypasses the transaction object it receives) fails with
	 * `SQLITE_READONLY` and is not saved, instead of joining a transaction Rolebook may roll back.
	 * Reads still work. Before each of its own writes and before COMMIT the executor checks that
	 * `query_only` is still on, and fails the operation if other code switched it off. A transaction
	 * does not start when `query_only` is already on, read-only operations included.
	 *
	 * Not caught: the application's own ROLLBACK followed by BEGIN; SAVEPOINT, ROLLBACK TO and
	 * RELEASE, which can undo part of Rolebook's work while the operation succeeds; `query_only`
	 * switched off, a write, and switched back on between two Rolebook statements; a writing
	 * statement the application is still stepping when it calls Rolebook (its rows are lost when
	 * Rolebook's COMMIT then fails with SQLITE_BUSY, as without the guard); and triggers or
	 * application SQL functions run by Rolebook's own writes, which share their fate. A connection
	 * of the executor's own avoids all of these. Set it to false to restore the unguarded behavior.
	 */
	readonly guardSharedConnection?: boolean;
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

/*
 * The shared-connection guard. `PRAGMA query_only` is per connection; while it is on, SQLite
 * refuses every statement that would write (SQLITE_READONLY) but still runs reads, COMMIT and
 * ROLLBACK. SQLite applies a flag pragma when the statement is prepared, and running a kept copy
 * again does not reliably re-apply it, so every switch prepares, runs and releases its own
 * statement. The guard never trusts a switch it has not read back where a wrong state would leave
 * the connection writable inside the transaction.
 */
const QUERY_ONLY_ON = "PRAGMA query_only = ON";
const QUERY_ONLY_OFF = "PRAGMA query_only = OFF";

/**
 * A statement whose first keyword is SELECT makes no direct change to the database, so it runs
 * with `query_only` still on and costs no switch. If one writes anyway (through an application SQL
 * function), SQLite refuses it: a wrong guess fails closed and never opens a window.
 */
let readStatement: RegExp | undefined;
function isReadStatement(sql: string): boolean {
	// Built on first use: sql.ts imports this module through the worker executor, so its helpers
	// are not initialized yet while this module loads.
	readStatement ??= leadingKeywordPattern(["SELECT"]);
	return readStatement.test(sql);
}

function queryOnly(database: BunSqliteDatabaseLike): boolean {
	const [setting] = execute<{ query_only?: unknown }>(database, "PRAGMA query_only", []).rows;
	// A missing or unreadable answer counts as on, the state that refuses to start.
	return Number(setting?.query_only) !== 0;
}

function switchQueryOnly(database: BunSqliteDatabaseLike, on: boolean): void {
	execute(database, on ? QUERY_ONLY_ON : QUERY_ONLY_OFF, []);
}

/**
 * Plain SQLITE_READONLY, the code `query_only` refuses a write with, in the shapes bun:sqlite
 * (`code` and `errno`), better-sqlite3 (`code`) and node:sqlite (`errcode`) report it. Extended
 * codes such as SQLITE_READONLY_DBMOVED (a moved or deleted database file) have other causes and
 * are never relabelled.
 */
function isReadonlyError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const { code, errno, errcode } = error as {
		readonly code?: unknown;
		readonly errno?: unknown;
		readonly errcode?: unknown;
	};
	return code === "SQLITE_READONLY" || errno === SQLITE_READONLY || errcode === SQLITE_READONLY;
}
const SQLITE_READONLY = 8;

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
 * Pass a function that opens a connection only the executor holds. A connection you also use
 * yourself is guarded by default: see `guardSharedConnection`.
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
	if (typeof source !== "function")
		return connectionExecutor(source, options, options.guardSharedConnection ?? true);
	const owned = source();
	try {
		return connectionExecutor(owned, options, options.guardSharedConnection ?? false, () =>
			owned.close(),
		);
	} catch (error) {
		owned.close();
		throw error;
	}
}

function connectionExecutor(
	database: BunSqliteDatabaseLike,
	options: BunSqliteExecutorOptions,
	guard: boolean,
	close?: () => void,
): ParameterizedSqliteExecutor {
	let queue = queues.get(database);
	if (!queue) {
		queue = connectionQueue();
		queues.set(database, queue);
	}
	const connection = queue;
	// Every transaction relies on this flag to roll back and to see a COMMIT or ROLLBACK by other
	// code. Without it (node:sqlite before Node 22.16.0 has no `isTransaction` to map) a failed
	// transaction would be left open on the connection; refuse the connection instead.
	if (typeof database.inTransaction !== "boolean")
		throw new TypeError(
			"The SQLite connection must report inTransaction as a boolean (on node:sqlite, map it from isTransaction, available from Node 22.16.0 and 24.0.0)",
		);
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
				// Never override a setting the application chose; it would be switched off at the end.
				if (guard && queryOnly(database))
					throw new SqliteSharedConnectionGuardError(QUERY_ONLY_SET);
				execute(database, begin, []);
				let active = true;
				let committing = false;
				let failure: { error: unknown } | undefined;
				/**
				 * Called synchronously, before any other code can run, when `query_only` may be off
				 * inside the open transaction: switch it on again, or else roll the transaction back,
				 * so an application write can never join it.
				 */
				const reengage = () => {
					try {
						switchQueryOnly(database, true);
					} catch (error) {
						try {
							if (database.inTransaction) execute(database, "ROLLBACK", []);
						} catch {
							// The guard error below says what happened; nothing else can be done here.
						}
						throw new SqliteSharedConnectionGuardError(
							database.inTransaction ? GUARD_LOST_OPEN : GUARD_LOST,
							{ cause: error },
						);
					}
				};
				/**
				 * Before each switch off: Rolebook's own writes always switch `query_only` back on, so
				 * finding it off means other code switched it off while application code could run,
				 * and its writes may since have joined this transaction. Checked before every own
				 * write, not only before COMMIT, because the next own write would switch it on again
				 * and hide that it was ever off.
				 */
				const assertGuardIntact = () => {
					if (!queryOnly(database)) throw new SqliteSharedConnectionGuardError(GUARD_TAMPERED);
				};
				/** One of the executor's own statements, inside the transaction. */
				const own = <TRow extends SqlRow>(sql: string, values: readonly SqlValue[]) => {
					// SQLite may end a transaction on its own after some errors, and anyone holding the
					// connection can COMMIT or ROLLBACK it; never run on in autocommit.
					if (!database.inTransaction) throw new SqliteTransactionEndedError();
					if (!guard || isReadStatement(sql)) return execute<TRow>(database, sql, values);
					assertGuardIntact();
					let result: SqlResult<TRow>;
					try {
						switchQueryOnly(database, false);
						result = execute<TRow>(database, sql, values);
					} catch (error) {
						reengage();
						throw error;
					}
					reengage();
					return result;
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
					if (guard) {
						switchQueryOnly(database, true);
						if (!queryOnly(database)) throw new SqliteSharedConnectionGuardError(GUARD_NOT_APPLIED);
					}
					// bun names columns after the first step and needs no snapshot read; node:sqlite,
					// wrapped through this executor, counts them before it.
					own(SCHEMA_SNAPSHOT_SQL, []);
					const result = await openTransaction.run(database, () => operation(transaction));
					active = false;
					if (failure) throw failure.error;
					if (!database.inTransaction) throw new SqliteTransactionEndedError();
					if (guard) {
						assertGuardIntact();
						switchQueryOnly(database, false);
						if (queryOnly(database)) throw new SqliteSharedConnectionGuardError(GUARD_NOT_RELEASED);
					}
					committing = true;
					execute(database, "COMMIT", []);
					return result;
				} catch (error) {
					active = false;
					if (committing && !database.inTransaction)
						throw new SqliteCommitOutcomeUnknownError(error);
					// A failed COMMIT (for example SQLITE_BUSY) leaves the transaction open. Roll back
					// with `query_only` on, so the connection is never writable inside a transaction
					// nobody will finish.
					if (database.inTransaction) {
						try {
							if (guard) switchQueryOnly(database, true);
						} catch {
							// ROLLBACK below still runs; it is allowed whichever way the switch went.
						}
						try {
							execute(database, "ROLLBACK", []);
						} catch {
							// The original error below is the one the caller needs.
						}
					}
					// The cleanup ROLLBACK failed: the connection is still inside the transaction, which
					// blocks every later transaction on it. Say so, and how to recover, with the
					// operation's error as `cause` (still visible to code that walks the chain).
					if (guard && database.inTransaction) {
						let readOnly = false;
						try {
							readOnly = queryOnly(database);
						} catch {
							// Unknown counts as writable: the message must not promise more than is known.
						}
						throw new SqliteSharedConnectionGuardError(
							readOnly ? ROLLBACK_FAILED_READ_ONLY : ROLLBACK_FAILED_OPEN,
							{ cause: error },
						);
					}
					if (guard && !database.inTransaction) {
						let released = false;
						try {
							switchQueryOnly(database, false);
							released = !queryOnly(database);
						} catch {
							// Reported below.
						}
						if (!released)
							throw new SqliteSharedConnectionGuardError(GUARD_STUCK, { cause: error });
					}
					// An application write on this connection that the guard refused, made inside the
					// operation (for example a lifecycle callback writing on the connection instead
					// of the transaction object it was given): say what to do instead.
					if (guard && failure?.error !== error && isReadonlyError(error))
						throw new SqliteSharedConnectionGuardError(APPLICATION_WRITE_REFUSED, {
							cause: error,
						});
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

/**
 * Thrown when the executor's transaction is no longer open before one of its own statements or
 * its COMMIT: something else ran COMMIT or ROLLBACK on the connection, or SQLite rolled the
 * transaction back on its own after an error. The executor runs nothing further. Statements it
 * ran before a foreign COMMIT stay saved; after a ROLLBACK nothing of the transaction is.
 */
export class SqliteTransactionEndedError extends Error {
	readonly code = "SQLITE_TRANSACTION_ENDED" as const;

	constructor() {
		super(
			"The SQLite transaction was ended outside Rolebook (a COMMIT or ROLLBACK on the same connection, or an automatic rollback); Rolebook ran no further statements, and work before a foreign COMMIT may already be saved",
		);
		this.name = "SqliteTransactionEndedError";
	}
}

const QUERY_ONLY_SET =
	"PRAGMA query_only is already on for this connection; Rolebook does not start a transaction that would change it. Switch it off, or create the executor with guardSharedConnection: false";
const GUARD_NOT_APPLIED =
	"PRAGMA query_only did not take effect on this connection; the driver's prepare() must compile a new statement on every call";
const GUARD_NOT_RELEASED =
	"PRAGMA query_only could not be switched off before COMMIT; the transaction was rolled back";
const GUARD_LOST =
	"PRAGMA query_only could not be switched back on inside the transaction; the transaction was rolled back";
const GUARD_LOST_OPEN =
	"PRAGMA query_only could not be switched back on inside the transaction, and ROLLBACK failed too; the connection is still in the transaction and may accept writes until it is rolled back";
const GUARD_STUCK =
	"PRAGMA query_only could not be switched off after the transaction ended; the connection stays read-only until the application runs PRAGMA query_only = OFF";
const GUARD_TAMPERED =
	"PRAGMA query_only was switched off on this connection by other code while a Rolebook transaction was open, so writes made in that time may have joined it; the transaction was rolled back, those writes included. Do not change query_only on a connection Rolebook shares";
const ROLLBACK_FAILED_READ_ONLY =
	"The Rolebook operation failed (see cause) and its ROLLBACK failed too; the connection is still inside the transaction and read-only, and no transaction can start on it until the application runs ROLLBACK and then PRAGMA query_only = OFF";
const ROLLBACK_FAILED_OPEN =
	"The Rolebook operation failed (see cause) and its ROLLBACK failed too; the connection is still inside the transaction and may accept writes until the application runs ROLLBACK and then PRAGMA query_only = OFF";
const APPLICATION_WRITE_REFUSED =
	"A write on the shared SQLite connection was refused while a Rolebook transaction was open, and the transaction was rolled back. Inside a callback, write through the transaction object it receives; elsewhere, wait for the Rolebook operation or use another connection";

/**
 * Thrown by the shared-connection guard (`guardSharedConnection`): `PRAGMA query_only` was already
 * on when a transaction was to start; the guard could not switch it as needed (the transaction is
 * rolled back, and if the setting could not be switched off afterwards the connection stays
 * read-only and the message says so); or the operation failed because a write on the connection
 * itself, not on the transaction object, was refused (`cause` holds SQLite's error).
 */
export class SqliteSharedConnectionGuardError extends Error {
	readonly code = "SQLITE_SHARED_CONNECTION_GUARD" as const;

	constructor(message: string, options?: { readonly cause?: unknown }) {
		super(message, options);
		this.name = "SqliteSharedConnectionGuardError";
	}
}
