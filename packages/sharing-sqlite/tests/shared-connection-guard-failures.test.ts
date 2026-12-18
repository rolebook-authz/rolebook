import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
	type BunSqliteDatabaseLike,
	type BunSqliteStatementLike,
	createBunSqliteExecutor,
	SqliteSharedConnectionGuardError,
} from "../src/bun.js";
import type { ParameterizedSqliteExecutor } from "../src/index.js";

/*
 * Failure injection at every step of the shared-connection guard. The rule the guard aims for: the
 * connection is not writable while a Rolebook transaction is open and application code can run, and
 * it is not left inside a transaction without the caller being told. When `query_only` cannot be
 * switched off afterwards the connection stays read-only and the error says so. The one case where
 * it may be writable (switching back on and ROLLBACK both fail) is pinned below as a known limitation.
 *
 * Each step fails in up to three ways: prepare() throws (nothing compiled), the statement compiles
 * and then run() throws (SQLite applies a flag pragma when it compiles one, so the switch has
 * happened), or the statement does nothing (a switch that silently did not apply).
 */

const ON = "PRAGMA query_only = ON";
const OFF = "PRAGMA query_only = OFF";
const READ = "PRAGMA query_only";

type Mode = "prepare" | "run" | "noop";

interface Rule {
	readonly sql: string;
	readonly mode: Mode;
	/** Matching statements to let through before failing. */
	skip: number;
	times: number;
	armed: boolean;
}

function injectable(database: Database) {
	const rules: Rule[] = [];
	const log: string[] = [];
	const handle: BunSqliteDatabaseLike = {
		prepare(sql: string): BunSqliteStatementLike {
			log.push(sql);
			const rule = rules.find(
				(candidate) => candidate.armed && candidate.times > 0 && candidate.sql === sql,
			);
			if (rule && rule.skip > 0) rule.skip -= 1;
			else if (rule) {
				rule.times -= 1;
				if (rule.mode === "prepare") throw new Error(`injected prepare failure: ${sql}`);
				if (rule.mode === "noop")
					return { columnNames: [], all: () => [], run: () => ({ changes: 0 }) };
				const statement = database.prepare(sql);
				return {
					columnNames: statement.columnNames,
					all: () => {
						throw new Error(`injected run failure: ${sql}`);
					},
					run: () => {
						throw new Error(`injected run failure: ${sql}`);
					},
					finalize: () => statement.finalize(),
				};
			}
			return database.prepare(sql);
		},
		get inTransaction() {
			return database.inTransaction;
		},
	};
	const fail = (
		sql: string,
		mode: Mode,
		options: { skip?: number; times?: number; armed?: boolean } = {},
	) => {
		const rule: Rule = {
			sql,
			mode,
			skip: options.skip ?? 0,
			times: options.times ?? 1,
			armed: options.armed ?? true,
		};
		rules.push(rule);
		return rule;
	};
	return { handle, log, fail };
}

function open() {
	const database = new Database(":memory:");
	database.run("CREATE TABLE item (value TEXT NOT NULL)");
	database.run("CREATE TABLE app_note (id TEXT)");
	database.run("CREATE TABLE parent (id TEXT PRIMARY KEY)");
	database.run(
		"CREATE TABLE child (parent_id TEXT REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)",
	);
	const injection = injectable(database);
	const executor = createBunSqliteExecutor(injection.handle);
	injection.log.length = 0;
	const read = (sql: string) => {
		const statement = database.prepare(sql);
		try {
			return Number(Object.values(statement.get() as object)[0]);
		} finally {
			statement.finalize();
		}
	};
	/** Whether an application write on the connection goes through right now. */
	const applicationWrite = () => {
		try {
			database.run("INSERT INTO app_note VALUES ('application')");
			return "accepted";
		} catch (error) {
			return (error as { code?: string }).code === "SQLITE_READONLY" ? "refused" : String(error);
		}
	};
	return {
		database,
		executor,
		...injection,
		queryOnly: () => read(READ),
		count: (table: string) => read(`SELECT count(*) FROM ${table}`),
		applicationWrite,
	};
}

async function settle<T>(promise: Promise<T>) {
	try {
		return { value: await promise };
	} catch (error) {
		return { error: error as Error };
	}
}

/** A transaction that writes once, holding an application write attempt after that write. */
function writeOnce(executor: ParameterizedSqliteExecutor, after?: () => void) {
	return executor.transaction({ behavior: "immediate" }, async (tx) => {
		const failed = await settle(tx.query("INSERT INTO item VALUES ('a')"));
		after?.();
		if ("error" in failed) throw failed.error;
	});
}

function expectClean(world: ReturnType<typeof open>) {
	expect(world.database.inTransaction).toBe(false);
	expect(world.queryOnly()).toBe(0);
	expect(world.count("item")).toBe(0);
}

describe("shared connection guard: failure injection", () => {
	for (const mode of ["prepare", "run"] as const) {
		test(`switching on after BEGIN fails (${mode}): rolled back, the operation never runs`, async () => {
			const world = open();
			world.fail(ON, mode);
			let ran = false;
			const result = await settle(
				world.executor.transaction({ behavior: "immediate" }, async () => {
					ran = true;
				}),
			);
			expect("error" in result && result.error.message).toContain(`injected ${mode} failure`);
			expect(ran).toBe(false);
			expectClean(world);
			expect(world.applicationWrite()).toBe("accepted");
			world.database.close();
		});

		test(`switching off before an own write fails (${mode}): the connection stays read-only, then rolls back`, async () => {
			const world = open();
			world.fail(OFF, mode);
			let inside: unknown;
			const result = await settle(
				writeOnce(world.executor, () => {
					inside = { inTransaction: world.database.inTransaction, write: world.applicationWrite() };
				}),
			);
			expect(inside).toEqual({ inTransaction: true, write: "refused" });
			expect("error" in result && result.error.message).toContain(`injected ${mode} failure`);
			expectClean(world);
			world.database.close();
		});

		test(`switching back on after an own write fails (${mode}): rolled back at once, before any other code runs`, async () => {
			const world = open();
			// The first ON follows BEGIN; the second follows the write.
			world.fail(ON, mode, { skip: 1 });
			let inside: unknown;
			const result = await settle(
				writeOnce(world.executor, () => {
					inside = { inTransaction: world.database.inTransaction, write: world.applicationWrite() };
				}),
			);
			// No transaction is left for the write to join. If the failed switch compiled, the
			// setting is on until the cleanup and the write is refused; otherwise it saves by itself.
			const write = mode === "run" ? "refused" : "accepted";
			expect(inside).toEqual({ inTransaction: false, write });
			expect("error" in result && result.error).toBeInstanceOf(SqliteSharedConnectionGuardError);
			expect("error" in result && result.error.message).toContain(
				"the transaction was rolled back",
			);
			expect("error" in result && (result.error.cause as Error).message).toContain(
				`injected ${mode} failure`,
			);
			expectClean(world);
			expect(world.count("app_note")).toBe(write === "accepted" ? 1 : 0);
			world.database.close();
		});

		test(`switching off before COMMIT fails (${mode}): rolled back with query_only on, nothing committed`, async () => {
			const world = open();
			const rule = world.fail(OFF, mode, { armed: false });
			const result = await settle(
				world.executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO item VALUES ('a')");
					rule.armed = true;
				}),
			);
			expect("error" in result && result.error.message).toContain(`injected ${mode} failure`);
			expectClean(world);
			expect(world.log.slice(-5)).toEqual([OFF, ON, "ROLLBACK", OFF, READ]);
			world.database.close();
		});
	}

	test("the own statement fails: query_only is back on before the caller sees the error", async () => {
		const world = open();
		let inside: unknown;
		const result = await settle(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				const failed = await settle(tx.query("INSERT INTO item VALUES (NULL)"));
				inside = {
					failed: "error" in failed,
					inTransaction: world.database.inTransaction,
					write: world.applicationWrite(),
				};
			}),
		);
		expect(inside).toEqual({ failed: true, inTransaction: true, write: "refused" });
		expect("error" in result && result.error.message).toContain("NOT NULL constraint failed");
		expectClean(world);
		world.database.close();
	});

	test("switching on after BEGIN does not take effect: refused before the operation runs", async () => {
		const world = open();
		world.fail(ON, "noop");
		let ran = false;
		const result = await settle(
			world.executor.transaction({ behavior: "immediate" }, async () => {
				ran = true;
			}),
		);
		expect("error" in result && result.error).toBeInstanceOf(SqliteSharedConnectionGuardError);
		expect("error" in result && result.error.message).toContain("did not take effect");
		expect(ran).toBe(false);
		expectClean(world);
		world.database.close();
	});

	test("switching off before COMMIT does not take effect: rolled back, not committed", async () => {
		const world = open();
		const rule = world.fail(OFF, "noop", { armed: false });
		const result = await settle(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO item VALUES ('a')");
				rule.armed = true;
			}),
		);
		expect("error" in result && result.error).toBeInstanceOf(SqliteSharedConnectionGuardError);
		expect("error" in result && result.error.message).toContain(
			"could not be switched off before COMMIT",
		);
		expectClean(world);
		world.database.close();
	});

	test("query_only cannot be switched off at all: the connection stays read-only and the error says so", async () => {
		const world = open();
		const rule = world.fail(OFF, "prepare", { armed: false, times: Number.POSITIVE_INFINITY });
		const original = new Error("operation failed");
		const result = await settle(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("SELECT 1");
				rule.armed = true;
				throw original;
			}),
		);
		expect("error" in result && result.error).toBeInstanceOf(SqliteSharedConnectionGuardError);
		expect("error" in result && result.error.message).toContain("stays read-only");
		expect("error" in result && result.error.cause).toBe(original);
		expect(world.database.inTransaction).toBe(false);
		expect(world.queryOnly()).toBe(1);
		expect(world.applicationWrite()).toBe("refused");
		// The next transaction will not override the setting it finds.
		rule.armed = false;
		const next = await settle(world.executor.transaction({ behavior: "immediate" }, async () => 1));
		expect("error" in next && next.error.message).toContain("query_only is already on");
		world.database.run(OFF);
		expect(
			await world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO item VALUES ('b')");
				return "committed";
			}),
		).toBe("committed");
		world.database.close();
	});

	test("COMMIT fails: rolled back with query_only on, nothing committed", async () => {
		const world = open();
		const result = await settle(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO child VALUES ('missing')");
			}),
		);
		expect("error" in result && result.error.message).toContain("FOREIGN KEY constraint failed");
		expectClean(world);
		expect(world.count("child")).toBe(0);
		expect(world.log.slice(-7)).toEqual([OFF, READ, "COMMIT", ON, "ROLLBACK", OFF, READ]);
		world.database.close();
	});

	test("COMMIT cannot be prepared: rolled back with query_only on", async () => {
		const world = open();
		world.fail("COMMIT", "prepare");
		const result = await settle(writeOnce(world.executor));
		expect("error" in result && result.error.message).toContain("injected prepare failure: COMMIT");
		expectClean(world);
		world.database.close();
	});

	/*
	 * A failed cleanup ROLLBACK leaves the connection inside the transaction, which blocks every later
	 * transaction on it. The caller gets a guard error saying so and how to recover, with the
	 * operation's error as `cause`: replacing it would hide what failed, and returning it alone would
	 * hide the stuck connection. The guard error is never retried (sql.ts), which is right: a retry
	 * on a connection still inside a transaction cannot start.
	 */
	test("ROLLBACK fails: a guard error says the connection is stuck read-only in its transaction, the operation's error as cause", async () => {
		const world = open();
		world.fail("ROLLBACK", "prepare");
		const original = new Error("operation failed");
		const result = await settle(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO item VALUES ('a')");
				throw original;
			}),
		);
		expect("error" in result && result.error).toBeInstanceOf(SqliteSharedConnectionGuardError);
		expect("error" in result && result.error.message).toContain(
			"still inside the transaction and read-only",
		);
		expect("error" in result && result.error.cause).toBe(original);
		// Never writable inside a transaction nobody will finish.
		expect(world.database.inTransaction).toBe(true);
		expect(world.queryOnly()).toBe(1);
		expect(world.applicationWrite()).toBe("refused");
		const blocked = await settle(
			world.executor.transaction({ behavior: "immediate" }, async () => 1),
		);
		expect("error" in blocked && blocked.error.message).toContain("already has a transaction");
		// The application recovers the connection itself.
		world.database.run("ROLLBACK");
		world.database.run(OFF);
		expectClean(world);
		expect(await world.executor.transaction({ behavior: "immediate" }, async () => "ok")).toBe(
			"ok",
		);
		world.database.close();
	});

	test("ROLLBACK fails and query_only cannot be switched on first: the guard error says the connection may accept writes", async () => {
		const world = open();
		const original = new Error("operation failed");
		const on = world.fail(ON, "prepare", { armed: false });
		world.fail("ROLLBACK", "prepare");
		const result = await settle(
			world.executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO item VALUES ('a')");
				// The next ON is the cleanup's, before its ROLLBACK. Switched off here to show the
				// worst case: the connection writable inside the transaction nobody finished.
				on.armed = true;
				world.database.run(OFF);
				throw original;
			}),
		);
		expect("error" in result && result.error).toBeInstanceOf(SqliteSharedConnectionGuardError);
		expect("error" in result && result.error.message).toContain("may accept writes");
		expect("error" in result && result.error.cause).toBe(original);
		expect(world.database.inTransaction).toBe(true);
		expect(world.applicationWrite()).toBe("accepted");
		world.database.run("ROLLBACK");
		expectClean(world);
		expect(world.count("app_note")).toBe(0);
		world.database.close();
	});

	/*
	 * KNOWN LIMITATION: when switching back on AND the ROLLBACK that follows both fail, the guard
	 * has nothing left to make the connection safe with. It says so in the error; application code
	 * can then write into the still-open transaction until Rolebook's cleanup rolls it back.
	 */
	test("switching back on and ROLLBACK both fail: the error says the connection may accept writes", async () => {
		const world = open();
		world.fail(ON, "prepare", { skip: 1 });
		world.fail("ROLLBACK", "prepare");
		let inside: unknown;
		const result = await settle(
			writeOnce(world.executor, () => {
				inside = { inTransaction: world.database.inTransaction, write: world.applicationWrite() };
			}),
		);
		expect(inside).toEqual({ inTransaction: true, write: "accepted" });
		expect("error" in result && result.error).toBeInstanceOf(SqliteSharedConnectionGuardError);
		expect("error" in result && result.error.message).toContain("may accept writes");
		// Rolebook's cleanup rolled the transaction back with the application's write in it.
		expectClean(world);
		expect(world.count("app_note")).toBe(0);
		world.database.close();
	});
});
