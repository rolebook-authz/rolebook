import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";

// The worker executor never creates or converts a database: prepare a WAL file first.
const directory = resolve(mkdtempSync(join(tmpdir(), "rolebook-sqlite-query-")));
const filename = join(directory, "runtime.sqlite");
const database = new Database(filename);
database.exec("PRAGMA journal_mode = WAL");
database.close();
const executor = createBunSqliteQueryExecutor({ filename, maxConnections: 1 });
try {
	// Runs in the packaged worker module, resolved from the installed tarball.
	const result = await executor.query("SELECT 1 AS ok");
	if (result.rows[0]?.ok !== 1) throw new Error(JSON.stringify(result));
	console.log(
		JSON.stringify({ ok: true, entry: import.meta.resolve("@rolebook/sharing-sqlite/bun-query") }),
	);
} finally {
	await executor.close();
	rmSync(directory, { recursive: true, force: true });
}
