// The shared-connection guard on Node's own node:sqlite, through the built executor. Bun 1.4.3
// loads `node:sqlite` too, but as its own implementation; this runs the same table on Node's.
// Needs a build (`bun run build && bun run test:node`) and Node 22.16.0 / 24.0.0 or later, where
// node:sqlite's `isTransaction` exists. On older Node the wrapper's `inTransaction` is undefined
// and createBunSqliteExecutor refuses the connection with a TypeError.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
	createBunSqliteExecutor,
	SqliteSharedConnectionGuardError,
	SqliteTransactionEndedError,
} from "../dist/bun.js";
import {
	driverConnection,
	isReadonly,
	keptPragmaSteps,
	movedDatabaseErrorInsideOperation,
	nodeSqliteHandle,
	rawWriteInsideOperation,
	runActionTable,
	transactionWithApplicationSteps,
} from "./fixtures/shared-connection-actions.mjs";

const driver = {
	name: "node:sqlite",
	open: () => {
		const database = new DatabaseSync(":memory:");
		return driverConnection("node:sqlite", database, nodeSqliteHandle(database));
	},
};

test(`node:sqlite on Node ${process.version}: writes refused, reads allowed, a foreign COMMIT or ROLLBACK ends Rolebook's transaction`, async () => {
	const rows = await runActionTable({
		driver,
		createBunSqliteExecutor,
		SqliteTransactionEndedError,
	});
	assert.equal(rows.length, 8);
	for (const { expected, ...row } of rows) {
		if (row.skipped) {
			assert.equal(row.action, "the driver's transaction() helper");
			continue;
		}
		assert.deepEqual(row, expected);
	}
});

test("node:sqlite on Node: running a kept PRAGMA query_only statement again does not reliably re-apply it", () => {
	const database = new DatabaseSync(":memory:");
	assert.deepEqual(keptPragmaSteps(database), { preparedOnly: [1, 0, 0], afterRun: [1, 0, 1] });
	database.close();
});

test("node:sqlite on Node: a Rolebook SELECT that writes through an application function is refused", async () => {
	const database = new DatabaseSync(":memory:");
	database.exec("CREATE TABLE app (id TEXT)");
	database.function("side_write", () => {
		database.exec("INSERT INTO app VALUES ('side')");
		return 1;
	});
	const executor = createBunSqliteExecutor(nodeSqliteHandle(database));
	const refusal = await executor
		.transaction({ behavior: "immediate" }, (tx) => tx.query("SELECT side_write() AS written"))
		.then(
			() => undefined,
			(error) => error,
		);
	assert.ok(isReadonly(refusal), String(refusal));
	assert.equal(Number(database.prepare("SELECT count(*) AS n FROM app").get().n), 0);
	assert.equal(database.isTransaction, false);
	assert.equal(Number(database.prepare("PRAGMA query_only").get().query_only), 0);
	database.close();
});

test("node:sqlite on Node: query_only switched off and written during an await fails the operation with the guard error", async () => {
	const connection = driver.open();
	const result = await transactionWithApplicationSteps({
		connection,
		createBunSqliteExecutor,
		between: (c) => {
			c.exec("PRAGMA query_only = OFF");
			c.exec("INSERT INTO app VALUES ('a')");
		},
	});
	assert.deepEqual(result.application, ["accepted"]);
	assert.ok(result.rolebook instanceof SqliteSharedConnectionGuardError, String(result.rolebook));
	assert.match(result.rolebook.message, /switched off on this connection/);
	assert.deepEqual(
		[result.appRows, result.rolebookRows, result.inTransaction, result.queryOnly],
		[0, 0, false, 0],
	);
	connection.close();
});

test("node:sqlite on Node: a raw write inside the operation is refused with errcode 8 and reported as the guard error", async () => {
	const connection = driver.open();
	const result = await rawWriteInsideOperation({ connection, createBunSqliteExecutor });
	assert.equal(result.driverError.code, "ERR_SQLITE_ERROR");
	assert.equal(result.driverError.errcode, 8);
	assert.ok(result.rolebook instanceof SqliteSharedConnectionGuardError, String(result.rolebook));
	assert.equal(result.rolebook.cause, result.driverError);
	assert.deepEqual([result.appRows, result.rolebookRows], [0, 0]);
	connection.close();
});

test("node:sqlite on Node: SQLITE_READONLY_DBMOVED (errcode 1032) from elsewhere is not relabelled", async () => {
	const connection = driver.open();
	const result = await movedDatabaseErrorInsideOperation({
		connection,
		openFile: (file) => new DatabaseSync(file),
		createBunSqliteExecutor,
	});
	assert.equal(result.driverError.errcode, 1032);
	assert.equal(result.rolebook, result.driverError);
	assert.equal(result.rolebookRows, 0);
	connection.close();
});
