import type { ParameterizedSqliteExecutor, SqlRow } from "./sql.js";
const checked = new WeakMap<ParameterizedSqliteExecutor, "bun" | "libsql">();
export function registerCheckedLocalExecutor(
	executor: ParameterizedSqliteExecutor,
	kind: "bun" | "libsql" = "bun",
): void {
	checked.set(executor, kind);
}
export function isCheckedLocalSqliteExecutor(executor: ParameterizedSqliteExecutor): boolean {
	return checked.has(executor);
}

export function assertProtectedExecutorDatabase(
	executor: ParameterizedSqliteExecutor,
	databases: readonly SqlRow[],
): void {
	if (checked.get(executor) === "libsql") assertLibsqlFile(databases);
}

export function assertLibsqlFile(databases: readonly SqlRow[]): void {
	if (
		!databases.some(
			(database) =>
				database.name === "main" && typeof database.file === "string" && database.file.length > 0,
		)
	)
		throw new TypeError(
			"Local libSQL requires a file-backed main database; in-memory databases cannot preserve transaction state",
		);
}
