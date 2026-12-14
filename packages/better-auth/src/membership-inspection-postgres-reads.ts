import { ConsistencyUnavailableError } from "@rolebook/sharing";
/**
 * Internal (no package export): the fixed PostgreSQL row-read identity of the 1B.2d.3 combined
 * catalog inspection, shared by its registration, seed and state phases. Pure: no checkout, pool,
 * connection or transaction; every operation consumes only the statement function the owner of the
 * one SERIALIZABLE, rollback-only transaction supplies, and none hands that function on.
 *
 * Each read proves its target, whatever number of rows it returns:
 *
 * - Before the statement, this backend's non-catalog ACCESS SHARE relation locks must be exactly the
 *   running accepted set (initially every verified base relation).
 * - The statement reads `FROM ONLY <qualified target> AS r RIGHT JOIN (VALUES (1)) AS one(k) ON
 *   true`, projecting `r.tableoid`, a strict null-extension marker and the parsed relation's row
 *   type (`pg_typeof(CASE WHEN false THEN r.* END)`, the whole-row variable in a constant-false
 *   branch, never returned or serialized). An empty table yields one sentinel row whose row type
 *   must still be the target's `pg_class.reltype`, so an empty read routed to another relation
 *   (an already locked namesake in another schema) is detected; every real row must carry the
 *   target's OID and row type. The OID equality is never put in `WHERE`, which could turn a wrong
 *   table into an empty one.
 * - After the statement, before any value is interpreted: no accepted lock may be missing, and each
 *   added lock must be on the target's own index, TOAST table or TOAST index; only validated
 *   additions are carried forward. A lock without a visible `pg_class` row stays in the comparison.
 * - A refused read (`42501`) is reported to the caller, which ends the operation without another
 *   statement; identity loss (`3F000`, `42P01`, `42809`, `0A000`) throws `dependency_unavailable`;
 *   every other failure propagates unchanged.
 *
 * The final resolution re-resolves every qualified and planned bare name and checks the accumulated
 * lock accounting once more before a clean observation.
 *
 * Every comparison names its built-in operator on explicitly typed `pg_catalog` operands and never
 * changes the caller's `search_path`. OIDs enter a statement only as validated `{1,2}` literals.
 */
import {
	type Column,
	type Row,
	render,
	requireUtf8,
	statementColumns,
} from "./membership-evidence.js";
import {
	distinctLockedOids,
	isOid,
	oidArray,
	PG_CURRENT_DATABASE,
	PG_INITDB_CATALOG,
	PG_OWN_ACCESS_SHARE_LOCKS,
	pgErrorCode,
	requireExactLocks,
	requireOid,
} from "./membership-inspection-postgres-identity.js";
import type { InspectionQuery } from "./membership-inspection-sqlite-metadata.js";

function fail(): never {
	throw new ConsistencyUnavailableError("dependency_unavailable");
}

const EQ = "OPERATOR(pg_catalog.=)";
const NE = "OPERATOR(pg_catalog.<>)";

/** One verified relation a read may target. */
export interface PgReadTarget {
	readonly oid: string;
	/** The quoted, schema-qualified relation. */
	readonly sql: string;
}

/** A read's rows (the empty sentinel stripped), or the refusal of an unprivileged read. */
export type PgRead =
	| { readonly refused: false; readonly rows: readonly Row[] }
	| { readonly refused: true };

/** The read's identity columns. */
const ROW_RELATION = "rb_tableoid";
const ROW_EMPTY = "rb_empty";
const ROW_TYPE = "rb_type";

/** After verification, a failed name or kind can only be a concurrent swap. */
const PG_SWAPPED = new Set<unknown>(["3F000", "42P01", "42809", "0A000"]);

/**
 * The storage of the system catalogs, materialized once per statement: each initdb `pg_catalog` relation,
 * its TOAST table and that table's indexes. Excluding a lock by anti-join on this set removes
 * exactly what `PG_NOT_CATALOG_RELATION_LOCK` removes, but with one catalog scan per statement
 * instead of one per held lock (each guarded read runs two lock statements, and a large catalog
 * holds thousands of locks). Still an exclusion only: a lock without a visible `pg_class` row
 * stays in the answer.
 */
const CATALOG_STORAGE = `WITH k AS MATERIALIZED (
	SELECT c.oid FROM pg_catalog.pg_class c
	WHERE ${PG_INITDB_CATALOG}
	UNION ALL
	SELECT c.reltoastrelid FROM pg_catalog.pg_class c
	WHERE ${PG_INITDB_CATALOG}
		AND c.reltoastrelid ${NE} 0::pg_catalog.oid
	UNION ALL
	SELECT i.indexrelid FROM pg_catalog.pg_class c
	JOIN pg_catalog.pg_index i ON i.indrelid ${EQ} c.reltoastrelid
	WHERE ${PG_INITDB_CATALOG}
		AND c.reltoastrelid ${NE} 0::pg_catalog.oid)`;
const NOT_CATALOG_STORAGE = `NOT EXISTS (SELECT 1 FROM k WHERE k.oid ${EQ} l.relation AND k.oid OPERATOR(pg_catalog.<) 16384::pg_catalog.oid)`;

/** This backend's non-catalog ACCESS SHARE relation locks. */
const PG_ACCESS_SHARE = `${CATALOG_STORAGE}
SELECT l.relation::pg_catalog.text AS oid
FROM pg_catalog.pg_locks l
WHERE ${PG_OWN_ACCESS_SHARE_LOCKS}
	AND ${NOT_CATALOG_STORAGE}`;

const OWNED_BY_TARGET = `(l.relation ${EQ} $1::pg_catalog.oid
		OR EXISTS (SELECT 1 FROM pg_catalog.pg_index i
			WHERE i.indrelid ${EQ} $1::pg_catalog.oid AND i.indexrelid ${EQ} l.relation)
		OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c
			WHERE c.oid ${EQ} $1::pg_catalog.oid AND c.reltoastrelid ${NE} 0::pg_catalog.oid
				AND (c.reltoastrelid ${EQ} l.relation
					OR EXISTS (SELECT 1 FROM pg_catalog.pg_index t
						WHERE t.indrelid ${EQ} c.reltoastrelid AND t.indexrelid ${EQ} l.relation))))`;
const PG_LOCKS_FOR_TARGET = `${CATALOG_STORAGE}
SELECT l.relation::pg_catalog.text AS oid, ${OWNED_BY_TARGET} AS own
FROM pg_catalog.pg_locks l
WHERE ${PG_OWN_ACCESS_SHARE_LOCKS}
	AND ${NOT_CATALOG_STORAGE}`;

/**
 * This backend's non-catalog ROW SHARE locks (a `FOR SHARE` probe's), each with whether it is the
 * target `$1` or its own index or TOAST storage, which planning the probe may open in that mode.
 */
const PG_ROW_SHARE_FOR_TARGET = `${CATALOG_STORAGE}
SELECT l.relation::pg_catalog.text AS oid, ${OWNED_BY_TARGET} AS own
FROM pg_catalog.pg_locks l
WHERE l.pid ${EQ} pg_catalog.pg_backend_pid()
	AND l.database ${EQ} ${PG_CURRENT_DATABASE}
	AND l.locktype ${EQ} 'relation'::pg_catalog.text
	AND l.mode ${EQ} 'RowShareLock'::pg_catalog.text
	AND l.granted
	AND ${NOT_CATALOG_STORAGE}`;

/** The composite row type of each verified relation, from the catalog alone. */
const PG_ROW_TYPES = `SELECT c.oid::pg_catalog.text AS oid, c.reltype::pg_catalog.text AS reltype
FROM pg_catalog.pg_class c
WHERE c.oid ${EQ} ANY ($1::pg_catalog.oid[])`;

/** The final resolution batch: `$1` a JSON array of `{o, q, b}`. */
const PG_FINAL_RESOLUTION = `SELECT r.o::pg_catalog.text AS ordinal,
	pg_catalog.to_regclass(r.q)::pg_catalog.oid::pg_catalog.text AS qualified,
	pg_catalog.to_regclass(r.b)::pg_catalog.oid::pg_catalog.text AS bare
FROM pg_catalog.json_to_recordset($1::pg_catalog.json) AS r(o pg_catalog.int4, q pg_catalog.text, b pg_catalog.text)`;

/**
 * The guarded read state of one composed transaction: the accepted non-catalog ACCESS SHARE set
 * and each verified relation's row type. Created once per inspection, never shared, never kept.
 */
export class PgReadGuard {
	readonly #accepted: Set<string>;
	/** The ROW SHARE locks accepted so far: probed targets and their own auxiliary storage. */
	readonly #rowShare = new Set<string>();
	readonly #rowTypes: ReadonlyMap<string, string>;

	private constructor(accepted: Set<string>, rowTypes: ReadonlyMap<string, string>) {
		this.#accepted = accepted;
		this.#rowTypes = rowTypes;
	}

	/**
	 * The guard over `verified` (every verified base relation, each exactly once): one catalog-only
	 * batch reads their row types, which must be distinct and nonzero.
	 */
	static async create(query: InspectionQuery, verified: readonly string[]): Promise<PgReadGuard> {
		const accepted = new Set<string>();
		for (const oid of verified) {
			if (accepted.has(requireOid(oid))) fail();
			accepted.add(oid);
		}
		const rows = await query(PG_ROW_TYPES, [oidArray(accepted)]);
		if (rows.length !== accepted.size) fail();
		const rowTypes = new Map<string, string>();
		const types = new Set<string>();
		for (const row of rows) {
			const oid = requireOid(row.oid);
			const type = requireOid(row.reltype);
			if (!accepted.has(oid) || rowTypes.has(oid) || types.has(type)) fail();
			rowTypes.set(oid, type);
			types.add(type);
		}
		return new PgReadGuard(accepted, rowTypes);
	}

	/** Before a statement: exactly the accepted ACCESS SHARE set is held. */
	async expectExact(query: InspectionQuery): Promise<void> {
		requireExactLocks(await query(PG_ACCESS_SHARE, []), this.#accepted);
	}

	/**
	 * After a statement on `target`: nothing accepted went missing, and every new lock is the
	 * target's own index or TOAST storage; those additions are accepted from now on.
	 */
	async acceptDelta(query: InspectionQuery, target: string): Promise<void> {
		const rows = await query(PG_LOCKS_FOR_TARGET, [requireOid(target)]);
		const held = distinctLockedOids(rows);
		for (const oid of this.#accepted) if (!held.has(oid)) fail();
		const added: string[] = [];
		for (const row of rows) {
			const oid = row.oid as string;
			if (this.#accepted.has(oid)) continue;
			if (row.own !== true) fail();
			added.push(oid);
		}
		for (const oid of added) this.#accepted.add(oid);
	}

	/**
	 * After a `FOR SHARE` probe of `target`: the target holds ROW SHARE, nothing accepted earlier
	 * went missing, and every other new ROW SHARE lock is the target's own index or TOAST storage.
	 */
	async acceptRowShare(query: InspectionQuery, target: string): Promise<void> {
		const oid = requireOid(target);
		const rows = await query(PG_ROW_SHARE_FOR_TARGET, [oid]);
		const held = distinctLockedOids(rows);
		if (!held.has(oid)) fail();
		for (const accepted of this.#rowShare) if (!held.has(accepted)) fail();
		const added: string[] = [];
		for (const row of rows) {
			const lock = row.oid as string;
			if (this.#rowShare.has(lock)) continue;
			if (row.own !== true) fail();
			added.push(lock);
		}
		for (const lock of added) this.#rowShare.add(lock);
	}

	/**
	 * One guarded read of `target`: `columns` projected from `r`, at most `limit` rows. Returns the
	 * real rows (an empty target gives none), or `{ refused: true }` for `42501`.
	 */
	async read(
		query: InspectionQuery,
		target: PgReadTarget,
		columns: readonly Column[],
		limit: number,
	): Promise<PgRead> {
		const rowType = this.#rowTypes.get(target.oid);
		if (rowType === undefined || !Number.isInteger(limit) || limit < 1) fail();
		await this.expectExact(query);
		const identity: Column[] = [
			{ sql: "r.tableoid::pg_catalog.text", alias: ROW_RELATION },
			{ sql: "r.tableoid IS NULL", alias: ROW_EMPTY },
			{
				sql: "pg_catalog.pg_typeof(CASE WHEN false THEN r.* END)::pg_catalog.oid::pg_catalog.text",
				alias: ROW_TYPE,
			},
		];
		const sql = `SELECT ${render([...columns, ...identity, ...statementColumns("postgres", false)])}
FROM ONLY ${target.sql} AS r RIGHT JOIN (VALUES (1)) AS one(k) ON true
LIMIT ${limit}`;
		let rows: readonly Row[];
		try {
			rows = await query(sql, []);
		} catch (error) {
			const code = pgErrorCode(error);
			if (code === "42501") return { refused: true };
			if (PG_SWAPPED.has(code)) fail();
			throw error;
		}
		// The lock delta before any value is interpreted.
		await this.acceptDelta(query, target.oid);
		return { refused: false, rows: realRows(rows, target.oid, rowType, limit) };
	}
}

/** The real rows of one guarded read; the one empty sentinel is stripped. */
function realRows(
	rows: readonly Row[],
	oid: string,
	rowType: string,
	limit: number,
): readonly Row[] {
	if (rows.length === 0 || rows.length > limit) fail();
	for (const row of rows) {
		requireUtf8(row);
		if (row[ROW_TYPE] !== rowType) fail();
		const empty = row[ROW_EMPTY];
		if (empty !== true && empty !== false) fail();
		if (empty !== (row[ROW_RELATION] === null)) fail();
	}
	const first = rows[0] as Row;
	if (first[ROW_EMPTY] === true) {
		if (rows.length !== 1) fail();
		return [];
	}
	for (const row of rows) if (row[ROW_EMPTY] !== false || row[ROW_RELATION] !== oid) fail();
	return rows;
}

/** One verified relation for the final resolution: its ordinal, qualified and bare names. */
export interface PgResolvedIdentity {
	readonly oid: string;
	readonly sql: string;
	/** The quoted bare name a consumer resolves through `search_path`, or `null`. */
	readonly bare: string | null;
}

/**
 * The final resolution: every qualified name, and every planned bare name, must still resolve to
 * its verified OID, and the lock set must be exactly the guard's accepted set. Any difference is a
 * contradiction after verification and throws `dependency_unavailable`.
 */
export async function pgFinalResolution(
	query: InspectionQuery,
	identities: readonly PgResolvedIdentity[],
	guard: PgReadGuard,
): Promise<void> {
	for (const identity of identities) if (!isOid(identity.oid)) fail();
	const rows = await query(PG_FINAL_RESOLUTION, [
		JSON.stringify(
			identities.map((identity, ordinal) => ({ o: ordinal, q: identity.sql, b: identity.bare })),
		),
	]);
	if (rows.length !== identities.length) fail();
	const seen = new Set<number>();
	for (const row of rows) {
		const ordinal = typeof row.ordinal === "string" ? Number(row.ordinal) : Number.NaN;
		const identity = identities[ordinal];
		if (identity === undefined || seen.has(ordinal)) fail();
		seen.add(ordinal);
		if (row.qualified !== identity.oid) fail();
		if (identity.bare !== null && row.bare !== identity.oid) fail();
	}
	await guard.expectExact(query);
}
