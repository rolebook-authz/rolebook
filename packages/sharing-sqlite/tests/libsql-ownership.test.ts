import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type Client, createClient } from "@libsql/client";
import {
	SqliteCleanupFailedError,
	SqliteCommitOutcomeUnknownError,
	SqliteExecutorRetiredError,
	SqliteExecutorSourceError,
	SqliteForeignTransactionError,
	SqliteStatementInputError,
	SqliteTransactionEndedError,
	SqliteTransactionStateUnknownError,
} from "../src/bun.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { isRetryableBusyError } from "../src/sql.js";
import { temporaryDirectory } from "./support.js";

/*
 * The libSQL executor on @libsql/client 0.17.4, on a client only it uses. Tests marked FAULT
 * INJECTION keep the client (or the transaction object) the executor uses, to break that rule on
 * purpose and show what the checks catch. Never copy that pattern.
 */

const directory = temporaryDirectory();
afterAll(() => directory.dispose());
let files = 0;

function file() {
	return `file:${join(directory.path, `own-${++files}.db`)}`;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(error: unknown) => error,
	);
}

async function prepared(url: string) {
	const setup = createClient({ url });
	await setup.execute("PRAGMA journal_mode = WAL");
	await setup.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT)");
	setup.close();
}

async function ids(url: string) {
	const observer = createClient({ url });
	try {
		return (await observer.execute("SELECT id FROM t ORDER BY id")).rows.map((row) =>
			Number(row.id),
		);
	} finally {
		observer.close();
	}
}

/**
 * FAULT INJECTION: a client whose transaction objects the test keeps, and whose `closed` reads can
 * be made to throw.
 */
function retained(url: string) {
	const client = createClient({ url });
	const transactions: Array<Awaited<ReturnType<Client["transaction"]>>> = [];
	const control: {
		readClosed?: (() => boolean) | undefined;
		commit?: ((commit: () => Promise<void>) => Promise<void>) | undefined;
	} = {};
	const wrapped = new Proxy(client, {
		get(target, key) {
			if (key === "transaction")
				return async (mode: "write" | "deferred") => {
					const transaction = await target.transaction(mode);
					transactions.push(transaction);
					return new Proxy(transaction, {
						get(inner, property) {
							if (property === "closed")
								return control.readClosed ? control.readClosed() : inner.closed;
							if (property === "commit" && control.commit) {
								const override = control.commit;
								return () => override(() => inner.commit());
							}
							const item = Reflect.get(inner, property);
							return typeof item === "function" ? item.bind(inner) : item;
						},
					});
				};
			const item = Reflect.get(target, key);
			return typeof item === "function" ? item.bind(target) : item;
		},
	});
	return {
		client,
		transactions,
		control,
		executor: createLibsqlExecutor(() => wrapped),
		current: () => transactions.at(-1),
	};
}

describe("libSQL executor: rule 1", () => {
	for (const url of [":memory:", "file::memory:"]) {
		test(`rejects ${url} before user work and retires the executor`, async () => {
			for (const sql of ["CREATE TABLE t(x)", "PRAGMA user_version=1"]) {
				const executor = createLibsqlExecutor(() => createClient({ url }));
				try {
					await expect(executor.query(sql)).rejects.toThrow("file-backed main database");
					await expect(executor.query("SELECT 1")).rejects.toBeInstanceOf(
						SqliteExecutorRetiredError,
					);
				} finally {
					await executor.close();
				}
			}
		});
	}

	test("another client's transaction cannot reenter an ancestor client", async () => {
		const a = createLibsqlExecutor(() => createClient({ url: file() }));
		const b = createLibsqlExecutor(() => createClient({ url: file() }));
		const mode = { behavior: "deferred" } as const;
		try {
			await a.transaction(mode, async (tx) => {
				await b.transaction(mode, async () => {
					await expect(a.query("SELECT 1")).rejects.toThrow("transaction open");
					await expect(a.transaction(mode, async () => {})).rejects.toThrow("transaction open");
					await expect(Promise.race([a.close(), Bun.sleep(1000)])).rejects.toThrow(
						"transaction open",
					);
				});
				await tx.query("SELECT 1");
			});
			await a.query("SELECT 1");
		} finally {
			await Promise.all([a.close(), b.close()]);
		}
	});
	test("a client object is refused with SqliteExecutorSourceError; a function's client is the executor's", async () => {
		const client = createClient({ url: ":memory:" });
		try {
			expect(() => createLibsqlExecutor(client as never)).toThrow(SqliteExecutorSourceError);
			expect(() => createLibsqlExecutor(null as never)).toThrow(SqliteExecutorSourceError);
			expect(() => createLibsqlExecutor((() => undefined) as never)).toThrow(
				SqliteExecutorSourceError,
			);
		} finally {
			client.close();
		}
		const executor = createLibsqlExecutor(() => createClient({ url: file() }));
		expect((await executor.query("SELECT 1 AS x")).rows).toEqual([{ x: 1 }]);
		await executor.close();
		await expect(executor.query("SELECT 1")).rejects.toThrow(/closed/);
	});

	test("bare query() runs on the client's connection: a TEMP table lasts until a transaction() takes that connection", async () => {
		const executor = createLibsqlExecutor(() => createClient({ url: file() }));
		await executor.query("CREATE TEMP TABLE scratch (x)");
		await executor.query("INSERT INTO scratch VALUES (1)");
		expect((await executor.query("SELECT count(*) AS n FROM scratch")).rows).toEqual([{ n: 1 }]);
		// libSQL detaches the client's connection for the transaction and opens a new one after it.
		expect(
			(
				await executor.transaction({ behavior: "deferred" }, (tx) =>
					tx.query("SELECT count(*) AS n FROM scratch"),
				)
			).rows,
		).toEqual([{ n: 1 }]);
		await expect(executor.query("SELECT count(*) AS n FROM scratch")).rejects.toThrow(
			/no such table/,
		);
		await executor.close();
	});
});

describe("libSQL executor: a client that does not keep a transaction across execute() calls", () => {
	test("FAULT INJECTION: a client whose BEGIN does not hold (as a pooled @libsql/client 0.18 client) is refused before any statement, and retired", async () => {
		const url = file();
		await prepared(url);
		const client = createClient({ url });
		const executed: string[] = [];
		// Each execute() on its own connection, rolled back when given back: BEGIN does not hold.
		const pooled = new Proxy(client, {
			get(target, key) {
				if (key === "execute")
					return async (statement: string | { sql: string }) => {
						const sql = typeof statement === "string" ? statement : statement.sql;
						executed.push(sql);
						if (sql === "BEGIN DEFERRED") return target.execute("SELECT 1");
						return target.execute(statement as never);
					};
				const item = Reflect.get(target, key);
				return typeof item === "function" ? item.bind(target) : item;
			},
		});
		const executor = createLibsqlExecutor(() => pooled);
		const error = await rejection(executor.query("INSERT INTO t VALUES (1, 'x')"));
		expect(error).toBeInstanceOf(TypeError);
		expect((error as Error).message).toContain(">=0.17.0 <0.18.0");
		expect(executed).toEqual(["BEGIN DEFERRED", "COMMIT"]);
		await expect(
			executor.transaction({ behavior: "immediate" }, async () => undefined),
		).rejects.toBeInstanceOf(SqliteExecutorRetiredError);
		expect(await ids(url)).toEqual([]);
		client.close();
	});

	test("FAULT INJECTION: a COMMIT on the client between a bare query's statement and its COMMIT is SqliteTransactionEndedError, and retires", async () => {
		const url = file();
		await prepared(url);
		const client = createClient({ url });
		let armed = false;
		const retainedClient = new Proxy(client, {
			get(target, key) {
				if (key === "execute")
					return async (statement: string | { sql: string }) => {
						const sql = typeof statement === "string" ? statement : statement.sql;
						const answer = await target.execute(statement as never);
						if (armed && sql.startsWith("INSERT")) await target.execute("COMMIT");
						return answer;
					};
				const item = Reflect.get(target, key);
				return typeof item === "function" ? item.bind(target) : item;
			},
		});
		const executor = createLibsqlExecutor(() => retainedClient);
		await executor.query("SELECT 1");
		armed = true;
		const error = await rejection(executor.query("INSERT INTO t VALUES (1, 'x')"));
		expect(error).toBeInstanceOf(SqliteTransactionEndedError);
		expect(isRetryableBusyError(error)).toBe(false);
		// The other code's COMMIT saved the row.
		expect(await ids(url)).toEqual([1]);
		await expect(executor.query("SELECT 1")).rejects.toBeInstanceOf(SqliteExecutorRetiredError);
		client.close();
	});
});

describe("libSQL executor: a BEGIN refused because a transaction is open (5d)", () => {
	test("FAULT INJECTION: bare query() and transaction() on a client in the application's transaction refuse, roll nothing back, and retire", async () => {
		const url = file();
		await prepared(url);
		const client = createClient({ url });
		const executor = createLibsqlExecutor(() => client);
		// The application's transaction on the client's idle connection.
		await client.execute("BEGIN");
		await client.execute("INSERT INTO t VALUES (1, 'app')");
		const error = await rejection(executor.query("SELECT id FROM t"));
		expect(error).toBeInstanceOf(SqliteForeignTransactionError);
		expect(isRetryableBusyError(error)).toBe(false);
		await expect(
			executor.transaction({ behavior: "immediate" }, async () => undefined),
		).rejects.toBeInstanceOf(SqliteExecutorRetiredError);
		// client.batch() would have rolled the application's transaction back; it is intact.
		await client.execute("INSERT INTO t VALUES (2, 'app')");
		await client.execute("COMMIT");
		expect(await ids(url)).toEqual([1, 2]);
		// A new executor on the same client object is refused before any statement.
		expect(() => createLibsqlExecutor(() => client)).toThrow(SqliteExecutorRetiredError);
		client.close();
	});

	test("FAULT INJECTION: transaction() alone, against the application's transaction, refuses the same way", async () => {
		const url = file();
		await prepared(url);
		const client = createClient({ url });
		const executor = createLibsqlExecutor(() => client);
		await client.execute("BEGIN");
		await client.execute("INSERT INTO t VALUES (1, 'app')");
		const error = await rejection(
			executor.transaction({ behavior: "deferred" }, (tx) => tx.query("SELECT 1")),
		);
		expect(error).toBeInstanceOf(SqliteForeignTransactionError);
		await client.execute("COMMIT");
		expect(await ids(url)).toEqual([1]);
		client.close();
	});

	test("its own BEGIN refused by SQLITE_BUSY is not 5d: the busy error is thrown, retryable, and the executor stays usable", async () => {
		const url = file();
		await prepared(url);
		const holder = createClient({ url });
		const held = await holder.transaction("write");
		const executor = createLibsqlExecutor(() => createClient({ url }));
		const error = await rejection(
			executor.transaction({ behavior: "immediate" }, (tx) => tx.query("SELECT 1")),
		);
		expect((error as { code?: string }).code).toBe("SQLITE_BUSY");
		expect(isRetryableBusyError(error)).toBe(true);
		await held.rollback();
		held.close();
		holder.close();
		await executor.transaction({ behavior: "immediate" }, (tx) =>
			tx.query("INSERT INTO t VALUES (1, 'ok')"),
		);
		expect(await ids(url)).toEqual([1]);
		await executor.close();
	});
});

describe("libSQL executor: inside its transaction, `closed` is the state read", () => {
	for (const [name, sql, saved] of [
		["ROLLBACK", "ROLLBACK", []],
		["COMMIT", "COMMIT", [1]],
	] as const)
		test(`FAULT INJECTION: a ${name} through the kept transaction object: SqliteTransactionEndedError, nothing more sent, retired`, async () => {
			const url = file();
			await prepared(url);
			const world = retained(url);
			const failure = new Error("callback failed");
			const error = await rejection(
				world.executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (1, 'rb')");
					await world.current()?.execute(sql);
					await tx.query("INSERT INTO t VALUES (2, 'rb')");
					throw failure;
				}),
			);
			expect(error).toBeInstanceOf(SqliteTransactionEndedError);
			expect((error as { cause?: unknown }).cause).toBeUndefined();
			expect(await ids(url)).toEqual([...saved]);
			await expect(world.executor.query("SELECT 1")).rejects.toBeInstanceOf(
				SqliteExecutorRetiredError,
			);
			world.client.close();
		});

	test("SQLite's own rollback after its statement failed: SQLite's error, not retired, and a retry begins a new transaction (6c)", async () => {
		const url = file();
		await prepared(url);
		const executor = createLibsqlExecutor(() => createClient({ url }));
		await executor.query("INSERT INTO t VALUES (1, 'first')");
		const error = await rejection(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (2, 'lost')");
				await tx.query("INSERT OR ROLLBACK INTO t VALUES (1, 'duplicate')");
			}),
		);
		expect((error as { code?: string }).code).toMatch(/^SQLITE_CONSTRAINT/);
		expect(await ids(url)).toEqual([1]);
		await executor.transaction({ behavior: "immediate" }, (tx) =>
			tx.query("INSERT INTO t VALUES (3, 'retry')"),
		);
		expect(await ids(url)).toEqual([1, 3]);
		// The same in a bare query(): ROLLBACK finds no transaction, so SQLite's error stands.
		const bare = await rejection(executor.query("INSERT OR ROLLBACK INTO t VALUES (1, 'dup')"));
		expect((bare as { code?: string }).code).toMatch(/^SQLITE_CONSTRAINT/);
		expect((await executor.query("SELECT count(*) AS n FROM t")).rows).toEqual([{ n: 2 }]);
		await executor.close();
	});

	test("FAULT INJECTION: an unreadable state retires: before a statement StateUnknown, after a failing one CleanupFailed, after COMMIT threw CommitOutcomeUnknown", async () => {
		const url = file();
		await prepared(url);
		const readError = new Error("injected: closed cannot be read");
		const unreadable = () => {
			throw readError;
		};
		{
			const world = retained(url);
			const error = await rejection(
				world.executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (1, 'x')");
					world.control.readClosed = unreadable;
					await tx.query("INSERT INTO t VALUES (2, 'x')");
				}),
			);
			world.control.readClosed = undefined;
			expect(error).toBeInstanceOf(SqliteTransactionStateUnknownError);
			expect((error as SqliteTransactionStateUnknownError).readError).toBe(readError);
			await expect(world.executor.query("SELECT 1")).rejects.toBeInstanceOf(
				SqliteExecutorRetiredError,
			);
			await world.current()?.rollback();
			world.client.close();
		}
		{
			const world = retained(url);
			const error = await rejection(
				world.executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (1, 'x')");
					let reads = 0;
					// The read before the failing statement passes; the one after it throws.
					world.control.readClosed = () => {
						reads += 1;
						if (reads > 1) throw readError;
						return false;
					};
					await tx.query("INSERT INTO t VALUES (1, 'duplicate')");
				}),
			);
			world.control.readClosed = undefined;
			expect(error).toBeInstanceOf(SqliteCleanupFailedError);
			expect((error as SqliteCleanupFailedError).readError).toBe(readError);
			expect((error as SqliteCleanupFailedError).rollbackError).toBeUndefined();
			await world.current()?.rollback();
			world.client.close();
		}
		{
			const world = retained(url);
			const commitError = Object.assign(new Error("injected I/O"), { code: "SQLITE_IOERR" });
			const error = await rejection(
				world.executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (1, 'x')");
					world.control.commit = async (commit) => {
						await commit();
						world.control.readClosed = unreadable;
						throw commitError;
					};
				}),
			);
			world.control.readClosed = undefined;
			expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
			expect((error as { cause?: unknown }).cause).toBe(commitError);
			expect((error as SqliteCommitOutcomeUnknownError).readError).toBe(readError);
			await expect(world.executor.query("SELECT 1")).rejects.toBeInstanceOf(
				SqliteExecutorRetiredError,
			);
			expect(await ids(url)).toEqual([1]);
			world.client.close();
		}
	});
});

describe("libSQL executor: statement text and values (5e, 5g)", () => {
	test("transaction control is refused on query() and inside a transaction", async () => {
		const executor = createLibsqlExecutor(() => createClient({ url: file() }));
		for (const sql of ["BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT s", "RELEASE s", "END"])
			await expect(executor.query(sql)).rejects.toThrow();
		await expect(
			executor.transaction({ behavior: "deferred" }, (tx) => tx.query("COMMIT")),
		).rejects.toThrow();
		await executor.close();
	});

	test("values are strings, numbers, signed 64-bit bigints, booleans (INTEGER 1 and 0), null and Uint8Array; anything else is refused before anything runs", async () => {
		const url = file();
		await prepared(url);
		const executor = createLibsqlExecutor(() => createClient({ url }));
		await executor.query("CREATE TABLE v (id INTEGER PRIMARY KEY, x)");
		for (const [index, value, type] of [
			[1, "text", "text"],
			[2, 7, "integer"],
			[3, 1.5, "real"],
			[4, 2n ** 40n, "integer"],
			[5, true, "integer"],
			[6, false, "integer"],
			[7, null, "null"],
			[8, new Uint8Array([1, 2]), "blob"],
			[9, 2n ** 63n - 1n, "integer"],
			[10, -(2n ** 63n), "integer"],
		] as const) {
			await executor.query("INSERT INTO v VALUES (?, ?)", [index, value]);
			expect(
				(await executor.query("SELECT typeof(x) AS type FROM v WHERE id = ?", [index])).rows,
			).toEqual([{ type }]);
		}
		expect((await executor.query("SELECT x FROM v WHERE id IN (5, 6) ORDER BY id")).rows).toEqual([
			{ x: 1 },
			{ x: 0 },
		]);
		expect(
			(await executor.query("SELECT CAST(x AS TEXT) AS x FROM v WHERE id IN (9, 10) ORDER BY id"))
				.rows,
		).toEqual([{ x: "9223372036854775807" }, { x: "-9223372036854775808" }]);
		// Inside a transaction too: a boolean is the INTEGER 1 or 0.
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("INSERT INTO v VALUES (11, ?), (12, ?)", [true, false]);
		});
		expect(
			(await executor.query("SELECT typeof(x) AS type, x FROM v WHERE id IN (11, 12) ORDER BY id"))
				.rows,
		).toEqual([
			{ type: "integer", x: 1 },
			{ type: "integer", x: 0 },
		]);
		const detached = new ArrayBuffer(2);
		const view = new Uint8Array(detached);
		structuredClone(detached, { transfer: [detached] });
		const sparse: unknown[] = [];
		sparse[1] = 1;
		for (const values of [
			[undefined],
			[new Date(0)],
			[new ArrayBuffer(1)],
			[new Uint16Array([1])],
			[{ a: 1 }],
			{ a: 1 },
			sparse,
			[2n ** 63n],
			[-(2n ** 63n) - 1n],
			[2n ** 64n],
			[view],
		])
			for (const run of [
				() => executor.query("INSERT INTO v VALUES (100, ?)", values as never),
				() =>
					executor.transaction({ behavior: "immediate" }, (tx) =>
						tx.query("INSERT INTO v VALUES (100, ?)", values as never),
					),
			])
				expect(await rejection(run())).toBeInstanceOf(SqliteStatementInputError);
		expect(await rejection(executor.query(new String("SELECT 1") as never))).toBeInstanceOf(
			SqliteStatementInputError,
		);
		expect((await executor.query("SELECT count(*) AS n FROM v WHERE id = 100")).rows).toEqual([
			{ n: 0 },
		]);
		await executor.close();
	});
});
