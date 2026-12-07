import { createSharingAuthorityProvider, type SharingDialect } from "./sharing-authority/core.js";
import {
	fail,
	identifier,
	quote,
	type SharingAuthorityOptions,
	tableParts,
} from "./sharing-authority/options.js";
import type { AuthorityProvider } from "./types.js";

export type {
	SharingAuthorityResource,
	SharingScopeBinding,
	SharingTableName,
} from "./sharing-authority/options.js";

/**
 * The part of the Sharing SQLite package's `ParameterizedSqliteExecutor` this provider uses. Any
 * `ParameterizedSqliteExecutor` satisfies it; the provider issues only parameterized SELECT
 * statements inside one deferred (read snapshot) transaction.
 */
export interface SqliteSharingExecutor {
	query(
		sql: string,
		values?: readonly string[],
	): Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>;
	transaction<T>(
		options: { readonly behavior: "deferred" },
		operation: (transaction: SqliteSharingExecutor) => Promise<T>,
	): Promise<T>;
}

export type SqliteSharingAuthorityOptions = SharingAuthorityOptions<SqliteSharingExecutor>;

const SHARING_TABLE_PREFIX = /^[a-z_][a-z0-9_]*$/;

/** The Sharing SQLite clock expression (`SQLITE_CLOCK_MS`): integer Unix milliseconds. */
const SQLITE_CLOCK_MS =
	"CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)";

/** Every table is read from `main`, as the Sharing package does, so a TEMP shadow is never read. */
function mainTable(value: unknown, path: string): string {
	const parts = tableParts(value, path, 2);
	if (parts.length === 2 && parts[0] !== "main") fail(`${path} must be in the main schema`);
	return `"main".${quote(parts[parts.length - 1] as string)}`;
}

const SQLITE: SharingDialect<SqliteSharingExecutor> = {
	revisionPrefix: "sqlite",
	rules: {
		table: mainTable,
		owned: (name) => `"main".${quote(name)}`,
		prefix(value, path) {
			const prefix = identifier(value, path);
			if (!SHARING_TABLE_PREFIX.test(prefix))
				fail(`${path} must use only lowercase letters, digits and '_'`);
			return prefix;
		},
		// The Sharing SQLite package keeps its hierarchy control tables in `main`.
		controlSchema(_table, schema, path) {
			if (schema !== undefined && schema !== "main")
				fail(`${path}.hierarchyControl.schema must be main`);
			return `"main"`;
		},
	},
	async snapshot(executor, operation) {
		return executor.transaction({ behavior: "deferred" }, (transaction) =>
			operation(async (sql, values) => (await transaction.query(sql, values)).rows),
		);
	},
	// Sharing SQLite stores instants as integer Unix milliseconds, its clock's own precision.
	clockSource: `(SELECT ${SQLITE_CLOCK_MS} AS ts)`,
	clockMs: (ts) => ts,
	clockInstant: (ts) => `CAST(${ts} AS TEXT)`,
	instant: (param) => `CAST(${param} AS INTEGER)`,
	// An INTEGER is epoch milliseconds and NULL never expires; anything else is not a boolean.
	expired: (expression, now) =>
		`CASE typeof(${expression}) WHEN 'integer' THEN ${expression} <= ${now} WHEN 'null' THEN 0 ELSE 'invalid' END`,
	instantText: (expression) => `CAST(${expression} AS TEXT)`,
	param: () => "?",
	text: (expression) => `CAST(${expression} AS TEXT)`,
	jsonText: (expression) =>
		`CASE typeof(${expression}) WHEN 'text' THEN ${expression} ELSE NULL END`,
	holderMatch: (alias, param) =>
		`EXISTS (SELECT 1 FROM json_each(${param}) AS holder WHERE json_extract(holder.value, '$[0]') = ${alias}.subject_type AND json_extract(holder.value, '$[1]') = ${alias}.subject_id)`,
	boolean: (value) => (value === 1 ? true : value === 0 ? false : undefined),
};

/**
 * An `AuthorityProvider` that reads Rolebook Sharing's SQLite tables: the active policy pointer,
 * the application resource row, the owner and member rows, and the complete local identity
 * projection, all in one deferred read transaction. Options are validated, copied and frozen here;
 * a defect throws a TypeError. See the package README, "Sharing authority providers".
 */
export function createSqliteSharingAuthorityProvider(
	options: SqliteSharingAuthorityOptions,
): AuthorityProvider {
	return createSharingAuthorityProvider(SQLITE, options);
}
