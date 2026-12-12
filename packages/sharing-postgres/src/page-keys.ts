import type { PostgresResourceSqlType } from "./schema.js";
import { canonicalPostgresId, type PostgresAdapterContext, validPostgresId } from "./statements.js";

/** Construction and the strict page runner must admit the same descriptors. */
export function supportsListingKeys(context: PostgresAdapterContext): boolean {
	return context.tenantSqlType === "text" && context.tenantColumn !== context.idColumn;
}

/**
 * One normalized descriptor column. Bind UUIDs in their native type so equality and seeks
 * can use the original index. Only text hydration needs a byte-exact collation. Candidate
 * traversal keeps the application column's own ordering.
 */
function createPageKey(type: PostgresResourceSqlType) {
	return Object.freeze({
		column: (name: string) => (type === "uuid" ? name : `${name} COLLATE "C"`),
		scalar: (position: number) => `CAST($${position} AS ${type})`,
		array: (position: number) => `CAST($${position} AS ${type}[])`,
		canonical: (value: unknown): value is string =>
			validPostgresId(value, type) && canonicalPostgresId(value, type) === value,
	});
}

const keys = { text: createPageKey("text"), uuid: createPageKey("uuid") };

export function pageKey(type: PostgresResourceSqlType) {
	return keys[type];
}
