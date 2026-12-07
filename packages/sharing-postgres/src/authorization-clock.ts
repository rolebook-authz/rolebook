import { createHash } from "node:crypto";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { SerializablePostgresTransaction } from "./sql.js";

export interface PostgresAuthorizationClock {
	readonly snapshotId: string;
	/** Observation time, not a claim of an exact MVCC snapshot creation timestamp. */
	readonly snapshotObservedAt: string;
	readonly evaluatedAt: string;
}

/**
 * Anchor D2a evidence on the SAME connection that will load authority. Call
 * immediately after isolation verification. This does not attest the provenance
 * of facts loaded later, and snapshotId is not an externally usable checkpoint.
 */
export async function readPostgresAuthorizationClock(
	transaction: SerializablePostgresTransaction,
): Promise<PostgresAuthorizationClock> {
	const result = await transaction.query(
		`SELECT current_setting('transaction_isolation') AS isolation,
pg_current_snapshot()::text AS snapshot_id,
transaction_timestamp() AS evaluated_at, clock_timestamp() AS observed_at`,
	);
	const row = result.rows[0];
	if (result.rows.length !== 1 || row?.isolation !== "serializable") {
		throw new ConsistencyUnavailableError("unsupported_isolation");
	}
	const snapshotId = row.snapshot_id;
	if (typeof snapshotId !== "string" || snapshotId.length === 0) {
		throw new ConsistencyUnavailableError("dependency_unavailable");
	}
	return Object.freeze({
		// The raw xid list grows with database concurrency. Keep descriptive
		// evidence bounded without publishing the database's active transaction IDs.
		snapshotId: `pg-sha256:${createHash("sha256").update(snapshotId).digest("hex")}`,
		evaluatedAt: timestamp(row.evaluated_at),
		snapshotObservedAt: timestamp(row.observed_at),
	});
}

/** The advancing seal clock; never use transaction_timestamp() for this recheck. */
export async function readPostgresSealTime(
	transaction: SerializablePostgresTransaction,
): Promise<string> {
	const result = await transaction.query("SELECT clock_timestamp() AS sealed_at");
	if (result.rows.length !== 1) {
		throw new ConsistencyUnavailableError("dependency_unavailable");
	}
	return timestamp(result.rows[0]?.sealed_at);
}

function timestamp(value: unknown): string {
	if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
		throw new ConsistencyUnavailableError("dependency_unavailable");
	}
	return value.toISOString();
}
