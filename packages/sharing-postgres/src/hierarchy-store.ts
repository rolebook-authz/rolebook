import { definePolicy, type ResourceRef } from "@rolebook/core";
/**
 * PostgreSQL storage for the R6 tenant writer barrier (B), hierarchy admission (A), hierarchy tenant
 * row (H) and the hierarchy relation itself, plus the principal-generation table the C increment's
 * DS-6 domain-5 fence will use.
 *
 * Internal infrastructure: these tables and statements expose no public hierarchy mutation or
 * inherited read. Enrollment creates A in `building` and binds the qualified policy issuer (v3);
 * inventory and the fenced IN-7 activation read the policy pair only through the qualified provider.
 *
 * Every statement runs on the one checked SERIALIZABLE transaction it is handed. The barrier is the
 * first snapshot-taking statement of a registered transaction (R6 §1–§2).
 */
import {
	type HierarchyTypeGraph,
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
	HierarchyUnavailableError,
	isHierarchyUnavailableError,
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
import {
	alignEnrolledGraphProtocol,
	createPostgresGroupGraphMigrations,
} from "./group-graph-sql.js";
import {
	isPostgresBootstrapIntegrity,
	lockPostgresBootstrapRow,
	type PostgresBootstrapIntegrity,
	postgresBootstrapSnapshot,
} from "./hierarchy-bootstrap.js";
import { unplacedResource, type PlacementDescriptor } from "./hierarchy-placement.js";
import {
	descriptorHierarchyProfile,
	HIERARCHY_CONTROL_PREFIX,
	type HierarchyControlProfile,
	type HierarchyControlTableNames,
	hierarchyControlTables,
	hierarchyProfileId,
} from "./hierarchy-profile.js";
import {
	postgresQualifiedPolicyProvider,
	type QualifiedPolicyStoreConfig,
	requireQualifiedPolicyStoreConfig,
} from "./policy-catalog.js";
import { createPostgresPolicyStore, getPostgresPolicyAuthority } from "./policy-store.js";
import { asString, first } from "./rows.js";
import { type PostgresResourceDescriptor, descriptorBinding } from "./schema.js";
import {
	createMissingIndexSql,
	existingTableShapeSql,
	quoteIdentifier,
	type ResourceSharingMigration,
	type ResourceSharingRollbackMigration,
} from "./schema.js";
import {
	isRetryableSerializationError,
	isSerializableTransactionRegistered,
	markSerializableTransactionRollbackOnly,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SerializableRetryOptions,
	type SqlResult,
	type SqlRow,
	withSerializableRetry,
} from "./sql.js";
import {
	bindCodecHeader,
	decodeBindingCodec,
	noncanonicalTenantKey,
	type PostgresTenantCodec,
	readCodecHeader,
	requireTenantKey,
	resolveStoreCodec,
	type TenantKey,
	type TenantKeyCodecHeader,
} from "./tenant-key-codec.js";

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
	descriptorHierarchyProfile,
	HIERARCHY_CONTROL_PREFIX,
	type HierarchyControlProfile,
	type HierarchyControlTableNames,
	hierarchyControlTables,
	hierarchyProfileId,
};

/**
 * Additive migrations. B and A rows are permanent: a trigger refuses DELETE and TRUNCATE on both, so
 * neither a lost barrier revision nor a removed admission row can re-create a flat profile (R6 §1).
 * A determined table owner can still drop the trigger; that is the C1 trust boundary.
 */
export function createHierarchyControlMigrations(
	profile: HierarchyControlProfile,
): readonly ResourceSharingMigration[] {
	const tables = hierarchyControlTables(profile);
	const { names } = tables;
	const barrier = quoteIdentifier(tables.barrier);
	const admission = quoteIdentifier(tables.admission);
	const hierarchy = quoteIdentifier(tables.hierarchyTenant);
	const link = quoteIdentifier(tables.link);
	const inventory = quoteIdentifier(tables.inventory);
	const generation = quoteIdentifier(tables.principalGeneration);
	const descriptorProfile = quoteIdentifier(tables.descriptorProfile);
	const refuse = quoteIdentifier([profile.schema, `${profile.prefix}_hierarchy_refuse_delete`]);
	const issuerGuard = quoteIdentifier([profile.schema, `${profile.prefix}_admission_issuer_guard`]);
	const bootstrapGuard = quoteIdentifier([
		profile.schema,
		`${profile.prefix}_admission_bootstrap_guard`,
	]);
	const issuer = quoteIdentifier(tables.policyIssuer);
	const receipt = quoteIdentifier(tables.controlReceipt);
	const progress = quoteIdentifier(tables.verifierProgress);
	const receiptImmutable = quoteIdentifier([
		profile.schema,
		`${profile.prefix}_control_receipt_immutable`,
	]);
	const shape = (
		table: string,
		columns: readonly (readonly [string, string, boolean])[],
		primaryKey: readonly string[],
		indexes: readonly (readonly [string, readonly string[], readonly string[]])[] = [],
	) => existingTableShapeSql(table, columns, primaryKey, indexes, undefined, false);
	// Created only when missing: CREATE [OR REPLACE] TRIGGER takes SHARE ROW EXCLUSIVE on the table,
	// which would block every writer's barrier statement on each migration rerun.
	const permanent = (table: string, relation: string, immutable = false) =>
		[
			[`${table}_refuse_delete`, "BEFORE DELETE", "FOR EACH ROW"],
			[`${table}_refuse_truncate`, "BEFORE TRUNCATE", "FOR EACH STATEMENT"],
			...(immutable ? [[`${table}_refuse_update`, "BEFORE UPDATE", "FOR EACH ROW"]] : []),
		]
			.map(
				([name, timing, level]) => `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = to_regclass(${literal(relation)}) AND tgname = ${literal(name as string)} AND NOT tgisinternal
  ) THEN
    EXECUTE ${literal(`CREATE TRIGGER ${quoteIdentifier(name as string)} ${timing} ON ${relation} ${level} EXECUTE FUNCTION ${refuse}()`)};
  END IF;
END
$$;`,
			)
			.join("\n");
	return Object.freeze([
		{
			name: `hierarchy-control:${tables.barrier}`,
			sql: `CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(profile.schema)};
CREATE OR REPLACE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rolebook hierarchy barrier and admission rows are permanent' USING ERRCODE = 'restrict_violation';
END;
$$;
CREATE TABLE IF NOT EXISTS ${barrier} (
  tenant_id text PRIMARY KEY CHECK (char_length(tenant_id) BETWEEN 1 AND 128),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  enrollment_lifecycle bigint CHECK (enrollment_lifecycle IS NULL OR enrollment_lifecycle > 0)
);
${permanent(names.barrier, barrier)}
${shape(
	tables.barrier,
	[
		["tenant_id", "text", true],
		["revision", "bigint", true],
		["enrollment_lifecycle", "bigint", false],
	],
	["tenant_id"],
)}`,
		},
		{
			name: `hierarchy-control:${tables.admission}`,
			sql: `CREATE TABLE IF NOT EXISTS ${admission} (
  tenant_id text PRIMARY KEY REFERENCES ${barrier} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  state text NOT NULL CHECK (state IN ('building', 'active', 'quarantined')),
  resumes_state text CHECK (resumes_state IN ('building', 'active')),
  lifecycle_generation bigint NOT NULL CHECK (lifecycle_generation > 0),
  authority_epoch text NOT NULL CHECK (char_length(authority_epoch) BETWEEN 1 AND 128),
  protocol_floor integer NOT NULL CHECK (protocol_floor >= 1),
  protected_batch_receipt_floor integer NOT NULL DEFAULT 2 CHECK (protected_batch_receipt_floor IN (2, 3)),
  configuration_generation text NOT NULL CHECK (char_length(configuration_generation) BETWEEN 1 AND 128),
  policy_generation bigint NOT NULL CHECK (policy_generation >= 0),
  tenant_roles_revision bigint NOT NULL CHECK (tenant_roles_revision >= 0),
  enrolled_types text NOT NULL,
  inheriting_types text NOT NULL DEFAULT '[]',
  bootstrap_type text NOT NULL,
  bootstrap_id text NOT NULL,
  bootstrap_incarnation text NOT NULL,
  membership_revision bigint NOT NULL DEFAULT 0 CHECK (membership_revision >= 0),
  receipt_digest text,
  quarantine_type text,
  quarantine_id text,
  quarantine_reason text,
  policy_store_id text,
  policy_control_profile_id text,
  policy_active_digest text,
  policy_catalog_generation bigint CHECK (policy_catalog_generation IS NULL OR policy_catalog_generation >= 0),
  CHECK ((policy_store_id IS NULL) = (policy_control_profile_id IS NULL)),
  CHECK ((state = 'quarantined') = (resumes_state IS NOT NULL)),
  CHECK ((state = 'quarantined') = (quarantine_reason IS NOT NULL)),
  CHECK ((quarantine_type IS NULL) = (quarantine_id IS NULL))
);
${permanent(names.admission, admission)}
${shape(
	tables.admission,
	[
		["tenant_id", "text", true],
		["state", "text", true],
		["resumes_state", "text", false],
		["lifecycle_generation", "bigint", true],
		["authority_epoch", "text", true],
		["protocol_floor", "integer", true],
		["configuration_generation", "text", true],
		["policy_generation", "bigint", true],
		["tenant_roles_revision", "bigint", true],
		["enrolled_types", "text", true],
		["inheriting_types", "text", true],
		["bootstrap_type", "text", true],
		["bootstrap_id", "text", true],
		["bootstrap_incarnation", "text", true],
		["membership_revision", "bigint", true],
		["receipt_digest", "text", false],
		["quarantine_type", "text", false],
		["quarantine_id", "text", false],
		["quarantine_reason", "text", false],
		["policy_store_id", "text", false],
		["policy_control_profile_id", "text", false],
		["policy_active_digest", "text", false],
		["policy_catalog_generation", "bigint", false],
	],
	["tenant_id"],
)}
CREATE OR REPLACE FUNCTION ${issuerGuard}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.policy_store_id IS NOT NULL AND (NEW.policy_store_id IS DISTINCT FROM OLD.policy_store_id
    OR NEW.policy_control_profile_id IS DISTINCT FROM OLD.policy_control_profile_id) THEN
    RAISE EXCEPTION 'rolebook hierarchy admission policy issuer is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass(${literal(admission)})
      AND tgname = ${literal(`${names.admission}_issuer_immutable`)} AND NOT tgisinternal
  ) THEN
    EXECUTE ${literal(`CREATE TRIGGER ${quoteIdentifier(`${names.admission}_issuer_immutable`)} BEFORE UPDATE ON ${admission} FOR EACH ROW EXECUTE FUNCTION ${issuerGuard}()`)};
  END IF;
END
$$;`,
		},
		{
			// Supplement §1 (additive): the bound bootstrap integrity provider's canonical descriptor
			// digest, written ONLY by enrollment (immutable afterwards), and the digest the activation
			// receipt bound. Existing rows stay NULL ⇒ unavailable; nothing is backfilled from process
			// configuration.
			name: `hierarchy-control:${tables.admission}:bootstrap-descriptor`,
			// Altered only when missing: an up-to-date rerun takes no ACCESS EXCLUSIVE lock.
			sql: `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass(${literal(admission)})
      AND attname = 'bootstrap_descriptor_digest' AND NOT attisdropped) THEN
    EXECUTE ${literal(`ALTER TABLE ${admission} ADD COLUMN bootstrap_descriptor_digest text CHECK (bootstrap_descriptor_digest IS NULL OR bootstrap_descriptor_digest ~ '^sha256:[0-9a-f]{64}$')`)};
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass(${literal(admission)})
      AND attname = 'receipt_bootstrap_digest' AND NOT attisdropped) THEN
    EXECUTE ${literal(`ALTER TABLE ${admission} ADD COLUMN receipt_bootstrap_digest text CHECK (receipt_bootstrap_digest IS NULL OR receipt_bootstrap_digest ~ '^sha256:[0-9a-f]{64}$')`)};
  END IF;
END
$$;
-- Its OWN function and trigger (never composed into the issuer guard, which the base migration
-- re-creates on every rerun): an older binary's rerun cannot drop digest immutability.
CREATE OR REPLACE FUNCTION ${bootstrapGuard}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.bootstrap_descriptor_digest IS DISTINCT FROM OLD.bootstrap_descriptor_digest THEN
    RAISE EXCEPTION 'rolebook hierarchy admission bootstrap descriptor is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass(${literal(admission)})
      AND tgname = ${literal(`${names.admission}_bootstrap_immutable`)} AND NOT tgisinternal
  ) THEN
    EXECUTE ${literal(`CREATE TRIGGER ${quoteIdentifier(`${names.admission}_bootstrap_immutable`)} BEFORE UPDATE ON ${admission} FOR EACH ROW EXECUTE FUNCTION ${bootstrapGuard}()`)};
  END IF;
END
$$;
${shape(
	tables.admission,
	[
		["tenant_id", "text", true],
		["state", "text", true],
		["resumes_state", "text", false],
		["lifecycle_generation", "bigint", true],
		["authority_epoch", "text", true],
		["protocol_floor", "integer", true],
		["configuration_generation", "text", true],
		["policy_generation", "bigint", true],
		["tenant_roles_revision", "bigint", true],
		["enrolled_types", "text", true],
		["inheriting_types", "text", true],
		["bootstrap_type", "text", true],
		["bootstrap_id", "text", true],
		["bootstrap_incarnation", "text", true],
		["membership_revision", "bigint", true],
		["receipt_digest", "text", false],
		["quarantine_type", "text", false],
		["quarantine_id", "text", false],
		["quarantine_reason", "text", false],
		["policy_store_id", "text", false],
		["policy_control_profile_id", "text", false],
		["policy_active_digest", "text", false],
		["policy_catalog_generation", "bigint", false],
		["bootstrap_descriptor_digest", "text", false],
		["receipt_bootstrap_digest", "text", false],
	],
	["tenant_id"],
)}`,
		},
		{
			// Enrolled batch receipt metadata floor. Existing rows default to 2 (legacy multi-target
			// metadata). 3 is the only other admitted value. This is not the hierarchy protocol floor.
			name: `hierarchy-control:${tables.admission}:batch-receipt-floor`,
			sql: `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass(${literal(admission)})
      AND attname = 'protected_batch_receipt_floor' AND NOT attisdropped) THEN
    EXECUTE ${literal(`ALTER TABLE ${admission} ADD COLUMN protected_batch_receipt_floor integer NOT NULL DEFAULT 2 CHECK (protected_batch_receipt_floor IN (2, 3))`)};
  END IF;
END
$$;
${shape(
	tables.admission,
	[
		["tenant_id", "text", true],
		["state", "text", true],
		["resumes_state", "text", false],
		["lifecycle_generation", "bigint", true],
		["authority_epoch", "text", true],
		["protocol_floor", "integer", true],
		["configuration_generation", "text", true],
		["policy_generation", "bigint", true],
		["tenant_roles_revision", "bigint", true],
		["enrolled_types", "text", true],
		["inheriting_types", "text", true],
		["bootstrap_type", "text", true],
		["bootstrap_id", "text", true],
		["bootstrap_incarnation", "text", true],
		["membership_revision", "bigint", true],
		["receipt_digest", "text", false],
		["quarantine_type", "text", false],
		["quarantine_id", "text", false],
		["quarantine_reason", "text", false],
		["policy_store_id", "text", false],
		["policy_control_profile_id", "text", false],
		["policy_active_digest", "text", false],
		["policy_catalog_generation", "bigint", false],
		["bootstrap_descriptor_digest", "text", false],
		["receipt_bootstrap_digest", "text", false],
		["protected_batch_receipt_floor", "integer", true],
	],
	["tenant_id"],
)}`,
		},
		{
			name: `hierarchy-control:${tables.authoritySemantics}`,
			sql: `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(tables.authoritySemantics)} (
tenant_id text NOT NULL,
lifecycle_generation bigint NOT NULL,
receipt_digest text NOT NULL,
receipt_preimage_json text NOT NULL,
authority_epoch text NOT NULL,
bootstrap_descriptor_digest text NOT NULL,
semantics_digest text NOT NULL,
semantics_json text NOT NULL,
created_at timestamp with time zone NOT NULL, PRIMARY KEY (tenant_id,lifecycle_generation));
${shape(
	tables.authoritySemantics,
	[
		["tenant_id", "text", true],
		["lifecycle_generation", "bigint", true],
		["receipt_digest", "text", true],
		["receipt_preimage_json", "text", true],
		["authority_epoch", "text", true],
		["bootstrap_descriptor_digest", "text", true],
		["semantics_digest", "text", true],
		["semantics_json", "text", true],
		["created_at", "timestamp with time zone", true],
	],
	["tenant_id", "lifecycle_generation"],
)}
DO $$ BEGIN
 IF (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid=pg_catalog.to_regclass(${literal(quoteIdentifier(tables.authoritySemantics))}) AND attnum > 0 AND NOT attisdropped) <> 9 THEN
 RAISE EXCEPTION 'incompatible hierarchy authority semantics table';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid=pg_catalog.to_regclass(${literal(admission)}) AND attname='last_admitted_lifecycle_generation' AND NOT attisdropped) THEN
 ALTER TABLE ${admission} ADD COLUMN last_admitted_lifecycle_generation bigint;
 END IF;
END $$;

DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid=pg_catalog.to_regclass(${literal(admission)}) AND attname='last_admitted_receipt_digest' AND NOT attisdropped) THEN
 ALTER TABLE ${admission} ADD COLUMN last_admitted_receipt_digest text;
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid=pg_catalog.to_regclass(${literal(admission)}) AND conname='valid_last_admitted_link') THEN
 ALTER TABLE ${admission} ADD CONSTRAINT valid_last_admitted_link CHECK (
 (last_admitted_lifecycle_generation IS NULL AND last_admitted_receipt_digest IS NULL) OR
 (last_admitted_lifecycle_generation IS NOT NULL AND last_admitted_lifecycle_generation >= 1 AND
 last_admitted_receipt_digest IS NOT NULL AND last_admitted_receipt_digest ~ '^sha256:[0-9a-f]{64}$'));
 ELSIF NOT EXISTS (
   SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid=pg_catalog.to_regclass(${literal(admission)})
   AND conname='valid_last_admitted_link' AND convalidated
   AND pg_catalog.pg_get_constraintdef(oid) = ${literal("CHECK ((((last_admitted_lifecycle_generation IS NULL) AND (last_admitted_receipt_digest IS NULL)) OR ((last_admitted_lifecycle_generation IS NOT NULL) AND (last_admitted_lifecycle_generation >= 1) AND (last_admitted_receipt_digest IS NOT NULL) AND (last_admitted_receipt_digest ~ '^sha256:[0-9a-f]{64}$'::text))))")}
 ) THEN RAISE EXCEPTION 'incompatible hierarchy admission receipt link constraint';
 END IF;
END $$;
${shape(
	tables.admission,
	[
		["last_admitted_lifecycle_generation", "bigint", false],
		["last_admitted_receipt_digest", "text", false],
	],
	["tenant_id"],
)}`,
		},
		{
			name: `hierarchy-control:${tables.hierarchyTenant}`,
			sql: `CREATE TABLE IF NOT EXISTS ${hierarchy} (
  tenant_id text PRIMARY KEY REFERENCES ${admission} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0)
);
${shape(
	tables.hierarchyTenant,
	[
		["tenant_id", "text", true],
		["revision", "bigint", true],
	],
	["tenant_id"],
)}`,
		},
		{
			name: `hierarchy-control:${tables.link}`,
			sql: `CREATE TABLE IF NOT EXISTS ${link} (
  tenant_id text NOT NULL REFERENCES ${hierarchy} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  resource_type text NOT NULL CHECK (char_length(resource_type) BETWEEN 1 AND 128),
  resource_id text NOT NULL CHECK (char_length(resource_id) BETWEEN 1 AND 128),
  parent_type text,
  parent_id text,
  subtree_height smallint NOT NULL DEFAULT 0 CHECK (subtree_height BETWEEN 0 AND 16),
  link_revision bigint NOT NULL CHECK (link_revision > 0),
  PRIMARY KEY (tenant_id, resource_type, resource_id),
  CHECK ((parent_type IS NULL) = (parent_id IS NULL)),
  CHECK (parent_type IS NULL OR parent_type <> resource_type OR parent_id <> resource_id),
  CONSTRAINT ${quoteIdentifier(`${names.link}_parent_fk`)} FOREIGN KEY (tenant_id, parent_type, parent_id)
    REFERENCES ${link} (tenant_id, resource_type, resource_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
${createMissingIndexSql(link, `${names.link}_children_idx`, "(tenant_id, parent_type, parent_id, subtree_height DESC)")}
${createMissingIndexSql(link, `${names.link}_type_idx`, "(resource_type, tenant_id)")}
${shape(
	tables.link,
	[
		["tenant_id", "text", true],
		["resource_type", "text", true],
		["resource_id", "text", true],
		["parent_type", "text", false],
		["parent_id", "text", false],
		["subtree_height", "smallint", true],
		["link_revision", "bigint", true],
	],
	["tenant_id", "resource_type", "resource_id"],
	[
		[
			`${names.link}_children_idx`,
			["tenant_id", "parent_type", "parent_id", "subtree_height"],
			["subtree_height"],
		],
		[`${names.link}_type_idx`, ["resource_type", "tenant_id"], []],
	],
)}`,
		},
		{
			name: `hierarchy-control:${tables.inventory}`,
			sql: `CREATE TABLE IF NOT EXISTS ${inventory} (
  tenant_id text PRIMARY KEY REFERENCES ${admission} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  lifecycle_generation bigint NOT NULL CHECK (lifecycle_generation > 0),
  policy_generation bigint NOT NULL CHECK (policy_generation >= 0),
  tenant_roles_revision bigint NOT NULL CHECK (tenant_roles_revision >= 0),
  configuration_generation text NOT NULL,
  scope_digest text NOT NULL,
  relation_index integer NOT NULL CHECK (relation_index >= 0),
  cursor_resource_id text,
  cursor_subject_type text,
  cursor_subject_id text,
  rows_scanned bigint NOT NULL CHECK (rows_scanned >= 0),
  complete boolean NOT NULL,
  CHECK ((cursor_resource_id IS NULL) = (cursor_subject_type IS NULL) AND (cursor_subject_type IS NULL) = (cursor_subject_id IS NULL))
);
${shape(
	tables.inventory,
	[
		["tenant_id", "text", true],
		["lifecycle_generation", "bigint", true],
		["policy_generation", "bigint", true],
		["tenant_roles_revision", "bigint", true],
		["configuration_generation", "text", true],
		["scope_digest", "text", true],
		["relation_index", "integer", true],
		["cursor_resource_id", "text", false],
		["cursor_subject_type", "text", false],
		["cursor_subject_id", "text", false],
		["rows_scanned", "bigint", true],
		["complete", "boolean", true],
	],
	["tenant_id"],
)}`,
		},
		{
			name: `hierarchy-control:${tables.principalGeneration}`,
			sql: `CREATE TABLE IF NOT EXISTS ${generation} (
  tenant_id text NOT NULL,
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0),
  PRIMARY KEY (tenant_id, subject_type, subject_id)
);
${shape(
	tables.principalGeneration,
	[
		["tenant_id", "text", true],
		["subject_type", "text", true],
		["subject_id", "text", true],
		["generation", "bigint", true],
	],
	["tenant_id", "subject_type", "subject_id"],
)}`,
		},
		{
			// The immutable descriptor → profile registry of this authority: which sharing families
			// participate, their resource type and descriptor identity, and the schemas their resource
			// and sharing tables resolved to when bound. Rows are permanent and never updated.
			name: `hierarchy-control:${tables.descriptorProfile}`,
			sql: `CREATE TABLE IF NOT EXISTS ${descriptorProfile} (
  sharing_table_prefix text PRIMARY KEY,
  resource_type text NOT NULL,
  descriptor_binding text NOT NULL,
  resource_schema text NOT NULL,
  sharing_schema text NOT NULL,
  profile_id text NOT NULL
);
${permanent(names.descriptorProfile, descriptorProfile, true)}
${shape(
	tables.descriptorProfile,
	[
		["sharing_table_prefix", "text", true],
		["resource_type", "text", true],
		["descriptor_binding", "text", true],
		["resource_schema", "text", true],
		["sharing_schema", "text", true],
		["profile_id", "text", true],
	],
	["sharing_table_prefix"],
)}`,
		},
		{
			// v3 §4: the immutable issuer binding of this profile, written once by catalog registration.
			name: `hierarchy-control:${tables.policyIssuer}`,
			sql: `CREATE TABLE IF NOT EXISTS ${issuer} (
  control_profile_id text PRIMARY KEY,
  policy_store_id text NOT NULL
);
${permanent(names.policyIssuer, issuer, true)}
${shape(
	tables.policyIssuer,
	[
		["control_profile_id", "text", true],
		["policy_store_id", "text", true],
	],
	["control_profile_id"],
)}`,
		},
		{
			// Codec v3: the permanent one-row tenant-key codec header, its transition guard, the deferred
			// admission-insert guard, and the installing inspection — all in ONE transaction (this
			// step's implicit transaction) holding registry T0 SHARE ROW EXCLUSIVE while it inspects A
			// and sticky B and inserts/updates the header.
			name: `hierarchy-control:${tables.tenantKeyCodec}`,
			sql: tenantKeyCodecMigrationSql(tables),
		},
		{
			// C1 control receipt J: the immutable replay record written
			// by enrollment, adoption batches, final activation and completed release. Rows reference A restrictively;
			// UPDATE refuses (immutable insert semantics). DELETE stays possible only for the trusted
			// offline codec repair, which deletes — never re-keys — J for rewritten tenants.
			name: `hierarchy-control:${tables.controlReceipt}`,
			sql: `CREATE OR REPLACE FUNCTION ${receiptImmutable}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rolebook control receipts are immutable' USING ERRCODE = 'restrict_violation';
END;
$$;
CREATE TABLE IF NOT EXISTS ${receipt} (
  tenant_id text NOT NULL REFERENCES ${admission} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  operation text NOT NULL CONSTRAINT rb_receipt_operation CHECK (operation IN ('enroll', 'activate', 'release', 'adopt')),
  actor_digest text NOT NULL CHECK (actor_digest ~ '^sha256:[0-9a-f]{64}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  authority_epoch text NOT NULL CHECK (char_length(authority_epoch) BETWEEN 1 AND 128),
  lifecycle_generation bigint NOT NULL CHECK (lifecycle_generation > 0),
  result_kind text NOT NULL CONSTRAINT rb_receipt_result CHECK (result_kind IN ('enrolled', 'activated', 'released_active', 'released_building', 'adopted')),
  result_digest text NOT NULL CHECK (result_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, idempotency_key),
  CONSTRAINT rb_receipt_pair CHECK (
    (operation = 'enroll' AND result_kind = 'enrolled')
    OR (operation = 'adopt' AND result_kind = 'adopted')
    OR (operation = 'activate' AND result_kind = 'activated')
    OR (operation = 'release' AND result_kind IN ('released_active', 'released_building'))
  )
);
DO $$
DECLARE item record; prior name;
BEGIN
 FOR item IN SELECT * FROM (VALUES
('rb_receipt_operation', '(operation = ANY (ARRAY[''enroll''::text, ''activate''::text, ''release''::text]))', 'CHECK (operation IN (''enroll'', ''activate'', ''release'', ''adopt''))'),
('rb_receipt_result', '(result_kind = ANY (ARRAY[''enrolled''::text, ''activated''::text, ''released_active''::text, ''released_building''::text]))', 'CHECK (result_kind IN (''enrolled'', ''activated'', ''released_active'', ''released_building'', ''adopted''))'),
('rb_receipt_pair', '(((operation = ''enroll''::text) AND (result_kind = ''enrolled''::text)) OR ((operation = ''activate''::text) AND (result_kind = ''activated''::text)) OR ((operation = ''release''::text) AND (result_kind = ANY (ARRAY[''released_active''::text, ''released_building''::text]))))', 'CHECK (
    (operation = ''enroll'' AND result_kind = ''enrolled'')
    OR (operation = ''adopt'' AND result_kind = ''adopted'')
    OR (operation = ''activate'' AND result_kind = ''activated'')
    OR (operation = ''release'' AND result_kind IN (''released_active'', ''released_building''))
  )')) specs(label, legacy, definition) LOOP
 SELECT conname INTO prior FROM pg_catalog.pg_constraint WHERE conrelid=pg_catalog.to_regclass(${literal(receipt)}) AND contype='c' AND pg_catalog.pg_get_expr(conbin,conrelid)=item.legacy;
 IF prior IS NOT NULL THEN
 EXECUTE pg_catalog.format(${literal(`ALTER TABLE ${receipt} DROP CONSTRAINT %I, ADD CONSTRAINT %I %s`)},prior,item.label,item.definition);
 END IF;
 END LOOP;
END $$;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = to_regclass(${literal(receipt)}) AND tgname = ${literal(`${names.controlReceipt}_refuse_update`)} AND NOT tgisinternal
  ) THEN
    EXECUTE ${literal(`CREATE TRIGGER ${quoteIdentifier(`${names.controlReceipt}_refuse_update`)} BEFORE UPDATE ON ${receipt} FOR EACH ROW EXECUTE FUNCTION ${receiptImmutable}()`)};
  END IF;
END
$$;`,
		},
		{
			name: `hierarchy-control:${tables.controlReceipt}:validate`,
			sql: `DO $$ BEGIN
 IF 3 <> (
   SELECT count(*) FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = to_regclass(${literal(receipt)}) AND c.contype = 'c'
     AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
         AND a.attname IN ('operation', 'result_kind'))
 ) OR EXISTS(SELECT 1 FROM (VALUES
('rb_receipt_operation', '(operation = ANY (ARRAY[''enroll''::text, ''activate''::text, ''release''::text, ''adopt''::text]))'),
('rb_receipt_result', '(result_kind = ANY (ARRAY[''enrolled''::text, ''activated''::text, ''released_active''::text, ''released_building''::text, ''adopted''::text]))'),
('rb_receipt_pair', '(((operation = ''enroll''::text) AND (result_kind = ''enrolled''::text)) OR ((operation = ''adopt''::text) AND (result_kind = ''adopted''::text)) OR ((operation = ''activate''::text) AND (result_kind = ''activated''::text)) OR ((operation = ''release''::text) AND (result_kind = ANY (ARRAY[''released_active''::text, ''released_building''::text]))))')) specs(label,expression) WHERE NOT EXISTS(
 SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid=pg_catalog.to_regclass(${literal(receipt)}) AND contype='c' AND convalidated AND conname=specs.label AND pg_catalog.pg_get_expr(conbin,conrelid)=specs.expression
 )) THEN RAISE EXCEPTION 'incompatible hierarchy control receipt checks'; END IF;
END $$;
${shape(
	tables.controlReceipt,
	[
		["tenant_id", "text", true],
		["idempotency_key", "text", true],
		["operation", "text", true],
		["actor_digest", "text", true],
		["request_digest", "text", true],
		["authority_epoch", "text", true],
		["lifecycle_generation", "bigint", true],
		["result_kind", "text", true],
		["result_digest", "text", true],
		["created_at", "timestamp with time zone", true],
	],
	["tenant_id", "idempotency_key"],
)}`,
		},
		{
			// C1 verifier progress: server-owned, one row per tenant,
			// referencing A restrictively. No receipt/result payload. `clean` only for a completed
			// (cursor-free), unchanged pass.
			name: `hierarchy-control:${tables.verifierProgress}`,
			sql: `CREATE TABLE IF NOT EXISTS ${progress} (
  tenant_id text PRIMARY KEY REFERENCES ${admission} (tenant_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  authority_epoch text NOT NULL CHECK (char_length(authority_epoch) BETWEEN 1 AND 128),
  lifecycle_generation bigint NOT NULL CHECK (lifecycle_generation > 0),
  pass integer NOT NULL CHECK (pass BETWEEN 1 AND 17),
  cursor_resource_type text,
  cursor_resource_id text,
  changed_in_pass boolean NOT NULL,
  h_revision bigint NOT NULL CHECK (h_revision > 0),
  clean boolean NOT NULL,
  CHECK ((cursor_resource_type IS NULL) = (cursor_resource_id IS NULL)),
  CHECK (NOT clean OR (cursor_resource_type IS NULL AND NOT changed_in_pass))
);
${shape(
	tables.verifierProgress,
	[
		["tenant_id", "text", true],
		["authority_epoch", "text", true],
		["lifecycle_generation", "bigint", true],
		["pass", "integer", true],
		["cursor_resource_type", "text", false],
		["cursor_resource_id", "text", false],
		["changed_in_pass", "boolean", true],
		["h_revision", "bigint", true],
		["clean", "boolean", true],
	],
	["tenant_id"],
)}`,
		},
		...createPostgresGroupGraphMigrations(tables),
	] satisfies ResourceSharingMigration[]);
}

/**
 * The codec header step (codec v3 + normative v2):
 * - `<prefix>_tenant_key_codec`: one row, primary key = the profile id (CHECK-pinned), state
 *   `unbound | bound | repair_required`, codec `text | uuid` only when bound, version 1.
 * - Row DELETE and statement TRUNCATE refuse (the shared permanence function). The transition guard
 *   admits only an `unbound`/`repair_required` insert, `unbound → bound(codec)`,
 *   `unbound → repair_required` and (trusted offline repair) `repair_required → bound(codec)`;
 *   profile id and version are immutable.
 * - A DEFERRED constraint trigger on admission INSERT (and tenant-key UPDATE) requires, at commit,
 *   a `bound` header whose codec equals the unanimous registry decode (eight-part binding, part 4)
 *   and, for `uuid`, a canonical key — verified from the database, never a caller claim. An older
 *   binary's enrollment therefore cannot commit an admission without binding the header.
 * - Installation: if the header is missing or `unbound`, take registry T0 SHARE ROW EXCLUSIVE, then
 *   inspect A and sticky B in the same transaction: absent ⇒ insert `unbound`; present ⇒
 *   `repair_required` (insert, or `unbound → repair_required` on a rerun). A bound or
 *   repair_required rerun takes no lock.
 * - Isolation (C0-2): the step's FIRST statement is `SET TRANSACTION ISOLATION LEVEL READ
 *   COMMITTED` (right after the runner's `SET LOCAL lock_timeout`, before any DDL), asserted inside
 *   the decisive block before the T0 lock, so the post-wait inspection sees an admission committed
 *   while this step waited — never a pre-wait snapshot from a REPEATABLE READ default.
 */
function tenantKeyCodecMigrationSql(tables: HierarchyControlTableNames): string {
	const { names, profile } = tables;
	const header = quoteIdentifier(tables.tenantKeyCodec);
	const admission = quoteIdentifier(tables.admission);
	const barrier = quoteIdentifier(tables.barrier);
	const registry = quoteIdentifier(tables.descriptorProfile);
	const refuse = quoteIdentifier([profile.schema, `${profile.prefix}_hierarchy_refuse_delete`]);
	const transition = quoteIdentifier([profile.schema, `${profile.prefix}_tenant_key_codec_guard`]);
	const admissionGuard = quoteIdentifier([
		profile.schema,
		`${profile.prefix}_admission_codec_guard`,
	]);
	const createTriggerIfMissing = (relation: string, name: string, definition: string) => `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass(${literal(relation)})
      AND tgname = ${literal(name)} AND NOT tgisinternal
  ) THEN
    EXECUTE ${literal(definition)};
  END IF;
END
$$;`;
	return `SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
CREATE TABLE IF NOT EXISTS ${header} (
  profile_id text PRIMARY KEY CHECK (profile_id = ${literal(tables.profileId)}),
  state text NOT NULL CHECK (state IN ('unbound', 'bound', 'repair_required')),
  codec text CHECK (codec IN ('text', 'uuid')),
  version integer NOT NULL CHECK (version = 1),
  CHECK ((state = 'bound') = (codec IS NOT NULL))
);
${createTriggerIfMissing(header, `${names.tenantKeyCodec}_refuse_delete`, `CREATE TRIGGER ${quoteIdentifier(`${names.tenantKeyCodec}_refuse_delete`)} BEFORE DELETE ON ${header} FOR EACH ROW EXECUTE FUNCTION ${refuse}()`)}
${createTriggerIfMissing(header, `${names.tenantKeyCodec}_refuse_truncate`, `CREATE TRIGGER ${quoteIdentifier(`${names.tenantKeyCodec}_refuse_truncate`)} BEFORE TRUNCATE ON ${header} FOR EACH STATEMENT EXECUTE FUNCTION ${refuse}()`)}
CREATE OR REPLACE FUNCTION ${transition}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state NOT IN ('unbound', 'repair_required') THEN
      RAISE EXCEPTION 'rolebook tenant key codec header must be installed unbound or repair_required' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.profile_id IS DISTINCT FROM OLD.profile_id OR NEW.version IS DISTINCT FROM OLD.version THEN
    RAISE EXCEPTION 'rolebook tenant key codec header identity is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF (OLD.state = 'unbound' AND NEW.state IN ('bound', 'repair_required'))
    OR (OLD.state = 'repair_required' AND NEW.state = 'bound') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'rolebook tenant key codec header transition refused' USING ERRCODE = 'restrict_violation';
END;
$$;
${createTriggerIfMissing(header, `${names.tenantKeyCodec}_transition`, `CREATE TRIGGER ${quoteIdentifier(`${names.tenantKeyCodec}_transition`)} BEFORE INSERT OR UPDATE ON ${header} FOR EACH ROW EXECUTE FUNCTION ${transition}()`)}
CREATE OR REPLACE FUNCTION ${admissionGuard}() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header_state text;
DECLARE header_codec text;
DECLARE malformed integer;
DECLARE codecs text[];
BEGIN
  SELECT state, codec INTO header_state, header_codec FROM ${header};
  IF header_state IS DISTINCT FROM 'bound' THEN
    RAISE EXCEPTION 'rolebook hierarchy admission requires a bound tenant key codec' USING ERRCODE = 'restrict_violation';
  END IF;
  SELECT count(*) FILTER (WHERE cardinality(string_to_array(descriptor_binding, '|')) <> 8
      OR split_part(descriptor_binding, '|', 5) NOT IN ('text', 'uuid')),
    array_agg(DISTINCT split_part(descriptor_binding, '|', 5))
  INTO malformed, codecs FROM ${registry};
  IF malformed <> 0 OR codecs IS DISTINCT FROM ARRAY[header_codec] THEN
    RAISE EXCEPTION 'rolebook hierarchy admission codec disagrees with the descriptor registry' USING ERRCODE = 'restrict_violation';
  END IF;
  IF header_codec = 'uuid' AND NEW.tenant_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'rolebook hierarchy admission tenant key is not canonical' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END;
$$;
${createTriggerIfMissing(admission, `${names.admission}_codec_guard`, `CREATE CONSTRAINT TRIGGER ${quoteIdentifier(`${names.admission}_codec_guard`)} AFTER INSERT OR UPDATE OF tenant_id ON ${admission} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${admissionGuard}()`)}
DO $$
DECLARE current_state text;
DECLARE legacy boolean;
BEGIN
  -- C0-2: the step's first statement pinned READ COMMITTED (before any DDL snapshot); a role or
  -- database default of REPEATABLE READ/SERIALIZABLE would keep a pre-T0-wait snapshot here.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'rolebook tenant key codec installation requires READ COMMITTED';
  END IF;
  SELECT state INTO current_state FROM ${header};
  -- An up-to-date rerun (bound / repair_required, or unbound with no visible A or sticky B) takes
  -- no lock. Otherwise T0 first, then the decisive inspection and write in this same transaction.
  IF current_state IS NULL OR (current_state = 'unbound' AND (EXISTS (SELECT 1 FROM ${admission})
      OR EXISTS (SELECT 1 FROM ${barrier} WHERE enrollment_lifecycle IS NOT NULL))) THEN
    LOCK TABLE ${registry} IN SHARE ROW EXCLUSIVE MODE;
    SELECT state INTO current_state FROM ${header};
    SELECT EXISTS (SELECT 1 FROM ${admission})
      OR EXISTS (SELECT 1 FROM ${barrier} WHERE enrollment_lifecycle IS NOT NULL) INTO legacy;
    IF current_state IS NULL THEN
      INSERT INTO ${header} (profile_id, state, codec, version)
      VALUES (${literal(tables.profileId)}, CASE WHEN legacy THEN 'repair_required' ELSE 'unbound' END, NULL, 1);
    ELSIF current_state = 'unbound' AND legacy THEN
      UPDATE ${header} SET state = 'repair_required' WHERE state = 'unbound';
    END IF;
  END IF;
END
$$;
${existingTableShapeSql(
	tables.tenantKeyCodec,
	[
		["profile_id", "text", true],
		["state", "text", true],
		["codec", "text", false],
		["version", "integer", true],
	],
	["profile_id"],
	[],
	undefined,
	false,
)}`;
}

/**
 * Rollback refuses while any tenant is enrolled: dropping A would let a later binary treat an
 * enrolled tenant as flat. Before enrollment the tables hold only barrier revisions.
 */
export function createHierarchyControlRollbackMigrations(
	profile: HierarchyControlProfile,
): readonly ResourceSharingRollbackMigration[] {
	const tables = hierarchyControlTables(profile);
	const admission = quoteIdentifier(tables.admission);
	const header = quoteIdentifier(tables.tenantKeyCodec);
	return Object.freeze([
		{
			name: `hierarchy-control:${tables.profile.schema}.${tables.profile.prefix}:rollback`,
			sql: `DO $$
BEGIN
  IF to_regclass(${literal(admission)}) IS NOT NULL AND EXISTS (SELECT 1 FROM ${admission}) THEN
    RAISE EXCEPTION 'rolebook hierarchy rollback refused: a tenant is enrolled';
  END IF;
  -- Codec v3: a non-unbound header records legacy authority (repair_required) or a binding.
  IF to_regclass(${literal(header)}) IS NOT NULL AND EXISTS (SELECT 1 FROM ${header} WHERE state <> 'unbound') THEN
    RAISE EXCEPTION 'rolebook hierarchy rollback refused: the tenant key codec header is not unbound';
  END IF;
  IF to_regclass(${literal(quoteIdentifier(tables.groupGraph))}) IS NOT NULL AND EXISTS (SELECT 1 FROM ${quoteIdentifier(tables.groupGraph)}) THEN
    RAISE EXCEPTION 'rolebook group graph rollback refused: a tenant has graph admission';
  END IF;
END
$$;
DROP TABLE IF EXISTS ${quoteIdentifier(tables.groupEdge)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.groupRepair)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.groupNode)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.groupGraph)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.controlReceipt)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.authoritySemantics)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.verifierProgress)};
DROP FUNCTION IF EXISTS ${quoteIdentifier([tables.profile.schema, `${tables.profile.prefix}_control_receipt_immutable`])}();
DROP TABLE IF EXISTS ${header};
DROP FUNCTION IF EXISTS ${quoteIdentifier([tables.profile.schema, `${tables.profile.prefix}_tenant_key_codec_guard`])}();
DROP TABLE IF EXISTS ${quoteIdentifier(tables.principalGeneration)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.link)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.inventory)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.hierarchyTenant)};
DROP TABLE IF EXISTS ${admission};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.barrier)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.descriptorProfile)};
DROP TABLE IF EXISTS ${quoteIdentifier(tables.policyIssuer)};
DROP FUNCTION IF EXISTS ${quoteIdentifier([tables.profile.schema, `${tables.profile.prefix}_admission_issuer_guard`])}();
DROP FUNCTION IF EXISTS ${quoteIdentifier([tables.profile.schema, `${tables.profile.prefix}_admission_bootstrap_guard`])}();
DROP FUNCTION IF EXISTS ${quoteIdentifier([tables.profile.schema, `${tables.profile.prefix}_admission_codec_guard`])}();
DROP FUNCTION IF EXISTS ${quoteIdentifier([tables.profile.schema, `${tables.profile.prefix}_hierarchy_refuse_delete`])}();`,
			dataLoss:
				"every tenant writer-barrier revision; refused while any tenant has hierarchy admission",
		},
	]);
}

function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function counter(value: unknown): string | undefined {
	const text = asString(value);
	return text !== undefined && COUNTER.test(text) ? text : undefined;
}

function decodeAdmission(row: SqlRow): HierarchyAdmissionRow | "malformed" {
	const state = asString(row.state);
	const resumes = row.resumes_state === null ? null : asString(row.resumes_state);
	const lifecycleGeneration = counter(row.lifecycle_generation);
	const policyGeneration = counter(row.policy_generation);
	const tenantRolesRevision = counter(row.tenant_roles_revision);
	const membershipRevision = counter(row.membership_revision);
	const tenantId = asString(row.tenant_id);
	const authorityEpoch = asString(row.authority_epoch);
	const configurationGeneration = asString(row.configuration_generation);
	const bootstrapType = asString(row.bootstrap_type);
	const bootstrapId = asString(row.bootstrap_id);
	const bootstrapIncarnation = asString(row.bootstrap_incarnation);
	const protocolFloor = row.protocol_floor;
	let enrolledTypes: unknown;
	let inheritingTypes: unknown;
	try {
		enrolledTypes = JSON.parse(asString(row.enrolled_types) ?? "null");
		inheritingTypes = JSON.parse(asString(row.inheriting_types) ?? "null");
	} catch {
		return "malformed";
	}
	if (!Array.isArray(inheritingTypes) || !inheritingTypes.every((type) => typeof type === "string"))
		return "malformed";
	const quarantineReason = row.quarantine_reason === null ? null : asString(row.quarantine_reason);
	const quarantineType = row.quarantine_type === null ? null : asString(row.quarantine_type);
	const quarantineId = row.quarantine_id === null ? null : asString(row.quarantine_id);
	// A committed row always carries its issuer (enrollment binds it before commit).
	const policyStoreId = asString(row.policy_store_id);
	const policyControlProfileId = asString(row.policy_control_profile_id);
	const activeDigest = asString(row.policy_active_digest);
	const catalogGeneration = counter(row.policy_catalog_generation);
	// NULL = unbound (older rows / engine test doubles): decoded, never served (profile_mismatch).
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
		tenantId === undefined ||
		state === undefined ||
		!STATES.has(state) ||
		(resumes !== null && resumes !== "building" && resumes !== "active") ||
		lifecycleGeneration === undefined ||
		policyGeneration === undefined ||
		tenantRolesRevision === undefined ||
		membershipRevision === undefined ||
		authorityEpoch === undefined ||
		configurationGeneration === undefined ||
		bootstrapType === undefined ||
		bootstrapId === undefined ||
		bootstrapIncarnation === undefined ||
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
		tenantId,
		state: state as HierarchyAdmissionRow["state"],
		resumes: resumes as HierarchyAdmissionRow["resumes"],
		lifecycleGeneration,
		authorityEpoch,
		protocolFloor,
		protectedBatchReceiptFloor: batchReceiptFloor as 2 | 3,
		configurationGeneration,
		policyGeneration,
		tenantRolesRevision,
		enrolledTypes: Object.freeze([...(enrolledTypes as string[])]),
		inheritingTypes: Object.freeze([...(inheritingTypes as string[])]),
		bootstrap: Object.freeze({
			type: bootstrapType,
			id: bootstrapId,
			incarnation: bootstrapIncarnation,
		}),
		bootstrapDescriptorDigest,
		receiptBootstrapDigest,
		membershipRevision,
		lastAdmittedLifecycleGeneration,
		lastAdmittedReceiptDigest,
		receiptDigest: row.receipt_digest === null ? null : (asString(row.receipt_digest) ?? null),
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

/** A malformed row is passed through with an invalid height, so the bounded walk reports it. */
function decodeLink(row: SqlRow): HierarchyLinkRow {
	const parentType = row.parent_type === null ? null : asString(row.parent_type);
	const parentId = row.parent_id === null ? null : asString(row.parent_id);
	const height = typeof row.subtree_height === "number" ? row.subtree_height : Number.NaN;
	return Object.freeze({
		type: asString(row.resource_type) ?? "",
		id: asString(row.resource_id) ?? "",
		parent:
			parentType === null && parentId === null
				? null
				: Object.freeze({ type: parentType ?? "", id: parentId ?? "" }),
		subtreeHeight: height,
		linkRevision: counter(row.link_revision) ?? "",
	});
}

const ADMISSION_COLUMNS = `tenant_id, state, resumes_state, lifecycle_generation::text AS lifecycle_generation,
  authority_epoch, protocol_floor, configuration_generation, policy_generation::text AS policy_generation,
  tenant_roles_revision::text AS tenant_roles_revision, enrolled_types, inheriting_types, bootstrap_type,
  bootstrap_id, bootstrap_incarnation, membership_revision::text AS membership_revision, receipt_digest, CAST(last_admitted_lifecycle_generation AS TEXT) AS last_admitted_lifecycle_generation,last_admitted_receipt_digest,
  quarantine_type, quarantine_id, quarantine_reason, policy_store_id, policy_control_profile_id,
  policy_active_digest, policy_catalog_generation::text AS policy_catalog_generation,
  bootstrap_descriptor_digest, receipt_bootstrap_digest, protected_batch_receipt_floor`;

/**
 * Codec v3 runtime key assertion: every tenant argument of a control session must ALREADY be the
 * canonical `TenantKey` under the profile codec (never normalized here). The wrapped method throws
 * the closed refusal before its SQL. `tenantOf` extracts the key from the method's arguments.
 */
function guardTenantKeys<T extends object>(
	target: T,
	codec: PostgresTenantCodec,
	tenantOf: Partial<Record<keyof T, (args: readonly unknown[]) => unknown>>,
): T {
	const guarded: Record<string, unknown> = { ...(target as Record<string, unknown>) };
	for (const [name, extract] of Object.entries(tenantOf) as [
		string,
		(args: readonly unknown[]) => unknown,
	][]) {
		const method = (target as Record<string, unknown>)[name];
		if (typeof method !== "function") continue;
		// Async: a refusal is a rejected promise, issued before the method's first statement.
		guarded[name] = async (...args: unknown[]) => {
			requireTenantKey(extract(args), codec);
			return (method as (...values: unknown[]) => unknown)(...args);
		};
	}
	return Object.freeze(guarded) as T;
}

const firstArg = (args: readonly unknown[]) => args[0];
const tenantField = (args: readonly unknown[]) =>
	(args[0] as { readonly tenantId?: unknown } | undefined)?.tenantId;

/**
 * The session over one checked SERIALIZABLE transaction. Internal to first-party adapters. With a
 * `codec` (every first-party control caller passes one), each tenant argument must be the canonical
 * `TenantKey` under it, checked at runtime before any SQL.
 */
export function postgresHierarchySession(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	codec?: PostgresTenantCodec,
): HierarchyStoreSession {
	const session = plainHierarchySession(transaction, tables);
	return codec === undefined
		? session
		: guardTenantKeys(session, codec, {
				ensureBarrier: firstArg,
				markBarrierEnrolled: firstArg,
				readAdmission: firstArg,
				insertAdmission: tenantField,
				bindAdmissionPolicy: firstArg,
				updateAdmissionLifecycle: tenantField,
				advanceHierarchyRevision: firstArg,
				lockHierarchyRow: firstArg,
				readLink: firstArg,
				highestChildHeight: firstArg,
				insertLink: firstArg,
				setLinkParent: firstArg,
				setLinkHeight: firstArg,
				deleteLink: firstArg,
			});
}

function plainHierarchySession(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
): HierarchyStoreSession {
	const barrier = quoteIdentifier(tables.barrier);
	const admission = quoteIdentifier(tables.admission);
	const hierarchy = quoteIdentifier(tables.hierarchyTenant);
	const link = quoteIdentifier(tables.link);
	const session: HierarchyStoreSession = {
		async ensureBarrier(tenantId, mode) {
			await transaction.query(
				`INSERT INTO ${barrier} (tenant_id, revision) VALUES ($1, 0) ON CONFLICT (tenant_id) DO NOTHING`,
				[tenantId],
			);
			const row = first(
				await transaction.query<SqlRow>(
					mode === "shared"
						? `SELECT revision::text AS revision, enrollment_lifecycle::text AS enrollment_lifecycle FROM ${barrier} WHERE tenant_id = $1 FOR SHARE`
						: `UPDATE ${barrier} SET revision = revision + 1 WHERE tenant_id = $1 AND revision < ${COUNTER_LIMIT}
RETURNING revision::text AS revision, enrollment_lifecycle::text AS enrollment_lifecycle`,
					[tenantId],
				),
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
				`UPDATE ${barrier} SET enrollment_lifecycle = $2::bigint WHERE tenant_id = $1 AND enrollment_lifecycle IS NULL RETURNING 1`,
				[tenantId, lifecycleGeneration],
			);
			if (updated.rows.length !== 1) throw new HierarchyUnavailableError("corrupt");
		},
		async readAdmission(tenantId, lock) {
			const suffix = lock === "share" ? " FOR SHARE" : lock === "update" ? " FOR UPDATE" : "";
			let result: SqlResult<SqlRow>;
			try {
				result = await transaction.query<SqlRow>(
					`SELECT ${ADMISSION_COLUMNS} FROM ${admission} WHERE tenant_id = $1${suffix}`,
					[tenantId],
				);
			} catch (error) {
				// An admission relation not migrated for this release (42703: the additive bootstrap
				// columns): typed unavailable, never a raw driver error or a flat fallback.
				if (undefinedColumn(error))
					throw new HierarchyUnavailableError("profile_mismatch", { cause: error });
				throw error;
			}
			const row = first(result);
			if (row === undefined) return undefined;
			if (result.rows.length !== 1) return "malformed";
			const decoded = decodeAdmission(row);
			return decoded !== "malformed" && decoded.tenantId === tenantId ? decoded : "malformed";
		},
		async insertAdmission(value) {
			await transaction.query(
				`INSERT INTO ${admission} (tenant_id, state, resumes_state, lifecycle_generation, authority_epoch,
  protocol_floor, configuration_generation, policy_generation, tenant_roles_revision, enrolled_types,
  bootstrap_type, bootstrap_id, bootstrap_incarnation, membership_revision, receipt_digest, inheriting_types,
  bootstrap_descriptor_digest)
VALUES ($1, $2, $3, $4::bigint, $5, $6, $7, $8::bigint, $9::bigint, $10, $11, $12, $13, $14::bigint, $15, $16, $17)`,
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
					value.bootstrapDescriptorDigest,
				],
			);
		},
		async bindAdmissionPolicy(tenantId, identity) {
			const updated = await transaction.query(
				`UPDATE ${admission} SET policy_store_id = $2, policy_control_profile_id = $3, policy_active_digest = $4,
  policy_catalog_generation = $5::bigint, policy_generation = $6::bigint, tenant_roles_revision = $7::bigint
WHERE tenant_id = $1 AND policy_store_id IS NULL RETURNING 1`,
				[
					tenantId,
					identity.policyStoreId,
					identity.controlProfileId,
					identity.activeDigest,
					identity.catalogGeneration,
					identity.activeGeneration,
					identity.tenantRolesRevision,
				],
			);
			return updated.rows.length === 1;
		},
		async updateAdmissionLifecycle(input) {
			const updated = await transaction.query(
				`UPDATE ${admission} SET state = $3, resumes_state = $4, lifecycle_generation = $5::bigint,
  ${input.state === "quarantined" ? "last_admitted_receipt_digest=NULL,last_admitted_lifecycle_generation=NULL," : ""}quarantine_type = $6, quarantine_id = $7, quarantine_reason = $8
WHERE tenant_id = $1 AND lifecycle_generation = $2::bigint RETURNING 1`,
				[
					input.tenantId,
					input.expectedLifecycleGeneration,
					input.state,
					input.resumes,
					input.lifecycleGeneration,
					input.quarantine?.ref.type ?? null,
					input.quarantine?.ref.id ?? null,
					input.quarantine?.reason ?? null,
				],
			);
			return updated.rows.length === 1;
		},
		async lockHierarchyRow(tenantId) {
			// C0-3: H X without advancing (ensure, then row lock); the revision moves only later.
			await transaction.query(
				`INSERT INTO ${hierarchy} (tenant_id, revision) VALUES ($1, 0) ON CONFLICT (tenant_id) DO NOTHING`,
				[tenantId],
			);
			await transaction.query(`SELECT 1 FROM ${hierarchy} WHERE tenant_id = $1 FOR UPDATE`, [
				tenantId,
			]);
		},
		async advanceHierarchyRevision(tenantId) {
			await transaction.query(
				`INSERT INTO ${hierarchy} (tenant_id, revision) VALUES ($1, 0) ON CONFLICT (tenant_id) DO NOTHING`,
				[tenantId],
			);
			const row = first(
				await transaction.query<SqlRow>(
					`UPDATE ${hierarchy} SET revision = revision + 1 WHERE tenant_id = $1 AND revision < ${COUNTER_LIMIT}
RETURNING revision::text AS revision`,
					[tenantId],
				),
			);
			const revision = row && counter(row.revision);
			if (revision === undefined) throw new HierarchyUnavailableError("budget_exhausted");
			return revision;
		},
		async readLink(tenantId, ref, lock) {
			const result = await transaction.query<SqlRow>(
				`SELECT resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision::text AS link_revision
FROM ${link} WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3${lock === "update" ? " FOR UPDATE" : ""}`,
				[tenantId, ref.type, ref.id],
			);
			const row = first(result);
			return row === undefined ? undefined : decodeLink(row);
		},
		async highestChildHeight(tenantId, parent) {
			const row = first(
				await transaction.query<SqlRow>(
					`SELECT subtree_height FROM ${link} WHERE tenant_id = $1 AND parent_type = $2 AND parent_id = $3
ORDER BY subtree_height DESC LIMIT 1`,
					[tenantId, parent.type, parent.id],
				),
			);
			if (row === undefined) return undefined;
			return typeof row.subtree_height === "number" ? row.subtree_height : Number.NaN;
		},
		async insertLink(tenantId, value) {
			await transaction.query(
				`INSERT INTO ${link} (tenant_id, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision)
VALUES ($1, $2, $3, $4, $5, 0, $6::bigint)`,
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
				`UPDATE ${link} SET parent_type = $4, parent_id = $5, link_revision = $6::bigint
WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3`,
				[tenantId, ref.type, ref.id, parent?.type ?? null, parent?.id ?? null, linkRevision],
			);
		},
		async setLinkHeight(tenantId, ref, height) {
			await transaction.query(
				`UPDATE ${link} SET subtree_height = $4 WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3`,
				[tenantId, ref.type, ref.id, height],
			);
		},
		async deleteLink(tenantId, ref) {
			await transaction.query(
				`DELETE FROM ${link} WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3`,
				[tenantId, ref.type, ref.id],
			);
		},
	};
	return Object.freeze(session);
}

/**
 * The IN-7 activation session: the hierarchy session plus the registry (every bound sharing family),
 * raw membership scans (expired rows included), persisted inventory progress and the fenced
 * activation write. The policy pair is read only through the qualified provider (G S, T S).
 */
export function postgresActivationSession(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	codec?: PostgresTenantCodec,
	placement?: readonly (PlacementDescriptor & {
		descriptorBinding: string;
		sharingTablePrefix: string;
	})[],
): ActivationSession {
	const session = plainActivationSession(transaction, tables, placement);
	return codec === undefined
		? session
		: guardTenantKeys(session, codec, {
				ensureBarrier: firstArg,
				markBarrierEnrolled: firstArg,
				readAdmission: firstArg,
				insertAdmission: tenantField,
				bindAdmissionPolicy: firstArg,
				updateAdmissionLifecycle: tenantField,
				advanceHierarchyRevision: firstArg,
				lockHierarchyRow: firstArg,
				readLink: firstArg,
				highestChildHeight: firstArg,
				insertLink: firstArg,
				setLinkParent: firstArg,
				setLinkHeight: firstArg,
				deleteLink: firstArg,
				unplacedResource: firstArg,
				scanMembershipRows: (args) => args[1],
				readAuthoritySemantics: firstArg,
				readInventory: firstArg,
				writeInventory: tenantField,
				activateAdmission: tenantField,
			});
}

function plainActivationSession(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	placement?: readonly (PlacementDescriptor & {
		descriptorBinding: string;
		sharingTablePrefix: string;
	})[],
): ActivationSession {
	const base = plainHierarchySession(transaction, tables);
	const admission = quoteIdentifier(tables.admission);
	const inventory = quoteIdentifier(tables.inventory);
	const registry = quoteIdentifier(tables.descriptorProfile);
	// Schemas the registered families' sharing tables were bound in (filled by the registry read).
	const sharingSchemas = new Map<string, string>();
	const resourceSchemas = new Map<string, string>();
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
				// Bind even an originally unqualified descriptor to the physical schema recorded at migration.
				const schema = resourceSchemas.get(family.sharingTablePrefix);
				if (!schema) throw new HierarchyUnavailableError("profile_mismatch");
				const parts = d.resourceTable.split(".");
				const resourceTable = `${quoteIdentifier([schema])}.${parts.at(-1)}`;
				if (parts.length > 1 && resourceTable !== d.resourceTable)
					throw new HierarchyUnavailableError("profile_mismatch");
				return { ...d, resourceTable };
			});
			return unplacedResource(enrolled, quoteIdentifier(tables.link), transaction, tenantId);
		},
		...base,
		controlProfileId: tables.profileId,
		async listRegisteredRelations() {
			const result = await transaction.query<SqlRow>(
				`SELECT sharing_table_prefix, resource_type, descriptor_binding, sharing_schema, resource_schema, profile_id
FROM ${registry} ORDER BY sharing_table_prefix, resource_type`,
			);
			const relations = [];
			for (const row of result.rows) {
				const sharingTablePrefix = asString(row.sharing_table_prefix);
				const resourceType = asString(row.resource_type);
				const descriptorBinding = asString(row.descriptor_binding);
				const sharingSchema = asString(row.sharing_schema);
				if (
					!sharingTablePrefix ||
					!resourceType ||
					!descriptorBinding ||
					!sharingSchema ||
					asString(row.profile_id) !== tables.profileId
				)
					return "malformed";
				const resourceSchema = asString(row.resource_schema);
				if (resourceSchema) resourceSchemas.set(sharingTablePrefix, resourceSchema);
				sharingSchemas.set(sharingTablePrefix, sharingSchema);
				relations.push(Object.freeze({ sharingTablePrefix, resourceType, descriptorBinding }));
			}
			return Object.freeze(relations);
		},
		async scanMembershipRows(relation, tenantId, after, limit) {
			const schema = sharingSchemas.get(relation.sharingTablePrefix);
			if (!schema) throw new HierarchyUnavailableError("policy_incompatible");
			// Qualified by the schema persisted at bind time, never resolved through search_path.
			const member = quoteIdentifier([schema, `${relation.sharingTablePrefix}_rolebook_member`]);
			// The raw table: expired memberships are part of the inventory (IN-7).
			const result = await transaction.query<SqlRow>(
				after === null
					? `SELECT resource_id::text AS resource_id, subject_type, subject_id, role, pg_catalog.ceil(extract(epoch FROM expires_at) * 1000)::text AS expires_at FROM ${member}
WHERE tenant_id = $1 ORDER BY resource_id, subject_type, subject_id LIMIT $2`
					: `SELECT resource_id::text AS resource_id, subject_type, subject_id, role, pg_catalog.ceil(extract(epoch FROM expires_at) * 1000)::text AS expires_at FROM ${member}
WHERE tenant_id = $1 AND (resource_id, subject_type, subject_id) > ($3, $4, $5)
ORDER BY resource_id, subject_type, subject_id LIMIT $2`,
				after === null
					? [tenantId, limit]
					: [tenantId, limit, after.resourceId, after.subjectType, after.subjectId],
			);
			return Object.freeze(
				result.rows.map((row) => {
					const resourceId = asString(row.resource_id);
					const subjectType = asString(row.subject_type);
					const subjectId = asString(row.subject_id);
					const role = asString(row.role);
					if (!resourceId || !subjectType || !subjectId || role === undefined)
						throw new HierarchyUnavailableError("corrupt");
					const raw = row.expires_at;
					const expiresAt =
						typeof raw === "string" && /^-?\d+$/.test(raw) ? new Date(Number(raw)) : undefined;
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
			const row = first(
				await transaction.query<SqlRow>(
					`SELECT tenant_id, lifecycle_generation::text AS lifecycle_generation, policy_generation::text AS policy_generation,
  tenant_roles_revision::text AS tenant_roles_revision, configuration_generation, scope_digest, relation_index,
  cursor_resource_id, cursor_subject_type, cursor_subject_id, rows_scanned::text AS rows_scanned, complete
FROM ${inventory} WHERE tenant_id = $1 FOR UPDATE`,
					[tenantId],
				),
			);
			if (row === undefined) return undefined;
			const fields = {
				lifecycleGeneration: counter(row.lifecycle_generation),
				policyGeneration: counter(row.policy_generation),
				tenantRolesRevision: counter(row.tenant_roles_revision),
				rowsScanned: counter(row.rows_scanned),
				configurationGeneration: asString(row.configuration_generation),
				scopeDigest: asString(row.scope_digest),
			};
			if (
				Object.values(fields).some((value) => value === undefined) ||
				typeof row.relation_index !== "number" ||
				typeof row.complete !== "boolean" ||
				asString(row.tenant_id) !== tenantId
			)
				return "malformed";
			const cursor =
				row.cursor_resource_id === null
					? null
					: {
							resourceId: asString(row.cursor_resource_id) ?? "",
							subjectType: asString(row.cursor_subject_type) ?? "",
							subjectId: asString(row.cursor_subject_id) ?? "",
						};
			return Object.freeze({
				tenantId,
				lifecycleGeneration: fields.lifecycleGeneration as string,
				policyGeneration: fields.policyGeneration as string,
				tenantRolesRevision: fields.tenantRolesRevision as string,
				configurationGeneration: fields.configurationGeneration as string,
				scopeDigest: fields.scopeDigest as string,
				relationIndex: row.relation_index,
				cursor,
				rowsScanned: fields.rowsScanned as string,
				complete: row.complete,
			});
		},
		async writeInventory(progress) {
			await transaction.query(
				`INSERT INTO ${inventory} (tenant_id, lifecycle_generation, policy_generation, tenant_roles_revision,
  configuration_generation, scope_digest, relation_index, cursor_resource_id, cursor_subject_type, cursor_subject_id,
  rows_scanned, complete)
VALUES ($1, $2::bigint, $3::bigint, $4::bigint, $5, $6, $7, $8, $9, $10, $11::bigint, $12)
ON CONFLICT (tenant_id) DO UPDATE SET lifecycle_generation = EXCLUDED.lifecycle_generation,
  policy_generation = EXCLUDED.policy_generation, tenant_roles_revision = EXCLUDED.tenant_roles_revision,
  configuration_generation = EXCLUDED.configuration_generation, scope_digest = EXCLUDED.scope_digest,
  relation_index = EXCLUDED.relation_index, cursor_resource_id = EXCLUDED.cursor_resource_id,
  cursor_subject_type = EXCLUDED.cursor_subject_type, cursor_subject_id = EXCLUDED.cursor_subject_id,
  rows_scanned = EXCLUDED.rows_scanned, complete = EXCLUDED.complete`,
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
					progress.complete,
				],
			);
		},
		async readAuthoritySemantics(tenantId, generation) {
			const row = (
				await transaction.query<SqlRow>(
					`SELECT receipt_digest,receipt_preimage_json,authority_epoch,bootstrap_descriptor_digest,semantics_digest,semantics_json FROM ${quoteIdentifier(tables.authoritySemantics)} WHERE tenant_id=$1 AND lifecycle_generation=$2::bigint`,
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
			// Version fields only; the issuer must already equal the identity (immutable columns).
			const updated = await transaction.query(
				`UPDATE ${admission} SET state = 'active', lifecycle_generation = $3::bigint, inheriting_types = $4,
  last_admitted_receipt_digest=$5,last_admitted_lifecycle_generation=$3::bigint, receipt_digest = $5, policy_generation = $6::bigint, tenant_roles_revision = $7::bigint,
  policy_active_digest = $8, policy_catalog_generation = $9::bigint, receipt_bootstrap_digest = $12
WHERE tenant_id = $1 AND lifecycle_generation = $2::bigint AND state = 'building'
  AND policy_store_id = $10 AND policy_control_profile_id = $11
  AND bootstrap_descriptor_digest = $12 AND membership_revision = $13::bigint
  AND last_admitted_lifecycle_generation IS NOT DISTINCT FROM $14::bigint
  AND last_admitted_receipt_digest IS NOT DISTINCT FROM $15
  AND EXISTS (SELECT 1 FROM ${inventory} WHERE tenant_id = $1 AND complete AND scope_digest = $16) RETURNING 1`,
				[
					input.tenantId,
					input.expectedLifecycleGeneration,
					input.lifecycleGeneration,
					JSON.stringify(input.inheritingTypes),
					input.receiptDigest,
					input.identity.activeGeneration,
					input.identity.tenantRolesRevision,
					input.identity.activeDigest,
					input.identity.catalogGeneration,
					input.identity.policyStoreId,
					input.identity.controlProfileId,
					input.receiptBootstrapDigest,
					input.expectedMembershipRevision,
					input.expectedPriorGeneration,
					input.expectedPriorDigest,
					input.expectedScopeDigest,
				],
			);
			if (updated.rows.length !== 1) return false;
			const inserted = await transaction.query(
				`INSERT INTO ${quoteIdentifier(tables.authoritySemantics)} (tenant_id,lifecycle_generation,receipt_digest,receipt_preimage_json,authority_epoch,bootstrap_descriptor_digest,semantics_digest,semantics_json,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,pg_catalog.clock_timestamp()) ON CONFLICT (tenant_id,lifecycle_generation) DO NOTHING RETURNING 1`,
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

function decodeControlReceipt(row: SqlRow, tenantId: string): ControlReceiptRow | "malformed" {
	const fields = {
		tenantId: asString(row.tenant_id),
		idempotencyKey: asString(row.idempotency_key),
		operation: asString(row.operation),
		actorDigest: asString(row.actor_digest),
		requestDigest: asString(row.request_digest),
		authorityEpoch: asString(row.authority_epoch),
		lifecycleGeneration: counter(row.lifecycle_generation),
		resultKind: asString(row.result_kind),
		resultDigest: asString(row.result_digest),
		createdAt: asString(row.created_at),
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
	const authorityEpoch = asString(row.authority_epoch);
	const cursorType = row.cursor_resource_type === null ? null : asString(row.cursor_resource_type);
	const cursorId = row.cursor_resource_id === null ? null : asString(row.cursor_resource_id);
	if (
		asString(row.tenant_id) !== tenantId ||
		!authorityEpoch ||
		lifecycleGeneration === undefined ||
		lifecycleGeneration === "0" ||
		hRevision === undefined ||
		hRevision === "0" ||
		typeof row.pass !== "number" ||
		!Number.isSafeInteger(row.pass) ||
		row.pass < 1 ||
		row.pass > 17 ||
		typeof row.changed_in_pass !== "boolean" ||
		typeof row.clean !== "boolean" ||
		cursorType === undefined ||
		cursorId === undefined ||
		(cursorType === null) !== (cursorId === null) ||
		(row.clean && (cursorType !== null || row.changed_in_pass))
	)
		return "malformed";
	return Object.freeze({
		tenantId,
		authorityEpoch,
		lifecycleGeneration,
		pass: row.pass,
		cursor:
			cursorType === null || cursorId === null
				? null
				: Object.freeze({ type: cursorType, id: cursorId }),
		changedInPass: row.changed_in_pass,
		hRevision,
		clean: row.clean,
	});
}

/**
 * C1 control session (closure §3): the activation session of the SAME checked transaction plus the
 * control-only storage operations (receipt J, verifier progress CAS, H revision lock/read, bounded
 * link scan, lifecycle reset, cleanup). I/O only; every tenant argument is codec-guarded.
 */
export function postgresControlSession(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	codec: PostgresTenantCodec,
): HierarchyControlSession {
	const base = plainActivationSession(transaction, tables);
	const admission = quoteIdentifier(tables.admission);
	const hierarchy = quoteIdentifier(tables.hierarchyTenant);
	const link = quoteIdentifier(tables.link);
	const inventory = quoteIdentifier(tables.inventory);
	const receipt = quoteIdentifier(tables.controlReceipt);
	const progress = quoteIdentifier(tables.verifierProgress);
	const session: HierarchyControlSession = {
		...base,
		async deleteInventory(tenantId) {
			await transaction.query(`DELETE FROM ${inventory} WHERE tenant_id = $1`, [tenantId]);
		},
		async resetAdmission(input) {
			const values: (string | null)[] = [
				input.tenantId,
				input.expectedLifecycleGeneration,
				input.state,
				input.resumes,
				input.lifecycleGeneration,
				input.authorityEpoch ?? null,
				JSON.stringify([]),
			];
			let tuple = "";
			let issuer = "";
			if (input.tuple) {
				const identity = input.tuple.identity;
				values.push(
					input.tuple.configurationGeneration,
					identity.activeGeneration,
					identity.tenantRolesRevision,
					identity.activeDigest,
					identity.catalogGeneration,
					identity.policyStoreId,
					identity.controlProfileId,
				);
				tuple = `, configuration_generation = $8, policy_generation = $9::bigint, tenant_roles_revision = $10::bigint,
  policy_active_digest = $11, policy_catalog_generation = $12::bigint`;
				issuer = " AND policy_store_id = $13 AND policy_control_profile_id = $14";
			}
			const quarantine =
				input.state === "building"
					? ", quarantine_type = NULL, quarantine_id = NULL, quarantine_reason = NULL"
					: "";
			const updated = await transaction.query(
				`UPDATE ${admission} SET state = $3, resumes_state = $4, lifecycle_generation = $5::bigint,
  authority_epoch = COALESCE($6, authority_epoch), receipt_digest = NULL, receipt_bootstrap_digest = NULL,
  ${input.authorityEpoch !== undefined || input.state === "quarantined" ? "last_admitted_receipt_digest=NULL,last_admitted_lifecycle_generation=NULL," : ""}inheriting_types = $7${quarantine}${tuple}
WHERE tenant_id = $1 AND lifecycle_generation = $2::bigint${issuer} RETURNING 1`,
				values,
			);
			return updated.rows.length === 1;
		},
		async readControlReceipt(tenantId, idempotencyKey) {
			const result = await transaction.query<SqlRow>(
				`SELECT tenant_id, idempotency_key, operation, actor_digest, request_digest, authority_epoch,
  lifecycle_generation::text AS lifecycle_generation, result_kind, result_digest,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
FROM ${receipt} WHERE tenant_id = $1 AND idempotency_key = $2`,
				[tenantId, idempotencyKey],
			);
			const row = first(result);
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
VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, $8, $9, $10::timestamptz)`,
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
			await transaction.query(`DELETE FROM ${receipt} WHERE tenant_id = $1`, [tenantId]);
		},
		async readVerifierProgress(tenantId) {
			const result = await transaction.query<SqlRow>(
				`SELECT tenant_id, authority_epoch, lifecycle_generation::text AS lifecycle_generation, pass,
  cursor_resource_type, cursor_resource_id, changed_in_pass, h_revision::text AS h_revision, clean
FROM ${progress} WHERE tenant_id = $1`,
				[tenantId],
			);
			const row = first(result);
			if (row === undefined) return undefined;
			if (result.rows.length !== 1) return "malformed";
			return decodeVerifierProgress(row, tenantId);
		},
		async writeVerifierProgress(row, expected) {
			const values = [
				row.tenantId,
				row.authorityEpoch,
				row.lifecycleGeneration,
				row.pass,
				row.cursor?.type ?? null,
				row.cursor?.id ?? null,
				row.changedInPass,
				row.hRevision,
				row.clean,
			];
			const result =
				expected === null
					? await transaction.query(
							`INSERT INTO ${progress} (tenant_id, authority_epoch, lifecycle_generation, pass, cursor_resource_type,
  cursor_resource_id, changed_in_pass, h_revision, clean)
VALUES ($1, $2, $3::bigint, $4, $5, $6, $7, $8::bigint, $9) ON CONFLICT (tenant_id) DO NOTHING RETURNING 1`,
							values,
						)
					: await transaction.query(
							`UPDATE ${progress} SET authority_epoch = $2, lifecycle_generation = $3::bigint, pass = $4,
  cursor_resource_type = $5, cursor_resource_id = $6, changed_in_pass = $7, h_revision = $8::bigint, clean = $9
WHERE tenant_id = $1 AND h_revision = $10::bigint AND authority_epoch = $11 AND lifecycle_generation = $12::bigint
RETURNING 1`,
							[
								...values,
								expected.hRevision,
								expected.authorityEpoch,
								expected.lifecycleGeneration,
							],
						);
			return result.rows.length === 1;
		},
		async deleteVerifierProgress(tenantId) {
			await transaction.query(`DELETE FROM ${progress} WHERE tenant_id = $1`, [tenantId]);
		},
		async readHierarchyRevision(tenantId, mode) {
			const result = await transaction.query<SqlRow>(
				`SELECT revision::text AS revision FROM ${hierarchy} WHERE tenant_id = $1 ${mode === "share" ? "FOR SHARE" : "FOR UPDATE"}`,
				[tenantId],
			);
			const row = first(result);
			if (row === undefined) return undefined;
			const revision = counter(row.revision);
			if (revision === undefined) throw new HierarchyUnavailableError("corrupt");
			return revision;
		},
		async scanLinks(tenantId, after, limit) {
			const result = await transaction.query<SqlRow>(
				after === null
					? `SELECT resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision::text AS link_revision
FROM ${link} WHERE tenant_id = $1 ORDER BY resource_type, resource_id LIMIT $2`
					: `SELECT resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision::text AS link_revision
FROM ${link} WHERE tenant_id = $1 AND (resource_type, resource_id) > ($3, $4)
ORDER BY resource_type, resource_id LIMIT $2`,
				after === null ? [tenantId, limit] : [tenantId, limit, after.type, after.id],
			);
			return Object.freeze(result.rows.map(decodeLink));
		},
	};
	return guardTenantKeys(Object.freeze(session), codec, {
		ensureBarrier: firstArg,
		markBarrierEnrolled: firstArg,
		readAdmission: firstArg,
		insertAdmission: tenantField,
		bindAdmissionPolicy: firstArg,
		updateAdmissionLifecycle: tenantField,
		advanceHierarchyRevision: firstArg,
		lockHierarchyRow: firstArg,
		readLink: firstArg,
		highestChildHeight: firstArg,
		insertLink: firstArg,
		setLinkParent: firstArg,
		setLinkHeight: firstArg,
		deleteLink: firstArg,
		scanMembershipRows: (args) => args[1],
		readAuthoritySemantics: firstArg,
		readInventory: firstArg,
		writeInventory: tenantField,
		activateAdmission: tenantField,
		deleteInventory: firstArg,
		resetAdmission: tenantField,
		readControlReceipt: firstArg,
		insertControlReceipt: tenantField,
		deleteControlReceipts: firstArg,
		readVerifierProgress: firstArg,
		writeVerifierProgress: tenantField,
		deleteVerifierProgress: firstArg,
		readHierarchyRevision: firstArg,
		scanLinks: firstArg,
	});
}

/**
 * Flat decision reads (no writer locks): one statement at the read's own snapshot that refuses a
 * tenant whose hierarchy enrollment has started (A present, or the sticky barrier mark). Until the
 * inherited read path serves such a tenant, a flat read could ignore an ancestor's deny, so it is
 * unavailable instead. Missing control tables are unavailable too.
 */
export async function assertPostgresFlatRead(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
): Promise<void> {
	let row: SqlRow | undefined;
	try {
		row = first(
			await transaction.query<SqlRow>(
				`SELECT (EXISTS (SELECT 1 FROM ${quoteIdentifier(tables.admission)} WHERE tenant_id = $1)
  OR EXISTS (SELECT 1 FROM ${quoteIdentifier(tables.barrier)} WHERE tenant_id = $1 AND enrollment_lifecycle IS NOT NULL)) AS enrolled`,
				[tenantId],
			),
		);
	} catch (error) {
		if (undefinedTable(error))
			throw new HierarchyUnavailableError("barrier_missing", { cause: error });
		throw error;
	}
	if (row?.enrolled !== false) throw new HierarchyUnavailableError("enrolled");
}

/** What one adapter's descriptor claims, compared with the profile's immutable registry. */
export interface DescriptorProfileClaim {
	readonly sharingTablePrefix: string;
	readonly resourceType: string;
	readonly descriptorBinding: string;
	/** Quoted resource-table reference exactly as the adapter's SQL uses it. */
	readonly resourceTable: string;
	/** Quoted owner-table reference exactly as the adapter's SQL uses it. */
	readonly ownerTable: string;
	/** Quoted descriptor-binding table reference as the adapter's family uses it. */
	readonly bindingTable: string;
	/**
	 * EVERY other Sharing relation the adapter's SQL names (member, invitation, idempotency, audit,
	 * lifecycle, revision floor, binding), exactly as quoted there: each must resolve into the
	 * registered sharing schema (a search_path shadow of any one is `profile_mismatch`).
	 */
	readonly sharingTables: readonly string[];
}

/**
 * Immutable-configuration validation run before B on every new-protocol read and write: the
 * descriptor must be registered in THIS profile (qualified registry), with the same descriptor
 * identity and resource type; its own binding row must name this profile; and the resource and
 * sharing tables the adapter's SQL actually reaches must resolve to the schemas recorded at bind
 * time. This reads no mutable authority and creates no ordering exemption: registry rows are
 * permanent and never updated.
 */
export async function assertPostgresProfileBinding(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	claim: DescriptorProfileClaim,
): Promise<TenantKeyCodecHeader> {
	let row: SqlRow | undefined;
	try {
		row = first(
			await transaction.query<SqlRow>(
				`SELECT EXISTS (SELECT 1 FROM ${quoteIdentifier(tables.descriptorProfile)} WHERE sharing_table_prefix = $1) AS registered,
  EXISTS (
    SELECT 1 FROM ${quoteIdentifier(tables.descriptorProfile)} p
    WHERE p.sharing_table_prefix = $1 AND p.profile_id = $4 AND p.resource_type = $5 AND p.descriptor_binding = $6
      AND p.resource_schema = (SELECT n.nspname FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass($2))
      AND p.sharing_schema = (SELECT n.nspname FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass($3))
      AND (SELECT b.hierarchy_control_profile_id FROM ${claim.bindingTable} b WHERE b.sharing_table_prefix = $1) = $4
      AND NOT EXISTS (
        SELECT 1 FROM json_array_elements_text($7::text::json) AS relation(name)
        WHERE to_regclass(relation.name) IS NULL OR p.sharing_schema IS DISTINCT FROM (
          SELECT n.nspname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n
            ON n.oid = c.relnamespace WHERE c.oid = to_regclass(relation.name))
      )
  ) AS matches`,
				[
					claim.sharingTablePrefix,
					claim.resourceTable,
					claim.ownerTable,
					tables.profileId,
					claim.resourceType,
					claim.descriptorBinding,
					JSON.stringify(claim.sharingTables),
				],
			),
		);
	} catch (error) {
		if (undefinedTable(error) || undefinedColumn(error))
			throw new HierarchyUnavailableError("profile_unbound", { cause: error });
		throw error;
	}
	if (row?.registered !== true) throw new HierarchyUnavailableError("profile_unbound");
	if (row.matches !== true) throw new HierarchyUnavailableError("profile_mismatch");
	// Codec v3: the profile's permanent codec header, still before B. Missing/malformed ⇒
	// `profile_mismatch`; `repair_required` closes every route of the profile (never flat); a bound
	// codec must equal the descriptor's own tenant codec (decoded from its immutable binding).
	const header = await readCodecHeader(transaction, tables);
	if (header.state === "repair_required") throw new HierarchyUnavailableError("profile_mismatch");
	if (header.state === "bound" && header.codec !== decodeBindingCodec(claim.descriptorBinding))
		throw new HierarchyUnavailableError("profile_mismatch");
	return header;
}

/** SQLSTATE 42703 (undefined_column): a legacy binding table without the profile columns. */
function undefinedColumn(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
		const { code, cause } = current as { readonly code?: unknown; readonly cause?: unknown };
		if (code === "42703") return true;
		current = cause;
	}
	return false;
}

/**
 * Flat-profile barrier for the adapter's existing writers (R6 §2 row 1): ensureB S plus the
 * A-absent probe for every touched tenant, before any other snapshot-taking statement of an
 * adapter-owned transaction. In a registered caller-owned transaction a refusal is also marked
 * rollback-only, so a swallowed error still rolls the application's own work back.
 */
export async function assertPostgresFlatTenants(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	tenantIds: readonly string[],
	codec?: PostgresTenantCodec,
): Promise<void> {
	await withHierarchyRefusal(transaction, () =>
		assertFlatTenants(postgresHierarchySession(transaction, tables, codec), tenantIds),
	);
}

/** R6 protected-content prefix (B S, A S); see `assertProtectedContentWritable`. */
export async function assertPostgresProtectedWritable(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
	resourceType: string,
	codec?: PostgresTenantCodec,
): Promise<void> {
	await withHierarchyRefusal(transaction, () =>
		assertProtectedContentWritable(
			postgresHierarchySession(transaction, tables, codec),
			tenantId,
			resourceType,
		),
	);
}

async function withHierarchyRefusal(
	transaction: ParameterizedSqlExecutor,
	work: () => Promise<void>,
): Promise<void> {
	try {
		await work();
	} catch (thrown) {
		// Missing control tables mean the schema was not migrated for this release: operate
		// unavailable, never fall back to an unfenced flat write.
		const error = undefinedTable(thrown)
			? new HierarchyUnavailableError("barrier_missing", { cause: thrown })
			: thrown;
		const registered = isSerializableTransactionRegistered(
			transaction as SerializablePostgresTransaction,
		);
		if (registered)
			markSerializableTransactionRollbackOnly(
				transaction as SerializablePostgresTransaction,
				error,
			);
		throw error;
	}
}

/** SQLSTATE 42P01 (undefined_table) anywhere in a bounded cause chain. */
function undefinedTable(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
		const { code, cause } = current as { readonly code?: unknown; readonly cause?: unknown };
		if (code === "42P01") return true;
		current = cause;
	}
	return false;
}

class CorruptionFound extends Error {
	constructor(readonly result: Extract<HierarchyStructureResult, { status: "corrupt" }>) {
		super("Hierarchy corruption found");
	}
}

export interface CreatePostgresHierarchyStoreOptions {
	readonly executor: ParameterizedSqlExecutor;
	/** The explicit control profile; there is no default and no search_path inference. */
	readonly profile: HierarchyControlProfile;
	/**
	 * The colocated policy store's explicit qualified identity (v3 §1): required, validated, never a
	 * default prefix or search-path resolution. Its header, full catalog and this profile's exact
	 * descriptor entries are checked before every enrollment, inventory batch and activation.
	 */
	readonly policyStore: QualifiedPolicyStoreConfig;
	/**
	 * The profile's first-party bootstrap integrity provider (supplement §1). Enrollment persists its
	 * digest after the in-transaction catalog/row proof; activation and inherited reads require it.
	 * Without it enrollment persists NULL (never servable) and activation/reads are `profile_mismatch`.
	 */
	readonly bootstrap?: PostgresBootstrapIntegrity;
	/** Physical descriptors for every enrolled type; activation verifies each against the registry. */
	readonly resources?: readonly PostgresResourceDescriptor[];
	readonly serializableRetry?: SerializableRetryOptions;
}

/**
 * Internal, dormant hierarchy store. Not exported from the package entry point: it has no
 * authorization of its own (R6 §3/§4 are not implemented), so it must not be reachable by tenant
 * actors. Tests and the future enabled C increment use it.
 */
export function createPostgresHierarchyStore(options: CreatePostgresHierarchyStoreOptions) {
	const tables = hierarchyControlTables(options.profile);
	// Explicit and validated: never a default prefix or a search-path resolution (v3 §1).
	const policyStore = requireQualifiedPolicyStoreConfig(options.policyStore);
	const descriptors = options.resources?.map((source) => {
		const resource = { ...source };
		if (Array.isArray(resource.table)) resource.table = [...resource.table];
		return {
			resourceType: resource.resourceType,
			sharingTablePrefix: resource.sharingTablePrefix,
			resourceTable: quoteIdentifier(resource.table),
			tenantColumn: quoteIdentifier(resource.tenantColumn),
			idColumn: quoteIdentifier(resource.idColumn),
			descriptorBinding: descriptorBinding(resource),
		};
	});
	const bootstrap = options.bootstrap;
	if (
		bootstrap !== undefined &&
		(!isPostgresBootstrapIntegrity(bootstrap) ||
			bootstrap.profileId !== tables.profileId ||
			bootstrap.policyStoreId !== canonicalPairId(policyStore.schema, policyStore.tablePrefix))
	)
		throw new TypeError("Hierarchy store bootstrap must be this profile's first-party provider");
	const requireBootstrap = (): PostgresBootstrapIntegrity => {
		if (bootstrap === undefined) throw new HierarchyUnavailableError("profile_mismatch");
		return bootstrap;
	};
	const executor = options.executor;
	// Codec v3: the store has no contexts. Its codec is the bound header's, or (unbound) the
	// unanimous registry decode; a bound codec is permanent, so it is remembered and later keys are
	// refused before any SQL. Every tenant key must ALREADY be canonical (never normalized here).
	let boundCodec: PostgresTenantCodec | undefined;
	// Rejects (never throws synchronously) before any SQL once the codec is known.
	const precheck = <T>(tenantId: unknown, work: () => Promise<T>): Promise<T> =>
		Promise.resolve().then(() => {
			if (boundCodec !== undefined) requireTenantKey(tenantId, boundCodec);
			return work();
		});
	const codecIn = async (
		tx: ParameterizedSqlExecutor,
		tenantId: unknown,
	): Promise<{ readonly codec: PostgresTenantCodec; readonly key: TenantKey }> => {
		const header = await readCodecHeader(tx, tables);
		const codec = header.state === "bound" ? header.codec : await resolveStoreCodec(tx, tables);
		if (header.state === "bound") boundCodec = codec;
		return { codec, key: requireTenantKey(tenantId, codec) };
	};
	const run = <T>(
		tenantId: string,
		work: (session: HierarchyStoreSession, tx: ParameterizedSqlExecutor) => Promise<T>,
	): Promise<T> =>
		precheck(tenantId, () =>
			mapSerialization(() =>
				withSerializableRetry(
					executor,
					async (tx) =>
						work(postgresHierarchySession(tx, tables, (await codecIn(tx, tenantId)).codec), tx),
					options.serializableRetry,
				),
			),
		);
	// C0-3: the store helpers' pre-walk proof (no compiled runtime here): the current qualified
	// identity through the lock-free snapshot provider (no G/T lock), the admission receipt pair, and
	// the caller's graph against the ACTIVE stored policy's graph. Stale ⇒ policy_incompatible.
	const policyAuthority = getPostgresPolicyAuthority(
		createPostgresPolicyStore({
			executor,
			schema: policyStore.schema,
			tablePrefix: policyStore.tablePrefix,
		}),
	);
	const storeBeforeWalk =
		(tx: ParameterizedSqlExecutor, graph: HierarchyTypeGraph) =>
		async (admission: HierarchyAdmissionRow): Promise<void> => {
			const identity = requireTenantPolicyIdentity(
				await postgresQualifiedPolicyProvider(
					tx,
					tables,
					policyStore,
					"snapshot",
				).readTenantIdentity({ tenantId: admission.tenantId, controlProfileId: tables.profileId }),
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
			let enrolledCodec: PostgresTenantCodec | undefined;
			const remember = (result: HierarchyEnrollmentResult) => {
				// Committed: an admission exists, so the header is bound (deferred guard) — permanently.
				boundCodec ??= enrolledCodec;
				return result;
			};
			return precheck(input?.tenantId, () =>
				mapSerialization(() =>
					withSerializableRetry(
						executor,
						async (tx) => {
							enrolledCodec = undefined;
							// Before the first snapshot: SHARE on the registry conflicts with a migration's
							// adoption (SHARE ROW EXCLUSIVE), so a family cannot be registered between this
							// check and the admission row it guards (persistence #4). Held to commit: the
							// registry codec proof at the header CAS relies on it.
							await tx.query(
								`LOCK TABLE ${quoteIdentifier(tables.descriptorProfile)} IN SHARE MODE`,
							);
							// Codec before B: bound header, or the unanimous registry (mixed ⇒ refused, no
							// effect); the tenant must already be its canonical key.
							const { codec, key } = await codecIn(tx, input.tenantId);
							enrolledCodec = codec;
							// Fixed precondition before any B lock: every enrolled type has a descriptor
							// registered in THIS profile's immutable registry (one authority per tenant).
							const registered = await postgresActivationSession(
								tx,
								tables,
							).listRegisteredRelations();
							if (registered === "malformed") throw new HierarchyUnavailableError("corrupt");
							const types = new Set(registered.map((relation) => relation.resourceType));
							for (const type of input.enrolledTypes)
								if (!types.has(type)) throw new HierarchyUnavailableError("profile_unbound");
							// B X, A, H, then the qualified catalog/descriptor validation at G S / T S and
							// the issuer binding, all before commit (v3 §5 row 3). A refusal rolls back A/H.
							const enrolled = await enrollHierarchyTenant(
								postgresHierarchySession(tx, tables, codec),
								graph,
								input,
								{
									controlProfileId: tables.profileId,
									provider: postgresQualifiedPolicyProvider(tx, tables, policyStore, "locking"),
									// T0 → B → A → H → header CAS → R → G → T.
									bindTenantCodec: async (tenantId) => {
										if (tenantId !== key) throw noncanonicalTenantKey();
										await bindCodecHeader(tx, tables, codec, key);
									},
									...(bootstrap === undefined
										? {}
										: {
												bootstrap: {
													descriptorDigest: bootstrap.descriptorDigest,
													resourceType: bootstrap.resourceType,
													async lockAndProve(authority) {
														const row = await lockPostgresBootstrapRow(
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
							await alignEnrolledGraphProtocol(tx, tables, key, bootstrap?.descriptorDigest);
							return enrolled;
						},
						options.serializableRetry,
					),
				).then(remember),
			);
		},
		/**
		 * One structural command in its own transaction. A corruption finding rolls the command back,
		 * then a separate transaction confirms it (R6 §7); the command always answers unavailable.
		 */
		async structure(
			graph: HierarchyTypeGraph,
			tenantId: string,
			expectation: HierarchyAdmissionExpectation,
			command: HierarchyStructureCommand,
		): Promise<Exclude<HierarchyStructureResult, { status: "corrupt" }>> {
			try {
				return await run(tenantId, async (session, tx) => {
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
				await run(tenantId, (session, tx) =>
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
			return run(tenantId, (session, tx) =>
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
		/** One bounded, resumable IN-7 inventory batch in its own SERIALIZABLE transaction. */
		inventoryBatch(input: ActivationInput, batchSize?: number): Promise<InventoryBatchResult> {
			return precheck(input?.tenantId, () =>
				mapSerialization(() =>
					withSerializableRetry(
						executor,
						async (tx) =>
							runInventoryBatch(
								postgresActivationSession(tx, tables, (await codecIn(tx, input.tenantId)).codec),
								input,
								postgresQualifiedPolicyProvider(tx, tables, policyStore, "locking"),
								batchSize,
							),
						options.serializableRetry,
					),
				),
			);
		},
		/**
		 * One inherited read at one read point (R6 read row): no writer locks; the qualified identity
		 * in lock-free `"snapshot"` mode; the runtime identity must equal it (compiled-runtime issuer).
		 */
		readInherited(input: Omit<InheritedReadInput, "bootstrap">): Promise<InheritedRead> {
			return precheck(input?.tenantId, () =>
				mapSerialization(() =>
					withSerializableRetry(
						executor,
						async (tx) =>
							readInheritedResource(
								postgresInheritedReadSession(tx, tables, (await codecIn(tx, input.tenantId)).codec),
								postgresQualifiedPolicyProvider(tx, tables, policyStore, "snapshot"),
								// The store's own bound provider, never a caller-supplied one.
								{ ...input, bootstrap: postgresBootstrapSnapshot(requireBootstrap(), tx) },
							),
						options.serializableRetry,
					),
				),
			);
		},
		/** The fenced IN-7 switch to `active`. */
		activate(input: ActivationInput): Promise<ActivationResult> {
			return precheck(input?.tenantId, () =>
				mapSerialization(() =>
					withSerializableRetry(
						executor,
						async (tx) => {
							const provider = requireBootstrap();
							const { codec } = await codecIn(tx, input.tenantId);
							// The engine proves the actual bootstrap row at R (catalog proof + FOR SHARE +
							// identity/incarnation) before G/T; the digest is compared with A afterwards.
							return activateHierarchyTenant(
								postgresActivationSession(tx, tables, codec, descriptors),
								input,
								postgresQualifiedPolicyProvider(tx, tables, policyStore, "locking"),
								{
									descriptorDigest: provider.descriptorDigest,
									async lockAndProve(authority) {
										const row = await lockPostgresBootstrapRow(
											provider,
											tx,
											input.tenantId,
											authority,
										);
										if (!row || row.incarnation !== authority.incarnation)
											throw new HierarchyUnavailableError("corrupt");
									},
								},
							);
						},
						options.serializableRetry,
					),
				),
			);
		},
	});
}

/**
 * The R6 read session (no writer locks): admission without lock, the stored chain by one recursive
 * statement, chain-scope memberships from each scope type's registered family (raw rows, expired
 * included), the target's owner, and the transaction instant — all at the caller's read point.
 * Its only state is the decoded family registry, so one session may serve every target of one batch
 * attempt. Never keep it beyond that attempt.
 */
export function postgresInheritedReadSession(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	codec?: PostgresTenantCodec,
): InheritedReadSession {
	const session = plainInheritedReadSession(transaction, tables);
	return codec === undefined
		? session
		: guardTenantKeys(session, codec, {
				readAdmission: firstArg,
				hierarchyRowHealthy: firstArg,
				readChain: firstArg,
				readScopeMemberships: firstArg,
				readOwner: firstArg,
				readPrincipalGenerations: firstArg,
			});
}

function plainInheritedReadSession(
	transaction: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
): InheritedReadSession {
	const base = plainHierarchySession(transaction, tables);
	const link = quoteIdentifier(tables.link);
	const registry = quoteIdentifier(tables.descriptorProfile);
	let families: ReadonlyMap<string, { prefix: string; schema: string } | "ambiguous"> | undefined;
	const family = async (type: string) => {
		if (!families) {
			// Published only when complete: a failed query or a corrupt row leaves nothing cached.
			const decoded = new Map<string, { prefix: string; schema: string } | "ambiguous">();
			const rows = await transaction.query<SqlRow>(
				`SELECT sharing_table_prefix, resource_type, sharing_schema FROM ${registry} WHERE profile_id = $1`,
				[tables.profileId],
			);
			for (const row of rows.rows) {
				const resourceType = asString(row.resource_type);
				const prefix = asString(row.sharing_table_prefix);
				const schema = asString(row.sharing_schema);
				if (!resourceType || !prefix || !schema) throw new HierarchyUnavailableError("corrupt");
				decoded.set(resourceType, decoded.has(resourceType) ? "ambiguous" : { prefix, schema });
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
				`SELECT revision::text AS revision FROM ${quoteIdentifier(tables.hierarchyTenant)} WHERE tenant_id = $1`,
				[tenantId],
			);
			const revision = result.rows[0]?.revision;
			return (
				result.rows.length === 1 &&
				typeof revision === "string" &&
				/^(0|[1-9][0-9]{0,18})$/.test(revision)
			);
		},
		async readChain(tenantId: string, target: HierarchyRef, limit: number) {
			const result = await transaction.query<SqlRow>(
				`WITH RECURSIVE chain (depth, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision) AS (
  SELECT 0, resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision
  FROM ${link} WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3
  UNION ALL
  SELECT chain.depth + 1, l.resource_type, l.resource_id, l.parent_type, l.parent_id, l.subtree_height, l.link_revision
  FROM chain JOIN ${link} l ON l.tenant_id = $1 AND l.resource_type = chain.parent_type AND l.resource_id = chain.parent_id
  WHERE chain.depth + 1 < $4
)
SELECT resource_type, resource_id, parent_type, parent_id, subtree_height, link_revision::text AS link_revision
FROM chain ORDER BY depth`,
				[tenantId, target.type, target.id, limit],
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
				const found = await family(type);
				if (!found) return "unregistered" as const;
				const member = quoteIdentifier([found.schema, `${found.prefix}_rolebook_member`]);
				// The read point's declared instant is transaction_timestamp() truncated to milliseconds
				// (`readInstant`); expiries are judged in milliseconds by the projection. A row whose
				// microsecond expiry is still live but falls in that same millisecond cannot be judged
				// at millisecond precision without dropping a live row: it is refused (precision, not
				// corruption), never rounded either way.
				const rows = await transaction.query<SqlRow>(
					`SELECT resource_id::text AS resource_id, subject_type, subject_id, role, expires_at,
  to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_witness,
  (expires_at IS NOT NULL
    AND expires_at > date_trunc('milliseconds', transaction_timestamp())
    AND date_trunc('milliseconds', expires_at) = date_trunc('milliseconds', transaction_timestamp())) AS precision_live_ambiguous
FROM ${member}
WHERE tenant_id = $1 AND resource_id::text IN (SELECT json_array_elements_text($2::text::json))${
						pairs === undefined
							? ""
							: `
  AND (subject_type, subject_id) IN (SELECT pair->>0, pair->>1 FROM json_array_elements($4::text::json) AS pair)`
					}
ORDER BY resource_id, subject_type, subject_id LIMIT $3`,
					pairs === undefined
						? [tenantId, JSON.stringify(ids), limit - memberships.length]
						: [tenantId, JSON.stringify(ids), limit - memberships.length, pairs],
				);
				for (const row of rows.rows) {
					const id = asString(row.resource_id);
					const subjectType = asString(row.subject_type);
					const subjectId = asString(row.subject_id);
					const role = asString(row.role);
					const expires = row.expires_at;
					if (!id || !subjectType || !subjectId || role === undefined)
						throw new HierarchyUnavailableError("corrupt");
					if (expires !== null && !(expires instanceof Date))
						throw new HierarchyUnavailableError("corrupt");
					const ambiguous = row.precision_live_ambiguous;
					const witness = row.expires_witness;
					if (
						typeof ambiguous !== "boolean" ||
						(expires === null
							? witness !== null || ambiguous
							: typeof witness !== "string" ||
								!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(witness) ||
								!Number.isFinite(expires.getTime()) ||
								`${witness.slice(0, 23)}Z` !== expires.toISOString())
					)
						throw new HierarchyUnavailableError("identity_unavailable");
					if (ambiguous) throw new HierarchyUnavailableError("identity_unavailable");
					memberships.push(
						Object.freeze({
							scope: Object.freeze({ type, id }),
							subject: Object.freeze({ type: subjectType, id: subjectId }),
							role,
							...(expires instanceof Date ? { expiresAt: expires } : {}),
							...(typeof witness === "string" &&
								Number(witness.slice(23, 26)) > 0 && {
									expiryRemainderMicros: Number(witness.slice(23, 26)),
								}),
						}),
					);
				}
			}
			return Object.freeze(memberships);
		},
		async readOwner(tenantId: string, target: HierarchyRef) {
			const found = await family(target.type);
			if (!found) return "malformed" as const;
			const owner = quoteIdentifier([found.schema, `${found.prefix}_rolebook_owner`]);
			const rows = await transaction.query<SqlRow>(
				`SELECT subject_type, subject_id FROM ${owner} WHERE tenant_id = $1 AND resource_id::text = $2`,
				[tenantId, target.id],
			);
			if (rows.rows.length > 1) return "malformed" as const;
			const row = rows.rows[0];
			if (!row) return undefined;
			const type = asString(row.subject_type);
			const id = asString(row.subject_id);
			return type && id ? Object.freeze({ type, id }) : ("malformed" as const);
		},
		async readSnapshotId() {
			const row = first(
				await transaction.query<SqlRow>("SELECT pg_current_snapshot()::text AS id"),
			);
			const id = asString(row?.id);
			if (!id) throw new HierarchyUnavailableError("corrupt");
			return id;
		},
		async readInstant() {
			const row = first(
				await transaction.query<SqlRow>(
					`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`,
				),
			);
			const at = asString(row?.at);
			if (!at) throw new HierarchyUnavailableError("corrupt");
			return at;
		},
		async readPrincipalGenerations(tenantId: string, principals: readonly ResourceRef[]) {
			const pairs = principals.map((principal) => [principal.type, principal.id]);
			const rows = await transaction.query<SqlRow>(
				`SELECT subject_type, subject_id, generation::text AS generation FROM ${quoteIdentifier(tables.principalGeneration)}
WHERE tenant_id = $1 AND (subject_type, subject_id) IN (SELECT pair->>0, pair->>1 FROM json_array_elements($2::text::json) AS pair)`,
				[tenantId, JSON.stringify(pairs)],
			);
			const found = new Map<string, string>();
			for (const row of rows.rows) {
				const generation = counter(row.generation);
				const key = JSON.stringify([asString(row.subject_type), asString(row.subject_id)]);
				if (generation === undefined || found.has(key))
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
	});
}

/** A serialization failure that outlived the bounded retries is unavailable, never a denial. */
async function mapSerialization<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (isHierarchyUnavailableError(error)) throw error;
		if (isRetryableSerializationError(error))
			throw new HierarchyUnavailableError("serialization_conflict", { cause: error });
		throw error;
	}
}

export async function lockPrincipalGenerations(
	tx: ParameterizedSqlExecutor,
	tables: HierarchyControlTableNames,
	tenantId: string,
	principals: readonly ResourceRef[],
) {
	const table = quoteIdentifier(tables.principalGeneration);
	const sorted = [...principals].sort((a, b) => {
		const left = JSON.stringify([a.type, a.id]);
		const right = JSON.stringify([b.type, b.id]);
		return left < right ? -1 : left > right ? 1 : 0;
	});
	for (const principal of sorted) {
		await tx.query(
			`INSERT INTO ${table} (tenant_id, subject_type, subject_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
			[tenantId, principal.type, principal.id],
		);
		await tx.query(
			`SELECT generation FROM ${table} WHERE tenant_id = $1 AND subject_type = $2 AND subject_id = $3 FOR SHARE`,
			[tenantId, principal.type, principal.id],
		);
	}
}
