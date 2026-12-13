/**
 * Membership evidence (internal, increment 1A) on real PostgreSQL: typed read-back (bool, text and
 * varchar only, uuid IDs, nondeterministic collation, exact quoted names), one-statement reads in a
 * READ ONLY page transaction, and writes: refused below SERIALIZABLE, `FOR SHARE` on the membership
 * and user rows, lock waits observed through `pg_blocking_pids`, serialization failures (40001)
 * propagated to a fresh whole-transaction retry, and clean teardown after failures. Lossless text:
 * evidence is trusted only when its own statement reports UTF8 server and client encodings, so
 * `café` and `cafè` never collapse under a LATIN1 client; a session's changed client encoding is
 * restored on the same connection, or the connection is destroyed. Each run owns one fresh schema
 * and drops it. Runs only with `ROLEBOOK_POSTGRES_TEST_URL`.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import pg from "pg";
import type { QueryExecutor } from "../src/directory.js";
import {
	createMembershipEvidenceReader,
	type MembershipEvidence,
	type MembershipEvidenceReader,
} from "../src/membership-evidence.js";
import { resolveTables } from "../src/tables.js";
import { POSTGRES_URL } from "./pg.js";

const SCHEMA = `rbme_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const tables = resolveTables({ schema: SCHEMA });
const postgres = { tables, dialect: "postgres" as const };
const SERIALIZABLE = "BEGIN ISOLATION LEVEL SERIALIZABLE";

const membership = {
	mode: "membership-table",
	membership: {
		table: "workspace_member",
		tenant: "workspace_id",
		subject: "user_id",
		tenure: "tenure",
		eligibility: { column: "status", equals: "active" },
	},
	user: { incarnation: "incarnation", eligibility: { column: "banned", equals: false } },
} as const;

let pool: pg.Pool;

/**
 * Bounds of the private test pool, each inside the next: a lock wait is observed within
 * `OBSERVE_MS`; the server cancels any statement (a stuck lock wait included) after
 * `STATEMENT_TIMEOUT_MS`; the driver gives up on an answer after `QUERY_TIMEOUT_MS`, and a
 * connection whose answer it gave up on is destroyed, never reused; the teardown of a test's
 * sessions (pending work drained, rollback, encoding reset and check, however many sessions) ends
 * within `CLEANUP_MS`. Every test of this file runs under `TEST_MS` and each hook under `HOOK_MS`,
 * room for a timed-out statement and the teardown; a test with lock waits runs under
 * `RACE_TEST_MS`, room for two observations as well. Its own cleanup so always finishes before the
 * next test starts.
 */
const OBSERVE_MS = 2_000;
const STATEMENT_TIMEOUT_MS = 5_000;
const QUERY_TIMEOUT_MS = 7_000;
const CLEANUP_MS = 8_000;
const TEST_MS = 20_000;
const HOOK_MS = 20_000;
const RACE_TEST_MS = 30_000;
setDefaultTimeout(TEST_MS);

interface Session {
	readonly client: pg.PoolClient;
	readonly onError: (error: Error) => void;
	readonly executor: QueryExecutor;
	readonly calls: string[];
	readonly pid: number;
	/** Work started on this connection, each captured as settled; drained before release. */
	readonly pending: Set<Promise<unknown>>;
	/** Set once, as the connection is returned or destroyed: no statement runs on it afterwards. */
	released: boolean;
}

/** A dedicated connection: the executor is that client, so the caller owns the transaction. */
async function connect(): Promise<Session> {
	const client = await pool.connect();
	// A connection lost between queries reports on the client: recorded, never an unhandled event.
	const onError = () => {};
	client.on("error", onError);
	const calls: string[] = [];
	let session: Session | undefined;
	const executor: QueryExecutor = {
		async query(sql, values) {
			// A late continuation (a read's second statement) never reaches a released client.
			if (session === undefined || session.released)
				throw new Error("the session's connection was released");
			calls.push(sql);
			return (await client.query(sql, values as unknown[])) as never;
		},
	};
	try {
		const { rows } = await client.query("SELECT pg_catalog.pg_backend_pid() AS pid");
		session = {
			client,
			onError,
			executor,
			calls,
			pid: rows[0].pid as number,
			pending: new Set(),
			released: false,
		};
		return session;
	} catch (error) {
		client.release(true);
		throw error;
	}
}

type Outcome<T> = { readonly value: T } | { readonly error: unknown };

/** Register `work` as pending on `session`; its outcome is captured, so it never rejects. */
function track<T>(session: Session, work: Promise<T>): Promise<Outcome<T>> {
	const settled = work.then(
		(value) => ({ value }),
		(error: unknown) => ({ error }),
	);
	session.pending.add(settled);
	return settled;
}

/** Whether `work` settles within `ms`. */
async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), ms);
	});
	try {
		return await Promise.race([
			work.then(
				() => true,
				() => true,
			),
			expired,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Return the session's connection to the pool, or destroy it: once, whichever comes first. */
function release(session: Session, unusable: boolean): void {
	if (session.released) return;
	session.released = true;
	// A destroyed connection keeps its error listener: its interrupted work may still report.
	if (!unusable) session.client.off("error", session.onError);
	session.client.release(unusable);
}

/**
 * Drain the session's pending work, then roll back whatever it left open, restore its client
 * encoding and return it to the pool. A connection whose cleanup fails, is not back on UTF8 or is
 * unfinished once `expired` settles is destroyed instead, and nothing more runs on it. Never
 * throws, so never masks the test's own failure.
 */
async function finish(session: Session, expired: Promise<void>): Promise<void> {
	const cleanup = async () => {
		await Promise.allSettled(session.pending);
		for (const statement of ["ROLLBACK", "RESET client_encoding"]) {
			if (session.released) return false;
			await session.client.query(statement);
		}
		return !session.released && (await clientEncoding(session)) === "UTF8";
	};
	const healthy = await Promise.race([cleanup().catch(() => false), expired.then(() => false)]);
	release(session, !healthy);
}

/**
 * Open `count` sessions and run `body`; every session is then drained, rolled back and released,
 * or destroyed, within one `cleanup` ms budget for them all. Sessions without pending work go
 * first, together, so a writer's rollback releases any read waiting behind it; only then are the
 * waiting reads drained and released, together. `body`'s own failure is the one thrown.
 */
async function sessions<T>(
	count: number,
	body: (...opened: Session[]) => Promise<T>,
	cleanup = CLEANUP_MS,
): Promise<T> {
	const opened: Session[] = [];
	try {
		for (let index = 0; index < count; index++) opened.push(await connect());
		return await body(...opened);
	} finally {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const expired = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, cleanup);
		});
		const stage = (waiting: boolean) =>
			Promise.all(
				opened
					.filter((session) => session.pending.size > 0 === waiting)
					.map((session) => finish(session, expired)),
			);
		try {
			await stage(false);
			await stage(true);
		} finally {
			clearTimeout(timer);
		}
	}
}

/** Open transactions left by this run's own connections, other than the one asking. */
async function openTransactions(): Promise<number> {
	const { rows } = await pool.query(
		`SELECT count(*)::int AS open FROM pg_catalog.pg_stat_activity
		 WHERE application_name = $1 AND pid <> pg_catalog.pg_backend_pid()
		 AND state LIKE 'idle in transaction%'`,
		[SCHEMA],
	);
	return rows[0].open as number;
}

async function clientEncoding(session: Session): Promise<unknown> {
	const { rows } = await session.client.query(
		"SELECT pg_catalog.current_setting('client_encoding') AS encoding",
	);
	return rows[0]?.encoding;
}

async function sql(text: string): Promise<void> {
	await pool.query(text);
}

/** The error code a conflicting statement meets within a short lock timeout, else `undefined`. */
async function lockError(statement: string): Promise<string | undefined> {
	return sessions(1, async (other) => {
		await other.client.query("BEGIN");
		await other.client.query("SET LOCAL lock_timeout = '150ms'");
		try {
			await other.client.query(statement);
			return undefined;
		} catch (error) {
			return (error as { code?: string }).code;
		}
	});
}

/** One observation statement on the observer's own connection: is `holder` blocking `waiter`? */
type Observe = (client: pg.PoolClient, waiter: number, holder: number) => Promise<boolean>;

const observeBlocking: Observe = async (client, waiter, holder) => {
	const { rows } = await client.query(
		"SELECT $2::int = ANY (pg_catalog.pg_blocking_pids($1)) AS blocked",
		[waiter, holder],
	);
	return rows[0]?.blocked === true;
};

/** Failures of an observer checkout abandoned by its observation: none are expected. */
const lateCheckoutFailures: unknown[] = [];

/**
 * Wait until `waiter` is blocked behind `holder`, observed from an observer connection of its own
 * within `window` ms of one monotonic deadline. `pending` is the waiter's tracked work (`track`): if
 * it settles first it could never be observed blocked, so the wait fails at once with its outcome.
 *
 * The checkout, every observation statement and every pause race the read's settlement and the
 * deadline, so neither a slow pool nor a slow statement delays the failure; an answer that arrives
 * after either never counts, even before the deadline's timer has run. A checkout that completes
 * after the observation gave up is released at once; a connection whose statement was still running
 * (or failed) is destroyed, never returned to the pool. `now` and `observe` are test seams.
 */
async function blockedBehind(
	waiter: Session,
	holder: Session,
	pending: Promise<Outcome<unknown>>,
	{
		window = OBSERVE_MS,
		now = () => performance.now(),
		observe = observeBlocking,
	}: { window?: number; now?: () => number; observe?: Observe } = {},
): Promise<void> {
	const expires = now() + window;
	let stopped: { readonly settled: unknown } | { readonly expired: true } | undefined;
	let interrupt: (() => void) | undefined;
	const stop = (reason: NonNullable<typeof stopped>) => {
		stopped ??= reason;
		interrupt?.();
	};
	// One handler on the read and one timer, for the whole observation. Tracked work never rejects;
	// were it to, its error is the outcome.
	void pending.then(
		(outcome) => stop({ settled: outcome }),
		(error: unknown) => stop({ settled: { error } }),
	);
	const timer = setTimeout(() => stop({ expired: true }), window);
	/** `work`'s outcome, or `undefined` once the observation stopped first. */
	const step = <T>(work: Promise<T>) =>
		new Promise<Outcome<T> | undefined>((resolve) => {
			interrupt = () => resolve(undefined);
			if (stopped !== undefined) resolve(undefined);
			work.then(
				(value) => resolve({ value }),
				(error: unknown) => resolve({ error }),
			);
		});
	const halted = () =>
		stopped !== undefined && "settled" in stopped
			? new Error(
					`the read settled before it was observed blocked: ${Bun.inspect(stopped.settled)}`,
				)
			: new Error("the read was not observed blocked behind the writer");
	/** Throws once the read settled or the deadline passed, whether or not its timer has run. */
	const proceed = () => {
		if (stopped === undefined && now() >= expires) stopped = { expired: true };
		if (stopped !== undefined) throw halted();
	};
	const ignore = () => {};
	let client: pg.PoolClient | undefined;
	// The observer's connection is reusable only between completed statements.
	let reusable = true;
	let pause: ReturnType<typeof setTimeout> | undefined;
	const checkout = pool.connect();
	try {
		const acquired = await step(checkout);
		if (acquired === undefined) {
			checkout.then(
				(late) => late.release(),
				(error: unknown) => lateCheckoutFailures.push(error),
			);
			throw halted();
		}
		if ("error" in acquired) throw acquired.error;
		client = acquired.value;
		// Its statement's own failure is reported by the statement; the event must not crash the run.
		client.on("error", ignore);
		for (;;) {
			proceed();
			reusable = false;
			const observed = await step(observe(client, waiter.pid, holder.pid));
			if (observed === undefined) throw halted();
			if ("error" in observed) throw observed.error;
			reusable = true;
			// A positive that arrives after the deadline or after the read settled does not count.
			proceed();
			if (observed.value) return;
			await step(
				new Promise((resolve) => {
					pause = setTimeout(resolve, 5);
				}),
			);
			clearTimeout(pause);
		}
	} finally {
		clearTimeout(timer);
		clearTimeout(pause);
		interrupt = undefined;
		if (client !== undefined) {
			if (reusable) client.off("error", ignore);
			client.release(!reusable);
		}
	}
}

/** This run's advisory lock key: while a session holds it, a gated observation's statement waits. */
const GATE_KEY = Math.floor(Math.random() * 2 ** 31);

/** Hold the gate in `session`'s transaction; its rollback (the teardown's at the latest) opens it. */
async function closeGate(session: Session): Promise<void> {
	await session.client.query("BEGIN");
	await session.client.query("SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)", [GATE_KEY]);
}

/** A gated observation's backend, taken before its statement is sent, and the statement itself. */
interface Sent {
	readonly pid: number;
	readonly answer: Promise<unknown>;
}

interface Gated {
	readonly observe: Observe;
	/** Settles once the gated statement is sent; never if the observation ends before that. */
	readonly sent: Promise<Sent>;
}

/**
 * An observation whose statement takes the gate (shared) before it reports the blocking pids.
 * `startup` is its first statement, which reports the observer's backend as `pid`.
 */
function gated(startup = "SELECT pg_catalog.pg_backend_pid() AS pid"): Gated {
	let signal!: (sent: Sent) => void;
	const sent = new Promise<Sent>((resolve) => {
		signal = resolve;
	});
	const observe: Observe = async (client, waiter, holder) => {
		const { rows } = await client.query(startup);
		const pid = rows[0].pid as number;
		const answer = client.query(
			`WITH gate AS MATERIALIZED (SELECT pg_catalog.pg_advisory_xact_lock_shared($3::bigint))
			 SELECT $2::int = ANY (pg_catalog.pg_blocking_pids($1)) AS blocked FROM gate`,
			[waiter, holder, GATE_KEY],
		);
		signal({ pid, answer });
		return (await answer).rows[0]?.blocked === true;
	};
	return { observe, sent };
}

/**
 * The gated statement once it is sent. `observation` is the observation's tracked outcome: if it
 * ends first the statement can never be sent, so this fails at once with the observation's own
 * error, or, had it succeeded, with an explicit one, never by waiting on a signal that cannot come.
 */
async function whenSent(gate: Gated, observation: Promise<Outcome<void>>): Promise<Sent> {
	const first = await Promise.race([
		gate.sent.then((sent) => ({ sent })),
		observation.then((ended) => ({ ended })),
	]);
	if ("sent" in first) return first.sent;
	if ("error" in first.ended) throw first.ended.error;
	throw new Error("the gated observation succeeded before its statement was sent");
}

type Settled = Outcome<MembershipEvidence | undefined>;

/** Start a read tracked on its session, so a test failure never leaves it unhandled or undrained. */
function start(
	reader: MembershipEvidenceReader,
	session: Session,
	userId: string,
	purpose: "read" | "write" = "write",
): Promise<Settled> {
	return track(
		session,
		reader.readEvidence({ executor: session.executor, tenantId: "acme", userId, purpose }),
	);
}

function code(settled: Settled): string | undefined {
	return "error" in settled ? (settled.error as { code?: string }).code : undefined;
}

/** The read's refusal reason, or a failure when it settles any other way. */
async function refusal(read: Promise<MembershipEvidence | undefined>): Promise<string> {
	const error = await read.then(
		(value) => {
			throw new Error(`expected a refusal, got ${JSON.stringify(value)}`);
		},
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(ConsistencyUnavailableError);
	return (error as ConsistencyUnavailableError).reason;
}

/** An executor over `session` whose evidence rows `alter` rewrites, as a misreporting driver would. */
function altered(session: Session, alter: (row: Record<string, unknown>) => void): QueryExecutor {
	return {
		async query(text, values) {
			const result = (await session.executor.query(text, values)) as { rows: unknown[] };
			if (!text.includes("rb_server_encoding")) return result as never;
			return {
				...result,
				rows: result.rows.map((row) => {
					const copy = { ...(row as Record<string, unknown>) };
					alter(copy);
					return copy;
				}),
			} as never;
		},
	};
}

describe.skipIf(POSTGRES_URL === undefined)("PostgreSQL membership evidence", () => {
	beforeAll(async () => {
		pool = new pg.Pool({
			connectionString: POSTGRES_URL,
			max: 6,
			application_name: SCHEMA,
			connectionTimeoutMillis: STATEMENT_TIMEOUT_MS,
			statement_timeout: STATEMENT_TIMEOUT_MS,
			query_timeout: QUERY_TIMEOUT_MS,
		});
		await sql(`CREATE SCHEMA "${SCHEMA}"`);
		await sql(
			`CREATE TABLE "${SCHEMA}"."user" (id text NOT NULL, banned boolean, incarnation text, status text)`,
		);
		await sql(
			`CREATE TABLE "${SCHEMA}".workspace_member (workspace_id text, user_id text, tenure text, status text)`,
		);
	}, HOOK_MS);

	afterAll(async () => {
		if (pool === undefined) return;
		try {
			await sql(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
		} finally {
			await pool.end();
		}
		if (lateCheckoutFailures.length > 0)
			throw new AggregateError(lateCheckoutFailures, "an abandoned observer checkout failed");
	}, HOOK_MS);

	const reset = async () => {
		await sql(`TRUNCATE "${SCHEMA}"."user", "${SCHEMA}".workspace_member`);
		await sql(
			`INSERT INTO "${SCHEMA}"."user" (id, banned, incarnation) VALUES ('alice', false, 'u-1'), ('bob', true, 'u-1'), ('carol', NULL, 'u-1'), ('dave', false, 'u-1')`,
		);
		await sql(
			`INSERT INTO "${SCHEMA}".workspace_member VALUES ('acme', 'alice', 't-1', 'active'), ('acme', 'bob', 't-1', 'active'), ('acme', 'carol', 't-1', 'active')`,
		);
	};

	test("typed read-back in a READ ONLY transaction; a write read stays refused there", async () => {
		await reset();
		const reader = createMembershipEvidenceReader(membership, postgres);
		await sessions(1, async ({ client, executor, calls }) => {
			await client.query("BEGIN READ ONLY");
			const read = (userId: string) =>
				reader.readEvidence({ executor, tenantId: "acme", userId, purpose: "read" });
			expect(await read("alice")).toEqual({
				mode: "membership-table",
				tenantId: "acme",
				userId: "alice",
				membershipIncarnation: "t-1",
				userIncarnation: "u-1",
			});
			expect(await read("bob")).toBeUndefined();
			expect(await read("carol")).toBeUndefined();
			expect(calls.every((text) => !text.includes("FOR SHARE"))).toBe(true);
			expect(calls.every((text) => !text.includes("transaction_isolation"))).toBe(true);
			expect(calls[0]).toContain(
				`FROM "${SCHEMA}"."workspace_member" AS m CROSS JOIN "${SCHEMA}"."user" AS u`,
			);
			await client.query("COMMIT");
		});
		// A write read takes FOR SHARE, which a SERIALIZABLE READ ONLY transaction refuses.
		await sessions(1, async ({ client, executor }) => {
			await client.query(`${SERIALIZABLE} READ ONLY`);
			await expect(
				reader.readEvidence({ executor, tenantId: "acme", userId: "alice", purpose: "write" }),
			).rejects.toMatchObject({ code: "25006" });
		});
	});

	test("a write read is refused below SERIALIZABLE, before any data is read", async () => {
		await reset();
		const reader = createMembershipEvidenceReader(membership, postgres);
		for (const begin of [
			"BEGIN",
			"BEGIN ISOLATION LEVEL READ COMMITTED",
			"BEGIN ISOLATION LEVEL REPEATABLE READ",
			undefined,
		])
			await sessions(1, async ({ client, executor, calls }) => {
				if (begin !== undefined) await client.query(begin);
				const refusal = await reader
					.readEvidence({ executor, tenantId: "acme", userId: "alice", purpose: "write" })
					.then(
						() => undefined,
						(error: unknown) => error,
					);
				expect(refusal).toBeInstanceOf(ConsistencyUnavailableError);
				expect((refusal as ConsistencyUnavailableError).reason).toBe("unsupported_isolation");
				expect(calls).toHaveLength(1);
				expect(calls[0]).not.toContain("workspace_member");
				// Nothing was locked: the row can still be changed at once.
				expect(
					await lockError(
						`UPDATE "${SCHEMA}".workspace_member SET status = 'x' WHERE user_id = 'alice'`,
					),
				).toBeUndefined();
			});
		// The pool itself is not a transaction: a write through it is refused the same way.
		await expect(
			reader.readEvidence({ executor: pool, tenantId: "acme", userId: "alice", purpose: "write" }),
		).rejects.toBeInstanceOf(ConsistencyUnavailableError);
		// A non-locking read needs no particular isolation.
		expect(
			await reader.readEvidence({
				executor: pool,
				tenantId: "acme",
				userId: "alice",
				purpose: "read",
			}),
		).toMatchObject({ membershipIncarnation: "t-1" });
	});

	test("a write read share-locks both the membership and the user row until the transaction ends", async () => {
		await reset();
		const reader = createMembershipEvidenceReader(membership, postgres);
		const updateMember = `UPDATE "${SCHEMA}".workspace_member SET status = 'suspended' WHERE user_id = 'alice'`;
		const updateUser = `UPDATE "${SCHEMA}"."user" SET banned = true WHERE id = 'alice'`;
		await sessions(1, async ({ client, executor, calls }) => {
			await client.query(SERIALIZABLE);
			expect(
				await reader.readEvidence({
					executor,
					tenantId: "acme",
					userId: "alice",
					purpose: "write",
				}),
			).toMatchObject({ membershipIncarnation: "t-1" });
			expect(calls).toHaveLength(2);
			expect(calls[1]).toMatch(/FOR SHARE OF m, u$/);
			expect(await lockError(updateMember)).toBe("55P03");
			expect(await lockError(updateUser)).toBe("55P03");
			expect(await lockError(`DELETE FROM "${SCHEMA}"."user" WHERE id = 'alice'`)).toBe("55P03");
			// Other rows are not locked, and a share lock does not block another share lock.
			expect(
				await lockError(
					`UPDATE "${SCHEMA}".workspace_member SET status = 'x' WHERE user_id = 'bob'`,
				),
			).toBeUndefined();
			expect(
				await lockError(`SELECT 1 FROM "${SCHEMA}"."user" WHERE id = 'alice' FOR SHARE`),
			).toBeUndefined();
			// A row lock does not prevent inserting a duplicate: that needs a unique key.
			expect(
				await lockError(
					`INSERT INTO "${SCHEMA}".workspace_member VALUES ('acme', 'alice', 't-9', 'active')`,
				),
			).toBeUndefined();
			await client.query("COMMIT");
		});
		expect(await lockError(updateMember)).toBeUndefined();

		// A plain read takes no lock.
		await sessions(1, async ({ client, executor }) => {
			await client.query("BEGIN");
			const read = () =>
				reader.readEvidence({ executor, tenantId: "acme", userId: "bob", purpose: "read" });
			expect(await read()).toBeUndefined();
			await sql(`UPDATE "${SCHEMA}"."user" SET banned = false WHERE id = 'bob'`);
			expect(await read()).toMatchObject({ userId: "bob" });
			expect(
				await lockError(`UPDATE "${SCHEMA}"."user" SET banned = true WHERE id = 'bob'`),
			).toBeUndefined();
			await client.query("COMMIT");
		});
	});

	test(
		"a suspension the write read waited on fails it with 40001; a fresh retry admits nobody",
		async () => {
			await reset();
			const reader = createMembershipEvidenceReader(membership, postgres);
			await sessions(2, async (reading, writer) => {
				await writer.client.query("BEGIN");
				await writer.client.query(
					`UPDATE "${SCHEMA}".workspace_member SET status = 'suspended' WHERE user_id = 'alice'`,
				);
				await reading.client.query(SERIALIZABLE);
				const pending = start(reader, reading, "alice");
				await blockedBehind(reading, writer, pending);
				await writer.client.query("COMMIT");
				expect(code(await pending)).toBe("40001");
				await reading.client.query("ROLLBACK");
				// The owner retries the whole transaction: the new snapshot sees the suspension.
				await reading.client.query(SERIALIZABLE);
				expect(await start(reader, reading, "alice")).toEqual({ value: undefined });
				await reading.client.query("COMMIT");
			});
		},
		RACE_TEST_MS,
	);

	test(
		"a writer that rolls back releases the waiting write read with the original evidence",
		async () => {
			await reset();
			const reader = createMembershipEvidenceReader(membership, postgres);
			await sessions(2, async (reading, writer) => {
				await writer.client.query("BEGIN");
				await writer.client.query(`UPDATE "${SCHEMA}"."user" SET banned = true WHERE id = 'alice'`);
				await reading.client.query(SERIALIZABLE);
				const pending = start(reader, reading, "alice");
				await blockedBehind(reading, writer, pending);
				await writer.client.query("ROLLBACK");
				expect(await pending).toEqual({
					value: {
						mode: "membership-table",
						tenantId: "acme",
						userId: "alice",
						membershipIncarnation: "t-1",
						userIncarnation: "u-1",
					},
				});
				await reading.client.query("COMMIT");
			});
		},
		RACE_TEST_MS,
	);

	test(
		"the A,B to A,C swap: READ COMMITTED finds A alone, SERIALIZABLE fails and retries to nobody",
		async () => {
			const reader = createMembershipEvidenceReader(membership, postgres);
			const duplicates = async () => {
				await reset();
				await sql(
					`INSERT INTO "${SCHEMA}".workspace_member VALUES ('acme', 'dave', 't-a', 'active'), ('acme', 'dave', 't-b', 'active')`,
				);
			};
			const swap = async (writer: Session) => {
				await writer.client.query("BEGIN");
				await writer.client.query(
					`UPDATE "${SCHEMA}".workspace_member SET workspace_id = 'elsewhere' WHERE user_id = 'dave' AND tenure = 't-b'`,
				);
				await writer.client.query(
					`INSERT INTO "${SCHEMA}".workspace_member VALUES ('acme', 'dave', 't-c', 'active')`,
				);
			};
			const daveTenures = async () =>
				(
					await pool.query(
						`SELECT tenure FROM "${SCHEMA}".workspace_member WHERE workspace_id = 'acme' AND user_id = 'dave' ORDER BY tenure`,
					)
				).rows.map((row) => row.tenure);

			// Why READ COMMITTED is refused: the same locking statement re-checks only the rows of its
			// snapshot, so it returns A alone although two rows match both before and after.
			await duplicates();
			const locking = await sessions(1, async (probe) => {
				await probe.client.query(SERIALIZABLE);
				await reader.readEvidence({
					executor: probe.executor,
					tenantId: "acme",
					userId: "dave",
					purpose: "write",
				});
				return probe.calls[1] as string;
			});
			await sessions(2, async (reading, writer) => {
				await swap(writer);
				await reading.client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
				// Tracked like any read: drained before its connection is released, whatever happens.
				const pending = track(reading, reading.client.query(locking, ["acme", "dave", "dave"]));
				await blockedBehind(reading, writer, pending);
				await writer.client.query("COMMIT");
				const answer = await pending;
				expect("value" in answer && answer.value.rows.map((row) => row.m_tenure)).toEqual(["t-a"]);
			});
			expect(await daveTenures()).toEqual(["t-a", "t-c"]);

			// The reader requires SERIALIZABLE: the swap fails it, and the retry sees A and C.
			await duplicates();
			expect(await daveTenures()).toEqual(["t-a", "t-b"]);
			await sessions(2, async (reading, writer) => {
				await swap(writer);
				await reading.client.query(SERIALIZABLE);
				const pending = start(reader, reading, "dave");
				await blockedBehind(reading, writer, pending);
				await writer.client.query("COMMIT");
				expect(code(await pending)).toBe("40001");
				await reading.client.query("ROLLBACK");
				await reading.client.query(SERIALIZABLE);
				expect(await start(reader, reading, "dave")).toEqual({ value: undefined });
				await reading.client.query("COMMIT");
			});
			expect(await daveTenures()).toEqual(["t-a", "t-c"]);
		},
		RACE_TEST_MS,
	);

	test("single mode share-locks the user row only; a foreign tenant reads nothing", async () => {
		await reset();
		const reader = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } },
			postgres,
		);
		await sessions(1, async ({ client, executor, calls }) => {
			// The pinned tenant is refused before any statement, even the isolation check.
			expect(
				await reader.readEvidence({
					executor,
					tenantId: "beta",
					userId: "alice",
					purpose: "write",
				}),
			).toBeUndefined();
			expect(calls).toHaveLength(0);
			await client.query(SERIALIZABLE);
			expect(
				await reader.readEvidence({
					executor,
					tenantId: "acme",
					userId: "alice",
					purpose: "write",
				}),
			).toEqual({ mode: "single", tenantId: "acme", userId: "alice", userIncarnation: "u-1" });
			expect(calls).toHaveLength(2);
			expect(calls[1]).toMatch(/FOR SHARE OF u$/);
			expect(calls[1]).not.toContain("workspace_member");
			expect(
				await lockError(`UPDATE "${SCHEMA}"."user" SET incarnation = 'u-2' WHERE id = 'alice'`),
			).toBe("55P03");
			expect(
				await reader.readEvidence({
					executor,
					tenantId: "beta",
					userId: "alice",
					purpose: "write",
				}),
			).toBeUndefined();
			expect(calls).toHaveLength(2);
			await client.query("COMMIT");
		});
	});

	test("only bool booleans and text or varchar values are trusted", async () => {
		await sql(
			`CREATE TABLE "${SCHEMA}".typed_user (id text NOT NULL, flag_json jsonb, flag_bool boolean, status_json jsonb, status_varchar varchar(20), status_char char(8), inc_int integer, inc_uuid uuid, inc_varchar varchar(20))`,
		);
		await sql(`INSERT INTO "${SCHEMA}".typed_user VALUES
			('alice', 'false', false, '"active"', 'active', 'active', 7, '0b6c2a7e-6f4d-4c8e-9f1a-2d3b4c5d6e7f', 'v-1')`);
		const typed = {
			tables: resolveTables({ schema: SCHEMA, user: "typed_user" }),
			dialect: "postgres" as const,
		};
		const read = (user: object) =>
			createMembershipEvidenceReader(
				{ mode: "single", tenantId: "acme", user },
				typed,
			).readEvidence({
				executor: pool,
				tenantId: "acme",
				userId: "alice",
				purpose: "read",
			});
		expect(await read({ eligibility: { column: "flag_bool", equals: false } })).toMatchObject({
			userId: "alice",
		});
		// jsonb false and jsonb "active" decode to the right JavaScript values, but are not bool or text.
		expect(await read({ eligibility: { column: "flag_json", equals: false } })).toBeUndefined();
		expect(
			await read({ eligibility: { column: "status_json", equals: "active" } }),
		).toBeUndefined();
		expect(
			await read({ eligibility: { column: "status_varchar", equals: "active" } }),
		).toMatchObject({
			userId: "alice",
		});
		// char(n) is neither text nor varchar: its padding semantics are not exact text.
		expect(
			await read({ eligibility: { column: "status_char", equals: "active" } }),
		).toBeUndefined();
		expect(await read({ incarnation: "inc_varchar" })).toMatchObject({ userIncarnation: "v-1" });
		for (const incarnation of ["inc_int", "inc_uuid", "flag_bool", "status_json"])
			expect(await read({ incarnation })).toBeUndefined();

		// The membership path: an integer tenure and a jsonb status are refused; a wrongly typed
		// duplicate still counts as a candidate.
		await sql(
			`CREATE TABLE "${SCHEMA}".typed_member (workspace_id text, user_id text, tenure_int integer, tenure text, status jsonb, status_text text)`,
		);
		await sql(
			`INSERT INTO "${SCHEMA}".typed_member VALUES ('acme', 'alice', 1, 't-1', '"active"', 'active')`,
		);
		const member = (extra: object) =>
			createMembershipEvidenceReader(
				{
					mode: "membership-table",
					membership: {
						table: "typed_member",
						tenant: "workspace_id",
						subject: "user_id",
						tenure: "tenure",
						...extra,
					},
				},
				typed,
			).readEvidence({ executor: pool, tenantId: "acme", userId: "alice", purpose: "read" });
		expect(
			await member({ eligibility: { column: "status_text", equals: "active" } }),
		).toMatchObject({
			membershipIncarnation: "t-1",
		});
		expect(await member({ eligibility: { column: "status", equals: "active" } })).toBeUndefined();
		expect(await member({ tenure: "tenure_int" })).toBeUndefined();
		await sql(
			`INSERT INTO "${SCHEMA}".typed_member VALUES ('acme', 'alice', 2, 't-2', 'null', NULL)`,
		);
		expect(
			await member({ eligibility: { column: "status_text", equals: "active" } }),
		).toBeUndefined();
	});

	test("an empty eligibility string matches exactly the empty text, on both rows", async () => {
		await reset();
		await sql(`UPDATE "${SCHEMA}"."user" SET status = '' WHERE id IN ('alice', 'bob')`);
		await sql(`UPDATE "${SCHEMA}"."user" SET status = ' ' WHERE id = 'carol'`);
		await sql(
			`UPDATE "${SCHEMA}".workspace_member SET status = '' WHERE user_id IN ('alice', 'carol')`,
		);
		await sql(`UPDATE "${SCHEMA}".workspace_member SET status = NULL WHERE user_id = 'bob'`);
		const reader = createMembershipEvidenceReader(
			{
				mode: "membership-table",
				membership: { ...membership.membership, eligibility: { column: "status", equals: "" } },
				user: { eligibility: { column: "status", equals: "" } },
			},
			postgres,
		);
		const read = (userId: string) =>
			reader.readEvidence({ executor: pool, tenantId: "acme", userId, purpose: "read" });
		expect(await read("alice")).toMatchObject({ membershipIncarnation: "t-1" });
		// bob's membership status is NULL; carol's user status is a space.
		expect(await read("bob")).toBeUndefined();
		expect(await read("carol")).toBeUndefined();
	});

	test("quoted names are exact: id and ID, user and User are different", async () => {
		await sql(`CREATE TABLE "${SCHEMA}"."User" (id text, "ID" text, status text)`);
		await sql(`INSERT INTO "${SCHEMA}"."User" VALUES ('alice', 'upper-id', 'active')`);
		await reset();
		const userTables = resolveTables({ schema: SCHEMA, user: "User" });
		const single = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme", user: { incarnation: "ID" } },
			{ tables: userTables, dialect: "postgres" },
		);
		expect(
			await single.readEvidence({
				executor: pool,
				tenantId: "acme",
				userId: "alice",
				purpose: "read",
			}),
		).toMatchObject({ userIncarnation: "upper-id" });
		// A membership table "User" beside the Better Auth table "user".
		const reader = createMembershipEvidenceReader(
			{
				mode: "membership-table",
				membership: { table: "User", tenant: "status", subject: "id", tenure: "ID" },
			},
			postgres,
		);
		expect(
			await reader.readEvidence({
				executor: pool,
				tenantId: "active",
				userId: "alice",
				purpose: "read",
			}),
		).toMatchObject({ tenantId: "active", membershipIncarnation: "upper-id", userId: "alice" });
	});

	test("uuid IDs: a match by type conversion is not an exact ID", async () => {
		await sql(`CREATE TABLE "${SCHEMA}".uuid_user (id uuid PRIMARY KEY)`);
		const id = "0b6c2a7e-6f4d-4c8e-9f1a-2d3b4c5d6e7f";
		await sql(`INSERT INTO "${SCHEMA}".uuid_user VALUES ('${id}')`);
		const reader = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme" },
			{ tables: resolveTables({ schema: SCHEMA, user: "uuid_user" }), dialect: "postgres" },
		);
		const read = (userId: string) =>
			reader.readEvidence({ executor: pool, tenantId: "acme", userId, purpose: "read" });
		expect(await read(id)).toMatchObject({ userId: id });
		expect(await read(id.toUpperCase())).toBeUndefined();
		expect(await read(`{${id}}`)).toBeUndefined();
		// Not a uuid at all: PostgreSQL's error propagates.
		await expect(read("alice")).rejects.toMatchObject({ code: "22P02" });
	});

	test("a nondeterministic collation match on another row is ambiguous", async () => {
		try {
			await sql(
				`CREATE COLLATION "${SCHEMA}".ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
			);
		} catch {
			console.warn("ICU nondeterministic collations unavailable: collation case skipped");
			return;
		}
		await sql(
			`CREATE TABLE "${SCHEMA}".ci_member (workspace_id text COLLATE "${SCHEMA}".ci, user_id text, tenure text, status text)`,
		);
		await reset();
		await sql(`INSERT INTO "${SCHEMA}".ci_member VALUES ('ACME', 'alice', 't-1', 'disabled')`);
		const reader = createMembershipEvidenceReader(
			{ ...membership, membership: { ...membership.membership, table: "ci_member" } },
			postgres,
		);
		const read = () =>
			reader.readEvidence({ executor: pool, tenantId: "acme", userId: "alice", purpose: "read" });
		expect(await read()).toBeUndefined();
		await sql(`INSERT INTO "${SCHEMA}".ci_member VALUES ('acme', 'alice', 't-2', 'active')`);
		expect(await read()).toBeUndefined();
		await sql(`DELETE FROM "${SCHEMA}".ci_member WHERE tenure = 't-1'`);
		expect(await read()).toMatchObject({ membershipIncarnation: "t-2" });
	});

	test("an unknown column is PostgreSQL's error, not a literal", async () => {
		await reset();
		const reader = createMembershipEvidenceReader(
			{ ...membership, membership: { ...membership.membership, tenure: "missing" } },
			postgres,
		);
		await expect(
			reader.readEvidence({ executor: pool, tenantId: "acme", userId: "alice", purpose: "read" }),
		).rejects.toMatchObject({ code: "42703" });
	});

	test("a failed transaction is rolled back, a broken connection destroyed, and the pool stays usable", async () => {
		await reset();
		const broken = createMembershipEvidenceReader(
			{ ...membership, membership: { ...membership.membership, tenure: "missing" } },
			postgres,
		);
		const reader = createMembershipEvidenceReader(membership, postgres);
		// A failing write read aborts the caller's transaction; the helper rolls it back.
		const failure = await sessions(1, async ({ client, executor }) => {
			await client.query(SERIALIZABLE);
			const error = await broken
				.readEvidence({ executor, tenantId: "acme", userId: "alice", purpose: "write" })
				.then(
					() => undefined,
					(caught: unknown) => caught,
				);
			// The transaction is aborted: every further statement fails until it is rolled back.
			await expect(client.query("SELECT 1")).rejects.toMatchObject({ code: "25P02" });
			return error;
		});
		expect(failure).toMatchObject({ code: "42703" });
		// A connection whose server process is gone cannot roll back: it is destroyed, not reused.
		const before = pool.totalCount;
		let killed: number | undefined;
		await expect(
			sessions(1, async (doomed) => {
				killed = doomed.pid;
				await doomed.client.query(SERIALIZABLE);
				await pool.query("SELECT pg_catalog.pg_terminate_backend($1)", [doomed.pid]);
				await reader.readEvidence({
					executor: doomed.executor,
					tenantId: "acme",
					userId: "alice",
					purpose: "write",
				});
			}),
		).rejects.toThrow();
		expect(pool.totalCount).toBeLessThanOrEqual(before);
		// Fresh sessions work, and no connection of this pool is left inside a transaction.
		await sessions(1, async ({ client, executor, pid }) => {
			expect(pid).not.toBe(killed);
			await client.query(SERIALIZABLE);
			expect(
				await reader.readEvidence({
					executor,
					tenantId: "acme",
					userId: "alice",
					purpose: "write",
				}),
			).toMatchObject({ membershipIncarnation: "t-1" });
			await client.query("COMMIT");
		});
		expect(await openTransactions()).toBe(0);
	});

	test("café and cafè stay distinct only on UTF8: a LATIN1 client is refused, then restored on the same connection", async () => {
		await reset();
		const single = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } },
			postgres,
		);
		const table = createMembershipEvidenceReader(membership, postgres);
		await sql(
			`INSERT INTO "${SCHEMA}".workspace_member VALUES ('acme', 'dave', 't-a', 'active'), ('acme', 'dave', 't-b', 'active')`,
		);
		await sql(
			`INSERT INTO "${SCHEMA}"."user" (id, banned, incarnation) VALUES ('erin', false, 'u-1'), ('erin', false, 'u-2')`,
		);
		await sessions(1, async (session) => {
			const { client, executor, calls, pid } = session;
			/** Single mode, then membership-table mode, one after the other on this connection. */
			const both = async (userId: string, purpose: "read" | "write") => {
				const settled: Settled[] = [];
				for (const reader of [single, table])
					settled.push(await start(reader, session, userId, purpose));
				return settled;
			};
			const refused = async (purpose: "read" | "write") => {
				for (const settled of await both("alice", purpose)) {
					expect("error" in settled && settled.error).toBeInstanceOf(ConsistencyUnavailableError);
					expect("error" in settled && (settled.error as ConsistencyUnavailableError).reason).toBe(
						"dependency_unavailable",
					);
				}
			};
			const raw = async () =>
				(await client.query(`SELECT incarnation FROM "${SCHEMA}"."user" WHERE id = 'alice'`))
					.rows[0]?.incarnation;
			for (const value of ["café", "cafè"]) {
				// Two separate committed updates: the same tenure and incarnation column, two valid values.
				await sql(`UPDATE "${SCHEMA}"."user" SET incarnation = '${value}' WHERE id = 'alice'`);
				await sql(
					`UPDATE "${SCHEMA}".workspace_member SET tenure = '${value}' WHERE user_id = 'alice'`,
				);
				const expected: MembershipEvidence[] = [
					{ mode: "single", tenantId: "acme", userId: "alice", userIncarnation: value },
					{
						mode: "membership-table",
						tenantId: "acme",
						userId: "alice",
						membershipIncarnation: value,
						userIncarnation: value,
					},
				];
				// UTF8: plain reads and SERIALIZABLE writes in both modes return the exact value.
				expect(await clientEncoding(session)).toBe("UTF8");
				expect(await raw()).toBe(value);
				expect(await both("alice", "read")).toEqual(expected.map((value) => ({ value })));
				await client.query(SERIALIZABLE);
				expect(await both("alice", "write")).toEqual(expected.map((value) => ({ value })));
				await client.query("COMMIT");

				// A LATIN1 client: the driver decodes both values as the same caf\uFFFD.
				calls.length = 0;
				await client.query("SET client_encoding TO 'LATIN1'");
				expect(await raw()).toBe("caf\uFFFD");
				await refused("read");
				// No candidate and duplicate candidates are still no evidence, whatever the encoding.
				const plain = (reader: MembershipEvidenceReader, userId: string) =>
					reader.readEvidence({ executor, tenantId: "acme", userId, purpose: "read" });
				expect(await plain(single, "zoe")).toBeUndefined();
				expect(await plain(table, "zoe")).toBeUndefined();
				// dave has two membership rows, erin two user rows.
				expect(await plain(table, "dave")).toBeUndefined();
				expect(await plain(single, "erin")).toBeUndefined();
				// One statement per plain read, each projecting both encodings with its rows.
				expect(calls).toHaveLength(6);
				for (const text of calls) {
					expect(text).toContain(
						"pg_catalog.current_setting('server_encoding') AS rb_server_encoding",
					);
					expect(text).toContain(
						"pg_catalog.pg_client_encoding()::pg_catalog.text AS rb_client_encoding",
					);
				}
				calls.length = 0;
				await client.query(SERIALIZABLE);
				await refused("write");
				// The isolation check, then the one locking statement, per write: no extra query.
				expect(calls).toHaveLength(4);
				expect(calls[1]).toContain("rb_client_encoding");
				expect(calls[1]).toMatch(/FOR SHARE OF u$/);
				expect(calls[3]).toMatch(/FOR SHARE OF m, u$/);
				await client.query("ROLLBACK");

				// Restored on the same connection, the exact value reads again.
				await client.query("RESET client_encoding");
				expect(await clientEncoding(session)).toBe("UTF8");
				expect((await client.query("SELECT pg_catalog.pg_backend_pid() AS pid")).rows[0]?.pid).toBe(
					pid,
				);
				expect(await both("alice", "read")).toEqual(expected.map((value) => ({ value })));
			}

			// A transaction-local LATIN1 client is undone by the rollback.
			await client.query(SERIALIZABLE);
			await client.query("SET LOCAL client_encoding TO 'LATIN1'");
			await refused("write");
			await client.query("ROLLBACK");
			expect(await clientEncoding(session)).toBe("UTF8");
			expect(await both("alice", "read")).toMatchObject([
				{ value: { userIncarnation: "cafè" } },
				{ value: { membershipIncarnation: "cafè" } },
			]);

			// Left on LATIN1, the session is restored (or destroyed) by the teardown.
			await client.query("SET client_encoding TO 'LATIN1'");
		});
		// No pooled connection is left on LATIN1: every one the pool can hand out reads UTF8.
		await sessions(6, async (...opened) => {
			for (const session of opened) expect(await clientEncoding(session)).toBe("UTF8");
		});
	});

	test("a UTF8 client set as UNICODE is UTF8: the canonical pg_client_encoding(), not the setting's spelling", async () => {
		await reset();
		await sql(`UPDATE "${SCHEMA}"."user" SET incarnation = 'café' WHERE id = 'alice'`);
		await sql(`UPDATE "${SCHEMA}".workspace_member SET tenure = 'cafè' WHERE user_id = 'alice'`);
		const single = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } },
			postgres,
		);
		const table = createMembershipEvidenceReader(membership, postgres);
		const expected: Settled[] = [
			{ value: { mode: "single", tenantId: "acme", userId: "alice", userIncarnation: "café" } },
			{
				value: {
					mode: "membership-table",
					tenantId: "acme",
					userId: "alice",
					membershipIncarnation: "cafè",
					userIncarnation: "café",
				},
			},
		];
		await sessions(1, async (session) => {
			const { client } = session;
			for (const spelling of ["UNICODE", "unicode", "utf-8"]) {
				await client.query(`SET client_encoding TO '${spelling}'`);
				const { rows } = await client.query(
					`SELECT pg_catalog.current_setting('client_encoding') AS setting,
						pg_catalog.pg_client_encoding()::pg_catalog.text AS canonical`,
				);
				// The setting echoes an uppercase alias as it was spelled; the function never does.
				if (spelling === "UNICODE") expect(rows[0]?.setting).toBe("UNICODE");
				expect(rows[0]?.canonical).toBe("UTF8");
				const settled: Settled[] = [];
				for (const reader of [single, table])
					settled.push(await start(reader, session, "alice", "read"));
				await client.query(SERIALIZABLE);
				for (const reader of [single, table])
					settled.push(await start(reader, session, "alice", "write"));
				await client.query("COMMIT");
				expect(settled).toEqual([...expected, ...expected]);
				await client.query("RESET client_encoding");
			}
		});
	});

	test("a LATIN1 client cannot satisfy text eligibility through the replacement character", async () => {
		await reset();
		await sql(`UPDATE "${SCHEMA}"."user" SET status = 'café' WHERE id = 'alice'`);
		await sql(`UPDATE "${SCHEMA}".workspace_member SET status = 'café' WHERE user_id = 'alice'`);
		const replacement = "caf\uFFFD";
		const readers = (equals: string) => [
			createMembershipEvidenceReader(
				{ mode: "single", tenantId: "acme", user: { eligibility: { column: "status", equals } } },
				postgres,
			),
			createMembershipEvidenceReader(
				{
					mode: "membership-table",
					membership: { ...membership.membership, eligibility: { column: "status", equals } },
					user: { eligibility: { column: "status", equals } },
				},
				postgres,
			),
		];
		await sessions(1, async (session) => {
			const { client, executor } = session;
			const read = (reader: MembershipEvidenceReader, purpose: "read" | "write") =>
				reader.readEvidence({ executor, tenantId: "acme", userId: "alice", purpose });
			// UTF8: only the exact stored value is eligible.
			for (const reader of readers("café"))
				expect(await read(reader, "read")).toMatchObject({ userId: "alice" });
			for (const reader of readers(replacement)) expect(await read(reader, "read")).toBeUndefined();
			// LATIN1: the driver now decodes the status as the configured value itself...
			await client.query("SET client_encoding TO 'LATIN1'");
			const { rows } = await client.query(
				`SELECT status FROM "${SCHEMA}"."user" WHERE id = 'alice'`,
			);
			expect(rows[0]?.status).toBe(replacement);
			// ...so the read is refused before any value is compared, on both paths.
			for (const reader of readers(replacement)) {
				expect(await refusal(read(reader, "read"))).toBe("dependency_unavailable");
				await client.query(SERIALIZABLE);
				expect(await refusal(read(reader, "write"))).toBe("dependency_unavailable");
				await client.query("ROLLBACK");
			}
		});
	});

	test(
		"a failed observation while a read is really blocked: the writer is released first, the read drained, the error kept",
		async () => {
			await reset();
			const reader = createMembershipEvidenceReader(membership, postgres);
			let pending: Promise<Settled> | undefined;
			let drained = false;
			const failure = await sessions(3, async (reading, bystander, writer) => {
				await writer.client.query("BEGIN");
				await writer.client.query(`UPDATE "${SCHEMA}"."user" SET banned = true WHERE id = 'alice'`);
				await reading.client.query(SERIALIZABLE);
				pending = start(reader, reading, "alice");
				void pending.then(() => {
					drained = true;
				});
				await blockedBehind(reading, writer, pending);
				// Observed behind the wrong session, in a short window: the observation fails while the
				// read is still waiting on the writer.
				await blockedBehind(reading, bystander, pending, { window: 50 });
			}).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect((failure as Error).message).toBe(
				"the read was not observed blocked behind the writer",
			);
			// Settled before the teardown returned, with the original evidence: the writer's rollback
			// came first, and the read finished on its own still-held connection.
			expect(drained).toBe(true);
			expect(await pending).toEqual({
				value: {
					mode: "membership-table",
					tenantId: "acme",
					userId: "alice",
					membershipIncarnation: "t-1",
					userIncarnation: "u-1",
				},
			});
			// At once usable: TRUNCATE (an ACCESS EXCLUSIVE lock) succeeds and no transaction is left open.
			await reset();
			expect(await openTransactions()).toBe(0);
		},
		RACE_TEST_MS,
	);

	test(
		"a read that settles without ever waiting fails the observation at once",
		async () => {
			await reset();
			const reader = createMembershipEvidenceReader(membership, postgres);
			const failure = await sessions(2, async (reading, writer) => {
				// The writer locks another row: alice's read never waits.
				await writer.client.query("BEGIN");
				await writer.client.query(`UPDATE "${SCHEMA}"."user" SET banned = true WHERE id = 'bob'`);
				await reading.client.query(SERIALIZABLE);
				const pending = start(reader, reading, "alice");
				// A window far beyond this test's own deadline: only the early settlement ends it in time.
				await blockedBehind(reading, writer, pending, { window: 10 * RACE_TEST_MS });
			}).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect((failure as Error).message).toMatch(
				/^the read settled before it was observed blocked: .*membershipIncarnation/s,
			);
			await reset();
			expect(await openTransactions()).toBe(0);
		},
		RACE_TEST_MS,
	);

	test(
		"a positive answer that arrives after the observation's deadline does not count",
		async () => {
			await reset();
			const reader = createMembershipEvidenceReader(membership, postgres);
			await sessions(2, async (reading, writer) => {
				await writer.client.query("BEGIN");
				await writer.client.query(`UPDATE "${SCHEMA}"."user" SET banned = true WHERE id = 'alice'`);
				await reading.client.query(SERIALIZABLE);
				const pending = start(reader, reading, "alice");
				await blockedBehind(reading, writer, pending);
				// The clock passes the deadline while the true answer is on its way, before any timer
				// could run: the answer is stale.
				let clock = 0;
				let answered: boolean | undefined;
				const failure = await blockedBehind(reading, writer, pending, {
					window: 10 * RACE_TEST_MS,
					now: () => clock,
					observe: async (client, waiter, holder) => {
						answered = await observeBlocking(client, waiter, holder);
						clock = 10 * RACE_TEST_MS;
						return answered;
					},
				}).then(
					() => undefined,
					(error: unknown) => error,
				);
				expect(answered).toBe(true);
				expect((failure as Error).message).toBe(
					"the read was not observed blocked behind the writer",
				);
				// The read is still blocked, and observed so again at once.
				await blockedBehind(reading, writer, pending);
			});
			await reset();
			expect(await openTransactions()).toBe(0);
		},
		RACE_TEST_MS,
	);

	test(
		"an observation statement still running when the read settles or the deadline passes is discarded with its connection",
		async () => {
			const reader = createMembershipEvidenceReader(membership, postgres);
			for (const ending of ["settlement", "deadline"] as const) {
				await reset();
				let observer: Sent | undefined;
				const failure = await sessions(3, async (reading, writer, gate) => {
					await closeGate(gate);
					await writer.client.query("BEGIN");
					await writer.client.query(
						`UPDATE "${SCHEMA}"."user" SET banned = true WHERE id = 'alice'`,
					);
					await reading.client.query(SERIALIZABLE);
					const pending = start(reader, reading, "alice");
					const observing = gated();
					// Settlement: a window far beyond this test's deadline, so only the read ends it.
					// Tracked on the read's session: the teardown drains it whatever happens next.
					const observation = track(
						reading,
						blockedBehind(reading, writer, pending, {
							window: ending === "settlement" ? 10 * RACE_TEST_MS : OBSERVE_MS,
							observe: observing.observe,
						}),
					);
					// The gate is closed: the statement cannot answer until the teardown opens it.
					observer = await whenSent(observing, observation);
					if (ending === "settlement") {
						await writer.client.query("ROLLBACK");
						expect(await pending).toMatchObject({ value: { membershipIncarnation: "t-1" } });
					}
					const ended = await observation;
					return "error" in ended ? ended.error : undefined;
				});
				expect((failure as Error).message).toMatch(
					ending === "settlement"
						? /^the read settled before it was observed blocked: .*membershipIncarnation/s
						: /^the read was not observed blocked behind the writer$/,
				);
				// The teardown opened the gate: the abandoned statement settles, its answer unused.
				expect(await within((observer as NonNullable<typeof observer>).answer, CLEANUP_MS)).toBe(
					true,
				);
				// Its connection was destroyed, not returned: the pool never hands it out again.
				await sessions(6, async (...opened) => {
					for (const session of opened) expect(session.pid).not.toBe(observer?.pid);
				});
				await reset();
				expect(await openTransactions()).toBe(0);
			}
		},
		2 * RACE_TEST_MS,
	);

	test(
		"an observer checkout still waiting when the read settles or the deadline passes is released when it arrives",
		async () => {
			const reader = createMembershipEvidenceReader(membership, postgres);
			for (const ending of ["settlement", "deadline"] as const) {
				await reset();
				const failure = await sessions(6, async (reading, writer) => {
					await writer.client.query("BEGIN");
					await writer.client.query(
						`UPDATE "${SCHEMA}"."user" SET banned = true WHERE id = 'alice'`,
					);
					await reading.client.query(SERIALIZABLE);
					const pending = start(reader, reading, "alice");
					const observation = blockedBehind(reading, writer, pending, {
						window: ending === "settlement" ? 10 * RACE_TEST_MS : 100,
					}).then(
						() => undefined,
						(error: unknown) => error,
					);
					// Every connection of the pool is checked out: the observer's checkout waits.
					expect(pool.waitingCount).toBe(1);
					if (ending === "settlement") await writer.client.query("ROLLBACK");
					const failure = await observation;
					// Abandoned, still queued.
					expect(pool.waitingCount).toBe(1);
					return failure;
				});
				expect((failure as Error).message).toMatch(
					ending === "settlement"
						? /^the read settled before it was observed blocked: .*membershipIncarnation/s
						: /^the read was not observed blocked behind the writer$/,
				);
				// The teardown's first release reached the abandoned checkout, which released it at once.
				expect(pool.waitingCount).toBe(0);
				expect(lateCheckoutFailures).toEqual([]);
				await sessions(6, async (...opened) => {
					expect(new Set(opened.map((session) => session.pid)).size).toBe(6);
				});
				await reset();
				expect(await openTransactions()).toBe(0);
			}
		},
		2 * RACE_TEST_MS,
	);

	test(
		"a gated observation that ends before its statement is sent fails at once with its own outcome",
		async () => {
			const reader = createMembershipEvidenceReader(membership, postgres);
			for (const ending of ["before observe", "startup", "success"] as const) {
				await reset();
				const failure = await sessions(3, async (reading, writer, gate) => {
					await closeGate(gate);
					await writer.client.query("BEGIN");
					await writer.client.query(
						`UPDATE "${SCHEMA}"."user" SET banned = true WHERE id = 'alice'`,
					);
					await reading.client.query(SERIALIZABLE);
					const pending = start(reader, reading, "alice");
					await blockedBehind(reading, writer, pending);
					// Before observe: the observation sees a settled read and never calls observe. Startup:
					// the observer's first statement fails on the server (22012). Success: an observation
					// that never sends a gated statement answers that the read is blocked.
					const observing = gated(ending === "startup" ? "SELECT (1 / 0)::int AS pid" : undefined);
					const observation = track(
						reading,
						blockedBehind(
							reading,
							writer,
							ending === "before observe" ? Promise.resolve({ value: undefined }) : pending,
							{
								window: 10 * RACE_TEST_MS,
								observe: ending === "success" ? observeBlocking : observing.observe,
							},
						),
					);
					await whenSent(observing, observation);
				}).then(
					() => undefined,
					(error: unknown) => error,
				);
				if (ending === "startup") expect(failure).toMatchObject({ code: "22012" });
				else
					expect((failure as Error).message).toMatch(
						ending === "before observe"
							? /^the read settled before it was observed blocked: /
							: /^the gated observation succeeded before its statement was sent$/,
					);
				// At once usable: TRUNCATE succeeds and no transaction is left open.
				await reset();
				expect(await openTransactions()).toBe(0);
			}
		},
		RACE_TEST_MS,
	);

	test("the teardown cleans up six sessions together within one budget: a stalled one is destroyed, the rest reused, the test's own failure kept", async () => {
		await reset();
		const own = new Error("the test's own failure");
		let pids: number[] = [];
		const waits: Promise<Outcome<unknown>>[] = [];
		const failure = await sessions(
			6,
			async (holder, ...others) => {
				pids = [holder, ...others].map((session) => session.pid);
				const stalled = others.pop() as Session;
				// Four connections whose cleanup waits on the gate, held by the first opened (the last
				// one a serial teardown would reach): their rollbacks finish only beside the holder's.
				await closeGate(holder);
				for (const { client } of others)
					waits.push(
						client
							.query("SELECT pg_catalog.pg_advisory_xact_lock_shared($1::bigint)", [GATE_KEY])
							.then(
								(value) => ({ value }),
								(error: unknown) => ({ error }),
							),
					);
				// Tracked work that outlasts the whole budget: drained last, never in time.
				void track(stalled, stalled.client.query("SELECT pg_catalog.pg_sleep(3600)"));
				throw own;
			},
			OBSERVE_MS,
		).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBe(own);
		for (const wait of await Promise.all(waits)) expect(wait).toHaveProperty("value");
		// The stalled connection was destroyed; the five others are back in the pool.
		expect(pool.totalCount).toBe(5);
		expect(pool.idleCount).toBe(5);
		// Its server process, still sleeping, ends too.
		await pool.query("SELECT pg_catalog.pg_terminate_backend($1, $2)", [pids[5], CLEANUP_MS]);
		const { rows } = await pool.query(
			"SELECT count(*)::int AS left FROM pg_catalog.pg_stat_activity WHERE pid = $1",
			[pids[5]],
		);
		expect(rows[0].left).toBe(0);
		// At once usable with six connections: the five healthy ones again, and one new.
		await sessions(6, async (...opened) => {
			const again = opened.map((session) => session.pid);
			expect(new Set(again).size).toBe(6);
			for (const pid of pids.slice(0, 5)) expect(again).toContain(pid);
			expect(again).not.toContain(pids[5]);
		});
		await reset();
		expect(await openTransactions()).toBe(0);
	});

	test("missing or unexpected server or client encoding metadata on a candidate row is refused", async () => {
		await reset();
		const single = createMembershipEvidenceReader(
			{ mode: "single", tenantId: "acme", user: { incarnation: "incarnation" } },
			postgres,
		);
		const table = createMembershipEvidenceReader(membership, postgres);
		const wrong: readonly ((value: unknown) => unknown)[] = [
			() => undefined,
			() => null,
			() => "SQL_ASCII",
			() => "LATIN1",
			() => "utf8",
			() => "UTF-8",
			() => " UTF8",
			() => ["UTF8"],
		];
		for (const column of ["rb_server_encoding", "rb_client_encoding"] as const)
			for (const [index, replace] of wrong.entries())
				await sessions(1, async (session) => {
					const executor = altered(session, (row) => {
						// The other column stays exactly as the server reported it (UTF8).
						expect(
							row[column === "rb_server_encoding" ? "rb_client_encoding" : "rb_server_encoding"],
						).toBe("UTF8");
						if (index === 0) delete row[column];
						else row[column] = replace(row[column]);
					});
					for (const reader of [single, table]) {
						const read = (userId: string, purpose: "read" | "write") =>
							reader.readEvidence({ executor, tenantId: "acme", userId, purpose });
						expect(await refusal(read("alice", "read"))).toBe("dependency_unavailable");
						// No candidate is still no evidence.
						expect(await read("zoe", "read")).toBeUndefined();
						await session.client.query(SERIALIZABLE);
						expect(await refusal(read("alice", "write"))).toBe("dependency_unavailable");
						await session.client.query("ROLLBACK");
					}
					// Plain: one statement each; write: the isolation check and one statement each.
					expect(session.calls).toHaveLength(8);
				});
		// The same executor wrapper with the metadata untouched admits: only the encodings decide.
		await sessions(1, async (session) => {
			const executor = altered(session, () => {});
			await session.client.query(SERIALIZABLE);
			expect(
				await table.readEvidence({ executor, tenantId: "acme", userId: "alice", purpose: "write" }),
			).toEqual({
				mode: "membership-table",
				tenantId: "acme",
				userId: "alice",
				membershipIncarnation: "t-1",
				userIncarnation: "u-1",
			});
			await session.client.query("COMMIT");
		});
	});
});
