/**
 * Startup check for the adapter-owned tables, which are always named without a schema and so are
 * resolved through the session's `search_path`. A migration role and an application role whose
 * `search_path` differs could otherwise create one set of sharing, policy and journal tables and
 * read another (or a same-named copy in a schema earlier on the path, or a temporary table).
 */
import { policyStoreFamilyTables } from "./policy-catalog.js";
import {
	ACCESS_DELIVERY_ORIGIN_TABLE,
	assertIdentifierPart,
	type PostgresResourceDescriptor,
	sharingTables,
} from "./schema.js";
import type { ParameterizedSqlExecutor } from "./sql.js";

export interface PostgresSearchPathCheckOptions {
	/**
	 * The schema the migrations created the adapter-owned tables in. Every table must resolve
	 * there through this connection's `search_path`. Compared exactly (a case-sensitive name).
	 */
	readonly expectedSchema: string;
	/**
	 * Each descriptor's sharing tables, and the shared descriptor-binding and delivery-origin
	 * tables, are checked.
	 */
	readonly resources?: readonly Pick<PostgresResourceDescriptor, "sharingTablePrefix">[];
	/** The policy-store `tablePrefix` (`createPostgresPolicyStore`), when one is used. */
	readonly policyStoreTablePrefix?: string;
	/** The protected-write `journalPrefix` / `tablePrefix`, when protected writes are used. */
	readonly journalPrefix?: string;
}

export interface PostgresSearchPathResolution {
	readonly table: string;
	/** The schema the unqualified name resolves to on this connection, or `null` for none. */
	readonly resolvedSchema: string | null;
}

/** Some adapter-owned table does not resolve to the expected schema on this connection. */
export class PostgresSearchPathError extends Error {
	readonly code = "SEARCH_PATH_MISMATCH" as const;
	constructor(
		readonly expectedSchema: string,
		readonly mismatches: readonly PostgresSearchPathResolution[],
	) {
		super(
			`Rolebook sharing tables do not resolve to schema "${expectedSchema}" through this connection's search_path: ${mismatches
				.map(
					({ table, resolvedSchema }) =>
						`${table} -> ${resolvedSchema === null ? "missing" : `"${resolvedSchema}"`}`,
				)
				.join(", ")}`,
		);
		this.name = "PostgresSearchPathError";
	}
}

/** The protected-write journal's tables for `prefix`, as `createProtectedWriteMigrations` names them. */
export function protectedWriteJournalTables(prefix: string): readonly string[] {
	assertIdentifierPart(prefix);
	const tables = ["receipt_v1", "outbox_v1", "dead_v1", "actions_v1"].map(
		(suffix) => `${prefix}_${suffix}`,
	);
	for (const table of tables) assertIdentifierPart(table);
	return tables;
}

/**
 * The schema each unqualified name resolves to, exactly as an unqualified reference in the
 * adapter's SQL would resolve it on this connection: `pg_temp` first, then `search_path`.
 */
export const RESOLVE_TABLE_SCHEMAS_SQL = `SELECT requested.table_name,
	resolved_namespace.nspname AS resolved_schema
FROM unnest($1::text[]) WITH ORDINALITY AS requested(table_name, position)
LEFT JOIN pg_catalog.pg_class resolved_class
	ON resolved_class.oid = to_regclass(quote_ident(requested.table_name))
LEFT JOIN pg_catalog.pg_namespace resolved_namespace
	ON resolved_namespace.oid = resolved_class.relnamespace
ORDER BY requested.position`;

/**
 * Verifies that every adapter-owned table named by `options` resolves, through this executor's
 * `search_path`, to `options.expectedSchema`, and throws `PostgresSearchPathError` listing every
 * table that is missing or resolves elsewhere. Run it at startup with the application's executor,
 * and after migrating with the migration role's, passing the same `expectedSchema` to both. It
 * checks the connection it runs on: give every pooled connection the same `search_path` (set it on
 * the role or database, not per session).
 */
export async function assertPostgresSharingSearchPath(
	executor: Pick<ParameterizedSqlExecutor, "query">,
	options: PostgresSearchPathCheckOptions,
): Promise<readonly PostgresSearchPathResolution[]> {
	const expectedSchema = options.expectedSchema;
	assertIdentifierPart(expectedSchema);
	const tables = new Set<string>();
	for (const resource of options.resources ?? []) {
		for (const table of Object.values(sharingTables(resource as PostgresResourceDescriptor)))
			tables.add(table);
		// The sharing migration also records the cluster its audit positions belong to.
		tables.add(ACCESS_DELIVERY_ORIGIN_TABLE);
	}
	if (options.policyStoreTablePrefix !== undefined) {
		// All eight policy tables: a header or catalog resolving elsewhere would pass here and then
		// fail the policy reader (policy_profile_mismatch).
		for (const table of policyStoreFamilyTables(options.policyStoreTablePrefix)) tables.add(table);
	}
	if (options.journalPrefix !== undefined) {
		for (const table of protectedWriteJournalTables(options.journalPrefix)) tables.add(table);
	}
	if (tables.size === 0)
		throw new TypeError("Search-path check requires resources, a policy store or a journal");
	const requested = [...tables];
	const rows = (await executor.query(RESOLVE_TABLE_SCHEMAS_SQL, [requested])).rows;
	if (rows.length !== requested.length)
		throw new TypeError("Search-path check returned an unexpected number of rows");
	const resolutions = requested.map((table, index): PostgresSearchPathResolution => {
		const row = rows[index];
		const resolvedSchema = row?.resolved_schema;
		if (
			row?.table_name !== table ||
			(resolvedSchema !== null && typeof resolvedSchema !== "string")
		)
			throw new TypeError("Search-path check returned an unexpected row");
		return Object.freeze({ table, resolvedSchema });
	});
	const mismatches = resolutions.filter(
		(resolution) => resolution.resolvedSchema !== expectedSchema,
	);
	if (mismatches.length > 0) throw new PostgresSearchPathError(expectedSchema, mismatches);
	return Object.freeze(resolutions);
}
