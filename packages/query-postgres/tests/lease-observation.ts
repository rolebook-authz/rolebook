import assert from "node:assert/strict";
import { Pool } from "pg";
import { registerQuerySource } from "../src/index.js";
import type { QueryLease } from "../src/types.js";
import { authority, config, context, instrument, readMembers } from "./lease-fixtures.js";

// Shared by Bun and Node. The SELECT finishes on the real reader before the
// barrier is scheduled. Its promise reactions drain before the next task.
// The barrier never touches the promise returned to the resolver.
export async function checkObservation(schema: string) {
	const connectionString =
		process.env.ROLEBOOK_QUERY_READER_URL || process.env.ROLEBOOK_POSTGRES_TEST_URL;
	if (!connectionString) throw Error("Missing test database");
	const pool = new Pool({ connectionString });
	try {
		for (const [mode, code, readsExpected, consumedExpected] of [
			["discard", "AUTHORITY_INVALID", 1, 0],
			["earlier", "AUTHORITY_INVALID", 2, 2],
			["forward", "AUTHORITY_INVALID", 1, 0],
			["overlap", "AUTHORITY_INVALID", 1, 1],
			["reject", "TRANSACTION_FAILED", 1, 0],
			["delayed", null, 1, 1],
			["sequential", null, 2, 2],
			["reverse", null, 2, 2],
			["chain", null, 1, 1],
			["assimilate", null, 1, 1],
		] as const) {
			const barrier = Promise.withResolvers<undefined>();
			let reads = 0,
				work = 0;
			const driver = instrument(pool, async (sql, _client, send) => {
				if (sql.includes(" AS r WHERE ")) work++;
				if (!sql.includes("LIMIT 4097")) return send();
				const result = await send();
				if (++reads === 1) setImmediate(() => barrier.resolve(undefined));
				if (mode === "reject") throw Error("failed after SELECT");
				return result;
			});
			let retained: QueryLease | undefined;
			const consumed: Awaited<ReturnType<typeof readMembers>>[] = [];
			const run = await registerQuerySource(
				config(schema, driver.pool, async (lease) => {
					retained = lease;
					if (mode === "discard" || mode === "reject") {
						void readMembers(lease);
						await barrier.promise;
					} else if (mode === "earlier") {
						void readMembers(lease);
						await barrier.promise;
						const second = readMembers(lease);
						// Observing the same promise twice cannot cover a previous read.
						consumed.push(await second, await second);
					} else if (mode === "overlap") {
						const first = readMembers(lease);
						await readMembers(lease).catch(() => {});
						consumed.push(await first);
					} else if (mode === "sequential") {
						consumed.push(await readMembers(lease), await readMembers(lease));
					} else {
						const first = readMembers(lease);
						await barrier.promise;
						if (mode === "forward")
							void first
								.then()
								.catch(() => [])
								.finally(() => {});
						if (mode === "delayed") consumed.push(await first);
						if (mode === "reverse") consumed.push(await readMembers(lease), await first);
						if (mode === "chain")
							consumed.push(
								await first
									.catch(() => [])
									.finally(() => {})
									.then((rows) => rows),
							);
						if (mode === "assimilate") consumed.push(await Promise.resolve(first));
					}
					return authority();
				}),
			);
			const attempt = run.count({ context });
			if (code) await assert.rejects(attempt, { code, message: code }, mode);
			else assert.equal(await attempt, 0n, mode);
			assert.equal(work, code ? 0 : 1, mode);
			assert.equal(reads, readsExpected, mode);
			assert.equal(consumed.length, consumedExpected, mode);
			for (const rows of consumed)
				assert.deepEqual(
					rows.map((row) => row.doc),
					["d"],
					mode,
				);
			assert.equal(driver.log.at(-1), code ? "ROLLBACK" : "COMMIT", mode);
			assert.deepEqual(
				driver.releases,
				[
					{ destroy: false, pending: 0, listeners: 0 },
					{ destroy: code === "TRANSACTION_FAILED", pending: 0, listeners: 0 },
				],
				mode,
			);
			assert.ok(retained);
			const before = driver.log.length;
			await assert.rejects(readMembers(retained), { code: "LEASE_CLOSED" });
			assert.equal(driver.log.length, before);
		}
	} finally {
		await pool.end();
	}
}
