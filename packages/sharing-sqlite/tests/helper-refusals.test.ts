import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { createBunSqliteQueryExecutor } from "../src/bun-query.js";
import { createBunSqliteExecutor, SqliteStatementInputError } from "../src/bun.js";
import {
	withDeferredRetry,
	withImmediateTransaction,
	type ParameterizedSqliteExecutor,
} from "../src/sql.js";
import { temporaryDirectory } from "./support.js";

const dir = temporaryDirectory();
afterAll(() => dir.dispose());

for (const worker of [false, true]) {
	const name = worker ? "worker" : "direct";
	test(`${name}: caught SQL refusals cannot commit and never coerce the SQL`, async () => {
		const filename = join(dir.path, `${name}.db`);
		const db = new Database(filename);
		db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t(x)");
		db.close();
		const executor = worker
			? createBunSqliteQueryExecutor({ filename, maxConnections: 1 })
			: createBunSqliteExecutor(filename);
		try {
			let conversions = 0;
			for (const sql of [
				Symbol(),
				{
					toString() {
						conversions++;
						return "BEGIN";
					},
				},
				"COMMIT",
			]) {
				const operation = async (tx: ParameterizedSqliteExecutor) => {
					await tx.query("INSERT INTO t VALUES (1)");
					const error = await tx.query(sql as string).catch((e: unknown) => e);
					if (typeof sql !== "string") expect(error).toBeInstanceOf(SqliteStatementInputError);
					else expect(String(error)).toContain("Transaction-control");
					await expect(tx.query("SELECT 1")).rejects.toBe(error);
				};
				expect(
					String(await withImmediateTransaction(executor, operation).catch((e: unknown) => e)),
				).toMatch(/SQL text|Transaction-control/);
				expect(
					String(await withDeferredRetry(executor, operation).catch((e: unknown) => e)),
				).toMatch(/SQL text|Transaction-control/);
				expect((await executor.query("SELECT x FROM t")).rows).toEqual([]);
			}
			expect(conversions).toBe(0);
		} finally {
			await executor.close();
		}
	});
}

test("a second connection's callback cannot reenter an ancestor connection", async () => {
	const a = createBunSqliteExecutor(() => new Database(":memory:"));
	const b = createBunSqliteExecutor(() => new Database(":memory:"));
	const mode = { behavior: "deferred" } as const;
	try {
		await a.transaction(mode, async (tx) => {
			await b.transaction(mode, async () => {
				for (const call of [
					() => a.query("SELECT 1"),
					() => a.transaction(mode, async () => {}),
					() => a.close(),
				]) {
					await expect(Promise.race([call(), Bun.sleep(1000)])).rejects.toThrow("transaction open");
				}
			});
			await tx.query("SELECT 1");
		});
		await a.query("SELECT 1");
	} finally {
		await Promise.all([a.close(), b.close()]);
	}
});
