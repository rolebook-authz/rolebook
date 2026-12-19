import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import {
	SqliteCleanupFailedError,
	SqliteCommitOutcomeUnknownError,
	SqliteExecutorRetiredError,
	SqliteExecutorSourceError,
	SqliteForeignTransactionError,
	SqliteTransactionEndedError,
	SqliteTransactionStateUnknownError,
} from "../src/bun.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { isRetryableBusyError } from "../src/sql.js";
import { assertCarriesNot } from "./fixtures/executor-ownership.mjs";
import { retainedLibsql } from "./fixtures/libsql-retained.js";
import { READERS, SIGNALS } from "./fixtures/rollback-signals.js";
import { temporaryDirectory } from "./support.js";

/*
 * The libSQL executor's cleanup rule (item 6) and checks (item 5), one test per rule a one-line
 * change could break. Tests marked FAULT INJECTION keep the executor's client or its transaction
 * object (tests/fixtures/libsql-retained.ts), which breaks rule 1 on purpose to reach a fault;
 * never copy that pattern.
 */

const directory = temporaryDirectory();
afterAll(() => directory.dispose());
let files = 0;

async function prepared() {
	const url = `file:${join(directory.path, `cleanup-${++files}.db`)}`;
	const setup = createClient({ url });
	await setup.execute("PRAGMA journal_mode = WAL");
	await setup.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT)");
	setup.close();
	return url;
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

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(error: unknown) => error,
	);
}

async function expectRetired(
	executor: { query(sql: string): Promise<unknown> },
	retiredBy: unknown,
) {
	const error = await rejection(executor.query("SELECT 1"));
	expect(error).toBeInstanceOf(SqliteExecutorRetiredError);
	expect((error as SqliteExecutorRetiredError).retiredBy).toBe(retiredBy);
}

function injected(message: string, code?: string) {
	return Object.assign(new Error(`injected: ${message}`), code ? { code } : {});
}

for (const kind of ["transaction", "bare", "direct", "detached"] as const)
	test(`FAULT INJECTION: retirement during the cached client check (${kind})`, async () => {
		const world = retainedLibsql(await prepared());
		const { executor, control, calls } = world;
		const ready = Promise.withResolvers<() => Promise<unknown>>();
		const finish = Promise.withResolvers<undefined>();
		const first = executor.transaction({ behavior: "deferred" }, async (tx) => {
			ready.resolve(() => tx.query("SELECT 1"));
			await finish.promise;
		});
		const trigger = await ready.promise;
		const connection = world.current();
		const entered = Promise.withResolvers<undefined>();
		const resume = Promise.withResolvers<undefined>();
		let callbacks = 0;
		const next =
			kind === "direct"
				? executor.query("PRAGMA user_version = 7")
				: kind === "bare"
					? executor.query("INSERT INTO t VALUES (2, 'bare')")
					: executor.transaction({ behavior: "immediate" }, async (tx) => {
							callbacks++;
							entered.resolve();
							await resume.promise;
							await tx.query("INSERT INTO t VALUES (2, 'transaction')");
						});
		// The idle turn starts before this continuation. Even a cached verification yields.
		if (kind === "detached") await entered.promise;
		else await Promise.resolve();
		const start = calls.length;
		control.readClosed = () => {
			throw injected("unreadable");
		};
		const fault = trigger();
		control.readClosed = undefined;
		finish.resolve();
		resume.resolve();
		try {
			const [error, original, outcome] = await Promise.all([
				rejection(fault),
				rejection(first),
				next.catch((reason: unknown) => reason),
			]);
			expect(error).toBeInstanceOf(SqliteTransactionStateUnknownError);
			expect(original).toBe(error);
			if (kind === "detached") {
				expect(outcome).toBeUndefined();
				expect(callbacks).toBe(1);
				expect(calls.at(-1)).toBe("tx.commit");
			} else {
				expect(calls.slice(start)).toEqual([]);
				expect(callbacks).toBe(0);
				expect(outcome).toBeInstanceOf(SqliteExecutorRetiredError);
				expect((outcome as SqliteExecutorRetiredError).retiredBy).toBe(error);
			}
		} finally {
			connection?.close();
			world.dispose();
		}
	});

describe("libSQL 6f: each rollback-only signal, under a failing ROLLBACK and a lost transaction", () => {
	for (const [name, make] of SIGNALS)
		for (const fault of ["rollback fails", "application ROLLBACK", "application COMMIT"] as const)
			test(`FAULT INJECTION: ${name} thrown, ${fault}: the terminal error, never the signal, nothing more runs, retired`, async () => {
				const url = await prepared();
				const world = retainedLibsql(url);
				if (fault === "rollback fails")
					world.control.rollback = async () => {
						throw injected("ROLLBACK failure");
					};
				const signal = make();
				const error = await rejection(
					world.executor.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("INSERT INTO t VALUES (1, 'rb')");
						if (fault !== "rollback fails")
							await world
								.current()
								?.execute(fault === "application ROLLBACK" ? "ROLLBACK" : "COMMIT");
						throw signal;
					}),
				);
				if (fault === "rollback fails") {
					expect(error).toBeInstanceOf(SqliteCleanupFailedError);
					expect(world.calls.at(-1)).toBe("tx.rollback");
				} else {
					expect(error).toBeInstanceOf(SqliteTransactionEndedError);
					expect(world.calls).not.toContain("tx.rollback");
					expect(world.calls).not.toContain("tx.commit");
				}
				expect((error as { originalError?: unknown }).originalError).toBe(signal);
				assertCarriesNot(error, signal);
				for (const [reader, classify] of Object.entries(READERS))
					expect([reader, classify(error)]).toEqual([reader, false]);
				const mark = world.calls.length;
				await expectRetired(world.executor, error);
				await expect(
					world.executor.transaction({ behavior: "immediate" }, async () => undefined),
				).rejects.toBeInstanceOf(SqliteExecutorRetiredError);
				expect(world.calls.length).toBe(mark);
				expect(await ids(url)).toEqual(fault === "application COMMIT" ? [1] : []);
				world.dispose();
			});
});

describe("libSQL: checks inside transaction()", () => {
	for (const outcome of ["commit", "ambiguous commit", "rollback"] as const)
		test(`FAULT INJECTION: no SQL-capable close after ${outcome} on a detached connection`, async () => {
			const url = await prepared();
			const world = retainedLibsql(url);
			const failure = injected(outcome);
			let replacement: Promise<void> | undefined;
			const replace = () => {
				const tx = world.current();
				if (!tx || !tx.closed) throw new Error("expected an ended transaction");
				// Only the test can reuse the detached connection. Bypass the SDK's closed
				// check for this one synchronous dispatch, then restore its real getter.
				Object.defineProperty(tx, "closed", { value: false, configurable: true });
				try {
					replacement = tx.executeMultiple("BEGIN IMMEDIATE; INSERT INTO t VALUES (2, 'other')");
				} finally {
					Reflect.deleteProperty(tx, "closed");
				}
			};
			world.control.commit = async (commit) => {
				await commit();
				if (outcome === "ambiguous commit") throw failure;
				replace();
			};
			world.control.readClosed = (read) => {
				const closed = read();
				if (closed && !replacement) replace();
				return closed;
			};
			try {
				const work = world.executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (1, 'rb')");
					if (outcome === "rollback") throw failure;
					return "saved";
				});
				if (outcome === "commit") expect(await work).toBe("saved");
				else if (outcome === "rollback") expect(await rejection(work)).toBe(failure);
				else {
					const error = await rejection(work);
					expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
					expect((error as Error).cause).toBe(failure);
					expect(isRetryableBusyError(error)).toBe(false);
				}
				expect(replacement).toBeDefined();
				await replacement;
				expect(world.calls).not.toContain("tx.close");
				expect(world.current()?.closed).toBe(false);
				await world.current()?.commit();
				expect(await ids(url)).toEqual(outcome === "rollback" ? [2] : [1, 2]);
				expect((await world.executor.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
			} finally {
				world.dispose();
			}
		});

	for (const control of ["ROLLBACK", "COMMIT"] as const)
		test(`FAULT INJECTION: an application ${control} after the last statement is found before COMMIT (5b): SqliteTransactionEndedError, no COMMIT, retired`, async () => {
			const url = await prepared();
			const world = retainedLibsql(url);
			const error = await rejection(
				world.executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (1, 'rb')");
					await world.current()?.execute(control);
					return "done";
				}),
			);
			expect(error).toBeInstanceOf(SqliteTransactionEndedError);
			expect(world.calls).not.toContain("tx.commit");
			await expectRetired(world.executor, error);
			world.dispose();
		});

	test("FAULT INJECTION: the operation failed and the transaction is gone: SqliteTransactionEndedError with the operation's error, no ROLLBACK (6b)", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		const failure = new Error("the operation failed");
		const error = await rejection(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1, 'rb')");
				await world.current()?.execute("ROLLBACK");
				throw failure;
			}),
		);
		expect(error).toBeInstanceOf(SqliteTransactionEndedError);
		expect((error as { originalError?: unknown }).originalError).toBe(failure);
		expect(world.calls).not.toContain("tx.rollback");
		await expectRetired(world.executor, error);
		world.dispose();
	});

	test("FAULT INJECTION: a ROLLBACK that throws after rolling back is SqliteCleanupFailedError with its error (6d)", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		const rollbackError = injected("ROLLBACK threw after it ran");
		world.control.rollback = async (rollback) => {
			await rollback();
			throw rollbackError;
		};
		const failure = new Error("the operation failed");
		const error = await rejection(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1, 'rb')");
				throw failure;
			}),
		);
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).rollbackError).toBe(rollbackError);
		expect((error as SqliteCleanupFailedError).originalError).toBe(failure);
		await expectRetired(world.executor, error);
		expect(await ids(url)).toEqual([]);
		world.dispose();
	});

	test("FAULT INJECTION: a ROLLBACK that leaves the transaction open is SqliteCleanupFailedError (6d)", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		world.control.rollback = async () => undefined;
		const failure = new Error("the operation failed");
		const error = await rejection(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1, 'rb')");
				throw failure;
			}),
		);
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).rollbackError).toBeUndefined();
		expect((error as SqliteCleanupFailedError).readError).toBeUndefined();
		await expectRetired(world.executor, error);
		world.dispose();
	});

	test("FAULT INJECTION: the state read after the ROLLBACK throws once: SqliteCleanupFailedError with the read's error (6d, 6h)", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		const readError = injected("closed cannot be read");
		const failure = new Error("the operation failed");
		const error = await rejection(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1, 'rb')");
				let reads = 0;
				// The cleanup read passes; the one after the ROLLBACK throws; later reads pass.
				world.control.readClosed = (read) => {
					reads += 1;
					if (reads === 2) throw readError;
					return read();
				};
				throw failure;
			}),
		);
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).readError).toBe(readError);
		expect((error as SqliteCleanupFailedError).rollbackError).toBeUndefined();
		expect(world.calls.at(-1)).toBe("tx.rollback");
		await expectRetired(world.executor, error);
		world.dispose();
	});

	test("FAULT INJECTION: the cleanup read throws: SqliteCleanupFailedError, no ROLLBACK sent (6h)", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		const readError = injected("closed cannot be read");
		const failure = new Error("the operation failed");
		const error = await rejection(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1, 'rb')");
				let reads = 0;
				world.control.readClosed = (read) => {
					reads += 1;
					if (reads === 1) throw readError;
					return read();
				};
				throw failure;
			}),
		);
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).readError).toBe(readError);
		expect((error as SqliteCleanupFailedError).originalError).toBe(failure);
		expect(world.calls).not.toContain("tx.rollback");
		await expectRetired(world.executor, error);
		world.dispose();
	});

	test("FAULT INJECTION: the read right after a failing statement throws once: SqliteCleanupFailedError, not the statement's error (6h)", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		const readError = injected("closed cannot be read");
		const error = await rejection(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1, 'rb')");
				let reads = 0;
				// The read before the failing statement passes, the one right after it throws, and
				// every later read passes: only the first site can report the unreadable state.
				world.control.readClosed = (read) => {
					reads += 1;
					if (reads === 2) throw readError;
					return read();
				};
				await tx.query("INSERT INTO t VALUES (1, 'duplicate')");
			}),
		);
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).readError).toBe(readError);
		expect(String((error as SqliteCleanupFailedError).originalError)).toMatch(/UNIQUE/);
		expect(world.calls).not.toContain("tx.rollback");
		await expectRetired(world.executor, error);
		world.dispose();
	});

	for (const site of ["before", "after"] as const)
		test(`FAULT INJECTION: a rejected statement takes precedence over an unreadable state ${site} its same-turn sibling`, async () => {
			const url = await prepared();
			const world = retainedLibsql(url);
			const readError = injected("closed cannot be read");
			try {
				const error = await rejection(
					world.executor.transaction({ behavior: "immediate" }, async (tx) => {
						await tx.query("INSERT INTO t VALUES (1, 'rb')");
						let reads = 0;
						world.control.readClosed = (read) => {
							if (++reads === (site === "before" ? 3 : 4)) throw readError;
							return read();
						};
						await Promise.allSettled([
							tx.query("INSERT INTO t VALUES (1, 'duplicate')"),
							tx.query("SELECT 2"),
							tx.query("SELECT 3"),
						]);
						throw new Error("unrelated callback failure");
					}),
				);
				expect(error).toBeInstanceOf(SqliteCleanupFailedError);
				const cleanup = error as SqliteCleanupFailedError;
				expect(String(cleanup.originalError)).toMatch(/UNIQUE/);
				expect(cleanup.readError).toBe(readError);
				expect(cleanup.cause).toBeUndefined();
				expect(world.calls.at(-1)).toBe(
					site === "before" ? "tx: INSERT INTO t VALUES (1, 'duplicate')" : "tx: SELECT 2",
				);
				await expectRetired(world.executor, error);
				expect(await ids(url)).toEqual([]);
			} finally {
				world.dispose();
			}
		});

	for (const fault of ["throws", "non-boolean", "closed"] as const)
		for (const next of ["last statement", "next statement", "same-tick sibling"] as const)
			test(`FAULT INJECTION: closed check right after a successful statement (${fault}, ${next}) stops the transaction`, async () => {
				const url = await prepared();
				const world = retainedLibsql(url);
				const readError = injected("closed cannot be read");
				try {
					const error = await rejection(
						world.executor.transaction({ behavior: "immediate" }, async (tx) => {
							let reads = 0;
							world.control.readClosed = (read) => {
								if (++reads !== 2) return read();
								if (fault === "throws") throw readError;
								return fault === "closed" ? true : "no";
							};
							const write = tx.query("INSERT INTO t VALUES (1, 'rb')");
							const sibling = () => tx.query("INSERT INTO t VALUES (2, 'sibling')");
							if (next === "same-tick sibling") await Promise.all([write, sibling()]);
							else {
								await write;
								if (next === "next statement") await sibling();
							}
						}),
					);
					if (fault === "closed") expect(error).toBeInstanceOf(SqliteTransactionEndedError);
					else {
						expect(error).toBeInstanceOf(SqliteTransactionStateUnknownError);
						const reason = (error as SqliteTransactionStateUnknownError).readError;
						if (fault === "throws") expect(reason).toBe(readError);
						else expect(reason).toBeInstanceOf(TypeError);
					}
					expect(world.calls.at(-1)).toBe("tx: INSERT INTO t VALUES (1, 'rb')");
					expect(world.current()?.closed).toBe(false);
					await expectRetired(world.executor, error);
					expect(await ids(url)).toEqual([]);
				} finally {
					world.dispose();
				}
			});

	test("FAULT INJECTION: a `closed` that is not a boolean is an unreadable state: SqliteTransactionStateUnknownError (6h)", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		const error = await rejection(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO t VALUES (1, 'rb')");
				world.control.readClosed = () => "no";
				await tx.query("INSERT INTO t VALUES (2, 'rb')");
			}),
		);
		expect(error).toBeInstanceOf(SqliteTransactionStateUnknownError);
		expect((error as SqliteTransactionStateUnknownError).readError).toBeInstanceOf(TypeError);
		world.control.readClosed = undefined;
		await expectRetired(world.executor, error);
		world.dispose();
	});

	test("FAULT INJECTION: a COMMIT that throws SQLITE_BUSY after saving is SqliteCommitOutcomeUnknownError, not a retryable busy error (6c)", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		const commitError = injected("busy after COMMIT ran", "SQLITE_BUSY");
		world.control.commit = async (commit) => {
			await commit();
			throw commitError;
		};
		const error = await rejection(
			world.executor.transaction({ behavior: "immediate" }, (tx) =>
				tx.query("INSERT INTO t VALUES (1, 'rb')"),
			),
		);
		world.control.commit = undefined;
		expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
		expect((error as { cause?: unknown }).cause).toBe(commitError);
		expect(isRetryableBusyError(error)).toBe(false);
		expect(await ids(url)).toEqual([1]);
		// Not retired: the receipt is reconciled through this executor.
		expect((await world.executor.query("SELECT count(*) AS n FROM t")).rows).toEqual([{ n: 1 }]);
		world.dispose();
	});

	test("SQLite's own rollback with a sibling query issued in the same tick: SQLite's error, not retired (6c)", async () => {
		const url = await prepared();
		const executor = createLibsqlExecutor(() => createClient({ url }));
		await executor.query("INSERT INTO t VALUES (1, 'first')");
		for (const order of ["failing first", "failing second"] as const) {
			let outcomes: unknown[] = [];
			const error = await rejection(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO t VALUES (2, 'lost')");
					const failing = () => tx.query("INSERT OR ROLLBACK INTO t VALUES (1, 'duplicate')");
					const sibling = () => tx.query("INSERT INTO t VALUES (3, 'sibling')");
					const results = await Promise.allSettled(
						order === "failing first" ? [failing(), sibling()] : [sibling(), failing()],
					);
					outcomes = results.map((r) =>
						r.status === "fulfilled" ? r.value.rowCount : r.reason.code,
					);
				}),
			);
			expect([order, (error as { code?: string }).code]).toEqual([order, "SQLITE_CONSTRAINT"]);
			expect(outcomes).toEqual(
				order === "failing first"
					? ["SQLITE_CONSTRAINT", "SQLITE_CONSTRAINT"]
					: [1, "SQLITE_CONSTRAINT"],
			);
			expect(error).not.toBeInstanceOf(SqliteTransactionEndedError);
			expect(await ids(url)).toEqual([1]);
		}
		await executor.transaction({ behavior: "immediate" }, (tx) =>
			tx.query("INSERT INTO t VALUES (3, 'retry')"),
		);
		expect(await ids(url)).toEqual([1, 3]);
		await executor.close();
	});
});

describe("libSQL: the bare query() on the client's connection", () => {
	test("FAULT INJECTION: a busy file check reconnects and repeats verification before work", async () => {
		const world = retainedLibsql(await prepared());
		try {
			await world.client.execute("CREATE TEMP TABLE marker (id INTEGER)");
			const busy = injected("busy checking the main database", "SQLITE_BUSY");
			let checks = 0;
			world.control.execute = async (sql, execute) => {
				if (sql === "PRAGMA database_list" && ++checks === 1) throw busy;
				return execute();
			};
			expect(await rejection(world.executor.query("SELECT 1"))).toBe(busy);
			expect(world.calls.at(-1)).toBe("client: PRAGMA database_list");
			const result = await world.executor.query(
				"SELECT name FROM sqlite_temp_schema WHERE name = 'marker'",
			);
			expect(result.rows).toEqual([]);
			expect(checks).toBe(2);
		} finally {
			world.dispose();
		}
	});

	test("FAULT INJECTION: a busy PRAGMA replaces the idle connection without transaction cleanup", async () => {
		const world = retainedLibsql(await prepared());
		try {
			await world.executor.query("CREATE TEMP TABLE marker (id INTEGER)");
			const busy = injected("busy reading the pragma", "SQLITE_BUSY");
			world.control.execute = async (sql, execute) => {
				if (sql === "PRAGMA journal_mode") throw busy;
				return execute();
			};
			const mark = world.calls.length;
			expect(await rejection(world.executor.query("PRAGMA journal_mode"))).toBe(busy);
			expect(world.calls.slice(mark)).toEqual(["client: PRAGMA journal_mode"]);
			// A temporary table belongs only to the original connection.
			const result = await world.executor.query(
				"SELECT name FROM sqlite_temp_schema WHERE name = 'marker'",
			);
			expect(result.rows).toEqual([]);
		} finally {
			world.dispose();
		}
	});

	test("FAULT INJECTION: a COMMIT reporting no transaction must not roll back a replacement", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		try {
			await world.executor.query("SELECT 1");
			world.control.execute = async (sql, execute) => {
				if (sql !== "COMMIT") return execute();
				await world.client.execute("ROLLBACK");
				try {
					return await execute();
				} catch (error) {
					await world.client.execute("BEGIN IMMEDIATE");
					await world.client.execute("INSERT INTO t VALUES (2, 'replacement')");
					throw error;
				}
			};
			const error = await rejection(world.executor.query("INSERT INTO t VALUES (1, 'rb')"));
			expect(world.calls.at(-1)).toBe("client: COMMIT");
			expect(error).toBeInstanceOf(SqliteTransactionEndedError);
			await expectRetired(world.executor, error);
			await world.client.execute("COMMIT");
			expect(await ids(url)).toEqual([2]);
		} finally {
			world.dispose();
		}
	});

	test("FAULT INJECTION: a failing ROLLBACK after a failed statement is SqliteCleanupFailedError, and retires (6d)", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		await world.executor.query("INSERT INTO t VALUES (1, 'x')");
		const rollbackError = injected("ROLLBACK failure");
		world.control.execute = async (sql, execute) => {
			if (sql === "ROLLBACK") throw rollbackError;
			return execute();
		};
		const error = await rejection(world.executor.query("INSERT INTO t VALUES (1, 'duplicate')"));
		world.control.execute = undefined;
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).rollbackError).toBe(rollbackError);
		expect(String((error as SqliteCleanupFailedError).originalError)).toMatch(/UNIQUE/);
		await expectRetired(world.executor, error);
		await world.client.execute("ROLLBACK");
		world.dispose();
	});

	for (const code of ["SQLITE_IOERR", "SQLITE_BUSY"])
		test(`FAULT INJECTION: a COMMIT that throws ${code} after saving is SqliteCommitOutcomeUnknownError, not retired (6c)`, async () => {
			const url = await prepared();
			const world = retainedLibsql(url);
			await world.executor.query("SELECT 1");
			const commitError = injected(`${code} after COMMIT ran`, code);
			world.control.execute = async (sql, execute) => {
				const answer = await execute();
				if (sql === "COMMIT") throw commitError;
				return answer;
			};
			const error = await rejection(world.executor.query("INSERT INTO t VALUES (1, 'x')"));
			world.control.execute = undefined;
			expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
			expect((error as { cause?: unknown }).cause).toBe(commitError);
			expect(isRetryableBusyError(error)).toBe(false);
			expect(await ids(url)).toEqual([1]);
			expect((await world.executor.query("SELECT count(*) AS n FROM t")).rows).toEqual([{ n: 1 }]);
			world.dispose();
		});

	test("FAULT INJECTION: after the client check, the bare query's own BEGIN refused by the application's transaction is 5d", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		await world.executor.query("SELECT 1");
		await world.client.execute("BEGIN");
		await world.client.execute("INSERT INTO t VALUES (1, 'app')");
		const mark = world.calls.length;
		const error = await rejection(world.executor.query("SELECT id FROM t"));
		expect(error).toBeInstanceOf(SqliteForeignTransactionError);
		// Refused at the bare query's own BEGIN, not by the client check, and nothing else ran.
		expect(world.calls.slice(mark)).toEqual(["client: BEGIN DEFERRED"]);
		await world.client.execute("COMMIT");
		expect(await ids(url)).toEqual([1]);
		await expectRetired(world.executor, error);
		world.dispose();
	});

	test("FAULT INJECTION: after the client check, transaction()'s own BEGIN refused by the application's transaction is 5d", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		await world.executor.query("SELECT 1");
		await world.client.execute("BEGIN");
		const mark = world.calls.length;
		const error = await rejection(
			world.executor.transaction({ behavior: "immediate" }, async () => undefined),
		);
		expect(error).toBeInstanceOf(SqliteForeignTransactionError);
		expect(world.calls.slice(mark)).toEqual(["client.transaction(write)"]);
		await world.client.execute("COMMIT");
		await expectRetired(world.executor, error);
		world.dispose();
	});

	test("FAULT INJECTION: the client check's COMMIT failing rolls its own BEGIN back: the next call is not refused as foreign", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		const commitError = injected("COMMIT of the client check failed");
		let first = true;
		world.control.execute = async (sql, execute) => {
			if (sql === "COMMIT" && first) {
				first = false;
				throw commitError;
			}
			return execute();
		};
		expect(await rejection(world.executor.query("SELECT 1"))).toBe(commitError);
		expect(world.calls).toEqual(["client: BEGIN DEFERRED", "client: COMMIT", "client: ROLLBACK"]);
		expect((await world.executor.query("SELECT 1 AS x")).rows).toEqual([{ x: 1 }]);
		world.dispose();
	});

	test("close() waits for a bare query already running: it commits, and the client closes after it", async () => {
		const url = await prepared();
		const world = retainedLibsql(url);
		await world.executor.query("SELECT 1");
		let reached!: () => void;
		const atCommit = new Promise<void>((resolve) => {
			reached = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		world.control.execute = async (sql, execute) => {
			if (sql === "COMMIT") {
				reached();
				await gate;
			}
			return execute();
		};
		const running = world.executor.query("INSERT INTO t VALUES (1, 'x')");
		await atCommit;
		let closed = false;
		const closing = world.executor.close().then(() => {
			closed = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(closed).toBe(false);
		release();
		await running;
		await closing;
		expect(await ids(url)).toEqual([1]);
		world.dispose();
	});
});

describe("libSQL: creating the executor", () => {
	test("a remote client is closed before the refusal", () => {
		let closed = 0;
		const remote = {
			protocol: "https",
			close: () => {
				closed += 1;
			},
		};
		expect(() => createLibsqlExecutor(() => remote as never)).toThrow(/remote libSQL/);
		expect(closed).toBe(1);
	});

	test("a rejected async factory is refused synchronously and its rejection is handled", async () => {
		const invalid = async () => {
			throw new Error("failed to open");
		};
		expect(() => createLibsqlExecutor(invalid as never)).toThrow(SqliteExecutorSourceError);
		// Let the rejected promise settle so an unhandled rejection fails the test run.
		await new Promise((resolve) => setTimeout(resolve, 0));
	});

	test("an async factory is refused by name, and the client it resolves to is closed", async () => {
		let closed = 0;
		const client = {
			protocol: "file",
			close: () => {
				closed += 1;
			},
		};
		const error = (() => {
			try {
				createLibsqlExecutor((async () => client) as never);
			} catch (caught) {
				return caught;
			}
			throw new Error("expected a throw");
		})();
		expect(error).toBeInstanceOf(SqliteExecutorSourceError);
		expect((error as Error).message).toContain("not a promise");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(closed).toBe(1);
	});
});
