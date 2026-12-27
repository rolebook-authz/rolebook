import { definePolicy, type ResourceRef } from "@rolebook/core";
import {
	applyHierarchyStructure,
	assertFlatTenants,
	assertProtectedContentWritable,
	confirmHierarchyQuarantine,
	enrollHierarchyTenant,
	type HierarchyAdmissionExpectation,
	type HierarchyAdmissionRow,
	type HierarchyEnrollmentInput,
	type HierarchyEnrollmentResult,
	type HierarchyLinkRow,
	type HierarchyQuarantineResult,
	type HierarchyRef,
	type HierarchyStoreSession,
	type HierarchyStructureCommand,
	type HierarchyStructureResult,
	type HierarchyTypeGraph,
	HierarchyUnavailableError,
	type ActivationInput,
	type ActivationResult,
	type ActivationSession,
	type ControlReceiptRow,
	type HierarchyControlSession,
	type VerifierProgressRow,
	activateHierarchyTenant,
	type InventoryBatchResult,
	type InheritedRead,
	type InheritedReadInput,
	type InheritedReadSession,
	readInheritedResource,
	runInventoryBatch,
	type ScopedMembership,
	validBootstrapDescriptorDigest,
	canonicalPairId,
	hierarchyTypeGraph,
	requireStructurePolicyCurrent,
	requireTenantPolicyIdentity,
} from "@rolebook/sharing/internal/transaction-runtime";
import { alignEnrolledGraphProtocol, createSqliteGroupGraphMigrations } from "./group-graph-sql.js";
import {
	isSqliteBootstrapIntegrity,
	lockSqliteBootstrapRow,
	type SqliteBootstrapIntegrity,
	sqliteBootstrapSnapshot,
} from "./hierarchy-bootstrap.js";
import { unplacedResource, type PlacementDescriptor } from "./hierarchy-placement.js";
import {
	DESCRIPTOR_HIERARCHY_BINDING,
	HIERARCHY_CONTROL_PREFIX,
	type HierarchyControlTableNames,
	hierarchyControlTables,
} from "./hierarchy-profile.js";
/**
 * SQLite twin of `@rolebook/sharing-postgres`'s hierarchy store: the R6 tenant writer barrier (B),
 * hierarchy admission (A), hierarchy tenant row (H), the hierarchy relation and the
 * principal-generation table. Every statement runs on one `BEGIN IMMEDIATE` transaction, which holds
 * the database write lock before the first lookup, so B shared and B exclusive are both serialized
 * by that lock; the barrier still matters for the A-absent probe and the sticky enrollment mark.
 *
 * Internal infrastructure: no public hierarchy mutation or inherited read. Enrollment binds the
 * qualified policy issuer (v3); inventory and activation read the pair only through the provider.
 */
import { assertFlatRouteServed } from "./inherited-flat-refusal.js";
import {
	requireSqliteQualifiedPolicyStoreConfig,
	type SqliteQualifiedPolicyStoreConfig,
	sqliteQualifiedPolicyProvider,
} from "./policy-catalog.js";
import { createSqlitePolicyStore, getSqlitePolicyAuthority } from "./policy-store.js";
import {
	type SqliteResourceDescriptor,
	sqliteDescriptorBinding,
	resourceTableName,
} from "./schema.js";
import type { ResourceSharingMigration, ResourceSharingRollbackMigration } from "./schema.js";
import { quoteIdentifier } from "./schema.js";
import {
	errorChainMessage,
	type ImmediateRetryOptions,
	type ImmediateSqliteTransaction,
	isImmediateTransactionRegistered,
	markImmediateTransactionRollbackOnly,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	withDeferredRetry,
	withImmediateRetry,
} from "./sql.js";

const COUNTER_LIMIT = "9223372036854775807";
const COUNTER = /^(0|[1-9][0-9]*)$/;
const STATES = new Set(["building", "active", "quarantined"]);
const CORRUPTIONS = new Set([
	"missing_row",
	"repeated_reference",
	"undeclared_type",
	"edge_not_allowed",
	"missing_parent",
	"root_on_parented_type",
	"height_below_child",
	"height_out_of_range",
	"chain_too_long",
	"malformed_row",
]);

export {
	DESCRIPTOR_HIERARCHY_BINDING,
	HIERARCHY_CONTROL_PREFIX,
	type HierarchyControlTableNames,
	hierarchyControlTables,
};

/** A descriptor's profile prefix: explicit configuration or the default (never inferred). */
export function descriptorControlPrefix(descriptor: {
	readonly hierarchyControl?: { readonly prefix?: string };
}): string {
	const explicit: unknown = descriptor.hierarchyControl;
	if (explicit === undefined) return HIERARCHY_CONTROL_PREFIX;
	if (explicit === null || typeof explicit !== "object")
		throw new TypeError("hierarchyControl must be { prefix? }");
	const prefix = (explicit as { prefix?: unknown }).prefix ?? HIERARCHY_CONTROL_PREFIX;
	return hierarchyControlTables(prefix as string).prefix;
}

const admittedLinkCheck = `CHECK ((last_admitted_lifecycle_generation IS NULL AND last_admitted_receipt_digest IS NULL) OR
	(typeof(last_admitted_lifecycle_generation) = 'integer' AND last_admitted_lifecycle_generation >= 1 AND
	typeof(last_admitted_receipt_digest) = 'text' AND length(last_admitted_receipt_digest) = 71 AND length(CAST(last_admitted_receipt_digest AS BLOB)) = 71 AND
	substr(last_admitted_receipt_digest,1,7) = 'sha256:' AND substr(last_admitted_receipt_digest,8) NOT GLOB '*[^0-9a-f]*'))`;

const main = (table: string) => quoteIdentifier(["main", table]);

/**
 * Existing admission tables gain the batch-receipt floor. Fresh creates already include it.
 * A second run sees the column and does not issue another ALTER.
 */
export async function ensureSqliteProtectedBatchReceiptFloor(
	executor: ParameterizedSqliteExecutor,
	admissionTable: string,
): Promise<void> {
	for (const [name, type] of [
		["last_admitted_lifecycle_generation", "INTEGER"],
		["last_admitted_receipt_digest", "TEXT"],
	] as const) {
		const column = (
			await executor.query<SqlRow>(
				"SELECT type, [notnull] AS required FROM pragma_table_info(?, 'main') WHERE name=?",
				[admissionTable, name],
			)
		).rows[0];
		if (!column)
			await executor.query(
				`ALTER TABLE ${main(admissionTable)} ADD COLUMN ${quoteIdentifier([name])} ${type} ${name === "last_admitted_receipt_digest" ? admittedLinkCheck : ""}`,
			);
		else if (column.type !== type || Number(column.required) !== 0)
			throw new Error(`Incompatible hierarchy admission column ${name}`);
	}
	const schema = (
		await executor.query<SqlRow>(
			"SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=?",
			[admissionTable],
		)
	).rows[0];
	if (typeof schema?.sql !== "string" || !schema.sql.includes(admittedLinkCheck))
		throw new Error("Incompatible hierarchy admission receipt link constraint");
	const present = (
		await executor.query<SqlRow>(
			"SELECT 1 AS present FROM pragma_table_info(?, 'main') WHERE name = 'protected_batch_receipt_floor'",
			[admissionTable],
		)
	).rows[0];
	if (present) return;
	await executor.query(
		`ALTER TABLE ${quoteIdentifier(["main", admissionTable])} ADD COLUMN protected_batch_receipt_floor INTEGER NOT NULL DEFAULT 2 CHECK (protected_batch_receipt_floor IN (2, 3))`,
	);
}

/**
 * A SQLite "no such table/column" naming exactly `name` in a bounded cause chain (an unmigrated
 * relation or descriptor column). Only that exact relation/column, so runtime bugs are not masked.
 */
export function missingSqliteRelation(error: unknown, name: string): boolean {
	return errorChainMessage(
		error,
		(message) =>
			/no such (table|column)/i.test(message) && message.toLowerCase().includes(name.toLowerCase()),
	);
}

function receiptSql(table: string, admission: string) {
	return `CREATE TABLE IF NOT EXISTS ${main(table)} (
  tenant_id TEXT NOT NULL REFERENCES ${quoteIdentifier([admission])} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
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
) STRICT`;
}
function storedReceiptDefinition(sql: string) {
	return sql.slice(sql.indexOf("("));
}
export async function upgradeSqliteControlReceipt(
	tx: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
) {
	const table = tables.controlReceipt;
	const sql = (
		await tx.query<SqlRow>("SELECT sql FROM main.sqlite_schema WHERE name=? AND type='table'", [
			table,
		])
	).rows[0]?.sql;
	if (sql === undefined) return;
	const expected = storedReceiptDefinition(receiptSql(table, tables.admission));
	const legacy = expected
		.replace(", 'adopt')", ")")
		.replace(", 'adopted')", ")")
		.replace("    OR (operation = 'adopt' AND result_kind = 'adopted')\n", "");
	const actual = typeof sql === "string" ? storedReceiptDefinition(sql) : undefined;
	if (actual === expected) return;
	if (actual !== legacy) throw new Error("Incompatible hierarchy control receipt checks");
	const temp = `${table}_upgrade`;
	await tx.query(receiptSql(temp, tables.admission).replace("IF NOT EXISTS ", ""));
	await tx.query(`INSERT INTO ${main(temp)} SELECT * FROM ${main(table)}`);
	await tx.query(`DROP TABLE ${main(table)}`);
	await tx.query(`ALTER TABLE ${main(temp)} RENAME TO ${quoteIdentifier([table])}`);
	// The migration immediately following this rebuild reinstalls the immutable receipt trigger.
}

/** One statement per migration. B and A rows are permanent (DELETE refused by trigger). */
export function createHierarchyControlMigrations(options?: {
	readonly tablePrefix?: string;
}): readonly ResourceSharingMigration[] {
	const tables = hierarchyControlTables(options?.tablePrefix);
	const barrier = main(tables.barrier);
	const admission = main(tables.admission);
	const hierarchy = main(tables.hierarchyTenant);
	const link = main(tables.link);
	const semanticsDefinition = `tenant_id text NOT NULL,
lifecycle_generation integer NOT NULL,
receipt_digest text NOT NULL,
receipt_preimage_json text NOT NULL,
authority_epoch text NOT NULL,
bootstrap_descriptor_digest text NOT NULL,
semantics_digest text NOT NULL,
semantics_json text NOT NULL,
created_at text NOT NULL, PRIMARY KEY (tenant_id,lifecycle_generation)) STRICT`;
	const shapeGuard = quoteIdentifier(["temp", `${tables.prefix}_semantics_shape_guard`]);
	const permanent = (table: string): ResourceSharingMigration => ({
		name: `hierarchy-control:${table}:permanent`,
		sql: `CREATE TRIGGER IF NOT EXISTS ${main(`${table}_refuse_delete`)} BEFORE DELETE ON ${quoteIdentifier([table])}
BEGIN SELECT RAISE(ABORT, 'rolebook hierarchy barrier, admission and profile rows are permanent'); END`,
	});
	return Object.freeze([
		{
			name: `hierarchy-control:${tables.barrier}`,
			sql: `CREATE TABLE IF NOT EXISTS ${barrier} (
  tenant_id TEXT PRIMARY KEY NOT NULL CHECK (typeof(tenant_id) = 'text' AND length(tenant_id) BETWEEN 1 AND 128),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (typeof(revision) = 'integer' AND revision >= 0),
  enrollment_lifecycle INTEGER CHECK (enrollment_lifecycle IS NULL OR (typeof(enrollment_lifecycle) = 'integer' AND enrollment_lifecycle > 0))
) STRICT`,
		},
		permanent(tables.barrier),
		{
			name: `hierarchy-control:${tables.admission}`,
			sql: `CREATE TABLE IF NOT EXISTS ${admission} (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES ${quoteIdentifier([tables.barrier])} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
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
  last_admitted_receipt_digest TEXT ${admittedLinkCheck},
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
		},
		permanent(tables.admission),
		{
			// v3 §4: the persisted issuer of an admission never changes once bound.
			name: `hierarchy-control:${tables.admission}-issuer:immutable`,
			sql: `CREATE TRIGGER IF NOT EXISTS ${main(`${tables.admission}_issuer_immutable`)} BEFORE UPDATE ON ${quoteIdentifier([tables.admission])}
WHEN OLD.policy_store_id IS NOT NULL AND (NEW.policy_store_id IS NOT OLD.policy_store_id
  OR NEW.policy_control_profile_id IS NOT OLD.policy_control_profile_id)
BEGIN SELECT RAISE(ABORT, 'rolebook hierarchy admission policy issuer is immutable'); END`,
		},
		{
			name: `hierarchy-control:${tables.authoritySemantics}`,
			sql: `CREATE TABLE IF NOT EXISTS ${main(tables.authoritySemantics)} (
${semanticsDefinition}`,
		},
		{
			name: `hierarchy-control:${tables.authoritySemantics}:guard`,
			sql: `CREATE TEMP TABLE IF NOT EXISTS ${shapeGuard} (valid INTEGER NOT NULL CONSTRAINT "Incompatible hierarchy authority semantics table" CHECK (valid = 1))`,
		},
		{
			name: `hierarchy-control:${tables.authoritySemantics}:validate`,
			sql: `INSERT INTO ${shapeGuard} SELECT EXISTS (SELECT 1 FROM main.sqlite_schema WHERE name='${tables.authoritySemantics}' AND type='table' AND substr(sql,instr(sql,'(')+1) = char(10) || '${semanticsDefinition}')`,
		},
		{
			name: `hierarchy-control:${tables.authoritySemantics}:release-guard`,
			sql: `DROP TABLE ${shapeGuard}`,
		},
		{
			name: `hierarchy-control:${tables.hierarchyTenant}`,
			sql: `CREATE TABLE IF NOT EXISTS ${hierarchy} (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES ${quoteIdentifier([tables.admission])} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0)
) STRICT`,
		},
		{
			name: `hierarchy-control:${tables.link}`,
			sql: `CREATE TABLE IF NOT EXISTS ${link} (
  tenant_id TEXT NOT NULL REFERENCES ${quoteIdentifier([tables.hierarchyTenant])} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  resource_type TEXT NOT NULL CHECK (length(resource_type) BETWEEN 1 AND 128),
  resource_id TEXT NOT NULL CHECK (length(resource_id) BETWEEN 1 AND 128),
  parent_type TEXT,
  parent_id TEXT,
  subtree_height INTEGER NOT NULL DEFAULT 0 CHECK (subtree_height BETWEEN 0 AND 16),
  link_revision INTEGER NOT NULL CHECK (link_revision > 0),
  PRIMARY KEY (tenant_id, resource_type, resource_id),
  CHECK ((parent_type IS NULL) = (parent_id IS NULL)),
  CHECK (parent_type IS NULL OR parent_type <> resource_type OR parent_id <> resource_id),
  FOREIGN KEY (tenant_id, parent_type, parent_id) REFERENCES ${quoteIdentifier([tables.link])} (tenant_id, resource_type, resource_id) ON DELETE RESTRICT ON UPDATE RESTRICT
) STRICT`,
		},
		{
			name: `hierarchy-control:${tables.link}:children`,
			sql: `CREATE INDEX IF NOT EXISTS ${main(`${tables.link}_children_idx`)} ON ${quoteIdentifier([tables.link])} (tenant_id, parent_type, parent_id, subtree_height DESC)`,
		},
		{
			name: `hierarchy-control:${tables.link}:type`,
			sql: `CREATE INDEX IF NOT EXISTS ${main(`${tables.link}_type_idx`)} ON ${quoteIdentifier([tables.link])} (resource_type, tenant_id)`,
		},
		{
			name: `hierarchy-control:${tables.inventory}`,
			sql: `CREATE TABLE IF NOT EXISTS ${main(tables.inventory)} (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES ${quoteIdentifier([tables.admission])} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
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
		},
		{
			name: `hierarchy-control:${tables.principalGeneration}`,
			sql: `CREATE TABLE IF NOT EXISTS ${main(tables.principalGeneration)} (
  tenant_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  PRIMARY KEY (tenant_id, subject_type, subject_id)
) STRICT`,
		},
		{
			name: `hierarchy-control:${tables.descriptorProfile}`,
			sql: `CREATE TABLE IF NOT EXISTS ${main(tables.descriptorProfile)} (
  sharing_table_prefix TEXT PRIMARY KEY NOT NULL,
  resource_type TEXT NOT NULL,
  descriptor_binding TEXT NOT NULL,
  profile_id TEXT NOT NULL
) STRICT`,
		},
		permanent(tables.descriptorProfile),
		immutable(tables.descriptorProfile),
		{
			// v3 §4: the immutable issuer binding of this profile, written once by catalog registration.
			name: `hierarchy-control:${tables.policyIssuer}`,
			sql: `CREATE TABLE IF NOT EXISTS ${main(tables.policyIssuer)} (
  control_profile_id TEXT PRIMARY KEY NOT NULL,
  policy_store_id TEXT NOT NULL
) STRICT`,
		},
		permanent(tables.policyIssuer),
		immutable(tables.policyIssuer),
		{
			// Supplement §1: write-once descriptor digest per admission + the receipt-bound digest.
			name: `hierarchy-control:${tables.admissionBootstrap}`,
			sql: `CREATE TABLE IF NOT EXISTS ${main(tables.admissionBootstrap)} (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES ${quoteIdentifier([tables.admission])} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  bootstrap_descriptor_digest TEXT NOT NULL CHECK (length(bootstrap_descriptor_digest) = 71 AND bootstrap_descriptor_digest GLOB 'sha256:*'),
  receipt_bootstrap_digest TEXT CHECK (receipt_bootstrap_digest IS NULL OR (length(receipt_bootstrap_digest) = 71 AND receipt_bootstrap_digest GLOB 'sha256:*'))
) STRICT`,
		},
		permanent(tables.admissionBootstrap),
		{
			name: `hierarchy-control:${tables.admissionBootstrap}:bind`,
			sql: `CREATE TRIGGER IF NOT EXISTS ${main(`${tables.admissionBootstrap}_bind`)} BEFORE INSERT ON ${quoteIdentifier([tables.admissionBootstrap])}
BEGIN
  SELECT RAISE(ABORT,'rolebook hierarchy admission bootstrap descriptor is immutable') WHERE EXISTS (SELECT 1 FROM ${quoteIdentifier([tables.admissionBootstrap])} WHERE tenant_id=NEW.tenant_id AND bootstrap_descriptor_digest <> NEW.bootstrap_descriptor_digest);
  UPDATE ${quoteIdentifier([tables.admission])} SET last_admitted_receipt_digest=NULL,last_admitted_lifecycle_generation=NULL WHERE tenant_id=NEW.tenant_id AND NOT EXISTS (SELECT 1 FROM ${quoteIdentifier([tables.admissionBootstrap])} WHERE tenant_id=NEW.tenant_id);
END`,
		},
		{
			name: `hierarchy-control:${tables.admissionBootstrap}:immutable`,
			sql: `CREATE TRIGGER IF NOT EXISTS ${main(`${tables.admissionBootstrap}_digest_immutable`)} BEFORE UPDATE ON ${quoteIdentifier([tables.admissionBootstrap])}
WHEN NEW.bootstrap_descriptor_digest IS NOT OLD.bootstrap_descriptor_digest OR NEW.tenant_id IS NOT OLD.tenant_id
BEGIN SELECT RAISE(ABORT, 'rolebook hierarchy admission bootstrap descriptor is immutable'); END`,
		},
		{
			// C1 control receipt J: immutable replay record written only
			// by enroll, adopt, final activation and completed release; A-referential (restrictive).
			name: `hierarchy-control:${tables.controlReceipt}`,
			sql: receiptSql(tables.controlReceipt, tables.admission),
		},
		{
			name: `hierarchy-control:${tables.controlReceipt}:guard`,
			sql: `CREATE TEMP TABLE IF NOT EXISTS ${shapeGuard} (valid INTEGER NOT NULL CONSTRAINT "Incompatible hierarchy control receipt table" CHECK (valid = 1))`,
		},
		{
			name: `hierarchy-control:${tables.controlReceipt}:validate`,
			sql: `INSERT INTO ${shapeGuard} SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE name='${tables.controlReceipt}' AND type='table' AND substr(sql,instr(sql,'('))='${storedReceiptDefinition(receiptSql(tables.controlReceipt, tables.admission)).replaceAll("'", "''")}')`,
		},
		{
			name: `hierarchy-control:${tables.controlReceipt}:release-guard`,
			sql: `DROP TABLE ${shapeGuard}`,
		},
		{
			name: `hierarchy-control:${tables.controlReceipt}:immutable`,
			sql: `CREATE TRIGGER IF NOT EXISTS ${main(`${tables.controlReceipt}_refuse_update`)} BEFORE UPDATE ON ${quoteIdentifier([tables.controlReceipt])}
BEGIN SELECT RAISE(ABORT, 'rolebook control receipts are immutable'); END`,
		},
		{
			// C1 verifier progress: server-owned, one row per tenant.
			name: `hierarchy-control:${tables.verifierProgress}`,
			sql: `CREATE TABLE IF NOT EXISTS ${main(tables.verifierProgress)} (
  tenant_id TEXT PRIMARY KEY NOT NULL REFERENCES ${quoteIdentifier([tables.admission])} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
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
		},
		...createSqliteGroupGraphMigrations(tables),
		{
			name: `hierarchy-control:${DESCRIPTOR_HIERARCHY_BINDING}`,
			sql: `CREATE TABLE IF NOT EXISTS ${main(DESCRIPTOR_HIERARCHY_BINDING)} (
  sharing_table_prefix TEXT PRIMARY KEY NOT NULL,
  profile_id TEXT NOT NULL
) STRICT`,
		},
		permanent(DESCRIPTOR_HIERARCHY_BINDING),
		immutable(DESCRIPTOR_HIERARCHY_BINDING),
		{
			// Persistence #4: a NEW registration never joins a profile that already admitted a tenant
			// (no family behind an existing A row or IN-7 receipt). An identical rerun conflicts on its
			// existing row and is not a new registration, so it stays idempotent.
			name: `hierarchy-control:${tables.descriptorProfile}:adoption`,
			sql: `CREATE TRIGGER IF NOT EXISTS ${main(`${tables.descriptorProfile}_refuse_adoption`)} BEFORE INSERT ON ${quoteIdentifier([tables.descriptorProfile])}
WHEN EXISTS (SELECT 1 FROM ${quoteIdentifier([tables.admission])})
  AND NOT EXISTS (SELECT 1 FROM ${quoteIdentifier([tables.descriptorProfile])} WHERE sharing_table_prefix = NEW.sharing_table_prefix)
BEGIN SELECT RAISE(ABORT, 'rolebook sharing descriptor cannot be adopted into a hierarchy control profile that already has admitted tenants'); END`,
		},
		{
			// A family bound to another profile is never registered here (also on raw, untransacted runs).
			name: `hierarchy-control:${tables.descriptorProfile}:rebind`,
			sql: `CREATE TRIGGER IF NOT EXISTS ${main(`${tables.descriptorProfile}_refuse_rebind`)} BEFORE INSERT ON ${quoteIdentifier([tables.descriptorProfile])}
WHEN EXISTS (SELECT 1 FROM ${quoteIdentifier([DESCRIPTOR_HIERARCHY_BINDING])} b WHERE b.sharing_table_prefix = NEW.sharing_table_prefix AND b.profile_id <> NEW.profile_id)
BEGIN SELECT RAISE(ABORT, 'rolebook sharing descriptor is already bound to another hierarchy control profile'); END`,
		},
	]);
}

/** Immutability guard for registry rows (BEFORE UPDATE refusal). */
function immutable(table: string): ResourceSharingMigration {
	return {
		name: `hierarchy-control:${table}:immutable`,
		sql: `CREATE TRIGGER IF NOT EXISTS ${quoteIdentifier(["main", `${table}_refuse_update`])} BEFORE UPDATE ON ${quoteIdentifier([table])}
BEGIN SELECT RAISE(ABORT, 'rolebook hierarchy profile bindings are immutable'); END`,
	};
}

/**
 * The descriptor's immutable profile binding, as single statements: the database-wide binding row
 * (one profile per sharing family, forever) and the profile's registry row. An existing row is kept
 * as it is; any disagreement is detected by `assertSqliteProfileBinding` (and the migration runner)
 * and makes the family unavailable.
 */
export function createHierarchyProfileBindingMigrations(input: {
	readonly prefix: string;
	readonly sharingTablePrefix: string;
	readonly resourceType: string;
	readonly descriptorBinding: string;
}): readonly ResourceSharingMigration[] {
	const tables = hierarchyControlTables(input.prefix);
	const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
	// Registry first: its adoption guard refuses before the database-wide binding row is written.
	return Object.freeze([
		{
			name: `${input.sharingTablePrefix}_rolebook_owner:hierarchy-control-registry`,
			sql: `INSERT INTO ${main(tables.descriptorProfile)} (sharing_table_prefix, resource_type, descriptor_binding, profile_id)
VALUES (${literal(input.sharingTablePrefix)}, ${literal(input.resourceType)}, ${literal(input.descriptorBinding)}, ${literal(tables.profileId)})
ON CONFLICT (sharing_table_prefix) DO NOTHING`,
		},
		{
			name: `${input.sharingTablePrefix}_rolebook_owner:hierarchy-control-binding`,
			sql: `INSERT INTO ${main(DESCRIPTOR_HIERARCHY_BINDING)} (sharing_table_prefix, profile_id)
VALUES (${literal(input.sharingTablePrefix)}, ${literal(tables.profileId)}) ON CONFLICT (sharing_table_prefix) DO NOTHING`,
		},
	]);
}

/** Rollback: the caller must first verify no tenant is enrolled (`SELECT 1 FROM admission`). */
export function createHierarchyControlRollbackMigrations(options?: {
	readonly tablePrefix?: string;
}): readonly ResourceSharingRollbackMigration[] {
	const tables = hierarchyControlTables(options?.tablePrefix);
	const dataLoss =
		"every tenant writer-barrier revision; refused while any tenant has hierarchy admission";
	// C0-4: the guard runs BEFORE any DROP and depends on no row trigger (DROP bypasses those): a
	// TEMP check table refuses an insert of a non-zero count of admissions or sticky enrollment
	// marks, so an enrolled profile keeps every control relation. Run the list in order.
	const guard = quoteIdentifier(["temp", "rolebook_hierarchy_rollback_guard"]);
	return Object.freeze([
		{
			name: `hierarchy-control:${tables.admission}:rollback-guard-table`,
			sql: `CREATE TEMP TABLE IF NOT EXISTS "rolebook_hierarchy_rollback_guard" (
  enrolled INTEGER NOT NULL,
  CONSTRAINT "rolebook_hierarchy_rollback_refused_tenant_enrolled" CHECK (enrolled = 0)
)`,
			dataLoss: "none: a temporary guard table",
		},
		{
			name: `hierarchy-control:${tables.admission}:rollback-guard`,
			sql: `INSERT INTO ${guard} (enrolled) SELECT
  (SELECT count(*) FROM ${main(tables.admission)})
  + (SELECT count(*) FROM ${main(tables.barrier)} WHERE enrollment_lifecycle IS NOT NULL)
  + (SELECT count(*) FROM ${main(tables.groupGraph)})`,
			dataLoss:
				"none: refuses while any tenant has hierarchy admission or a sticky enrollment mark",
		},
		...[
			tables.groupEdge,
			tables.groupRepair,
			tables.groupNode,
			tables.groupGraph,
			tables.authoritySemantics,
			tables.controlReceipt,
			tables.verifierProgress,
			tables.policyIssuer,
			tables.admissionBootstrap,
			tables.principalGeneration,
			tables.link,
			tables.inventory,
			tables.hierarchyTenant,
			tables.admission,
			tables.barrier,
		].map((table) => ({
			name: `hierarchy-control:${table}:rollback`,
			sql: `DROP TABLE IF EXISTS ${main(table)}`,
			dataLoss,
		})),
		{
			name: `hierarchy-control:${tables.admission}:rollback-guard-cleanup`,
			sql: `DROP TABLE IF EXISTS ${guard}`,
			dataLoss: "none: the temporary guard table",
		},
	]);
}

function text(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (typeof value === "bigint" || (typeof value === "number" && Number.isSafeInteger(value)))
		return String(value);
	return undefined;
}

function counter(value: unknown): string | undefined {
	const result = text(value);
	return result !== undefined && COUNTER.test(result) ? result : undefined;
}

/** Whether a canonical unsigned decimal fits a signed 64-bit integer; equal lengths compare as text. */
function withinCounterLimit(value: string): boolean {
	return (
		value.length < COUNTER_LIMIT.length ||
		(value.length === COUNTER_LIMIT.length && value <= COUNTER_LIMIT)
	);
}

function decodeAdmission(row: SqlRow): HierarchyAdmissionRow | "malformed" {
	const state = text(row.state);
	const resumes = row.resumes_state === null ? null : text(row.resumes_state);
	const quarantineReason = row.quarantine_reason === null ? null : text(row.quarantine_reason);
	const quarantineType = row.quarantine_type === null ? null : text(row.quarantine_type);
	const quarantineId = row.quarantine_id === null ? null : text(row.quarantine_id);
	const fields = {
		tenantId: text(row.tenant_id),
		lifecycleGeneration: counter(row.lifecycle_generation),
		authorityEpoch: text(row.authority_epoch),
		configurationGeneration: text(row.configuration_generation),
		policyGeneration: counter(row.policy_generation),
		tenantRolesRevision: counter(row.tenant_roles_revision),
		membershipRevision: counter(row.membership_revision),
		bootstrapType: text(row.bootstrap_type),
		bootstrapId: text(row.bootstrap_id),
		bootstrapIncarnation: text(row.bootstrap_incarnation),
	};
	let enrolledTypes: unknown;
	let inheritingTypes: unknown;
	try {
		enrolledTypes = JSON.parse(text(row.enrolled_types) ?? "null");
		inheritingTypes = JSON.parse(text(row.inheriting_types) ?? "null");
	} catch {
		return "malformed";
	}
	if (!Array.isArray(inheritingTypes) || !inheritingTypes.every((type) => typeof type === "string"))
		return "malformed";
	const protocolFloor =
		typeof row.protocol_floor === "bigint" ? Number(row.protocol_floor) : row.protocol_floor;
	// A committed row always carries its issuer (enrollment binds it before commit).
	const policyStoreId = text(row.policy_store_id);
	const policyControlProfileId = text(row.policy_control_profile_id);
	const activeDigest = text(row.policy_active_digest);
	const catalogGeneration = counter(row.policy_catalog_generation);
	// NULL (no side row: unbound/older admission) is decoded and never served (profile_mismatch).
	const digestOf = (value: unknown) =>
		value === null || value === undefined
			? null
			: validBootstrapDescriptorDigest(value)
				? value
				: undefined;
	const bootstrapDescriptorDigest = digestOf(row.bootstrap_descriptor_digest);
	const receiptBootstrapDigest = digestOf(row.receipt_bootstrap_digest);
	const lastAdmittedLifecycleGeneration = counter(row.last_admitted_lifecycle_generation) ?? null;
	const lastAdmittedReceiptDigest = digestOf(row.last_admitted_receipt_digest);
	if (
		(row.last_admitted_lifecycle_generation != null &&
			(!lastAdmittedLifecycleGeneration || lastAdmittedLifecycleGeneration === "0")) ||
		lastAdmittedReceiptDigest === undefined ||
		(lastAdmittedLifecycleGeneration === null) !== (lastAdmittedReceiptDigest === null)
	)
		return "malformed";
	if (
		bootstrapDescriptorDigest === undefined ||
		receiptBootstrapDigest === undefined ||
		!policyStoreId ||
		!policyControlProfileId ||
		!activeDigest ||
		catalogGeneration === undefined ||
		Object.values(fields).some((value) => value === undefined) ||
		state === undefined ||
		!STATES.has(state) ||
		(resumes !== null && resumes !== "building" && resumes !== "active") ||
		typeof protocolFloor !== "number" ||
		!Number.isSafeInteger(protocolFloor) ||
		!Array.isArray(enrolledTypes) ||
		!enrolledTypes.every((type) => typeof type === "string") ||
		(quarantineReason !== null &&
			(quarantineReason === undefined || !CORRUPTIONS.has(quarantineReason))) ||
		quarantineType === undefined ||
		quarantineId === undefined
	)
		return "malformed";
	const batchReceiptFloor = Number(row.protected_batch_receipt_floor);
	if (batchReceiptFloor !== 2 && batchReceiptFloor !== 3)
		throw new HierarchyUnavailableError("protocol_floor");
	return Object.freeze({
		tenantId: fields.tenantId as string,
		state: state as HierarchyAdmissionRow["state"],
		resumes: resumes as HierarchyAdmissionRow["resumes"],
		lifecycleGeneration: fields.lifecycleGeneration as string,
		authorityEpoch: fields.authorityEpoch as string,
		protocolFloor,
		protectedBatchReceiptFloor: batchReceiptFloor as 2 | 3,
		configurationGeneration: fields.configurationGeneration as string,
		policyGeneration: fields.policyGeneration as string,
		tenantRolesRevision: fields.tenantRolesRevision as string,
		enrolledTypes: Object.freeze([...(enrolledTypes as string[])]),
		inheritingTypes: Object.freeze([...(inheritingTypes as string[])]),
		bootstrap: Object.freeze({
			type: fields.bootstrapType as string,
			id: fields.bootstrapId as string,
			incarnation: fields.bootstrapIncarnation as string,
		}),
		bootstrapDescriptorDigest,
		receiptBootstrapDigest,
		membershipRevision: fields.membershipRevision as string,
		lastAdmittedLifecycleGeneration,
		lastAdmittedReceiptDigest,
		receiptDigest: row.receipt_digest === null ? null : (text(row.receipt_digest) ?? null),
		quarantine:
			quarantineReason === null || quarantineType === null || quarantineId === null
				? null
				: Object.freeze({
						ref: Object.freeze({ type: quarantineType, id: quarantineId }),
						reason: quarantineReason as NonNullable<HierarchyAdmissionRow["quarantine"]>["reason"],
					}),
		policyIssuer: Object.freeze({ policyStoreId, controlProfileId: policyControlProfileId }),
		activeDigest,
		catalogGeneration,
	});
}

function decodeLink(row: SqlRow): HierarchyLinkRow {
	const parentType = row.parent_type === null ? null : text(row.parent_type);
	const parentId = row.parent_id === null ? null : text(row.parent_id);
	const height =
		typeof row.subtree_height === "number"
			? row.subtree_height
			: typeof row.subtree_height === "bigint"
				? Number(row.subtree_height)
				: Number.NaN;
	return Object.freeze({
		type: text(row.resource_type) ?? "",
		id: text(row.resource_id) ?? "",
		parent:
			parentType === null && parentId === null
				? null
				: Object.freeze({ type: parentType ?? "", id: parentId ?? "" }),
		subtreeHeight: height,
		linkRevision: counter(row.link_revision) ?? "",
	});
}

const ADMISSION_COLUMNS = `tenant_id, state, resumes_state, CAST(lifecycle_generation AS TEXT) AS lifecycle_generation,
  authority_epoch, protocol_floor, configuration_generation, CAST(policy_generation AS TEXT) AS policy_generation,
  CAST(tenant_roles_revision AS TEXT) AS tenant_roles_revision, enrolled_types, inheriting_types, bootstrap_type, bootstrap_id,
  bootstrap_incarnation, CAST(membership_revision AS TEXT) AS membership_revision, receipt_digest, CAST(last_admitted_lifecycle_generation AS TEXT) AS last_admitted_lifecycle_generation,last_admitted_receipt_digest,
  quarantine_type, quarantine_id, quarantine_reason, policy_store_id, policy_control_profile_id,
  policy_active_digest, CAST(policy_catalog_generation AS TEXT) AS policy_catalog_generation,
  protected_batch_receipt_floor`;

/** The session over one `BEGIN IMMEDIATE` transaction. Internal to first-party adapters. */
export function sqliteHierarchySession(
	transaction: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
): HierarchyStoreSession {
	const barrier = main(tables.barrier);
	const admission = main(tables.admission);
	const hierarchy = main(tables.hierarchyTenant);
	const link = main(tables.link);
	const firstRow = async (sql: string, values: readonly (string | number | null)[]) =>
		(await transaction.query<SqlRow>(sql, values)).rows[0];
	const session: HierarchyStoreSession = {
		async ensureBarrier(tenantId, mode) {
			await transaction.query(
				`INSERT INTO ${barrier} (tenant_id, revision) VALUES (?, 0) ON CONFLICT (tenant_id) DO NOTHING`,
				[tenantId],
			);
			const row = await firstRow(
				mode === "shared"
					? `SELECT CAST(revision AS TEXT) AS revision, CAST(enrollment_lifecycle AS TEXT) AS enrollment_lifecycle FROM ${barrier} WHERE tenant_id = ?`
					: `UPDATE ${barrier} SET revision = revision + 1 WHERE tenant_id = ? AND revision < ${COUNTER_LIMIT}
RETURNING CAST(revision AS TEXT) AS revision, CAST(enrollment_lifecycle AS TEXT) AS enrollment_lifecycle`,
				[tenantId],
			);
			const revision = row && counter(row.revision);
			const enrollment =
				row && (row.enrollment_lifecycle === null ? null : counter(row.enrollment_lifecycle));
			if (revision === undefined || enrollment === undefined)
				throw new HierarchyUnavailableError("barrier_missing");
			return Object.freeze({ revision, enrollmentLifecycle: enrollment });
		},
		async markBarrierEnrolled(tenantId, lifecycleGeneration) {
			const updated = await transaction.query(
				`UPDATE ${barrier} SET enrollment_lifecycle = CAST(? AS INTEGER) WHERE tenant_id = ? AND enrollment_lifecycle IS NULL RETURNING 1`,
				[lifecycleGeneration, tenantId],
			);
			if (updated.rows.length !== 1) throw new HierarchyUnavailableError("corrupt");
		},
		async readAdmission(tenantId) {
			// BEGIN IMMEDIATE already holds the only write lock; there are no row locks to take.
			let result: Awaited<ReturnType<typeof transaction.query<SqlRow>>>;
			try {
				result = await transaction.query<SqlRow>(
					`SELECT ${ADMISSION_COLUMNS}, b.bootstrap_descriptor_digest AS bootstrap_descriptor_digest,
  b.receipt_bootstrap_digest AS receipt_bootstrap_digest
FROM ${admission} AS a LEFT JOIN ${main(tables.admissionBootstrap)} AS b USING (tenant_id) WHERE tenant_id = ?`,
					[tenantId],
				);
			} catch (error) {
				// The additive bootstrap side table, or the batch-receipt floor column, not migrated
				// for this release: typed, never raw.
				if (
					missingSqliteRelation(error, tables.admissionBootstrap) ||
					missingSqliteRelation(error, "protected_batch_receipt_floor")
				)
					throw new HierarchyUnavailableError("profile_mismatch", { cause: error });
				throw error;
			}
			const row = result.rows[0];
			if (row === undefined) return undefined;
			if (result.rows.length !== 1) return "malformed";
			const decoded = decodeAdmission(row);
			return decoded !== "malformed" && decoded.tenantId === tenantId ? decoded : "malformed";
		},
		async insertAdmission(value) {
			await transaction.query(
				`INSERT INTO ${admission} (tenant_id, state, resumes_state, lifecycle_generation, authority_epoch,
  protocol_floor, configuration_generation, policy_generation, tenant_roles_revision, enrolled_types,
  bootstrap_type, bootstrap_id, bootstrap_incarnation, membership_revision, receipt_digest, inheriting_types)
VALUES (?, ?, ?, CAST(? AS INTEGER), ?, ?, ?, CAST(? AS INTEGER), CAST(? AS INTEGER), ?, ?, ?, ?, CAST(? AS INTEGER), ?, ?)`,
				[
					value.tenantId,
					value.state,
					value.resumes,
					value.lifecycleGeneration,
					value.authorityEpoch,
					value.protocolFloor,
					value.configurationGeneration,
					value.policyGeneration,
					value.tenantRolesRevision,
					JSON.stringify(value.enrolledTypes),
					value.bootstrap.type,
					value.bootstrap.id,
					value.bootstrap.incarnation,
					value.membershipRevision,
					value.receiptDigest,
					JSON.stringify(value.inheritingTypes),
				],
			);
			if (value.bootstrapDescriptorDigest !== null)
				await transaction.query(
					`INSERT INTO ${main(tables.admissionBootstrap)} (tenant_id, bootstrap_descriptor_digest) VALUES (?, ?)`,
					[value.tenantId, value.bootstrapDescriptorDigest],
				);
		},
		async bindAdmissionPolicy(tenantId, identity) {
			const updated = await transaction.query(
				`UPDATE ${admission} SET policy_store_id = ?, policy_control_profile_id = ?, policy_active_digest = ?,
  policy_catalog_generation = CAST(? AS INTEGER), policy_generation = CAST(? AS INTEGER), tenant_roles_revision = CAST(? AS INTEGER)
WHERE tenant_id = ? AND policy_store_id IS NULL RETURNING 1`,
				[
					identity.policyStoreId,
					identity.controlProfileId,
					identity.activeDigest,
					identity.catalogGeneration,
					identity.activeGeneration,
					identity.tenantRolesRevision,
					tenantId,
				],
			);
			return updated.rows.length === 1;
		},
		async updateAdmissionLifecycle(input) {
			const updated = await transaction.query(
				`UPDATE ${admission} SET state = ?, resumes_state = ?, lifecycle_generation = CAST(? AS INTEGER),
  ${input.state === "quarantined" ? "last_admitted_receipt_digest=NULL,last_admitted_lifecycle_generation=NULL," : ""}quarantine_type = ?, quarantine_id = ?, quarantine_reason = ?
WHERE tenant_id = ? AND lifecycle_generation = CAST(? AS INTEGER) RETURNING 1`,
				[
					input.state,
					input.resumes,
					input.lifecycleGeneration,
					input.quarantine?.ref.type ?? null,
					input.quarantine?.ref.id ?? null,
					input.quarantine?.reason ?? null,
					input.tenantId,
					input.expectedLifecycleGeneration,
				],
			);
			return updated.rows.length === 1;
		},
		async lockHierarchyRow(tenantId) {
			// C0-3: H without advancing (BEGIN IMMEDIATE already excludes every other writer).
			await transaction.query(
				`INSERT INTO ${hierarchy} (tenant_id, revision) VALUES (?, 0) ON CONFLICT (tenant_id) DO NOTHING`,
				[tenantId],
			);
		},
		async advanceHierarchyRevision(tenantId) {
			await transaction.query(
				`INSERT INTO ${hierarchy} (tenant_id, revision) VALUES (?, 0) ON CONFLICT (tenant_id) DO NOTHING`,
				[tenantId],
			);
			const row = await firstRow(
				`UPDATE ${hierarchy} SET revision = revision + 1 WHERE tenant_id = ? AND revision < ${COUNTER_LIMIT}
RETURNING CAST(revision AS TEXT) AS revision`,
				[tenantId],
			);
			const revision = row && counter(row.revision);
			if (revision === undefined) throw new HierarchyUnavailableError("budget_exhausted");
			return revision;
		},
		async readLink(tenantId, ref) {
			const row = await firstRow(
				`SELECT resource_type, resource_id, parent_type, parent_id, subtree_height, CAST(link_revision AS TEXT) AS link_revision
FROM ${link} WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
				[tenantId, ref.type, ref.id],
			);
			return row === undefined ? undefined : decodeLink(row);
		},
		async highestChildHeight(tenantId, parent) {
			const row = await firstRow(
				`SELECT subtree_height FROM ${link} WHERE tenant_id = ? AND parent_type = ? AND parent_id = ?
ORDER BY subtree_height DESC LIMIT 1`,
				[tenantId, parent.type, parent.id],
			);
			if (row === undefined) return undefined;
			return typeof row.subtree_height === "number" ? row.subtree_height : Number.NaN;
		},
		async insertLink(tenantId, value) {
			await transaction.query(
				`INSERT INTO ${link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES (?, ?, ?, ?, ?, 0, CAST(? AS INTEGER))`,
				[
					tenantId,
					value.ref.type,
					value.ref.id,
					value.parent?.type ?? null,
					value.parent?.id ?? null,
					value.linkRevision,
				],
			);
		},
		async setLinkParent(tenantId, ref, parent, linkRevision) {
			await transaction.query(
				`UPDATE ${link} SET parent_type = ?, parent_id = ?, link_revision = CAST(? AS INTEGER)
WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
				[parent?.type ?? null, parent?.id ?? null, linkRevision, tenantId, ref.type, ref.id],
			);
		},
		async setLinkHeight(tenantId, ref, height) {
			await transaction.query(
				`UPDATE ${link} SET subtree_height = ? WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
				[height, tenantId, ref.type, ref.id],
			);
		},
		async deleteLink(tenantId, ref) {
			await transaction.query(
				`DELETE FROM ${link} WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
				[tenantId, ref.type, ref.id],
			);
		},
	};
	return Object.freeze(session);
}

/** The IN-7 activation session (see the PostgreSQL twin); BEGIN IMMEDIATE holds the write lock. */
export function sqliteActivationSession(
	transaction: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	placement?: readonly (PlacementDescriptor & {
		descriptorBinding: string;
		sharingTablePrefix: string;
	})[],
): ActivationSession {
	const base = sqliteHierarchySession(transaction, tables);
	const admission = main(tables.admission);
	const inventory = main(tables.inventory);
	const session: ActivationSession = {
		async unplacedResource(tenantId) {
			if (!placement) throw new HierarchyUnavailableError("profile_mismatch");
			const admission = await base.readAdmission(tenantId, "none");
			const families = await session.listRegisteredRelations();
			if (!admission || admission === "malformed" || families === "malformed")
				throw new HierarchyUnavailableError("corrupt");
			const enrolled = admission.enrolledTypes.map((type) => {
				const matches = placement.filter((d) => d.resourceType === type);
				const d = matches[0];
				const registered = families.filter((f) => f.resourceType === type);
				const family = registered[0];
				if (
					matches.length !== 1 ||
					!d ||
					registered.length !== 1 ||
					!family ||
					family.sharingTablePrefix !== d.sharingTablePrefix ||
					family.descriptorBinding !== d.descriptorBinding
				)
					throw new HierarchyUnavailableError("profile_mismatch");
				return d;
			});
			return unplacedResource(enrolled, main(tables.link), transaction, tenantId);
		},
		...base,
		controlProfileId: tables.profileId,
		async listRegisteredRelations() {
			// The profile's own registry in `main`, never a caller-supplied relation list.
			const result = await transaction.query<SqlRow>(
				`SELECT sharing_table_prefix, resource_type, descriptor_binding, profile_id
FROM ${main(tables.descriptorProfile)} ORDER BY sharing_table_prefix, resource_type`,
			);
			const relations = [];
			for (const row of result.rows) {
				const sharingTablePrefix = text(row.sharing_table_prefix);
				const resourceType = text(row.resource_type);
				const descriptorBinding = text(row.descriptor_binding);
				if (
					!sharingTablePrefix ||
					!resourceType ||
					!descriptorBinding ||
					text(row.profile_id) !== tables.profileId
				)
					return "malformed";
				relations.push(Object.freeze({ sharingTablePrefix, resourceType, descriptorBinding }));
			}
			return Object.freeze(relations);
		},
		async scanMembershipRows(relation, tenantId, after, limit) {
			const member = main(`${relation.sharingTablePrefix}_rolebook_member`);
			// The raw table: expired memberships are part of the inventory (IN-7).
			const result = await transaction.query<SqlRow>(
				after === null
					? `SELECT resource_id, subject_type, subject_id, role, expires_at FROM ${member}
WHERE tenant_id = ? ORDER BY resource_id, subject_type, subject_id LIMIT ?`
					: `SELECT resource_id, subject_type, subject_id, role, expires_at FROM ${member}
WHERE tenant_id = ? AND (resource_id, subject_type, subject_id) > (?, ?, ?)
ORDER BY resource_id, subject_type, subject_id LIMIT ?`,
				after === null
					? [tenantId, limit]
					: [tenantId, after.resourceId, after.subjectType, after.subjectId, limit],
			);
			return Object.freeze(
				result.rows.map((row) => {
					const resourceId = text(row.resource_id);
					const subjectType = text(row.subject_type);
					const subjectId = text(row.subject_id);
					const role = text(row.role);
					if (!resourceId || !subjectType || !subjectId || role === undefined)
						throw new HierarchyUnavailableError("corrupt");
					const raw = row.expires_at;
					const expiresAt =
						(typeof raw === "number" || typeof raw === "bigint") &&
						Number.isSafeInteger(Number(raw))
							? new Date(Number(raw))
							: undefined;
					if (raw !== null && (!expiresAt || !Number.isFinite(expiresAt.getTime())))
						throw new HierarchyUnavailableError("corrupt");
					return Object.freeze({
						resourceId,
						subjectType,
						subjectId,
						role,
						...(expiresAt ? { expiresAt } : {}),
					});
				}),
			);
		},
		async readInventory(tenantId) {
			const row = (
				await transaction.query<SqlRow>(
					`SELECT tenant_id, CAST(lifecycle_generation AS TEXT) AS lifecycle_generation,
  CAST(policy_generation AS TEXT) AS policy_generation, CAST(tenant_roles_revision AS TEXT) AS tenant_roles_revision,
  configuration_generation, scope_digest, relation_index, cursor_resource_id, cursor_subject_type,
  cursor_subject_id, CAST(rows_scanned AS TEXT) AS rows_scanned, complete
FROM ${inventory} WHERE tenant_id = ?`,
					[tenantId],
				)
			).rows[0];
			if (row === undefined) return undefined;
			const fields = {
				lifecycleGeneration: counter(row.lifecycle_generation),
				policyGeneration: counter(row.policy_generation),
				tenantRolesRevision: counter(row.tenant_roles_revision),
				rowsScanned: counter(row.rows_scanned),
				configurationGeneration: text(row.configuration_generation),
				scopeDigest: text(row.scope_digest),
			};
			const relationIndex = Number(row.relation_index);
			const complete = Number(row.complete);
			if (
				Object.values(fields).some((value) => value === undefined) ||
				!Number.isSafeInteger(relationIndex) ||
				(complete !== 0 && complete !== 1) ||
				text(row.tenant_id) !== tenantId
			)
				return "malformed";
			return Object.freeze({
				tenantId,
				lifecycleGeneration: fields.lifecycleGeneration as string,
				policyGeneration: fields.policyGeneration as string,
				tenantRolesRevision: fields.tenantRolesRevision as string,
				configurationGeneration: fields.configurationGeneration as string,
				scopeDigest: fields.scopeDigest as string,
				relationIndex,
				cursor:
					row.cursor_resource_id === null
						? null
						: {
								resourceId: text(row.cursor_resource_id) ?? "",
								subjectType: text(row.cursor_subject_type) ?? "",
								subjectId: text(row.cursor_subject_id) ?? "",
							},
				rowsScanned: fields.rowsScanned as string,
				complete: complete === 1,
			});
		},
		async writeInventory(progress) {
			await transaction.query(
				`INSERT INTO ${inventory} (tenant_id, lifecycle_generation, policy_generation, tenant_roles_revision,
  configuration_generation, scope_digest, relation_index, cursor_resource_id, cursor_subject_type, cursor_subject_id,
  rows_scanned, complete)
VALUES (?, CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER), ?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), ?)
ON CONFLICT (tenant_id) DO UPDATE SET lifecycle_generation = excluded.lifecycle_generation,
  policy_generation = excluded.policy_generation, tenant_roles_revision = excluded.tenant_roles_revision,
  configuration_generation = excluded.configuration_generation, scope_digest = excluded.scope_digest,
  relation_index = excluded.relation_index, cursor_resource_id = excluded.cursor_resource_id,
  cursor_subject_type = excluded.cursor_subject_type, cursor_subject_id = excluded.cursor_subject_id,
  rows_scanned = excluded.rows_scanned, complete = excluded.complete`,
				[
					progress.tenantId,
					progress.lifecycleGeneration,
					progress.policyGeneration,
					progress.tenantRolesRevision,
					progress.configurationGeneration,
					progress.scopeDigest,
					progress.relationIndex,
					progress.cursor?.resourceId ?? null,
					progress.cursor?.subjectType ?? null,
					progress.cursor?.subjectId ?? null,
					progress.rowsScanned,
					progress.complete ? 1 : 0,
				],
			);
		},
		async readAuthoritySemantics(tenantId, generation) {
			const row = (
				await transaction.query<SqlRow>(
					`SELECT receipt_digest,receipt_preimage_json,authority_epoch,bootstrap_descriptor_digest,semantics_digest,semantics_json FROM ${main(tables.authoritySemantics)} WHERE tenant_id=? AND lifecycle_generation=CAST(? AS INTEGER)`,
					[tenantId, generation],
				)
			).rows[0];
			return (
				row && {
					receipt_digest: row.receipt_digest,
					receipt_preimage_json: row.receipt_preimage_json,
					authority_epoch: row.authority_epoch,
					bootstrap_descriptor_digest: row.bootstrap_descriptor_digest,
					semantics_digest: row.semantics_digest,
					semantics_json: row.semantics_json,
				}
			);
		},
		async activateAdmission(input) {
			const updated = await transaction.query(
				`UPDATE ${admission} SET state = 'active', lifecycle_generation = CAST(? AS INTEGER), inheriting_types = ?,
  last_admitted_lifecycle_generation=CAST(? AS INTEGER),last_admitted_receipt_digest=?,receipt_digest = ?, policy_generation = CAST(? AS INTEGER), tenant_roles_revision = CAST(? AS INTEGER),
  policy_active_digest = ?, policy_catalog_generation = CAST(? AS INTEGER)
WHERE tenant_id = ? AND lifecycle_generation = CAST(? AS INTEGER) AND state = 'building'
  AND policy_store_id = ? AND policy_control_profile_id = ? AND membership_revision = CAST(? AS INTEGER)
  AND last_admitted_lifecycle_generation IS CAST(? AS INTEGER) AND last_admitted_receipt_digest IS ?
  AND EXISTS (SELECT 1 FROM ${inventory} WHERE tenant_id = ? AND complete = 1 AND scope_digest = ?) RETURNING 1`,
				[
					input.lifecycleGeneration,
					JSON.stringify(input.inheritingTypes),
					input.lifecycleGeneration,
					input.receiptDigest,
					input.receiptDigest,
					input.identity.activeGeneration,
					input.identity.tenantRolesRevision,
					input.identity.activeDigest,
					input.identity.catalogGeneration,
					input.tenantId,
					input.expectedLifecycleGeneration,
					input.identity.policyStoreId,
					input.identity.controlProfileId,
					input.expectedMembershipRevision,
					input.expectedPriorGeneration,
					input.expectedPriorDigest,
					input.tenantId,
					input.expectedScopeDigest,
				],
			);
			if (updated.rows.length !== 1) return false;
			// The receipt binds the enrollment-written digest (never a NULL/other one).
			const bound = await transaction.query(
				`UPDATE ${main(tables.admissionBootstrap)} SET receipt_bootstrap_digest = ?
WHERE tenant_id = ? AND bootstrap_descriptor_digest = ? RETURNING 1`,
				[input.receiptBootstrapDigest, input.tenantId, input.receiptBootstrapDigest],
			);
			if (bound.rows.length !== 1) throw new HierarchyUnavailableError("profile_mismatch");
			const inserted = await transaction.query(
				`INSERT INTO ${main(tables.authoritySemantics)} (tenant_id,lifecycle_generation,receipt_digest,receipt_preimage_json,authority_epoch,bootstrap_descriptor_digest,semantics_digest,semantics_json,created_at) VALUES (?,?,?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT (tenant_id,lifecycle_generation) DO NOTHING RETURNING 1`,
				[
					input.tenantId,
					input.lifecycleGeneration,
					input.receiptDigest,
					input.receiptPreimageJson,
					input.authorityEpoch,
					input.receiptBootstrapDigest,
					input.semanticsDigest,
					input.semanticsJson,
				],
			);
			if (inserted.rows.length !== 1) throw new HierarchyUnavailableError("lifecycle_mismatch");
			return true;
		},
	};
	return Object.freeze(session);
}

const CONTROL_DIGEST = /^sha256:[0-9a-f]{64}$/;
const CONTROL_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RECEIPT_OPERATIONS = new Set(["enroll", "activate", "release", "adopt"]);
const RECEIPT_RESULTS = new Set([
	"adopted",
	"enrolled",
	"activated",
	"released_active",
	"released_building",
]);
/** RC3: the only valid operation→result pairs of a control receipt (decoder-enforced). */
const RECEIPT_PAIRS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	enroll: Object.freeze(["enrolled"]),
	adopt: Object.freeze(["adopted"]),
	activate: Object.freeze(["activated"]),
	release: Object.freeze(["released_active", "released_building"]),
});

/** A STRICT INTEGER column read back by any driver (number or bigint), else undefined. */
function integer(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value)) return value;
	if (
		typeof value === "bigint" &&
		value >= BigInt(Number.MIN_SAFE_INTEGER) &&
		value <= BigInt(Number.MAX_SAFE_INTEGER)
	)
		return Number(value);
	return undefined;
}

function flag(value: unknown): boolean | undefined {
	const decoded = integer(value);
	return decoded === 0 ? false : decoded === 1 ? true : undefined;
}

function decodeControlReceipt(row: SqlRow, tenantId: string): ControlReceiptRow | "malformed" {
	const fields = {
		tenantId: typeof row.tenant_id === "string" ? row.tenant_id : undefined,
		idempotencyKey: typeof row.idempotency_key === "string" ? row.idempotency_key : undefined,
		operation: typeof row.operation === "string" ? row.operation : undefined,
		actorDigest: typeof row.actor_digest === "string" ? row.actor_digest : undefined,
		requestDigest: typeof row.request_digest === "string" ? row.request_digest : undefined,
		authorityEpoch: typeof row.authority_epoch === "string" ? row.authority_epoch : undefined,
		lifecycleGeneration: counter(row.lifecycle_generation),
		resultKind: typeof row.result_kind === "string" ? row.result_kind : undefined,
		resultDigest: typeof row.result_digest === "string" ? row.result_digest : undefined,
		createdAt: typeof row.created_at === "string" ? row.created_at : undefined,
	};
	if (
		fields.tenantId !== tenantId ||
		!fields.idempotencyKey ||
		fields.idempotencyKey.length > 128 ||
		!RECEIPT_OPERATIONS.has(fields.operation ?? "") ||
		!RECEIPT_RESULTS.has(fields.resultKind ?? "") ||
		// RC3: the exact operation→result pairing, independent of any table CHECK.
		!RECEIPT_PAIRS[fields.operation as string]?.includes(fields.resultKind as string) ||
		![fields.actorDigest, fields.requestDigest, fields.resultDigest].every(
			(value) => value !== undefined && CONTROL_DIGEST.test(value),
		) ||
		!fields.authorityEpoch ||
		fields.authorityEpoch.length > 128 ||
		fields.lifecycleGeneration === undefined ||
		fields.lifecycleGeneration === "0" ||
		fields.createdAt === undefined ||
		!CONTROL_INSTANT.test(fields.createdAt)
	)
		return "malformed";
	return Object.freeze(fields) as ControlReceiptRow;
}

function decodeVerifierProgress(row: SqlRow, tenantId: string): VerifierProgressRow | "malformed" {
	const lifecycleGeneration = counter(row.lifecycle_generation);
	const hRevision = counter(row.h_revision);
	const authorityEpoch = typeof row.authority_epoch === "string" ? row.authority_epoch : undefined;
	const pass = integer(row.pass);
	const changedInPass = flag(row.changed_in_pass);
	const clean = flag(row.clean);
	const cursorType =
		row.cursor_resource_type === null
			? null
			: typeof row.cursor_resource_type === "string"
				? row.cursor_resource_type
				: undefined;
	const cursorId =
		row.cursor_resource_id === null
			? null
			: typeof row.cursor_resource_id === "string"
				? row.cursor_resource_id
				: undefined;
	if (
		row.tenant_id !== tenantId ||
		!authorityEpoch ||
		lifecycleGeneration === undefined ||
		lifecycleGeneration === "0" ||
		hRevision === undefined ||
		hRevision === "0" ||
		pass === undefined ||
		pass < 1 ||
		pass > 17 ||
		changedInPass === undefined ||
		clean === undefined ||
		cursorType === undefined ||
		cursorId === undefined ||
		(cursorType === null) !== (cursorId === null) ||
		(clean && (cursorType !== null || changedInPass))
	)
		return "malformed";
	return Object.freeze({
		tenantId,
		authorityEpoch,
		lifecycleGeneration,
		pass,
		cursor:
			cursorType === null || cursorId === null
				? null
				: Object.freeze({ type: cursorType, id: cursorId }),
		changedInPass,
		hRevision,
		clean,
	});
}

/**
 * C1 control session (closure §3; PostgreSQL twin): the activation session of the SAME
 * `BEGIN IMMEDIATE` transaction plus the control-only storage operations. I/O only.
 */
export function sqliteControlSession(
	transaction: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
): HierarchyControlSession {
	const base = sqliteActivationSession(transaction, tables);
	const admission = main(tables.admission);
	const admissionBootstrap = main(tables.admissionBootstrap);
	const hierarchy = main(tables.hierarchyTenant);
	const link = main(tables.link);
	const inventory = main(tables.inventory);
	const receipt = main(tables.controlReceipt);
	const progress = main(tables.verifierProgress);
	const session: HierarchyControlSession = {
		...base,
		async deleteInventory(tenantId) {
			await transaction.query(`DELETE FROM ${inventory} WHERE tenant_id = ?`, [tenantId]);
		},
		async resetAdmission(input) {
			const sets = [
				"state = ?",
				"resumes_state = ?",
				"lifecycle_generation = CAST(? AS INTEGER)",
				"authority_epoch = COALESCE(?, authority_epoch)",
				"receipt_digest = NULL",
				"inheriting_types = ?",
			];
			const values: (string | null)[] = [
				input.state,
				input.resumes,
				input.lifecycleGeneration,
				input.authorityEpoch ?? null,
				JSON.stringify([]),
			];
			if (input.state === "building")
				sets.push("quarantine_type = NULL", "quarantine_id = NULL", "quarantine_reason = NULL");
			let issuer = "";
			const where: (string | null)[] = [input.tenantId, input.expectedLifecycleGeneration];
			if (input.tuple) {
				const identity = input.tuple.identity;
				sets.push(
					"configuration_generation = ?",
					"policy_generation = CAST(? AS INTEGER)",
					"tenant_roles_revision = CAST(? AS INTEGER)",
					"policy_active_digest = ?",
					"policy_catalog_generation = CAST(? AS INTEGER)",
				);
				values.push(
					input.tuple.configurationGeneration,
					identity.activeGeneration,
					identity.tenantRolesRevision,
					identity.activeDigest,
					identity.catalogGeneration,
				);
				issuer = " AND policy_store_id = ? AND policy_control_profile_id = ?";
				where.push(identity.policyStoreId, identity.controlProfileId);
			}
			const updated = await transaction.query(
				`UPDATE ${admission} SET ${input.authorityEpoch !== undefined || input.state === "quarantined" ? "last_admitted_receipt_digest=NULL,last_admitted_lifecycle_generation=NULL," : ""}${sets.join(", ")}
WHERE tenant_id = ? AND lifecycle_generation = CAST(? AS INTEGER)${issuer} RETURNING 1`,
				[...values, ...where],
			);
			if (updated.rows.length !== 1) return false;
			// The receipt-bound digest lives in the write-once side table (its own digest stays).
			await transaction.query(
				`UPDATE ${admissionBootstrap} SET receipt_bootstrap_digest = NULL WHERE tenant_id = ?`,
				[input.tenantId],
			);
			return true;
		},
		async readControlReceipt(tenantId, idempotencyKey) {
			const result = await transaction.query<SqlRow>(
				`SELECT tenant_id, idempotency_key, operation, actor_digest, request_digest, authority_epoch,
  CAST(lifecycle_generation AS TEXT) AS lifecycle_generation, result_kind, result_digest, created_at
FROM ${receipt} WHERE tenant_id = ? AND idempotency_key = ?`,
				[tenantId, idempotencyKey],
			);
			const row = result.rows[0];
			if (row === undefined) return undefined;
			if (result.rows.length !== 1) return "malformed";
			const decoded = decodeControlReceipt(row, tenantId);
			return decoded !== "malformed" && decoded.idempotencyKey === idempotencyKey
				? decoded
				: "malformed";
		},
		async insertControlReceipt(row) {
			await transaction.query(
				`INSERT INTO ${receipt} (tenant_id, idempotency_key, operation, actor_digest, request_digest, authority_epoch,
  lifecycle_generation, result_kind, result_digest, created_at)
VALUES (?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), ?, ?, ?)`,
				[
					row.tenantId,
					row.idempotencyKey,
					row.operation,
					row.actorDigest,
					row.requestDigest,
					row.authorityEpoch,
					row.lifecycleGeneration,
					row.resultKind,
					row.resultDigest,
					row.createdAt,
				],
			);
		},
		async deleteControlReceipts(tenantId) {
			await transaction.query(`DELETE FROM ${receipt} WHERE tenant_id = ?`, [tenantId]);
		},
		async readVerifierProgress(tenantId) {
			const result = await transaction.query<SqlRow>(
				`SELECT tenant_id, authority_epoch, CAST(lifecycle_generation AS TEXT) AS lifecycle_generation, pass,
  cursor_resource_type, cursor_resource_id, changed_in_pass, CAST(h_revision AS TEXT) AS h_revision, clean
FROM ${progress} WHERE tenant_id = ?`,
				[tenantId],
			);
			const row = result.rows[0];
			if (row === undefined) return undefined;
			if (result.rows.length !== 1) return "malformed";
			return decodeVerifierProgress(row, tenantId);
		},
		async writeVerifierProgress(row, expected) {
			const values = [
				row.authorityEpoch,
				row.lifecycleGeneration,
				row.pass,
				row.cursor?.type ?? null,
				row.cursor?.id ?? null,
				row.changedInPass ? 1 : 0,
				row.hRevision,
				row.clean ? 1 : 0,
			];
			const result =
				expected === null
					? await transaction.query(
							`INSERT INTO ${progress} (authority_epoch, lifecycle_generation, pass, cursor_resource_type,
  cursor_resource_id, changed_in_pass, h_revision, clean, tenant_id)
VALUES (?, CAST(? AS INTEGER), ?, ?, ?, ?, CAST(? AS INTEGER), ?, ?) ON CONFLICT (tenant_id) DO NOTHING RETURNING 1`,
							[...values, row.tenantId],
						)
					: await transaction.query(
							`UPDATE ${progress} SET authority_epoch = ?, lifecycle_generation = CAST(? AS INTEGER), pass = ?,
  cursor_resource_type = ?, cursor_resource_id = ?, changed_in_pass = ?, h_revision = CAST(? AS INTEGER), clean = ?
WHERE tenant_id = ? AND h_revision = CAST(? AS INTEGER) AND authority_epoch = ?
  AND lifecycle_generation = CAST(? AS INTEGER) RETURNING 1`,
							[
								...values,
								row.tenantId,
								expected.hRevision,
								expected.authorityEpoch,
								expected.lifecycleGeneration,
							],
						);
			return result.rows.length === 1;
		},
		async deleteVerifierProgress(tenantId) {
			await transaction.query(`DELETE FROM ${progress} WHERE tenant_id = ?`, [tenantId]);
		},
		async readHierarchyRevision(tenantId) {
			// BEGIN IMMEDIATE already holds the only write lock: both modes are the same read.
			const row = (
				await transaction.query<SqlRow>(
					`SELECT CAST(revision AS TEXT) AS revision FROM ${hierarchy} WHERE tenant_id = ?`,
					[tenantId],
				)
			).rows[0];
			if (row === undefined) return undefined;
			const revision = counter(row.revision);
			if (revision === undefined) throw new HierarchyUnavailableError("corrupt");
			return revision;
		},
		async scanLinks(tenantId, after, limit) {
			const result = await transaction.query<SqlRow>(
				after === null
					? `SELECT resource_type, resource_id, parent_type, parent_id, subtree_height, CAST(link_revision AS TEXT) AS link_revision
FROM ${link} WHERE tenant_id = ? ORDER BY resource_type, resource_id LIMIT ?`
					: `SELECT resource_type, resource_id, parent_type, parent_id, subtree_height, CAST(link_revision AS TEXT) AS link_revision
FROM ${link} WHERE tenant_id = ? AND (resource_type, resource_id) > (?, ?)
ORDER BY resource_type, resource_id LIMIT ?`,
				after === null ? [tenantId, limit] : [tenantId, after.type, after.id, limit],
			);
			return Object.freeze(result.rows.map(decodeLink));
		},
	};
	return Object.freeze(session);
}

/** What one adapter's descriptor claims, compared with the profile's immutable registry. */
export interface SqliteDescriptorProfileClaim {
	readonly sharingTablePrefix: string;
	readonly resourceType: string;
	readonly descriptorBinding: string;
}

/**
 * Immutable-configuration validation before B (see the PostgreSQL twin): the family is registered
 * in this profile with the same identity and type, its database-wide binding names this profile,
 * and no TEMP object shadows any control, binding, resource or sharing table name.
 */
export async function assertSqliteProfileBinding(
	transaction: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	claim: SqliteDescriptorProfileClaim,
): Promise<void> {
	// Control and binding names only: the resource and sharing tables keep their existing
	// `main`-qualified statements and TEMP-shadow guards (and those guards' exact refusals).
	const guarded = JSON.stringify([
		DESCRIPTOR_HIERARCHY_BINDING,
		tables.barrier,
		tables.admission,
		tables.hierarchyTenant,
		tables.link,
		tables.inventory,
		tables.principalGeneration,
		tables.descriptorProfile,
		tables.controlReceipt,
		tables.verifierProgress,
		tables.groupGraph,
		tables.groupNode,
		tables.groupEdge,
		tables.groupRepair,
	]);
	let row: SqlRow | undefined;
	try {
		row = (
			await transaction.query<SqlRow>(
				`SELECT EXISTS (SELECT 1 FROM ${main(tables.descriptorProfile)} WHERE sharing_table_prefix = ?) AS registered,
  EXISTS (
    SELECT 1 FROM ${main(tables.descriptorProfile)} p
    WHERE p.sharing_table_prefix = ? AND p.profile_id = ? AND p.resource_type = ? AND p.descriptor_binding = ?
      AND (SELECT b.profile_id FROM ${main(DESCRIPTOR_HIERARCHY_BINDING)} b WHERE b.sharing_table_prefix = ?) = ?
  ) AS matches,
  (SELECT count(*) FROM temp.sqlite_master WHERE name IN (SELECT value FROM json_each(?))) AS shadows`,
				[
					claim.sharingTablePrefix,
					claim.sharingTablePrefix,
					tables.profileId,
					claim.resourceType,
					claim.descriptorBinding,
					claim.sharingTablePrefix,
					tables.profileId,
					guarded,
				],
			)
		).rows[0];
	} catch (error) {
		// `missingTable` matches every `no such table: main.<x>` (the captured names include the
		// `main` schema), so a missing database-wide binding table is unbound here too.
		if (missingTable(error, tables))
			throw new HierarchyUnavailableError("profile_unbound", { cause: error });
		throw error;
	}
	if (Number(row?.registered) !== 1) throw new HierarchyUnavailableError("profile_unbound");
	if (Number(row?.matches) !== 1 || Number(row?.shadows) !== 0)
		throw new HierarchyUnavailableError("profile_mismatch");
}

/**
 * Flat decision reads: one statement at the read's snapshot refusing a tenant whose hierarchy
 * enrollment has started (see the PostgreSQL twin). Missing control tables are unavailable.
 */
export async function flatReadProbe(
	context: ProfiledContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<void> {
	const tables = await boundProfile(context, transaction);
	let row: SqlRow | undefined;
	try {
		row = (
			await transaction.query<SqlRow>(
				`SELECT (EXISTS (SELECT 1 FROM ${main(tables.admission)} WHERE tenant_id = ?)
  OR EXISTS (SELECT 1 FROM ${main(tables.barrier)} WHERE tenant_id = ? AND enrollment_lifecycle IS NOT NULL)) AS enrolled`,
				[tenantId, tenantId],
			)
		).rows[0];
	} catch (error) {
		if (missingTable(error, tables))
			throw new HierarchyUnavailableError("barrier_missing", { cause: error });
		throw error;
	}
	if (Number(row?.enrolled) !== 0) throw new HierarchyUnavailableError("enrolled");
	// Proved flat: an inheriting recursive-reaching type is never served flat (by type, no lookup).
	assertFlatRouteServed((context as { readonly options?: object }).options);
}

/** R6 flat-profile prefix; a refusal in a registered caller-owned transaction is also rollback-only. */
export async function assertSqliteFlatTenants(
	transaction: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	tenantIds: readonly string[],
): Promise<void> {
	await withSqliteHierarchyRefusal(transaction, tables, () =>
		assertFlatTenants(sqliteHierarchySession(transaction, tables), tenantIds),
	);
}

/**
 * The protected/managed content prefix (R6 matrix): profile check, then B, A; see
 * `assertProtectedContentWritable`. BEGIN IMMEDIATE already holds the database write lock.
 */
export async function protectedWriterBarrier(
	context: ProfiledContext & { readonly resourceType: string },
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<void> {
	const tables = await boundProfile(context, transaction);
	await withSqliteHierarchyRefusal(transaction, tables, () =>
		assertProtectedContentWritable(
			sqliteHierarchySession(transaction, tables),
			tenantId,
			context.resourceType,
		),
	);
	// Proved writable without hierarchy admission: storage claimed as inheriting refuses here too.
	assertFlatRouteServed((context as { readonly options?: object }).options);
}

async function withSqliteHierarchyRefusal(
	transaction: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	work: () => Promise<void>,
): Promise<void> {
	try {
		await work();
	} catch (thrown) {
		// Missing control tables: the schema was not migrated for this release. Unavailable, never
		// an unfenced flat write.
		const error = missingTable(thrown, tables)
			? new HierarchyUnavailableError("barrier_missing", { cause: thrown })
			: thrown;
		const immediate = transaction as ImmediateSqliteTransaction;
		if (isImmediateTransactionRegistered(immediate))
			markImmediateTransactionRollbackOnly(immediate, error);
		throw error;
	}
}

/** "no such table" for one of the control tables, in a bounded cause chain (every driver). */
function missingTable(error: unknown, tables: HierarchyControlTableNames): boolean {
	const names = Object.values(tables);
	return errorChainMessage(
		error,
		(message) => message.includes("no such table") && names.some((name) => message.includes(name)),
	);
}

/**
 * Every adapter writer's R6 prefix (flat profile): ensureB S plus the A-absent probe on the shared
 * tenant-wide control. Unconditional: there is no adapter option to omit it.
 */
export async function flatWriterBarrier(
	context: ProfiledContext,
	transaction: ParameterizedSqliteExecutor,
	tenantIds: readonly string[],
	/** `lifecycle`: initialize, delete and move are not refused (see the PostgreSQL twin). */
	route: "writer" | "lifecycle" = "writer",
): Promise<void> {
	await assertSqliteFlatTenants(transaction, await boundProfile(context, transaction), tenantIds);
	if (route === "writer") assertFlatRouteServed((context as { readonly options?: object }).options);
}

/**
 * The mutation sentinel's classification (W3; see the PostgreSQL twin) without marking the writer
 * transaction rollback-only: profile binding, ensure B, read A. Absent A (no sticky mark) ⇒ flat;
 * sticky mark without A or malformed A ⇒ `corrupt`; otherwise the admission row.
 */
export async function classifySqliteWriterTenant(
	context: ProfiledContext,
	transaction: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<
	| { readonly kind: "flat" }
	| {
			readonly kind: "enrolled";
			readonly tables: HierarchyControlTableNames;
			readonly admission: HierarchyAdmissionRow;
	  }
> {
	const tables = await boundProfile(context, transaction);
	const session = sqliteHierarchySession(transaction, tables);
	const barrier = await session.ensureBarrier(tenantId, "shared");
	const admission = await session.readAdmission(tenantId, "update");
	if (admission === "malformed") throw new HierarchyUnavailableError("corrupt");
	if (admission === undefined) {
		if (barrier.enrollmentLifecycle !== null) throw new HierarchyUnavailableError("corrupt");
		assertFlatRouteServed((context as { readonly options?: object }).options);
		return { kind: "flat" };
	}
	return { kind: "enrolled", tables, admission };
}

/**
 * C0-4: the one decoder for a stored SQLite expiry (integer milliseconds) in actor-evidence scans
 * (command facade and enrolled mutation runner): `null` = no expiry; a safe integer `number` or
 * `bigint` within the Date range = its ISO instant; anything else (unsafe, non-integral, text, out
 * of range) = `undefined`, which the callers refuse closed.
 */
export function sqliteExpiryMilliseconds(value: unknown): string | null | undefined {
	if (value === null) return null;
	let at: number;
	if (typeof value === "number") at = value;
	else if (typeof value === "bigint") {
		if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER))
			return undefined;
		at = Number(value);
	} else return undefined;
	if (!Number.isSafeInteger(at) || Math.abs(at) > 8.64e15) return undefined;
	return new Date(at).toISOString();
}

/** What the adapter context carries for the R6 prefix. */
export interface ProfiledContext {
	readonly writerBarrier: HierarchyControlTableNames;
	readonly profileClaim: SqliteDescriptorProfileClaim;
}

/** The profile after the immutable binding validation; refusals are rollback-only when registered. */
async function boundProfile(
	context: ProfiledContext,
	transaction: ParameterizedSqliteExecutor,
): Promise<HierarchyControlTableNames> {
	try {
		await assertSqliteProfileBinding(transaction, context.writerBarrier, context.profileClaim);
		return context.writerBarrier;
	} catch (error) {
		const immediate = transaction as ImmediateSqliteTransaction;
		if (isImmediateTransactionRegistered(immediate))
			markImmediateTransactionRollbackOnly(immediate, error);
		throw error;
	}
}

/**
 * The R6 read session on SQLite (see the PostgreSQL twin); every name `main`-qualified. Its only
 * state is the decoded family registry, so one session may serve every target of one batch attempt.
 * Never keep it beyond that attempt.
 */
export function sqliteInheritedReadSession(
	transaction: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	/**
	 * The read's own instant (ISO ms) when the caller already fixed one (adapter clock, strict page);
	 * otherwise the database clock at this statement.
	 */
	instant?: string,
	/**
	 * Opaque read-point label: one per transaction attempt (or the strict page's own label), reused
	 * by every inherited item of that attempt/page. A provenance label only — never a SQLite
	 * checkpoint, a freshness proof or an authority revision; equality across calls proves nothing.
	 */
	readPointLabel: string = `sqlite-attempt:${crypto.randomUUID()}`,
): InheritedReadSession {
	const base = sqliteHierarchySession(transaction, tables);
	const link = main(tables.link);
	let families: ReadonlyMap<string, string | "ambiguous"> | undefined;
	const family = async (type: string) => {
		if (!families) {
			// Published only when complete: a failed query or a corrupt row leaves nothing cached.
			const decoded = new Map<string, string | "ambiguous">();
			const rows = await transaction.query<SqlRow>(
				`SELECT sharing_table_prefix, resource_type FROM ${main(tables.descriptorProfile)} WHERE profile_id = ?`,
				[tables.profileId],
			);
			for (const row of rows.rows) {
				const resourceType = text(row.resource_type);
				const prefix = text(row.sharing_table_prefix);
				if (!resourceType || !prefix) throw new HierarchyUnavailableError("corrupt");
				decoded.set(resourceType, decoded.has(resourceType) ? "ambiguous" : prefix);
			}
			families = decoded;
		}
		const found = families.get(type);
		return found === undefined || found === "ambiguous" ? undefined : found;
	};
	return Object.freeze({
		controlProfileId: tables.profileId,
		readAdmission: (tenantId: string) => base.readAdmission(tenantId, "none"),
		async hierarchyRowHealthy(tenantId: string) {
			const result = await transaction.query<SqlRow>(
				`SELECT CAST(revision AS TEXT) AS revision, typeof(revision) AS kind FROM ${main(tables.hierarchyTenant)} WHERE tenant_id = ?`,
				[tenantId],
			);
			const row = result.rows[0];
			return (
				result.rows.length === 1 &&
				row?.kind === "integer" &&
				typeof row.revision === "string" &&
				/^(0|[1-9][0-9]{0,18})$/.test(row.revision)
			);
		},
		async readChain(tenantId: string, target: HierarchyRef, limit: number) {
			const result = await transaction.query<SqlRow>(
				`WITH RECURSIVE chain (depth, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) AS (
  SELECT 0, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision
  FROM ${link} WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?
  UNION ALL
  SELECT chain.depth + 1, l.resource_type, l.resource_id, l.parent_type, l.parent_id, l.subtree_height, l.link_revision
  FROM chain JOIN ${link} l ON l.tenant_id = ? AND l.resource_type = chain.parent_type AND l.resource_id = chain.parent_id
  WHERE chain.depth + 1 < ?
)
SELECT resource_type, resource_id, parent_type, parent_id, subtree_height, CAST(link_revision AS TEXT) AS link_revision
FROM chain ORDER BY depth`,
				[tenantId, target.type, target.id, tenantId, limit],
			);
			return Object.freeze(result.rows.map(decodeLink));
		},
		async readScopeMemberships(
			tenantId: string,
			scopes: readonly HierarchyRef[],
			principals: readonly { readonly type: string; readonly id: string }[] | null,
			limit: number,
		) {
			// Exact (subject_type, subject_id) pairs: never a cross product of types and ids. `null`
			// (describe reads only) selects every subject, still bounded by `limit`.
			const pairs =
				principals === null
					? undefined
					: JSON.stringify(principals.map((principal) => [principal.type, principal.id]));
			const byType = new Map<string, string[]>();
			for (const scope of scopes)
				byType.set(scope.type, [...(byType.get(scope.type) ?? []), scope.id]);
			const memberships: ScopedMembership[] = [];
			for (const [type, ids] of byType) {
				const prefix = await family(type);
				if (!prefix) return "unregistered" as const;
				const rows = await transaction.query<SqlRow>(
					`SELECT resource_id, subject_type, subject_id, role, expires_at FROM ${main(`${prefix}_rolebook_member`)}
WHERE tenant_id = ? AND resource_id IN (SELECT value FROM json_each(?))${
						pairs === undefined
							? ""
							: `
  AND EXISTS (SELECT 1 FROM json_each(?) AS pair
    WHERE json_extract(pair.value, '$[0]') = subject_type AND json_extract(pair.value, '$[1]') = subject_id)`
					}
ORDER BY resource_id, subject_type, subject_id LIMIT ?`,
					pairs === undefined
						? [tenantId, JSON.stringify(ids), limit - memberships.length]
						: [tenantId, JSON.stringify(ids), pairs, limit - memberships.length],
				);
				for (const row of rows.rows) {
					const id = text(row.resource_id);
					const subjectType = text(row.subject_type);
					const subjectId = text(row.subject_id);
					const role = text(row.role);
					const expires =
						row.expires_at === null
							? null
							: typeof row.expires_at === "number" || typeof row.expires_at === "bigint"
								? new Date(Number(row.expires_at))
								: undefined;
					if (!id || !subjectType || !subjectId || role === undefined || expires === undefined)
						throw new HierarchyUnavailableError("corrupt");
					memberships.push(
						Object.freeze({
							scope: Object.freeze({ type, id }),
							subject: Object.freeze({ type: subjectType, id: subjectId }),
							role,
							...(expires === null ? {} : { expiresAt: expires }),
						}),
					);
				}
			}
			return Object.freeze(memberships);
		},
		async readOwner(tenantId: string, target: HierarchyRef) {
			const prefix = await family(target.type);
			if (!prefix) return "malformed" as const;
			const rows = await transaction.query<SqlRow>(
				`SELECT subject_type, subject_id FROM ${main(`${prefix}_rolebook_owner`)} WHERE tenant_id = ? AND resource_id = ?`,
				[tenantId, target.id],
			);
			if (rows.rows.length > 1) return "malformed" as const;
			const row = rows.rows[0];
			if (!row) return undefined;
			const type = text(row.subject_type);
			const id = text(row.subject_id);
			return type && id ? Object.freeze({ type, id }) : ("malformed" as const);
		},
		async readSnapshotId() {
			return readPointLabel;
		},
		async readPrincipalGenerations(tenantId: string, principals: readonly ResourceRef[]) {
			if (principals.length === 0) return Object.freeze([]);
			// Exact (subject_type, subject_id) pairs, each bound once: never a cross product.
			const wanted = new Map(
				principals.map(({ type, id }) => [JSON.stringify([type, id]), [type, id]] as const),
			);
			const rows = await transaction.query<SqlRow>(
				`SELECT subject_type, subject_id, CAST(generation AS TEXT) AS generation FROM ${main(tables.principalGeneration)}
WHERE tenant_id = ? AND (subject_type, subject_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`,
				[tenantId, JSON.stringify([...wanted.values()])],
			);
			const found = new Map<string, string>();
			for (const row of rows.rows) {
				const { subject_type: type, subject_id: id } = row;
				const generation = counter(row.generation);
				// Not `text()`: it turns a number into its decimal text, which could match a requested pair.
				if (typeof type !== "string" || typeof id !== "string" || !type || !id)
					throw new HierarchyUnavailableError("corrupt");
				const key = JSON.stringify([type, id]);
				if (
					generation === undefined ||
					!withinCounterLimit(generation) ||
					!wanted.has(key) ||
					found.has(key)
				)
					throw new HierarchyUnavailableError("corrupt");
				found.set(key, generation);
			}
			return Object.freeze(
				principals.map((principal) =>
					Object.freeze({
						type: principal.type,
						id: principal.id,
						generation: found.get(JSON.stringify([principal.type, principal.id])) ?? "0",
					}),
				),
			);
		},
		async readInstant() {
			if (instant !== undefined) return instant;
			const row = (
				await transaction.query<SqlRow>(`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS at`)
			).rows[0];
			const at = text(row?.at);
			if (!at) throw new HierarchyUnavailableError("corrupt");
			return at;
		},
	});
}

class CorruptionFound extends Error {
	constructor(readonly result: Extract<HierarchyStructureResult, { status: "corrupt" }>) {
		super("Hierarchy corruption found");
	}
}

export interface CreateSqliteHierarchyStoreOptions {
	readonly executor: ParameterizedSqliteExecutor;
	readonly tablePrefix?: string;
	/**
	 * The colocated policy store's explicit identity (v3 §1): required, never a default prefix. Its
	 * header, full catalog and this profile's exact descriptor entries are checked before every
	 * enrollment, inventory batch and activation.
	 */
	readonly policyStore: SqliteQualifiedPolicyStoreConfig;
	/** The profile's first-party bootstrap integrity provider (see the PostgreSQL twin). */
	readonly bootstrap?: SqliteBootstrapIntegrity;
	/** Physical descriptors for every enrolled type; activation verifies each against the registry. */
	readonly resources?: readonly SqliteResourceDescriptor[];
	readonly immediateRetry?: ImmediateRetryOptions;
}

/** Internal, dormant hierarchy store (no authorization of its own; not a package export). */
export function createSqliteHierarchyStore(options: CreateSqliteHierarchyStoreOptions) {
	const tables = hierarchyControlTables(options.tablePrefix);
	const policyStore = requireSqliteQualifiedPolicyStoreConfig(options.policyStore);
	const descriptors = options.resources?.map((source) => {
		const resource = { ...source };
		return {
			resourceType: resource.resourceType,
			sharingTablePrefix: resource.sharingTablePrefix,
			resourceTable: main(resourceTableName(resource)),
			tenantColumn: quoteIdentifier([resource.tenantColumn]),
			idColumn: quoteIdentifier([resource.idColumn]),
			descriptorBinding: sqliteDescriptorBinding(resource),
		};
	});
	const bootstrap = options.bootstrap;
	if (
		bootstrap !== undefined &&
		(!isSqliteBootstrapIntegrity(bootstrap) ||
			bootstrap.profileId !== tables.profileId ||
			bootstrap.policyStoreId !== canonicalPairId("main", policyStore.tablePrefix))
	)
		throw new TypeError("Hierarchy store bootstrap must be this profile's first-party provider");
	const requireBootstrap = (): SqliteBootstrapIntegrity => {
		if (bootstrap === undefined) throw new HierarchyUnavailableError("profile_mismatch");
		return bootstrap;
	};
	const run = <T>(
		work: (session: HierarchyStoreSession, tx: ParameterizedSqliteExecutor) => Promise<T>,
	): Promise<T> =>
		withImmediateRetry(
			options.executor,
			(tx) => work(sqliteHierarchySession(tx, tables), tx),
			options.immediateRetry,
		);
	// C0-3: the store helpers' pre-walk proof (see the PostgreSQL twin): current qualified identity
	// (snapshot provider), the admission receipt pair, and the caller's graph against the ACTIVE
	// stored policy's graph. Stale ⇒ policy_incompatible, never a walk or a quarantine.
	const policyAuthority = getSqlitePolicyAuthority(
		createSqlitePolicyStore({ executor: options.executor, tablePrefix: policyStore.tablePrefix }),
	);
	const storeBeforeWalk =
		(tx: ParameterizedSqliteExecutor, graph: HierarchyTypeGraph) =>
		async (admission: HierarchyAdmissionRow): Promise<void> => {
			if (!policyAuthority) throw new HierarchyUnavailableError("policy_incompatible");
			const identity = requireTenantPolicyIdentity(
				await sqliteQualifiedPolicyProvider(tx, tables, policyStore, "snapshot").readTenantIdentity(
					{
						tenantId: admission.tenantId,
						controlProfileId: tables.profileId,
					},
				),
				tables.profileId,
			);
			const stored = await policyAuthority.readInTransaction(tx, admission.tenantId);
			let resources: Parameters<typeof hierarchyTypeGraph>[0];
			try {
				if (!stored.version) throw new Error("no active policy version");
				resources = definePolicy(JSON.parse(stored.version.document)).resources;
			} catch (error) {
				throw new HierarchyUnavailableError("policy_incompatible", { cause: error });
			}
			requireStructurePolicyCurrent({
				admission,
				identity,
				activeGraph: hierarchyTypeGraph(resources),
				activeTypes: Object.keys(resources),
				graph,
			});
		};
	return Object.freeze({
		tables,
		enroll(
			graph: HierarchyTypeGraph,
			input: HierarchyEnrollmentInput,
		): Promise<HierarchyEnrollmentResult> {
			return withImmediateRetry(
				options.executor,
				async (tx) => {
					// Fixed precondition before any B lock: every enrolled type has a descriptor
					// registered in THIS profile's immutable registry (one authority per tenant).
					const registered = await sqliteActivationSession(tx, tables).listRegisteredRelations();
					if (registered === "malformed") throw new HierarchyUnavailableError("corrupt");
					const types = new Set(registered.map((relation) => relation.resourceType));
					for (const type of input.enrolledTypes)
						if (!types.has(type)) throw new HierarchyUnavailableError("profile_unbound");
					// B, A, H, then the qualified catalog/descriptor validation and the issuer binding,
					// all before COMMIT; a refusal rolls back A/H (v3 §5 row 3).
					const enrolled = await enrollHierarchyTenant(
						sqliteHierarchySession(tx, tables),
						graph,
						input,
						{
							controlProfileId: tables.profileId,
							provider: sqliteQualifiedPolicyProvider(tx, tables, policyStore, "locking"),
							...(bootstrap === undefined
								? {}
								: {
										bootstrap: {
											descriptorDigest: bootstrap.descriptorDigest,
											resourceType: bootstrap.resourceType,
											async lockAndProve(authority) {
												const row = await lockSqliteBootstrapRow(
													bootstrap,
													tx,
													input.tenantId,
													authority,
												);
												if (
													!row ||
													row.incarnation !== authority.incarnation ||
													row.resource.ref.id !== authority.id
												)
													throw new HierarchyUnavailableError("corrupt");
											},
										},
									}),
						},
					);
					await alignEnrolledGraphProtocol(tx, tables, input.tenantId, bootstrap?.descriptorDigest);
					return enrolled;
				},
				options.immediateRetry,
			);
		},
		async structure(
			graph: HierarchyTypeGraph,
			tenantId: string,
			expectation: HierarchyAdmissionExpectation,
			command: HierarchyStructureCommand,
		): Promise<Exclude<HierarchyStructureResult, { status: "corrupt" }>> {
			try {
				return await run(async (session, tx) => {
					const result = await applyHierarchyStructure(
						session,
						graph,
						tenantId,
						expectation,
						command,
						undefined,
						storeBeforeWalk(tx, graph),
					);
					if (result.status === "corrupt") throw new CorruptionFound(result);
					return result;
				});
			} catch (error) {
				if (!(error instanceof CorruptionFound)) throw error;
				await run((session, tx) =>
					confirmHierarchyQuarantine(
						session,
						graph,
						tenantId,
						expectation.authorityEpoch,
						error.result.start,
						storeBeforeWalk(tx, graph),
					),
				).catch(() => undefined);
				throw new HierarchyUnavailableError("corrupt");
			}
		},
		confirmQuarantine(
			graph: HierarchyTypeGraph,
			tenantId: string,
			authorityEpoch: string,
			start: HierarchyRef,
		): Promise<HierarchyQuarantineResult> {
			return run((session, tx) =>
				confirmHierarchyQuarantine(
					session,
					graph,
					tenantId,
					authorityEpoch,
					start,
					storeBeforeWalk(tx, graph),
				),
			);
		},
		/** One bounded, resumable IN-7 inventory batch in its own BEGIN IMMEDIATE transaction. */
		inventoryBatch(input: ActivationInput, batchSize?: number): Promise<InventoryBatchResult> {
			return withImmediateRetry(
				options.executor,
				(tx) =>
					runInventoryBatch(
						sqliteActivationSession(tx, tables),
						input,
						sqliteQualifiedPolicyProvider(tx, tables, policyStore, "locking"),
						batchSize,
					),
				options.immediateRetry,
			);
		},
		/** One inherited read at one read point (a deferred read transaction; no write lock). */
		readInherited(input: Omit<InheritedReadInput, "bootstrap">): Promise<InheritedRead> {
			return withDeferredRetry(
				options.executor,
				(tx) =>
					readInheritedResource(
						sqliteInheritedReadSession(tx, tables),
						sqliteQualifiedPolicyProvider(tx, tables, policyStore, "snapshot"),
						{ ...input, bootstrap: sqliteBootstrapSnapshot(requireBootstrap(), tx) },
					),
				options.immediateRetry,
			);
		},
		/** The fenced IN-7 switch to `active`. */
		activate(input: ActivationInput): Promise<ActivationResult> {
			return withImmediateRetry(
				options.executor,
				async (tx) => {
					const provider = requireBootstrap();
					// The engine proves the actual bootstrap row at R before G/T (see the PG twin).
					return activateHierarchyTenant(
						sqliteActivationSession(tx, tables, descriptors),
						input,
						sqliteQualifiedPolicyProvider(tx, tables, policyStore, "locking"),
						{
							descriptorDigest: provider.descriptorDigest,
							async lockAndProve(authority) {
								const row = await lockSqliteBootstrapRow(provider, tx, input.tenantId, authority);
								if (!row || row.incarnation !== authority.incarnation)
									throw new HierarchyUnavailableError("corrupt");
							},
						},
					);
				},
				options.immediateRetry,
			);
		},
	});
}

export async function lockPrincipalGenerations(
	tx: ParameterizedSqliteExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
	principals: readonly ResourceRef[],
) {
	const table = main(tables.principalGeneration);
	const sorted = [...principals].sort((a, b) => {
		const left = JSON.stringify([a.type, a.id]);
		const right = JSON.stringify([b.type, b.id]);
		return left < right ? -1 : left > right ? 1 : 0;
	});
	for (const principal of sorted)
		await tx.query(
			`INSERT INTO ${table} (tenant_id, subject_type, subject_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
			[tenantId, principal.type, principal.id],
		);
}
