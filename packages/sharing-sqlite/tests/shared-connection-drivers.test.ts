import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	createBunSqliteExecutor,
	SqliteSharedConnectionGuardError,
	SqliteTransactionEndedError,
} from "../src/bun.js";
import {
	betterSqliteHandle,
	driverConnection,
	isReadonly,
	keptPragmaSteps,
	movedDatabaseErrorInsideOperation,
	nodeSqliteHandle,
	rawWriteInsideOperation,
	runActionTable,
	sideWriteFunctionCases,
	transactionWithApplicationSteps,
} from "./fixtures/shared-connection-actions.mjs";

/*
 * The shared-connection guard through the executor on each driver its structural type accepts:
 * bun:sqlite itself, and wrappers over better-sqlite3 and node:sqlite. Bun 1.4.3 loads all three;
 * its `node:sqlite` is Bun's own implementation, so `bun run test:node` runs the node:sqlite table
 * again on Node's (tests/shared-connection-guard.node.mjs).
 */

// Variable specifiers: the package has no type declarations for either module.
const betterSqliteModule = "better-sqlite3";
const nodeSqliteModule = "node:sqlite";
const BetterSqlite3 = (
	(await import(betterSqliteModule)) as {
		default: new (filename: string, options?: { timeout?: number }) => any;
	}
).default;
const { DatabaseSync } = (await import(nodeSqliteModule)) as {
	DatabaseSync: new (filename: string) => any;
};

const drivers = [
	{
		name: "bun:sqlite",
		open: () => {
			const database = new Database(":memory:");
			return driverConnection("bun:sqlite", database, database, {
				transaction: (body) => database.transaction(body)(),
			});
		},
		openFile: (file: string) => new Database(file),
	},
	{
		name: "better-sqlite3",
		open: () => {
			// better-sqlite3 waits 5 s on a busy database by default; the executor requires 0.
			const database = new BetterSqlite3(":memory:", { timeout: 0 });
			return driverConnection("better-sqlite3", database, betterSqliteHandle(database), {
				transaction: (body) => database.transaction(body)(),
			});
		},
		openFile: (file: string) => new BetterSqlite3(file, { timeout: 0 }),
	},
	{
		name: "node:sqlite",
		open: () => {
			const database = new DatabaseSync(":memory:");
			return driverConnection("node:sqlite", database, nodeSqliteHandle(database));
		},
		openFile: (file: string) => new DatabaseSync(file),
	},
];

describe("shared connection guard on each driver", () => {
	for (const driver of drivers) {
		test(`${driver.name}: application writes are refused, reads allowed, a foreign COMMIT or ROLLBACK ends Rolebook's transaction`, async () => {
			const rows = await runActionTable({
				driver,
				createBunSqliteExecutor,
				SqliteTransactionEndedError,
			});
			expect(rows.length).toBe(8);
			for (const { expected, ...row } of rows) {
				if (row.skipped) {
					// node:sqlite has no transaction() helper; the other drivers run that case.
					expect(row).toEqual({
						driver: "node:sqlite",
						action: "the driver's transaction() helper",
						skipped: "the driver has no transaction() helper",
					});
					continue;
				}
				expect(row).toEqual(expected as never);
			}
		});

		test(`${driver.name}: running a kept PRAGMA query_only statement again does not reliably re-apply it`, () => {
			const connection = driver.open();
			try {
				// Prepared ON applies it, OFF applies it; the kept ON then does nothing when OFF was only
				// prepared, and applies again when OFF was run.
				expect(keptPragmaSteps(connection.database)).toEqual({
					preparedOnly: [1, 0, 0],
					afterRun: [1, 0, 1],
				});
			} finally {
				connection.close();
			}
		});
	}

	test("node:sqlite: a Rolebook SELECT that writes through an application function is refused, not let through", async () => {
		// Reads run with query_only still on. A SELECT is not guaranteed to be read-only (an
		// application SQL function can write), so a wrong guess must fail closed. better-sqlite3 cannot
		// run this case: it refuses any statement from inside a function.
		const database = new DatabaseSync(":memory:");
		database.exec("CREATE TABLE app (id TEXT)");
		database.function("side_write", () => {
			database.exec("INSERT INTO app VALUES ('side')");
			return 1;
		});
		const executor = createBunSqliteExecutor(nodeSqliteHandle(database));
		let refusal: unknown;
		await executor
			.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("SELECT side_write() AS written");
			})
			.catch((error: unknown) => {
				refusal = error;
			});
		expect(isReadonly(refusal)).toBe(true);
		expect(database.prepare("SELECT count(*) AS n FROM app").get()).toEqual({ n: 0 });
		expect(database.isTransaction).toBe(false);
		expect(database.prepare("PRAGMA query_only").get()).toEqual({ query_only: 0 });
		// Outside a Rolebook transaction the same function writes.
		expect(database.prepare("SELECT side_write() AS written").get()).toEqual({ written: 1 });
		database.close();
	});
});

function driverNamed(name: string) {
	const driver = drivers.find((candidate) => candidate.name === name);
	if (!driver) throw new Error(`no driver ${name}`);
	return driver;
}

const OFF = (connection: { exec(sql: string): unknown }) =>
	connection.exec("PRAGMA query_only = OFF");
const insertApp = (connection: { exec(sql: string): unknown }) =>
	connection.exec("INSERT INTO app VALUES ('a')");

describe("shared connection guard on each driver: query_only switched off by the application", () => {
	for (const driver of drivers) {
		for (const at of ["between", "end"] as const) {
			test(`${driver.name}: switched off and written during an await ${at === "between" ? "between two Rolebook writes" : "after Rolebook's last write"}: the operation fails with the guard error and nothing is committed`, async () => {
				const connection = driver.open();
				try {
					const result = await transactionWithApplicationSteps({
						connection,
						createBunSqliteExecutor,
						[at]: (c: typeof connection) => {
							OFF(c);
							insertApp(c);
						},
					});
					// The application's write was acknowledged, then rolled back with Rolebook's.
					expect(result.application).toEqual(["accepted"]);
					expect(result.rolebook).toBeInstanceOf(SqliteSharedConnectionGuardError);
					expect((result.rolebook as Error).message).toContain("switched off on this connection");
					expect(result).toMatchObject({
						appRows: 0,
						rolebookRows: 0,
						inTransaction: false,
						queryOnly: 0,
					});
				} finally {
					connection.close();
				}
			});
		}

		/*
		 * KNOWN LIMITATION: switching it off, writing and switching it back on between two Rolebook
		 * statements leaves nothing the guard can see. The write joins Rolebook's transaction and
		 * shares its fate.
		 */
		test(`${driver.name}: KNOWN LIMITATION: switched off, written and switched back on: the write joins Rolebook's transaction`, async () => {
			for (const fail of [false, true]) {
				const connection = driver.open();
				try {
					const result = await transactionWithApplicationSteps({
						connection,
						createBunSqliteExecutor,
						between: (c) => {
							OFF(c);
							insertApp(c);
							c.exec("PRAGMA query_only = ON");
						},
						fail,
					});
					expect(result.application).toEqual(["accepted"]);
					if (fail) {
						// Rolebook fails anyway: the application's acknowledged write is rolled back.
						expect((result.rolebook as Error).message).toBe("operation failed");
						expect(result).toMatchObject({ appRows: 0, rolebookRows: 0 });
					} else {
						expect(result.rolebook).toBe("committed");
						expect(result).toMatchObject({ appRows: 1, rolebookRows: 2 });
					}
					expect(result).toMatchObject({ inTransaction: false, queryOnly: 0 });
				} finally {
					connection.close();
				}
			}
		});

		/*
		 * KNOWN LIMITATION: query_only does not refuse SAVEPOINT, ROLLBACK TO or RELEASE. An
		 * application savepoint taken while Rolebook's transaction is open and rolled back later
		 * undoes Rolebook's statements in between, and the operation still reports success.
		 */
		test(`${driver.name}: KNOWN LIMITATION: an application SAVEPOINT and ROLLBACK TO undo part of Rolebook's work, which still commits`, async () => {
			const connection = driver.open();
			try {
				const result = await transactionWithApplicationSteps({
					connection,
					createBunSqliteExecutor,
					between: (c) => c.exec("SAVEPOINT app_savepoint"),
					end: (c) => {
						c.exec("ROLLBACK TO app_savepoint");
						c.exec("RELEASE app_savepoint");
					},
				});
				expect(result.application).toEqual(["accepted", "accepted"]);
				expect(result.rolebook).toBe("committed");
				// Rolebook's second insert was undone; its first was committed.
				expect(result).toMatchObject({
					appRows: 0,
					rolebookRows: 1,
					inTransaction: false,
					queryOnly: 0,
				});
			} finally {
				connection.close();
			}
		});

		/*
		 * Application triggers fire inside Rolebook's own writing statements, which run with
		 * query_only off: their writes are part of that statement and share its fate.
		 */
		test(`${driver.name}: a trigger fired by Rolebook's write writes with it, and is rolled back with it`, async () => {
			for (const fail of [false, true]) {
				const connection = driver.open();
				try {
					connection.exec("CREATE TABLE app (id TEXT)");
					connection.exec("CREATE TABLE rb (id TEXT)");
					connection.exec(
						"CREATE TRIGGER rb_note AFTER INSERT ON rb BEGIN INSERT INTO app VALUES (new.id); END",
					);
					const result = await transactionWithApplicationSteps({
						connection,
						createBunSqliteExecutor,
						fail,
					});
					expect(result).toMatchObject(
						fail
							? { appRows: 0, rolebookRows: 0, queryOnly: 0 }
							: { rolebook: "committed", appRows: 2, rolebookRows: 2, queryOnly: 0 },
					);
				} finally {
					connection.close();
				}
			}
		});

		test(`${driver.name}: an operation that writes on the raw connection fails with the guard error, SQLite's refusal as cause`, async () => {
			const connection = driver.open();
			try {
				const result = await rawWriteInsideOperation({ connection, createBunSqliteExecutor });
				expect(result.rolebook).toBeInstanceOf(SqliteSharedConnectionGuardError);
				expect((result.rolebook as Error).message).toContain(
					"write through the transaction object",
				);
				expect((result.rolebook as Error).cause).toBe(result.driverError);
				// Each driver's shape of plain SQLITE_READONLY.
				const driverError = result.driverError as Record<string, unknown>;
				if (driver.name === "node:sqlite")
					expect(driverError).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 8 });
				else expect(driverError.code).toBe("SQLITE_READONLY");
				if (driver.name === "bun:sqlite") expect(driverError.errno).toBe(8);
				expect(result).toMatchObject({ appRows: 0, rolebookRows: 0 });
			} finally {
				connection.close();
			}
		});

		test(`${driver.name}: an extended read-only error from elsewhere (a moved database file) is not relabelled`, async () => {
			const connection = driver.open();
			try {
				const result = await movedDatabaseErrorInsideOperation({
					connection,
					openFile: driver.openFile,
					createBunSqliteExecutor,
				});
				expect(result.driverError).toBeDefined();
				expect(result.rolebook).toBe(result.driverError);
				expect(result.rolebookRows).toBe(0);
				// SQLITE_READONLY_DBMOVED (8 | 4 << 8) on better-sqlite3 and Node's node:sqlite; Bun's
				// SQLite build on macOS reports SQLITE_IOERR_VNODE instead. Never plain SQLITE_READONLY.
				const driverError = result.driverError as Record<string, unknown>;
				expect(driverError.code).not.toBe("SQLITE_READONLY");
				expect(driverError.errno).not.toBe(8);
				expect(driverError.errcode).not.toBe(8);
				if (driver.name === "better-sqlite3")
					expect(driverError.code).toBe("SQLITE_READONLY_DBMOVED");
			} finally {
				connection.close();
			}
		});
	}
});

test("only plain SQLITE_READONLY, in each driver's shape, is reported as a refused application write", async () => {
	const relabelled = async (shape: Record<string, unknown>) => {
		const database = new Database(":memory:");
		try {
			const thrown = Object.assign(new Error("attempt to write a readonly database"), shape);
			const result = await createBunSqliteExecutor(database)
				.transaction({ behavior: "immediate" }, async () => {
					throw thrown;
				})
				.catch((error: unknown) => error);
			if (result === thrown) return false;
			expect(result).toBeInstanceOf(SqliteSharedConnectionGuardError);
			expect((result as Error).cause).toBe(thrown);
			return true;
		} finally {
			database.close();
		}
	};
	// bun:sqlite, better-sqlite3, node:sqlite.
	expect(await relabelled({ code: "SQLITE_READONLY", errno: 8 })).toBe(true);
	expect(await relabelled({ code: "SQLITE_READONLY" })).toBe(true);
	expect(await relabelled({ code: "ERR_SQLITE_ERROR", errcode: 8 })).toBe(true);
	// Extended read-only codes have other causes.
	expect(await relabelled({ code: "SQLITE_READONLY_DBMOVED", errno: 1032 })).toBe(false);
	expect(await relabelled({ code: "SQLITE_READONLY_DBMOVED" })).toBe(false);
	expect(await relabelled({ code: "SQLITE_READONLY_RECOVERY", errno: 264 })).toBe(false);
	expect(await relabelled({ code: "ERR_SQLITE_ERROR", errcode: 1032 })).toBe(false);
	expect(await relabelled({ code: "ERR_SQLITE_ERROR", errcode: 6922 })).toBe(false);
	expect(await relabelled({ code: "SQLITE_BUSY", errno: 5 })).toBe(false);
});

describe("shared connection guard: application SQL functions inside Rolebook's statements", () => {
	test("node:sqlite: a function that writes is refused under SELECT, and writes with Rolebook's statement otherwise", async () => {
		const rows = await sideWriteFunctionCases({
			open: driverNamed("node:sqlite").open,
			register: (connection, name, fn) =>
				(connection.database as { function(name: string, fn: () => number): void }).function(
					name,
					fn,
				),
			createBunSqliteExecutor,
		});
		const clean = { inTransaction: false, queryOnly: 0 };
		expect(rows).toEqual([
			// Runs with query_only on: refused, nothing saved.
			{
				sql: "SELECT side_write() AS written",
				fail: false,
				outcome: "refused",
				appRows: 0,
				rolebookRows: 0,
				...clean,
			},
			{
				sql: "SELECT side_write() AS written",
				fail: true,
				outcome: "refused",
				appRows: 0,
				rolebookRows: 0,
				...clean,
			},
			// A writing statement runs with query_only off: the function's write is part of it.
			{
				sql: "INSERT INTO rb VALUES (side_write())",
				fail: false,
				outcome: "committed",
				appRows: 1,
				rolebookRows: 1,
				...clean,
			},
			{
				sql: "INSERT INTO rb VALUES (side_write())",
				fail: true,
				outcome: "operation failed",
				appRows: 0,
				rolebookRows: 0,
				...clean,
			},
			// Does not start with SELECT, so it is switched for like a write.
			{
				sql: "WITH v AS (SELECT side_write() AS w) SELECT w FROM v",
				fail: false,
				outcome: "committed",
				appRows: 1,
				rolebookRows: 0,
				...clean,
			},
			{
				sql: "WITH v AS (SELECT side_write() AS w) SELECT w FROM v",
				fail: true,
				outcome: "operation failed",
				appRows: 0,
				rolebookRows: 0,
				...clean,
			},
		]);
	});

	test("better-sqlite3: a function cannot run statements on its own connection at all", async () => {
		const rows = await sideWriteFunctionCases({
			open: driverNamed("better-sqlite3").open,
			register: (connection, name, fn) =>
				(connection.database as { function(name: string, fn: () => number): void }).function(
					name,
					fn,
				),
			createBunSqliteExecutor,
		});
		for (const row of rows) {
			expect(row.outcome).toContain("busy executing a query");
			expect(row).toMatchObject({
				appRows: 0,
				rolebookRows: 0,
				inTransaction: false,
				queryOnly: 0,
			});
		}
		expect(rows.length).toBe(6);
	});
});

/*
 * KNOWN LIMITATION, unchanged from 1.2.1 and the same with the guard switched off: a writing
 * statement the application is still stepping (here an UPDATE ... RETURNING read with iterate())
 * when it calls Rolebook on the same connection. bun:sqlite and node:sqlite let Rolebook's BEGIN
 * join the statement's pending write; Rolebook's COMMIT then fails with SQLITE_BUSY ("SQL
 * statements in progress") and its rollback discards the application's rows while the
 * application's loop still finishes normally. better-sqlite3 refuses Rolebook's BEGIN instead and
 * loses nothing. Finish or reset writing statements before calling Rolebook on the connection.
 */
describe("shared connection guard: KNOWN LIMITATION: a writing statement still being stepped", () => {
	for (const driver of drivers)
		for (const guardSharedConnection of [true, false])
			test(`${driver.name}, guardSharedConnection: ${guardSharedConnection}`, async () => {
				const connection = driver.open();
				try {
					connection.exec(
						"CREATE TABLE app (id INTEGER, n INTEGER); INSERT INTO app VALUES (1, 0), (2, 0), (3, 0); CREATE TABLE rb (id TEXT)",
					);
					const executor = createBunSqliteExecutor(connection.handle, { guardSharedConnection });
					const update = (
						connection.database as { prepare(sql: string): { iterate(): Iterable<unknown> } }
					).prepare("UPDATE app SET n = n + 1 RETURNING id");
					let rolebook: unknown;
					let rows = 0;
					for (const _row of update.iterate()) {
						rows += 1;
						if (rows === 1)
							rolebook = await executor
								.transaction({ behavior: "immediate" }, async (tx) => {
									await tx.query("INSERT INTO rb VALUES ('x')");
								})
								.then(
									() => "committed",
									(error: Error & { code?: string; errcode?: number }) => error,
								);
					}
					expect(rows).toBe(3);
					const error = rolebook as Error & { code?: string; errno?: number; errcode?: number };
					if (driver.name === "better-sqlite3") {
						expect(error).toBeInstanceOf(TypeError);
						expect(error.message).toContain("busy executing a query");
						expect(connection.count("SELECT count(*) FROM app WHERE n = 1")).toBe(3);
					} else {
						expect(error.message).toContain("SQL statements in progress");
						expect(error.code === "SQLITE_BUSY" || error.errcode === 5).toBe(true);
						// The application's updates were rolled back with Rolebook's transaction.
						expect(connection.count("SELECT count(*) FROM app WHERE n = 1")).toBe(0);
					}
					expect(connection.count("SELECT count(*) FROM rb")).toBe(0);
					expect(connection.inTransaction()).toBe(false);
					expect(connection.queryOnly()).toBe(0);
				} finally {
					connection.close();
				}
			});
});
