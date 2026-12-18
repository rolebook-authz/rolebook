// The shared-connection guard on Node's own node:sqlite, through the built executor. Bun 1.4.3
// loads `node:sqlite` too, but as its own implementation; this runs the same table on Node's.
// Needs Node 22.13 or later and a build: `bun run build && bun run test:node`.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createBunSqliteExecutor, SqliteTransactionEndedError } from "../dist/bun.js";
import {
	driverConnection,
	isReadonly,
	keptPragmaSteps,
	nodeSqliteHandle,
	runActionTable,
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

test("node:sqlite on Node: a kept PRAGMA query_only statement does not switch the setting when run again", () => {
	const database = new DatabaseSync(":memory:");
	assert.deepEqual(keptPragmaSteps(database), [1, 0, 0]);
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
