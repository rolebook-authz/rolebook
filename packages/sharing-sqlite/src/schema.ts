/**
 * The pure half of the SQLite sharing migration: descriptor validation, the names and SQL text it
 * derives, and the ordered DDL and rollback statements. Nothing here touches a database. The
 * stateful half (catalog inspection, validation, collation probing, the transactional apply, and
 * the rollback runner) is `migrate.ts`. Its entry points are re-exported here, so imports of this
 * module keep resolving them.
 */
import type { TrustedResource } from "@rolebook/core";
// Call-time use only: delegation-migrations imports quoteIdentifier from this module.
import { createSqliteDelegationMigrations } from "./delegation-migrations.js";
// Call-time use only, so the module cycle (hierarchy-store imports this module) is safe.
import {
	createHierarchyControlMigrations,
	createHierarchyProfileBindingMigrations,
	descriptorControlPrefix,
} from "./hierarchy-store.js";

// Call-time use only: migrate imports this module and reads none of it while being evaluated.
export {
	applyResourceSharingMigrations,
	applyResourceSharingRollbackMigrations,
	idempotencyPruneIndexesReady,
	resourceKeyGuardState,
} from "./migrate.js";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_IDENTIFIER_BYTES = 63;
/**
 * SQLite folds identifier case, so two prefixes that differ only in case would name the same
 * tables while binding as different descriptors. A lowercase-only prefix makes the binding exact.
 */
const SHARING_TABLE_PREFIX = /^[a-z_][a-z0-9_]*$/;
/**
 * The resource-type grammar `defineSharing` enforces. It is not the SQL identifier grammar: a
 * sharing resource type may be up to 128 characters long.
 */
const RESOURCE_TYPE = /^[a-z][a-z0-9_]{0,127}$/;

/** A table name, optionally qualified by an attached schema (`["auth", "member"]`). */
export type QualifiedIdentifier = string | readonly string[];

export interface SqliteResourceDescriptor {
	/** Must match the resource type registered in `defineSharing`. */
	readonly resourceType: string;
	/**
	 * Concrete application table in the `main` schema, as one unqualified identifier. SQLite
	 * foreign keys cannot cross schemas, so the sharing tables are created beside it.
	 */
	readonly table: string;
	/** A `TEXT` column. */
	readonly tenantColumn: string;
	/** A `TEXT` column with the default `BINARY` collation; candidates page in its byte order. */
	readonly idColumn: string;
	/** Application-maintained version which changes when authorization facts change. */
	readonly resourceVersionColumn: string;
	/** Added to the application table by the generated migration unless overridden. */
	readonly sharingRevisionColumn?: string;
	/** Converts a tenant-scoped application row into Rolebook's trusted snapshot. */
	readonly resourceFromRow: (row: Readonly<Record<string, unknown>>) => TrustedResource;
	/**
	 * Return a stable opaque version. Defaults to the resource-version column as text: an INTEGER
	 * version is read as exact text from `row.__rolebook_resource_version`, and any other value as
	 * `String(row[resourceVersionColumn])`.
	 */
	readonly resourceVersion?: (row: Readonly<Record<string, unknown>>) => string;
	/**
	 * Application columns `resourceFromRow` and `resourceVersion` read. When set, application-table
	 * reads select only these plus the tenant, ID, resource-version, and sharing-revision columns;
	 * any other column is absent from the row. Omit it to keep reading the whole row with `*`.
	 */
	readonly resourceColumns?: readonly string[];
	/**
	 * Globally unique, lowercase table-name prefix for this concrete resource descriptor. Make it
	 * explicit even when it matches `resourceType`: different application tables may expose the
	 * same Rolebook resource type, and their rollback plans must never target one another's tables.
	 */
	readonly sharingTablePrefix: string;
	/**
	 * The hierarchy control profile's table prefix (default `rolebook_control`). The control tables
	 * are always in the `main` namespace; a TEMP shadow of any of them is refused. A descriptor bound
	 * to one profile can never be used with another.
	 */
	readonly hierarchyControl?: { readonly prefix?: string };
	/**
	 * Opt-in governance relations. When set, `applyResourceSharingMigrations` creates or admits
	 * them on its own transaction. Omit it and that migration leaves governance tables untouched.
	 * `tablePrefix` is the governance prefix, not `sharingTablePrefix`.
	 */
	readonly governance?: { readonly tablePrefix: string };
	/**
	 * Opt-in delegated authority relations. When set, `applyResourceSharingMigrations` creates or
	 * admits them in the same `BEGIN IMMEDIATE` transaction, `createResourceSharingMigrations`
	 * includes their DDL, and `createSqliteSharingAdapter` exposes `adapter.delegation` bound to
	 * that prefix. Omit it and delegation tables are left untouched. `tablePrefix` is the
	 * delegation prefix, not `sharingTablePrefix`.
	 */
	readonly delegation?: { readonly tablePrefix: string };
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

/** One reviewable DDL statement. Every `sql` is a single statement. */
export interface ResourceSharingMigration {
	readonly name: string;
	readonly sql: string;
}

/**
 * A deliberately reviewable, destructive rollback step. `dataLoss` is empty only when the step
 * leaves all durable sharing history intact.
 */
export interface ResourceSharingRollbackMigration {
	readonly name: string;
	readonly sql: string;
	readonly dataLoss?: string;
}

export interface ResourceSharingRollbackOptions {
	/**
	 * Audit history is retained by default. Set this only after exporting it and completing
	 * access-parity verification with the restored sharing store.
	 */
	readonly dropAudit?: boolean;
}

/** The alias every application-table read gives the sharing revision, read back as exact text. */
export const SHARING_REVISION_ALIAS = "__rolebook_sharing_revision";

/**
 * The alias every application-table read gives an INTEGER resource version, read back as exact
 * text. It is NULL for any other storage class, which is read from the column itself.
 */
export const RESOURCE_VERSION_ALIAS = "__rolebook_resource_version";

/**
 * Only a primitive string is accepted. A regex test coerces its argument, so an object whose
 * `toString` answers differently on each call could pass validation and then interpolate as SQL.
 * Names starting with `sqlite_` are reserved by SQLite for internal objects.
 */
function assertIdentifierPart(part: unknown): asserts part is string {
	if (
		typeof part !== "string" ||
		!IDENTIFIER.test(part) ||
		part.length > MAX_IDENTIFIER_BYTES ||
		part.toLowerCase().startsWith("sqlite_")
	) {
		throw new Error(
			"SQL identifiers must be non-empty SQLite identifiers of at most 63 ASCII bytes, not starting with sqlite_",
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

/** Split and validate once, so callers interpolate exactly the primitive strings checked here. */
function identifierParts(identifier: QualifiedIdentifier, maxParts: number): readonly string[] {
	const parts: unknown[] =
		typeof identifier === "string"
			? identifier.split(".")
			: Array.isArray(identifier)
				? [...identifier]
				: [identifier];
	if (parts.length === 0 || parts.length > maxParts) {
		throw new Error(
			maxParts === 1
				? "The application resource table must be one unqualified SQLite identifier"
				: "SQL identifiers must be a table optionally qualified by one schema",
		);
	}
	const validated: string[] = [];
	for (const part of parts) {
		assertIdentifierPart(part);
		validated.push(part);
	}
	return validated;
}

/** Quote a table or column name, optionally qualified by one attached schema. */
export function quoteIdentifier(identifier: QualifiedIdentifier): string {
	return identifierParts(identifier, 2)
		.map((part) => `"${part}"`)
		.join(".");
}

/** The application table: exactly one identifier, returned unquoted. */
export function resourceTableName(descriptor: Pick<SqliteResourceDescriptor, "table">): string {
	const [table] = identifierParts(descriptor.table, 1);
	return table as string;
}

function validatedPrefix(prefix: unknown): string {
	assertIdentifierPart(prefix);
	if (!SHARING_TABLE_PREFIX.test(prefix)) {
		throw new Error("sharingTablePrefix must use only lowercase letters, digits, and '_'");
	}
	return prefix;
}

function tablesFor(prefix: string): SharingTableNames {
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

export function sharingTables(descriptor: SqliteResourceDescriptor): SharingTableNames {
	return tablesFor(validatedPrefix(descriptor.sharingTablePrefix));
}

/** The trigger that keeps live sharing rows from following a changed application key. */
export interface ResourceKeyGuard {
	readonly name: string;
	/** The application table it is defined on, unquoted. */
	readonly table: string;
	readonly sql: string;
}

const KEY_GUARD_MESSAGE =
	"rolebook sharing: the tenant or ID of a resource with sharing state changes only through resourceMovedInTransaction";

/**
 * A `BEFORE UPDATE` trigger on the application table that refuses to change a row's `(tenant, id)`
 * while live sharing rows reference it. The live foreign keys cascade key changes, and SQLite cannot
 * alter a constraint in place, so without the guard any `UPDATE` of the key would carry the owner,
 * members, invitations, and idempotency records to whatever key it wrote. Only the adapter's move
 * path re-keys sharing state: it removes the source key's rows before the application callback
 * changes the key, then re-attaches the owner alone. A resource without sharing rows changes key
 * freely. Triggers fire on every connection, including one without foreign keys enabled.
 */
function resourceKeyGuardFor(
	prefix: string,
	table: string,
	tenantColumn: string,
	idColumn: string,
	tables: SharingTableNames,
): ResourceKeyGuard {
	const name = `${prefix}_rolebook_key_guard`;
	assertIdentifierPart(name);
	const tenant = quoteIdentifier([tenantColumn]);
	const id = quoteIdentifier([idColumn]);
	const live = [tables.owner, tables.member, tables.invitation, tables.idempotency].map(
		(liveTable) =>
			`EXISTS (SELECT 1 FROM ${quoteIdentifier([liveTable])} WHERE tenant_id = OLD.${tenant} AND resource_id = OLD.${id})`,
	);
	return Object.freeze({
		name,
		table,
		sql: `CREATE TRIGGER ${quoteIdentifier([name])} BEFORE UPDATE OF ${tenant}, ${id} ON ${quoteIdentifier([table])}
FOR EACH ROW WHEN (OLD.${tenant} IS NOT NEW.${tenant} OR OLD.${id} IS NOT NEW.${id}) AND (
  ${live.join("\n  OR ")}
)
BEGIN
  SELECT RAISE(ABORT, '${KEY_GUARD_MESSAGE}');
END`,
	});
}

/** The key guard for one descriptor; see `resourceKeyGuardFor`. */
export function resourceKeyGuard(descriptor: SqliteResourceDescriptor): ResourceKeyGuard {
	const prefix = validatedPrefix(descriptor.sharingTablePrefix);
	assertIdentifierPart(descriptor.tenantColumn);
	assertIdentifierPart(descriptor.idColumn);
	return resourceKeyGuardFor(
		prefix,
		resourceTableName(descriptor),
		descriptor.tenantColumn,
		descriptor.idColumn,
		tablesFor(prefix),
	);
}

/**
 * Every column the descriptor names, validated once. Neither grammar admits quotes or the `|`
 * separator, which also keeps distinct descriptors from producing one binding.
 */
function descriptorColumns(descriptor: SqliteResourceDescriptor) {
	const { tenantColumn, idColumn, resourceVersionColumn } = descriptor;
	const sharingRevisionColumn = descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision";
	for (const column of [tenantColumn, idColumn, resourceVersionColumn, sharingRevisionColumn]) {
		assertIdentifierPart(column);
		if (column === SHARING_REVISION_ALIAS) {
			throw new Error(`${SHARING_REVISION_ALIAS} is reserved for the adapter's revision alias`);
		}
		if (column === RESOURCE_VERSION_ALIAS) {
			throw new Error(`${RESOURCE_VERSION_ALIAS} is reserved for the adapter's version alias`);
		}
	}
	return Object.freeze({ tenantColumn, idColumn, resourceVersionColumn, sharingRevisionColumn });
}

function descriptorBinding(
	resourceType: unknown,
	table: string,
	columns: ReturnType<typeof descriptorColumns>,
): string {
	assertResourceType(resourceType);
	return [
		resourceType,
		table,
		columns.tenantColumn,
		columns.idColumn,
		columns.resourceVersionColumn,
		columns.sharingRevisionColumn,
	].join("|");
}

/**
 * Read every descriptor field once: the values validated here are exactly the values embedded in
 * generated SQL and compared against the catalog.
 */
/** The descriptor's identity string, exactly as its binding row records it. */
export function sqliteDescriptorBinding(descriptor: SqliteResourceDescriptor): string {
	return migrationContext(descriptor).binding;
}

export function resourceDeleteCleanup(descriptor: SqliteResourceDescriptor): ResourceKeyGuard {
	return migrationContext(descriptor).deleteCleanup;
}

export function migrationContext(descriptor: SqliteResourceDescriptor) {
	const resourceType: unknown = descriptor.resourceType;
	const prefix = validatedPrefix(descriptor.sharingTablePrefix);
	const tables = tablesFor(prefix);
	const table = resourceTableName(descriptor);
	const columns = descriptorColumns(descriptor);
	const binding = descriptorBinding(resourceType, table, columns);
	const name = `${prefix}_rolebook_delete_cleanup`;
	const deletes = [tables.owner, tables.member, tables.invitation, tables.idempotency].map(
		(live) =>
			`DELETE FROM ${quoteIdentifier([live])} WHERE tenant_id = OLD.${quoteIdentifier([columns.tenantColumn])} AND resource_id = OLD.${quoteIdentifier([columns.idColumn])};`,
	);
	const deleteCleanup = {
		name,
		table,
		sql: `CREATE TRIGGER ${quoteIdentifier([name])} AFTER DELETE ON ${quoteIdentifier([table])}
FOR EACH ROW BEGIN
  ${deletes.join("\n  ")}
END`,
	};
	return Object.freeze({
		tables,
		prefix,
		table,
		columns,
		binding,
		// Validated by `descriptorBinding`; kept so the profile registry embeds the same value.
		resourceType: resourceType as string,
		controlPrefix: descriptorControlPrefix(descriptor),
		resourceKeyIndex: `${tables.owner}_resource_key`,
		collationProbe: `${prefix}_rolebook_collation_probe`,
		deleteCleanup,
		keyGuard: resourceKeyGuardFor(prefix, table, columns.tenantColumn, columns.idColumn, tables),
	});
}

export type MigrationContext = ReturnType<typeof migrationContext>;

type SharingColumn = readonly [name: string, type: "TEXT" | "INTEGER", notNull: boolean];

interface SharingIndex {
	readonly name: string;
	readonly columns: readonly string[];
	readonly descending?: readonly string[];
	/** Migration step suffix; defaults to `index` (`<kind>-index`). */
	readonly step?: string;
}

export interface SharingTableShape {
	readonly name: string;
	readonly columns: readonly SharingColumn[];
	readonly primaryKey: readonly string[];
	readonly indexes: readonly SharingIndex[];
	/** Live sharing state: exactly one composite FK to the application `(tenant, id)` key. */
	readonly live: boolean;
	readonly recipientCheck: boolean;
	/**
	 * Columns of `columns` that a table from an earlier release may lack. The check before DDL
	 * tolerates their absence (an incompatible existing column is still rejected), the run adds
	 * them with `ALTER TABLE ... ADD COLUMN`, and the check after DDL requires them. They must be
	 * nullable: SQLite adds a column in place, so existing rows read `NULL`.
	 */
	readonly upgradeColumns?: readonly string[];
}

export const RECIPIENT_CHECK = `(recipient_email IS NOT NULL AND recipient_subject_type IS NULL AND recipient_subject_id IS NULL)
    OR (recipient_email IS NULL AND recipient_subject_type IS NOT NULL AND recipient_subject_id IS NOT NULL)`;

const RESOURCE_COLUMNS: readonly SharingColumn[] = [
	["tenant_id", "TEXT", true],
	["resource_id", "TEXT", true],
];

const OWNER_COLUMNS: readonly SharingColumn[] = [
	...RESOURCE_COLUMNS,
	["subject_type", "TEXT", true],
	["subject_id", "TEXT", true],
	["created_at", "INTEGER", true],
	["created_by_type", "TEXT", true],
	["created_by_id", "TEXT", true],
	// Opaque identifier of this incarnation of the key, minted at initialization and kept across
	// transfers and moves. Added after the first release, so nullable: the migration backfills
	// every row and a read treats a NULL as a schema error.
	["incarnation_id", "TEXT", false],
];

const MEMBER_COLUMNS: readonly SharingColumn[] = [
	...RESOURCE_COLUMNS,
	["subject_type", "TEXT", true],
	["subject_id", "TEXT", true],
	["role", "TEXT", true],
	["created_at", "INTEGER", true],
	["created_by_type", "TEXT", true],
	["created_by_id", "TEXT", true],
	// Epoch milliseconds; NULL for a permanent membership. Added after the first release.
	["expires_at", "INTEGER", false],
];

const INVITATION_COLUMNS: readonly SharingColumn[] = [
	...RESOURCE_COLUMNS,
	["invitation_id", "TEXT", true],
	["recipient_subject_type", "TEXT", false],
	["recipient_subject_id", "TEXT", false],
	["recipient_email", "TEXT", false],
	["role", "TEXT", true],
	["token_digest", "TEXT", true],
	["expires_at", "INTEGER", true],
	["created_at", "INTEGER", true],
	["created_by_type", "TEXT", true],
	["created_by_id", "TEXT", true],
	["consumed_at", "INTEGER", false],
	["consumed_by_type", "TEXT", false],
	["consumed_by_id", "TEXT", false],
	["revoked_at", "INTEGER", false],
	["revoked_by_type", "TEXT", false],
	["revoked_by_id", "TEXT", false],
	// Expiry of the membership acceptance creates, in epoch milliseconds; NULL for permanent.
	["membership_expires_at", "INTEGER", false],
];

const AUDIT_COLUMNS: readonly SharingColumn[] = [
	["event_id", "TEXT", true],
	...RESOURCE_COLUMNS,
	["actor_type", "TEXT", true],
	["actor_id", "TEXT", true],
	["action", "TEXT", true],
	["subject_type", "TEXT", false],
	["subject_id", "TEXT", false],
	["invitation_id", "TEXT", false],
	["from_tenant_id", "TEXT", false],
	["to_tenant_id", "TEXT", false],
	["occurred_at", "INTEGER", true],
	["idempotency_key", "TEXT", true],
	// The owner row's incarnation identifier when the event was written; NULL for history the
	// upgrade could not attribute to a live resource, which is never listed.
	["incarnation_id", "TEXT", false],
	["source", "TEXT", false],
	["plan_digest", "TEXT", false],
	// Canonical direct-group JSON for an invitation issued or consumed under a nested profile.
	["lineage_direct", "TEXT", false],
	// Canonical lineage witness JSON from the same subject fact. NULL on historical rows.
	["lineage_witness", "TEXT", false],
	// Commit-order position for access-change delivery. The trigger the delivery migrations
	// install (`applyAccessChangeDeliveryMigrations`) fills it on every insert, by any writer,
	// from a counter that only grows, under the write lock the inserting transaction holds; so a
	// larger value always committed later. NULL on rows written before that trigger existed, which
	// are never delivered.
	["delivery_seq", "INTEGER", false],
];

const SELECTED_COLUMNS = {
	owner: OWNER_COLUMNS,
	member: MEMBER_COLUMNS,
	invitation: INVITATION_COLUMNS,
	audit: AUDIT_COLUMNS,
} as const;

/**
 * The explicit select list for a sharing table's rows. Reads never use `*`: each value is
 * named in the statement text, so a row is keyed the same way whatever column metadata a driver
 * reports, and a table rebuilt with another column order still decodes by name.
 */
export function sharingColumnList(table: keyof typeof SELECTED_COLUMNS): string {
	return SELECTED_COLUMNS[table].map(([name]) => name).join(", ");
}

export function sharingTableShapes(tables: SharingTableNames): readonly SharingTableShape[] {
	return [
		{
			name: tables.owner,
			columns: OWNER_COLUMNS,
			primaryKey: ["tenant_id", "resource_id"],
			indexes: [
				{
					name: `${tables.owner}_subject_idx`,
					columns: ["tenant_id", "subject_type", "subject_id", "resource_id"],
				},
			],
			live: true,
			recipientCheck: false,
			upgradeColumns: ["incarnation_id"],
		},
		{
			name: tables.member,
			columns: MEMBER_COLUMNS,
			primaryKey: ["tenant_id", "resource_id", "subject_type", "subject_id"],
			indexes: [
				{
					name: `${tables.member}_subject_idx`,
					columns: ["tenant_id", "subject_type", "subject_id", "resource_id"],
				},
			],
			live: true,
			recipientCheck: false,
			upgradeColumns: ["expires_at"],
		},
		{
			name: tables.invitation,
			columns: INVITATION_COLUMNS,
			primaryKey: ["tenant_id", "resource_id", "invitation_id"],
			indexes: [],
			live: true,
			recipientCheck: true,
			upgradeColumns: ["membership_expires_at"],
		},
		{
			name: tables.audit,
			columns: AUDIT_COLUMNS,
			primaryKey: ["tenant_id", "resource_id", "event_id"],
			indexes: [
				{
					name: `${tables.audit}_resource_idx`,
					columns: ["tenant_id", "resource_id", "occurred_at"],
					descending: ["occurred_at"],
				},
				{
					// Serves the incarnation-scoped history pages; the index above serves drainers.
					name: `${tables.audit}_incarnation_idx`,
					columns: ["tenant_id", "resource_id", "incarnation_id", "occurred_at"],
					descending: ["occurred_at"],
					step: "incarnation-index",
				},
				{
					// The access-change drainer's scan of one tenant's rows in commit order.
					name: `${tables.audit}_delivery_idx`,
					columns: ["tenant_id", "delivery_seq"],
					step: "delivery-index",
				},
				{
					// The audit reader's pages over one tenant's resources, in its exact order.
					name: `${tables.audit}_time_idx`,
					columns: ["tenant_id", "occurred_at", "resource_id", "event_id"],
					step: "time-index",
				},
			],
			live: false,
			recipientCheck: false,
			upgradeColumns: [
				"incarnation_id",
				"lineage_direct",
				"lineage_witness",
				"delivery_seq",
				"source",
				"plan_digest",
			],
		},
		{
			name: tables.idempotency,
			columns: [
				...RESOURCE_COLUMNS,
				["idempotency_key", "TEXT", true],
				["idempotency_fingerprint", "TEXT", true],
				["resulting_sharing_revision", "INTEGER", true],
				// The policy version a committed command evaluated, so a retry can answer with it.
				// Nullable: records written before versioned sharing have none.
				["policy_version", "TEXT", false],
				// When the record was written, in epoch milliseconds, so pruneSettledRecords can expire
				// it. Nullable because SQLite adds a column in place; every migration run stamps rows
				// still without one, and a row without one is never pruned.
				["created_at", "INTEGER", false],
			],
			primaryKey: ["tenant_id", "resource_id", "idempotency_key"],
			indexes: [
				{
					name: `${tables.idempotency}_created_idx`,
					columns: ["created_at"],
					step: "created-index",
				},
				// A tenant-scoped prune walks this one, so a batch never sorts the tenant's rows.
				{
					name: `${tables.idempotency}_tenant_idx`,
					columns: ["tenant_id", "created_at"],
					step: "tenant-index",
				},
			],
			live: true,
			recipientCheck: false,
			upgradeColumns: ["policy_version", "created_at"],
		},
		{
			name: tables.lifecycle,
			columns: [
				...RESOURCE_COLUMNS,
				["operation", "TEXT", true],
				["idempotency_key", "TEXT", true],
				["idempotency_fingerprint", "TEXT", true],
				// The sharing revision the command was authorized against, so a same-key retry
				// against a re-created resource conflicts. Records from before it existed stay NULL.
				["expected_sharing_revision", "INTEGER", false],
				["occurred_at", "INTEGER", true],
			],
			primaryKey: ["tenant_id", "resource_id", "operation", "idempotency_key"],
			indexes: [],
			live: false,
			recipientCheck: false,
			upgradeColumns: ["expected_sharing_revision"],
		},
		{
			name: tables.importReceipt,
			columns: [
				["tenant_id", "TEXT", true],
				["actor_type", "TEXT", true],
				["actor_id", "TEXT", true],
				["import_id", "TEXT", true],
				["operation", "TEXT", true],
				["chunk_index", "INTEGER", true],
				["chunk_digest", "TEXT", true],
				["plan_digest", "TEXT", true],
				["digest", "TEXT", true],
				["receipt", "TEXT", true],
			],
			primaryKey: ["tenant_id", "actor_type", "actor_id", "import_id", "operation", "chunk_index"],
			indexes: [],
			live: false,
			recipientCheck: false,
		},
		{
			// No foreign key: a floor outlives its resource, so a re-created one cannot repeat it.
			name: tables.revisionFloor,
			columns: [...RESOURCE_COLUMNS, ["sharing_revision", "INTEGER", true]],
			primaryKey: ["tenant_id", "resource_id"],
			indexes: [],
			live: false,
			recipientCheck: false,
		},
	];
}

export const BINDING_SHAPE = (table: string): SharingTableShape => ({
	name: table,
	columns: [
		["sharing_table_prefix", "TEXT", true],
		["descriptor_binding", "TEXT", true],
	],
	primaryKey: ["sharing_table_prefix"],
	indexes: [],
	live: false,
	recipientCheck: false,
});

function createTableSql(context: MigrationContext, shape: SharingTableShape): string {
	const { table, columns } = context;
	const lines = shape.columns.map(
		([name, type, notNull]) => `  ${name} ${type}${notNull ? " NOT NULL" : ""}`,
	);
	lines.push(`  PRIMARY KEY (${shape.primaryKey.join(", ")})`);
	if (shape.recipientCheck) lines.push(`  CHECK (${RECIPIENT_CHECK})`);
	if (shape.live) {
		lines.push(
			`  CONSTRAINT ${quoteIdentifier(`${shape.name}_resource_fk`)} FOREIGN KEY (tenant_id, resource_id) REFERENCES ${quoteIdentifier(table)} (${quoteIdentifier(columns.tenantColumn)}, ${quoteIdentifier(columns.idColumn)}) ON DELETE CASCADE ON UPDATE CASCADE`,
		);
	}
	return `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(shape.name)} (\n${lines.join(",\n")}\n) STRICT`;
}

function createIndexSql(table: string, index: SharingIndex): string {
	const columns = index.columns
		.map((column) => (index.descending?.includes(column) ? `${column} DESC` : column))
		.join(", ");
	return `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(index.name)} ON ${quoteIdentifier(table)} (${columns})`;
}

export function bindingTableSql(tables: SharingTableNames): string {
	return `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(tables.binding)} (
  sharing_table_prefix TEXT NOT NULL PRIMARY KEY,
  descriptor_binding TEXT NOT NULL,
  collation_validation TEXT
) STRICT`;
}

export function resourceKeySql(context: MigrationContext): string {
	const { table, columns, resourceKeyIndex } = context;
	return `CREATE UNIQUE INDEX ${quoteIdentifier(resourceKeyIndex)} ON ${quoteIdentifier(table)} (${quoteIdentifier(columns.tenantColumn)}, ${quoteIdentifier(columns.idColumn)})`;
}

export function revisionSql(context: MigrationContext): string {
	return `ALTER TABLE ${quoteIdentifier(context.table)} ADD COLUMN ${quoteIdentifier(context.columns.sharingRevisionColumn)} INTEGER NOT NULL DEFAULT 0`;
}

/**
 * Run once, when the migration creates the revision floor table: every initialized resource
 * contributes its current revision, the highest one a snapshot of it can carry. Revisions of
 * resources deleted before the table existed are not recoverable.
 */
export function revisionFloorBackfillSql(context: MigrationContext): string {
	const { tables, table, columns } = context;
	return `INSERT INTO ${quoteIdentifier(tables.revisionFloor)} (tenant_id, resource_id, sharing_revision)
SELECT ownership.tenant_id, ownership.resource_id, application_row.${quoteIdentifier(columns.sharingRevisionColumn)}
FROM ${quoteIdentifier(table)} AS application_row
JOIN ${quoteIdentifier(tables.owner)} AS ownership
  ON ownership.tenant_id = application_row.${quoteIdentifier(columns.tenantColumn)} AND ownership.resource_id = application_row.${quoteIdentifier(columns.idColumn)}`;
}

export function sharingTableMigrations(
	context: MigrationContext,
): readonly ResourceSharingMigration[] {
	const migrations: ResourceSharingMigration[] = [];
	for (const shape of sharingTableShapes(context.tables)) {
		const kind = shape.name.slice(context.prefix.length + "_rolebook_".length);
		migrations.push({
			name: `${context.tables.owner}:${kind}`,
			sql: createTableSql(context, shape),
		});
		for (const index of shape.indexes) {
			migrations.push({
				name: `${context.tables.owner}:${kind}-${index.step ?? "index"}`,
				sql: createIndexSql(shape.name, index),
			});
		}
	}
	// Created after the tables it reads. SQLite stores the text without `IF NOT EXISTS`, which is
	// what the drift check compares, and a rerun reaches this only after that check passed.
	migrations.push({
		name: `${context.tables.owner}:key-guard`,
		sql: context.keyGuard.sql.replace(/^CREATE TRIGGER /, "CREATE TRIGGER IF NOT EXISTS "),
	});
	migrations.push({
		name: `${context.tables.owner}:delete-cleanup`,
		sql: context.deleteCleanup.sql.replace(/^CREATE TRIGGER /, "CREATE TRIGGER IF NOT EXISTS "),
	});
	return migrations;
}

/** The descriptor's profile control tables, then its immutable binding (single statements). */
export function hierarchyProfileMigrations(context: {
	readonly controlPrefix: string;
	readonly prefix: string;
	readonly resourceType: string;
	readonly binding: string;
}) {
	return [
		...createHierarchyControlMigrations({ tablePrefix: context.controlPrefix }),
		...createHierarchyProfileBindingMigrations({
			prefix: context.controlPrefix,
			sharingTablePrefix: context.prefix,
			resourceType: context.resourceType,
			descriptorBinding: context.binding,
		}),
	];
}

/**
 * The DDL a fresh database receives, in order, for review and schema snapshots. Apply it with
 * `applyResourceSharingMigrations()`, which also validates any existing objects before reusing
 * them; running these statements directly would silently reuse a drifted table.
 */
export function createResourceSharingMigrations(
	descriptor: SqliteResourceDescriptor,
): readonly ResourceSharingMigration[] {
	const context = migrationContext(descriptor);
	return Object.freeze(
		[
			{ name: `${context.tables.owner}:binding`, sql: bindingTableSql(context.tables) },
			{ name: `${context.tables.owner}:tenant-resource-key`, sql: resourceKeySql(context) },
			{ name: `${context.tables.owner}:revision`, sql: revisionSql(context) },
			...sharingTableMigrations(context),
			// R6: the descriptor's `main`-pinned hierarchy control profile (barrier, admission, …)
			// and its immutable binding. Idempotent and never dropped by a per-resource rollback.
			...hierarchyProfileMigrations(context),
			...(descriptor.delegation
				? createSqliteDelegationMigrations({ tablePrefix: descriptor.delegation.tablePrefix })
				: []),
		].map((migration) => Object.freeze(migration)),
	);
}

/**
 * Produces ordered, executable down steps for the tables owned by this package. It intentionally
 * never drops the application table's sharing-revision column or the `(tenant, resource)` unique
 * index: either may be used by application code or a later sharing rollout. Resource rows,
 * prior-store data, and raw invitation secrets cannot be reconstructed by these statements.
 */
export function createResourceSharingRollbackMigrations(
	descriptor: SqliteResourceDescriptor,
	options: ResourceSharingRollbackOptions = {},
): readonly ResourceSharingRollbackMigration[] {
	const { tables, keyGuard, deleteCleanup } = migrationContext(descriptor);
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
		// First: the guard reads the live tables, so it would fail every key change once they are gone.
		Object.freeze({
			name: `${keyGuard.name}:drop`,
			sql: `DROP TRIGGER IF EXISTS main.${quoteIdentifier([keyGuard.name])}`,
		}),
		Object.freeze({
			name: `${deleteCleanup.name}:drop`,
			sql: `DROP TRIGGER IF EXISTS main.${quoteIdentifier([deleteCleanup.name])}`,
		}),
		...liveTables.map(([table, dataLoss]) =>
			Object.freeze({
				name: `${table}:drop`,
				sql: `DROP TABLE IF EXISTS main.${quoteIdentifier(table)}`,
				dataLoss,
			}),
		),
	];
	if (options.dropAudit) {
		rollback.push(
			Object.freeze({
				name: `${tables.audit}:drop`,
				sql: `DROP TABLE IF EXISTS main.${quoteIdentifier(tables.audit)}`,
				dataLoss: "Audit history is permanently removed; export it before running this step.",
			}),
		);
	}
	return Object.freeze(rollback);
}
