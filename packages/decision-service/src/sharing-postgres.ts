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
 * The part of the Sharing PostgreSQL package's `ParameterizedSqlExecutor` this provider uses. Any
 * `ParameterizedSqlExecutor` satisfies it; the provider issues only parameterized SELECT statements
 * and one `SET TRANSACTION READ ONLY` inside its serializable transaction.
 */
export interface PostgresSharingExecutor {
	query(
		sql: string,
		values?: readonly string[],
	): Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>;
	transaction<T>(
		options: { readonly isolationLevel: "serializable" },
		operation: (transaction: PostgresSharingExecutor) => Promise<T>,
	): Promise<T>;
}

export type PostgresSharingAuthorityOptions = SharingAuthorityOptions<PostgresSharingExecutor>;

const instantText = (expression: string): string =>
	`to_char(${expression} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const POSTGRES: SharingDialect<PostgresSharingExecutor> = {
	revisionPrefix: "pg",
	rules: {
		table: (value, path) => tableParts(value, path, 3).map(quote).join("."),
		// Like the Sharing package, its own tables are named unqualified (session search_path).
		owned: (name) => quote(name),
		prefix: (value, path) => identifier(value, path),
		// Like the Sharing package: the control schema defaults to the resource table's schema and
		// is required when the table is unqualified; the session search_path is never consulted.
		controlSchema(table, schema, path) {
			if (schema !== undefined) return quote(identifier(schema, `${path}.hierarchyControl.schema`));
			const parts = tableParts(table, `${path}.table`, 3);
			if (parts.length === 1)
				fail(`${path}.hierarchyControl.schema is required when ${path}.table is unqualified`);
			return quote(parts[parts.length - 2] as string);
		},
	},
	async snapshot(executor, operation) {
		return executor.transaction({ isolationLevel: "serializable" }, async (transaction) => {
			await transaction.query("SET TRANSACTION READ ONLY", []);
			return operation(async (sql, values) => (await transaction.query(sql, values)).rows);
		});
	},
	clockSource: "(SELECT clock_timestamp() AS ts)",
	clockMs: (ts) => `floor(extract(epoch FROM ${ts}) * 1000)::float8`,
	// UTC ISO text with all six fractional digits: independent of DateStyle and TimeZone, and read
	// back by `instant` to the exact microsecond, so expiry is judged at PostgreSQL's precision.
	clockInstant: (ts) => instantText(ts),
	// Both casts below go through `text` because postgres.js serializes a parameter by the type
	// PostgreSQL describes for it: a `timestamptz` one through a JavaScript `Date`, which drops the
	// microseconds, and a `jsonb` one through `JSON.stringify`, which encodes this text twice.
	instant: (param) => `${param}::text::timestamptz`,
	expired: (expression, now) => `(${expression} IS NOT NULL AND ${expression} <= ${now})`,
	instantText: (expression) => instantText(expression),
	param: (index) => `$${index}`,
	text: (expression) => `(${expression})::text`,
	jsonText: (expression) => `(${expression})::text`,
	holderMatch: (alias, param) =>
		`EXISTS (SELECT 1 FROM jsonb_array_elements(${param}::text::jsonb) AS holder(value) WHERE holder.value->>0 = ${alias}.subject_type AND holder.value->>1 = ${alias}.subject_id)`,
	boolean: (value) => (typeof value === "boolean" ? value : undefined),
};

/**
 * An `AuthorityProvider` that reads Rolebook Sharing's PostgreSQL tables: the active policy pointer,
 * the application resource row, the owner and member rows, and the complete local identity
 * projection, all in one read-only serializable transaction. Options are validated, copied and
 * frozen here; a defect throws a TypeError. See the package README, "Sharing authority providers".
 */
export function createPostgresSharingAuthorityProvider(
	options: PostgresSharingAuthorityOptions,
): AuthorityProvider {
	return createSharingAuthorityProvider(POSTGRES, options);
}
