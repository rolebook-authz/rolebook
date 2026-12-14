import { ConsistencyUnavailableError } from "@rolebook/sharing";
/**
 * Internal (no package export): the PostgreSQL lock and identity primitives shared by the
 * registration inspection (1B.2d.1, `membership-registration-inspection-checks.ts`) and the
 * structure inspection (1B.2d.2, `membership-structure-postgres.ts`). Pure: no checkout, pool,
 * connection or transaction. Every helper consumes only the statement function the owner of the
 * transaction supplies, so moving a check here never changes its statement trace.
 *
 * Every comparison below names its built-in operator (`OPERATOR(pg_catalog.<op>)`) on operands of
 * explicit `pg_catalog` types, and compares names in the "C" collation: the caller's own
 * `search_path`, which is never changed, cannot substitute an operator of another schema.
 */
import type { Row } from "./membership-evidence.js";

/** Transaction-local; applies to each lock wait separately. */
export const PG_LOCK_TIMEOUT = "SET LOCAL lock_timeout = '5s'";

/** This backend's current database. */
export const PG_CURRENT_DATABASE = `(SELECT d.oid FROM pg_catalog.pg_database d
		WHERE d.datname OPERATOR(pg_catalog.=) pg_catalog.current_database())`;

/**
 * The granted relation-level ACCESS SHARE locks this backend holds in the current database: the
 * mode `LOCK TABLE ... IN ACCESS SHARE MODE` and every plain read take. Predicate (`SIReadLock`)
 * entries are not counted: a SERIALIZABLE transaction's predicate locks can outlive it, still
 * listed under the pid of the connection it ran on.
 */
export const PG_OWN_ACCESS_SHARE_LOCKS = `l.pid OPERATOR(pg_catalog.=) pg_catalog.pg_backend_pid()
	AND l.database OPERATOR(pg_catalog.=) ${PG_CURRENT_DATABASE}
	AND l.locktype OPERATOR(pg_catalog.=) 'relation'::pg_catalog.text
	AND l.mode OPERATOR(pg_catalog.=) 'AccessShareLock'::pg_catalog.text
	AND l.granted`;

/** Only initdb catalog storage: later initdb objects in pg_catalog are views. */
export const PG_INITDB_CATALOG = `c.relnamespace OPERATOR(pg_catalog.=) 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid
	AND c.relowner OPERATOR(pg_catalog.=) 10::pg_catalog.oid
	AND (c.oid OPERATOR(pg_catalog.<) 12000::pg_catalog.oid
		OR (c.oid OPERATOR(pg_catalog.<) 16384::pg_catalog.oid AND c.relkind OPERATOR(pg_catalog.=) 'v'::pg_catalog."char"))`;

/**
 * The lock `l` is not on a system catalog, its TOAST table or that table's indexes. An exclusion
 * only (`NOT EXISTS`), never a join to `pg_class`: a relation created after this transaction's
 * snapshot is invisible in its catalog rows, yet its lock must still be reported.
 */
export const PG_NOT_CATALOG_RELATION_LOCK = `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
		WHERE ${PG_INITDB_CATALOG}
			AND l.relation OPERATOR(pg_catalog.<) 16384::pg_catalog.oid
			AND (c.oid OPERATOR(pg_catalog.=) l.relation
				OR (c.reltoastrelid OPERATOR(pg_catalog.<>) 0::pg_catalog.oid
					AND (c.reltoastrelid OPERATOR(pg_catalog.=) l.relation
						OR EXISTS (SELECT 1 FROM pg_catalog.pg_index i
							WHERE i.indrelid OPERATOR(pg_catalog.=) c.reltoastrelid
								AND i.indexrelid OPERATOR(pg_catalog.=) l.relation)))))`;

/**
 * The ACCESS SHARE locks this backend holds on relations other than the system catalogs (with their
 * TOAST storage). Once every relation is verified, exactly the verified relations: `LOCK TABLE`
 * on a view also locks every relation its query reads, so anything more means some locked name
 * denoted another relation than the one verified under it.
 */
export const PG_NON_CATALOG_ACCESS_SHARE_LOCKS = `SELECT l.relation::pg_catalog.text AS oid
FROM pg_catalog.pg_locks l
WHERE ${PG_OWN_ACCESS_SHARE_LOCKS}
	AND ${PG_NOT_CATALOG_RELATION_LOCK}`;

/** Every ACCESS SHARE relation lock this backend holds in the current database. */
export const PG_HELD_RELATION_LOCKS = `SELECT l.relation::pg_catalog.text AS oid
FROM pg_catalog.pg_locks l
WHERE ${PG_OWN_ACCESS_SHARE_LOCKS}`;

/** The relation OIDs a lock listing names; anything else is a thrown failure. */
export function lockedOids(rows: readonly Row[]): Set<string> {
	const oids = new Set<string>();
	for (const row of rows) {
		if (typeof row.oid !== "string")
			throw new ConsistencyUnavailableError("dependency_unavailable");
		oids.add(row.oid);
	}
	return oids;
}

/**
 * The relation OIDs a lock listing names, each exactly once. A duplicate, a missing or malformed
 * OID is a thrown failure, never collapsed into a set.
 */
export function distinctLockedOids(rows: readonly Row[]): Set<string> {
	const oids = new Set<string>();
	for (const row of rows) {
		const oid = row.oid;
		if (typeof oid !== "string" || !isOid(oid) || oids.has(oid))
			throw new ConsistencyUnavailableError("dependency_unavailable");
		oids.add(oid);
	}
	return oids;
}

/**
 * Exactly `expected` locked, nothing more and nothing less: else `dependency_unavailable`. The
 * expected set is the union of every relation verified under this transaction's locks.
 */
export function requireExactLocks(rows: readonly Row[], expected: ReadonlySet<string>): void {
	const held = distinctLockedOids(rows);
	if (held.size !== expected.size) throw new ConsistencyUnavailableError("dependency_unavailable");
	for (const oid of held)
		if (!expected.has(oid)) throw new ConsistencyUnavailableError("dependency_unavailable");
}

/** The largest PostgreSQL OID (`uint32`). */
const MAX_OID = 4_294_967_295;

/** A canonical positive decimal OID: no sign, no leading zero, within `uint32`. */
export function isOid(value: unknown): value is string {
	return typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= MAX_OID;
}

/** `value` as a canonical OID, else a thrown failure. */
export function requireOid(value: unknown): string {
	if (!isOid(value)) throw new ConsistencyUnavailableError("dependency_unavailable");
	return value;
}

/**
 * The array literal `{1,2,...}` of canonical OIDs, for one `$n::pg_catalog.oid[]` parameter of
 * the string-only statement interface. Only validated decimal OIDs ever enter it.
 */
export function oidArray(oids: Iterable<string>): string {
	const list: string[] = [];
	for (const oid of oids) list.push(requireOid(oid));
	return `{${list.join(",")}}`;
}

/**
 * The OIDs of a PostgreSQL `oid[]` / `int2vector`-as-text answer such as `{1,2}`; malformed text
 * is a thrown failure.
 */
export function parseIntegerArray(value: unknown): number[] {
	if (typeof value !== "string" || !/^\{(-?[0-9]{1,10}(,-?[0-9]{1,10})*)?\}$/.test(value))
		throw new ConsistencyUnavailableError("dependency_unavailable");
	const body = value.slice(1, -1);
	return body === "" ? [] : body.split(",").map(Number);
}

/** A PostgreSQL vector (`int2vector`, `oidvector`) in its text form `1 2 3`. */
export function parseVector(value: unknown): number[] {
	if (typeof value !== "string" || !/^(-?[0-9]{1,10}( -?[0-9]{1,10})*)?$/.test(value))
		throw new ConsistencyUnavailableError("dependency_unavailable");
	return value === "" ? [] : value.split(" ").map(Number);
}

/** The `code` of a driver error, if it has one. */
export function pgErrorCode(error: unknown): unknown {
	return typeof error === "object" && error !== null
		? (error as { readonly code?: unknown }).code
		: undefined;
}

/** A refused lock or read as a refusal; anything else (timeouts included) is thrown. */
export function pgLockRefusal(
	error: unknown,
): "relation_missing" | "privilege_missing" | "relation_incompatible" | undefined {
	switch (pgErrorCode(error)) {
		case "42P01": // undefined_table
		case "3F000": // invalid_schema_name
			return "relation_missing";
		case "42501": // insufficient_privilege
			return "privilege_missing";
		case "42809": // wrong_object_type
		case "0A000": // feature_not_supported
			return "relation_incompatible";
		default:
			return undefined;
	}
}

/** The single `LOCK TABLE ONLY` statement of one already-quoted qualified relation. */
export function pgLockStatement(qualified: string): string {
	return `LOCK TABLE ONLY ${qualified} IN ACCESS SHARE MODE`;
}
