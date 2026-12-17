import { createHash } from "node:crypto";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
/**
 * Internal (no package export): the fixed plan and checks of the 1B.2b ledger migration, documented
 * in `membership-ledger-migration.ts`. Pure: it holds no connection, pool, transaction or lease and
 * never opens, owns or ends a transaction. It consumes the statement function the migrator's owner
 * (`membership-runtime.ts`) supplies for one call; nothing here supplies one.
 */
import { type LedgerRelation, ledgerRelations } from "./membership-binding-config.js";
import {
	capture,
	columnName,
	type Dialect,
	invalid,
	nameKey,
	type Row,
	render,
	requireUtf8,
	statementColumns,
} from "./membership-evidence.js";
import { ledgerTriggered } from "./membership-inspection-checks.js";
import { quote } from "./tables.js";

/** The three ledger relations, named by their role. */
export type LedgerRole = "deployment" | "families" | "bindings";

/** Why a present layout is not exactly the migration's. Structural facts only, never a value. */
export type LedgerIncompatibility =
	/** PostgreSQL: the configured schema does not exist. */
	| "schema_missing"
	/** A name the migration would create is taken by another object. */
	| "name_conflict"
	| "relation_kind"
	| "relation_inheritance"
	| "relation_rules"
	| "relation_security"
	| "trigger_present"
	| "column_missing"
	| "column_unexpected"
	| "column_order"
	| "column_type"
	| "column_collation"
	| "column_nullability"
	| "column_default"
	| "column_generated"
	| "constraint_missing"
	| "constraint_unexpected"
	| "constraint_mismatch"
	| "foreign_key_mismatch"
	| "index_missing"
	| "index_unexpected"
	| "index_mismatch"
	/** SQLite: the stored `CREATE` statement is not exactly the migration's. */
	| "definition_mismatch";

/** A layout the migration refuses to touch: some of the three relations, or a different one. */
export type LedgerMigrationRefusal =
	| {
			readonly status: "partial";
			readonly present: readonly LedgerRole[];
			readonly missing: readonly LedgerRole[];
	  }
	| {
			readonly status: "incompatible";
			readonly reason: LedgerIncompatibility;
			readonly relation?: LedgerRole;
			/** A catalog name (column, constraint, index or object), never a stored value. */
			readonly object?: string;
	  };

/**
 * What `validate` found in its own, always rolled back, transaction. `migrated` says only that the
 * three relations have exactly the migration's layout: never that they are empty, fresh, enrolled
 * or ready.
 */
export type LedgerMigrationValidation =
	| { readonly status: "absent" }
	| { readonly status: "migrated" }
	| LedgerMigrationRefusal;

/** What `apply` did: created the three empty relations, or found exactly them and changed nothing. */
export type LedgerMigrationResult =
	| { readonly status: "created" }
	| { readonly status: "already_migrated" };

/** `apply` refused a partial or incompatible layout; nothing was changed. */
export class MembershipLedgerMigrationError extends Error {
	readonly code = "LEDGER_MIGRATION_REFUSED" as const;
	constructor(readonly detail: LedgerMigrationRefusal) {
		super(
			detail.status === "partial"
				? `The membership ledger is partially installed (present: ${detail.present.join(", ")}; missing: ${detail.missing.join(", ")})`
				: `The membership ledger layout is incompatible: ${detail.reason}${
						detail.relation === undefined ? "" : ` on the ${detail.relation} relation`
					}${detail.object === undefined ? "" : ` (${detail.object})`}`,
		);
		this.name = "MembershipLedgerMigrationError";
	}
}

/** Rows of one statement. Supplied by the owner of the transaction, never by this module. */
export type LedgerMigrationQuery = (
	sql: string,
	values: readonly string[],
) => Promise<readonly Row[]>;

export type LedgerMigrationMode = "validate" | "apply";

/** The captured plan for one configuration. Neither method opens or ends a transaction. */
export interface LedgerMigrationPlan {
	/** Offline composition only. Caller already owns the advisory locks and restricted path. */
	readonly compose: {
		readonly advisoryKeys: readonly string[];
		inspectPostgres(
			query: LedgerMigrationQuery,
			phase: "inventory" | "fenced",
		): Promise<LedgerMigrationValidation>;
	};
	readonly dialect: Dialect;
	/** The fresh DDL, in dependency order: deployment, its singleton index, families, bindings. */
	readonly statements: readonly string[];
	/** Inside the owner's READ COMMITTED READ WRITE transaction, before any statement ran in it. */
	postgres(
		query: LedgerMigrationQuery,
		mode: LedgerMigrationMode,
	): Promise<LedgerMigrationValidation | LedgerMigrationResult>;
	/** Inside the owner's `BEGIN IMMEDIATE` transaction, before any statement ran in it. */
	sqlite(
		query: LedgerMigrationQuery,
		mode: LedgerMigrationMode,
	): Promise<LedgerMigrationValidation | LedgerMigrationResult>;
}

// ---------------------------------------------------------------------------------------------
// The layout
// ---------------------------------------------------------------------------------------------

interface ColumnSpec {
	readonly name: string;
	readonly generation: boolean;
	readonly nullable: boolean;
}

interface CheckSpec {
	readonly name: string;
	readonly postgres: string;
	readonly sqlite: string;
	/** PostgreSQL's own deparse (`pg_get_constraintdef`), identical on 17 and 18. */
	readonly deparsed: string;
}

const text = (name: string, nullable = false): ColumnSpec => ({
	name,
	generation: false,
	nullable,
});

/** Each relation's columns in order; its primary key is the first `key` columns. */
const LAYOUT: Readonly<
	Record<
		LedgerRole,
		{ readonly columns: readonly ColumnSpec[]; readonly key: number; readonly tag: string }
	>
> = {
	deployment: {
		columns: ["deployment_id", "status", "source", "catalog"].map((name) => text(name)),
		key: 1,
		tag: "dpk",
	},
	families: {
		columns: ["deployment_id", "family", "storage", "status"].map((name) => text(name)),
		key: 2,
		tag: "fpk",
	},
	bindings: {
		columns: [
			...["deployment_id", "tenant_id", "subject_type", "subject_id", "mode"].map((name) =>
				text(name),
			),
			{ name: "generation", generation: true, nullable: false },
			text("state"),
			text("membership_incarnation", true),
			text("user_incarnation", true),
		],
		key: 4,
		tag: "bpk",
	},
};

const ROLES: readonly LedgerRole[] = ["deployment", "families", "bindings"];

/** Non-empty required identifiers, status and state (`<>`, never `length`, which a NUL defeats). */
function nonEmpty(columns: readonly string[]): CheckSpec {
	const sql = columns.map((column) => `${quote(column)} <> ''`).join(" AND ");
	const terms = columns.map((column) => `(${column} <> ''::text)`);
	return {
		name: "rb_ledger_nonempty",
		postgres: sql,
		sqlite: sql,
		deparsed: `CHECK (${terms.length === 1 ? terms[0] : `(${terms.join(" AND ")})`})`,
	};
}

/** Text that is a JSON object: PostgreSQL `IS JSON OBJECT`, SQLite strict RFC 8259 JSON. */
function jsonObjects(columns: readonly string[]): CheckSpec {
	const terms = columns.map((column) => `(${column} IS JSON OBJECT)`);
	return {
		name: "rb_ledger_json",
		postgres: columns.map((column) => `${quote(column)} IS JSON OBJECT`).join(" AND "),
		sqlite: columns
			.map((column) => `json_valid(${quote(column)}) AND json_type(${quote(column)}) = 'object'`)
			.join(" AND "),
		deparsed: `CHECK (${terms.length === 1 ? terms[0] : `(${terms.join(" AND ")})`})`,
	};
}

const same = (name: string, sql: string, deparsed: string): CheckSpec => ({
	name,
	postgres: sql,
	sqlite: sql,
	deparsed,
});

const CHECKS: Readonly<Record<LedgerRole, readonly CheckSpec[]>> = {
	deployment: [nonEmpty(["deployment_id", "status"]), jsonObjects(["source", "catalog"])],
	families: [nonEmpty(["deployment_id", "family", "status"]), jsonObjects(["storage"])],
	bindings: [
		nonEmpty(["deployment_id", "tenant_id", "subject_id", "state"]),
		same("rb_ledger_subject", `"subject_type" = 'user'`, "CHECK ((subject_type = 'user'::text))"),
		same("rb_ledger_generation", `"generation" >= 1`, "CHECK ((generation >= 1))"),
		same(
			"rb_ledger_mode",
			`("mode" = 'single' AND "membership_incarnation" IS NULL) OR ("mode" = 'membership-table' AND "membership_incarnation" IS NOT NULL AND "membership_incarnation" <> '')`,
			"CHECK ((((mode = 'single'::text) AND (membership_incarnation IS NULL)) OR ((mode = 'membership-table'::text) AND (membership_incarnation IS NOT NULL) AND (membership_incarnation <> ''::text))))",
		),
		same(
			"rb_ledger_user_incarnation",
			`"user_incarnation" IS NULL OR "user_incarnation" <> ''`,
			"CHECK (((user_incarnation IS NULL) OR (user_incarnation <> ''::text)))",
		),
	],
};

/** The foreign key of families and bindings to the deployment. */
const FOREIGN_KEY = "rb_ledger_deployment";

/** The prefix of every name the migration derives; refused as a configured table name. */
const DERIVED_PREFIX = "rblm_";

/** A short deterministic name: the role tag and a digest of the physical table name. */
function derivedName(tag: string, table: string): string {
	const digest = createHash("sha256")
		.update(`rolebook:better-auth:ledger-migration:v1\0${tag}\0${table}`)
		.digest("hex")
		.slice(0, 16);
	return `${DERIVED_PREFIX}${tag}_${digest}`;
}

/** The transaction advisory lock key of one physical relation, as signed 64-bit decimal text. */
function advisoryKey(schema: string, table: string): bigint {
	const digest = createHash("sha256")
		.update(`rolebook:better-auth:ledger-migration:v1\0${schema}\0${table}`)
		.digest();
	return digest.readBigInt64BE(0);
}

interface RelationPlan {
	readonly role: LedgerRole;
	readonly name: string;
	/** The qualified, quoted relation (`"schema"."name"` or `main."name"`). */
	readonly sql: string;
	/** PostgreSQL: the primary key constraint and its index. SQLite: `undefined` (automatic). */
	readonly primaryKey: string | undefined;
	readonly columns: readonly ColumnSpec[];
	readonly key: number;
	readonly checks: readonly CheckSpec[];
	readonly references: boolean;
	/** SQLite: the `CREATE TABLE` exactly as `main.sqlite_schema` stores it. */
	readonly stored: string;
}

interface CapturedMigration {
	readonly dialect: Dialect;
	readonly schema: string | undefined;
	readonly relations: readonly RelationPlan[];
	readonly singleton: string;
	/** SQLite: the singleton index exactly as stored. */
	readonly singletonStored: string;
	readonly statements: readonly string[];
	readonly lockTimeoutMs: number;
	readonly advisoryKeys: readonly string[];
}

const DEFAULT_LEDGER_LOCK_TIMEOUT_MS = 5_000;
const MAX_LOCK_TIMEOUT_MS = 600_000;

function folded(name: string): string {
	return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function captureMigration(options: unknown): CapturedMigration {
	const where = "ledger migration";
	const root = capture(options, where, ["dialect", "ledger", "lockTimeoutMs"]);
	const dialect = root.dialect;
	if (dialect !== "postgres" && dialect !== "sqlite")
		invalid(`${where}.dialect must be "postgres" or "sqlite"`);
	const ledger = capture(root.ledger, `${where}.ledger`, [
		"schema",
		"deployment",
		"families",
		"bindings",
	]);
	let schema: string | undefined;
	if (dialect === "sqlite") {
		// Only `main`, never named: no schema option at all.
		if ("schema" in ledger) invalid(`${where}.ledger.schema is PostgreSQL only`);
	} else {
		if (ledger.schema === undefined)
			invalid(`${where}.ledger.schema is required on PostgreSQL (an existing schema)`);
		schema = columnName(ledger.schema, `${where}.ledger.schema`);
		if (schema.startsWith("pg_") || schema === "information_schema")
			invalid(`${where}.ledger.schema must not be a system or temporary schema`);
	}
	let lockTimeoutMs = DEFAULT_LEDGER_LOCK_TIMEOUT_MS;
	if (root.lockTimeoutMs !== undefined) {
		if (dialect !== "postgres") invalid(`${where}.lockTimeoutMs is PostgreSQL only`);
		const value = root.lockTimeoutMs;
		if (
			typeof value !== "number" ||
			!Number.isSafeInteger(value) ||
			value < 1 ||
			value > MAX_LOCK_TIMEOUT_MS
		)
			invalid(`${where}.lockTimeoutMs must be an integer from 1 to ${MAX_LOCK_TIMEOUT_MS}`);
		lockTimeoutMs = value;
	}
	const named = ledgerRelations(ledger, schema, dialect, `${where}.ledger`);
	for (const role of ROLES) {
		const name = folded(named[role].name);
		if (name.startsWith(DERIVED_PREFIX) || name.startsWith("sqlite_") || name.startsWith("pg_"))
			invalid(`${where}.ledger.${role} uses a reserved name prefix`);
	}
	const deployment = named.deployment;
	const singleton = derivedName("one", deployment.name);
	const relations = ROLES.map((role): RelationPlan => {
		const relation: LedgerRelation = named[role];
		const layout = LAYOUT[role];
		return Object.freeze({
			role,
			name: relation.name,
			sql: relation.sql,
			primaryKey: dialect === "postgres" ? derivedName(layout.tag, relation.name) : undefined,
			columns: layout.columns,
			key: layout.key,
			checks: CHECKS[role],
			references: role !== "deployment",
			stored: "",
		});
	});
	// Every name the plan creates is distinct, as the dialect compares names.
	const names = new Set<string>();
	for (const name of [
		...relations.map((relation) => relation.name),
		...relations.flatMap((relation) =>
			relation.primaryKey === undefined ? [] : [relation.primaryKey],
		),
		singleton,
	]) {
		const key = nameKey(name, dialect);
		if (names.has(key)) invalid(`${where}: the derived name "${name}" collides with another name`);
		names.add(key);
	}
	const target = (relation: RelationPlan, statement: boolean) =>
		dialect === "postgres" ? relation.sql : statement ? relation.sql : quote(relation.name);
	const table = (relation: RelationPlan, statement: boolean): string => {
		const parts = relation.columns.map((column) => {
			const type =
				dialect === "postgres"
					? column.generation
						? "pg_catalog.int8"
						: `pg_catalog.text COLLATE pg_catalog."C"`
					: column.generation
						? "INTEGER"
						: "TEXT";
			return `${quote(column.name)} ${type}${column.nullable ? "" : " NOT NULL"}`;
		});
		const key = relation.columns
			.slice(0, relation.key)
			.map((column) => quote(column.name))
			.join(", ");
		parts.push(
			relation.primaryKey === undefined
				? `PRIMARY KEY (${key})`
				: `CONSTRAINT ${quote(relation.primaryKey)} PRIMARY KEY (${key})`,
		);
		for (const check of relation.checks)
			parts.push(
				`CONSTRAINT ${quote(check.name)} CHECK (${dialect === "postgres" ? check.postgres : check.sqlite})`,
			);
		if (relation.references) {
			// SQLite: REFERENCES names a table of the child's own database, never qualified.
			const parent = dialect === "postgres" ? deployment.sql : quote(deployment.name);
			parts.push(
				`CONSTRAINT ${quote(FOREIGN_KEY)} FOREIGN KEY ("deployment_id") REFERENCES ${parent} ("deployment_id") ON UPDATE RESTRICT ON DELETE RESTRICT`,
			);
		}
		return `CREATE TABLE ${target(relation, statement)} (${parts.join(", ")})${dialect === "sqlite" ? " STRICT" : ""}`;
	};
	const deploymentPlan = relations[0] as RelationPlan;
	const index = (statement: boolean) =>
		dialect === "postgres"
			? `CREATE UNIQUE INDEX ${quote(singleton)} ON ${deploymentPlan.sql} ((true))`
			: `CREATE UNIQUE INDEX ${statement ? "main." : ""}${quote(singleton)} ON ${quote(deploymentPlan.name)} ((1))`;
	const planned = relations.map((relation) =>
		Object.freeze({ ...relation, stored: dialect === "sqlite" ? table(relation, false) : "" }),
	);
	const statements = Object.freeze([
		table(planned[0] as RelationPlan, true),
		index(true),
		table(planned[1] as RelationPlan, true),
		table(planned[2] as RelationPlan, true),
	]);
	const keys =
		schema === undefined
			? []
			: [...new Set(planned.map((relation) => advisoryKey(schema as string, relation.name)))]
					.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
					.map(String);
	return Object.freeze({
		dialect,
		schema,
		relations: Object.freeze(planned),
		singleton,
		singletonStored: dialect === "sqlite" ? index(false) : "",
		statements,
		lockTimeoutMs,
		advisoryKeys: Object.freeze(keys),
	});
}

// ---------------------------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------------------------

const ABSENT: LedgerMigrationValidation = Object.freeze({ status: "absent" });
const MIGRATED: LedgerMigrationValidation = Object.freeze({ status: "migrated" });
const CREATED: LedgerMigrationResult = Object.freeze({ status: "created" });
const ALREADY_MIGRATED: LedgerMigrationResult = Object.freeze({ status: "already_migrated" });

/**
 * The longest catalog name a refusal carries, in UTF-16 code units. Every configured or derived
 * name, and SQLite's automatic index names (`sqlite_autoindex_<63 bytes>_1`, 82), fit; a longer
 * name found in the catalog (SQLite names are otherwise unbounded) is omitted, never truncated, so
 * no refusal holds an ambiguous prefix or a split character.
 */
const MAX_REFUSAL_OBJECT_LENGTH = 128;

/** Every incompatible refusal, from `validate` and in a thrown error alike, is built here. */
function incompatible(
	reason: LedgerIncompatibility,
	relation?: LedgerRole,
	object?: string,
): LedgerMigrationRefusal {
	return Object.freeze({
		status: "incompatible",
		reason,
		...(relation === undefined ? {} : { relation }),
		...(object === undefined || object.length > MAX_REFUSAL_OBJECT_LENGTH ? {} : { object }),
	});
}

function partial(present: readonly LedgerRole[]): LedgerMigrationRefusal {
	return Object.freeze({
		status: "partial",
		present: Object.freeze([...present]),
		missing: Object.freeze(ROLES.filter((role) => !present.includes(role))),
	});
}

/** A SQLite integer as read with or without `safeIntegers`; anything else is `undefined`. */
function integer(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isInteger(value)) return value;
	if (typeof value === "bigint") return Number(value);
	return undefined;
}

/**
 * Finish one call on what the layout check found. `absent` on apply runs the fresh DDL and then
 * the full check again, which must find exactly the migration's layout.
 */
async function conclude(
	mode: LedgerMigrationMode,
	found: LedgerMigrationValidation,
	create?: () => Promise<LedgerMigrationValidation>,
): Promise<LedgerMigrationValidation | LedgerMigrationResult> {
	if (mode === "validate") return found;
	if (found.status === "migrated") return ALREADY_MIGRATED;
	if (found.status !== "absent") throw new MembershipLedgerMigrationError(found);
	// Callers that already found a present layout pass no `create`: absent there is refused.
	if (create === undefined) throw new ConsistencyUnavailableError("dependency_unavailable");
	const created = await create();
	if (created.status === "migrated") return CREATED;
	// What it just created is not the migration's layout: refused, rolled back by the owner.
	if (created.status === "absent") throw new ConsistencyUnavailableError("dependency_unavailable");
	throw new MembershipLedgerMigrationError(created);
}

// ---------------------------------------------------------------------------------------------
// PostgreSQL
// ---------------------------------------------------------------------------------------------

/** The migration transaction's own settings, `is_local`: none outlives the transaction. */
const PG_SETTINGS =
	"SELECT pg_catalog.set_config('lock_timeout', $1, true) AS rb_lock_timeout, pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true) AS rb_search_path";

const PG_HEADER = `SELECT (SELECT n.oid::pg_catalog.text FROM pg_catalog.pg_namespace n WHERE n.nspname = $1) AS schema,
	pg_catalog.current_setting('server_version_num')::pg_catalog.int4 AS version,
	pg_catalog.current_setting('transaction_isolation') AS isolation,
	${render(statementColumns("postgres", false))}`;

/** Every relation of the schema holding a planned name, and every type holding a table's name. */
const pgInventory = (names: number, tables: number) => {
	const list = (from: number, count: number) =>
		Array.from({ length: count }, (_, index) => `$${from + index}`).join(", ");
	return `SELECT 'relation' AS what, c.relname::pg_catalog.text AS name, c.oid::pg_catalog.text AS oid, c.relkind::pg_catalog.text AS kind
FROM pg_catalog.pg_class c WHERE c.relnamespace = $1::pg_catalog.oid AND c.relname IN (${list(2, names)})
UNION ALL
SELECT 'type', t.typname::pg_catalog.text, t.typrelid::pg_catalog.text, t.typtype::pg_catalog.text
FROM pg_catalog.pg_type t WHERE t.typnamespace = $1::pg_catalog.oid AND t.typname IN (${list(2 + names, tables)})
ORDER BY 1, 2`;
};

const PG_RELATION = `SELECT c.relkind::pg_catalog.text AS kind, c.relpersistence::pg_catalog.text AS persistence,
	c.relispartition AS partition, (c.reloftype <> 0) AS typed,
	c.relrowsecurity AS row_security, c.relforcerowsecurity AS forced_row_security,
	(SELECT am.amname::pg_catalog.text FROM pg_catalog.pg_am am WHERE am.oid = c.relam) AS method,
	EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid) AS inherits,
	EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class = c.oid) AS rules,
	EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal) AS triggers,
	${render(statementColumns("postgres", false))}
FROM pg_catalog.pg_class c WHERE c.oid = $1::pg_catalog.oid`;

const PG_C = `'pg_catalog."C"'::pg_catalog.regcollation::pg_catalog.oid`;

const PG_COLUMNS = `SELECT a.attnum::pg_catalog.int4 AS attnum, a.attname::pg_catalog.text AS name,
	CASE a.atttypid
		WHEN 'pg_catalog.text'::pg_catalog.regtype::pg_catalog.oid THEN 'text'
		WHEN 'pg_catalog.int8'::pg_catalog.regtype::pg_catalog.oid THEN 'int8'
		ELSE 'other' END AS type,
	a.atttypmod::pg_catalog.int4 AS typmod, a.attndims::pg_catalog.int4 AS dims,
	a.attnotnull AS notnull, a.atthasdef AS has_default, a.attidentity::pg_catalog.text AS identity,
	a.attgenerated::pg_catalog.text AS generated, a.attislocal AS local,
	a.attinhcount::pg_catalog.int4 AS inherited,
	CASE a.attcollation WHEN 0 THEN 'none' WHEN ${PG_C} THEN 'C' ELSE 'other' END AS collation
FROM pg_catalog.pg_attribute a
WHERE a.attrelid = $1::pg_catalog.oid AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum`;

/**
 * Each internal trigger of one foreign key, wherever it is, by catalog identity alone (never its
 * generated name): `side:routine:type:enabled:shape`, sorted. The side is `child` (on the
 * constrained relation, pointing at the referenced one) or `parent` (the reverse); the routine is
 * one of the four RI functions this DDL generates; `shape` is `immediate` only for an internal,
 * non-deferrable, unconditional, column-independent, argument-free trigger bound to the
 * constraint's own index and not cloned from a parent.
 */
const PG_FOREIGN_KEY_TRIGGERS = `pg_catalog.array_to_string(ARRAY(
		SELECT r.role FROM (SELECT CASE
				WHEN t.tgrelid = co.conrelid AND t.tgconstrrelid = co.confrelid THEN 'child'
				WHEN t.tgrelid = co.confrelid AND t.tgconstrrelid = co.conrelid THEN 'parent'
				ELSE 'other' END
			|| ':' || CASE t.tgfoid
				WHEN 'pg_catalog."RI_FKey_check_ins"'::pg_catalog.regproc::pg_catalog.oid THEN 'check_ins'
				WHEN 'pg_catalog."RI_FKey_check_upd"'::pg_catalog.regproc::pg_catalog.oid THEN 'check_upd'
				WHEN 'pg_catalog."RI_FKey_restrict_del"'::pg_catalog.regproc::pg_catalog.oid THEN 'restrict_del'
				WHEN 'pg_catalog."RI_FKey_restrict_upd"'::pg_catalog.regproc::pg_catalog.oid THEN 'restrict_upd'
				ELSE 'other' END
			|| ':' || t.tgtype::pg_catalog.text || ':' || t.tgenabled::pg_catalog.text
			|| ':' || CASE WHEN t.tgisinternal AND NOT t.tgdeferrable AND NOT t.tginitdeferred
				AND t.tgconstrindid = co.conindid AND t.tgparentid = 0 AND t.tgnargs = 0
				AND pg_catalog.cardinality(t.tgattr::pg_catalog.int2[]) = 0
				AND t.tgqual IS NULL AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL
				THEN 'immediate' ELSE 'other' END AS role
			FROM pg_catalog.pg_trigger t WHERE t.tgconstraint = co.oid) r
		ORDER BY r.role COLLATE pg_catalog."C"), ';')`;

/**
 * The internal triggers `FOREIGN KEY ... ON UPDATE RESTRICT ON DELETE RESTRICT` generates, as
 * `PG_FOREIGN_KEY_TRIGGERS` projects them: two AFTER ROW checks on the child (INSERT 5, UPDATE
 * 17) and two restricting AFTER ROW triggers on the deployment (DELETE 9, UPDATE 17), each
 * enabled in origin mode (`O`). The same on PostgreSQL 17 and 18.
 */
const PG_FOREIGN_KEY_TRIGGER_SET = [
	"child:check_ins:5:O:immediate",
	"child:check_upd:17:O:immediate",
	"parent:restrict_del:9:O:immediate",
	"parent:restrict_upd:17:O:immediate",
].join(";");

/** `conenforced` and `conperiod` exist from PostgreSQL 18; on 17 every constraint is enforced. */
const pgConstraints = (
	version: number,
) => `SELECT co.conname::pg_catalog.text AS name, co.contype::pg_catalog.text AS type,
	co.condeferrable AS deferrable, co.condeferred AS deferred, co.convalidated AS validated,
	${version >= 180_000 ? "co.conenforced" : "true"} AS enforced,
	${version >= 180_000 ? "co.conperiod" : "false"} AS period,
	co.conislocal AS local, co.coninhcount::pg_catalog.int4 AS inherited, co.connoinherit AS noinherit,
	(co.conparentid <> 0) AS has_parent,
	pg_catalog.array_to_string(co.conkey, ',') AS key,
	co.confrelid::pg_catalog.text AS referenced,
	pg_catalog.array_to_string(co.confkey, ',') AS referenced_key,
	co.confupdtype::pg_catalog.text AS on_update, co.confdeltype::pg_catalog.text AS on_delete,
	co.confmatchtype::pg_catalog.text AS match, (co.confdelsetcols IS NULL) AS no_set_columns,
	co.conindid::pg_catalog.text AS index,
	CASE co.contype WHEN 'c' THEN pg_catalog.pg_get_constraintdef(co.oid) END AS definition,
	CASE co.contype WHEN 'f' THEN ${PG_FOREIGN_KEY_TRIGGERS} END AS triggers
FROM pg_catalog.pg_constraint co WHERE co.conrelid = $1::pg_catalog.oid
ORDER BY co.conname, co.contype`;

const PG_INDEXES = `SELECT i.indexrelid::pg_catalog.text AS oid, ic.relname::pg_catalog.text AS name,
	ic.relkind::pg_catalog.text AS kind, ic.relpersistence::pg_catalog.text AS persistence,
	(SELECT am.amname::pg_catalog.text FROM pg_catalog.pg_am am WHERE am.oid = ic.relam) AS method,
	i.indisunique AS "unique", i.indisprimary AS "primary", i.indisexclusion AS exclusion,
	i.indimmediate AS immediate, i.indisvalid AS valid, i.indisready AS ready, i.indislive AS live,
	i.indnullsnotdistinct AS nulls_not_distinct,
	i.indnatts::pg_catalog.int4 AS natts, i.indnkeyatts::pg_catalog.int4 AS nkeyatts,
	pg_catalog.array_to_string(i.indkey::pg_catalog.int2[], ',') AS key,
	pg_catalog.array_to_string(i.indoption::pg_catalog.int2[], ',') AS options,
	pg_catalog.array_to_string(ARRAY(
		SELECT CASE WHEN u.coll = 0 THEN 'none' WHEN u.coll = ${PG_C} THEN 'C' ELSE 'other' END
		FROM pg_catalog.unnest(i.indcollation::pg_catalog.oid[]) WITH ORDINALITY AS u(coll, n) ORDER BY u.n), ',') AS collations,
	pg_catalog.array_to_string(ARRAY(
		SELECT CASE WHEN opc.opcdefault AND opc.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace::pg_catalog.oid
			THEN opc.opcname::pg_catalog.text ELSE 'other' END
		FROM pg_catalog.unnest(i.indclass::pg_catalog.oid[]) WITH ORDINALITY AS u(cls, n)
		LEFT JOIN pg_catalog.pg_opclass opc ON opc.oid = u.cls ORDER BY u.n), ',') AS opclasses,
	pg_catalog.pg_get_expr(i.indexprs, i.indrelid) AS expressions,
	(i.indpred IS NULL) AS unconditional
FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
WHERE i.indrelid = $1::pg_catalog.oid
ORDER BY ic.relname`;

const repeat = (value: string, count: number) =>
	Array.from({ length: count }, () => value).join(",");

interface PgFound {
	readonly role: LedgerRole;
	readonly oid: string;
	/** Column name to attnum, as found. */
	readonly attnums: ReadonlyMap<string, number>;
}

async function pgRelation(
	query: LedgerMigrationQuery,
	plan: CapturedMigration,
	relation: RelationPlan,
	oid: string,
	version: number,
	found: Map<LedgerRole, PgFound>,
): Promise<LedgerMigrationRefusal | undefined> {
	const { role } = relation;
	const rows = await query(PG_RELATION, [oid]);
	const row = rows.length === 1 ? (rows[0] as Row) : undefined;
	if (row === undefined) throw new ConsistencyUnavailableError("dependency_unavailable");
	requireUtf8(row);
	if (
		row.kind !== "r" ||
		row.persistence !== "p" ||
		row.partition !== false ||
		row.typed !== false ||
		row.method !== "heap"
	)
		return incompatible("relation_kind", role);
	if (row.inherits !== false) return incompatible("relation_inheritance", role);
	if (row.rules !== false) return incompatible("relation_rules", role);
	if (row.row_security !== false || row.forced_row_security !== false)
		return incompatible("relation_security", role);
	if (row.triggers !== false) return incompatible("trigger_present", role);

	// Columns: exactly the migration's, in order.
	const columns = await query(PG_COLUMNS, [oid]);
	const expected = relation.columns;
	const attnums = new Map<string, number>();
	for (const [index, spec] of expected.entries()) {
		const column = columns[index];
		if (column === undefined) return incompatible("column_missing", role, spec.name);
		if (column.name !== spec.name) {
			if (expected.some((other) => other.name === column.name))
				return incompatible("column_order", role, String(column.name));
			if (!columns.some((other) => other.name === spec.name))
				return incompatible("column_missing", role, spec.name);
			return incompatible("column_unexpected", role, String(column.name));
		}
		if (
			column.type !== (spec.generation ? "int8" : "text") ||
			column.typmod !== -1 ||
			column.dims !== 0
		)
			return incompatible("column_type", role, spec.name);
		if (column.collation !== (spec.generation ? "none" : "C"))
			return incompatible("column_collation", role, spec.name);
		if (column.generated !== "") return incompatible("column_generated", role, spec.name);
		if (column.has_default !== false || column.identity !== "")
			return incompatible("column_default", role, spec.name);
		if (column.notnull !== !spec.nullable)
			return incompatible("column_nullability", role, spec.name);
		if (column.local !== true || column.inherited !== 0)
			return incompatible("relation_inheritance", role, spec.name);
		if (typeof column.attnum !== "number")
			throw new ConsistencyUnavailableError("dependency_unavailable");
		attnums.set(spec.name, column.attnum);
	}
	if (columns.length > expected.length)
		return incompatible("column_unexpected", role, String(columns[expected.length]?.name));
	const key = expected
		.slice(0, relation.key)
		.map((column) => attnums.get(column.name))
		.join(",");
	const deploymentId = String(attnums.get("deployment_id"));

	// Constraints: exactly the migration's, each enforced, validated and immediate.
	const constraints = await query(pgConstraints(version), [oid]);
	const checks = new Map(relation.checks.map((check) => [check.name, check]));
	const seen = new Set<string>();
	const notNull = new Set<string>();
	let primaryIndex: string | undefined;
	for (const constraint of constraints) {
		const name = String(constraint.name);
		if (
			constraint.deferrable !== false ||
			constraint.deferred !== false ||
			constraint.validated !== true ||
			constraint.enforced !== true ||
			constraint.period !== false ||
			constraint.local !== true ||
			constraint.inherited !== 0 ||
			constraint.has_parent !== false
		)
			return incompatible("constraint_mismatch", role, name);
		if (constraint.type === "n" && version >= 180_000) {
			// PostgreSQL 18 records each NOT NULL as a constraint: one per non-null column.
			const column = expected.find((spec) => String(attnums.get(spec.name)) === constraint.key);
			if (
				column === undefined ||
				column.nullable ||
				notNull.has(column.name) ||
				constraint.noinherit !== false
			)
				return incompatible("constraint_mismatch", role, name);
			notNull.add(column.name);
			continue;
		}
		if (seen.has(name)) return incompatible("constraint_unexpected", role, name);
		if (constraint.type === "p" && name === relation.primaryKey) {
			if (constraint.key !== key) return incompatible("constraint_mismatch", role, name);
			primaryIndex = String(constraint.index);
		} else if (constraint.type === "c" && checks.has(name)) {
			if (
				constraint.noinherit !== false ||
				constraint.definition !== (checks.get(name) as CheckSpec).deparsed
			)
				return incompatible("constraint_mismatch", role, name);
		} else if (constraint.type === "f" && relation.references && name === FOREIGN_KEY) {
			const parent = found.get("deployment");
			if (
				parent === undefined ||
				constraint.key !== deploymentId ||
				constraint.referenced !== parent.oid ||
				constraint.referenced_key !== String(parent.attnums.get("deployment_id")) ||
				constraint.on_update !== "r" ||
				constraint.on_delete !== "r" ||
				constraint.match !== "s" ||
				constraint.no_set_columns !== true ||
				// Enforced only while its generated triggers fire: both sides, normally enabled.
				constraint.triggers !== PG_FOREIGN_KEY_TRIGGER_SET
			)
				return incompatible("foreign_key_mismatch", role, name);
		} else return incompatible("constraint_unexpected", role, name);
		seen.add(name);
	}
	const wanted = [
		relation.primaryKey as string,
		...relation.checks.map((check) => check.name),
		...(relation.references ? [FOREIGN_KEY] : []),
	];
	for (const name of wanted)
		if (!seen.has(name)) return incompatible("constraint_missing", role, name);
	if (version >= 180_000)
		for (const column of expected)
			if (!column.nullable && !notNull.has(column.name))
				return incompatible("constraint_missing", role, column.name);

	// Indexes: the primary key's, and on the deployment its singleton; nothing else.
	const indexes = await query(PG_INDEXES, [oid]);
	const indexNames = new Set<string>();
	for (const index of indexes) {
		const name = String(index.name);
		const plain =
			index.kind === "i" &&
			index.persistence === "p" &&
			index.method === "btree" &&
			index.unique === true &&
			index.exclusion === false &&
			index.immediate === true &&
			index.valid === true &&
			index.ready === true &&
			index.live === true &&
			index.nulls_not_distinct === false &&
			index.unconditional === true;
		if (name === relation.primaryKey) {
			if (
				!plain ||
				index.primary !== true ||
				index.oid !== primaryIndex ||
				index.natts !== relation.key ||
				index.nkeyatts !== relation.key ||
				index.key !== key ||
				index.options !== repeat("0", relation.key) ||
				index.collations !== repeat("C", relation.key) ||
				index.opclasses !== repeat("text_ops", relation.key) ||
				index.expressions !== null
			)
				return incompatible("index_mismatch", role, name);
		} else if (role === "deployment" && name === plan.singleton) {
			if (
				!plain ||
				index.primary !== false ||
				index.natts !== 1 ||
				index.nkeyatts !== 1 ||
				index.key !== "0" ||
				index.options !== "0" ||
				index.collations !== "none" ||
				index.opclasses !== "bool_ops" ||
				index.expressions !== "true"
			)
				return incompatible("index_mismatch", role, name);
		} else return incompatible("index_unexpected", role, name);
		indexNames.add(name);
	}
	for (const name of [
		relation.primaryKey as string,
		...(role === "deployment" ? [plan.singleton] : []),
	])
		if (!indexNames.has(name)) return incompatible("index_missing", role, name);
	found.set(role, { role, oid, attnums });
	return undefined;
}

interface PgInventory {
	/** Each present table name's relation: its OID and kind. */
	readonly tables: ReadonlyMap<LedgerRole, { readonly oid: string; readonly kind: string }>;
	readonly conflict: string | undefined;
}

async function pgTake(
	query: LedgerMigrationQuery,
	plan: CapturedMigration,
	schemaOid: string,
): Promise<PgInventory> {
	const tableNames = plan.relations.map((relation) => relation.name);
	const names = [
		...tableNames,
		...plan.relations.map((relation) => relation.primaryKey as string),
		plan.singleton,
	];
	const rows = await query(pgInventory(names.length, tableNames.length), [
		schemaOid,
		...names,
		...tableNames,
	]);
	const tables = new Map<LedgerRole, { oid: string; kind: string }>();
	const relationOids = new Set<string>();
	let conflict: string | undefined;
	for (const row of rows)
		if (row.what === "relation") {
			const relation = plan.relations.find((candidate) => candidate.name === row.name);
			if (relation !== undefined) {
				tables.set(relation.role, { oid: String(row.oid), kind: String(row.kind) });
				relationOids.add(String(row.oid));
			}
		}
	for (const row of rows) {
		const name = String(row.name);
		if (row.what === "relation") {
			// An index name taken by anything but its own ledger's index is checked with the layout
			// when the ledgers are present; while they are absent it blocks creation.
			if (!tableNames.includes(name) && tables.size === 0) conflict ??= name;
		} else if (!relationOids.has(String(row.oid))) conflict ??= name;
	}
	return { tables, conflict };
}

async function migratePostgres(
	query: LedgerMigrationQuery,
	plan: CapturedMigration,
	mode: LedgerMigrationMode,
): Promise<LedgerMigrationValidation | LedgerMigrationResult> {
	// Before anything is read or resolved: this transaction's lock timeout and its search path
	// (`pg_catalog` first, the session's temporary schema last, nothing else), both restored by
	// PostgreSQL at commit, rollback or error; then the advisory locks of the three physical names,
	// in ascending key order, whatever the role.
	await query(PG_SETTINGS, [`${plan.lockTimeoutMs}ms`]);
	for (const key of plan.advisoryKeys)
		await query("SELECT pg_catalog.pg_advisory_xact_lock($1::pg_catalog.int8) AS rb_locked", [key]);
	return inspectLayout(query, plan, mode);
}

async function inspectLayout(
	query: LedgerMigrationQuery,
	plan: CapturedMigration,
	mode: LedgerMigrationMode | "inventory" | "fenced",
): Promise<LedgerMigrationValidation | LedgerMigrationResult> {
	const headers = await query(PG_HEADER, [plan.schema as string]);
	const header = headers.length === 1 ? (headers[0] as Row) : undefined;
	if (header === undefined) throw new ConsistencyUnavailableError("dependency_unavailable");
	requireUtf8(header);
	if (header.isolation !== "read committed")
		throw new ConsistencyUnavailableError("unsupported_isolation");
	const version = header.version;
	if (typeof version !== "number" || version < 170_000)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	const schemaOid = header.schema;
	if (schemaOid === null) {
		const missing = incompatible("schema_missing");
		if (mode !== "apply") return missing;
		throw new MembershipLedgerMigrationError(missing);
	}
	if (typeof schemaOid !== "string")
		throw new ConsistencyUnavailableError("dependency_unavailable");

	/** The full check of a present layout, after its relations were locked. */
	const check = async (inventory: PgInventory): Promise<LedgerMigrationValidation> => {
		const found = new Map<LedgerRole, PgFound>();
		for (const relation of plan.relations) {
			const table = inventory.tables.get(relation.role) as { oid: string };
			const refusal = await pgRelation(query, plan, relation, table.oid, version, found);
			if (refusal !== undefined) return refusal;
		}
		return MIGRATED;
	};
	const classify = (inventory: PgInventory): LedgerMigrationValidation | undefined => {
		const present = ROLES.filter((role) => inventory.tables.has(role));
		for (const role of present)
			if (inventory.tables.get(role)?.kind !== "r") return incompatible("relation_kind", role);
		if (inventory.conflict !== undefined)
			return incompatible("name_conflict", undefined, inventory.conflict);
		if (present.length === 0) return ABSENT;
		if (present.length < ROLES.length) return partial(present);
		return undefined;
	};

	const inventory = await pgTake(query, plan, schemaOid);
	const early = classify(inventory);
	if (mode === "inventory") return early ?? MIGRATED;
	if (mode === "fenced") return early ?? check(inventory);
	if (early !== undefined)
		return conclude(mode, early, async () => {
			for (const statement of plan.statements) await query(statement, []);
			const created = await pgTake(query, plan, schemaOid);
			return classify(created) ?? check(created);
		});
	// All three present: lock them in dependency order, then confirm they are the same relations.
	const lock = mode === "apply" ? "ACCESS EXCLUSIVE" : "ACCESS SHARE";
	for (const relation of plan.relations)
		await query(`LOCK TABLE ONLY ${relation.sql} IN ${lock} MODE`, []);
	const locked = await pgTake(query, plan, schemaOid);
	for (const role of ROLES)
		if (locked.tables.get(role)?.oid !== inventory.tables.get(role)?.oid)
			throw new ConsistencyUnavailableError("dependency_unavailable");
	const found = classify(locked) ?? (await check(locked));
	return conclude(mode, found);
}

// ---------------------------------------------------------------------------------------------
// SQLite
// ---------------------------------------------------------------------------------------------

/** The savepoint that scopes the writability probe; rolled back and released at once. */
const SQLITE_PROBE_SCOPE = "rb_ledger_migration";

/** A native `PRAGMA main.<name>('<argument>')`: no table of any name can shadow it. */
function mainPragma(
	query: LedgerMigrationQuery,
	pragma: "table_list" | "table_xinfo" | "index_list" | "index_xinfo" | "foreign_key_list",
	argument: string,
): Promise<readonly Row[]> {
	// Configured and derived names are validated ASCII SQL names: no quote or NUL to escape.
	return query(`PRAGMA main.${pragma}('${argument}')`, []);
}

/** The key parts (`key` 1) of a `main` index, in index order (`seqno`). */
async function sqliteKeyParts(query: LedgerMigrationQuery, index: string): Promise<Row[]> {
	const parts = (await mainPragma(query, "index_xinfo", index)).filter(
		(part) => integer(part.key) === 1,
	);
	return [...parts].sort((left, right) => (integer(left.seqno) ?? 0) - (integer(right.seqno) ?? 0));
}

const SQLITE_OBJECTS = (count: number) =>
	`SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE type IN ('table', 'view', 'index') AND (${Array.from(
		{ length: count },
		(_, index) => `name = ?${index + 1} COLLATE NOCASE`,
	).join(" OR ")}) ORDER BY name`;

async function sqliteRelation(
	query: LedgerMigrationQuery,
	plan: CapturedMigration,
	relation: RelationPlan,
	stored: Row,
): Promise<LedgerMigrationRefusal | undefined> {
	const { role } = relation;
	const tables = await mainPragma(query, "table_list", relation.name);
	const table = tables.length === 1 ? (tables[0] as Row) : undefined;
	if (table === undefined || table.schema !== "main")
		throw new ConsistencyUnavailableError("dependency_unavailable");
	if (table.type !== "table" || integer(table.strict) !== 1 || integer(table.wr) !== 0)
		return incompatible("relation_kind", role);
	// The stored statement holds every column, key, check and reference exactly.
	if (stored.name !== relation.name || stored.sql !== relation.stored)
		return incompatible("definition_mismatch", role);
	const columns = await mainPragma(query, "table_xinfo", relation.name);
	for (const [index, spec] of relation.columns.entries()) {
		const column = columns[index];
		if (column === undefined || column.name !== spec.name)
			return incompatible("column_missing", role, spec.name);
		if (integer(column.hidden) !== 0) return incompatible("column_generated", role, spec.name);
		if (column.type !== (spec.generation ? "INTEGER" : "TEXT"))
			return incompatible("column_type", role, spec.name);
		if (integer(column.notnull) !== (spec.nullable ? 0 : 1))
			return incompatible("column_nullability", role, spec.name);
		if (column.dflt_value !== null) return incompatible("column_default", role, spec.name);
		if (integer(column.pk) !== (index < relation.key ? index + 1 : 0))
			return incompatible("constraint_mismatch", role, spec.name);
	}
	if (columns.length !== relation.columns.length)
		return incompatible("column_unexpected", role, String(columns[relation.columns.length]?.name));
	// Indexes: the primary key's automatic one, and on the deployment its singleton.
	const automatic = `sqlite_autoindex_${relation.name}_1`;
	const seen = new Set<string>();
	for (const index of await mainPragma(query, "index_list", relation.name)) {
		const name = String(index.name);
		const isKey = name === automatic;
		const isSingleton = role === "deployment" && name === plan.singleton;
		if (!isKey && !isSingleton) return incompatible("index_unexpected", role, name);
		if (integer(index.unique) !== 1 || integer(index.partial) !== 0)
			return incompatible("index_mismatch", role, name);
		const parts = await sqliteKeyParts(query, name);
		const binary = parts.every(
			(part) => typeof part.coll === "string" && part.coll === "BINARY" && integer(part.desc) === 0,
		);
		if (isKey) {
			if (
				index.origin !== "pk" ||
				!binary ||
				parts.length !== relation.key ||
				parts.some(
					(part, at) =>
						integer(part.cid) !== at || part.name !== (relation.columns[at] as ColumnSpec).name,
				)
			)
				return incompatible("index_mismatch", role, name);
		} else {
			const definition = await query(
				"SELECT sql FROM main.sqlite_schema WHERE type = 'index' AND name = ?1",
				[name],
			);
			if (
				index.origin !== "c" ||
				!binary ||
				parts.length !== 1 ||
				integer(parts[0]?.cid) !== -2 ||
				definition.length !== 1 ||
				definition[0]?.sql !== plan.singletonStored
			)
				return incompatible("index_mismatch", role, name);
		}
		seen.add(name);
	}
	for (const name of [automatic, ...(role === "deployment" ? [plan.singleton] : [])])
		if (!seen.has(name)) return incompatible("index_missing", role, name);
	// The reference: exactly one, to the deployment's key, RESTRICT both ways.
	const references = await mainPragma(query, "foreign_key_list", relation.name);
	if (relation.references) {
		const deployment = plan.relations[0] as RelationPlan;
		const reference = references.length === 1 ? (references[0] as Row) : undefined;
		if (
			reference === undefined ||
			integer(reference.id) !== 0 ||
			integer(reference.seq) !== 0 ||
			reference.table !== deployment.name ||
			reference.from !== "deployment_id" ||
			reference.to !== "deployment_id" ||
			reference.on_update !== "RESTRICT" ||
			reference.on_delete !== "RESTRICT" ||
			reference.match !== "NONE"
		)
			return incompatible("foreign_key_mismatch", role, FOREIGN_KEY);
	} else if (references.length !== 0) return incompatible("constraint_unexpected", role);
	// No trigger: the inspector's own rule, TEMP triggers included.
	if (await ledgerTriggered(query, relation)) return incompatible("trigger_present", role);
	return undefined;
}

/**
 * Proof that this transaction can write `main`, without changing or reading anything of the
 * ledgers: an empty scratch table of `main` under a fresh, collision-checked name, created in a
 * savepoint that is rolled back and released at once (no preliminary DELETE, no ledger opened).
 * The owner then rolls back the whole transaction, so observers see no schema or data version
 * change.
 */
async function sqliteWritable(query: LedgerMigrationQuery): Promise<void> {
	const probe = `${DERIVED_PREFIX}probe_${crypto.randomUUID().replaceAll("-", "")}`;
	let failure: { readonly error: unknown } | undefined;
	await query(`SAVEPOINT ${SQLITE_PROBE_SCOPE}`, []);
	try {
		const existing = await query(
			"SELECT type FROM main.sqlite_schema WHERE name = ?1 COLLATE NOCASE",
			[probe],
		);
		if (existing.length > 0) throw new ConsistencyUnavailableError("dependency_unavailable");
		await query(`CREATE TABLE main.${quote(probe)} ("x" INTEGER) STRICT`, []);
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
}

async function migrateSqlite(
	query: LedgerMigrationQuery,
	plan: CapturedMigration,
	mode: LedgerMigrationMode,
): Promise<LedgerMigrationValidation | LedgerMigrationResult> {
	if (mode === "apply") {
		// Never changed here: the connection must already enforce foreign keys.
		const [setting] = await query("PRAGMA foreign_keys", []);
		if (integer(setting?.foreign_keys) !== 1)
			throw new ConsistencyUnavailableError("unsupported_mode");
	}
	const names = [...plan.relations.map((relation) => relation.name), plan.singleton];
	const take = async () => {
		const objects = await query(SQLITE_OBJECTS(names.length), names);
		const tables = new Map<LedgerRole, Row>();
		let conflict: string | undefined;
		for (const object of objects) {
			const name = typeof object.name === "string" ? folded(object.name) : "";
			const relation = plan.relations.find((candidate) => folded(candidate.name) === name);
			if (relation !== undefined) tables.set(relation.role, object);
			else conflict ??= String(object.name);
		}
		return { tables, conflict };
	};
	const classify = (
		inventory: Awaited<ReturnType<typeof take>>,
	): LedgerMigrationValidation | undefined => {
		const present = ROLES.filter((role) => inventory.tables.has(role));
		for (const role of present)
			if (inventory.tables.get(role)?.type !== "table") return incompatible("relation_kind", role);
		if (present.length === 0)
			return inventory.conflict === undefined
				? ABSENT
				: incompatible("name_conflict", undefined, inventory.conflict);
		if (present.length < ROLES.length) return partial(present);
		return undefined;
	};
	const check = async (
		inventory: Awaited<ReturnType<typeof take>>,
	): Promise<LedgerMigrationValidation> => {
		for (const relation of plan.relations) {
			const refusal = await sqliteRelation(
				query,
				plan,
				relation,
				inventory.tables.get(relation.role) as Row,
			);
			if (refusal !== undefined) return refusal;
		}
		return MIGRATED;
	};
	const inventory = await take();
	const early = classify(inventory);
	if (early !== undefined)
		return conclude(mode, early, async () => {
			for (const statement of plan.statements) await query(statement, []);
			const created = await take();
			return classify(created) ?? check(created);
		});
	const found = await check(inventory);
	// A present layout is reported only from a connection that can write `main`.
	if (found.status === "migrated") await sqliteWritable(query);
	return conclude(mode, found);
}

/**
 * The captured plan for one migrator. Configuration errors are `RolebookConfigurationError`s here,
 * before any connection is touched.
 */
export function planLedgerMigration(options: unknown): LedgerMigrationPlan {
	const plan = captureMigration(options);
	return Object.freeze({
		dialect: plan.dialect,
		compose: Object.freeze({
			advisoryKeys: plan.advisoryKeys,
			inspectPostgres: (query: LedgerMigrationQuery, phase: "inventory" | "fenced") =>
				inspectLayout(query, plan, phase) as Promise<LedgerMigrationValidation>,
		}),
		statements: plan.statements,
		postgres: (query: LedgerMigrationQuery, mode: LedgerMigrationMode) =>
			migratePostgres(query, plan, mode),
		sqlite: (query: LedgerMigrationQuery, mode: LedgerMigrationMode) =>
			migrateSqlite(query, plan, mode),
	});
}
