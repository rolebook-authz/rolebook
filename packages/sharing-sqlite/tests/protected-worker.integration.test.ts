import { afterEach, describe, expect, test } from "bun:test";
import { ConsistencyUnavailableError, generateListingCursorKey } from "@rolebook/sharing";
import {
	createBunSqliteQueryExecutorWithHost,
	expireProtectedTransactions,
	runSqliteProtectedTransaction,
	runSqliteQueryLease,
} from "../src/bun-query-executor.js";
import { bunQueryWorkerHost, type QueryWorkerHost } from "../src/bun-query-host.js";
import { decodeWorkerReady, MAX_QUERY_IPC_BYTES } from "../src/bun-query-protocol.js";
import {
	createQueryWorkerSession,
	type QueryWorkerDatabaseConstructor,
} from "../src/bun-query-worker-core.js";
import { createBunSqliteQueryExecutor } from "../src/bun-query.js";
import { SqliteCleanupFailedError, SqliteCommitOutcomeUnknownError } from "../src/bun.js";
import {
	createSqliteAuthorizedQueries,
	createSqliteProtectedWriteReceipts,
	type ProtectedUpdateGuard,
	ProtectedWriteDeniedError,
	ProtectedWriteTimeoutError,
	type QueryDefinition,
	type QueryResult,
} from "../src/index.js";
import { QueryUnavailableError } from "../src/query-errors.js";
import { isRetryableBusyError } from "../src/sql.js";
import {
	BunDatabase,
	eventually,
	type FakeHostOptions,
	fakeHost,
	HeldWork,
	nextTurn,
	rejectionOf,
	walFile,
} from "./bun-query-support.js";
import {
	ABSENT,
	actor,
	admissionOn,
	loggingHost,
	moveWorld,
	type Posted,
	PRESENT,
	type ProtectedWorld,
	protectedWorld,
	scope,
	update,
} from "./protected-worker-support.js";

/*
 * Acceptance tests for protected writes on the worker executor (section 4 of the specification,
 * A1 to A11, and A12, A13, R13 and the write-lock contention of revision v2). A failure that must
 * happen at an exact point (a crash, an exit, a withheld answer,
 * a refused ROLLBACK) is placed through the internal worker-host seam with an in-process worker
 * session; everything else runs on real worker threads. Every case asserts what the caller
 * receives and what an independent connection then reads: the mutation, its receipt and its
 * outbox event, all present or all absent. Promises are settled with a plain `await` before they
 * are asserted (see bun-query-support.ts), and held work is released in `finally`.
 */

const LONG = 60_000;
const LONG_STATEMENT =
	"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 20000000) SELECT count(*) AS n FROM c";
const OUTER_REFUSED =
	"This SQLite query executor has a transaction open; use the transaction executor passed to the callback";
const REVOKE =
	"UPDATE identity_projection SET assignments = '[]', revision = revision + 1 WHERE id = 'actor'";

const worlds: { dispose(): Promise<void> }[] = [];
afterEach(async () => {
	for (const world of worlds.splice(0)) await world.dispose();
});

async function open(options: Parameters<typeof protectedWorld>[0] = {}): Promise<ProtectedWorld> {
	const world = await protectedWorld(options);
	worlds.push(world);
	return world;
}

/**
 * `loggingHost` plus the transaction mode of every BEGIN, aligned with `posts` by index. C2 (F1):
 * a protected callback / single update now opens a PRELIMINARY checked read (`BEGIN DEFERRED`)
 * before its protected write (`BEGIN IMMEDIATE`); assertions about "the run's" BEGIN/COMMIT mean
 * the WRITE transaction, which the mode identifies.
 */
function modeLoggingHost(base: QueryWorkerHost = bunQueryWorkerHost) {
	const modes: (string | undefined)[] = [];
	const log = loggingHost((filename, events) => {
		const handle = base(filename, events);
		return {
			...handle,
			post(message: string) {
				modes[log.posts.length - 1] = (JSON.parse(message) as { mode?: string }).mode;
				handle.post(message);
			},
		};
	});
	return { ...log, modes };
}

/** Indexes (from `from`) of the posts of protected WRITE transactions, BEGIN IMMEDIATE to its end. */
function writePostIndexes(
	log: { readonly posts: readonly Posted[]; readonly modes: readonly (string | undefined)[] },
	from = 0,
): number[] {
	const open = new Set<number>();
	const indexes: number[] = [];
	log.posts.forEach((post, index) => {
		if (post.op === "begin") {
			if (log.modes[index] === "immediate") open.add(post.worker);
			else open.delete(post.worker);
		}
		if (open.has(post.worker) && index >= from) indexes.push(index);
		if (post.op === "commit" || post.op === "rollback") open.delete(post.worker);
	});
	return indexes;
}

/** The posts of protected WRITE transactions only (see `writePostIndexes`). */
function writePosts(
	log: { readonly posts: readonly Posted[]; readonly modes: readonly (string | undefined)[] },
	from = 0,
): Posted[] {
	return writePostIndexes(log, from).map((index) => log.posts[index] as Posted);
}

/**
 * A fake host whose next message matching `rule.match` (and every message after it) is held until
 * the test releases it. `rule.match` also receives the mode of the transaction the message belongs
 * to on its worker; `writeTransaction()` is whether the latest BEGIN was the protected write's.
 */
function holdingHost(options: FakeHostOptions = {}) {
	const rule: {
		match: ((message: string, mode: string | undefined) => boolean) | undefined;
	} = { match: undefined };
	const modes = new Map<object, string | undefined>();
	let writeTransaction = false;
	const fake = fakeHost({
		...options,
		onPost: (message, worker) => {
			if (message.includes('"op":"begin"')) {
				const mode = (JSON.parse(message) as { mode?: string }).mode;
				modes.set(worker, mode);
				writeTransaction = mode === "immediate";
			}
			if (rule.match?.(message, modes.get(worker))) {
				rule.match = undefined;
				worker.hold = true;
			}
		},
	});
	const log = modeLoggingHost(fake.host);
	return { fake, rule, log, host: log.host, writeTransaction: () => writeTransaction };
}

/** A message of the protected WRITE transaction (BEGIN IMMEDIATE through its COMMIT/ROLLBACK). */
const writeOp = (name: string) => (message: string, mode: string | undefined) =>
	message.includes(`"op":"${name}"`) && mode === "immediate";
const statement = (fragment: string) => (message: string) =>
	message.includes('"op":"tx-query"') && message.includes(fragment);

/**
 * Release everything a fake worker holds and stop holding. r16: a worker that has exited or been
 * terminated has its held queue DISCARDED without dispatching it (its database is already closed);
 * a live worker's held work is released as before, and any release failure propagates.
 */
function releaseAll(
	worker:
		| {
				hold: boolean;
				held: string[];
				release(): void;
				readonly exited?: boolean;
				readonly terminated?: boolean;
		  }
		| undefined,
): void {
	if (!worker) return;
	worker.hold = false;
	if (worker.exited || worker.terminated) {
		worker.held.length = 0;
		return;
	}
	while (worker.held.length > 0) worker.release();
}

/** Whether `promise` has settled, observed from creation. */
function observe(promise: Promise<unknown>): { readonly settled: boolean } {
	const state = { settled: false };
	promise.then(
		() => {
			state.settled = true;
		},
		() => {
			state.settled = true;
		},
	);
	return state;
}

function aborted(guard: ProtectedUpdateGuard): Promise<void> {
	return guard.signal.aborted
		? Promise.resolve()
		: new Promise((resolve) => guard.signal.addEventListener("abort", () => resolve()));
}

/*
 * Deadline tests never race setup against a short lifetime. A run gets GENEROUS, a lifetime no
 * setup can plausibly use up; the test waits for the phase it needs through a gate (`reach`), and
 * only then ends the lifetime itself with `expire`, the internal seam that does exactly what the
 * run's timer would do. Expiry is then observed through `guard.signal`, never a sleep.
 */
const GENEROUS = 60_000;

/**
 * Wait until `condition` holds; fail at once, naming `phase`, if any of `runs` settles first,
 * since a settled run can no longer reach it.
 */
async function reach(
	phase: string,
	condition: () => boolean,
	...runs: Promise<unknown>[]
): Promise<void> {
	const states = runs.map(observe);
	await eventually(() => {
		if (condition()) return true;
		if (states.some((state) => state.settled))
			throw new Error(`the run settled before it reached ${phase}`);
		return false;
	});
}

/** End the lifetime of the one protected run of `executor` whose COMMIT has not been sent. */
function expire(executor: unknown): void {
	expect(expireProtectedTransactions(executor)).toBe(1);
}

/** The probe can take the write lock: no transaction of the run is still open anywhere. */
function writeLockFree(world: ProtectedWorld): void {
	world.probe.run("BEGIN IMMEDIATE");
	world.probe.run("ROLLBACK");
}

describe("A1 admission by provenance", () => {
	test(
		"admits the executor this package made and rejects look-alikes and a different executor",
		async () => {
			const world = await open();
			const intent = await world.fixture();
			const committed = await world
				.authority()
				.forScope(scope)
				.withAuthorizedTransaction(intent, update);
			expect(committed.status).toBe("committed");
			expect(world.outcome(intent)).toEqual(PRESENT);

			const { executor } = world;
			const failureOf = (make: () => unknown): unknown => {
				try {
					make();
				} catch (error) {
					return error;
				}
				throw new Error("expected the protected-write adapter to be refused");
			};
			// Today's rejection of an unchecked executor, for comparison.
			const unchecked = Object.freeze({
				query: executor.query.bind(executor),
				transaction: executor.transaction,
			});
			const expected = failureOf(await admissionOn(unchecked));
			expect(expected).toBeInstanceOf(ConsistencyUnavailableError);
			const lookAlikes = [
				Object.freeze({ ...executor }),
				{ query: executor.query, transaction: executor.transaction, close: executor.close },
				new Proxy(executor, {}),
				Object.create(executor) as typeof executor,
			];
			for (const lookAlike of lookAlikes) {
				const refused = failureOf(await admissionOn(lookAlike));
				expect(refused).toBeInstanceOf(ConsistencyUnavailableError);
				expect(refused).toEqual(expected);
			}
			// A real worker executor for the policy store that is not the adapter's executor.
			const second = createBunSqliteQueryExecutor({ filename: world.file.filename });
			try {
				const refused = failureOf(await admissionOn(executor, second));
				expect(refused).toBeInstanceOf(ConsistencyUnavailableError);
				expect(refused).toEqual(expected);
			} finally {
				await second.close();
			}
			// Nothing of the refused deployments ran a protected write.
			expect(world.probe.query("SELECT count(*) AS n FROM protected_receipt_v1").get()).toEqual({
				n: 1,
			});
		},
		LONG,
	);
});

describe("A2 transaction escape", () => {
	test(
		"the outer executor is refused inside the run, before any worker sees it",
		async () => {
			const log = loggingHost();
			const world = await open({ host: log.host, maxConnections: 2 });
			const intent = await world.fixture();
			const refusals: Error[] = [];
			const result = await world
				.authority()
				.forScope(scope)
				.withAuthorizedTransaction(intent, async (guard) => {
					const { executor } = world;
					refusals.push(
						await rejectionOf(executor.query("INSERT INTO side_effect VALUES ('outer')")),
						await rejectionOf(
							executor.transaction({ behavior: "immediate" }, (tx) =>
								tx.query("INSERT INTO side_effect VALUES ('outer transaction')"),
							),
						),
						await rejectionOf(
							runSqliteQueryLease(executor, { remainingMs: 1000 }, (tx) => tx.query("SELECT 1")),
						),
						await rejectionOf(
							runSqliteProtectedTransaction(
								executor,
								{
									milliseconds: 1000,
									timeout: () => new Error("unreachable"),
									refused: () => new Error("unreachable"),
								},
								(tx) => tx.query("INSERT INTO side_effect VALUES ('nested protected')"),
							),
						),
					);
					return update(guard);
				});
			expect(result.status).toBe("committed");
			expect(refusals.map((error) => error.message)).toEqual([
				OUTER_REFUSED,
				OUTER_REFUSED,
				OUTER_REFUSED,
				OUTER_REFUSED,
			]);
			expect(world.outcome(intent)).toEqual(PRESENT);
			expect(world.sideEffects()).toBe(0);
			expect(log.posts.filter((post) => post.sql?.includes("side_effect"))).toEqual([]);
		},
		LONG,
	);

	test(
		"a retained handle rejects every call after success, failure and timeout, and never reaches a worker",
		async () => {
			const log = loggingHost();
			const world = await open({ host: log.host });
			const retained: ProtectedUpdateGuard[] = [];
			const succeeded = await world.fixture();
			const committed = await world
				.authority()
				.forScope(scope)
				.withAuthorizedTransaction(succeeded, async (guard) => {
					retained.push(guard);
					return update(guard);
				});
			expect(committed.status).toBe("committed");
			const failed = await world.fixture();
			const original = new Error("application failure");
			const failure = await rejectionOf(
				world
					.authority()
					.forScope(scope)
					.withAuthorizedTransaction(failed, async (guard) => {
						retained.push(guard);
						await update(guard);
						throw original;
					}),
			);
			expect(failure).toBe(original);
			const timedOut = await world.fixture();
			let waiting = false;
			const expiring = world
				.authority({ maxLifetimeMs: GENEROUS })
				.forScope(scope)
				.withAuthorizedTransaction(timedOut, async (guard) => {
					retained.push(guard);
					await update(guard);
					waiting = true;
					await aborted(guard);
					return { version: "2" };
				});
			await reach("the wait for its deadline", () => waiting, expiring);
			expire(world.executor);
			const timeout = await rejectionOf(expiring);
			expect(timeout).toBeInstanceOf(ProtectedWriteTimeoutError);
			expect(retained).toHaveLength(3);
			const posted = log.posts.length;
			for (const guard of retained) {
				expect(guard.signal.aborted).toBe(true);
				expect(
					(await rejectionOf(guard.executor.query("INSERT INTO side_effect VALUES ('late')")))
						.message,
				).toBe("Protected-write callback executor is detached");
				expect(
					(
						await rejectionOf(
							guard.executor.transaction({ behavior: "immediate" }, async () => undefined),
						)
					).message,
				).toBe("Nested protected-write transactions are unsupported");
			}
			expect(log.posts.length).toBe(posted);
			expect(world.outcome(succeeded)).toEqual(PRESENT);
			expect(world.outcome(failed)).toEqual(ABSENT);
			expect(world.outcome(timedOut)).toEqual(ABSENT);
			expect(world.sideEffects()).toBe(0);
		},
		LONG,
	);

	test(
		"a nested transaction attempt fails the run even when the callback catches it",
		async () => {
			const world = await open();
			const intent = await world.fixture();
			const error = await rejectionOf(
				world
					.authority()
					.forScope(scope)
					.withAuthorizedTransaction(intent, async (guard) => {
						await update(guard);
						await rejectionOf(
							guard.executor.transaction({ behavior: "immediate" }, async (tx) => {
								await tx.query("INSERT INTO side_effect VALUES ('nested')");
							}),
						);
						return { version: "2" };
					}),
			);
			expect(error.message).toBe("Nested protected-write transactions are unsupported");
			expect(world.outcome(intent)).toEqual(ABSENT);
			expect(world.sideEffects()).toBe(0);
			writeLockFree(world);
		},
		LONG,
	);
});

describe("A3 statements after the deadline", () => {
	test(
		"a callback that keeps issuing statements after the deadline reaches nothing but the ROLLBACK",
		async () => {
			const log = loggingHost();
			const world = await open({ host: log.host });
			const intent = await world.fixture();
			const late: Error[] = [];
			let waiting = false;
			const run = world
				.authority({ maxLifetimeMs: GENEROUS })
				.forScope(scope)
				.withAuthorizedTransaction(intent, async (guard) => {
					await update(guard);
					waiting = true;
					await aborted(guard);
					for (let index = 0; index < 5; index++)
						late.push(
							await rejectionOf(
								guard.executor.query("INSERT INTO side_effect VALUES (?)", [String(index)]),
							),
						);
					return { version: "2" };
				});
			await reach("the wait for its deadline", () => waiting, run);
			expire(world.executor);
			const error = await rejectionOf(run);
			expect(error).toBeInstanceOf(ProtectedWriteTimeoutError);
			await eventually(() => late.length === 5);
			expect(late.map((item) => item.message)).toEqual(
				Array(5).fill("Protected-write callback executor is detached"),
			);
			// After the callback's last statement before the deadline, only the ROLLBACK was sent.
			const last = log.posts.findLastIndex((post) => post.sql?.startsWith("UPDATE document SET"));
			expect(last).toBeGreaterThan(0);
			expect(log.posts.slice(last + 1).map((post) => post.op)).toEqual(["rollback"]);
			expect(world.outcome(intent)).toEqual(ABSENT);
			expect(world.sideEffects()).toBe(0);
			writeLockFree(world);
		},
		LONG,
	);

	test(
		"statements queued behind the running one when the deadline passes are never sent",
		async () => {
			const { fake, rule, log, host } = holdingHost();
			const world = await open({ host });
			const intent = await world.fixture();
			const work = new HeldWork();
			let guard: ProtectedUpdateGuard | undefined;
			const queued: Promise<Error>[] = [];
			try {
				rule.match = statement("side_effect VALUES ('first')");
				const run = work.add(
					world
						.authority({ maxLifetimeMs: GENEROUS })
						.forScope(scope)
						.withAuthorizedTransaction(intent, async (current) => {
							guard = current;
							await update(current);
							const first = current.executor.query("INSERT INTO side_effect VALUES ('first')");
							for (const value of ["second", "third", "fourth"])
								queued.push(
									rejectionOf(
										current.executor.query("INSERT INTO side_effect VALUES (?)", [value]),
									),
								);
							await first;
							return { version: "2" };
						}),
				);
				await reach("its held first statement", () => (fake.workers[0]?.held.length ?? 0) > 0, run);
				expect(queued).toHaveLength(3);
				expire(world.executor);
				expect(guard?.signal.aborted).toBe(true);
				const firstPosted = log.posts.length;
				releaseAll(fake.workers[0]);
				expect(await rejectionOf(run)).toBeInstanceOf(ProtectedWriteTimeoutError);
				for (const refused of await Promise.all(queued))
					expect(refused).toBeInstanceOf(QueryUnavailableError);
				expect(log.posts.slice(firstPosted).map((post) => post.op)).toEqual(["rollback"]);
				expect(log.posts.filter((post) => post.sql?.includes("side_effect"))).toHaveLength(1);
				expect(world.outcome(intent)).toEqual(ABSENT);
				expect(world.sideEffects()).toBe(0);
				writeLockFree(world);
			} finally {
				releaseAll(fake.workers[0]);
				await work.drain(world.executor);
			}
		},
		LONG,
	);
});

describe("A4 the deadline and the statement in flight", () => {
	test(
		"a deadline during a running statement waits for it, sends only the ROLLBACK and keeps the worker",
		async () => {
			const log = loggingHost();
			const world = await open({ host: log.host });
			const intent = await world.fixture();
			let after: unknown;
			const run = world
				.authority({ maxLifetimeMs: GENEROUS })
				.forScope(scope)
				.withAuthorizedTransaction(intent, async (guard) => {
					await update(guard);
					await guard.executor.query(LONG_STATEMENT);
					after = await guard.executor
						.query("INSERT INTO side_effect VALUES ('after')")
						.catch((caught: unknown) => caught);
					return { version: "2" };
				});
			// The long statement has been sent to the worker and runs there for seconds.
			await reach(
				"its long statement",
				() => log.posts.some((post) => post.sql === LONG_STATEMENT),
				run,
			);
			expire(world.executor);
			const error = await rejectionOf(run);
			expect(error).toBeInstanceOf(ProtectedWriteTimeoutError);
			const long = log.posts.findIndex((post) => post.sql === LONG_STATEMENT);
			expect(long).toBeGreaterThan(0);
			expect(log.posts.slice(long + 1).map((post) => post.op)).toEqual(["rollback"]);
			expect(world.outcome(intent)).toEqual(ABSENT);
			expect(world.sideEffects()).toBe(0);
			writeLockFree(world);
			// The rollback was confirmed, so the same worker serves the next caller.
			expect((await world.executor.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
			expect(log.handles).toHaveLength(1);
			expect(log.posts.at(-1)?.worker).toBe(0);
			await eventually(() => after !== undefined);
			expect(after).toBeInstanceOf(Error);
		},
		LONG,
	);

	test(
		"the caller learns of the deadline only once the running statement has answered and the ROLLBACK is confirmed",
		async () => {
			const { fake, rule, log, host } = holdingHost();
			const world = await open({ host });
			const intent = await world.fixture();
			const work = new HeldWork();
			let guard: ProtectedUpdateGuard | undefined;
			const mark = log.posts.length;
			try {
				rule.match = statement("side_effect VALUES ('slow')");
				const run = work.add(
					world
						.authority({ maxLifetimeMs: GENEROUS })
						.forScope(scope)
						.withAuthorizedTransaction(intent, async (current) => {
							guard = current;
							await update(current);
							await current.executor.query("INSERT INTO side_effect VALUES ('slow')");
							return { version: "2" };
						}),
				);
				const state = observe(run);
				await reach("its held statement", () => (fake.workers[0]?.held.length ?? 0) > 0, run);
				expire(world.executor);
				expect(guard?.signal.aborted).toBe(true);
				await nextTurn(50);
				expect(state.settled).toBe(false);
				const worker = fake.workers[0];
				if (!worker) throw new Error("no worker");
				// The statement answers; only then is the ROLLBACK sent, and it is held too.
				worker.release();
				await eventually(() => worker.held.length === 1);
				expect(worker.held[0]).toContain('"op":"rollback"');
				await nextTurn(20);
				expect(state.settled).toBe(false);
				releaseAll(worker);
				expect(await rejectionOf(run)).toBeInstanceOf(ProtectedWriteTimeoutError);
				expect(writePosts(log, mark).filter((post) => post.op === "commit")).toEqual([]);
				expect(world.outcome(intent)).toEqual(ABSENT);
				expect(world.sideEffects()).toBe(0);
				expect(worker.terminated).toBe(false);
				writeLockFree(world);
			} finally {
				releaseAll(fake.workers[0]);
				await work.drain(world.executor);
			}
		},
		LONG,
	);

	test(
		"a deadline between statements fails the run even when the callback then returns normally",
		async () => {
			const log = modeLoggingHost();
			const world = await open({ host: log.host });
			const intent = await world.fixture();
			const mark = log.posts.length;
			let waiting = false;
			const run = world
				.authority({ maxLifetimeMs: GENEROUS })
				.forScope(scope)
				.withAuthorizedTransaction(intent, async (guard) => {
					await update(guard);
					waiting = true;
					await aborted(guard);
					return { version: "2" };
				});
			await reach("the wait between its statements", () => waiting, run);
			expire(world.executor);
			const error = await rejectionOf(run);
			expect(error).toBeInstanceOf(ProtectedWriteTimeoutError);
			expect(log.posts.slice(mark).map((post) => post.op)).toContain("rollback");
			expect(writePosts(log, mark).filter((post) => post.op === "commit")).toEqual([]);
			expect(world.outcome(intent)).toEqual(ABSENT);
			writeLockFree(world);
		},
		LONG,
	);

	describe("a deadline passing while COMMIT is in flight", () => {
		/**
		 * A run whose COMMIT is held until well past its lifetime. `tamper` rewrites the answer of
		 * that COMMIT, which the worker really runs: "lost" makes it unreadable, "ended" reports the
		 * COMMIT as failed with the transaction ended.
		 */
		async function heldCommit(
			tamper: "none" | "lost" | "ended",
			callback: (guard: ProtectedUpdateGuard) => Promise<unknown> = update,
		) {
			let armed = false;
			const holding = holdingHost({
				transform: (response, request) => {
					// Only the protected WRITE's COMMIT (never the preliminary read's) is tampered with.
					if (
						!armed ||
						!request.includes('"op":"commit"') ||
						tamper === "none" ||
						!holding.writeTransaction()
					)
						return response;
					if (tamper === "lost") return "not an answer";
					const { id } = JSON.parse(request) as { id: number };
					return JSON.stringify({
						id,
						ok: false,
						error: {
							type: "sql",
							name: "SQLiteError",
							message: "disk I/O error",
							code: "SQLITE_IOERR",
						},
						inTransaction: false,
					});
				},
			});
			const world = await open({ host: holding.host });
			const intent = await world.fixture();
			const work = new HeldWork();
			const mark = holding.log.posts.length;
			armed = true;
			holding.rule.match = writeOp("commit");
			const run = work.add(
				world
					.authority({ maxLifetimeMs: GENEROUS })
					.forScope(scope)
					.withAuthorizedTransaction(intent, callback),
			);
			const state = observe(run);
			await reach("its held COMMIT", () => (holding.fake.workers[0]?.held.length ?? 0) > 0, run);
			// Ending the lifetime now finds nothing armed: once COMMIT is sent, no deadline applies,
			// and the run waits for the COMMIT's own answer.
			expect(expireProtectedTransactions(world.executor)).toBe(0);
			await nextTurn(50);
			expect(state.settled).toBe(false);
			const worker = holding.fake.workers[0];
			if (!worker) throw new Error("no worker");
			return { ...holding, world, intent, work, run, worker, mark };
		}

		test(
			"COMMIT succeeded: the run returns its normal result",
			async () => {
				const { world, intent, work, run, worker } = await heldCommit("none");
				try {
					releaseAll(worker);
					const result = await run;
					expect(result.status).toBe("committed");
					expect(world.outcome(intent)).toEqual(PRESENT);
					expect(await world.authority().forScope(scope).lookupReceipt(intent)).toEqual(
						result.receipt,
					);
				} finally {
					releaseAll(worker);
					await work.drain(world.executor);
				}
			},
			LONG,
		);

		test(
			"COMMIT failed with the transaction rolled back: the failure is reported",
			async () => {
				const { world, intent, work, run, worker, log, mark } = await heldCommit(
					"none",
					async (guard) => {
						await update(guard);
						await guard.executor.query("INSERT INTO child VALUES ('missing parent')");
						return { version: "2" };
					},
				);
				try {
					releaseAll(worker);
					const error = await rejectionOf(run);
					expect(error.message).toBe("FOREIGN KEY constraint failed");
					expect(error).not.toBeInstanceOf(ProtectedWriteTimeoutError);
					expect(error).not.toBeInstanceOf(ProtectedWriteDeniedError);
					expect(error).not.toBeInstanceOf(SqliteCommitOutcomeUnknownError);
					const commit =
						writePostIndexes(log, mark).find((index) => log.posts[index]?.op === "commit") ?? -1;
					expect(log.posts.slice(commit + 1).map((post) => post.op)).toEqual(["rollback"]);
					expect(world.outcome(intent)).toEqual(ABSENT);
					expect(world.probe.query("SELECT count(*) AS n FROM child").get()).toEqual({ n: 0 });
					writeLockFree(world);
				} finally {
					releaseAll(worker);
					await work.drain(world.executor);
				}
			},
			LONG,
		);

		test(
			"the worker lost while COMMIT is in flight: the outcome is unknown",
			async () => {
				for (const loss of ["crash", "exit"] as const) {
					const { world, intent, work, run, worker } = await heldCommit("none");
					try {
						if (loss === "crash") worker.crash();
						else worker.exit();
						const error = await rejectionOf(run);
						expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
						expect(error).toMatchObject({ code: "COMMIT_OUTCOME_UNKNOWN" });
						// This worker never ran the held COMMIT; its connection went with it.
						await eventually(() => worker.exited);
						expect(world.outcome(intent)).toEqual(ABSENT);
						writeLockFree(world);
					} finally {
						await work.drain(world.executor);
					}
				}
			},
			LONG,
		);

		test(
			"a COMMIT that ran but whose answer is lost, or reported as failed with the transaction ended, is unknown and was in fact committed",
			async () => {
				for (const tamper of ["lost", "ended"] as const) {
					const { world, intent, work, run, worker } = await heldCommit(tamper);
					try {
						releaseAll(worker);
						const error = await rejectionOf(run);
						expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
						expect(world.outcome(intent)).toEqual(PRESENT);
						// The receipt lookup, not the error, resolves the outcome.
						expect(await world.authority().forScope(scope).lookupReceipt(intent)).toBeDefined();
					} finally {
						releaseAll(worker);
						await work.drain(world.executor);
					}
				}
			},
			LONG,
		);
	});
});

describe("A5 worker loss", () => {
	type Loss = "crash" | "exit";
	const LOSSES: readonly Loss[] = ["crash", "exit"];
	const lose = (worker: { crash(): void; exit(): void }, loss: Loss) =>
		loss === "crash" ? worker.crash() : worker.exit();

	test(
		"before BEGIN: the run fails, the callback never runs, nothing is written",
		async () => {
			for (const loss of LOSSES) {
				const { fake, rule, host } = holdingHost();
				const world = await open({ host });
				const intent = await world.fixture();
				const work = new HeldWork();
				let calls = 0;
				try {
					rule.match = writeOp("begin");
					const run = work.add(
						world
							.authority()
							.forScope(scope)
							.withAuthorizedTransaction(intent, async (guard) => {
								calls += 1;
								return update(guard);
							}),
					);
					await reach("its held BEGIN", () => (fake.workers[0]?.held.length ?? 0) > 0, run);
					lose(fake.workers[0] as never, loss);
					expect(await rejectionOf(run)).toBeInstanceOf(QueryUnavailableError);
					expect(calls).toBe(0);
					expect(world.outcome(intent)).toEqual(ABSENT);
					writeLockFree(world);
				} finally {
					await work.drain(world.executor);
				}
			}
		},
		LONG,
	);

	test(
		"between statements and during a statement: the run fails and nothing is written",
		async () => {
			for (const phase of ["between", "during"] as const)
				for (const loss of LOSSES) {
					const { fake, rule, host } = holdingHost();
					const world = await open({ host });
					const intent = await world.fixture();
					const work = new HeldWork();
					const between = work.gate();
					const reached = Promise.withResolvers<undefined>();
					try {
						if (phase === "during") rule.match = statement("side_effect");
						const run = work.add(
							world
								.authority({ maxLifetimeMs: GENEROUS })
								.forScope(scope)
								.withAuthorizedTransaction(intent, async (guard) => {
									await update(guard);
									reached.resolve(undefined);
									if (phase === "between") await between.promise;
									await guard.executor.query("INSERT INTO side_effect VALUES ('next')");
									return { version: "2" };
								}),
						);
						const entered = observe(reached.promise);
						await reach("its first statement", () => entered.settled, run);
						if (phase === "during")
							await reach("its held statement", () => (fake.workers[0]?.held.length ?? 0) > 0, run);
						lose(fake.workers[0] as never, loss);
						between.open();
						expect(await rejectionOf(run)).toBeInstanceOf(QueryUnavailableError);
						expect(world.outcome(intent)).toEqual(ABSENT);
						expect(world.sideEffects()).toBe(0);
						await eventually(() => fake.workers[0]?.exited === true);
						writeLockFree(world);
					} finally {
						await work.drain(world.executor);
					}
				}
		},
		LONG,
	);

	test(
		"during COMMIT: the outcome is unknown, never a rollback",
		async () => {
			for (const loss of LOSSES) {
				const { fake, rule, host } = holdingHost();
				const world = await open({ host });
				const intent = await world.fixture();
				const work = new HeldWork();
				try {
					rule.match = writeOp("commit");
					const run = work.add(
						world
							.authority({ maxLifetimeMs: GENEROUS })
							.forScope(scope)
							.withAuthorizedTransaction(intent, update),
					);
					await reach("its held COMMIT", () => (fake.workers[0]?.held.length ?? 0) > 0, run);
					lose(fake.workers[0] as never, loss);
					expect(await rejectionOf(run)).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
					await eventually(() => fake.workers[0]?.exited === true);
					expect(world.outcome(intent)).toEqual(ABSENT);
				} finally {
					await work.drain(world.executor);
				}
			}
		},
		LONG,
	);

	test(
		"during ROLLBACK: cleanup fails, the worker is retired, nothing commits",
		async () => {
			for (const loss of LOSSES) {
				const { fake, rule, host } = holdingHost();
				const world = await open({ host });
				const intent = await world.fixture();
				const work = new HeldWork();
				const original = new Error("application failure");
				try {
					rule.match = writeOp("rollback");
					const run = work.add(
						world
							.authority({ maxLifetimeMs: GENEROUS })
							.forScope(scope)
							.withAuthorizedTransaction(intent, async (guard) => {
								await update(guard);
								throw original;
							}),
					);
					await reach("its held ROLLBACK", () => (fake.workers[0]?.held.length ?? 0) > 0, run);
					lose(fake.workers[0] as never, loss);
					const error = await rejectionOf(run);
					expect(error).toBeInstanceOf(SqliteCleanupFailedError);
					expect((error as SqliteCleanupFailedError).originalError).toBe(original);
					expect((error as SqliteCleanupFailedError).rollbackError).toBeInstanceOf(
						QueryUnavailableError,
					);
					expect(fake.workers[0]?.terminated).toBe(true);
					await eventually(() => fake.workers[0]?.exited === true);
					expect(world.outcome(intent)).toEqual(ABSENT);
					writeLockFree(world);
				} finally {
					await work.drain(world.executor);
				}
			}
		},
		LONG,
	);

	test(
		"a real worker terminated during a running statement and between statements commits nothing",
		async () => {
			for (const phase of ["during", "between"] as const) {
				const log = loggingHost();
				const world = await open({ host: log.host });
				const intent = await world.fixture();
				const work = new HeldWork();
				const between = work.gate();
				const reached = Promise.withResolvers<undefined>();
				try {
					const run = work.add(
						world
							.authority({ maxLifetimeMs: GENEROUS })
							.forScope(scope)
							.withAuthorizedTransaction(intent, async (guard) => {
								await update(guard);
								reached.resolve(undefined);
								if (phase === "between") await between.promise;
								else await guard.executor.query(LONG_STATEMENT);
								await guard.executor.query("INSERT INTO side_effect VALUES ('next')");
								return { version: "2" };
							}),
					);
					const entered = observe(reached.promise);
					await reach("its first statement", () => entered.settled, run);
					if (phase === "during")
						await reach(
							"its long statement",
							() => log.posts.some((post) => post.sql === LONG_STATEMENT),
							run,
						);
					log.handles[0]?.terminate();
					await eventually(() => log.exits.includes(0));
					between.open();
					expect(await rejectionOf(run)).toBeInstanceOf(QueryUnavailableError);
					expect(world.outcome(intent)).toEqual(ABSENT);
					expect(world.sideEffects()).toBe(0);
					writeLockFree(world);
				} finally {
					await work.drain(world.executor);
				}
			}
		},
		LONG,
	);
});

describe("A6 rollback failure", () => {
	test(
		"a refused or failing ROLLBACK overrides an application error or timeout and commits nothing",
		async () => {
			const refusals = [
				{ type: "state" },
				{ type: "sql", name: "SQLiteError", message: "cannot rollback", code: "SQLITE_ERROR" },
			];
			for (const refusal of refusals)
				for (const cause of ["error", "timeout"] as const) {
					const { fake, host } = holdingHost({
						intercept: (request) => {
							if (!request.includes('"op":"rollback"')) return undefined;
							const { id } = JSON.parse(request) as { id: number };
							return JSON.stringify({ id, ok: false, error: refusal, inTransaction: true });
						},
					});
					const world = await open({ host });
					const intent = await world.fixture();
					const original = new Error("application failure");
					let waiting = false;
					const run = world
						.authority({ maxLifetimeMs: GENEROUS })
						.forScope(scope)
						.withAuthorizedTransaction(intent, async (guard) => {
							await update(guard);
							if (cause === "error") throw original;
							waiting = true;
							await aborted(guard);
							return { version: "2" };
						});
					if (cause === "timeout") {
						await reach("the wait for its deadline", () => waiting, run);
						expire(world.executor);
					}
					const error = await rejectionOf(run);
					expect(error).toBeInstanceOf(SqliteCleanupFailedError);
					const cleanup = error as SqliteCleanupFailedError;
					if (cause === "error") expect(cleanup.originalError).toBe(original);
					else expect(cleanup.originalError).toBeInstanceOf(ProtectedWriteTimeoutError);
					if (refusal.type === "sql")
						expect(cleanup.rollbackError).toMatchObject({ code: "SQLITE_ERROR" });
					else expect(cleanup.rollbackError).toBeInstanceOf(QueryUnavailableError);
					expect(cleanup.cause).toBeUndefined();
					expect(isRetryableBusyError(cleanup)).toBe(false);
					expect(fake.workers[0]?.terminated).toBe(true);
					await eventually(() => fake.workers[0]?.exited === true);
					expect(world.outcome(intent)).toEqual(ABSENT);
					writeLockFree(world);
				}
		},
		LONG,
	);
});

describe("A7 concurrent revocation", () => {
	test(
		"a grant revoked through another worker of the executor before the run begins is denied",
		async () => {
			const log = modeLoggingHost();
			const world = await open({ host: log.host, maxConnections: 2 });
			const intent = await world.fixture();
			const work = new HeldWork();
			const held = work.gate();
			try {
				// Worker 0 holds an open read snapshot while worker 1 commits the revocation.
				const reading = "SELECT count(*) AS n FROM identity_projection";
				const reader = work.add(
					world.executor.transaction({ behavior: "deferred" }, async (tx) => {
						await tx.query(reading);
						await held.promise;
					}),
				);
				await eventually(() => log.posts.some((post) => post.sql === reading));
				expect(log.posts.find((post) => post.sql === reading)?.worker).toBe(0);
				await world.executor.query(REVOKE);
				held.open();
				await reader;
				expect(log.posts.find((post) => post.sql === REVOKE)?.worker).toBe(1);
				const error = await rejectionOf(
					world.authority().forScope(scope).withAuthorizedTransaction(intent, update),
				);
				expect(error).toBeInstanceOf(ProtectedWriteDeniedError);
				expect(
					writePosts(log)
						.filter((post) => post.op === "begin")
						.at(-1)?.worker,
				).toBe(0);
				expect(world.outcome(intent)).toEqual(ABSENT);
			} finally {
				await work.drain(world.executor);
			}
		},
		LONG,
	);

	test(
		"a grant revoked by another process before the run begins is denied",
		async () => {
			const world = await open();
			const intent = await world.fixture();
			const child = Bun.spawnSync(
				[
					process.execPath,
					"--eval",
					`import { Database } from "bun:sqlite";
const db = new Database(process.argv[1]);
db.run(process.argv[2]);
db.close();`,
					world.file.filename,
					REVOKE,
				],
				{ stderr: "inherit" },
			);
			expect(child.exitCode).toBe(0);
			const error = await rejectionOf(
				world.authority().forScope(scope).withAuthorizedTransaction(intent, update),
			);
			expect(error).toBeInstanceOf(ProtectedWriteDeniedError);
			expect(world.outcome(intent)).toEqual(ABSENT);
		},
		LONG,
	);

	test(
		"a revocation attempted while the run holds the write lock fails busy or waits, and the run commits on the facts it read",
		async () => {
			const world = await open();
			const busyIntent = await world.fixture();
			let busy: unknown;
			const committed = await world
				.authority()
				.forScope(scope)
				.withAuthorizedTransaction(busyIntent, async (guard) => {
					try {
						world.probe.run(REVOKE);
					} catch (error) {
						busy = error;
					}
					return update(guard);
				});
			expect(String(busy)).toContain("database is locked");
			expect(committed.status).toBe("committed");
			expect(world.outcome(busyIntent)).toEqual(PRESENT);

			const waitingIntent = await world.fixture();
			const waiter = createBunSqliteQueryExecutor({ filename: world.file.filename });
			const work = new HeldWork();
			try {
				await waiter.query("PRAGMA busy_timeout = 30000");
				let revocation: Promise<unknown> | undefined;
				const result = await world
					.authority()
					.forScope(scope)
					.withAuthorizedTransaction(waitingIntent, async (guard) => {
						revocation = work.add(waiter.query(REVOKE));
						await nextTurn(50);
						return update(guard);
					});
				expect(result.status).toBe("committed");
				await revocation;
				expect(world.outcome(waitingIntent)).toEqual(PRESENT);
				expect(
					world.probe.query("SELECT assignments FROM identity_projection WHERE id = 'actor'").get(),
				).toEqual({ assignments: "[]" });
				const later = { ...waitingIntent, idempotencyKey: crypto.randomUUID(), postVersion: "3" };
				expect(
					await rejectionOf(
						world.authority().forScope(scope).withAuthorizedTransaction(later, update),
					),
				).toBeInstanceOf(ProtectedWriteDeniedError);
			} finally {
				await work.drain(waiter);
			}
		},
		LONG,
	);
});

describe("A8 IPC caps inside a run", () => {
	test(
		"callback runs: an oversized request or response fails the run and rolls back the write",
		async () => {
			const log = loggingHost();
			const world = await open({ host: log.host });
			const oversizedRequest = await world.fixture();
			let refused: unknown;
			const requestError = await rejectionOf(
				world
					.authority()
					.forScope(scope)
					.withAuthorizedTransaction(oversizedRequest, async (guard) => {
						await update(guard);
						refused = await guard.executor
							.query("SELECT length(?) AS n", ["x".repeat(MAX_QUERY_IPC_BYTES)])
							.catch((error: unknown) => error);
						return { version: "2" };
					}),
			);
			expect(refused).toBeInstanceOf(QueryUnavailableError);
			expect(requestError).toBe(refused as Error);
			expect(log.posts.some((post) => post.sql === "SELECT length(?) AS n")).toBe(false);
			expect(world.outcome(oversizedRequest)).toEqual(ABSENT);

			const oversizedResponse = await world.fixture();
			const responseError = await rejectionOf(
				world
					.authority()
					.forScope(scope)
					.withAuthorizedTransaction(oversizedResponse, async (guard) => {
						await update(guard);
						// A write whose RETURNING answer cannot be returned.
						await guard.executor.query(
							"UPDATE document SET note = 'written' WHERE id = ? RETURNING printf('%.*c', ?, 'x') AS big",
							[guard.resource.ref.id, MAX_QUERY_IPC_BYTES + 1],
						);
						return { version: "2" };
					}),
			);
			expect(responseError).toBeInstanceOf(QueryUnavailableError);
			expect(world.outcome(oversizedResponse)).toEqual(ABSENT);
			expect(
				world.probe
					.query("SELECT note FROM document WHERE id = ?")
					.get(oversizedResponse.resource.id),
			).toEqual({ note: null });
			// Neither cap retires the worker.
			expect(log.handles).toHaveLength(1);
			writeLockFree(world);
		},
		LONG,
	);

	test(
		"managed operations: an oversized request or response fails the run and writes nothing",
		async () => {
			const world = await open();
			const authority = world.authority().forScope(scope);
			const request = await world.fixture();
			const requestError = await rejectionOf(
				authority.withManagedUpdate({
					...request,
					expectedVersion: "1",
					patch: { title: "x".repeat(MAX_QUERY_IPC_BYTES) },
				}),
			);
			expect(requestError).toBeInstanceOf(QueryUnavailableError);
			expect(world.outcome(request)).toEqual(ABSENT);
			const items = [await world.fixture(), await world.fixture()];
			const batch = {
				idempotencyKey: crypto.randomUUID(),
				updates: items.map((item, index) => ({
					resource: item.resource,
					action: item.action,
					incarnationId: item.incarnationId,
					expectedVersion: "1",
					postVersion: "2",
					patch: { title: index === 1 ? "x".repeat(MAX_QUERY_IPC_BYTES) : "after" },
				})),
			};
			expect(await rejectionOf(authority.withManagedUpdates(batch))).toBeInstanceOf(
				QueryUnavailableError,
			);
			for (const item of items) expect(world.outcome(item)).toEqual(ABSENT);
			expect(await authority.lookupManagedUpdatesReceipt(batch)).toBeUndefined();

			const response = await world.fixture();
			world.probe.run("UPDATE document SET note = ? WHERE id = ?", [
				"n".repeat(MAX_QUERY_IPC_BYTES + 1),
				response.resource.id,
			]);
			const updateError = await rejectionOf(
				authority.withManagedUpdate({
					...response,
					expectedVersion: "1",
					patch: { title: "after" },
				}),
			);
			expect(updateError).toBeInstanceOf(QueryUnavailableError);
			expect(world.outcome(response)).toEqual(ABSENT);
			const deletion = {
				resource: response.resource,
				action: "delete",
				incarnationId: response.incarnationId,
				idempotencyKey: crypto.randomUUID(),
				expectedVersion: "1",
			};
			expect(await rejectionOf(authority.withManagedDelete(deletion))).toBeInstanceOf(
				QueryUnavailableError,
			);
			expect(world.outcome(response)).toEqual(ABSENT);
			expect(await authority.lookupManagedDeleteReceipt(deletion)).toBeUndefined();
			writeLockFree(world);
		},
		LONG,
	);
});

describe("A9 receipt lookup while COMMIT is in flight", () => {
	test(
		"finds no receipt and reports nothing about a rollback; finds it once the COMMIT completes",
		async () => {
			const { fake, rule, host } = holdingHost();
			const world = await open({ host, maxConnections: 2 });
			const intent = await world.fixture();
			const writes = world.authority({ maxLifetimeMs: GENEROUS });
			const receipts = createSqliteProtectedWriteReceipts({
				receiptRoute: writes.receiptRoute(),
			}).forScope(scope);
			const authority = writes.forScope(scope);
			const work = new HeldWork();
			try {
				rule.match = writeOp("commit");
				const run = work.add(authority.withAuthorizedTransaction(intent, update));
				const state = observe(run);
				await reach("its held COMMIT", () => (fake.workers[0]?.held.length ?? 0) > 0, run);
				// With a second connection free, the lookup runs there, beside the held COMMIT.
				expect(await authority.lookupReceipt(intent)).toBeUndefined();
				expect(await receipts.lookup({ idempotencyKey: intent.idempotencyKey })).toBeUndefined();
				expect(state.settled).toBe(false);
				expect(world.outcome(intent)).toEqual(ABSENT);
				releaseAll(fake.workers[0]);
				const result = await run;
				expect(result.status).toBe("committed");
				expect(await authority.lookupReceipt(intent)).toEqual(result.receipt);
				expect(await receipts.lookup({ idempotencyKey: intent.idempotencyKey })).toEqual(
					result.receipt,
				);
				expect(world.outcome(intent)).toEqual(PRESENT);
			} finally {
				releaseAll(fake.workers[0]);
				await work.drain(world.executor);
			}
		},
		LONG,
	);

	test(
		"with one connection, a lookup issued while COMMIT is held waits for the run and then finds the receipt",
		async () => {
			const { fake, rule, log, host } = holdingHost();
			const world = await open({ host, maxConnections: 1 });
			const intent = await world.fixture();
			const authority = world.authority({ maxLifetimeMs: GENEROUS }).forScope(scope);
			const work = new HeldWork();
			try {
				rule.match = writeOp("commit");
				const run = work.add(authority.withAuthorizedTransaction(intent, update));
				await reach("its held COMMIT", () => (fake.workers[0]?.held.length ?? 0) > 0, run);
				const posted = log.posts.length;
				const lookup = work.add(authority.lookupReceipt(intent));
				const lookupState = observe(lookup);
				const runState = observe(run);
				await nextTurn(50);
				// The only worker is the run's: the lookup queues behind it and has not been sent.
				expect(lookupState.settled).toBe(false);
				expect(runState.settled).toBe(false);
				expect(log.posts.length).toBe(posted);
				releaseAll(fake.workers[0]);
				const result = await run;
				expect(result.status).toBe("committed");
				expect(await lookup).toEqual(result.receipt);
				expect(world.outcome(intent)).toEqual(PRESENT);
				expect(log.handles).toHaveLength(1);
			} finally {
				releaseAll(fake.workers[0]);
				await work.drain(world.executor);
			}
		},
		LONG,
	);
});

describe("A10 close() during a protected run", () => {
	async function closing(
		phase: "waiting" | "begin" | "between" | "returning" | "statement" | "commit" | "rollback",
	) {
		const { fake, rule, log, host } = holdingHost();
		const world = await open({ host });
		const intent = await world.fixture();
		const work = new HeldWork();
		const gate = work.gate();
		const reached = Promise.withResolvers<undefined>();
		const mark = log.posts.length;
		const original = new Error("application failure");
		let calls = 0;
		if (phase === "waiting")
			work.add(world.executor.transaction({ behavior: "deferred" }, () => gate.promise));
		if (phase === "begin") rule.match = writeOp("begin");
		if (phase === "statement") rule.match = statement("side_effect");
		if (phase === "commit") rule.match = writeOp("commit");
		if (phase === "rollback") rule.match = writeOp("rollback");
		const run = work.add(
			world
				.authority({ maxLifetimeMs: GENEROUS })
				.forScope(scope)
				.withAuthorizedTransaction(intent, async (guard) => {
					calls += 1;
					await update(guard);
					reached.resolve(undefined);
					if (phase === "between" || phase === "returning") await gate.promise;
					if (phase === "rollback") throw original;
					if (phase !== "returning")
						await guard.executor.query("INSERT INTO side_effect VALUES ('next')");
					return { version: "2" };
				}),
		);
		const entered = observe(reached.promise);
		if (phase === "waiting")
			await reach(
				"the queue for the busy worker",
				() => log.posts.slice(mark).some((post) => post.op === "begin"),
				run,
			);
		else if (phase === "between" || phase === "returning")
			await reach("its gate", () => entered.settled, run);
		else await reach(`its held ${phase}`, () => (fake.workers[0]?.held.length ?? 0) > 0, run);
		return { fake, log, mark, world, intent, work, gate, run, original, calls: () => calls };
	}

	test(
		"a run whose COMMIT was not sent fails and does not commit",
		async () => {
			for (const phase of ["waiting", "begin", "between", "returning", "statement"] as const) {
				const { log, mark, world, intent, work, gate, run, calls } = await closing(phase);
				try {
					const closed = world.executor.close();
					gate.open();
					const error = await rejectionOf(run);
					expect(error).toBeInstanceOf(QueryUnavailableError);
					await closed;
					expect(writePosts(log, mark).filter((post) => post.op === "commit")).toEqual([]);
					expect(calls()).toBe(phase === "waiting" || phase === "begin" ? 0 : 1);
					expect(world.outcome(intent)).toEqual(ABSENT);
					expect(world.sideEffects()).toBe(0);
					writeLockFree(world);
				} finally {
					await work.drain(world.executor);
				}
			}
		},
		LONG,
	);

	test(
		"a run whose COMMIT is in flight reports an unknown outcome, whichever way it went",
		async () => {
			for (const ran of [true, false]) {
				const { fake, world, intent, work, run } = await closing("commit");
				try {
					const closed = world.executor.close();
					// The worker may or may not have run the COMMIT before it went away.
					if (ran) fake.workers[0]?.release();
					const error = await rejectionOf(run);
					expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
					await closed;
					expect(world.outcome(intent)).toEqual(ran ? PRESENT : ABSENT);
				} finally {
					await work.drain(world.executor);
				}
			}
		},
		LONG,
	);

	test(
		"a run whose ROLLBACK is in flight reports cleanup failure and commits nothing",
		async () => {
			const { world, intent, work, run, original } = await closing("rollback");
			try {
				const closed = world.executor.close();
				const error = await rejectionOf(run);
				expect(error).toBeInstanceOf(SqliteCleanupFailedError);
				expect((error as SqliteCleanupFailedError).originalError).toBe(original);
				await closed;
				expect(world.outcome(intent)).toEqual(ABSENT);
				writeLockFree(world);
			} finally {
				await work.drain(world.executor);
			}
		},
		LONG,
	);
});

describe("A11 one executor for Sharing, the policy store, protected writes and named queries", () => {
	const byScore: QueryDefinition = {
		name: "byScore",
		version: "v1",
		resourceType: "document",
		action: "read",
		schemaVersion: "s1",
		table: "document",
		tenantColumn: "tenant_id",
		idColumn: "id",
		filters: {
			score: { column: "score", type: "integer", operators: ["eq"], disclosable: true },
		},
		sort: {
			column: "score",
			type: "integer",
			direction: "asc",
			nulls: "first",
			disclosable: true,
		},
	};
	const KEY = generateListingCursorKey();
	const ids = (result: QueryResult): readonly string[] => {
		if (!result.ok) throw new Error(`expected a page, got ${result.code}`);
		return result.page.items.map((item) => item.id);
	};
	const scored = (score: number) => async (guard: ProtectedUpdateGuard) => {
		await guard.executor.query(
			"UPDATE document SET title = 'after', version = '2', score = ? WHERE id = ?",
			[score, guard.resource.ref.id],
		);
		return { version: "2" };
	};

	test(
		"a page after a committed protected write sees it; a lease opened before the commit does not",
		async () => {
			const world = await open({ maxConnections: 2 });
			const entered = Promise.withResolvers<undefined>();
			const work = new HeldWork();
			const hold = work.gate();
			let holding = false;
			const queries = createSqliteAuthorizedQueries({
				adapter: world.adapter,
				sharing: world.sharing,
				identity: {
					async resolveQueryPrincipalInTransaction(input) {
						if (holding) {
							entered.resolve(undefined);
							await hold.promise;
						}
						return world.projection.identity.resolveQueryPrincipalInTransaction(input);
					},
				},
				queries: [byScore],
				listingCursorKey: KEY,
				environmentId: "worker-test",
			});
			try {
				const tenant = queries.forTenant({ tenantId: "tenant", actor, sessionBinding: "s" });
				const first = await world.fixture();
				expect(
					(await world.authority().forScope(scope).withAuthorizedTransaction(first, scored(7)))
						.status,
				).toBe("committed");
				expect(
					ids(
						await tenant.query({
							name: "byScore",
							limit: 10,
							filters: [{ field: "score", op: "eq", value: 7 }],
						}),
					),
				).toEqual([first.resource.id]);

				const second = await world.fixture();
				holding = true;
				// The page's lease opens its snapshot, then waits in the identity resolver.
				const page = work.add(
					tenant.query({
						name: "byScore",
						limit: 10,
						filters: [{ field: "score", op: "eq", value: 9 }],
					}),
				);
				const resolving = observe(entered.promise);
				await reach("its held identity resolver", () => resolving.settled, page);
				holding = false;
				const committed = await world
					.authority()
					.forScope(scope)
					.withAuthorizedTransaction(second, scored(9));
				expect(committed.status).toBe("committed");
				expect(world.outcome(second)).toEqual(PRESENT);
				hold.open();
				expect(ids(await page)).toEqual([]);
				expect(
					ids(
						await tenant.query({
							name: "byScore",
							limit: 10,
							filters: [{ field: "score", op: "eq", value: 9 }],
						}),
					),
				).toEqual([second.resource.id]);
			} finally {
				await work.drain();
				await queries.close();
			}
		},
		LONG,
	);

	test(
		"while every worker is busy with a protected write, leases are refused and ordinary work waits",
		async () => {
			const log = loggingHost();
			const world = await open({ host: log.host, maxConnections: 1 });
			const queries = createSqliteAuthorizedQueries({
				adapter: world.adapter,
				sharing: world.sharing,
				identity: world.projection.identity,
				queries: [byScore],
				listingCursorKey: KEY,
				environmentId: "worker-test",
			});
			const work = new HeldWork();
			const hold = work.gate();
			const inside = Promise.withResolvers<undefined>();
			try {
				const tenant = queries.forTenant({ tenantId: "tenant", actor, sessionBinding: "s" });
				const first = await world.fixture();
				const second = await world.fixture();
				const running = work.add(
					world
						.authority({ maxLifetimeMs: GENEROUS })
						.forScope(scope)
						.withAuthorizedTransaction(first, async (guard) => {
							inside.resolve(undefined);
							await hold.promise;
							return scored(5)(guard);
						}),
				);
				const holding = observe(inside.promise);
				await reach("its held callback", () => holding.settled, running);
				const posted = log.posts.length;
				const refused = await tenant.query({ name: "byScore", limit: 10 });
				expect(refused).toEqual({ ok: false, code: "QUERY_UNAVAILABLE" });
				expect(log.posts.length).toBe(posted);
				// A second protected write and an ordinary query wait for the worker, in order.
				const queuedWrite = work.add(
					world.authority().forScope(scope).withAuthorizedTransaction(second, scored(6)),
				);
				const queuedRead = work.add(world.executor.query("SELECT count(*) AS n FROM document"));
				const writeState = observe(queuedWrite);
				const readState = observe(queuedRead);
				await nextTurn(50);
				expect(writeState.settled).toBe(false);
				expect(readState.settled).toBe(false);
				hold.open();
				expect((await running).status).toBe("committed");
				expect((await queuedWrite).status).toBe("committed");
				expect((await queuedRead).rows).toEqual([{ n: 2 }]);
				expect(world.outcome(first)).toEqual(PRESENT);
				expect(world.outcome(second)).toEqual(PRESENT);
				expect(ids(await tenant.query({ name: "byScore", limit: 10 }))).toEqual([
					first.resource.id,
					second.resource.id,
				]);
			} finally {
				await work.drain();
				await queries.close();
			}
		},
		LONG,
	);
});

describe("the protected transaction capability", () => {
	test("refuses an executor this package did not make and an invalid lifetime", async () => {
		const file = walFile(["CREATE TABLE item (v TEXT)"]);
		const executor = createBunSqliteQueryExecutorWithHost(
			{ filename: file.filename },
			bunQueryWorkerHost,
		);
		try {
			const timeout = () => new Error("timeout");
			const refused = () => new Error("refused");
			for (const value of [Object.freeze({ ...executor }), {}, null, "executor"])
				expect(
					await rejectionOf(
						runSqliteProtectedTransaction(
							value,
							{ milliseconds: 100, timeout, refused },
							async () => 1,
						),
					),
				).toBeInstanceOf(QueryUnavailableError);
			for (const lifetime of [
				{ milliseconds: 0, timeout, refused },
				{ milliseconds: 1.5, timeout, refused },
				{ milliseconds: Number.NaN, timeout, refused },
				{ milliseconds: 100, timeout: undefined as never, refused },
				{ milliseconds: 100, timeout, refused: undefined as never },
			])
				expect(
					await rejectionOf(runSqliteProtectedTransaction(executor, lifetime, async () => 1)),
				).toBeInstanceOf(TypeError);
			// The expiry seam has nothing to end on anything else, or on an executor with no run.
			for (const value of [Object.freeze({ ...executor }), {}, null, "executor", executor])
				expect(expireProtectedTransactions(value)).toBe(0);
		} finally {
			await executor.close();
			file.dispose();
		}
	});

	test(
		"a synchronous throw, a caught statement failure, and a deadline while unawaited statements finish all roll back",
		async () => {
			const { fake, rule, host } = holdingHost();
			const file = walFile(["CREATE TABLE item (v TEXT)"]);
			const executor = createBunSqliteQueryExecutorWithHost({ filename: file.filename }, host);
			const probe = file.connect();
			const count = () => (probe.query("SELECT count(*) AS n FROM item").get() as { n: number }).n;
			const timeout = new Error("timeout");
			const lifetime = {
				milliseconds: GENEROUS,
				timeout: () => timeout,
				refused: () => new Error("refused"),
			};
			const work = new HeldWork();
			try {
				const thrown = new Error("thrown synchronously");
				expect(
					await rejectionOf(
						runSqliteProtectedTransaction(executor, lifetime, (tx) => {
							void tx.query("INSERT INTO item VALUES ('sync')");
							throw thrown;
						}),
					),
				).toBe(thrown);
				let caught: unknown;
				const failed = await rejectionOf(
					runSqliteProtectedTransaction(executor, lifetime, async (tx) => {
						await tx.query("INSERT INTO item VALUES ('caught')");
						caught = await tx.query("SELECT missing FROM item").catch((error: unknown) => error);
						return "returned anyway";
					}),
				);
				expect(failed).toBe(caught as Error);
				expect(failed.message).toContain("no such column");
				// The operation resolves while its last statement is still running; the deadline
				// passes before that statement answers, so no COMMIT is sent.
				rule.match = (message) => message.includes("'unawaited'");
				let signal: AbortSignal | undefined;
				const run = work.add(
					runSqliteProtectedTransaction(executor, lifetime, async (tx, current) => {
						signal = current;
						void tx.query("INSERT INTO item VALUES ('unawaited')").catch(() => undefined);
						return "resolved";
					}),
				);
				await reach(
					"its held unawaited statement",
					() => (fake.workers[0]?.held.length ?? 0) > 0,
					run,
				);
				expire(executor);
				expect(signal?.aborted).toBe(true);
				releaseAll(fake.workers[0]);
				expect(await rejectionOf(run)).toBe(timeout);
				expect(fake.workers[0]?.posted.some((message) => message.includes('"op":"commit"'))).toBe(
					false,
				);
				expect(count()).toBe(0);
				probe.run("BEGIN IMMEDIATE");
				probe.run("ROLLBACK");
			} finally {
				releaseAll(fake.workers[0]);
				await work.drain(executor);
				file.dispose();
			}
		},
		LONG,
	);
});

describe("R13 connection settings on every worker connection", () => {
	/** bun:sqlite opening at `opening` settings, optionally ignoring the FULL that provisioning sets. */
	function openingAt(
		opening: readonly string[],
		ignoreFull = false,
	): QueryWorkerDatabaseConstructor {
		return function (filename: string, options: { readwrite: true; create: false }) {
			const inner = new BunDatabase(filename, options);
			for (const statement of opening) inner.prepare(statement).run();
			return {
				get inTransaction() {
					return inner.inTransaction;
				},
				prepare: (sql: string) =>
					inner.prepare(
						ignoreFull && sql === "PRAGMA synchronous = FULL" ? "PRAGMA synchronous = NORMAL" : sql,
					),
				close: () => inner.close(),
			};
		} as unknown as QueryWorkerDatabaseConstructor;
	}

	test("provisioning sets synchronous FULL on a connection that opens at NORMAL, and refuses one it cannot set", () => {
		const file = walFile(["CREATE TABLE item (v TEXT)"]);
		try {
			const session = createQueryWorkerSession(
				openingAt(["PRAGMA synchronous = NORMAL"]),
				file.filename,
			);
			expect(decodeWorkerReady(session.readyMessage)).toEqual({ type: "ready" });
			expect(
				JSON.parse(
					session.handle(
						JSON.stringify({ id: 1, op: "query", sql: "PRAGMA synchronous", values: [] }),
					),
				),
			).toMatchObject({
				ok: true,
				rows: [[2]],
			});
			for (const Driver of [
				openingAt(["PRAGMA synchronous = NORMAL"], true),
				openingAt(["PRAGMA busy_timeout = 5"]),
			])
				expect(
					decodeWorkerReady(createQueryWorkerSession(Driver, file.filename).readyMessage),
				).toEqual({
					type: "provision_failed",
					error: undefined,
				});
		} finally {
			file.dispose();
		}
	});

	test(
		"a real worker, and each replacement after a crash, a retirement and a lease deadline, reports synchronous FULL",
		async () => {
			let garble = false;
			const garbling: typeof bunQueryWorkerHost = (filename, events) =>
				bunQueryWorkerHost(filename, {
					...events,
					message: (data) => {
						if (garble && typeof data === "string" && data.includes('"ok"')) {
							garble = false;
							events.message("not an answer");
							return;
						}
						events.message(data);
					},
				});
			const log = loggingHost(garbling);
			const world = await open({ host: log.host });
			const synchronous = async () => (await world.executor.query("PRAGMA synchronous")).rows;
			expect(await synchronous()).toEqual([{ synchronous: 2 }]);
			// A crash: the thread is terminated from outside the executor.
			log.handles[0]?.terminate();
			await eventually(() => log.exits.includes(0));
			expect(await synchronous()).toEqual([{ synchronous: 2 }]);
			expect(log.handles).toHaveLength(2);
			// A retirement: the executor discards a worker whose answer it cannot read.
			garble = true;
			expect(await rejectionOf(world.executor.query("SELECT 1"))).toBeInstanceOf(
				SqliteCommitOutcomeUnknownError,
			);
			await eventually(() => log.exits.includes(1));
			expect(await synchronous()).toEqual([{ synchronous: 2 }]);
			expect(log.handles).toHaveLength(3);
			// A lease deadline: the lease's worker is terminated after its statement.
			expect(
				await rejectionOf(
					runSqliteQueryLease(world.executor, { remainingMs: 100 }, (tx) =>
						tx.query(LONG_STATEMENT),
					),
				),
			).toBeInstanceOf(QueryUnavailableError);
			await eventually(() => log.exits.includes(2));
			expect(await synchronous()).toEqual([{ synchronous: 2 }]);
			expect(log.handles).toHaveLength(4);
			// The replacement runs protected writes.
			const intent = await world.fixture();
			expect(
				(await world.authority().forScope(scope).withAuthorizedTransaction(intent, update)).status,
			).toBe("committed");
			expect(world.outcome(intent)).toEqual(PRESENT);
		},
		LONG,
	);

	test(
		"a worker whose connection was set to another value is refused before BEGIN, with nothing written",
		async () => {
			const log = loggingHost();
			const world = await open({ host: log.host });
			for (const setting of [
				"PRAGMA synchronous = NORMAL",
				"PRAGMA synchronous = OFF",
				"PRAGMA busy_timeout = 10",
			]) {
				const intent = await world.fixture();
				await world.executor.query(setting);
				const mark = log.posts.length;
				let calls = 0;
				const error = await rejectionOf(
					world
						.authority()
						.forScope(scope)
						.withAuthorizedTransaction(intent, async (guard) => {
							calls += 1;
							return update(guard);
						}),
				);
				expect(error).toBeInstanceOf(ConsistencyUnavailableError);
				expect(error).toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
				expect(calls).toBe(0);
				expect(log.posts.slice(mark).map((post) => post.op)).toEqual(["query"]);
				expect(world.outcome(intent)).toEqual(ABSENT);
				writeLockFree(world);
				// Restored, the same worker runs the write.
				await world.executor.query("PRAGMA synchronous = FULL");
				await world.executor.query("PRAGMA busy_timeout = 0");
				expect(
					(await world.authority().forScope(scope).withAuthorizedTransaction(intent, update))
						.status,
				).toBe("committed");
				expect(world.outcome(intent)).toEqual(PRESENT);
			}
			expect(log.handles).toHaveLength(1);
		},
		LONG,
	);

	test(
		"a settings check that fails or loses its worker fails the run without opening a transaction",
		async () => {
			const SETTINGS = "pragma_synchronous) AS synchronous";
			const answer = { mode: "none" as "none" | "sql" | "state" };
			const { fake, rule, log, host } = holdingHost({
				intercept: (request) => {
					if (answer.mode === "none" || !request.includes(SETTINGS)) return undefined;
					const { id } = JSON.parse(request) as { id: number };
					const error =
						answer.mode === "sql"
							? { type: "sql", name: "SQLiteError", message: "settings unreadable" }
							: { type: "state" };
					answer.mode = "none";
					return JSON.stringify({ id, ok: false, error, inTransaction: false });
				},
			});
			const world = await open({ host });
			const authority = world.authority().forScope(scope);
			const work = new HeldWork();
			try {
				const sqlIntent = await world.fixture();
				const stateIntent = await world.fixture();
				const lostIntent = await world.fixture();
				const mark = log.posts.length;
				answer.mode = "sql";
				expect(
					(await rejectionOf(authority.withAuthorizedTransaction(sqlIntent, update))).message,
				).toBe("settings unreadable");
				answer.mode = "state";
				expect(
					await rejectionOf(authority.withAuthorizedTransaction(stateIntent, update)),
				).toBeInstanceOf(QueryUnavailableError);
				expect(fake.workers[0]?.terminated).toBe(true);
				const worker = fake.workers.length;
				rule.match = (message) => message.includes(SETTINGS);
				const run = work.add(authority.withAuthorizedTransaction(lostIntent, update));
				await reach(
					"its held settings check",
					() => (fake.workers[worker]?.held.length ?? 0) > 0,
					run,
				);
				fake.workers[worker]?.crash();
				expect(await rejectionOf(run)).toBeInstanceOf(QueryUnavailableError);
				for (const intent of [sqlIntent, stateIntent, lostIntent])
					expect(world.outcome(intent)).toEqual(ABSENT);
				// No transaction was opened by any of the three runs.
				expect(log.posts.slice(mark).filter((post) => post.op === "begin")).toEqual([]);
				writeLockFree(world);
			} finally {
				await work.drain(world.executor);
			}
		},
		LONG,
	);
});

describe("V2-3 concurrent runs on separate workers", () => {
	test(
		"a run that meets the write lock held by a run on another worker fails whole with the retryable busy error; the first run is unaffected",
		async () => {
			const log = modeLoggingHost();
			const world = await open({ host: log.host, maxConnections: 2 });
			const first = await world.fixture();
			const second = await world.fixture();
			const work = new HeldWork();
			const hold = work.gate();
			const inside = Promise.withResolvers<undefined>();
			try {
				const running = work.add(
					world
						.authority({ maxLifetimeMs: GENEROUS })
						.forScope(scope)
						.withAuthorizedTransaction(first, async (guard) => {
							inside.resolve(undefined);
							await hold.promise;
							return update(guard);
						}),
				);
				const holding = observe(inside.promise);
				await reach("its held callback", () => holding.settled, running);
				let calls = 0;
				const contended = await rejectionOf(
					world
						.authority()
						.forScope(scope)
						.withAuthorizedTransaction(second, async (guard) => {
							calls += 1;
							return update(guard);
						}),
				);
				expect(isRetryableBusyError(contended)).toBe(true);
				expect(contended.message).toContain("database is locked");
				expect(calls).toBe(0);
				expect(
					new Set(
						writePosts(log)
							.filter((post) => post.op === "begin")
							.slice(-2)
							.map((post) => post.worker),
					).size,
				).toBe(2);
				expect(world.outcome(second)).toEqual(ABSENT);
				hold.open();
				expect((await running).status).toBe("committed");
				expect(world.outcome(first)).toEqual(PRESENT);
				expect(world.outcome(second)).toEqual(ABSENT);
				// Retried once the lock is free, the contended run commits.
				expect(
					(await world.authority().forScope(scope).withAuthorizedTransaction(second, update))
						.status,
				).toBe("committed");
				expect(world.outcome(second)).toEqual(PRESENT);
			} finally {
				await work.drain();
			}
		},
		LONG,
	);
});

describe("A12 statement queued before expiry", () => {
	test(
		"a statement issued without awaiting the one in flight is never dispatched to any worker once the deadline passes",
		async () => {
			const { fake, rule, host } = holdingHost();
			const world = await open({ host, maxConnections: 2 });
			const intent = await world.fixture();
			const work = new HeldWork();
			let guard: ProtectedUpdateGuard | undefined;
			let queued: Promise<Error> | undefined;
			try {
				rule.match = statement("side_effect VALUES ('in flight')");
				const run = work.add(
					world
						.authority({ maxLifetimeMs: GENEROUS })
						.forScope(scope)
						.withAuthorizedTransaction(intent, async (current) => {
							guard = current;
							await update(current);
							const inFlight = current.executor.query(
								"INSERT INTO side_effect VALUES ('in flight')",
							);
							queued = rejectionOf(
								current.executor.query("INSERT INTO side_effect VALUES ('queued')"),
							);
							await inFlight;
							return { version: "2" };
						}),
				);
				await reach(
					"its held statement",
					() => fake.workers.some((worker) => worker.held.length > 0),
					run,
				);
				expect(queued).toBeDefined();
				expire(world.executor);
				expect(guard?.signal.aborted).toBe(true);
				for (const worker of fake.workers) releaseAll(worker);
				expect(await rejectionOf(run)).toBeInstanceOf(ProtectedWriteTimeoutError);
				expect(await queued).toBeInstanceOf(QueryUnavailableError);
				const posted = fake.workers.flatMap((worker) => worker.posted);
				expect(posted.some((message) => message.includes("'queued'"))).toBe(false);
				expect(posted.some((message) => message.includes("'in flight'"))).toBe(true);
				expect(world.outcome(intent)).toEqual(ABSENT);
				expect(world.sideEffects()).toBe(0);
				writeLockFree(world);
			} finally {
				for (const worker of fake.workers) releaseAll(worker);
				await work.drain(world.executor);
			}
		},
		LONG,
	);
});

describe("A13 commit not executed versus commit durable with its acknowledgement lost", () => {
	test(
		"both are an unknown outcome to the caller; the database and the receipt lookup tell them apart",
		async () => {
			for (const ran of [false, true]) {
				const { fake, rule, log, host } = holdingHost();
				const world = await open({ host });
				const intent = await world.fixture();
				const work = new HeldWork();
				try {
					rule.match = writeOp("commit");
					const run = work.add(
						world
							.authority({ maxLifetimeMs: GENEROUS })
							.forScope(scope)
							.withAuthorizedTransaction(intent, update),
					);
					await reach("its held COMMIT", () => (fake.workers[0]?.held.length ?? 0) > 0, run);
					const worker = fake.workers[0];
					if (!worker) throw new Error("no worker");
					const commit = worker.held.shift();
					// Executed and durable, with the answer withheld; or never executed.
					if (ran && commit !== undefined) worker.session.handle(commit);
					worker.crash();
					const error = await rejectionOf(run);
					expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
					expect(error).not.toBeInstanceOf(ProtectedWriteTimeoutError);
					expect(error).not.toBeInstanceOf(QueryUnavailableError);
					expect(log.posts.filter((post) => post.op === "rollback").length).toBe(0);
					await eventually(() => worker.exited);
					writeLockFree(world);
					expect(world.outcome(intent)).toEqual(ran ? PRESENT : ABSENT);
					const receipt = await world.authority().forScope(scope).lookupReceipt(intent);
					if (ran) expect(receipt).toBeDefined();
					else expect(receipt).toBeUndefined();
				} finally {
					await work.drain(world.executor);
				}
			}
		},
		LONG,
	);
});

describe("A8 IPC caps inside a managed move", () => {
	test(
		"an oversized response fails the move and writes nothing; a normal move on the same deployment commits",
		async () => {
			const world = await moveWorld();
			worlds.push(world);
			const authority = world.authority.forScope(scope);
			const moved = await world.fixture();
			expect((await authority.withManagedMove(moved)).status).toBe("committed");
			expect(world.outcome(moved)).toEqual({
				parent: moved.destinationParent.id,
				version: "2",
				receipts: 1,
				events: 1,
			});
			const refused = await world.fixture();
			world.probe.run("UPDATE folder SET label = ? WHERE id = ?", [
				"n".repeat(MAX_QUERY_IPC_BYTES + 1),
				refused.sourceParent.id,
			]);
			expect(await rejectionOf(authority.withManagedMove(refused))).toBeInstanceOf(
				QueryUnavailableError,
			);
			expect(world.outcome(refused)).toEqual({
				parent: refused.sourceParent.id,
				version: "1",
				receipts: 0,
				events: 0,
			});
			expect(await authority.lookupManagedMoveReceipt(refused)).toBeUndefined();
			world.probe.run("BEGIN IMMEDIATE");
			world.probe.run("ROLLBACK");
		},
		LONG,
	);
});

describe("C2 F1 preliminary protected read on the worker", () => {
	const SETTINGS_FRAGMENT = "pragma_synchronous) AS synchronous";

	test(
		"the preliminary read checks its slot's settings before its BEGIN DEFERRED and arms no write lifetime; the write lifetime begins only at BEGIN IMMEDIATE",
		async () => {
			const holding = holdingHost();
			const world = await open({ host: holding.host });
			const intent = await world.fixture();
			const work = new HeldWork();
			try {
				const mark = holding.log.posts.length;
				// Hold the PRELIMINARY read's COMMIT (deferred transaction).
				holding.rule.match = (message, mode) =>
					message.includes('"op":"commit"') && mode === "deferred";
				const run = work.add(
					world
						.authority({ maxLifetimeMs: GENEROUS })
						.forScope(scope)
						.withAuthorizedTransaction(intent, update),
				);
				await reach(
					"its held preliminary COMMIT",
					() => (holding.fake.workers[0]?.held.length ?? 0) > 0,
					run,
				);
				// The preliminary read is not a protected write: no lifetime is armed while it is open.
				expect(expireProtectedTransactions(world.executor)).toBe(0);
				releaseAll(holding.fake.workers[0]);
				expect((await run).status).toBe("committed");
				const posts = holding.log.posts.slice(mark);
				const modes = holding.log.modes.slice(mark);
				const beginAt = (mode: string) =>
					posts.findIndex((post, index) => post.op === "begin" && modes[index] === mode);
				const deferred = beginAt("deferred");
				const immediate = beginAt("immediate");
				expect(deferred).toBeGreaterThan(-1);
				expect(immediate).toBeGreaterThan(deferred);
				const settings = posts
					.map((post, index) => (post.sql?.includes(SETTINGS_FRAGMENT) ? index : -1))
					.filter((index) => index >= 0);
				// Settings precede the preliminary BEGIN, and again precede the write's BEGIN.
				expect(settings.some((index) => index < deferred)).toBe(true);
				expect(settings.some((index) => index > deferred && index < immediate)).toBe(true);
				expect(world.outcome(intent)).toEqual(PRESENT);
			} finally {
				releaseAll(holding.fake.workers[0]);
				await work.drain(world.executor);
			}
		},
		LONG,
	);

	test(
		"a lost preliminary read COMMIT (worker lost while it is in flight) retries only that read once; the callback runs once and the write commits",
		async () => {
			const holding = holdingHost();
			const world = await open({ host: holding.host });
			const intent = await world.fixture();
			const work = new HeldWork();
			let calls = 0;
			try {
				const mark = holding.log.posts.length;
				holding.rule.match = (message, mode) =>
					message.includes('"op":"commit"') && mode === "deferred";
				const run = work.add(
					world
						.authority()
						.forScope(scope)
						.withAuthorizedTransaction(intent, async (guard) => {
							calls += 1;
							return update(guard);
						}),
				);
				await reach(
					"its held preliminary COMMIT",
					() => (holding.fake.workers[0]?.held.length ?? 0) > 0,
					run,
				);
				expect(calls).toBe(0);
				holding.fake.workers[0]?.crash();
				expect((await run).status).toBe("committed");
				expect(calls).toBe(1);
				const posts = holding.log.posts.slice(mark);
				const modes = holding.log.modes.slice(mark);
				expect(
					posts.filter((post, index) => post.op === "begin" && modes[index] === "deferred").length,
				).toBe(2);
				expect(
					posts.filter((post, index) => post.op === "begin" && modes[index] === "immediate").length,
				).toBe(1);
				expect(world.outcome(intent)).toEqual(PRESENT);
			} finally {
				for (const worker of holding.fake.workers) releaseAll(worker);
				await work.drain(world.executor);
			}
		},
		LONG,
	);

	test(
		"settings changed on the slot after the preliminary read COMMITs refuse the protected write before its BEGIN IMMEDIATE: CONSISTENCY_UNAVAILABLE, no callback, effect, J or outcome",
		async () => {
			// The SAME single worker session runs the preliminary read and then the write. Once the
			// preliminary read's deferred COMMIT has really run, and BEFORE its original response is
			// delivered, a protocol `query` on that same session sets `synchronous = NORMAL`.
			// A valid protocol id never used by the executor; its response is never delivered.
			const INTERPHASE_ID = Number.MAX_SAFE_INTEGER;
			let armed = false;
			let lastMode: string | undefined;
			const mutations: unknown[] = [];
			const holding: ReturnType<typeof holdingHost> = holdingHost({
				transform: (response, request) => {
					const parsed = JSON.parse(request) as { op?: string; mode?: string };
					if (parsed.op === "begin") lastMode = parsed.mode;
					else if (
						armed &&
						parsed.op === "commit" &&
						lastMode === "deferred" &&
						mutations.length === 0
					) {
						const worker = holding.fake.workers[0];
						if (!worker) throw new Error("missing worker");
						mutations.push(
							JSON.parse(
								worker.session.handle(
									JSON.stringify({
										id: INTERPHASE_ID,
										op: "query",
										sql: "PRAGMA synchronous = NORMAL",
										values: [],
									}),
								),
							),
						);
					}
					// The original response, unchanged and in order.
					return response;
				},
			});
			const world = await open({ host: holding.host });
			const intent = await world.fixture();
			const work = new HeldWork();
			let calls = 0;
			try {
				const mark = holding.log.posts.length;
				armed = true;
				const error = await rejectionOf(
					work.add(
						world
							.authority()
							.forScope(scope)
							.withAuthorizedTransaction(intent, async (guard) => {
								calls += 1;
								return update(guard);
							}),
					),
				);
				expect(error).toBeInstanceOf(ConsistencyUnavailableError);
				expect(error).toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
				expect(calls).toBe(0);
				// The interphase mutation ran exactly once, successfully, on the session.
				expect(mutations).toHaveLength(1);
				expect(mutations[0]).toMatchObject({ id: INTERPHASE_ID, ok: true });
				const posts = holding.log.posts.slice(mark);
				const modes = holding.log.modes.slice(mark);
				// Exactly the preliminary transaction: one deferred BEGIN and one COMMIT; no write BEGIN.
				expect(
					posts.filter((post, index) => post.op === "begin" && modes[index] === "deferred").length,
				).toBe(1);
				expect(posts.filter((post) => post.op === "commit").length).toBe(1);
				expect(
					posts.filter((post, index) => post.op === "begin" && modes[index] === "immediate").length,
				).toBe(0);
				// The last post is the write's own settings check, after the preliminary COMMIT.
				const commit = posts.findIndex((post) => post.op === "commit");
				const last = posts.at(-1);
				expect(posts.length - 1).toBeGreaterThan(commit);
				expect(last?.op).toBe("query");
				expect(last?.sql?.includes("pragma_synchronous) AS synchronous")).toBe(true);
				expect(world.outcome(intent)).toEqual(ABSENT);
				writeLockFree(world);
			} finally {
				await world.executor.query("PRAGMA synchronous = FULL");
				await world.executor.query("PRAGMA busy_timeout = 0");
				releaseAll(holding.fake.workers[0]);
				await work.drain(world.executor);
			}
		},
		LONG,
	);
});
