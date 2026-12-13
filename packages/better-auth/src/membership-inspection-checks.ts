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

/** Rows of one statement. Supplied by the owner of the transaction, never by this module. */
type InspectionQuery = (sql: string, values: readonly string[]) => Promise<readonly Row[]>;

/** The checks for one captured configuration. Neither method opens or ends a transaction. */
interface SchemaInspectionPlan {
	readonly dialect: Dialect;
	/** Inside the owner's SERIALIZABLE READ WRITE transaction, before any statement ran in it. */
	postgres(query: InspectionQuery): Promise<SchemaInspection>;
	/** Inside the owner's `BEGIN IMMEDIATE` transaction on `main`, before any lease. */
	sqlite(query: InspectionQuery): Promise<SchemaInspection>;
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

function refuse(
	relation: SchemaRelationRole,
	reason: SchemaIncompatibility,
	column?: string,
): SchemaInspection {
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

/** A SQLite integer as read with or without `safeIntegers`; anything else is `undefined`. */
function integer(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isInteger(value)) return value;
	if (typeof value === "bigint") return Number(value);
	return undefined;
}

/** SQLite compares identifiers folding ASCII case only. */
function fold(name: string): string {
	return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function errorCode(error: unknown): unknown {
	return typeof error === "object" && error !== null
		? (error as { readonly code?: unknown }).code
		: undefined;
}

// ---------------------------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------------------------

const PG_TYPE = (expression: string) =>
	`CASE ${expression}
	WHEN 'pg_catalog.text'::pg_catalog.regtype::pg_catalog.oid THEN 'text'
	WHEN 'pg_catalog.varchar'::pg_catalog.regtype::pg_catalog.oid THEN 'varchar'
	WHEN 'pg_catalog.uuid'::pg_catalog.regtype::pg_catalog.oid THEN 'uuid'
	WHEN 'pg_catalog.bool'::pg_catalog.regtype::pg_catalog.oid THEN 'bool'
	WHEN 'pg_catalog.int8'::pg_catalog.regtype::pg_catalog.oid THEN 'int8'
	ELSE 'other' END`;

/** The relation in its exact schema, with the statement's encodings. */
const PG_RELATION = `SELECT c.oid::pg_catalog.text AS oid, c.relkind::pg_catalog.text AS kind,
	c.relpersistence::pg_catalog.text AS persistence, c.relispartition AS partition,
	c.relrowsecurity AS row_security, c.relforcerowsecurity AS forced_row_security,
	EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid) AS inherits,
	EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class = c.oid) AS rules,
	EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AS triggers,
	pg_catalog.has_schema_privilege(n.oid, 'USAGE') AS can_use_schema,
	pg_catalog.has_any_column_privilege(c.oid, 'UPDATE') AS can_update,
	${render(statementColumns("postgres", false))}
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relname = $2`;

/**
 * Every live user column. `notnull_invalid`: a NOT NULL constraint stored NOT VALID (PostgreSQL 18
 * stores them in `pg_constraint`; PostgreSQL 17 has no such row, and none can be NOT VALID).
 */
const PG_COLUMNS = `SELECT a.attnum::pg_catalog.int4 AS attnum, a.attname::pg_catalog.text AS name,
	${PG_TYPE("a.atttypid")} AS type,
	a.attnotnull AS notnull,
	EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid = a.attrelid AND k.contype = 'n'
		AND a.attnum = ANY (k.conkey) AND NOT k.convalidated) AS notnull_invalid,
	a.atthasdef AS has_default, a.attidentity::pg_catalog.text AS identity,
	a.attgenerated::pg_catalog.text AS generated,
	a.attcollation::pg_catalog.text AS collation,
	co.collisdeterministic AS deterministic,
	(co.collname = 'C' AND co.collnamespace = 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid) AS c_collation,
	pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT') AS can_select
FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation
WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum`;

/** Every key part (of `indnkeyatts`) of every unique index, INCLUDE columns left out. */
const PG_UNIQUE_KEYS = `SELECT i.indexrelid::pg_catalog.text AS index, i.indnkeyatts::pg_catalog.int4 AS nkeys,
	i.indimmediate AS immediate, i.indisvalid AS valid, i.indisready AS ready, i.indislive AS live,
	(i.indpred IS NULL) AS unconditional, (i.indexprs IS NULL) AS plain,
	am.amname::pg_catalog.text AS method, k.position::pg_catalog.int4 AS position,
	i.indkey[k.position]::pg_catalog.int4 AS attnum,
	i.indcollation[k.position]::pg_catalog.text AS collation,
	opc.opcdefault AS default_opclass,
	(opc.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid) AS builtin_opclass,
	${PG_TYPE("opc.opcintype")} AS opclass_type
FROM pg_catalog.pg_index i
JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
JOIN pg_catalog.pg_am am ON am.oid = ic.relam
CROSS JOIN LATERAL pg_catalog.generate_series(0, i.indnkeyatts - 1) AS k(position)
LEFT JOIN pg_catalog.pg_opclass opc ON opc.oid = i.indclass[k.position]
WHERE i.indrelid = $1::pg_catalog.oid AND i.indisunique
ORDER BY i.indexrelid, k.position`;

const PG_TYPES: Readonly<Record<ColumnKind, readonly string[]>> = {
	identifier: ["text", "varchar", "uuid"],
	text: ["text", "varchar"],
	boolean: ["bool"],
	ledger_text: ["text"],
	generation: ["int8"],
};

/** The `FOR SHARE` statement shaped like 1B.1's lock of this relation, matching no row. */
function pgLockProbe(spec: RelationSpec): string {
	const { alias, where, order } = spec.lock;
	const columns = where.map((column) => `${alias}.${quote(column)} IS NOT NULL`).join(" AND ");
	const byKey =
		order === undefined
			? ""
			: `(${alias}.${quote(order)})::pg_catalog.text COLLATE pg_catalog."C", `;
	return `SELECT 1 AS rb_locked FROM ${spec.sql} AS ${alias}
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

async function inspectPgRelation(
	query: InspectionQuery,
	spec: RelationSpec,
	found: Map<SchemaRelationRole, ReadonlyMap<string, PgColumn>>,
): Promise<SchemaInspection | undefined> {
	const relations = await query(PG_RELATION, [spec.schema as string, spec.name]);
	const relation = relations.length === 1 ? relations[0] : undefined;
	if (relations.length > 1) throw new ConsistencyUnavailableError("dependency_unavailable");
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
	found.set(spec.role, columns);
	return undefined;
}

async function inspectPostgres(
	query: InspectionQuery,
	specs: readonly RelationSpec[],
	subjects: { readonly user: string; readonly membership: string | undefined },
): Promise<SchemaInspection> {
	// Before any statement that takes a snapshot: each relation locked in lock order. A refused
	// lock ends the inspection (the transaction is then failed and only rolled back).
	for (const spec of specs) {
		try {
			await query(`LOCK TABLE ONLY ${spec.sql} IN ACCESS SHARE MODE`, []);
		} catch (error) {
			const reason = pgRefusal(error);
			if (reason === undefined) throw error;
			return refuse(spec.role, reason);
		}
	}
	const found = new Map<SchemaRelationRole, ReadonlyMap<string, PgColumn>>();
	for (const spec of specs) {
		const refusal = await inspectPgRelation(query, spec, found);
		if (refusal !== undefined) return refusal;
	}
	// The membership subject holds user IDs: both native `uuid`, or both text.
	if (subjects.membership !== undefined) {
		const subject = found.get("membership")?.get(subjects.membership);
		const user = found.get("user")?.get(subjects.user);
		if ((subject?.type === "uuid") !== (user?.type === "uuid"))
			return refuse("membership", "column_type", subjects.membership);
	}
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
 * The literal argument of a native `PRAGMA main.<name>(...)`, as a single-quoted SQL string.
 * Native PRAGMAs take no bound parameters, and the `pragma_*` table-valued functions, which do,
 * are shadowed by any ordinary table of that name in any schema. A name holding NUL cannot be
 * passed faithfully: a dependency failure, never a guess.
 */
function pragmaArgument(value: string): string {
	if (value.includes("\0")) throw new ConsistencyUnavailableError("dependency_unavailable");
	return `'${value.replaceAll("'", "''")}'`;
}

/** One native catalog PRAGMA of `main`, with one literal argument. */
function mainPragma(
	query: InspectionQuery,
	pragma: "table_list" | "table_xinfo" | "index_list" | "index_xinfo",
	argument: string,
): Promise<readonly Row[]> {
	return query(`PRAGMA main.${pragma}(${pragmaArgument(argument)})`, []);
}

/** The key parts (`key` 1) of a `main` index, in index order (`seqno`). */
async function keyParts(query: InspectionQuery, index: string): Promise<readonly Row[]> {
	const parts = (await mainPragma(query, "index_xinfo", index)).filter(
		(part) => integer(part.key) === 1,
	);
	const ranks = parts.map((part) => integer(part.seqno));
	if (ranks.some((rank) => rank === undefined))
		throw new ConsistencyUnavailableError("dependency_unavailable");
	return parts
		.map((part, at) => ({ part, rank: ranks[at] as number }))
		.sort((left, right) => left.rank - right.rank)
		.map(({ part }) => part);
}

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

/** The most characters and tokens of a stored TEMP trigger's header read before giving up. */
const TRIGGER_HEADER_CHARS = 4_096;
const TRIGGER_HEADER_TOKENS = 128;

/** A header token: an unquoted word (keyword or name), a quoted name, or punctuation. */
interface HeaderToken {
	readonly kind: "word" | "quoted" | "dot" | "comma";
	readonly text: string;
}

/** SQLite's identifier characters: ASCII letters, `_` and every non-ASCII code unit; then digits and `$`. */
const identifierStart = (code: number) =>
	(code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code >= 0x80;
const identifierPart = (code: number) =>
	identifierStart(code) || (code >= 0x30 && code <= 0x39) || code === 0x24;
/** SQLite's whitespace: space, tab, newline, form feed and carriage return. */
const space = (code: number) =>
	code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
/**
 * A byte-order mark (U+FEFF), which SQLite (3.36.0 on) skips as whitespace only where a token
 * starts; inside a name it is an identifier character, and inside quotes it is text.
 */
const BOM = 0xfeff;

/**
 * The target a stored TEMP trigger names after `ON`, from its header alone, or `undefined` when
 * that cannot be read with certainty. A small bounded scanner, no regular expression: comments,
 * SQLite whitespace (and a byte-order mark where a token starts), the four quoting forms
 * (`"..."`, `` `...` ``, `'...'` with doubled quotes, and `[...]`), qualified names, an optional
 * timing, `UPDATE OF` lists; keywords only unquoted, folded as SQLite folds (ASCII). It stops at
 * the `FOR`, `WHEN` or `BEGIN` after the target and never reads the body. Anything else (another
 * shape, an unterminated token, a header beyond the bounds) is `undefined`, which the caller
 * refuses.
 */
function triggerTarget(
	sql: unknown,
): { readonly schema?: string; readonly table: string } | undefined {
	if (typeof sql !== "string") return undefined;
	const limit = Math.min(sql.length, TRIGGER_HEADER_CHARS);
	let at = 0;
	let count = 0;
	let failed = false;
	const fail = (): undefined => {
		failed = true;
		return undefined;
	};
	const next = (): HeaderToken | undefined => {
		if (failed) return undefined;
		for (;;) {
			if (at >= limit) return fail();
			const code = sql.charCodeAt(at);
			if (space(code) || code === BOM) {
				at++;
			} else if (code === 0x2d && sql.charCodeAt(at + 1) === 0x2d) {
				const end = sql.indexOf("\n", at + 2);
				if (end < 0 || end >= limit) return fail();
				at = end + 1;
			} else if (code === 0x2f && sql.charCodeAt(at + 1) === 0x2a) {
				const end = sql.indexOf("*/", at + 2);
				if (end < 0 || end + 2 > limit) return fail();
				at = end + 2;
			} else break;
		}
		if (++count > TRIGGER_HEADER_TOKENS) return fail();
		const code = sql.charCodeAt(at);
		if (code === 0x2e || code === 0x2c) {
			at++;
			return { kind: code === 0x2e ? "dot" : "comma", text: sql.charAt(at - 1) };
		}
		const close =
			code === 0x22 ? '"' : code === 0x60 ? "`" : code === 0x27 ? "'" : code === 0x5b ? "]" : "";
		if (close !== "") {
			let text = "";
			let from = at + 1;
			for (;;) {
				const end = sql.indexOf(close, from);
				// A header continues after every name: a close at the bound is not certain.
				if (end < 0 || end + 1 >= limit) return fail();
				text += sql.slice(from, end);
				if (close !== "]" && sql.charAt(end + 1) === close) {
					text += close;
					from = end + 2;
				} else {
					at = end + 1;
					return { kind: "quoted", text };
				}
			}
		}
		if (!identifierStart(code)) return fail();
		const start = at;
		while (at < limit && identifierPart(sql.charCodeAt(at))) at++;
		if (at >= limit) return fail();
		return { kind: "word", text: sql.slice(start, at) };
	};
	const is = (token: HeaderToken | undefined, keyword: string) =>
		token?.kind === "word" && fold(token.text) === keyword;
	const named = (token: HeaderToken | undefined): token is HeaderToken =>
		token?.kind === "word" || token?.kind === "quoted";

	let token = next();
	if (!is(token, "create")) return undefined;
	token = next();
	if (is(token, "temp") || is(token, "temporary")) token = next();
	if (!is(token, "trigger")) return undefined;
	token = next();
	if (is(token, "if")) {
		// Only `IF NOT EXISTS` (SQLite stores the header without it); a trigger named `if` is refused.
		if (!is(next(), "not") || !is(next(), "exists")) return undefined;
		token = next();
	}
	if (!named(token)) return undefined;
	token = next();
	if (token?.kind === "dot") {
		if (!named(next())) return undefined;
		token = next();
	}
	if (is(token, "before") || is(token, "after")) token = next();
	else if (is(token, "instead")) {
		if (!is(next(), "of")) return undefined;
		token = next();
	}
	if (is(token, "update")) {
		token = next();
		if (is(token, "of"))
			do {
				if (!named(next())) return undefined;
				token = next();
			} while (token?.kind === "comma");
	} else if (is(token, "delete") || is(token, "insert")) token = next();
	else return undefined;
	if (!is(token, "on")) return undefined;
	const first = next();
	if (!named(first)) return undefined;
	token = next();
	let target: { readonly schema?: string; readonly table: string } = { table: first.text };
	if (token?.kind === "dot") {
		const second = next();
		if (!named(second)) return undefined;
		target = { schema: first.text, table: second.text };
		token = next();
	}
	if (!is(token, "for") && !is(token, "when") && !is(token, "begin")) return undefined;
	return target;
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
	const temporary = await query(
		"SELECT sql FROM temp.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1 COLLATE NOCASE",
		[spec.name],
	);
	let elsewhere: ReadonlySet<string> | undefined;
	for (const trigger of temporary) {
		const target = triggerTarget(trigger.sql);
		if (target?.schema === undefined || fold(target.table) !== fold(spec.name)) return true;
		// The databases other than `main` (sequence 0, whatever its name), as SQLite names them.
		elsewhere ??= new Set(
			(await query("PRAGMA database_list", []))
				.filter((database) => integer(database.seq) !== 0)
				.map((database) => (typeof database.name === "string" ? fold(database.name) : "")),
		);
		const schema = fold(target.schema);
		if (schema === "main" || !elsewhere.has(schema)) return true;
	}
	return false;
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
	});
	return Object.freeze({
		dialect: captured.dialect,
		postgres: (query: InspectionQuery) => inspectPostgres(query, specs, subjects),
		sqlite: (query: InspectionQuery) => inspectSqlite(query, specs),
	});
}
