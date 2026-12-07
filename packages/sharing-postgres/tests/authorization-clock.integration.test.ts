import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import {
	readPostgresAuthorizationClock,
	readPostgresSealTime,
} from "../src/authorization-clock.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;

suite("D2a real PostgreSQL snapshot evidence", () => {
	const schema = `clock_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 3,
		connectionTimeoutMillis: 5000,
		options: `-c search_path=${schema}`,
	});
	const executor = createPgExecutor(pool);
	beforeAll(async () => {
		await executor.query(`CREATE SCHEMA ${schema}`);
	});
	afterAll(async () => {
		try {
			await executor.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	});

	test("snapshot and initial time stay fixed while the seal clock advances", async () => {
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			const first = await readPostgresAuthorizationClock(tx);
			await tx.query("SELECT pg_sleep(0.03)");
			const second = await readPostgresAuthorizationClock(tx);
			const seal = await readPostgresSealTime(tx);
			expect(second.snapshotId).toBe(first.snapshotId);
			expect(second.evaluatedAt).toBe(first.evaluatedAt);
			expect(Date.parse(seal)).toBeGreaterThan(Date.parse(first.evaluatedAt));
			expect(Object.isFrozen(first)).toBe(true);
		});
	});

	test("business and receipt rows roll back together", async () => {
		const table = `rb67_${crypto.randomUUID().replaceAll("-", "")}`;
		await executor.query(`CREATE TABLE ${table} (kind text PRIMARY KEY)`);
		try {
			await expect(
				executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
					await tx.query(`INSERT INTO ${table} VALUES ('business'), ('receipt'), ('outbox')`);
					throw new Error("seal failed");
				}),
			).rejects.toThrow("seal failed");
			expect((await executor.query(`SELECT * FROM ${table}`)).rows).toHaveLength(0);
		} finally {
			await executor.query(`DROP TABLE ${table}`);
		}
	});

	test("a plain snapshot reread misses a committed change; a locking seal aborts", async () => {
		const table = `rb67_${crypto.randomUUID().replaceAll("-", "")}`;
		await executor.query(
			`CREATE TABLE ${table} (id integer PRIMARY KEY, revision integer NOT NULL)`,
		);
		await executor.query(`INSERT INTO ${table} VALUES (1, 0)`);
		try {
			await expect(
				executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
					await readPostgresAuthorizationClock(tx);
					expect(
						(await tx.query(`SELECT revision FROM ${table} WHERE id = 1`)).rows[0]?.revision,
					).toBe(0);
					// The concurrent participant uses the normal READ COMMITTED default.
					await executor.query(`UPDATE ${table} SET revision = 1 WHERE id = 1`);
					expect(
						(await tx.query(`SELECT revision FROM ${table} WHERE id = 1`)).rows[0]?.revision,
					).toBe(0);
					await tx.query(`SELECT revision FROM ${table} WHERE id = 1 FOR UPDATE`);
				}),
			).rejects.toMatchObject({ code: "40001" });
		} finally {
			await executor.query(`DROP TABLE ${table}`);
		}
	});
});
