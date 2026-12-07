import { AsyncLocalStorage } from "node:async_hooks";
import type { Client, InStatement, InValue, ResultSet } from "@libsql/client";
import { SqliteCommitOutcomeUnknownError } from "./bun.js";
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
 * A thin executor for @libsql/client (>=0.17.0 <0.18.0) on a local file-backed database. Remote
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
 * Statements `query()` runs outside a batch transaction: they cannot run inside one (`VACUUM`,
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

export function createLibsqlExecutor(client: Client): ParameterizedSqliteExecutor {
	// Fail at creation, before any statement reaches a server the adapter's guarantees were never
	// verified against.
	const protocol: unknown = client.protocol;
	if (protocol !== "file") {
		throw new TypeError(
			`createLibsqlExecutor requires a local libSQL client (protocol "file"); remote libSQL (protocol ${JSON.stringify(protocol)}) is not supported`,
		);
	}
	const assertOutsideTransaction = () => {
		if (transactionContext.getStore() === client)
			throw new Error(
				"This libSQL client has a transaction open; use the callback transaction executor",
			);
	};
	const executor: ParameterizedSqliteExecutor = {
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			assertOutsideTransaction();
			assertNotTransactionControl(sql);
			if (RUNS_OUTSIDE_TRANSACTION.test(sql)) {
				return result<TRow>(await client.execute(statement(sql, values)));
			}
			// One deferred batch on the client's connection: the snapshot read reloads a stale schema,
			// so the statement is prepared against the schema it then runs on.
			const [, resultSet] = await client.batch(
				[SCHEMA_SNAPSHOT_SQL, statement(sql, values)],
				"deferred",
			);
			return result<TRow>(resultSet);
		},
		async transaction(options, operation) {
			assertOutsideTransaction();
			const mode =
				options.behavior === "immediate"
					? "write"
					: options.behavior === "deferred"
						? "deferred"
						: undefined;
			if (!mode)
				throw new TypeError('SQLite transaction behavior must be "immediate" or "deferred"');
			let transaction;
			try {
				transaction = await client.transaction(mode);
			} catch (error) {
				// Local libSQL can retain a failed BEGIN statement after SQLITE_BUSY on the idle client
				// handle. Retire that unused idle connection; active transactions own detached handles,
				// no callback ran, and no transaction is being replayed.
				if (
					typeof error === "object" &&
					error !== null &&
					"code" in error &&
					error.code === "SQLITE_BUSY"
				) {
					try {
						await client.reconnect();
					} catch {
						/* Preserve the BEGIN failure. */
					}
				}
				throw error;
			}
			let active = true;
			let committing = false;
			let failure: { error: unknown } | undefined;
			const pending = new Set<Promise<unknown>>();
			const scoped: ParameterizedSqliteExecutor = {
				async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
					if (!active) throw new Error("The libSQL transaction has already finished");
					if (failure) throw failure.error;
					const query = (async () => {
						try {
							assertNotTransactionControl(sql);
							return result<TRow>(await transaction.execute(statement(sql, values)));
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
				await transaction.execute(SCHEMA_SNAPSHOT_SQL);
				const value = await transactionContext.run(client, () => operation(scoped));
				active = false;
				await Promise.allSettled(pending);
				if (failure) throw failure.error;
				committing = true;
				await transaction.commit();
				return value;
			} catch (error) {
				active = false;
				await Promise.allSettled(pending);
				if (committing && transaction.closed && !isKnownCommitRollbackError(error))
					throw new SqliteCommitOutcomeUnknownError(error);
				// libSQL settles the connection on commit failure or rollback; when still open, roll back
				// without replacing the original error.
				try {
					if (!transaction.closed) await transaction.rollback();
				} catch {
					// The original error below is the one the caller needs.
				}
				throw error;
			} finally {
				active = false;
				// close() issues ROLLBACK itself while the connection is still in a transaction, so
				// after a rollback that failed above it fails the same way. After a commit it has
				// nothing to do. Either way a failure here must not replace what the caller is
				// receiving: the operation's error, which the busy retry still has to recognize.
				try {
					transaction.close();
				} catch {
					// Nothing is left to recover; the transaction is as closed as the driver can make it.
				}
			}
		},
	};
	registerCheckedLocalExecutor(executor, "libsql");
	return Object.freeze(executor);
}
