import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import {
	createBunSqliteQueryExecutorWithHost,
	isBunSqliteQueryExecutor,
} from "../src/bun-query-executor.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import { ensureSqliteProtectedBatchReceiptFloor } from "../src/hierarchy-store.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import type { ParameterizedSqliteExecutor } from "../src/sql.js";
import { portWorkerHost } from "./bun-query-support.js";

describe.each(["bun", "libsql", "worker"] as const)(
	"admission floor upgrade on SQLite %s",
	(driver) => {
		const directory = mkdtempSync(join(tmpdir(), "rolebook-floor-"));
		const path = join(directory, "floor.sqlite");
		const db = new Database(path);
		db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON");
		const client = createClient({ url: `file:${path}` });
		const executor: ParameterizedSqliteExecutor =
			driver === "bun"
				? createBunSqliteExecutor(path)
				: driver === "worker"
					? createBunSqliteQueryExecutorWithHost(
							{ filename: path, maxConnections: 1 },
							portWorkerHost(),
						)
					: createLibsqlExecutor(() => client);
		const table = "old_hierarchy_admission";
		afterAll(async () => {
			if (isBunSqliteQueryExecutor(executor) || driver === "bun")
				await (executor as ParameterizedSqliteExecutor & { close(): Promise<void> }).close();
			client.close();
			db.close();
			rmSync(directory, { recursive: true, force: true });
		});

		test("an existing admission row defaults to floor 2 and a second upgrade does not change it", async () => {
			db.exec(
				`CREATE TABLE ${table} (tenant_id TEXT PRIMARY KEY NOT NULL, state TEXT NOT NULL);
INSERT INTO ${table} (tenant_id, state) VALUES ('t1', 'active');`,
			);
			await ensureSqliteProtectedBatchReceiptFloor(executor, table);
			await ensureSqliteProtectedBatchReceiptFloor(executor, table);
			expect(db.query(`SELECT protected_batch_receipt_floor AS floor FROM ${table}`).get()).toEqual(
				{ floor: 2 },
			);
		});
	},
);
