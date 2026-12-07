import {
	capturePruneSettledRecordsInput,
	type PruneSettledRecordsInput,
	type PruneSettledRecordsRequest,
	type PruneSettledRecordsResult,
	pruneCutoffs,
	pruneResult,
	RetentionError,
	RetentionSchemaError,
} from "@rolebook/sharing";
import { sharingTables } from "./schema.js";
import { type ParameterizedSqlExecutor, type SqlRow, withSerializableRetry } from "./sql.js";
import {
	expiryClock,
	expiryNowSql,
	type PostgresAdapterContext,
	validPostgresId,
} from "./statements.js";

function first(rows: readonly SqlRow[]): SqlRow | undefined {
	return rows[0];
}

/** The adapter clock's reading in epoch milliseconds: the configured clock, or the database's. */
async function nowMs(context: PostgresAdapterContext): Promise<number> {
	const row = first(
		(
			await context.sql.query<SqlRow>(
				`SELECT floor(extract(epoch FROM ${expiryNowSql("$1")}) * 1000)::bigint::text AS now_ms`,
				[expiryClock(context)],
			)
		).rows,
	);
	const value = row?.now_ms;
	if (typeof value !== "string" || !/^-?[0-9]+$/.test(value)) {
		throw new Error(
			`pruneSettledRecords could not read the clock: the database returned ${row === undefined ? "no row" : "a malformed reading"}`,
		);
	}
	return Number(value);
}

/**
 * SQL for "the table `$1` has a live, valid, plain btree index named by the query parameter
 * `parameter`, on exactly `columns` in that order".
 */
function pruneIndexSql(parameter: string, columns: readonly string[]): string {
	return `EXISTS (
  SELECT 1 FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_am am ON am.oid = c.relam
  WHERE i.indrelid = to_regclass($1) AND c.relname = ${parameter}
    AND i.indisvalid AND i.indisready AND i.indislive AND am.amname = 'btree'
    AND i.indnatts = ${columns.length} AND i.indpred IS NULL AND i.indexprs IS NULL
${columns
	.map(
		(column, position) => `    AND EXISTS (
      SELECT 1 FROM pg_attribute a
      WHERE a.attrelid = i.indrelid AND a.attnum = i.indkey[${position}]
        AND a.attname = '${column}' AND NOT a.attisdropped
    )`,
	)
	.join("\n")}
)`;
}

/**
 * Refuse to prune idempotency records on a schema that has not recorded when they were written, or
 * that lacks either index pruning walks (`created_at` for an all-tenants batch, `(tenant_id,
 * created_at)` for a tenant-scoped one) as a live, valid btree index of that exact shape, a failed
 * `CREATE INDEX CONCURRENTLY` included: without them every batch would scan and sort under
 * SERIALIZABLE. Also refuse when the column is not `timestamp with time zone`: a `timestamp without
 * time zone` stores a session-local wall time instead of the absolute instant, so comparing it with
 * the cutoff can delete a record younger than the retention. Also refuse when the column no
 * longer defaults to `now()`: inserts without a configured clock rely on it, so a constant default
 * would make new records prunable. Incompatible type drift is not repaired by rerunning the
 * migrations: that rerun rejects it, so repair the type explicitly first.
 */
async function assertPrunableIdempotencySchema(context: PostgresAdapterContext): Promise<void> {
	const idempotency = sharingTables(context.descriptor).idempotency;
	const row = first(
		(
			await context.sql.query<SqlRow>(
				`SELECT EXISTS (
  SELECT 1 FROM pg_attribute
  WHERE attrelid = to_regclass($1) AND attname = 'created_at' AND NOT attisdropped
) AS present, EXISTS (
  SELECT 1 FROM pg_attribute
  WHERE attrelid = to_regclass($1) AND attname = 'created_at' AND NOT attisdropped
    AND format_type(atttypid, atttypmod) = 'timestamp with time zone'
) AS typed, ${pruneIndexSql("$2", ["created_at"])} AND ${pruneIndexSql("$3", ["tenant_id", "created_at"])} AS indexed, EXISTS (
  SELECT 1 FROM pg_attribute a
  JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = to_regclass($1) AND a.attname = 'created_at' AND NOT a.attisdropped
    AND pg_get_expr(d.adbin, d.adrelid) IN ('now()', 'CURRENT_TIMESTAMP')
) AS defaulted`,
				[context.idempotencyTable, `${idempotency}_created_idx`, `${idempotency}_tenant_idx`],
			)
		).rows,
	);
	if (
		row?.present !== true ||
		row.typed !== true ||
		row.indexed !== true ||
		row.defaulted !== true
	) {
		throw new RetentionSchemaError(
			"the idempotency table has no created_at column, its created_at is not timestamp with time zone, it is missing a valid created_at index, or it has a created_at default other than now(); apply createResourceSharingMigrations() first, repair an incompatible created_at type explicitly (a migration rerun rejects that drift rather than converting the column), and drop an INVALID index left by a failed CREATE INDEX CONCURRENTLY (DROP INDEX CONCURRENTLY) before building it again",
		);
	}
}

/**
 * Delete at most `limit` rows of `table` matching `settled`, oldest by `created_at` first, in one
 * retried SERIALIZABLE transaction so a concurrent mutation's idempotency check either sees the
 * row or runs after it is gone, never a half state.
 */
function deleteBatch(
	context: PostgresAdapterContext,
	request: PruneSettledRecordsRequest,
	table: string,
	key: string,
	settled: string,
	cutoff: Date,
): Promise<number> {
	const tenantFilter = request.tenantId === undefined ? "" : " AND tenant_id = $3";
	const parameters =
		request.tenantId === undefined
			? [cutoff, request.limit]
			: [cutoff, request.limit, request.tenantId];
	return withSerializableRetry(
		context.sql,
		async (transaction: ParameterizedSqlExecutor) => {
			const result = await transaction.query(
				`DELETE FROM ${table} AS doomed USING (
  SELECT tenant_id, resource_id, ${key} FROM ${table}
  WHERE (${settled})${tenantFilter}
  ORDER BY created_at
  LIMIT $2
) AS batch
WHERE doomed.tenant_id = batch.tenant_id AND doomed.resource_id = batch.resource_id
  AND doomed.${key} = batch.${key}`,
				parameters,
			);
			return result.rowCount;
		},
		context.options.serializableRetry,
	);
}

/**
 * One bounded pruning pass. See `PruneSettledRecordsInput` in `@rolebook/sharing` for the rules;
 * this adapter reads `now` from its configured clock, or from the database (`clock_timestamp()`)
 * when none is configured, which is the same instant membership expiry is judged against.
 */
export async function pruneSettledRecords(
	context: PostgresAdapterContext,
	input: PruneSettledRecordsInput,
): Promise<PruneSettledRecordsResult> {
	const request = capturePruneSettledRecordsInput(input);
	if (request.tenantId !== undefined && !validPostgresId(request.tenantId, context.tenantSqlType)) {
		throw new RetentionError(
			"INVALID_SCOPE",
			`scope.tenantId is not a valid ${context.tenantSqlType} for this tenant column`,
		);
	}
	if (request.idempotencyRetentionMs !== undefined) await assertPrunableIdempotencySchema(context);
	const cutoffs = pruneCutoffs(request, await nowMs(context));
	const idempotency = cutoffs.idempotency
		? await deleteBatch(
				context,
				request,
				context.idempotencyTable,
				"idempotency_key",
				"created_at < $1",
				cutoffs.idempotency,
			)
		: 0;
	const invitations = cutoffs.invitations
		? await deleteBatch(
				context,
				request,
				context.invitationTable,
				"invitation_id",
				"consumed_at < $1 OR revoked_at < $1 OR expires_at < $1",
				cutoffs.invitations,
			)
		: 0;
	return pruneResult(request, cutoffs, { idempotency, invitations });
}
