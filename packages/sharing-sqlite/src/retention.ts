import {
	capturePruneSettledRecordsInput,
	type PruneSettledRecordsInput,
	type PruneSettledRecordsRequest,
	type PruneSettledRecordsResult,
	pruneCutoffs,
	pruneResult,
	RetentionSchemaError,
} from "@rolebook/sharing";
import { idempotencyPruneIndexesReady } from "./migrate.js";
import { epochMilliseconds } from "./rows.js";
import { sharingTables } from "./schema.js";
import { type SqlRow, withImmediateRetry } from "./sql.js";
import { expiryNow, type SqliteAdapterContext } from "./statements.js";

/**
 * Refuse to prune idempotency records on a schema that has not recorded when they were written, or
 * that lacks either index pruning walks: without them every batch would scan and sort the whole
 * table inside `BEGIN IMMEDIATE`, blocking every writer. Also refuse when `created_at` is not
 * declared `INTEGER` (it stays nullable for rolling upgrades): pruning compares it with an integer
 * epoch-millisecond cutoff, and a `TEXT` column's affinity would convert that cutoff to text and
 * compare lexicographically, which can delete a record younger than the retention. An existing
 * column of another declared type is not repaired by rerunning the migrations: that rerun rejects
 * it, so rebuild the table to repair the type explicitly first.
 */
async function assertPrunableIdempotencySchema(context: SqliteAdapterContext): Promise<void> {
	const tables = sharingTables(context.descriptor);
	const { rows } = await context.sql.query<SqlRow>(
		"SELECT 1 AS present FROM pragma_table_info(?, 'main') WHERE name = 'created_at' AND type = 'INTEGER'",
		[tables.idempotency],
	);
	if (rows.length === 0 || !(await idempotencyPruneIndexesReady(context.sql, tables))) {
		throw new RetentionSchemaError(
			"the idempotency table has no INTEGER created_at column or is missing a created_at index; run applyResourceSharingMigrations() first, and repair an incompatible created_at type explicitly (a migration rerun rejects that drift rather than converting the column)",
		);
	}
}

/**
 * Delete at most `limit` rows of `table` matching `settled`, oldest by `created_at` first, in one
 * `BEGIN IMMEDIATE` transaction, which serializes it with every adapter write. `settled` reads the
 * cutoff as `?1`; `?2` is the limit and `?3` the tenant. Rows are chosen and deleted by the
 * table's declared primary key `key`, never by `rowid`, which a column of that name added to the
 * table would shadow. Rows sharing one instant (every row a migration stamped) are taken in the
 * `created_at` index's own order, so no batch sorts the table again.
 */
function deleteBatch(
	context: SqliteAdapterContext,
	request: PruneSettledRecordsRequest,
	table: string,
	key: readonly string[],
	settled: string,
	cutoff: Date,
): Promise<number> {
	const tenantFilter = request.tenantId === undefined ? "" : " AND tenant_id = ?3";
	const parameters = [
		epochMilliseconds(cutoff),
		request.limit,
		...(request.tenantId === undefined ? [] : [request.tenantId]),
	];
	const columns = key.join(", ");
	return withImmediateRetry(
		context.sql,
		async (transaction) => {
			const result = await transaction.query(
				`DELETE FROM ${table} WHERE (${columns}) IN (
  SELECT ${columns} FROM ${table}
  WHERE (${settled})${tenantFilter}
  ORDER BY created_at
  LIMIT ?2
)`,
				parameters,
			);
			return result.rowCount;
		},
		context.options.busyRetry,
	);
}

/**
 * One bounded pruning pass. See `PruneSettledRecordsInput` in `@rolebook/sharing` for the rules;
 * this adapter reads `now` from its configured clock, or the process clock when none is
 * configured, which is the same instant membership expiry is judged against. Idempotency rows
 * without a `created_at` (written by an older release during a rolling upgrade, before the next
 * migration run stamps them) are never pruned.
 */
export async function pruneSettledRecords(
	context: SqliteAdapterContext,
	input: PruneSettledRecordsInput,
): Promise<PruneSettledRecordsResult> {
	const request = capturePruneSettledRecordsInput(input);
	if (request.idempotencyRetentionMs !== undefined) await assertPrunableIdempotencySchema(context);
	const cutoffs = pruneCutoffs(request, expiryNow(context));
	const idempotency = cutoffs.idempotency
		? await deleteBatch(
				context,
				request,
				context.idempotencyTable,
				["tenant_id", "resource_id", "idempotency_key"],
				"created_at < ?1",
				cutoffs.idempotency,
			)
		: 0;
	const invitations = cutoffs.invitations
		? await deleteBatch(
				context,
				request,
				context.invitationTable,
				["tenant_id", "resource_id", "invitation_id"],
				"consumed_at < ?1 OR revoked_at < ?1 OR expires_at < ?1",
				cutoffs.invitations,
			)
		: 0;
	return pruneResult(request, cutoffs, { idempotency, invitations });
}
