import { SqliteForeignKeysDisabledError, SqliteJournalModeError } from "./errors.js";
import type { ParameterizedSqliteExecutor, SqlRow } from "./sql.js";

/*
 * Connection settings the adapter depends on but cannot set inside a transaction. Both are read in
 * one statement at the start of every write transaction the adapter opens.
 */

const CONNECTION_SETTINGS_SQL =
	"SELECT (SELECT foreign_keys FROM pragma_foreign_keys) AS foreign_keys, (SELECT journal_mode FROM pragma_journal_mode) AS journal_mode, (SELECT file FROM pragma_database_list WHERE name = 'main') AS main_file";

interface ConnectionSettings {
	readonly foreignKeys: boolean;
	readonly journalModeSupported: boolean;
}

function text(value: unknown): string {
	return typeof value === "string" || typeof value === "number" || typeof value === "bigint"
		? String(value)
		: "";
}

async function connectionSettings(
	executor: ParameterizedSqliteExecutor,
): Promise<ConnectionSettings> {
	const row: SqlRow = (await executor.query<SqlRow>(CONNECTION_SETTINGS_SQL)).rows[0] ?? {};
	return {
		foreignKeys: text(row.foreign_keys) === "1",
		// WAL lets a writer commit while other connections hold read snapshots. An in-memory or
		// temporary database (an empty main file name) has no other connection to contend with.
		journalModeSupported:
			text(row.journal_mode).toLowerCase() === "wal" ||
			(typeof row.main_file === "string" && row.main_file === ""),
	};
}

/**
 * Refuse to run on a database file that is not in WAL mode. In rollback-journal modes an open
 * read transaction on one connection makes another connection's COMMIT fail with SQLITE_BUSY, so
 * deferred read snapshots and writers would starve one another instead of proceeding.
 */
export async function assertJournalModeSupported(
	executor: ParameterizedSqliteExecutor,
): Promise<void> {
	if (!(await connectionSettings(executor)).journalModeSupported) {
		throw new SqliteJournalModeError();
	}
}

/**
 * Refuse to write on a connection whose foreign keys are not enforced or whose database file is
 * not in WAL mode. The live sharing tables rely on `ON DELETE CASCADE ON UPDATE CASCADE`, which
 * SQLite ignores unless the connection enabled `PRAGMA foreign_keys`. Neither setting can change
 * inside a transaction, so one read at the start of each write transaction covers all of it.
 */
export async function assertWritableConnection(
	executor: ParameterizedSqliteExecutor,
): Promise<void> {
	const settings = await connectionSettings(executor);
	if (!settings.foreignKeys) throw new SqliteForeignKeysDisabledError();
	if (!settings.journalModeSupported) throw new SqliteJournalModeError();
}
