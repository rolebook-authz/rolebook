/*
 * Errors that retired a SQLite executor (`createBunSqliteExecutor`) although they are SQLite's own
 * error for Rolebook's statement: SQLite rolled the transaction back by itself after it. The
 * executor reports such an error unchanged, so it can carry a busy code; the busy retry must never
 * run the operation again on an executor that is retired. This module imports nothing, so the
 * executor and the retry helpers can both reach it without an import cycle.
 */

const retiring = new WeakSet<object>();

/** Records that `error` retired its executor. */
export function markRetiringError(error: unknown): void {
	if (error && typeof error === "object") retiring.add(error);
}

/** Whether `error` itself (not its causes) retired its executor. */
export function isRetiringError(error: unknown): boolean {
	return !!error && typeof error === "object" && retiring.has(error);
}
