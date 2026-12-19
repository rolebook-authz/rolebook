import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import * as built from "@rolebook/sharing-sqlite/bun";
import { createLibsqlExecutor } from "@rolebook/sharing-sqlite/libsql";
import { strictDelegatedCheck } from "@rolebook/sharing/internal/delegation";

/*
 * The PUBLISHED @rolebook/sharing beside the @rolebook/sharing-sqlite build under test. Its
 * `isRetryableTransactionError` (delegated-grant-service.js, in every release since 1.0.0) walks
 * `cause` for a busy code and decides between rethrowing an error and answering UNAVAILABLE.
 *
 * 1. No terminal error of the build is retried, on bun:sqlite or on libSQL: not the ended
 *    transaction (6b), the failed cleanup (6d), the retired executor, the unreadable state (6h,
 *    before a statement and during cleanup), the refused input (5g), the foreign transaction (5d),
 *    or (libSQL) the failed replacement of a busy connection, even when the operation's own error
 *    was SQLite's busy error.
 * 2. Where it does end up: the published strict delegated check answers UNAVAILABLE for any error
 *    its transaction throws, terminal ones included, and reports the error to `onInternalError`.
 *    This records that answer; it is not changed here.
 *
 * FAULT INJECTION ONLY: the factory returns a handle (or libSQL client) this check keeps, to fail
 * the ROLLBACK, the state read or the connection replacement, or to end the transaction from
 * outside. Applications must never do this.
 */

const sharingDist = dirname(fileURLToPath(import.meta.resolve("@rolebook/sharing")));
const sharingVersion = JSON.parse(
	readFileSync(join(sharingDist, "..", "package.json"), "utf8"),
).version;
// Internal to the package (its exports map does not name it), so loaded from the installed file.
const { isRetryableTransactionError } = await import(
	join(sharingDist, "delegated-grant-service.js")
);

const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });

function open(hooks = {}) {
	const database = new Database(":memory:");
	database.exec("CREATE TABLE t (x INTEGER)");
	const state = { unreadable: false };
	const handle = {
		prepare(sql) {
			if (sql === "ROLLBACK" && hooks.failRollback) throw hooks.failRollback;
			return database.prepare(sql);
		},
		get inTransaction() {
			if (state.unreadable) throw new Error("injected: the state cannot be read");
			return database.inTransaction;
		},
		close: () => database.close(),
	};
	return { database, state, executor: built.createBunSqliteExecutor(() => handle) };
}

async function failure(promise) {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	assert.fail("expected a rejection");
}

/** Each terminal error of the build, made the way an application meets it. */
async function terminalErrors() {
	const errors = {};
	{
		const { database, executor } = open();
		errors["6b SqliteTransactionEndedError"] = await failure(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1)");
				database.exec("ROLLBACK");
				throw busy();
			}),
		);
		errors["SqliteExecutorRetiredError after 6b"] = await failure(executor.query("SELECT 1"));
	}
	{
		const { database, executor } = open({ failRollback: busy() });
		errors["6d SqliteCleanupFailedError"] = await failure(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1)");
				throw busy();
			}),
		);
		database.exec("ROLLBACK");
	}
	{
		const { database, state, executor } = open();
		errors["6h SqliteTransactionStateUnknownError (state unreadable before a statement)"] =
			await failure(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (1)");
					state.unreadable = true;
					await tx.query("INSERT INTO t VALUES (2)");
				}),
			);
		state.unreadable = false;
		if (database.inTransaction) database.exec("ROLLBACK");
	}
	{
		const { database, state, executor } = open();
		errors["6h SqliteCleanupFailedError (state unreadable during cleanup)"] = await failure(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1)");
				state.unreadable = true;
				throw busy();
			}),
		);
		state.unreadable = false;
		database.exec("ROLLBACK");
	}
	{
		const { state, executor } = open();
		errors["6h SqliteTransactionStateUnknownError (state unreadable before COMMIT)"] =
			await failure(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (1)");
					state.unreadable = true;
					return "done";
				}),
			);
		state.unreadable = false;
	}
	for (const entry of ["query()", "transaction()"]) {
		const { state, executor } = open();
		state.unreadable = true;
		errors[`6h SqliteTransactionStateUnknownError (state unreadable when a ${entry} call begins)`] =
			await failure(
				entry === "query()"
					? executor.query("SELECT 1")
					: executor.transaction({ behavior: "immediate" }, async () => "never"),
			);
		state.unreadable = false;
	}
	{
		const database = new Database(":memory:");
		const readError = new Error("injected: the state cannot be read");
		try {
			built.createBunSqliteExecutor(() => ({
				prepare: (sql) => database.prepare(sql),
				get inTransaction() {
					throw readError;
				},
				close: () => database.close(),
			}));
		} catch (error) {
			errors["6h SqliteTransactionStateUnknownError (state unreadable at creation)"] = error;
		}
	}
	{
		const { executor } = open();
		errors["5g SqliteStatementInputError"] = await failure(
			executor.query("SELECT ?", [{ code: "SQLITE_BUSY" }]),
		);
	}
	{
		const { database, executor } = open();
		database.exec("BEGIN");
		errors["5d SqliteForeignTransactionError"] = await failure(executor.query("SELECT 1"));
		database.exec("ROLLBACK");
	}
	return errors;
}

const directory = mkdtempSync(join(tmpdir(), "rolebook-published-sharing-"));
let files = 0;

/** A libSQL client on a file of its own, whose transaction objects and reconnect this check holds. */
async function openLibsql(hooks = {}) {
	const url = `file:${join(directory, `libsql-${++files}.db`)}`;
	const setup = createClient({ url });
	await setup.execute("PRAGMA journal_mode = WAL");
	await setup.execute("CREATE TABLE t (x INTEGER)");
	setup.close();
	const client = createClient({ url });
	const state = { unreadable: false };
	const bind = (target, key) => {
		const item = Reflect.get(target, key);
		return typeof item === "function" ? item.bind(target) : item;
	};
	const kept = new Proxy(client, {
		get(target, key) {
			if (key === "reconnect" && hooks.failReconnect)
				return async () => {
					throw hooks.failReconnect;
				};
			if (key !== "transaction") return bind(target, key);
			return async (mode) => {
				const transaction = await target.transaction(mode);
				state.transaction = transaction;
				return new Proxy(transaction, {
					get(tx, property) {
						if (property === "closed" && state.readsUntilFault && --state.readsUntilFault === 0)
							throw new Error("injected: the state cannot be read after a successful statement");
						if (property === "closed" && state.unreadable)
							throw new Error("injected: the state cannot be read");
						if (property === "closed" && state.notBoolean) return "no";
						if (property === "rollback" && hooks.failRollback)
							return async () => {
								throw hooks.failRollback;
							};
						return bind(tx, property);
					},
				});
			};
		},
	});
	return { url, client, state, executor: createLibsqlExecutor(() => kept) };
}

/** The same terminal errors from the libSQL executor. */
async function libsqlTerminalErrors() {
	const errors = {};
	{
		const { client, state, executor } = await openLibsql();
		errors["libSQL 6b SqliteTransactionEndedError"] = await failure(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1)");
				await state.transaction.execute("ROLLBACK");
				throw busy();
			}),
		);
		errors["libSQL SqliteExecutorRetiredError after 6b"] = await failure(
			executor.query("SELECT 1"),
		);
		client.close();
	}
	{
		const { client, state, executor } = await openLibsql({ failRollback: busy() });
		errors["libSQL 6d SqliteCleanupFailedError"] = await failure(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1)");
				throw busy();
			}),
		);
		state.transaction.close();
		client.close();
	}
	{
		const { client, state, executor } = await openLibsql();
		errors["libSQL 6h SqliteTransactionStateUnknownError (state unreadable before a statement)"] =
			await failure(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (1)");
					state.unreadable = true;
					await tx.query("INSERT INTO t VALUES (2)");
				}),
			);
		state.unreadable = false;
		state.transaction.close();
		client.close();
	}
	{
		const { client, state, executor } = await openLibsql();
		errors["libSQL 6h SqliteTransactionStateUnknownError (after a successful statement)"] =
			await failure(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					state.readsUntilFault = 2;
					await tx.query("INSERT INTO t VALUES (1)");
				}),
			);
		state.transaction.close();
		client.close();
	}
	{
		const { client, state, executor } = await openLibsql();
		errors["libSQL 6h SqliteCleanupFailedError (state unreadable during cleanup)"] = await failure(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1)");
				state.unreadable = true;
				throw busy();
			}),
		);
		state.unreadable = false;
		state.transaction.close();
		client.close();
	}
	{
		const { client, state, executor } = await openLibsql();
		errors["libSQL 6h SqliteTransactionStateUnknownError (state unreadable before COMMIT)"] =
			await failure(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (1)");
					state.unreadable = true;
					return "done";
				}),
			);
		state.unreadable = false;
		state.transaction.close();
		client.close();
	}
	{
		const { client, state, executor } = await openLibsql();
		errors["libSQL 6h SqliteTransactionStateUnknownError (`closed` not a boolean)"] = await failure(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1)");
				state.notBoolean = true;
				await tx.query("INSERT INTO t VALUES (2)");
			}),
		);
		state.notBoolean = false;
		state.transaction.close();
		client.close();
	}
	{
		const { client, executor } = await openLibsql();
		errors["libSQL 5g SqliteStatementInputError"] = await failure(
			executor.query("SELECT ?", [{ code: "SQLITE_BUSY" }]),
		);
		client.close();
	}
	{
		const { client, executor } = await openLibsql();
		await client.execute("BEGIN");
		errors["libSQL 5d SqliteForeignTransactionError"] = await failure(executor.query("SELECT 1"));
		await client.execute("ROLLBACK");
		client.close();
	}
	{
		// SQLITE_BUSY on the client's connection (another client holds the write lock), and the
		// replacement of that connection fails.
		const { url, client, executor } = await openLibsql({
			failReconnect: new Error("injected: reconnect failed"),
		});
		await executor.query("SELECT 1");
		const holder = createClient({ url });
		const held = await holder.transaction("write");
		errors["libSQL SqliteCleanupFailedError (busy connection not replaced)"] = await failure(
			executor.query("INSERT INTO t VALUES (1)"),
		);
		await held.rollback();
		held.close();
		holder.close();
		client.close();
	}
	return errors;
}

const errors = { ...(await terminalErrors()), ...(await libsqlTerminalErrors()) };
rmSync(directory, { recursive: true, force: true });
const expected = {
	"6b SqliteTransactionEndedError": "SqliteTransactionEndedError",
	"SqliteExecutorRetiredError after 6b": "SqliteExecutorRetiredError",
	"6d SqliteCleanupFailedError": "SqliteCleanupFailedError",
	"6h SqliteTransactionStateUnknownError (state unreadable before a statement)":
		"SqliteTransactionStateUnknownError",
	"6h SqliteCleanupFailedError (state unreadable during cleanup)": "SqliteCleanupFailedError",
	"6h SqliteTransactionStateUnknownError (state unreadable before COMMIT)":
		"SqliteTransactionStateUnknownError",
	"5g SqliteStatementInputError": "SqliteStatementInputError",
	"5d SqliteForeignTransactionError": "SqliteForeignTransactionError",
};
for (const [label, name] of Object.entries({ ...expected })) expected[`libSQL ${label}`] = name;
expected["libSQL SqliteCleanupFailedError (busy connection not replaced)"] =
	"SqliteCleanupFailedError";
expected["libSQL 6h SqliteTransactionStateUnknownError (`closed` not a boolean)"] =
	"SqliteTransactionStateUnknownError";
expected["libSQL 6h SqliteTransactionStateUnknownError (after a successful statement)"] =
	"SqliteTransactionStateUnknownError";
// Only bun:sqlite reads the state at creation and when a call begins; libSQL reads none there.
for (const entry of [
	"at creation",
	"when a query() call begins",
	"when a transaction() call begins",
])
	expected[`6h SqliteTransactionStateUnknownError (state unreadable ${entry})`] =
		"SqliteTransactionStateUnknownError";
assert.deepEqual(Object.keys(errors).sort(), Object.keys(expected).sort());
const classified = {};
for (const [name, error] of Object.entries(errors)) {
	// Each row's label names the error it reports.
	assert.equal(error?.name, expected[name], name);
	assert.ok(error instanceof Error, name);
	classified[name] = {
		error: error.name,
		retried: isRetryableTransactionError(error),
		retriedWhenWrapped: isRetryableTransactionError({ message: "wrapped", cause: error }),
	};
	assert.equal(classified[name].retried, false, name);
	if (error.name === "SqliteTransactionStateUnknownError") {
		assert.equal(Object.hasOwn(error, "cause"), false, name);
		assert.equal(Object.getOwnPropertyDescriptor(error, "readError")?.enumerable, false, name);
	}
	assert.equal(classified[name].retriedWhenWrapped, false, name);
}

/** The published strict delegated check, with its transaction on the build's executor. */
async function strictCheck(fault) {
	const { database, executor } = open(
		fault === "rollback fails" ? { failRollback: new Error("injected ROLLBACK failure") } : {},
	);
	const reported = [];
	const check = strictDelegatedCheck(
		(fn) => executor.transaction({ behavior: "immediate" }, fn),
		async (tx) => {
			await tx.query("INSERT INTO t VALUES (1)");
			if (fault === "application ROLLBACK") database.exec("ROLLBACK");
			if (fault === "application COMMIT") database.exec("COMMIT");
			// The grant session cannot be built: the check fails inside its transaction.
			throw busy();
		},
	);
	const decision = await check(async () => ({}), {
		onInternalError: (error) => reported.push(error),
	});
	if (database.inTransaction) database.exec("ROLLBACK");
	return {
		decision,
		reported: reported.map((error) => error?.name ?? String(error)),
		rowSaved: database.query("SELECT count(*) AS n FROM t").get().n === 1,
	};
}

const strict = {};
for (const fault of ["rollback fails", "application ROLLBACK", "application COMMIT"])
	strict[fault] = await strictCheck(fault);
console.log(
	JSON.stringify(
		{ sharing: sharingVersion, terminalErrors: classified, strictCheck: strict },
		null,
		2,
	),
);
for (const fault of Object.keys(strict)) {
	// Never retried, never allowed: an ordinary UNAVAILABLE answer, the terminal error reported.
	assert.deepEqual(strict[fault].decision, { allowed: false, code: "UNAVAILABLE" }, fault);
	assert.equal(strict[fault].reported.length, 1, fault);
}
assert.deepEqual(strict["rollback fails"].reported, ["SqliteCleanupFailedError"]);
assert.deepEqual(strict["application ROLLBACK"].reported, ["SqliteTransactionEndedError"]);
assert.deepEqual(strict["application COMMIT"].reported, ["SqliteTransactionEndedError"]);
console.log("ok");
