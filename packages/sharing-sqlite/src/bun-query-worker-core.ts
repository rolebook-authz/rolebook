import { realpathSync } from "node:fs";
import {
	captureSqlError,
	decodeWorkerRequest,
	EMPTY_RESULT,
	type EncodedQueryResult,
	encodeFailure,
	encodeProvisionFailure,
	encodeReady,
	encodeSqlValue,
	encodeSuccess,
	isQueryDatabaseFilename,
	MAX_QUERY_IPC_BYTES,
	type QueryWorkerError,
	type QueryWorkerSqlError,
	utf8Length,
} from "./bun-query-protocol.js";
import { isRetryableBusyError, SCHEMA_SNAPSHOT_SQL, type SqlValue } from "./sql.js";

/*
 * The worker side of the SQLite query executor. The worker entry module only wires this to its
 * `parentPort`; everything it does lives here so tests drive it in-process against real files.
 *
 * One session owns one connection for the worker's whole life. It runs exactly the SQL text the
 * parent sends, with bound values, one message at a time, and refuses any statement of a
 * transaction unless it carries that transaction's current token.
 */

export interface QueryWorkerStatement {
	readonly columnNames: readonly string[];
	iterate(...values: SqlValue[]): IterableIterator<unknown>;
	run(...values: SqlValue[]): { readonly changes: number | bigint };
	finalize(): void;
}

export interface QueryWorkerDatabase {
	prepare(sql: string): QueryWorkerStatement;
	readonly inTransaction: boolean;
	close(): void;
}

/** bun:sqlite's `Database`, typed structurally so this module type-checks without bun-types. */
export type QueryWorkerDatabaseConstructor = new (
	filename: string,
	options: { readonly readwrite: true; readonly create: false },
) => QueryWorkerDatabase;

class ResponseTooLargeError extends Error {
	constructor() {
		super("SQLite response exceeds the IPC cap");
	}
}

/** Runs one statement on a statement prepared for this call alone, as `createBunSqliteExecutor`. */
function execute(
	database: QueryWorkerDatabase,
	sql: string,
	values: readonly SqlValue[],
): EncodedQueryResult {
	const statement = database.prepare(sql);
	try {
		if (statement.columnNames.length === 0) {
			return { ...EMPTY_RESULT, rowCount: Number(statement.run(...values).changes) };
		}
		const rows: string[] = [];
		let columns: string[] | undefined;
		let bytes = 0;
		for (const row of statement.iterate(...values)) {
			const record = row as Record<string, unknown>;
			const keys = Object.keys(record);
			columns ??= keys;
			if (keys.length !== columns.length || keys.some((key, index) => key !== columns?.[index]))
				throw new TypeError("SQLite returned rows with different columns");
			const encoded = JSON.stringify(keys.map((key) => encodeSqlValue(record[key])));
			bytes += utf8Length(encoded) + 1;
			// Stop reading as soon as the rows alone overrun the response cap.
			if (bytes > MAX_QUERY_IPC_BYTES) throw new ResponseTooLargeError();
			rows.push(encoded);
		}
		return { rowCount: rows.length, columns: columns ?? [], rows };
	} finally {
		statement.finalize();
	}
}

function run(database: QueryWorkerDatabase, sql: string): void {
	execute(database, sql, []);
}

function readSetting(database: QueryWorkerDatabase, sql: string): unknown {
	const statement = database.prepare(sql);
	try {
		for (const row of statement.iterate()) return Object.values(row as object)[0];
		return undefined;
	} finally {
		statement.finalize();
	}
}

function workerError(error: unknown): QueryWorkerError {
	return error instanceof ResponseTooLargeError ? { type: "too_large" } : captureSqlError(error);
}

const TOKEN_ERROR: QueryWorkerError = Object.freeze({ type: "token" });
const STATE_ERROR: QueryWorkerError = Object.freeze({ type: "state" });
const PROTOCOL_ERROR: QueryWorkerError = Object.freeze({ type: "protocol" });

type Provisioned =
	| { readonly database: QueryWorkerDatabase }
	| { readonly failure: QueryWorkerSqlError | undefined };

/**
 * The pauses before each repeated provisioning read after a busy error: at most eight retries,
 * 191 ms of waiting in all. The busy state they wait out is another connection rebuilding the
 * WAL index (SQLITE_BUSY_RECOVERY): the first reader of a WAL file that has no valid index does
 * it, for example when several workers start together on a cold file, or after an unclean
 * shutdown. Rebuilding reads the whole WAL once; at the default checkpoint size (about 4 MiB) that
 * takes milliseconds, so the budget covers it many times over while staying under a tenth of a
 * query page's 2000 ms deadline. A database still busy after it is reported as before.
 */
export const PROVISION_RETRY_DELAYS_MS: readonly number[] = Object.freeze([
	1, 2, 4, 8, 16, 32, 64, 64,
]);

/** Block this worker thread; the parent and every other worker keep running. */
function sleepSync(milliseconds: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * Inspect live connection settings without repairing drift. The executor checks the busy
 * timeout separately on the pinned worker before a write can wait for the lock.
 */
function verifiedSettings(database: QueryWorkerDatabase, requestedFilename?: string): boolean {
	const main = readSetting(database, "SELECT file FROM pragma_database_list WHERE name = 'main'");
	if (typeof main !== "string" || main.length === 0) return false;
	// SQLite can report the target of a symlink. Compare real paths once at provisioning.
	if (
		requestedFilename !== undefined &&
		main !== requestedFilename &&
		realpathSync(main) !== realpathSync(requestedFilename)
	)
		return false;
	return (
		readSetting(database, "PRAGMA encoding") === "UTF-8" &&
		readSetting(database, "PRAGMA journal_mode") === "wal" &&
		readSetting(database, "PRAGMA foreign_keys") === 1 &&
		readSetting(database, "PRAGMA synchronous") === 2 &&
		readSetting(database, "PRAGMA main.query_only") === 0
	);
}

/**
 * Open the existing database file and verify it without changing it: UTF-8 encoding, WAL journal
 * mode, and foreign keys enforced on this connection. Nothing is created or migrated; a database
 * that does not already satisfy this is a configuration failure. A busy database is read again
 * after each pause of PROVISION_RETRY_DELAYS_MS; if it is still busy after the last one, the busy
 * error is reported as the driver error, so a caller's busy retry can recognize it. No other
 * failure is retried.
 */
function provision(
	Database: QueryWorkerDatabaseConstructor,
	filename: string,
	wait: (milliseconds: number) => void,
): Provisioned {
	if (!isQueryDatabaseFilename(filename)) return { failure: undefined };
	let database: QueryWorkerDatabase;
	try {
		database = new Database(filename, { readwrite: true, create: false });
	} catch {
		return { failure: undefined };
	}
	for (let retry = 0; ; retry += 1) {
		try {
			// Set these only at provisioning. Some SQLite builds default to NORMAL.
			run(database, "PRAGMA foreign_keys = ON");
			run(database, "PRAGMA synchronous = FULL");
			if (
				verifiedSettings(database, filename) &&
				readSetting(database, "PRAGMA busy_timeout") === 0
			)
				return { database };
			database.close();
			return { failure: undefined };
		} catch (error) {
			const busy = isRetryableBusyError(error);
			const delay = PROVISION_RETRY_DELAYS_MS[retry];
			if (busy && delay !== undefined) {
				wait(delay);
				continue;
			}
			try {
				database.close();
			} catch {
				// The provisioning failure is what the parent needs.
			}
			return { failure: busy ? captureSqlError(error) : undefined };
		}
	}
}

export interface QueryWorkerSession {
	/** The first message the worker posts: ready, or why provisioning failed. */
	readonly readyMessage: string;
	/** Handle one parent message and return the one response to post back. */
	handle(raw: unknown): string;
}

export function createQueryWorkerSession(
	Database: QueryWorkerDatabaseConstructor,
	filename: unknown,
	wait: (milliseconds: number) => void = sleepSync,
): QueryWorkerSession {
	const provisioned = provision(Database, filename as string, wait);
	if (!("database" in provisioned)) {
		return {
			readyMessage: encodeProvisionFailure(provisioned.failure),
			handle: () => encodeFailure(null, PROTOCOL_ERROR, false),
		};
	}
	const database = provisioned.database;
	let active: { readonly token: string; readonly lease: boolean; rolledBack: boolean } | undefined;

	// Only the first observation counts. A known mismatch can be reported to the parent;
	// an unreadable flag has no protocol representation and takes the worker-loss path.
	let stoppedAt: boolean | "unreadable" | undefined;
	const inTransaction = (expected?: boolean): boolean => {
		if (stoppedAt !== undefined) throw new Error("The SQLite worker lost its transaction state");
		try {
			const open = database.inTransaction;
			if (typeof open !== "boolean") throw new TypeError("SQLite inTransaction must be a boolean");
			if (expected !== undefined && open !== expected) stoppedAt = open;
			return open;
		} catch (error) {
			stoppedAt = "unreadable";
			throw error;
		}
	};

	const fail = (
		id: number | null,
		error: QueryWorkerError,
		expected = active && !active.rolledBack,
	): string => {
		const open = inTransaction(expected);
		return encodeFailure(id, stoppedAt === undefined ? error : STATE_ERROR, open);
	};
	const respond = (id: number, result: EncodedQueryResult): string =>
		encodeSuccess(id, result) ?? fail(id, { type: "too_large" }, active?.rolledBack === false);

	/** Leave read-only mode after a lease. False when the connection could not be reset. */
	const endLease = (): boolean => {
		try {
			run(database, "PRAGMA query_only = OFF");
			return readSetting(database, "PRAGMA query_only") === 0;
		} catch {
			return false;
		}
	};

	const leaseStillReadOnly = (): boolean => {
		try {
			return readSetting(database, "PRAGMA query_only") === 1;
		} catch {
			return false;
		}
	};

	const begin = (id: number, token: string, mode: "immediate" | "deferred" | "lease"): string => {
		if (active) return fail(id, STATE_ERROR);
		if (inTransaction(false)) return encodeFailure(id, STATE_ERROR, true);
		const lease = mode === "lease";
		// A lease is read-only for its whole life: SQLite refuses every write while query_only is on.
		if (lease) {
			try {
				run(database, "PRAGMA query_only = ON");
			} catch (error) {
				return endLease() ? fail(id, workerError(error)) : fail(id, STATE_ERROR);
			}
			if (!leaseStillReadOnly()) {
				endLease();
				return fail(id, STATE_ERROR);
			}
		}
		try {
			if (mode === "immediate" && !verifiedSettings(database)) return fail(id, STATE_ERROR);
			run(database, mode === "immediate" ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
		} catch (error) {
			return !lease || endLease() ? fail(id, workerError(error)) : fail(id, STATE_ERROR);
		}
		try {
			if (!inTransaction(true)) return encodeFailure(id, STATE_ERROR, false);
			// The first statement of every transaction: it opens the file snapshot before anything
			// else reads, and reloads a schema another connection changed.
			run(database, SCHEMA_SNAPSHOT_SQL);
			if (!inTransaction(true)) return encodeFailure(id, STATE_ERROR, false);
			// The production executor already checked the timeout before BEGIN. Recheck
			// here as well so even a custom host cannot expose a drifted transaction.
			if (mode === "immediate") {
				if (readSetting(database, "PRAGMA busy_timeout") !== 0) throw STATE_ERROR;
				if (!inTransaction(true)) return encodeFailure(id, STATE_ERROR, false);
			}
		} catch (error) {
			if (stoppedAt === "unreadable") throw error;
			// A settings mismatch follows a successful read. Only a failed SQL statement
			// can account for SQLite rolling back the transaction itself.
			if (inTransaction(error === STATE_ERROR ? true : undefined)) {
				try {
					run(database, "ROLLBACK");
				} catch (rollback) {
					// Even a ROLLBACK that ended the transaction can throw. The parent
					// must learn of that failure before considering a retry of the snapshot.
					return fail(id, {
						type: "cleanup",
						original: captureSqlError(error),
						rollback: captureSqlError(rollback),
					});
				}
				if (inTransaction(false)) return encodeFailure(id, captureSqlError(error), true);
			}
			if (lease && !endLease()) return fail(id, STATE_ERROR);
			return encodeFailure(id, error === STATE_ERROR ? STATE_ERROR : workerError(error), false);
		}
		active = { token, lease, rolledBack: false };
		return respond(id, EMPTY_RESULT);
	};

	const transactionQuery = (
		id: number,
		token: string,
		sql: string,
		values: readonly SqlValue[],
	): string => {
		if (active?.token !== token) return fail(id, TOKEN_ERROR);
		// A transaction SQLite already rolled back must never run a statement in autocommit.
		if (active.rolledBack) return fail(id, STATE_ERROR);
		if (!inTransaction(true)) return encodeFailure(id, STATE_ERROR, false);
		let result: EncodedQueryResult;
		try {
			result = execute(database, sql, values);
		} catch (error) {
			// SQLite can roll the transaction back itself as a statement fails (6c). This is
			// the only case in which rollback can confirm success without sending ROLLBACK.
			const open = inTransaction();
			active.rolledBack = !open;
			return encodeFailure(id, workerError(error), open);
		}
		if (active?.token !== token) return fail(id, STATE_ERROR);
		if (!inTransaction(true)) return encodeFailure(id, STATE_ERROR, false);
		if (active.lease && !leaseStillReadOnly()) return fail(id, STATE_ERROR);
		return respond(id, result);
	};

	const commit = (id: number, token: string): string => {
		if (active?.token !== token) return fail(id, TOKEN_ERROR);
		if (active.lease || active.rolledBack) return fail(id, STATE_ERROR);
		// Preserve the observed flag in the reply. A second read could turn a
		// pre-COMMIT refusal into an ambiguous outcome or hide one after COMMIT.
		if (!inTransaction(true)) return encodeFailure(id, STATE_ERROR, false);
		try {
			run(database, "COMMIT");
			if (inTransaction(false)) return encodeFailure(id, STATE_ERROR, true);
		} catch (error) {
			const open = inTransaction();
			if (!open) active = undefined;
			return encodeFailure(id, workerError(error), open);
		}
		active = undefined;
		return respond(id, EMPTY_RESULT);
	};

	const rollback = (id: number, token: string): string => {
		if (active?.token !== token) return fail(id, TOKEN_ERROR);
		if (!active.rolledBack) {
			if (!inTransaction(true)) return encodeFailure(id, STATE_ERROR, false);
			try {
				run(database, "ROLLBACK");
			} catch (error) {
				return encodeFailure(id, workerError(error), inTransaction(true));
			}
		}
		if (inTransaction(false)) return encodeFailure(id, STATE_ERROR, true);
		if (active.lease && !endLease()) return fail(id, STATE_ERROR, false);
		active = undefined;
		return respond(id, EMPTY_RESULT);
	};

	const autocommitQuery = (id: number, sql: string, values: readonly SqlValue[]): string => {
		// No caller interleaves with a transaction in progress.
		if (active) return fail(id, TOKEN_ERROR);
		if (inTransaction(false)) return encodeFailure(id, STATE_ERROR, true);
		let result: EncodedQueryResult;
		try {
			result = execute(database, sql, values);
		} catch (error) {
			return fail(id, workerError(error), false);
		}
		// A standalone query has no transaction token. We cannot establish ownership
		// of an unexpected transaction, so leave it alone and let the parent discard us.
		return inTransaction(false) ? encodeFailure(id, STATE_ERROR, true) : respond(id, result);
	};

	return {
		readyMessage: encodeReady(),
		handle(raw: unknown): string {
			if (stoppedAt === "unreadable")
				throw new Error("The SQLite worker lost its transaction state");
			const request = decodeWorkerRequest(raw);
			if (stoppedAt !== undefined)
				return encodeFailure(request?.id ?? null, STATE_ERROR, stoppedAt);
			if (!request) return fail(null, PROTOCOL_ERROR);
			switch (request.op) {
				case "query":
					return autocommitQuery(request.id, request.sql, request.values);
				case "begin":
					return begin(request.id, request.token, request.mode);
				case "tx-query":
					return transactionQuery(request.id, request.token, request.sql, request.values);
				case "commit":
					return commit(request.id, request.token);
				case "rollback":
					return rollback(request.id, request.token);
			}
		},
	};
}

export interface QueryWorkerPort {
	postMessage(message: string): void;
	on(event: "message", listener: (message: unknown) => void): unknown;
}

/** Wire a session to the worker's parent port. Called only by the worker entry module. */
export function runQueryWorker(
	port: QueryWorkerPort | null,
	workerData: unknown,
	Database: QueryWorkerDatabaseConstructor,
): void {
	if (!port) throw new Error("The SQLite query worker must run in a worker thread");
	const filename =
		workerData !== null && typeof workerData === "object"
			? (workerData as { readonly filename?: unknown }).filename
			: undefined;
	const session = createQueryWorkerSession(Database, filename);
	port.on("message", (message) => port.postMessage(session.handle(message)));
	port.postMessage(session.readyMessage);
}
