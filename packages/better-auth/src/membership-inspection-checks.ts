import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { CapturedBinding } from "./membership-binding-config.js";
/**
 * Internal (no package export): the fixed checks of the 1B.2a schema inspection, documented in
 * `membership-inspection.ts`. Pure: they hold no connection, pool, transaction or lease, and never
 * open, own or end a transaction. They consume the statement function the inspector's owner
 * (`membership-runtime.ts`) supplies for one inspection; nothing here supplies one.
 */
import {
	type Dialect,
	invalid,
	nameKey,
	type Row,
	render,
	requireUtf8,
	statementColumns,
} from "./membership-evidence.js";
import {
	PG_OWN_ACCESS_SHARE_LOCKS,
	requireOid,
} from "./membership-inspection-postgres-identity.js";
import type { PgReadGuard } from "./membership-inspection-postgres-reads.js";
import {
	errorCode,
	fold,
	type InspectionQuery,
	integer,
	keyParts,
	mainPragma,
	temporaryTriggerTargetsMain,
} from "./membership-inspection-sqlite-metadata.js";
import { quote } from "./tables.js";

/** The relations inspected, named by their role in the configuration. */
export type SchemaRelationRole = "deployment" | "families" | "membership" | "user" | "bindings";

export type SchemaIncompatibility =
	| "relation_missing"
	| "relation_kind"
	| "relation_inheritance"
	| "relation_rules"
	| "relation_security"
	| "trigger_present"
	| "column_missing"
	| "column_unexpected"
	| "column_type"
	| "column_generated"
	| "column_default"
	| "column_nullability"
	| "column_collation"
	| "key_missing"
	| "privilege_missing";

/**
 * Compatibility with the structural requirements, as seen in this inspection's own transaction.
 * Never a capability: it states nothing about any later transaction.
 */
export type SchemaInspection =
	| { readonly compatible: true }
	| {
			readonly compatible: false;
			readonly relation: SchemaRelationRole;
			readonly reason: SchemaIncompatibility;
			/** The configured (or, for `column_unexpected`, the found) column name. */
			readonly column?: string;
	  };

/** The checks for one captured configuration. Neither method opens or ends a transaction. */
interface SchemaInspectionPlan {
	readonly dialect: Dialect;
	/** Inside the owner's SERIALIZABLE READ WRITE transaction, before any statement ran in it. */
	postgres(query: InspectionQuery): Promise<SchemaInspection>;
	/** Inside the owner's `BEGIN IMMEDIATE` transaction on `main`, before any lease. */
	sqlite(query: InspectionQuery): Promise<SchemaInspection>;
	/**
	 * The stages of the PostgreSQL checks for the combined catalog inspection (1B.2d.3), inside one
	 * owned transaction whose lock timeout is already set. The standalone `postgres` keeps its own
	 * statement sequence and result. No stage opens, ends or hands on the transaction.
	 */
	readonly compose: {
		/** The relations in lock order: role, exact schema (`main` on SQLite), name, quoted SQL. */
		readonly relations: readonly SchemaRelation[];
		/** Writer fence order is identical to the schema lock order. */
		readonly writerTargets: readonly (SchemaRelation & { readonly ledger: boolean })[];
		lockPostgres(query: InspectionQuery): Promise<SchemaInspection>;
		identifyPostgres(query: InspectionQuery): Promise<readonly SchemaHeader[]>;
		/** The metadata checks against the identified headers; the tenant column's native type. */
		verifyPostgres(
			query: InspectionQuery,
			headers: readonly SchemaHeader[],
		): Promise<SchemaRefusal | { readonly tenantType: string | undefined }>;
		probePostgres(
			query: InspectionQuery,
			headers: readonly SchemaHeader[],
			guard: PgReadGuard,
		): Promise<SchemaInspection>;
	};
}

/** One inspected relation's identity, for a composed inspection's accounting. */
export interface SchemaRelation {
	readonly role: SchemaRelationRole;
	readonly schema: string;
	readonly name: string;
	readonly sql: string;
}

type ColumnKind = "identifier" | "text" | "boolean" | "ledger_text" | "generation";
/** `not_null`: must refuse NULL. `nullable`: must accept NULL. `either`: not checked. */
type Nullability = "not_null" | "nullable" | "either";

interface ColumnSpec {
	readonly name: string;
	readonly kind: ColumnKind;
	readonly nulls: Nullability;
}

interface RelationSpec {
	readonly role: SchemaRelationRole;
	/** PostgreSQL: the resolved schema. SQLite: `undefined` (always `main`). */
	readonly schema: string | undefined;
	readonly name: string;
	/** The qualified, quoted relation. */
	readonly sql: string;
	readonly ledger: boolean;
	readonly columns: readonly ColumnSpec[];
	/** The exact unique key, as a set of column names. */
	readonly key: readonly string[];
	/** The PostgreSQL `FOR SHARE` probe: alias, the columns 1B.1 filters on and its order key. */
	readonly lock: {
		readonly alias: string;
		readonly where: readonly string[];
		readonly order: string | undefined;
	};
}

const COMPATIBLE: SchemaInspection = Object.freeze({ compatible: true });

type SchemaRefusal = Extract<SchemaInspection, { readonly compatible: false }>;

function refuse(
	relation: SchemaRelationRole,
	reason: SchemaIncompatibility,
	column?: string,
): SchemaRefusal {
	return Object.freeze({
		compatible: false,
		relation,
		reason,
		...(column === undefined ? {} : { column }),
	});
}

const ledgerText = (name: string, nulls: Nullability = "not_null"): ColumnSpec => ({
	name,
	kind: "ledger_text",
	nulls,
});

/**
 * The relations to inspect, in lock order, from the captured configuration. PostgreSQL requires a
 * resolved schema for every relation; no two relations may be one table, as the dialect compares
 * names (SQLite folds ASCII case).
 */
function relationSpecs(captured: CapturedBinding): readonly RelationSpec[] {
	const { dialect, ledger } = captured;
	const configuration = captured.source.configuration;
	const resolved = (schema: string | null | undefined, role: SchemaRelationRole) => {
		if (dialect === "sqlite") return undefined;
		if (schema === null || schema === undefined)
			invalid(`schema inspection requires a resolved PostgreSQL schema for the ${role} relation`);
		return schema;
	};
	const qualified = (schema: string | undefined, name: string) =>
		dialect === "sqlite" ? `main.${quote(name)}` : `${quote(schema as string)}.${quote(name)}`;
	const ledgerSchema = resolved(ledger.schema, "deployment");
	const specs: RelationSpec[] = [
		{
			role: "deployment",
			schema: ledgerSchema,
			name: ledger.deployment.name,
			sql: qualified(ledgerSchema, ledger.deployment.name),
			ledger: true,
			columns: ["deployment_id", "status", "source", "catalog"].map((name) => ledgerText(name)),
			key: ["deployment_id"],
			lock: { alias: "d", where: ["deployment_id"], order: undefined },
		},
		{
			role: "families",
			schema: ledgerSchema,
			name: ledger.families.name,
			sql: qualified(ledgerSchema, ledger.families.name),
			ledger: true,
			columns: ["deployment_id", "family", "storage", "status"].map((name) => ledgerText(name)),
			key: ["deployment_id", "family"],
			lock: { alias: "f", where: ["deployment_id"], order: "family" },
		},
	];
	const eligibility = (
		check: { readonly column: string; readonly equals: string | boolean } | null,
	): ColumnSpec[] =>
		check === null
			? []
			: [
					{
						name: check.column,
						kind: typeof check.equals === "boolean" ? "boolean" : "text",
						nulls: "either",
					},
				];
	const { membership, user } = configuration;
	if (membership !== null) {
		const schema = resolved(membership.schema, "membership");
		specs.push({
			role: "membership",
			schema,
			name: membership.table,
			sql: qualified(schema, membership.table),
			ledger: false,
			columns: [
				{ name: membership.tenant, kind: "identifier", nulls: "not_null" },
				{ name: membership.subject, kind: "identifier", nulls: "not_null" },
				{ name: membership.tenure, kind: "text", nulls: "either" },
				...eligibility(membership.eligibility),
			],
			key: [membership.tenant, membership.subject],
			lock: {
				alias: "m",
				where: [membership.tenant, membership.subject],
				order: membership.subject,
			},
		});
	}
	const userSchema = resolved(user.schema, "user");
	specs.push(
		{
			role: "user",
			schema: userSchema,
			name: user.table,
			sql: qualified(userSchema, user.table),
			ledger: false,
			columns: [
				{ name: user.id, kind: "identifier", nulls: "not_null" },
				...(user.incarnation === null
					? []
					: [{ name: user.incarnation, kind: "text" as const, nulls: "either" as const }]),
				...eligibility(user.eligibility),
			],
			key: [user.id],
			lock: { alias: "u", where: [user.id], order: user.id },
		},
		{
			role: "bindings",
			schema: ledgerSchema,
			name: ledger.bindings.name,
			sql: qualified(ledgerSchema, ledger.bindings.name),
			ledger: true,
			columns: [
				...["deployment_id", "tenant_id", "subject_type", "subject_id", "mode"].map((name) =>
					ledgerText(name),
				),
				{ name: "generation", kind: "generation", nulls: "not_null" },
				ledgerText("state"),
				ledgerText("membership_incarnation", "nullable"),
				ledgerText("user_incarnation", "nullable"),
			],
			key: ["deployment_id", "tenant_id", "subject_type", "subject_id"],
			lock: {
				alias: "b",
				where: ["deployment_id", "tenant_id", "subject_type", "subject_id"],
				order: "subject_id",
			},
		},
	);
	const seen = new Map<string, SchemaRelationRole>();
	for (const spec of specs) {
		const key = `${nameKey(spec.schema ?? "", dialect)}.${nameKey(spec.name, dialect)}`;
		const other = seen.get(key);
		if (other !== undefined)
			invalid(`schema inspection: the ${other} and ${spec.role} relations must be distinct tables`);
		seen.set(key, spec.role);
	}
	return Object.freeze(specs.map((spec) => Object.freeze(spec)));
}

// ---------------------------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------------------------

/*
 * Every comparison below names its built-in operator (`OPERATOR(pg_catalog.<op>)`) on operands of
 * explicit `pg_catalog` types, uses searched `CASE WHEN`, and compares names in the "C"
 * collation: the caller's own `search_path`, which is never changed, cannot substitute an operator.
 */
const EQ = "OPERATOR(pg_catalog.=)";

const PG_TYPE = (expression: string) => {
	const is = (type: string) =>
		`${expression} ${EQ} 'pg_catalog.${type}'::pg_catalog.regtype::pg_catalog.oid`;
	return `CASE WHEN ${is("text")} THEN 'text'
	WHEN ${is("varchar")} THEN 'varchar'
	WHEN ${is("uuid")} THEN 'uuid'
	WHEN ${is("bool")} THEN 'bool'
	WHEN ${is("int8")} THEN 'int8'
	ELSE 'other' END`;
};

/**
 * The relation in its exact schema, with the statement's encodings. `can_select_tableoid`: the
 * combined inspection's row reads project the `tableoid` system column (checked for ledgers there).
 */
const PG_RELATION = `SELECT c.oid::pg_catalog.text AS oid, c.relkind::pg_catalog.text AS kind,
	c.relpersistence::pg_catalog.text AS persistence, c.relispartition AS partition,
	c.relrowsecurity AS row_security, c.relforcerowsecurity AS forced_row_security,
	EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
		WHERE i.inhrelid ${EQ} c.oid OR i.inhparent ${EQ} c.oid) AS inherits,
	EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class ${EQ} c.oid) AS rules,
	EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid ${EQ} c.oid AND NOT t.tgisinternal) AS triggers,
	pg_catalog.has_schema_privilege(n.oid, 'USAGE'::pg_catalog.text) AS can_use_schema,
	pg_catalog.has_any_column_privilege(c.oid, 'UPDATE'::pg_catalog.text) AS can_update,
	CASE WHEN c.relkind ${EQ} 'r'::pg_catalog."char"
		THEN pg_catalog.has_column_privilege(c.oid, 'tableoid'::pg_catalog.text, 'SELECT'::pg_catalog.text)
		ELSE false
	END AS can_select_tableoid,
	${render(statementColumns("postgres", false))}
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid ${EQ} c.relnamespace
WHERE n.nspname ${EQ} $1::pg_catalog.text COLLATE pg_catalog."C"
	AND c.relname ${EQ} $2::pg_catalog.text COLLATE pg_catalog."C"`;

/**
 * Every live user column. `notnull_invalid`: a NOT NULL constraint stored NOT VALID or (PostgreSQL
 * 18) NOT ENFORCED. PostgreSQL 18 stores NOT NULL in `pg_constraint`; PostgreSQL 17 has no such
 * row, and none can be NOT VALID. The enforcement flag is read through the row's JSON form so the
 * one statement parses on both versions (`conenforced` is new in 18).
 */
const PG_COLUMNS = `SELECT a.attnum::pg_catalog.int4 AS attnum, a.attname::pg_catalog.text AS name,
	${PG_TYPE("a.atttypid")} AS type,
	a.attnotnull AS notnull,
	EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid ${EQ} a.attrelid
		AND k.contype ${EQ} 'n'::pg_catalog."char"
		AND a.attnum ${EQ} ANY (k.conkey)
		AND (NOT k.convalidated
			OR (pg_catalog.to_jsonb(k) OPERATOR(pg_catalog.->>) 'conenforced'::pg_catalog.text)
				${EQ} 'false'::pg_catalog.text)) AS notnull_invalid,
	a.atthasdef AS has_default, a.attidentity::pg_catalog.text AS identity,
	a.attgenerated::pg_catalog.text AS generated,
	a.attcollation::pg_catalog.text AS collation,
	co.collisdeterministic AS deterministic,
	(co.collname ${EQ} 'C'::pg_catalog.name
		AND co.collnamespace ${EQ} 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid) AS c_collation,
	pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT'::pg_catalog.text) AS can_select
FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_collation co ON co.oid ${EQ} a.attcollation
WHERE a.attrelid ${EQ} $1::pg_catalog.oid AND a.attnum OPERATOR(pg_catalog.>) 0::pg_catalog.int2
	AND NOT a.attisdropped
ORDER BY a.attnum`;

/** Every key part (of `indnkeyatts`) of every unique index, INCLUDE columns left out. */
const PG_UNIQUE_KEYS = `SELECT i.indexrelid::pg_catalog.text AS index, i.indnkeyatts::pg_catalog.int4 AS nkeys,
	i.indimmediate AS immediate, i.indisvalid AS valid, i.indisready AS ready, i.indislive AS live,
	(i.indpred IS NULL) AS unconditional, (i.indexprs IS NULL) AS plain,
	am.amname::pg_catalog.text AS method, k.position::pg_catalog.int4 AS position,
	i.indkey[k.position]::pg_catalog.int4 AS attnum,
	i.indcollation[k.position]::pg_catalog.text AS collation,
	opc.opcdefault AS default_opclass,
	(opc.opcnamespace ${EQ} 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid) AS builtin_opclass,
	${PG_TYPE("opc.opcintype")} AS opclass_type
FROM pg_catalog.pg_index i
JOIN pg_catalog.pg_class ic ON ic.oid ${EQ} i.indexrelid
JOIN pg_catalog.pg_am am ON am.oid ${EQ} ic.relam
CROSS JOIN LATERAL pg_catalog.generate_series(0::pg_catalog.int4,
	i.indnkeyatts::pg_catalog.int4 OPERATOR(pg_catalog.-) 1::pg_catalog.int4) AS k(position)
LEFT JOIN pg_catalog.pg_opclass opc ON opc.oid ${EQ} i.indclass[k.position]
WHERE i.indrelid ${EQ} $1::pg_catalog.oid AND i.indisunique
ORDER BY i.indexrelid, k.position`;

const PG_TYPES: Readonly<Record<ColumnKind, readonly string[]>> = {
	identifier: ["text", "varchar", "uuid"],
	text: ["text", "varchar"],
	boolean: ["bool"],
	ledger_text: ["text"],
	generation: ["int8"],
};

/**
 * The `FOR SHARE` statement shaped like 1B.1's lock of this relation, matching no row. Composed
 * (1B.2d.3): `FROM ONLY`, so the probe reads the verified relation alone.
 */
function pgLockProbe(spec: RelationSpec, only = false): string {
	const { alias, where, order } = spec.lock;
	const columns = where.map((column) => `${alias}.${quote(column)} IS NOT NULL`).join(" AND ");
	const byKey =
		order === undefined
			? ""
			: `(${alias}.${quote(order)})::pg_catalog.text COLLATE pg_catalog."C", `;
	return `SELECT 1 AS rb_locked FROM ${only ? "ONLY " : ""}${spec.sql} AS ${alias}
WHERE false AND ${columns}
ORDER BY ${byKey}${alias}.ctid
LIMIT 1 FOR SHARE OF ${alias}`;
}

/** A refused lock or probe statement as an incompatibility; anything else is thrown. */
function pgRefusal(error: unknown): SchemaIncompatibility | undefined {
	switch (errorCode(error)) {
		case "42P01": // undefined_table
		case "3F000": // invalid_schema_name
			return "relation_missing";
		case "42501": // insufficient_privilege
			return "privilege_missing";
		case "42809": // wrong_object_type
		case "0A000": // feature_not_supported
			return "relation_kind";
		default:
			return undefined;
	}
}

interface PgColumn {
	readonly attnum: number;
	readonly type: string;
	readonly collation: string;
}

/** Whether one unique index's key parts prove exactly `key`. */
function pgProvesKey(parts: readonly Row[], key: readonly PgColumn[]): boolean {
	const first = parts[0];
	if (
		first === undefined ||
		first.method !== "btree" ||
		first.nkeys !== key.length ||
		parts.length !== key.length ||
		first.immediate !== true ||
		first.valid !== true ||
		first.ready !== true ||
		first.live !== true ||
		first.unconditional !== true ||
		first.plain !== true
	)
		return false;
	const seen = new Set<number>();
	for (const part of parts) {
		const column = key.find((candidate) => candidate.attnum === part.attnum);
		if (column === undefined || seen.has(column.attnum)) return false;
		seen.add(column.attnum);
		if (part.collation !== column.collation) return false;
		if (part.default_opclass !== true || part.builtin_opclass !== true) return false;
		// The built-in default B-tree equality of the column's own type (`varchar` uses `text_ops`).
		if (part.opclass_type !== (column.type === "uuid" ? "uuid" : "text")) return false;
	}
	return seen.size === key.length;
}

/**
 * One relation's metadata checks. `header` (composed only): the OID the combined inspection's
 * identity batch verified under its lock; the relation found by name must be that very relation
 * (else `dependency_unavailable`), and a ledger must grant SELECT on `tableoid` for the guarded
 * row reads.
 */
async function inspectPgRelation(
	query: InspectionQuery,
	spec: RelationSpec,
	found: Map<SchemaRelationRole, ReadonlyMap<string, PgColumn>>,
	header?: SchemaHeader,
): Promise<SchemaRefusal | undefined> {
	const relations = await query(PG_RELATION, [spec.schema as string, spec.name]);
	const relation = relations.length === 1 ? relations[0] : undefined;
	if (relations.length > 1) throw new ConsistencyUnavailableError("dependency_unavailable");
	if (header !== undefined && relation?.oid !== header.oid)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	if (relation === undefined) return refuse(spec.role, "relation_missing");
	requireUtf8(relation);
	if (relation.kind !== "r" || relation.persistence !== "p" || relation.partition !== false)
		return refuse(spec.role, "relation_kind");
	if (relation.inherits !== false) return refuse(spec.role, "relation_inheritance");
	if (relation.rules !== false) return refuse(spec.role, "relation_rules");
	if (relation.row_security !== false || relation.forced_row_security !== false)
		return refuse(spec.role, "relation_security");
	if (spec.ledger && relation.triggers !== false) return refuse(spec.role, "trigger_present");
	if (typeof relation.oid !== "string")
		throw new ConsistencyUnavailableError("dependency_unavailable");
	const rows = await query(PG_COLUMNS, [relation.oid]);
	const byName = new Map(rows.map((row) => [row.name, row]));
	const columns = new Map<string, PgColumn>();
	for (const column of spec.columns) {
		const row = byName.get(column.name);
		if (row === undefined) return refuse(spec.role, "column_missing", column.name);
		if (row.generated !== "") return refuse(spec.role, "column_generated", column.name);
		if (spec.ledger && (row.identity !== "" || row.has_default !== false))
			return refuse(spec.role, "column_default", column.name);
		const type = row.type;
		if (typeof type !== "string" || !PG_TYPES[column.kind].includes(type))
			return refuse(spec.role, "column_type", column.name);
		const notNull = row.notnull === true && row.notnull_invalid === false;
		if (
			(column.nulls === "not_null" && !notNull) ||
			(column.nulls === "nullable" && row.notnull !== false)
		)
			return refuse(spec.role, "column_nullability", column.name);
		if (type === "text" || type === "varchar") {
			const collation = spec.ledger ? row.c_collation : row.deterministic;
			if (collation !== true) return refuse(spec.role, "column_collation", column.name);
		}
		if (typeof row.attnum !== "number" || typeof row.collation !== "string")
			throw new ConsistencyUnavailableError("dependency_unavailable");
		columns.set(column.name, { attnum: row.attnum, type, collation: row.collation });
	}
	if (spec.ledger) {
		const expected = new Set(spec.columns.map((column) => column.name));
		for (const row of rows)
			if (typeof row.name !== "string" || !expected.has(row.name))
				return refuse(spec.role, "column_unexpected", String(row.name));
	}
	const key = spec.key.map((name) => columns.get(name) as PgColumn);
	const parts = await query(PG_UNIQUE_KEYS, [relation.oid]);
	const indexes = new Map<unknown, Row[]>();
	for (const part of parts) indexes.set(part.index, [...(indexes.get(part.index) ?? []), part]);
	if (![...indexes.values()].some((index) => pgProvesKey(index, key)))
		return refuse(spec.role, "key_missing");
	// Each privilege on its own: USAGE, SELECT per required column, UPDATE on some column.
	if (relation.can_use_schema !== true) return refuse(spec.role, "privilege_missing");
	for (const column of spec.columns)
		if (byName.get(column.name)?.can_select !== true)
			return refuse(spec.role, "privilege_missing", column.name);
	if (relation.can_update !== true) return refuse(spec.role, "privilege_missing");
	if (header !== undefined && spec.ledger && relation.can_select_tableoid !== true)
		return refuse(spec.role, "privilege_missing");
	found.set(spec.role, columns);
	return undefined;
}

interface Subjects {
	readonly user: string;
	readonly membership: string | undefined;
	readonly tenant: string | undefined;
}

/** Each relation locked in lock order; a refused lock ends the inspection. */
async function lockPgRelations(
	query: InspectionQuery,
	specs: readonly RelationSpec[],
): Promise<SchemaInspection> {
	for (const spec of specs) {
		try {
			await query(`LOCK TABLE ONLY ${spec.sql} IN ACCESS SHARE MODE`, []);
		} catch (error) {
			const reason = pgRefusal(error);
			if (reason === undefined) throw error;
			return refuse(spec.role, reason);
		}
	}
	return COMPATIBLE;
}

/**
 * Every relation's metadata checks in lock order, then subject compatibility. Returns the verified
 * native type of the membership tenant column (`undefined` in single mode).
 */
async function checkPgRelations(
	query: InspectionQuery,
	specs: readonly RelationSpec[],
	subjects: Subjects,
	headers?: readonly SchemaHeader[],
): Promise<SchemaRefusal | { readonly tenantType: string | undefined }> {
	const found = new Map<SchemaRelationRole, ReadonlyMap<string, PgColumn>>();
	for (const [index, spec] of specs.entries()) {
		const refusal = await inspectPgRelation(query, spec, found, headers?.[index]);
		if (refusal !== undefined) return refusal;
	}
	// The membership subject holds user IDs: both native `uuid`, or both text.
	if (subjects.membership !== undefined) {
		const subject = found.get("membership")?.get(subjects.membership);
		const user = found.get("user")?.get(subjects.user);
		if ((subject?.type === "uuid") !== (user?.type === "uuid"))
			return refuse("membership", "column_type", subjects.membership);
	}
	const tenant =
		subjects.tenant === undefined ? undefined : found.get("membership")?.get(subjects.tenant);
	return { tenantType: tenant?.type };
}

async function inspectPostgres(
	query: InspectionQuery,
	specs: readonly RelationSpec[],
	subjects: Subjects,
): Promise<SchemaInspection> {
	// Before any statement that takes a snapshot: each relation locked in lock order. A refused
	// lock ends the inspection (the transaction is then failed and only rolled back).
	const locked = await lockPgRelations(query, specs);
	if (!locked.compatible) return locked;
	const checked = await checkPgRelations(query, specs, subjects);
	if ("compatible" in checked) return checked;
	// Last, the real row-lock statements under the actual role.
	for (const spec of specs) {
		try {
			await query(pgLockProbe(spec), []);
		} catch (error) {
			const reason = pgRefusal(error);
			if (reason === undefined) throw error;
			return refuse(spec.role, reason);
		}
	}
	return COMPATIBLE;
}

// ---------------------------------------------------------------------------------------------
// PostgreSQL composition (1B.2d.3): the same checks split at the lock, identity, metadata and
// privilege-probe stages, for the combined catalog inspection's one owned transaction.
// ---------------------------------------------------------------------------------------------

/** One source or ledger relation, as verified under the composing transaction's lock. */
export interface SchemaHeader {
	readonly role: SchemaRelationRole;
	readonly schema: string;
	readonly name: string;
	/** The quoted qualified relation. */
	readonly sql: string;
	readonly oid: string;
}

/**
 * The first snapshot statement of the composed schedule: every relation by exact schema and name
 * (`$1` a JSON array of `{o, s, n, q}`), whether this backend holds its ACCESS SHARE lock, the
 * session's qualified resolution, and the encodings.
 */
const PG_IDENTITY = `SELECT r.o::pg_catalog.text AS ordinal, c.oid::pg_catalog.text AS oid,
	EXISTS (SELECT 1 FROM pg_catalog.pg_locks l WHERE ${PG_OWN_ACCESS_SHARE_LOCKS}
		AND l.relation ${EQ} c.oid) AS locked,
	pg_catalog.to_regclass(r.q)::pg_catalog.oid::pg_catalog.text AS qualified,
	${render(statementColumns("postgres", false))}
FROM pg_catalog.json_to_recordset($1::pg_catalog.json)
	AS r(o pg_catalog.int4, s pg_catalog.text, n pg_catalog.text, q pg_catalog.text)
LEFT JOIN pg_catalog.pg_namespace n ON n.nspname ${EQ} r.s COLLATE pg_catalog."C"
LEFT JOIN pg_catalog.pg_class c ON c.relnamespace ${EQ} n.oid
	AND c.relname ${EQ} r.n COLLATE pg_catalog."C"`;

function fail(): never {
	throw new ConsistencyUnavailableError("dependency_unavailable");
}

/**
 * The identity of every relation after its lock: present in the snapshot, still locked, its
 * qualified name resolving to it, canonical distinct OIDs, UTF8 encodings. Anything else throws.
 */
async function identifyPgRelations(
	query: InspectionQuery,
	specs: readonly RelationSpec[],
): Promise<readonly SchemaHeader[]> {
	const rows = await query(PG_IDENTITY, [
		JSON.stringify(
			specs.map((spec, ordinal) => ({ o: ordinal, s: spec.schema, n: spec.name, q: spec.sql })),
		),
	]);
	if (rows.length !== specs.length) fail();
	const headers: (SchemaHeader | undefined)[] = specs.map(() => undefined);
	const oids = new Set<string>();
	for (const row of rows) {
		requireUtf8(row);
		const ordinal = typeof row.ordinal === "string" ? Number(row.ordinal) : Number.NaN;
		const spec = specs[ordinal];
		if (spec === undefined || headers[ordinal] !== undefined) fail();
		const oid = requireOid(row.oid);
		if (row.locked !== true || row.qualified !== oid || oids.has(oid)) fail();
		oids.add(oid);
		headers[ordinal] = Object.freeze({
			role: spec.role,
			schema: spec.schema as string,
			name: spec.name,
			sql: spec.sql,
			oid,
		});
	}
	return Object.freeze(headers as SchemaHeader[]);
}

/**
 * The composed privilege probes: each relation's `FOR SHARE` statement (`FROM ONLY`) in lock
 * order, matching no row, bracketed by the read guard's exact ACCESS SHARE accounting (only the
 * target's own indexes and TOAST storage may be added). After each, this backend's ROW SHARE locks
 * must be the targets probed so far and their own indexes and TOAST storage, nothing else.
 */
async function probePgRelations(
	query: InspectionQuery,
	specs: readonly RelationSpec[],
	headers: readonly SchemaHeader[],
	guard: PgReadGuard,
): Promise<SchemaInspection> {
	for (const [index, spec] of specs.entries()) {
		const header = headers[index];
		if (header === undefined || header.role !== spec.role) fail();
		await guard.expectExact(query);
		try {
			const rows = await query(pgLockProbe(spec, true), []);
			if (rows.length !== 0) fail();
		} catch (error) {
			const reason = pgRefusal(error);
			// The relation was already locked and identified before this zero-row probe.
			if (reason === "relation_missing" || reason === "relation_kind") fail();
			if (reason === undefined) throw error;
			return refuse(spec.role, reason);
		}
		await guard.acceptDelta(query, header.oid);
		await guard.acceptRowShare(query, header.oid);
	}
	return COMPATIBLE;
}

// ---------------------------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------------------------

const SQLITE_TYPES: Readonly<Record<ColumnKind, string>> = {
	identifier: "TEXT",
	text: "TEXT",
	boolean: "INTEGER",
	ledger_text: "TEXT",
	generation: "INTEGER",
};

/** The savepoint that scopes one collation probe; rolled back and released at once. */
const SQLITE_PROBE_SCOPE = "rb_schema_inspection";

/**
 * The declared collation of each of `columns`, from SQLite's own resolution: a probe index without
 * COLLATE clauses inherits each column's declared collation. Created in `main` (so on the `main`
 * table), `WHERE 0` so no entry is written, inside a savepoint that is rolled back and released
 * whatever happens; the first failure is the one thrown. The probe is also the inspection's proof
 * of a writable `main`: it fails (`SQLITE_READONLY`) on a read-only connection, and no compatible
 * result exists without it.
 */
async function declaredCollations(
	query: InspectionQuery,
	table: string,
	columns: readonly string[],
): Promise<readonly unknown[]> {
	// Every relation has a text column, so every relation runs the probe; never skipped.
	if (columns.length === 0) throw new ConsistencyUnavailableError("dependency_unavailable");
	const probe = `rb_inspection_${crypto.randomUUID().replaceAll("-", "")}`;
	let failure: { readonly error: unknown } | undefined;
	let collations: readonly unknown[] = [];
	await query(`SAVEPOINT ${SQLITE_PROBE_SCOPE}`, []);
	try {
		const existing = await query(
			"SELECT type FROM main.sqlite_schema WHERE name = ?1 COLLATE NOCASE",
			[probe],
		);
		if (existing.length > 0) throw new ConsistencyUnavailableError("dependency_unavailable");
		await query(
			`CREATE INDEX main.${quote(probe)} ON ${quote(table)} (${columns.map(quote).join(", ")}) WHERE 0`,
			[],
		);
		const keys = await keyParts(query, probe);
		if (keys.length !== columns.length)
			throw new ConsistencyUnavailableError("dependency_unavailable");
		collations = keys.map((key) => key.coll);
	} catch (error) {
		failure = { error };
	}
	try {
		await query(`ROLLBACK TO ${SQLITE_PROBE_SCOPE}`, []);
		await query(`RELEASE ${SQLITE_PROBE_SCOPE}`, []);
	} catch (error) {
		failure ??= { error };
	}
	if (failure !== undefined) throw failure.error;
	return collations;
}

const binary = (collation: unknown) =>
	typeof collation === "string" && collation.toUpperCase() === "BINARY";

async function sqliteProvesKey(
	query: InspectionQuery,
	index: Row,
	key: readonly string[],
): Promise<boolean> {
	if (integer(index.unique) !== 1 || integer(index.partial) !== 0) return false;
	if (typeof index.name !== "string") return false;
	const parts = await keyParts(query, index.name);
	if (parts.length !== key.length) return false;
	const wanted = new Set(key.map(fold));
	const seen = new Set<string>();
	for (const part of parts) {
		const cid = integer(part.cid);
		if (cid === undefined || cid < 0 || typeof part.name !== "string") return false;
		const name = fold(part.name);
		if (!wanted.has(name) || seen.has(name) || !binary(part.coll)) return false;
		seen.add(name);
	}
	return seen.size === key.length;
}

/**
 * No trigger on a ledger. In `main`, none on a table of that name: a permanent trigger fires only
 * on a table of its own schema. TEMP triggers record only the bare table name, whatever schema
 * their target is in, so each one of that name is refused unless its stored header names a schema
 * explicitly and that schema is an attached or temporary database, never `main`. An unqualified
 * target can be reattached to `main` by a later schema change (SQLite's CREATE TRIGGER, section
 * 7), so it is refused, as is any header the scanner cannot read with certainty.
 *
 * Shared with the 1B.2b ledger migration's validation (`membership-ledger-migration-plan.ts`), which
 * applies the same rule to the ledgers it creates. Like the other checks it only consumes the
 * statement function its caller's owner supplies.
 */
export async function ledgerTriggered(
	query: InspectionQuery,
	spec: { readonly name: string },
): Promise<boolean> {
	const permanent = await query(
		"SELECT 1 AS found FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1 COLLATE NOCASE LIMIT 1",
		[spec.name],
	);
	if (permanent.length > 0) return true;
	return temporaryTriggerTargetsMain(query, spec.name);
}

async function inspectSqliteRelation(
	query: InspectionQuery,
	spec: RelationSpec,
): Promise<SchemaInspection | undefined> {
	const rows = await mainPragma(query, "table_xinfo", spec.name);
	const byName = new Map(
		rows.map((row) => [typeof row.name === "string" ? fold(row.name) : undefined, row]),
	);
	for (const column of spec.columns) {
		const row = byName.get(fold(column.name));
		if (row === undefined) return refuse(spec.role, "column_missing", column.name);
		if (integer(row.hidden) !== 0) return refuse(spec.role, "column_generated", column.name);
		if (spec.ledger && row.dflt_value !== null)
			return refuse(spec.role, "column_default", column.name);
		if (typeof row.type !== "string" || row.type.toUpperCase() !== SQLITE_TYPES[column.kind])
			return refuse(spec.role, "column_type", column.name);
		const notNull = integer(row.notnull);
		if (
			(column.nulls === "not_null" && notNull !== 1) ||
			(column.nulls === "nullable" && notNull !== 0)
		)
			return refuse(spec.role, "column_nullability", column.name);
	}
	if (spec.ledger) {
		const expected = new Set(spec.columns.map((column) => fold(column.name)));
		for (const row of rows)
			if (typeof row.name !== "string" || !expected.has(fold(row.name)))
				return refuse(spec.role, "column_unexpected", String(row.name));
		if (await ledgerTriggered(query, spec)) return refuse(spec.role, "trigger_present");
	}
	const text = spec.columns.filter((column) => SQLITE_TYPES[column.kind] === "TEXT");
	const collations = await declaredCollations(
		query,
		spec.name,
		text.map((column) => column.name),
	);
	for (const [index, column] of text.entries())
		if (!binary(collations[index])) return refuse(spec.role, "column_collation", column.name);
	for (const index of await mainPragma(query, "index_list", spec.name))
		if (await sqliteProvesKey(query, index, spec.key)) return undefined;
	return refuse(spec.role, "key_missing");
}

async function inspectSqlite(
	query: InspectionQuery,
	specs: readonly RelationSpec[],
): Promise<SchemaInspection> {
	for (const spec of specs) {
		const tables = await mainPragma(query, "table_list", spec.name);
		const table = tables.length === 1 ? tables[0] : undefined;
		if (tables.length > 1) throw new ConsistencyUnavailableError("dependency_unavailable");
		if (table === undefined) return refuse(spec.role, "relation_missing");
		if (table.schema !== "main") throw new ConsistencyUnavailableError("dependency_unavailable");
		if (table.type !== "table" || (spec.ledger && integer(table.strict) !== 1))
			return refuse(spec.role, "relation_kind");
	}
	// No preliminary write: each relation's rolled-back probe index proves `main` writable.
	for (const spec of specs) {
		const refusal = await inspectSqliteRelation(query, spec);
		if (refusal !== undefined) return refusal;
	}
	return COMPATIBLE;
}

/**
 * The inspection checks for one captured binding configuration. Configuration the inspection
 * cannot use (an unresolved PostgreSQL schema, two relations naming one table) is a
 * `RolebookConfigurationError` here, before any connection is touched.
 */
export function planSchemaInspection(captured: CapturedBinding): SchemaInspectionPlan {
	const specs = relationSpecs(captured);
	const { configuration } = captured.source;
	const subjects = Object.freeze({
		user: configuration.user.id,
		membership: configuration.membership?.subject,
		tenant: configuration.membership?.tenant,
	});
	const relations = Object.freeze(
		specs.map((spec) =>
			Object.freeze({
				role: spec.role,
				schema: spec.schema ?? "main",
				name: spec.name,
				sql: spec.sql,
			}),
		),
	);
	return Object.freeze({
		dialect: captured.dialect,
		postgres: (query: InspectionQuery) => inspectPostgres(query, specs, subjects),
		sqlite: (query: InspectionQuery) => inspectSqlite(query, specs),
		compose: Object.freeze({
			relations,
			writerTargets: Object.freeze(
				relations.map((relation, i) =>
					Object.freeze({ ...relation, ledger: (specs[i] as RelationSpec).ledger }),
				),
			),
			lockPostgres: (query: InspectionQuery) => lockPgRelations(query, specs),
			identifyPostgres: (query: InspectionQuery) => identifyPgRelations(query, specs),
			verifyPostgres: (query: InspectionQuery, headers: readonly SchemaHeader[]) => {
				if (headers.length !== specs.length) fail();
				return checkPgRelations(query, specs, subjects, headers);
			},
			probePostgres: (
				query: InspectionQuery,
				headers: readonly SchemaHeader[],
				guard: PgReadGuard,
			) => probePgRelations(query, specs, headers, guard),
		}),
	});
}
