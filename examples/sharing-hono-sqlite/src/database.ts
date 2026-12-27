/**
 * Better Auth's SQLite connection and the application's own table.
 *
 * One canonical database file holds everything: Better Auth's tables, the application's `document`
 * table and Rolebook's tables. Better Auth uses the raw `bun:sqlite` connection opened here.
 * Rolebook never shares it: the kit opens its own worker connections to the same file (see
 * `sharing.ts`), so no Better Auth statement can join a Rolebook transaction or the reverse.
 */
import { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { combineFailures } from "./cleanup.js";

/**
 * The connection policy `@rolebook/better-auth/sqlite` requires of Better Auth's connection. The kit
 * checks it when it is built and again before migrations, and never changes it.
 * `busy_timeout = 0`: a write that meets the other connection's write lock fails at once instead of
 * blocking the event loop; Rolebook's own writes retry with a bounded backoff in the adapter.
 */
export const CONNECTION_POLICY = [
	"PRAGMA journal_mode = WAL",
	"PRAGMA foreign_keys = ON",
	"PRAGMA synchronous = FULL",
	"PRAGMA busy_timeout = 0",
] as const;

/**
 * Opens (creating when absent) the database file Better Auth uses, by its absolute canonical path,
 * and applies the connection policy. A relative, aliased or in-memory path is refused here; the kit
 * refuses it again. If the policy cannot be applied, the connection is closed before this throws.
 */
export function openAuthDatabase(file: string): Database {
	if (!isAbsolute(file)) throw new Error("The database file must be an absolute path");
	const directory = realpathSync(dirname(file));
	const canonical = join(directory, basename(file));
	if (canonical !== file) throw new Error("The database file must be its canonical path");
	const database = new Database(canonical, { create: true });
	try {
		for (const statement of CONNECTION_POLICY) database.exec(statement);
		const journal = database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
		if (journal?.journal_mode !== "wal")
			throw new Error("SQLite refused WAL mode for the database file");
		return database;
	} catch (error) {
		try {
			database.close(false);
		} catch (closeError) {
			throw combineFailures(error, closeError);
		}
		throw error;
	}
}

/**
 * The application's resource table. `organization_id` is the tenant column and references Better
 * Auth's `organization` row, so a document can only ever belong to an organization that exists.
 * `version` changes whenever an authorization fact of the row changes (here: never, the document
 * has no such facts beyond its organization). Rolebook's migration adds its sharing-revision column
 * and its own tables beside this one.
 */
export const DOCUMENT_TABLE_SQL = `CREATE TABLE IF NOT EXISTS document (
	organization_id TEXT NOT NULL REFERENCES "organization" (id) ON DELETE RESTRICT,
	id TEXT NOT NULL,
	title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
	body TEXT NOT NULL CHECK (length(body) <= 10000),
	version TEXT NOT NULL,
	created_by TEXT NOT NULL REFERENCES "user" (id) ON DELETE RESTRICT,
	created_at TEXT NOT NULL,
	PRIMARY KEY (organization_id, id)
)`;

export interface DocumentRow {
	readonly organization_id: string;
	readonly id: string;
	readonly title: string;
	readonly body: string;
	readonly created_by: string;
	readonly created_at: string;
}

/** Reads one document of one organization. Callers authorize first. */
export function readDocument(
	database: Database,
	organizationId: string,
	documentId: string,
): DocumentRow | undefined {
	return (
		database
			.query<DocumentRow, [string, string]>(
				"SELECT organization_id, id, title, body, created_by, created_at FROM document WHERE organization_id = ? AND id = ?",
			)
			.get(organizationId, documentId) ?? undefined
	);
}
