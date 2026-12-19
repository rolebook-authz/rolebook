import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Item 6f against the PUBLISHED connector: its `fenceRejection` (which decides whether a failed
 * fenced change is recorded `refused`, `expired` or `unknown`) next to the bun:sqlite executor of
 * the @rolebook/sharing-sqlite build under test. Run by .github/scripts/published-connector.ts in a
 * throwaway consumer that installs `@rolebook/connector` from npm and the packed build. The same
 * cases run against the published `@rolebook/sharing-sqlite` (installed as
 * `published-sharing-sqlite`) as the control.
 *
 * The fence hooks throw a `FenceRejectedError` inside Sharing's transaction and record it in
 * `outcome.rejected`; the connector then asks `fenceRejection(error, outcome)` whether the error it
 * received is that rejection, walking `cause`. A rejection whose rollback failed, or whose
 * transaction the application ended (and, after a COMMIT, saved), must not be decoded: the
 * connector must record the change `unknown`.
 */

// `fenceRejection` and `FenceRejectedError` are internal to the package (its exports map names only
// the index), so they are loaded from the installed files.
const connectorDist = dirname(fileURLToPath(import.meta.resolve("@rolebook/connector")));
const { fenceRejection, FenceRejectedError } = await import(join(connectorDist, "fence.js"));
const connectorVersion = JSON.parse(
	readFileSync(join(connectorDist, "..", "package.json"), "utf8"),
).version;
const built = await import("@rolebook/sharing-sqlite/bun");
const published = await import("published-sharing-sqlite/bun");

/** The receipt state the published connector records for this error (commands.js, fencedFailure). */
function recorded(error, outcome) {
	const rejected = fenceRejection(error, outcome);
	if (rejected?.reason === "stale") return "refused";
	if (rejected?.reason === "closed" || rejected?.reason === "expired") return "expired";
	return "unknown";
}

/**
 * FAULT INJECTION ONLY: the factory returns a handle this check keeps, which breaks the
 * one-connection rule on purpose so the faults can be applied from outside. Never copy this.
 */
function open(failRollback) {
	const database = new Database(":memory:");
	database.exec("CREATE TABLE receipt (id INTEGER PRIMARY KEY)");
	const handle = {
		prepare(sql) {
			if (sql === "ROLLBACK" && failRollback) throw new Error("injected ROLLBACK failure");
			return database.prepare(sql);
		},
		get inTransaction() {
			return database.inTransaction;
		},
		close: () => database.close(),
	};
	return { database, handle };
}

async function attempt(createBunSqliteExecutor, fault) {
	const { database, handle } = open(fault === "rollback fails");
	const executor = createBunSqliteExecutor(() => handle);
	const outcome = {};
	let error;
	try {
		await executor.transaction({ behavior: "immediate" }, async (tx) => {
			await tx.query("INSERT INTO receipt VALUES (1)");
			if (fault === "application ROLLBACK") database.exec("ROLLBACK");
			if (fault === "application COMMIT") database.exec("COMMIT");
			// What fenceHooks' reject() does: record the rejection, then throw it.
			const rejection = new FenceRejectedError("stale");
			outcome.rejected = rejection;
			throw rejection;
		});
	} catch (caught) {
		error = caught;
	}
	assert.ok(error, "the transaction must fail");
	const saved = database.prepare("SELECT count(*) AS n FROM receipt").get().n;
	if (database.inTransaction) database.exec("ROLLBACK");
	return { error: error.name, receipt: recorded(error, outcome), rowSaved: saved === 1 };
}

const results = {};
for (const fault of ["none", "rollback fails", "application ROLLBACK", "application COMMIT"]) {
	results[fault] = {
		build: await attempt(built.createBunSqliteExecutor, fault),
		published: await attempt(published.createBunSqliteExecutor, fault),
	};
}
console.log(JSON.stringify({ connector: connectorVersion, results }, null, 2));

// The rollback succeeded: the rejection is honoured by both.
assert.equal(results.none.build.receipt, "refused");
assert.equal(results.none.published.receipt, "refused");
// With the build under test the published connector cannot decode the rejection when the rollback
// was not confirmed: the change is recorded unknown, whatever happened to the row.
for (const fault of ["rollback fails", "application ROLLBACK", "application COMMIT"])
	assert.equal(results[fault].build.receipt, "unknown", fault);
assert.equal(results["rollback fails"].build.error, "SqliteCleanupFailedError");
assert.equal(results["application ROLLBACK"].build.error, "SqliteTransactionEndedError");
assert.equal(results["application COMMIT"].build.error, "SqliteTransactionEndedError");
assert.equal(results["application COMMIT"].build.rowSaved, true);
console.log("ok");
