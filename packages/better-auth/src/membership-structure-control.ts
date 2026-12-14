import type { CapturedBinding } from "./membership-binding-config.js";
import type { CatalogRelationRole, ControlTableRole } from "./membership-catalog.js";
/**
 * Internal (no package export): the physical shape of the 16 hierarchy control tables, as the
 * 1B.2d.2 structure inspection requires it. Pure declarative data: no SQL is run here.
 *
 * Every template is the audited final form of a fresh migration by the supported adapters
 * (`@rolebook/sharing-postgres` and `@rolebook/sharing-sqlite`), pinned from real migrated
 * catalogs: PostgreSQL 18.7 `pg_get_expr` renderings (the deparser's own grouping, casts and
 * literals, compared after removing only the `pg_catalog.` qualifications a shadowed
 * `search_path` adds) and SQLite 3.54.0 stored DDL. Only the captured control prefix and profile
 * literal are substituted. Legacy and upgraded variants (such as the PostgreSQL graph's
 * `control_configuration DEFAULT ''`) are deliberately not recognized.
 */

/** A PostgreSQL column type, by its built-in `pg_catalog` name. */
export type PgColumnType =
	| "text"
	| "uuid"
	| "int2"
	| "int4"
	| "int8"
	| "bool"
	| "timestamptz"
	| "xid8";

/** One PostgreSQL column: exact type, nullability and the accepted normalized default renderings. */
export interface PgColumnShape {
	readonly name: string;
	readonly type: PgColumnType;
	readonly nullable: boolean;
	/** `null`: no default allowed. */
	readonly defaults: readonly string[] | null;
}

/** A named lookup index: its key columns in order, each `[column, descending]`. */
export interface LookupShape {
	readonly name: string;
	readonly columns: readonly (readonly [string, boolean])[];
}

/** An outbound foreign key of an owned table, reported on its child. */
export interface ForeignKeyShape {
	readonly columns: readonly string[];
	/** The referenced relation: a control role, or the owning family's `resource`. */
	readonly target: CatalogRelationRole;
	readonly targetColumns: readonly string[];
	/** `ON DELETE CASCADE` (families) or `RESTRICT` (controls). */
	readonly cascade: boolean;
}

/** A PostgreSQL non-internal trigger. */
export interface PgTriggerShape {
	readonly name: string;
	/** `pg_trigger.tgtype`. */
	readonly type: number;
	readonly functionSchema: string;
	readonly functionName: string;
	/** A DEFERRABLE INITIALLY DEFERRED constraint trigger (`contype` t). */
	readonly constraint: boolean;
	/** `tgattr`, as column names. */
	readonly columns: readonly string[];
}

/** A SQLite permanent trigger: its name and its exact stored SQL. */
export interface SqliteTriggerShape {
	readonly name: string;
	readonly sql: string;
}

/** The shape of one owned (Rolebook-created) table in the inspected dialect. */
export interface OwnedShape {
	readonly primaryKey: readonly string[];
	readonly lookups: readonly LookupShape[];
	readonly foreignKeys: readonly ForeignKeyShape[];
	/** PostgreSQL: columns, owned CHECK renderings and non-internal triggers. */
	readonly postgres: {
		readonly columns: readonly PgColumnShape[];
		readonly checks: readonly string[];
		readonly triggers: readonly PgTriggerShape[];
	} | null;
	/** SQLite: the exact `CREATE TABLE` template and the permanent triggers on the table. */
	readonly sqlite: {
		readonly ddl: string;
		readonly triggers: readonly SqliteTriggerShape[];
	} | null;
}

const NULLABLE = true;

/** A PostgreSQL column; `defaults` lists the accepted normalized renderings. */
export function pgColumn(
	name: string,
	type: PgColumnType,
	nullable = false,
	defaults: readonly string[] | null = null,
): PgColumnShape {
	return { name, type, nullable, defaults };
}
const col = (
	name: string,
	type: PgColumnType,
	nullableOrDefaults?: boolean | readonly string[],
	defaults?: readonly string[],
): PgColumnShape =>
	typeof nullableOrDefaults === "boolean"
		? pgColumn(name, type, nullableOrDefaults, defaults ?? null)
		: pgColumn(name, type, false, nullableOrDefaults ?? null);

/** A PostgreSQL CHECK `length(column) BETWEEN low AND high` rendering. */
const lengthBetween = (column: string, low: number, high: number) =>
	`((char_length(${column}) >= ${low}) AND (char_length(${column}) <= ${high}))`;
const digest = (column: string) => `(${column} ~ '^sha256:[0-9a-f]{64}$'::text)`;

const restrict = (
	columns: readonly string[],
	target: ControlTableRole,
	targetColumns: readonly string[] = columns,
): ForeignKeyShape => ({
	columns,
	target: `control_${target}`,
	targetColumns,
	cascade: false,
});

/** tgtype bits: ROW 1, BEFORE 2, INSERT 4, DELETE 8, UPDATE 16, TRUNCATE 32. */
const BEFORE_DELETE_ROW = 11;
const BEFORE_UPDATE_ROW = 19;
const BEFORE_INSERT_OR_UPDATE_ROW = 23;
const BEFORE_TRUNCATE_STATEMENT = 34;
const AFTER_INSERT_OR_UPDATE_ROW = 21;

const PERMANENT = "rolebook hierarchy barrier, admission and profile rows are permanent";

/**
 * The shapes of the dialect's 16 control tables, keyed by role, for the captured control profile.
 * Never reads a database; the caller orders them.
 */
export function controlSpecs(
	captured: CapturedBinding,
): Readonly<Partial<Record<ControlTableRole, OwnedShape>>> {
	const plan = captured.catalog;
	const c = plan.control.prefix;
	const profileId = plan.control.profileId;
	const schema = plan.control.schema;
	const postgres = plan.dialect === "postgres";

	const pgTrigger = (
		name: string,
		type: number,
		functionSuffix: string,
		constraint = false,
		columns: readonly string[] = [],
	): PgTriggerShape => ({
		name: `${c}${name}`,
		type,
		functionSchema: schema,
		functionName: `${c}${functionSuffix}`,
		constraint,
		columns,
	});
	/** Delete and truncate refusal (and optionally update), all through the refusal function. */
	const permanent = (table: string, update: boolean): PgTriggerShape[] => [
		pgTrigger(`_${table}_refuse_delete`, BEFORE_DELETE_ROW, "_hierarchy_refuse_delete"),
		pgTrigger(`_${table}_refuse_truncate`, BEFORE_TRUNCATE_STATEMENT, "_hierarchy_refuse_delete"),
		...(update
			? [pgTrigger(`_${table}_refuse_update`, BEFORE_UPDATE_ROW, "_hierarchy_refuse_delete")]
			: []),
	];
	const sqliteRefusal = (table: string, name: string, event: string, message: string) => ({
		name: `${c}_${name}`,
		sql: `CREATE TRIGGER "${c}_${name}" BEFORE ${event} ON "${c}_${table}"
BEGIN SELECT RAISE(ABORT, '${message}'); END`,
	});

	const shape = (
		primaryKey: readonly string[],
		foreignKeys: readonly ForeignKeyShape[],
		pg: OwnedShape["postgres"],
		sqlite: OwnedShape["sqlite"],
		lookups: readonly LookupShape[] = [],
	): OwnedShape => ({
		primaryKey,
		lookups,
		foreignKeys,
		postgres: postgres ? pg : null,
		sqlite: postgres ? null : sqlite,
	});

	const shapes: Partial<Record<ControlTableRole, OwnedShape>> = Object.create(null);

	shapes.barrier = shape(
		["tenant_id"],
		[],
		{
			columns: [
				col("tenant_id", "text"),
				col("revision", "int8", ["0"]),
				col("enrollment_lifecycle", "int8", NULLABLE),
			],
			checks: [
				lengthBetween("tenant_id", 1, 128),
				"((enrollment_lifecycle IS NULL) OR (enrollment_lifecycle > 0))",
				"(revision >= 0)",
			],
			triggers: permanent("tenant_writer_barrier", false),
		},
		{
			ddl: `CREATE TABLE "${c}_tenant_writer_barrier" (
  tenant_id TEXT PRIMARY KEY NOT NULL CHECK (typeof(tenant_id) = 'text' AND length(tenant_id) BETWEEN 1 AND 128),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (typeof(revision) = 'integer' AND revision >= 0),
  enrollment_lifecycle INTEGER CHECK (enrollment_lifecycle IS NULL OR (typeof(enrollment_lifecycle) = 'integer' AND enrollment_lifecycle > 0))
) STRICT`,
			triggers: [
				sqliteRefusal(
					"tenant_writer_barrier",
					"tenant_writer_barrier_refuse_delete",
					"DELETE",
					PERMANENT,
				),
			],
		},
	);

	shapes.admission = shape(
		["tenant_id"],
		[restrict(["tenant_id"], "barrier")],
		{
			columns: [
				col("tenant_id", "text"),
				col("state", "text"),
				col("resumes_state", "text", NULLABLE),
				col("lifecycle_generation", "int8"),
				col("authority_epoch", "text"),
				col("protocol_floor", "int4"),
				col("protected_batch_receipt_floor", "int4", ["2"]),
				col("configuration_generation", "text"),
				col("policy_generation", "int8"),
				col("tenant_roles_revision", "int8"),
				col("enrolled_types", "text"),
				col("inheriting_types", "text", ["'[]'::text"]),
				col("bootstrap_type", "text"),
				col("bootstrap_id", "text"),
				col("bootstrap_incarnation", "text"),
				col("membership_revision", "int8", ["0"]),
				col("receipt_digest", "text", NULLABLE),
				col("quarantine_type", "text", NULLABLE),
				col("quarantine_id", "text", NULLABLE),
				col("quarantine_reason", "text", NULLABLE),
				col("policy_store_id", "text", NULLABLE),
				col("policy_control_profile_id", "text", NULLABLE),
				col("policy_active_digest", "text", NULLABLE),
				col("policy_catalog_generation", "int8", NULLABLE),
				col("bootstrap_descriptor_digest", "text", NULLABLE),
				col("receipt_bootstrap_digest", "text", NULLABLE),
				col("last_admitted_lifecycle_generation", "int8", NULLABLE),
				col("last_admitted_receipt_digest", "text", NULLABLE),
			],
			checks: [
				"(((last_admitted_lifecycle_generation IS NULL) AND (last_admitted_receipt_digest IS NULL)) OR ((last_admitted_lifecycle_generation IS NOT NULL) AND (last_admitted_lifecycle_generation >= 1) AND (last_admitted_receipt_digest IS NOT NULL) AND (last_admitted_receipt_digest ~ '^sha256:[0-9a-f]{64}$'::text)))",
				"((bootstrap_descriptor_digest IS NULL) OR (bootstrap_descriptor_digest ~ '^sha256:[0-9a-f]{64}$'::text))",
				lengthBetween("authority_epoch", 1, 128),
				lengthBetween("configuration_generation", 1, 128),
				"((policy_catalog_generation IS NULL) OR (policy_catalog_generation >= 0))",
				"((policy_store_id IS NULL) = (policy_control_profile_id IS NULL))",
				"((quarantine_type IS NULL) = (quarantine_id IS NULL))",
				"((receipt_bootstrap_digest IS NULL) OR (receipt_bootstrap_digest ~ '^sha256:[0-9a-f]{64}$'::text))",
				"((state = 'quarantined'::text) = (quarantine_reason IS NOT NULL))",
				"((state = 'quarantined'::text) = (resumes_state IS NOT NULL))",
				"(lifecycle_generation > 0)",
				"(membership_revision >= 0)",
				"(policy_generation >= 0)",
				"(protected_batch_receipt_floor = ANY (ARRAY[2, 3]))",
				"(protocol_floor >= 1)",
				"(resumes_state = ANY (ARRAY['building'::text, 'active'::text]))",
				"(state = ANY (ARRAY['building'::text, 'active'::text, 'quarantined'::text]))",
				"(tenant_roles_revision >= 0)",
			],
			triggers: [
				pgTrigger(
					"_hierarchy_admission_bootstrap_immutable",
					BEFORE_UPDATE_ROW,
					"_admission_bootstrap_guard",
				),
				pgTrigger(
					"_hierarchy_admission_codec_guard",
					AFTER_INSERT_OR_UPDATE_ROW,
					"_admission_codec_guard",
					true,
					["tenant_id"],
				),
				pgTrigger(
					"_hierarchy_admission_issuer_immutable",
					BEFORE_UPDATE_ROW,
					"_admission_issuer_guard",
				),
				...permanent("hierarchy_admission", false),
			],
		},
		{
			ddl: `CREATE TABLE "${c}_hierarchy_admission" (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES "${c}_tenant_writer_barrier" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('building', 'active', 'quarantined')),
  resumes_state TEXT CHECK (resumes_state IN ('building', 'active')),
  lifecycle_generation INTEGER NOT NULL CHECK (lifecycle_generation > 0),
  authority_epoch TEXT NOT NULL CHECK (length(authority_epoch) BETWEEN 1 AND 128),
  protocol_floor INTEGER NOT NULL CHECK (protocol_floor >= 1),
  protected_batch_receipt_floor INTEGER NOT NULL DEFAULT 2 CHECK (protected_batch_receipt_floor IN (2, 3)),
  configuration_generation TEXT NOT NULL CHECK (length(configuration_generation) BETWEEN 1 AND 128),
  policy_generation INTEGER NOT NULL CHECK (policy_generation >= 0),
  tenant_roles_revision INTEGER NOT NULL CHECK (tenant_roles_revision >= 0),
  enrolled_types TEXT NOT NULL,
  inheriting_types TEXT NOT NULL DEFAULT '[]',
  bootstrap_type TEXT NOT NULL,
  bootstrap_id TEXT NOT NULL,
  bootstrap_incarnation TEXT NOT NULL,
  membership_revision INTEGER NOT NULL DEFAULT 0 CHECK (membership_revision >= 0),
  receipt_digest TEXT,
  last_admitted_lifecycle_generation INTEGER,
  last_admitted_receipt_digest TEXT CHECK ((last_admitted_lifecycle_generation IS NULL AND last_admitted_receipt_digest IS NULL) OR
	(typeof(last_admitted_lifecycle_generation) = 'integer' AND last_admitted_lifecycle_generation >= 1 AND
	typeof(last_admitted_receipt_digest) = 'text' AND length(last_admitted_receipt_digest) = 71 AND length(CAST(last_admitted_receipt_digest AS BLOB)) = 71 AND
	substr(last_admitted_receipt_digest,1,7) = 'sha256:' AND substr(last_admitted_receipt_digest,8) NOT GLOB '*[^0-9a-f]*')),
  quarantine_type TEXT,
  quarantine_id TEXT,
  quarantine_reason TEXT,
  policy_store_id TEXT,
  policy_control_profile_id TEXT,
  policy_active_digest TEXT,
  policy_catalog_generation INTEGER CHECK (policy_catalog_generation IS NULL OR policy_catalog_generation >= 0),
  CHECK ((policy_store_id IS NULL) = (policy_control_profile_id IS NULL)),
  CHECK ((state = 'quarantined') = (resumes_state IS NOT NULL)),
  CHECK ((state = 'quarantined') = (quarantine_reason IS NOT NULL)),
  CHECK ((quarantine_type IS NULL) = (quarantine_id IS NULL))
) STRICT`,
			triggers: [
				{
					name: `${c}_hierarchy_admission_issuer_immutable`,
					sql: `CREATE TRIGGER "${c}_hierarchy_admission_issuer_immutable" BEFORE UPDATE ON "${c}_hierarchy_admission"
WHEN OLD.policy_store_id IS NOT NULL AND (NEW.policy_store_id IS NOT OLD.policy_store_id
  OR NEW.policy_control_profile_id IS NOT OLD.policy_control_profile_id)
BEGIN SELECT RAISE(ABORT, 'rolebook hierarchy admission policy issuer is immutable'); END`,
				},
				sqliteRefusal(
					"hierarchy_admission",
					"hierarchy_admission_refuse_delete",
					"DELETE",
					PERMANENT,
				),
			],
		},
	);

	shapes.hierarchyTenant = shape(
		["tenant_id"],
		[restrict(["tenant_id"], "admission")],
		{
			columns: [col("tenant_id", "text"), col("revision", "int8", ["0"])],
			checks: ["(revision >= 0)"],
			triggers: [],
		},
		{
			ddl: `CREATE TABLE "${c}_hierarchy_tenant" (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES "${c}_hierarchy_admission" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)
) STRICT`,
			triggers: [],
		},
	);

	shapes.link = shape(
		["tenant_id", "resource_type", "resource_id"],
		[
			restrict(["tenant_id", "parent_type", "parent_id"], "link", [
				"tenant_id",
				"resource_type",
				"resource_id",
			]),
			restrict(["tenant_id"], "hierarchyTenant"),
		],
		{
			columns: [
				col("tenant_id", "text"),
				col("resource_type", "text"),
				col("resource_id", "text"),
				col("parent_type", "text", NULLABLE),
				col("parent_id", "text", NULLABLE),
				col("subtree_height", "int2", ["0"]),
				col("link_revision", "int8"),
			],
			checks: [
				lengthBetween("resource_id", 1, 128),
				lengthBetween("resource_type", 1, 128),
				"((parent_type IS NULL) = (parent_id IS NULL))",
				"((parent_type IS NULL) OR (parent_type <> resource_type) OR (parent_id <> resource_id))",
				"((subtree_height >= 0) AND (subtree_height <= 16))",
				"(link_revision > 0)",
			],
			triggers: [],
		},
		{
			ddl: `CREATE TABLE "${c}_hierarchy_link" (
  tenant_id TEXT NOT NULL REFERENCES "${c}_hierarchy_tenant" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  resource_type TEXT NOT NULL CHECK (length(resource_type) BETWEEN 1 AND 128),
  resource_id TEXT NOT NULL CHECK (length(resource_id) BETWEEN 1 AND 128),
  parent_type TEXT,
  parent_id TEXT,
  subtree_height INTEGER NOT NULL DEFAULT 0 CHECK (subtree_height BETWEEN 0 AND 16),
  link_revision INTEGER NOT NULL CHECK (link_revision > 0),
  PRIMARY KEY (tenant_id, resource_type, resource_id),
  CHECK ((parent_type IS NULL) = (parent_id IS NULL)),
  CHECK (parent_type IS NULL OR parent_type <> resource_type OR parent_id <> resource_id),
  FOREIGN KEY (tenant_id, parent_type, parent_id) REFERENCES "${c}_hierarchy_link" (tenant_id, resource_type, resource_id) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT`,
			triggers: [],
		},
		[
			{
				name: `${c}_hierarchy_link_children_idx`,
				columns: [
					["tenant_id", false],
					["parent_type", false],
					["parent_id", false],
					["subtree_height", true],
				],
			},
			{
				name: `${c}_hierarchy_link_type_idx`,
				columns: [
					["resource_type", false],
					["tenant_id", false],
				],
			},
		],
	);

	shapes.authoritySemantics = shape(
		["tenant_id", "lifecycle_generation"],
		[],
		{
			columns: [
				col("tenant_id", "text"),
				col("lifecycle_generation", "int8"),
				col("receipt_digest", "text"),
				col("receipt_preimage_json", "text"),
				col("authority_epoch", "text"),
				col("bootstrap_descriptor_digest", "text"),
				col("semantics_digest", "text"),
				col("semantics_json", "text"),
				col("created_at", "timestamptz"),
			],
			checks: [],
			triggers: [],
		},
		{
			ddl: `CREATE TABLE "${c}_hierarchy_authority_semantics_v1" (
tenant_id text NOT NULL,
lifecycle_generation integer NOT NULL,
receipt_digest text NOT NULL,
receipt_preimage_json text NOT NULL,
authority_epoch text NOT NULL,
bootstrap_descriptor_digest text NOT NULL,
semantics_digest text NOT NULL,
semantics_json text NOT NULL,
created_at text NOT NULL, PRIMARY KEY (tenant_id,lifecycle_generation)) STRICT`,
			triggers: [],
		},
	);

	shapes.inventory = shape(
		["tenant_id"],
		[restrict(["tenant_id"], "admission")],
		{
			columns: [
				col("tenant_id", "text"),
				col("lifecycle_generation", "int8"),
				col("policy_generation", "int8"),
				col("tenant_roles_revision", "int8"),
				col("configuration_generation", "text"),
				col("scope_digest", "text"),
				col("relation_index", "int4"),
				col("cursor_resource_id", "text", NULLABLE),
				col("cursor_subject_type", "text", NULLABLE),
				col("cursor_subject_id", "text", NULLABLE),
				col("rows_scanned", "int8"),
				col("complete", "bool"),
			],
			checks: [
				"(((cursor_resource_id IS NULL) = (cursor_subject_type IS NULL)) AND ((cursor_subject_type IS NULL) = (cursor_subject_id IS NULL)))",
				"(lifecycle_generation > 0)",
				"(policy_generation >= 0)",
				"(relation_index >= 0)",
				"(rows_scanned >= 0)",
				"(tenant_roles_revision >= 0)",
			],
			triggers: [],
		},
		{
			ddl: `CREATE TABLE "${c}_hierarchy_inventory" (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES "${c}_hierarchy_admission" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  lifecycle_generation INTEGER NOT NULL CHECK (lifecycle_generation > 0),
  policy_generation INTEGER NOT NULL CHECK (policy_generation >= 0),
  tenant_roles_revision INTEGER NOT NULL CHECK (tenant_roles_revision >= 0),
  configuration_generation TEXT NOT NULL,
  scope_digest TEXT NOT NULL,
  relation_index INTEGER NOT NULL CHECK (relation_index >= 0),
  cursor_resource_id TEXT,
  cursor_subject_type TEXT,
  cursor_subject_id TEXT,
  rows_scanned INTEGER NOT NULL CHECK (rows_scanned >= 0),
  complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
  CHECK ((cursor_resource_id IS NULL) = (cursor_subject_type IS NULL) AND (cursor_subject_type IS NULL) = (cursor_subject_id IS NULL))
) STRICT`,
			triggers: [],
		},
	);

	shapes.principalGeneration = shape(
		["tenant_id", "subject_type", "subject_id"],
		[],
		{
			columns: [
				col("tenant_id", "text"),
				col("subject_type", "text"),
				col("subject_id", "text"),
				col("generation", "int8", ["0"]),
			],
			checks: ["(generation >= 0)"],
			triggers: [],
		},
		{
			ddl: `CREATE TABLE "${c}_principal_generation" (
  tenant_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  PRIMARY KEY (tenant_id, subject_type, subject_id)
) STRICT`,
			triggers: [],
		},
	);

	shapes.descriptorProfile = shape(
		["sharing_table_prefix"],
		[],
		{
			columns: [
				col("sharing_table_prefix", "text"),
				col("resource_type", "text"),
				col("descriptor_binding", "text"),
				col("resource_schema", "text"),
				col("sharing_schema", "text"),
				col("profile_id", "text"),
			],
			checks: [],
			triggers: permanent("descriptor_profile", true),
		},
		{
			ddl: `CREATE TABLE "${c}_descriptor_profile" (
  sharing_table_prefix TEXT PRIMARY KEY NOT NULL,
  resource_type TEXT NOT NULL,
  descriptor_binding TEXT NOT NULL,
  profile_id TEXT NOT NULL
) STRICT`,
			triggers: [
				{
					name: `${c}_descriptor_profile_refuse_adoption`,
					sql: `CREATE TRIGGER "${c}_descriptor_profile_refuse_adoption" BEFORE INSERT ON "${c}_descriptor_profile"
WHEN EXISTS (SELECT 1 FROM "${c}_hierarchy_admission")
  AND NOT EXISTS (SELECT 1 FROM "${c}_descriptor_profile" WHERE sharing_table_prefix = NEW.sharing_table_prefix)
BEGIN SELECT RAISE(ABORT, 'rolebook sharing descriptor cannot be adopted into a hierarchy control profile that already has admitted tenants'); END`,
				},
				sqliteRefusal(
					"descriptor_profile",
					"descriptor_profile_refuse_delete",
					"DELETE",
					PERMANENT,
				),
				{
					name: `${c}_descriptor_profile_refuse_rebind`,
					sql: `CREATE TRIGGER "${c}_descriptor_profile_refuse_rebind" BEFORE INSERT ON "${c}_descriptor_profile"
WHEN EXISTS (SELECT 1 FROM "rolebook_descriptor_hierarchy_binding" b WHERE b.sharing_table_prefix = NEW.sharing_table_prefix AND b.profile_id <> NEW.profile_id)
BEGIN SELECT RAISE(ABORT, 'rolebook sharing descriptor is already bound to another hierarchy control profile'); END`,
				},
				sqliteRefusal(
					"descriptor_profile",
					"descriptor_profile_refuse_update",
					"UPDATE",
					"rolebook hierarchy profile bindings are immutable",
				),
			],
		},
	);

	shapes.policyIssuer = shape(
		["control_profile_id"],
		[],
		{
			columns: [col("control_profile_id", "text"), col("policy_store_id", "text")],
			checks: [],
			triggers: permanent("policy_issuer", true),
		},
		{
			ddl: `CREATE TABLE "${c}_policy_issuer" (
  control_profile_id TEXT PRIMARY KEY NOT NULL,
  policy_store_id TEXT NOT NULL
) STRICT`,
			triggers: [
				sqliteRefusal("policy_issuer", "policy_issuer_refuse_delete", "DELETE", PERMANENT),
				sqliteRefusal(
					"policy_issuer",
					"policy_issuer_refuse_update",
					"UPDATE",
					"rolebook hierarchy profile bindings are immutable",
				),
			],
		},
	);

	if (postgres)
		shapes.tenantKeyCodec = shape(
			["profile_id"],
			[],
			{
				columns: [
					col("profile_id", "text"),
					col("state", "text"),
					col("codec", "text", NULLABLE),
					col("version", "int4"),
				],
				checks: [
					"((state = 'bound'::text) = (codec IS NOT NULL))",
					"(codec = ANY (ARRAY['text'::text, 'uuid'::text]))",
					`(profile_id = ${pgText(profileId)}::text)`,
					"(state = ANY (ARRAY['unbound'::text, 'bound'::text, 'repair_required'::text]))",
					"(version = 1)",
				],
				triggers: [
					...permanent("tenant_key_codec", false),
					pgTrigger(
						"_tenant_key_codec_transition",
						BEFORE_INSERT_OR_UPDATE_ROW,
						"_tenant_key_codec_guard",
					),
				],
			},
			null,
		);
	else
		shapes.admissionBootstrap = shape(["tenant_id"], [restrict(["tenant_id"], "admission")], null, {
			ddl: `CREATE TABLE "${c}_admission_bootstrap" (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES "${c}_hierarchy_admission" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  bootstrap_descriptor_digest TEXT NOT NULL CHECK (length(bootstrap_descriptor_digest) = 71 AND bootstrap_descriptor_digest GLOB 'sha256:*'),
  receipt_bootstrap_digest TEXT CHECK (receipt_bootstrap_digest IS NULL OR (length(receipt_bootstrap_digest) = 71 AND receipt_bootstrap_digest GLOB 'sha256:*'))
) STRICT`,
			triggers: [
				{
					name: `${c}_admission_bootstrap_bind`,
					sql: `CREATE TRIGGER "${c}_admission_bootstrap_bind" BEFORE INSERT ON "${c}_admission_bootstrap"
BEGIN
  SELECT RAISE(ABORT,'rolebook hierarchy admission bootstrap descriptor is immutable') WHERE EXISTS (SELECT 1 FROM "${c}_admission_bootstrap" WHERE tenant_id=NEW.tenant_id AND bootstrap_descriptor_digest <> NEW.bootstrap_descriptor_digest);
  UPDATE "${c}_hierarchy_admission" SET last_admitted_receipt_digest=NULL,last_admitted_lifecycle_generation=NULL WHERE tenant_id=NEW.tenant_id AND NOT EXISTS (SELECT 1 FROM "${c}_admission_bootstrap" WHERE tenant_id=NEW.tenant_id);
END`,
				},
				{
					name: `${c}_admission_bootstrap_digest_immutable`,
					sql: `CREATE TRIGGER "${c}_admission_bootstrap_digest_immutable" BEFORE UPDATE ON "${c}_admission_bootstrap"
WHEN NEW.bootstrap_descriptor_digest IS NOT OLD.bootstrap_descriptor_digest OR NEW.tenant_id IS NOT OLD.tenant_id
BEGIN SELECT RAISE(ABORT, 'rolebook hierarchy admission bootstrap descriptor is immutable'); END`,
				},
				sqliteRefusal(
					"admission_bootstrap",
					"admission_bootstrap_refuse_delete",
					"DELETE",
					PERMANENT,
				),
			],
		});

	shapes.controlReceipt = shape(
		["tenant_id", "idempotency_key"],
		[restrict(["tenant_id"], "admission")],
		{
			columns: [
				col("tenant_id", "text"),
				col("idempotency_key", "text"),
				col("operation", "text"),
				col("actor_digest", "text"),
				col("request_digest", "text"),
				col("authority_epoch", "text"),
				col("lifecycle_generation", "int8"),
				col("result_kind", "text"),
				col("result_digest", "text"),
				col("created_at", "timestamptz"),
			],
			checks: [
				"(((operation = 'enroll'::text) AND (result_kind = 'enrolled'::text)) OR ((operation = 'adopt'::text) AND (result_kind = 'adopted'::text)) OR ((operation = 'activate'::text) AND (result_kind = 'activated'::text)) OR ((operation = 'release'::text) AND (result_kind = ANY (ARRAY['released_active'::text, 'released_building'::text]))))",
				lengthBetween("authority_epoch", 1, 128),
				lengthBetween("idempotency_key", 1, 128),
				digest("actor_digest"),
				"(lifecycle_generation > 0)",
				"(operation = ANY (ARRAY['enroll'::text, 'activate'::text, 'release'::text, 'adopt'::text]))",
				digest("request_digest"),
				digest("result_digest"),
				"(result_kind = ANY (ARRAY['enrolled'::text, 'activated'::text, 'released_active'::text, 'released_building'::text, 'adopted'::text]))",
			],
			triggers: [
				pgTrigger(
					"_control_receipt_refuse_update",
					BEFORE_UPDATE_ROW,
					"_control_receipt_immutable",
				),
			],
		},
		{
			ddl: `CREATE TABLE "${c}_control_receipt" (
  tenant_id TEXT NOT NULL REFERENCES "${c}_hierarchy_admission" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  operation TEXT NOT NULL CHECK (operation IN ('enroll', 'activate', 'release', 'adopt')),
  actor_digest TEXT NOT NULL CHECK (length(actor_digest) = 71 AND substr(actor_digest, 1, 7) = 'sha256:' AND substr(actor_digest, 8) NOT GLOB '*[^0-9a-f]*'),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 71 AND substr(request_digest, 1, 7) = 'sha256:' AND substr(request_digest, 8) NOT GLOB '*[^0-9a-f]*'),
  authority_epoch TEXT NOT NULL CHECK (length(authority_epoch) BETWEEN 1 AND 128),
  lifecycle_generation INTEGER NOT NULL CHECK (lifecycle_generation > 0),
  result_kind TEXT NOT NULL CHECK (result_kind IN ('enrolled', 'activated', 'released_active', 'released_building', 'adopted')),
  result_digest TEXT NOT NULL CHECK (length(result_digest) = 71 AND substr(result_digest, 1, 7) = 'sha256:' AND substr(result_digest, 8) NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL CHECK (length(created_at) BETWEEN 20 AND 32),
  PRIMARY KEY (tenant_id, idempotency_key),
  CHECK (
    (operation = 'enroll' AND result_kind = 'enrolled')
    OR (operation = 'adopt' AND result_kind = 'adopted')
    OR (operation = 'activate' AND result_kind = 'activated')
    OR (operation = 'release' AND result_kind IN ('released_active', 'released_building'))
  )
) STRICT`,
			triggers: [
				sqliteRefusal(
					"control_receipt",
					"control_receipt_refuse_update",
					"UPDATE",
					"rolebook control receipts are immutable",
				),
			],
		},
	);

	shapes.verifierProgress = shape(
		["tenant_id"],
		[restrict(["tenant_id"], "admission")],
		{
			columns: [
				col("tenant_id", "text"),
				col("authority_epoch", "text"),
				col("lifecycle_generation", "int8"),
				col("pass", "int4"),
				col("cursor_resource_type", "text", NULLABLE),
				col("cursor_resource_id", "text", NULLABLE),
				col("changed_in_pass", "bool"),
				col("h_revision", "int8"),
				col("clean", "bool"),
			],
			checks: [
				"((NOT clean) OR ((cursor_resource_type IS NULL) AND (NOT changed_in_pass)))",
				lengthBetween("authority_epoch", 1, 128),
				"((cursor_resource_type IS NULL) = (cursor_resource_id IS NULL))",
				"((pass >= 1) AND (pass <= 17))",
				"(h_revision > 0)",
				"(lifecycle_generation > 0)",
			],
			triggers: [],
		},
		{
			ddl: `CREATE TABLE "${c}_hierarchy_verifier_progress" (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES "${c}_hierarchy_admission" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  authority_epoch TEXT NOT NULL CHECK (length(authority_epoch) BETWEEN 1 AND 128),
  lifecycle_generation INTEGER NOT NULL CHECK (lifecycle_generation > 0),
  pass INTEGER NOT NULL CHECK (pass BETWEEN 1 AND 17),
  cursor_resource_type TEXT,
  cursor_resource_id TEXT,
  changed_in_pass INTEGER NOT NULL CHECK (changed_in_pass IN (0, 1)),
  h_revision INTEGER NOT NULL CHECK (h_revision > 0),
  clean INTEGER NOT NULL CHECK (clean IN (0, 1)),
  CHECK ((cursor_resource_type IS NULL) = (cursor_resource_id IS NULL)),
  CHECK (clean = 0 OR (cursor_resource_type IS NULL AND changed_in_pass = 0))
) STRICT`,
			triggers: [],
		},
	);

	shapes.groupGraph = shape(
		["tenant_id"],
		[],
		{
			columns: [
				col("tenant_id", "text"),
				col("profile_id", "text"),
				col("team_type", "text"),
				col("state", "text"),
				col("lifecycle_generation", "int8"),
				col("lock_token", "int8"),
				col("structural_allocator", "int8"),
				col("bootstrap_descriptor", "text"),
				col("bootstrap_type", "text"),
				col("bootstrap_id", "text"),
				col("bootstrap_incarnation", "text"),
				col("policy_store_id", "text"),
				col("control_binding_id", "text"),
				col("normal_binding_id", "text"),
				col("control_configuration", "text"),
				col("identity_stability", "text"),
			],
			checks: [
				"((char_length(bootstrap_descriptor) = 71) AND (bootstrap_descriptor ~~ 'sha256:%'::text))",
				lengthBetween("bootstrap_id", 1, 128),
				lengthBetween("bootstrap_incarnation", 1, 128),
				lengthBetween("bootstrap_type", 1, 128),
				lengthBetween("control_binding_id", 1, 128),
				"((char_length(control_configuration) = 71) AND (control_configuration ~~ 'sha256:%'::text))",
				lengthBetween("normal_binding_id", 1, 128),
				lengthBetween("policy_store_id", 1, 256),
				lengthBetween("team_type", 1, 128),
				lengthBetween("tenant_id", 1, 128),
				"(identity_stability = ANY (ARRAY['registry_incarnation'::text, 'ids_never_reused'::text]))",
				"(lifecycle_generation >= 0)",
				"(lock_token > 0)",
				`(profile_id = ${pgText(profileId)}::text)`,
				"(state = ANY (ARRAY['active'::text, 'quarantined'::text]))",
				"(structural_allocator >= 0)",
			],
			triggers: [],
		},
		{
			ddl: `CREATE TABLE "${c}_group_graph" (
  tenant_id TEXT PRIMARY KEY NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  profile_id TEXT NOT NULL CHECK (profile_id = ${sqliteText(profileId)}),
  team_type TEXT NOT NULL CHECK (length(team_type) BETWEEN 1 AND 128),
  state TEXT NOT NULL CHECK (state IN ('active', 'quarantined')),
  lifecycle_generation TEXT NOT NULL CHECK (length(lifecycle_generation) BETWEEN 1 AND 19),
  lock_token TEXT NOT NULL CHECK (length(lock_token) BETWEEN 1 AND 19),
  structural_allocator TEXT NOT NULL CHECK (length(structural_allocator) BETWEEN 1 AND 19),
  bootstrap_descriptor TEXT NOT NULL CHECK (length(bootstrap_descriptor) = 71 AND substr(bootstrap_descriptor, 1, 7) = 'sha256:'),
  bootstrap_type TEXT NOT NULL CHECK (length(bootstrap_type) BETWEEN 1 AND 128),
  bootstrap_id TEXT NOT NULL CHECK (length(bootstrap_id) BETWEEN 1 AND 128),
  bootstrap_incarnation TEXT NOT NULL CHECK (length(bootstrap_incarnation) BETWEEN 1 AND 128),
  policy_store_id TEXT NOT NULL CHECK (length(policy_store_id) BETWEEN 1 AND 256),
  control_binding_id TEXT NOT NULL CHECK (length(control_binding_id) BETWEEN 1 AND 128),
  normal_binding_id TEXT NOT NULL CHECK (length(normal_binding_id) BETWEEN 1 AND 128),
  control_configuration TEXT NOT NULL CHECK (length(control_configuration) = 71 AND substr(control_configuration, 1, 7) = 'sha256:'),
  identity_stability TEXT NOT NULL CHECK (identity_stability IN ('registry_incarnation', 'ids_never_reused'))
) STRICT`,
			triggers: [],
		},
	);

	shapes.groupNode = shape(
		["tenant_id", "group_type", "group_id"],
		[restrict(["tenant_id"], "groupGraph")],
		{
			columns: [
				col("tenant_id", "text"),
				col("group_type", "text"),
				col("group_id", "text"),
				col("down", "int4"),
				col("parent_set_revision", "int8"),
				col("registry_incarnation", "text", NULLABLE),
			],
			checks: [
				lengthBetween("group_id", 1, 128),
				lengthBetween("group_type", 1, 128),
				"((registry_incarnation IS NULL) OR ((char_length(registry_incarnation) >= 1) AND (char_length(registry_incarnation) <= 128)))",
				"(parent_set_revision > 0)",
			],
			triggers: [],
		},
		{
			ddl: `CREATE TABLE "${c}_group_node" (
  tenant_id TEXT NOT NULL REFERENCES "${c}_group_graph" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  group_type TEXT NOT NULL CHECK (length(group_type) BETWEEN 1 AND 128),
  group_id TEXT NOT NULL CHECK (length(group_id) BETWEEN 1 AND 128),
  down INTEGER NOT NULL,
  parent_set_revision TEXT NOT NULL CHECK (length(parent_set_revision) BETWEEN 1 AND 19),
  registry_incarnation TEXT CHECK (registry_incarnation IS NULL OR length(registry_incarnation) BETWEEN 1 AND 128),
  PRIMARY KEY (tenant_id, group_type, group_id)
) STRICT`,
			triggers: [],
		},
	);

	const nodeKey = ["tenant_id", "group_type", "group_id"];
	shapes.groupEdge = shape(
		["tenant_id", "child_type", "child_id", "parent_type", "parent_id"],
		[
			restrict(["tenant_id", "child_type", "child_id"], "groupNode", nodeKey),
			restrict(["tenant_id", "parent_type", "parent_id"], "groupNode", nodeKey),
		],
		{
			columns: [
				col("tenant_id", "text"),
				col("child_type", "text"),
				col("child_id", "text"),
				col("parent_type", "text"),
				col("parent_id", "text"),
				col("child_down", "int4"),
			],
			checks: [
				lengthBetween("child_id", 1, 128),
				lengthBetween("child_type", 1, 128),
				lengthBetween("parent_id", 1, 128),
				lengthBetween("parent_type", 1, 128),
			],
			triggers: [],
		},
		{
			ddl: `CREATE TABLE "${c}_group_edge" (
  tenant_id TEXT NOT NULL,
  child_type TEXT NOT NULL CHECK (length(child_type) BETWEEN 1 AND 128),
  child_id TEXT NOT NULL CHECK (length(child_id) BETWEEN 1 AND 128),
  parent_type TEXT NOT NULL CHECK (length(parent_type) BETWEEN 1 AND 128),
  parent_id TEXT NOT NULL CHECK (length(parent_id) BETWEEN 1 AND 128),
  child_down INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, child_type, child_id, parent_type, parent_id),
  FOREIGN KEY (tenant_id, child_type, child_id) REFERENCES "${c}_group_node" (tenant_id, group_type, group_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY (tenant_id, parent_type, parent_id) REFERENCES "${c}_group_node" (tenant_id, group_type, group_id) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT`,
			triggers: [],
		},
		[
			{
				name: `${c}_group_edge_high`,
				columns: [
					["tenant_id", false],
					["parent_type", false],
					["parent_id", false],
					["child_down", true],
					["child_type", false],
					["child_id", false],
				],
			},
		],
	);

	shapes.groupRepair = shape(
		["tenant_id"],
		[restrict(["tenant_id"], "groupGraph")],
		{
			columns: [
				col("tenant_id", "text"),
				col("lifecycle_generation", "int8"),
				col("structural_allocator", "int8"),
				col("phase", "text"),
				col("pass", "int4"),
				col("cursor_json", "text", NULLABLE),
				col("finding_json", "text", NULLABLE),
			],
			checks: [
				"((cursor_json IS NULL) OR ((char_length(cursor_json) >= 2) AND (char_length(cursor_json) <= 2048)))",
				"((pass >= 0) AND (pass <= 5))",
				"((phase = 'failed'::text) = (finding_json IS NOT NULL))",
				"(lifecycle_generation >= 0)",
				"(phase = ANY (ARRAY['reset_nodes'::text, 'reset_edges'::text, 'pass_nodes'::text, 'pass_edges'::text, 'verify_nodes'::text, 'verify_edges'::text, 'complete'::text, 'failed'::text]))",
				"(structural_allocator >= 0)",
			],
			triggers: [],
		},
		{
			ddl: `CREATE TABLE "${c}_group_repair" (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES "${c}_group_graph" (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  lifecycle_generation TEXT NOT NULL CHECK (length(lifecycle_generation) BETWEEN 1 AND 19),
  structural_allocator TEXT NOT NULL CHECK (length(structural_allocator) BETWEEN 1 AND 19),
  phase TEXT NOT NULL CHECK (phase IN ('reset_nodes', 'reset_edges', 'pass_nodes', 'pass_edges', 'verify_nodes', 'verify_edges', 'complete', 'failed')),
  pass INTEGER NOT NULL CHECK (pass BETWEEN 0 AND 5),
  cursor_json TEXT,
  finding_json TEXT,
  CHECK ((phase = 'failed') = (finding_json IS NOT NULL))
) STRICT`,
			triggers: [],
		},
	);

	return shapes;
}

/** A PostgreSQL string literal as `pg_get_expr` renders one (quotes doubled). */
export function pgText(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/** A SQLite string literal (quotes doubled). */
export function sqliteText(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}
