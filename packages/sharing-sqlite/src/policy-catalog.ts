import { definePolicy } from "@rolebook/core";
/**
 * Qualified policy identity and HW-8 catalog for SQLite (design hierarchy-qualified-policy-identity
 * v3). The SQLite twin of `@rolebook/sharing-postgres`'s `policy-catalog.ts`:
 *
 * - Policy, header and catalog are ordinary `main` tables; any `temp` shadow of a family name
 *   refuses. `policyStoreId` is `["main", prefix]`; `resourceSchema = sharingSchema = "main"`.
 * - Header triggers keep protocol/issuer immutable and allow only `catalogGeneration + 1`; catalog
 *   rows are append-only and their canonical array is validated by trigger (SQLite has no TRUNCATE).
 * - Registration runs in one `BEGIN IMMEDIATE` transaction: a real G self-UPDATE, full-catalog
 *   validation and append, one header step, then the admission probe of every cataloged profile.
 *   BEGIN IMMEDIATE serializes it with every publisher, enroller and writer.
 *
 * Every identity, header or catalog refusal is `policy_profile_mismatch`.
 */
import {
	canonicalPairId,
	decodeStoreId,
	encodePolicyCatalogDescriptor,
	HierarchyUnavailableError,
	hierarchyRootAllowed,
	hierarchyTypeGraph,
	MAX_POLICY_CATALOG_ENTRIES,
	NO_ACTIVE_POLICY_DIGEST,
	POLICY_CATALOG_PROTOCOL_VERSION,
	type PolicyCatalog,
	type PolicyCatalogDescriptor,
	planPolicyCatalogRegistration,
	type QualifiedPolicyIdentityProvider,
	type QualifiedTenantPolicyIdentity,
	requireProfileCatalogMatch,
	validatePolicyCatalog,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	DESCRIPTOR_HIERARCHY_BINDING,
	type HierarchyControlTableNames,
	hierarchyControlTables,
} from "./hierarchy-profile.js";
import {
	quoteIdentifier,
	type ResourceSharingMigration,
	type ResourceSharingRollbackMigration,
} from "./schema.js";
import {
	type ImmediateRetryOptions,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	withImmediateRetry,
} from "./sql.js";

const COUNTER = /^(0|[1-9][0-9]*)$/;
const SHARING_BINDING_TABLE = "rolebook_sharing_descriptor_binding";
/** Default HW-8 link-row budget per published type; exhaustion refuses the publication. */
export const HW8_DEFAULT_ROW_BUDGET = 100_000;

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

export function policyFamilyNames(tablePrefix = "rolebook"): PolicyFamilyNames {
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
	for (const name of Object.values(names)) quoteIdentifier(name);
	for (const suffix of ["_insert", "_update", "_delete"]) {
		quoteIdentifier(`${names.header}${suffix}`);
		quoteIdentifier(`${names.catalog}${suffix}`);
	}
	return Object.freeze(names);
}

const main = (name: string) => quoteIdentifier(["main", name]);

function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function mismatch(cause?: unknown): never {
	throw new HierarchyUnavailableError(
		"policy_profile_mismatch",
		cause === undefined ? undefined : { cause },
	);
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

/** Header and catalog statements (one statement each), appended to `createPolicyStoreMigrations`. */
export function policyCatalogMigrations(
	tablePrefix = "rolebook",
): readonly ResourceSharingMigration[] {
	const names = policyFamilyNames(tablePrefix);
	const header = quoteIdentifier(names.header);
	const catalog = quoteIdentifier(names.catalog);
	const storeId = literal(canonicalPairId("main", tablePrefix));
	const trigger = (name: string, sql: string): ResourceSharingMigration => ({
		name: `policy-store:${name}`,
		sql: `CREATE TRIGGER IF NOT EXISTS ${main(name)} ${sql}`,
	});
	return Object.freeze([
		{
			name: `policy-store:${names.header}`,
			sql: `CREATE TABLE IF NOT EXISTS ${main(names.header)} (
  singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
  protocol_version INTEGER NOT NULL CHECK (protocol_version = ${POLICY_CATALOG_PROTOCOL_VERSION}),
  policy_store_id TEXT NOT NULL CHECK (length(policy_store_id) BETWEEN 7 AND 1024),
  catalog_generation INTEGER NOT NULL CHECK (catalog_generation >= 0)
) STRICT`,
		},
		{
			name: `policy-store:${names.catalog}`,
			sql: `CREATE TABLE IF NOT EXISTS ${main(names.catalog)} (
  entry_index INTEGER PRIMARY KEY NOT NULL CHECK (entry_index BETWEEN 1 AND ${MAX_POLICY_CATALOG_ENTRIES}),
  sharing_table_prefix TEXT NOT NULL UNIQUE,
  resource_type TEXT NOT NULL,
  descriptor_binding TEXT NOT NULL,
  resource_schema TEXT NOT NULL CHECK (resource_schema = 'main'),
  sharing_schema TEXT NOT NULL CHECK (sharing_schema = 'main'),
  control_profile_id TEXT NOT NULL,
  descriptor TEXT NOT NULL,
  catalog_generation INTEGER NOT NULL CHECK (catalog_generation > 0),
  UNIQUE (sharing_schema, sharing_table_prefix)
) STRICT`,
		},
		trigger(
			`${names.header}_insert`,
			`BEFORE INSERT ON ${header}
WHEN NEW.policy_store_id IS NOT ${storeId} OR NEW.catalog_generation IS NOT 0
BEGIN SELECT RAISE(ABORT, 'rolebook policy header must name its own qualified store'); END`,
		),
		trigger(
			`${names.header}_update`,
			`BEFORE UPDATE ON ${header}
WHEN NEW.singleton IS NOT OLD.singleton OR NEW.protocol_version IS NOT OLD.protocol_version
  OR NEW.policy_store_id IS NOT OLD.policy_store_id OR NEW.catalog_generation IS NOT OLD.catalog_generation + 1
BEGIN SELECT RAISE(ABORT, 'rolebook policy header is immutable except a catalog generation step'); END`,
		),
		trigger(
			`${names.header}_delete`,
			`BEFORE DELETE ON ${header}
BEGIN SELECT RAISE(ABORT, 'rolebook policy header is permanent'); END`,
		),
		trigger(
			`${names.catalog}_insert`,
			`BEFORE INSERT ON ${catalog}
WHEN NEW.descriptor IS NOT json_array(NEW.sharing_table_prefix, NEW.resource_type, NEW.descriptor_binding,
    NEW.resource_schema, NEW.sharing_schema, NEW.control_profile_id)
  OR (SELECT count(*) FROM ${catalog}) >= ${MAX_POLICY_CATALOG_ENTRIES}
  OR NEW.entry_index IS NOT (SELECT count(*) + 1 FROM ${catalog})
  OR NEW.catalog_generation IS NOT (SELECT catalog_generation + 1 FROM ${header})
BEGIN SELECT RAISE(ABORT, 'rolebook policy catalog append is not canonical, out of order or over capacity'); END`,
		),
		trigger(
			`${names.catalog}_update`,
			`BEFORE UPDATE ON ${catalog}
BEGIN SELECT RAISE(ABORT, 'rolebook policy catalog rows are append-only'); END`,
		),
		trigger(
			`${names.catalog}_delete`,
			`BEFORE DELETE ON ${catalog}
BEGIN SELECT RAISE(ABORT, 'rolebook policy catalog rows are append-only'); END`,
		),
		{
			name: `policy-store:${names.header}:seed`,
			sql: `INSERT OR IGNORE INTO ${main(names.header)} (singleton, protocol_version, policy_store_id, catalog_generation)
VALUES (1, ${POLICY_CATALOG_PROTOCOL_VERSION}, ${storeId}, 0)`,
		},
	]);
}

/**
 * Rollback statements. The FIRST is the guard: `DELETE` on a non-empty catalog fires the
 * append-only trigger and refuses; on an empty catalog it deletes nothing. Run every statement in
 * ONE transaction (`applyPolicyStoreRollbackMigrations` does), so guard and drops are atomic.
 */
export function policyRollbackMigrations(
	tablePrefix = "rolebook",
): readonly ResourceSharingRollbackMigration[] {
	const names = policyFamilyNames(tablePrefix);
	const drop = (table: string, dataLoss: string): ResourceSharingRollbackMigration => ({
		name: `policy-store:${table}:rollback`,
		sql: `DROP TABLE IF EXISTS ${main(table)}`,
		dataLoss,
	});
	return Object.freeze([
		{
			name: `policy-store:${names.catalog}:rollback-guard`,
			sql: `DELETE FROM ${main(names.catalog)}`,
			dataLoss:
				"none: refuses (append-only trigger) while the hierarchy catalog holds any registered descriptor",
		},
		drop(names.catalog, "the empty hierarchy policy catalog"),
		drop(names.header, "the policy header (store identity and catalog generation)"),
		drop(names.audit, "policy and custom-role audit history"),
		drop(names.tenantRole, "every tenant's custom roles; memberships naming them then fail closed"),
		drop(names.tenantRoleRevision, "every tenant's custom-role revision counter"),
		drop(names.activation, "the policy activation history"),
		drop(names.active, "the active policy pointer"),
		drop(names.version, "every stored policy version"),
	]);
}

export interface CapturedSqlitePolicyStore {
	readonly policyStoreId: string;
	readonly prefix: string;
	/** Quoted `main`-qualified names. */
	readonly q: PolicyFamilyNames;
	readonly catalogGeneration: string;
}

/** Ordinary `main` tables with no `temp` shadow; anything else refuses. */
async function requireMainTables(
	tx: ParameterizedSqliteExecutor,
	names: readonly string[],
): Promise<void> {
	const list = JSON.stringify(names);
	const row = (
		await tx.query<SqlRow>(
			`SELECT (SELECT count(*) FROM pragma_table_list WHERE schema = 'main' AND type = 'table'
    AND name IN (SELECT value FROM json_each(?))) AS present,
  (SELECT count(*) FROM temp.sqlite_master WHERE name IN (SELECT value FROM json_each(?))) AS shadows`,
			[list, list],
		)
	).rows[0];
	if (Number(row?.present) !== new Set(names).size || Number(row?.shadows) !== 0) mismatch();
}

/** Resolve-and-capture (v3 §2, SQLite: `main` only, temp shadows refused, header validated). */
export async function captureSqlitePolicyStore(
	tx: ParameterizedSqliteExecutor,
	tablePrefix = "rolebook",
): Promise<CapturedSqlitePolicyStore> {
	const names = policyFamilyNames(tablePrefix);
	await requireMainTables(
		tx,
		FAMILY_KEYS.map((key) => names[key]),
	);
	const q = Object.freeze(
		Object.fromEntries(
			FAMILY_KEYS.map((key) => [key, main(names[key])]),
		) as unknown as PolicyFamilyNames,
	);
	const policyStoreId = canonicalPairId("main", tablePrefix);
	const header = await tx.query<SqlRow>(
		`SELECT protocol_version, policy_store_id, CAST(catalog_generation AS TEXT) AS catalog_generation FROM ${q.header}`,
	);
	const row = header.rows[0];
	if (
		header.rows.length !== 1 ||
		Number(row?.protocol_version) !== POLICY_CATALOG_PROTOCOL_VERSION ||
		text(row?.policy_store_id) !== policyStoreId ||
		counter(row?.catalog_generation) === undefined
	)
		mismatch();
	return Object.freeze({
		policyStoreId,
		prefix: tablePrefix,
		q,
		catalogGeneration: counter(row?.catalog_generation) as string,
	});
}

/** The whole catalog, validated (prefixes are globally unique in SQLite). */
export async function loadSqlitePolicyCatalog(
	tx: ParameterizedSqliteExecutor,
	captured: CapturedSqlitePolicyStore,
): Promise<PolicyCatalog> {
	const result = await tx.query<SqlRow>(
		`SELECT entry_index, descriptor, sharing_table_prefix, resource_type, descriptor_binding, resource_schema,
  sharing_schema, control_profile_id
FROM ${captured.q.catalog} ORDER BY entry_index LIMIT ${MAX_POLICY_CATALOG_ENTRIES + 1}`,
	);
	const catalog = validatePolicyCatalog(
		result.rows.map((row) => ({
			entryIndex: Number(row.entry_index),
			descriptor: text(row.descriptor) ?? "",
		})),
		{ globalPrefix: true },
	);
	for (const [index, row] of result.rows.entries()) {
		const entry = catalog.entries[index];
		if (
			!entry ||
			row.sharing_table_prefix !== entry.sharingTablePrefix ||
			row.resource_type !== entry.resourceType ||
			row.descriptor_binding !== entry.descriptorBinding ||
			row.resource_schema !== "main" ||
			row.sharing_schema !== "main" ||
			entry.resourceSchema !== "main" ||
			entry.sharingSchema !== "main" ||
			row.control_profile_id !== entry.controlProfileId
		)
			mismatch();
	}
	return catalog;
}

/**
 * The profile's registry resolved against its sources: registry row, the database-wide profile
 * binding, the family's descriptor binding row and its `main` sharing tables; the profile's issuer
 * binding must name this store.
 */
export async function resolveSqliteProfileRegistry(
	tx: ParameterizedSqliteExecutor,
	control: HierarchyControlTableNames,
	policyStoreId: string,
	options: { readonly requireIssuer: boolean } = { requireIssuer: true },
): Promise<readonly PolicyCatalogDescriptor[]> {
	await requireMainTables(tx, [
		control.descriptorProfile,
		control.policyIssuer,
		control.admission,
		control.link,
		control.controlReceipt,
		control.verifierProgress,
		control.groupGraph,
		control.groupNode,
		control.groupEdge,
		control.groupRepair,
		DESCRIPTOR_HIERARCHY_BINDING,
	]);
	const issuer = await tx.query<SqlRow>(
		`SELECT control_profile_id, policy_store_id FROM ${main(control.policyIssuer)}`,
	);
	if (options.requireIssuer) {
		if (
			issuer.rows.length !== 1 ||
			issuer.rows[0]?.control_profile_id !== control.profileId ||
			issuer.rows[0]?.policy_store_id !== policyStoreId
		)
			mismatch();
	} else if (
		issuer.rows.length > 1 ||
		(issuer.rows.length === 1 &&
			(issuer.rows[0]?.control_profile_id !== control.profileId ||
				issuer.rows[0]?.policy_store_id !== policyStoreId))
	)
		mismatch();
	const registry = await tx.query<SqlRow>(
		`SELECT p.sharing_table_prefix, p.resource_type, p.descriptor_binding, p.profile_id,
  (SELECT b.profile_id FROM ${main(DESCRIPTOR_HIERARCHY_BINDING)} b WHERE b.sharing_table_prefix = p.sharing_table_prefix) AS bound_profile
FROM ${main(control.descriptorProfile)} p ORDER BY p.sharing_table_prefix LIMIT ${MAX_POLICY_CATALOG_ENTRIES + 1}`,
	);
	if (registry.rows.length === 0 || registry.rows.length > MAX_POLICY_CATALOG_ENTRIES) mismatch();
	const descriptors: PolicyCatalogDescriptor[] = [];
	const tables: string[] = [SHARING_BINDING_TABLE];
	for (const row of registry.rows) {
		const descriptor = Object.freeze({
			sharingTablePrefix: text(row.sharing_table_prefix) ?? "",
			resourceType: text(row.resource_type) ?? "",
			descriptorBinding: text(row.descriptor_binding) ?? "",
			resourceSchema: "main",
			sharingSchema: "main",
			controlProfileId: text(row.profile_id) ?? "",
		});
		if (
			descriptor.controlProfileId !== control.profileId ||
			row.bound_profile !== control.profileId ||
			!descriptor.sharingTablePrefix ||
			!descriptor.resourceType ||
			!descriptor.descriptorBinding
		)
			mismatch();
		try {
			quoteIdentifier(descriptor.sharingTablePrefix);
		} catch (error) {
			mismatch(error);
		}
		descriptors.push(descriptor);
		tables.push(
			`${descriptor.sharingTablePrefix}_rolebook_owner`,
			`${descriptor.sharingTablePrefix}_rolebook_member`,
		);
	}
	await requireMainTables(tx, tables);
	const bound = await tx.query<SqlRow>(
		`SELECT sharing_table_prefix, descriptor_binding FROM ${main(SHARING_BINDING_TABLE)}
WHERE sharing_table_prefix IN (SELECT value FROM json_each(?))`,
		[JSON.stringify(descriptors.map((descriptor) => descriptor.sharingTablePrefix))],
	);
	const rows = new Map(bound.rows.map((row) => [text(row.sharing_table_prefix), row]));
	if (rows.size !== bound.rows.length) mismatch();
	// v3 SQLite sources: registry row + database-wide profile binding (both required above). The
	// family's descriptor binding row is written by the migration runner (not by the raw statement
	// list); whenever it exists it must carry exactly the registered descriptor identity.
	for (const descriptor of descriptors) {
		const row = rows.get(descriptor.sharingTablePrefix);
		if (row !== undefined && row.descriptor_binding !== descriptor.descriptorBinding) mismatch();
	}
	return Object.freeze(descriptors);
}

/** The qualified policy store a SQLite hierarchy store binds: an explicit `main` prefix. */
export interface SqliteQualifiedPolicyStoreConfig {
	readonly tablePrefix: string;
}

export function requireSqliteQualifiedPolicyStoreConfig(
	value: unknown,
): SqliteQualifiedPolicyStoreConfig {
	if (value === null || typeof value !== "object")
		throw new TypeError("policyStore must be an explicit { tablePrefix }");
	const tablePrefix = (value as { tablePrefix?: unknown }).tablePrefix;
	if (typeof tablePrefix !== "string") throw new TypeError("policyStore.tablePrefix is required");
	policyFamilyNames(tablePrefix);
	return Object.freeze({ tablePrefix });
}

/**
 * The qualified provider (see the PostgreSQL twin). SQLite has no row locks: `"locking"` runs in the
 * writer's BEGIN IMMEDIATE transaction (which already holds the database write lock), `"snapshot"`
 * in a read transaction; both read the captured identity at the caller's one read point.
 */
export function sqliteQualifiedPolicyProvider(
	tx: ParameterizedSqliteExecutor,
	control: HierarchyControlTableNames,
	policyStore: SqliteQualifiedPolicyStoreConfig,
	mode: "locking" | "snapshot",
): QualifiedPolicyIdentityProvider {
	if (mode !== "locking" && mode !== "snapshot")
		throw new TypeError("Qualified policy read mode must be locking or snapshot");
	return Object.freeze({
		status: "resolved" as const,
		async readTenantIdentity(input: {
			readonly tenantId: string;
			readonly controlProfileId: string;
		}): Promise<QualifiedTenantPolicyIdentity> {
			if (input.controlProfileId !== control.profileId) mismatch();
			const captured = await captureSqlitePolicyStore(tx, policyStore.tablePrefix);
			const catalog = await loadSqlitePolicyCatalog(tx, captured);
			const registry = await resolveSqliteProfileRegistry(tx, control, captured.policyStoreId);
			requireProfileCatalogMatch(catalog, control.profileId, registry);
			const pointer = (
				await tx.query<SqlRow>(
					`SELECT CAST(generation AS TEXT) AS generation, digest FROM ${captured.q.active} WHERE singleton = 1`,
				)
			).rows[0];
			const revision = (
				await tx.query<SqlRow>(
					`SELECT CAST(revision AS TEXT) AS revision FROM ${captured.q.tenantRoleRevision} WHERE tenant_id = ?`,
					[input.tenantId],
				)
			).rows[0];
			const generation = counter(pointer?.generation);
			const tenantRolesRevision = revision === undefined ? "0" : counter(revision.revision);
			const digest = pointer?.digest === null ? NO_ACTIVE_POLICY_DIGEST : text(pointer?.digest);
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

/** HW-8 on SQLite (see the PostgreSQL twin): the catalog read after the BEGIN IMMEDIATE lock decides. */
export async function assertSqlitePublicationCompatible(
	tx: ParameterizedSqliteExecutor,
	captured: CapturedSqlitePolicyStore,
	document: string,
	rowBudget = HW8_DEFAULT_ROW_BUDGET,
): Promise<void> {
	const catalog = await loadSqlitePolicyCatalog(tx, captured);
	if (catalog.entries.length === 0) return;
	let graph: ReturnType<typeof hierarchyTypeGraph>;
	try {
		graph = hierarchyTypeGraph(definePolicy(JSON.parse(document) as never).resources);
	} catch (error) {
		throw new HierarchyUnavailableError("policy_incompatible", { cause: error });
	}
	for (const [profileId, entries] of catalog.byProfile) {
		const decoded = decodeStoreId(profileId);
		if (decoded === undefined || decoded.schema !== "main") mismatch();
		let control: HierarchyControlTableNames;
		try {
			control = hierarchyControlTables(decoded.prefix);
		} catch (error) {
			mismatch(error);
		}
		const registry = await resolveSqliteProfileRegistry(tx, control, captured.policyStoreId);
		requireProfileCatalogMatch(catalog, profileId, registry);
		for (const type of new Set(entries.map((entry) => entry.resourceType))) {
			const allowed: string[] = [];
			const parent = graph.declared(type) ? graph.parentOf(type) : undefined;
			if (parent !== undefined && graph.declared(parent)) allowed.push(parent);
			if (graph.declared(type) && graph.recursive(type)) allowed.push(type);
			const root = graph.declared(type) && hierarchyRootAllowed(graph, type) ? 1 : 0;
			// Null-safe: a stored root whose type no longer allows roots is counted (IS NOT 1).
			const row = (
				await tx.query<SqlRow>(
					`SELECT count(*) AS scanned,
  sum(CASE WHEN (CASE WHEN parent_type IS NULL THEN ? ELSE parent_type IN (SELECT value FROM json_each(?)) END) IS NOT 1
    THEN 1 ELSE 0 END) AS incompatible
FROM (SELECT parent_type FROM ${main(control.link)} WHERE resource_type = ? LIMIT ?)`,
					[root, JSON.stringify(allowed), type, rowBudget + 1],
				)
			).rows[0];
			const scanned = Number(row?.scanned ?? Number.NaN);
			if (!Number.isSafeInteger(scanned)) mismatch();
			if (scanned > rowBudget) throw new HierarchyUnavailableError("budget_exhausted");
			if (scanned > 0 && Number(row?.incompatible) !== 0)
				throw new HierarchyUnavailableError("policy_incompatible");
		}
	}
}

/**
 * Registration/adoption (v3 §5 row 1) in ONE `BEGIN IMMEDIATE` transaction: the explicit `main`
 * policy family and header, a real G self-UPDATE, the full catalog, each profile's registry resolved
 * against its sources, identical entries kept, conflicts refused, at most 256 entries (refused
 * before writing entry 257), the issuer binding written once, one header generation step; then the
 * admission table of EVERY cataloged profile is read and any admitted tenant refuses (rolled back).
 */
export async function applyPolicyCatalogRegistration(
	executor: ParameterizedSqliteExecutor,
	input: {
		readonly policyStore: SqliteQualifiedPolicyStoreConfig;
		readonly controlPrefixes: readonly string[];
		readonly retry?: ImmediateRetryOptions;
	},
): Promise<{ readonly appended: number; readonly catalogGeneration: string }> {
	const policyStore = requireSqliteQualifiedPolicyStoreConfig(input.policyStore);
	if (!Array.isArray(input.controlPrefixes) || input.controlPrefixes.length === 0)
		throw new TypeError("Policy catalog registration needs at least one control profile");
	const controls = [
		...new Map(
			input.controlPrefixes.map((prefix) => {
				const tables = hierarchyControlTables(prefix);
				return [tables.profileId, tables] as const;
			}),
		).values(),
	].sort((a, b) => (a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0));
	return withImmediateRetry(
		executor,
		async (tx) => {
			const captured = await captureSqlitePolicyStore(tx, policyStore.tablePrefix);
			const updated = await tx.query(
				`UPDATE ${captured.q.active} SET generation = generation WHERE singleton = 1 RETURNING 1`,
			);
			if (updated.rows.length !== 1) mismatch();
			let catalog = await loadSqlitePolicyCatalog(tx, captured);
			const nextGeneration = (BigInt(captured.catalogGeneration) + 1n).toString();
			let appended = 0;
			for (const control of controls) {
				const registry = await resolveSqliteProfileRegistry(tx, control, captured.policyStoreId, {
					requireIssuer: false,
				});
				const additions = planPolicyCatalogRegistration(catalog, registry, { globalPrefix: true });
				for (const descriptor of additions) {
					const entryIndex = catalog.entries.length + 1;
					await tx.query(
						`INSERT INTO ${captured.q.catalog} (entry_index, sharing_table_prefix, resource_type, descriptor_binding,
  resource_schema, sharing_schema, control_profile_id, descriptor, catalog_generation)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS INTEGER))`,
						[
							entryIndex,
							descriptor.sharingTablePrefix,
							descriptor.resourceType,
							descriptor.descriptorBinding,
							descriptor.resourceSchema,
							descriptor.sharingSchema,
							descriptor.controlProfileId,
							encodePolicyCatalogDescriptor(descriptor),
							nextGeneration,
						],
					);
					catalog = validatePolicyCatalog(
						[...catalog.entries, descriptor].map((entry, index) => ({
							entryIndex: index + 1,
							descriptor: encodePolicyCatalogDescriptor(entry),
						})),
						{ globalPrefix: true },
					);
					appended += 1;
				}
				await tx.query(
					`INSERT INTO ${main(control.policyIssuer)} (control_profile_id, policy_store_id) VALUES (?, ?)
ON CONFLICT (control_profile_id) DO NOTHING`,
					[control.profileId, captured.policyStoreId],
				);
			}
			if (appended === 0)
				return Object.freeze({ appended, catalogGeneration: captured.catalogGeneration });
			const header = await tx.query(
				`UPDATE ${captured.q.header} SET catalog_generation = catalog_generation + 1 WHERE singleton = 1 RETURNING 1`,
			);
			if (header.rows.length !== 1) mismatch();
			// No online expansion: once any registered profile admitted a tenant, registration refuses.
			for (const profileId of catalog.byProfile.keys()) {
				const decoded = decodeStoreId(profileId);
				if (decoded === undefined || decoded.schema !== "main") mismatch();
				const admission = hierarchyControlTables(decoded.prefix).admission;
				await requireMainTables(tx, [admission]);
				const admitted = await tx.query(`SELECT 1 FROM ${main(admission)} LIMIT 1`);
				if (admitted.rows.length > 0)
					throw new Error(
						"rolebook policy catalog registration refused: a registered profile has admitted tenants",
					);
			}
			return Object.freeze({ appended, catalogGeneration: nextGeneration });
		},
		input.retry ?? {},
	);
}
