import { Client } from "pg";
import { postgresTestUrl } from "./postgres-gate.js";

/**
 * Commit `change` to `table` while `work` waits for its SHARE lock on that table, then return what
 * `work` answered. Throws when `work` settles without waiting: it never took the lock.
 */
export async function commitWhileWorkWaits<T>(
	table: string,
	change: string,
	work: () => Promise<T>,
): Promise<PromiseSettledResult<T>> {
	const other = new Client({ connectionString: postgresTestUrl });
	const watcher = new Client({ connectionString: postgresTestUrl });
	await other.connect();
	await watcher.connect();
	try {
		await other.query("BEGIN");
		await other.query(change);
		let settled = false;
		const outcome = Promise.allSettled([work()]).then(([result]) => {
			settled = true;
			return result;
		});
		for (const deadline = Date.now() + 8_000; ; await Bun.sleep(10)) {
			const waiting = await watcher.query(
				"SELECT 1 FROM pg_locks WHERE relation = $1::regclass AND mode = 'ShareLock' AND NOT granted",
				[table],
			);
			if (waiting.rows.length > 0) break;
			if (settled || Date.now() >= deadline) {
				await other.query("ROLLBACK");
				throw new Error(
					`the work never waited for a SHARE lock on ${table}: ${JSON.stringify(await outcome)}`,
				);
			}
		}
		await other.query("COMMIT");
		return await outcome;
	} finally {
		await other.end();
		await watcher.end();
	}
}
