import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { createMutationJournal, mutationJournalSchema } from "../src/mutation-journal.js";
import {
	asSerializablePostgresTransaction,
	type ParameterizedSqlExecutor,
	type SqlRow,
	type SqlValue,
} from "../src/sql.js";
import { pgliteExecutor } from "./policy-postgres-harness.js";

test("claims recheck locked IDs, preserving quarantines and environment boundaries", async () => {
	const database = new PGlite();
	try {
		const journal = createMutationJournal("worker");
		const executor = pgliteExecutor(database);
		await database.exec(mutationJournalSchema("worker"));
		await database.exec(`
			INSERT INTO worker_receipt_v1 SELECT env,'scope','user','actor','key','op','digest','receipt','{}','{}',clock_timestamp()
			FROM (VALUES ('a'),('b')) AS environments(env);
			INSERT INTO worker_outbox_v1 (environment_id,event_id,receipt_id,kind,payload)
			VALUES ('a','event,1','receipt','audit','{}'), ('b','event,1','receipt','audit','{}')`);
		const worker: ParameterizedSqlExecutor = {
			...executor,
			transaction: (options, work) =>
				executor.transaction(options, (tx) =>
					work(
						asSerializablePostgresTransaction({
							...tx,
							async query<Row extends SqlRow>(sql: string, values?: readonly SqlValue[]) {
								if (sql.includes("SKIP LOCKED")) {
									const locked = await tx.query<Row>(sql, values);
									expect(locked.rows).toMatchObject([{ environment_id: "a", event_id: "event,1" }]);
									// Model the state visible to the second statement.
									await tx.query(
										"UPDATE worker_outbox_v1 SET claim_generation=2 WHERE environment_id='a'",
									);
									await tx.query(
										"INSERT INTO worker_dead_v1 VALUES ('a','event,1',2,'review',clock_timestamp(),NULL)",
									);
									return locked;
								}
								return tx.query<Row>(sql, values);
							},
						}),
					),
				),
		};
		expect(await journal.claim(worker, "a", 1, 5000)).toEqual([]);
		expect(await journal.claim(executor, "a", 1, 5000)).toEqual([]);
		expect(await journal.inspectDeadLetters(executor, "a", 1)).toMatchObject([
			{ quarantineToken: { generation: "2" } },
		]);
		expect(await journal.claim(executor, "b", 1, 5000)).toMatchObject([
			{ eventId: "event,1", deliveryToken: { generation: "1" } },
		]);
	} finally {
		await database.close();
	}
});
