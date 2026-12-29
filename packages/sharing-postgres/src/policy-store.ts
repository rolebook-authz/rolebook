import type { ResourceRef } from "@rolebook/core";
import {
	type ActivePolicyPointer,
	assertPolicyAuditEvent,
	assertPolicyAuditEventFields,
	assertPolicyDigest,
	assertPolicyTenantId,
	assertTenantRoleSetWrite,
	type CustomRoleLabel,
	type ExpectedPolicy,
	MAX_CUSTOM_ROLE_RECORDS_PER_TENANT,
	MAX_CUSTOM_ROLES_PER_TENANT,
	MAX_POLICY_COUNTER,
	MAX_POLICY_CURSOR_LENGTH,
	MAX_POLICY_PAGE_LIMIT,
	POLICY_DIGEST,
	type PolicyActivation,
	PolicyAdministrationError,
	type PolicyAuditEvent,
	type PolicyFenceResult,
	type PolicyStore,
	type PolicyVersionSummary,
	parseCounter,
	type StoredCustomRole,
	type StoredPolicyVersion,
	type TenantCustomRoles,
	type UndecodableCustomRole,
	validAuditEventId,
	validOpaqueId,
} from "@rolebook/sharing";
import {
	canonicalPairId,
	registerQualifiedPolicyIssuer,
} from "@rolebook/sharing/internal/transaction-runtime";
import { PolicyStoreRowError } from "./errors.js";
import {
	assertPostgresPublicationCompatible,
	type CapturedPolicyStore,
	capturePostgresPolicyStore,
	policyCatalogMigrationSql,
	policyRollbackSql,
} from "./policy-catalog.js";
import { asDate, asString, exactInstantSql, first } from "./rows.js";
import {
	assertIdentifierPart,
	createMissingIndexSql,
	existingTableShapeSql,
	type QualifiedIdentifier,
	quoteIdentifier,
	type ResourceSharingMigration,
	type ResourceSharingRollbackMigration,
} from "./schema.js";
import {
	type ParameterizedSqlExecutor,
	type SerializableRetryOptions,
	type SqlRow,
	type SqlValue,
	withSerializableRetry,
} from "./sql.js";

const COUNTER_LIMIT = "9223372036854775807";
const AUDIT_ACTIONS = new Set<PolicyAuditEvent["action"]>([
	"policy.version_saved",
	"policy.activated",
	"custom_role.defined",
	"custom_role.deleted",
]);
/** The most roles one lookup query of `writeTenantRoleSet` names, which bounds its parameters. */
const MAX_LOOKUP_BATCH = 256;

export interface PolicyStoreTableNames {
	readonly version: string;
	readonly active: string;
	readonly activation: string;
	readonly tenantRole: string;
	readonly tenantRoleRevision: string;
	readonly audit: string;
}

export function policyStoreTables(tablePrefix = "rolebook"): PolicyStoreTableNames {
	assertIdentifierPart(tablePrefix);
	const tables: PolicyStoreTableNames = {
		version: `${tablePrefix}_policy_version`,
		active: `${tablePrefix}_policy_active`,
		activation: `${tablePrefix}_policy_activation`,
		tenantRole: `${tablePrefix}_tenant_role`,
		tenantRoleRevision: `${tablePrefix}_tenant_role_revision`,
		audit: `${tablePrefix}_policy_audit`,
	};
	for (const name of Object.values(tables)) assertIdentifierPart(name);
	assertIdentifierPart(`${tables.version}_created_idx`);
	assertIdentifierPart(`${tables.audit}_tenant_idx`);
	return Object.freeze(tables);
}

function shape(
	table: QualifiedIdentifier,
	columns: readonly (readonly [string, string, boolean])[],
	primaryKey: readonly string[],
	indexes: readonly (readonly [string, readonly string[], readonly string[]])[] = [],
): string {
	return existingTableShapeSql(table, columns, primaryKey, indexes, undefined, false);
}

/**
 * The relation `name` of a policy family: qualified by `schema` when one is given, otherwise
 * unqualified (resolved through `search_path`).
 */
function policyRelation(schema: string | undefined, name: string): QualifiedIdentifier {
	return schema === undefined ? name : [schema, name];
}

/**
 * The policy store's migration steps. With `schema`, every relation, index and function they create
 * or check is qualified by it, so they land in that schema whatever the migrating session's
 * `search_path` is: pass the same `schema` as `createPostgresPolicyStore()`. Without it the SQL is
 * unqualified, as before.
 */
export function createPolicyStoreMigrations(options?: {
	readonly tablePrefix?: string;
	readonly schema?: string;
}): readonly ResourceSharingMigration[] {
	const tables = policyStoreTables(options?.tablePrefix);
	const schema = options?.schema;
	if (schema !== undefined) assertIdentifierPart(schema);
	const rel = (name: string) => policyRelation(schema, name);
	const version = quoteIdentifier(rel(tables.version));
	const active = quoteIdentifier(rel(tables.active));
	const activation = quoteIdentifier(rel(tables.activation));
	const tenantRole = quoteIdentifier(rel(tables.tenantRole));
	const revision = quoteIdentifier(rel(tables.tenantRoleRevision));
	const audit = quoteIdentifier(rel(tables.audit));
	return Object.freeze([
		{
			name: `policy-store:${tables.version}`,
			sql: `CREATE TABLE IF NOT EXISTS ${version} (
  digest text PRIMARY KEY CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  document text NOT NULL CHECK (octet_length(document) <= 1048576),
  label text CHECK (label IS NULL OR char_length(label) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL,
  created_by_type text NOT NULL,
  created_by_id text NOT NULL
);
${createMissingIndexSql(version, `${tables.version}_created_idx`, "(created_at DESC, digest)")}
${shape(
	rel(tables.version),
	[
		["digest", "text", true],
		["document", "text", true],
		["label", "text", false],
		["created_at", "timestamp with time zone", true],
		["created_by_type", "text", true],
		["created_by_id", "text", true],
	],
	["digest"],
	[[`${tables.version}_created_idx`, ["created_at", "digest"], ["created_at"]]],
)}`,
		},
		{
			name: `policy-store:${tables.active}`,
			sql: `CREATE TABLE IF NOT EXISTS ${active} (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation bigint NOT NULL CHECK (generation >= 0),
  digest text REFERENCES ${version} (digest) ON DELETE RESTRICT,
  activated_at timestamptz,
  CHECK ((generation = 0) = (digest IS NULL))
);
INSERT INTO ${active} (singleton, generation, digest) VALUES (true, 0, NULL) ON CONFLICT (singleton) DO NOTHING;
${shape(
	rel(tables.active),
	[
		["singleton", "boolean", true],
		["generation", "bigint", true],
		["digest", "text", false],
		["activated_at", "timestamp with time zone", false],
	],
	["singleton"],
)}`,
		},
		{
			name: `policy-store:${tables.activation}`,
			sql: `CREATE TABLE IF NOT EXISTS ${activation} (
  generation bigint PRIMARY KEY CHECK (generation > 0),
  digest text NOT NULL REFERENCES ${version} (digest) ON DELETE RESTRICT,
  activated_at timestamptz NOT NULL,
  activated_by_type text NOT NULL,
  activated_by_id text NOT NULL
);
${shape(
	rel(tables.activation),
	[
		["generation", "bigint", true],
		["digest", "text", true],
		["activated_at", "timestamp with time zone", true],
		["activated_by_type", "text", true],
		["activated_by_id", "text", true],
	],
	["generation"],
)}`,
		},
		{
			name: `policy-store:${tables.tenantRoleRevision}`,
			sql: `CREATE TABLE IF NOT EXISTS ${revision} (
  tenant_id text PRIMARY KEY,
  revision bigint NOT NULL CHECK (revision >= 0)
);
${shape(
	rel(tables.tenantRoleRevision),
	[
		["tenant_id", "text", true],
		["revision", "bigint", true],
	],
	["tenant_id"],
)}`,
		},
		{
			name: `policy-store:${tables.tenantRole}`,
			sql: `CREATE TABLE IF NOT EXISTS ${tenantRole} (
  tenant_id text NOT NULL,
  resource_type text NOT NULL,
  name text NOT NULL CHECK (name ~ '^custom:[a-z][a-z0-9_]{0,47}$'),
  template text NOT NULL,
  rules text NOT NULL,
  defined_at_revision bigint NOT NULL CHECK (defined_at_revision > 0),
  created_at timestamptz NOT NULL, created_by_type text NOT NULL, created_by_id text NOT NULL,
  updated_at timestamptz NOT NULL, updated_by_type text NOT NULL, updated_by_id text NOT NULL,
  deleted_at timestamptz,
  PRIMARY KEY (tenant_id, resource_type, name)
);
${shape(
	rel(tables.tenantRole),
	[
		["tenant_id", "text", true],
		["resource_type", "text", true],
		["name", "text", true],
		["template", "text", true],
		["rules", "text", true],
		["defined_at_revision", "bigint", true],
		["created_at", "timestamp with time zone", true],
		["created_by_type", "text", true],
		["created_by_id", "text", true],
		["updated_at", "timestamp with time zone", true],
		["updated_by_type", "text", true],
		["updated_by_id", "text", true],
		["deleted_at", "timestamp with time zone", false],
	],
	["tenant_id", "resource_type", "name"],
)}`,
		},
		{
			name: `policy-store:${tables.audit}`,
			sql: `CREATE TABLE IF NOT EXISTS ${audit} (
  event_id text PRIMARY KEY CHECK (char_length(event_id) BETWEEN 1 AND 256),
  tenant_id text,
  action text NOT NULL CHECK (action IN ('policy.version_saved','policy.activated','custom_role.defined','custom_role.deleted')),
  digest text, generation bigint, resource_type text, role_name text,
  actor_type text NOT NULL, actor_id text NOT NULL,
  occurred_at timestamptz NOT NULL
);
${createMissingIndexSql(audit, `${tables.audit}_tenant_idx`, "(tenant_id, occurred_at DESC)")}
${shape(
	rel(tables.audit),
	[
		["event_id", "text", true],
		["tenant_id", "text", false],
		["action", "text", true],
		["digest", "text", false],
		["generation", "bigint", false],
		["resource_type", "text", false],
		["role_name", "text", false],
		["actor_type", "text", true],
		["actor_id", "text", true],
		["occurred_at", "timestamp with time zone", true],
	],
	["event_id"],
	[[`${tables.audit}_tenant_idx`, ["tenant_id", "occurred_at"], ["occurred_at"]]],
)}`,
		},
		{
			// v3 §3: the policy-owned permanent header and append-only hierarchy catalog, created
			// beside the six relations. An empty catalog is the verified complete flat state.
			name: `policy-store:${tables.active.slice(0, -"_policy_active".length)}_policy_header`,
			sql: policyCatalogMigrationSql(tables.active.slice(0, -"_policy_active".length), schema),
		},
	]);
}

/**
 * The policy store's rollback step. With `schema` it drops the family in that schema (qualified, as
 * `createPolicyStoreMigrations({ schema })` created it); without it the SQL is unqualified, as
 * before.
 */
export function createPolicyStoreRollbackMigrations(options?: {
	readonly tablePrefix?: string;
	readonly schema?: string;
}): readonly ResourceSharingRollbackMigration[] {
	const tablePrefix = options?.tablePrefix ?? "rolebook";
	policyStoreTables(tablePrefix);
	const schema = options?.schema;
	if (schema !== undefined) assertIdentifierPart(schema);
	// ONE step, one transaction: its first statement refuses while the hierarchy catalog holds any
	// entry (v3 §3); only then are header, catalog and the six policy relations dropped.
	return Object.freeze([
		{
			name: `policy-store:${tablePrefix}:rollback`,
			sql: policyRollbackSql(tablePrefix, schema),
			dataLoss:
				"policy and custom-role audit history, every tenant's custom roles (memberships naming them then fail closed) and custom-role revision counters, the policy activation history, the active policy pointer, every stored policy version, and the policy header and empty hierarchy catalog; refused while the catalog holds any registered descriptor",
		},
	]);
}

export type PostgresPolicyFence = (input: {
	readonly executor: ParameterizedSqlExecutor;
	readonly tenantId: string;
	readonly expectedPolicy: ExpectedPolicy;
}) => Promise<PolicyFenceResult>;

/** One checked transaction plus the policy family it captured (v3 §2). */
export interface CapturedTransaction extends ParameterizedSqlExecutor {
	/** Quoted, schema-qualified names of the captured family. */
	readonly n: CapturedPolicyStore["q"];
	readonly captured: CapturedPolicyStore;
}

/** Resolve-and-capture once on `raw`, then expose only the captured qualified names. */
async function captureTransaction(
	raw: ParameterizedSqlExecutor,
	tablePrefix: string,
	schema: string | undefined,
): Promise<CapturedTransaction> {
	// With an explicit schema the family is qualified by it (no search_path at all).
	const captured = await capturePostgresPolicyStore(raw, tablePrefix, schema);
	return Object.freeze({
		query: raw.query.bind(raw),
		transaction: raw.transaction.bind(raw),
		n: captured.q,
		captured,
	}) as CapturedTransaction;
}

/**
 * The explicit qualified identity of a policy store: canonical `[schema, prefix]` (v3 §1), or
 * `undefined` for a legacy, search-path–resolved configuration whose issuer is unknown until a
 * transaction captures it. An unknown identity is never an issuer and never equal to anything.
 */
function configuredPolicyStoreId(
	schema: string | undefined,
	tablePrefix: string,
): string | undefined {
	// Primitive locals captured ONCE by the caller: the same values build the SQL and the issuer.
	policyStoreTables(tablePrefix);
	if (schema === undefined) return undefined;
	assertIdentifierPart(schema);
	return canonicalPairId(schema, tablePrefix);
}

/** Every option read exactly once into validated primitives (no getter is read twice). */
function capturePolicyOptions(
	options: { readonly tablePrefix?: unknown; readonly schema?: unknown } | undefined,
): {
	readonly tablePrefix: string;
	readonly schema: string | undefined;
	readonly policyStoreId: string | undefined;
} {
	const rawPrefix: unknown = options?.tablePrefix;
	const rawSchema: unknown = options?.schema;
	const tablePrefix = rawPrefix === undefined ? "rolebook" : rawPrefix;
	if (typeof tablePrefix !== "string") throw new TypeError("tablePrefix must be a string");
	if (rawSchema !== undefined && typeof rawSchema !== "string")
		throw new TypeError("schema must be a string");
	const schema = rawSchema as string | undefined;
	return Object.freeze({
		tablePrefix,
		schema,
		policyStoreId: configuredPolicyStoreId(schema, tablePrefix),
	});
}

/**
 * The flat policy fence. Each call captures the family on the caller's transaction (qualified by
 * `schema` when configured, else through the session search path) and validates its header first
 * (v3 §2), then reads G S / T S through the captured names.
 *
 * Equality (`samePostgresPolicyFence`) is decided ONLY from the immutable identity bound at
 * construction: two fences are the same issuer exactly when both were constructed with an explicit
 * `schema` and their canonical `[schema, prefix]` ids are equal. Legacy fences (no `schema`) have
 * no known issuer and never compare equal — equal prefix text in distinct schemas is not equal, and
 * a synchronous check cannot resolve an executor's search path.
 */
export function createPostgresPolicyFence(options?: {
	readonly tablePrefix?: string;
	/** The explicit schema of the policy family; required for protected writes and authorized queries. */
	readonly schema?: string;
}): PostgresPolicyFence {
	const { tablePrefix, schema, policyStoreId } = capturePolicyOptions(options);
	const tables = policyStoreTables(tablePrefix);
	const fence: PostgresPolicyFence = async (input) => {
		assertPolicyTenantId(input.tenantId);
		const { n } = await captureTransaction(input.executor, tablePrefix, schema);
		const active = n.active;
		const revision = n.tenantRoleRevision;
		const pointer = first(
			await input.executor.query<SqlRow>(
				`SELECT generation::text AS generation FROM ${active} WHERE singleton FOR SHARE`,
			),
		);
		const generation = requireCounter(pointer?.generation, tables.active, "generation");
		await input.executor.query(
			`INSERT INTO ${revision} (tenant_id, revision) VALUES ($1, 0) ON CONFLICT (tenant_id) DO NOTHING`,
			[input.tenantId],
		);
		const row = first(
			await input.executor.query<SqlRow>(
				`SELECT revision::text AS revision FROM ${revision} WHERE tenant_id = $1 FOR SHARE`,
				[input.tenantId],
			),
		);
		const current = requireCounter(row?.revision, tables.tenantRoleRevision, "revision");
		if (!sameCounter(generation, input.expectedPolicy.generation))
			return "policy_generation_changed";
		if (!sameCounter(current, input.expectedPolicy.tenantRolesRevision))
			return "tenant_roles_changed";
		return true;
	};
	policyFenceIssuers.set(fence, Object.freeze({ policyStoreId }));
	return fence;
}

const policyFenceIssuers = new WeakMap<
	PostgresPolicyFence,
	{ readonly policyStoreId: string | undefined }
>();

/** The immutable qualified issuer a fence was constructed for, or `undefined` (legacy/unknown). */
export function postgresPolicyFenceIssuer(
	fence: PostgresPolicyFence | undefined,
): string | undefined {
	return fence === undefined ? undefined : policyFenceIssuers.get(fence)?.policyStoreId;
}

/** Same issuer: both first-party fences with explicit, equal qualified ids (see above). */
export function samePostgresPolicyFence(
	left: PostgresPolicyFence | undefined,
	right: PostgresPolicyFence,
): boolean {
	const a = postgresPolicyFenceIssuer(left);
	const b = postgresPolicyFenceIssuer(right);
	return a !== undefined && a === b;
}

export interface CreatePostgresPolicyStoreOptions {
	readonly executor: ParameterizedSqlExecutor;
	readonly tablePrefix?: string;
	/**
	 * The explicit schema of the policy family (v3 §1). With it every transaction uses
	 * `schema`-qualified names and the store has a known qualified issuer; protected writes,
	 * authorized queries and hierarchy stores require it. Without it (legacy shape) the family is
	 * resolved once per transaction through the search path and header-checked, but the store has
	 * no known issuer.
	 */
	readonly schema?: string;
	readonly serializableRetry?: SerializableRetryOptions;
}

export function createPostgresPolicyStore(options: CreatePostgresPolicyStoreOptions): PolicyStore {
	const executor = options.executor;
	const { tablePrefix, schema, policyStoreId } = capturePolicyOptions(options);
	const tables = policyStoreTables(tablePrefix);
	const retry = options.serializableRetry;

	// v3 §1–§2: every transaction resolves and captures the qualified family and validates its header
	// before any outcome; every statement below uses only the captured names (`tx.n`).
	const run = <T>(operation: (tx: CapturedTransaction) => Promise<T>): Promise<T> =>
		withSerializableRetry(
			executor,
			async (raw) => operation(await captureTransaction(raw, tablePrefix, schema)),
			retry,
		);

	const lockPointer = async (
		tx: CapturedTransaction,
		mode: "SHARE" | "UPDATE",
	): Promise<ActivePolicyPointer> => {
		const row = first(
			await tx.query<SqlRow>(
				`SELECT generation::text AS generation, digest FROM ${tx.n.active} WHERE singleton FOR ${mode}`,
			),
		);
		return pointerFrom(row, tables.active);
	};

	const ensureRevision = (tx: CapturedTransaction, tenantId: string) =>
		tx.query(
			`INSERT INTO ${tx.n.tenantRoleRevision} (tenant_id, revision) VALUES ($1, 0) ON CONFLICT (tenant_id) DO NOTHING`,
			[tenantId],
		);

	const lockRevision = async (tx: CapturedTransaction, tenantId: string): Promise<string> => {
		const row = first(
			await tx.query<SqlRow>(
				`SELECT revision::text AS revision FROM ${tx.n.tenantRoleRevision} WHERE tenant_id = $1 FOR UPDATE`,
				[tenantId],
			),
		);
		return requireCounter(row?.revision, tables.tenantRoleRevision, "revision");
	};

	const bumpRevision = async (
		tx: CapturedTransaction,
		tenantId: string,
	): Promise<string | undefined> => {
		const row = first(
			await tx.query<SqlRow>(
				`UPDATE ${tx.n.tenantRoleRevision} SET revision = revision + 1
WHERE tenant_id = $1 AND revision < ${COUNTER_LIMIT}
RETURNING revision::text AS revision`,
				[tenantId],
			),
		);
		const bumped = row && asString(row.revision);
		return bumped && parseCounter(bumped) !== undefined ? bumped : undefined;
	};

	const insertAudit = (tx: CapturedTransaction, event: PolicyAuditEvent) =>
		tx.query(
			`INSERT INTO ${tx.n.audit} (
  event_id, tenant_id, action, digest, generation, resource_type, role_name, actor_type, actor_id, occurred_at
) VALUES ($1, $2, $3, $4, $5::bigint, $6, $7, $8, $9, $10)`,
			[
				event.id,
				event.tenantId ?? null,
				event.action,
				event.digest ?? null,
				event.generation ?? null,
				event.resourceType ?? null,
				event.roleName ?? null,
				event.actor.type,
				event.actor.id,
				event.occurredAt,
			],
		);

	const readVersionInTransaction = async (
		tx: CapturedTransaction,
		digest: string,
	): Promise<StoredPolicyVersion | undefined> => {
		const row = first(
			await tx.query<SqlRow>(
				`SELECT digest, document, label, created_at, created_by_type, created_by_id
FROM ${tx.n.version} WHERE digest = $1`,
				[digest],
			),
		);
		return row ? storedVersion(row, tables.version) : undefined;
	};
	const readTenantRolesInTransaction = async (
		tx: CapturedTransaction,
		tenantId: string,
	): Promise<TenantCustomRoles> => {
		const row = first(
			await tx.query<SqlRow>(
				`SELECT revision::text AS revision FROM ${tx.n.tenantRoleRevision} WHERE tenant_id = $1`,
				[tenantId],
			),
		);
		const current = row ? requireCounter(row.revision, tables.tenantRoleRevision, "revision") : "0";
		const result = await tx.query<SqlRow>(
			`SELECT tenant_id, resource_type, name, template, rules, defined_at_revision::text AS defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id, deleted_at
FROM ${tx.n.tenantRole}
WHERE tenant_id = $1
ORDER BY resource_type, name
LIMIT ${MAX_CUSTOM_ROLE_RECORDS_PER_TENANT + 1}`,
			[tenantId],
		);
		if (result.rows.length > MAX_CUSTOM_ROLE_RECORDS_PER_TENANT) {
			throw new PolicyStoreRowError(tables.tenantRole, "too many custom-role rows");
		}
		return {
			revision: current,
			roles: result.rows.map((role) => storedRole(role, tables.tenantRole)),
		} satisfies TenantCustomRoles;
	};

	/**
	 * The tenant's role counts and the state of each role a set names, for the checks of
	 * `writeTenantRoleSet`. The database compares the keys, because a driver may change stored text
	 * as it reads it: each row answers with the position of its role in the query, not with its key.
	 * Every row must repeat the same counts, and those of an earlier read when `expected` is given.
	 */
	const readRoleStates = async (
		tx: CapturedTransaction,
		tenantId: string,
		keys: readonly { readonly resourceType: string; readonly name: string }[],
		expected?: { readonly live: number; readonly total: number },
	): Promise<StoredRoleStates> => {
		const states = new Array<StoredRoleState | undefined>(keys.length);
		let live = expected?.live ?? 0;
		let total = expected?.total ?? 0;
		let haveCounts = expected !== undefined;
		for (let offset = 0; offset < keys.length; offset += MAX_LOOKUP_BATCH) {
			const page = keys.slice(offset, offset + MAX_LOOKUP_BATCH);
			const requested = page.map(
				(_, slot) => `(${slot}, $${2 * slot + 2}::text, $${2 * slot + 3}::text)`,
			);
			const { rows } = await tx.query<SqlRow>(
				`WITH counts AS (
  SELECT count(*) FILTER (WHERE deleted_at IS NULL)::text AS live, count(*)::text AS total
  FROM ${tx.n.tenantRole}
  WHERE tenant_id = $1
),
requested(slot, resource_type, name) AS (
  VALUES ${requested.join(", ")}
)
SELECT c.live, c.total, r.slot,
  CASE
    WHEN t.tenant_id IS NULL THEN 'missing'
    WHEN t.deleted_at IS NULL THEN 'live'
    ELSE 'tombstoned'
  END AS state
FROM counts c
CROSS JOIN requested r
LEFT JOIN ${tx.n.tenantRole} t
  ON t.tenant_id = $1 AND t.resource_type = r.resource_type AND t.name = r.name`,
				[tenantId, ...page.flatMap(({ resourceType, name }) => [resourceType, name])],
			);
			const seen = new Set<number>();
			for (const row of rows) {
				const rowLive = nonNegativeInteger(row.live);
				const rowTotal = nonNegativeInteger(row.total);
				if (rowLive === undefined || rowTotal === undefined) {
					throw new PolicyStoreRowError(tables.tenantRole, "count");
				}
				if (!haveCounts) {
					live = rowLive;
					total = rowTotal;
					haveCounts = true;
				} else if (rowLive !== live || rowTotal !== total) {
					throw new PolicyStoreRowError(tables.tenantRole, "count");
				}
				const slot = nonNegativeInteger(row.slot);
				if (slot === undefined || slot >= page.length) {
					throw new PolicyStoreRowError(tables.tenantRole, "slot");
				}
				if (seen.has(slot)) throw new PolicyStoreRowError(tables.tenantRole, "duplicate role");
				seen.add(slot);
				states[offset + slot] = lookupState(row.state, tables.tenantRole);
			}
			if (seen.size !== page.length) throw new PolicyStoreRowError(tables.tenantRole, "slot");
		}
		return { live, total, states };
	};

	const store: PolicyStore = {
		readActivePointer: () => run(async (tx) => lockPointer(tx, "SHARE")),

		readVersion: (input) => run((tx) => readVersionInTransaction(tx, input.digest)),

		listVersions: async (input) => {
			const limit = pageLimit(input.limit);
			const values: SqlValue[] = [];
			let where = "";
			if (input.cursor !== undefined) {
				const cursor = payloadOf("version", input.cursor);
				values.push(admittedInstant(cursor, "createdAt"), admittedDigest(cursor, "digest"));
				where = `WHERE created_at < $1::text::timestamptz OR (created_at = $1::text::timestamptz AND digest > $2)`;
			}
			values.push(limit + 1);
			return run(async (tx) => {
				const result = await tx.query<SqlRow>(
					`SELECT digest, label, created_at, created_by_type, created_by_id,
  ${exactInstantSql("created_at")} AS exact_instant
FROM ${tx.n.version} ${where}
ORDER BY created_at DESC, digest ASC
LIMIT $${values.length}`,
					values,
				);
				return page(
					result.rows.map((row) => ({
						item: versionSummary(row, tables.version),
						exact: row.exact_instant,
					})),
					limit,
					({ item, exact }) =>
						encodeCursor("version", {
							createdAt: issuedInstant(exact, tables.version, "created_at"),
							digest: item.digest,
						}),
					(rows, nextCursor) => ({
						versions: rows.map(({ item }) => item),
						...(nextCursor ? { nextCursor } : {}),
					}),
				);
			});
		},

		listActivations: async (input) => {
			const limit = pageLimit(input.limit);
			const values: SqlValue[] = [];
			let where = "";
			if (input.cursor !== undefined) {
				values.push(admittedCounter(payloadOf("activation", input.cursor), "generation"));
				where = `WHERE generation < $1::bigint`;
			}
			values.push(limit + 1);
			return run(async (tx) => {
				const result = await tx.query<SqlRow>(
					`SELECT generation::text AS generation, digest, activated_at, activated_by_type, activated_by_id
FROM ${tx.n.activation} ${where}
ORDER BY generation DESC
LIMIT $${values.length}`,
					values,
				);
				return page(
					result.rows.map((row) => storedActivation(row, tables.activation)),
					limit,
					(item) => encodeCursor("activation", { generation: item.generation }),
					(items, nextCursor) => ({ activations: items, ...(nextCursor ? { nextCursor } : {}) }),
				);
			});
		},

		saveVersion: (input) => {
			assertPolicyDigest(input.version.digest);
			assertPolicyAuditEvent(input.audit);
			return run(async (tx) => {
				const inserted = first(
					await tx.query<SqlRow>(
						`INSERT INTO ${tx.n.version} (digest, document, label, created_at, created_by_type, created_by_id)
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (digest) DO NOTHING
RETURNING digest`,
						[
							input.version.digest,
							input.version.document,
							input.version.label ?? null,
							input.version.createdAt,
							input.version.createdBy.type,
							input.version.createdBy.id,
						],
					),
				);
				if (!inserted) return "exists" as const;
				await insertAudit(tx, input.audit);
				return "saved" as const;
			});
		},

		activate: (input) => {
			assertPolicyDigest(input.digest);
			assertPolicyAuditEvent(input.audit);
			return run(async (tx) => {
				const pointer = await lockPointer(tx, "UPDATE");
				if (!sameCounter(pointer.generation, input.expectedGeneration)) {
					return { status: "conflict" as const, generation: pointer.generation };
				}
				if (pointer.digest !== null && pointer.digest === input.digest) {
					return { status: "already_active" as const, generation: pointer.generation };
				}
				const stored = first(
					await tx.query<SqlRow>(`SELECT document FROM ${tx.n.version} WHERE digest = $1`, [
						input.digest,
					]),
				);
				if (!stored) return { status: "not_found" as const };
				if ((parseCounter(pointer.generation) ?? 0n) >= MAX_POLICY_COUNTER) {
					return { status: "exhausted" as const };
				}
				// HW-8 (v3 §5 row 2): the catalog loaded now, AFTER G X, decides. Zero entries is the
				// verified flat state; otherwise this legacy-shaped call is the qualified publisher and
				// every registered relation must stay compatible, or nothing is published.
				const document = asString(stored.document);
				if (document === undefined) throw new PolicyStoreRowError(tables.version, "document");
				await assertPostgresPublicationCompatible(tx, tx.captured, document);
				const next = first(
					await tx.query<SqlRow>(
						`UPDATE ${tx.n.active}
SET generation = generation + 1, digest = $1, activated_at = $2
WHERE singleton AND generation < ${COUNTER_LIMIT}
RETURNING generation::text AS generation`,
						[input.digest, input.activatedAt],
					),
				);
				const generation = next && asString(next.generation);
				if (!generation || parseCounter(generation) === undefined)
					return { status: "exhausted" as const };
				await tx.query(
					`INSERT INTO ${tx.n.activation} (generation, digest, activated_at, activated_by_type, activated_by_id)
VALUES ($1::bigint, $2, $3, $4, $5)`,
					[
						generation,
						input.digest,
						input.activatedAt,
						input.activatedBy.type,
						input.activatedBy.id,
					],
				);
				await insertAudit(tx, input.audit);
				return { status: "activated" as const, generation };
			});
		},

		readTenantRolesRevision: (input) =>
			run(async (tx) => {
				const row = first(
					await tx.query<SqlRow>(
						`SELECT revision::text AS revision FROM ${tx.n.tenantRoleRevision} WHERE tenant_id = $1`,
						[input.tenantId],
					),
				);
				if (!row) return "0";
				return requireCounter(row.revision, tables.tenantRoleRevision, "revision");
			}),

		readTenantRoles: (input) => run((tx) => readTenantRolesInTransaction(tx, input.tenantId)),

		writeTenantRole: (input) => {
			assertPolicyTenantId(input.role.tenantId);
			assertPolicyAuditEventFields(input.audit);
			return run(async (tx) => {
				const pointer = await lockPointer(tx, "SHARE");
				await ensureRevision(tx, input.role.tenantId);
				const current = await lockRevision(tx, input.role.tenantId);
				const existing = first(
					await tx.query<SqlRow>(
						`SELECT deleted_at FROM ${tx.n.tenantRole}
WHERE tenant_id = $1 AND resource_type = $2 AND name = $3`,
						[input.role.tenantId, input.role.resourceType, input.role.name],
					),
				);
				if (existing && existing.deleted_at !== null && existing.deleted_at !== undefined) {
					return { status: "retired" as const };
				}
				const counts = first(
					await tx.query<SqlRow>(
						`SELECT count(*) FILTER (WHERE deleted_at IS NULL)::text AS live, count(*)::text AS total
FROM ${tx.n.tenantRole} WHERE tenant_id = $1`,
						[input.role.tenantId],
					),
				);
				const adding = existing ? 0 : 1;
				const live = Number(asString(counts?.live) ?? "NaN");
				const total = Number(asString(counts?.total) ?? "NaN");
				if (
					!Number.isInteger(live) ||
					!Number.isInteger(total) ||
					live + adding > MAX_CUSTOM_ROLES_PER_TENANT ||
					total + adding > MAX_CUSTOM_ROLE_RECORDS_PER_TENANT
				) {
					if (!Number.isInteger(live) || !Number.isInteger(total)) {
						throw new PolicyStoreRowError(tables.tenantRole, "count");
					}
					return { status: "too_many" as const };
				}
				if (!sameCounter(pointer.generation, input.expectedGeneration)) {
					return { status: "generation_conflict" as const };
				}
				if (!sameCounter(current, input.expectedRevision)) return { status: "conflict" as const };
				if ((parseCounter(current) ?? 0n) >= MAX_POLICY_COUNTER)
					return { status: "exhausted" as const };
				const next = ((parseCounter(current) ?? 0n) + 1n).toString();
				await tx.query(
					`INSERT INTO ${tx.n.tenantRole} (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id
) VALUES ($1, $2, $3, $4, $5, $6::bigint, $7, $8, $9, $10, $11, $12)
ON CONFLICT (tenant_id, resource_type, name) DO UPDATE SET
  template = EXCLUDED.template,
  rules = EXCLUDED.rules,
  defined_at_revision = EXCLUDED.defined_at_revision,
  updated_at = EXCLUDED.updated_at,
  updated_by_type = EXCLUDED.updated_by_type,
  updated_by_id = EXCLUDED.updated_by_id,
  deleted_at = NULL`,
					[
						input.role.tenantId,
						input.role.resourceType,
						input.role.name,
						input.role.template,
						input.role.rules,
						next,
						input.role.createdAt,
						input.role.createdBy.type,
						input.role.createdBy.id,
						input.role.updatedAt,
						input.role.updatedBy.type,
						input.role.updatedBy.id,
					],
				);
				const bumped = await bumpRevision(tx, input.role.tenantId);
				if (!bumped) throw new Error("policy revision exhausted");
				await insertAudit(tx, input.audit);
				return { status: "applied" as const, revision: bumped };
			});
		},

		deleteTenantRole: (input) => {
			assertPolicyTenantId(input.tenantId);
			assertPolicyAuditEventFields(input.audit);
			return run(async (tx) => {
				await lockPointer(tx, "SHARE");
				await ensureRevision(tx, input.tenantId);
				const current = await lockRevision(tx, input.tenantId);
				const existing = first(
					await tx.query<SqlRow>(
						`SELECT deleted_at FROM ${tx.n.tenantRole}
WHERE tenant_id = $1 AND resource_type = $2 AND name = $3`,
						[input.tenantId, input.resourceType, input.name],
					),
				);
				if (!existing || (existing.deleted_at !== null && existing.deleted_at !== undefined)) {
					return { status: "not_found" as const };
				}
				if (!sameCounter(current, input.expectedRevision)) return { status: "conflict" as const };
				if ((parseCounter(current) ?? 0n) >= MAX_POLICY_COUNTER)
					return { status: "exhausted" as const };
				await tx.query(
					`UPDATE ${tx.n.tenantRole}
SET deleted_at = $4, updated_at = $4, updated_by_type = $5, updated_by_id = $6
WHERE tenant_id = $1 AND resource_type = $2 AND name = $3 AND deleted_at IS NULL`,
					[
						input.tenantId,
						input.resourceType,
						input.name,
						input.deletedAt,
						input.deletedBy.type,
						input.deletedBy.id,
					],
				);
				const bumped = await bumpRevision(tx, input.tenantId);
				if (!bumped) throw new Error("policy revision exhausted");
				await insertAudit(tx, input.audit);
				return { status: "applied" as const, revision: bumped };
			});
		},

		writeTenantRoleSet: (input) => {
			assertTenantRoleSetWrite(input);
			return run(async (tx) => {
				// The same locks as writeTenantRole: the pointer FOR SHARE, so a publish waits or
				// conflicts, then the tenant's revision row FOR UPDATE.
				// The fences first, as in the memory and SQLite stores: a concurrent role write or
				// publish is a conflict, never a refusal judged against rows the caller did not read.
				// The generation is compared before the tenant's revision row is created, so a refused
				// write leaves no row behind.
				// Every refusal is decided before the tenant's revision row is created, so a refused
				// write leaves the store unchanged. The locks keep writeTenantRole's order: the pointer,
				// then the tenant's revision row (an existing one now; a new one once it is inserted).
				const pointer = await lockPointer(tx, "SHARE");
				if (!sameCounter(pointer.generation, input.expectedGeneration)) {
					return { status: "generation_conflict" as const };
				}
				const existing = first(
					await tx.query<SqlRow>(
						`SELECT revision::text AS revision FROM ${tx.n.tenantRoleRevision} WHERE tenant_id = $1 FOR UPDATE`,
						[input.tenantId],
					),
				);
				const current = existing
					? requireCounter(existing.revision, tables.tenantRoleRevision, "revision")
					: "0";
				if (!sameCounter(current, input.expectedRevision)) return { status: "conflict" as const };
				if ((parseCounter(current) ?? 0n) >= MAX_POLICY_COUNTER)
					return { status: "exhausted" as const };
				const keys = [...input.define, ...input.remove];
				// PostgreSQL text cannot hold U+0000, so a query that names such a type fails. The roles
				// before the first one are read and judged on their own: their refusal comes first.
				const nulAt = keys.findIndex((role) => role.resourceType.includes("\0"));
				let live = 0;
				let total = 0;
				let baseCounts: { readonly live: number; readonly total: number } | undefined;
				let offset = 0;
				for (const group of nulAt > 0 ? [keys.slice(0, nulAt), keys.slice(nulAt)] : [keys]) {
					const stored = await readRoleStates(tx, input.tenantId, group, baseCounts);
					if (!baseCounts) {
						baseCounts = { live: stored.live, total: stored.total };
						({ live, total } = stored);
					}
					for (const [slot, state] of stored.states.entries()) {
						const index = offset + slot;
						if (index < input.define.length) {
							if (state === "tombstoned") return { status: "retired" as const };
							if (state === undefined) {
								live += 1;
								total += 1;
							}
						} else {
							if (state !== "live") return { status: "not_found" as const };
							live -= 1;
						}
					}
					offset += group.length;
				}
				if (live > MAX_CUSTOM_ROLES_PER_TENANT || total > MAX_CUSTOM_ROLE_RECORDS_PER_TENANT) {
					return { status: "too_many" as const };
				}
				if (!existing) {
					// A tenant with no row yet: insert it. The insert itself answers whether this
					// transaction created the row; when another writer's row is already there, nothing
					// is inserted and the answer is the conflict, with nothing written. (Under
					// SERIALIZABLE, PostgreSQL may instead fail the insert with a serialization error
					// when that row was committed after this snapshot; the store's retry then reads it
					// and answers the same conflict.)
					const inserted = await tx.query<SqlRow>(
						`INSERT INTO ${tx.n.tenantRoleRevision} (tenant_id, revision) VALUES ($1, 0)
ON CONFLICT (tenant_id) DO NOTHING RETURNING revision::text AS revision`,
						[input.tenantId],
					);
					if (inserted.rows.length !== 1) return { status: "conflict" as const };
				}
				const next = ((parseCounter(current) ?? 0n) + 1n).toString();
				for (const role of input.define) {
					await tx.query(
						`INSERT INTO ${tx.n.tenantRole} (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id
) VALUES ($1, $2, $3, $4, $5, $6::bigint, $7, $8, $9, $10, $11, $12)
ON CONFLICT (tenant_id, resource_type, name) DO UPDATE SET
  template = EXCLUDED.template,
  rules = EXCLUDED.rules,
  defined_at_revision = EXCLUDED.defined_at_revision,
  updated_at = EXCLUDED.updated_at,
  updated_by_type = EXCLUDED.updated_by_type,
  updated_by_id = EXCLUDED.updated_by_id,
  deleted_at = NULL`,
						[
							input.tenantId,
							role.resourceType,
							role.name,
							role.template,
							role.rules,
							next,
							role.createdAt,
							role.createdBy.type,
							role.createdBy.id,
							role.updatedAt,
							role.updatedBy.type,
							role.updatedBy.id,
						],
					);
				}
				for (const role of input.remove) {
					await tx.query(
						`UPDATE ${tx.n.tenantRole}
SET deleted_at = $4, updated_at = $4, updated_by_type = $5, updated_by_id = $6
WHERE tenant_id = $1 AND resource_type = $2 AND name = $3 AND deleted_at IS NULL`,
						[
							input.tenantId,
							role.resourceType,
							role.name,
							input.removedAt,
							input.removedBy.type,
							input.removedBy.id,
						],
					);
				}
				const bumped = await bumpRevision(tx, input.tenantId);
				if (!bumped) throw new Error("policy revision exhausted");
				for (const event of input.audit) await insertAudit(tx, event);
				return { status: "applied" as const, revision: bumped };
			});
		},

		listAudit: async (input) => {
			const limit = pageLimit(input.limit);
			const values: SqlValue[] = [];
			const filters: string[] = [];
			if (input.tenantId !== undefined) {
				values.push(input.tenantId);
				filters.push(`tenant_id = $${values.length}`);
			}
			if (input.cursor !== undefined) {
				const cursor = payloadOf("audit", input.cursor);
				values.push(admittedInstant(cursor, "occurredAt"), admittedAuditId(cursor, "id"));
				const time = `$${values.length - 1}::text::timestamptz`;
				const id = `$${values.length}`;
				filters.push(`(occurred_at < ${time} OR (occurred_at = ${time} AND event_id < ${id}))`);
			}
			values.push(limit + 1);
			const where = filters.length === 0 ? "" : `WHERE ${filters.join(" AND ")}`;
			return run(async (tx) => {
				const result = await tx.query<SqlRow>(
					`SELECT event_id, tenant_id, action, digest, generation::text AS generation,
  resource_type, role_name, actor_type, actor_id, occurred_at,
  ${exactInstantSql("occurred_at")} AS exact_instant
FROM ${tx.n.audit} ${where}
ORDER BY occurred_at DESC, event_id DESC
LIMIT $${values.length}`,
					values,
				);
				return page(
					result.rows.map((row) => ({
						item: storedAudit(row, tables.audit),
						exact: row.exact_instant,
					})),
					limit,
					({ item, exact }) =>
						encodeCursor("audit", {
							occurredAt: issuedInstant(exact, tables.audit, "occurred_at"),
							id: item.id,
						}),
					(rows, nextCursor) => ({
						events: rows.map(({ item }) => item),
						...(nextCursor ? { nextCursor } : {}),
					}),
				);
			});
		},

		listTenantsWithCustomRoles: async (input) => {
			const limit = pageLimit(input.limit);
			const values: SqlValue[] = [];
			let where = "";
			if (input.cursor !== undefined) {
				values.push(admittedOpaqueId(payloadOf("tenant", input.cursor), "tenantId"));
				where = `WHERE tenant_id > $1`;
			}
			values.push(limit + 1);
			return run(async (tx) => {
				const result = await tx.query<SqlRow>(
					`SELECT tenant_id FROM (
  SELECT DISTINCT tenant_id FROM ${tx.n.tenantRole}
) tenants ${where}
ORDER BY tenant_id ASC
LIMIT $${values.length}`,
					values,
				);
				const tenantIds = result.rows.map((row) =>
					requireTenantId(row.tenant_id, tables.tenantRole),
				);
				return page(
					tenantIds,
					limit,
					(tenantId) => encodeCursor("tenant", { tenantId }),
					(items, nextCursor) => ({ tenantIds: items, ...(nextCursor ? { nextCursor } : {}) }),
				);
			});
		},
	};
	// A known qualified issuer is registered for inherited reads (legacy stores never are).
	if (policyStoreId !== undefined) registerQualifiedPolicyIssuer(store, policyStoreId);
	policyAuthorities.set(
		store,
		Object.freeze({
			executor,
			policyStoreId,
			fence: createPostgresPolicyFence({
				tablePrefix,
				...(schema === undefined ? {} : { schema }),
			}),
			async readInTransaction(raw: ParameterizedSqlExecutor, tenantId: string) {
				assertPolicyTenantId(tenantId);
				const tx = await captureTransaction(raw, tablePrefix, schema);
				const pointer = pointerFrom(
					first(
						await tx.query<SqlRow>(
							`SELECT generation::text AS generation, digest FROM ${tx.n.active} WHERE singleton`,
						),
					),
					tables.active,
				);
				const stored =
					pointer.digest === null ? undefined : await readVersionInTransaction(tx, pointer.digest);
				const tenantRoles = await readTenantRolesInTransaction(tx, tenantId);
				return Object.freeze({ pointer, version: stored, tenantRoles });
			},
		}),
	);
	return store;
}

function pageLimit(limit: number): number {
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_POLICY_PAGE_LIMIT) {
		throw new PolicyAdministrationError(
			"INVALID_LIMIT",
			`limit must be an integer from 1 to ${MAX_POLICY_PAGE_LIMIT}`,
		);
	}
	return limit;
}

function page<T, TPage>(
	rows: readonly T[],
	limit: number,
	cursorOf: (item: T) => string,
	finish: (items: readonly T[], nextCursor: string | undefined) => TPage,
): TPage {
	const items = rows.length > limit ? rows.slice(0, limit) : rows;
	const last = rows.length > limit ? items[items.length - 1] : undefined;
	return finish(items, last === undefined ? undefined : cursorOf(last));
}

function encodeCursor(kind: string, payload: unknown): string {
	const cursor = Buffer.from(JSON.stringify({ v: 1, kind, payload }), "utf8").toString("base64url");
	if (cursor.length > MAX_POLICY_CURSOR_LENGTH) {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	return cursor;
}

/**
 * The payload of a cursor of this kind. Every list method decodes its cursor before it opens a
 * transaction, so a refusal does not depend on the rows.
 */
function decodeCursor(kind: string, cursor: unknown): unknown {
	if (
		typeof cursor !== "string" ||
		cursor.length === 0 ||
		cursor.length > MAX_POLICY_CURSOR_LENGTH
	) {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	try {
		const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
		if (!isRecord(parsed) || parsed.v !== 1 || parsed.kind !== kind) throw new Error("cursor");
		return parsed.payload;
	} catch (error) {
		if (error instanceof PolicyAdministrationError) throw error;
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

function payloadOf(kind: string, cursor: unknown): Record<string, unknown> {
	const payload = decodeCursor(kind, cursor);
	if (!isRecord(payload)) {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	return payload;
}

/** PostgreSQL cannot store NUL in text, so no issued field holds one and no query may be sent one. */
function textField(payload: Record<string, unknown>, key: string): string {
	const value = payload[key];
	if (typeof value !== "string" || value.length === 0 || value.includes("\u0000")) {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	return value;
}

function admittedCounter(payload: Record<string, unknown>, key: string): string {
	const value = textField(payload, key);
	if (parseCounter(value) === undefined) {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	return value;
}

function admittedOpaqueId(payload: Record<string, unknown>, key: string): string {
	const value = textField(payload, key);
	if (!validOpaqueId(value)) {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	return value;
}

function admittedAuditId(payload: Record<string, unknown>, key: string): string {
	const value = textField(payload, key);
	if (!validAuditEventId(value)) {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	return value;
}

/**
 * The instant a cursor carries, from `exactInstantSql` text. Whole milliseconds, which is what
 * Rolebook writes, keep the three digits of `toISOString()` that earlier versions issue and accept.
 * A row without that text cannot be continued after: no cursor the store accepts names its instant.
 */
function issuedInstant(exact: unknown, table: string, column: string): string {
	const text = asString(exact);
	if (text === undefined || text.length === 0) throw new PolicyStoreRowError(table, column);
	return text.endsWith("000Z") ? `${text.slice(0, -4)}Z` : text;
}

/**
 * An instant in one of the two forms the store issues (`issuedInstant`): three fractional digits, or
 * six that do not end in `000`. The query binds it as text, because postgres.js sends a
 * `timestamptz` parameter through a `Date`, which drops the microseconds.
 *
 * A cursor of an earlier version always has three digits, also for a row with microseconds. It
 * continues after that millisecond, as it did when it was issued: it leaves out rows not listed yet
 * that share the millisecond and have a microsecond part.
 */
function admittedInstant(payload: Record<string, unknown>, key: string): string {
	const value = textField(payload, key);
	const [, milliseconds, microseconds] =
		/^(?!0000)(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3})(\d{3})?Z$/.exec(value) ?? [];
	const instant = new Date(`${milliseconds}Z`);
	if (
		microseconds === "000" ||
		Number.isNaN(instant.getTime()) ||
		instant.toISOString() !== `${milliseconds}Z`
	) {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	return value;
}

function admittedDigest(payload: Record<string, unknown>, key: string): string {
	const value = textField(payload, key);
	if (!POLICY_DIGEST.test(value)) {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	return value;
}

function requireTenantId(value: unknown, table: string): string {
	const tenantId = asString(value);
	if (!validOpaqueId(tenantId)) throw new PolicyStoreRowError(table, "tenant_id");
	return tenantId;
}

function sameCounter(left: string, right: string): boolean {
	const parsed = parseCounter(left);
	return parsed !== undefined && parsed === parseCounter(right);
}

function requireCounter(value: unknown, table: string, column: string): string {
	const text = asString(value);
	if (text === undefined || parseCounter(text) === undefined) {
		throw new PolicyStoreRowError(table, column);
	}
	return text;
}

function pointerFrom(row: SqlRow | undefined, table: string): ActivePolicyPointer {
	if (!row) throw new PolicyStoreRowError(table, "active pointer is missing");
	const generation = requireCounter(row.generation, table, "generation");
	if (row.digest === null || row.digest === undefined) return { generation, digest: null };
	if (typeof row.digest !== "string" || !POLICY_DIGEST.test(row.digest) || generation === "0") {
		throw new PolicyStoreRowError(table, "digest");
	}
	return { generation, digest: row.digest };
}

function ref(row: SqlRow, typeKey: string, idKey: string, table: string): ResourceRef {
	const type = asString(row[typeKey]);
	const id = asString(row[idKey]);
	if (!type || !id) throw new PolicyStoreRowError(table, typeKey);
	return { type, id };
}

function instant(value: unknown, table: string, column: string): Date {
	const parsed = asDate(value);
	if (!parsed) throw new PolicyStoreRowError(table, column);
	return parsed;
}

function storedVersion(row: SqlRow, table: string): StoredPolicyVersion {
	const digest = asString(row.digest);
	const document = asString(row.document);
	if (!digest || !POLICY_DIGEST.test(digest) || document === undefined) {
		throw new PolicyStoreRowError(table, "digest");
	}
	const label = row.label === null || row.label === undefined ? undefined : asString(row.label);
	if (row.label !== null && row.label !== undefined && label === undefined) {
		throw new PolicyStoreRowError(table, "label");
	}
	return {
		digest,
		document,
		...(label === undefined ? {} : { label }),
		createdAt: instant(row.created_at, table, "created_at"),
		createdBy: ref(row, "created_by_type", "created_by_id", table),
	};
}

function versionSummary(row: SqlRow, table: string): PolicyVersionSummary {
	const stored = storedVersion({ ...row, document: "" }, table);
	return {
		digest: stored.digest,
		...(stored.label === undefined ? {} : { label: stored.label }),
		createdAt: stored.createdAt,
		createdBy: stored.createdBy,
	};
}

function storedActivation(row: SqlRow, table: string): PolicyActivation {
	const digest = asString(row.digest);
	if (!digest || !POLICY_DIGEST.test(digest)) throw new PolicyStoreRowError(table, "digest");
	return {
		generation: requireCounter(row.generation, table, "generation"),
		digest,
		activatedAt: instant(row.activated_at, table, "activated_at"),
		activatedBy: ref(row, "activated_by_type", "activated_by_id", table),
	};
}

type StoredRoleState = "live" | "tombstoned";

interface StoredRoleStates {
	readonly live: number;
	readonly total: number;
	/** One per role the set names, `define` then `remove`; `undefined` when the role has no row. */
	readonly states: readonly (StoredRoleState | undefined)[];
}

function lookupState(value: unknown, table: string): StoredRoleState | undefined {
	if (value === "missing") return undefined;
	if (value === "live" || value === "tombstoned") return value;
	throw new PolicyStoreRowError(table, "state");
}

/** A safe integer from zero up, returned as a number, a bigint or canonical decimal text. */
function nonNegativeInteger(value: unknown): number | undefined {
	const text = asString(value);
	if (text === undefined || !/^(0|[1-9][0-9]*)$/.test(text)) return undefined;
	const parsed = Number(text);
	return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function storedRole(row: SqlRow, table: string): StoredCustomRole | UndecodableCustomRole {
	const resourceType = asString(row.resource_type);
	const name = asString(row.name);
	if (!resourceType || !name) throw new PolicyStoreRowError(table, "name");
	const tenantId = requireTenantId(row.tenant_id, table);
	try {
		const defined = parseCounter(asString(row.defined_at_revision) ?? "");
		const template = asString(row.template);
		const rules = asString(row.rules);
		if (defined === undefined || defined <= 0n || !template || rules === undefined)
			throw new Error("role");
		const deletedAt =
			row.deleted_at === null || row.deleted_at === undefined
				? undefined
				: instant(row.deleted_at, table, "deleted_at");
		return {
			tenantId,
			resourceType,
			name: name as CustomRoleLabel,
			template,
			rules,
			definedAtRevision: defined.toString(),
			createdAt: instant(row.created_at, table, "created_at"),
			createdBy: ref(row, "created_by_type", "created_by_id", table),
			updatedAt: instant(row.updated_at, table, "updated_at"),
			updatedBy: ref(row, "updated_by_type", "updated_by_id", table),
			...(deletedAt === undefined ? {} : { deletedAt }),
		};
	} catch (error) {
		if (error instanceof PolicyStoreRowError) return { resourceType, name, undecodable: true };
		return { resourceType, name, undecodable: true };
	}
}

function storedAudit(row: SqlRow, table: string): PolicyAuditEvent {
	const id = asString(row.event_id);
	const action = asString(row.action);
	if (
		!id ||
		!validAuditEventId(id) ||
		!action ||
		!AUDIT_ACTIONS.has(action as PolicyAuditEvent["action"])
	) {
		throw new PolicyStoreRowError(table, "event_id");
	}
	const generation =
		row.generation === null || row.generation === undefined
			? undefined
			: requireCounter(row.generation, table, "generation");
	const digest = row.digest === null || row.digest === undefined ? undefined : asString(row.digest);
	if (
		row.digest !== null &&
		row.digest !== undefined &&
		(digest === undefined || !POLICY_DIGEST.test(digest))
	) {
		throw new PolicyStoreRowError(table, "digest");
	}
	const tenantId =
		row.tenant_id === null || row.tenant_id === undefined
			? undefined
			: requireTenantId(row.tenant_id, table);
	const resourceType = optionalText(row.resource_type, table, "resource_type");
	const roleName = optionalText(row.role_name, table, "role_name");
	return {
		id,
		...(tenantId === undefined ? {} : { tenantId }),
		action: action as PolicyAuditEvent["action"],
		...(digest === undefined ? {} : { digest }),
		...(generation === undefined ? {} : { generation }),
		...(resourceType === undefined ? {} : { resourceType }),
		...(roleName === undefined ? {} : { roleName }),
		actor: ref(row, "actor_type", "actor_id", table),
		occurredAt: instant(row.occurred_at, table, "occurred_at"),
	};
}

function optionalText(value: unknown, table: string, column: string): string | undefined {
	if (value === null || value === undefined) return undefined;
	const text = asString(value);
	if (text === undefined) throw new PolicyStoreRowError(table, column);
	return text;
}

/** First-party transaction reader bound to the original store/executor; never invokes retrying store methods. */
export interface PostgresPolicyAuthority {
	readonly executor: ParameterizedSqlExecutor;
	/** The explicit qualified issuer, or `undefined` for a legacy (search-path) store. */
	readonly policyStoreId: string | undefined;
	readonly fence: PostgresPolicyFence;
	readInTransaction(
		tx: ParameterizedSqlExecutor,
		tenantId: string,
	): Promise<{
		readonly pointer: ActivePolicyPointer;
		readonly version: StoredPolicyVersion | undefined;
		readonly tenantRoles: TenantCustomRoles;
	}>;
}
const policyAuthorities = new WeakMap<PolicyStore, PostgresPolicyAuthority>();
export function getPostgresPolicyAuthority(store: PolicyStore): PostgresPolicyAuthority {
	const authority = policyAuthorities.get(store);
	if (!authority)
		throw new TypeError("Protected writes require the original PostgreSQL policy store");
	return authority;
}
