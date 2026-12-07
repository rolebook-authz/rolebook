import type { Database } from "bun:sqlite";
import { expect } from "bun:test";
import {
	isRetryableBusyError,
	type ParameterizedSqliteExecutor,
	withImmediateRetry,
} from "../src/index.js";
import { eventually, HeldWork, rejectionOf, walFile } from "./bun-query-support.js";

/*
 * The ParameterizedSqliteExecutor transaction contract, as the bun:sqlite executor's own suite in
 * sqlite.integration.test.ts states it, written once and run against every executor on a WAL file.
 * Promises are settled with a plain await before asserting (see bun-query-support.ts).
 */

export interface ContractTarget {
	readonly executor: ParameterizedSqliteExecutor;
	/** Another connection to the same file. */
	readonly other: Database;
	dispose(): Promise<void>;
}

export interface ContractSubject {
	readonly name: string;
	/** Concurrent callers wait for the one connection, instead of using another. */
	readonly serializes: boolean;
	open(filename: string): ParameterizedSqliteExecutor;
	close(executor: ParameterizedSqliteExecutor): Promise<void>;
}

export interface ContractCase {
	readonly name: string;
	run(): Promise<void>;
}

async function target(subject: ContractSubject, statements: readonly string[]) {
	const file = walFile(statements);
	const executor = subject.open(file.filename);
	const other = file.connect();
	return {
		executor,
		other,
		async dispose() {
			await subject.close(executor);
			file.dispose();
		},
	} satisfies ContractTarget;
}

const ITEM = ["CREATE TABLE item (value TEXT)"] as const;

export function executorContract(subject: ContractSubject): ContractCase[] {
	const with_ = (
		name: string,
		statements: readonly string[],
		body: (target: ContractTarget) => Promise<void>,
	): ContractCase => ({
		name: `${subject.name}: ${name}`,
		async run() {
			const opened = await target(subject, statements);
			try {
				await body(opened);
			} finally {
				await opened.dispose();
			}
		},
	});

	return [
		with_("isolates an open transaction from a concurrent caller", ITEM, async ({ executor }) => {
			const order: string[] = [];
			const work = new HeldWork();
			const held = work.gate();
			try {
				const transaction = work.add(
					executor.transaction({ behavior: "immediate" }, async (inner) => {
						await inner.query("INSERT INTO item VALUES ('inside')");
						order.push("transaction wrote");
						await held.promise;
						return "committed";
					}),
				);
				await eventually(() => order.length > 0 || work.failures.length > 0);
				expect(work.failures).toEqual([]);
				const outside = work.add(
					executor.query<{ count: number }>("SELECT count(*) AS count FROM item").then((result) => {
						order.push("outside read");
						return result.rows[0]?.count;
					}),
				);
				if (subject.serializes) {
					await new Promise((resolve) => setTimeout(resolve, 5));
					expect(order).toEqual(["transaction wrote"]);
					held.open();
					expect(await transaction).toBe("committed");
					expect(await outside).toBe(1);
					expect(order).toEqual(["transaction wrote", "outside read"]);
				} else {
					// Another connection answers at once, from before the uncommitted write.
					expect(await outside).toBe(0);
					held.open();
					expect(await transaction).toBe("committed");
				}
			} finally {
				await work.drain();
			}
		}),

		with_(
			"fails fast when code inside a transaction uses the outer executor",
			ITEM,
			async ({ executor }) => {
				const message = "use the transaction executor passed to the callback";
				expect(
					(
						await rejectionOf(
							executor.transaction({ behavior: "immediate" }, () => executor.query("SELECT 1")),
						)
					).message,
				).toContain(message);
				expect(
					(
						await rejectionOf(
							executor.transaction({ behavior: "deferred" }, () =>
								executor.transaction({ behavior: "immediate" }, async () => undefined),
							),
						)
					).message,
				).toContain(message);
				expect(
					(
						await rejectionOf(
							executor.transaction({ behavior: "immediate" }, (inner) =>
								inner.transaction({ behavior: "immediate" }, async () => undefined),
							),
						)
					).message,
				).toBe("Nested SQLite transactions are not supported");
				expect(
					(
						await rejectionOf(
							executor.transaction({ behavior: "exclusive" } as never, async () => undefined),
						)
					).message,
				).toBe('SQLite transaction behavior must be "immediate" or "deferred"');
			},
		),

		with_(
			"rejects statements on a finished transaction and rolls back a failed one",
			ITEM,
			async ({ executor }) => {
				let leaked: ParameterizedSqliteExecutor | undefined;
				await executor.transaction({ behavior: "deferred" }, async (inner) => {
					leaked = inner;
				});
				expect(
					(await rejectionOf(leaked?.query("SELECT 1") ?? Promise.resolve())).message,
				).toContain("already finished");
				expect(
					(
						await rejectionOf(
							executor.transaction({ behavior: "immediate" }, async (inner) => {
								await inner.query("INSERT INTO item VALUES ('rolled back')");
								throw new Error("application failure");
							}),
						)
					).message,
				).toBe("application failure");
				expect(await executor.query("SELECT count(*) AS count FROM item")).toEqual({
					rows: [{ count: 0 }],
					rowCount: 1,
				});
			},
		),

		with_(
			"keeps a caught SQL error sticky and rolls the transaction back",
			ITEM,
			async ({ executor }) => {
				let first: Error | undefined;
				let later: Error | undefined;
				const failed = await rejectionOf(
					executor.transaction({ behavior: "immediate" }, async (inner) => {
						await inner.query("INSERT INTO item VALUES ('kept?')");
						first = await rejectionOf(inner.query("INSERT INTO missing VALUES (1)"));
						later = await rejectionOf(inner.query("INSERT INTO item VALUES ('after')"));
						return "swallowed";
					}),
				);
				expect(first?.message).toContain("no such table");
				expect(later).toBe(first);
				expect(failed).toBe(first as Error);
				expect((await executor.query("SELECT count(*) AS count FROM item")).rows).toEqual([
					{ count: 0 },
				]);
				// A refused nested transaction is sticky too.
				const nested = await rejectionOf(
					executor.transaction({ behavior: "immediate" }, async (inner) => {
						await rejectionOf(inner.transaction({ behavior: "deferred" }, async () => 1));
						await inner.query("INSERT INTO item VALUES ('after nested')");
					}),
				);
				expect(nested.message).toBe("Nested SQLite transactions are not supported");
				expect((await executor.query("SELECT count(*) AS count FROM item")).rows).toEqual([
					{ count: 0 },
				]);
			},
		),

		with_(
			"runs statements in call order even when the callback does not await them",
			ITEM,
			async ({ executor }) => {
				const results = await executor.transaction({ behavior: "immediate" }, async (inner) => {
					const pending = [
						inner.query("INSERT INTO item VALUES ('a')"),
						inner.query("INSERT INTO item VALUES ('b')"),
						inner.query("SELECT group_concat(value, ',') AS seen FROM item"),
					];
					return Promise.all(pending);
				});
				expect(results[2]?.rows).toEqual([{ seen: "a,b" }]);
				// Statements the callback leaves running still commit with the transaction.
				await executor.transaction({ behavior: "immediate" }, async (inner) => {
					void inner.query("INSERT INTO item VALUES ('unawaited')");
				});
				expect((await executor.query("SELECT count(*) AS count FROM item")).rows).toEqual([
					{ count: 3 },
				]);
			},
		),

		with_(
			"keys rows by the current columns after the table changes, inside and outside transactions",
			[
				"CREATE TABLE item (id TEXT, secret TEXT, visibility TEXT)",
				"INSERT INTO item VALUES ('a', 'S3CRET', 'private')",
			],
			async ({ executor, other }) => {
				const sql = "SELECT * FROM item WHERE id = ?";
				const outside = () => executor.query(sql, ["a"]);
				const inside = () =>
					executor.transaction({ behavior: "deferred" }, (transaction) =>
						transaction.query(sql, ["a"]),
					);
				for (const read of [outside, inside]) await read();
				other.run(`CREATE TABLE item_new (id TEXT, visibility TEXT, secret TEXT);
INSERT INTO item_new SELECT id, 'public', secret FROM item;
DROP TABLE item;
ALTER TABLE item_new RENAME TO item`);
				const reordered = { id: "a", visibility: "public", secret: "S3CRET" };
				expect(await outside()).toEqual({ rows: [reordered], rowCount: 1 });
				expect(await inside()).toEqual({ rows: [reordered], rowCount: 1 });
				await executor.query("ALTER TABLE item ADD COLUMN extra TEXT DEFAULT 'x'");
				for (const read of [outside, inside]) {
					expect(await read()).toEqual({ rows: [{ ...reordered, extra: "x" }], rowCount: 1 });
				}
			},
		),

		with_(
			"rejects transaction-control statements inside its transactions",
			ITEM,
			async ({ executor, other }) => {
				for (const sql of ["COMMIT", "ROLLBACK", "BEGIN", "SAVEPOINT s"]) {
					expect(
						(
							await rejectionOf(
								executor.transaction({ behavior: "immediate" }, (inner) => inner.query(sql)),
							)
						).message,
					).toContain("Transaction-control statements cannot run");
				}
				// Nothing is left holding the write lock.
				expect(other.run("INSERT INTO item VALUES ('free')").changes).toBe(1);
			},
		),

		with_(
			"rolls back when COMMIT itself fails",
			[
				"CREATE TABLE parent (id TEXT PRIMARY KEY)",
				"CREATE TABLE child (parent_id TEXT REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)",
			],
			async ({ executor, other }) => {
				expect(
					(
						await rejectionOf(
							executor.transaction({ behavior: "immediate" }, async (inner) => {
								await inner.query("INSERT INTO child VALUES ('missing')");
							}),
						)
					).message,
				).toContain("FOREIGN KEY constraint failed");
				expect((await executor.query("SELECT count(*) AS count FROM child")).rows).toEqual([
					{ count: 0 },
				]);
				expect(other.run("INSERT INTO parent VALUES ('free')").changes).toBe(1);
			},
		),

		with_("reports changed rows for statements without results", ITEM, async ({ executor }) => {
			expect(await executor.query("INSERT INTO item VALUES (?), (?)", ["a", "b"])).toEqual({
				rows: [],
				rowCount: 2,
			});
			expect(await executor.query("UPDATE item SET value = 'c' RETURNING value")).toEqual({
				rows: [{ value: "c" }, { value: "c" }],
				rowCount: 2,
			});
		}),

		with_(
			"binds and returns every value type as bun:sqlite does",
			ITEM,
			async ({ executor, other }) => {
				const sql =
					"SELECT ? AS text, ? AS whole, ? AS fraction, ? AS big, ? AS bytes, ? AS nothing_here, typeof(?) AS bigtype, ? AS unicode";
				const values = ["t", 42, 0.5, 2n ** 40n, new Uint8Array([0, 255]), null, 7n, "é😀"];
				const expected = other.query(sql).all(...(values as never[]));
				expect((await executor.query(sql, values)).rows).toEqual(expected as never);
				const inside = await executor.transaction({ behavior: "deferred" }, (tx) =>
					tx.query(sql, values),
				);
				expect(inside.rows).toEqual(expected as never);
			},
		),

		with_("holds one snapshot for a deferred transaction", ITEM, async ({ executor, other }) => {
			const counts = await executor.transaction({ behavior: "deferred" }, async (inner) => {
				const before = await inner.query("SELECT count(*) AS count FROM item");
				other.run("INSERT INTO item VALUES ('concurrent')");
				const after = await inner.query("SELECT count(*) AS count FROM item");
				return [before.rows, after.rows];
			});
			expect(counts).toEqual([[{ count: 0 }], [{ count: 0 }]]);
			expect((await executor.query("SELECT count(*) AS count FROM item")).rows).toEqual([
				{ count: 1 },
			]);
		}),

		with_(
			"reports a held write lock as a retryable busy error",
			ITEM,
			async ({ executor, other }) => {
				other.run("BEGIN IMMEDIATE");
				const busy = await rejectionOf(
					executor.transaction({ behavior: "immediate" }, async () => undefined),
				);
				expect(isRetryableBusyError(busy)).toBe(true);
				let waits = 0;
				await withImmediateRetry(
					executor,
					async (transaction) => {
						await transaction.query("INSERT INTO item VALUES ('after the lock')");
					},
					{
						attempts: 100,
						backoffMs: () => 5,
						wait: async (milliseconds) => {
							waits += 1;
							if (waits >= 2 && other.inTransaction) other.run("ROLLBACK");
							await new Promise((resolve) => setTimeout(resolve, milliseconds));
						},
					},
				);
				expect(waits).toBeGreaterThan(1);
				expect((await executor.query("SELECT value FROM item")).rows).toEqual([
					{ value: "after the lock" },
				]);
			},
		),
	];
}
