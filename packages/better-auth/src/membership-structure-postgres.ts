import { ConsistencyUnavailableError } from "@rolebook/sharing";
/**
 * Internal (no package export): the PostgreSQL 18 checks of the 1B.2d.2 structure inspection.
 * Pure: they hold no checkout, pool, connection or transaction, and consume only the statement
 * function the owner of one SERIALIZABLE, rollback-only transaction supplies.
 *
 * Order of work, always the same:
 *
 * 1. `SET LOCAL lock_timeout = '5s'`, then one `LOCK TABLE ONLY ... IN ACCESS SHARE MODE` per
 *    planned relation, serially in the total order, before the first snapshot-taking SELECT. A
 *    refused lock is an immediate refusal of that relation; timeouts and every other failure
 *    propagate.
 * 2. One identity batch: every relation's OID, kind and flags, the session's own qualified and
 *    bare `to_regclass` answers, the version and the encodings. Missing or unlocked relations,
 *    duplicate OIDs (or one an earlier phase already verified) and contradictions throw
 *    `dependency_unavailable`.
 * 3. The exact non-catalog ACCESS SHARE lock set must be the verified relations (and, when
 *    composed, those an earlier phase locked): anything more (a locked view's base tables, a
 *    swapped name) or less throws. Steps 2 and 3 throw before any refusal: there is no exception
 *    for extra locks on an incompatible relation, so a view that reads an unplanned table throws,
 *    while a stationary view (`SELECT 1`) is still `relation_incompatible` in step 4.
 * 4. Constant-count catalog batches over the verified OIDs (columns with their defaults and
 *    dependencies, constraints, indexes, the reserved resource-key names, triggers), then one
 *    shape pass in the total order. Each relation is checked completely before the next, in this
 *    order: compatibility (an ordinary permanent table, untyped heap when owned, no partition,
 *    inheritance, rule or row security), resolution, privileges, then its shape. So an earlier
 *    relation's resolution, privilege or column defect wins over a later relation's wrong kind.
 * 5. Before a match: the qualified and bare names are resolved again and the lock set checked
 *    again. A refused lock (step 1) aborts the transaction, so it precedes every later check of
 *    earlier relations.
 *
 * What the snapshot does and does not cover. The explicit catalog queries (`pg_class`,
 * `pg_attribute`, `pg_constraint`, ...) read under the transaction's SERIALIZABLE snapshot,
 * taken by step 2's statement. `to_regclass` does not: it resolves names through the backend's
 * internal namespace lookup (`RangeVarGetRelid` with `NoLock`, `namespace.c`), which reads the
 * catalogs through fresh catalog snapshots and the syscache, refreshed by the invalidation
 * messages concurrent DDL sends when it commits (`snapmgr.c`; "Internal access to the system
 * catalogs is not done using the isolation level of the current transaction",
 * `mvcc-caveats.html`). The ACCESS SHARE locks pin each locked relation itself, not its name or
 * schema: `ALTER SCHEMA ... RENAME` takes no lock on the tables, so a namespace change can commit
 * at any time. Step 5 compares the resolutions it sees then with the snapshot's OIDs and throws on
 * a difference, but it observes namespace state only at that instant and promises no stability
 * across concurrent DDL: a swap that commits after step 5, or whose invalidation this backend has
 * not yet processed, is not seen. A match describes the locked relations in this transaction
 * only. A later phase that reads rows must bind each read to a verified relation (1B.2d.3:
 * `tableoid` checked on every read, and the lock-set delta re-checked after each read), and a
 * writer must fence namespace changes for its whole transaction (1B.2f).
 *
 * Every statement names its built-in operators (`OPERATOR(pg_catalog.<op>)`) on explicitly typed
 * `pg_catalog` operands, uses searched `CASE WHEN` (never `CASE expr WHEN` or `IN`), compares
 * names in the "C" collation, and never changes the caller's `search_path`. OIDs enter a
 * statement only as a validated `{1,2}` literal bound to one `$n::pg_catalog.oid[]` parameter.
 */
import { render, type Row, requireUtf8, statementColumns } from "./membership-evidence.js";
import {
	isOid,
	oidArray,
	PG_LOCK_TIMEOUT,
	PG_NON_CATALOG_ACCESS_SHARE_LOCKS,
	PG_OWN_ACCESS_SHARE_LOCKS,
	parseVector,
	pgLockRefusal,
	pgLockStatement,
	requireExactLocks,
} from "./membership-inspection-postgres-identity.js";
import type { InspectionQuery } from "./membership-inspection-sqlite-metadata.js";
import type {
	PgColumnShape,
	PgColumnType,
	PgTriggerShape,
} from "./membership-structure-control.js";
import type {
	ComposedStructureInspection,
	StructureInspection,
	StructureRefusal,
	StructureSpec,
	VerifiedRelation,
} from "./membership-structure-specs.js";

function fail(): never {
	throw new ConsistencyUnavailableError("dependency_unavailable");
}

type Refusal = Extract<StructureInspection, { readonly structureMatches: false }>;
function refusal(spec: StructureSpec, reason: StructureRefusal): Refusal {
	return Object.freeze({
		structureMatches: false,
		relation: spec.relation,
		familyIndex: spec.familyIndex,
		reason,
	});
}

const LOCKED: StructureInspection = Object.freeze({ structureMatches: true });

/**
 * Step 1: the lock timeout, then every planned relation locked in total order. The first refused
 * lock is that relation's refusal; nothing has read a snapshot yet.
 *
 * `"timeout_already_set"` (the 1B.2d.3 combined inspection only, whose transaction already set the
 * same transaction-local timeout before its own earlier locks): skips the `SET` and runs the
 * identical lock loop. No other mode exists.
 */
export async function lockPostgresStructure(
	query: InspectionQuery,
	specs: readonly StructureSpec[],
	mode?: "timeout_already_set",
): Promise<StructureInspection> {
	if (mode === undefined) await query(PG_LOCK_TIMEOUT, []);
	else if (mode !== "timeout_already_set")
		throw new ConsistencyUnavailableError("dependency_unavailable");
	for (const spec of specs) {
		try {
			await query(pgLockStatement(spec.sql), []);
		} catch (error) {
			const reason = pgLockRefusal(error);
			if (reason === undefined) throw error;
			return refusal(spec, reason);
		}
	}
	return LOCKED;
}

// ---------------------------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------------------------

const EQ = "OPERATOR(pg_catalog.=)";
const NE = "OPERATOR(pg_catalog.<>)";

/** The built-in types the specification names, by their `pg_catalog` OID. */
const TYPE_TAGS: readonly (readonly [PgColumnType, string])[] = [
	["text", "pg_catalog.text"],
	["uuid", "pg_catalog.uuid"],
	["int2", "pg_catalog.int2"],
	["int4", "pg_catalog.int4"],
	["int8", "pg_catalog.int8"],
	["bool", "pg_catalog.bool"],
	["timestamptz", "pg_catalog.timestamptz"],
	["xid8", "pg_catalog.xid8"],
];
const TYPE_TAG = `CASE ${TYPE_TAGS.map(
	([tag, type]) =>
		`WHEN a.atttypid ${EQ} '${type}'::pg_catalog.regtype::pg_catalog.oid THEN '${tag}'::pg_catalog.text`,
).join(" ")} ELSE 'other'::pg_catalog.text END`;

/** The identity batch: `$1` a JSON array of `{o, s, n, q, b}` (ordinal, schema, name, quoted names). */
const PG_IDENTITY = `SELECT r.o::pg_catalog.text AS ordinal,
	c.oid::pg_catalog.text AS oid,
	c.relkind::pg_catalog.text AS kind,
	c.relpersistence::pg_catalog.text AS persistence,
	c.relispartition AS partition,
	c.relrowsecurity AS row_security, c.relforcerowsecurity AS forced_row_security,
	(c.reloftype ${EQ} 0::pg_catalog.oid) AS untyped,
	(am.amname ${EQ} 'heap'::pg_catalog.name) AS heap,
	EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
		WHERE i.inhrelid ${EQ} c.oid OR i.inhparent ${EQ} c.oid) AS inherits,
	EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite w WHERE w.ev_class ${EQ} c.oid) AS rules,
	EXISTS (SELECT 1 FROM pg_catalog.pg_locks l WHERE ${PG_OWN_ACCESS_SHARE_LOCKS}
		AND l.relation ${EQ} c.oid) AS locked,
	pg_catalog.has_schema_privilege(n.oid, 'USAGE'::pg_catalog.text) AS can_use_schema,
	CASE WHEN c.relkind ${EQ} 'r'::pg_catalog."char"
		THEN pg_catalog.has_column_privilege(c.oid, 'tableoid'::pg_catalog.text, 'SELECT'::pg_catalog.text)
		ELSE false
	END AS can_select_tableoid,
	pg_catalog.to_regclass(r.q)::pg_catalog.oid::pg_catalog.text AS qualified,
	pg_catalog.to_regclass(r.b)::pg_catalog.oid::pg_catalog.text AS bare,
	pg_catalog.current_setting('server_version_num'::pg_catalog.text) AS version,
	${render(statementColumns("postgres", false))}
FROM pg_catalog.json_to_recordset($1::pg_catalog.json)
	AS r(o pg_catalog.int4, s pg_catalog.text, n pg_catalog.text, q pg_catalog.text, b pg_catalog.text)
LEFT JOIN pg_catalog.pg_namespace n ON n.nspname ${EQ} r.s COLLATE pg_catalog."C"
LEFT JOIN pg_catalog.pg_class c ON c.relnamespace ${EQ} n.oid
	AND c.relname ${EQ} r.n COLLATE pg_catalog."C"
LEFT JOIN pg_catalog.pg_am am ON am.oid ${EQ} c.relam`;

/** The final resolution batch: `$1` a JSON array of `{o, q, b}`. */
const PG_RESOLUTION = `SELECT r.o::pg_catalog.text AS ordinal,
	pg_catalog.to_regclass(r.q)::pg_catalog.oid::pg_catalog.text AS qualified,
	pg_catalog.to_regclass(r.b)::pg_catalog.oid::pg_catalog.text AS bare
FROM pg_catalog.json_to_recordset($1::pg_catalog.json) AS r(o pg_catalog.int4, q pg_catalog.text, b pg_catalog.text)`;

/** PostgreSQL 18 records NOT NULL as validated, enforced `contype` n constraints. */
const notNullInvalid = (pg18: boolean) => `EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k
		WHERE k.conrelid ${EQ} a.attrelid AND k.contype ${EQ} 'n'::pg_catalog."char"
			AND a.attnum ${EQ} ANY (k.conkey)
			AND (NOT k.convalidated${pg18 ? " OR NOT k.conenforced" : ""}))`;

/**
 * Whether the catalog object `object` (a row of `catalog`) depends on anything but its own table
 * `relation`. One predicate both screens deparsing and is projected, so the two cannot diverge.
 */
const foreignDependency = (catalog: string, object: string, relation: string) =>
	`EXISTS (SELECT 1 FROM pg_catalog.pg_depend p
			WHERE p.classid ${EQ} '${catalog}'::pg_catalog.regclass::pg_catalog.oid
				AND p.objid ${EQ} ${object}
				AND NOT (p.refclassid ${EQ} 'pg_catalog.pg_class'::pg_catalog.regclass::pg_catalog.oid
					AND p.refobjid ${EQ} ${relation}))`;
const DEFAULT_FOREIGN = foreignDependency("pg_catalog.pg_attrdef", "d.oid", "d.adrelid");
const CHECK_FOREIGN = foreignDependency("pg_catalog.pg_constraint", "k.oid", "k.conrelid");

/**
 * Every live user column of the verified relations (`$1`), with its default deparsed only on an
 * owned table (`$2` lists the resources) or a resource's revision column (`$3`, a JSON array of
 * `{o, c}`), and only when it depends on nothing but its own table: that screen is in the same
 * searched `CASE` branch, so `pg_get_expr` (and any type output function it would call) never
 * runs on a default that reaches another object. `default_foreign`: that dependency, projected
 * for the refusal.
 */
const pgColumns = (pg18: boolean) => `SELECT a.attrelid::pg_catalog.text AS relation,
	a.attnum::pg_catalog.int4 AS attnum, a.attname::pg_catalog.text AS name,
	${TYPE_TAG} AS type,
	a.atttypmod::pg_catalog.int4 AS typmod, a.attndims::pg_catalog.int4 AS ndims,
	a.attnotnull AS notnull, ${notNullInvalid(pg18)} AS notnull_invalid,
	a.attidentity::pg_catalog.text AS identity, a.attgenerated::pg_catalog.text AS generated,
	CASE WHEN a.attcollation ${EQ} 0::pg_catalog.oid THEN 'none'::pg_catalog.text
		WHEN a.attcollation ${EQ} 'pg_catalog."default"'::pg_catalog.regcollation::pg_catalog.oid
			THEN 'default'::pg_catalog.text
		ELSE 'other'::pg_catalog.text
	END AS collation,
	co.collisdeterministic AS deterministic,
	a.atthasdef AS has_default,
	CASE WHEN a.atthasdef AND (NOT (a.attrelid ${EQ} ANY ($2::pg_catalog.oid[]))
			OR EXISTS (SELECT 1 FROM pg_catalog.json_to_recordset($3::pg_catalog.json) AS v(o pg_catalog.oid, c pg_catalog.text)
				WHERE v.o ${EQ} a.attrelid AND v.c ${EQ} a.attname::pg_catalog.text COLLATE pg_catalog."C"))
			AND NOT ${DEFAULT_FOREIGN}
		THEN pg_catalog.left(pg_catalog.pg_get_expr(d.adbin, d.adrelid), 8193)
	END AS default_expr,
	CASE WHEN a.atthasdef THEN ${DEFAULT_FOREIGN} END AS default_foreign,
	pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT'::pg_catalog.text) AS can_select
FROM pg_catalog.pg_attribute a
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid ${EQ} a.attrelid AND d.adnum ${EQ} a.attnum
LEFT JOIN pg_catalog.pg_collation co ON co.oid ${EQ} a.attcollation
WHERE a.attrelid ${EQ} ANY ($1::pg_catalog.oid[])
	AND a.attnum OPERATOR(pg_catalog.>) 0::pg_catalog.int2 AND NOT a.attisdropped`;

/** The `pg_operator` row `o` is the built-in `pg_catalog` `=` on `left` and `right`. */
const builtinEquals = (o: string, left: string, right: string) =>
	`(${o}.oprnamespace ${EQ} 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid
				AND ${o}.oprname ${EQ} '='::pg_catalog.name
				AND ${o}.oprleft ${EQ} ${left} AND ${o}.oprright ${EQ} ${right})`;

/**
 * A foreign key's equality operators at full width: `conpfeqop` (PK = FK), `conppeqop` (PK = PK)
 * and `conffeqop` (FK = FK) each present with exactly one entry per key column, and each entry
 * the built-in `pg_catalog` `=` on that position's parent (`confkey`) and child (`conkey`) column
 * types as `pg_attribute` records them. No operator or type OID is spelled out.
 */
const FK_EQUALITY = `COALESCE(k.conkey IS NOT NULL AND k.confkey IS NOT NULL
			AND k.conpfeqop IS NOT NULL AND k.conppeqop IS NOT NULL AND k.conffeqop IS NOT NULL
			AND pg_catalog.cardinality(k.confkey) ${EQ} pg_catalog.cardinality(k.conkey)
			AND pg_catalog.cardinality(k.conpfeqop) ${EQ} pg_catalog.cardinality(k.conkey)
			AND pg_catalog.cardinality(k.conppeqop) ${EQ} pg_catalog.cardinality(k.conkey)
			AND pg_catalog.cardinality(k.conffeqop) ${EQ} pg_catalog.cardinality(k.conkey)
			AND NOT EXISTS (SELECT 1
				FROM pg_catalog.generate_subscripts(k.conkey, 1::pg_catalog.int4) AS g(p)
				LEFT JOIN pg_catalog.pg_attribute ca ON ca.attrelid ${EQ} k.conrelid
					AND ca.attnum ${EQ} k.conkey[g.p]
				LEFT JOIN pg_catalog.pg_attribute pa ON pa.attrelid ${EQ} k.confrelid
					AND pa.attnum ${EQ} k.confkey[g.p]
				LEFT JOIN pg_catalog.pg_operator pf ON pf.oid ${EQ} k.conpfeqop[g.p]
				LEFT JOIN pg_catalog.pg_operator pp ON pp.oid ${EQ} k.conppeqop[g.p]
				LEFT JOIN pg_catalog.pg_operator ff ON ff.oid ${EQ} k.conffeqop[g.p]
				WHERE ca.attnum IS NULL OR pa.attnum IS NULL
					OR pf.oid IS NULL OR pp.oid IS NULL OR ff.oid IS NULL
					OR NOT ${builtinEquals("pf", "pa.atttypid", "ca.atttypid")}
					OR NOT ${builtinEquals("pp", "pa.atttypid", "pa.atttypid")}
					OR NOT ${builtinEquals("ff", "ca.atttypid", "ca.atttypid")}),
			false)`;

/**
 * Every constraint but NOT NULL on the verified relations (`$1`). CHECK expressions are deparsed
 * only on owned tables (`$2` lists the resources), and only when they depend on nothing but their
 * own table, screened in the same searched `CASE` branch as the deparse. `builtin_equality`: a
 * foreign key's equality operators at full width (`FK_EQUALITY`), `false` on any other type.
 * `check_foreign`: the CHECK's dependency on anything but its own table, projected for the
 * refusal.
 */
const pgConstraints = (pg18: boolean) => `SELECT k.oid::pg_catalog.text AS oid,
	k.conrelid::pg_catalog.text AS relation, k.contype::pg_catalog.text AS type,
	k.condeferrable AS deferrable, k.condeferred AS deferred, k.convalidated AS validated,
	${pg18 ? "k.conenforced AS enforced, k.conperiod AS period" : "true AS enforced, false AS period"},
	k.conislocal AS local,
	pg_catalog.array_to_string(k.conkey, ' '::pg_catalog.text) AS keys,
	pg_catalog.array_to_string(k.confkey, ' '::pg_catalog.text) AS foreign_keys,
	k.confrelid::pg_catalog.text AS foreign_relation,
	k.confupdtype::pg_catalog.text AS on_update, k.confdeltype::pg_catalog.text AS on_delete,
	k.confmatchtype::pg_catalog.text AS match, k.conindid::pg_catalog.text AS index,
	(k.confdelsetcols IS NULL) AS no_set_columns,
	CASE WHEN k.contype ${EQ} 'f'::pg_catalog."char" THEN ${FK_EQUALITY}
		ELSE false
	END AS builtin_equality,
	CASE WHEN k.contype ${EQ} 'c'::pg_catalog."char" AND NOT (k.conrelid ${EQ} ANY ($2::pg_catalog.oid[]))
			AND NOT ${CHECK_FOREIGN}
		THEN pg_catalog.left(pg_catalog.pg_get_expr(k.conbin, k.conrelid), 8193)
	END AS check_expr,
	CASE WHEN k.contype ${EQ} 'c'::pg_catalog."char" THEN ${CHECK_FOREIGN} END AS check_foreign
FROM pg_catalog.pg_constraint k
WHERE k.conrelid ${EQ} ANY ($1::pg_catalog.oid[]) AND k.contype ${NE} 'n'::pg_catalog."char"`;

/**
 * Every index on the verified relations (`$1`). `builtin_keys`: each key column is a real column
 * with the built-in default operator class of its own type and access method, in the column's
 * own collation.
 */
const PG_INDEXES = `SELECT i.indrelid::pg_catalog.text AS relation, i.indexrelid::pg_catalog.text AS oid,
	ic.relname::pg_catalog.text AS name,
	i.indisunique AS unique, i.indisprimary AS primary, i.indisexclusion AS exclusion,
	i.indimmediate AS immediate, i.indisvalid AS valid, i.indisready AS ready, i.indislive AS live,
	i.indnatts::pg_catalog.int4 AS natts, i.indnkeyatts::pg_catalog.int4 AS nkeyatts,
	i.indkey::pg_catalog.text AS keys, i.indoption::pg_catalog.text AS options,
	(i.indpred IS NULL) AS unconditional, (i.indexprs IS NULL) AS plain,
	(am.amname ${EQ} 'btree'::pg_catalog.name) AS btree,
	NOT EXISTS (SELECT 1
		FROM pg_catalog.generate_series(0::pg_catalog.int4,
			i.indnkeyatts::pg_catalog.int4 OPERATOR(pg_catalog.-) 1::pg_catalog.int4) AS g(p)
		LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid ${EQ} i.indrelid
			AND a.attnum ${EQ} i.indkey[g.p]
		LEFT JOIN pg_catalog.pg_opclass oc ON oc.oid ${EQ} i.indclass[g.p]
		WHERE a.attnum IS NULL OR oc.oid IS NULL OR NOT oc.opcdefault
			OR oc.opcnamespace ${NE} 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid
			OR oc.opcintype ${NE} a.atttypid OR oc.opcmethod ${NE} ic.relam
			OR i.indcollation[g.p] ${NE} a.attcollation) AS builtin_keys
FROM pg_catalog.pg_index i
JOIN pg_catalog.pg_class ic ON ic.oid ${EQ} i.indexrelid
LEFT JOIN pg_catalog.pg_am am ON am.oid ${EQ} ic.relam
WHERE i.indrelid ${EQ} ANY ($1::pg_catalog.oid[])`;

/**
 * Whatever object of any kind holds each reserved resource-key name: `$1` a JSON array of
 * `{o, s, n}`.
 */
const PG_RESERVED_NAMES = `SELECT r.o::pg_catalog.text AS ordinal, c.oid::pg_catalog.text AS oid,
	c.relkind::pg_catalog.text AS kind, i.indrelid::pg_catalog.text AS relation
FROM pg_catalog.json_to_recordset($1::pg_catalog.json) AS r(o pg_catalog.int4, s pg_catalog.text, n pg_catalog.text)
JOIN pg_catalog.pg_namespace n ON n.nspname ${EQ} r.s COLLATE pg_catalog."C"
JOIN pg_catalog.pg_class c ON c.relnamespace ${EQ} n.oid AND c.relname ${EQ} r.n COLLATE pg_catalog."C"
LEFT JOIN pg_catalog.pg_index i ON i.indexrelid ${EQ} c.oid`;

/** Every trigger on the verified relations (`$1`), internal ones included. */
const PG_TRIGGERS = `SELECT t.tgrelid::pg_catalog.text AS relation, t.tgname::pg_catalog.text AS name,
	t.tgisinternal AS internal, t.tgtype::pg_catalog.int4 AS type,
	t.tgenabled::pg_catalog.text AS enabled,
	t.tgdeferrable AS deferrable, t.tginitdeferred AS deferred,
	t.tgnargs::pg_catalog.int4 AS nargs, t.tgattr::pg_catalog.text AS columns,
	(t.tgqual IS NULL) AS unconditional,
	(t.tgoldtable IS NULL AND t.tgnewtable IS NULL) AS no_transition,
	t.tgconstraint::pg_catalog.text AS constraint_oid,
	t.tgconstrrelid::pg_catalog.text AS constraint_relation,
	k.contype::pg_catalog.text AS constraint_type,
	k.condeferrable AS constraint_deferrable, k.condeferred AS constraint_deferred,
	p.proname::pg_catalog.text AS function, pn.nspname::pg_catalog.text AS function_schema,
	p.pronargs::pg_catalog.int4 AS function_nargs,
	(p.prorettype ${EQ} 'pg_catalog.trigger'::pg_catalog.regtype::pg_catalog.oid) AS returns_trigger
FROM pg_catalog.pg_trigger t
JOIN pg_catalog.pg_proc p ON p.oid ${EQ} t.tgfoid
JOIN pg_catalog.pg_namespace pn ON pn.oid ${EQ} p.pronamespace
LEFT JOIN pg_catalog.pg_constraint k ON k.oid ${EQ} t.tgconstraint
WHERE t.tgrelid ${EQ} ANY ($1::pg_catalog.oid[])`;

// ---------------------------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------------------------

const text = (value: unknown): string => (typeof value === "string" ? value : fail());
const optionalText = (value: unknown): string | null =>
	value === null ? null : typeof value === "string" ? value : fail();
const flag = (value: unknown): boolean => (typeof value === "boolean" ? value : fail());
const optionalFlag = (value: unknown): boolean | null =>
	value === null ? null : typeof value === "boolean" ? value : fail();
const int = (value: unknown): number =>
	typeof value === "number" && Number.isInteger(value) ? value : fail();
const oid = (value: unknown): string => (isOid(value) ? value : fail());
const optionalOid = (value: unknown): string | null => (value === null ? null : oid(value));

/** Group rows by their verified relation; a row for any other relation throws. */
function byRelation<T>(
	rows: readonly Row[],
	relations: ReadonlySet<string>,
	read: (row: Row) => T,
): Map<string, T[]> {
	const grouped = new Map<string, T[]>();
	for (const row of rows) {
		const relation = oid(row.relation);
		if (!relations.has(relation)) fail();
		const list = grouped.get(relation) ?? [];
		list.push(read(row));
		grouped.set(relation, list);
	}
	return grouped;
}

interface PgIdentity {
	readonly oid: string;
	readonly bare: string | null;
	readonly canUseSchema: boolean;
	readonly canSelectTableoid: boolean;
	/** The compatibility facts `checkRelation` decides first. */
	readonly kind: string;
	readonly persistence: string;
	readonly partition: boolean;
	readonly inherits: boolean;
	readonly rules: boolean;
	readonly rowSecurity: boolean;
	readonly forcedRowSecurity: boolean;
	readonly untyped: boolean;
	readonly heap: boolean | null;
}

interface PgColumn {
	readonly attnum: number;
	readonly name: string;
	readonly type: string;
	readonly typmod: number;
	readonly ndims: number;
	readonly notNull: boolean;
	readonly notNullInvalid: boolean;
	readonly identity: string;
	readonly generated: string;
	readonly collation: string;
	readonly deterministic: boolean | null;
	readonly hasDefault: boolean;
	readonly defaultExpr: string | null;
	readonly defaultForeign: boolean | null;
	readonly canSelect: boolean;
}

const readColumn = (row: Row): PgColumn => ({
	attnum: int(row.attnum),
	name: text(row.name),
	type: text(row.type),
	typmod: int(row.typmod),
	ndims: int(row.ndims),
	notNull: flag(row.notnull),
	notNullInvalid: flag(row.notnull_invalid),
	identity: text(row.identity),
	generated: text(row.generated),
	collation: text(row.collation),
	deterministic: optionalFlag(row.deterministic),
	hasDefault: flag(row.has_default),
	defaultExpr: optionalText(row.default_expr),
	defaultForeign: optionalFlag(row.default_foreign),
	canSelect: flag(row.can_select),
});

interface PgConstraint {
	readonly oid: string;
	readonly type: string;
	readonly deferrable: boolean;
	readonly deferred: boolean;
	readonly validated: boolean;
	readonly enforced: boolean;
	readonly period: boolean;
	readonly local: boolean;
	readonly keys: readonly number[];
	readonly foreignKeys: readonly number[];
	readonly foreignRelation: string;
	readonly onUpdate: string;
	readonly onDelete: string;
	readonly match: string;
	readonly index: string;
	readonly noSetColumns: boolean;
	readonly builtinEquality: boolean;
	readonly checkExpr: string | null;
	readonly checkForeign: boolean | null;
}

const readConstraint = (row: Row): PgConstraint => ({
	oid: oid(row.oid),
	type: text(row.type),
	deferrable: flag(row.deferrable),
	deferred: flag(row.deferred),
	validated: flag(row.validated),
	enforced: flag(row.enforced),
	period: flag(row.period),
	local: flag(row.local),
	keys: row.keys === null ? [] : parseVector(row.keys),
	foreignKeys: row.foreign_keys === null ? [] : parseVector(row.foreign_keys),
	foreignRelation: text(row.foreign_relation),
	onUpdate: text(row.on_update),
	onDelete: text(row.on_delete),
	match: text(row.match),
	index: text(row.index),
	noSetColumns: flag(row.no_set_columns),
	builtinEquality: flag(row.builtin_equality),
	checkExpr: optionalText(row.check_expr),
	checkForeign: optionalFlag(row.check_foreign),
});

interface PgIndex {
	readonly oid: string;
	readonly name: string;
	readonly unique: boolean;
	readonly primary: boolean;
	readonly exclusion: boolean;
	readonly immediate: boolean;
	readonly usable: boolean;
	readonly natts: number;
	readonly nkeyatts: number;
	readonly keys: readonly number[];
	readonly options: readonly number[];
	readonly unconditional: boolean;
	readonly plain: boolean;
	readonly btree: boolean;
	readonly builtinKeys: boolean;
}

const readIndex = (row: Row): PgIndex => ({
	oid: oid(row.oid),
	name: text(row.name),
	unique: flag(row.unique),
	primary: flag(row.primary),
	exclusion: flag(row.exclusion),
	immediate: flag(row.immediate),
	usable: flag(row.valid) && flag(row.ready) && flag(row.live),
	natts: int(row.natts),
	nkeyatts: int(row.nkeyatts),
	keys: parseVector(row.keys),
	options: parseVector(row.options),
	unconditional: flag(row.unconditional),
	plain: flag(row.plain),
	btree: row.btree === null ? false : flag(row.btree),
	builtinKeys: flag(row.builtin_keys),
});

interface PgTrigger {
	readonly relation: string;
	readonly name: string;
	readonly internal: boolean;
	readonly type: number;
	readonly enabled: string;
	readonly deferrable: boolean;
	readonly deferred: boolean;
	readonly nargs: number;
	readonly columns: readonly number[];
	readonly unconditional: boolean;
	readonly noTransition: boolean;
	readonly constraint: string;
	readonly constraintRelation: string;
	readonly constraintType: string | null;
	readonly constraintDeferrable: boolean | null;
	readonly constraintDeferred: boolean | null;
	readonly function: string;
	readonly functionSchema: string;
	readonly functionNargs: number;
	readonly returnsTrigger: boolean;
}

const readTrigger = (row: Row): PgTrigger => ({
	relation: oid(row.relation),
	name: text(row.name),
	internal: flag(row.internal),
	type: int(row.type),
	enabled: text(row.enabled),
	deferrable: flag(row.deferrable),
	deferred: flag(row.deferred),
	nargs: int(row.nargs),
	columns: parseVector(row.columns),
	unconditional: flag(row.unconditional),
	noTransition: flag(row.no_transition),
	constraint: text(row.constraint_oid),
	constraintRelation: text(row.constraint_relation),
	constraintType: optionalText(row.constraint_type),
	constraintDeferrable: optionalFlag(row.constraint_deferrable),
	constraintDeferred: optionalFlag(row.constraint_deferred),
	function: text(row.function),
	functionSchema: text(row.function_schema),
	functionNargs: int(row.function_nargs),
	returnsTrigger: flag(row.returns_trigger),
});

// ---------------------------------------------------------------------------------------------
// Expression normalization
// ---------------------------------------------------------------------------------------------

/** The longest deparsed default or CHECK the inspection compares. */
const MAX_EXPRESSION = 8_192;

/**
 * A deparsed expression with exactly the qualifications a shadowed `search_path` makes the
 * deparser add removed: `OPERATOR(pg_catalog.<op>)` becomes `<op>` and a `pg_catalog.` prefix
 * before a name is dropped. Quoted literals and identifiers are copied unchanged. A backslash
 * anywhere, an unterminated quote or an overlong text is `undefined` (refused). Same-spelled
 * non-built-ins are caught separately: their dependency rows are never on the owning table alone.
 */
export function normalizePgExpression(expression: unknown): string | undefined {
	if (
		typeof expression !== "string" ||
		expression.length > MAX_EXPRESSION ||
		expression.includes("\\")
	)
		return undefined;
	let out = "";
	let at = 0;
	const operator = "OPERATOR(pg_catalog.";
	const schema = "pg_catalog.";
	while (at < expression.length) {
		const char = expression.charAt(at);
		if (char === "'" || char === '"') {
			let end = at + 1;
			for (;;) {
				end = expression.indexOf(char, end);
				if (end < 0) return undefined;
				if (expression.charAt(end + 1) === char) end += 2;
				else break;
			}
			out += expression.slice(at, end + 1);
			at = end + 1;
		} else if (expression.startsWith(operator, at)) {
			const close = expression.indexOf(")", at + operator.length);
			if (close < 0) return undefined;
			out += expression.slice(at + operator.length, close);
			at = close + 1;
		} else if (
			expression.startsWith(schema, at) &&
			(at === 0 || !/[A-Za-z0-9_$]/.test(expression.charAt(at - 1)))
		) {
			at += schema.length;
		} else {
			out += char;
			at++;
		}
	}
	return out;
}

/** The adapters' accepted resource revision default: constant zero, possibly quoted or cast. */
const ZERO_REVISION = /^\(?'?0'?\)?(::bigint)?$/;

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

/** RI trigger functions, by side and event. */
const RI_CHECK_INSERT = "RI_FKey_check_ins";
const RI_CHECK_UPDATE = "RI_FKey_check_upd";
const RI_DELETE = { c: "RI_FKey_cascade_del", r: "RI_FKey_restrict_del" } as const;
const RI_UPDATE = "RI_FKey_restrict_upd";

/**
 * Steps 2 to 5 inside the transaction whose locks step 1 took. `preLocked`: the relations an
 * earlier phase of the same transaction verified and locked, which the exact lock set may also
 * hold. Returns the verified relations, or the first refusal in the total order.
 */
export async function verifyPostgresStructure(
	query: InspectionQuery,
	specs: readonly StructureSpec[],
	preLocked: ReadonlySet<string>,
): Promise<ComposedStructureInspection> {
	for (const pre of preLocked) if (!isOid(pre)) fail();

	// ---- 2. identity
	const identityRows = await query(PG_IDENTITY, [
		JSON.stringify(
			specs.map((spec) => ({
				o: spec.ordinal,
				s: spec.schema,
				n: spec.name,
				q: spec.sql,
				b: spec.bare,
			})),
		),
	]);
	if (identityRows.length !== specs.length) fail();
	const identities = new Map<number, PgIdentity>();
	let version: number | undefined;
	for (const row of identityRows) {
		requireUtf8(row);
		const ordinal = Number(text(row.ordinal));
		const spec = specs[ordinal];
		if (spec === undefined || spec.ordinal !== ordinal || identities.has(ordinal)) fail();
		const reported = Number(text(row.version));
		if (!Number.isInteger(reported) || (version !== undefined && version !== reported)) fail();
		version = reported;
		// Locked, yet absent from this snapshot or no longer locked: a concurrent change.
		if (row.oid === null || !flag(row.locked)) fail();
		const relation = oid(row.oid);
		if (optionalOid(row.qualified) !== relation) fail();
		identities.set(ordinal, {
			oid: relation,
			bare: optionalOid(row.bare),
			canUseSchema: flag(row.can_use_schema),
			canSelectTableoid: flag(row.can_select_tableoid),
			kind: text(row.kind),
			persistence: text(row.persistence),
			partition: flag(row.partition),
			inherits: flag(row.inherits),
			rules: flag(row.rules),
			rowSecurity: flag(row.row_security),
			forcedRowSecurity: flag(row.forced_row_security),
			untyped: flag(row.untyped),
			heap: optionalFlag(row.heap),
		});
	}
	// Distinct OIDs, none an earlier phase verified: before any refusal.
	const oids = specs.map((spec) => (identities.get(spec.ordinal) as PgIdentity).oid);
	const verifiedOids = new Set(oids);
	if (verifiedOids.size !== specs.length) fail();
	for (const pre of preLocked) if (verifiedOids.has(pre)) fail();
	const pg18 = (version as number) >= 180_000;

	// ---- 3. the exact lock set, also before any refusal: an incompatible relation's extra locks
	// (a view's base tables) throw like any other.
	const expectedLocks = new Set([...preLocked, ...verifiedOids]);
	requireExactLocks(await query(PG_NON_CATALOG_ACCESS_SHARE_LOCKS, []), expectedLocks);

	// ---- 4. catalog batches
	const all = oidArray(oids);
	const resourceSpecs = specs.filter((spec) => spec.resource !== null);
	const resources = oidArray(
		resourceSpecs.map((spec) => (identities.get(spec.ordinal) as PgIdentity).oid),
	);
	const revisions = JSON.stringify(
		resourceSpecs.map((spec) => ({
			o: (identities.get(spec.ordinal) as PgIdentity).oid,
			c: spec.resource?.revisionColumn,
		})),
	);
	const columns = byRelation(
		await query(pgColumns(pg18), [all, resources, revisions]),
		verifiedOids,
		readColumn,
	);
	const constraints = byRelation(
		await query(pgConstraints(pg18), [all, resources]),
		verifiedOids,
		readConstraint,
	);
	const indexes = byRelation(await query(PG_INDEXES, [all]), verifiedOids, readIndex);
	const reservedRows = await query(PG_RESERVED_NAMES, [
		JSON.stringify(
			resourceSpecs.map((spec) => ({
				o: spec.ordinal,
				s: spec.schema,
				n: spec.resource?.reservedKey,
			})),
		),
	]);
	const reserved = new Map<number, Row>();
	for (const row of reservedRows) {
		const ordinal = Number(text(row.ordinal));
		if (reserved.has(ordinal) || specs[ordinal]?.resource == null) fail();
		reserved.set(ordinal, row);
	}
	const triggers = byRelation(await query(PG_TRIGGERS, [all]), verifiedOids, readTrigger);
	const triggersByConstraint = new Map<string, PgTrigger[]>();
	for (const list of triggers.values())
		for (const trigger of list) {
			if (trigger.constraint === "0") continue;
			const group = triggersByConstraint.get(trigger.constraint) ?? [];
			group.push(trigger);
			triggersByConstraint.set(trigger.constraint, group);
		}

	// ---- shape pass, in total order
	for (const spec of specs) {
		const identity = identities.get(spec.ordinal) as PgIdentity;
		const reason = checkRelation(spec, identity, {
			specs,
			identities,
			columns: columns.get(identity.oid) ?? [],
			constraints: constraints.get(identity.oid) ?? [],
			indexes: indexes.get(identity.oid) ?? [],
			triggers: triggers.get(identity.oid) ?? [],
			triggersByConstraint,
			reserved: reserved.get(spec.ordinal),
			allColumns: columns,
			allIndexes: indexes,
		});
		if (reason !== undefined) return refusal(spec, reason);
	}

	// ---- 5. final resolution and locks
	const finalRows = await query(PG_RESOLUTION, [
		JSON.stringify(specs.map((spec) => ({ o: spec.ordinal, q: spec.sql, b: spec.bare }))),
	]);
	if (finalRows.length !== specs.length) fail();
	const seen = new Set<number>();
	for (const row of finalRows) {
		const ordinal = Number(text(row.ordinal));
		const spec = specs[ordinal];
		if (spec === undefined || seen.has(ordinal)) fail();
		seen.add(ordinal);
		const identity = identities.get(ordinal) as PgIdentity;
		if (optionalOid(row.qualified) !== identity.oid) fail();
		if (spec.bare !== null && optionalOid(row.bare) !== identity.oid) fail();
	}
	requireExactLocks(await query(PG_NON_CATALOG_ACCESS_SHARE_LOCKS, []), expectedLocks);

	const verified: VerifiedRelation[] = specs.map((spec) =>
		Object.freeze({
			relation: spec.relation,
			familyIndex: spec.familyIndex,
			schema: spec.schema,
			name: spec.name,
			sql: spec.sql,
			oid: (identities.get(spec.ordinal) as PgIdentity).oid,
		}),
	);
	return Object.freeze({ structureMatches: true, verified: Object.freeze(verified) });
}

interface Catalog {
	readonly specs: readonly StructureSpec[];
	readonly identities: ReadonlyMap<number, PgIdentity>;
	readonly columns: readonly PgColumn[];
	readonly constraints: readonly PgConstraint[];
	readonly indexes: readonly PgIndex[];
	readonly triggers: readonly PgTrigger[];
	readonly triggersByConstraint: ReadonlyMap<string, readonly PgTrigger[]>;
	readonly reserved: Row | undefined;
	/** Every verified relation's columns and indexes, by OID: a foreign key's parent side. */
	readonly allColumns: ReadonlyMap<string, readonly PgColumn[]>;
	readonly allIndexes: ReadonlyMap<string, readonly PgIndex[]>;
}

/** A plain column: no identity, no generated expression, no array or modifier. */
const plainColumn = (column: PgColumn, type: PgColumnType) =>
	column.type === type &&
	column.typmod === -1 &&
	column.ndims === 0 &&
	column.identity === "" &&
	column.generated === "";

/** NOT NULL as PostgreSQL 18 enforces it: the flag and a validated, enforced constraint. */
const notNull = (column: PgColumn) => column.notNull && !column.notNullInvalid;

/** A usable, immediate, unconditional, expression-free B-tree index on built-in key semantics. */
const sound = (index: PgIndex) =>
	index.usable &&
	index.immediate &&
	index.unconditional &&
	index.plain &&
	index.btree &&
	!index.exclusion &&
	index.builtinKeys;

const sameNumbers = (left: readonly number[], right: readonly number[]) =>
	left.length === right.length && left.every((value, at) => value === right[at]);

/** An ordinary permanent table (untyped heap when owned): no partition, inheritance, rule or RLS. */
const compatible = (spec: StructureSpec, identity: PgIdentity) =>
	identity.kind === "r" &&
	identity.persistence === "p" &&
	!identity.partition &&
	!identity.inherits &&
	!identity.rules &&
	!identity.rowSecurity &&
	!identity.forcedRowSecurity &&
	(spec.owned === null || (identity.untyped && identity.heap === true));

/**
 * The first refusal reason of one relation, in the inspection's evaluation order: compatibility,
 * resolution, privileges, then shape.
 */
function checkRelation(
	spec: StructureSpec,
	identity: PgIdentity,
	catalog: Catalog,
): StructureRefusal | undefined {
	if (!compatible(spec, identity)) return "relation_incompatible";
	// Resolution through the session's own search_path.
	if (spec.bare !== null && identity.bare !== identity.oid) return "resolution_mismatch";
	// Privileges: schema USAGE, tableoid and every participating column.
	if (!identity.canUseSchema || !identity.canSelectTableoid) return "privilege_missing";
	const byName = new Map<string, PgColumn>();
	for (const column of catalog.columns) {
		if (byName.has(column.name)) fail();
		byName.set(column.name, column);
	}
	const attnum = (name: string) => byName.get(name)?.attnum;
	if (spec.resource !== null) return checkResource(spec, catalog, byName);
	const owned = spec.owned;
	const shape = owned?.postgres;
	if (owned == null || shape == null) return fail();
	for (const expected of shape.columns) {
		const column = byName.get(expected.name);
		if (column !== undefined && !column.canSelect) return "privilege_missing";
	}

	// Columns: exactly the declared set, each of the exact type and nullability.
	if (byName.size !== shape.columns.length) return "column_mismatch";
	for (const expected of shape.columns) {
		const column = byName.get(expected.name);
		if (column === undefined || !plainColumn(column, expected.type)) return "column_mismatch";
		if (expected.nullable ? column.notNull : !notNull(column)) return "column_mismatch";
	}
	// Collations: the database default on text, none on other types.
	for (const expected of shape.columns) {
		const column = byName.get(expected.name) as PgColumn;
		const collatable = expected.type === "text";
		if (
			collatable
				? column.collation !== "default" || column.deterministic !== true
				: column.collation !== "none"
		)
			return "collation_mismatch";
	}
	// Defaults: exactly the declared ones, with no dependency beyond the table itself.
	for (const expected of shape.columns) {
		if (!defaultMatches(byName.get(expected.name) as PgColumn, expected)) return "default_mismatch";
	}

	// Primary key.
	const primary = catalog.constraints.filter((constraint) => constraint.type === "p");
	const primaryKey = owned.primaryKey.map(attnum) as number[];
	const pk = primary[0];
	if (
		primary.length !== 1 ||
		pk === undefined ||
		!constraintSound(pk) ||
		!sameNumbers(pk.keys, primaryKey)
	)
		return "primary_key_mismatch";
	const pkIndex = catalog.indexes.find((index) => index.oid === pk.index);
	if (
		pkIndex === undefined ||
		!pkIndex.primary ||
		!pkIndex.unique ||
		!sound(pkIndex) ||
		pkIndex.natts !== primaryKey.length ||
		pkIndex.nkeyatts !== primaryKey.length ||
		!sameNumbers(pkIndex.keys, primaryKey) ||
		pkIndex.options.some((option) => option !== 0)
	)
		return "primary_key_mismatch";

	// Lookup indexes: each named one exact; others only plain non-unique B-trees.
	const lookups = new Set<string>();
	for (const lookup of owned.lookups) {
		const index = catalog.indexes.find((candidate) => candidate.name === lookup.name);
		const keys = lookup.columns.map(([column]) => attnum(column));
		if (
			index === undefined ||
			index.unique ||
			index.primary ||
			!sound(index) ||
			index.natts !== keys.length ||
			index.nkeyatts !== keys.length ||
			keys.some((key) => key === undefined) ||
			!sameNumbers(index.keys, keys as number[]) ||
			!sameNumbers(
				index.options,
				lookup.columns.map(([, descending]) => (descending ? 3 : 0)),
			)
		)
			return "index_mismatch";
		lookups.add(index.oid);
	}
	for (const index of catalog.indexes) {
		if (index.oid === pkIndex.oid || lookups.has(index.oid)) continue;
		if (index.unique || index.primary || !sound(index)) return "index_mismatch";
	}
	if (catalog.constraints.some((constraint) => constraint.type === "u" || constraint.type === "x"))
		return "index_mismatch";

	// Foreign keys and their RI triggers: exactly the declared edges.
	const foreign = catalog.constraints.filter((constraint) => constraint.type === "f");
	if (foreign.length !== owned.foreignKeys.length) return "foreign_key_mismatch";
	const unmatched = [...foreign];
	for (const key of owned.foreignKeys) {
		const target = catalog.specs[key.target] as StructureSpec;
		const targetOid = (catalog.identities.get(target.ordinal) as PgIdentity).oid;
		const columns = key.columns.map(attnum);
		const at = unmatched.findIndex(
			(constraint) =>
				constraint.foreignRelation === targetOid &&
				!columns.some((column) => column === undefined) &&
				sameNumbers(constraint.keys, columns as number[]),
		);
		if (at < 0) return "foreign_key_mismatch";
		const constraint = unmatched.splice(at, 1)[0] as PgConstraint;
		if (
			!constraintSound(constraint) ||
			constraint.match !== "s" ||
			constraint.onUpdate !== "r" ||
			constraint.onDelete !== (key.cascade ? "c" : "r") ||
			!constraint.noSetColumns ||
			!constraint.builtinEquality ||
			!referencesExactly(constraint, key.targetColumns, targetOid, catalog)
		)
			return "foreign_key_mismatch";
		if (!riTriggersMatch(constraint, identity.oid, targetOid, key.cascade, catalog))
			return "foreign_key_mismatch";
	}
	// Every other internal trigger must be the RI trigger of some foreign key.
	for (const trigger of catalog.triggers)
		if (trigger.internal && trigger.constraintType !== "f") return "trigger_mismatch";

	// CHECK constraints: exactly the declared renderings.
	const checks = catalog.constraints.filter((constraint) => constraint.type === "c");
	if (checks.length !== shape.checks.length) return "check_mismatch";
	const remaining = [...shape.checks];
	for (const check of checks) {
		if (!constraintSound(check) || check.checkForeign !== false) return "check_mismatch";
		const normalized = normalizePgExpression(check.checkExpr);
		const at = normalized === undefined ? -1 : remaining.indexOf(normalized);
		if (at < 0) return "check_mismatch";
		remaining.splice(at, 1);
	}

	// Non-internal triggers: exactly the declared ones.
	return triggersMatch(catalog, shape.triggers, byName) ? undefined : "trigger_mismatch";
}

/**
 * A foreign key references exactly `targetColumns` of its parent, in order (`confkey`), through a
 * supporting index (`conindid`) of that parent: a sound unique B-tree whose key columns are
 * exactly those columns, in any order. PostgreSQL may pick a reversed key or one with INCLUDE
 * columns when several unique indexes qualify (`tablecmds.c`, `transformFkeyCheckAttrs`); the
 * resource's own ordered, INCLUDE-free key is required separately (`resource_key_mismatch`).
 */
function referencesExactly(
	constraint: PgConstraint,
	targetColumns: readonly string[],
	targetOid: string,
	catalog: Catalog,
): boolean {
	const parent = catalog.allColumns.get(targetOid) ?? [];
	const wanted = targetColumns.map((name) => parent.find((column) => column.name === name)?.attnum);
	if (wanted.some((attnum) => attnum === undefined)) return false;
	const attnums = wanted as number[];
	if (!sameNumbers(constraint.foreignKeys, attnums)) return false;
	const index = (catalog.allIndexes.get(targetOid) ?? []).find(
		(candidate) => candidate.oid === constraint.index,
	);
	if (index === undefined || !index.unique || !sound(index)) return false;
	const keys = index.keys.slice(0, index.nkeyatts);
	return (
		index.nkeyatts === attnums.length &&
		keys.length === attnums.length &&
		new Set(keys).size === keys.length &&
		attnums.every((attnum) => keys.includes(attnum))
	);
}

/** A validated, enforced, local, immediate constraint with no temporal period. */
const constraintSound = (constraint: PgConstraint) =>
	constraint.validated &&
	constraint.enforced &&
	!constraint.period &&
	constraint.local &&
	!constraint.deferrable &&
	!constraint.deferred;

function defaultMatches(column: PgColumn, expected: PgColumnShape): boolean {
	if (expected.defaults === null) return !column.hasDefault;
	if (!column.hasDefault || column.defaultForeign !== false) return false;
	const normalized = normalizePgExpression(column.defaultExpr);
	return normalized !== undefined && expected.defaults.includes(normalized);
}

/** The four enabled internal RI triggers of one foreign key, by side, event and function. */
function riTriggersMatch(
	constraint: PgConstraint,
	child: string,
	parent: string,
	cascade: boolean,
	catalog: Catalog,
): boolean {
	const group = catalog.triggersByConstraint.get(constraint.oid) ?? [];
	const wanted: readonly (readonly [string, number, string])[] = [
		[child, 5, RI_CHECK_INSERT],
		[child, 17, RI_CHECK_UPDATE],
		[parent, 9, cascade ? RI_DELETE.c : RI_DELETE.r],
		[parent, 17, RI_UPDATE],
	];
	if (group.length !== wanted.length) return false;
	const left = [...group];
	for (const [relation, type, name] of wanted) {
		const at = left.findIndex(
			(trigger) =>
				trigger.relation === relation &&
				trigger.type === type &&
				trigger.function === name &&
				trigger.functionSchema === "pg_catalog",
		);
		if (at < 0) return false;
		const trigger = left.splice(at, 1)[0] as PgTrigger;
		if (
			!trigger.internal ||
			trigger.enabled !== "O" ||
			trigger.deferrable ||
			trigger.deferred ||
			!trigger.unconditional ||
			!trigger.noTransition ||
			trigger.constraintRelation !== (relation === child ? parent : child)
		)
			return false;
	}
	return true;
}

/** The exact non-internal trigger set of an owned table. */
function triggersMatch(
	catalog: Catalog,
	expected: readonly PgTriggerShape[],
	byName: ReadonlyMap<string, PgColumn>,
): boolean {
	const actual = catalog.triggers.filter((trigger) => !trigger.internal);
	if (actual.length !== expected.length) return false;
	for (const shape of expected) {
		const trigger = actual.find((candidate) => candidate.name === shape.name);
		const columns = shape.columns.map((column) => byName.get(column)?.attnum);
		if (
			trigger === undefined ||
			trigger.type !== shape.type ||
			trigger.enabled !== "O" ||
			trigger.nargs !== 0 ||
			!trigger.unconditional ||
			!trigger.noTransition ||
			trigger.functionSchema !== shape.functionSchema ||
			trigger.function !== shape.functionName ||
			trigger.functionNargs !== 0 ||
			!trigger.returnsTrigger ||
			columns.some((column) => column === undefined) ||
			!sameNumbers(trigger.columns, columns as number[])
		)
			return false;
		if (shape.constraint) {
			if (
				!trigger.deferrable ||
				!trigger.deferred ||
				trigger.constraintType !== "t" ||
				trigger.constraintDeferrable !== true ||
				trigger.constraintDeferred !== true ||
				trigger.constraintRelation !== "0"
			)
				return false;
		} else if (trigger.deferrable || trigger.deferred || trigger.constraint !== "0") return false;
	}
	// The one expected constraint trigger's `contype` t row, and no other.
	const constraintTriggers = catalog.constraints.filter((constraint) => constraint.type === "t");
	const wanted = expected.filter((shape) => shape.constraint).length;
	if (constraintTriggers.length !== wanted) return false;
	for (const constraint of constraintTriggers) {
		const owner = actual.find((trigger) => trigger.constraint === constraint.oid);
		if (
			owner === undefined ||
			!constraint.validated ||
			!constraint.enforced ||
			!constraint.deferrable ||
			!constraint.deferred
		)
			return false;
	}
	return true;
}

/** The checks of an application resource: its mapped columns and an exact tenant-resource key. */
function checkResource(
	spec: StructureSpec,
	catalog: Catalog,
	byName: ReadonlyMap<string, PgColumn>,
): StructureRefusal | undefined {
	const resource = spec.resource;
	if (resource === null || resource.tenantType === null || resource.idType === null) return fail();
	const mapped = [
		resource.tenantColumn,
		resource.idColumn,
		resource.versionColumn,
		resource.revisionColumn,
	];
	for (const name of mapped) {
		const column = byName.get(name);
		if (column !== undefined && !column.canSelect) return "privilege_missing";
	}
	const tenant = byName.get(resource.tenantColumn);
	const id = byName.get(resource.idColumn);
	const version = byName.get(resource.versionColumn);
	const revision = byName.get(resource.revisionColumn);
	if (
		tenant === undefined ||
		id === undefined ||
		version === undefined ||
		revision === undefined ||
		!plainColumn(tenant, resource.tenantType) ||
		!notNull(tenant) ||
		!plainColumn(id, resource.idType) ||
		!notNull(id) ||
		version.generated !== "" ||
		!plainColumn(revision, "int8") ||
		!notNull(revision)
	)
		return "column_mismatch";
	for (const [column, type] of [
		[tenant, resource.tenantType],
		[id, resource.idType],
	] as const)
		if (type === "text" ? column.deterministic !== true : column.collation !== "none")
			return "collation_mismatch";
	const zero = normalizePgExpression(revision.defaultExpr);
	if (
		!revision.hasDefault ||
		revision.defaultForeign !== false ||
		zero === undefined ||
		!ZERO_REVISION.test(zero)
	)
		return "default_mismatch";

	// The tenant-resource key: an exact two-column unique index on (tenant, id).
	const pair = [tenant.attnum, id.attnum];
	const qualifies = (index: PgIndex) =>
		index.unique &&
		sound(index) &&
		index.natts === 2 &&
		index.nkeyatts === 2 &&
		sameNumbers(index.keys, pair);
	if (!catalog.indexes.some(qualifies)) return "resource_key_mismatch";
	const reserved = catalog.reserved;
	if (reserved !== undefined) {
		const holder = catalog.indexes.find((index) => index.oid === reserved.oid);
		const relation = (catalog.identities.get(spec.ordinal) as PgIdentity).oid;
		if (
			reserved.kind !== "i" ||
			reserved.relation !== relation ||
			holder === undefined ||
			!qualifies(holder)
		)
			return "resource_key_mismatch";
	}
	return undefined;
}
