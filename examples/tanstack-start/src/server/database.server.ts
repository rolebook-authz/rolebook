/**
 * SQLite through Node's own `node:sqlite`. One file holds Better Auth's tables, the application's
 * `document` table and Rolebook's tables. Three connections open it, and none is ever shared:
 *
 * - Better Auth's, which only Better Auth uses;
 * - the application's, for the short reads in `directory.server.ts` and `documents.server.ts`;
 * - Rolebook's, opened inside the executor factory and never handed out.
 */
import { DatabaseSync } from "node:sqlite";
import { createBunSqliteExecutor } from "@rolebook/sharing-sqlite/bun";

/**
 * Every connection gets the same policy. With `busy_timeout = 0`, a write that meets another
 * connection's lock fails at once instead of blocking the event loop that the lock's holder needs;
 * Rolebook's adapter retries its own writes a bounded number of times.
 */
export function openConnection(file: string): DatabaseSync {
	const database = new DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: 0 });
	try {
		database.exec(
			"PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 0",
		);
		return database;
	} catch (error) {
		database.close();
		throw error;
	}
}

/**
 * Rolebook's executor on a connection of its own. Despite its name, `createBunSqliteExecutor` takes
 * any driver with a synchronous shape through a factory; only its path form loads `bun:sqlite`.
 */
export function openExecutor(file: string) {
	return createBunSqliteExecutor(() => {
		const database = openConnection(file);
		return {
			prepare(sql) {
				const statement = database.prepare(sql);
				return {
					columnNames: statement.columns().map((column) => column.name),
					all: (...values) => statement.all(...values),
					run: (...values) => statement.run(...values),
				};
			},
			get inTransaction() {
				return database.isTransaction;
			},
			close: () => database.close(),
		};
	});
}

export type Executor = ReturnType<typeof openExecutor>;

/**
 * The application's resource table. The key is the organization and the ID together, so two
 * organizations can both have a document called `launch-plan`.
 */
export const DOCUMENT_TABLE_SQL = `CREATE TABLE IF NOT EXISTS document (
	organization_id TEXT NOT NULL REFERENCES "organization" (id) ON DELETE RESTRICT,
	id TEXT NOT NULL,
	title TEXT NOT NULL,
	body TEXT NOT NULL,
	version TEXT NOT NULL,
	PRIMARY KEY (organization_id, id)
)`;
