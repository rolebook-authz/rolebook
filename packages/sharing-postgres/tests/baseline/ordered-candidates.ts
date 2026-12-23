/**
 * Experiment, not shipped: the ordered per-principal candidate scan. It lives under `tests/` because
 * nothing in production calls it, so the published package holds no part of it.
 * {@link listOrderedCandidatesInTransaction} runs it through the production listing. ROLEBOOK-198
 * moves this file into `src` together with its first production caller.
 *
 * The legacy union collects every row of every principal before it sorts and limits, because a
 * per-branch ORDER BY uses the sharing tables' collation and the cursor uses the application
 * column's. The scan here orders and limits each principal's rows first. That returns the same page
 * only when all three resource ID columns sort in byte order, and it can stop early only when the
 * subject indexes store that order. {@link proveOrderedCandidatePlan} reads both facts from the
 * catalog; anything it does not recognize keeps the legacy union. The proof covers the order, not
 * the plan: PostgreSQL may still read and sort a principal's rows when it estimates that is cheaper.
 */
import { types } from "node:util";
import { MAX_OPAQUE_ID_LENGTH } from "@rolebook/sharing";
import { storageInheriting } from "../../src/inherited-flat-refusal.js";
import { boundAdapter } from "../../src/membership-bridge.js";
import { listCandidatesInTransaction, utf16UnitCountSql } from "../../src/reads.js";
import type { ParameterizedSqlExecutor, SqlRow, SqlValue } from "../../src/sql.js";
import type { PostgresAdapterContext } from "../../src/statements.js";

type ListInput = Parameters<typeof listCandidatesInTransaction>[1];
/** The key-scan argument of the production listing, whose type `reads.ts` does not export. */
export type KeyScan = NonNullable<Parameters<typeof listCandidatesInTransaction>[2]>;

/**
 * A copy of the private predicate in `reads.ts`. The tests compare whole legacy statements built
 * with it against the ones production sends, so a change there fails here.
 */
export function representableTextIdSql(column: string): string {
	const bytes = `octet_length(${column})`;
	const units = utf16UnitCountSql(`convert_to(${column}, 'UTF8')`);
	return `${bytes} BETWEEN 1 AND ${4 * MAX_OPAQUE_ID_LENGTH} AND (${bytes} <= ${MAX_OPAQUE_ID_LENGTH} OR ${units} <= ${MAX_OPAQUE_ID_LENGTH})`;
}

/** One key column of an index. An expression key has no column, so its names are null. */
export interface OrderedIndexSlot {
	readonly position: number;
	readonly attname: string | null;
	readonly opclass_schema: string;
	readonly opclass_name: string;
	readonly opclass_default: boolean;
	readonly indoption: number;
	readonly indcollation: number;
	readonly attcollation: number | null;
}

export interface OrderedIndexProof {
	readonly amname: string;
	readonly natts: number;
	readonly nkeyatts: number;
	/** Every state flag the index needs, combined in SQL. */
	readonly flags: boolean;
	readonly slots: readonly OrderedIndexSlot[];
}

/** The three relation OIDs (`pg_class.oid`) proven by {@link proveOrderedCandidatePlan}. */
export interface OrderedCandidateRelations {
	readonly application: string;
	readonly owner: string;
	readonly member: string;
}

/** One row of {@link orderedProofSql}. `reloid` and `attcollation` are `bigint`, which drivers may return as text. */
export interface OrderedProofRow extends SqlRow {
	readonly role: string;
	readonly column_name: string;
	readonly relkind: string;
	readonly rel_has_subclass: boolean;
	readonly reloid: string | number | bigint;
	readonly is_text_type: boolean;
	readonly attcollation: string | number | bigint;
	readonly provider: string;
	readonly deterministic: boolean;
	readonly coll_collate: string | null;
	readonly coll_locale: string | null;
	readonly db_collate: string | null;
	readonly db_provider: string | null;
	readonly db_locale: string | null;
	/** Column names sorted in byte order; `primary_key.slots` carries the physical order. */
	readonly primary_key_columns: readonly string[] | null;
	readonly primary_key: OrderedIndexProof | null;
	readonly subject_index: OrderedIndexProof | null;
}

/** Valid only for the context and transaction it was read in. */
export interface OrderedCandidateProof {
	readonly accepted: boolean;
	readonly relations?: OrderedCandidateRelations;
}

const RESOURCE_ID = "resource_id";
const SUBJECT_INDEX_KEYS = ["tenant_id", "subject_type", "subject_id", RESOURCE_ID] as const;
const PRIMARY_KEYS = {
	owner: ["tenant_id", RESOURCE_ID],
	member: ["tenant_id", RESOURCE_ID, "subject_type", "subject_id"],
} as const;

const VALID_INDEX_SQL =
	"i.indisvalid AND i.indisready AND i.indislive AND i.indpred IS NULL AND i.indexprs IS NULL AND pg_catalog.pg_get_indexdef(i.indexrelid) IS NOT NULL";

/** SQL expression: index `i` as an {@link OrderedIndexProof}. Its vectors are zero-based. */
function indexProofSql(flags: string): string {
	return `pg_catalog.jsonb_build_object(
    'amname', (SELECT am.amname::text FROM pg_catalog.pg_class ic JOIN pg_catalog.pg_am am ON am.oid = ic.relam WHERE ic.oid = i.indexrelid),
    'natts', i.indnatts, 'nkeyatts', i.indnkeyatts, 'flags', (${flags}),
    'slots', (
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'position', slot.position, 'attname', ka.attname::text,
        'opclass_schema', opn.nspname::text, 'opclass_name', op.opcname::text,
        'opclass_default', op.opcdefault, 'indoption', i.indoption[slot.position],
        'indcollation', i.indcollation[slot.position]::bigint, 'attcollation', ka.attcollation::bigint
      ) ORDER BY slot.position)
      FROM pg_catalog.generate_series(0, i.indnkeyatts - 1) AS slot(position)
      JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[slot.position]
      JOIN pg_catalog.pg_namespace opn ON opn.oid = op.opcnamespace
      LEFT JOIN pg_catalog.pg_attribute ka ON ka.attrelid = i.indrelid AND ka.attnum = i.indkey[slot.position]
    ))`;
}

/**
 * One catalog statement: a row each for the application, owner and member resource ID columns.
 * Parameters: $1 application table, $2 its ID column (unquoted), $3 owner table, $4 member table.
 * Columns newer than PostgreSQL 13 are read through `pg_catalog.to_jsonb`, so an older server
 * answers null instead of failing. `subject_index` is the lowest-OID index that qualifies, so an
 * unusable index beside it does not hide it; it does not have to be unique.
 */
export function orderedProofSql({
	resourceTable,
	tenantColumn,
	idColumn,
	ownerTable,
	memberTable,
}: Pick<
	PostgresAdapterContext,
	"resourceTable" | "tenantColumn" | "idColumn" | "ownerTable" | "memberTable"
>): string {
	const liveTextColumnSql = (table: string, column: string) => `(
      SELECT ${sqlLiteral(table)}::pg_catalog.regclass::pg_catalog.oid = rel.oid
        AND pg_catalog.to_regclass(${sqlLiteral(table)})::pg_catalog.oid = rel.oid
        AND CASE
          WHEN pg_catalog.pg_typeof(_rb_rel.${column}) = 'pg_catalog.text'::pg_catalog.regtype THEN
            pg_catalog.pg_collation_for(_rb_rel.${column}) = a.attcollation::pg_catalog.regcollation::text COLLATE pg_catalog."C"
          ELSE false
        END
      FROM (VALUES (1)) AS _ LEFT JOIN ONLY ${table} AS _rb_rel ON false
    )`;
	return `SELECT k.role, k.column_name, rel.relkind::text AS relkind,
  rel.relhassubclass AS rel_has_subclass,
  rel.oid::oid::bigint AS reloid,
  (a.atttypid = 'pg_catalog.text'::pg_catalog.regtype AND CASE k.role
    WHEN 'application' THEN ${liveTextColumnSql(resourceTable, idColumn)}
    WHEN 'owner' THEN ${liveTextColumnSql(ownerTable, `"${RESOURCE_ID}"`)}
    WHEN 'member' THEN ${liveTextColumnSql(memberTable, `"${RESOURCE_ID}"`)}
    ELSE false
  END) AS is_text_type,
  a.attcollation::oid::bigint AS attcollation,
  c.collprovider::text AS provider, c.collisdeterministic AS deterministic,
  c.collcollate::text AS coll_collate, pg_catalog.to_jsonb(c) ->> 'colllocale' AS coll_locale,
  d.datcollate::text AS db_collate, pg_catalog.to_jsonb(d) ->> 'datlocprovider' AS db_provider,
  pg_catalog.to_jsonb(d) ->> 'datlocale' AS db_locale,
  (SELECT pg_catalog.jsonb_agg(pa.attname::text ORDER BY pa.attname::text COLLATE pg_catalog."C")
   FROM pg_catalog.pg_index i
   CROSS JOIN LATERAL pg_catalog.generate_series(0, i.indnkeyatts - 1) AS slot(position)
   JOIN pg_catalog.pg_attribute pa ON pa.attrelid = i.indrelid AND pa.attnum = i.indkey[slot.position]
   WHERE i.indrelid = k.relation AND i.indisprimary) AS primary_key_columns,
  (SELECT ${indexProofSql(`i.indisunique AND i.indimmediate AND ${VALID_INDEX_SQL}`)}
   FROM pg_catalog.pg_index i
   WHERE i.indrelid = k.relation AND i.indisprimary) AS primary_key,
  (SELECT candidate.proof FROM (
     SELECT i.indexrelid, ${indexProofSql(VALID_INDEX_SQL)} AS proof
     FROM pg_catalog.pg_index i
     WHERE i.indrelid = k.relation AND k.role <> 'application'
   ) AS candidate
   WHERE candidate.proof ->> 'amname' = 'btree' AND (candidate.proof ->> 'flags')::boolean
     AND ${SUBJECT_INDEX_KEYS.length} = (
       SELECT pg_catalog.count(*)
       FROM pg_catalog.jsonb_to_recordset(candidate.proof -> 'slots') AS s(
         position integer, attname text, opclass_schema text, opclass_name text,
         opclass_default boolean, indoption integer, indcollation bigint, attcollation bigint)
       JOIN (VALUES ${SUBJECT_INDEX_KEYS.map((name, position) => `(${position}, '${name}')`).join(", ")}) AS expected(position, attname)
         ON expected.position = s.position AND expected.attname = s.attname
       WHERE s.opclass_schema = 'pg_catalog' AND s.opclass_name = 'text_ops' AND s.opclass_default
         AND s.indoption = 0 AND s.indcollation = s.attcollation)
   ORDER BY candidate.indexrelid LIMIT 1) AS subject_index
FROM (VALUES
  ('application', pg_catalog.to_regclass(CAST($1 AS text)), CAST($2 AS text)),
  ('owner', pg_catalog.to_regclass(CAST($3 AS text)), '${RESOURCE_ID}'),
  ('member', pg_catalog.to_regclass(CAST($4 AS text)), '${RESOURCE_ID}')
) AS k(role, relation, column_name)
JOIN pg_catalog.pg_class rel ON rel.oid = k.relation
JOIN pg_catalog.pg_attribute a
  ON a.attrelid = k.relation AND a.attname = k.column_name AND a.attnum > 0 AND NOT a.attisdropped
JOIN pg_catalog.pg_collation c ON c.oid = a.attcollation
JOIN pg_catalog.pg_database d ON d.datname = pg_catalog.current_database()
WHERE NOT EXISTS (SELECT 1 FROM ONLY ${resourceTable} AS _rb_rel WHERE false AND _rb_rel.${tenantColumn} IS NULL AND _rb_rel.${idColumn} IS NULL)
  AND NOT EXISTS (SELECT 1 FROM ONLY ${ownerTable} AS _rb_rel WHERE false AND _rb_rel."tenant_id" IS NULL AND _rb_rel."${RESOURCE_ID}" IS NULL AND _rb_rel."subject_type" IS NULL AND _rb_rel."subject_id" IS NULL)
  AND NOT EXISTS (SELECT 1 FROM ONLY ${memberTable} AS _rb_rel WHERE false AND _rb_rel."tenant_id" IS NULL AND _rb_rel."${RESOURCE_ID}" IS NULL AND _rb_rel."subject_type" IS NULL AND _rb_rel."subject_id" IS NULL AND _rb_rel."role" IS NULL)`;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" && value !== null && !types.isProxy(value) && !Array.isArray(value)
	);
}

function isDenseArray(value: unknown): value is readonly unknown[] {
	return !types.isProxy(value) && Array.isArray(value);
}

function ownData(target: unknown, key: string): unknown {
	if (!isObjectRecord(target)) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(target, key);
	return descriptor !== undefined &&
		Object.hasOwn(descriptor, "value") &&
		descriptor.enumerable === true
		? descriptor.value
		: undefined;
}

function ownElement(array: readonly unknown[], index: number): unknown {
	if (!isDenseArray(array)) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(array, index);
	return descriptor !== undefined &&
		Object.hasOwn(descriptor, "value") &&
		descriptor.enumerable === true
		? descriptor.value
		: undefined;
}

function sqlLiteral(value: string): string {
	if (value.includes("\\")) return `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
	return `'${value.replaceAll("'", "''")}'`;
}

function cOrder(locale: unknown): boolean {
	return locale === "C" || locale === "POSIX";
}

/** Whether a column's collation compares bytes. An unrecognized provider or locale does not. */
function byteOrdered(row: unknown): boolean {
	if (ownData(row, "deterministic") !== true) return false;
	const provider = ownData(row, "provider");
	switch (provider) {
		case "c":
			return cOrder(ownData(row, "coll_collate"));
		case "b":
			return ownData(row, "coll_locale") === "C";
		case "d": {
			// The database default: judged by the database's own provider.
			const dbProvider = ownData(row, "db_provider");
			if (dbProvider === "c") return cOrder(ownData(row, "db_collate"));
			return dbProvider === "b" && ownData(row, "db_locale") === "C";
		}
		default:
			return false;
	}
}

function sameList(actual: unknown, expected: readonly string[]): boolean {
	if (!isDenseArray(actual) || actual.length !== expected.length) return false;
	for (let i = 0; i < expected.length; i += 1)
		if (ownElement(actual, i) !== expected[i]) return false;
	return true;
}

const MAX_PG_OID = 4_294_967_295;
const MAX_PG_OID_BIGINT = 4_294_967_295n;

/** Snapshot an index proof using only own enumerable data properties and dense array entries. */
function readIndexShape(index: unknown): OrderedIndexProof | null {
	if (!isObjectRecord(index)) return null;
	const amname = ownData(index, "amname");
	const natts = ownData(index, "natts");
	const nkeyatts = ownData(index, "nkeyatts");
	const flags = ownData(index, "flags");
	const rawSlots = ownData(index, "slots");
	if (typeof amname !== "string" || !amname || flags !== true) return null;
	if (
		typeof natts !== "number" ||
		!Number.isSafeInteger(natts) ||
		typeof nkeyatts !== "number" ||
		!Number.isSafeInteger(nkeyatts) ||
		nkeyatts < 1 ||
		natts < nkeyatts
	)
		return null;
	if (!isDenseArray(rawSlots) || rawSlots.length !== nkeyatts) return null;
	const slots: OrderedIndexSlot[] = [];
	for (let i = 0; i < nkeyatts; i += 1) {
		const slot = ownElement(rawSlots, i);
		if (!isObjectRecord(slot)) return null;
		const position = ownData(slot, "position");
		const attname = ownData(slot, "attname");
		const opclass_schema = ownData(slot, "opclass_schema");
		const opclass_name = ownData(slot, "opclass_name");
		const opclass_default = ownData(slot, "opclass_default");
		const indoption = ownData(slot, "indoption");
		const indcollation = ownData(slot, "indcollation");
		const attcollation = ownData(slot, "attcollation");
		if (
			position !== i ||
			typeof attname !== "string" ||
			!attname ||
			typeof opclass_schema !== "string" ||
			!opclass_schema ||
			typeof opclass_name !== "string" ||
			!opclass_name ||
			typeof opclass_default !== "boolean" ||
			typeof indoption !== "number" ||
			!Number.isSafeInteger(indoption) ||
			indoption < 0 ||
			typeof indcollation !== "number" ||
			!Number.isSafeInteger(indcollation) ||
			indcollation < 0 ||
			indcollation > MAX_PG_OID ||
			typeof attcollation !== "number" ||
			!Number.isSafeInteger(attcollation) ||
			attcollation < 0 ||
			attcollation > MAX_PG_OID
		)
			return null;
		slots.push({
			position,
			attname,
			opclass_schema,
			opclass_name,
			opclass_default,
			indoption,
			indcollation,
			attcollation,
		});
	}
	return { amname, natts, nkeyatts, flags, slots };
}

/** Whether `index` is a usable btree whose leading keys are `keys`, ascending in column order. */
function provesKeys(
	rawIndex: unknown,
	keys: readonly string[],
	resourceCollation: string,
	exact: boolean,
): boolean {
	const index = readIndexShape(rawIndex);
	if (!index || index.amname !== "btree") return false;
	const { natts, nkeyatts, slots } = index;
	if (slots.length < keys.length) return false;
	if (exact && (natts !== keys.length || nkeyatts !== keys.length)) return false;
	return keys.every((name, position) => {
		const slot = slots[position];
		return (
			!!slot &&
			slot.attname === name &&
			slot.opclass_schema === "pg_catalog" &&
			slot.opclass_name === "text_ops" &&
			slot.opclass_default === true &&
			slot.indoption === 0 &&
			slot.indcollation > 0 &&
			slot.indcollation === slot.attcollation &&
			(name !== RESOURCE_ID || String(slot.attcollation) === resourceCollation)
		);
	});
}

function validApplicationPrimaryKey(
	row: Record<string, unknown>,
	columnName: string,
	appCollation: string,
): boolean {
	const primaryKeyColumns = ownData(row, "primary_key_columns");
	const rawPrimaryKey = ownData(row, "primary_key");
	if (rawPrimaryKey === null) return primaryKeyColumns === null;
	const primaryKey = readIndexShape(rawPrimaryKey);
	if (!primaryKey) return false;
	if (!isDenseArray(primaryKeyColumns) || primaryKeyColumns.length !== primaryKey.nkeyatts)
		return false;
	const cols: string[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < primaryKeyColumns.length; i += 1) {
		const name = ownElement(primaryKeyColumns, i);
		if (typeof name !== "string" || !name || seen.has(name)) return false;
		seen.add(name);
		cols.push(name);
	}
	if (!sameList(cols.toSorted(), primaryKey.slots.map((s) => s.attname as string).toSorted()))
		return false;
	return primaryKey.slots.every(
		(s) => s.attname !== columnName || String(s.attcollation) === appCollation,
	);
}

function validOid(value: unknown): string | null {
	if (typeof value === "bigint")
		return value > 0n && value <= MAX_PG_OID_BIGINT ? String(value) : null;
	if (typeof value === "number")
		return Number.isSafeInteger(value) && value > 0 && value <= MAX_PG_OID ? String(value) : null;
	if (typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value))
		return Number(value) <= MAX_PG_OID ? value : null;
	return null;
}

function acceptedOrderedRelations(
	rows: readonly OrderedProofRow[],
): OrderedCandidateRelations | null {
	if (!isDenseArray(rows) || rows.length !== 3) return null;
	const byRole = new Map<string, { row: Record<string, unknown>; columnName: string }>();
	const collations = new Map<string, string>();
	const reloids = new Map<string, string>();
	const explicitCollations = new Set<string>();
	for (let i = 0; i < rows.length; i += 1) {
		const row = ownElement(rows, i);
		if (!isObjectRecord(row)) return null;
		const role = ownData(row, "role");
		const columnName = ownData(row, "column_name");
		if (
			(role !== "application" && role !== "owner" && role !== "member") ||
			typeof columnName !== "string" ||
			!columnName ||
			ownData(row, "relkind") !== "r" ||
			ownData(row, "rel_has_subclass") !== false ||
			ownData(row, "is_text_type") !== true ||
			!byteOrdered(row)
		)
			return null;
		const reloid = validOid(ownData(row, "reloid"));
		const collation = validOid(ownData(row, "attcollation"));
		if (!reloid || !collation) return null;
		byRole.set(role, { row, columnName });
		collations.set(role, collation);
		reloids.set(role, reloid);
		if (ownData(row, "provider") !== "d") explicitCollations.add(collation);
	}
	const app = byRole.get("application");
	const appCollation = collations.get("application");
	const appOid = reloids.get("application");
	const ownerOid = reloids.get("owner");
	const memberOid = reloids.get("member");
	if (
		!app ||
		!appCollation ||
		!appOid ||
		!ownerOid ||
		!memberOid ||
		ownData(app.row, "subject_index") !== null ||
		!validApplicationPrimaryKey(app.row, app.columnName, appCollation) ||
		explicitCollations.size > 1
	)
		return null;
	const sharingOk = (["owner", "member"] as const).every((role) => {
		const entry = byRole.get(role);
		const collation = collations.get(role);
		if (!entry || !collation || entry.columnName !== RESOURCE_ID) return false;
		const primaryKey = PRIMARY_KEYS[role];
		return (
			sameList(ownData(entry.row, "primary_key_columns"), primaryKey.toSorted()) &&
			provesKeys(ownData(entry.row, "primary_key"), primaryKey, collation, true) &&
			provesKeys(ownData(entry.row, "subject_index"), SUBJECT_INDEX_KEYS, collation, false)
		);
	});
	if (!sharingOk) return null;
	return Object.freeze({ application: appOid, owner: ownerOid, member: memberOid });
}

/** Whether the catalog rows prove the ordered scan. Missing or malformed evidence is `false`. */
export function orderedProofAccepts(rows: readonly OrderedProofRow[]): boolean {
	return acceptedOrderedRelations(rows) !== null;
}

/** Extract normalized relation OIDs from an accepted proof, or `null` if incomplete or invalid. */
export function validOrderedCandidateRelations(
	proof: OrderedCandidateProof | undefined,
): OrderedCandidateRelations | null {
	if (ownData(proof, "accepted") !== true) return null;
	const relations = ownData(proof, "relations");
	const application = validOid(ownData(relations, "application"));
	const owner = validOid(ownData(relations, "owner"));
	const member = validOid(ownData(relations, "member"));
	if (!application || !owner || !member) return null;
	return Object.freeze({ application, owner, member });
}

/** Read and judge the catalog in `transaction`. A driver error propagates; it is never a fallback. */
export async function proveOrderedCandidatePlan(
	transaction: Pick<ParameterizedSqlExecutor, "query">,
	context: PostgresAdapterContext,
): Promise<OrderedCandidateProof> {
	const result = await transaction.query<OrderedProofRow>(orderedProofSql(context), [
		context.resourceTable,
		context.descriptor.idColumn,
		context.ownerTable,
		context.memberTable,
	]);
	const relations = acceptedOrderedRelations(result.rows);
	return Object.freeze(relations ? { accepted: true, relations } : { accepted: false });
}

/**
 * Whether this request is the plain flat membership scan the ordered SQL answers. Everything else
 * (hints, tenant-wide and key scans, hierarchy, expanded lineage) keeps the legacy statement.
 */
export function isOrderedCandidateEligible(
	context: PostgresAdapterContext,
	input: {
		readonly includeAllTenantResources: boolean;
		readonly resourceIds: readonly string[];
		readonly hierarchy?: unknown;
	},
	keys: KeyScan | undefined,
	inherited: boolean,
	expandedPrincipals: boolean,
): boolean {
	return (
		context.resourceSqlType === "text" &&
		!input.includeAllTenantResources &&
		!inherited &&
		input.resourceIds.length === 0 &&
		keys === undefined &&
		input.hierarchy === undefined &&
		!storageInheriting(context.options) &&
		!expandedPrincipals
	);
}

/**
 * The ordered scan, with the legacy union's seven parameters: $1 tenant, $2 cursor or null, $3 and
 * $4 principal types and IDs, $5 hinted IDs (always empty here), $6 limit, $7 member roles or null.
 *
 * Every filter runs before a principal's own limit. `FROM ${table}` preserves child-only rows if an
 * inheritance child is attached concurrently (matching the legacy union), while `SELECT DISTINCT`
 * deduplicates per principal before `LIMIT $6` so duplicate rows across parent and child cannot
 * consume lookahead slots (streaming via `Unique` over the subject index in normal operation).
 * The materialized `proof` CTE checks that all three table names still resolve to the exact
 * `pg_class.oid` values proven earlier (without whole-row references, so column-level `SELECT`
 * grants remain sufficient) and preserves `SELECT` privilege checks on the application table's
 * tenant and ID columns; if any relation drifted, it returns a single `NULL` sentinel row so the
 * caller falls back to the legacy union. A final `ORDER BY resource_id ASC` guarantees output order
 * across the outer `UNION ALL`. The outer UNION removes IDs several principals share.
 * Expired memberships stay candidates, as in the legacy union: hydration has to examine them.
 */
export function orderedCandidateSql({
	resourceTable,
	tenantColumn,
	idColumn,
	ownerTable,
	memberTable,
	relations,
}: Pick<
	PostgresAdapterContext,
	"resourceTable" | "tenantColumn" | "idColumn" | "ownerTable" | "memberTable"
> & {
	readonly relations: OrderedCandidateRelations;
}): string {
	const appOid = validOid(ownData(relations, "application"));
	const ownerOid = validOid(ownData(relations, "owner"));
	const memberOid = validOid(ownData(relations, "member"));
	if (!appOid || !ownerOid || !memberOid)
		throw new TypeError("orderedCandidateSql requires valid 32-bit relation OIDs");
	const branch = (table: string, row: string, scan: string, filter: string) =>
		`SELECT resource_id FROM unnest(CAST($3 AS text[]), CAST($4 AS text[])) AS principal(subject_type, subject_id) CROSS JOIN LATERAL (
    SELECT DISTINCT ${row}.resource_id FROM ${table} AS ${row} WHERE ${row}.tenant_id = $1 AND ${row}.subject_type = principal.subject_type AND ${row}.subject_id = principal.subject_id AND (CAST($2 AS text) IS NULL OR ${row}.resource_id > CAST($2 AS text)) AND ${representableTextIdSql(`${row}.resource_id`)}${filter} ORDER BY ${row}.resource_id ASC LIMIT $6
  ) AS ${scan}`;
	return `WITH proof(ok) AS MATERIALIZED (
  SELECT (
    (${sqlLiteral(resourceTable)}::pg_catalog.regclass::pg_catalog.oid = ${appOid}::pg_catalog.oid
      AND pg_catalog.to_regclass(${sqlLiteral(resourceTable)})::pg_catalog.oid = ${appOid}::pg_catalog.oid
      AND (SELECT (_rb_rel.${tenantColumn} IS NULL OR _rb_rel.${tenantColumn} IS NOT NULL)
             AND (_rb_rel.${idColumn} IS NULL OR _rb_rel.${idColumn} IS NOT NULL)
           FROM (VALUES (1)) AS _ LEFT JOIN ONLY ${resourceTable} AS _rb_rel ON false))
    AND (${sqlLiteral(ownerTable)}::pg_catalog.regclass::pg_catalog.oid = ${ownerOid}::pg_catalog.oid
      AND pg_catalog.to_regclass(${sqlLiteral(ownerTable)})::pg_catalog.oid = ${ownerOid}::pg_catalog.oid)
    AND (${sqlLiteral(memberTable)}::pg_catalog.regclass::pg_catalog.oid = ${memberOid}::pg_catalog.oid
      AND pg_catalog.to_regclass(${sqlLiteral(memberTable)})::pg_catalog.oid = ${memberOid}::pg_catalog.oid)
  ) IS TRUE AS ok
)
SELECT resource_id FROM (
  SELECT resource_id FROM (
    ${branch(ownerTable, "ownership", "owned", "")}
    UNION
    ${branch(memberTable, "membership", "granted", " AND (CAST($7 AS text[]) IS NULL OR membership.role = ANY(CAST($7 AS text[])))")}
  ) candidates WHERE pg_catalog.cardinality(CAST($5 AS text[])) = 0 AND (SELECT ok FROM proof) IS TRUE ORDER BY resource_id ASC LIMIT $6
) verified
UNION ALL
SELECT CAST(NULL AS text) AS resource_id WHERE (SELECT ok FROM proof) IS NOT TRUE
ORDER BY resource_id ASC`;
}

/** How the production legacy union starts. Its seven binds tell it from the tenant-wide statement. */
const LEGACY_UNION_PREFIX = "SELECT resource_id FROM (\n  SELECT resource_id FROM ";
const LEGACY_UNION_BINDS = 7;

/**
 * The production `listCandidatesInTransaction` with the ordered scan in place of its legacy union,
 * when the request is eligible and `proof` holds. Validation, principal expansion, binds and page
 * shaping are production's: only the statement text changes on its way to `sql`. A `NULL` sentinel
 * row (a relation drifted since the proof) sends the legacy union after all, with the same binds.
 *
 * Eligibility is settled before the call. `inherited` needs `input.hierarchy`, which is ineligible
 * by itself, and principals expand exactly when the adapter has a `groupGraph`. The hints are the
 * exception: production captures them after expansion, so the swap also needs the hint bind it
 * sends to be empty. A bound adapter outside a strict page goes straight to production, which
 * accepts only the bound transaction itself there, never an executor wrapped around it.
 */
export async function listOrderedCandidatesInTransaction(
	context: PostgresAdapterContext,
	input: ListInput,
	keys?: KeyScan,
	strictPage = false,
	sql: ParameterizedSqlExecutor = context.sql,
	proof?: OrderedCandidateProof,
): ReturnType<typeof listCandidatesInTransaction> {
	const expandedPrincipals = context.options.groupGraph !== undefined;
	const relations =
		(strictPage || !boundAdapter(context)) &&
		isOrderedCandidateEligible(context, input, keys, false, expandedPrincipals)
			? validOrderedCandidateRelations(proof)
			: null;
	if (relations === null) return listCandidatesInTransaction(context, input, keys, strictPage, sql);
	const ordered = orderedCandidateSql({ ...context, relations });
	const swapping = {
		async query(text: string, values?: readonly SqlValue[]) {
			const hints = values?.[4];
			if (
				values?.length !== LEGACY_UNION_BINDS ||
				!text.startsWith(LEGACY_UNION_PREFIX) ||
				!Array.isArray(hints) ||
				hints.length > 0
			)
				return sql.query(text, values);
			const result = await sql.query(ordered, values);
			return result.rows.some((row) => row.resource_id === null) ? sql.query(text, values) : result;
		},
		async transaction() {
			throw new Error("the candidate read opened a transaction");
		},
	} as ParameterizedSqlExecutor;
	return listCandidatesInTransaction(context, input, keys, strictPage, swapping);
}
