import { randomUUID } from "node:crypto";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { ParameterizedSqliteExecutor } from "./sql.js";

/** SQLite's clock is millisecond precision; now is stable within one sqlite3_step, not a transaction. */
export const SQLITE_CLOCK_MS =
	"CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)";
export function exactMilliseconds(value: unknown): number {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		!Number.isFinite(new Date(value).getTime())
	)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	return value;
}
export async function readSqliteAuthorizationClock(tx: ParameterizedSqliteExecutor) {
	const rows = (await tx.query(`SELECT ${SQLITE_CLOCK_MS} AS now_ms`)).rows;
	if (rows.length !== 1) throw new ConsistencyUnavailableError("dependency_unavailable");
	const milliseconds = exactMilliseconds(rows[0]?.now_ms);
	const evaluatedAt = new Date(milliseconds).toISOString();
	return Object.freeze({
		milliseconds,
		evaluatedAt,
		snapshotObservedAt: evaluatedAt,
		snapshotId: `sqlite-local:${randomUUID()}`,
	});
}
export async function sealSqliteAuthorization(
	tx: ParameterizedSqliteExecutor,
	startedAt: number,
	maxLifetimeMs: number,
	expiries: readonly number[],
): Promise<string> {
	for (const expiry of expiries) exactMilliseconds(expiry);
	const rows = (
		await tx.query(
			`WITH clock AS MATERIALIZED (SELECT ${SQLITE_CLOCK_MS} AS now_ms)
 SELECT now_ms, now_ms >= ? AND now_ms - ? < ? AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value <= clock.now_ms) AS valid FROM clock`,
			[startedAt, startedAt, maxLifetimeMs, JSON.stringify(expiries)],
		)
	).rows;
	if (rows.length !== 1 || rows[0]?.valid !== 1)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	return new Date(exactMilliseconds(rows[0]?.now_ms)).toISOString();
}
