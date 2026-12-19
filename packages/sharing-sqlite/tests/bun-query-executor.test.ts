import { afterEach, describe, expect, test } from "bun:test";
import { QueryConfigurationError } from "@rolebook/sharing/internal/transaction-runtime";
import {
	createBunSqliteQueryExecutorWithHost,
	expireProtectedTransactions,
	isBunSqliteQueryExecutor,
	QueryLeaseExpiredError,
	runSqliteProtectedReadTransaction,
	runSqliteProtectedTransaction,
	runSqliteQueryLease,
	type SqliteQueryExecutor,
	startSqliteQueryLease,
} from "../src/bun-query-executor.js";
import { MAX_QUERY_IPC_BYTES } from "../src/bun-query-protocol.js";
import { createBunSqliteQueryExecutor, QueryCloseError } from "../src/bun-query.js";
import {
	SqliteCleanupFailedError,
	SqliteCommitOutcomeUnknownError,
	SqliteStatementInputError,
} from "../src/bun.js";
import { QueryUnavailableError } from "../src/query-errors.js";
import { type ParameterizedSqliteExecutor, withImmediateRetry } from "../src/sql.js";
import {
	eventually,
	type FakeHostOptions,
	fakeHost,
	HeldWork,
	nextTurn,
	rejectionOf,
	type WalFile,
	walFile,
} from "./bun-query-support.js";
import { READERS, SIGNALS } from "./fixtures/rollback-signals.js";

const files: WalFile[] = [];
const executors: SqliteQueryExecutor[] = [];
afterEach(async () => {
	for (const executor of executors.splice(0)) await executor.close().catch(() => undefined);
	for (const file of files.splice(0)) file.dispose();
});

function setup(options: FakeHostOptions & { readonly maxConnections?: number } = {}) {
	const file = walFile(["CREATE TABLE item (v TEXT)"]);
	files.push(file);
	const fake = fakeHost(options);
	const executor = createBunSqliteQueryExecutorWithHost(
		{
			filename: file.filename,
			...(options.maxConnections ? { maxConnections: options.maxConnections } : {}),
		},
		fake.host,
	);
	executors.push(executor);
	const count = () =>
		(file.connect().query("SELECT count(*) AS n FROM item").get() as { n: number }).n;
	return { file, fake, executor, count };
}

/** A worker answer refusing `request` without running it. */
function refusal(request: string, error: object, inTransaction = false): string {
	const { id } = JSON.parse(request) as { id: number };
	return JSON.stringify({ id, ok: false, error, inTransaction });
}

const protectedLifetime = {
	milliseconds: 2000,
	refused: () => new Error("unexpected settings"),
	timeout: () => new Error("unexpected timeout"),
};

function runWorkerTransaction(
	kind: "ordinary" | "protected" | "protected-read" | "lease",
	executor: SqliteQueryExecutor,
	operation: (tx: ParameterizedSqliteExecutor) => Promise<void>,
) {
	switch (kind) {
		case "ordinary":
			return withImmediateRetry(executor, operation, { backoffMs: () => 0 });
		case "protected":
			return runSqliteProtectedTransaction(executor, protectedLifetime, operation);
		case "protected-read":
			return runSqliteProtectedReadTransaction(executor, protectedLifetime.refused, operation);
		case "lease":
			return runSqliteQueryLease(executor, { remainingMs: 2000 }, operation);
	}
}

describe("worker executor configuration", () => {
	test("validates options before starting anything and fails with the fixed error", () => {
		let started = 0;
		const host = () => {
			started += 1;
			throw new Error("unreachable");
		};
		const filename = "/var/data/app.db";
		const getter = {};
		Object.defineProperty(getter, "filename", { get: () => filename, enumerable: true });
		const invalid: unknown[] = [
			undefined,
			null,
			"app.db",
			[],
			{},
			{ filename: "relative.db" },
			{ filename: ":memory:" },
			{ filename: "file:/var/data/app.db" },
			{ filename: "//host/share/app.db" },
			{ filename: "/var/../app.db" },
			{ filename, maxConnections: 0 },
			{ filename, maxConnections: 33 },
			{ filename, maxConnections: 1.5 },
			{ filename, maxConnections: "4" },
			{ filename, maxConnections: null },
			{ filename, maxConnections: Number.NaN },
			{ filename, extra: true },
			{ filename, [Symbol("x")]: 1 },
			getter,
			Object.assign(Object.create({ inherited: 1 }), { filename }),
			new (class Options {
				filename = filename;
			})(),
		];
		for (const options of invalid) {
			let caught: unknown;
			try {
				createBunSqliteQueryExecutorWithHost(options, host);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(QueryConfigurationError);
			expect(caught).toMatchObject({
				name: "QueryConfigurationError",
				code: "QUERY_CONFIGURATION_INVALID",
				message: "Invalid authorized query configuration",
			});
			expect((caught as Error).cause).toBeUndefined();
		}
		expect(() => createBunSqliteQueryExecutor({ filename: "relative.db" })).toThrow(
			QueryConfigurationError,
		);
		for (const maxConnections of [1, 32, undefined]) {
			const executor = createBunSqliteQueryExecutorWithHost(
				Object.assign(Object.create(null), { filename, maxConnections }),
				host,
			);
			expect(Object.isFrozen(executor)).toBe(true);
			executors.push(executor);
		}
		// Construction does no I/O and starts no worker.
		expect(started).toBe(0);
	});

	test("brands only the executors this module made", async () => {
		const { executor } = setup();
		expect(isBunSqliteQueryExecutor(executor)).toBe(true);
		const lookAlike = Object.freeze({ ...executor });
		for (const value of [lookAlike, {}, null, undefined, "executor", executor.query]) {
			expect(isBunSqliteQueryExecutor(value)).toBe(false);
			expect(
				await rejectionOf(runSqliteQueryLease(value, { remainingMs: 100 }, async () => "leaked")),
			).toBeInstanceOf(QueryUnavailableError);
		}
		for (const remainingMs of [0, -1, 2001, 1.5, Number.NaN, "100"]) {
			expect(
				await rejectionOf(
					runSqliteQueryLease(executor, { remainingMs: remainingMs as number }, async () => 1),
				),
			).toBeInstanceOf(TypeError);
		}
	});

	test("uses the shared error classes, and keeps the worker's module graph free of them", async () => {
		const shared = await import("@rolebook/sharing/internal/transaction-runtime");
		expect(QueryCloseError).toBe(shared.QueryCloseError);
		expect(QueryConfigurationError).toBe(shared.QueryConfigurationError);
		// The worker thread loads only these modules; none of them may pull in @rolebook/sharing.
		for (const file of ["bun-query-worker", "bun-query-worker-core", "bun-query-protocol"]) {
			const source = await Bun.file(new URL(`../src/${file}.ts`, import.meta.url)).text();
			expect(source).not.toContain("@rolebook/sharing");
		}
		const errors = await Bun.file(new URL("../src/query-errors.ts", import.meta.url)).text();
		expect(errors).not.toMatch(/^import /m);
		expect(errors).not.toContain("class QueryCloseError");
		expect(errors).not.toContain("class QueryConfigurationError");
	});
});

describe("worker executor failure handling", () => {
	test("a COMMIT in flight when the executor closes has an unknown outcome", async () => {
		const { executor, fake, count } = setup({
			onPost: (message, worker) => {
				if (message.includes('"op":"commit"')) worker.hold = true;
			},
		});
		const work = new HeldWork();
		try {
			const transaction = work.add(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO item VALUES ('committed?')");
					return "done";
				}),
			);
			// Wait until the COMMIT is posted, then close while it is outstanding.
			await eventually(() => fake.workers[0]?.held.length === 1 || work.failures.length > 0);
			const closing = executor.close();
			const error = await rejectionOf(transaction);
			expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
			expect(error).toMatchObject({ code: "COMMIT_OUTCOME_UNKNOWN" });
			// The worker really did commit before it went away: the outcome was not a rollback.
			fake.workers[0]?.release();
			await closing;
			expect(count()).toBe(1);
		} finally {
			await work.drain(executor);
		}
	});

	test("a statement outside a transaction in flight at close has an unknown outcome", async () => {
		const { executor, fake } = setup();
		await executor.query("SELECT 1");
		const worker = fake.workers[0];
		if (!worker) throw new Error("no worker");
		const work = new HeldWork();
		try {
			worker.hold = true;
			const write = work.add(executor.query("INSERT INTO item VALUES ('maybe')"));
			await eventually(() => worker.held.length > 0 || work.failures.length > 0);
			const closed = executor.close();
			expect(await rejectionOf(write)).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
			await closed;
		} finally {
			await work.drain(executor);
		}
	});

	test("a transaction statement in flight at close never commits", async () => {
		const { executor, fake, count } = setup();
		const work = new HeldWork();
		let after: Error | undefined;
		try {
			const transaction = work.add(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO item VALUES ('first')");
					const worker = fake.workers[0];
					if (worker) worker.hold = true;
					try {
						await tx.query("INSERT INTO item VALUES ('second')");
					} catch (error) {
						after = await rejectionOf(tx.query("SELECT 1"));
						throw error;
					}
				}),
			);
			await eventually(() => fake.workers[0]?.held.length === 1 || work.failures.length > 0);
			expect(work.failures).toEqual([]);
			const closed = executor.close();
			const error = await rejectionOf(transaction);
			expect(error).toBeInstanceOf(QueryUnavailableError);
			expect(error).toMatchObject({
				name: "QueryUnavailableError",
				code: "QUERY_UNAVAILABLE",
				message: "Authorized query executor unavailable",
			});
			// The failure is sticky for the rest of the callback.
			expect(after).toBe(error);
			await closed;
			expect(count()).toBe(0);
		} finally {
			await work.drain(executor);
		}
	});

	test("a crashed worker fails its work and frees its slot after exit", async () => {
		const { executor, fake } = setup({ maxConnections: 1 });
		await executor.query("SELECT 1");
		const worker = fake.workers[0];
		if (!worker) throw new Error("no worker");
		const work = new HeldWork();
		try {
			worker.hold = true;
			const transaction = work.add(
				executor.transaction({ behavior: "deferred" }, (tx) => tx.query("SELECT 1")),
			);
			await eventually(() => worker.held.length > 0 || work.failures.length > 0);
			worker.crash();
			expect(await rejectionOf(transaction)).toBeInstanceOf(QueryUnavailableError);
			expect(worker.terminated).toBe(true);
			await nextTurn();
			expect((await executor.query("SELECT 2 AS two")).rows).toEqual([{ two: 2 }]);
			expect(fake.workers).toHaveLength(2);
			// An unexpected exit is handled like a crash; a duplicate exit is ignored.
			const second = fake.workers[1];
			second?.exit();
			second?.exit();
			expect((await executor.query("SELECT 3 AS three")).rows).toEqual([{ three: 3 }]);
		} finally {
			await work.drain(executor);
		}
	});

	test("a malformed, unexpected, or mismatched response retires the worker", async () => {
		const tamper = { mode: "none" as "none" | "garbage" | "id" | "refuse" };
		const { executor, fake } = setup({
			maxConnections: 1,
			transform: (response, request) => {
				if (tamper.mode === "garbage") return { not: "a string" };
				if (tamper.mode === "id") return response.replace(/"id":(\d+)/, '"id":999');
				if (tamper.mode === "refuse") {
					const { id } = JSON.parse(request) as { id: number };
					return JSON.stringify({ id, ok: false, error: { type: "state" }, inTransaction: false });
				}
				return response;
			},
		});
		await executor.query("SELECT 1");
		// The statement may have run before its answer was lost: its outcome is unknown.
		for (const mode of ["garbage", "id"] as const) {
			tamper.mode = mode;
			expect(await rejectionOf(executor.query("SELECT 1"))).toBeInstanceOf(
				SqliteCommitOutcomeUnknownError,
			);
			tamper.mode = "none";
			fake.workers.at(-1)?.exit();
		}
		// A refusal the worker reports is definite, but still retires the worker.
		tamper.mode = "refuse";
		expect(await rejectionOf(executor.query("SELECT 1"))).toBeInstanceOf(QueryUnavailableError);
		tamper.mode = "none";
		expect(fake.workers.at(-1)?.terminated).toBe(true);
		await nextTurn();
		// A message nobody asked for also retires the worker.
		await executor.query("SELECT 1");
		const current = fake.workers.at(-1);
		current?.send('{"id":1,"ok":true,"rowCount":0,"columns":[],"rows":[]}');
		expect(current?.terminated).toBe(true);
		await nextTurn();
		expect((await executor.query("SELECT 4 AS four")).rows).toEqual([{ four: 4 }]);
		expect(fake.workers).toHaveLength(5);
		expect(fake.workers.slice(0, 4).every((worker) => worker.terminated)).toBe(true);
	});

	test("reports provisioning failures, and a busy one as its driver error", async () => {
		const configuration = setup({ ready: () => '{"type":"provision_failed"}' });
		const error = await rejectionOf(configuration.executor.query("SELECT 1"));
		expect(error).toBeInstanceOf(QueryConfigurationError);
		expect(configuration.fake.workers[0]?.terminated).toBe(true);
		const busy = setup({
			ready: () =>
				JSON.stringify({
					type: "provision_failed",
					error: {
						type: "sql",
						name: "SQLiteError",
						message: "database is locked",
						code: "SQLITE_BUSY",
						errno: 5,
					},
				}),
		});
		expect(await rejectionOf(busy.executor.query("SELECT 1"))).toMatchObject({
			name: "SQLiteError",
			code: "SQLITE_BUSY",
		});
		const garbled = setup({ ready: () => "garbled" });
		expect(await rejectionOf(garbled.executor.query("SELECT 1"))).toBeInstanceOf(
			QueryUnavailableError,
		);
	});

	test("the busy retry recovers when a worker reports a busy database", async () => {
		let busyLeft = 2;
		const { executor, count } = setup({
			intercept: (request) => {
				if (!request.includes('"op":"begin"') || busyLeft === 0) return undefined;
				busyLeft -= 1;
				return refusal(request, {
					type: "sql",
					name: "SQLiteError",
					message: "database is locked",
					code: "SQLITE_BUSY",
					errno: 5,
				});
			},
		});
		await withImmediateRetry(
			executor,
			async (tx) => {
				await tx.query("INSERT INTO item VALUES ('retried')");
			},
			{ backoffMs: () => 0 },
		);
		expect(busyLeft).toBe(0);
		expect(count()).toBe(1);
	});

	test("a BEGIN refused for another reason retires the worker", async () => {
		const { executor, fake } = setup({
			intercept: (request) =>
				request.includes('"op":"begin"') ? refusal(request, { type: "state" }, true) : undefined,
		});
		expect(
			await rejectionOf(executor.transaction({ behavior: "deferred" }, async () => 1)),
		).toBeInstanceOf(QueryUnavailableError);
		expect(fake.workers[0]?.terminated).toBe(true);
	});

	for (const kind of ["ordinary", "protected", "protected-read", "lease"] as const) {
		test(`FAULT INJECTION: ${kind} local refusal still needs cleanup when its worker subsequently exits`, async () => {
			const { executor, fake } = setup();
			let local: Error | undefined;
			const error = await rejectionOf(
				runWorkerTransaction(kind, executor, async (tx) => {
					local = await rejectionOf(tx.query("SELECT ?", ["x".repeat(MAX_QUERY_IPC_BYTES)]));
					fake.workers[0]?.exit();
				}),
			);
			expect(local).toBeInstanceOf(QueryUnavailableError);
			expect(error).toBeInstanceOf(SqliteCleanupFailedError);
			expect((error as SqliteCleanupFailedError).originalError).toBe(local);
		});

		for (const open of [true, false]) {
			test(`FAULT INJECTION: ${kind} snapshot busy with failed cleanup, open=${open}, never retries`, async () => {
				let attempts = 0;
				const { executor, fake } = setup({
					intercept: (request) => {
						if (!request.includes('"op":"begin"')) return;
						attempts++;
						const busy = {
							type: "sql",
							name: "SQLiteError",
							code: "SQLITE_BUSY",
							message: "snapshot busy",
						};
						const rollback = {
							type: "sql",
							name: "SQLiteError",
							code: "SQLITE_IOERR",
							message: "rollback failed",
						};
						return refusal(
							request,
							open ? busy : { type: "cleanup", original: busy, rollback },
							open,
						);
					},
				});
				let entered = false;
				const error = await rejectionOf(
					runWorkerTransaction(kind, executor, async () => {
						entered = true;
					}),
				);
				expect(error).toBeInstanceOf(SqliteCleanupFailedError);
				const cleanup = error as SqliteCleanupFailedError;
				expect(cleanup.originalError).toMatchObject({
					code: "SQLITE_BUSY",
					message: "snapshot busy",
				});
				if (!open) expect(cleanup.rollbackError).toMatchObject({ code: "SQLITE_IOERR" });
				expect(cleanup.cause).toBeUndefined();
				for (const read of Object.values(READERS)) expect(read(cleanup)).toBe(false);
				expect(attempts).toBe(1);
				expect(entered).toBe(false);
				expect(fake.workers[0]?.terminated).toBe(true);
			});
		}

		if (kind === "ordinary") continue;
		for (const [name, signal] of SIGNALS) {
			test(`FAULT INJECTION: ${kind} hides ${name} after rollback failure`, async () => {
				const { executor, fake } = setup({
					intercept: (request) =>
						request.includes('"op":"rollback"')
							? refusal(request, { type: "state" }, true)
							: undefined,
				});
				const original = signal();
				const error = await rejectionOf(
					runWorkerTransaction(kind, executor, async () => {
						throw original;
					}),
				);
				expect(error).toBeInstanceOf(SqliteCleanupFailedError);
				expect((error as SqliteCleanupFailedError).originalError).toBe(original);
				expect(error.cause).toBeUndefined();
				for (const read of Object.values(READERS)) expect(read(error)).toBe(false);
				expect(fake.workers[0]?.terminated).toBe(true);
			});
		}
		test(`FAULT INJECTION: ${kind} caught busy followed by failed rollback is terminal`, async () => {
			const { executor } = setup({
				intercept: (request) => {
					if (request.includes('"op":"tx-query"'))
						return refusal(
							request,
							{
								type: "sql",
								name: "SQLiteError",
								code: "SQLITE_BUSY",
								message: "busy",
							},
							true,
						);
					if (request.includes('"op":"rollback"')) return refusal(request, { type: "state" }, true);
				},
			});
			const error = await rejectionOf(
				runWorkerTransaction(kind, executor, async (tx) => {
					await rejectionOf(tx.query("SELECT 1"));
				}),
			);
			expect(error).toBeInstanceOf(SqliteCleanupFailedError);
			expect((error as SqliteCleanupFailedError).originalError).toMatchObject({
				code: "SQLITE_BUSY",
			});
			for (const read of Object.values(READERS)) expect(read(error)).toBe(false);
		});
	}

	test("FAULT INJECTION: a protected timeout while a state refusal is in flight requires cleanup", async () => {
		const { executor, fake } = setup({
			transform(response, request) {
				if (!request.includes('"op":"tx-query"')) return response;
				expect(expireProtectedTransactions(executor)).toBe(1);
				return refusal(request, { type: "state" }, false);
			},
		});
		const timeout = new QueryUnavailableError();
		const error = await rejectionOf(
			runSqliteProtectedTransaction(
				executor,
				{ ...protectedLifetime, timeout: () => timeout },
				(tx) => tx.query("SELECT 1"),
			),
		);
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).originalError).toBe(timeout);
		expect(fake.workers[0]?.posted.some((message) => message.includes('"op":"rollback"'))).toBe(
			false,
		);
		expect(fake.workers[0]?.terminated).toBe(true);
	});

	test("a refusal before COMMIT or during ROLLBACK retires the worker without claiming a commit", async () => {
		const refuse = { op: "" };
		const { executor, fake, count } = setup({
			intercept: (request) =>
				refuse.op !== "" && request.includes(`"op":"${refuse.op}"`)
					? refusal(request, { type: "state" }, refuse.op === "rollback")
					: undefined,
		});
		refuse.op = "commit";
		expect(
			await rejectionOf(
				executor.transaction({ behavior: "immediate" }, async (tx) => {
					await tx.query("INSERT INTO item VALUES ('x')");
				}),
			),
		).toBeInstanceOf(QueryUnavailableError);
		expect(fake.workers[0]?.terminated).toBe(true);
		refuse.op = "rollback";
		const original = new Error("application failure");
		const cleanup = await rejectionOf(
			executor.transaction({ behavior: "immediate" }, async () => {
				throw original;
			}),
		);
		expect(cleanup).toBeInstanceOf(SqliteCleanupFailedError);
		expect((cleanup as SqliteCleanupFailedError).originalError).toBe(original);
		expect((cleanup as SqliteCleanupFailedError).rollbackError).toBeInstanceOf(
			QueryUnavailableError,
		);
		expect(fake.workers[1]?.terminated).toBe(true);
		await nextTurn();
		expect(count()).toBe(0);
	});

	test("FAULT INJECTION: a busy COMMIT followed by a failed rollback is never retried", async () => {
		let attempts = 0;
		const { executor, fake } = setup({
			intercept: (request) => {
				if (request.includes('"op":"commit"'))
					return refusal(
						request,
						{ type: "sql", name: "SQLiteError", message: "busy", code: "SQLITE_BUSY", errno: 5 },
						true,
					);
				if (request.includes('"op":"rollback"')) return refusal(request, { type: "state" }, true);
			},
		});
		const error = await rejectionOf(
			withImmediateRetry(
				executor,
				async () => {
					attempts++;
				},
				{ backoffMs: () => 0 },
			),
		);
		expect(error).toBeInstanceOf(SqliteCleanupFailedError);
		expect((error as SqliteCleanupFailedError).originalError).toMatchObject({
			code: "SQLITE_BUSY",
		});
		expect(attempts).toBe(1);
		expect(fake.workers[0]?.terminated).toBe(true);
	});

	test("a failed COMMIT rolls back, unless SQLite already ended the transaction", async () => {
		const endedByCommit = { value: false };
		const { executor, file, fake } = setup({
			intercept: (request) =>
				endedByCommit.value && request.includes('"op":"commit"')
					? refusal(request, {
							type: "sql",
							name: "SQLiteError",
							message: "disk I/O error",
							code: "SQLITE_IOERR",
						})
					: undefined,
		});
		const connection = file.connect();
		connection.run("CREATE TABLE parent (id TEXT PRIMARY KEY)");
		connection.run(
			"CREATE TABLE child (parent_id TEXT REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)",
		);
		const failed = await rejectionOf(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO child VALUES ('missing')");
			}),
		);
		expect(failed.message).toBe("FOREIGN KEY constraint failed");
		expect(connection.query("SELECT count(*) AS n FROM child").get()).toEqual({ n: 0 });
		endedByCommit.value = true;
		const unknown = await rejectionOf(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				await tx.query("INSERT INTO item VALUES ('maybe')");
			}),
		);
		expect(unknown).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
		expect(unknown.cause).toMatchObject({ message: "disk I/O error", code: "SQLITE_IOERR" });
		expect(fake.workers).toHaveLength(1);
	});

	for (const [name, signal] of SIGNALS)
		for (const reason of ["failed", "lost"] as const)
			test(`FAULT INJECTION: ${name} stays hidden when worker rollback is ${reason}`, async () => {
				const { executor, fake } = setup({
					intercept: (request) =>
						request.includes('"op":"rollback"')
							? refusal(
									request,
									reason === "lost"
										? { type: "state" }
										: {
												type: "sql",
												name: "SQLiteError",
												message: "busy",
												code: "SQLITE_BUSY",
												errno: 5,
											},
									reason === "failed",
								)
							: undefined,
				});
				const original = signal();
				const error = await rejectionOf(
					executor.transaction({ behavior: "immediate" }, async () => {
						throw original;
					}),
				);
				expect(error).toBeInstanceOf(SqliteCleanupFailedError);
				const cleanup = error as SqliteCleanupFailedError;
				expect(cleanup.originalError).toBe(original);
				expect(cleanup.cause).toBeUndefined();
				if (reason === "failed")
					expect(cleanup.rollbackError).toMatchObject({ code: "SQLITE_BUSY" });
				else expect(cleanup.rollbackError).toBeInstanceOf(QueryUnavailableError);
				for (const read of Object.values(READERS)) expect(read(cleanup)).toBe(false);
				expect(fake.workers[0]?.terminated).toBe(true);
				await executor.query("SELECT 1");
				expect(fake.workers).toHaveLength(2);
			});

	test("a worker that dies during ROLLBACK keeps the original error for diagnosis only", async () => {
		const { executor, fake } = setup({
			onPost: (message, worker) => {
				if (message.includes('"op":"rollback"')) worker.hold = true;
			},
		});
		const original = new Error("application failure");
		const work = new HeldWork();
		try {
			const transaction = work.add(
				executor.transaction({ behavior: "immediate" }, async () => {
					throw original;
				}),
			);
			await eventually(() => fake.workers[0]?.held.length === 1 || work.failures.length > 0);
			fake.workers[0]?.crash();
			const error = await rejectionOf(transaction);
			expect(error).toBeInstanceOf(SqliteCleanupFailedError);
			expect((error as SqliteCleanupFailedError).originalError).toBe(original);
			expect(error.cause).toBeUndefined();
		} finally {
			await work.drain(executor);
		}
	});

	test("refuses transaction control outside transaction()", async () => {
		const { executor, fake } = setup();
		for (const sql of ["BEGIN", "COMMIT", " /* c */ ROLLBACK", "savepoint s", "END"]) {
			expect((await rejectionOf(executor.query(sql))).message).toBe(
				"Transaction-control statements must use the executor's transaction()",
			);
		}
		expect(await rejectionOf(executor.query(1 as never))).toBeInstanceOf(TypeError);
		expect(await rejectionOf(executor.query("SELECT ?", "x" as never))).toBeInstanceOf(TypeError);
		expect(fake.workers).toHaveLength(0);
	});

	test("a lease whose end is refused fails closed", async () => {
		const { executor, fake } = setup({
			intercept: (request) =>
				request.includes('"op":"rollback"') ? refusal(request, { type: "state" }) : undefined,
		});
		expect(
			await rejectionOf(runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => "page")),
		).toBeInstanceOf(QueryUnavailableError);
		expect(fake.workers[0]?.terminated).toBe(true);
	});

	test("a host that cannot start or reach a worker fails the call, never the queue", async () => {
		let failures = 1;
		const { executor, fake } = setup({ maxConnections: 1, failSpawn: () => failures-- > 0 });
		expect(await rejectionOf(executor.query("SELECT 1"))).toBeInstanceOf(QueryUnavailableError);
		const work = new HeldWork();
		const held = work.gate();
		try {
			const holder = work.add(executor.transaction({ behavior: "deferred" }, () => held.promise));
			await eventually(() => fake.workers.length > 0);
			// Work queued behind a worker whose first replacement cannot start.
			failures = 1;
			const queued = work.add(executor.query("SELECT 1 AS one"));
			const second = work.add(executor.query("SELECT 2 AS two"));
			fake.workers[0]?.crash();
			held.open();
			expect(await rejectionOf(holder)).toBeInstanceOf(QueryUnavailableError);
			fake.workers[0]?.exit();
			expect(await rejectionOf(queued)).toBeInstanceOf(QueryUnavailableError);
			expect((await second).rows).toEqual([{ two: 2 }]);
		} finally {
			await work.drain(executor);
		}
		// A post that throws is not sent.
		const posting = setup({ failPost: (message) => message.includes("FAIL") });
		expect(await rejectionOf(posting.executor.query("SELECT 'FAIL'"))).toBeInstanceOf(
			QueryUnavailableError,
		);
		expect(posting.fake.workers[0]?.terminated).toBe(true);
	});

	test("a host that cannot start a worker during close still lets close finish", async () => {
		const { executor } = setup({ maxConnections: 1, failSpawn: () => true });
		const query = rejectionOf(executor.query("SELECT 1"));
		const closed = executor.close();
		expect(await query).toBeInstanceOf(QueryUnavailableError);
		await closed;
	});

	test("close while provisioning fails and other work waits leaves no rejection unhandled", async () => {
		// bun:test fails the running test on any unhandled rejection by itself; the listener below
		// is a second guard for runners that only report one.
		const unhandled: unknown[] = [];
		const probe = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", probe);
		try {
			let started = 0;
			const busyReady = JSON.stringify({
				type: "provision_failed",
				error: {
					type: "sql",
					name: "SQLiteError",
					message: "database is locked",
					code: "SQLITE_BUSY_RECOVERY",
					errno: 261,
				},
			});
			// The first worker fails provisioning busy; the second never reports ready.
			const { executor, fake } = setup({
				maxConnections: 2,
				exitOnTerminate: false,
				ready: (message) => {
					started += 1;
					return started === 1 ? busyReady : started === 2 ? undefined : message;
				},
			});
			// Every caller observes its own promise, as a caller must.
			const outcome = (promise: Promise<unknown>) =>
				promise.then(
					() => "resolved",
					(error: Error) => `${error.name}:${(error as { code?: string }).code}`,
				);
			const leases = [0, 1].map(() =>
				outcome(runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => 1)),
			);
			const queued = outcome(executor.query("SELECT 1"));
			await eventually(() => fake.workers.length === 2);
			await nextTurn(10);
			const closing = outcome(executor.close());
			for (const worker of fake.workers) worker.exit();
			expect(await Promise.all(leases)).toEqual([
				"SQLiteError:SQLITE_BUSY_RECOVERY",
				"QueryUnavailableError:QUERY_UNAVAILABLE",
			]);
			expect(await queued).toBe("QueryUnavailableError:QUERY_UNAVAILABLE");
			expect(await closing).toBe("resolved");
			// Give any library-created rejection the turns it needs to be reported.
			await nextTurn(20);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", probe);
		}
	});
});

describe("worker executor capacity, leases and close", () => {
	test("ordinary work waits for a worker; a lease never waits", async () => {
		const { executor, fake } = setup({ maxConnections: 1 });
		const work = new HeldWork();
		const held = work.gate();
		try {
			let inside = false;
			const holder = work.add(
				executor.transaction({ behavior: "deferred" }, async (tx) => {
					await tx.query("SELECT 1");
					inside = true;
					await held.promise;
					return "held";
				}),
			);
			await eventually(() => inside || work.failures.length > 0);
			expect(work.failures).toEqual([]);
			const waiting = work.add(executor.query("SELECT 2 AS two"));
			expect(
				await rejectionOf(runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => "page")),
			).toBeInstanceOf(QueryUnavailableError);
			held.open();
			expect(await holder).toBe("held");
			expect((await waiting).rows).toEqual([{ two: 2 }]);
			expect(fake.workers).toHaveLength(1);
			expect(await runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => "page")).toBe(
				"page",
			);
			expect(fake.workers).toHaveLength(1);
		} finally {
			await work.drain(executor);
		}
	});

	test("an elapsed lease deadline terminates its worker; a replacement waits for the exit", async () => {
		const { executor, fake } = setup({ maxConnections: 1, exitOnTerminate: false });
		const work = new HeldWork();
		let started = false;
		let late: Error | undefined;
		try {
			const lease = work.add(
				runSqliteQueryLease(executor, { remainingMs: 50 }, async (tx) => {
					await tx.query("SELECT 1");
					const worker = fake.workers[0];
					if (worker) worker.hold = true;
					started = true;
					try {
						return await tx.query("SELECT 2");
					} catch {
						late = await rejectionOf(tx.query("SELECT 3"));
						return "too late";
					}
				}),
			);
			await eventually(() => started || work.failures.length > 0);
			expect(await rejectionOf(lease)).toBeInstanceOf(QueryUnavailableError);
			expect(started).toBe(true);
			const worker = fake.workers[0];
			expect(worker?.terminated).toBe(true);
			// The slot stays charged until the exit is confirmed: no replacement, no new lease.
			expect(
				await rejectionOf(runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => 1)),
			).toBeInstanceOf(QueryUnavailableError);
			const queued = work.add(executor.query("SELECT 4 AS four"));
			await nextTurn(20);
			expect(fake.workers).toHaveLength(1);
			worker?.exit();
			expect((await queued).rows).toEqual([{ four: 4 }]);
			expect(fake.workers).toHaveLength(2);
			expect(late).toBeInstanceOf(QueryUnavailableError);
		} finally {
			// Confirm any exit still withheld, so close() can finish.
			for (const worker of fake.workers) worker.exit();
			await work.drain(executor);
		}
	});

	test("a lease that times out while its worker starts never uses it", async () => {
		const { executor, fake } = setup({ exitOnTerminate: false, ready: () => undefined });
		let ran = false;
		const timedOut = await rejectionOf(
			runSqliteQueryLease(executor, { remainingMs: 30 }, async () => {
				ran = true;
			}),
		);
		expect(timedOut).toBeInstanceOf(QueryUnavailableError);
		expect(ran).toBe(false);
		expect(fake.workers[0]?.terminated).toBe(true);
		expect(fake.workers[0]?.posted).toEqual([]);
		fake.workers[0]?.exit();
	});

	test("a lease runs on a read-only snapshot and returns its worker", async () => {
		const { executor, fake, file } = setup();
		await executor.query("INSERT INTO item VALUES ('before')");
		const writer = file.connect();
		const result = await runSqliteQueryLease(executor, { remainingMs: 2000 }, async (tx) => {
			// Committed after BEGIN: the snapshot was already open.
			writer.run("INSERT INTO item VALUES ('after begin')");
			const rows = await tx.query("SELECT v FROM item ORDER BY v");
			const write = await rejectionOf(tx.query("INSERT INTO item VALUES ('lease write')"));
			expect(write).toMatchObject({ code: "SQLITE_READONLY" });
			return rows.rows;
		}).catch((error: unknown) => error);
		// The failed write is sticky: the lease rejects with it.
		expect(result).toMatchObject({ code: "SQLITE_READONLY" });
		const rows = await runSqliteQueryLease(executor, { remainingMs: 2000 }, (tx) =>
			tx.query("SELECT v FROM item ORDER BY v"),
		);
		expect(rows.rows).toEqual([{ v: "after begin" }, { v: "before" }]);
		expect(fake.workers).toHaveLength(1);
		const snapshot = await runSqliteQueryLease(executor, { remainingMs: 2000 }, async (tx) => {
			writer.run("INSERT INTO item VALUES ('invisible')");
			return tx.query("SELECT count(*) AS n FROM item");
		});
		expect(snapshot.rows).toEqual([{ n: 2 }]);
		await executor.query("INSERT INTO item VALUES ('writes work again')");
	});

	test("a lease refuses the outer executor, nested transactions and errors of its callback", async () => {
		const { executor } = setup();
		const nested = await runSqliteQueryLease(executor, { remainingMs: 2000 }, async (tx) => {
			const outer = await rejectionOf(executor.query("SELECT 1"));
			const lease = await rejectionOf(
				runSqliteQueryLease(executor, { remainingMs: 100 }, async () => 1),
			);
			const inner = await rejectionOf(tx.transaction({ behavior: "deferred" }, async () => 1));
			return [outer.message, lease.message, inner.message];
		}).catch((error: Error) => error.message);
		expect(nested).toBe("Nested SQLite transactions are not supported");
		const thrown = new Error("page failure");
		expect(
			await rejectionOf(
				runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => {
					throw thrown;
				}),
			),
		).toBe(thrown);
		const outer = await runSqliteQueryLease(executor, { remainingMs: 2000 }, async () =>
			rejectionOf(executor.query("SELECT 1")),
		);
		expect(outer.message).toContain("use the transaction executor passed to the callback");
		const fromTransaction = await executor.transaction({ behavior: "deferred" }, async () =>
			rejectionOf(runSqliteQueryLease(executor, { remainingMs: 100 }, async () => 1)),
		);
		expect(fromTransaction.message).toContain(
			"use the transaction executor passed to the callback",
		);
	});

	test("caps requests before dispatch and responses before accept", async () => {
		const { executor, fake } = setup({ maxConnections: 1 });
		const big = "x".repeat(MAX_QUERY_IPC_BYTES);
		expect(await rejectionOf(executor.query("SELECT ?", [big]))).toBeInstanceOf(
			QueryUnavailableError,
		);
		// A value the executor does not bind is refused by name before anything is sent (5g).
		expect(await rejectionOf(executor.query("SELECT ?", [undefined as never]))).toBeInstanceOf(
			SqliteStatementInputError,
		);
		expect(fake.workers[0]?.posted.some((message) => message.includes(big))).toBe(false);
		expect(
			await rejectionOf(
				executor.query("SELECT printf('%.*c', ?, 'x') AS v", [MAX_QUERY_IPC_BYTES]),
			),
		).toBeInstanceOf(QueryUnavailableError);
		// Neither overrun retires the worker.
		expect((await executor.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
		expect(fake.workers).toHaveLength(1);
		const inTransaction = await rejectionOf(
			executor.transaction({ behavior: "immediate" }, async (tx) => {
				const overrun = await rejectionOf(tx.query("SELECT ?", [big]));
				expect(overrun).toBeInstanceOf(QueryUnavailableError);
				await tx.query("SELECT 1");
			}),
		);
		expect(inTransaction).toBeInstanceOf(QueryUnavailableError);
		const response = await rejectionOf(
			executor.transaction({ behavior: "deferred" }, (tx) =>
				tx.query("SELECT printf('%.*c', ?, 'x') AS v", [MAX_QUERY_IPC_BYTES]),
			),
		);
		expect(response).toBeInstanceOf(QueryUnavailableError);
		expect(fake.workers).toHaveLength(1);
	});

	test("close terminates every owned worker, rejects new work, and is idempotent", async () => {
		const { executor, fake } = setup({ maxConnections: 3 });
		const work = new HeldWork();
		const held = work.gate();
		try {
			let inside = 0;
			const holders = [1, 2, 3].map(() =>
				work.add(
					executor.transaction({ behavior: "deferred" }, async (tx) => {
						await tx.query("SELECT 1");
						inside += 1;
						await held.promise;
						await tx.query("SELECT 2");
					}),
				),
			);
			await eventually(() => inside === 3 || work.failures.length > 0);
			expect(work.failures).toEqual([]);
			const queued = work.add(executor.query("SELECT 1"));
			const first = executor.close();
			const second = executor.close();
			expect(fake.workers.every((worker) => worker.terminated)).toBe(true);
			expect(await rejectionOf(queued)).toBeInstanceOf(QueryUnavailableError);
			await first;
			await second;
			held.open();
			for (const holder of holders) {
				expect(await rejectionOf(holder)).toBeInstanceOf(QueryUnavailableError);
			}
			for (const call of [
				executor.query("SELECT 1"),
				executor.transaction({ behavior: "deferred" }, async () => 1),
				runSqliteQueryLease(executor, { remainingMs: 100 }, async () => 1),
			]) {
				expect(await rejectionOf(call)).toBeInstanceOf(QueryUnavailableError);
			}
			await executor.close();
			expect(fake.workers).toHaveLength(3);
		} finally {
			await work.drain(executor);
		}
	});

	test("close terminates only the workers of the executor being closed", async () => {
		const first = setup();
		const second = setup();
		await first.executor.query("SELECT 1");
		await second.executor.query("SELECT 1");
		await first.executor.close();
		expect(first.fake.workers[0]?.terminated).toBe(true);
		expect(second.fake.workers[0]?.terminated).toBe(false);
		expect((await second.executor.query("SELECT 2 AS two")).rows).toEqual([{ two: 2 }]);
	});

	test("allows four connections by default", async () => {
		const { executor, fake } = setup();
		const work = new HeldWork();
		const gate = work.gate();
		try {
			const entered: number[] = [];
			const leases = [0, 1, 2, 3].map((index) =>
				work.add(
					runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => {
						entered.push(index);
						await gate.promise;
						return index;
					}),
				),
			);
			await eventually(() => entered.length === 4 || work.failures.length > 0);
			expect(work.failures).toEqual([]);
			expect(
				await rejectionOf(runSqliteQueryLease(executor, { remainingMs: 2000 }, async () => 4)),
			).toBeInstanceOf(QueryUnavailableError);
			gate.open();
			expect(await Promise.all(leases)).toEqual([0, 1, 2, 3]);
			expect(fake.workers).toHaveLength(4);
		} finally {
			await work.drain(executor);
		}
	});

	test("close of an executor that never started a worker resolves at once", async () => {
		const { executor, fake } = setup();
		await executor.close();
		await executor.close();
		expect(fake.workers).toHaveLength(0);
	});

	test("close rejects with the fixed error while an exit is unconfirmed, then drains", async () => {
		const { executor, fake } = setup({ exitOnTerminate: false });
		await executor.query("SELECT 1");
		const first = await rejectionOf(executor.close());
		expect(first).toBeInstanceOf(QueryCloseError);
		expect(first).toMatchObject({
			name: "QueryCloseError",
			code: "QUERY_CLOSE_FAILED",
			message: "Authorized query cleanup incomplete",
		});
		expect(first.cause).toBeUndefined();
		const later = executor.close();
		fake.workers[0]?.exit();
		await later;
		await executor.close();
		// Close never starts a replacement.
		expect(fake.workers).toHaveLength(1);
	});

	test("a worker released after close is retired", async () => {
		const { executor, fake } = setup({ exitOnTerminate: false });
		const work = new HeldWork();
		const held = work.gate();
		try {
			let inside = false;
			const transaction = work.add(
				executor.transaction({ behavior: "deferred" }, async () => {
					inside = true;
					await held.promise;
					return "late";
				}),
			);
			await eventually(() => inside || work.failures.length > 0);
			const closed = executor.close();
			held.open();
			expect(await rejectionOf(transaction)).toBeInstanceOf(QueryUnavailableError);
			fake.workers[0]?.exit();
			await closed;
		} finally {
			for (const worker of fake.workers) worker.exit();
			await work.drain(executor);
		}
	});

	test("startSqliteQueryLease rejects on expiry or abort and holds settled until confirmed worker exit", async () => {
		const { executor, fake } = setup({ exitOnTerminate: false });
		const work = new HeldWork();
		const held = work.gate();
		try {
			const controller = new AbortController();
			let inside = false;
			const lease = startSqliteQueryLease(
				executor,
				{ remainingMs: 2000, signal: controller.signal },
				async (tx) => {
					await tx.query("SELECT 1");
					inside = true;
					await held.promise;
					return "done";
				},
			);
			work.add(lease.result);
			await eventually(() => inside || work.failures.length > 0);
			expect(work.failures).toEqual([]);
			let settled = false;
			void lease.settled.then(() => {
				settled = true;
			});
			controller.abort();
			const error = await rejectionOf(lease.result);
			expect(error).toBeInstanceOf(QueryLeaseExpiredError);
			expect(error).toBeInstanceOf(QueryUnavailableError);
			expect(fake.workers[0]?.terminated).toBe(true);
			await nextTurn();
			// Caller received expiry immediately, while `settled` waits for confirmed worker exit.
			expect(settled).toBe(false);
			held.open();
			await nextTurn();
			expect(settled).toBe(false);
			fake.workers[0]?.exit();
			await lease.settled;
			expect(settled).toBe(true);
		} finally {
			for (const worker of fake.workers) worker.exit();
			await work.drain(executor);
		}
	});

	test("aborting a lease after rollback completes but before release still waits for confirmed worker exit", async () => {
		const { executor, fake } = setup({
			exitOnTerminate: false,
			onPost: (message, worker) => {
				if (message.includes('"op":"rollback"')) worker.hold = true;
			},
		});
		const work = new HeldWork();
		try {
			const controller = new AbortController();
			const lease = startSqliteQueryLease(
				executor,
				{ remainingMs: 2000, signal: controller.signal },
				async (tx) => {
					await tx.query("SELECT 1");
					return "done";
				},
			);
			work.add(lease.result);
			await eventually(() => fake.workers[0]?.held.length === 1 || work.failures.length > 0);
			expect(work.failures).toEqual([]);
			let settled = false;
			void lease.settled.then(() => {
				settled = true;
			});
			// Deliver the rollback reply (queuing release() as a microtask) and abort synchronously
			// before release() runs so slot.state transitions to "terminating" first.
			fake.workers[0]?.release();
			controller.abort();
			const error = await rejectionOf(lease.result);
			expect(error).toBeInstanceOf(QueryLeaseExpiredError);
			expect(fake.workers[0]?.terminated).toBe(true);
			await nextTurn();
			expect(settled).toBe(false);
			fake.workers[0]?.exit();
			await lease.settled;
			expect(settled).toBe(true);
		} finally {
			for (const worker of fake.workers) worker.exit();
			await work.drain(executor);
		}
	});

	test("aborting a lease after release hands the slot to a queued caller never terminates the next caller's worker", async () => {
		const controller = new AbortController();
		const { executor, fake } = setup({
			maxConnections: 1,
			exitOnTerminate: false,
			onPost: (message, worker) => {
				if (message.includes('"op":"rollback"')) worker.hold = true;
			},
		});
		const work = new HeldWork();
		const held = work.gate();
		try {
			let inside = false;
			const lease = startSqliteQueryLease(
				executor,
				{ remainingMs: 2000, signal: controller.signal },
				async (tx) => {
					await tx.query("SELECT 1");
					inside = true;
					await held.promise;
					return "done";
				},
			);
			work.add(lease.result);
			await eventually(() => inside || work.failures.length > 0);
			expect(work.failures).toEqual([]);
			const next = work.add(executor.query("SELECT 2 AS n"));
			held.open();
			await eventually(() => fake.workers[0]?.held.length === 1 || work.failures.length > 0);
			expect(work.failures).toEqual([]);
			// Deliver rollback so release() hands the slot to `next` in the first microtask, then
			// abort on the next microtask before the old lease's async settlement removes onAbort.
			const worker = fake.workers[0];
			if (!worker) throw new Error("expected worker");
			worker.hold = false;
			worker.release();
			queueMicrotask(() => controller.abort());
			expect(await rejectionOf(lease.result)).toBeInstanceOf(QueryLeaseExpiredError);
			expect(fake.workers[0]?.terminated).toBe(false);
			expect((await next).rows).toEqual([{ n: 2 }]);
			await lease.settled;
		} finally {
			for (const worker of fake.workers) worker.exit();
			await work.drain(executor);
		}
	});
});
