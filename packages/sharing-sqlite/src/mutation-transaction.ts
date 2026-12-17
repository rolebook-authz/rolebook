/**
 * The SQLite side of the trusted mutation-transaction port (`MutationTransactionHooks`): a hooked
 * mutation runs in `BEGIN IMMEDIATE` transactions whose attempts and pauses spend the hooks' one
 * budget, and its hooks see that transaction. SQLite cannot end a transaction from the server, so
 * it never offers proof of absence. Internal: not exported from the package root.
 */
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import {
	type MutationSqlTransaction,
	type MutationSqlValue,
	type MutationTransactionHooks,
	registerMutationTransactionAdapter,
	remainingMutationBudget,
} from "@rolebook/sharing/internal/transaction-runtime";
import { isBoundAdapter } from "./membership-bridge.js";
import { first } from "./rows.js";
import type { ImmediateSqliteTransaction, ParameterizedSqliteExecutor, SqlRow } from "./sql.js";
import { withImmediateRetryWithin } from "./sql.js";
import type { SqliteAdapterContext } from "./statements.js";

/** A hooked mutation's hooks and its transaction as they see it. */
export interface HookedTransaction {
	readonly hooks: MutationTransactionHooks;
	readonly tx: MutationSqlTransaction;
}

/** The database clock, as the adapter's expiry checks read it. */
export const DATABASE_NOW_MS = "CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)";

/** The hook view of one transaction of this adapter. */
export function sqliteMutationSql(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
): MutationSqlTransaction {
	return Object.freeze({
		dialect: "sqlite" as const,
		executor: context.sql,
		bounded: false,
		async query(sql: string, values: readonly MutationSqlValue[] = []) {
			const result = await transaction.query<SqlRow>(sql, values);
			return { rows: result.rows };
		},
		async now() {
			const row = first(
				await transaction.query<SqlRow>(`SELECT COALESCE(?, ${DATABASE_NOW_MS}) AS now_ms`, [
					context.options.clock?.now().getTime() ?? null,
				]),
			);
			const value = Number(row?.now_ms);
			if (!Number.isFinite(value)) throw new ConsistencyUnavailableError("dependency_unavailable");
			return Math.floor(value);
		},
	});
}

/** `withImmediateRetry` for a hooked mutation: attempts and pauses spend the hooks' one budget. */
export function withHookedImmediateRetry<T>(
	context: SqliteAdapterContext,
	hooks: MutationTransactionHooks,
	operation: (transaction: ImmediateSqliteTransaction, hooked: HookedTransaction) => Promise<T>,
): Promise<T> {
	return withImmediateRetryWithin(
		context.sql,
		async (transaction) => {
			// The hook facade never acquires the backend scope's worker attestation.
			const bound = isBoundAdapter(context);
			if (bound) remainingMutationBudget(hooks.deadline);
			const result = await operation(transaction, {
				hooks,
				tx: sqliteMutationSql(context, transaction),
			});
			if (bound) remainingMutationBudget(hooks.deadline);
			return result;
		},
		context.options.busyRetry ?? {},
		hooks.deadline,
	);
}

/** Register the adapter as one that honors mutation-transaction hooks on every write it makes. */
export function registerSqliteMutationTransactions(
	adapter: object,
	context: SqliteAdapterContext,
): void {
	registerMutationTransactionAdapter(adapter, {
		dialect: "sqlite",
		executor: context.sql,
		// SQLite has no server-enforced transaction timeout: absence is never proved.
		proof: async () => undefined,
	});
}
