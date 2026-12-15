/**
 * The PostgreSQL side of the trusted mutation-transaction port (`MutationTransactionHooks`): each
 * hooked mutation runs in bounded SERIALIZABLE transactions on the adapter's executor, its hooks
 * see that transaction, and a verified PostgreSQL 17 or 18 primary on an original
 * `createPgExecutor` executor offers proof of absence. Internal: not exported from the package root.
 */
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import {
	type MutationProof,
	type MutationSqlTransaction,
	type MutationSqlValue,
	type MutationTransactionAdapter,
	type MutationTransactionHooks,
	registerMutationTransactionAdapter,
} from "@rolebook/sharing/internal/transaction-runtime";
import { boundAdapter, withBoundHookedSerializableRetry } from "./membership-bridge.js";
import {
	isCheckedPgExecutor,
	openPgBoundedMutationTransaction,
	openPgReadCommittedTransaction,
	provenServerVersion,
} from "./pg-executor.js";
import { first } from "./rows.js";
import {
	openSerializableTransaction,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SerializableRetryOptions,
	serializableRetry,
	type SqlRow,
} from "./sql.js";
import { expiryClock, expiryNowSql, type PostgresAdapterContext } from "./statements.js";

/** A hooked mutation's hooks and its transaction as they see it. */
export interface HookedTransaction {
	readonly hooks: MutationTransactionHooks;
	readonly tx: MutationSqlTransaction;
}

const NOW_SQL = `SELECT (EXTRACT(EPOCH FROM ${expiryNowSql("$1")}) * 1000)::float8 AS now_ms`;
const PRIMARY_SQL =
	"SELECT current_setting('server_version_num')::int AS version, pg_is_in_recovery() AS recovery";

/** The adapter's clock read in `executor`, in whole epoch milliseconds. */
async function readNow(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
): Promise<number> {
	const raw = first(await executor.query<SqlRow>(NOW_SQL, [expiryClock(context)]))?.now_ms;
	// Only a number (or a driver's numeric string) is a time: `Number(null)` would read as 1970.
	const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
	if (!Number.isFinite(value)) throw new ConsistencyUnavailableError("dependency_unavailable");
	return Math.floor(value);
}

/** The hook view of one transaction of this adapter. */
export function postgresMutationSql(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	bounded: boolean,
): MutationSqlTransaction {
	return Object.freeze({
		dialect: "postgres" as const,
		executor: context.sql,
		bounded,
		async query(sql: string, values: readonly MutationSqlValue[] = []) {
			const result = await transaction.query<SqlRow>(sql, values);
			return { rows: result.rows };
		},
		now: () => readNow(context, transaction),
	});
}

/**
 * `withSerializableRetry` for a hooked mutation: each attempt opens the executor's bounded
 * transaction (a custom executor gets an ordinary, unbounded one), and attempts and pauses spend
 * the hooks' one budget.
 */
export function withHookedSerializableRetry<T>(
	context: PostgresAdapterContext,
	hooks: MutationTransactionHooks,
	operation: (
		transaction: SerializablePostgresTransaction,
		hooked: HookedTransaction,
	) => Promise<T>,
	options: SerializableRetryOptions | undefined,
): Promise<T> {
	const run = (transaction: SerializablePostgresTransaction, bounded: boolean) =>
		operation(transaction, {
			hooks,
			tx: postgresMutationSql(context, transaction, bounded),
		});
	if (boundAdapter(context)) return withBoundHookedSerializableRetry(context, hooks, run, options);
	return serializableRetry(context.sql, run, options, {
		deadline: hooks.deadline,
		open: (executor, run) =>
			openPgBoundedMutationTransaction(executor, hooks.deadline, (transaction, info) =>
				run(transaction, info.bounded),
			) ?? openSerializableTransaction(executor, (transaction) => run(transaction, false)),
	});
}

/** Proof of absence on a verified PostgreSQL 17 or 18 primary, or `undefined`. */
async function postgresProof(context: PostgresAdapterContext): Promise<MutationProof | undefined> {
	const executor = context.sql;
	if (!isCheckedPgExecutor(executor)) return undefined;
	const row = first(await executor.query<SqlRow>(PRIMARY_SQL));
	const version = typeof row?.version === "string" ? Number(row.version) : row?.version;
	if (!provenServerVersion(version) || row?.recovery !== false) return undefined;
	return Object.freeze({
		now: () => readNow(context, executor),
		guard: <R>(timeoutMs: number, operation: (tx: MutationSqlTransaction) => Promise<R>) =>
			openPgReadCommittedTransaction(executor, timeoutMs, (transaction) =>
				operation(postgresMutationSql(context, transaction, false)),
			) as Promise<R>,
	});
}

/** Register the adapter as one that honors mutation-transaction hooks on every write it makes. */
export function registerPostgresMutationTransactions(
	adapter: object,
	context: PostgresAdapterContext,
): void {
	const port: MutationTransactionAdapter = {
		dialect: "postgres",
		executor: context.sql,
		proof: () => postgresProof(context),
	};
	registerMutationTransactionAdapter(adapter, port);
}
