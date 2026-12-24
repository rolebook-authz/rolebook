/**
 * The connector state store on PostgreSQL: always on PGlite (in-process PostgreSQL, one
 * connection), and on a real server through two pools when ROLEBOOK_POSTGRES_TEST_URL is set.
 * This file does not print that URL.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { Pool } from "pg";
import { connectorStateMigrations, createSqlConnectorStateStore } from "../src/index.js";
import { admission, storeContract } from "./store-contract.js";

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL;
const suite = url ? describe : describe.skip;

async function withSchema(run: (pools: { a: Pool; b: Pool }) => Promise<void>) {
	const schema = `c${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const pool = () =>
		new Pool({
			connectionString: url,
			max: 4,
			idleTimeoutMillis: 1_000,
			connectionTimeoutMillis: 10_000,
			options: `-c search_path=${schema}`,
		});
	const a = pool();
	const b = pool();
	const executor = createPgExecutor(a);
	try {
		await executor.query(`CREATE SCHEMA "${schema}"`);
		for (const sql of connectorStateMigrations({ dialect: "postgres" })) await executor.query(sql);
		await run({ a, b });
	} finally {
		await executor.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
		await a.end();
		await b.end();
	}
}

const store = (pool: Pool, environmentId: string) =>
	createSqlConnectorStateStore({
		executor: createPgExecutor(pool),
		dialect: "postgres",
		environmentId,
	});

suite("postgres connector state", () => {
	test("meets the store contract through two pools", async () => {
		await withSchema(async ({ a, b }) => {
			await storeContract(store(a, "env_a"), store(a, "env_b"), store(b, "env_a"));
		});
	});

	test("concurrent admissions from two pools: one per sequence, none below the highest", async () => {
		await withSchema(async ({ a, b }) => {
			const first = store(a, "env_a");
			const second = store(b, "env_a");
			// Ten commands with one sequence: exactly one is admitted.
			const same = await Promise.all(
				Array.from({ length: 10 }, (_, i) =>
					(i % 2 ? first : second).admitCommand(admission(`same${i}`, 5)),
				),
			);
			expect(same.filter((result) => result === "admitted")).toHaveLength(1);
			// Once a higher sequence is admitted, no lower one is, from either pool.
			expect(await first.admitCommand(admission("r9", 9))).toBe("admitted");
			const lower = await Promise.all(
				[8, 7, 6].map((seq, i) => (i % 2 ? first : second).admitCommand(admission(`r${seq}`, seq))),
			);
			expect(lower).toEqual(["stale", "stale", "stale"]);
			// One command ID raced from both pools with different sequences: one admission, and the
			// fence follows only it.
			const ids = await Promise.all([
				first.admitCommand(admission("dup", 20)),
				second.admitCommand(admission("dup", 30)),
			]);
			expect(ids.filter((result) => result === "admitted")).toHaveLength(1);
			const seq = (await first.readReceipt("dup"))?.seq ?? 0;
			expect(await second.admitCommand(admission("after", seq + 1))).toBe("admitted");
			// Ten executors race to start one admission: exactly one owns the call.
			const starts = await Promise.all(
				Array.from({ length: 10 }, (_, i) =>
					(i % 2 ? first : second).transition({
						commandId: "after",
						payloadHash: admission("after", 1).payloadHash,
						from: ["pending"],
						to: "started",
					}),
				),
			);
			expect(starts.filter(Boolean)).toHaveLength(1);
		});
	});
});

describe("connector state on PGlite", () => {
	test("the PostgreSQL statements meet the store contract", async () => {
		const database = new PGlite();
		try {
			const executor = {
				async query(sql: string, values: readonly (string | number | null)[] = []) {
					const result = await database.query<Record<string, unknown>>(sql, [...values]);
					return { rows: result.rows };
				},
			};
			for (const sql of connectorStateMigrations({ dialect: "postgres" }))
				await executor.query(sql);
			const make = (environmentId: string) =>
				createSqlConnectorStateStore({ executor, dialect: "postgres", environmentId });
			await storeContract(make("env_a"), make("env_b"));
			// Ten admissions with one sequence, issued together: exactly one is admitted.
			const store = make("env_c");
			const same = await Promise.all(
				Array.from({ length: 10 }, (_, i) => store.admitCommand(admission(`same${i}`, 5))),
			);
			expect(same.filter((result) => result === "admitted")).toHaveLength(1);
		} finally {
			await database.close();
		}
	});
});
