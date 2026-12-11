import { types } from "node:util";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { Sql, TransactionSql } from "postgres";
import {
	commitWasRejected,
	DetachedPostgresTransactionError,
	PostgresCommitOutcomeUnknownError,
} from "./pg-executor.js";
import {
	asSerializablePostgresTransaction,
	assertSerializableIsolation,
	registerIsolationVerifiedExecutor,
	type ParameterizedSqlExecutor,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "./sql.js";

/** Only the pool has begin(). An existing TransactionSql cannot supply it. */
export type PostgresJsClient = Pick<Sql, "begin" | "unsafe" | "array">;

const executors = new WeakSet<ParameterizedSqlExecutor>();

/** This proves only the transaction boundary, never the strict pg read lease. */
export function isPostgresJsExecutor(executor: ParameterizedSqlExecutor): boolean {
	return executors.has(executor);
}

async function query<TRow extends SqlRow>(
	client: Pick<TransactionSql, "unsafe" | "array">,
	sql: string,
	values: readonly SqlValue[] = [],
): Promise<SqlResult<TRow>> {
	const parameters = values.map((value) => {
		if (value instanceof Date) return new Date(value.getTime());
		if (typeof value === "object" && value !== null) return client.array([...value], 25);
		return value;
	});
	const rows = await client.unsafe<TRow[]>(sql, parameters);
	return { rows: [...rows], rowCount: rows.count ?? 0 };
}

async function run<T>(
	connection: TransactionSql,
	operation: (tx: SerializablePostgresTransaction) => Promise<T>,
): Promise<T> {
	let active = true;
	let failed: { error: unknown } | undefined;
	const pending = new Set<Promise<unknown>>();
	const tx = asSerializablePostgresTransaction(
		Object.freeze({
			query<TRow extends SqlRow>(sql: string, values?: readonly SqlValue[]) {
				if (!active) return Promise.reject(new DetachedPostgresTransactionError());
				if (failed) return Promise.reject(failed.error);
				const running = query<TRow>(connection, sql, values);
				pending.add(running);
				void running.then(
					() => pending.delete(running),
					(error) => {
						failed ??= { error };
						pending.delete(running);
					},
				);
				return running;
			},
			async transaction(): Promise<never> {
				if (!active) throw new DetachedPostgresTransactionError();
				const error = new TypeError("Nested transactions are unsupported");
				failed ??= { error };
				throw error;
			},
		}),
	);
	try {
		await assertSerializableIsolation(tx);
		const value = await operation(tx);
		if (pending.size) throw new TypeError("Transaction queries must be awaited");
		if (failed) throw failed.error;
		return value;
	} finally {
		active = false;
		if (pending.size) await Promise.allSettled(pending);
	}
}

/** The application owns the postgres.js pool. begin reserves one connection until commit or rollback. */
export function createPostgresJsExecutor(client: PostgresJsClient): ParameterizedSqlExecutor {
	if (
		types.isProxy(client) ||
		typeof client?.begin !== "function" ||
		typeof client.unsafe !== "function" ||
		typeof client.array !== "function"
	)
		throw new TypeError("Expected a postgres.js pool");
	const executor: ParameterizedSqlExecutor = Object.freeze({
		query<TRow extends SqlRow>(sql: string, values?: readonly SqlValue[]) {
			return query<TRow>(client, sql, values);
		},
		async transaction<T>(
			options: PostgresTransactionOptions,
			operation: (tx: SerializablePostgresTransaction) => Promise<T>,
		): Promise<T> {
			if (options.isolationLevel !== "serializable")
				throw new ConsistencyUnavailableError("unsupported_isolation");
			let committing = false;
			try {
				const result = await client.begin("isolation level serializable", async (connection) => {
					const value = await run(connection, operation);
					committing = true;
					// postgres.js treats an array callback result as a batch of promises.
					return { value };
				});
				return result.value;
			} catch (error) {
				if (committing && !commitWasRejected(error))
					throw new PostgresCommitOutcomeUnknownError(error);
				throw error;
			}
		},
	});
	registerIsolationVerifiedExecutor(executor);
	executors.add(executor);
	return executor;
}
