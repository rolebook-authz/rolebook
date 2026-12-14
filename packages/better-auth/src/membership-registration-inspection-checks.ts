import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { CapturedBinding } from "./membership-binding-config.js";
import type { CatalogRelation, CatalogRelationRole } from "./membership-catalog.js";
/**
 * Internal (no package export): the fixed checks of the 1B.2d.1 registration inspection,
 * documented in `membership-registration-inspection.ts`. Pure: they hold no connection, pool,
 * transaction or lease, and never open, own or end a transaction. They consume the statement
 * function the inspector's owner (`membership-runtime.ts`) supplies for one inspection; nothing
 * here supplies one. The PostgreSQL checks take their own locks first, so a later private
 * combined inspection can run them, unchanged, inside its one owned transaction.
 */
import {
	type Column,
	type Dialect,
	invalid,
	nameKey,
	type Row,
	readText,
	render,
	requireUtf8,
	statementColumns,
} from "./membership-evidence.js";
import { quote } from "./tables.js";

/** The registries inspected, named by their planned catalog role, in inspection order. */
export type RegistrationRelationRole = Extract<
	CatalogRelationRole,
	"sharing_descriptor_binding" | "control_descriptorProfile" | "descriptor_hierarchy_binding"
>;

export type RegistrationRefusal =
	| "relation_missing"
	| "relation_incompatible"
	| "resolution_mismatch"
	| "privilege_missing"
	| "registration_mismatch";

/**
 * Whether the declared registries hold exactly the planned registrations, as seen in this
 * inspection's own transaction. Never a capability or a readiness flag, and it carries no stored
 * value or catalog text.
 */
export type RegistrationInspection =
	| { readonly registrationsMatch: true }
	| {
			readonly registrationsMatch: false;
			readonly relation: RegistrationRelationRole;
			readonly reason: RegistrationRefusal;
	  };

/** Rows of one statement. Supplied by the owner of the transaction, never by this module. */
type InspectionQuery = (sql: string, values: readonly string[]) => Promise<readonly Row[]>;

/** The checks for one captured configuration. Neither method opens or ends a transaction. */
interface RegistrationInspectionPlan {
	readonly dialect: Dialect;
	/** Inside the owner's SERIALIZABLE READ WRITE transaction, before any statement ran in it. */
	postgres(query: InspectionQuery): Promise<RegistrationInspection>;
	/** Inside the owner's `BEGIN IMMEDIATE` transaction. */
	sqlite(query: InspectionQuery): Promise<RegistrationInspection>;
}

/** Deterministic inspection (and PostgreSQL lock) order. */
const ROLE_ORDER: readonly RegistrationRelationRole[] = [
	"sharing_descriptor_binding",
	"control_descriptorProfile",
	"descriptor_hierarchy_binding",
];

const REQUIRED_ROLES: Readonly<Record<Dialect, readonly RegistrationRelationRole[]>> = {
	postgres: ["sharing_descriptor_binding", "control_descriptorProfile"],
	sqlite: [
		"sharing_descriptor_binding",
		"control_descriptorProfile",
		"descriptor_hierarchy_binding",
	],
};

/** `not_null`: NOT NULL (validated). `nullable`: must accept NULL. `either`: not checked. */
type Nullability = "not_null" | "nullable" | "either";

/** One declared column: [SQL name, registration key (`null`: never projected), nullability]. */
type FieldMapping = readonly [string, string | null, Nullability];

/**
 * The declared columns of each registry, per dialect, as the installed adapters migrate them.
 * The first projected field is always the sharing table prefix, which keys each row.
 */
const FIELDS: Readonly<
	Record<Dialect, Partial<Record<RegistrationRelationRole, readonly FieldMapping[]>>>
> = {
	postgres: {
		sharing_descriptor_binding: [
			["sharing_table_prefix", "sharingTablePrefix", "not_null"],
			["descriptor_binding", "descriptorBinding", "not_null"],
			// Added later by the hierarchy migration, nullable by design; the rows must still hold
			// the exact registered text.
			["hierarchy_control_schema", "hierarchyControlSchema", "either"],
			["hierarchy_control_prefix", "hierarchyControlPrefix", "either"],
			["hierarchy_control_profile_id", "hierarchyControlProfileId", "either"],
		],
		control_descriptorProfile: [
			["sharing_table_prefix", "sharingTablePrefix", "not_null"],
			["resource_type", "resourceType", "not_null"],
			["descriptor_binding", "descriptorBinding", "not_null"],
			["resource_schema", "resourceSchema", "not_null"],
			["sharing_schema", "sharingSchema", "not_null"],
			["profile_id", "profileId", "not_null"],
		],
	},
	sqlite: {
		sharing_descriptor_binding: [
			["sharing_table_prefix", "sharingTablePrefix", "not_null"],
			["descriptor_binding", "descriptorBinding", "not_null"],
			// The live collation cache: declared, never read.
			["collation_validation", null, "nullable"],
		],
		control_descriptorProfile: [
			["sharing_table_prefix", "sharingTablePrefix", "not_null"],
			["resource_type", "resourceType", "not_null"],
			["descriptor_binding", "descriptorBinding", "not_null"],
			["profile_id", "profileId", "not_null"],
		],
		descriptor_hierarchy_binding: [
			["sharing_table_prefix", "sharingTablePrefix", "not_null"],
			["profile_id", "profileId", "not_null"],
		],
	},
};

interface DeclaredColumn {
	readonly name: string;
	readonly nulls: Nullability;
}

interface ProjectedField {
	readonly name: string;
	readonly alias: string;
	/** The most bytes any expected value of this field takes in any supported text encoding. */
	readonly limit: number;
}

interface RegistrySpec {
	readonly role: RegistrationRelationRole;
	/** PostgreSQL: the planned schema. SQLite: `main`. */
	readonly schema: string;
	readonly name: string;
	/** The qualified, quoted relation. */
	readonly sql: string;
	/** PostgreSQL: the bare name must resolve to this relation through the session's path. */
	readonly resolvedUnqualified: boolean;
	readonly columns: readonly DeclaredColumn[];
	readonly fields: readonly ProjectedField[];
	/** The expected rows, each as its projected values in field order. */
	readonly expected: readonly (readonly string[])[];
}

const MATCH: RegistrationInspection = Object.freeze({ registrationsMatch: true });

function refuse(
	relation: RegistrationRelationRole,
	reason: RegistrationRefusal,
): RegistrationInspection {
	return Object.freeze({ registrationsMatch: false, relation, reason });
}

const encoder = new TextEncoder();
/** Bytes of `value` in UTF-8, or in UTF-16 (two per code unit), whichever is more. */
const maxBytes = (value: string) => Math.max(encoder.encode(value).length, value.length * 2);

function registryRows(
	captured: CapturedBinding,
	role: RegistrationRelationRole,
): readonly object[] {
	const registrations = captured.catalog.registrations;
	if (registrations.dialect !== captured.dialect)
		invalid("registration inspection: the plan's registrations are for another dialect");
	switch (role) {
		case "sharing_descriptor_binding":
			return registrations.descriptorBindings;
		case "control_descriptorProfile":
			return registrations.descriptorProfiles;
		case "descriptor_hierarchy_binding":
			if (registrations.dialect !== "sqlite")
				invalid("registration inspection: no descriptor hierarchy binding on PostgreSQL");
			return registrations.descriptorHierarchyBindings;
	}
}

/**
 * The registries to inspect, in role order, from the plan's own `exact_registration` relations
 * and typed registrations. Anything the plan does not provide exactly once is a configuration
 * error here, before any connection is touched.
 */
function registrySpecs(captured: CapturedBinding): readonly RegistrySpec[] {
	const { dialect } = captured;
	const count = captured.catalog.families.length;
	const declared = captured.catalog.relations.filter(
		(relation) => relation.content === "exact_registration",
	);
	const byRole = new Map<string, CatalogRelation>();
	for (const relation of declared) {
		if (byRole.has(relation.role))
			invalid(`registration inspection: the plan declares ${relation.role} more than once`);
		byRole.set(relation.role, relation);
	}
	const required = REQUIRED_ROLES[dialect];
	if (byRole.size !== required.length || !required.every((role) => byRole.has(role)))
		invalid("registration inspection: the plan does not declare the expected registries");
	const specs: RegistrySpec[] = [];
	for (const role of ROLE_ORDER) {
		const relation = byRole.get(role);
		if (relation === undefined) continue;
		const mapping = FIELDS[dialect][role] as readonly FieldMapping[];
		const projected = mapping.filter(
			(field): field is readonly [string, string, Nullability] => field[1] !== null,
		);
		const rows = registryRows(captured, role);
		if (rows.length !== count)
			invalid(`registration inspection: the plan does not register every family in ${role}`);
		const expected = rows.map((row) =>
			Object.freeze(
				projected.map(([, key]) => {
					const value = (row as Record<string, unknown>)[key];
					if (typeof value !== "string")
						invalid(`registration inspection: the plan's ${role} registration lacks ${key}`);
					return value;
				}),
			),
		);
		const prefixes = new Set(expected.map((values) => values[0]));
		if (prefixes.size !== expected.length)
			invalid(`registration inspection: the plan registers a prefix twice in ${role}`);
		const fields = projected.map(([name], index) => ({
			name,
			alias: `rb_f${index}`,
			limit: Math.max(0, ...expected.map((values) => maxBytes(values[index] as string))),
		}));
		const sql =
			dialect === "sqlite"
				? `main.${quote(relation.name)}`
				: `${quote(relation.schema)}.${quote(relation.name)}`;
		specs.push({
			role,
			schema: relation.schema,
			name: relation.name,
			sql,
			resolvedUnqualified: dialect === "postgres" && relation.resolvedUnqualified,
			columns: Object.freeze(mapping.map(([name, , nulls]) => Object.freeze({ name, nulls }))),
			fields: Object.freeze(fields.map((field) => Object.freeze(field))),
			expected: Object.freeze(expected),
		});
	}
	const seen = new Set<string>();
	for (const spec of specs) {
		const key = `${nameKey(spec.schema, dialect)}.${nameKey(spec.name, dialect)}`;
		if (seen.has(key)) invalid("registration inspection: two registries name one table");
		seen.add(key);
	}
	return Object.freeze(specs.map((spec) => Object.freeze(spec)));
}

/**
 * Exact registration equality: exactly the expected number of rows, each consumed once by its
 * exact prefix, every projected field present, well-formed and equal to the expected text.
 * `read` returns `undefined` for anything not exact text (null, over-limit, malformed).
 */
function registrationsEqual(
	spec: RegistrySpec,
	rows: readonly Row[],
	read: (row: Row, alias: string) => string | undefined,
): boolean {
	if (rows.length !== spec.expected.length) return false;
	const byPrefix = new Map(spec.expected.map((values) => [values[0] as string, values]));
	const consumed = new Set<string>();
	for (const row of rows) {
		const values: string[] = [];
		for (const field of spec.fields) {
			const value = read(row, field.alias);
			if (value === undefined) return false;
			values.push(value);
		}
		const prefix = values[0] as string;
		const expected = byPrefix.get(prefix);
		if (expected === undefined || consumed.has(prefix)) return false;
		if (!expected.every((value, index) => value === values[index])) return false;
		consumed.add(prefix);
	}
	return consumed.size === spec.expected.length;
}

function errorCode(error: unknown): unknown {
	return typeof error === "object" && error !== null
		? (error as { readonly code?: unknown }).code
		: undefined;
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

// ---------------------------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------------------------

/** Transaction-local; applies to each lock wait separately. */
const PG_LOCK_TIMEOUT = "SET LOCAL lock_timeout = '5s'";

/*
 * Every comparison below names its built-in operator (`OPERATOR(pg_catalog.<op>)`) on operands of
 * explicit `pg_catalog` types, and compares names in the "C" collation: the caller's own
 * `search_path`, which is never changed, cannot substitute an operator of another schema.
 */

/** This backend's current database. */
const PG_CURRENT_DATABASE = `(SELECT d.oid FROM pg_catalog.pg_database d
		WHERE d.datname OPERATOR(pg_catalog.=) pg_catalog.current_database())`;

/**
 * The granted relation-level ACCESS SHARE locks this backend holds in the current database: the
 * mode `LOCK TABLE ... IN ACCESS SHARE MODE` and every plain read take. Predicate (`SIReadLock`)
 * entries are not counted: a SERIALIZABLE transaction's predicate locks can outlive it, still
 * listed under the pid of the connection it ran on.
 */
const PG_OWN_ACCESS_SHARE_LOCKS = `l.pid OPERATOR(pg_catalog.=) pg_catalog.pg_backend_pid()
	AND l.database OPERATOR(pg_catalog.=) ${PG_CURRENT_DATABASE}
	AND l.locktype OPERATOR(pg_catalog.=) 'relation'::pg_catalog.text
	AND l.mode OPERATOR(pg_catalog.=) 'AccessShareLock'::pg_catalog.text
	AND l.granted`;

/**
 * The lock `l` is not on a system catalog, its TOAST table or that table's indexes. An exclusion
 * only (`NOT EXISTS`), never a join to `pg_class`: a relation created after this transaction's
 * snapshot is invisible in its catalog rows, yet its lock must still be reported.
 */
const PG_NOT_CATALOG_RELATION_LOCK = `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
		WHERE c.relnamespace OPERATOR(pg_catalog.=) 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid
			AND (c.oid OPERATOR(pg_catalog.=) l.relation
				OR (c.reltoastrelid OPERATOR(pg_catalog.<>) 0::pg_catalog.oid
					AND (c.reltoastrelid OPERATOR(pg_catalog.=) l.relation
						OR EXISTS (SELECT 1 FROM pg_catalog.pg_index i
							WHERE i.indrelid OPERATOR(pg_catalog.=) c.reltoastrelid
								AND i.indexrelid OPERATOR(pg_catalog.=) l.relation)))))`;

/**
 * The relation in its exact schema, with the statement's encodings. `locked`: this backend holds
 * the ACCESS SHARE lock its `LOCK TABLE` took on this very relation, so the name still denotes the
 * locked relation. `can_select_tableoid`: the row read projects the `tableoid` system column.
 */
const PG_RELATION = `SELECT c.oid::pg_catalog.text AS oid, c.relkind::pg_catalog.text AS kind,
	c.relpersistence::pg_catalog.text AS persistence, c.relispartition AS partition,
	c.relrowsecurity AS row_security, c.relforcerowsecurity AS forced_row_security,
	EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i
		WHERE i.inhrelid OPERATOR(pg_catalog.=) c.oid OR i.inhparent OPERATOR(pg_catalog.=) c.oid) AS inherits,
	EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class OPERATOR(pg_catalog.=) c.oid) AS rules,
	EXISTS (SELECT 1 FROM pg_catalog.pg_locks l WHERE ${PG_OWN_ACCESS_SHARE_LOCKS}
		AND l.relation OPERATOR(pg_catalog.=) c.oid) AS locked,
	pg_catalog.has_schema_privilege(n.oid, 'USAGE'::pg_catalog.text) AS can_use_schema,
	CASE WHEN c.relkind OPERATOR(pg_catalog.=) 'r'::pg_catalog."char"
		THEN pg_catalog.has_column_privilege(c.oid, 'tableoid'::pg_catalog.text, 'SELECT'::pg_catalog.text)
		ELSE false
	END AS can_select_tableoid,
	${render(statementColumns("postgres", false))}
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
WHERE n.nspname OPERATOR(pg_catalog.=) $1::pg_catalog.text COLLATE pg_catalog."C"
	AND c.relname OPERATOR(pg_catalog.=) $2::pg_catalog.text COLLATE pg_catalog."C"`;

/**
 * Every live user column. `notnull_invalid`: a NOT NULL constraint stored NOT VALID (PostgreSQL 18
 * stores them in `pg_constraint`; PostgreSQL 17 has no such row, and none can be NOT VALID).
 */
const PG_COLUMNS = `SELECT a.attname::pg_catalog.text AS name,
	(a.atttypid OPERATOR(pg_catalog.=) 'pg_catalog.text'::pg_catalog.regtype::pg_catalog.oid) AS text,
	a.attnotnull AS notnull,
	EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conrelid OPERATOR(pg_catalog.=) a.attrelid
		AND k.contype OPERATOR(pg_catalog.=) 'n'::pg_catalog."char"
		AND a.attnum OPERATOR(pg_catalog.=) ANY (k.conkey) AND NOT k.convalidated) AS notnull_invalid,
	a.atthasdef AS has_default, a.attidentity::pg_catalog.text AS identity,
	a.attgenerated::pg_catalog.text AS generated,
	pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT'::pg_catalog.text) AS can_select
FROM pg_catalog.pg_attribute a
WHERE a.attrelid OPERATOR(pg_catalog.=) $1::pg_catalog.oid
	AND a.attnum OPERATOR(pg_catalog.>) 0::pg_catalog.int2 AND NOT a.attisdropped`;

/** The relation the bare (quoted) name resolves to through the session's own `search_path`. */
const PG_RESOLUTION =
	"SELECT pg_catalog.to_regclass($1::pg_catalog.text)::pg_catalog.oid::pg_catalog.text AS resolved";

/**
 * The ACCESS SHARE locks this backend holds on relations other than the system catalogs (with their
 * TOAST storage). Once every registry is verified, exactly the verified registries: `LOCK TABLE`
 * on a view also locks every relation its query reads, so anything more means some locked name
 * denoted another relation than the one verified under it.
 */
const PG_NON_CATALOG_ACCESS_SHARE_LOCKS = `SELECT l.relation::pg_catalog.text AS oid
FROM pg_catalog.pg_locks l
WHERE ${PG_OWN_ACCESS_SHARE_LOCKS}
	AND ${PG_NOT_CATALOG_RELATION_LOCK}`;

/** Every ACCESS SHARE relation lock this backend holds in the current database. */
const PG_HELD_RELATION_LOCKS = `SELECT l.relation::pg_catalog.text AS oid
FROM pg_catalog.pg_locks l
WHERE ${PG_OWN_ACCESS_SHARE_LOCKS}`;

/**
 * The ACCESS SHARE relation locks of this backend in the current database other than those on the
 * verified relation `$1`, its indexes, its TOAST table and that table's indexes, and the system
 * catalogs with their TOAST tables and indexes. Exclusions only (`NOT`, `NOT EXISTS`), never a join
 * to `pg_class`: a relation created after this transaction's snapshot is invisible in its catalog
 * rows, yet its lock must still be reported.
 */
const PG_UNEXPECTED_LOCKS = `SELECT l.relation::pg_catalog.text AS oid
FROM pg_catalog.pg_locks l
WHERE ${PG_OWN_ACCESS_SHARE_LOCKS}
	AND NOT (l.relation OPERATOR(pg_catalog.=) $1::pg_catalog.oid)
	AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index i
		WHERE i.indrelid OPERATOR(pg_catalog.=) $1::pg_catalog.oid
			AND i.indexrelid OPERATOR(pg_catalog.=) l.relation)
	AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c
		WHERE c.oid OPERATOR(pg_catalog.=) $1::pg_catalog.oid
			AND c.reltoastrelid OPERATOR(pg_catalog.<>) 0::pg_catalog.oid
			AND (c.reltoastrelid OPERATOR(pg_catalog.=) l.relation
				OR EXISTS (SELECT 1 FROM pg_catalog.pg_index i
					WHERE i.indrelid OPERATOR(pg_catalog.=) c.reltoastrelid
						AND i.indexrelid OPERATOR(pg_catalog.=) l.relation)))
	AND ${PG_NOT_CATALOG_RELATION_LOCK}`;

/** A refused lock or read as a refusal; anything else (timeouts included) is thrown. */
function pgRefusal(error: unknown): RegistrationRefusal | undefined {
	switch (errorCode(error)) {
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

/** A qualifying registry's verified, locked relation, or the refusal it gives. */
type PgRelationCheck =
	| { readonly ok: true; readonly oid: string }
	| { readonly ok: false; readonly refusal: RegistrationInspection };

/**
 * Identity, kind and declared shape of one registry, after its `LOCK TABLE` succeeded. The name
 * no longer denoting a relation this backend locked (a concurrent schema swap) throws
 * `ConsistencyUnavailableError` (`dependency_unavailable`). Shape and privilege refusals, and the
 * bare Sharing name resolving elsewhere (`resolution_mismatch`), are results; a concurrent swap
 * can also produce one of them.
 */
async function inspectPgRelation(
	query: InspectionQuery,
	spec: RegistrySpec,
): Promise<PgRelationCheck> {
	const relations = await query(PG_RELATION, [spec.schema, spec.name]);
	if (relations.length > 1) throw new ConsistencyUnavailableError("dependency_unavailable");
	const relation = relations[0];
	if (relation === undefined || relation.locked !== true)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	requireUtf8(relation);
	const refused = (reason: RegistrationRefusal): PgRelationCheck => ({
		ok: false,
		refusal: refuse(spec.role, reason),
	});
	if (
		relation.kind !== "r" ||
		relation.persistence !== "p" ||
		relation.partition !== false ||
		relation.inherits !== false ||
		relation.rules !== false ||
		relation.row_security !== false ||
		relation.forced_row_security !== false
	)
		return refused("relation_incompatible");
	const oid = relation.oid;
	if (typeof oid !== "string") throw new ConsistencyUnavailableError("dependency_unavailable");
	const rows = await query(PG_COLUMNS, [oid]);
	if (rows.length !== spec.columns.length) return refused("relation_incompatible");
	const byName = new Map<unknown, Row>(rows.map((row) => [row.name, row]));
	for (const column of spec.columns) {
		const row = byName.get(column.name);
		if (
			row === undefined ||
			row.text !== true ||
			row.generated !== "" ||
			row.identity !== "" ||
			row.has_default !== false
		)
			return refused("relation_incompatible");
		const notNull = row.notnull === true && row.notnull_invalid === false;
		if (
			(column.nulls === "not_null" && !notNull) ||
			(column.nulls === "nullable" && row.notnull !== false)
		)
			return refused("relation_incompatible");
	}
	if (relation.can_use_schema !== true) return refused("privilege_missing");
	for (const field of spec.fields)
		if (byName.get(field.name)?.can_select !== true) return refused("privilege_missing");
	if (relation.can_select_tableoid !== true) return refused("privilege_missing");
	if (spec.resolvedUnqualified) {
		const [resolution, ...more] = await query(PG_RESOLUTION, [quote(spec.name)]);
		if (resolution === undefined || more.length > 0)
			throw new ConsistencyUnavailableError("dependency_unavailable");
		if (resolution.resolved !== oid) return refused("resolution_mismatch");
	}
	return { ok: true, oid };
}

/** The relation OIDs a lock listing names; anything else is a thrown failure. */
function lockedOids(rows: readonly Row[]): Set<string> {
	const oids = new Set<string>();
	for (const row of rows) {
		if (typeof row.oid !== "string")
			throw new ConsistencyUnavailableError("dependency_unavailable");
		oids.add(row.oid);
	}
	return oids;
}

/** Each projected row's own relation (`tableoid`). */
const PG_ROW_RELATION = "rb_tableoid";

/**
 * After the relation was verified, the name it was read through failing to resolve to an ordinary
 * table can only be a concurrent schema swap: `dependency_unavailable`, never a refusal. A refused
 * read stays `privilege_missing`, and every other error (`42703`, a projected column missing,
 * among them) propagates unchanged.
 */
const PG_SWAPPED = new Set<unknown>(["3F000", "42P01", "42809", "0A000"]);

/** The bounded projection of one registry, at most one row more than expected. */
function pgRows(spec: RegistrySpec): string {
	const columns: Column[] = spec.fields.map((field) => ({
		sql: `CASE WHEN pg_catalog.octet_length(r.${quote(field.name)}::pg_catalog.text) OPERATOR(pg_catalog.<=) ${field.limit}::pg_catalog.int4 THEN r.${quote(field.name)}::pg_catalog.text END`,
		alias: field.alias,
	}));
	const identity: Column = { sql: "r.tableoid::pg_catalog.text", alias: PG_ROW_RELATION };
	return `SELECT ${render([...columns, identity, ...statementColumns("postgres", false)])}
FROM ONLY ${spec.sql} AS r
LIMIT ${spec.expected.length + 1}`;
}

async function inspectPostgres(
	query: InspectionQuery,
	specs: readonly RegistrySpec[],
): Promise<RegistrationInspection> {
	await query(PG_LOCK_TIMEOUT, []);
	// Before any statement that takes a snapshot: each registry locked in role order. A refused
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
	// Every registry's identity and shape before any registration row is read.
	const oids: string[] = [];
	for (const spec of specs) {
		const checked = await inspectPgRelation(query, spec);
		if (!checked.ok) return checked.refusal;
		oids.push(checked.oid);
	}
	// Outside the system catalogs, this backend's locks are now exactly on the verified registries.
	// A locked view (whose lock also took every relation it reads) swapped for one of those
	// relations, or two names verified as one relation, throws before any row is read.
	const expectedOids = new Set(oids);
	if (expectedOids.size !== specs.length)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	const initialLocks = lockedOids(await query(PG_NON_CATALOG_ACCESS_SHARE_LOCKS, []));
	if (initialLocks.size !== expectedOids.size)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	for (const lock of initialLocks)
		if (!expectedOids.has(lock)) throw new ConsistencyUnavailableError("dependency_unavailable");
	for (const [index, spec] of specs.entries()) {
		const oid = oids[index] as string;
		const before = lockedOids(await query(PG_HELD_RELATION_LOCKS, []));
		let rows: readonly Row[];
		try {
			rows = await query(pgRows(spec), []);
		} catch (error) {
			const code = errorCode(error);
			if (code === "42501") return refuse(spec.role, "privilege_missing");
			if (PG_SWAPPED.has(code)) throw new ConsistencyUnavailableError("dependency_unavailable");
			throw error;
		}
		// The read touched no relation but the verified one (and its indexes and TOAST storage, and
		// the system catalogs), whatever number of rows it returned, and every row came from it.
		for (const lock of lockedOids(await query(PG_UNEXPECTED_LOCKS, [oid])))
			if (!before.has(lock)) throw new ConsistencyUnavailableError("dependency_unavailable");
		for (const row of rows) {
			requireUtf8(row);
			if (row[PG_ROW_RELATION] !== oid)
				throw new ConsistencyUnavailableError("dependency_unavailable");
		}
		if (
			!registrationsEqual(spec, rows, (row, alias) =>
				readText(row, "postgres", "identifier", alias),
			)
		)
			return refuse(spec.role, "registration_mismatch");
	}
	return MATCH;
}

// ---------------------------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------------------------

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

async function inspectSqliteRelation(
	query: InspectionQuery,
	spec: RegistrySpec,
): Promise<RegistrationInspection | undefined> {
	const tables = await query(`PRAGMA main.table_list(${pragmaArgument(spec.name)})`, []);
	if (tables.length > 1) throw new ConsistencyUnavailableError("dependency_unavailable");
	const table = tables[0];
	if (table === undefined) return refuse(spec.role, "relation_missing");
	if (table.schema !== "main") throw new ConsistencyUnavailableError("dependency_unavailable");
	if (table.type !== "table" || integer(table.strict) !== 1)
		return refuse(spec.role, "relation_incompatible");
	const rows = await query(`PRAGMA main.table_xinfo(${pragmaArgument(spec.name)})`, []);
	if (rows.length !== spec.columns.length) return refuse(spec.role, "relation_incompatible");
	const byName = new Map<string | undefined, Row>(
		rows.map((row) => [typeof row.name === "string" ? fold(row.name) : undefined, row]),
	);
	for (const column of spec.columns) {
		const row = byName.get(fold(column.name));
		if (
			row === undefined ||
			integer(row.hidden) !== 0 ||
			row.dflt_value !== null ||
			typeof row.type !== "string" ||
			row.type.toUpperCase() !== "TEXT"
		)
			return refuse(spec.role, "relation_incompatible");
		const notNull = integer(row.notnull);
		if (
			(column.nulls === "not_null" && notNull !== 1) ||
			(column.nulls === "nullable" && notNull !== 0)
		)
			return refuse(spec.role, "relation_incompatible");
	}
	return undefined;
}

/**
 * The bounded projection of one registry, at most one row more than expected: each field the hex
 * of its stored bytes only when it is text of at most the field's byte limit in the database
 * encoding, else NULL; the encoding probe of `membership-evidence.ts` in the same row.
 */
function sqliteRows(spec: RegistrySpec): string {
	const columns: Column[] = spec.fields.map((field) => {
		const value = `r.${quote(field.name)}`;
		return {
			sql: `CASE WHEN typeof(${value}) = 'text' THEN CASE WHEN length(CAST(${value} AS BLOB)) <= ${field.limit} THEN hex(CAST(${value} AS BLOB)) END END`,
			alias: field.alias,
		};
	});
	return `SELECT ${render([...columns, ...statementColumns("sqlite", false)])}
FROM ${spec.sql} AS r
LIMIT ${spec.expected.length + 1}`;
}

async function inspectSqlite(
	query: InspectionQuery,
	specs: readonly RegistrySpec[],
): Promise<RegistrationInspection> {
	for (const spec of specs) {
		const refusal = await inspectSqliteRelation(query, spec);
		if (refusal !== undefined) return refusal;
	}
	for (const spec of specs) {
		const rows = await query(sqliteRows(spec), []);
		if (!registrationsEqual(spec, rows, (row, alias) => readText(row, "sqlite", "text", alias)))
			return refuse(spec.role, "registration_mismatch");
	}
	return MATCH;
}

/**
 * The registration checks for one captured binding configuration. A plan without exactly the
 * dialect's declared registries and one registration per family in each is a
 * `RolebookConfigurationError` here, before any connection is touched.
 */
export function planRegistrationInspection(captured: CapturedBinding): RegistrationInspectionPlan {
	const specs = registrySpecs(captured);
	return Object.freeze({
		dialect: captured.dialect,
		postgres: (query: InspectionQuery) => inspectPostgres(query, specs),
		sqlite: (query: InspectionQuery) => inspectSqlite(query, specs),
	});
}
