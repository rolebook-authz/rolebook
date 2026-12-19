// The libSQL executor under Node, through the built executor: a busy statement on the client's
// connection (libsql-busy.test.ts runs the same cases under Bun) and the ownership rules
// (libsql-ownership.test.ts). Needs a build (`bun run build && bun run test:node`).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";
import {
	SqliteExecutorRetiredError,
	SqliteExecutorSourceError,
	SqliteForeignTransactionError,
} from "../dist/bun.js";
import { isRetryableBusyError, withImmediateRetry } from "../dist/index.js";
import { createLibsqlExecutor } from "../dist/libsql.js";

const directory = mkdtempSync(join(tmpdir(), "rolebook-libsql-node-"));
after(() => rmSync(directory, { recursive: true, force: true }));
let files = 0;

async function prepared() {
	const url = `file:${join(directory, `busy-${++files}.db`)}`;
	const setup = createClient({ url });
	await setup.execute("PRAGMA journal_mode = WAL");
	await setup.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT)");
	setup.close();
	return url;
}

const settle = (promise) =>
	promise.then(
		() => "ok",
		(error) => error?.code ?? String(error),
	);

const count = async (executor) => (await executor.query("SELECT count(*) AS n FROM t")).rows[0]?.n;

// node --test runs this file in a child process. Restore its cwd before the next test.
test("the documented absolute URL keeps both clients on the chosen file across a cwd change", async () => {
	const previous = process.cwd();
	const first = join(directory, "first");
	const second = join(directory, "second");
	const filename = "example.db";
	for (const [location, marker] of [
		[first, 1],
		[second, 2],
	]) {
		mkdirSync(location);
		const setup = createClient({ url: pathToFileURL(join(location, filename)).href });
		try {
			await setup.execute("PRAGMA journal_mode = WAL");
			await setup.execute("CREATE TABLE marker (n INTEGER)");
			await setup.execute({ sql: "INSERT INTO marker VALUES (?)", args: [marker] });
		} finally {
			setup.close();
		}
	}
	const sql = "SELECT n FROM marker";
	try {
		process.chdir(first);
		const url = pathToFileURL(filename).href;
		const application = createClient({ url });
		const executor = createLibsqlExecutor(() => createClient({ url }));
		try {
			assert.deepEqual((await executor.query(sql)).rows, [{ n: 1 }]);
			process.chdir(second);
			assert.deepEqual(
				(await executor.transaction({ behavior: "immediate" }, (tx) => tx.query(sql))).rows,
				[{ n: 1 }],
			);
			// The transaction took the original connection. The next read opens another one.
			assert.deepEqual((await executor.query(sql)).rows, [{ n: 1 }]);
			await application.reconnect();
			assert.equal((await application.execute(sql)).rows[0].n, 1);
		} finally {
			await executor.close();
			application.close();
		}
		// Relative URLs remain usable when the process cwd is fixed for the client's lifetime.
		const relative = createLibsqlExecutor(() => createClient({ url: "file:example.db" }));
		try {
			assert.deepEqual(
				(await relative.transaction({ behavior: "immediate" }, (tx) => tx.query(sql))).rows,
				[{ n: 2 }],
			);
			assert.deepEqual((await relative.query(sql)).rows, [{ n: 2 }]);
		} finally {
			await relative.close();
		}
	} finally {
		process.chdir(previous);
	}
});

test("an application write on its own client at each microtask offset of one bare Rolebook write: the next bare read succeeds", async () => {
	const outcomes = new Set();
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
		assert.ok(written === "ok" || written === "SQLITE_BUSY", `offset ${offset}: ${written}`);
		assert.ok(
			applicationWrite === "ok" || applicationWrite === "SQLITE_BUSY",
			`offset ${offset}: ${applicationWrite}`,
		);
		for (let read = 0; read < 3; read += 1)
			assert.equal(
				await settle(executor.query("SELECT count(*) AS n FROM t")),
				"ok",
				`offset ${offset}, read ${read}`,
			);
		assert.equal(
			await settle(executor.query("INSERT INTO t (note) VALUES ('later')")),
			"ok",
			`offset ${offset}`,
		);
		application.close();
		await executor.close();
	}
	// At least one offset makes the Rolebook write busy; otherwise this test proves nothing.
	assert.ok(outcomes.has("SQLITE_BUSY"), [...outcomes].join(", "));
});

test("a bare write while the executor's own transaction() is open: later bare reads, a retried write and the next transaction() succeed first time", async () => {
	const url = await prepared();
	const executor = createLibsqlExecutor(() => createClient({ url }));
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	let entered;
	const inside = new Promise((resolve) => {
		entered = resolve;
	});
	const held = executor.transaction({ behavior: "immediate" }, async (tx) => {
		await tx.query("INSERT INTO t (note) VALUES ('transaction')");
		entered();
		await gate;
	});
	await inside;
	assert.equal(await settle(executor.query("INSERT INTO t (note) VALUES ('bare')")), "SQLITE_BUSY");
	release();
	await held;
	for (let read = 0; read < 3; read += 1)
		assert.equal(await settle(executor.query("SELECT count(*) AS n FROM t")), "ok");
	let attempts = 0;
	await withImmediateRetry(executor, async (tx) => {
		attempts += 1;
		await tx.query("INSERT INTO t (note) VALUES ('retried')");
	});
	assert.equal(attempts, 1);
	await executor.transaction({ behavior: "immediate" }, (tx) =>
		tx.query("INSERT INTO t (note) VALUES ('next')"),
	);
	assert.equal(await count(executor), 3);
	await executor.close();
});

test("a busy transaction() BEGIN with a bare read queued behind it: the read succeeds and the executor stays usable", async () => {
	const url = await prepared();
	const holder = createClient({ url });
	const executor = createLibsqlExecutor(() => createClient({ url }));
	await executor.query("SELECT 1");
	const held = await holder.transaction("write");
	const transaction = settle(
		executor.transaction({ behavior: "immediate" }, (tx) => tx.query("SELECT 1")),
	);
	const read = settle(executor.query("SELECT count(*) AS n FROM t"));
	assert.equal(await transaction, "SQLITE_BUSY");
	assert.equal(await read, "ok");
	await held.rollback();
	held.close();
	holder.close();
	assert.equal(await settle(executor.query("SELECT 1")), "ok");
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
		(caught) => caught,
	);
	assert.equal(error?.name, "SqliteCleanupFailedError");
	assert.equal(error.rollbackError, reconnectError);
	assert.equal(isRetryableBusyError(error), false);
	assert.equal(await settle(executor.query("SELECT 1")), "SQLITE_EXECUTOR_RETIRED");
	await held.rollback();
	held.close();
	holder.close();
	client.close();
});

test("a client object is refused; close() rejects later calls", async () => {
	const client = createClient({ url: ":memory:" });
	assert.throws(() => createLibsqlExecutor(client), SqliteExecutorSourceError);
	client.close();
	for (const url of [":memory:", "file::memory:"]) {
		const memory = createLibsqlExecutor(() => createClient({ url }));
		try {
			await assert.rejects(memory.query("CREATE TABLE t(x)"), /file-backed main database/);
			await assert.rejects(memory.query("SELECT 1"), SqliteExecutorRetiredError);
		} finally {
			await memory.close();
		}
	}
	const url = await prepared();
	const executor = createLibsqlExecutor(() => createClient({ url }));
	assert.deepEqual((await executor.query("SELECT 1 AS x")).rows, [{ x: 1 }]);
	await executor.close();
	await assert.rejects(executor.query("SELECT 1"), /closed/);
});

test("FAULT INJECTION: a bare query() on a client in the application's transaction refuses, rolls nothing back, and retires", async () => {
	const url = await prepared();
	const client = createClient({ url });
	const executor = createLibsqlExecutor(() => client);
	await client.execute("BEGIN");
	await client.execute("INSERT INTO t VALUES (1, 'app')");
	await assert.rejects(executor.query("SELECT id FROM t"), SqliteForeignTransactionError);
	await assert.rejects(
		executor.transaction({ behavior: "immediate" }, async () => undefined),
		SqliteExecutorRetiredError,
	);
	await client.execute("INSERT INTO t VALUES (2, 'app')");
	await client.execute("COMMIT");
	const check = createClient({ url });
	assert.deepEqual(
		(await check.execute("SELECT id FROM t ORDER BY id")).rows.map((row) => row.id),
		[1, 2],
	);
	check.close();
	client.close();
});

test("SQLite's own rollback after its statement failed: SQLite's error, not retired, and a retry begins a new transaction", async () => {
	const url = await prepared();
	const executor = createLibsqlExecutor(() => createClient({ url }));
	await executor.query("INSERT INTO t VALUES (1, 'first')");
	await assert.rejects(
		executor.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("INSERT INTO t VALUES (2, 'lost')");
			await tx.query("INSERT OR ROLLBACK INTO t VALUES (1, 'duplicate')");
		}),
		(error) => String(error.code).startsWith("SQLITE_CONSTRAINT"),
	);
	assert.equal(await count(executor), 1);
	await executor.transaction({ behavior: "immediate" }, (tx) =>
		tx.query("INSERT INTO t VALUES (3, 'retry')"),
	);
	assert.equal(await count(executor), 2);
	await executor.close();
});
