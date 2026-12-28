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
import { assertLibsqlFile, registerCheckedLocalExecutor } from "./executor-capability.js";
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
 * keeps a single idle handle on the client for top-level operations and the next BEGIN. When a
 * statement on that handle fails with `SQLITE_BUSY` (a BEGIN, a bare query's statement or COMMIT),
 * native libsql can leave it unfinalized there, causing subsequent commits on it to fail with
 * `SQLITE_BUSY: cannot commit transaction - SQL statements in progress`. Calling
 * `client.reconnect()` replaces only that idle handle without touching any detached active
 * transaction (Rolebook's or the host application's).
 *
 * The local client prepares each statement against the connection's cached schema and names the
 * result columns before the first step. When another connection has changed a table since, SQLite
 * re-prepares the statement during that step, but the names stay those of the old schema. Every
 * statement this executor runs is therefore prepared inside a read snapshot whose first statement
 * (SCHEMA_SNAPSHOT_SQL) already reloaded the schema.
 */

/**
 * Bare query() sends these statements directly, without a snapshot transaction.
 * Some, such as VACUUM, require autocommit. A scoped query stays on its transaction.
 * Transaction control (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`) is rejected
 * before reaching the driver; callers must use `executor.transaction()`.
 */
const RUNS_OUTSIDE_TRANSACTION = leadingKeywordPattern(["PRAGMA", "VACUUM", "ATTACH", "DETACH"]);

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

const transactionContext = new AsyncLocalStorage<ReadonlySet<Client>>();

/** Clients whose executor found other code ended its transaction, or whose cleanup is unconfirmed. */
const retired = new WeakMap<object, unknown>();

/**
 * Whether what the driver rejected with passes `test`. A value that throws when it is read does not,
 * so looking at a rejection never replaces it.
 */
function driverErrorIs(error: unknown, test: (candidate: object) => boolean): boolean {
	if (typeof error !== "object" || error === null) return false;
	try {
		return test(error);
	} catch {
		return false;
	}
}

function messageMatches(error: unknown, pattern: RegExp): boolean {
	return driverErrorIs(error, (candidate) => {
		const { message } = candidate as { readonly message?: unknown };
		return typeof message === "string" && pattern.test(message);
	});
}

/** BEGIN refused because the connection is already in a transaction (SQLite's own message). */
function isNestedBegin(error: unknown): boolean {
	return messageMatches(error, /cannot start a transaction within a transaction/i);
}

/** ROLLBACK or COMMIT found no transaction: SQLite had already ended it. */
function isNoTransaction(error: unknown): boolean {
	return messageMatches(error, /no transaction is active/i);
}

function isBusy(error: unknown): boolean {
	return driverErrorIs(
		error,
		(candidate) => (candidate as { readonly code?: unknown }).code === "SQLITE_BUSY",
	);
}

function isStateUnknown(error: unknown): error is SqliteTransactionStateUnknownError {
	return driverErrorIs(
		error,
		(candidate) => candidate instanceof SqliteTransactionStateUnknownError,
	);
}

type LibsqlTransaction = Awaited<ReturnType<Client["transaction"]>>;

export type OwnedLibsqlExecutor = ParameterizedSqliteExecutor & {
	close(): Promise<void>;
};

/**
 * Creates the executor on a libSQL client that only it uses. `open` is called once and must return
 * a newly created local client (`createClient({ url: "file:app.db" })`) that nothing else holds; a
 * function that returns a client the application also keeps breaks that rule, and the executor
 * cannot detect it. Passing a client object throws `SqliteExecutorSourceError`. `close()` lets the
 * calls already running finish, rejects queued and later calls with "libSQL executor is closed", and
 * closes the client. First use rejects an in-memory main database and retires the executor.
 *
 * `transaction()` begins with `client.transaction()`; a bare `query()` runs BEGIN DEFERRED, the
 * schema read, the statement and COMMIT on the client's idle connection, one at a time with other
 * BEGINs. A BEGIN refused because the connection is already in a transaction (one the executor did
 * not begin) throws `SqliteForeignTransactionError` and retires the executor; a BEGIN refused for
 * another reason (for example `SQLITE_BUSY`) is thrown as it is. After `SQLITE_BUSY` on the idle
 * connection the executor replaces it with `client.reconnect()` before throwing; a replacement that
 * throws is `SqliteCleanupFailedError` and retires the executor. Inside `transaction()` the
 * executor reads the transaction's `closed` before and after each statement and before COMMIT, with the
 * bun:sqlite executor's rules: a transaction found ended throws `SqliteTransactionEndedError`, a
 * ROLLBACK that fails or leaves it open throws `SqliteCleanupFailedError`, an unreadable state
 * reports the error of the rule in force, and each retires the executor; SQLite's own rollback
 * after a failed statement does not. The idle connection exposes no transaction state, so inside a
 * bare `query()` no state is read: a failed ROLLBACK is `SqliteCleanupFailedError` unless SQLite
 * reports that no transaction is active (its own rollback), and a COMMIT that finds no transaction
 * after every statement succeeded throws `SqliteTransactionEndedError` and retires; a COMMIT that
 * fails otherwise and leaves no transaction throws `SqliteCommitOutcomeUnknownError`. A client whose
 * BEGIN does not hold across `execute()` calls (a pooled 0.18 client) is refused with a TypeError
 * before the first statement, and the executor retired. Bare queries starting with
 * `PRAGMA`, `VACUUM`, `ATTACH` or `DETACH` use `client.execute()` without a transaction.
 * Values follow the same rules as bun:sqlite (`SqliteStatementInputError`).
 */
export function createLibsqlExecutor(open: () => Client): OwnedLibsqlExecutor {
	if (typeof open !== "function") {
		throw new SqliteExecutorSourceError(
			'createLibsqlExecutor no longer accepts a client object (removed in @rolebook/sharing-sqlite 2.0.0). Pass a function that creates a client only the executor uses: createLibsqlExecutor(() => createClient({ url: "file:app.db" })). A client shared with your application lets libSQL roll back your transaction when a Rolebook statement cannot begin; a function that returns a client your application also keeps breaks that rule and cannot be detected. Run your own statements on a second client, or through executor.query() and transaction().',
		);
	}
	const client: unknown = open();
	if (
		(typeof client === "object" || typeof client === "function") &&
		client !== null &&
		typeof (client as { then?: unknown }).then === "function"
	) {
		// An async factory: the client it resolves to is never used, so close it when it arrives.
		Promise.resolve(client).then(
			(resolved: unknown) => {
				try {
					(resolved as { close?: () => void } | null)?.close?.();
				} catch {
					// The refusal below is what the caller needs.
				}
			},
			() => undefined,
		);
		throw new SqliteExecutorSourceError(
			'The function passed to createLibsqlExecutor must return the client itself, not a promise: createClient() is synchronous, so pass () => createClient({ url: "file:app.db" }) without async or await',
		);
	}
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
		if (transactionContext.getStore()?.has(client))
			throw new Error(
				"This libSQL client has a transaction open; use the callback transaction executor",
			);
	};
	let closing: Promise<void> | undefined;
	const running = new Set<Promise<unknown>>();
	const assertNotRetired = () => {
		if (retired.has(client)) throw new SqliteExecutorRetiredError(retired.get(client));
	};
	const assertUsable = () => {
		if (closing) throw new Error("libSQL executor is closed");
		assertNotRetired();
	};
	/**
	 * The client's idle connection runs the bare query()'s BEGIN to COMMIT across awaits, and every
	 * client.transaction() BEGIN: one at a time, so neither finds the other's transaction open.
	 */
	let idle: Promise<unknown> = Promise.resolve();
	const onIdleConnection = <T>(work: () => Promise<T>): Promise<T> => {
		const dispatch = async () => {
			assertUsable();
			await verifyClient();
			// Even a cached check yields. A detached transaction can retire the client
			// in that gap. Normal close still drains work that has entered its turn.
			assertNotRetired();
			return work();
		};
		const next = idle.then(dispatch, dispatch);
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
	/**
	 * After SQLITE_BUSY on the idle connection, native libSQL can keep the failed statement
	 * unfinalized on it, and every later COMMIT there fails with `SQLITE_BUSY: cannot commit
	 * transaction - SQL statements in progress`. Replace the idle connection: called inside the idle
	 * turn with no transaction open on it, so no other work of the executor is on it, and detached
	 * transactions keep their own connections. A replacement that throws leaves the idle connection
	 * in an unknown state: the cleanup is unconfirmed, and the executor retires (6g).
	 */
	const afterBusy = async (error: unknown) => {
		if (!isBusy(error)) return;
		try {
			await client.reconnect();
		} catch (reconnectError) {
			throw retire(new SqliteCleanupFailedError(error, reconnectError));
		}
	};
	/**
	 * Ends the executor's own transaction on the idle connection after a failure (the bare query()
	 * and the client check). ROLLBACK finding no transaction is SQLite's own rollback; any other
	 * failing ROLLBACK is unconfirmed cleanup (6d).
	 */
	const rollbackIdle = async (error: unknown): Promise<"rolled back" | "already ended"> => {
		try {
			await client.execute("ROLLBACK");
		} catch (rollbackError) {
			if (isNoTransaction(rollbackError)) {
				await afterBusy(error);
				return "already ended";
			}
			throw retire(new SqliteCleanupFailedError(error, rollbackError));
		}
		await afterBusy(error);
		return "rolled back";
	};
	let verified = false;
	/**
	 * Once, before the first statement: a bare query() needs the client's execute() calls to share
	 * one connection, so that its BEGIN holds until its COMMIT. @libsql/client 0.17 keeps one idle
	 * connection; 0.18 takes a pooled connection per call and rolls back what is open when it is given
	 * back, so the statement would run outside the transaction. COMMIT finding no transaction right
	 * after BEGIN shows such a client: it is refused, and the executor retired, before anything runs.
	 * A COMMIT that fails for another reason rolls back the check's own transaction, so that its
	 * BEGIN is never taken for someone else's (5d).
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
			await rollbackIdle(error);
			throw error;
		}
		// A successful transaction detaches the idle connection. With an in-memory
		// database the next operation would then see a different, empty database.
		let databases: ResultSet;
		try {
			databases = await client.execute("PRAGMA database_list");
		} catch (error) {
			await afterBusy(error);
			throw error;
		}
		try {
			assertLibsqlFile(databases.rows);
		} catch (error) {
			throw retire(error);
		}
		verified = true;
	};
	const refusedBegin = async (error: unknown): Promise<never> => {
		// Another transaction is open on the client's connection: other code runs transaction
		// control on it (5d). Rolebook does not end it, and retires.
		if (isNestedBegin(error)) throw retire(new SqliteForeignTransactionError());
		// A BEGIN refused with SQLITE_BUSY can stay unfinalized on the idle connection.
		await afterBusy(error);
		throw error;
	};
	/**
	 * Begins through client.transaction(), which rolls nothing back when BEGIN is refused. In 0.17.4
	 * it runs BEGIN and detaches the connection within the call; the refusal, and the replacement
	 * of the idle connection after a busy BEGIN, are handled inside the same idle turn, so no bare
	 * query() is on the idle connection when it is replaced.
	 */
	const begin = (mode: "write" | "deferred"): Promise<LibsqlTransaction> =>
		onIdleConnection(async () => {
			try {
				return await client.transaction(mode);
			} catch (error) {
				return refusedBegin(error);
			}
		});
	/**
	 * A bare query(): BEGIN DEFERRED, the schema read, the statement and COMMIT on the client's idle
	 * connection, which keeps per-connection state (TEMP objects) as the client's own statements do.
	 * `client.execute("BEGIN DEFERRED")` rolls nothing back when BEGIN is refused. The idle connection
	 * exposes no transaction state, so the checks inside run on SQLite's answers instead: a ROLLBACK
	 * or COMMIT that finds no transaction shows that SQLite already ended it.
	 */
	const bareQuery = <TRow extends SqlRow>(sql: string, values: readonly SqlValue[]) =>
		onIdleConnection(async () => {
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
				// Rolled back, or SQLite rolled back by itself as the statement failed (6c): either way
				// the statement's error stands. After SQLITE_BUSY the idle connection is replaced.
				await rollbackIdle(error);
				throw error;
			}
			try {
				await client.execute("COMMIT");
			} catch (error) {
				// COMMIT itself can prove that this transaction was already gone. A later
				// ROLLBACK could end somebody else's replacement (6a).
				if (isNoTransaction(error)) throw retire(new SqliteTransactionEndedError(error));
				// Still open after a failed COMMIT (for example SQLITE_BUSY): rolled back; retryable.
				if ((await rollbackIdle(error)) === "rolled back") throw error;
				// The COMMIT ended the transaction: it may or may not be saved (6c), as on bun:sqlite.
				throw new SqliteCommitOutcomeUnknownError(error);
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
		// Record only a driver rejection. A callback error or a refused query is not evidence
		// that a statement already dispatched before a sibling lost state failed.
		let statementFailure: { error: unknown } | undefined;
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
					return {
						readError: new TypeError("libSQL transaction.closed is not a boolean"),
					};
				return { value: !closed };
			} catch (readError) {
				return { readError };
			}
		};
		/**
		 * Block siblings in the same tick when a statement leaves the transaction gone or its
		 * state unreadable. They report the same error once the statement's promise settles. The
		 * error is boxed: a promise that resolves to a driver's rejection would read its `then`.
		 */
		let dying: Promise<{ readonly error: unknown }> | undefined;
		const own = async <TRow extends SqlRow>(sql: string, values: readonly SqlValue[]) => {
			if (ended) throw ended.error;
			if (dying) throw die((await dying).error);
			const before = readState();
			if ("readError" in before)
				throw end(new SqliteTransactionStateUnknownError(before.readError));
			if (!before.value) throw end(new SqliteTransactionEndedError());
			// In 0.17.4 execute() runs the statement within the call, so this read is immediately after
			// it, with nothing awaited in between (6c): a sibling query issued in the same tick cannot
			// see SQLite's own rollback before this statement does.
			const executing = transaction.execute(statement(sql, values));
			const after = readState();
			if ("readError" in after) {
				// Retire before yielding. If the statement itself failed, its error also belongs
				// in the cleanup failure (6h). Preserve any earlier reason for retirement.
				const stateError = retire(new SqliteTransactionStateUnknownError(after.readError));
				dying = executing.then(
					() => ({ error: stateError }),
					(error: unknown) => {
						const cleanup = new SqliteCleanupFailedError(error, undefined, after.readError);
						if (retired.get(client) === stateError) retired.set(client, cleanup);
						return { error: cleanup };
					},
				);
				throw die((await dying).error);
			}
			if (!after.value) {
				// Only a failing statement can explain SQLite's own rollback (6c). A successful
				// statement followed by a closed transaction is a loss even if the next read recovers.
				dying = executing.then(
					() => ({ error: end(new SqliteTransactionEndedError()) }),
					(error: unknown) => ({ error: die(error) }),
				);
				throw (await dying).error;
			}
			let rows: ResultSet;
			try {
				rows = await executing;
			} catch (error) {
				statementFailure ??= { error };
				throw error;
			}
			return result<TRow>(rows);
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
		// Finish with an explicit COMMIT or a checked ROLLBACK. On the local 0.17 driver,
		// transaction.close() only conditionally runs ROLLBACK. Once our transaction ended
		// or we lost track of it, that could roll back a replacement (6a–c).
		try {
			// The transaction owns a detached connection, whose cached schema may predate another
			// connection's change.
			await own(SCHEMA_SNAPSHOT_SQL, []);
			const ancestors = new Set(transactionContext.getStore()).add(client);
			const value = await transactionContext.run(ancestors, () => operation(scoped));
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
			// A previously sent statement can reject after a sibling has already stopped SQL.
			// Once all replies are in, preserve that failure under the cleanup rule (6h).
			if (statementFailure && isStateUnknown(ended?.error)) {
				const cleanup = new SqliteCleanupFailedError(
					statementFailure.error,
					undefined,
					ended.error.readError,
				);
				if (retired.get(client) === ended.error) retired.set(client, cleanup);
				throw cleanup;
			}
			if (ended) throw ended.error;
			const state = readState();
			if (committing) {
				if ("readError" in state)
					throw end(new SqliteCommitOutcomeUnknownError(error, state.readError));
				// The COMMIT ended the transaction: it may or may not be saved (6c), as on bun:sqlite.
				if (!state.value) throw new SqliteCommitOutcomeUnknownError(error);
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
						try {
							return result<TRow>(await client.execute(statement(sql, bound)));
						} catch (error) {
							// No transaction is open here; a busy statement can stay on the idle connection.
							await afterBusy(error);
							throw error;
						}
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
