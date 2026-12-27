import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
	createPgExecutor,
	openPgReadPageLease,
	type PgPoolConnection,
	READ_PAGE_BOUNDS_SQL,
} from "../src/pg-executor.js";
import type { SqlValue } from "../src/sql.js";

interface Deferred {
	promise: Promise<void>;
	resolve(): void;
}
const deferred = (): Deferred => {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
};

function fixture(
	options: {
		connectGate?: Promise<void>;
		connectError?: Error;
		hold?: (sql: string) => Promise<void> | undefined;
		fail?: (sql: string) => Error | undefined;
		isolation?: string;
		readOnly?: string;
		commitCommand?: string;
		events?: EventEmitter;
		releaseThrows?: boolean;
		onOnly?: boolean;
		removeListenerThrows?: boolean;
		remainingMs?: () => number;
	} = {},
) {
	const statements: { sql: string; values: unknown[] | undefined }[] = [];
	const released: (Error | boolean | undefined)[] = [];
	let remaining = 1_500.7;
	const client: PgPoolConnection = {
		...(options.events
			? options.onOnly
				? { on: options.events.on.bind(options.events) }
				: {
						on: options.events.on.bind(options.events),
						removeListener: options.removeListenerThrows
							? () => {
									throw new Error("removeListener failed");
								}
							: options.events.removeListener.bind(options.events),
					}
			: {}),
		async query(sql, values) {
			statements.push({ sql, values });
			await options.hold?.(sql);
			const failure = options.fail?.(sql);
			if (failure) throw failure;
			if (sql === "SHOW transaction_isolation")
				return {
					rows: [{ transaction_isolation: options.isolation ?? "serializable" }],
					rowCount: 1,
				};
			if (sql === "SHOW transaction_read_only")
				return { rows: [{ transaction_read_only: options.readOnly ?? "on" }], rowCount: 1 };
			if (sql === "COMMIT")
				return { rows: [], rowCount: null, command: options.commitCommand ?? "COMMIT" };
			return { rows: [{ value: 1 }], rowCount: 1 };
		},
		release(error) {
			released.push(error);
			if (options.releaseThrows) throw new Error("release failed");
		},
	};
	let connects = 0;
	const executor = createPgExecutor({
		async connect() {
			connects += 1;
			if (options.connectGate) await options.connectGate;
			if (options.connectError) throw options.connectError;
			return client;
		},
	});
	const lease = openPgReadPageLease(executor, {
		remainingMs: options.remainingMs ?? (() => remaining),
	});
	if (!lease) throw new Error("lease");
	return {
		lease,
		statements,
		sql: () => statements.map((entry) => entry.sql),
		released,
		connects: () => connects,
		setRemaining(value: number) {
			remaining = value;
		},
	};
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Whether the lease settles once everything already queued has run. */
const settles = (lease: { readonly settled: Promise<void> }) =>
	Promise.race([lease.settled.then(() => true), tick().then(() => false)]);

describe("named-query read-page lease", () => {
	test("only an original checked executor offers a lease", () => {
		expect(
			openPgReadPageLease(
				{
					query: async () => ({ rows: [], rowCount: 0 }),
					transaction: async () => undefined as never,
				},
				{ remainingMs: () => 1_000 },
			),
		).toBeUndefined();
	});

	test("a page opens READ ONLY SERIALIZABLE, bounds every statement by the remaining whole milliseconds, and commits clean", async () => {
		const f = fixture();
		const tx = await f.lease.begin();
		f.setRemaining(42.9);
		await tx.query("SELECT $1::int AS v", [1]);
		await f.lease.commit();
		await f.lease.settled;
		expect(f.sql()).toEqual([
			"BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY",
			READ_PAGE_BOUNDS_SQL,
			"SHOW transaction_isolation",
			READ_PAGE_BOUNDS_SQL,
			"SHOW transaction_read_only",
			READ_PAGE_BOUNDS_SQL,
			"SELECT $1::int AS v",
			READ_PAGE_BOUNDS_SQL,
			"COMMIT",
		]);
		expect(f.statements[1]?.values).toEqual(["1500ms"]);
		expect(f.statements[5]?.values).toEqual(["42ms"]);
		expect(f.released).toEqual([undefined]);
		await expect(tx.transaction({ isolationLevel: "serializable" }, async () => 1)).rejects.toThrow(
			"Nested transactions are unsupported",
		);
		await expect(tx.query("SELECT 2")).rejects.toThrow("The read page has ended");
	});

	test("an expired page never sends a zero timeout: it stops, rolls back and discards", async () => {
		const f = fixture();
		const tx = await f.lease.begin();
		f.setRemaining(0.9);
		await expect(tx.query("SELECT 1")).rejects.toThrow("The read page has ended");
		await f.lease.settled;
		expect(f.sql().at(-1)).toBe("ROLLBACK");
		expect(f.statements.some((entry) => entry.values?.[0] === "0ms")).toBe(false);
		expect(f.released).toEqual([true]);
	});

	test("an expired budget never acquires a connection", async () => {
		const f = fixture();
		f.setRemaining(0);
		await expect(f.lease.begin()).rejects.toThrow();
		await f.lease.settled;
		expect(f.connects()).toBe(0);
		await expect(f.lease.begin()).rejects.toThrow();
	});

	test("a late connection is discarded without BEGIN", async () => {
		const gate = deferred();
		const f = fixture({ connectGate: gate.promise });
		const begun = f.lease.begin();
		await tick();
		f.lease.abort();
		f.lease.abort();
		gate.resolve();
		await expect(begun).rejects.toThrow();
		await f.lease.settled;
		expect(f.sql()).toEqual([]);
		expect(f.released).toEqual([true]);
	});

	test("a connection arriving after the monotonic budget elapses is discarded without BEGIN even before abort", async () => {
		const gate = deferred();
		const f = fixture({ connectGate: gate.promise });
		const begun = f.lease.begin();
		await tick();
		f.setRemaining(0);
		gate.resolve();
		await expect(begun).rejects.toThrow("The read page has ended");
		await f.lease.settled;
		expect(f.sql()).toEqual([]);
		expect(f.released).toEqual([true]);
	});

	test("a failed acquisition settles the lease", async () => {
		const f = fixture({ connectError: new Error("pool exhausted") });
		await expect(f.lease.begin()).rejects.toThrow("pool exhausted");
		await f.lease.settled;
		expect(f.released).toEqual([]);
	});

	test("abort before begin settles at once and refuses begin", async () => {
		const f = fixture();
		f.lease.abort();
		await f.lease.settled;
		await expect(f.lease.begin()).rejects.toThrow();
		expect(f.connects()).toBe(0);
	});

	test("abort while a statement is outstanding rolls back only after it settles", async () => {
		const hold = deferred();
		const f = fixture({ hold: (sql) => (sql === "SELECT slow" ? hold.promise : undefined) });
		const tx = await f.lease.begin();
		const slow = tx.query("SELECT slow");
		await tick();
		f.lease.abort();
		await tick();
		expect(f.sql()).not.toContain("ROLLBACK");
		await expect(tx.query("SELECT other")).rejects.toThrow();
		hold.resolve();
		await slow;
		await f.lease.settled;
		expect(f.sql().at(-1)).toBe("ROLLBACK");
		expect(f.released).toEqual([true]);
	});

	test("abort during the bounds statement never sends the statement", async () => {
		const hold = deferred();
		const f = fixture({
			hold: (sql) =>
				sql === READ_PAGE_BOUNDS_SQL && f.sql().length > 5 ? hold.promise : undefined,
		});
		const tx = await f.lease.begin();
		const pending = tx.query("SELECT never");
		await tick();
		f.lease.abort();
		hold.resolve();
		await expect(pending).rejects.toThrow("The read page has ended");
		await f.lease.settled;
		expect(f.sql()).not.toContain("SELECT never");
		expect(f.sql().at(-1)).toBe("ROLLBACK");
	});

	test("statements are strictly sequential", async () => {
		const hold = deferred();
		const f = fixture({ hold: (sql) => (sql === "SELECT a" ? hold.promise : undefined) });
		const tx = await f.lease.begin();
		const first = tx.query("SELECT a");
		await expect(tx.query("SELECT b")).rejects.toThrow("Read page statements must be sequential");
		hold.resolve();
		await first;
	});

	test("a failing statement is sticky; the lease rolls back and discards", async () => {
		const failure = Object.assign(new Error("serialization"), { code: "40001" });
		const f = fixture({ fail: (sql) => (sql === "SELECT bad" ? failure : undefined) });
		const tx = await f.lease.begin();
		await expect(tx.query("SELECT bad")).rejects.toBe(failure);
		await f.lease.settled;
		expect(f.sql().at(-1)).toBe("ROLLBACK");
		expect(f.released).toEqual([true]);
		await expect(f.lease.commit()).rejects.toThrow();
	});

	test("a ROLLBACK that fails still discards the connection", async () => {
		const f = fixture({ fail: (sql) => (sql === "ROLLBACK" ? new Error("gone") : undefined) });
		await f.lease.begin();
		f.lease.abort();
		await f.lease.settled;
		expect(f.released).toEqual([true]);
	});

	test("a failing BEGIN discards without ROLLBACK", async () => {
		const f = fixture({
			fail: (sql) => (sql.startsWith("BEGIN") ? new Error("refused") : undefined),
		});
		await expect(f.lease.begin()).rejects.toThrow("refused");
		await f.lease.settled;
		expect(f.sql()).not.toContain("ROLLBACK");
		expect(f.released).toEqual([true]);
	});

	describe("abort while BEGIN is outstanding", () => {
		const isBegin = (sql: string) => sql.startsWith("BEGIN");

		test("a BEGIN that then succeeds is rolled back, then the connection discarded", async () => {
			const hold = deferred();
			const f = fixture({ hold: (sql) => (isBegin(sql) ? hold.promise : undefined) });
			const begun = f.lease.begin().then(
				() => "opened",
				(error: unknown) => error,
			);
			await tick();
			expect(f.sql()).toEqual(["BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY"]);
			f.lease.abort();
			await tick();
			// Never a ROLLBACK concurrent with the outstanding BEGIN.
			expect(f.sql()).toEqual(["BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY"]);
			expect(f.released).toEqual([]);
			hold.resolve();
			expect(await begun).toBeInstanceOf(Error);
			await f.lease.settled;
			expect(f.sql()).toEqual(["BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY", "ROLLBACK"]);
			expect(f.released).toEqual([true]);
		});

		test("a BEGIN that then fails is discarded without ROLLBACK", async () => {
			const hold = deferred();
			const f = fixture({
				hold: (sql) => (isBegin(sql) ? hold.promise : undefined),
				fail: (sql) => (isBegin(sql) ? new Error("refused") : undefined),
			});
			const begun = f.lease.begin().then(
				() => "opened",
				(error: unknown) => error,
			);
			await tick();
			f.lease.abort();
			hold.resolve();
			expect(await begun).toBeInstanceOf(Error);
			await f.lease.settled;
			expect(f.sql()).toEqual(["BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY"]);
			expect(f.released).toEqual([true]);
		});

		test("a connection that arrives after the abort gets no BEGIN and no ROLLBACK", async () => {
			const gate = deferred();
			const f = fixture({ connectGate: gate.promise });
			const begun = f.lease.begin().then(
				() => "opened",
				(error: unknown) => error,
			);
			await tick();
			f.lease.abort();
			gate.resolve();
			expect(await begun).toBeInstanceOf(Error);
			await f.lease.settled;
			expect(f.sql()).toEqual([]);
			expect(f.released).toEqual([true]);
		});
	});

	test("isolation or read-only verification failure is refused", async () => {
		for (const options of [{ isolation: "read committed" }, { readOnly: "off" }]) {
			const f = fixture(options);
			await expect(f.lease.begin()).rejects.toThrow("unsupported_isolation");
			await f.lease.settled;
			expect(f.sql().at(-1)).toBe("ROLLBACK");
			expect(f.released).toEqual([true]);
		}
	});

	test("a COMMIT the server answers with ROLLBACK is a failure and discards", async () => {
		const f = fixture({ commitCommand: "ROLLBACK" });
		await f.lease.begin();
		await expect(f.lease.commit()).rejects.toThrow();
		await f.lease.settled;
		expect(f.released).toEqual([true]);
	});

	test("abort while COMMIT is outstanding leaves the connection to cleanup", async () => {
		const hold = deferred();
		const f = fixture({ hold: (sql) => (sql === "COMMIT" ? hold.promise : undefined) });
		await f.lease.begin();
		const committing = f.lease.commit();
		await tick();
		await tick();
		f.lease.abort();
		hold.resolve();
		await expect(committing).rejects.toThrow("The read page has ended");
		await f.lease.settled;
		expect(f.released).toEqual([true]);
	});

	test("a driver error event is sticky and the connection is discarded without ROLLBACK", async () => {
		const events = new EventEmitter();
		const f = fixture({ events });
		const tx = await f.lease.begin();
		expect(events.listenerCount("error")).toBe(1);
		const failure = new Error("terminated");
		events.emit("error", failure);
		await expect(tx.query("SELECT 1")).rejects.toThrow();
		await f.lease.settled;
		expect(f.sql()).not.toContain("ROLLBACK");
		expect(f.released).toEqual([true]);
		expect(events.listenerCount("error")).toBe(0);
	});

	test("an incomplete event interface is refused and the connection discarded", async () => {
		const f = fixture({ events: new EventEmitter(), onOnly: true });
		await expect(f.lease.begin()).rejects.toThrow(
			"Driver error events require both on and removeListener",
		);
		await f.lease.settled;
		expect(f.released).toEqual([true]);
	});

	test("a release that throws still settles the lease", async () => {
		const f = fixture({ releaseThrows: true });
		await f.lease.begin();
		await f.lease.commit();
		await f.lease.settled;
		expect(f.released).toEqual([undefined]);
	});

	test("a release that throws keeps the error of a failed page and still settles", async () => {
		const failure = new Error("statement failed");
		const f = fixture({
			releaseThrows: true,
			fail: (sql) => (sql === "BAD" ? failure : undefined),
		});
		const tx = await f.lease.begin();
		await expect(tx.query("BAD")).rejects.toBe(failure);
		expect(await settles(f.lease)).toBe(true);
		expect(f.sql().at(-1)).toBe("ROLLBACK");
		expect(f.released).toEqual([true]);
	});

	test("a budget that throws after the connection arrives discards it without BEGIN", async () => {
		const failure = new Error("clock failed");
		let reads = 0;
		const f = fixture({
			remainingMs: () => {
				reads += 1;
				if (reads > 1) throw failure;
				return 1_000;
			},
		});
		await expect(f.lease.begin()).rejects.toBe(failure);
		f.lease.abort();
		f.lease.abort();
		expect(await settles(f.lease)).toBe(true);
		expect(reads).toBe(2);
		expect(f.connects()).toBe(1);
		expect(f.sql()).toEqual([]);
		expect(f.released).toEqual([true]);
	});

	test("an abort from inside the post-connect budget check discards the connection", async () => {
		let reads = 0;
		const f = fixture({
			remainingMs: () => {
				reads += 1;
				if (reads > 1) f.lease.abort();
				return 1_000;
			},
		});
		await expect(f.lease.begin()).rejects.toThrow("The read page has ended");
		expect(await settles(f.lease)).toBe(true);
		expect(f.sql()).toEqual([]);
		expect(f.released).toEqual([true]);
	});

	test("a driver error raised while the observer is attached discards the connection", async () => {
		const failure = new Error("terminated");
		const events = new EventEmitter();
		events.on("newListener", (_event, listener) => listener(failure));
		const f = fixture({ events });
		await expect(f.lease.begin()).rejects.toBe(failure);
		expect(await settles(f.lease)).toBe(true);
		expect(f.sql()).toEqual([]);
		expect(f.released).toEqual([true]);
		expect(events.listenerCount("error")).toBe(0);
	});

	const failure = new Error("parameter read failed");
	const unreadable: [string, () => SqlValue][] = [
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
	for (const [name, parameter] of unreadable) {
		test(`${name} ends the page even when caught`, async () => {
			const f = fixture();
			const tx = await f.lease.begin();
			const before = f.sql();
			const seen = await tx.query("BAD", [parameter()]).catch((reason: unknown) => reason);
			expect(seen).toBe(failure);
			await expect(tx.query("LATER")).rejects.toThrow("The read page has ended");
			await expect(f.lease.commit()).rejects.toThrow("The read page has ended");
			expect(await settles(f.lease)).toBe(true);
			expect(f.sql()).toEqual([...before, "ROLLBACK"]);
			expect(f.released).toEqual([true]);
		});
	}

	test("a page sends the parameters as they were when the query was called", async () => {
		const f = fixture();
		const tx = await f.lease.begin();
		const list = ["first", "second"];
		const date = new Date(1_000);
		const values: SqlValue[] = ["original", list, date];
		const pending = tx.query("SELECT snapshot", values);
		values[0] = "changed";
		values.push("added");
		list[1] = "changed";
		date.setTime(2_000);
		await pending;
		expect(f.statements.at(-1)).toEqual({
			sql: "SELECT snapshot",
			values: ["original", ["first", "second"], new Date(1_000)],
		});
		await f.lease.commit();
		expect(f.released).toEqual([undefined]);
	});

	test("a parameter that aborts the lease while it is read sends nothing but one ROLLBACK", async () => {
		const f = fixture();
		const tx = await f.lease.begin();
		const before = f.sql();
		let duringRead: string[] | undefined;
		const parameter = Object.defineProperty(["first", "second"], 1, {
			enumerable: true,
			get() {
				f.lease.abort();
				duringRead = f.sql();
				return "second";
			},
		});
		await expect(tx.query("NEVER", [parameter])).rejects.toThrow("The read page has ended");
		f.lease.abort();
		expect(await settles(f.lease)).toBe(true);
		// The abort itself starts no cleanup: that waits for the query to end.
		expect(duringRead).toEqual(before);
		expect(f.sql()).toEqual([...before, "ROLLBACK"]);
		expect(f.released).toEqual([true]);
	});

	test("an ended page refuses a query without reading its parameters", async () => {
		const f = fixture();
		const tx = await f.lease.begin();
		await f.lease.commit();
		await expect(tx.query("LATE", [unreadable[1]?.[1]() ?? null])).rejects.toThrow(
			"The read page has ended",
		);
	});

	describe("a budget read after BEGIN", () => {
		/** Runs `react` inside the third budget read, the first one after BEGIN. */
		const onThirdRead = (react: () => void) => {
			let reads = 0;
			return () => {
				reads += 1;
				if (reads === 3) react();
				return 1_000;
			};
		};
		const BEGIN = "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY";

		test("that aborts the lease sends nothing but one ROLLBACK", async () => {
			const f = fixture({ remainingMs: onThirdRead(() => f.lease.abort()) });
			await expect(f.lease.begin()).rejects.toThrow("The read page has ended");
			expect(await settles(f.lease)).toBe(true);
			expect(f.sql()).toEqual([BEGIN, "ROLLBACK"]);
			expect(f.released).toEqual([true]);
		});

		test("that raises a driver error sends nothing more and discards once", async () => {
			const events = new EventEmitter();
			const terminated = new Error("terminated");
			const f = fixture({
				events,
				remainingMs: onThirdRead(() => events.emit("error", terminated)),
			});
			await expect(f.lease.begin()).rejects.toBe(terminated);
			expect(await settles(f.lease)).toBe(true);
			// The server session is gone, so there is nothing to roll back on it.
			expect(f.sql()).toEqual([BEGIN]);
			expect(f.released).toEqual([true]);
			expect(events.listenerCount("error")).toBe(0);
		});
	});

	describe("a removeListener that throws", () => {
		const throwing = () => ({ events: new EventEmitter(), removeListenerThrows: true });

		test("does not fail a committed page, whose connection is destroyed", async () => {
			const f = fixture(throwing());
			await f.lease.begin();
			await f.lease.commit();
			expect(await settles(f.lease)).toBe(true);
			expect(f.sql().at(-1)).toBe("COMMIT");
			expect(f.released).toEqual([true]);
		});

		test("does not strand an aborted page", async () => {
			const f = fixture(throwing());
			await f.lease.begin();
			f.lease.abort();
			f.lease.abort();
			expect(await settles(f.lease)).toBe(true);
			expect(f.sql().at(-1)).toBe("ROLLBACK");
			expect(f.released).toEqual([true]);
		});

		test("does not strand a page aborted during an outstanding query", async () => {
			const hold = deferred();
			const f = fixture({
				...throwing(),
				hold: (sql) => (sql === "SELECT slow" ? hold.promise : undefined),
			});
			const tx = await f.lease.begin();
			const slow = tx.query("SELECT slow");
			await tick();
			f.lease.abort();
			await tick();
			expect(f.sql()).not.toContain("ROLLBACK");
			expect(f.released).toEqual([]);
			hold.resolve();
			await slow;
			expect(await settles(f.lease)).toBe(true);
			expect(f.sql().at(-1)).toBe("ROLLBACK");
			expect(f.released).toEqual([true]);
		});
	});
});
