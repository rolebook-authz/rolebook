import { definePolicy } from "@rolebook/core";
/**
 * Qualified policy identity and HW-8 catalog for PostgreSQL (design hierarchy-qualified-policy-
 * identity v3).
 *
 * - The policy migrations create a permanent, policy-owned header (immutable protocol version and
 *   `policyStoreId`, monotonic `catalogGeneration`) and an append-only catalog of hierarchy
 *   descriptors beside the six policy relations. Zero catalog rows is the verified flat state.
 * - Every checked transaction captures the policy family ONCE: eight ordinary, permanent relations
 *   in one namespace OID, and a header whose `policyStoreId` equals the identity derived from that
 *   namespace. All later statements use only the captured qualified names.
 * - Registration (READ COMMITTED migration step): registry T0 SHARE ROW EXCLUSIVE in canonical
 *   profile order, a real G self-UPDATE, full-catalog validation and append, then a separate fresh
 *   statement that refuses if any cataloged profile has an admission row.
 * - The qualified provider (enrollment, inventory, activation, fences) and the HW-8 publisher
 *   compare every catalog entry field-for-field with its registry/binding/OID sources.
 *
 * Every identity, header or catalog refusal is `policy_profile_mismatch`.
 */
import {
	canonicalPairId,
	decodeStoreId,
	HierarchyUnavailableError,
	hierarchyRootAllowed,
	hierarchyTypeGraph,
	MAX_POLICY_CATALOG_ENTRIES,
	NO_ACTIVE_POLICY_DIGEST,
	POLICY_CATALOG_PROTOCOL_VERSION,
	type PolicyCatalog,
	type PolicyCatalogDescriptor,
	type QualifiedPolicyIdentityProvider,
	type QualifiedTenantPolicyIdentity,
	requireProfileCatalogMatch,
	validatePolicyCatalog,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	type HierarchyControlProfile,
	type HierarchyControlTableNames,
	hierarchyControlTables,
} from "./hierarchy-profile.js";
import { asString, first } from "./rows.js";
import {
	assertIdentifierPart,
	existingTableShapeSql,
	quoteIdentifier,
	type ResourceSharingMigration,
} from "./schema.js";
import type { ParameterizedSqlExecutor, SqlRow } from "./sql.js";

const COUNTER = /^(0|[1-9][0-9]*)$/;
const COUNTER_LIMIT = "9223372036854775807";
const SHARING_BINDING_TABLE = "rolebook_sharing_descriptor_binding";
/** Default HW-8 link-row budget per published type; exhaustion refuses the publication. */
export const HW8_DEFAULT_ROW_BUDGET = 100_000;

/** The eight relations of one policy family, unqualified. */
export interface PolicyFamilyNames {
	readonly version: string;
	readonly active: string;
	readonly activation: string;
	readonly tenantRole: string;
	readonly tenantRoleRevision: string;
	readonly audit: string;
	readonly header: string;
	readonly catalog: string;
}

const FAMILY_KEYS = [
	"version",
	"active",
	"activation",
	"tenantRole",
	"tenantRoleRevision",
	"audit",
	"header",
	"catalog",
] as const;

/**
 * Every table a policy store with `tablePrefix` needs, unqualified: the six `policyStoreTables()`
 * names, then the header and the hierarchy catalog. The store and the policy fence refuse unless
 * all of them exist in one schema.
 */
export function policyStoreFamilyTables(tablePrefix = "rolebook"): readonly string[] {
	const names = policyFamilyNames(tablePrefix);
	return Object.freeze(FAMILY_KEYS.map((key) => names[key]));
}

export function policyFamilyNames(tablePrefix: string): PolicyFamilyNames {
	assertIdentifierPart(tablePrefix);
	const names: PolicyFamilyNames = {
		version: `${tablePrefix}_policy_version`,
		active: `${tablePrefix}_policy_active`,
		activation: `${tablePrefix}_policy_activation`,
		tenantRole: `${tablePrefix}_tenant_role`,
		tenantRoleRevision: `${tablePrefix}_tenant_role_revision`,
		audit: `${tablePrefix}_policy_audit`,
		header: `${tablePrefix}_policy_header`,
		catalog: `${tablePrefix}_policy_catalog`,
	};
	for (const name of Object.values(names)) assertIdentifierPart(name);
	for (const suffix of ["_guard", "_refuse_delete", "_refuse_truncate", "_refuse_change"]) {
		assertIdentifierPart(`${names.header}${suffix}`);
		assertIdentifierPart(`${names.catalog}${suffix}`);
	}
	return Object.freeze(names);
}

function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function mismatch(cause?: unknown): never {
	throw new HierarchyUnavailableError(
		"policy_profile_mismatch",
		cause === undefined ? undefined : { cause },
	);
}

/** SQL text of the canonical `[a, b, ...]` JSON array, matching `JSON.stringify` for text values. */
function sqlJsonArray(expressions: readonly string[]): string {
	return `'[' || ${expressions.map((expression) => `to_json((${expression})::text)::text`).join(" || ',' || ")} || ']'`;
}

/**
 * The header and catalog migration step (part of `createPolicyStoreMigrations`). Qualified by
 * `schema` exactly when the other policy relations are, so they are created in the same namespace.
 * Triggers are created only when missing (a rerun takes no table lock beyond the shape checks).
 */
export function policyCatalogMigrationSql(tablePrefix: string, schema?: string): string {
	const names = policyFamilyNames(tablePrefix);
	const rel = (name: string) => (schema === undefined ? name : [schema, name]);
	const header = quoteIdentifier(rel(names.header));
	const catalog = quoteIdentifier(rel(names.catalog));
	const headerGuard = quoteIdentifier(rel(`${names.header}_guard`));
	const catalogGuard = quoteIdentifier(rel(`${names.catalog}_guard`));
	const refuse = quoteIdentifier(rel(`${names.catalog}_refuse_change`));
	const trigger = (
		relation: string,
		name: string,
		timing: string,
		level: string,
		fn: string,
	) => `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass(${literal(relation)}) AND tgname = ${literal(name)} AND NOT tgisinternal
  ) THEN
    EXECUTE ${literal(`CREATE TRIGGER ${quoteIdentifier(name)} ${timing} ON ${relation} ${level} EXECUTE FUNCTION ${fn}()`)};
  END IF;
END
$$;`;
	const derivedId = sqlJsonArray([
		"TG_TABLE_SCHEMA",
		`left(TG_TABLE_NAME, -${"_policy_header".length})`,
	]);
	const descriptor = sqlJsonArray([
		"NEW.sharing_table_prefix",
		"NEW.resource_type",
		"NEW.descriptor_binding",
		"NEW.resource_schema",
		"NEW.sharing_schema",
		"NEW.control_profile_id",
	]);
	return `CREATE TABLE IF NOT EXISTS ${header} (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  protocol_version integer NOT NULL CHECK (protocol_version = ${POLICY_CATALOG_PROTOCOL_VERSION}),
  policy_store_id text NOT NULL CHECK (char_length(policy_store_id) BETWEEN 7 AND 1024),
  catalog_generation bigint NOT NULL CHECK (catalog_generation >= 0)
);
CREATE TABLE IF NOT EXISTS ${catalog} (
  entry_index integer PRIMARY KEY CHECK (entry_index BETWEEN 1 AND ${MAX_POLICY_CATALOG_ENTRIES}),
  sharing_table_prefix text NOT NULL,
  resource_type text NOT NULL,
  descriptor_binding text NOT NULL,
  resource_schema text NOT NULL,
  sharing_schema text NOT NULL,
  control_profile_id text NOT NULL,
  descriptor text NOT NULL,
  catalog_generation bigint NOT NULL CHECK (catalog_generation > 0),
  UNIQUE (sharing_schema, sharing_table_prefix)
);
REVOKE ALL ON ${header} FROM PUBLIC;
REVOKE ALL ON ${catalog} FROM PUBLIC;
CREATE OR REPLACE FUNCTION ${headerGuard}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'rolebook policy header is permanent' USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.policy_store_id IS DISTINCT FROM (${derivedId}) OR NEW.catalog_generation <> 0 THEN
      RAISE EXCEPTION 'rolebook policy header must name its own qualified store' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.singleton IS DISTINCT FROM OLD.singleton
    OR NEW.protocol_version IS DISTINCT FROM OLD.protocol_version
    OR NEW.policy_store_id IS DISTINCT FROM OLD.policy_store_id
    OR NEW.catalog_generation IS DISTINCT FROM OLD.catalog_generation + 1 THEN
    RAISE EXCEPTION 'rolebook policy header is immutable except a catalog generation step' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rolebook policy catalog rows are append-only' USING ERRCODE = 'restrict_violation';
END;
$$;
CREATE OR REPLACE FUNCTION ${catalogGuard}() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE entries bigint;
DECLARE header_generation bigint;
BEGIN
  IF NEW.descriptor IS DISTINCT FROM (${descriptor}) THEN
    RAISE EXCEPTION 'rolebook policy catalog descriptor is not canonical' USING ERRCODE = 'check_violation';
  END IF;
  EXECUTE format('SELECT count(*) FROM %I.%I', TG_TABLE_SCHEMA, TG_TABLE_NAME) INTO entries;
  EXECUTE format('SELECT catalog_generation FROM %I.%I', TG_TABLE_SCHEMA,
    left(TG_TABLE_NAME, -${"_policy_catalog".length}) || '_policy_header') INTO header_generation;
  IF entries >= ${MAX_POLICY_CATALOG_ENTRIES} OR NEW.entry_index <> entries + 1
    OR header_generation IS NULL OR NEW.catalog_generation <> header_generation + 1 THEN
    RAISE EXCEPTION 'rolebook policy catalog append is out of order or over capacity' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
${trigger(header, `${names.header}_guard`, "BEFORE INSERT OR UPDATE OR DELETE", "FOR EACH ROW", headerGuard)}
${trigger(header, `${names.header}_refuse_truncate`, "BEFORE TRUNCATE", "FOR EACH STATEMENT", headerGuard)}
${trigger(catalog, `${names.catalog}_guard`, "BEFORE INSERT", "FOR EACH ROW", catalogGuard)}
${trigger(catalog, `${names.catalog}_refuse_change`, "BEFORE UPDATE OR DELETE", "FOR EACH ROW", refuse)}
${trigger(catalog, `${names.catalog}_refuse_truncate`, "BEFORE TRUNCATE", "FOR EACH STATEMENT", refuse)}
INSERT INTO ${header} (singleton, protocol_version, policy_store_id, catalog_generation)
SELECT true, ${POLICY_CATALOG_PROTOCOL_VERSION}, ${sqlJsonArray(["n.nspname", literal(tablePrefix)])}, 0
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.oid = to_regclass(${literal(header)})
ON CONFLICT (singleton) DO NOTHING;
${existingTableShapeSql(
	rel(names.header),
	[
		["singleton", "boolean", true],
		["protocol_version", "integer", true],
		["policy_store_id", "text", true],
		["catalog_generation", "bigint", true],
	],
	["singleton"],
	[],
	undefined,
	false,
)}
${existingTableShapeSql(
	rel(names.catalog),
	[
		["entry_index", "integer", true],
		["sharing_table_prefix", "text", true],
		["resource_type", "text", true],
		["descriptor_binding", "text", true],
		["resource_schema", "text", true],
		["sharing_schema", "text", true],
		["control_profile_id", "text", true],
		["descriptor", "text", true],
		["catalog_generation", "bigint", true],
	],
	["entry_index"],
	[],
	undefined,
	false,
)}`;
}

/**
 * The single, atomic policy rollback step: its FIRST statement refuses while the catalog holds any
 * entry (issuer/counter reuse), and only then are header, catalog and the six relations dropped, in
 * one implicit transaction.
 */
export function policyRollbackSql(tablePrefix: string, schema?: string): string {
	const names = policyFamilyNames(tablePrefix);
	const q = (name: string) => quoteIdentifier(schema === undefined ? name : [schema, name]);
	const catalog = q(names.catalog);
	return `DO $$
BEGIN
  IF to_regclass(${literal(catalog)}) IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM ${catalog}) THEN
      RAISE EXCEPTION 'rolebook policy store rollback refused: the hierarchy policy catalog is not empty'
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  END IF;
END
$$;
DROP TABLE IF EXISTS ${catalog};
DROP TABLE IF EXISTS ${q(names.header)};
DROP FUNCTION IF EXISTS ${q(`${names.catalog}_guard`)}();
DROP FUNCTION IF EXISTS ${q(`${names.catalog}_refuse_change`)}();
DROP FUNCTION IF EXISTS ${q(`${names.header}_guard`)}();
DROP TABLE IF EXISTS ${q(names.audit)};
DROP TABLE IF EXISTS ${q(names.tenantRole)};
DROP TABLE IF EXISTS ${q(names.tenantRoleRevision)};
DROP TABLE IF EXISTS ${q(names.activation)};
DROP TABLE IF EXISTS ${q(names.active)};
DROP TABLE IF EXISTS ${q(names.version)};`;
}

/** The policy family captured in one checked transaction; every name is schema-qualified. */
export interface CapturedPolicyStore {
	readonly policyStoreId: string;
	readonly schema: string;
	readonly prefix: string;
	/** Quoted, schema-qualified relation names. */
	readonly q: PolicyFamilyNames;
	readonly catalogGeneration: string;
	/** OID of the header's owning role: the trusted runtime/migration role of this store. */
	readonly ownerOid: string;
}

/**
 * Resolve-and-capture (v3 §2). With `schema` the names are qualified by it (no search path); without
 * it they resolve through the session search path ONCE, as the legacy-shaped public store does.
 * Temp shadows, views, other relation kinds, mixed namespaces, a missing or foreign header, or a
 * header whose id is not this namespace's refuse before any policy read.
 */
export async function capturePostgresPolicyStore(
	tx: ParameterizedSqlExecutor,
	tablePrefix: string,
	schema?: string,
): Promise<CapturedPolicyStore> {
	const names = policyFamilyNames(tablePrefix);
	if (schema !== undefined) assertIdentifierPart(schema);
	const references = FAMILY_KEYS.map((key) =>
		schema === undefined ? quoteIdentifier(names[key]) : quoteIdentifier([schema, names[key]]),
	);
	const resolved = await tx.query<SqlRow>(
		`SELECT r.ord::int AS ord, c.relkind::text AS relkind, c.relpersistence::text AS persistence,
  c.relnamespace::text AS namespace_oid, n.nspname AS namespace, c.relowner::text AS owner_oid
FROM json_array_elements_text($1::text::json) WITH ORDINALITY AS r(name, ord)
LEFT JOIN pg_catalog.pg_class c ON c.oid = to_regclass(r.name)
LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
ORDER BY r.ord`,
		[JSON.stringify(references)],
	);
	if (resolved.rows.length !== FAMILY_KEYS.length) mismatch();
	const namespaceOid = asString(resolved.rows[0]?.namespace_oid);
	const namespace = asString(resolved.rows[0]?.namespace);
	const headerOwner = asString(resolved.rows[6]?.owner_oid);
	if (!namespaceOid || !namespace || !headerOwner) mismatch();
	for (const row of resolved.rows) {
		if (
			row.relkind !== "r" ||
			row.persistence !== "p" ||
			asString(row.namespace_oid) !== namespaceOid ||
			asString(row.namespace) !== namespace
		)
			mismatch();
	}
	if (schema !== undefined && namespace !== schema) mismatch();
	const q = Object.freeze(
		Object.fromEntries(
			FAMILY_KEYS.map((key) => [key, quoteIdentifier([namespace, names[key]])]),
		) as unknown as PolicyFamilyNames,
	);
	const policyStoreId = canonicalPairId(namespace, tablePrefix);
	const header = await tx.query<SqlRow>(
		`SELECT protocol_version, policy_store_id, catalog_generation::text AS catalog_generation FROM ${q.header}`,
	);
	const row = first(header);
	if (
		header.rows.length !== 1 ||
		row?.protocol_version !== POLICY_CATALOG_PROTOCOL_VERSION ||
		asString(row.policy_store_id) !== policyStoreId ||
		!COUNTER.test(asString(row.catalog_generation) ?? "")
	)
		mismatch();
	return Object.freeze({
		policyStoreId,
		schema: namespace,
		prefix: tablePrefix,
		q,
		catalogGeneration: asString(row.catalog_generation) as string,
		ownerOid: headerOwner,
	});
}

/** The whole catalog, validated (never truncated or sampled); cell columns must equal the array. */
export async function loadPostgresPolicyCatalog(
	tx: ParameterizedSqlExecutor,
	captured: CapturedPolicyStore,
): Promise<PolicyCatalog> {
	const result = await tx.query<SqlRow>(
		`SELECT entry_index, descriptor, sharing_table_prefix, resource_type, descriptor_binding, resource_schema,
  sharing_schema, control_profile_id
FROM ${captured.q.catalog} ORDER BY entry_index LIMIT ${MAX_POLICY_CATALOG_ENTRIES + 1}`,
	);
	const catalog = validatePolicyCatalog(
		result.rows.map((row) => ({
			entryIndex: typeof row.entry_index === "number" ? row.entry_index : Number.NaN,
			descriptor: asString(row.descriptor) ?? "",
		})),
	);
	for (const [index, row] of result.rows.entries()) {
		const entry = catalog.entries[index];
		if (
			!entry ||
			row.sharing_table_prefix !== entry.sharingTablePrefix ||
			row.resource_type !== entry.resourceType ||
			row.descriptor_binding !== entry.descriptorBinding ||
			row.resource_schema !== entry.resourceSchema ||
			row.sharing_schema !== entry.sharingSchema ||
			row.control_profile_id !== entry.controlProfileId
		)
			mismatch();
	}
	return catalog;
}

type RelationCheck = { readonly name: string; readonly schema: string };

/** Ordinary permanent relations in exactly `schema`, owned by `ownerOid`; one bounded query. */
async function resolveRelations(
	tx: ParameterizedSqlExecutor,
	relations: readonly RelationCheck[],
	ownerOid: string,
): Promise<
	ReadonlyMap<string, { readonly oid: string; readonly referencedSchemas: readonly string[] }>
> {
	const references = relations.map(({ schema, name }) => quoteIdentifier([schema, name]));
	const result = await tx.query<SqlRow>(
		`SELECT r.ord::int AS ord, c.oid::text AS oid, c.relkind::text AS relkind, c.relpersistence::text AS persistence,
  n.nspname AS namespace, c.relowner::text AS owner_oid,
  ARRAY(SELECT DISTINCT rn.nspname::text FROM pg_catalog.pg_constraint k
    JOIN pg_catalog.pg_class rc ON rc.oid = k.confrelid
    JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
    WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.confrelid <> c.oid ORDER BY 1) AS referenced
FROM json_array_elements_text($1::text::json) WITH ORDINALITY AS r(name, ord)
LEFT JOIN pg_catalog.pg_class c ON c.oid = to_regclass(r.name)
LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
ORDER BY r.ord`,
		[JSON.stringify(references)],
	);
	if (result.rows.length !== relations.length) mismatch();
	const resolved = new Map<string, { oid: string; referencedSchemas: readonly string[] }>();
	for (const [index, row] of result.rows.entries()) {
		const expected = relations[index];
		const oid = asString(row.oid);
		if (
			!expected ||
			!oid ||
			row.relkind !== "r" ||
			row.persistence !== "p" ||
			row.namespace !== expected.schema ||
			asString(row.owner_oid) !== ownerOid ||
			!Array.isArray(row.referenced)
		)
			mismatch();
		resolved.set(`${expected.schema}.${expected.name}`, {
			oid,
			referencedSchemas: (row.referenced as unknown[]).map((value) => String(value)),
		});
	}
	return resolved;
}

function controlRelations(control: HierarchyControlTableNames): RelationCheck[] {
	const schema = control.profile.schema;
	return [
		control.names.descriptorProfile,
		control.names.policyIssuer,
		control.names.admission,
		control.names.link,
		control.names.tenantKeyCodec,
		control.names.controlReceipt,
		control.names.verifierProgress,
		control.names.groupGraph,
		control.names.groupNode,
		control.names.groupEdge,
		control.names.groupRepair,
	].map((name) => ({ schema, name }));
}

/**
 * The profile's registry resolved against its sources (v3 §3 table): registry row, the family's own
 * binding row (descriptor identity and persisted control profile), the sharing relations in
 * `sharingSchema` and the resource relation the owner table references in `resourceSchema`. Also
 * requires the profile's issuer binding to name `policyStoreId`.
 */
export async function resolvePostgresProfileRegistry(
	tx: ParameterizedSqlExecutor,
	control: HierarchyControlTableNames,
	captured: CapturedPolicyStore,
): Promise<readonly PolicyCatalogDescriptor[]> {
	await resolveRelations(tx, controlRelations(control), captured.ownerOid);
	const issuer = await tx.query<SqlRow>(
		`SELECT control_profile_id, policy_store_id FROM ${quoteIdentifier(control.policyIssuer)}`,
	);
	if (
		issuer.rows.length !== 1 ||
		issuer.rows[0]?.control_profile_id !== control.profileId ||
		issuer.rows[0]?.policy_store_id !== captured.policyStoreId
	)
		mismatch();
	const registry = await tx.query<SqlRow>(
		`SELECT sharing_table_prefix, resource_type, descriptor_binding, resource_schema, sharing_schema, profile_id
FROM ${quoteIdentifier(control.descriptorProfile)} ORDER BY sharing_table_prefix LIMIT ${MAX_POLICY_CATALOG_ENTRIES + 1}`,
	);
	if (registry.rows.length === 0 || registry.rows.length > MAX_POLICY_CATALOG_ENTRIES) mismatch();
	const descriptors: PolicyCatalogDescriptor[] = [];
	const checks: RelationCheck[] = [];
	const bySchema = new Map<string, string[]>();
	for (const row of registry.rows) {
		const descriptor = {
			sharingTablePrefix: asString(row.sharing_table_prefix) ?? "",
			resourceType: asString(row.resource_type) ?? "",
			descriptorBinding: asString(row.descriptor_binding) ?? "",
			resourceSchema: asString(row.resource_schema) ?? "",
			sharingSchema: asString(row.sharing_schema) ?? "",
			controlProfileId: asString(row.profile_id) ?? "",
		};
		if (descriptor.controlProfileId !== control.profileId) mismatch();
		try {
			assertIdentifierPart(descriptor.sharingTablePrefix);
			assertIdentifierPart(descriptor.sharingSchema);
			assertIdentifierPart(descriptor.resourceSchema);
		} catch (error) {
			mismatch(error);
		}
		if (!descriptor.resourceType || !descriptor.descriptorBinding) mismatch();
		descriptors.push(Object.freeze(descriptor));
		for (const suffix of ["_rolebook_owner", "_rolebook_member"])
			checks.push({
				schema: descriptor.sharingSchema,
				name: `${descriptor.sharingTablePrefix}${suffix}`,
			});
		const prefixes = bySchema.get(descriptor.sharingSchema) ?? [];
		prefixes.push(descriptor.sharingTablePrefix);
		bySchema.set(descriptor.sharingSchema, prefixes);
	}
	for (const schema of bySchema.keys()) checks.push({ schema, name: SHARING_BINDING_TABLE });
	const relations = await resolveRelations(tx, checks, captured.ownerOid);
	for (const descriptor of descriptors) {
		const owner = relations.get(
			`${descriptor.sharingSchema}.${descriptor.sharingTablePrefix}_rolebook_owner`,
		);
		// The resource relation is the one the owner FK references, in the registered schema.
		if (
			!owner ||
			owner.referencedSchemas.length !== 1 ||
			owner.referencedSchemas[0] !== descriptor.resourceSchema
		)
			mismatch();
	}
	for (const [schema, prefixes] of bySchema) {
		const bound = await tx.query<SqlRow>(
			`SELECT sharing_table_prefix, descriptor_binding, hierarchy_control_profile_id
FROM ${quoteIdentifier([schema, SHARING_BINDING_TABLE])} WHERE sharing_table_prefix IN (SELECT json_array_elements_text($1::text::json))`,
			[JSON.stringify(prefixes)],
		);
		const rows = new Map(bound.rows.map((row) => [asString(row.sharing_table_prefix), row]));
		if (rows.size !== bound.rows.length) mismatch();
		for (const descriptor of descriptors.filter((entry) => entry.sharingSchema === schema)) {
			const row = rows.get(descriptor.sharingTablePrefix);
			if (
				!row ||
				row.descriptor_binding !== descriptor.descriptorBinding ||
				row.hierarchy_control_profile_id !== control.profileId
			)
				mismatch();
		}
	}
	return Object.freeze(descriptors);
}

function counter(value: unknown): string | undefined {
	const text = asString(value);
	return text !== undefined && COUNTER.test(text) ? text : undefined;
}

/** The explicit, validated qualified identity of the policy store a hierarchy store binds. */
export interface QualifiedPolicyStoreConfig {
	readonly schema: string;
	readonly tablePrefix: string;
}

export function requireQualifiedPolicyStoreConfig(value: unknown): QualifiedPolicyStoreConfig {
	if (value === null || typeof value !== "object")
		throw new TypeError("policyStore must be an explicit { schema, tablePrefix }");
	const { schema, tablePrefix } = value as { schema?: unknown; tablePrefix?: unknown };
	assertIdentifierPart(schema);
	policyFamilyNames(tablePrefix as string);
	return Object.freeze({ schema: schema as string, tablePrefix: tablePrefix as string });
}

/**
 * The qualified provider over one checked transaction (v3 §2, §4, §6): captures the explicitly
 * configured policy family, validates header and full catalog, resolves this profile's registry
 * against its sources and requires exact equality with its catalog entries, then reads G and T
 * through the captured names only.
 *
 * `mode` is REQUIRED (finding: R6 read-only reads):
 * - `"locking"`: writer/enrollment/lifecycle paths — G S and T S (`FOR SHARE`) in the caller's
 *   checked transaction, at the matrix G/T slots.
 * - `"snapshot"`: read-only inherited reads and committed-receipt lookups — the same captured,
 *   validated identity read lock-free at the caller's one snapshot/read point (no row locks, no
 *   separate transaction or probe).
 */
export type QualifiedPolicyReadMode = "locking" | "snapshot";

export function postgresQualifiedPolicyProvider(
	tx: ParameterizedSqlExecutor,
	control: HierarchyControlTableNames,
	policyStore: QualifiedPolicyStoreConfig,
	mode: QualifiedPolicyReadMode,
): QualifiedPolicyIdentityProvider {
	if (mode !== "locking" && mode !== "snapshot")
		throw new TypeError("Qualified policy read mode must be locking or snapshot");
	const lock = mode === "locking" ? " FOR SHARE" : "";
	return Object.freeze({
		status: "resolved" as const,
		async readTenantIdentity(input: {
			readonly tenantId: string;
			readonly controlProfileId: string;
		}): Promise<QualifiedTenantPolicyIdentity> {
			if (input.controlProfileId !== control.profileId) mismatch();
			const captured = await capturePostgresPolicyStore(
				tx,
				policyStore.tablePrefix,
				policyStore.schema,
			);
			const catalog = await loadPostgresPolicyCatalog(tx, captured);
			const registry = await resolvePostgresProfileRegistry(tx, control, captured);
			requireProfileCatalogMatch(catalog, control.profileId, registry);
			const pointer = first(
				await tx.query<SqlRow>(
					`SELECT generation::text AS generation, digest FROM ${captured.q.active} WHERE singleton${lock}`,
				),
			);
			const revision = first(
				await tx.query<SqlRow>(
					`SELECT revision::text AS revision FROM ${captured.q.tenantRoleRevision} WHERE tenant_id = $1${lock}`,
					[input.tenantId],
				),
			);
			const generation = counter(pointer?.generation);
			const tenantRolesRevision = revision === undefined ? "0" : counter(revision.revision);
			const digest = pointer?.digest === null ? NO_ACTIVE_POLICY_DIGEST : asString(pointer?.digest);
			if (generation === undefined || tenantRolesRevision === undefined || !digest)
				throw new HierarchyUnavailableError("policy_incompatible");
			return Object.freeze({
				policyStoreId: captured.policyStoreId,
				activeGeneration: generation,
				activeDigest: digest,
				catalogGeneration: captured.catalogGeneration,
				controlProfileId: control.profileId,
				tenantRolesRevision,
			});
		},
	});
}

/**
 * HW-8 (R6 §2, v3 §5 row 2, §6), inside the publisher's transaction after G X and before the pointer
 * UPDATE: the catalog loaded AFTER G X decides. Zero entries is the verified flat state (no probe).
 * Otherwise every cataloged profile is resolved and compared exactly, and every registered type's
 * stored hierarchy rows must stay valid under the incoming policy's parent/recursive settings, within
 * a finite row budget. Never takes A/H/R row locks or tenant metadata updates.
 */
export async function assertPostgresPublicationCompatible(
	tx: ParameterizedSqlExecutor,
	captured: CapturedPolicyStore,
	document: string,
	rowBudget = HW8_DEFAULT_ROW_BUDGET,
): Promise<void> {
	const catalog = await loadPostgresPolicyCatalog(tx, captured);
	if (catalog.entries.length === 0) return;
	let graph: ReturnType<typeof hierarchyTypeGraph>;
	try {
		graph = hierarchyTypeGraph(definePolicy(JSON.parse(document) as never).resources);
	} catch (error) {
		throw new HierarchyUnavailableError("policy_incompatible", { cause: error });
	}
	for (const [profileId, entries] of catalog.byProfile) {
		const decoded = decodeStoreId(profileId);
		if (decoded === undefined) mismatch();
		let control: HierarchyControlTableNames;
		try {
			control = hierarchyControlTables(decoded as HierarchyControlProfile);
		} catch (error) {
			mismatch(error);
		}
		const registry = await resolvePostgresProfileRegistry(tx, control, captured);
		requireProfileCatalogMatch(catalog, profileId, registry);
		const link = quoteIdentifier(control.link);
		for (const type of new Set(entries.map((entry) => entry.resourceType))) {
			const allowed: string[] = [];
			const parent = graph.declared(type) ? graph.parentOf(type) : undefined;
			if (parent !== undefined && graph.declared(parent)) allowed.push(parent);
			if (graph.declared(type) && graph.recursive(type)) allowed.push(type);
			const root = hierarchyRootAllowed(graph, type);
			const row = first(
				await tx.query<SqlRow>(
					`SELECT count(*)::text AS scanned,
  count(*) FILTER (WHERE (CASE WHEN parent_type IS NULL THEN $3::boolean
    ELSE parent_type IN (SELECT json_array_elements_text($4::text::json)) END) IS NOT TRUE)::text AS incompatible
FROM (SELECT parent_type FROM ${link} WHERE resource_type = $1 LIMIT $2) AS probe`,
					[type, rowBudget + 1, graph.declared(type) && root, JSON.stringify(allowed)],
				),
			);
			const scanned = Number(row?.scanned ?? Number.NaN);
			if (!Number.isSafeInteger(scanned)) mismatch();
			if (scanned > rowBudget) throw new HierarchyUnavailableError("budget_exhausted");
			if (row?.incompatible !== "0") throw new HierarchyUnavailableError("policy_incompatible");
		}
	}
}

/**
 * The registration/adoption migration step (v3 §5 row 1), one READ COMMITTED transaction:
 * 1. SHARE ROW EXCLUSIVE on every affected profile registry, canonical `controlProfileId` order;
 * 2. G X by a real self-assignment UPDATE (a new row version: a publisher's older SERIALIZABLE
 *    snapshot then fails instead of publishing past it);
 * 3. full catalog validation; each registry descriptor resolved against its sources; identical
 *    entries kept, conflicts refused, at most 256 entries (refused before writing entry 257);
 *    the issuer binding written once per profile; one header `catalogGeneration` step;
 * 4. a SEPARATE fresh statement snapshot-reads every cataloged profile's admission table (no lock)
 *    and refuses if any tenant is admitted. Never takes B/H/R, tenant/resource or admission locks.
 * The policy store is explicit `{ schema, tablePrefix }`: no search path or default.
 */
export function createPolicyCatalogRegistrationMigrations(input: {
	readonly policyStore: QualifiedPolicyStoreConfig;
	readonly profiles: readonly HierarchyControlProfile[];
}): readonly ResourceSharingMigration[] {
	const policyStore = requireQualifiedPolicyStoreConfig(input.policyStore);
	if (!Array.isArray(input.profiles) || input.profiles.length === 0)
		throw new TypeError("Policy catalog registration needs at least one control profile");
	const controls = [
		...new Map(
			input.profiles.map((profile) => {
				const tables = hierarchyControlTables(profile);
				return [tables.profileId, tables] as const;
			}),
		).values(),
	].sort((a, b) => (a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0));
	const names = policyFamilyNames(policyStore.tablePrefix);
	const q = (name: string) => quoteIdentifier([policyStore.schema, name]);
	const storeId = canonicalPairId(policyStore.schema, policyStore.tablePrefix);
	const descriptor = sqlJsonArray([
		"registered.sharing_table_prefix",
		"registered.resource_type",
		"registered.descriptor_binding",
		"registered.resource_schema",
		"registered.sharing_schema",
		"registered.profile_id",
	]);
	const perProfile = controls
		.map((control) => {
			const registry = quoteIdentifier(control.descriptorProfile);
			const issuer = quoteIdentifier(control.policyIssuer);
			const profileId = literal(control.profileId);
			return `  -- profile ${control.profileId}
  SELECT count(*) INTO registry_rows FROM ${registry};
  IF registry_rows = 0 THEN
    RAISE EXCEPTION 'rolebook policy catalog registration refused: profile % has no registered descriptor', ${profileId};
  END IF;
  SELECT policy_store_id INTO bound_store FROM ${issuer} WHERE control_profile_id = ${profileId};
  IF bound_store IS NOT NULL AND bound_store <> ${literal(storeId)} THEN
    RAISE EXCEPTION 'rolebook policy catalog registration refused: profile % is bound to another policy store', ${profileId};
  END IF;
  IF (SELECT count(*) FROM ${issuer}) > (CASE WHEN bound_store IS NULL THEN 0 ELSE 1 END) THEN
    RAISE EXCEPTION 'rolebook policy catalog registration refused: malformed issuer binding of profile %', ${profileId};
  END IF;
  FOR registered IN SELECT * FROM ${registry} ORDER BY sharing_table_prefix LOOP
    IF registered.profile_id <> ${profileId} THEN
      RAISE EXCEPTION 'rolebook policy catalog registration refused: registry row names another profile';
    END IF;
    -- Sources: the family's own binding row and the relation namespaces (OID resolution).
    owner_relation := to_regclass(format('%I.%I', registered.sharing_schema, registered.sharing_table_prefix || '_rolebook_owner'));
    binding_relation := to_regclass(format('%I.%I', registered.sharing_schema, ${literal(SHARING_BINDING_TABLE)}));
    IF owner_relation IS NULL OR binding_relation IS NULL
      OR (SELECT relpersistence FROM pg_catalog.pg_class WHERE oid = owner_relation) <> 'p'
      OR (SELECT count(DISTINCT rc.relnamespace) FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class rc ON rc.oid = k.confrelid
          WHERE k.conrelid = owner_relation AND k.contype = 'f' AND k.confrelid <> owner_relation) <> 1
      OR (SELECT rn.nspname FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class rc ON rc.oid = k.confrelid
          JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
          WHERE k.conrelid = owner_relation AND k.contype = 'f' AND k.confrelid <> owner_relation LIMIT 1) <> registered.resource_schema THEN
      RAISE EXCEPTION 'rolebook policy catalog registration refused: descriptor % does not resolve to its registered schemas', registered.sharing_table_prefix;
    END IF;
    EXECUTE format('SELECT descriptor_binding, hierarchy_control_profile_id FROM %s WHERE sharing_table_prefix = $1', binding_relation)
      INTO bound_binding, bound_profile USING registered.sharing_table_prefix;
    IF bound_binding IS DISTINCT FROM registered.descriptor_binding OR bound_profile IS DISTINCT FROM ${profileId} THEN
      RAISE EXCEPTION 'rolebook policy catalog registration refused: descriptor % disagrees with its binding row', registered.sharing_table_prefix;
    END IF;
    SELECT * INTO existing FROM ${q(names.catalog)}
      WHERE sharing_schema = registered.sharing_schema AND sharing_table_prefix = registered.sharing_table_prefix;
    IF FOUND THEN
      IF existing.resource_type <> registered.resource_type OR existing.descriptor_binding <> registered.descriptor_binding
        OR existing.resource_schema <> registered.resource_schema OR existing.control_profile_id <> registered.profile_id THEN
        RAISE EXCEPTION 'rolebook policy catalog registration refused: descriptor % conflicts with its catalog entry', registered.sharing_table_prefix;
      END IF;
    ELSE
      IF entries >= ${MAX_POLICY_CATALOG_ENTRIES} THEN
        RAISE EXCEPTION 'rolebook policy catalog registration refused: the catalog holds ${MAX_POLICY_CATALOG_ENTRIES} descriptors';
      END IF;
      entries := entries + 1;
      appended := true;
      INSERT INTO ${q(names.catalog)} (entry_index, sharing_table_prefix, resource_type, descriptor_binding, resource_schema,
        sharing_schema, control_profile_id, descriptor, catalog_generation)
      VALUES (entries, registered.sharing_table_prefix, registered.resource_type, registered.descriptor_binding,
        registered.resource_schema, registered.sharing_schema, registered.profile_id, ${descriptor}, next_generation);
    END IF;
  END LOOP;
  IF bound_store IS NULL THEN
    INSERT INTO ${issuer} (control_profile_id, policy_store_id) VALUES (${profileId}, ${literal(storeId)});
  END IF;`;
		})
		.join("\n");
	const sql = `SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
DO $$
DECLARE registry_rows bigint;
DECLARE bound_store text;
DECLARE registered record;
DECLARE existing record;
DECLARE owner_relation regclass;
DECLARE binding_relation regclass;
DECLARE bound_binding text;
DECLARE bound_profile text;
DECLARE entries integer;
DECLARE contiguous boolean;
DECLARE next_generation bigint;
DECLARE header_row record;
DECLARE updated integer;
DECLARE appended boolean := false;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'rolebook policy catalog registration requires READ COMMITTED';
  END IF;
  -- T0: every affected registry, canonical profile order, before G.
${controls.map((control) => `  LOCK TABLE ${quoteIdentifier(control.descriptorProfile)} IN SHARE ROW EXCLUSIVE MODE;`).join("\n")}
  -- The explicit policy family: ordinary permanent relations in exactly this schema, own header.
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY[${FAMILY_KEYS.map((key) => literal(q(names[key]))).join(", ")}]) AS r(name)
    LEFT JOIN pg_catalog.pg_class c ON c.oid = to_regclass(r.name)
    LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid IS NULL OR c.relkind <> 'r' OR c.relpersistence <> 'p' OR n.nspname <> ${literal(policyStore.schema)}
  ) THEN
    RAISE EXCEPTION 'rolebook policy catalog registration refused: the policy store does not resolve';
  END IF;
  SELECT * INTO header_row FROM ${q(names.header)};
  IF NOT FOUND OR header_row.protocol_version <> ${POLICY_CATALOG_PROTOCOL_VERSION} OR header_row.policy_store_id <> ${literal(storeId)} THEN
    RAISE EXCEPTION 'rolebook policy catalog registration refused: missing or foreign policy header';
  END IF;
  -- G X: a real new row version, generation and digest unchanged.
  UPDATE ${q(names.active)} SET generation = generation WHERE singleton;
  GET DIAGNOSTICS updated = ROW_COUNT;
  IF updated <> 1 THEN
    RAISE EXCEPTION 'rolebook policy catalog registration refused: missing active policy pointer';
  END IF;
  -- The whole catalog, after G X.
  SELECT count(*), coalesce(bool_and(entry_index = ordinal), true) INTO entries, contiguous
    FROM (SELECT entry_index, row_number() OVER (ORDER BY entry_index) AS ordinal FROM ${q(names.catalog)}) AS loaded;
  IF NOT contiguous OR entries > ${MAX_POLICY_CATALOG_ENTRIES} THEN
    RAISE EXCEPTION 'rolebook policy catalog registration refused: malformed catalog';
  END IF;
  SELECT catalog_generation + 1 INTO next_generation FROM ${q(names.header)};
  IF next_generation > ${COUNTER_LIMIT} - 1 THEN
    RAISE EXCEPTION 'rolebook policy catalog registration refused: catalog generation exhausted';
  END IF;
${perProfile}
  IF appended THEN
    UPDATE ${q(names.header)} SET catalog_generation = catalog_generation + 1 WHERE singleton;
    PERFORM set_config('rolebook.policy_catalog_appended', 'true', true);
  END IF;
END
$$;
-- A separate, fresh READ COMMITTED statement after the G UPDATE returned: no admission anywhere.
DO $$
DECLARE profile text;
DECLARE admitted boolean;
BEGIN
  IF current_setting('rolebook.policy_catalog_appended', true) = 'true' THEN
    FOR profile IN SELECT DISTINCT control_profile_id FROM ${q(names.catalog)} ORDER BY 1 LOOP
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I)', profile::json->>0, (profile::json->>1) || '_hierarchy_admission')
        INTO admitted;
      IF admitted THEN
        RAISE EXCEPTION 'rolebook policy catalog registration refused: a registered profile has admitted tenants'
          USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END LOOP;
  END IF;
END
$$;`;
	return Object.freeze([
		{
			name: `policy-catalog:${policyStore.schema}.${policyStore.tablePrefix}:register:${controls
				.map((control) => control.profileId)
				.join(",")}`,
			sql,
		},
	]);
}
