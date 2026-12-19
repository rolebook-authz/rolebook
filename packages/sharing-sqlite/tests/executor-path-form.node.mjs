// Item 3 on Node itself: importing the executor module does not load bun:sqlite, the factory form
// works with node:sqlite, and the path form throws BunSqliteUnavailableError before opening
// anything. Needs a build (`bun run build && bun run test:node`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BunSqliteUnavailableError,
	createBunSqliteExecutor,
	SqliteDatabasePathError,
	SqliteExecutorSourceError,
} from "../dist/bun.js";
import { nodeSqliteHandle } from "./fixtures/executor-ownership.mjs";

test("refuses async factories synchronously and cleans up their settlements under Node", () => {
	execFileSync(process.execPath, [
		fileURLToPath(new URL("./fixtures/async-sqlite-factory.mjs", import.meta.url)),
		new URL("../dist/bun.js", import.meta.url).href,
	]);
});

test(`Node ${process.version}: the factory form works without bun:sqlite`, async () => {
	const executor = createBunSqliteExecutor(() => nodeSqliteHandle(new DatabaseSync(":memory:")));
	await executor.query("CREATE TABLE t (x INTEGER)");
	await executor.transaction({ behavior: "immediate" }, (tx) =>
		tx.query("INSERT INTO t VALUES (?)", [1]),
	);
	assert.deepEqual(
		(await executor.query("SELECT x FROM t")).rows.map((row) => ({ ...row })),
		[{ x: 1 }],
	);
	await executor.close();
});

test(`Node ${process.version}: the path form needs bun:sqlite and opens nothing`, () => {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-path-form-"));
	try {
		for (const path of [join(directory, "app.db"), ":memory:"]) {
			assert.throws(
				() => createBunSqliteExecutor(path),
				(error) =>
					error instanceof BunSqliteUnavailableError &&
					error.code === "BUN_SQLITE_UNAVAILABLE" &&
					error.cause !== undefined,
			);
		}
		assert.deepEqual(readdirSync(directory), []);
		// The path is checked first, so a bad path says so on Node too.
		assert.throws(() => createBunSqliteExecutor(" "), SqliteDatabasePathError);
		assert.throws(
			() => createBunSqliteExecutor(new DatabaseSync(":memory:")),
			SqliteExecutorSourceError,
		);
		// node:sqlite's DatabaseSync is a native constructor that does not read as a class: its own
		// refusal to run without new is named too.
		assert.throws(
			() => createBunSqliteExecutor(DatabaseSync),
			(error) =>
				error instanceof SqliteExecutorSourceError &&
				error.message.includes("the class DatabaseSync"),
		);
		assert.throws(() => createBunSqliteExecutor(undefined), SqliteExecutorSourceError);
		assert.throws(() => createBunSqliteExecutor(Map), SqliteExecutorSourceError);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
