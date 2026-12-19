import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	BunSqliteUnavailableError,
	type BunSqlitePathOptions,
	createBunSqliteExecutor,
	type OwnedExecutor,
	SqliteDatabasePathError,
	SqliteExecutorOptionsError,
	SqliteExecutorSourceError,
} from "../src/bun.js";
import { isRetryableBusyError } from "../src/sql.js";
import { temporaryDirectory } from "./support.js";

/*
 * Item 3 (2a): the path form. Rolebook opens the file with bun:sqlite and is the only user of the
 * connection; only the exact string ":memory:" is in memory; anything that bun:sqlite or SQLite
 * would read as something other than a local file is refused before anything is opened. The
 * factory form and the lazy load of bun:sqlite under Node are in executor-path-form.node.mjs.
 */

const directories: Array<{ dispose(): void }> = [];
const executors: OwnedExecutor[] = [];
afterEach(async () => {
	for (const executor of executors.splice(0)) await executor.close();
	for (const directory of directories.splice(0)) directory.dispose();
});

test("refuses async factories synchronously and cleans up their settlements under Bun", () => {
	execFileSync(process.execPath, [
		fileURLToPath(new URL("./fixtures/async-sqlite-factory.mjs", import.meta.url)),
		new URL("../src/bun.ts", import.meta.url).href,
	]);
});

function scratch() {
	const directory = temporaryDirectory();
	directories.push(directory);
	return directory.path;
}

function open(path: string, options?: BunSqlitePathOptions) {
	const executor = createBunSqliteExecutor(path, options);
	executors.push(executor);
	return executor;
}

async function pragma(executor: OwnedExecutor, name: string) {
	const [row] = (await executor.query(`PRAGMA ${name}`)).rows;
	return row ? Object.values(row)[0] : undefined;
}

function thrown(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("expected a throw");
}

describe("path form: what is refused", () => {
	const sparse: string[] = [];
	test.each([
		["an empty string", ""],
		["a space", " "],
		["spaces", "   "],
		["a tab and a newline", "\t\n"],
		[":memory: with spaces around it", " :memory: "],
		// bun:sqlite 1.4.3 trims the name: ":memory:\n" opens in memory and "tenant.db " opens
		// "tenant.db", so neither would mean what it says.
		[":memory: and a newline", ":memory:\n"],
		["a trailing newline", "tenant.db\n"],
		["a trailing tab", "tenant.db\t"],
		["a trailing space", "app.db "],
		["a leading space", " app.db"],
		[":memory: with a query", ":memory:?cache=shared"],
		[":MEMORY: in capitals", ":MEMORY:"],
		["another name starting with a colon", ":memory"],
		["a file: URI in memory", "file::memory:"],
		["a file: URI", "file:app.db"],
		["a FILE: URI in capitals", "FILE:app.db"],
		["a file: URI with mode=memory", "file:app.db?mode=memory"],
		["another scheme", "http://example.test/app.db"],
		["a network path", "//server/share/app.db"],
		["a Windows network path", "\\\\server\\share\\app.db"],
		["a NUL", "app\u0000.db"],
		["a newline", "app\n.db"],
		["DEL", "app\u007f.db"],
	])("%s", (_name, path) => {
		const cwd = scratch();
		const before = process.cwd();
		process.chdir(cwd);
		try {
			const error = thrown(() => createBunSqliteExecutor(path));
			expect(error).toBeInstanceOf(SqliteDatabasePathError);
			expect((error as SqliteDatabasePathError).code).toBe("SQLITE_DATABASE_PATH");
			// Refused before anything was opened: nothing was created.
			expect(readdirSync(cwd)).toEqual(sparse);
		} finally {
			process.chdir(before);
		}
	});

	test.each([
		["undefined", undefined],
		["null", null],
		["a number", 42],
		["a boolean", true],
		["a bigint", 1n],
		["a symbol", Symbol("app.db")],
	])("%s is neither a path nor a factory: refused with guidance", (_name, source) => {
		const error = thrown(() => createBunSqliteExecutor(source as never));
		expect(error).toBeInstanceOf(SqliteExecutorSourceError);
		expect((error as SqliteExecutorSourceError).code).toBe("SQLITE_EXECUTOR_SOURCE");
		expect((error as Error).message).toContain('createBunSqliteExecutor("app.db")');
		expect((error as Error).message).toContain("createBunSqliteExecutor(() => open())");
	});

	test("a class passed as the source is named, never called; nothing is opened", () => {
		const cwd = scratch();
		const before = process.cwd();
		process.chdir(cwd);
		let constructed = 0;
		class Counting extends Database {
			constructor() {
				super("counted.db");
				constructed += 1;
			}
		}
		try {
			for (const [source, name] of [
				[Database, "the class Database"],
				[Counting, "the class Counting"],
				// A bound constructor prints as native code, so only the engine can reject
				// the call without 'new'. The public migration error must still name it.
				[Counting.bind(null), "the class bound Counting"],
				[Map, "the class Map"],
				[URL, "the class URL"],
			] as const) {
				const error = thrown(() => createBunSqliteExecutor(source as never));
				expect(error).toBeInstanceOf(SqliteExecutorSourceError);
				expect((error as Error).message).toContain(name);
				expect((error as Error).message).toContain("() => new Database(");
			}
			expect(constructed).toBe(0);
			expect(readdirSync(cwd)).toEqual([]);
		} finally {
			process.chdir(before);
		}
	});

	test("a factory that throws keeps its own error, a class-constructor TypeError included", () => {
		const own = new Error("cannot open");
		expect(
			thrown(() =>
				createBunSqliteExecutor(() => {
					throw own;
				}),
			),
		).toBe(own);
		// A factory's own bug that calls a class without new is the factory's error, not a class source.
		const inner = thrown(() =>
			createBunSqliteExecutor(() => (Database as unknown as () => Database)()),
		);
		expect(inner).toBeInstanceOf(TypeError);
		expect(inner).not.toBeInstanceOf(SqliteExecutorSourceError);
		const failure = new TypeError("factory failed without new settings");
		const bound = (() => {
			throw failure;
		}).bind(null);
		expect(thrown(() => createBunSqliteExecutor(bound))).toBe(failure);
	});

	test("a refused pending factory closes the connection when it eventually arrives", async () => {
		const pending = Promise.withResolvers<{ close(): Promise<void> }>();
		expect(() => createBunSqliteExecutor(() => pending.promise as never)).toThrow(
			SqliteExecutorSourceError,
		);
		let closes = 0;
		pending.resolve({
			async close() {
				closes++;
				throw new Error("close failed");
			},
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(closes).toBe(1);
	});

	test("a scheme-like name says to prefix a relative file name with ./, and ./ opens it", () => {
		const cwd = scratch();
		const before = process.cwd();
		process.chdir(cwd);
		try {
			const error = thrown(() => createBunSqliteExecutor("db:prod.sqlite"));
			expect(error).toBeInstanceOf(SqliteDatabasePathError);
			expect((error as Error).message).toContain("./");
			expect(readdirSync(cwd)).toEqual([]);
			const executor = open("./db:prod.sqlite");
			expect(executor).toBeDefined();
			expect(existsSync(join(cwd, "db:prod.sqlite"))).toBe(true);
		} finally {
			process.chdir(before);
		}
	});

	test("a connection object is refused with migration guidance; nothing is closed or run", () => {
		const database = new Database(":memory:");
		let prepared = 0;
		const wrapper = {
			prepare(sql: string) {
				prepared += 1;
				return database.prepare(sql);
			},
			get inTransaction() {
				return database.inTransaction;
			},
			close: () => database.close(),
		};
		for (const source of [database, wrapper, {}]) {
			const error = thrown(() => createBunSqliteExecutor(source as never));
			expect(error).toBeInstanceOf(SqliteExecutorSourceError);
			expect((error as Error).message).toContain("no longer accepts a connection object");
			expect((error as Error).message).toContain('createBunSqliteExecutor("app.db")');
		}
		expect(prepared).toBe(0);
		expect(database.query("SELECT 1 AS x").get()).toEqual({ x: 1 });
		database.close();
	});
});

describe("path form: options", () => {
	test("the closed list is { create }; other keys, wrong types and getters are refused", () => {
		const path = join(scratch(), "app.db");
		const refused: unknown[] = [
			{ enableForeignKeys: false },
			{ allowBusyTimeout: true },
			{ readonly: true },
			{ create: "yes" },
			{ [Symbol("create")]: true },
			Object.defineProperty({}, "create", { enumerable: true, get: () => false }),
			[],
			new (class Options {
				create = true;
			})(),
			"create",
		];
		for (const options of refused)
			expect(thrown(() => createBunSqliteExecutor(path, options as never))).toBeInstanceOf(
				SqliteExecutorOptionsError,
			);
		expect(existsSync(path)).toBe(false);
	});

	test("the factory form's closed list is { enableForeignKeys, allowBusyTimeout }", () => {
		let opened = 0;
		const factory = () => {
			opened += 1;
			return new Database(":memory:");
		};
		for (const options of [{ create: true }, { enableForeignKeys: 1 }, { busyTimeout: 0 }])
			expect(thrown(() => createBunSqliteExecutor(factory, options as never))).toBeInstanceOf(
				SqliteExecutorOptionsError,
			);
		// Refused before the factory ran.
		expect(opened).toBe(0);
	});

	test("create: false refuses a missing file and opens an existing one", async () => {
		const path = join(scratch(), "app.db");
		expect(() => createBunSqliteExecutor(path, { create: false })).toThrow();
		expect(existsSync(path)).toBe(false);
		new Database(path).close();
		const executor = open(path, { create: false });
		expect((await executor.query("SELECT 1 AS x")).rows).toEqual([{ x: 1 }]);
	});
});

describe("path form: the connection it opens", () => {
	test("a file is opened in WAL with durable commits, foreign keys on and no busy wait", async () => {
		const executor = open(join(scratch(), "app.db"));
		expect(await pragma(executor, "journal_mode")).toBe("wal");
		expect(await pragma(executor, "synchronous")).toBe(2);
		expect(await pragma(executor, "foreign_keys")).toBe(1);
		expect(await pragma(executor, "busy_timeout")).toBe(0);
	});

	test('exactly ":memory:" is in memory, with durable-commit settings, and private to its executor', async () => {
		const first = open(":memory:");
		const second = open(":memory:");
		expect(await pragma(first, "synchronous")).toBe(2);
		expect(await pragma(first, "foreign_keys")).toBe(1);
		await first.query("CREATE TABLE only_here (x INTEGER)");
		await first.query("INSERT INTO only_here VALUES (1)");
		expect((await first.query("SELECT x FROM only_here")).rows).toEqual([{ x: 1 }]);
		// Another executor on ":memory:" has its own database: the table is not there.
		await expect(second.query("SELECT x FROM only_here")).rejects.toThrow(/no such table/);
	});

	test("a file name that starts with a colon is reachable through a directory", async () => {
		const path = join(scratch(), ":memory:");
		const executor = open(path);
		await executor.query("CREATE TABLE t (x INTEGER)");
		expect(existsSync(path)).toBe(true);
	});

	test("the application's own second connection sees committed data; a lock it holds is SQLITE_BUSY, retryable, and the executor stays usable", async () => {
		const path = join(scratch(), "app.db");
		const executor = open(path);
		await executor.query("CREATE TABLE t (x INTEGER)");
		await executor.transaction({ behavior: "immediate" }, (tx) =>
			tx.query("INSERT INTO t VALUES (1)"),
		);
		const own = new Database(path);
		try {
			expect(own.query("SELECT x FROM t").all()).toEqual([{ x: 1 }]);
			own.exec("BEGIN IMMEDIATE");
			const busy = await executor
				.transaction({ behavior: "immediate" }, (tx) => tx.query("INSERT INTO t VALUES (2)"))
				.catch((error: unknown) => error);
			expect(isRetryableBusyError(busy)).toBe(true);
			own.exec("ROLLBACK");
			await executor.transaction({ behavior: "immediate" }, (tx) =>
				tx.query("INSERT INTO t VALUES (2)"),
			);
			expect(own.query("SELECT x FROM t ORDER BY x").all()).toEqual([{ x: 1 }, { x: 2 }]);
		} finally {
			own.close();
		}
	});

	test("close() closes the connection once; later work reports the executor closed; the file stays usable", async () => {
		const path = join(scratch(), "app.db");
		const executor = createBunSqliteExecutor(path);
		await executor.query("CREATE TABLE t (x INTEGER)");
		await Promise.all([executor.close(), executor.close()]);
		await expect(executor.query("SELECT 1")).rejects.toThrow(/closed/);
		const reopened = open(path);
		expect((await reopened.query("SELECT count(*) AS n FROM t")).rows).toEqual([{ n: 0 }]);
	});
});

describe("path form: without bun:sqlite", () => {
	// Raised only where bun:sqlite cannot be loaded; tests/executor-path-form.node.mjs provokes it on
	// Node. Here its shape: a named, coded error that keeps the load error as its cause.
	test("BunSqliteUnavailableError names the factory form and keeps the load error", () => {
		const loadError = new Error("Cannot find module 'bun:sqlite'");
		const error = new BunSqliteUnavailableError(loadError);
		expect(error.name).toBe("BunSqliteUnavailableError");
		expect(error.code).toBe("BUN_SQLITE_UNAVAILABLE");
		expect(error.cause).toBe(loadError);
		expect(error.message).toContain("factory form");
	});
});
