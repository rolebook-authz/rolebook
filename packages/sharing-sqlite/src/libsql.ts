import { AsyncLocalStorage } from "node:async_hooks";
import type { Client, InStatement, InValue, ResultSet } from "@libsql/client";
import {
	SqliteCleanupFailedError,
	SqliteCommitOutcomeUnknownError,
	SqliteExecutorRetiredError,
	SqliteExecutorSourceError,
	SqliteForeignTransactionError,
	SqliteTransactionEndedError,
	SqliteTransactionStateUnknownError,
} from "./bun.js";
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
import { boundStatement } from "./statement-input.js";

/*
 * A thin executor for @libsql/client (>=0.17.0 <0.18.0) on a local file-backed database, on a
 * client only it uses (rule 1): the application passes a function that creates the client, never a
 * client it also holds. `transaction()` begins with `client.transaction()`, which in 0.17.4 runs
 * BEGIN on the client's idle connection and, only if BEGIN succeeds, detaches that connection for
 * the transaction; inside it, the SDK's `closed` (which reads the detached connection's
 * transaction state) is the state read of every check. A bare `query()` runs BEGIN to COMMIT with
 * `client.execute()` on the idle connection. Neither rolls anything back when BEGIN is refused;
 * `client.batch()`, no longer used, would (its cleanup runs ROLLBACK whenever the idle connection
 * is in a transaction, including one it did not begin). Remote
 * clients (Turso, sqld) are refused: the server closes an idle interactive-transaction stream
 * after a short timeout, and the client's remote error, pragma, and lock behavior is untested.
 *
 * Local @libsql/client 0.17 detaches a connection per open transaction (`this.#db = null`) and
 * keeps a single idle handle on the client for top-level operations and the next BEGIN. When
 * `BEGIN` fails with `SQLITE_BUSY`, native libsql can leave that statement unfinalized on the
 * unused idle handle, causing subsequent commits on it to fail with `SQLITE_BUSY: cannot commit
 * transaction - SQL statements in progress`. Calling `client.reconnect()` retires only that idle
 * handle without touching any detached active transaction (Rolebook's or the host application's).
 *
 * The local client prepares each statement against the connection's cached schema and names the
 * result columns before the first step. When another connection has changed a table since, SQLite
 * re-prepares the statement during that step, but the names stay those of the old schema. Every
 * statement this executor runs is therefore prepared inside a read snapshot whose first statement
 * (SCHEMA_SNAPSHOT_SQL) already reloaded the schema.
 */

/**
 * Statements `query()` runs outside a transaction: they cannot run inside one (`VACUUM`,
 * `ATTACH`, `DETACH`, and pragmas such as `journal_mode`), and none returns rows named after a
 * table's columns. Transaction control (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`) is rejected
 * before reaching the driver; callers must use `executor.transaction()`.
 */
const RUNS_OUTSIDE_TRANSACTION = leadingKeywordPattern(["PRAGMA", "VACUUM", "ATTACH", "DETACH"]);

/**
 * Structured SQLite errors that prove `COMMIT` was refused before durability (for example deferred
 * foreign-key violations or lock conflicts) stay as their original errors even when the transaction
 * handle reports `closed === true`. I/O, corruption, protocol, or transport errors stay fail-closed
 * as `SqliteCommitOutcomeUnknownError`.
 */
const KNOWN_COMMIT_ROLLBACK_CODES = new Set([
	"SQLITE_BUSY",
	"SQLITE_LOCKED",
	"SQLITE_CONSTRAINT",
	"SQLITE_READONLY",
	"SQLITE_ERROR",
	"SQLITE_MISUSE",
]);

function isKnownCommitRollbackError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const candidate = error as { readonly code?: unknown; readonly rawCode?: unknown };
	if (typeof candidate.code !== "string" || typeof candidate.rawCode !== "number") return false;
	return (
		KNOWN_COMMIT_ROLLBACK_CODES.has(candidate.code) ||
		candidate.code.startsWith("SQLITE_CONSTRAINT_")
	);
}

/**
 * libSQL binds every JavaScript number as REAL. Integral numbers are sent as bigint so `LIMIT ?`
 * and INTEGER comparisons see integers.
 */
function argument(value: SqlValue): InValue {
	return typeof value === "number" && Number.isInteger(value) ? BigInt(value) : value;
}

function statement(sql: string, values: readonly SqlValue[]): InStatement {
	return { sql, args: values.map(argument) };
}

function result<TRow extends SqlRow>(resultSet: ResultSet | undefined): SqlResult<TRow> {
	if (!resultSet) throw new Error("libSQL returned no result for the statement");
	if (resultSet.columns.length === 0) return { rows: [], rowCount: resultSet.rowsAffected };
	const rows = resultSet.rows.map(
		(row) =>
			Object.fromEntries(resultSet.columns.map((column, index) => [column, row[index]])) as TRow,
	);
	return { rows, rowCount: rows.length };
}

const transactionContext = new AsyncLocalStorage<Client>();

/** Clients whose executor found other code ended its transaction, or whose cleanup is unconfirmed. */
const retired = new WeakMap<object, unknown>();

/** BEGIN refused because the connection is already in a transaction (SQLite's own message). */
function isNestedBegin(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"message" in error &&
		typeof error.message === "string" &&
		/cannot start a transaction within a transaction/i.test(error.message)
	);
}

/** ROLLBACK or COMMIT found no transaction: SQLite had already ended it. */
function isNoTransaction(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"message" in error &&
		typeof error.message === "string" &&
		/no transaction is active/i.test(error.message)
	);
}

function isBusy(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && "code" in error && error.code === "SQLITE_BUSY"
	);
}

type LibsqlTransaction = Awaited<ReturnType<Client["transaction"]>>;

export type OwnedLibsqlExecutor = ParameterizedSqliteExecutor & { close(): Promise<void> };

/**
 * Creates the executor on a libSQL client that only it uses. `open` is called once and must return
 * a newly created local client (`createClient({ url: "file:app.db" })`) that nothing else holds; a
 * function that returns a client the application also keeps breaks that rule, and the executor
 * cannot detect it. Passing a client object throws `SqliteExecutorSourceError`. `close()` lets the
 * calls already running finish, rejects queued and later calls with "libSQL executor is closed", and
 * closes the client.
 *
 * `transaction()` begins with `client.transaction()`; a bare `query()` runs BEGIN DEFERRED, the
 * schema read, the statement and COMMIT on the client's idle connection, one at a time with other
 * BEGINs. A BEGIN refused because the connection is already in a transaction (one the executor did
 * not begin) throws `SqliteForeignTransactionError` and retires the executor; a BEGIN refused for
 * another reason (for example `SQLITE_BUSY`) is thrown as it is. Inside `transaction()` the
 * executor reads the transaction's `closed` before each statement and before COMMIT, with the
 * bun:sqlite executor's rules: a transaction found ended throws `SqliteTransactionEndedError`, a
 * ROLLBACK that fails or leaves it open throws `SqliteCleanupFailedError`, an unreadable state
 * reports the error of the rule in force, and each retires the executor; SQLite's own rollback
 * after a failed statement does not. The idle connection exposes no transaction state, so inside a
 * bare `query()` no state is read: a failed ROLLBACK is `SqliteCleanupFailedError` unless SQLite
 * reports that no transaction is active (its own rollback), and a COMMIT that finds no transaction
 * after every statement succeeded throws `SqliteTransactionEndedError` and retires. A client whose
 * BEGIN does not hold across `execute()` calls (a pooled 0.18 client) is refused with a TypeError
 * before the first statement, and the executor retired. Statements that cannot run inside a
 * transaction (`PRAGMA`, `VACUUM`, `ATTACH`, `DETACH`) run with `client.execute()` and no check.
 * Values follow the same rules as bun:sqlite (`SqliteStatementInputError`).
 */
export function createLibsqlExecutor(open: () => Client): OwnedLibsqlExecutor {
	if (typeof open !== "function") {
		throw new SqliteExecutorSourceError(
			'createLibsqlExecutor no longer accepts a client object (removed in @rolebook/sharing-sqlite 2.0.0). Pass a function that creates a client only the executor uses: createLibsqlExecutor(() => createClient({ url: "file:app.db" })). A client shared with your application lets libSQL roll back your transaction when a Rolebook statement cannot begin; a function that returns a client your application also keeps breaks that rule and cannot be detected. Run your own statements on a second client, or through executor.query() and transaction().',
		);
	}
	const client: unknown = open();
	if (typeof client !== "object" || client === null)
		throw new SqliteExecutorSourceError(
			"The function passed to createLibsqlExecutor must return a newly created libSQL client",
		);
	const owned = client as Client;
	if (retired.has(owned)) throw new SqliteExecutorRetiredError(retired.get(owned));
	// Fail at creation, before any statement reaches a server the adapter's guarantees were never
	// verified against.
	const protocol: unknown = owned.protocol;
	if (protocol !== "file") {
		try {
			owned.close();
		} catch {
			// The refusal below is what the caller needs.
		}
		throw new TypeError(
			`createLibsqlExecutor requires a local libSQL client (protocol "file"); remote libSQL (protocol ${JSON.stringify(protocol)}) is not supported`,
		);
	}
	return libsqlExecutor(owned);
}

function libsqlExecutor(client: Client): OwnedLibsqlExecutor {
	const assertOutsideTransaction = () => {
		if (transactionContext.getStore() === client)
			throw new Error(
				"This libSQL client has a transaction open; use the callback transaction executor",
			);
	};
	let closing: Promise<void> | undefined;
	const running = new Set<Promise<unknown>>();
	const assertUsable = () => {
		if (closing) throw new Error("libSQL executor is closed");
		if (retired.has(client)) throw new SqliteExecutorRetiredError(retired.get(client));
	};
	/**
	 * The client's idle connection runs the bare query()'s BEGIN to COMMIT across awaits, and every
	 * client.transaction() BEGIN: one at a time, so neither finds the other's transaction open.
	 */
	let idle: Promise<unknown> = Promise.resolve();
	const onIdleConnection = <T>(work: () => Promise<T>): Promise<T> => {
		const next = idle.then(work, work);
		idle = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	};
	const retire = (error: unknown) => {
		if (!retired.has(client)) retired.set(client, error);
		return error;
	};
	const track = <T>(work: Promise<T>): Promise<T> => {
		running.add(work);
		void work.then(
			() => running.delete(work),
			() => running.delete(work),
		);
		return work;
	};
	let verified = false;
	/**
	 * Once, before the first statement: a bare query() needs the client's execute() calls to share
	 * one connection, so that its BEGIN holds until its COMMIT. @libsql/client 0.17 keeps one idle
	 * connection; 0.18 takes a pooled connection per call and rolls back what is open when it is given
	 * back, so the statement would run outside the transaction. COMMIT finding no transaction right
	 * after BEGIN shows such a client: it is refused, and the executor retired, before anything runs.
	 */
	const verifyClient = async () => {
		if (verified) return;
		try {
			await client.execute("BEGIN DEFERRED");
		} catch (error) {
			return refusedBegin(error);
		}
		try {
			await client.execute("COMMIT");
		} catch (error) {
			if (isNoTransaction(error))
				throw retire(
					new TypeError(
						"createLibsqlExecutor requires @libsql/client >=0.17.0 <0.18.0: this client does not keep a transaction across execute() calls",
					),
				);
			throw error;
		}
		verified = true;
	};
	const refusedBegin = async (error: unknown): Promise<never> => {
		// Another transaction is open on the client's connection: other code runs transaction
		// control on it (5d). Rolebook does not end it, and retires.
		if (isNestedBegin(error)) throw retire(new SqliteForeignTransactionError());
		// Local libSQL can retain a failed BEGIN statement after SQLITE_BUSY on the idle client
		// handle. Retire that unused idle connection; active transactions own detached handles,
		// no callback ran, and no transaction is being replayed.
		if (isBusy(error)) {
			try {
				await client.reconnect();
			} catch {
				/* Preserve the BEGIN failure. */
			}
		}
		throw error;
	};
	/** Begins through client.transaction(), which rolls nothing back when BEGIN is refused. */
	const begin = async (mode: "write" | "deferred"): Promise<LibsqlTransaction> => {
		// In 0.17.4, client.transaction() runs BEGIN and detaches the connection synchronously,
		// within the call: the call is made in turn with the other idle-connection work, and its
		// promise is awaited after that turn ends.
		let started: Promise<LibsqlTransaction> | undefined;
		await onIdleConnection(async () => {
			assertUsable();
			await verifyClient();
			started = client.transaction(mode);
			started.catch(() => undefined);
		});
		try {
			return await (started as Promise<LibsqlTransaction>);
		} catch (error) {
			return refusedBegin(error);
		}
	};
	/**
	 * A bare query(): BEGIN DEFERRED, the schema read, the statement and COMMIT on the client's idle
	 * connection, which keeps per-connection state (TEMP objects) as the client's own statements do.
	 * `client.execute("BEGIN DEFERRED")` rolls nothing back when BEGIN is refused. The idle connection
	 * exposes no transaction state, so the checks inside run on SQLite's answers instead: a ROLLBACK
	 * or COMMIT that finds no transaction shows that SQLite already ended it.
	 */
	const bareQuery = <TRow extends SqlRow>(sql: string, values: readonly SqlValue[]) =>
		onIdleConnection(async () => {
			assertUsable();
			await verifyClient();
			try {
				await client.execute("BEGIN DEFERRED");
			} catch (error) {
				return refusedBegin(error);
			}
			let resultSet: ResultSet;
			try {
				await client.execute(SCHEMA_SNAPSHOT_SQL);
				resultSet = await client.execute(statement(sql, values));
			} catch (error) {
				try {
					await client.execute("ROLLBACK");
				} catch (rollbackError) {
					// SQLite rolled back by itself as the statement failed (6c): its error stands.
					if (isNoTransaction(rollbackError)) throw error;
					throw retire(new SqliteCleanupFailedError(error, rollbackError));
				}
				throw error;
			}
			try {
				await client.execute("COMMIT");
			} catch (error) {
				try {
					await client.execute("ROLLBACK");
				} catch (rollbackError) {
					if (!isNoTransaction(rollbackError))
						throw retire(new SqliteCleanupFailedError(error, rollbackError));
					// Every statement succeeded, so SQLite did not roll back by itself: other code
					// ended the transaction before this COMMIT (5b), and the statements may have run
					// outside it.
					if (isNoTransaction(error)) throw retire(new SqliteTransactionEndedError(error));
					// The COMMIT ended the transaction: refused before durability, or unknown.
					if (isKnownCommitRollbackError(error)) throw error;
					throw new SqliteCommitOutcomeUnknownError(error);
				}
				// Still open after a failed COMMIT (for example SQLITE_BUSY): rolled back; retryable.
				throw error;
			}
			return result<TRow>(resultSet);
		});
	const run = async <T>(
		mode: "write" | "deferred",
		operation: (scoped: ParameterizedSqliteExecutor) => Promise<T>,
	): Promise<T> => {
		const transaction = await begin(mode);
		let active = true;
		let committing = false;
		let failure: { error: unknown } | undefined;
		/** Set once the transaction is gone; it is dead from then on (6b). */
		let ended: { error: unknown } | undefined;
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
		/** The state read: whether the transaction's connection is still in the transaction. */
		const readState = (): { readonly value: boolean } | { readonly readError: unknown } => {
			try {
				const closed: unknown = transaction.closed;
				if (typeof closed !== "boolean")
					return { readError: new TypeError("libSQL transaction.closed is not a boolean") };
				return { value: !closed };
			} catch (readError) {
				return { readError };
			}
		};
		const own = async <TRow extends SqlRow>(sql: string, values: readonly SqlValue[]) => {
			if (ended) throw ended.error;
			const before = readState();
			if ("readError" in before)
				throw end(new SqliteTransactionStateUnknownError(before.readError));
			if (!before.value) throw end(new SqliteTransactionEndedError());
			try {
				return result<TRow>(await transaction.execute(statement(sql, values)));
			} catch (error) {
				const after = readState();
				if ("readError" in after)
					throw end(new SqliteCleanupFailedError(error, undefined, after.readError));
				// The statement failed and SQLite rolled the transaction back by itself: the
				// transaction's connection is Rolebook's alone, so no other code ended it (6c).
				if (!after.value) throw die(error);
				throw error;
			}
		};
		const pending = new Set<Promise<unknown>>();
		const scoped: ParameterizedSqliteExecutor = {
			async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
				let bound: { readonly values: readonly SqlValue[] } | { readonly error: unknown };
				try {
					bound = { values: boundStatement(sql, values) };
				} catch (error) {
					bound = { error };
				}
				if (!active) throw new Error("The libSQL transaction has already finished");
				if (failure) throw failure.error;
				const query = (async () => {
					try {
						if ("error" in bound) throw bound.error;
						assertNotTransactionControl(sql);
						return await own<TRow>(sql, bound.values);
					} catch (error) {
						failure ??= { error };
						throw error;
					}
				})();
				pending.add(query);
				try {
					return await query;
				} finally {
					pending.delete(query);
				}
			},
			async transaction() {
				const error = new Error("Nested SQLite transactions are not supported");
				failure ??= { error };
				throw error;
			},
		};
		try {
			// The transaction owns a detached connection, whose cached schema may predate another
			// connection's change.
			await own(SCHEMA_SNAPSHOT_SQL, []);
			const value = await transactionContext.run(client, () => operation(scoped));
			active = false;
			await Promise.allSettled(pending);
			if (failure) throw failure.error;
			if (ended) throw ended.error;
			const beforeCommit = readState();
			if ("readError" in beforeCommit)
				throw end(new SqliteTransactionStateUnknownError(beforeCommit.readError));
			if (!beforeCommit.value) throw end(new SqliteTransactionEndedError());
			committing = true;
			await transaction.commit();
			return value;
		} catch (error) {
			active = false;
			await Promise.allSettled(pending);
			if (ended) throw ended.error;
			const state = readState();
			if (committing) {
				if ("readError" in state)
					throw end(new SqliteCommitOutcomeUnknownError(error, state.readError));
				// The COMMIT ended the transaction. A structured refusal before durability (deferred
				// foreign keys, a lock) is SQLite's own rollback; anything else may or may not be saved.
				if (!state.value) {
					if (isKnownCommitRollbackError(error)) throw error;
					throw new SqliteCommitOutcomeUnknownError(error);
				}
			} else if ("readError" in state) {
				throw end(new SqliteCleanupFailedError(error, undefined, state.readError));
			}
			if (!("readError" in state) && !state.value)
				throw end(new SqliteTransactionEndedError(error));
			// An ordinary failure, or a COMMIT that failed and left the transaction open: roll back
			// the transaction Rolebook began. A failing ROLLBACK must never replace the error that
			// caused it, and is never swallowed (6d).
			let rollbackError: { error: unknown } | undefined;
			try {
				await transaction.rollback();
			} catch (caught) {
				rollbackError = { error: caught };
			}
			const afterRollback = readState();
			if (rollbackError || "readError" in afterRollback || afterRollback.value) {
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
			// close() runs ROLLBACK while the connection is in a transaction: never on a dead one
			// (6b), whose connection may be in someone else's transaction by now.
			if (!ended) {
				try {
					transaction.close();
				} catch {
					// Nothing is left to recover, and the caller's error stands.
				}
			}
		}
	};
	const executor: OwnedLibsqlExecutor = {
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			// Read before any check, into the executor's own array (5g).
			const bound = boundStatement(sql, values);
			assertOutsideTransaction();
			assertUsable();
			assertNotTransactionControl(sql);
			if (RUNS_OUTSIDE_TRANSACTION.test(sql)) {
				return track(
					onIdleConnection(async () => {
						assertUsable();
						await verifyClient();
						return result<TRow>(await client.execute(statement(sql, bound)));
					}),
				);
			}
			// The schema read reloads a stale schema, so the statement is prepared against the
			// schema it then runs on.
			return track(bareQuery<TRow>(sql, bound));
		},
		async transaction(options, operation) {
			assertOutsideTransaction();
			assertUsable();
			const mode =
				options.behavior === "immediate"
					? "write"
					: options.behavior === "deferred"
						? "deferred"
						: undefined;
			if (!mode)
				throw new TypeError('SQLite transaction behavior must be "immediate" or "deferred"');
			return track(run(mode, operation));
		},
		async close() {
			assertOutsideTransaction();
			closing ??= (async () => {
				await Promise.allSettled(running);
				client.close();
			})();
			await closing;
		},
	};
	registerCheckedLocalExecutor(executor, "libsql");
	return Object.freeze(executor);
}
