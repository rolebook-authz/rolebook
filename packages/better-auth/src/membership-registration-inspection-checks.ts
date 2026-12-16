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
import {
	lockedOids,
	PG_HELD_RELATION_LOCKS,
	PG_LOCK_TIMEOUT,
	PG_NON_CATALOG_ACCESS_SHARE_LOCKS,
	PG_NOT_CATALOG_RELATION_LOCK,
	PG_OWN_ACCESS_SHARE_LOCKS,
	pgErrorCode,
	pgLockRefusal,
} from "./membership-inspection-postgres-identity.js";
import type { PgReadGuard } from "./membership-inspection-postgres-reads.js";
import {
	fold,
	type InspectionQuery,
	integer,
	pragmaArgument,
} from "./membership-inspection-sqlite-metadata.js";
import type { VerifiedRelation } from "./membership-structure-specs.js";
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

/** The checks for one captured configuration. Neither method opens or ends a transaction. */
interface RegistrationInspectionPlan {
	readonly dialect: Dialect;
	/** Inside the owner's SERIALIZABLE READ WRITE transaction, before any statement ran in it. */
	postgres(query: InspectionQuery): Promise<RegistrationInspection>;
	/** Inside the owner's `BEGIN IMMEDIATE` transaction. */
	sqlite(query: InspectionQuery): Promise<RegistrationInspection>;
	/**
	 * Row-only stages for the combined catalog inspection (1B.2d.3): the registries were already
	 * locked and verified by the structure phase of the same transaction (`verified`), so neither
	 * stage takes a lock, sets a timeout or checks a shape. Each required registry is resolved
	 * exactly once from `verified` by role (no family index), schema and name; anything else
	 * throws `dependency_unavailable`. PostgreSQL reads go through the transaction's read guard.
	 */
	readonly compose: {
		readPostgres(
			query: InspectionQuery,
			verified: readonly VerifiedRelation[],
			guard: PgReadGuard,
		): Promise<RegistrationInspection>;
		readSqlite(
			query: InspectionQuery,
			verified: readonly VerifiedRelation[],
		): Promise<RegistrationInspection>;
	};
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

// ---------------------------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------------------------

/*
 * Every comparison below names its built-in operator (`OPERATOR(pg_catalog.<op>)`) on operands of
 * explicit `pg_catalog` types, and compares names in the "C" collation: the caller's own
 * `search_path`, which is never changed, cannot substitute an operator of another schema. The lock
 * primitives are shared with the structure inspection (`membership-inspection-postgres-identity.ts`).
 */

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
const pgRefusal: (error: unknown) => RegistrationRefusal | undefined = pgLockRefusal;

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

/** Each projected row's own relation (`tableoid`). */
const PG_ROW_RELATION = "rb_tableoid";

/**
 * After the relation was verified, the name it was read through failing to resolve to an ordinary
 * table can only be a concurrent schema swap: `dependency_unavailable`, never a refusal. A refused
 * read stays `privilege_missing`, and every other error (`42703`, a projected column missing,
 * among them) propagates unchanged.
 */
const PG_SWAPPED = new Set<unknown>(["3F000", "42P01", "42809", "0A000"]);

/** Each projected field of one registry, only when within its byte limit. */
function pgFields(spec: RegistrySpec): Column[] {
	return spec.fields.map((field) => ({
		sql: `CASE WHEN pg_catalog.octet_length(r.${quote(field.name)}::pg_catalog.text) OPERATOR(pg_catalog.<=) ${field.limit}::pg_catalog.int4 THEN r.${quote(field.name)}::pg_catalog.text END`,
		alias: field.alias,
	}));
}

/** The bounded projection of one registry, at most one row more than expected. */
function pgRows(spec: RegistrySpec): string {
	const columns = pgFields(spec);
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
			const code = pgErrorCode(error);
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
		if (!pgRegistrationsEqual(spec, rows)) return refuse(spec.role, "registration_mismatch");
	}
	return MATCH;
}

const pgRegistrationsEqual = (spec: RegistrySpec, rows: readonly Row[]) =>
	registrationsEqual(spec, rows, (row, alias) => readText(row, "postgres", "identifier", alias));

/** The one verified relation of a registry: by role, no family, the planned schema and name. */
function verifiedRegistry(
	spec: RegistrySpec,
	verified: readonly VerifiedRelation[],
): VerifiedRelation {
	const matches = verified.filter(
		(relation) => relation.relation === spec.role && relation.familyIndex === null,
	);
	const relation = matches[0];
	if (
		matches.length !== 1 ||
		relation === undefined ||
		relation.schema !== spec.schema ||
		relation.name !== spec.name
	)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	return relation;
}

/** Composed PostgreSQL rows: each registry once, through the transaction's read guard. */
async function readPostgres(
	query: InspectionQuery,
	specs: readonly RegistrySpec[],
	verified: readonly VerifiedRelation[],
	guard: PgReadGuard,
): Promise<RegistrationInspection> {
	const targets = specs.map((spec) => {
		const relation = verifiedRegistry(spec, verified);
		if (relation.oid === null || relation.sql !== spec.sql)
			throw new ConsistencyUnavailableError("dependency_unavailable");
		return { oid: relation.oid, sql: spec.sql };
	});
	for (const [index, spec] of specs.entries()) {
		const read = await guard.read(
			query,
			targets[index] as { oid: string; sql: string },
			pgFields(spec),
			spec.expected.length + 1,
		);
		if (read.refused) return refuse(spec.role, "privilege_missing");
		if (!pgRegistrationsEqual(spec, read.rows)) return refuse(spec.role, "registration_mismatch");
	}
	return MATCH;
}

// ---------------------------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------------------------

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
function sqliteRows(spec: RegistrySpec, relation: string = spec.sql): string {
	const columns: Column[] = spec.fields.map((field) => {
		const value = `r.${quote(field.name)}`;
		return {
			sql: `CASE WHEN typeof(${value}) = 'text' THEN CASE WHEN length(CAST(${value} AS BLOB)) <= ${field.limit} THEN hex(CAST(${value} AS BLOB)) END END`,
			alias: field.alias,
		};
	});
	return `SELECT ${render([...columns, ...statementColumns("sqlite", false)])}
FROM ${relation} AS r
LIMIT ${spec.expected.length + 1}`;
}

const sqliteRegistrationsEqual = (spec: RegistrySpec, rows: readonly Row[]) =>
	registrationsEqual(spec, rows, (row, alias) => readText(row, "sqlite", "text", alias));

/**
 * Composed SQLite rows: each registry once, from the verified `main` identity, the relation name
 * quoted again here (the structure phase's SQLite `sql` is a bare quoted name, never used on a
 * data path).
 */
async function readSqlite(
	query: InspectionQuery,
	specs: readonly RegistrySpec[],
	verified: readonly VerifiedRelation[],
): Promise<RegistrationInspection> {
	const relations = specs.map((spec) => {
		const relation = verifiedRegistry(spec, verified);
		if (relation.schema !== "main") throw new ConsistencyUnavailableError("dependency_unavailable");
		return `main.${quote(relation.name)}`;
	});
	for (const [index, spec] of specs.entries()) {
		const rows = await query(sqliteRows(spec, relations[index]), []);
		if (!sqliteRegistrationsEqual(spec, rows)) return refuse(spec.role, "registration_mismatch");
	}
	return MATCH;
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
		if (!sqliteRegistrationsEqual(spec, rows)) return refuse(spec.role, "registration_mismatch");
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
		compose: Object.freeze({
			readPostgres: (
				query: InspectionQuery,
				verified: readonly VerifiedRelation[],
				guard: PgReadGuard,
			) => readPostgres(query, specs, verified, guard),
			readSqlite: (query: InspectionQuery, verified: readonly VerifiedRelation[]) =>
				readSqlite(query, specs, verified),
		}),
	});
}
