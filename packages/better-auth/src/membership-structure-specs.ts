import type { CapturedBinding } from "./membership-binding-config.js";
import type {
	CatalogRelation,
	CatalogRelationRole,
	ControlTableRole,
	PlannedFamily,
} from "./membership-catalog.js";
/**
 * Internal (no package export): the declarative specification of the 1B.2d.2 structure
 * inspection. Pure: it assembles, from the captured catalog plan alone, one spec per planned
 * Sharing catalog relation (`9 * N + 18` of them) in the inspection's one deterministic total
 * order, independent of the caller's option order, database collation or locale:
 *
 * 1. `sharing_descriptor_binding`, `control_descriptorProfile`, then `access_delivery_origin`
 *    (PostgreSQL) or `descriptor_hierarchy_binding` (SQLite);
 * 2. the remaining 15 control tables in the catalog's control order;
 * 3. each captured family in code-unit order of its key (`familyIndex` 0 .. N - 1): its resource,
 *    then owner, member, invitation, audit, idempotency, lifecycle, revisionFloor, importReceipt.
 *
 * Locks (PostgreSQL) and refusal attribution both follow this order.
 */
import { invalid } from "./membership-evidence.js";
import {
	type ForeignKeyShape,
	type LookupShape,
	type OwnedShape,
	type PgColumnShape,
	type PgColumnType,
	type PgTriggerShape,
	type SqliteTriggerShape,
	controlSpecs,
	pgColumn,
} from "./membership-structure-control.js";
import { type SqliteColumnSpec, sqliteTemplateColumns } from "./membership-structure-sqlite-ddl.js";
import { quote } from "./tables.js";

/** The planned relations the structure inspection covers: no source or ledger table. */
export type StructureRelationRole = Exclude<
	CatalogRelationRole,
	"source_user" | "source_membership" | "ledger_deployment" | "ledger_families" | "ledger_bindings"
>;

export type StructureRefusal =
	| "relation_missing"
	| "relation_incompatible"
	| "resolution_mismatch"
	| "privilege_missing"
	| "column_mismatch"
	| "collation_mismatch"
	| "default_mismatch"
	| "primary_key_mismatch"
	| "resource_key_mismatch"
	| "index_mismatch"
	| "foreign_key_mismatch"
	| "check_mismatch"
	| "trigger_mismatch";

/**
 * Whether every planned Sharing catalog relation has the required physical structure, as seen in
 * this inspection's own transaction. Never a capability or a readiness flag; it carries no
 * catalog name, value, OID or database text. `familyIndex`: the zero-based index of the family in
 * the captured, sorted catalog families for a resource or Sharing table, else `null`.
 */
export type StructureInspection =
	| { readonly structureMatches: true }
	| {
			readonly structureMatches: false;
			readonly relation: StructureRelationRole;
			readonly familyIndex: number | null;
			readonly reason: StructureRefusal;
	  };

/** One relation verified under the composing transaction, for a later phase in that transaction. */
export interface VerifiedRelation {
	readonly relation: StructureRelationRole;
	readonly familyIndex: number | null;
	readonly schema: string;
	readonly name: string;
	readonly sql: string;
	/** PostgreSQL: the verified, locked relation OID. SQLite: `null`. */
	readonly oid: string | null;
}

/** A composed phase's answer: the verified relations, or the structural refusal. */
export type ComposedStructureInspection =
	| { readonly structureMatches: true; readonly verified: readonly VerifiedRelation[] }
	| Extract<StructureInspection, { readonly structureMatches: false }>;

/** A foreign key with its referenced relation resolved to that relation's spec ordinal. */
export interface ResolvedForeignKey extends Omit<ForeignKeyShape, "target"> {
	readonly target: number;
}

/** The application resource of one family: mapped columns only, never its other fields. */
export interface ResourceShape {
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly versionColumn: string;
	readonly revisionColumn: string;
	/** PostgreSQL: the planned native tenant and ID types. SQLite: `null` (TEXT). */
	readonly tenantType: PgColumnType | null;
	readonly idType: PgColumnType | null;
	/** The adapter's canonical key name, `<prefix>_rolebook_owner_resource_key`. */
	readonly reservedKey: string;
	/** SQLite: the two permanent family triggers on the resource. */
	readonly triggers: readonly SqliteTriggerShape[];
}

/** One planned relation and what the inspection requires of it. */
export interface StructureSpec {
	readonly ordinal: number;
	readonly relation: StructureRelationRole;
	readonly familyIndex: number | null;
	readonly schema: string;
	readonly name: string;
	/** The quoted qualified name (PostgreSQL) or quoted `main` name (SQLite). */
	readonly sql: string;
	/** PostgreSQL: the quoted bare name a Sharing consumer resolves through `search_path`. */
	readonly bare: string | null;
	/**
	 * Owned tables: the exact shape. `null` for a resource. On SQLite, `sqlite.columns` holds the
	 * `PRAGMA table_xinfo` columns derived once from the audited template when the plan is built.
	 */
	readonly owned:
		| (Omit<OwnedShape, "foreignKeys" | "sqlite"> & {
				readonly foreignKeys: readonly ResolvedForeignKey[];
				readonly sqlite:
					| (NonNullable<OwnedShape["sqlite"]> & { readonly columns: readonly SqliteColumnSpec[] })
					| null;
		  })
		| null;
	/** Resources: the mapped columns and key. `null` for an owned table. */
	readonly resource: ResourceShape | null;
}

/** The order of the first three relations; the controls follow in catalog order. */
const SHARED_FIRST: readonly StructureRelationRole[] = [
	"sharing_descriptor_binding",
	"control_descriptorProfile",
];
/** The family tables in inspection order, after the resource. */
const FAMILY_ORDER = [
	"owner",
	"member",
	"invitation",
	"audit",
	"idempotency",
	"lifecycle",
	"revisionFloor",
	"importReceipt",
] as const;
type FamilyTableRole = (typeof FAMILY_ORDER)[number];

const NULLABLE = true;

/** A family's Sharing table shapes, for one dialect. */
function familyShapes(
	family: PlannedFamily,
	postgres: boolean,
): Readonly<Record<FamilyTableRole, OwnedShape>> {
	const s = family.storage.sharingTablePrefix;
	const r = family.resource.name;
	const tc = family.storage.tenantColumn;
	const ic = family.storage.idColumn;
	const T = (family.storage.tenantSqlType ?? "text") as PgColumnType;
	const R = (family.storage.resourceSqlType ?? "text") as PgColumnType;
	const col = (
		name: string,
		type: PgColumnType,
		nullable = false,
		defaults: string[] | null = null,
	) => pgColumn(name, type, nullable, defaults);
	const K = [col("tenant_id", T), col("resource_id", R)];
	const resourceKey: ForeignKeyShape = {
		columns: ["tenant_id", "resource_id"],
		target: "resource",
		targetColumns: [tc, ic],
		cascade: true,
	};
	const sqliteKey = (table: string) =>
		`CONSTRAINT "${s}_rolebook_${table}_resource_fk" FOREIGN KEY (tenant_id, resource_id) REFERENCES "${r}" ("${tc}", "${ic}") ON DELETE CASCADE ON UPDATE CASCADE`;
	const shape = (
		primaryKey: readonly string[],
		foreignKeys: readonly ForeignKeyShape[],
		columns: readonly PgColumnShape[],
		ddl: string,
		lookups: readonly LookupShape[] = [],
		checks: readonly string[] = [],
	): OwnedShape => ({
		primaryKey,
		lookups,
		foreignKeys,
		postgres: postgres ? { columns, checks, triggers: [] } : null,
		sqlite: postgres ? null : { ddl, triggers: [] },
	});
	const lookup = (
		suffix: string,
		columns: readonly (readonly [string, boolean])[],
	): LookupShape => ({
		name: `${s}${suffix}`,
		columns,
	});
	const subject = (table: string) =>
		lookup(`_rolebook_${table}_subject_idx`, [
			["tenant_id", false],
			["subject_type", false],
			["subject_id", false],
			["resource_id", false],
		]);

	return {
		owner: shape(
			["tenant_id", "resource_id"],
			[resourceKey],
			[
				...K,
				col("subject_type", "text"),
				col("subject_id", "text"),
				col("created_at", "timestamptz"),
				col("created_by_type", "text"),
				col("created_by_id", "text"),
				col("incarnation_id", "text", false, ["(gen_random_uuid())::text"]),
			],
			`CREATE TABLE "${s}_rolebook_owner" (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  incarnation_id TEXT,
  PRIMARY KEY (tenant_id, resource_id),
  ${sqliteKey("owner")}
) STRICT`,
			[subject("owner")],
		),
		member: shape(
			["tenant_id", "resource_id", "subject_type", "subject_id"],
			[resourceKey],
			[
				...K,
				col("subject_type", "text"),
				col("subject_id", "text"),
				col("role", "text"),
				col("created_at", "timestamptz"),
				col("created_by_type", "text"),
				col("created_by_id", "text"),
				col("expires_at", "timestamptz", NULLABLE),
			],
			`CREATE TABLE "${s}_rolebook_member" (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id),
  ${sqliteKey("member")}
) STRICT`,
			[subject("member")],
		),
		invitation: shape(
			["tenant_id", "resource_id", "invitation_id"],
			[resourceKey],
			[
				...K,
				col("invitation_id", "text"),
				col("recipient_subject_type", "text", NULLABLE),
				col("recipient_subject_id", "text", NULLABLE),
				col("recipient_email", "text", NULLABLE),
				col("role", "text"),
				col("token_digest", "text"),
				col("expires_at", "timestamptz"),
				col("created_at", "timestamptz"),
				col("created_by_type", "text"),
				col("created_by_id", "text"),
				col("consumed_at", "timestamptz", NULLABLE),
				col("consumed_by_type", "text", NULLABLE),
				col("consumed_by_id", "text", NULLABLE),
				col("revoked_at", "timestamptz", NULLABLE),
				col("revoked_by_type", "text", NULLABLE),
				col("revoked_by_id", "text", NULLABLE),
				col("membership_expires_at", "timestamptz", NULLABLE),
			],
			`CREATE TABLE "${s}_rolebook_invitation" (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  invitation_id TEXT NOT NULL,
  recipient_subject_type TEXT,
  recipient_subject_id TEXT,
  recipient_email TEXT,
  role TEXT NOT NULL,
  token_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  consumed_at INTEGER,
  consumed_by_type TEXT,
  consumed_by_id TEXT,
  revoked_at INTEGER,
  revoked_by_type TEXT,
  revoked_by_id TEXT,
  membership_expires_at INTEGER,
  PRIMARY KEY (tenant_id, resource_id, invitation_id),
  CHECK ((recipient_email IS NOT NULL AND recipient_subject_type IS NULL AND recipient_subject_id IS NULL)
    OR (recipient_email IS NULL AND recipient_subject_type IS NOT NULL AND recipient_subject_id IS NOT NULL)),
  ${sqliteKey("invitation")}
) STRICT`,
			[],
			[
				"(((recipient_email IS NOT NULL) AND (recipient_subject_type IS NULL) AND (recipient_subject_id IS NULL)) OR ((recipient_email IS NULL) AND (recipient_subject_type IS NOT NULL) AND (recipient_subject_id IS NOT NULL)))",
			],
		),
		audit: shape(
			["tenant_id", "resource_id", "event_id"],
			[],
			[
				col("event_id", "text"),
				...K,
				col("actor_type", "text"),
				col("actor_id", "text"),
				col("action", "text"),
				col("subject_type", "text", NULLABLE),
				col("subject_id", "text", NULLABLE),
				col("invitation_id", "text", NULLABLE),
				col("from_tenant_id", "text", NULLABLE),
				col("to_tenant_id", "text", NULLABLE),
				col("occurred_at", "timestamptz"),
				col("idempotency_key", "text"),
				col("incarnation_id", "text", NULLABLE),
				col("source", "text", NULLABLE),
				col("plan_digest", "text", NULLABLE),
				col("lineage_direct", "text", NULLABLE),
				col("lineage_witness", "text", NULLABLE),
				col("delivery_xid", "xid8", NULLABLE, ["pg_current_xact_id()"]),
			],
			`CREATE TABLE "${s}_rolebook_audit" (
  event_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  subject_type TEXT,
  subject_id TEXT,
  invitation_id TEXT,
  from_tenant_id TEXT,
  to_tenant_id TEXT,
  occurred_at INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  incarnation_id TEXT,
  source TEXT,
  plan_digest TEXT,
  lineage_direct TEXT,
  lineage_witness TEXT,
  delivery_seq INTEGER,
  PRIMARY KEY (tenant_id, resource_id, event_id)
) STRICT`,
			[
				lookup("_rolebook_audit_resource_idx", [
					["tenant_id", false],
					["resource_id", false],
					["occurred_at", true],
				]),
				lookup("_rolebook_audit_incarnation_idx", [
					["tenant_id", false],
					["resource_id", false],
					["incarnation_id", false],
					["occurred_at", true],
				]),
				postgres
					? lookup("_rolebook_audit_dpos_idx", [
							["tenant_id", false],
							["delivery_xid", false],
						])
					: lookup("_rolebook_audit_delivery_idx", [
							["tenant_id", false],
							["delivery_seq", false],
						]),
			],
		),
		idempotency: shape(
			["tenant_id", "resource_id", "idempotency_key"],
			[resourceKey],
			[
				...K,
				col("idempotency_key", "text"),
				col("idempotency_fingerprint", "text"),
				col("resulting_sharing_revision", "int8"),
				col("policy_version", "text", NULLABLE),
				col("actor_digest", "text", NULLABLE),
				col("created_at", "timestamptz", false, ["now()", "CURRENT_TIMESTAMP"]),
			],
			`CREATE TABLE "${s}_rolebook_idempotency" (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  idempotency_fingerprint TEXT NOT NULL,
  resulting_sharing_revision INTEGER NOT NULL,
  policy_version TEXT,
  created_at INTEGER,
  PRIMARY KEY (tenant_id, resource_id, idempotency_key),
  ${sqliteKey("idempotency")}
) STRICT`,
			[
				lookup("_rolebook_idempotency_created_idx", [["created_at", false]]),
				lookup("_rolebook_idempotency_tenant_idx", [
					["tenant_id", false],
					["created_at", false],
				]),
			],
		),
		lifecycle: shape(
			["tenant_id", "resource_id", "operation", "idempotency_key"],
			[],
			[
				...K,
				col("operation", "text"),
				col("idempotency_key", "text"),
				col("idempotency_fingerprint", "text"),
				col("expected_sharing_revision", "int8", NULLABLE),
				col("occurred_at", "timestamptz"),
			],
			`CREATE TABLE "${s}_rolebook_lifecycle" (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  idempotency_fingerprint TEXT NOT NULL,
  expected_sharing_revision INTEGER,
  occurred_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, operation, idempotency_key)
) STRICT`,
		),
		revisionFloor: shape(
			["tenant_id", "resource_id"],
			[],
			[...K, col("sharing_revision", "int8")],
			`CREATE TABLE "${s}_rolebook_revision_floor" (
  tenant_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  sharing_revision INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, resource_id)
) STRICT`,
		),
		importReceipt: shape(
			["tenant_id", "actor_type", "actor_id", "import_id", "operation", "chunk_index"],
			[],
			[
				col("tenant_id", T),
				col("actor_type", "text"),
				col("actor_id", "text"),
				col("import_id", "text"),
				col("operation", "text"),
				col("chunk_index", "int4"),
				col("chunk_digest", "text"),
				col("plan_digest", "text"),
				col("digest", "text"),
				col("receipt", "text"),
			],
			`CREATE TABLE "${s}_rolebook_import_receipt" (
  tenant_id TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  chunk_digest TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  digest TEXT NOT NULL,
  receipt TEXT NOT NULL,
  PRIMARY KEY (tenant_id, actor_type, actor_id, import_id, operation, chunk_index)
) STRICT`,
		),
	};
}

/** The SQLite family triggers the adapter creates on the resource. */
function resourceTriggers(family: PlannedFamily): SqliteTriggerShape[] {
	const s = family.storage.sharingTablePrefix;
	const r = family.resource.name;
	const tc = family.storage.tenantColumn;
	const ic = family.storage.idColumn;
	const match = (table: string) =>
		`SELECT 1 FROM "${s}_rolebook_${table}" WHERE tenant_id = OLD."${tc}" AND resource_id = OLD."${ic}"`;
	const remove = (table: string) =>
		`DELETE FROM "${s}_rolebook_${table}" WHERE tenant_id = OLD."${tc}" AND resource_id = OLD."${ic}";`;
	return [
		{
			name: `${s}_rolebook_key_guard`,
			sql: `CREATE TRIGGER "${s}_rolebook_key_guard" BEFORE UPDATE OF "${tc}", "${ic}" ON "${r}"
FOR EACH ROW WHEN (OLD."${tc}" IS NOT NEW."${tc}" OR OLD."${ic}" IS NOT NEW."${ic}") AND (
  EXISTS (${match("owner")})
  OR EXISTS (${match("member")})
  OR EXISTS (${match("invitation")})
  OR EXISTS (${match("idempotency")})
)
BEGIN
  SELECT RAISE(ABORT, 'rolebook sharing: the tenant or ID of a resource with sharing state changes only through resourceMovedInTransaction');
END`,
		},
		{
			name: `${s}_rolebook_delete_cleanup`,
			sql: `CREATE TRIGGER "${s}_rolebook_delete_cleanup" AFTER DELETE ON "${r}"
FOR EACH ROW BEGIN
  ${remove("owner")}
  ${remove("member")}
  ${remove("invitation")}
  ${remove("idempotency")}
END`,
		},
	];
}

/** The shared registries' shapes. */
function sharedShapes(
	captured: CapturedBinding,
): Readonly<Partial<Record<StructureRelationRole, OwnedShape>>> {
	const plan = captured.catalog;
	const postgres = plan.dialect === "postgres";
	if (postgres) {
		const binding: PgTriggerShape = {
			name: "rolebook_binding_profile_immutable",
			type: 19,
			functionSchema: plan.control.schema,
			functionName: `${plan.control.prefix}_binding_profile_guard`,
			constraint: false,
			columns: [],
		};
		return {
			sharing_descriptor_binding: {
				primaryKey: ["sharing_table_prefix"],
				lookups: [],
				foreignKeys: [],
				postgres: {
					columns: [
						pgColumn("sharing_table_prefix", "text"),
						pgColumn("descriptor_binding", "text"),
						pgColumn("hierarchy_control_schema", "text", NULLABLE),
						pgColumn("hierarchy_control_prefix", "text", NULLABLE),
						pgColumn("hierarchy_control_profile_id", "text", NULLABLE),
					],
					checks: [],
					triggers: [binding],
				},
				sqlite: null,
			},
			access_delivery_origin: {
				primaryKey: ["audit_table"],
				lookups: [],
				foreignKeys: [],
				postgres: {
					columns: [
						pgColumn("audit_table", "text"),
						pgColumn("cluster_id", "text"),
						pgColumn("epoch", "int8", false, ["1"]),
					],
					checks: ["(epoch > 0)"],
					triggers: [],
				},
				sqlite: null,
			},
		};
	}
	return {
		sharing_descriptor_binding: {
			primaryKey: ["sharing_table_prefix"],
			lookups: [],
			foreignKeys: [],
			postgres: null,
			sqlite: {
				ddl: `CREATE TABLE "rolebook_sharing_descriptor_binding" (
  sharing_table_prefix TEXT NOT NULL PRIMARY KEY,
  descriptor_binding TEXT NOT NULL,
  collation_validation TEXT
) STRICT`,
				triggers: [],
			},
		},
		descriptor_hierarchy_binding: {
			primaryKey: ["sharing_table_prefix"],
			lookups: [],
			foreignKeys: [],
			postgres: null,
			sqlite: {
				ddl: `CREATE TABLE "rolebook_descriptor_hierarchy_binding" (
  sharing_table_prefix TEXT PRIMARY KEY NOT NULL,
  profile_id TEXT NOT NULL
) STRICT`,
				triggers: [
					{
						name: "rolebook_descriptor_hierarchy_binding_refuse_delete",
						sql: `CREATE TRIGGER "rolebook_descriptor_hierarchy_binding_refuse_delete" BEFORE DELETE ON "rolebook_descriptor_hierarchy_binding"
BEGIN SELECT RAISE(ABORT, 'rolebook hierarchy barrier, admission and profile rows are permanent'); END`,
					},
					{
						name: "rolebook_descriptor_hierarchy_binding_refuse_update",
						sql: `CREATE TRIGGER "rolebook_descriptor_hierarchy_binding_refuse_update" BEFORE UPDATE ON "rolebook_descriptor_hierarchy_binding"
BEGIN SELECT RAISE(ABORT, 'rolebook hierarchy profile bindings are immutable'); END`,
					},
				],
			},
		},
	};
}

/**
 * Every planned Sharing catalog relation's spec, in the inspection's total order, deeply frozen.
 * Throws `RolebookConfigurationError` if the captured plan contradicts the specification
 * (a relation, index or trigger it names that no spec covers, or the reverse).
 */
export function structureSpecs(captured: CapturedBinding): readonly StructureSpec[] {
	const plan = captured.catalog;
	const postgres = plan.dialect === "postgres";
	const controls = controlSpecs(captured);
	const shared = sharedShapes(captured);
	const third: StructureRelationRole = postgres
		? "access_delivery_origin"
		: "descriptor_hierarchy_binding";
	const byRole = new Map<StructureRelationRole, CatalogRelation>();
	for (const relation of plan.relations)
		if (relation.family === null) byRole.set(relation.role as StructureRelationRole, relation);

	interface Draft {
		readonly relation: CatalogRelation;
		readonly role: StructureRelationRole;
		readonly familyIndex: number | null;
		readonly owned: OwnedShape | null;
		readonly resource: ResourceShape | null;
	}
	const drafts: Draft[] = [];
	const global = (role: StructureRelationRole, owned: OwnedShape | undefined) => {
		const relation = byRole.get(role);
		if (relation === undefined || owned === undefined)
			invalid(`the catalog plan has no ${role} relation the structure inspection requires`);
		drafts.push({ relation, role, familyIndex: null, owned, resource: null });
	};
	const controlRole = (role: StructureRelationRole) =>
		controls[role.slice("control_".length) as ControlTableRole];

	for (const role of SHARED_FIRST)
		global(role, role.startsWith("control_") ? controlRole(role) : shared[role]);
	global(third, shared[third]);
	for (const relation of plan.relations) {
		if (!relation.role.startsWith("control_") || relation.role === "control_descriptorProfile")
			continue;
		global(
			relation.role as StructureRelationRole,
			controlRole(relation.role as StructureRelationRole),
		);
	}
	plan.families.forEach((family, familyIndex) => {
		drafts.push({
			relation: family.resource,
			role: "resource",
			familyIndex,
			owned: null,
			resource: {
				tenantColumn: family.storage.tenantColumn,
				idColumn: family.storage.idColumn,
				versionColumn: family.storage.resourceVersionColumn,
				revisionColumn: family.storage.sharingRevisionColumn,
				tenantType: postgres ? ((family.storage.tenantSqlType ?? "text") as PgColumnType) : null,
				idType: postgres ? ((family.storage.resourceSqlType ?? "text") as PgColumnType) : null,
				reservedKey: `${family.storage.sharingTablePrefix}_rolebook_owner_resource_key`,
				triggers: postgres ? [] : resourceTriggers(family),
			},
		});
		const shapes = familyShapes(family, postgres);
		for (const table of FAMILY_ORDER)
			drafts.push({
				relation: family.sharing[table],
				role: `sharing_${table}`,
				familyIndex,
				owned: shapes[table],
				resource: null,
			});
	});

	// Resolve foreign-key targets to ordinals: a control role, or the same family's resource.
	const ordinalOf = new Map<string, number>();
	drafts.forEach((draft, ordinal) =>
		ordinalOf.set(`${draft.role}\0${draft.familyIndex ?? ""}`, ordinal),
	);
	const specs: StructureSpec[] = drafts.map((draft, ordinal) => {
		const owned =
			draft.owned === null
				? null
				: {
						...draft.owned,
						sqlite: draft.owned.sqlite === null ? null : sqliteShape(draft.owned),
						foreignKeys: draft.owned.foreignKeys.map((key) => {
							const target = ordinalOf.get(
								`${key.target}\0${key.target === "resource" ? draft.familyIndex : ""}`,
							);
							if (target === undefined)
								invalid(`the structure specification references no planned ${key.target}`);
							return { ...key, target };
						}),
					};
		const { schema, name } = draft.relation;
		return {
			ordinal,
			relation: draft.role,
			familyIndex: draft.familyIndex,
			schema,
			name,
			sql: postgres ? `${quote(schema)}.${quote(name)}` : quote(name),
			bare: postgres && draft.relation.resolvedUnqualified ? quote(name) : null,
			owned,
			resource: draft.resource,
		};
	});

	assertCoverage(captured, specs);
	return deepFreeze(specs);
}

/**
 * An owned table's SQLite template with its `table_xinfo` columns, derived once here. A template
 * whose columns cannot be derived, or whose primary key is not the shape's, is a specification
 * contradiction.
 */
function sqliteShape(owned: OwnedShape): NonNullable<StructureSpec["owned"]>["sqlite"] {
	const template = owned.sqlite as NonNullable<OwnedShape["sqlite"]>;
	const columns = sqliteTemplateColumns(template.ddl);
	const key = owned.primaryKey.map((column, at) => `${column}\0${at + 1}`).join(",");
	if (
		columns === undefined ||
		columns
			.filter((column) => column.pk > 0)
			.sort((left, right) => left.pk - right.pk)
			.map((column) => `${column.name}\0${column.pk}`)
			.join(",") !== key
	)
		invalid("the structure specification has a SQLite template it cannot derive columns from");
	return { ...template, columns };
}

/** Exact coverage of the plan's relations, named indexes and triggers; else a configuration error. */
function assertCoverage(captured: CapturedBinding, specs: readonly StructureSpec[]): void {
	const plan = captured.catalog;
	const key = (schema: string, name: string) => `${schema}\0${name}`;
	const same = (left: readonly string[], right: readonly string[]) => {
		if (left.length !== right.length) return false;
		const sortedLeft = [...left].sort();
		const sortedRight = [...right].sort();
		for (let at = 0; at < sortedLeft.length; at++)
			if (sortedLeft[at] !== sortedRight[at]) return false;
		return true;
	};
	const planned = plan.relations
		.filter(
			(relation) => !relation.role.startsWith("source_") && !relation.role.startsWith("ledger_"),
		)
		.map((relation) => key(relation.schema, relation.name));
	if (
		specs.length !== 9 * plan.families.length + 18 ||
		!same(
			specs.map((spec) => key(spec.schema, spec.name)),
			planned,
		)
	)
		invalid("the structure specification does not cover the planned relations exactly");
	const indexes = specs.flatMap((spec) => [
		...(spec.owned?.lookups.map((lookup) => key(spec.schema, lookup.name)) ?? []),
		...(spec.resource === null ? [] : [key(spec.schema, spec.resource.reservedKey)]),
	]);
	if (
		!same(
			indexes,
			plan.indexes.map((index) => key(index.schema, index.name)),
		)
	)
		invalid("the structure specification does not cover the planned indexes exactly");
	const triggers = specs.flatMap((spec) =>
		[
			...(spec.owned?.postgres?.triggers ?? []),
			...(spec.owned?.sqlite?.triggers ?? []),
			...(spec.resource?.triggers ?? []),
		].map((trigger) => `${key(spec.schema, spec.name)}\0${trigger.name}`),
	);
	if (
		!same(
			triggers,
			plan.triggers.map((trigger) => `${key(trigger.schema, trigger.table)}\0${trigger.name}`),
		)
	)
		invalid("the structure specification does not cover the planned triggers exactly");
}

function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		for (const inner of Object.values(value)) deepFreeze(inner);
		Object.freeze(value);
	}
	return value;
}
