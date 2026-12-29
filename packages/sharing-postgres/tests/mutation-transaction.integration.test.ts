import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mutationTransactionAdapter } from "@rolebook/sharing/internal/transaction-runtime";
import { Client, Pool } from "pg";
import { registerPostgresMutationTransactions } from "../src/mutation-transaction.js";
import {
	createPgExecutor,
	openPgBoundedMutationTransaction,
	openPgBoundTransaction,
	provenServerVersion,
} from "../src/pg-executor.js";
import type { PostgresAdapterContext } from "../src/statements.js";
import { commitWhileWorkWaits } from "./membership-lock-race.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;

const budget = (ms: number) => {
	const end = performance.now() + ms;
	return { remainingMs: () => end - performance.now() };
};
// The limit must fall inside a statement. Between two, the driver has no query to give the server's
// 25P04 to, and the next statement fails without a code. So the limits below end 100 ms into one.
const SHORT_STATEMENT = "SELECT pg_sleep(0.2)";
/** A budget whose client-side clock stops at `hold()`: after it, only the server can end the work. */
const serverOnlyBudget = (ms: number) => {
	const running = budget(ms);
	let held: number | undefined;
	return {
		remainingMs: () => held ?? running.remainingMs(),
		hold() {
			held = running.remainingMs();
		},
	};
};

suite("bounded mutation transactions on a real PostgreSQL server", () => {
	const schema = `bounded_${crypto.randomUUID().replaceAll("-", "")}`;
	// One connection: every transaction below reuses the client the previous one released.
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 1,
		connectionTimeoutMillis: 5000,
		options: `-c search_path=${schema}`,
	});
	// A terminated session reports on the idle client; the pool removes it.
	pool.on("error", () => {});
	const executor = createPgExecutor(pool);
	let version = 0;
	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
		await executor.query(`CREATE TABLE ${schema}.effects (id text PRIMARY KEY)`);
		version = Number(
			(await executor.query("SELECT current_setting('server_version_num')::int AS v")).rows[0]?.v,
		);
	});
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});

	const sessionTimeout = async () =>
		String(
			(await executor.query("SELECT current_setting('transaction_timeout', true) AS t")).rows[0]?.t,
		);

	test("a committed bounded transaction leaves the session's own timeout", async () => {
		const info = await openPgBoundedMutationTransaction(
			executor,
			budget(5_000),
			async (tx, info) => {
				const local = (
					await tx.query(
						"SELECT current_setting('transaction_timeout', true) AS t, current_setting('statement_timeout') AS s, current_setting('lock_timeout') AS l",
					)
				).rows[0];
				if (info.bounded) {
					expect(local?.t).not.toBe("0");
					expect(local?.s).not.toBe("0");
					expect(local?.l).not.toBe("0");
				}
				await tx.query(`INSERT INTO ${schema}.effects VALUES ('committed')`);
				return info;
			},
		);
		expect(info?.bounded).toBe(provenServerVersion(version));
		expect(
			(await executor.query(`SELECT id FROM ${schema}.effects ORDER BY id`)).rows.map((r) => r.id),
		).toEqual(["committed"]);
		if (provenServerVersion(version)) expect(await sessionTimeout()).toBe("0");
	});

	test("a table locked first in a bounded transaction is read as of the lock, not of BEGIN", async () => {
		const table = `${schema}.team_member`;
		await executor.query(`CREATE TABLE ${table} (user_id text PRIMARY KEY)`);
		await executor.query(`INSERT INTO ${table} VALUES ('bob')`);
		const read = await commitWhileWorkWaits(table, `DELETE FROM ${table}`, async () =>
			openPgBoundedMutationTransaction(executor, budget(5_000), async (tx) => {
				await tx.query(`LOCK TABLE ${table} IN SHARE MODE`);
				return (await tx.query(`SELECT user_id FROM ${table}`)).rows;
			}),
		);
		expect(read).toEqual({ status: "fulfilled", value: [] });
	});

	test("the server's own transaction_timeout ends a transaction whose statements are each short", async () => {
		if (!provenServerVersion(version)) return;
		const started = performance.now();
		let statements = 0;
		const deadline = serverOnlyBudget(700);
		const error = await (
			openPgBoundedMutationTransaction(executor, deadline, async (tx) => {
				deadline.hold();
				await tx.query(`INSERT INTO ${schema}.effects VALUES ('timed-out')`);
				// Each sleep is well inside statement_timeout; only the transaction bound can end it.
				for (;;) {
					statements += 1;
					await tx.query(SHORT_STATEMENT);
				}
			}) as Promise<never>
		).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(Error);
		// 25P04: the server, not the client, ended the transaction.
		expect((error as { code?: string }).code).toBe("25P04");
		expect(statements).toBeGreaterThan(2);
		expect(performance.now() - started).toBeLessThan(3_000);
		// Nothing of the ended transaction is visible.
		expect(
			(await executor.query(`SELECT id FROM ${schema}.effects WHERE id = 'timed-out'`)).rows,
		).toEqual([]);
		// The pool replaced the terminated client; the next transaction runs cleanly on it.
		expect(await sessionTimeout()).toBe("0");
		await openPgBoundedMutationTransaction(executor, budget(5_000), async (tx) => {
			await tx.query(`INSERT INTO ${schema}.effects VALUES ('after')`);
		});
		expect(
			(await executor.query(`SELECT id FROM ${schema}.effects WHERE id = 'after'`)).rows,
		).toHaveLength(1);
		expect(await sessionTimeout()).toBe("0");
	});

	test("a longer session timeout never outlasts the budget, and is kept afterwards", async () => {
		if (!provenServerVersion(version)) return;
		// A session SET needs this pool's one connection to stay on one server session: a direct (or
		// session-mode) endpoint. PostgreSQL then starts the one-minute timer at every BEGIN and would
		// not shorten it by itself.
		await executor.query("SET transaction_timeout = '1min'");
		try {
			expect(await sessionTimeout()).toBe("1min");
			await openPgBoundedMutationTransaction(executor, budget(5_000), async () => {});
			expect(await sessionTimeout()).toBe("1min");
			const started = performance.now();
			const deadline = serverOnlyBudget(700);
			const error = await (
				openPgBoundedMutationTransaction(executor, deadline, async (tx) => {
					deadline.hold();
					while (performance.now() - started < 3_000) await tx.query(SHORT_STATEMENT);
				}) as Promise<void>
			).catch((caught: unknown) => caught);
			expect((error as { code?: string }).code).toBe("25P04");
			expect(performance.now() - started).toBeLessThan(3_000);
		} finally {
			await executor.query("RESET transaction_timeout");
		}
	});

	test("a rolled-back bounded transaction leaves no effect and a clean client", async () => {
		await expect(
			openPgBoundedMutationTransaction(executor, budget(5_000), async (tx) => {
				await tx.query(`INSERT INTO ${schema}.effects VALUES ('rolled-back')`);
				throw new Error("hook fault");
			}) as Promise<never>,
		).rejects.toThrow("hook fault");
		expect(
			(await executor.query(`SELECT id FROM ${schema}.effects WHERE id = 'rolled-back'`)).rows,
		).toEqual([]);
		if (provenServerVersion(version)) expect(await sessionTimeout()).toBe("0");
	});

	test("proof of absence: a verified primary offers a database clock and a guard", async () => {
		const adapter = {};
		registerPostgresMutationTransactions(adapter, {
			sql: executor,
			options: {},
		} as unknown as PostgresAdapterContext);
		const proof = await mutationTransactionAdapter(adapter)?.proof();
		if (!provenServerVersion(version)) {
			expect(proof).toBeUndefined();
			return;
		}
		if (!proof) throw new Error("a verified primary offers proof");
		expect(Math.abs((await proof.now()) - Date.now())).toBeLessThan(60_000);
		const isolation = await proof.guard(1_000, async (tx) =>
			String((await tx.query("SHOW transaction_isolation")).rows[0]?.transaction_isolation),
		);
		expect(isolation).toBe("read committed");
	});
});

/**
 * What PgBouncer's transaction mode does to one client: a transaction keeps one server connection,
 * and every statement outside a transaction may run on another. Here it always does.
 */
function transactionModePool(backends: readonly Client[]) {
	let next = 0;
	let pinned: Client | undefined;
	const outside: string[] = [];
	const backend = () => {
		const chosen = backends[next++ % backends.length];
		if (!chosen) throw new Error("no backend");
		return chosen;
	};
	const status = () =>
		(pinned as (Client & { getTransactionStatus(): string }) | undefined)?.getTransactionStatus();
	const client = Object.assign(new EventEmitter(), {
		pipeline: false,
		getTransactionStatus: () => status() ?? "I",
		async query(sql: string, values?: unknown[]) {
			if (!pinned && !sql.startsWith("BEGIN")) outside.push(sql);
			const server = pinned ?? backend();
			pinned = server;
			try {
				return await server.query(sql, values);
			} finally {
				if (status() === "I") pinned = undefined;
			}
		},
		release() {
			pool.emit("release", undefined, client);
		},
	});
	const pool = Object.assign(new EventEmitter(), {
		options: {},
		async connect() {
			pool.emit("acquire", client);
			return client;
		},
	});
	return { pool, outside };
}

suite("bounded mutation transactions behind a transaction-mode pooler", () => {
	const connect = async () => {
		const client = new Client({ connectionString: postgresTestUrl });
		client.on("error", () => {});
		await client.connect();
		return client;
	};
	const timeoutOf = async (client: Client) =>
		(await client.query("SELECT current_setting('transaction_timeout', true) AS t")).rows[0]?.t;
	const paths = [
		[
			"mutation",
			(pool: Parameters<typeof createPgExecutor>[0], ms: number, sql: string) => {
				const deadline = serverOnlyBudget(ms);
				return openPgBoundedMutationTransaction(createPgExecutor(pool), deadline, async (tx) => {
					deadline.hold();
					for (let i = 0; i < 40; i++) await tx.query(sql);
				});
			},
		],
		[
			"membership",
			(pool: Parameters<typeof createPgExecutor>[0], ms: number, sql: string) => {
				const deadline = serverOnlyBudget(ms);
				return openPgBoundTransaction(
					createPgExecutor(pool),
					async (tx) => {
						deadline.hold();
						for (let i = 0; i < 40; i++) await tx.query(sql);
					},
					deadline,
				);
			},
		],
	] as const;

	for (const [name, open] of paths) {
		test(`${name}: the bound holds on the transaction's server connection and leaks to none`, async () => {
			const backends = [await connect(), await connect(), await connect()];
			try {
				const version = Number(
					(await backends[0]?.query("SHOW server_version_num"))?.rows[0]?.server_version_num,
				);
				if (!provenServerVersion(version)) return;
				const { pool, outside } = transactionModePool(backends);
				for (let i = 0; i < backends.length + 1; i++) await open(pool, 5_000, "SELECT 1");
				for (const backend of backends) expect(await timeoutOf(backend)).toBe("0");
				const error = await open(pool, 500, SHORT_STATEMENT)?.catch((caught: unknown) => caught);
				expect((error as { code?: string }).code).toBe("25P04");
				// Only the transaction's own connection ended; the others carry no setting of ours.
				const left = await Promise.all(
					backends.map((backend) => timeoutOf(backend).catch(() => "ended")),
				);
				expect(left.toSorted()).toEqual(["0", "0", "ended"]);
				// The membership path synchronizes with an empty statement, which holds no state.
				expect(outside.filter((sql) => sql !== "")).toEqual([]);
			} finally {
				await Promise.allSettled(backends.map((backend) => backend.end()));
			}
		});
	}
});
