import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createBunSqliteExecutor, SqliteTransactionEndedError } from "../src/bun.js";
import {
	betterSqliteHandle,
	driverConnection,
	isReadonly,
	keptPragmaSteps,
	nodeSqliteHandle,
	runActionTable,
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
	},
	{
		name: "node:sqlite",
		open: () => {
			const database = new DatabaseSync(":memory:");
			return driverConnection("node:sqlite", database, nodeSqliteHandle(database));
		},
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

		test(`${driver.name}: a kept PRAGMA query_only statement does not switch the setting when run again`, () => {
			const connection = driver.open();
			try {
				// Prepared ON applies it, prepared OFF applies it, running the kept ON does nothing.
				expect(keptPragmaSteps(connection.database)).toEqual([1, 0, 0]);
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
