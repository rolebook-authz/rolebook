import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, createClient } from "@libsql/client";
import { SqliteCommitOutcomeUnknownError } from "../src/bun.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { withImmediateRetry } from "../src/sql.js";

const tempDirs: string[] = [];

function openTempFileClient(): { client: Client; path: string } {
	const dir = mkdtempSync(join(tmpdir(), "rolebook-libsql-"));
	tempDirs.push(dir);
	const path = join(dir, "test.db");
	return { client: createClient({ url: `file:${path}` }), path };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("createLibsqlExecutor on @libsql/client 0.17", () => {
	test("SQLITE_BUSY on BEGIN retires the idle handle without closing a direct sibling transaction on the same client", async () => {
		const { client } = openTempFileClient();
		try {
			const executor = createLibsqlExecutor(() => client);
			await executor.query("PRAGMA journal_mode = WAL");
			await executor.query("PRAGMA busy_timeout = 0");
			await executor.query("CREATE TABLE items (id TEXT PRIMARY KEY)");

			// Open a write transaction directly on the raw Client (invisible to Rolebook's executor).
			const directTx = await client.transaction("write");
			await directTx.execute({ sql: "INSERT INTO items (id) VALUES (?)", args: ["from-direct"] });

			// Rolebook's BEGIN IMMEDIATE must hit SQLITE_BUSY without closing directTx's pooled handle.
			await expect(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO items (id) VALUES (?)", ["never"]);
				}),
			).rejects.toMatchObject({ code: "SQLITE_BUSY" });

			// The direct transaction must remain alive and commit cleanly.
			await directTx.execute({ sql: "INSERT INTO items (id) VALUES (?)", args: ["still-open"] });
			await directTx.commit();

			// Subsequent Rolebook writes succeed on the same client.
			await executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO items (id) VALUES (?)", ["from-rolebook"]);
			});

			const rows = (await executor.query<{ id: string }>("SELECT id FROM items ORDER BY id")).rows;
			expect(rows.map((row) => row.id)).toEqual(["from-direct", "from-rolebook", "still-open"]);
		} finally {
			client.close();
		}
	});

	test("concurrent Rolebook write transactions on one client serialize via busy retry without closing siblings", async () => {
		const { client } = openTempFileClient();
		try {
			const executor = createLibsqlExecutor(() => client);
			await executor.query("PRAGMA journal_mode = WAL");
			await executor.query("PRAGMA busy_timeout = 0");
			await executor.query("CREATE TABLE items (id TEXT PRIMARY KEY)");

			let releaseFirst!: () => void;
			const firstHeld = new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			let firstStarted!: () => void;
			const firstEntered = new Promise<void>((resolve) => {
				firstStarted = resolve;
			});

			const first = withImmediateRetry(executor, async (tx) => {
				await tx.query("INSERT INTO items (id) VALUES (?)", ["first"]);
				firstStarted();
				await firstHeld;
				return "first";
			});

			await firstEntered;

			let retries = 0;
			const second = withImmediateRetry(
				executor,
				async (tx) => {
					await tx.query("INSERT INTO items (id) VALUES (?)", ["second"]);
					return "second";
				},
				{
					attempts: 20,
					backoffMs: () => {
						retries += 1;
						if (retries === 1) releaseFirst();
						return 5;
					},
				},
			);

			expect(await Promise.all([first, second])).toEqual(["first", "second"]);
			expect(retries).toBeGreaterThanOrEqual(1);
			const rows = (await executor.query<{ id: string }>("SELECT id FROM items ORDER BY id")).rows;
			expect(rows.map((row) => row.id)).toEqual(["first", "second"]);
		} finally {
			client.close();
		}
	});

	test("SQLITE_BUSY on BEGIN from another client retires the idle handle so later commits succeed", async () => {
		const { client, path } = openTempFileClient();
		const holderClient = createClient({ url: `file:${path}` });
		try {
			const executor = createLibsqlExecutor(() => client);
			await executor.query("PRAGMA journal_mode = WAL");
			await executor.query("PRAGMA busy_timeout = 0");
			await executor.query("CREATE TABLE items (id TEXT PRIMARY KEY)");

			const holderTx = await holderClient.transaction("write");
			await holderTx.execute({ sql: "INSERT INTO items (id) VALUES (?)", args: ["from-holder"] });

			await expect(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO items (id) VALUES (?)", ["never"]);
				}),
			).rejects.toMatchObject({ code: "SQLITE_BUSY" });

			await holderTx.commit();

			// Both deferred batch query() and immediate transaction() must commit cleanly afterward
			// (no lingering "SQLITE_BUSY: cannot commit transaction - SQL statements in progress").
			expect((await executor.query<{ id: string }>("SELECT id FROM items")).rows).toEqual([
				{ id: "from-holder" },
			]);
			await executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO items (id) VALUES (?)", ["after-busy"]);
			});
			expect(
				(await executor.query<{ id: string }>("SELECT id FROM items ORDER BY id")).rows.map(
					(row) => row.id,
				),
			).toEqual(["after-busy", "from-holder"]);
		} finally {
			holderClient.close();
			client.close();
		}
	});

	test("top-level query() rejects standalone transaction-control SQL before reaching the driver", async () => {
		const { client } = openTempFileClient();
		try {
			const executor = createLibsqlExecutor(() => client);
			for (const sql of [
				"BEGIN",
				"BEGIN IMMEDIATE",
				"COMMIT",
				"ROLLBACK",
				"SAVEPOINT s1",
				"RELEASE SAVEPOINT s1",
			]) {
				await expect(executor.query(sql)).rejects.toThrow(/transaction/i);
			}
		} finally {
			client.close();
		}
	});

	test("deferred constraint failure at COMMIT surfaces the SQLite error instead of COMMIT_OUTCOME_UNKNOWN", async () => {
		const { client } = openTempFileClient();
		try {
			const executor = createLibsqlExecutor(() => client);
			await executor.query("PRAGMA foreign_keys = ON");
			await executor.query("CREATE TABLE parent (id TEXT PRIMARY KEY)");
			await executor.query(
				"CREATE TABLE child (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)",
			);

			const error = await executor
				.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO child (id, parent_id) VALUES (?, ?)", ["c1", "missing"]);
				})
				.then(
					() => undefined,
					(caught) => caught,
				);

			expect(error).toBeDefined();
			expect(error).not.toBeInstanceOf(SqliteCommitOutcomeUnknownError);
			expect((error as { code?: string }).code).toMatch(/^SQLITE_CONSTRAINT/);
			expect((await executor.query("SELECT id FROM child")).rows).toEqual([]);
		} finally {
			client.close();
		}
	});

	test("ambiguous post-COMMIT failure and SQLITE_IOERR at COMMIT fail closed with SqliteCommitOutcomeUnknownError", async () => {
		const { client } = openTempFileClient();
		try {
			for (const commitFailure of [
				new Error("Lost COMMIT acknowledgement"),
				Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR", rawCode: 10 }),
				"non-object failure",
			]) {
				const wrapped = new Proxy(client, {
					get(target, key) {
						if (key === "transaction") {
							return async (...args: Parameters<typeof client.transaction>) => {
								const tx = await target.transaction(...args);
								return new Proxy(tx, {
									get(transaction, property) {
										if (property === "commit") {
											return async () => {
												await transaction.commit();
												throw commitFailure;
											};
										}
										const item = Reflect.get(transaction, property);
										return typeof item === "function" ? item.bind(transaction) : item;
									},
								});
							};
						}
						const item = Reflect.get(target, key);
						return typeof item === "function" ? item.bind(target) : item;
					},
				});

				const executor = createLibsqlExecutor(() => wrapped);
				const error = await executor
					.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("SELECT 1");
					})
					.then(
						() => undefined,
						(caught) => caught,
					);

				expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
				expect((error as SqliteCommitOutcomeUnknownError).code).toBe("COMMIT_OUTCOME_UNKNOWN");
			}
		} finally {
			client.close();
		}
	});
});
