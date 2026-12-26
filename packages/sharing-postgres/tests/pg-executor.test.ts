import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
	createPgExecutor,
	DetachedPostgresTransactionError,
	type PgPoolConnection,
	PostgresCommitOutcomeUnknownError,
} from "../src/pg-executor.js";
import {
	type SerializablePostgresTransaction,
	type SqlValue,
	withSerializableRetry,
} from "../src/sql.js";

function fixture(hook?: (sql: string) => Promise<void>, events?: EventEmitter) {
	const statements: string[] = [];
	const released: (Error | boolean | undefined)[] = [];
	let connections = 0;
	const client: PgPoolConnection = {
		...(events
			? { on: events.on.bind(events), removeListener: events.removeListener.bind(events) }
			: {}),
		async query(sql) {
			statements.push(sql);
			await hook?.(sql);
			return sql === "SHOW transaction_isolation"
				? { rows: [{ transaction_isolation: "serializable" }], rowCount: 1 }
				: { rows: [{ value: 1 }], rowCount: 1 };
		},
		release(error) {
			released.push(error);
		},
	};
	const executor = createPgExecutor({
		async connect() {
			connections++;
			return client;
		},
	});
	return { executor, statements, released, connections: () => connections };
}

describe("pg executor transaction boundary", () => {
	test("an asynchronous checked-out client error is sticky and discards the transaction", async () => {
		const events = new EventEmitter();
		const failure = Object.assign(new Error("idle session terminated"), { code: "25P03" });
		const f = fixture(undefined, events);
		await expect(
			f.executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
				await tx.query("UPDATE business");
				expect(events.listenerCount("error")).toBe(1);
				expect(() => events.emit("error", failure)).not.toThrow();
				await expect(tx.query("UPDATE after failure")).rejects.toBeInstanceOf(
					DetachedPostgresTransactionError,
				);
			}),
		).rejects.toBe(failure);
		expect(f.statements).not.toContain("COMMIT");
		expect(f.statements).not.toContain("UPDATE after failure");
		expect(f.released).toEqual([true]);
		expect(events.listenerCount("error")).toBe(0);
	});
	test("standalone query observes asynchronous driver errors and removes its listener", async () => {
		const events = new EventEmitter(),
			failure = new Error("connection failed");
		const f = fixture(async () => {
			events.emit("error", failure);
		}, events);
		await expect(f.executor.query("SELECT 1")).rejects.toBe(failure);
		expect(f.released).toEqual([true]);
		expect(events.listenerCount("error")).toBe(0);
	});
	test("a removeListener that throws replaces neither a result nor a failure", async () => {
		const events = new EventEmitter();
		events.removeListener = () => {
			throw new Error("removeListener failed");
		};
		const failure = new Error("statement failed");
		const f = fixture(async (sql) => {
			if (sql === "BAD") throw failure;
		}, events);
		const serializable = { isolationLevel: "serializable" } as const;
		expect((await f.executor.query("SELECT 1")).rows).toEqual([{ value: 1 }]);
		await expect(f.executor.query("BAD")).rejects.toBe(failure);
		expect(await f.executor.transaction(serializable, async () => 42)).toBe(42);
		await expect(
			f.executor.transaction(serializable, async (tx) => {
				await tx.query("BAD");
			}),
		).rejects.toBe(failure);
		expect(f.connections()).toBe(4);
		expect(f.released).toHaveLength(4);
	});
	test("driver event during COMMIT remains an unknown outcome even with an apparent reply", async () => {
		const events = new EventEmitter(),
			failure = new Error("connection failed during commit");
		const f = fixture(async (sql) => {
			if (sql === "COMMIT") events.emit("error", failure);
		}, events);
		await expect(
			f.executor.transaction({ isolationLevel: "serializable" }, async () => 42),
		).rejects.toBeInstanceOf(PostgresCommitOutcomeUnknownError);
		expect(f.released).toEqual([true]);
		expect(events.listenerCount("error")).toBe(0);
	});
	test("driver failure during setup prevents callback entry", async () => {
		const events = new EventEmitter(),
			failure = new Error("setup connection failed");
		const f = fixture(async (sql) => {
			if (sql === "BEGIN ISOLATION LEVEL SERIALIZABLE") events.emit("error", failure);
		}, events);
		let called = false;
		await expect(
			f.executor.transaction({ isolationLevel: "serializable" }, async () => {
				called = true;
			}),
		).rejects.toBe(failure);
		expect(called).toBe(false);
		expect(f.released).toEqual([true]);
		expect(events.listenerCount("error")).toBe(0);
	});
	test("partial driver event interfaces fail before issuing a query", async () => {
		let queried = false;
		const executor = createPgExecutor({
			async connect() {
				return {
					on() {},
					async query() {
						queried = true;
						throw new Error("must not query");
					},
					release() {},
				};
			},
		});
		await expect(executor.query("SELECT 1")).rejects.toThrow("both on and removeListener");
		expect(queried).toBe(false);
	});

	test("driver COMMIT returning ROLLBACK is never success", async () => {
		const executor = createPgExecutor({
			async connect() {
				return {
					async query(sql: string) {
						return {
							rows: [{ transaction_isolation: "serializable" }],
							rowCount: 1,
							command: sql === "COMMIT" ? "ROLLBACK" : "OK",
						};
					},
					release() {},
				};
			},
		});
		await expect(
			executor.transaction({ isolationLevel: "serializable" }, async () => 42),
		).rejects.toMatchObject({ code: "TRANSACTION_ROLLED_BACK" });
	});
	test("pins one client, checks actual isolation and commits after callback", async () => {
		const f = fixture();
		const result = await f.executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			await tx.query("UPDATE business");
			await tx.query("INSERT receipt");
			return 42;
		});
		expect(result).toBe(42);
		expect(f.connections()).toBe(1);
		expect(f.statements).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE",
			"SHOW transaction_isolation",
			"UPDATE business",
			"INSERT receipt",
			"COMMIT",
		]);
		expect(f.released).toEqual([false]);
	});
	test("withSerializableRetry relies on the checked executor's own check and adds none", async () => {
		const f = fixture();
		await withSerializableRetry(f.executor, async (tx) => {
			// A managed delete or move takes its table locks before any snapshot-taking statement.
			await tx.query("LOCK TABLE business IN SHARE UPDATE EXCLUSIVE MODE");
			await tx.query("SELECT 1");
		});
		expect(f.statements).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE",
			"SHOW transaction_isolation",
			"LOCK TABLE business IN SHARE UPDATE EXCLUSIVE MODE",
			"SELECT 1",
			"COMMIT",
		]);
	});
	test("swallowed statement failure still rolls back", async () => {
		const failure = new Error("constraint failed");
		const f = fixture(async (sql) => {
			if (sql === "BAD") throw failure;
		});
		await expect(
			f.executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
				await tx.query("BAD").catch(() => undefined);
			}),
		).rejects.toBe(failure);
		expect(f.statements.at(-1)).toBe("ROLLBACK");
		expect(f.statements).not.toContain("COMMIT");
	});
	const unreadable = (failure: unknown): [string, () => SqlValue][] => [
		[
			"an array parameter whose element read throws",
			() =>
				Object.defineProperty(["first", "second"], 1, {
					enumerable: true,
					get() {
						throw failure;
					},
				}),
		],
		[
			"a Date parameter whose getTime() throws",
			() =>
				Object.assign(new Date(0), {
					getTime(): number {
						throw failure;
					},
				}),
		],
	];
	for (const failure of [new Error("parameter read failed"), "not an Error", undefined]) {
		for (const [name, parameter] of unreadable(failure)) {
			for (const awaited of [true, false]) {
				test(`${name} rolls back earlier writes (${awaited ? "caught" : "unawaited"}, ${String(failure)})`, async () => {
					const f = fixture();
					const outcome = await f.executor
						.transaction({ isolationLevel: "serializable" }, async (tx) => {
							await tx.query("UPDATE business");
							const bad = tx.query("BAD", [parameter()]);
							if (!awaited) return;
							const seen = await bad.then(
								() => ({ status: "fulfilled" }),
								(reason: unknown) => ({ status: "rejected", reason }),
							);
							expect(seen).toEqual({ status: "rejected", reason: failure });
							// The first failure stays: a later statement is refused with the same value.
							await tx.query("LATER").catch(() => undefined);
						})
						.then(
							() => ({ rejected: false, reason: undefined as unknown }),
							(reason: unknown) => ({ rejected: true, reason }),
						);
					expect(outcome.rejected).toBe(true);
					expect(outcome.reason).toBe(failure);
					expect(f.statements).toEqual([
						"BEGIN ISOLATION LEVEL SERIALIZABLE",
						"SHOW transaction_isolation",
						"UPDATE business",
						"ROLLBACK",
					]);
					expect(f.released).toEqual([false]);
				});
			}
		}
	}
	test("nested transaction rejection is sticky even when caught", async () => {
		const f = fixture();
		await expect(
			f.executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
				await tx.transaction({ isolationLevel: "serializable" }, async () => {}).catch(() => {});
			}),
		).rejects.toThrow("Nested transactions");
		expect(f.statements.at(-1)).toBe("ROLLBACK");
	});
	test("escaped handles reject after success and rollback", async () => {
		for (const fail of [false, true]) {
			const f = fixture();
			let escaped: SerializablePostgresTransaction | undefined;
			await f.executor
				.transaction({ isolationLevel: "serializable" }, async (tx) => {
					escaped = tx;
					if (fail) throw new Error("stop");
				})
				.catch(() => {});
			if (!escaped) throw new Error("Missing escaped handle");
			await expect(escaped.query("LATE")).rejects.toBeInstanceOf(DetachedPostgresTransactionError);
			expect(f.statements).not.toContain("LATE");
		}
	});
	test("no implicit retry of serialization failure", async () => {
		const failure = Object.assign(new Error("serialization"), { code: "40001" });
		const f = fixture(async (sql) => {
			if (sql === "COMMIT") throw failure;
		});
		let calls = 0;
		await expect(
			f.executor.transaction({ isolationLevel: "serializable" }, async () => {
				calls++;
			}),
		).rejects.toBe(failure);
		expect(calls).toBe(1);
	});
	test("deadlock, timeout and deferred constraint rejection surface without retries", async () => {
		for (const code of ["40P01", "55P03", "57014", "23514"]) {
			const failure = Object.assign(new Error("commit rejected"), { code });
			const f = fixture(async (sql) => {
				if (sql === "COMMIT") throw failure;
			});
			let calls = 0;
			await expect(
				f.executor.transaction({ isolationLevel: "serializable" }, async () => {
					calls++;
				}),
			).rejects.toBe(failure);
			expect(calls).toBe(1);
		}
	});
	test("a callback returning with a query still pending cannot commit", async () => {
		let finish!: () => void;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const f = fixture(async (sql) => {
			if (sql === "SLOW") {
				entered();
				await pending;
			}
		});
		let query: Promise<unknown> | undefined;
		const result = f.executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			query = tx.query("SLOW");
		});
		await started;
		expect(f.statements).not.toContain("ROLLBACK");
		expect(f.released).toHaveLength(0);
		finish();
		await expect(result).rejects.toThrow("must be awaited");
		await query;
		expect(f.statements).not.toContain("COMMIT");
		expect(f.statements.at(-1)).toBe("ROLLBACK");
	});
	test("callback error is preserved while an outstanding failed query drains", async () => {
		let finish!: () => void;
		let entered!: () => void;
		const pending = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const f = fixture(async (sql) => {
			if (sql === "SLOW") {
				entered();
				await pending;
				throw new Error("late query failure");
			}
		});
		const original = new Error("callback failed");
		const result = f.executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			void tx.query("SLOW");
			throw original;
		});
		await started;
		expect(f.statements).not.toContain("ROLLBACK");
		expect(f.released).toHaveLength(0);
		finish();
		await expect(result).rejects.toBe(original);
		expect(f.released).toEqual([true]);
	});
	test("commit acknowledgement loss is an unknown outcome and discards connection", async () => {
		const f = fixture(async (sql) => {
			if (sql === "COMMIT") throw new Error("socket closed");
		});
		await expect(
			f.executor.transaction({ isolationLevel: "serializable" }, async () => {}),
		).rejects.toBeInstanceOf(PostgresCommitOutcomeUnknownError);
		expect(f.released).toEqual([true]);
		expect(f.statements).not.toContain("ROLLBACK");
	});
	test("rollback failure preserves original failure and discards connection", async () => {
		const original = new Error("business failed");
		const f = fixture(async (sql) => {
			if (sql === "ROLLBACK") throw new Error("socket closed");
		});
		await expect(
			f.executor.transaction({ isolationLevel: "serializable" }, async () => {
				throw original;
			}),
		).rejects.toBe(original);
		expect(f.released).toEqual([true]);
	});
	test("incorrect driver isolation never invokes callback", async () => {
		let called = false;
		const f = fixture();
		const executor = createPgExecutor({
			async connect() {
				return {
					async query(sql: string) {
						f.statements.push(sql);
						return { rows: [{ transaction_isolation: "read committed" }], rowCount: 1 };
					},
					release() {},
				};
			},
		});
		await expect(
			executor.transaction({ isolationLevel: "serializable" }, async () => {
				called = true;
			}),
		).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE", reason: "unsupported_isolation" });
		expect(called).toBe(false);
		expect(f.statements.at(-1)).toBe("ROLLBACK");
	});
});

describe("executor-to-pool identity (internal entry point)", () => {
	test("true only for the executor createPgExecutor built over exactly that pool", async () => {
		const { isPgExecutorForPool } = await import("../src/internal/executor-identity.js");
		const pool = { connect: async () => fixture().executor as never };
		const other = { connect: pool.connect };
		const executor = createPgExecutor(pool);
		const sibling = createPgExecutor(other);
		expect(isPgExecutorForPool(executor, pool)).toBe(true);
		expect(isPgExecutorForPool(sibling, other)).toBe(true);
		// A genuine executor of another pool, a copy, a wrapper, or a non-object is not.
		expect(isPgExecutorForPool(sibling, pool)).toBe(false);
		expect(isPgExecutorForPool(executor, other)).toBe(false);
		expect(isPgExecutorForPool({ ...executor }, pool)).toBe(false);
		expect(
			isPgExecutorForPool({ query: executor.query, transaction: executor.transaction }, pool),
		).toBe(false);
		expect(isPgExecutorForPool(executor, { ...pool })).toBe(false);
		expect(isPgExecutorForPool(undefined, pool)).toBe(false);
		expect(isPgExecutorForPool(executor, null)).toBe(false);
		expect(isPgExecutorForPool("executor", "pool")).toBe(false);
	});
});
