import type { ParameterizedSqliteExecutor, SqlRow, SqlValue } from "@rolebook/sharing-sqlite";

/*
 * Test setup and reads through Rolebook's executor, which is the only user of its connection.
 * Each call runs one statement: a prepared statement runs only the first statement of its SQL.
 */

type Bound = SqlValue | readonly SqlValue[];
const bound = (values: readonly Bound[]): SqlValue[] =>
	values.length === 1 && Array.isArray(values[0])
		? [...(values[0] as readonly SqlValue[])]
		: (values as SqlValue[]);

/** One statement, as bun's `Database.run(sql, ...values)` would run it. */
export async function sqlRun(
	executor: ParameterizedSqliteExecutor,
	sql: string,
	...values: Bound[]
): Promise<{ readonly changes: number }> {
	return { changes: (await executor.query(sql, bound(values))).rowCount };
}

/** Every row, as bun's `query(sql).all(...values)` would return them. */
export async function sqlAll<T = SqlRow>(
	executor: ParameterizedSqliteExecutor,
	sql: string,
	...values: Bound[]
): Promise<T[]> {
	return (await executor.query(sql, bound(values))).rows as T[];
}

/** The first row or null, as bun's `query(sql).get(...values)` would return it. */
export async function sqlGet<T = SqlRow>(
	executor: ParameterizedSqliteExecutor,
	sql: string,
	...values: Bound[]
): Promise<T | null> {
	return ((await executor.query(sql, bound(values))).rows[0] as T | undefined) ?? null;
}
