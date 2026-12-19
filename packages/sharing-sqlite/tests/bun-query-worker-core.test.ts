import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createBunSqliteQueryExecutorWithHost } from "../src/bun-query-executor.js";
import {
	decodeWorkerReady,
	decodeWorkerResponse,
	encodeWorkerRequest,
	MAX_QUERY_IPC_BYTES,
	type QueryWorkerRequestInput,
	type QueryWorkerResponse,
} from "../src/bun-query-protocol.js";
import {
	createQueryWorkerSession,
	PROVISION_RETRY_DELAYS_MS,
	type QueryWorkerDatabase,
	type QueryWorkerDatabaseConstructor,
	type QueryWorkerSession,
	runQueryWorker,
} from "../src/bun-query-worker-core.js";
import { SqliteCleanupFailedError, SqliteCommitOutcomeUnknownError } from "../src/bun.js";
import { withImmediateRetry } from "../src/sql.js";
import {
	BunDatabase,
	fakeHost,
	holdWalRecovery,
	rejectionOf,
	type WalFile,
	walFile,
	walRecoveryNotInduced,
} from "./bun-query-support.js";
import { temporaryDirectory } from "./support.js";

const token = "0123456789abcdef0123456789abcdef";
const otherToken = "fedcba9876543210fedcba9876543210";
const files: WalFile[] = [];
afterEach(() => {
	for (const file of files.splice(0)) file.dispose();
});

function database(statements: readonly string[] = ["CREATE TABLE item (v TEXT)"]): WalFile {
	const file = walFile(statements);
	files.push(file);
	return file;
}

type Faults = {
	open?: boolean;
	close?: boolean;
	state?: (value: boolean) => boolean;
	prepare?: (sql: string, database: QueryWorkerDatabase) => unknown;
};

/** bun:sqlite with injected failures, for the paths a healthy connection never takes. */
function faulty(faults: Faults): QueryWorkerDatabaseConstructor {
	return function (filename: string, options: { readwrite: true; create: false }) {
		if (faults.open) throw new Error("open failed");
		const inner = new BunDatabase(filename, options);
		const wrapper: QueryWorkerDatabase = {
			get inTransaction() {
				return faults.state ? faults.state(inner.inTransaction) : inner.inTransaction;
			},
			prepare(sql: string) {
				const error = faults.prepare?.(sql, inner);
				if (error) throw error;
				return inner.prepare(sql);
			},
			close() {
				if (faults.close) {
					inner.close();
					throw new Error("close failed");
				}
				inner.close();
			},
		};
		return wrapper;
	} as unknown as QueryWorkerDatabaseConstructor;
}

function send(session: QueryWorkerSession, request: QueryWorkerRequestInput): QueryWorkerResponse {
	const response = decodeWorkerResponse(session.handle(encodeWorkerRequest(request)));
	if (!response) throw new Error("undecodable response");
	return response;
}

function ready(file: WalFile, Driver: QueryWorkerDatabaseConstructor = BunDatabase) {
	const session = createQueryWorkerSession(Driver, file.filename);
	expect(decodeWorkerReady(session.readyMessage)).toEqual({ type: "ready" });
	return session;
}

describe("SQLite query worker provisioning", () => {
	test("opens an existing UTF-8 WAL file with foreign keys enforced", () => {
		const file = database([
			"CREATE TABLE parent (id TEXT PRIMARY KEY)",
			"CREATE TABLE child (parent_id TEXT REFERENCES parent (id))",
		]);
		const session = ready(file);
		expect(send(session, { id: 1, op: "query", sql: "PRAGMA foreign_keys", values: [] })).toEqual({
			id: 1,
			ok: true,
			rowCount: 1,
			rows: [{ foreign_keys: 1 }],
		});
		expect(
			send(session, {
				id: 2,
				op: "query",
				sql: "INSERT INTO child VALUES ('missing')",
				values: [],
			}),
		).toMatchObject({ ok: false, error: { type: "sql", code: "SQLITE_CONSTRAINT_FOREIGNKEY" } });
	});

	test("refuses, without changing it, a database that is not UTF-8 or not WAL", () => {
		const directory = temporaryDirectory();
		try {
			const utf16 = join(directory.path, "utf16.db");
			const wide = new Database(utf16);
			wide.run("PRAGMA encoding = 'UTF-16le'");
			wide.run("PRAGMA journal_mode = WAL");
			wide.run("CREATE TABLE item (v TEXT)");
			wide.close();
			const rollback = join(directory.path, "rollback.db");
			const journal = new Database(rollback);
			journal.run("CREATE TABLE item (v TEXT)");
			journal.close();
			for (const filename of [utf16, rollback]) {
				const session = createQueryWorkerSession(BunDatabase, filename);
				expect(decodeWorkerReady(session.readyMessage)).toEqual({
					type: "provision_failed",
					error: undefined,
				});
				expect(decodeWorkerResponse(session.handle("{}"))).toBeUndefined();
			}
			// No silent migration: both keep their settings.
			const check = new Database(utf16);
			expect(check.query("PRAGMA encoding").get()).toEqual({ encoding: "UTF-16le" });
			check.close();
			const checkJournal = new Database(rollback);
			expect(checkJournal.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
			checkJournal.close();
		} finally {
			directory.dispose();
		}
	});

	test("never creates a database and refuses filenames that are not absolute local paths", () => {
		const directory = temporaryDirectory();
		try {
			const missing = join(directory.path, "missing.db");
			for (const filename of [missing, "relative.db", ":memory:", "", `file:${missing}`, 7]) {
				const session = createQueryWorkerSession(BunDatabase, filename);
				expect(decodeWorkerReady(session.readyMessage)).toEqual({
					type: "provision_failed",
					error: undefined,
				});
			}
			expect([...new Bun.Glob("*").scanSync(directory.path)]).toEqual([]);
			// An empty file is a database without WAL, which provisioning must not convert.
			const empty = join(directory.path, "empty.db");
			Bun.write(empty, "");
			expect(
				decodeWorkerReady(createQueryWorkerSession(BunDatabase, empty).readyMessage),
			).toMatchObject({ type: "provision_failed" });
		} finally {
			directory.dispose();
		}
	});

	test("checks the filename before opening and verifies the main file before reporting ready", () => {
		const requested = database();
		const other = database();
		let opens = 0;
		let closes = 0;
		class WrongFile extends BunDatabase {
			constructor() {
				super(other.filename, { readwrite: true, create: false });
				opens++;
			}
			override close() {
				closes++;
				super.close();
			}
		}
		for (const filename of [`${requested.filename} `, requested.filename]) {
			const session = createQueryWorkerSession(WrongFile, filename);
			expect(decodeWorkerReady(session.readyMessage)).toEqual({
				type: "provision_failed",
				error: undefined,
			});
			expect(opens).toBe(filename === requested.filename ? 1 : 0);
			expect(closes).toBe(opens);
		}
	});

	test("reports a busy database as its driver error and closes the connection", () => {
		const file = database();
		let closed = 0;
		const busy = Object.assign(new Error("database is locked"), {
			name: "SQLiteError",
			code: "SQLITE_BUSY",
			errno: 5,
		});
		const Driver = faulty({
			prepare: (sql) => (sql === "PRAGMA encoding" ? busy : undefined),
		});
		const Counting = function (filename: string, options: { readwrite: true; create: false }) {
			const opened = new Driver(filename, options);
			return {
				get inTransaction() {
					return opened.inTransaction;
				},
				prepare: (sql: string) => opened.prepare(sql),
				close() {
					closed += 1;
					opened.close();
				},
			};
		} as unknown as QueryWorkerDatabaseConstructor;
		const waits: number[] = [];
		const wait = (milliseconds: number) => {
			waits.push(milliseconds);
		};
		expect(
			decodeWorkerReady(createQueryWorkerSession(Counting, file.filename, wait).readyMessage),
		).toEqual({
			type: "provision_failed",
			error: {
				type: "sql",
				name: "SQLiteError",
				message: "database is locked",
				code: "SQLITE_BUSY",
				errno: 5,
			},
		});
		// Busy on every attempt: the whole retry budget is spent, then the error is reported.
		expect(waits).toEqual([...PROVISION_RETRY_DELAYS_MS]);
		expect(closed).toBe(1);
		// Any other failure is a configuration failure at once, even if closing also fails.
		waits.length = 0;
		const broken = faulty({
			close: true,
			prepare: (sql) => (sql === "PRAGMA journal_mode" ? new Error("disk I/O") : undefined),
		});
		expect(
			decodeWorkerReady(createQueryWorkerSession(broken, file.filename, wait).readyMessage),
		).toEqual({
			type: "provision_failed",
			error: undefined,
		});
		expect(waits).toEqual([]);
		expect(
			decodeWorkerReady(
				createQueryWorkerSession(faulty({ open: true }), file.filename).readyMessage,
			),
		).toEqual({ type: "provision_failed", error: undefined });
	});

	test("a real exclusive lock held past the retry budget makes provisioning report SQLITE_BUSY", () => {
		const file = database();
		const holder = file.connect();
		holder.run("PRAGMA locking_mode = EXCLUSIVE");
		holder.run("INSERT INTO item VALUES ('lock')");
		// The default pause really sleeps this thread for the whole 191 ms budget.
		const started = performance.now();
		const failed = decodeWorkerReady(
			createQueryWorkerSession(BunDatabase, file.filename).readyMessage,
		);
		expect(failed).toMatchObject({ type: "provision_failed", error: { code: "SQLITE_BUSY" } });
		expect(performance.now() - started).toBeGreaterThanOrEqual(150);
	});

	test("retries a busy read and provisions once the database answers", () => {
		const file = database();
		let busyLeft = 2;
		const Driver = faulty({
			prepare: (sql) => {
				if (sql !== "PRAGMA encoding" || busyLeft === 0) return undefined;
				busyLeft -= 1;
				return Object.assign(new Error("database is locked"), {
					name: "SQLiteError",
					code: "SQLITE_BUSY_RECOVERY",
					errno: 261,
				});
			},
		});
		const waits: number[] = [];
		const session = createQueryWorkerSession(Driver, file.filename, (milliseconds) => {
			waits.push(milliseconds);
		});
		expect(decodeWorkerReady(session.readyMessage)).toEqual({ type: "ready" });
		expect(waits).toEqual([1, 2]);
	});
});

describe("SQLite query worker provisioning during WAL recovery", () => {
	test("budget is at most eight pauses and 191 ms", () => {
		expect(PROVISION_RETRY_DELAYS_MS).toEqual([1, 2, 4, 8, 16, 32, 64, 64]);
		expect(PROVISION_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)).toBe(191);
		expect(Object.isFrozen(PROVISION_RETRY_DELAYS_MS)).toBe(true);
	});

	test("waits out another process's WAL recovery and then provisions", async () => {
		const file = database();
		const hold = await holdWalRecovery(file.filename);
		const waits: number[] = [];
		// The recovery ends during the third pause, as if it took a few milliseconds.
		const session = createQueryWorkerSession(BunDatabase, file.filename, (milliseconds) => {
			waits.push(milliseconds);
			if (waits.length === 3) hold.releaseSync();
		});
		// Fixture precondition: the first provisioning read must have hit the held recovery.
		if (waits.length === 0) {
			hold.releaseSync();
			throw walRecoveryNotInduced("provisioning paused 0 times");
		}
		expect(decodeWorkerReady(session.readyMessage)).toEqual({ type: "ready" });
		expect(waits).toEqual([1, 2, 4]);
		expect(
			send(session, { id: 1, op: "query", sql: "SELECT count(*) AS n FROM item", values: [] }),
		).toEqual({ id: 1, ok: true, rowCount: 1, rows: [{ n: 0 }] });
		expect(await hold.exited).toBe(0);
	});

	test("reports SQLITE_BUSY_RECOVERY as before when the recovery outlasts the budget", async () => {
		const file = database();
		const before = await Bun.file(file.filename).bytes();
		const hold = await holdWalRecovery(file.filename);
		const waits: number[] = [];
		const session = createQueryWorkerSession(BunDatabase, file.filename, (milliseconds) => {
			waits.push(milliseconds);
		});
		if (waits.length === 0) {
			hold.releaseSync();
			throw walRecoveryNotInduced(
				`provisioning paused 0 times and answered ${JSON.stringify(decodeWorkerReady(session.readyMessage))}`,
			);
		}
		expect(decodeWorkerReady(session.readyMessage)).toEqual({
			type: "provision_failed",
			error: {
				type: "sql",
				name: "SQLiteError",
				message: "database is locked",
				code: "SQLITE_BUSY_RECOVERY",
				errno: 261,
			},
		});
		expect(waits).toEqual([...PROVISION_RETRY_DELAYS_MS]);
		hold.releaseSync();
		expect(await hold.exited).toBe(0);
		// Provisioning changed nothing in the database file.
		expect(await Bun.file(file.filename).bytes()).toEqual(before);
		expect(file.connect().query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
	});
});

describe("SQLite query worker transactions and tokens", () => {
	test("runs statements outside transactions and reports rows and changes", () => {
		const session = ready(database());
		expect(
			send(session, {
				id: 1,
				op: "query",
				sql: "INSERT INTO item VALUES (?), (?)",
				values: ["a", "b"],
			}),
		).toEqual({ id: 1, ok: true, rowCount: 2, rows: [] });
		expect(
			send(session, { id: 2, op: "query", sql: "UPDATE item SET v = 'c' RETURNING v", values: [] }),
		).toEqual({ id: 2, ok: true, rowCount: 2, rows: [{ v: "c" }, { v: "c" }] });
		expect(
			send(session, {
				id: 3,
				op: "query",
				sql: "SELECT ? AS n, ? AS t, ? AS b, ? AS big, ? AS missing",
				values: [1.5, "t", new Uint8Array([9]), 2n ** 40n, null],
			}),
		).toEqual({
			id: 3,
			ok: true,
			rowCount: 1,
			rows: [{ n: 1.5, t: "t", b: new Uint8Array([9]), big: 2 ** 40, missing: null }],
		});
	});

	test("accepts a transaction's statements only with its current token", () => {
		const file = database();
		const session = ready(file);
		expect(send(session, { id: 1, op: "begin", token, mode: "immediate" })).toMatchObject({
			ok: true,
		});
		// Another caller cannot interleave: no statement without the token, nor with another one.
		for (const request of [
			{ id: 2, op: "query", sql: "INSERT INTO item VALUES ('outside')", values: [] },
			{
				id: 3,
				op: "tx-query",
				token: otherToken,
				sql: "INSERT INTO item VALUES ('x')",
				values: [],
			},
			{ id: 4, op: "commit", token: otherToken },
			{ id: 5, op: "rollback", token: otherToken },
			{ id: 6, op: "begin", token: otherToken, mode: "deferred" },
		] as const) {
			expect(send(session, request)).toMatchObject({
				ok: false,
				error: { type: request.op === "begin" ? "state" : "token" },
				inTransaction: true,
			});
		}
		expect(
			send(session, {
				id: 7,
				op: "tx-query",
				token,
				sql: "INSERT INTO item VALUES (?)",
				values: ["in"],
			}),
		).toMatchObject({ ok: true, rowCount: 1 });
		expect(send(session, { id: 8, op: "commit", token })).toMatchObject({ ok: true });
		// The finished transaction's token is dead.
		expect(
			send(session, { id: 9, op: "tx-query", token, sql: "SELECT 1", values: [] }),
		).toMatchObject({ ok: false, error: { type: "token" }, inTransaction: false });
		expect(send(session, { id: 10, op: "commit", token })).toMatchObject({
			ok: false,
			error: { type: "token" },
		});
		const check = file.connect();
		expect(check.query("SELECT v FROM item").all()).toEqual([{ v: "in" }]);
	});

	test("rolls back and refuses statements once SQLite ended the transaction itself", () => {
		const file = database(["CREATE TABLE item (v TEXT UNIQUE ON CONFLICT ROLLBACK)"]);
		const session = ready(file);
		send(session, { id: 1, op: "begin", token, mode: "immediate" });
		send(session, {
			id: 2,
			op: "tx-query",
			token,
			sql: "INSERT INTO item VALUES ('a')",
			values: [],
		});
		expect(
			send(session, {
				id: 3,
				op: "tx-query",
				token,
				sql: "INSERT INTO item VALUES ('a')",
				values: [],
			}),
		).toMatchObject({ ok: false, error: { type: "sql" }, inTransaction: false });
		// The next statement would otherwise run in autocommit.
		expect(
			send(session, {
				id: 4,
				op: "tx-query",
				token,
				sql: "INSERT INTO item VALUES ('b')",
				values: [],
			}),
		).toMatchObject({ ok: false, error: { type: "state" }, inTransaction: false });
		expect(send(session, { id: 5, op: "commit", token })).toMatchObject({
			ok: false,
			error: { type: "state" },
		});
		expect(send(session, { id: 6, op: "rollback", token })).toMatchObject({ ok: true });
		expect(send(session, { id: 7, op: "query", sql: "SELECT 1", values: [] }).ok).toBe(true);
		expect(file.connect().query("SELECT count(*) AS n FROM item").get()).toEqual({ n: 0 });
	});

	test("the parent preserves SQLite's own rollback error and reuses the worker", async () => {
		const file = database(["CREATE TABLE item (v TEXT UNIQUE ON CONFLICT ROLLBACK)"]);
		const sent: string[] = [];
		const fake = fakeHost({
			Database: faulty({
				prepare(sql) {
					sent.push(sql);
				},
			}),
		});
		const executor = createBunSqliteQueryExecutorWithHost(
			{ filename: file.filename, maxConnections: 1 },
			fake.host,
		);
		try {
			const error = await rejectionOf(
				withImmediateRetry(executor, async (tx) => {
					await tx.query("INSERT INTO item VALUES ('a')");
					await tx.query("INSERT INTO item VALUES ('a')");
				}),
			);
			expect(error).toMatchObject({ name: "SQLiteError", code: "SQLITE_CONSTRAINT_UNIQUE" });
			expect(fake.workers[0]?.posted.at(-1)).toContain('"op":"rollback"');
			expect(sent).not.toContain("ROLLBACK");
			expect((await executor.query("SELECT COUNT(*) AS n FROM item")).rows).toEqual([{ n: 0 }]);
			expect(fake.workers).toHaveLength(1);
			expect(fake.workers[0]?.terminated).toBe(false);
		} finally {
			await executor.close();
		}
	});

	test("keeps the transaction open when COMMIT fails and reports when SQLite ended it", () => {
		const file = database([
			"CREATE TABLE parent (id TEXT PRIMARY KEY)",
			"CREATE TABLE child (parent_id TEXT REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)",
		]);
		const session = ready(file);
		send(session, { id: 1, op: "begin", token, mode: "immediate" });
		send(session, {
			id: 2,
			op: "tx-query",
			token,
			sql: "INSERT INTO child VALUES ('x')",
			values: [],
		});
		expect(send(session, { id: 3, op: "commit", token })).toMatchObject({
			ok: false,
			error: { type: "sql", message: "FOREIGN KEY constraint failed" },
			inTransaction: true,
		});
		expect(send(session, { id: 4, op: "rollback", token })).toMatchObject({
			ok: true,
		});
		// A COMMIT that fails after SQLite already rolled back clears the transaction.
		let failCommit = false;
		const Driver = faulty({
			prepare: (sql, inner) => {
				if (sql !== "COMMIT" || !failCommit) return undefined;
				inner.prepare("ROLLBACK").run();
				return new Error("disk I/O error");
			},
		});
		const failing = ready(file, Driver);
		send(failing, { id: 1, op: "begin", token, mode: "deferred" });
		failCommit = true;
		expect(send(failing, { id: 2, op: "commit", token })).toMatchObject({
			ok: false,
			error: { type: "sql", message: "disk I/O error" },
			inTransaction: false,
		});
		expect(send(failing, { id: 3, op: "rollback", token })).toMatchObject({
			error: { type: "token" },
		});
	});

	for (const fault of ["throw", "non-boolean"] as const)
		test(`FAULT INJECTION: unreadable worker state after BEGIN (${fault}) stops the session before cleanup`, () => {
			const statements: string[] = [];
			let connection: QueryWorkerDatabase | undefined;
			let armed = false;
			const session = ready(
				database(),
				faulty({
					prepare(sql, inner) {
						connection = inner;
						statements.push(sql);
						if (sql === "BEGIN IMMEDIATE") armed = true;
					},
					state(value) {
						if (!armed) return value;
						armed = false;
						if (fault === "throw") throw new Error("unreadable state");
						return "invalid" as unknown as boolean;
					},
				}),
			);
			try {
				expect(() => send(session, { id: 1, op: "begin", token, mode: "immediate" })).toThrow();
				expect(() => send(session, { id: 2, op: "rollback", token })).toThrow();
				expect(() => send(session, { id: 3, op: "query", sql: "SELECT 1", values: [] })).toThrow();
				expect(statements.at(-1)).toBe("BEGIN IMMEDIATE");
				expect(connection?.inTransaction).toBe(true);
			} finally {
				connection?.close();
			}
		});

	for (const point of [
		"before statement",
		"after statement",
		"before commit",
		"before rollback",
	] as const) {
		test(`FAULT INJECTION: one false flag ${point} permanently stops the worker session`, () => {
			const sent: string[] = [];
			let inject = false;
			let connection: QueryWorkerDatabase | undefined;
			const session = ready(
				database(),
				faulty({
					prepare(sql, db) {
						connection = db;
						sent.push(sql);
						if (point === "after statement" && sql === "SELECT 42") inject = true;
					},
					state(open) {
						if (!inject) return open;
						inject = false;
						return false;
					},
				}),
			);
			try {
				expect(send(session, { id: 1, op: "begin", token, mode: "deferred" }).ok).toBe(true);
				inject = point !== "after statement";
				const query = { id: 2, op: "tx-query", token, sql: "SELECT 42", values: [] } as const;
				const commit = { id: 3, op: "commit", token } as const;
				const rollback = { id: 4, op: "rollback", token } as const;
				const first =
					point === "before commit" ? commit : point === "before rollback" ? rollback : query;
				const expectedSql = point === "after statement" ? ["SELECT 42"] : [];
				const start = sent.length;
				for (const request of [first, rollback, query, commit]) {
					expect(send(session, request)).toMatchObject({
						ok: false,
						error: { type: "state" },
						inTransaction: false,
					});
				}
				expect(sent.slice(start)).toEqual(expectedSql);
				expect(connection?.inTransaction).toBe(true);
			} finally {
				connection?.close();
			}
		});
	}

	for (const fault of ["one false read", "replacement", "persistent loss"] as const) {
		for (const sibling of [false, true]) {
			test(`FAULT INJECTION: held state reply (${fault}, sibling refusal=${sibling}) prevents busy replay`, async () => {
				const file = database();
				const held = Promise.withResolvers<() => void>();
				const sent: string[] = [];
				let connection: QueryWorkerDatabase | undefined;
				let inject = false;
				let holding = false;
				let heldReply: QueryWorkerResponse | undefined;
				const fake = fakeHost({
					Database: faulty({
						prepare(sql, db) {
							sent.push(sql);
							if (sql === "SELECT 42") {
								connection = db;
								inject = true;
								holding = true;
							}
						},
						state(open) {
							if (!inject || !connection) return open;
							inject = false;
							if (fault === "one false read") return false;
							const rollback = connection.prepare("ROLLBACK");
							try {
								rollback.run();
							} finally {
								rollback.finalize();
							}
							return connection.inTransaction;
						},
					}),
				});
				const executor = createBunSqliteQueryExecutorWithHost(
					{ filename: file.filename, maxConnections: 1 },
					(filename, events) =>
						fake.host(filename, {
							...events,
							message(data) {
								if (!holding) return events.message(data);
								holding = false;
								heldReply = decodeWorkerResponse(data);
								held.resolve(() => events.message(data));
							},
						}),
				);
				const busy = Object.assign(new Error("callback busy"), { code: "SQLITE_BUSY" });
				let attempts = 0;
				try {
					const error = await rejectionOf(
						withImmediateRetry(
							executor,
							async (tx) => {
								if (++attempts > 1) return;
								const statement = rejectionOf(tx.query("SELECT 42"));
								const deliver = await held.promise;
								try {
									if (fault === "replacement" && connection) {
										const begin = connection.prepare("BEGIN");
										try {
											begin.run();
										} finally {
											begin.finalize();
										}
									}
									if (sibling) {
										const nested = await rejectionOf(
											tx.transaction({ behavior: "deferred" }, async () => {}),
										);
										expect(nested.message).toContain("Nested SQLite transactions");
									}
								} finally {
									deliver();
								}
								await statement;
								throw busy;
							},
							{ attempts: 2, backoffMs: () => 0 },
						),
					);
					expect(heldReply).toMatchObject({
						ok: false,
						error: { type: "state" },
						inTransaction: false,
					});
					expect(error).toBeInstanceOf(SqliteCleanupFailedError);
					expect((error as SqliteCleanupFailedError).originalError).toBe(busy);
					expect(attempts).toBe(1);
					expect(sent.at(-1)).toBe("SELECT 42");
					expect(
						fake.workers[0]?.posted.some((message) => message.includes('"op":"rollback"')),
					).toBe(false);
					expect(fake.workers[0]?.terminated).toBe(true);
					await executor.query("SELECT 99");
					expect(fake.workers[0]?.exited).toBe(true);
					expect(fake.workers).toHaveLength(2);
				} finally {
					await executor.close();
				}
			});
		}
	}

	test("FAULT INJECTION: a ROLLBACK that throws after ending the transaction is unconfirmed", () => {
		const session = ready(
			database(),
			faulty({
				prepare: (sql, inner) => {
					if (sql !== "ROLLBACK") return undefined;
					inner.prepare(sql).run();
					return new Error("injected rollback failure");
				},
			}),
		);
		send(session, { id: 1, op: "begin", token, mode: "immediate" });
		expect(send(session, { id: 2, op: "rollback", token })).toMatchObject({
			ok: false,
			error: { type: "sql", message: "injected rollback failure" },
			inTransaction: false,
		});
	});

	test("FAULT INJECTION: a transaction already gone at rollback cannot confirm a callback signal", () => {
		let handle: QueryWorkerDatabase | undefined;
		const session = ready(
			database(),
			faulty({
				prepare: (_sql, inner) => {
					handle = inner;
				},
			}),
		);
		send(session, { id: 1, op: "begin", token, mode: "immediate" });
		handle?.prepare("ROLLBACK").run();
		expect(send(session, { id: 2, op: "rollback", token })).toMatchObject({
			ok: false,
			error: { type: "state" },
			inTransaction: false,
		});
	});

	test("reports a ROLLBACK that cannot end the transaction", () => {
		const file = database();
		let failRollback = false;
		const session = ready(
			file,
			faulty({
				prepare: (sql) =>
					sql === "ROLLBACK" && failRollback ? new Error("rollback failed") : undefined,
			}),
		);
		send(session, { id: 1, op: "begin", token, mode: "immediate" });
		failRollback = true;
		expect(send(session, { id: 2, op: "rollback", token })).toMatchObject({
			ok: false,
			error: { type: "sql", message: "rollback failed" },
			inTransaction: true,
		});
		failRollback = false;
		expect(send(session, { id: 3, op: "rollback", token })).toMatchObject({ ok: true });
	});

	test("reports a failed BEGIN or snapshot read and leaves no transaction behind", () => {
		const file = database();
		const holder = file.connect();
		holder.run("BEGIN IMMEDIATE");
		const session = ready(file);
		expect(send(session, { id: 1, op: "begin", token, mode: "immediate" })).toMatchObject({
			ok: false,
			error: { type: "sql", code: "SQLITE_BUSY" },
			inTransaction: false,
		});
		holder.run("ROLLBACK");
		let failSnapshot = true;
		let failRollback = false;
		const snapshotFails = ready(
			file,
			faulty({
				prepare: (sql) => {
					if (sql.startsWith("SELECT 1 FROM main.sqlite_schema") && failSnapshot)
						return new Error("snapshot failed");
					if (sql === "ROLLBACK" && failRollback) return new Error("rollback failed");
					return undefined;
				},
			}),
		);
		for (const mode of ["immediate", "lease"] as const) {
			expect(send(snapshotFails, { id: 2, op: "begin", token, mode })).toMatchObject({
				ok: false,
				error: { type: "sql", message: "snapshot failed" },
				inTransaction: false,
			});
		}
		// The lease mode was reset: writes work again.
		failSnapshot = false;
		expect(
			send(snapshotFails, {
				id: 3,
				op: "query",
				sql: "INSERT INTO item VALUES ('ok')",
				values: [],
			}),
		).toMatchObject({ ok: true });
		failSnapshot = true;
		failRollback = true;
		expect(send(snapshotFails, { id: 4, op: "begin", token, mode: "immediate" })).toMatchObject({
			ok: false,
			error: {
				type: "cleanup",
				original: { message: "snapshot failed" },
				rollback: { message: "rollback failed" },
			},
			inTransaction: true,
		});
	});

	test("FAULT INJECTION: failed rollback after a snapshot error stays terminal even if it ended the transaction", () => {
		const sent: string[] = [];
		const session = ready(
			database(),
			faulty({
				prepare(sql, inner) {
					sent.push(sql);
					if (sql.startsWith("SELECT 1 FROM main.sqlite_schema"))
						return Object.assign(new Error("snapshot busy"), { code: "SQLITE_BUSY" });
					if (sql === "ROLLBACK") {
						inner.prepare(sql).run();
						return Object.assign(new Error("rollback failed"), { code: "SQLITE_IOERR" });
					}
				},
			}),
		);
		expect(send(session, { id: 1, op: "begin", token, mode: "lease" })).toMatchObject({
			ok: false,
			error: {
				type: "cleanup",
				original: { code: "SQLITE_BUSY" },
				rollback: { code: "SQLITE_IOERR" },
			},
			inTransaction: false,
		});
		expect(sent.at(-1)).toBe("ROLLBACK");
	});

	test("FAULT INJECTION: a lost transaction during setup cannot be rolled back after a later positive read", () => {
		for (const point of ["BEGIN IMMEDIATE", "PRAGMA busy_timeout"]) {
			const sent: string[] = [];
			let inject = false;
			const session = ready(
				database(),
				faulty({
					prepare(sql) {
						sent.push(sql);
						if (sql === point && sent.includes("BEGIN IMMEDIATE")) inject = true;
					},
					state(value) {
						if (!inject) return value;
						inject = false;
						return false;
					},
				}),
			);
			expect(send(session, { id: 1, op: "begin", token, mode: "immediate" })).toMatchObject({
				ok: false,
				error: { type: "state" },
				inTransaction: false,
			});
			expect(send(session, { id: 2, op: "query", sql: "SELECT 1", values: [] })).toMatchObject({
				ok: false,
				error: { type: "state" },
				inTransaction: false,
			});
			expect(sent.at(-1)).toBe(point);
		}
	});

	test("a lease is read-only from BEGIN to its end, then the connection writes again", () => {
		const file = database();
		const session = ready(file);
		expect(send(session, { id: 1, op: "begin", token, mode: "lease" })).toMatchObject({ ok: true });
		expect(
			send(session, {
				id: 2,
				op: "tx-query",
				token,
				sql: "SELECT count(*) AS n FROM item",
				values: [],
			}),
		).toMatchObject({ ok: true, rows: [{ n: 0 }] });
		for (const sql of [
			"INSERT INTO item VALUES ('x')",
			"CREATE TABLE other (v TEXT)",
			"DELETE FROM item",
		]) {
			expect(send(session, { id: 3, op: "tx-query", token, sql, values: [] })).toMatchObject({
				ok: false,
				error: { type: "sql", code: "SQLITE_READONLY" },
			});
		}
		// Turning read-only off from inside the lease is detected; the parent retires the worker.
		expect(
			send(session, { id: 4, op: "tx-query", token, sql: "PRAGMA query_only = OFF", values: [] }),
		).toMatchObject({ ok: false, error: { type: "state" } });
		expect(send(session, { id: 5, op: "commit", token })).toMatchObject({
			ok: false,
			error: { type: "state" },
		});
		expect(send(session, { id: 6, op: "rollback", token })).toMatchObject({ ok: true });
		expect(
			send(session, { id: 7, op: "query", sql: "INSERT INTO item VALUES ('after')", values: [] }),
		).toMatchObject({ ok: true, rowCount: 1 });
	});

	test("a lease whose read-only mode cannot be set or reset fails closed", () => {
		const file = database();
		let failOn: string | undefined;
		let quietOff = false;
		const session = ready(
			file,
			faulty({
				prepare: (sql, inner) => {
					if (sql === failOn) return new Error(`${sql} failed`);
					// Pretend to switch read-only mode on while leaving it off.
					if (sql === "PRAGMA query_only = ON" && quietOff) {
						inner.prepare("SELECT 1").run();
						return undefined;
					}
					return undefined;
				},
			}),
		);
		failOn = "PRAGMA query_only = ON";
		expect(send(session, { id: 1, op: "begin", token, mode: "lease" })).toMatchObject({
			ok: false,
			error: { type: "sql", message: "PRAGMA query_only = ON failed" },
		});
		failOn = "BEGIN DEFERRED";
		expect(send(session, { id: 2, op: "begin", token, mode: "lease" })).toMatchObject({
			ok: false,
			error: { type: "sql", message: "BEGIN DEFERRED failed" },
		});
		failOn = undefined;
		send(session, { id: 3, op: "begin", token, mode: "lease" });
		failOn = "PRAGMA query_only = OFF";
		expect(send(session, { id: 4, op: "rollback", token })).toMatchObject({
			ok: false,
			error: { type: "state" },
		});
		// Read-only mode stuck on: the next BEGIN cannot reset it either.
		failOn = "PRAGMA query_only = OFF";
		const stuck = ready(
			file,
			faulty({ prepare: (sql) => (sql === failOn ? new Error("x") : undefined) }),
		);
		failOn = "BEGIN DEFERRED";
		const reset = { value: "PRAGMA query_only = OFF" };
		const both = ready(
			file,
			faulty({
				prepare: (sql) =>
					sql === "BEGIN DEFERRED" || sql === reset.value ? new Error(`${sql} failed`) : undefined,
			}),
		);
		expect(send(both, { id: 1, op: "begin", token, mode: "lease" })).toMatchObject({
			ok: false,
			error: { type: "state" },
		});
		const onFails = ready(
			file,
			faulty({
				prepare: (sql) =>
					sql === "PRAGMA query_only = ON" || sql === "PRAGMA query_only = OFF"
						? new Error(`${sql} failed`)
						: undefined,
			}),
		);
		expect(send(onFails, { id: 1, op: "begin", token, mode: "lease" })).toMatchObject({
			ok: false,
			error: { type: "state" },
		});
		const snapshotAndReset = ready(
			file,
			faulty({
				prepare: (sql) =>
					sql.startsWith("SELECT 1 FROM main.sqlite_schema") || sql === "PRAGMA query_only = OFF"
						? new Error(`${sql} failed`)
						: undefined,
			}),
		);
		expect(send(snapshotAndReset, { id: 1, op: "begin", token, mode: "lease" })).toMatchObject({
			ok: false,
			error: { type: "state" },
		});
		quietOff = true;
		failOn = undefined;
		expect(send(session, { id: 5, op: "begin", token: otherToken, mode: "lease" })).toMatchObject({
			ok: false,
			error: { type: "state" },
		});
		expect(stuck).toBeDefined();
		const readFails = ready(
			file,
			faulty({
				prepare: (sql) => (sql === "PRAGMA query_only" ? new Error("read failed") : undefined),
			}),
		);
		expect(send(readFails, { id: 1, op: "begin", token, mode: "lease" })).toMatchObject({
			ok: false,
			error: { type: "state" },
		});
	});

	for (const fault of ["ended", "throws", "invalid"] as const)
		test(`FAULT INJECTION: stop before settings when snapshot state is ${fault}`, () => {
			const sent: string[] = [];
			let snapshot = false;
			let handle: QueryWorkerDatabase | undefined;
			const session = ready(
				database(),
				faulty({
					prepare(sql, db) {
						handle = db;
						if (snapshot) sent.push(sql);
						if (sql.startsWith("SELECT 1 FROM main.sqlite_schema")) snapshot = true;
					},
					state(open) {
						if (!snapshot) return open;
						if (fault === "throws") throw new Error("state unavailable");
						return fault === "ended" ? false : (null as unknown as boolean);
					},
				}),
			);
			const start = () => send(session, { id: 1, op: "begin", token, mode: "immediate" });
			try {
				if (fault === "ended")
					expect(start()).toMatchObject({
						ok: false,
						error: { type: "state" },
						inTransaction: false,
					});
				else expect(start).toThrow();
				expect(snapshot).toBe(true);
				expect(sent).toEqual([]);
			} finally {
				handle?.close();
			}
		});

	for (const open of [false, true])
		test(`FAULT INJECTION: preserve the first flag after a failed COMMIT (open=${open})`, () => {
			let committing = false;
			let reads = 0;
			const session = ready(
				database(),
				faulty({
					prepare(sql, db) {
						if (sql !== "COMMIT") return;
						if (!open) {
							const commit = db.prepare("COMMIT");
							try {
								commit.run();
							} finally {
								commit.finalize();
							}
						}
						committing = true;
						return new Error("commit failed");
					},
					state(actual) {
						return committing && ++reads > 1 ? !actual : actual;
					},
				}),
			);
			expect(send(session, { id: 1, op: "begin", token, mode: "immediate" }).ok).toBe(true);
			expect(send(session, { id: 2, op: "commit", token })).toMatchObject({
				ok: false,
				error: { type: "sql", message: "commit failed" },
				inTransaction: open,
			});
			committing = false;
			expect(reads).toBe(1);
			if (open) expect(send(session, { id: 3, op: "rollback", token }).ok).toBe(true);
			expect(send(session, { id: 4, op: "query", sql: "SELECT 1", values: [] }).ok).toBe(true);
		});

	for (const fault of ["replacement", "one bad flag"] as const)
		test(`FAULT INJECTION: unexpected open state after COMMIT (${fault}) requires reconciliation`, async () => {
			const file = database();
			const sent: string[] = [];
			let committing: QueryWorkerDatabase | undefined;
			const fake = fakeHost({
				Database: faulty({
					prepare(sql, inner) {
						sent.push(sql);
						if (sql === "COMMIT") committing = inner;
					},
					state(open) {
						if (!committing || open) return open;
						const db = committing;
						committing = undefined;
						if (fault === "one bad flag") return true;
						const replacement = db.prepare("BEGIN IMMEDIATE");
						try {
							replacement.run();
						} finally {
							replacement.finalize();
						}
						return db.inTransaction;
					},
				}),
			});
			const executor = createBunSqliteQueryExecutorWithHost(
				{ filename: file.filename, maxConnections: 1 },
				fake.host,
			);
			try {
				let attempts = 0;
				const error = await rejectionOf(
					withImmediateRetry(executor, async (tx) => {
						attempts++;
						await tx.query("INSERT INTO item VALUES ('saved')");
					}),
				);
				expect(error).toBeInstanceOf(SqliteCommitOutcomeUnknownError);
				expect(attempts).toBe(1);
				expect(sent.at(-1)).toBe("COMMIT");
				expect(fake.workers[0]?.terminated).toBe(true);
				expect(file.connect().query("SELECT v FROM item").all()).toEqual([{ v: "saved" }]);
				await executor.query("INSERT INTO item VALUES ('next')");
				expect(fake.workers[0]?.exited).toBe(true);
				expect(fake.workers).toHaveLength(2);
			} finally {
				await executor.close();
			}
		});

	test("a standalone BEGIN that slips past the parent reports the open state and refuses more work", () => {
		const file = database();
		let handle: QueryWorkerDatabase | undefined;
		const stuck = ready(
			file,
			faulty({
				prepare: (_sql, inner) => {
					handle = inner;
				},
			}),
		);
		try {
			expect(send(stuck, { id: 1, op: "query", sql: "BEGIN IMMEDIATE", values: [] })).toMatchObject(
				{
					ok: false,
					error: { type: "state" },
					inTransaction: true,
				},
			);
			// While a transaction is open on the connection, nothing runs outside it.
			expect(send(stuck, { id: 2, op: "query", sql: "SELECT 1", values: [] })).toMatchObject({
				ok: false,
				error: { type: "state" },
			});
			expect(send(stuck, { id: 3, op: "begin", token, mode: "deferred" })).toMatchObject({
				ok: false,
				error: { type: "state" },
			});
		} finally {
			handle?.close();
		}
		expect(file.connect().run("INSERT INTO item VALUES ('lock is free')").changes).toBe(1);
	});

	test("FAULT INJECTION: a standalone query that finds an unexpected transaction discards the worker without sending ROLLBACK", async () => {
		const file = database();
		const sent: string[] = [];
		const fake = fakeHost({
			Database: faulty({
				prepare(sql, inner) {
					sent.push(sql);
					if (sql !== "SELECT 7") return;
					for (const text of ["BEGIN IMMEDIATE", "INSERT INTO item VALUES ('injected')"]) {
						const statement = inner.prepare(text);
						try {
							statement.run();
						} finally {
							statement.finalize();
						}
					}
				},
			}),
		});
		const executor = createBunSqliteQueryExecutorWithHost(
			{ filename: file.filename, maxConnections: 1 },
			fake.host,
		);
		try {
			expect(await rejectionOf(executor.query("SELECT 7"))).toMatchObject({
				code: "QUERY_UNAVAILABLE",
			});
			expect(sent.at(-1)).toBe("SELECT 7");
			expect(fake.workers[0]?.terminated).toBe(true);
			// Only the replacement, after exit, can write on this slot.
			await executor.query("INSERT INTO item VALUES ('replacement')");
			expect(fake.workers[0]?.exited).toBe(true);
			expect(fake.workers).toHaveLength(2);
			expect(file.connect().query("SELECT v FROM item").all()).toEqual([{ v: "replacement" }]);
		} finally {
			await executor.close();
		}
	});

	test("reports SQL errors with their driver codes", () => {
		const session = ready(database());
		expect(send(session, { id: 1, op: "query", sql: "SELEC 1", values: [] })).toMatchObject({
			ok: false,
			error: { type: "sql", name: "SQLiteError", message: expect.stringContaining("syntax") },
			inTransaction: false,
		});
	});

	test("caps a response at 2 MiB and stops reading rows once the cap is passed", () => {
		const session = ready(database());
		const half = Math.floor(MAX_QUERY_IPC_BYTES / 2);
		expect(
			send(session, {
				id: 1,
				op: "query",
				sql: "SELECT printf('%.*c', ?, 'x') AS v",
				values: [MAX_QUERY_IPC_BYTES],
			}),
		).toEqual({ id: 1, ok: false, error: { type: "too_large" }, inTransaction: false });
		// Rows that fit one by one but not together.
		expect(
			send(session, {
				id: 2,
				op: "query",
				sql: "SELECT printf('%.*c', ?, 'x') AS v FROM (SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3)",
				values: [half],
			}),
		).toEqual({ id: 2, ok: false, error: { type: "too_large" }, inTransaction: false });
		// Rows within the cap whose envelope pushes the message over it.
		const rowBytes = MAX_QUERY_IPC_BYTES - 8;
		expect(
			send(session, {
				id: 3,
				op: "query",
				sql: "SELECT printf('%.*c', ?, 'x') AS v",
				values: [rowBytes - 6],
			}),
		).toEqual({ id: 3, ok: false, error: { type: "too_large" }, inTransaction: false });
		expect(
			send(session, {
				id: 4,
				op: "query",
				sql: "SELECT length(printf('%.*c', ?, 'x')) AS n",
				values: [half],
			}),
		).toEqual({ id: 4, ok: true, rowCount: 1, rows: [{ n: half }] });
		// Inside a transaction the overrun is reported and the transaction stays open.
		send(session, { id: 5, op: "begin", token, mode: "deferred" });
		expect(
			send(session, {
				id: 6,
				op: "tx-query",
				token,
				sql: "SELECT printf('%.*c', ?, 'x') AS v",
				values: [MAX_QUERY_IPC_BYTES],
			}),
		).toEqual({ id: 6, ok: false, error: { type: "too_large" }, inTransaction: true });
	});

	test("refuses requests that are malformed or over the cap without running them", () => {
		const file = database();
		const session = ready(file);
		const oversized = JSON.stringify({
			id: 1,
			op: "query",
			sql: "INSERT INTO item VALUES (?)",
			values: ["x".repeat(MAX_QUERY_IPC_BYTES)],
		});
		for (const raw of [oversized, "{", 7, JSON.stringify({ id: 1, op: "eval", code: "1" })]) {
			expect(JSON.parse(session.handle(raw))).toEqual({
				id: null,
				ok: false,
				error: { type: "protocol" },
				inTransaction: false,
			});
		}
		expect(file.connect().query("SELECT count(*) AS n FROM item").get()).toEqual({ n: 0 });
	});

	test("refuses rows whose columns change between rows", () => {
		const session = ready(
			database(),
			faulty({
				prepare: (sql, inner) => {
					if (sql !== "SELECT 'shifting'") return undefined;
					const real = inner.prepare(sql);
					return Object.assign(new Error("unused"), { real });
				},
			}),
		);
		// A statement whose iterator yields rows of two shapes.
		const shifting = function (filename: string, options: { readwrite: true; create: false }) {
			const inner = new BunDatabase(filename, options);
			return {
				get inTransaction() {
					return inner.inTransaction;
				},
				prepare(sql: string) {
					const statement = inner.prepare(sql);
					if (sql !== "SELECT 'shifting'") return statement;
					return {
						columnNames: ["a"],
						*iterate() {
							yield { a: 1 };
							yield { b: 2 };
						},
						run: () => ({ changes: 0 }),
						finalize: () => statement.finalize(),
					};
				},
				close: () => inner.close(),
			};
		} as unknown as QueryWorkerDatabaseConstructor;
		const shiftingSession = ready(database(), shifting);
		expect(
			send(shiftingSession, { id: 1, op: "query", sql: "SELECT 'shifting'", values: [] }),
		).toMatchObject({ ok: false, error: { type: "sql", name: "TypeError" } });
		expect(send(session, { id: 2, op: "query", sql: "SELECT 1 AS one", values: [] })).toMatchObject(
			{
				ok: true,
			},
		);
		const empty = function (filename: string, options: { readwrite: true; create: false }) {
			const inner = new BunDatabase(filename, options);
			return {
				get inTransaction() {
					return inner.inTransaction;
				},
				prepare(sql: string) {
					const statement = inner.prepare(sql);
					if (sql !== "PRAGMA encoding") return statement;
					return {
						columnNames: ["encoding"],
						*iterate() {},
						run: () => ({ changes: 0 }),
						finalize: () => statement.finalize(),
					};
				},
				close: () => inner.close(),
			};
		} as unknown as QueryWorkerDatabaseConstructor;
		expect(
			decodeWorkerReady(createQueryWorkerSession(empty, database().filename).readyMessage),
		).toEqual({
			type: "provision_failed",
			error: undefined,
		});
	});
});

describe("SQLite query worker wiring", () => {
	test("posts its readiness and answers each message on the parent port", () => {
		const file = database();
		const posted: string[] = [];
		let listener: ((message: unknown) => void) | undefined;
		runQueryWorker(
			{
				postMessage: (message) => posted.push(message),
				on: (_event, handler) => {
					listener = handler;
				},
			},
			{ filename: file.filename },
			BunDatabase,
		);
		expect(posted).toEqual(['{"type":"ready"}']);
		listener?.(encodeWorkerRequest({ id: 1, op: "query", sql: "SELECT 2 AS two", values: [] }));
		expect(decodeWorkerResponse(posted[1])).toEqual({
			id: 1,
			ok: true,
			rowCount: 1,
			rows: [{ two: 2 }],
		});
	});

	test("refuses to run outside a worker or without a filename", () => {
		expect(() => runQueryWorker(null, { filename: "/x.db" }, BunDatabase)).toThrow(
			"must run in a worker thread",
		);
		for (const data of [undefined, null, "x", { filename: 1 }]) {
			const posted: string[] = [];
			runQueryWorker(
				{ postMessage: (message) => posted.push(message), on: () => undefined },
				data,
				BunDatabase,
			);
			expect(decodeWorkerReady(posted[0])).toEqual({ type: "provision_failed", error: undefined });
		}
	});
});
