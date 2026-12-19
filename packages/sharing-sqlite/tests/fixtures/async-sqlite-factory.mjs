import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { nodeSqliteHandle } from "./executor-ownership.mjs";

const { createBunSqliteExecutor } = await import(process.argv[2]);
const unhandled = [];
process.on("unhandledRejection", (error) => unhandled.push(error));
const sourceError = { code: "SQLITE_EXECUTOR_SOURCE" };
const database = new DatabaseSync(":memory:");
let closes = 0;
const fresh = {
	close() {
		closes++;
		database.close();
		throw new Error("close failed");
	},
};
const owned = nodeSqliteHandle(new DatabaseSync(":memory:"));
const executor = createBunSqliteExecutor(() => owned);
try {
	for (const factory of [
		async () => fresh,
		async () => owned,
		async () => {
			throw new Error("open failed");
		},
	]) {
		assert.throws(() => createBunSqliteExecutor(factory), sourceError);
	}
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(closes, 1);
	assert.equal(database.isOpen, false);
	assert.deepEqual(unhandled, []);
	assert.equal((await executor.query("SELECT 1 AS n")).rows[0].n, 1);
} finally {
	await executor.close();
	if (database.isOpen) database.close();
}
