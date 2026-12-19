import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { registerCheckedLocalExecutor } from "./executor-capability.js";
import {
	assertNotTransactionControl,
	type ParameterizedSqliteExecutor,
	SCHEMA_SNAPSHOT_SQL,
	type SqlResult,
	type SqlRow,
	type SqlValue,
	TRANSACTION_CONTROL,
} from "./sql.js";
import {
	type BoundSqlValue,
	boundStatement,
	SqliteStatementInputError,
} from "./statement-input.js";

export { SqliteStatementInputError };

/*
 * The path overload loads bun:sqlite on demand. A factory supplies a fresh connection
 * through this structural interface, which type-checks without bun-types.
 */

export interface BunSqliteStatementLike {
	readonly columnNames: readonly string[];
	all(...values: BoundSqlValue[]): unknown[];
	run(...values: BoundSqlValue[]): { readonly changes: number | bigint };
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
const openTransaction = new AsyncLocalStorage<ReadonlySet<BunSqliteDatabaseLike>>();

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
	values: readonly BoundSqlValue[],
): SqlResult<TRow> {
	const statement = database.prepare(sql);
	try {
		if (statement.columnNames.length > 0) {
			const rows = Reflect.apply(statement.all, statement, values) as TRow[];
			return { rows, rowCount: rows.length };
		}
		return {
			rows: [],
			rowCount: Number(
				(Reflect.apply(statement.run, statement, values) as { readonly changes: number | bigint })
					.changes,
			),
		};
	} finally {
		statement.finalize?.();
	}
}

export type OwnedDatabase = BunSqliteDatabaseLike & { close(): void };
export type OwnedExecutor = ParameterizedSqliteExecutor & { close(): Promise<void> };

/**
 * Options of the path form. A closed list: any other key throws `SqliteExecutorOptionsError`.
 * Nothing here changes the checks, the cleanup, or the form of the values Rolebook reads.
 */
export interface BunSqlitePathOptions {
	/**
	 * Create the database file when it does not exist. Defaults to true; with false a missing file
	 * fails at creation. Ignored for `":memory:"`.
	 */
	readonly create?: boolean;
}

const FACTORY_OPTIONS: ReadonlySet<string> = new Set(["enableForeignKeys", "allowBusyTimeout"]);
const PATH_OPTIONS: ReadonlySet<string> = new Set(["create"]);

/** Plain object or undefined, with only plain boolean values under the allowed keys. */
function checkedOptions<T extends object>(
	options: unknown,
	allowed: ReadonlySet<string>,
	form: string,
): T {
	if (options === undefined) return {} as T;
	if (
		typeof options !== "object" ||
		options === null ||
		Array.isArray(options) ||
		(Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)
	)
		throw new SqliteExecutorOptionsError(`${form} options must be a plain object`);
	const copy: Record<string, boolean> = {};
	for (const key of Reflect.ownKeys(options)) {
		if (typeof key !== "string" || !allowed.has(key))
			throw new SqliteExecutorOptionsError(
				`${form} does not accept the option ${String(key)}; accepted: ${[...allowed].join(", ")}`,
			);
		const descriptor = Object.getOwnPropertyDescriptor(options, key);
		// Read once from the descriptor: a getter is refused, never called.
		if (!descriptor || !("value" in descriptor))
			throw new SqliteExecutorOptionsError(`${form} option ${key} must be a plain value`);
		const value: unknown = descriptor.value;
		if (value === undefined) continue;
		if (typeof value !== "boolean")
			throw new SqliteExecutorOptionsError(`${form} option ${key} must be a boolean`);
		copy[key] = value;
	}
	return copy as T;
}

/**
 * Creates the executor on a connection only it holds, in one of two forms.
 *
 * Path form (bun:sqlite only): `createBunSqliteExecutor("app.db")`. Rolebook opens the file with
 * bun:sqlite, owns the connection and never hands it out. bun:sqlite is loaded only here, so the
 * factory form keeps working where it does not exist. A file database is switched to WAL; the
 * exact string `":memory:"` gives an in-memory database that only this executor reaches.
 *
 * Factory form (any driver with bun:sqlite's synchronous shape, such as better-sqlite3 or
 * node:sqlite behind a small wrapper): `createBunSqliteExecutor(() => open())`. The function must
 * open a new connection that nothing else holds. A factory that returns a handle the application
 * also keeps breaks that rule, and the executor cannot detect it.
 *
 * bun:sqlite is synchronous and one connection is one connection: the executor queues every
 * statement and transaction behind the transaction in progress, and fails fast instead of
 * deadlocking when code inside a transaction calls the outer executor. Open one executor per
 * concurrent writer you want; with several connections to one file, leave `PRAGMA busy_timeout`
 * at 0 in a single process, because a synchronous busy wait blocks the event loop that the lock
 * holder needs to finish. The adapter's busy retry waits asynchronously.
 *
 * Inside a transaction the executor checks before each of its statements and before COMMIT that
 * the connection is still in a transaction. Once the transaction is gone it runs nothing further
 * on it (no ROLLBACK either). If SQLite rolled it back by itself as one of the executor's own
 * statements failed, the caller gets that statement's error and the executor stays usable; if
 * other code ended it, began a transaction the executor did not begin, or the executor's own
 * ROLLBACK is unconfirmed, or the transaction state cannot be read, the executor retires: it and
 * all work queued on the connection then reject with `SqliteExecutorRetiredError`. Values are read
 * once into the executor's own array before any check: strings, numbers, bigints, booleans (bound
 * as the INTEGER 1 or 0), null and `Uint8Array`s only; anything else throws
 * `SqliteStatementInputError`. `close()` closes the
 * connection.
 */
export function createBunSqliteExecutor(
	path: string,
	options?: BunSqlitePathOptions,
): OwnedExecutor;
export function createBunSqliteExecutor(
	open: () => OwnedDatabase,
	options?: BunSqliteExecutorOptions,
): OwnedExecutor;
export function createBunSqliteExecutor(source: unknown, options?: unknown): OwnedExecutor {
	if (typeof source === "function") {
		const checked = checkedOptions<BunSqliteExecutorOptions>(
			options,
			FACTORY_OPTIONS,
			"createBunSqliteExecutor(factory)",
		);
		// A class, such as bun:sqlite's Database, opens nothing when called: it needs `new`, so name
		// that mistake instead of letting the engine's "class constructor" TypeError through.
		const text = Function.prototype.toString.call(source);
		if (/^class\b/.test(text)) throw new SqliteExecutorSourceError(constructorMessage(source));
		let owned: unknown;
		try {
			owned = source();
		} catch (error) {
			// A native constructor (node:sqlite's DatabaseSync) does not read as a class; only its own
			// refusal to run without `new` is named. Any other error of the factory is its own.
			if (text.includes("[native code]") && isConstructorCallError(error))
				throw new SqliteExecutorSourceError(constructorMessage(source));
			throw error;
		}
		if (
			owned !== null &&
			(typeof owned === "object" || typeof owned === "function") &&
			typeof (owned as { then?: unknown }).then === "function"
		) {
			// A refused factory can still deliver a fresh connection after this call returns.
			Promise.resolve(owned)
				.then((resolved: unknown) => {
					const database = resolved as OwnedDatabase | undefined;
					if (database && !queues.has(database) && !retired.has(database))
						return database.close?.();
				})
				.catch(() => undefined);
			throw new SqliteExecutorSourceError(
				"The factory passed to createBunSqliteExecutor must return the new connection synchronously. Remove async or await from the factory.",
			);
		}
		if (
			typeof owned !== "object" ||
			owned === null ||
			typeof (owned as { close?: unknown }).close !== "function"
		)
			throw new SqliteExecutorSourceError(
				"The factory passed to createBunSqliteExecutor must return a newly opened connection with close()",
			);
		const database = owned as OwnedDatabase;
		return ownedExecutor(database, checked);
	}
	if (typeof source === "string")
		return pathExecutor(
			source,
			checkedOptions<BunSqlitePathOptions>(options, PATH_OPTIONS, "createBunSqliteExecutor(path)"),
		);
	if (typeof source === "object" && source !== null) throw new SqliteExecutorSourceError();
	throw new SqliteExecutorSourceError(
		`createBunSqliteExecutor needs a file path or a function that opens a new connection, not ${source === null ? "null" : typeof source}. Pass a file path for bun:sqlite (createBunSqliteExecutor("app.db")) or a function that opens a new connection only the executor holds (createBunSqliteExecutor(() => open())).`,
	);
}

function constructorMessage(source: { readonly name?: unknown }): string {
	const name = typeof source.name === "string" && source.name ? source.name : "a class";
	return `createBunSqliteExecutor received ${name === "a class" ? name : `the class ${name}`}, which opens nothing without new. Pass a function that opens a new connection only the executor holds, for example createBunSqliteExecutor(() => new Database("app.db")), or a file path for bun:sqlite (createBunSqliteExecutor("app.db")).`;
}

/** The engine's refusal to call a constructor without `new` (V8, JavaScriptCore and Node's own). */
function isConstructorCallError(error: unknown): boolean {
	if (!(error instanceof TypeError)) return false;
	const code = (error as { code?: unknown }).code;
	if (code === "ERR_CONSTRUCT_CALL_REQUIRED" || code === "ERR_ILLEGAL_CONSTRUCTOR") return true;
	return /class constructor|without (?:\|new\||'new'|`new`)|^calling \S+ constructor without new is invalid$|^constructor \S+ requires 'new'$/i.test(
		error.message,
	);
}

function ownedExecutor(database: OwnedDatabase, options: BunSqliteExecutorOptions): OwnedExecutor {
	try {
		return connectionExecutor(database, options, () => database.close()) as OwnedExecutor;
	} catch (error) {
		// A retired connection is still held by the executor that retired; its close() releases it.
		if (!(error instanceof SqliteExecutorRetiredError)) {
			try {
				database.close();
			} catch (closeError) {
				// A busy error from close must never hide an unreadable state or invite a retry.
				if (retired.get(database) === error && error instanceof Error)
					Object.defineProperty(error, "closeError", { value: closeError });
				else throw closeError;
			}
		}
		throw error;
	}
}

/** Control characters, including NUL, which would cut the name short in SQLite's C API. */
// oxlint-disable-next-line no-control-regex -- a path must not hold C0 controls or DEL.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
/** A URI scheme of two or more characters; a one-letter prefix is a Windows drive. */
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:/;

/**
 * A local file path or exactly `":memory:"`. bun:sqlite opens an empty, missing, whitespace-only
 * or whitespace-padded `:memory:` name as an in-memory database and reads a lowercase `file:` name
 * as a URI (`file::memory:` and `file:x?mode=memory` are in memory), so none of them reaches it;
 * leading or trailing whitespace, any other scheme-like prefix, a network path, a control
 * character, or another name starting with `:` is refused too.
 */
function checkedPath(path: unknown): string {
	if (typeof path !== "string")
		throw new SqliteDatabasePathError(
			"The database path must be a string with at least one character that is not whitespace",
		);
	if (path === ":memory:") return path;
	if (path.trim().length === 0)
		throw new SqliteDatabasePathError(
			'The database path must have at least one character that is not whitespace; bun:sqlite opens an empty name in memory. Pass ":memory:" for an in-memory database',
		);
	// bun:sqlite opens " :memory: " in memory too; a file name never needs them.
	if (path.trim() !== path)
		throw new SqliteDatabasePathError("The database path must not start or end with whitespace");
	if (CONTROL_CHARACTER.test(path))
		throw new SqliteDatabasePathError("The database path must not contain control characters");
	if (URI_SCHEME.test(path))
		throw new SqliteDatabasePathError(
			"The database path must be a local file path, not a URI such as file:. Prefix a relative file name that contains a colon with ./ (for example ./db:prod.sqlite)",
		);
	if (path.startsWith("//") || path.startsWith("\\\\"))
		throw new SqliteDatabasePathError(
			"The database path must be a local file path, not a network path",
		);
	if (path.startsWith(":"))
		throw new SqliteDatabasePathError(
			'Only the exact string ":memory:" names an in-memory database; prefix a file name starting with ":" with ./',
		);
	return path;
}

interface BunSqliteModule {
	readonly Database: new (
		filename: string,
		options?: { readonly readwrite?: boolean; readonly create?: boolean },
	) => OwnedDatabase;
}

/** Loads bun:sqlite only when the path form is used; the factory form never touches it. */
function loadBunSqlite(): BunSqliteModule {
	try {
		const module = createRequire(import.meta.url)("bun:sqlite") as BunSqliteModule;
		if (typeof module?.Database === "function") return module;
	} catch (error) {
		throw new BunSqliteUnavailableError(error);
	}
	throw new BunSqliteUnavailableError(undefined);
}

function pathExecutor(source: unknown, options: BunSqlitePathOptions): OwnedExecutor {
	const path = checkedPath(source);
	const { Database } = loadBunSqlite();
	const memory = path === ":memory:";
	const database = memory
		? new Database(path)
		: new Database(path, { readwrite: true, create: options.create ?? true });
	try {
		// The adapter refuses a file database outside WAL, and only Rolebook holds this connection.
		if (!memory) execute(database, "PRAGMA journal_mode = WAL", []);
		// Durable commits, which protected writes require: a SQLite built with a different
		// DEFAULT_WAL_SYNCHRONOUS (Bun's is NORMAL) lowers the setting on entering WAL.
		execute(database, "PRAGMA synchronous = FULL", []);
	} catch (error) {
		database.close();
		throw error;
	}
	return ownedExecutor(database, {});
}

function connectionExecutor(
	database: BunSqliteDatabaseLike,
	options: BunSqliteExecutorOptions,
	close?: () => void,
): ParameterizedSqliteExecutor {
	/**
	 * Every read of the transaction flag goes through here, read afresh at every check: other code,
	 * or SQLite itself, may have ended the transaction. A read that throws (a closed connection, a
	 * faulty wrapper) leaves the state unknown (6h): the caller decides what to report, and the
	 * executor retires and sends nothing further.
	 */
	const readState = ():
		| { readonly value: boolean }
		| { readonly readError: unknown; readonly invalid?: boolean } => {
		// Another executor may have retired this object while the callback was suspended.
		// Check before initialization, scoped statements, COMMIT and failure cleanup.
		if (retired.has(database)) throw new SqliteExecutorRetiredError(retired.get(database));
		try {
			const value: unknown = database.inTransaction;
			if (typeof value !== "boolean")
				return {
					invalid: true,
					readError: new TypeError(
						"The SQLite connection must report inTransaction as a boolean (on node:sqlite, map it from isTransaction, available from Node 22.16.0 and 24.0.0)",
					),
				};
			return { value };
		} catch (readError) {
			return { readError };
		}
	};
	// Every check below reads this flag: it is how the executor sees a COMMIT or ROLLBACK by other
	// code or by SQLite itself. Without it (node:sqlite before Node 22.16.0 has no `isTransaction` to
	// map) refuse the connection before running anything on it.
	const initial = readState();
	if ("readError" in initial) {
		// Keep the factory's TypeError for an unsupported driver (5a).
		const error = initial.invalid
			? initial.readError
			: new SqliteTransactionStateUnknownError(initial.readError);
		retired.set(database, error);
		throw error;
	}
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
		if (openTransaction.getStore()?.has(database)) {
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
	/**
	 * When the executor is retired (6g): on proof that other code ran transaction control on the
	 * connection (a transaction ended outside Rolebook, or one it did not begin), when its own
	 * cleanup is unconfirmed, and when the transaction state cannot be read. Never for SQLite's own
	 * rollback, nor for a COMMIT whose outcome is unknown while the state is readable. It follows
	 * the connection object: every executor on it is retired.
	 */
	const retire = (error: unknown) => {
		if (!retired.has(database)) retired.set(database, error);
		return error;
	};
	/**
	 * A transaction the executor did not begin: never run in it, never end it. It proves that other
	 * code runs transaction control on the connection, so the executor is retired.
	 */
	const assertNoForeignTransaction = () => {
		const state = readState();
		if ("readError" in state) throw retire(new SqliteTransactionStateUnknownError(state.readError));
		if (state.value !== false) throw retire(new SqliteForeignTransactionError());
	};
	const executor: ParameterizedSqliteExecutor = {
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			// Read before any check, into the executor's own array (5g).
			const bound = boundStatement(sql, values);
			assertOutsideTransaction();
			assertUsable();
			// Transactions belong to transaction(); a BEGIN here would leave one open that no
			// check of the executor's knows about, and a COMMIT or ROLLBACK would end someone else's.
			if (TRANSACTION_CONTROL.test(sql))
				throw new Error("Transaction-control statements must use the executor's transaction()");
			return connection(async () => {
				assertUsable();
				assertNoForeignTransaction();
				return execute<TRow>(database, sql, bound);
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
				 * Set once the transaction is gone. It is dead from then on: no further statement,
				 * COMMIT or ROLLBACK runs on the connection for it, even if the connection is in a
				 * transaction again later (that one is someone else's). Holds the error the caller gets.
				 */
				let ended: { error: unknown } | undefined;
				/**
				 * Other code ended the transaction, or its state cannot be read: dead, and the executor
				 * is retired.
				 */
				const end = (error: unknown) => {
					ended ??= { error };
					retire(ended.error);
					return ended.error;
				};
				/** SQLite rolled back by itself as Rolebook's own statement failed: dead, not retired. */
				const die = (error: unknown) => {
					ended ??= { error };
					return ended.error;
				};
				/** One of the executor's own statements, inside the transaction, on its own values. */
				const own = <TRow extends SqlRow>(sql: string, values: readonly BoundSqlValue[]) => {
					if (ended) throw ended.error;
					// Other code may have run COMMIT or ROLLBACK on the connection; never run on in
					// autocommit, and never in a transaction someone else began after that.
					const before = readState();
					if ("readError" in before)
						throw end(new SqliteTransactionStateUnknownError(before.readError));
					if (before.value !== true) throw end(new SqliteTransactionEndedError());
					try {
						return execute<TRow>(database, sql, values);
					} catch (error) {
						const after = readState();
						// Unreadable after a failing statement (6h): whether SQLite rolled back is unknown, so
						// the cleanup cannot be confirmed, and the executor retires.
						if ("readError" in after)
							throw end(new SqliteCleanupFailedError(error, undefined, after.readError));
						// The statement failed and SQLite rolled the transaction back by itself (for
						// example after SQLITE_FULL, SQLITE_IOERR, SQLITE_NOMEM or SQLITE_INTERRUPT,
						// which may roll it back, or a constraint with ON CONFLICT ROLLBACK): it was in a
						// transaction just before, nothing was awaited in between, and no other code ran.
						// The transaction is dead and the caller gets SQLite's error; the executor stays
						// usable.
						if (after.value !== true) throw die(error);
						throw error;
					}
				};
				const transaction: ParameterizedSqliteExecutor = {
					async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
						// Read before any check, into the executor's own array (5g): no caller code runs
						// between the checks below and the statement.
						let bound: { readonly values: readonly BoundSqlValue[] } | { readonly error: unknown };
						try {
							bound = { values: boundStatement(sql, values) };
						} catch (error) {
							bound = { error };
						}
						if (!active) throw new Error("The SQLite transaction has already finished");
						if (failure) throw failure.error;
						try {
							if ("error" in bound) throw bound.error;
							assertNotTransactionControl(sql);
							return own<TRow>(sql, bound.values);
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
					const ancestors = new Set(openTransaction.getStore()).add(database);
					const result = await openTransaction.run(ancestors, () => operation(transaction));
					active = false;
					if (failure) throw failure.error;
					if (ended) throw ended.error;
					// A COMMIT here would commit whatever transaction the connection is in.
					const beforeCommit = readState();
					if ("readError" in beforeCommit)
						throw end(new SqliteTransactionStateUnknownError(beforeCommit.readError));
					if (beforeCommit.value !== true) throw end(new SqliteTransactionEndedError());
					committing = true;
					execute(database, "COMMIT", []);
					return result;
				} catch (error) {
					active = false;
					// Dead: nothing more runs for this transaction, ROLLBACK included.
					if (ended) throw ended.error;
					const state = readState();
					if (committing) {
						// The executor's own COMMIT threw. With the state unreadable, whether it was saved
						// and whether the connection is still in the transaction are both unknown: the
						// outcome is unknown and the executor retires (the one retired unknown outcome).
						if ("readError" in state)
							throw end(new SqliteCommitOutcomeUnknownError(error, state.readError));
						// It ended the transaction: it may or may not be saved. No other code is shown to
						// have touched the connection, and the caller reconciles through this executor
						// (the durable receipt), so it is not retired.
						if (state.value !== true) throw new SqliteCommitOutcomeUnknownError(error);
					} else if ("readError" in state) {
						// Unreadable during cleanup (6h): the transaction may still be open, and a ROLLBACK
						// would end whatever transaction the connection is in.
						throw end(new SqliteCleanupFailedError(error, undefined, state.readError));
					}
					// The operation failed and the transaction ended without any check seeing it: other
					// code ended it, so it is not Rolebook's to roll back. The operation's error is kept
					// only in originalError, never as cause: it may be a signal that asked for a rollback
					// that never happened as asked.
					if (!("readError" in state) && state.value !== true)
						throw end(new SqliteTransactionEndedError(error));
					// An ordinary failure, including a failed COMMIT (for example SQLITE_BUSY) that
					// leaves the transaction open: roll back the transaction Rolebook began. A failing
					// ROLLBACK must never replace the error that caused it.
					let rollbackError: { error: unknown } | undefined;
					try {
						execute(database, "ROLLBACK", []);
					} catch (caught) {
						rollbackError = { error: caught };
					}
					const afterRollback = readState();
					if (rollbackError || "readError" in afterRollback || afterRollback.value !== false) {
						throw end(
							new SqliteCleanupFailedError(
								error,
								rollbackError?.error,
								"readError" in afterRollback ? afterRollback.readError : undefined,
							),
						);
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
 * The write may have committed. Check its durable receipt or verify its effect before retrying.
 * A failed COMMIT leaves its error in `cause`. If the transaction has ended, the executor stays
 * usable. If reading the state failed, `readError` holds that failure and the executor retires.
 * When a worker disappears during COMMIT or a standalone query, or reports an unexpected open
 * transaction after COMMIT returns, the pool discards it and `cause` is a QueryUnavailableError.
 */
export class SqliteCommitOutcomeUnknownError extends Error {
	readonly code = "COMMIT_OUTCOME_UNKNOWN";
	declare readonly readError: unknown;

	constructor(cause: unknown, readError?: unknown) {
		super("SQLite commit outcome is unknown; reconcile the durable receipt before retrying", {
			cause,
		});
		this.name = "SqliteCommitOutcomeUnknownError";
		Object.defineProperty(this, "readError", { value: readError, enumerable: false });
	}
}

/**
 * Reading the connection's transaction state failed (a throw, or a non-boolean after creation) when the
 * executor was created, when a call began, before one of its own statements, immediately after a
 * successful libSQL statement, or before its COMMIT,
 * so whether the connection is in a transaction is unknown. The executor sent nothing further, no
 * ROLLBACK or COMMIT either, and is retired. Terminal: never retried, and it has no `cause`.
 * `readError` (not enumerable) is the read's error. An unreadable state after a statement or the
 * operation failed is reported as `SqliteCleanupFailedError`, and after the executor's own COMMIT
 * threw as `SqliteCommitOutcomeUnknownError`, each with the same `readError`.
 */
export class SqliteTransactionStateUnknownError extends Error {
	readonly code = "SQLITE_TRANSACTION_STATE_UNKNOWN" as const;
	declare readonly readError: unknown;
	/** If creation failed and the attempt to close the connection also failed. */
	declare readonly closeError?: unknown;

	constructor(readError: unknown) {
		super(
			"The SQLite connection's transaction state could not be read (see readError); Rolebook sent nothing further on it, and the executor is retired",
		);
		this.name = "SqliteTransactionStateUnknownError";
		Object.defineProperty(this, "readError", { value: readError, enumerable: false });
	}
}

/**
 * Thrown when the executor finds its transaction gone before one of its own statements, before
 * its COMMIT, or when the operation fails: something else ran COMMIT or ROLLBACK on the
 * connection. The executor ran nothing further on the connection for that transaction, no
 * ROLLBACK either, and is retired. Statements it ran before a foreign COMMIT stay saved; after a
 * ROLLBACK nothing of the transaction is. Terminal: never retried. It carries no `cause`: the
 * operation's error, when there was one, is in the non-enumerable `originalError`, so no retry or
 * error walker reads a signal that asked for a rollback (a routing answer, say) out of it.
 */
export class SqliteTransactionEndedError extends Error {
	readonly code = "SQLITE_TRANSACTION_ENDED" as const;
	declare readonly originalError: unknown;

	constructor(originalError?: unknown) {
		super(
			"The SQLite transaction was ended outside Rolebook (a COMMIT or ROLLBACK on the same connection); Rolebook ran nothing further on it, work before a foreign COMMIT may already be saved, and the executor is retired",
		);
		this.name = "SqliteTransactionEndedError";
		Object.defineProperty(this, "originalError", { value: originalError, enumerable: false });
	}
}

/**
 * The executor could not confirm cleanup and retired the affected connection. A worker pool can
 * replace that worker after it exits. This error is terminal, is never retried, and has
 * no `cause`. Thrown when its ROLLBACK after a failed operation threw (`rollbackError`) or left the
 * connection in a transaction, and when the transaction state could not be read after one of its
 * own statements failed, before that ROLLBACK, or after it (`readError`): then whether the
 * transaction is still open is unknown, and no ROLLBACK is sent, since it would end whatever
 * transaction the connection is in. `originalError` is the error the statement or operation failed
 * with, kept for diagnosis only: when it is a signal that asked for a rollback (such as a routing
 * answer), that rollback did not happen as asked, so the signal must not be acted on. None of the
 * three is enumerable, so generic walkers of an error's properties skip them.
 */
export class SqliteCleanupFailedError extends Error {
	readonly code = "SQLITE_CLEANUP_FAILED" as const;
	declare readonly originalError: unknown;
	declare readonly rollbackError: unknown;
	declare readonly readError: unknown;

	constructor(originalError: unknown, rollbackError?: unknown, readError?: unknown) {
		super(
			"Rolebook could not confirm cleanup after the operation failed (see originalError). The affected connection is retired and may still hold a transaction",
		);
		this.name = "SqliteCleanupFailedError";
		Object.defineProperties(this, {
			originalError: { value: originalError, enumerable: false },
			rollbackError: { value: rollbackError, enumerable: false },
			readError: { value: readError, enumerable: false },
		});
	}
}

/**
 * The executor is retired: a transaction of its connection ended outside Rolebook, the connection
 * was in a transaction Rolebook did not begin, its cleanup is unconfirmed, or the transaction state
 * could not be read. It runs nothing further, and neither does any other executor on the same
 * connection, nor a new executor given that connection. Terminal: never retried, and it has no
 * `cause`; `retiredBy` (not enumerable) is the error that retired it. Create a new executor on a
 * new connection.
 */
export class SqliteExecutorRetiredError extends Error {
	readonly code = "SQLITE_EXECUTOR_RETIRED" as const;
	declare readonly retiredBy: unknown;

	constructor(retiredBy: unknown) {
		super(
			"This SQLite executor is retired and runs nothing further (retiredBy says why); create a new executor on a new connection",
		);
		this.name = "SqliteExecutorRetiredError";
		Object.defineProperty(this, "retiredBy", { value: retiredBy, enumerable: false });
	}
}

/**
 * `createBunSqliteExecutor` no longer accepts a connection object, or the factory returned
 * something that is not a connection. Pass a path (bun:sqlite) or a function that opens a new
 * connection only the executor holds.
 */
export class SqliteExecutorSourceError extends TypeError {
	readonly code = "SQLITE_EXECUTOR_SOURCE" as const;

	constructor(
		message = 'createBunSqliteExecutor no longer accepts a connection object (removed in @rolebook/sharing-sqlite 2.0.0). Pass a file path for bun:sqlite (createBunSqliteExecutor("app.db")) or a function that opens a new connection only the executor holds (createBunSqliteExecutor(() => open())). Only Rolebook\'s executor may run statements on its connection; a factory that returns a handle your application also keeps breaks that rule and cannot be detected. Run your own statements through executor.query() or transaction(), or on a second connection.',
	) {
		super(message);
		this.name = "SqliteExecutorSourceError";
	}
}

/** The path form's database path is missing, empty, not a string, or not a local file path. */
export class SqliteDatabasePathError extends TypeError {
	readonly code = "SQLITE_DATABASE_PATH" as const;

	constructor(message: string) {
		super(message);
		this.name = "SqliteDatabasePathError";
	}
}

/** An option outside the form's closed list, or a value of the wrong type. */
export class SqliteExecutorOptionsError extends TypeError {
	readonly code = "SQLITE_EXECUTOR_OPTIONS" as const;

	constructor(message: string) {
		super(message);
		this.name = "SqliteExecutorOptionsError";
	}
}

/** The path form needs bun:sqlite, which this runtime does not provide. `cause` is the load error. */
export class BunSqliteUnavailableError extends Error {
	readonly code = "BUN_SQLITE_UNAVAILABLE" as const;

	constructor(cause: unknown) {
		super(
			"The path form of createBunSqliteExecutor needs bun:sqlite, which this runtime does not provide; use the factory form with your driver",
			{ cause },
		);
		this.name = "BunSqliteUnavailableError";
	}
}

/**
 * The connection is inside a transaction the executor did not begin, so the executor runs nothing
 * on it: neither a statement through `query()`, which would join that transaction, nor a new
 * transaction. Rolebook does not end that transaction. It proves other code runs transaction
 * control on the connection, so the executor retires: later work gets `SqliteExecutorRetiredError`.
 */
export class SqliteForeignTransactionError extends TypeError {
	readonly code = "SQLITE_FOREIGN_TRANSACTION" as const;

	constructor() {
		super(
			"SQLite connection already has a transaction that Rolebook did not begin; only the executor may run statements on its connection, and the executor is retired",
		);
		this.name = "SqliteForeignTransactionError";
	}
}
