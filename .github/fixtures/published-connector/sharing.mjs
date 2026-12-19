import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as built from "@rolebook/sharing-sqlite/bun";
import { strictDelegatedCheck } from "@rolebook/sharing/internal/delegation";

/*
 * The PUBLISHED @rolebook/sharing beside the @rolebook/sharing-sqlite build under test. Its
 * `isRetryableTransactionError` (delegated-grant-service.js, in every release since 1.0.0) walks
 * `cause` for a busy code and decides between rethrowing an error and answering UNAVAILABLE.
 *
 * 1. No terminal error of the build is retried: not the ended transaction (6b), the failed cleanup
 *    (6d), the retired executor, the unreadable state (6h) or the refused input (5g), even when
 *    the operation's own error was SQLite's busy error.
 * 2. Where it does end up: the published strict delegated check answers UNAVAILABLE for any error
 *    its transaction throws, terminal ones included, and reports the error to `onInternalError`.
 *    This records that answer; it is not changed here.
 *
 * FAULT INJECTION ONLY: the factory returns a handle this check keeps, to fail the ROLLBACK or end
 * the transaction from outside. Applications must never do this.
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

const errors = await terminalErrors();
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
// Include every call-entry check as well as the reads inside a transaction.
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
