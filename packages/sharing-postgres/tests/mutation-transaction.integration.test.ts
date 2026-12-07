import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mutationTransactionAdapter } from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import { registerPostgresMutationTransactions } from "../src/mutation-transaction.js";
import {
	createPgExecutor,
	openPgBoundedMutationTransaction,
	provenServerVersion,
} from "../src/pg-executor.js";
import type { PostgresAdapterContext } from "../src/statements.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;

const budget = (ms: number) => {
	const end = performance.now() + ms;
	return { remainingMs: () => end - performance.now() };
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

	test("a committed bounded transaction restores the session's own timeout", async () => {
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

	test("the server's own transaction_timeout ends a transaction whose statements are each short", async () => {
		if (!provenServerVersion(version)) return;
		const started = performance.now();
		let statements = 0;
		const error = await (
			openPgBoundedMutationTransaction(executor, budget(400), async (tx) => {
				await tx.query(`INSERT INTO ${schema}.effects VALUES ('timed-out')`);
				// Each sleep is well inside statement_timeout; only the transaction bound can end it.
				for (;;) {
					statements += 1;
					await tx.query("SELECT pg_sleep(0.05)");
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
