import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createBunSqliteQueryExecutor } from "../src/bun-query.js";
import { createBunSqliteExecutor, SqliteStatementInputError } from "../src/bun.js";
import type { ParameterizedSqliteExecutor } from "../src/sql.js";
import { temporaryDirectory } from "./support.js";

/*
 * The statement input rule (5g) on every executor of this package: the same values are accepted
 * and bound the same way, and the same values are refused by name before anything runs.
 */

const directory = temporaryDirectory();
afterAll(() => directory.dispose());
let files = 0;
/** A WAL file with the test table, made before the executor opens it (the worker requires WAL). */
function file(): string {
	const path = join(directory.path, `values-${++files}.db`);
	const setup = new Database(path);
	setup.exec("PRAGMA journal_mode = WAL");
	setup.exec("CREATE TABLE v (id INTEGER PRIMARY KEY, x)");
	setup.close();
	return path;
}

type Owned = ParameterizedSqliteExecutor & { close(): Promise<void> };

const EXECUTORS: ReadonlyArray<readonly [string, () => Owned]> = [
	["bun:sqlite path form", () => createBunSqliteExecutor(file())],
	["bun:sqlite factory form", () => createBunSqliteExecutor(() => new Database(file()))],
	[
		"worker executor",
		() => createBunSqliteQueryExecutor({ filename: file(), maxConnections: 1 }) as unknown as Owned,
	],
];

const MAX = 2n ** 63n - 1n;
const MIN = -(2n ** 63n);

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(error: unknown) => error,
	);
}

function gate() {
	let open = () => {};
	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { promise, open };
}

for (const [name, open] of EXECUTORS)
	describe(`statement values on the ${name}`, () => {
		test("a boolean is stored as the INTEGER 1 or 0; numbers and in-range bigints as before", async () => {
			const executor = open();
			try {
				for (const [id, value, type, stored] of [
					[1, true, "integer", 1],
					[2, false, "integer", 0],
					[3, 7, "integer", 7],
					[4, 1.5, "real", 1.5],
					[5, MAX, "integer", MAX],
					[6, MIN, "integer", MIN],
				] as const) {
					await executor.query("INSERT INTO v VALUES (?, ?)", [id, value]);
					const [row] = (
						await executor.query<{ type: string; text: string }>(
							"SELECT typeof(x) AS type, CAST(x AS TEXT) AS text FROM v WHERE id = ?",
							[id],
						)
					).rows;
					expect({ id, type: row?.type, text: row?.text }).toEqual({
						id,
						type,
						text: String(stored),
					});
				}
				// Inside a transaction too.
				await executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO v VALUES (?, ?)", [7, true]);
				});
				expect(
					(await executor.query("SELECT typeof(x) AS type, x FROM v WHERE id = 7")).rows,
				).toEqual([{ type: "integer", x: 1 }]);
			} finally {
				await executor.close();
			}
		});

		test("a bigint outside the signed 64-bit range and a Uint8Array over a detached buffer are refused by name, and nothing runs", async () => {
			const executor = open();
			try {
				const detachedBuffer = new ArrayBuffer(4);
				const detached = new Uint8Array(detachedBuffer);
				structuredClone(detachedBuffer, { transfer: [detachedBuffer] });
				for (const value of [MAX + 1n, MIN - 1n, 2n ** 64n, detached]) {
					const outside = await rejection(executor.query("INSERT INTO v VALUES (1, ?)", [value]));
					expect(outside).toBeInstanceOf(SqliteStatementInputError);
					const inside = await rejection(
						executor.transaction({ behavior: "immediate" }, (tx) =>
							tx.query("INSERT INTO v VALUES (1, ?)", [value]),
						),
					);
					expect(inside).toBeInstanceOf(SqliteStatementInputError);
				}
				expect((await executor.query("SELECT count(*) AS n FROM v")).rows).toEqual([{ n: 0 }]);
			} finally {
				await executor.close();
			}
		});

		test("a Uint8Array is copied when query() is called: bytes changed while the call waits are not stored", async () => {
			const executor = open();
			try {
				const held = gate();
				const entered = gate();
				// Holds the executor's connection (bun) or its only worker (worker executor).
				const holding = executor.transaction({ behavior: "immediate" }, async () => {
					entered.open();
					await held.promise;
				});
				await entered.promise;
				const bytes = new Uint8Array([1, 2, 3]);
				const queued = executor.query("INSERT INTO v VALUES (1, ?)", [bytes]);
				bytes.set([9, 9, 9]);
				held.open();
				await holding;
				await queued;
				const [row] = (await executor.query<{ x: Uint8Array }>("SELECT x FROM v WHERE id = 1"))
					.rows;
				expect([...(row?.x ?? [])]).toEqual([1, 2, 3]);
			} finally {
				await executor.close();
			}
		});
	});
