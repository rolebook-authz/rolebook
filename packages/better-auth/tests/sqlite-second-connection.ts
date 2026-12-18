import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBunSqliteExecutor, type OwnedExecutor } from "@rolebook/sharing-sqlite/bun";

/*
 * Better Auth's inspection and migration APIs take the application's own bun:sqlite connection.
 * Rolebook's executor never shares a connection: it opens its own, a second connection to the
 * same file. An in-memory database is private to the connection that opened it, so a test that
 * needs both uses a temporary file.
 */

const directories: string[] = [];
process.once("exit", () => {
	for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

/** A path in a new temporary directory, removed when the test process exits. */
export function temporaryDatabasePath(name = "main.db"): string {
	const directory = mkdtempSync(join(tmpdir(), "rb-better-auth-sqlite-"));
	directories.push(directory);
	return join(directory, name);
}

/**
 * Runs `work` on Rolebook's executor, opened on its own connection to `database`'s file and
 * closed afterwards. `database` must be a file database that has been written to, so the file's
 * encoding is already fixed when the executor opens it.
 */
export async function onRolebookConnection<T>(
	database: Database,
	work: (executor: OwnedExecutor) => Promise<T>,
): Promise<T> {
	if (!database.filename || database.filename === ":memory:")
		throw new Error("Rolebook's executor needs its own connection: use a file database");
	const executor = createBunSqliteExecutor(database.filename);
	try {
		return await work(executor);
	} finally {
		await executor.close();
	}
}
