/**
 * SQLite provenance for the two-connection construction: Better Auth keeps its own raw
 * `bun:sqlite` connection, and Rolebook opens separate worker connections to the same file. The
 * relationship is "the same verified file", so it is checked strictly: one absolute, canonical,
 * existing path that the raw connection reports as its `main` database. Server only.
 */
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import { RolebookConfigurationError } from "./errors.js";

/** The raw `bun:sqlite` `Database` Better Auth receives, as far as this package reads it. */
export interface BunSqliteRawDatabase {
	readonly filename: string;
	query(sql: string): { get(...parameters: never[]): unknown };
	readonly inTransaction: boolean;
	close(throwOnError?: boolean): void;
}

function identity(message: string): never {
	throw new RolebookConfigurationError("SQLITE_FILE_IDENTITY", message);
}

function policy(message: string): never {
	throw new RolebookConfigurationError("SQLITE_CONNECTION_POLICY", message);
}

function isRawDatabase(value: unknown): value is BunSqliteRawDatabase {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { query?: unknown }).query === "function" &&
		typeof (value as { filename?: unknown }).filename === "string"
	);
}

function canonical(path: string): string | undefined {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

function read(database: BunSqliteRawDatabase, sql: string): unknown {
	const row = database.query(sql).get() as Record<string, unknown> | null | undefined;
	if (row === null || typeof row !== "object") return undefined;
	const values = Object.values(row);
	return values.length === 1 ? values[0] : undefined;
}

/**
 * The canonical main-file path of `database`, or a `SQLITE_FILE_IDENTITY` error. Refused: anything
 * that is not a raw Bun database; `:memory:`, empty and temporary databases; `file:` and other URI
 * spellings; relative paths; paths with `.`/`..` segments or repeated separators; symlink aliases;
 * missing or unreadable files; and a `main` database other than the named file.
 */
export function verifySqliteFile(database: unknown): string {
	if (!isRawDatabase(database))
		identity(
			"storage.database must be the raw bun:sqlite Database passed to betterAuth({ database })",
		);
	const filename = database.filename;
	if (filename === "" || filename === ":memory:" || filename.startsWith(":"))
		identity("in-memory and temporary SQLite databases are not supported; use a database file");
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(filename))
		identity("URI filenames are not supported; open the database by its absolute path");
	if (!isAbsolute(filename)) identity("the database filename must be an absolute path");
	if (normalize(filename) !== filename)
		identity("the database filename must be canonical (no '.', '..' or repeated separators)");
	const real = canonical(filename);
	if (real === undefined) identity("the database file does not exist or cannot be resolved");
	if (real !== filename)
		identity(`the database filename must be its canonical path (${real}), not an alias or symlink`);
	try {
		if (!statSync(real).isFile()) identity("the database path is not a regular file");
		accessSync(real, constants.R_OK | constants.W_OK);
	} catch (error) {
		if (error instanceof RolebookConfigurationError) throw error;
		identity("the database file is not readable and writable");
	}
	let main: unknown;
	try {
		main = read(database, "SELECT file FROM pragma_database_list WHERE name = 'main'");
	} catch {
		identity("the raw database's main file cannot be read");
	}
	if (typeof main !== "string" || main.length === 0 || canonical(main) !== real)
		identity("the raw database's main file is not the named database file");
	return real;
}

/**
 * The raw (Better Auth) connection's policy: WAL, foreign keys on, `synchronous = FULL`,
 * `busy_timeout = 0`. Read only; this package never changes an application-owned connection.
 */
export function verifySqliteConnectionPolicy(database: BunSqliteRawDatabase): void {
	let settings: { journal: unknown; foreignKeys: unknown; synchronous: unknown; busy: unknown };
	try {
		settings = {
			journal: read(database, "PRAGMA journal_mode"),
			foreignKeys: read(database, "PRAGMA foreign_keys"),
			synchronous: read(database, "PRAGMA synchronous"),
			busy: read(database, "PRAGMA busy_timeout"),
		};
	} catch {
		policy("the raw database's settings cannot be read");
	}
	const problems: string[] = [];
	if (settings.journal !== "wal") problems.push("journal_mode must be WAL");
	if (settings.foreignKeys !== 1) problems.push("foreign_keys must be ON");
	if (settings.synchronous !== 2) problems.push("synchronous must be FULL");
	if (settings.busy !== 0) problems.push("busy_timeout must be 0");
	if (problems.length > 0)
		policy(`the Better Auth SQLite connection is not configured: ${problems.join("; ")}`);
}

/** The worker connection's `main` file, compared with the verified file. */
export async function workerMainFile(executor: {
	query<TRow extends Record<string, unknown>>(
		sql: string,
	): Promise<{ readonly rows: readonly TRow[] }>;
}): Promise<string | undefined> {
	const { rows } = await executor.query<{ readonly file?: unknown }>(
		"SELECT file FROM pragma_database_list WHERE name = 'main'",
	);
	const file = rows[0]?.file;
	return typeof file === "string" ? canonical(file) : undefined;
}
