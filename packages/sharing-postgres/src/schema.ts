import type { TrustedResource } from "@rolebook/core";
// Call-time use only: delegation-migrations imports quoteIdentifier and existingTableShapeSql.
import { createPostgresDelegationMigrations } from "./delegation-migrations.js";
// Call-time use only: governance-migrations imports quoteIdentifier from this module.
import {
	applyPostgresGovernanceMigrations,
	postgresGovernanceTableNames,
} from "./governance-migrations.js";
// Call-time use only, so the module cycle (hierarchy-store imports this module) is safe.
import {
	createHierarchyControlMigrations,
	descriptorHierarchyProfile,
	type HierarchyControlProfile,
	hierarchyControlTables,
} from "./hierarchy-store.js";
import type { ParameterizedSqlExecutor } from "./sql.js";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_IDENTIFIER_BYTES = 63;
/**
 * The resource-type grammar `defineSharing` enforces. It is not the PostgreSQL identifier grammar:
 * a sharing resource type may be up to 128 characters long.
 */
const RESOURCE_TYPE = /^[a-z][a-z0-9_]{0,127}$/;

export type QualifiedIdentifier = string | readonly string[];
export type PostgresResourceSqlType = "text" | "uuid";

export interface PostgresResourceDescriptor {
	/** Must match the resource type registered in `defineSharing`. */
	readonly resourceType: string;
	/** Concrete application table, for example `app.project`. */
	readonly table: QualifiedIdentifier;
	readonly tenantColumn: string;
	readonly idColumn: string;
	/** Must exactly match the concrete tenant-column type on the application table. Defaults to "text". */
	readonly tenantSqlType?: PostgresResourceSqlType;
	/** Must exactly match the concrete resource-id type on the application table. Defaults to "text". */
	readonly resourceSqlType?: PostgresResourceSqlType;
	/** Application-maintained version which changes when authorization facts change. */
	readonly resourceVersionColumn: string;
	/** Added to the application table by the generated migration unless overridden. */
	readonly sharingRevisionColumn?: string;
	/** Converts a tenant-scoped application row into Rolebook's trusted snapshot. */
	readonly resourceFromRow: (row: Readonly<Record<string, unknown>>) => TrustedResource;
	/** Defaults to `String(row[resourceVersionColumn])`; return a stable opaque version. */
	readonly resourceVersion?: (row: Readonly<Record<string, unknown>>) => string;
	/**
	 * Application columns `resourceFromRow` and `resourceVersion` read. When set, application-table
	 * reads select only these plus the tenant, ID, resource-version, and sharing-revision columns;
	 * any other column is absent from the row. Omit it to keep reading the whole row with `*`.
	 */
	readonly resourceColumns?: readonly string[];
	/**
	 * Globally unique table-name prefix for this concrete resource descriptor.
	 * Make it explicit even when it matches `resourceType`: different application
	 * tables may expose the same Rolebook resource type, and their rollback plans
	 * must never target one another's sharing tables.
	 */
	readonly sharingTablePrefix: string;
	/**
	 * The hierarchy control profile this descriptor is immutably bound to: the schema (and table
	 * prefix, default `rolebook_control`) of the tenant-wide writer barrier and hierarchy admission
	 * tables every writer takes. Required when `table` is unqualified; when `table` is
	 * schema-qualified it defaults to that schema. The session `search_path` is never consulted, and
	 * a descriptor bound to one profile can never be used with another.
	 */
	readonly hierarchyControl?: { readonly schema: string; readonly prefix?: string };
	/**
	 * Opt-in governance relations. When set, `createResourceSharingMigrations` appends one owner
	 * step and `applyPostgresMigrations` creates or admits them. Omit it and no governance
	 * statement is emitted. `tablePrefix` is the governance prefix, not `sharingTablePrefix`.
	 * Tables live in the resource table's schema, or in `hierarchyControl.schema` when the table
	 * name is unqualified.
	 */
	readonly governance?: { readonly tablePrefix: string };
	/**
	 * Opt-in delegated authority relations. When set, `createResourceSharingMigrations` appends
	 * the delegated-authority migration step and `createPostgresSharingAdapter` exposes
	 * `adapter.delegation` bound to that exact prefix and explicit schema. Omit it and no
	 * delegation statement is emitted. `tablePrefix` is the delegation prefix, not
	 * `sharingTablePrefix`. When `schema` is omitted, tables live in the resource table's schema,
	 * or in `hierarchyControl.schema` when the table name is unqualified.
	 */
	readonly delegation?: { readonly tablePrefix: string; readonly schema?: string };
}

export interface SharingTableNames {
	readonly binding: string;
	readonly owner: string;
	readonly member: string;
	readonly invitation: string;
	readonly audit: string;
	readonly idempotency: string;
	readonly lifecycle: string;
	/** Highest sharing revision each `(tenant, resource)` key has held; outlives the resource. */
	readonly revisionFloor: string;
	readonly importReceipt: string;
}

export interface NormalizedPostgresResourceSqlTypes {
	readonly tenantSqlType: PostgresResourceSqlType;
	readonly resourceSqlType: PostgresResourceSqlType;
}

export interface ResourceSharingMigration {
	readonly name: string;
	readonly sql: string;
	/**
	 * When set, `applyPostgresMigrations` runs this instead of `sql`. Absent on every
	 * ungoverned sharing step.
	 */
	readonly apply?: (executor: Pick<ParameterizedSqlExecutor, "query">) => Promise<void>;
	/**
	 * With `apply`: every relation (table, index, constraint index) the callback creates by name,
	 * schema-qualified, since `sql` does not spell them out. `kind` tells a table from an index (a
	 * constraint's index included); a relation without one is a table.
	 */
	readonly relations?: readonly {
		readonly schema: string;
		readonly name: string;
		readonly kind?: "table" | "index";
	}[];
}

/**
 * A deliberately reviewable, destructive rollback step. `dataLoss` is empty
 * only when the step leaves all durable sharing history intact.
 */
export interface ResourceSharingRollbackMigration {
	readonly name: string;
	readonly sql: string;
	readonly dataLoss?: string;
}

export interface ResourceSharingRollbackOptions {
	/**
	 * Audit history is retained by default. Set this only after exporting it and
	 * completing access-parity verification with the restored sharing store.
	 */
	readonly dropAudit?: boolean;
}

/**
 * Normalizes the only SQL type fragments this package may interpolate. Both
 * types default to "text" and must otherwise be exactly "text" or "uuid".
 */
export function normalizePostgresResourceSqlTypes(
	descriptor: Pick<PostgresResourceDescriptor, "tenantSqlType" | "resourceSqlType">,
): NormalizedPostgresResourceSqlTypes {
	const tenantSqlType = descriptor.tenantSqlType === undefined ? "text" : descriptor.tenantSqlType;
	const resourceSqlType =
		descriptor.resourceSqlType === undefined ? "text" : descriptor.resourceSqlType;
	if (
		(tenantSqlType !== "text" && tenantSqlType !== "uuid") ||
		(resourceSqlType !== "text" && resourceSqlType !== "uuid")
	) {
		throw new Error('PostgreSQL resource SQL types must be exactly "text" or "uuid"');
	}
	return Object.freeze({ tenantSqlType, resourceSqlType });
}

/**
 * Only a primitive string is accepted. A regex test coerces its argument, so an object whose
 * `toString` answers differently on each call could pass validation and then interpolate as SQL.
 */
export function assertIdentifierPart(part: unknown): asserts part is string {
	if (typeof part !== "string" || !IDENTIFIER.test(part) || part.length > MAX_IDENTIFIER_BYTES) {
		throw new Error(
			"SQL identifiers must be non-empty PostgreSQL identifiers of at most 63 ASCII bytes",
		);
	}
}

function assertResourceType(resourceType: unknown): void {
	if (typeof resourceType !== "string" || !RESOURCE_TYPE.test(resourceType)) {
		throw new Error(
			"resourceType must be a sharing resource type: a lowercase letter followed by at most 127 lowercase letters, digits, or '_'",
		);
	}
}

/**
 * Generated literals are embedded in dollar-quoted `DO $$` blocks, where doubling quotes cannot
 * stop a `$$` in the value from ending the block early. No validated input contains `$`, so
 * refuse one outright rather than rely on every caller having validated its value.
 */
function sqlLiteral(value: string): string {
	if (typeof value !== "string") throw new Error("Generated SQL literals must be strings");
	if (value.includes("$")) throw new Error("Generated SQL literals must not contain '$'");
	return `'${value.replaceAll("'", "''")}'`;
}

/** Split and validate once, so callers interpolate exactly the primitive strings checked here. */
function identifierParts(identifier: QualifiedIdentifier): readonly string[] {
	const parts: unknown[] =
		typeof identifier === "string"
			? identifier.split(".")
			: Array.isArray(identifier)
				? [...identifier]
				: [identifier];
	if (parts.length === 0)
		throw new Error("SQL identifiers must be non-empty PostgreSQL identifiers");
	const validated: string[] = [];
	for (const part of parts) {
		assertIdentifierPart(part);
		validated.push(part);
	}
	return validated;
}

export function quoteIdentifier(identifier: QualifiedIdentifier): string {
	return identifierParts(identifier)
		.map((part) => `"${part}"`)
		.join(".");
}

export function sharingTables(descriptor: PostgresResourceDescriptor): SharingTableNames {
	const prefix = descriptor.sharingTablePrefix;
	assertIdentifierPart(prefix);
	const tables = {
		binding: "rolebook_sharing_descriptor_binding",
		owner: `${prefix}_rolebook_owner`,
		member: `${prefix}_rolebook_member`,
		invitation: `${prefix}_rolebook_invitation`,
		audit: `${prefix}_rolebook_audit`,
		idempotency: `${prefix}_rolebook_idempotency`,
		lifecycle: `${prefix}_rolebook_lifecycle`,
		revisionFloor: `${prefix}_rolebook_revision_floor`,
		importReceipt: `${prefix}_rolebook_import_receipt`,
	};
	for (const table of Object.values(tables)) assertIdentifierPart(table);
	return Object.freeze(tables);
}

function foreignKeyName(table: string): string {
	const name = `${table}_resource_fk`;
	assertIdentifierPart(name);
	return quoteIdentifier(name);
}

/**
 * The binding is embedded in generated SQL, and the rollback plan builds it without otherwise
 * touching the descriptor's columns, so validate every part here. Neither grammar admits quotes,
 * `$`, or the `|` separator, which also keeps distinct descriptors from producing one binding.
 */
export function descriptorBinding(descriptor: PostgresResourceDescriptor): string {
	// Read each field once: the values validated here are exactly the values embedded.
	const { resourceType, table, tenantColumn, idColumn, resourceVersionColumn } = descriptor;
	const sharingRevisionColumn = descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision";
	assertResourceType(resourceType);
	// The binding keeps the table's unquoted, dot-joined spelling.
	const tableName = identifierParts(table).join(".");
	const types = normalizePostgresResourceSqlTypes(descriptor);
	for (const column of [tenantColumn, idColumn, resourceVersionColumn, sharingRevisionColumn])
		assertIdentifierPart(column);
	return [
		resourceType,
		tableName,
		tenantColumn,
		idColumn,
		types.tenantSqlType,
		types.resourceSqlType,
		resourceVersionColumn,
		sharingRevisionColumn,
	].join("|");
}

/**
 * Live sharing rows follow a deleted resource (`ON DELETE CASCADE`) but never a changed key
 * (`ON UPDATE RESTRICT`): a cascading update would carry owners, members, invitations, and
 * idempotency records to whatever `(tenant, id)` an application `UPDATE` wrote, and `NO ACTION`
 * still lets one statement hand the old key to another row. Only the adapter's move path re-keys
 * sharing state, explicitly. Earlier releases created delete-only and then update-cascading keys;
 * this step validates either shape and recreates it as the restricting one.
 */
function upgradeForeignKeySql(
	childTables: readonly string[],
	resourceTable: string,
	tenant: string,
	id: string,
): string {
	return `DO $$
DECLARE expected_parent regclass := to_regclass(${sqlLiteral(resourceTable)});
DECLARE child_name text;
DECLARE child_relation regclass;
DECLARE tenant_att smallint;
DECLARE resource_att smallint;
DECLARE parent_tenant_att smallint;
DECLARE parent_resource_att smallint;
DECLARE touching integer;
DECLARE candidate record;
BEGIN
  SELECT attnum INTO parent_tenant_att FROM pg_attribute WHERE attrelid = expected_parent AND attname = ${sqlLiteral(tenant.replaceAll('"', ""))} AND NOT attisdropped;
  SELECT attnum INTO parent_resource_att FROM pg_attribute WHERE attrelid = expected_parent AND attname = ${sqlLiteral(id.replaceAll('"', ""))} AND NOT attisdropped;
  FOREACH child_name IN ARRAY ARRAY[${childTables
		.map((table) => sqlLiteral(quoteIdentifier(table)))
		.join(", ")}] LOOP
    child_relation := to_regclass(child_name);
    SELECT attnum INTO tenant_att FROM pg_attribute WHERE attrelid = child_relation AND attname = 'tenant_id' AND NOT attisdropped;
    SELECT attnum INTO resource_att FROM pg_attribute WHERE attrelid = child_relation AND attname = 'resource_id' AND NOT attisdropped;
    SELECT count(*) INTO touching
    FROM pg_constraint c
    WHERE c.conrelid = child_relation AND c.contype = 'f'
      AND (array_position(c.conkey, tenant_att) IS NOT NULL OR array_position(c.conkey, resource_att) IS NOT NULL);
    IF touching <> 1 THEN
      RAISE EXCEPTION 'rolebook sharing requires exactly one FK touching tenant_id/resource_id';
    END IF;
    SELECT c.* INTO candidate FROM pg_constraint c
    WHERE c.conrelid = child_relation AND c.contype = 'f'
      AND (array_position(c.conkey, tenant_att) IS NOT NULL OR array_position(c.conkey, resource_att) IS NOT NULL);
    IF candidate.conkey <> ARRAY[tenant_att, resource_att]::smallint[]
      OR candidate.confrelid <> expected_parent
      OR candidate.confkey <> ARRAY[parent_tenant_att, parent_resource_att]::smallint[]
      OR NOT candidate.convalidated OR candidate.condeferrable OR candidate.condeferred
      OR candidate.confmatchtype <> 's'
      OR candidate.confdeltype <> 'c'
      OR candidate.confupdtype NOT IN ('a', 'c', 'r') THEN
      RAISE EXCEPTION 'rolebook sharing FK is not the validated ordered concrete resource pair';
    END IF;
  END LOOP;
  FOREACH child_name IN ARRAY ARRAY[${childTables
		.map((table) => sqlLiteral(quoteIdentifier(table)))
		.join(", ")}] LOOP
    child_relation := to_regclass(child_name);
    SELECT attnum INTO tenant_att FROM pg_attribute WHERE attrelid = child_relation AND attname = 'tenant_id' AND NOT attisdropped;
    SELECT attnum INTO resource_att FROM pg_attribute WHERE attrelid = child_relation AND attname = 'resource_id' AND NOT attisdropped;
    SELECT c.* INTO candidate FROM pg_constraint c
    WHERE c.conrelid = child_relation AND c.contype = 'f'
      AND (array_position(c.conkey, tenant_att) IS NOT NULL OR array_position(c.conkey, resource_att) IS NOT NULL);
    IF candidate.confupdtype <> 'r' THEN
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', child_relation, candidate.conname);
      EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (tenant_id, resource_id) REFERENCES ${resourceTable} (${tenant}, ${id}) ON DELETE CASCADE ON UPDATE RESTRICT', child_relation, candidate.conname);
    END IF;
  END LOOP;
END $$;`;
}

function parentUniqueIndexSql(
	indexName: string,
	resourceTable: string,
	tenant: string,
	id: string,
): string {
	const index = quoteIdentifier(indexName);
	return `DO $$
DECLARE parent_relation regclass := to_regclass(${sqlLiteral(resourceTable)});
DECLARE tenant_att smallint;
DECLARE resource_att smallint;
DECLARE named_index record;
DECLARE exact_exists boolean;
BEGIN
  SELECT attnum INTO tenant_att FROM pg_attribute WHERE attrelid = parent_relation AND attname = ${sqlLiteral(tenant.replaceAll('"', ""))} AND NOT attisdropped;
  SELECT attnum INTO resource_att FROM pg_attribute WHERE attrelid = parent_relation AND attname = ${sqlLiteral(id.replaceAll('"', ""))} AND NOT attisdropped;
  SELECT c.oid AS object_oid, i.* INTO named_index FROM pg_class c
  LEFT JOIN pg_index i ON i.indexrelid = c.oid
  WHERE c.relname = ${sqlLiteral(indexName)}
    AND c.relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = parent_relation);
  IF named_index.object_oid IS NOT NULL AND (
    named_index.indexrelid IS NULL OR named_index.indrelid <> parent_relation OR NOT named_index.indisunique OR NOT named_index.indisvalid OR NOT named_index.indisready OR NOT named_index.indislive OR NOT named_index.indimmediate
    OR named_index.indpred IS NOT NULL OR named_index.indexprs IS NOT NULL
    OR named_index.indnkeyatts <> 2 OR named_index.indnatts <> 2
    OR array_lower(named_index.indkey::smallint[], 1) <> 0
    OR array_upper(named_index.indkey::smallint[], 1) <> 1
    OR (named_index.indkey::smallint[])[0] <> tenant_att
    OR (named_index.indkey::smallint[])[1] <> resource_att
  ) THEN
    RAISE EXCEPTION 'rolebook sharing canonical resource index name has an incompatible definition';
  END IF;
  SELECT EXISTS(
    SELECT 1 FROM pg_index i WHERE i.indrelid = parent_relation
      AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indnkeyatts = 2 AND i.indnatts = 2
      AND array_lower(i.indkey::smallint[], 1) = 0
      AND array_upper(i.indkey::smallint[], 1) = 1
      AND (i.indkey::smallint[])[0] = tenant_att
      AND (i.indkey::smallint[])[1] = resource_att
  ) INTO exact_exists;
  IF NOT exact_exists THEN
    EXECUTE 'CREATE UNIQUE INDEX ${index} ON ${resourceTable} (${tenant}, ${id})';
  END IF;
END $$;`;
}

type SharingColumn = readonly [name: string, type: string, notNull: boolean];
type SharingIndex = readonly [
	name: string,
	columns: readonly string[],
	descending?: readonly string[],
];

const RECIPIENT_CHECK = `(recipient_email IS NOT NULL AND recipient_subject_type IS NULL AND recipient_subject_id IS NULL)
    OR (recipient_email IS NULL AND recipient_subject_type IS NOT NULL AND recipient_subject_id IS NOT NULL)`;

/**
 * How every supported PostgreSQL release deparses `RECIPIENT_CHECK`. Matching an existing
 * constraint against this text needs only a catalog read. The parsing probe below runs
 * only when no constraint matches, so a rerun on a healthy installation never takes the
 * `ACCESS EXCLUSIVE` lock that `ALTER TABLE ... ADD CONSTRAINT` requires.
 */
export const RECIPIENT_CHECK_RENDERING =
	"(((recipient_email IS NOT NULL) AND (recipient_subject_type IS NULL) AND (recipient_subject_id IS NULL)) OR ((recipient_email IS NULL) AND (recipient_subject_type IS NOT NULL) AND (recipient_subject_id IS NOT NULL)))";

/** Bounds the wait for the probe's table lock on a busy installation. */
const RECIPIENT_PROBE_LOCK_TIMEOUT = "5s";

/**
 * `CREATE TABLE IF NOT EXISTS` deliberately does not reconcile an existing table.
 * Before a rerun can rely on that behaviour, reject a sharing-family table whose
 * shape no longer supports the statements in this package.  The lifecycle
 * fingerprint and the lifecycle record's expected sharing revision are
 * intentionally omitted here: later migrations add them to installations
 * created before those replay guards existed.  The membership expiry columns
 * are likewise left out of the first pass and required by the last one.
 */
export function existingTableShapeSql(
	table: QualifiedIdentifier,
	columns: readonly SharingColumn[],
	primaryKey: readonly string[],
	requiredIndexes: readonly SharingIndex[] = [],
	requiredCheckExpression?: string,
	allowMissingIndexes = true,
): string {
	const relation = quoteIdentifier(table);
	const columnNames = columns.map(([name]) => sqlLiteral(name)).join(", ");
	const columnTypes = columns.map(([, type]) => sqlLiteral(type)).join(", ");
	const nullability = columns.map(([, , notNull]) => String(notNull)).join(", ");
	const keyNames = primaryKey.map(sqlLiteral).join(", ");
	const indexValidation = requiredIndexes
		.map(
			([indexName, indexColumns, descending = []]) => `
  IF ${allowMissingIndexes ? `EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relname = ${sqlLiteral(indexName)} AND relnamespace = (SELECT relnamespace FROM pg_catalog.pg_class WHERE oid = relation)) AND ` : ""}NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    JOIN pg_catalog.pg_am am ON am.oid = c.relam
    WHERE i.indrelid = relation AND c.relname = ${sqlLiteral(indexName)}
      AND NOT i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND am.amname = 'btree'
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indnkeyatts = ${indexColumns.length} AND i.indnatts = ${indexColumns.length}
      AND pg_catalog.array_lower(i.indkey::smallint[], 1) = 0
      AND pg_catalog.array_upper(i.indkey::smallint[], 1) = ${indexColumns.length - 1}
      ${indexColumns
				.map(
					(column, position) =>
						`AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_opclass opc ON opc.oid = (i.indclass::oid[])[${position}]
        WHERE a.attrelid = relation AND a.attname = ${sqlLiteral(column)} AND NOT a.attisdropped
          AND (i.indkey::smallint[])[${position}] = a.attnum
          AND (i.indcollation::oid[])[${position}] = a.attcollation
          AND opc.opcdefault AND opc.opcintype = a.atttypid)
      AND (i.indoption::smallint[])[${position}] = ${descending.includes(column) ? 3 : 0}`,
				)
				.join("\n      ")}
  ) THEN
    RAISE EXCEPTION 'rolebook sharing table % has missing or incompatible required index ${indexName}', relation;
  END IF;`,
		)
		.join("");
	const checkValidation =
		requiredCheckExpression === undefined
			? ""
			: `
  -- Fast path: a catalog-only comparison against the known deparsed form.
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = relation AND c.contype = 'c' AND c.convalidated
      AND pg_catalog.pg_get_expr(c.conbin, c.conrelid) = ${sqlLiteral(RECIPIENT_CHECK_RENDERING)}
  ) INTO valid_check;
  IF NOT valid_check THEN
    -- Fallback for a pretty-printer this package does not know: parse the expected
    -- expression on this server and this relation, then compare both server-rendered
    -- forms. NOT VALID avoids rescanning rows; no TEMP privilege is needed. ADD CONSTRAINT
    -- takes ACCESS EXCLUSIVE, so bound the wait instead of queueing behind long readers.
    probe_name := 'rolebook_recipient_check_probe';
    WHILE EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = relation AND conname = probe_name) LOOP
      probe_suffix := probe_suffix + 1;
      probe_name := 'rolebook_recipient_check_probe_' || probe_suffix;
    END LOOP;
    previous_lock_timeout := pg_catalog.current_setting('lock_timeout');
    PERFORM pg_catalog.set_config('lock_timeout', ${sqlLiteral(RECIPIENT_PROBE_LOCK_TIMEOUT)}, true);
    BEGIN
      EXECUTE pg_catalog.format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (${requiredCheckExpression}) NOT VALID', relation, probe_name);
    EXCEPTION WHEN lock_not_available THEN
      RAISE EXCEPTION 'rolebook sharing table % is busy; could not verify its recipient check constraint within ${RECIPIENT_PROBE_LOCK_TIMEOUT}', relation;
    END;
    PERFORM pg_catalog.set_config('lock_timeout', previous_lock_timeout, true);
    SELECT pg_catalog.pg_get_expr(c.conbin, c.conrelid) INTO expected_check
    FROM pg_catalog.pg_constraint c WHERE c.conrelid = relation AND c.conname = probe_name;
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = relation AND c.contype = 'c' AND c.convalidated AND c.conname <> probe_name
        AND pg_catalog.pg_get_expr(c.conbin, c.conrelid) = expected_check
    ) INTO valid_check;
    EXECUTE pg_catalog.format('ALTER TABLE %s DROP CONSTRAINT %I', relation, probe_name);
  END IF;
  IF NOT valid_check THEN
    RAISE EXCEPTION 'rolebook sharing table % is missing its required recipient check constraint', relation;
  END IF;`;
	return `DO $$
DECLARE relation regclass := pg_catalog.to_regclass(${sqlLiteral(relation)});
DECLARE expected record;
DECLARE actual_type text;
DECLARE actual_not_null boolean;
DECLARE expected_key smallint[];
DECLARE probe_name text;
DECLARE probe_suffix integer := 0;
DECLARE previous_lock_timeout text;
DECLARE expected_check text;
DECLARE valid_check boolean;
BEGIN
  IF relation IS NULL THEN RETURN; END IF;
  FOR expected IN
    SELECT * FROM ROWS FROM (
      pg_catalog.unnest(ARRAY[${columnNames}]::text[]),
      pg_catalog.unnest(ARRAY[${columnTypes}]::text[]),
      pg_catalog.unnest(ARRAY[${nullability}]::boolean[])
    ) AS value(name, type_name, not_null)
  LOOP
    SELECT pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull
      INTO actual_type, actual_not_null
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = relation AND a.attname = expected.name AND NOT a.attisdropped;
    IF actual_type IS NULL OR actual_type <> expected.type_name OR actual_not_null <> expected.not_null THEN
      RAISE EXCEPTION 'rolebook sharing table % has incompatible required column %', relation, expected.name;
    END IF;
  END LOOP;
  SELECT pg_catalog.array_agg(a.attnum::smallint ORDER BY key.ordinality) INTO expected_key
  FROM pg_catalog.unnest(ARRAY[${keyNames}]::text[]) WITH ORDINALITY AS key(name, ordinality)
  JOIN pg_catalog.pg_attribute a ON a.attrelid = relation AND a.attname = key.name AND NOT a.attisdropped;
  IF expected_key IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_index i ON i.indexrelid = c.conindid
    WHERE c.conrelid = relation AND c.contype = 'p' AND c.conkey = expected_key
      AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred
      AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
  ) THEN
    RAISE EXCEPTION 'rolebook sharing table % is missing its required primary key', relation;
  END IF;${indexValidation}${checkValidation}
END $$;`;
}

/**
 * Columns a later release added to an existing table. The first validation pass, before any DDL,
 * leaves them out: an installation from before they existed lacks them until the upgrade steps
 * add them, and their own `existing-*-validation` steps reject a conflicting column. The final
 * pass requires them.
 */
function upgradeColumns(strict: boolean, columns: readonly SharingColumn[]): SharingColumn[] {
	return strict ? [...columns] : [];
}

// Older writers omit this column. A default or generated value could falsely attribute their rows.
function validateReplayActorSql(table: string): string {
	return `${existingTextColumnSql(table, "actor_digest", "nullable")}
${whenSql(
	hasColumnSql(quoteIdentifier(table), "actor_digest", " AND (atthasdef OR attgenerated <> '')"),
	"RAISE EXCEPTION 'rolebook idempotency actor_digest must have no default or generation expression';",
)}`;
}

function existingSharingSchemaSql(
	tables: SharingTableNames,
	tenantSqlType: PostgresResourceSqlType,
	resourceSqlType: PostgresResourceSqlType,
	strict = false,
): string {
	const allowMissingIndexes = !strict;
	const resource: SharingColumn[] = [
		["tenant_id", tenantSqlType, true],
		["resource_id", resourceSqlType, true],
	];
	return [
		existingTableShapeSql(
			tables.binding,
			[
				["sharing_table_prefix", "text", true],
				["descriptor_binding", "text", true],
			],
			["sharing_table_prefix"],
		),
		existingTableShapeSql(
			tables.owner,
			[
				...resource,
				["subject_type", "text", true],
				["subject_id", "text", true],
				["created_at", "timestamp with time zone", true],
				["created_by_type", "text", true],
				["created_by_id", "text", true],
				...upgradeColumns(strict, [["incarnation_id", "text", true]]),
			],
			["tenant_id", "resource_id"],
			[[`${tables.owner}_subject_idx`, ["tenant_id", "subject_type", "subject_id", "resource_id"]]],
			undefined,
			allowMissingIndexes,
		),
		existingTableShapeSql(
			tables.member,
			[
				...resource,
				["subject_type", "text", true],
				["subject_id", "text", true],
				["role", "text", true],
				["created_at", "timestamp with time zone", true],
				["created_by_type", "text", true],
				["created_by_id", "text", true],
				...upgradeColumns(strict, [["expires_at", "timestamp with time zone", false]]),
			],
			["tenant_id", "resource_id", "subject_type", "subject_id"],
			[
				[
					`${tables.member}_subject_idx`,
					["tenant_id", "subject_type", "subject_id", "resource_id"],
				],
			],
			undefined,
			allowMissingIndexes,
		),
		existingTableShapeSql(
			tables.invitation,
			[
				...resource,
				["invitation_id", "text", true],
				["recipient_subject_type", "text", false],
				["recipient_subject_id", "text", false],
				["recipient_email", "text", false],
				["role", "text", true],
				["token_digest", "text", true],
				["expires_at", "timestamp with time zone", true],
				["created_at", "timestamp with time zone", true],
				["created_by_type", "text", true],
				["created_by_id", "text", true],
				["consumed_at", "timestamp with time zone", false],
				["consumed_by_type", "text", false],
				["consumed_by_id", "text", false],
				["revoked_at", "timestamp with time zone", false],
				["revoked_by_type", "text", false],
				["revoked_by_id", "text", false],
				...upgradeColumns(strict, [["membership_expires_at", "timestamp with time zone", false]]),
			],
			["tenant_id", "resource_id", "invitation_id"],
			[],
			RECIPIENT_CHECK,
		),
		existingTableShapeSql(
			tables.audit,
			[
				["event_id", "text", true],
				...resource,
				["actor_type", "text", true],
				["actor_id", "text", true],
				["action", "text", true],
				["subject_type", "text", false],
				["subject_id", "text", false],
				["invitation_id", "text", false],
				["from_tenant_id", "text", false],
				["to_tenant_id", "text", false],
				["occurred_at", "timestamp with time zone", true],
				["idempotency_key", "text", true],
				...upgradeColumns(strict, [
					["incarnation_id", "text", false],
					["delivery_xid", "xid8", false],
					["source", "text", false],
					["plan_digest", "text", false],
				]),
			],
			["tenant_id", "resource_id", "event_id"],
			[
				[
					`${tables.audit}_resource_idx`,
					["tenant_id", "resource_id", "occurred_at"],
					["occurred_at"],
				],
				...(strict
					? [
							[
								`${tables.audit}_incarnation_idx`,
								["tenant_id", "resource_id", "incarnation_id", "occurred_at"],
								["occurred_at"],
							] as const,
							[auditDeliveryIndexName(tables), ["tenant_id", "delivery_xid"]] as const,
							[auditTimeIndexName(tables), ["tenant_id", "occurred_at"]] as const,
						]
					: []),
			],
			undefined,
			allowMissingIndexes,
		),
		existingTableShapeSql(
			tables.idempotency,
			[
				...resource,
				["idempotency_key", "text", true],
				["idempotency_fingerprint", "text", true],
				["resulting_sharing_revision", "bigint", true],
				...upgradeColumns(strict, [
					["policy_version", "text", false],
					["actor_digest", "text", false],
					["created_at", "timestamp with time zone", true],
				]),
			],
			["tenant_id", "resource_id", "idempotency_key"],
			strict
				? [
						[`${tables.idempotency}_created_idx`, ["created_at"]],
						[`${tables.idempotency}_tenant_idx`, ["tenant_id", "created_at"]],
					]
				: [],
			undefined,
			allowMissingIndexes,
		),
		validateReplayActorSql(tables.idempotency),
		...(strict ? [idempotencyCreatedAtDefaultSql(tables.idempotency)] : []),
		existingTableShapeSql(
			tables.lifecycle,
			[
				...resource,
				["operation", "text", true],
				["idempotency_key", "text", true],
				["occurred_at", "timestamp with time zone", true],
			],
			["tenant_id", "resource_id", "operation", "idempotency_key"],
		),
		existingTableShapeSql(
			tables.importReceipt,
			[
				["tenant_id", tenantSqlType, true],
				["actor_type", "text", true],
				["actor_id", "text", true],
				["import_id", "text", true],
				["operation", "text", true],
				["chunk_index", "integer", true],
				["chunk_digest", "text", true],
				["plan_digest", "text", true],
				["digest", "text", true],
				["receipt", "text", true],
			],
			["tenant_id", "actor_type", "actor_id", "import_id", "operation", "chunk_index"],
		),
		existingTableShapeSql(
			tables.revisionFloor,
			[...resource, ["sharing_revision", "bigint", true]],
			["tenant_id", "resource_id"],
		),
	].join("\n");
}

/**
 * Upgrade DDL that runs only when the catalog says it is needed. PostgreSQL takes a table's lock
 * before it looks at `IF NOT EXISTS`, so an unguarded `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`
 * or `CREATE INDEX IF NOT EXISTS` on an up-to-date schema still takes `ACCESS EXCLUSIVE` (or
 * `SHARE`) and holds it until the migration transaction commits, stalling every query on that
 * table on every deploy. The catalog reads take no table lock. The DDL inside keeps its
 * `IF NOT EXISTS`, so a concurrent runner that got there first still makes it a no-op.
 */
function whenSql(condition: string, statements: string): string {
	return `DO $$
BEGIN
  IF ${condition} THEN
    ${statements}
  END IF;
END $$;`;
}

/** `relation` (quoted SQL) has the live column `column`, and `extra` holds for it. */
function hasColumnSql(relation: string, column: string, extra = ""): string {
	return `EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass(${sqlLiteral(relation)}) AND attname = ${sqlLiteral(column)} AND NOT attisdropped${extra}
  )`;
}

/** Add `column` to `relation` (quoted SQL) with `definition`, only when it is missing. */
export function addMissingColumnSql(relation: string, column: string, definition: string): string {
	return whenSql(
		`NOT ${hasColumnSql(relation, column)}`,
		`ALTER TABLE ${relation} ADD COLUMN IF NOT EXISTS ${quoteIdentifier(column)} ${definition};`,
	);
}

/**
 * Set `column`'s default to `expression` unless it already deparses to one of `accepted` (the
 * forms `pg_get_expr` prints for it). A form not listed only costs the lock this avoids.
 */
function setDefaultSql(
	relation: string,
	column: string,
	expression: string,
	accepted: readonly string[],
): string {
	return whenSql(
		`COALESCE((
    SELECT pg_get_expr(d.adbin, d.adrelid) FROM pg_attribute a
    JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = to_regclass(${sqlLiteral(relation)}) AND a.attname = ${sqlLiteral(column)} AND NOT a.attisdropped
  ), '') NOT IN (${accepted.map(sqlLiteral).join(", ")})`,
		`ALTER TABLE ${relation} ALTER COLUMN ${quoteIdentifier(column)} SET DEFAULT ${expression};`,
	);
}

/**
 * Make `column` `NOT NULL` after `backfill` (statements that fill its NULLs), only while it is still
 * nullable: once it is `NOT NULL` no row can need the backfill, and nothing runs. The branch takes
 * `ACCESS EXCLUSIVE` before the backfill, as the unguarded `ALTER TABLE` it replaces did: without
 * it, an older release's writer could commit a NULL after the backfill read the table, and
 * `SET NOT NULL` would then fail and roll the whole migration back.
 */
function setNotNullSql(relation: string, column: string, backfill = ""): string {
	return whenSql(
		`NOT ${hasColumnSql(relation, column, " AND attnotnull")}`,
		`LOCK TABLE ${relation} IN ACCESS EXCLUSIVE MODE;
    ${backfill}
    ALTER TABLE ${relation} ALTER COLUMN ${quoteIdentifier(column)} SET NOT NULL;`,
	);
}

/**
 * `CREATE INDEX IF NOT EXISTS index ON relation keys`, only when no relation named `index` exists in
 * `relation`'s schema, the same test `IF NOT EXISTS` applies. Shape checks run separately.
 */
export function createMissingIndexSql(relation: string, index: string, keys: string): string {
	return whenSql(
		`NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE relname = ${sqlLiteral(index)}
      AND relnamespace = (SELECT relnamespace FROM pg_class WHERE oid = to_regclass(${sqlLiteral(relation)}))
  )`,
		`CREATE INDEX IF NOT EXISTS ${quoteIdentifier(index)} ON ${relation} ${keys};`,
	);
}

/**
 * The idempotency `created_at` must default to the insert's transaction time: without a configured
 * clock the adapter leaves the column to its default, so a dropped default fails every insert and a
 * constant one (an old date) makes each new record prunable at once. Accepts the deparsed forms of
 * `DEFAULT now()` and `DEFAULT CURRENT_TIMESTAMP`; a missing column is left to the shape check.
 */
export function idempotencyCreatedAtDefaultSql(table: string): string {
	return `DO $$
DECLARE relation regclass := to_regclass(${sqlLiteral(quoteIdentifier(table))});
DECLARE actual_default text;
BEGIN
  IF relation IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = relation AND attname = 'created_at' AND NOT attisdropped
  ) THEN RETURN; END IF;
  SELECT pg_get_expr(d.adbin, d.adrelid) INTO actual_default
  FROM pg_attribute a
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = relation AND a.attname = 'created_at' AND NOT a.attisdropped;
  IF actual_default IS NULL OR actual_default NOT IN ('now()', 'CURRENT_TIMESTAMP') THEN
    RAISE EXCEPTION 'rolebook sharing table % column created_at must have DEFAULT now()', relation;
  END IF;
END $$;`;
}

/** A prior rollout may have added the revision column; never silently accept a conflicting one. */
function existingRevisionColumnSql(resourceTable: string, revision: string): string {
	return `DO $$
DECLARE relation regclass := to_regclass(${sqlLiteral(resourceTable)});
DECLARE actual_type text;
DECLARE actual_not_null boolean;
DECLARE actual_default text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)
    INTO actual_type, actual_not_null, actual_default
  FROM pg_attribute a
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = relation AND a.attname = ${sqlLiteral(revision.replaceAll('"', ""))} AND NOT a.attisdropped;
  IF actual_type IS NOT NULL AND (actual_type <> 'bigint' OR NOT actual_not_null) THEN
    RAISE EXCEPTION 'rolebook sharing revision column has incompatible type or nullability';
  END IF;
  -- Require a constant zero default, without evaluating arbitrary existing default
  -- expressions (which may be volatile or have side effects). Accept the deparsed forms
  -- of the generated DEFAULT 0 and of equivalent spellings such as DEFAULT 0::bigint,
  -- which PostgreSQL stores as (0)::bigint or '0'::bigint. No backslashes: the pattern
  -- must read the same under either standard_conforming_strings setting.
  IF actual_type IS NOT NULL AND (actual_default IS NULL OR actual_default !~ '^[(]?['']?0['']?[)]?(::bigint)?$') THEN
    RAISE EXCEPTION 'rolebook sharing revision column must have DEFAULT 0';
  END IF;
END $$;`;
}

/** Legacy installs may lack this column or permit NULL until the backfill runs. */
function existingLifecycleFingerprintSql(table: string): string {
	return `DO $$
DECLARE relation regclass := to_regclass(${sqlLiteral(quoteIdentifier(table))});
DECLARE actual_type text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod) INTO actual_type
  FROM pg_attribute a
  WHERE a.attrelid = relation AND a.attname = 'idempotency_fingerprint' AND NOT a.attisdropped;
  IF actual_type IS NOT NULL AND actual_type <> 'text' THEN
    RAISE EXCEPTION 'rolebook sharing table % has incompatible required column idempotency_fingerprint', relation;
  END IF;
END $$;`;
}

/**
 * Legacy installs may lack the revision a lifecycle command was authorized against; the upgrade
 * below adds it, and its earlier records stay `NULL`. An existing column of another type, or one
 * that refuses the `NULL` those records need, is rejected here, before any DDL runs.
 */
function existingLifecycleExpectedRevisionSql(table: string): string {
	return `DO $$
DECLARE relation regclass := to_regclass(${sqlLiteral(quoteIdentifier(table))});
DECLARE actual_type text;
DECLARE actual_not_null boolean;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull INTO actual_type, actual_not_null
  FROM pg_attribute a
  WHERE a.attrelid = relation AND a.attname = 'expected_sharing_revision' AND NOT a.attisdropped;
  IF actual_type IS NOT NULL AND (actual_type <> 'bigint' OR actual_not_null) THEN
    RAISE EXCEPTION 'rolebook sharing table % has incompatible required column expected_sharing_revision', relation;
  END IF;
END $$;`;
}

/**
 * Legacy installs may lack an optional expiry column; the upgrade steps add it, and its existing
 * rows stay `NULL` (permanent). An existing column of another type, or one that refuses the
 * `NULL` a permanent row needs, is rejected here, before any DDL runs.
 */
function existingNullableTimestampSql(table: string, column: string): string {
	return `DO $$
DECLARE relation regclass := to_regclass(${sqlLiteral(quoteIdentifier(table))});
DECLARE actual_type text;
DECLARE actual_not_null boolean;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull INTO actual_type, actual_not_null
  FROM pg_attribute a
  WHERE a.attrelid = relation AND a.attname = ${sqlLiteral(column)} AND NOT a.attisdropped;
  IF actual_type IS NOT NULL AND (actual_type <> 'timestamp with time zone' OR actual_not_null) THEN
    RAISE EXCEPTION 'rolebook sharing table % has incompatible required column ${column}', relation;
  END IF;
END $$;`;
}

/**
 * Legacy installs lack the incarnation columns; the upgrade step adds them. An existing column of
 * another type is rejected here, before any DDL runs, and so is an audit column that refuses the
 * `NULL` its unattributed legacy rows need. The owner column may be nullable here: the upgrade
 * fills and then requires it.
 */
function existingTextColumnSql(
	table: string,
	column: string,
	nullability: "any" | "nullable",
): string {
	const notNullCheck = nullability === "nullable" ? " OR actual_not_null" : "";
	return `DO $$
DECLARE relation regclass := to_regclass(${sqlLiteral(quoteIdentifier(table))});
DECLARE actual_type text;
DECLARE actual_not_null boolean;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod), a.attnotnull INTO actual_type, actual_not_null
  FROM pg_attribute a
  WHERE a.attrelid = relation AND a.attname = ${sqlLiteral(column)} AND NOT a.attisdropped;
  IF actual_type IS NOT NULL AND (actual_type <> 'text'${notNullCheck}) THEN
    RAISE EXCEPTION 'rolebook sharing table % has incompatible required column ${column}', relation;
  END IF;
END $$;`;
}

/**
 * Add the incarnation identifier to an existing install. The owner column is added with the
 * volatile default `gen_random_uuid()::text`, which gives every existing owner row its own
 * identifier. In the run that adds the audit column, and only then, the audit rows of each key
 * with a live owner are attributed to it, by the lifecycle events of the time: a row is stamped
 * only when it is at or after the key's latest `resource.initialized` event and after its latest
 * `resource.deleted` event (a bound whose event the key lacks does not apply). Earlier
 * incarnations' rows, and rows of keys with no owner, stay `NULL` and are never listed. Keying the
 * attribution on the audit column's absence means a rerun never hands unstamped rows to a later
 * incarnation, while a partial state (owner column present, audit column absent) still attributes.
 * The owner column then ends `NOT NULL` with its default (which keeps an owner row written by an
 * older release of this package valid), and the listing index is created.
 */
function incarnationColumnsSql(tables: SharingTableNames): string {
	const owner = quoteIdentifier(tables.owner);
	const audit = quoteIdentifier(tables.audit);
	return `${addMissingColumnSql(audit, "source", "text")}
${addMissingColumnSql(audit, "plan_digest", "text")}
${addMissingColumnSql(audit, "lineage_direct", "text")}
${addMissingColumnSql(audit, "lineage_witness", "text")}
${addMissingColumnSql(owner, "incarnation_id", "text DEFAULT gen_random_uuid()::text")}
${setDefaultSql(owner, "incarnation_id", "gen_random_uuid()::text", ["(gen_random_uuid())::text"])}
${setNotNullSql(owner, "incarnation_id", `UPDATE ${owner} SET incarnation_id = gen_random_uuid()::text WHERE incarnation_id IS NULL;`)}
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass(${sqlLiteral(audit)}) AND attname = 'incarnation_id' AND NOT attisdropped
  ) THEN
    ALTER TABLE ${audit} ADD COLUMN incarnation_id text;
    WITH bounds AS (
      SELECT tenant_id, resource_id,
        max(occurred_at) FILTER (WHERE action = 'resource.initialized') AS started_at,
        max(occurred_at) FILTER (WHERE action = 'resource.deleted') AS deleted_at
      FROM ${audit} GROUP BY tenant_id, resource_id
    )
    UPDATE ${audit} AS audit SET incarnation_id = ownership.incarnation_id
    FROM ${owner} AS ownership, bounds
    WHERE audit.tenant_id = ownership.tenant_id AND audit.resource_id = ownership.resource_id
      AND bounds.tenant_id = audit.tenant_id AND bounds.resource_id = audit.resource_id
      AND (bounds.started_at IS NULL OR audit.occurred_at >= bounds.started_at)
      AND (bounds.deleted_at IS NULL OR audit.occurred_at > bounds.deleted_at);
  END IF;
END $$;
${createMissingIndexSql(audit, `${tables.audit}_incarnation_idx`, "(tenant_id, resource_id, incarnation_id, occurred_at DESC)")}`;
}

/**
 * The commit-order position access-change delivery drains by. `occurred_at` is the module clock
 * read before the transaction, so two transactions can commit in the opposite order of their
 * timestamps and a cursor over it can pass a row that commits later. Each new audit row instead
 * records its writing transaction's ID (`pg_current_xact_id()`, a 64-bit `xid8` that never wraps).
 * A drainer reads only rows whose transaction ID is below the oldest transaction still running
 * (`pg_snapshot_xmin`), a prefix of `(delivery_xid, resource_id, event_id)` that no later commit
 * can add to. The step also records the cluster the positions belong to, in
 * `ACCESS_DELIVERY_ORIGIN_TABLE`.
 *
 * The default is a function every role may call, so a writer that can insert into the audit
 * table needs no further privilege, and a process of the previous release still writes positioned
 * rows. The column is added without a default and then given one, so existing rows keep `NULL`,
 * are never delivered, and the table is not rewritten; this step holds its `ACCESS EXCLUSIVE`
 * lock only for those catalog changes. The index is built by the next step, in its own
 * transaction. A column of that name with another type is refused before anything changes.
 */
function auditDeliveryPositionSql(tables: SharingTableNames): string {
	const audit = quoteIdentifier(tables.audit);
	const origin = quoteIdentifier(ACCESS_DELIVERY_ORIGIN_TABLE);
	return `CREATE TABLE IF NOT EXISTS ${origin} (
  audit_table text PRIMARY KEY,
  cluster_id text NOT NULL,
  epoch bigint NOT NULL DEFAULT 1 CHECK (epoch > 0)
);
DO $$
BEGIN
  -- Recorded once, when this table starts carrying positions. A role that may not read the
  -- cluster identity, or may not insert into an origin table another role owns, leaves it
  -- unrecorded; delivery then refuses (missing-origin) until a later run records it.
  INSERT INTO ${origin} (audit_table, cluster_id)
  SELECT ${sqlLiteral(tables.audit)}, system_identifier::text FROM pg_control_system()
  ON CONFLICT DO NOTHING;
EXCEPTION WHEN insufficient_privilege THEN
  NULL;
END $$;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass(${sqlLiteral(audit)}) AND attname = 'delivery_xid' AND NOT attisdropped
      AND (atttypid <> 'xid8'::regtype OR attnotnull)
  ) THEN
    RAISE EXCEPTION 'rolebook sharing table % has a delivery_xid column that is not a nullable xid8', ${sqlLiteral(audit)};
  END IF;
END $$;
${addMissingColumnSql(audit, "delivery_xid", "xid8")}
${setDefaultSql(audit, "delivery_xid", "pg_current_xact_id()", ["pg_current_xact_id()"])}`;
}

/**
 * The drainer's index, `(tenant_id, delivery_xid)`: a drain reads one tenant's rows past its
 * cursor, so it never walks other tenants' rows. Its own step, so the build holds only `SHARE`
 * (reads continue, writes wait) and not the column step's `ACCESS EXCLUSIVE`. An operator who
 * cannot pause writes for the build can create the same index first with
 * `CREATE INDEX CONCURRENTLY`; this step then finds it and does nothing.
 */
/**
 * One row per audit table: the cluster (`system_identifier`) on which its positions were first
 * written, recorded by the same step that starts writing them, and an epoch that a rebaseline
 * advances. A logical restore carries the rows to a cluster with another identity, which delivery
 * then refuses to drain until an operator adopts the cluster or rebaselines. Shared by every
 * resource, like the descriptor binding.
 */
export const ACCESS_DELIVERY_ORIGIN_TABLE = "rolebook_access_delivery_origin";

function auditDeliveryIndexSql(tables: SharingTableNames): string {
	return createMissingIndexSql(
		quoteIdentifier(tables.audit),
		auditDeliveryIndexName(tables),
		"(tenant_id, delivery_xid)",
	);
}

/** `<audit>_dpos_idx`: 24 bytes after the prefix, the longest suffix the 39-byte prefix allows. */
export function auditDeliveryIndexName(tables: SharingTableNames): string {
	const name = `${tables.audit}_dpos_idx`;
	assertIdentifierPart(name);
	return name;
}

/**
 * The audit reader's index, `(tenant_id, occurred_at)`: a page over all of one tenant's resources
 * reads only the instants it needs, in either direction, and sorts the rows of an equal instant. Not
 * partial, so it holds historical rows too. Built like `auditDeliveryIndexSql`: its own step holds
 * only `SHARE`, and an operator can create the index first with `CREATE INDEX CONCURRENTLY`.
 */
function auditTimeIndexSql(tables: SharingTableNames): string {
	return createMissingIndexSql(
		quoteIdentifier(tables.audit),
		auditTimeIndexName(tables),
		"(tenant_id, occurred_at)",
	);
}

/** `<audit>_time_idx`: as long as the delivery index's suffix, so it fits every allowed prefix. */
function auditTimeIndexName(tables: SharingTableNames): string {
	const name = `${tables.audit}_time_idx`;
	assertIdentifierPart(name);
	return name;
}

function migrationSqlContext(descriptor: PostgresResourceDescriptor) {
	const types = normalizePostgresResourceSqlTypes(descriptor);
	return {
		...types,
		tables: sharingTables(descriptor),
		resourceTable: quoteIdentifier(descriptor.table),
		tenant: quoteIdentifier(descriptor.tenantColumn),
		id: quoteIdentifier(descriptor.idColumn),
		revision: quoteIdentifier(descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision"),
		revisionColumn: descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision",
		bindingValue: sqlLiteral(descriptorBinding(descriptor)),
		prefixValue: sqlLiteral(descriptor.sharingTablePrefix),
	};
}

type MigrationSqlContext = ReturnType<typeof migrationSqlContext>;

/** The descriptor's explicit profile, or a migration-time error (never an ambient default). */
function requiredHierarchyProfile(descriptor: PostgresResourceDescriptor): HierarchyControlProfile {
	const profile = descriptorHierarchyProfile(descriptor);
	if (!profile)
		throw new Error(
			"rolebook sharing migrations need an explicit hierarchy control schema: set hierarchyControl.schema or use a schema-qualified resource table",
		);
	return profile;
}

/**
 * The immutable descriptor → control-profile binding, in one step after the sharing tables exist:
 * the family's own binding row gets the profile columns (set once, never changed), and the
 * profile's qualified registry records the descriptor identity, resource type and the schemas its
 * resource and sharing tables resolve to now. Any disagreement with an existing binding refuses.
 */
function hierarchyProfileBindingSql(
	descriptor: PostgresResourceDescriptor,
	context: MigrationSqlContext,
): string {
	const profile = requiredHierarchyProfile(descriptor);
	const control = hierarchyControlTables(profile);
	const { tables, resourceTable, prefixValue, bindingValue } = context;
	const binding = quoteIdentifier(tables.binding);
	const registry = quoteIdentifier(control.descriptorProfile);
	const profileId = sqlLiteral(control.profileId);
	const ownerTable = sqlLiteral(quoteIdentifier(tables.owner));
	const guardFunction = quoteIdentifier([
		profile.schema,
		`${profile.prefix}_binding_profile_guard`,
	]);
	// C0-2: READ COMMITTED is the step's FIRST statement (right after the runner's `SET LOCAL
	// lock_timeout`, before any DDL takes a snapshot) and is asserted before the T0 lock, so the
	// admission check after the T0 wait reads a fresh snapshot whatever the role/database default.
	return `SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
${addMissingColumnSql(binding, "hierarchy_control_schema", "text")}
${addMissingColumnSql(binding, "hierarchy_control_prefix", "text")}
${addMissingColumnSql(binding, "hierarchy_control_profile_id", "text")}
CREATE OR REPLACE FUNCTION ${guardFunction}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.hierarchy_control_profile_id IS NOT NULL AND (
    NEW.hierarchy_control_profile_id IS DISTINCT FROM OLD.hierarchy_control_profile_id
    OR NEW.hierarchy_control_schema IS DISTINCT FROM OLD.hierarchy_control_schema
    OR NEW.hierarchy_control_prefix IS DISTINCT FROM OLD.hierarchy_control_prefix) THEN
    RAISE EXCEPTION 'rolebook sharing hierarchy control binding is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass(${sqlLiteral(binding)})
      AND tgname = 'rolebook_binding_profile_immutable' AND NOT tgisinternal
  ) THEN
    EXECUTE ${sqlLiteral(`CREATE TRIGGER "rolebook_binding_profile_immutable" BEFORE UPDATE ON ${binding} FOR EACH ROW EXECUTE FUNCTION ${guardFunction}()`)};
  END IF;
END $$;
DO $$
DECLARE bound_profile text;
DECLARE resource_namespace text;
DECLARE sharing_namespace text;
DECLARE registered record;
DECLARE prior regclass;
DECLARE prior_rows boolean;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'rolebook hierarchy descriptor adoption requires READ COMMITTED';
  END IF;
  SELECT n.nspname INTO resource_namespace FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass(${sqlLiteral(resourceTable)});
  SELECT n.nspname INTO sharing_namespace FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass(${ownerTable});
  IF resource_namespace IS NULL OR sharing_namespace IS NULL THEN
    RAISE EXCEPTION 'rolebook sharing descriptor tables do not resolve for the hierarchy binding';
  END IF;
  SELECT hierarchy_control_profile_id INTO bound_profile FROM ${binding}
  WHERE sharing_table_prefix = ${prefixValue} FOR UPDATE;
  IF bound_profile IS NOT NULL AND bound_profile <> ${profileId} THEN
    RAISE EXCEPTION 'rolebook sharing descriptor is already bound to another hierarchy control profile';
  END IF;
  IF bound_profile IS NULL OR NOT EXISTS (SELECT 1 FROM ${registry} WHERE sharing_table_prefix = ${prefixValue}) THEN
    -- First adoption or registration (persistence #4): never behind an existing admission or
    -- IN-7 receipt of the target profile. An identical, already-bound rerun skips this block and
    -- takes no lock. The lock serializes with enrollment, which takes SHARE on the registry before
    -- its first snapshot; the admission check below runs after it (a fresh READ COMMITTED snapshot).
    LOCK TABLE ${registry} IN SHARE ROW EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM ${quoteIdentifier(control.admission)}) THEN
      RAISE EXCEPTION 'rolebook sharing descriptor cannot be adopted into a hierarchy control profile that already has admitted tenants'
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    -- Unreleased pre-profile builds kept admission in unprefixed tables: authority recorded there
    -- cannot be proved equivalent to this profile, so adoption refuses rather than guessing.
    FOREACH prior IN ARRAY ARRAY[
      to_regclass(format('%I.%I', ${sqlLiteral(profile.schema)}, 'rolebook_hierarchy_admission')),
      to_regclass(format('%I.%I', sharing_namespace, 'rolebook_hierarchy_admission'))
    ] LOOP
      IF prior IS NOT NULL AND prior <> to_regclass(${sqlLiteral(quoteIdentifier(control.admission))}) THEN
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s)', prior) INTO prior_rows;
        IF prior_rows THEN
          RAISE EXCEPTION 'rolebook sharing descriptor cannot be adopted over an unproven prior hierarchy authority (%)', prior
            USING ERRCODE = 'object_not_in_prerequisite_state';
        END IF;
      END IF;
    END LOOP;
    UPDATE ${binding} SET hierarchy_control_schema = ${sqlLiteral(profile.schema)},
      hierarchy_control_prefix = ${sqlLiteral(profile.prefix)}, hierarchy_control_profile_id = ${profileId}
    WHERE sharing_table_prefix = ${prefixValue} AND hierarchy_control_profile_id IS NULL;
  END IF;
  INSERT INTO ${registry} (sharing_table_prefix, resource_type, descriptor_binding, resource_schema, sharing_schema, profile_id)
  VALUES (${prefixValue}, ${sqlLiteral(descriptor.resourceType)}, ${bindingValue}, resource_namespace, sharing_namespace, ${profileId})
  ON CONFLICT (sharing_table_prefix) DO NOTHING;
  SELECT * INTO registered FROM ${registry} WHERE sharing_table_prefix = ${prefixValue};
  IF registered.resource_type <> ${sqlLiteral(descriptor.resourceType)} OR registered.descriptor_binding <> ${bindingValue}
    OR registered.resource_schema <> resource_namespace OR registered.sharing_schema <> sharing_namespace
    OR registered.profile_id <> ${profileId} THEN
    RAISE EXCEPTION 'rolebook sharing descriptor disagrees with its immutable hierarchy profile registration';
  END IF;
END $$;`;
}

/** Prove descriptor ownership before adopting or changing an existing sharing family. */
function descriptorBindingSql(context: MigrationSqlContext): string {
	const { tables, resourceTable, tenant, id, bindingValue, prefixValue } = context;
	const binding = quoteIdentifier(tables.binding);
	return `CREATE TABLE IF NOT EXISTS ${binding} (
  sharing_table_prefix text PRIMARY KEY,
  descriptor_binding text NOT NULL
);
DO $$
DECLARE existing_binding text;
DECLARE child_name text;
DECLARE child_relation regclass;
DECLARE live_tables integer := 0;
DECLARE family_residue integer := 0;
DECLARE touching integer;
DECLARE exact integer;
BEGIN
  FOREACH child_name IN ARRAY ARRAY[${[
		tables.owner,
		tables.member,
		tables.invitation,
		tables.idempotency,
	]
		.map((table) => sqlLiteral(quoteIdentifier(table)))
		.join(", ")}] LOOP
    child_relation := to_regclass(child_name);
    IF child_relation IS NOT NULL THEN
      live_tables := live_tables + 1;
      SELECT count(*) INTO touching FROM pg_constraint c
      WHERE c.conrelid = child_relation AND c.contype = 'f'
        AND (array_position(c.conkey, (SELECT attnum FROM pg_attribute WHERE attrelid = child_relation AND attname = 'tenant_id' AND NOT attisdropped)) IS NOT NULL
          OR array_position(c.conkey, (SELECT attnum FROM pg_attribute WHERE attrelid = child_relation AND attname = 'resource_id' AND NOT attisdropped)) IS NOT NULL);
      SELECT count(*) INTO exact FROM pg_constraint c
      WHERE c.conrelid = child_relation AND c.contype = 'f'
        AND c.conkey = ARRAY[
          (SELECT attnum FROM pg_attribute WHERE attrelid = child_relation AND attname = 'tenant_id' AND NOT attisdropped),
          (SELECT attnum FROM pg_attribute WHERE attrelid = child_relation AND attname = 'resource_id' AND NOT attisdropped)
        ]::smallint[]
        AND c.confrelid = ${sqlLiteral(resourceTable)}::regclass
        AND c.confkey = ARRAY[
          (SELECT attnum FROM pg_attribute WHERE attrelid = ${sqlLiteral(resourceTable)}::regclass AND attname = ${sqlLiteral(tenant.replaceAll('"', ""))} AND NOT attisdropped),
          (SELECT attnum FROM pg_attribute WHERE attrelid = ${sqlLiteral(resourceTable)}::regclass AND attname = ${sqlLiteral(id.replaceAll('"', ""))} AND NOT attisdropped)
        ]::smallint[]
        AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred AND c.confmatchtype = 's'
        AND c.confdeltype = 'c' AND c.confupdtype IN ('a', 'c', 'r');
      IF touching <> 1 OR exact <> 1 THEN
        RAISE EXCEPTION 'legacy rolebook sharing family has an invalid concrete FK';
      END IF;
    END IF;
  END LOOP;
  SELECT descriptor_binding INTO existing_binding
  FROM ${binding} WHERE sharing_table_prefix = ${prefixValue} FOR UPDATE;
  IF existing_binding IS NOT NULL AND existing_binding <> ${bindingValue} THEN
    RAISE EXCEPTION 'rolebook sharing prefix is already bound to another concrete descriptor';
  END IF;
  SELECT pg_catalog.count(*) INTO family_residue
  FROM pg_catalog.unnest(ARRAY[${[
		tables.audit,
		tables.lifecycle,
		tables.revisionFloor,
		tables.importReceipt,
	]
		.map((table) => sqlLiteral(quoteIdentifier(table)))
		.join(", ")}]::text[]) AS residue(name)
  WHERE pg_catalog.to_regclass(residue.name) IS NOT NULL;
  IF family_residue > 0 AND existing_binding IS DISTINCT FROM ${bindingValue} THEN
    RAISE EXCEPTION 'rolebook sharing audit/lifecycle residue requires its exact descriptor binding';
  END IF;
  INSERT INTO ${binding} (sharing_table_prefix, descriptor_binding)
  VALUES (${prefixValue}, ${bindingValue}) ON CONFLICT (sharing_table_prefix) DO NOTHING;
  SELECT descriptor_binding INTO existing_binding
  FROM ${binding} WHERE sharing_table_prefix = ${prefixValue} FOR UPDATE;
  IF existing_binding <> ${bindingValue} THEN
    RAISE EXCEPTION 'rolebook sharing prefix is already bound to another concrete descriptor';
  END IF;
END $$;`;
}

/**
 * The revision floor has no foreign key, so it outlives a deleted or moved resource. It is created
 * and backfilled in one step, only when absent: every initialized resource contributes its current
 * revision, the highest one a snapshot of it can carry. A rerun finds the table and leaves it to
 * the drift checks. Revisions of resources deleted before this table existed are not recoverable.
 */
function revisionFloorSql(context: MigrationSqlContext): string {
	const { tables, tenantSqlType, resourceSqlType, resourceTable, tenant, id, revision } = context;
	const revisionFloor = quoteIdentifier(tables.revisionFloor);
	return `DO $$
BEGIN
  IF to_regclass(${sqlLiteral(revisionFloor)}) IS NULL THEN
    CREATE TABLE ${revisionFloor} (
      tenant_id ${tenantSqlType} NOT NULL,
      resource_id ${resourceSqlType} NOT NULL,
      sharing_revision bigint NOT NULL,
      PRIMARY KEY (tenant_id, resource_id)
    );
    INSERT INTO ${revisionFloor} (tenant_id, resource_id, sharing_revision)
    SELECT application_row.${tenant}, application_row.${id}, application_row.${revision}
    FROM ${resourceTable} AS application_row
    JOIN ${quoteIdentifier(tables.owner)} AS ownership
      ON ownership.tenant_id = application_row.${tenant} AND ownership.resource_id = application_row.${id};
  END IF;
END $$;`;
}

/** Keep fresh table definitions separate from upgrade order and existing-schema checks. */
function sharingTableMigrations(context: MigrationSqlContext): readonly ResourceSharingMigration[] {
	const { tables, tenantSqlType, resourceSqlType, resourceTable, tenant, id } = context;
	const owner = quoteIdentifier(tables.owner);
	const member = quoteIdentifier(tables.member);
	const invitation = quoteIdentifier(tables.invitation);
	const audit = quoteIdentifier(tables.audit);
	const idempotency = quoteIdentifier(tables.idempotency);
	const lifecycle = quoteIdentifier(tables.lifecycle);
	const foreignKey = (table: string) =>
		`CONSTRAINT ${foreignKeyName(table)} FOREIGN KEY (tenant_id, resource_id) REFERENCES ${resourceTable} (${tenant}, ${id}) ON DELETE CASCADE ON UPDATE RESTRICT`;
	return [
		{
			name: `${tables.owner}:owner`,
			sql: `CREATE TABLE IF NOT EXISTS ${owner} (
  tenant_id ${tenantSqlType} NOT NULL,
  resource_id ${resourceSqlType} NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  created_at timestamptz NOT NULL,
  created_by_type text NOT NULL,
  created_by_id text NOT NULL,
  incarnation_id text NOT NULL DEFAULT gen_random_uuid()::text,
  PRIMARY KEY (tenant_id, resource_id),
  ${foreignKey(tables.owner)}
);
${createMissingIndexSql(owner, `${tables.owner}_subject_idx`, "(tenant_id, subject_type, subject_id, resource_id)")}`,
		},
		{
			name: `${tables.owner}:member`,
			sql: `CREATE TABLE IF NOT EXISTS ${member} (
  tenant_id ${tenantSqlType} NOT NULL,
  resource_id ${resourceSqlType} NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  role text NOT NULL,
  created_at timestamptz NOT NULL,
  created_by_type text NOT NULL,
  created_by_id text NOT NULL,
  expires_at timestamptz,
  PRIMARY KEY (tenant_id, resource_id, subject_type, subject_id),
  ${foreignKey(tables.member)}
);
${createMissingIndexSql(member, `${tables.member}_subject_idx`, "(tenant_id, subject_type, subject_id, resource_id)")}`,
		},
		{
			name: `${tables.owner}:invitation`,
			sql: `CREATE TABLE IF NOT EXISTS ${invitation} (
  tenant_id ${tenantSqlType} NOT NULL,
  resource_id ${resourceSqlType} NOT NULL,
  invitation_id text NOT NULL,
  recipient_subject_type text,
  recipient_subject_id text,
  recipient_email text,
  role text NOT NULL,
  token_digest text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  created_by_type text NOT NULL,
  created_by_id text NOT NULL,
  consumed_at timestamptz,
  consumed_by_type text,
  consumed_by_id text,
  revoked_at timestamptz,
  revoked_by_type text,
  revoked_by_id text,
  membership_expires_at timestamptz,
  PRIMARY KEY (tenant_id, resource_id, invitation_id),
  CHECK (${RECIPIENT_CHECK}),
  ${foreignKey(tables.invitation)}
);`,
		},
		{
			name: `${tables.owner}:audit`,
			sql: `CREATE TABLE IF NOT EXISTS ${audit} (
  event_id text NOT NULL,
  tenant_id ${tenantSqlType} NOT NULL,
  resource_id ${resourceSqlType} NOT NULL,
  actor_type text NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL,
  subject_type text,
  subject_id text,
  invitation_id text,
  from_tenant_id text,
  to_tenant_id text,
  occurred_at timestamptz NOT NULL,
  idempotency_key text NOT NULL,
  incarnation_id text,
  source text,
 plan_digest text,
 lineage_direct text,
  lineage_witness text,
  PRIMARY KEY (tenant_id, resource_id, event_id)
);
${createMissingIndexSql(audit, `${tables.audit}_resource_idx`, "(tenant_id, resource_id, occurred_at DESC)")}`,
		},
		{
			name: `${tables.owner}:idempotency`,
			sql: `CREATE TABLE IF NOT EXISTS ${idempotency} (
  tenant_id ${tenantSqlType} NOT NULL,
  resource_id ${resourceSqlType} NOT NULL,
  idempotency_key text NOT NULL,
  idempotency_fingerprint text NOT NULL,
  resulting_sharing_revision bigint NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, idempotency_key),
  ${foreignKey(tables.idempotency)}
);`,
		},
		{
			name: `${tables.owner}:lifecycle`,
			sql: `CREATE TABLE IF NOT EXISTS ${lifecycle} (
  tenant_id ${tenantSqlType} NOT NULL,
  resource_id ${resourceSqlType} NOT NULL,
  operation text NOT NULL,
  idempotency_key text NOT NULL,
	  idempotency_fingerprint text NOT NULL,
  expected_sharing_revision bigint,
  occurred_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, resource_id, operation, idempotency_key)
);`,
		},
		{
			name: `${tables.owner}:import-receipt`,
			sql: `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(tables.importReceipt)} (tenant_id ${tenantSqlType} NOT NULL, actor_type text NOT NULL, actor_id text NOT NULL, import_id text NOT NULL, operation text NOT NULL, chunk_index integer NOT NULL, chunk_digest text NOT NULL, plan_digest text NOT NULL, digest text NOT NULL, receipt text NOT NULL, PRIMARY KEY (tenant_id,actor_type,actor_id,import_id,operation,chunk_index))`,
		},
		{ name: `${tables.owner}:revision-floor`, sql: revisionFloorSql(context) },
	];
}

export function postgresExplicitSchema(
	descriptor: PostgresResourceDescriptor,
	feature: "governance" | "delegation",
): string {
	const parts = identifierParts(descriptor.table);
	if (parts.length >= 2) {
		const schema = parts[parts.length - 2];
		if (schema) return schema;
	}
	const profile = descriptorHierarchyProfile(descriptor);
	if (!profile) {
		throw new Error(
			`rolebook sharing ${feature} migrations need an explicit schema: qualify the resource table or set hierarchyControl.schema`,
		);
	}
	return profile.schema;
}

function governanceOwnerSteps(
	descriptor: PostgresResourceDescriptor,
	owner: string,
): readonly ResourceSharingMigration[] {
	const governance = descriptor.governance;
	if (!governance) return [];
	const schema = postgresExplicitSchema(descriptor, "governance");
	const tablePrefix = governance.tablePrefix;
	const names = postgresGovernanceTableNames(tablePrefix);
	const tables = [names.request, names.approval, names.consent, names.outcome];
	return [
		{
			name: `${owner}:governance`,
			sql: "-- rolebook governance relations are created or admitted by applyPostgresGovernanceMigrations",
			apply: (executor) =>
				applyPostgresGovernanceMigrations(executor as ParameterizedSqlExecutor, {
					schema,
					tablePrefix,
				}),
			relations: Object.freeze([
				...tables.map((name) => Object.freeze({ schema, name, kind: "table" as const })),
				...[
					...tables.map((table) => `${table}_pk`),
					names.requestExecutionKey,
					names.outcomeOneReceipt,
				].map((name) => Object.freeze({ schema, name, kind: "index" as const })),
			]),
		},
	];
}

function delegationOwnerSteps(
	descriptor: PostgresResourceDescriptor,
): readonly ResourceSharingMigration[] {
	const delegation = descriptor.delegation;
	if (!delegation) return [];
	const schema = delegation.schema ?? postgresExplicitSchema(descriptor, "delegation");
	return createPostgresDelegationMigrations({
		tablePrefix: delegation.tablePrefix,
		schema,
	});
}

/**
 * Generates a migration for one concrete application table. Live sharing rows
 * have a composite foreign key to `(tenant, resource)` that cascades deletes and
 * restricts key changes; audit, lifecycle, and revision-floor records deliberately
 * survive a resource deletion and are not authorization state.
 * When `descriptor.governance` is set, the last step admits those relations through
 * `applyPostgresGovernanceMigrations`. Without `governance`, the step list is unchanged.
 */
export function createResourceSharingMigrations(
	descriptor: PostgresResourceDescriptor,
): readonly ResourceSharingMigration[] {
	const context = migrationSqlContext(descriptor);
	const {
		tables,
		tenantSqlType,
		resourceSqlType,
		resourceTable,
		tenant,
		id,
		revision,
		revisionColumn,
	} = context;
	const lifecycle = quoteIdentifier(tables.lifecycle);
	return Object.freeze([
		{ name: `${tables.owner}:binding`, sql: descriptorBindingSql(context) },
		{
			name: `${tables.owner}:tenant-resource-key`,
			sql: parentUniqueIndexSql(`${tables.owner}_resource_key`, resourceTable, tenant, id),
		},
		{
			name: `${tables.owner}:existing-schema-validation`,
			sql: existingSharingSchemaSql(tables, tenantSqlType, resourceSqlType),
		},
		{
			name: `${tables.owner}:existing-revision-validation`,
			sql: existingRevisionColumnSql(resourceTable, revision),
		},
		{
			name: `${tables.owner}:existing-lifecycle-fingerprint-validation`,
			sql: existingLifecycleFingerprintSql(tables.lifecycle),
		},
		{
			name: `${tables.owner}:existing-lifecycle-expected-revision-validation`,
			sql: existingLifecycleExpectedRevisionSql(tables.lifecycle),
		},
		{
			name: `${tables.owner}:existing-member-expiry-validation`,
			sql: existingNullableTimestampSql(tables.member, "expires_at"),
		},
		{
			name: `${tables.owner}:existing-invitation-membership-expiry-validation`,
			sql: existingNullableTimestampSql(tables.invitation, "membership_expires_at"),
		},
		{
			name: `${tables.owner}:existing-incarnation-validation`,
			sql: `${existingTextColumnSql(tables.owner, "incarnation_id", "any")}
${existingTextColumnSql(tables.audit, "incarnation_id", "nullable")}`,
		},
		{
			name: `${tables.owner}:revision`,
			sql: addMissingColumnSql(resourceTable, revisionColumn, "bigint NOT NULL DEFAULT 0"),
		},
		...sharingTableMigrations(context),
		{
			name: `${tables.owner}:lifecycle-idempotency-fingerprint`,
			sql: `${addMissingColumnSql(lifecycle, "idempotency_fingerprint", "text")}
${setNotNullSql(
	lifecycle,
	"idempotency_fingerprint",
	`UPDATE ${lifecycle} SET idempotency_fingerprint = 'legacy:' || idempotency_key WHERE idempotency_fingerprint IS NULL;`,
)}`,
		},
		{
			// Records written before this column existed keep NULL: they replay by fingerprint alone.
			name: `${tables.owner}:lifecycle-expected-sharing-revision`,
			sql: addMissingColumnSql(lifecycle, "expected_sharing_revision", "bigint"),
		},
		{
			name: `${tables.owner}:lifecycle-schema-validation`,
			sql: existingTableShapeSql(
				tables.lifecycle,
				[
					["idempotency_fingerprint", "text", true],
					["expected_sharing_revision", "bigint", false],
				],
				["tenant_id", "resource_id", "operation", "idempotency_key"],
			),
		},
		{
			// Rows written before these columns existed keep NULL: permanent memberships, and
			// invitations whose accepted membership is permanent.
			name: `${tables.owner}:membership-expiry-columns`,
			sql: `${addMissingColumnSql(quoteIdentifier(tables.member), "expires_at", "timestamptz")}
${addMissingColumnSql(quoteIdentifier(tables.invitation), "membership_expires_at", "timestamptz")}`,
		},
		{ name: `${tables.owner}:incarnation-columns`, sql: incarnationColumnsSql(tables) },
		{ name: `${tables.owner}:audit-delivery-position`, sql: auditDeliveryPositionSql(tables) },
		{ name: `${tables.owner}:audit-delivery-index`, sql: auditDeliveryIndexSql(tables) },
		{ name: `${tables.owner}:audit-time-index`, sql: auditTimeIndexSql(tables) },
		{
			name: `${tables.owner}:idempotency-policy-version`,
			sql: `${addMissingColumnSql(quoteIdentifier(tables.idempotency), "policy_version", "text")}
${existingTableShapeSql(
	tables.idempotency,
	[["policy_version", "text", false]],
	["tenant_id", "resource_id", "idempotency_key"],
)}`,
		},
		{
			name: `${tables.owner}:idempotency-actor`,
			sql: `${addMissingColumnSql(quoteIdentifier(tables.idempotency), "actor_digest", "text")}
${validateReplayActorSql(tables.idempotency)}`,
		},
		{
			// When each idempotency record was written, so pruneSettledRecords can expire it. Existing
			// rows take the migration instant, so none becomes prunable before a full retention passes
			// by the database clock. Every run repairs a missing or different default (clock-less
			// inserts rely on it) and keeps an equivalent `CURRENT_TIMESTAMP`.
			// An all-tenants prune walks `created_at_idx`; a tenant-scoped one walks `tenant_idx`.
			name: `${tables.owner}:idempotency-created-at`,
			sql: `${addMissingColumnSql(quoteIdentifier(tables.idempotency), "created_at", "timestamptz NOT NULL DEFAULT now()")}
${setDefaultSql(quoteIdentifier(tables.idempotency), "created_at", "now()", ["now()", "CURRENT_TIMESTAMP"])}
${createMissingIndexSql(quoteIdentifier(tables.idempotency), `${tables.idempotency}_created_idx`, "(created_at)")}
${createMissingIndexSql(quoteIdentifier(tables.idempotency), `${tables.idempotency}_tenant_idx`, "(tenant_id, created_at)")}
${existingTableShapeSql(
	tables.idempotency,
	[["created_at", "timestamp with time zone", true]],
	["tenant_id", "resource_id", "idempotency_key"],
	[
		[`${tables.idempotency}_created_idx`, ["created_at"]],
		[`${tables.idempotency}_tenant_idx`, ["tenant_id", "created_at"]],
	],
	undefined,
	false,
)}
${idempotencyCreatedAtDefaultSql(tables.idempotency)}`,
		},
		{
			name: `${tables.owner}:schema-validation`,
			sql: existingSharingSchemaSql(tables, tenantSqlType, resourceSqlType, true),
		},
		{
			name: `${tables.owner}:live-fk-upgrade`,
			sql: upgradeForeignKeySql(
				[tables.owner, tables.member, tables.invitation, tables.idempotency],
				resourceTable,
				tenant,
				id,
			),
		},
		// R6: the descriptor's explicit hierarchy control profile (writer barrier and admission
		// control every adapter writer takes), then the immutable descriptor → profile binding.
		// Idempotent; never dropped by a per-resource rollback.
		...createHierarchyControlMigrations(requiredHierarchyProfile(descriptor)),
		{
			name: `${tables.owner}:hierarchy-control-binding`,
			sql: hierarchyProfileBindingSql(descriptor, context),
		},
		...governanceOwnerSteps(descriptor, tables.owner),
		...delegationOwnerSteps(descriptor),
	]);
}

/**
 * Produces ordered, executable down steps for the tables owned by this package.
 * It intentionally never drops the application table's sharing-revision column
 * or the `(tenant, resource)` unique index: either may be used by application
 * code or a later sharing rollout. Resource rows, prior-store data, and raw
 * invitation secrets cannot be reconstructed by these statements.
 */
export function createResourceSharingRollbackMigrations(
	descriptor: PostgresResourceDescriptor,
	options: ResourceSharingRollbackOptions = {},
): readonly ResourceSharingRollbackMigration[] {
	const tables = sharingTables(descriptor);
	const binding = quoteIdentifier(tables.binding);
	const bindingValue = sqlLiteral(descriptorBinding(descriptor));
	const prefixValue = sqlLiteral(descriptor.sharingTablePrefix);
	const bindingCheck: ResourceSharingRollbackMigration = Object.freeze({
		name: `${tables.owner}:rollback-binding`,
		sql: `DO $$
DECLARE existing_binding text;
DECLARE family_residue boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.unnest(ARRAY[${[
			tables.owner,
			tables.member,
			tables.invitation,
			tables.audit,
			tables.idempotency,
			tables.lifecycle,
			tables.importReceipt,
			tables.revisionFloor,
		]
			.map((table) => sqlLiteral(quoteIdentifier(table)))
			.join(", ")}]::text[]) AS residue(name)
    WHERE pg_catalog.to_regclass(residue.name) IS NOT NULL
  ) INTO family_residue;
  IF pg_catalog.to_regclass(${sqlLiteral(binding)}) IS NULL THEN
    IF family_residue THEN
      RAISE EXCEPTION 'rolebook sharing rollback requires its exact descriptor binding';
    END IF;
    RETURN;
  END IF;
  SELECT descriptor_binding INTO existing_binding
  FROM ${binding} WHERE sharing_table_prefix = ${prefixValue} FOR UPDATE;
  IF existing_binding IS NULL THEN
    IF family_residue THEN
      RAISE EXCEPTION 'rolebook sharing rollback requires its exact descriptor binding';
    END IF;
  ELSIF existing_binding <> ${bindingValue} THEN
    RAISE EXCEPTION 'rolebook sharing rollback prefix is bound to another concrete descriptor';
  END IF;
END $$;`,
	});
	const liveTables: readonly [string, string][] = [
		[
			tables.revisionFloor,
			"Revision floors are removed. A resource re-created under a deleted resource's ID can repeat that resource's sharing revisions.",
		],
		[
			tables.lifecycle,
			"Lifecycle replay protection is removed. A retried old deletion or move can no longer be recognized.",
		],
		[
			tables.idempotency,
			"Mutation replay protection is removed. Do not resume sharing writes until the restored store owns idempotency.",
		],
		[tables.invitation, "Invitation token digests are removed; raw secrets were never stored."],
		[tables.member, "Current member state is removed."],
		[tables.owner, "Current owner state is removed."],
		[tables.importReceipt, "Import and rollback receipts are removed."],
	];
	const rollback: ResourceSharingRollbackMigration[] = [
		bindingCheck,
		...liveTables.map(([table, dataLoss]) =>
			Object.freeze({
				name: `${table}:drop`,
				sql: `DROP TABLE IF EXISTS ${quoteIdentifier(table)};`,
				...(dataLoss ? { dataLoss } : {}),
			}),
		),
	];
	if (options.dropAudit) {
		rollback.push(
			Object.freeze({
				name: `${tables.audit}:drop`,
				sql: `DROP TABLE IF EXISTS ${quoteIdentifier(tables.audit)};`,
				dataLoss: "Audit history is permanently removed; export it before running this step.",
			}),
		);
	}
	return Object.freeze(rollback);
}
