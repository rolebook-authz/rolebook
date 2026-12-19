import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createLibsqlExecutor } from "../src/libsql.js";
import { isRetryableBusyError, withImmediateRetry } from "../src/sql.js";
import { temporaryDirectory } from "./support.js";

/*
 * SQLITE_BUSY on the client's idle connection, on real files and real second clients, with rule 1
 * kept: the application writes on a client of its own. Native libSQL can keep a busy statement
 * unfinalized on the connection it ran on, after which every COMMIT there fails with
 * "SQLITE_BUSY: cannot commit transaction - SQL statements in progress"; the executor replaces its
 * idle connection after a busy statement, so one busy write does not make every later bare query
 * fail. libsql-busy.node.mjs runs the same cases under Node.
 */

const directory = temporaryDirectory();
afterAll(() => directory.dispose());
let files = 0;

async function prepared(mode: "WAL" | "DELETE" = "WAL") {
	const url = `file:${join(directory.path, `busy-${++files}.db`)}`;
	const setup = createClient({ url });
	await setup.execute(`PRAGMA journal_mode = ${mode}`);
	await setup.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT)");
	setup.close();
	return url;
}

const settle = (promise: Promise<unknown>) =>
	promise.then(
		() => "ok",
		(error: { code?: string }) => error.code ?? String(error),
	);

describe("libSQL: a busy statement on the client's connection", () => {
	for (const mode of ["WAL", "DELETE"] as const)
		for (const path of ["bare", "transaction"] as const)
			test(`a second reader during a ${path} write in ${mode} mode`, async () => {
				const url = await prepared(mode);
				const executor = createLibsqlExecutor(() => createClient({ url }));
				const other = createClient({ url });
				try {
					await other.execute("BEGIN DEFERRED");
					await other.execute("SELECT id FROM t");
					const insert = "INSERT INTO t VALUES (1, 'rb')";
					const answer = await settle(
						path === "bare"
							? executor.query(insert)
							: executor.transaction({ behavior: "immediate" }, (tx) => tx.query(insert)),
					);
					expect(answer).toBe(mode === "WAL" ? "ok" : "SQLITE_BUSY");
					await other.execute("ROLLBACK");
					expect(
						(await other.execute("SELECT id FROM t")).rows.map((row) => Number(row.id)),
					).toEqual(mode === "WAL" ? [1] : []);
					// In DELETE mode a failed COMMIT can retain a lock until native cleanup.
					// Do not assert when GC will release it. WAL supports another writer immediately.
					if (mode === "WAL") await other.execute("INSERT INTO t VALUES (2, 'app')");
				} finally {
					other.close();
					await executor.close();
				}
			});

	test("an application write on its own client at each microtask offset of one bare Rolebook write: the next bare read succeeds", async () => {
		const outcomes = new Set<string>();
		for (let offset = 0; offset <= 11; offset += 1) {
			const url = await prepared();
			const executor = createLibsqlExecutor(() => createClient({ url }));
			await executor.query("SELECT 1");
			const application = createClient({ url });
			const write = settle(executor.query("INSERT INTO t (note) VALUES ('rolebook')"));
			for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
			const applicationWrite = await settle(
				application.execute("INSERT INTO t (note) VALUES ('application')"),
			);
			const written = await write;
			outcomes.add(written);
			// Whatever the write answered (busy is the one allowed failure), later reads succeed.
			expect([offset, written === "ok" || written === "SQLITE_BUSY"]).toEqual([offset, true]);
			for (let read = 0; read < 3; read += 1)
				expect([offset, read, await settle(executor.query("SELECT count(*) AS n FROM t"))]).toEqual(
					[offset, read, "ok"],
				);
			expect([
				offset,
				await settle(executor.query("INSERT INTO t (note) VALUES ('later')")),
			]).toEqual([offset, "ok"]);
			expect(applicationWrite === "ok" || applicationWrite === "SQLITE_BUSY").toBe(true);
			application.close();
			await executor.close();
		}
		// At least one offset makes the Rolebook write busy; otherwise this test proves nothing.
		expect(outcomes.has("SQLITE_BUSY")).toBe(true);
	});

	test("a bare write while the executor's own transaction() is open: later bare reads, a retried write and the next transaction() succeed first time", async () => {
		const url = await prepared();
		const executor = createLibsqlExecutor(() => createClient({ url }));
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const inside = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const held = executor.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("INSERT INTO t (note) VALUES ('transaction')");
			entered();
			await gate;
		});
		await inside;
		// Another request's bare write, outside the transaction's context: SQLite's write lock is held.
		const bare = await settle(executor.query("INSERT INTO t (note) VALUES ('bare')"));
		expect(bare).toBe("SQLITE_BUSY");
		release();
		await held;
		for (let read = 0; read < 3; read += 1)
			expect(await settle(executor.query("SELECT count(*) AS n FROM t"))).toBe("ok");
		let attempts = 0;
		await withImmediateRetry(executor, async (tx) => {
			attempts += 1;
			await tx.query("INSERT INTO t (note) VALUES ('retried')");
		});
		expect(attempts).toBe(1);
		await executor.transaction({ behavior: "immediate" }, (tx) =>
			tx.query("INSERT INTO t (note) VALUES ('next')"),
		);
		expect((await executor.query("SELECT count(*) AS n FROM t")).rows).toEqual([{ n: 3 }]);
		await executor.close();
	});

	test("a busy transaction() BEGIN with a bare read queued behind it: the read succeeds and the executor stays usable", async () => {
		const url = await prepared();
		const holder = createClient({ url });
		const executor = createLibsqlExecutor(() => createClient({ url }));
		await executor.query("SELECT 1");
		const held = await holder.transaction("write");
		// Issued back to back: the busy BEGIN replaces the idle connection in its own turn, never
		// under the read that runs next on it.
		const transaction = settle(
			executor.transaction({ behavior: "immediate" }, (tx) => tx.query("SELECT 1")),
		);
		const read = settle(executor.query("SELECT count(*) AS n FROM t"));
		expect(await transaction).toBe("SQLITE_BUSY");
		expect(await read).toBe("ok");
		await held.rollback();
		held.close();
		holder.close();
		expect(await settle(executor.query("SELECT 1"))).toBe("ok");
		await executor.transaction({ behavior: "immediate" }, (tx) =>
			tx.query("INSERT INTO t (note) VALUES ('after')"),
		);
		await executor.close();
	});

	test("FAULT INJECTION: a replacement of the idle connection that throws retires the executor with SqliteCleanupFailedError", async () => {
		const url = await prepared();
		const holder = createClient({ url });
		const client = createClient({ url });
		const reconnectError = new Error("injected: reconnect failed");
		const failing = new Proxy(client, {
			get(target, key) {
				if (key === "reconnect")
					return async () => {
						throw reconnectError;
					};
				const item = Reflect.get(target, key);
				return typeof item === "function" ? item.bind(target) : item;
			},
		});
		const executor = createLibsqlExecutor(() => failing);
		await executor.query("SELECT 1");
		const held = await holder.transaction("write");
		const error = await executor.query("INSERT INTO t (note) VALUES ('busy')").then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect((error as { name?: string }).name).toBe("SqliteCleanupFailedError");
		expect((error as { rollbackError?: unknown }).rollbackError).toBe(reconnectError);
		expect(isRetryableBusyError(error)).toBe(false);
		expect(await settle(executor.query("SELECT 1"))).toBe("SQLITE_EXECUTOR_RETIRED");
		await held.rollback();
		held.close();
		holder.close();
		client.close();
	});
});
