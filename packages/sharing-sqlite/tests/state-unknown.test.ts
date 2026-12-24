import { describe, expect, test } from "bun:test";
import { createClient } from "@libsql/client";
import * as bun from "../src/bun.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { RouteOutcome, routeOutcome } from "../src/mutations.js";
import { isRetryableBusyError, SCHEMA_SNAPSHOT_SQL } from "../src/sql.js";
import {
	bunStateUnknownSites,
	libsqlStateUnknownSites,
	type StateUnknownSite,
} from "./fixtures/state-unknown-sites.mjs";

/*
 * SqliteTransactionStateUnknownError at every site that throws it, from the executor itself: what
 * it carries, what was sent, whether the executor retires, and how the retry classifier and the
 * routing walk answer it. The connector's fence walk is tested on the same sites in
 * packages/console-connector/tests/state-unknown-fence.test.ts.
 */

// What reached the database from the call that threw, and whether its transaction is left open.
const EXPECTED: Record<string, readonly [readonly string[], boolean]> = {
	"bun:sqlite at creation (first state read)": [[], false],
	"bun:sqlite when a query() call's turn comes": [[], false],
	"bun:sqlite when a transaction() call's turn comes": [[], false],
	"bun:sqlite before one of Rolebook's own statements in transaction()": [
		["BEGIN IMMEDIATE", SCHEMA_SNAPSHOT_SQL, "INSERT INTO t VALUES (1)"],
		true,
	],
	"bun:sqlite before COMMIT": [
		["BEGIN IMMEDIATE", SCHEMA_SNAPSHOT_SQL, "INSERT INTO t VALUES (1)"],
		true,
	],
	// On libSQL the first use checks the client (BEGIN DEFERRED, COMMIT on its connection), then
	// client.transaction() begins on a detached connection, which keeps the open transaction.
	...Object.fromEntries(
		[
			"libSQL before one of Rolebook's own statements in transaction()",
			"libSQL before one of Rolebook's own statements, `closed` not a boolean",
			"libSQL after a successful statement",
			"libSQL before COMMIT",
		].map((name) => [
			name,
			[
				[
					"client: BEGIN DEFERRED",
					"client: COMMIT",
					"client: PRAGMA database_list",
					"client.transaction(write)",
					SCHEMA_SNAPSHOT_SQL,
					"INSERT INTO t VALUES (1)",
				],
				true,
			],
		]),
	),
};
const SITES: readonly (readonly [
	string,
	() => Promise<StateUnknownSite>,
	readonly string[],
	boolean,
])[] = [
	...bunStateUnknownSites(bun),
	...libsqlStateUnknownSites({ ...bun, createLibsqlExecutor, createClient }),
].map(([name, make]) => {
	const [sent, open] = EXPECTED[name] ?? [["unexpected site"], false];
	return [name, make, sent, open] as const;
});

describe("SqliteTransactionStateUnknownError at every site (bun:sqlite and libSQL)", () => {
	for (const [name, make, sent, open] of SITES)
		test(`${name}: no cause, readError hidden, nothing further sent, retired, never retried, never a routing answer`, async () => {
			const site = await make();
			const error = site.error as bun.SqliteTransactionStateUnknownError;
			expect(error).toBeInstanceOf(bun.SqliteTransactionStateUnknownError);
			expect(error.code).toBe("SQLITE_TRANSACTION_STATE_UNKNOWN");
			// No `cause`: no walker reaches the read's error, or anything the operation threw.
			expect(Object.hasOwn(error, "cause")).toBe(false);
			expect(error.cause).toBeUndefined();
			// The read's error; for a libSQL `closed` that is not a boolean, the executor's TypeError.
			if (site.readError === undefined) expect(error.readError).toBeInstanceOf(TypeError);
			else expect(error.readError).toBe(site.readError);
			expect(Object.getOwnPropertyDescriptor(error, "readError")).toMatchObject({
				enumerable: false,
				writable: false,
			});
			expect(Object.keys(error).sort()).toEqual(["code", "name"]);
			expect((error as { originalError?: unknown }).originalError).toBeUndefined();
			expect((error as { rollbackError?: unknown }).rollbackError).toBeUndefined();
			// Nothing after the failed read: no statement, no ROLLBACK, no COMMIT.
			expect(site.sent).toEqual([...sent]);
			expect(site.open).toBe(open);
			expect(site.retired).toBe(true);
			// sharing-sqlite's retry classifier: never retried, plain, wrapped or under a busy wrapper.
			expect(isRetryableBusyError(error)).toBe(false);
			expect(isRetryableBusyError(new Error("wrapped", { cause: error }))).toBe(false);
			expect(isRetryableBusyError({ code: "SQLITE_BUSY", message: "busy", cause: error })).toBe(
				false,
			);
			// The routing walk: never a routing answer, plain or wrapped.
			expect(routeOutcome(error)).toBeUndefined();
			expect(routeOutcome(new Error("wrapped", { cause: error }))).toBeUndefined();
		});

	test("the sites cover creation, a call's turn, both sides of a statement and before COMMIT", () => {
		expect(SITES.map(([name]) => name).sort()).toEqual(Object.keys(EXPECTED).sort());
	});

	test("the routing walk finds a routing answer through `cause`, but never through `readError`", () => {
		const route = new RouteOutcome({ kind: "flat" });
		expect(routeOutcome(new Error("wrapped", { cause: route }))?.kind).toBe("flat");
		// Even if the read's error were a routing answer, the state-unknown error does not carry it.
		expect(routeOutcome(new bun.SqliteTransactionStateUnknownError(route))).toBeUndefined();
	});
});
