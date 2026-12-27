import type { ResourceRef } from "@rolebook/core";
import {
	type ActivePolicyPointer,
	assertPolicyAuditEvent,
	assertPolicyAuditEventFields,
	assertPolicyDigest,
	assertPolicyTenantId,
	assertTenantRoleSetWrite,
	CUSTOM_ROLE_LABEL,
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
	type TenantRoleSetWrite,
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
	assertSqlitePublicationCompatible,
	captureSqlitePolicyStore,
	policyCatalogMigrations,
	policyRollbackMigrations,
} from "./policy-catalog.js";
import { asDate, asString, epochMilliseconds, first } from "./rows.js";
import {
	quoteIdentifier,
	type ResourceSharingMigration,
	type ResourceSharingRollbackMigration,
} from "./schema.js";
import {
	type ImmediateRetryOptions,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	type SqlValue,
	withDeferredRetry,
	withImmediateRetry,
} from "./sql.js";

const COUNTER_LIMIT = "9223372036854775807";
const AUDIT_ACTIONS = new Set<PolicyAuditEvent["action"]>([
	"policy.version_saved",
	"policy.activated",
	"custom_role.defined",
	"custom_role.deleted",
]);
const LONE_SURROGATE =
	/(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?:[^\uDC00-\uDFFF]|$)/;

/**
 * Whether a resource type may read back as other text than it was written: UTF-8 has no spelling for
 * a lone surrogate, and SQLite takes a leading byte order mark of a UTF-16 binding, in either byte
 * order, as the encoding of the rest.
 */
function mayReadBackChanged(resourceType: string): boolean {
	return (
		LONE_SURROGATE.test(resourceType) ||
		resourceType.startsWith("\ufeff") ||
		resourceType.startsWith("\ufffe")
	);
}

export interface PolicyStoreTableNames {
	readonly version: string;
	readonly active: string;
	readonly activation: string;
	readonly tenantRole: string;
	readonly tenantRoleRevision: string;
	readonly audit: string;
}

export function policyStoreTables(tablePrefix = "rolebook"): PolicyStoreTableNames {
	const tables: PolicyStoreTableNames = {
		version: `${tablePrefix}_policy_version`,
		active: `${tablePrefix}_policy_active`,
		activation: `${tablePrefix}_policy_activation`,
		tenantRole: `${tablePrefix}_tenant_role`,
		tenantRoleRevision: `${tablePrefix}_tenant_role_revision`,
		audit: `${tablePrefix}_policy_audit`,
	};
	for (const name of Object.values(tables)) quoteIdentifier(name);
	quoteIdentifier(`${tables.version}_created_idx`);
	quoteIdentifier(`${tables.audit}_tenant_idx`);
	return Object.freeze(tables);
}

export function createPolicyStoreMigrations(options?: {
	readonly tablePrefix?: string;
}): readonly ResourceSharingMigration[] {
	const tables = policyStoreTables(options?.tablePrefix);
	const version = quoteIdentifier(tables.version);
	const active = quoteIdentifier(tables.active);
	const activation = quoteIdentifier(tables.activation);
	const tenantRole = quoteIdentifier(tables.tenantRole);
	const revision = quoteIdentifier(tables.tenantRoleRevision);
	const audit = quoteIdentifier(tables.audit);
	const versionIndex = quoteIdentifier(`${tables.version}_created_idx`);
	const auditIndex = quoteIdentifier(`${tables.audit}_tenant_idx`);
	const step = (table: string, sql: string): ResourceSharingMigration => ({
		name: `policy-store:${table}`,
		sql,
	});
	return Object.freeze([
		step(
			tables.version,
			`CREATE TABLE IF NOT EXISTS ${version} (
  digest TEXT PRIMARY KEY NOT NULL CHECK (digest GLOB 'sha256:*' AND length(digest) = 71),
  document TEXT NOT NULL CHECK (length(document) <= 1048576),
  label TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 128),
  created_at INTEGER NOT NULL,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL
) STRICT`,
		),
		step(
			`${tables.version}_created_idx`,
			`CREATE INDEX IF NOT EXISTS ${versionIndex} ON ${version} (created_at DESC, digest)`,
		),
		step(
			tables.active,
			`CREATE TABLE IF NOT EXISTS ${active} (
  singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  digest TEXT REFERENCES ${version} (digest) ON DELETE RESTRICT,
  activated_at INTEGER,
  CHECK ((generation = 0) = (digest IS NULL))
) STRICT`,
		),
		step(
			`${tables.active}:seed`,
			`INSERT OR IGNORE INTO ${active} (singleton, generation, digest) VALUES (1, 0, NULL)`,
		),
		step(
			tables.activation,
			`CREATE TABLE IF NOT EXISTS ${activation} (
  generation INTEGER PRIMARY KEY NOT NULL CHECK (generation > 0),
  digest TEXT NOT NULL REFERENCES ${version} (digest) ON DELETE RESTRICT,
  activated_at INTEGER NOT NULL,
  activated_by_type TEXT NOT NULL,
  activated_by_id TEXT NOT NULL
) STRICT`,
		),
		step(
			tables.tenantRoleRevision,
			`CREATE TABLE IF NOT EXISTS ${revision} (
  tenant_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 0)
) STRICT`,
		),
		step(
			tables.tenantRole,
			`CREATE TABLE IF NOT EXISTS ${tenantRole} (
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  name TEXT NOT NULL CHECK (name GLOB 'custom:[a-z]*'),
  template TEXT NOT NULL,
  rules TEXT NOT NULL,
  defined_at_revision INTEGER NOT NULL CHECK (defined_at_revision > 0),
  created_at INTEGER NOT NULL,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by_type TEXT NOT NULL,
  updated_by_id TEXT NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (tenant_id, resource_type, name)
) STRICT`,
		),
		step(
			tables.audit,
			`CREATE TABLE IF NOT EXISTS ${audit} (
  event_id TEXT PRIMARY KEY NOT NULL CHECK (length(event_id) BETWEEN 1 AND 256),
  tenant_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('policy.version_saved','policy.activated','custom_role.defined','custom_role.deleted')),
  digest TEXT,
  generation INTEGER,
  resource_type TEXT,
  role_name TEXT,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL
) STRICT`,
		),
		step(
			`${tables.audit}_tenant_idx`,
			`CREATE INDEX IF NOT EXISTS ${auditIndex} ON ${audit} (tenant_id, occurred_at DESC)`,
		),
		// v3 §3: the policy-owned permanent header and append-only hierarchy catalog in `main`.
		...policyCatalogMigrations(options?.tablePrefix),
	]);
}

/**
 * Rollback statements; the FIRST refuses while the hierarchy catalog holds any entry. Run them all
 * in one transaction (`applyPolicyStoreRollbackMigrations`) so the guard and drops are atomic.
 */
export function createPolicyStoreRollbackMigrations(options?: {
	readonly tablePrefix?: string;
}): readonly ResourceSharingRollbackMigration[] {
	policyStoreTables(options?.tablePrefix);
	return policyRollbackMigrations(options?.tablePrefix);
}

/** The guard and every drop in ONE `BEGIN IMMEDIATE` transaction (refused while cataloged). */
export async function applyPolicyStoreRollbackMigrations(
	executor: ParameterizedSqliteExecutor,
	options?: { readonly tablePrefix?: string; readonly retry?: ImmediateRetryOptions },
): Promise<void> {
	const steps = createPolicyStoreRollbackMigrations(options);
	await withImmediateRetry(
		executor,
		async (transaction) => {
			for (const step of steps) await transaction.query(step.sql);
		},
		options?.retry ?? {},
	);
}

/** Apply every policy-store statement in one immediate transaction, then fail closed on drift. */
export async function applyPolicyStoreMigrations(
	executor: ParameterizedSqliteExecutor,
	options?: { readonly tablePrefix?: string; readonly retry?: ImmediateRetryOptions },
): Promise<void> {
	const tables = policyStoreTables(options?.tablePrefix);
	const migrations = createPolicyStoreMigrations(options);
	await withImmediateRetry(
		executor,
		async (transaction) => {
			for (const migration of migrations) await transaction.query(migration.sql);
			await assertPolicyStoreShape(transaction, tables);
		},
		options?.retry ?? {},
	);
}

export type SqlitePolicyFence = (input: {
	readonly executor: ParameterizedSqliteExecutor;
	readonly tenantId: string;
	readonly expectedPolicy: ExpectedPolicy;
}) => Promise<PolicyFenceResult>;

export function createSqlitePolicyFence(options?: {
	readonly tablePrefix?: string;
}): SqlitePolicyFence {
	const tables = policyStoreTables(options?.tablePrefix);
	const active = quoteIdentifier(["main", tables.active]);
	const revision = quoteIdentifier(["main", tables.tenantRoleRevision]);
	const fence: SqlitePolicyFence = async (input) => {
		assertPolicyTenantId(input.tenantId);
		// v3 §2: capture and header-validate the `main` family before the fenced reads.
		await captureSqlitePolicyStore(input.executor, options?.tablePrefix);
		const pointer = first(
			await input.executor.query<SqlRow>(
				`SELECT CAST(generation AS TEXT) AS generation FROM ${active} WHERE singleton = 1`,
			),
		);
		const generation = requireCounter(pointer?.generation, tables.active, "generation");
		const row = first(
			await input.executor.query<SqlRow>(
				`SELECT CAST(revision AS TEXT) AS revision FROM ${revision} WHERE tenant_id = ?`,
				[input.tenantId],
			),
		);
		const current = row ? requireCounter(row.revision, tables.tenantRoleRevision, "revision") : "0";
		if (!sameCounter(generation, input.expectedPolicy.generation))
			return "policy_generation_changed";
		if (!sameCounter(current, input.expectedPolicy.tenantRolesRevision))
			return "tenant_roles_changed";
		return true;
	};
	policyFences.set(fence, active);
	return fence;
}

export interface CreateSqlitePolicyStoreOptions {
	readonly executor: ParameterizedSqliteExecutor;
	readonly tablePrefix?: string;
	readonly busyRetry?: ImmediateRetryOptions;
}

export function createSqlitePolicyStore(options: CreateSqlitePolicyStoreOptions): PolicyStore {
	const tables = policyStoreTables(options.tablePrefix);
	const version = quoteIdentifier(["main", tables.version]);
	const active = quoteIdentifier(["main", tables.active]);
	const activation = quoteIdentifier(["main", tables.activation]);
	const tenantRole = quoteIdentifier(["main", tables.tenantRole]);
	const revisionTable = quoteIdentifier(["main", tables.tenantRoleRevision]);
	const audit = quoteIdentifier(["main", tables.audit]);
	const retry = options.busyRetry;
	const executor = options.executor;

	// v3 §2: every transaction captures and header-validates the family before any outcome.
	const checked =
		(begin: typeof withDeferredRetry) =>
		<T>(operation: (tx: ParameterizedSqliteExecutor) => Promise<T>): Promise<T> =>
			begin(
				executor,
				async (tx) => {
					await captureSqlitePolicyStore(tx, options.tablePrefix);
					return operation(tx);
				},
				retry,
			);

	const read = checked(withDeferredRetry);
	const write = checked(withImmediateRetry);
	const readPointer = async (tx: ParameterizedSqliteExecutor): Promise<ActivePolicyPointer> => {
		const row = first(
			await tx.query<SqlRow>(
				`SELECT CAST(generation AS TEXT) AS generation, digest FROM ${active} WHERE singleton = 1`,
			),
		);
		return pointerFrom(row, tables.active);
	};

	const ensureRevision = (tx: ParameterizedSqliteExecutor, tenantId: string) =>
		tx.query(
			`INSERT INTO ${revisionTable} (tenant_id, revision) VALUES (?, 0) ON CONFLICT (tenant_id) DO NOTHING`,
			[tenantId],
		);

	const lockRevision = async (
		tx: ParameterizedSqliteExecutor,
		tenantId: string,
	): Promise<string> => {
		const row = first(
			await tx.query<SqlRow>(
				`SELECT CAST(revision AS TEXT) AS revision FROM ${revisionTable} WHERE tenant_id = ?`,
				[tenantId],
			),
		);
		return requireCounter(row?.revision, tables.tenantRoleRevision, "revision");
	};

	const bumpRevision = async (
		tx: ParameterizedSqliteExecutor,
		tenantId: string,
	): Promise<string | undefined> => {
		const row = first(
			await tx.query<SqlRow>(
				`UPDATE ${revisionTable} SET revision = revision + 1
WHERE tenant_id = ? AND revision < ${COUNTER_LIMIT}
RETURNING CAST(revision AS TEXT) AS revision`,
				[tenantId],
			),
		);
		const bumped = row && asString(row.revision);
		return bumped && parseCounter(bumped) !== undefined ? bumped : undefined;
	};

	const insertAudit = (tx: ParameterizedSqliteExecutor, event: PolicyAuditEvent) =>
		tx.query(
			`INSERT INTO ${audit} (
  event_id, tenant_id, action, digest, generation, resource_type, role_name, actor_type, actor_id, occurred_at
) VALUES (?, ?, ?, ?, CAST(? AS INTEGER), ?, ?, ?, ?, ?)`,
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
				epochMilliseconds(event.occurredAt),
			],
		);

	const readVersionInTransaction = async (
		tx: ParameterizedSqliteExecutor,
		digest: string,
	): Promise<StoredPolicyVersion | undefined> => {
		const row = first(
			await tx.query<SqlRow>(
				`SELECT digest, document, label, created_at, created_by_type, created_by_id
FROM ${version} WHERE digest = ?`,
				[digest],
			),
		);
		return row ? storedVersion(row, tables.version) : undefined;
	};

	const readTenantRolesInTransaction = async (
		tx: ParameterizedSqliteExecutor,
		tenantId: string,
	): Promise<TenantCustomRoles> => {
		const row = first(
			await tx.query<SqlRow>(
				`SELECT CAST(revision AS TEXT) AS revision FROM ${revisionTable} WHERE tenant_id = ?`,
				[tenantId],
			),
		);
		const current = row ? requireCounter(row.revision, tables.tenantRoleRevision, "revision") : "0";
		const result = await tx.query<SqlRow>(
			`SELECT tenant_id, resource_type, name, template, rules, CAST(defined_at_revision AS TEXT) AS defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id, deleted_at
FROM ${tenantRole}
WHERE tenant_id = ?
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

	const countRoleStates = async (
		tx: ParameterizedSqliteExecutor,
		tenantId: string,
	): Promise<StoredRoleStates> => {
		const counts = first(
			await tx.query<SqlRow>(
				`SELECT CAST(count(*) FILTER (WHERE deleted_at IS NULL) AS TEXT) AS live,
  CAST(count(*) AS TEXT) AS total
FROM ${tenantRole} WHERE tenant_id = ?`,
				[tenantId],
			),
		);
		const live = Number(asString(counts?.live) ?? "NaN");
		const total = Number(asString(counts?.total) ?? "NaN");
		if (!Number.isInteger(live) || !Number.isInteger(total)) {
			throw new PolicyStoreRowError(tables.tenantRole, "count");
		}
		return {
			live,
			total,
			async stateOf(resourceType, name) {
				const row = first(
					await tx.query<SqlRow>(
						`SELECT deleted_at FROM ${tenantRole}
WHERE tenant_id = ? AND resource_type = ? AND name = ?`,
						[tenantId, resourceType, name],
					),
				);
				return row && roleState(row);
			},
		};
	};

	/**
	 * The tenant's role counts and each role's state, for the checks of `writeTenantRoleSet`. One
	 * query reads every row of a tenant within the record limit.
	 */
	const readRoleStates = async (
		tx: ParameterizedSqliteExecutor,
		{ tenantId, define, remove }: TenantRoleSetWrite,
	): Promise<StoredRoleStates> => {
		// Such a type may not match the text of its own row, so let the database compare the keys.
		if ([...define, ...remove].some((role) => mayReadBackChanged(role.resourceType))) {
			return countRoleStates(tx, tenantId);
		}
		const { rows } = await tx.query<SqlRow>(
			`SELECT resource_type, name, deleted_at FROM ${tenantRole}
WHERE tenant_id = ? LIMIT ${MAX_CUSTOM_ROLE_RECORDS_PER_TENANT + 1}`,
			[tenantId],
		);
		// Only rows written outside this store exceed the limit. The page then holds an arbitrary part
		// of them, so count them all and look each role up by its key.
		if (rows.length > MAX_CUSTOM_ROLE_RECORDS_PER_TENANT) return countRoleStates(tx, tenantId);
		const states = new Map<string, Map<string, StoredRoleState>>();
		let live = 0;
		for (const row of rows) {
			// An empty type is valid stored text, unlike an empty name.
			const resourceType = typeof row.resource_type === "string" ? row.resource_type : undefined;
			const name = typeof row.name === "string" && row.name.length > 0 ? row.name : undefined;
			if (resourceType === undefined || name === undefined) {
				throw new PolicyStoreRowError(tables.tenantRole, "name");
			}
			const names = states.get(resourceType) ?? new Map<string, StoredRoleState>();
			if (names.has(name)) throw new PolicyStoreRowError(tables.tenantRole, "duplicate role");
			const state = roleState(row);
			if (state === "live") live += 1;
			names.set(name, state);
			states.set(resourceType, names);
		}
		return {
			live,
			total: rows.length,
			stateOf: async (resourceType, name) => states.get(resourceType)?.get(name),
		};
	};

	const store: PolicyStore = {
		readActivePointer: () => read(async (tx) => readPointer(tx)),

		readVersion: (input) => read((tx) => readVersionInTransaction(tx, input.digest)),

		listVersions: async (input) => {
			const limit = pageLimit(input.limit);
			const values: SqlValue[] = [];
			let where = "";
			if (input.cursor !== undefined) {
				const cursor = payloadOf("version", input.cursor);
				const createdAt = admittedInstant(cursor, "createdAt");
				values.push(createdAt, createdAt, admittedDigest(cursor, "digest"));
				where = `WHERE created_at < ? OR (created_at = ? AND digest > ?)`;
			}
			values.push(limit + 1);
			return read(async (tx) => {
				const result = await tx.query<SqlRow>(
					`SELECT digest, label, created_at, created_by_type, created_by_id
FROM ${version} ${where}
ORDER BY created_at DESC, digest ASC
LIMIT ?`,
					values,
				);
				return page(
					result.rows.map((row) => versionSummary(row, tables.version)),
					limit,
					(item) =>
						encodeCursor("version", {
							createdAt: item.createdAt.toISOString(),
							digest: item.digest,
						}),
					(items, nextCursor) => ({ versions: items, ...(nextCursor ? { nextCursor } : {}) }),
				);
			});
		},

		listActivations: async (input) => {
			const limit = pageLimit(input.limit);
			const values: SqlValue[] = [];
			let where = "";
			if (input.cursor !== undefined) {
				values.push(admittedCounter(payloadOf("activation", input.cursor), "generation"));
				where = `WHERE generation < CAST(? AS INTEGER)`;
			}
			values.push(limit + 1);
			return read(async (tx) => {
				const result = await tx.query<SqlRow>(
					`SELECT CAST(generation AS TEXT) AS generation, digest, activated_at, activated_by_type, activated_by_id
FROM ${activation} ${where}
ORDER BY generation DESC
LIMIT ?`,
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
			return write(async (tx) => {
				const inserted = first(
					await tx.query<SqlRow>(
						`INSERT INTO ${version} (digest, document, label, created_at, created_by_type, created_by_id)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (digest) DO NOTHING
RETURNING digest`,
						[
							input.version.digest,
							input.version.document,
							input.version.label ?? null,
							epochMilliseconds(input.version.createdAt),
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
			return write(async (tx) => {
				const pointer = await readPointer(tx);
				if (!sameCounter(pointer.generation, input.expectedGeneration)) {
					return { status: "conflict" as const, generation: pointer.generation };
				}
				if (pointer.digest !== null && pointer.digest === input.digest) {
					return { status: "already_active" as const, generation: pointer.generation };
				}
				const stored = first(
					await tx.query<SqlRow>(`SELECT document FROM ${version} WHERE digest = ?`, [
						input.digest,
					]),
				);
				if (!stored) return { status: "not_found" as const };
				if ((parseCounter(pointer.generation) ?? 0n) >= MAX_POLICY_COUNTER) {
					return { status: "exhausted" as const };
				}
				// HW-8 (v3 §5 row 2): the catalog read under the BEGIN IMMEDIATE lock decides; zero
				// entries is the verified flat state, otherwise this is the qualified publisher.
				const document = asString(stored.document);
				if (document === undefined) throw new PolicyStoreRowError(tables.version, "document");
				await assertSqlitePublicationCompatible(
					tx,
					await captureSqlitePolicyStore(tx, options.tablePrefix),
					document,
				);
				const next = first(
					await tx.query<SqlRow>(
						`UPDATE ${active}
SET generation = generation + 1, digest = ?, activated_at = ?
WHERE singleton = 1 AND generation < ${COUNTER_LIMIT}
RETURNING CAST(generation AS TEXT) AS generation`,
						[input.digest, epochMilliseconds(input.activatedAt)],
					),
				);
				const generation = next && asString(next.generation);
				if (!generation || parseCounter(generation) === undefined)
					return { status: "exhausted" as const };
				await tx.query(
					`INSERT INTO ${activation} (generation, digest, activated_at, activated_by_type, activated_by_id)
VALUES (CAST(? AS INTEGER), ?, ?, ?, ?)`,
					[
						generation,
						input.digest,
						epochMilliseconds(input.activatedAt),
						input.activatedBy.type,
						input.activatedBy.id,
					],
				);
				await insertAudit(tx, input.audit);
				return { status: "activated" as const, generation };
			});
		},

		readTenantRolesRevision: (input) =>
			read(async (tx) => {
				const row = first(
					await tx.query<SqlRow>(
						`SELECT CAST(revision AS TEXT) AS revision FROM ${revisionTable} WHERE tenant_id = ?`,
						[input.tenantId],
					),
				);
				if (!row) return "0";
				return requireCounter(row.revision, tables.tenantRoleRevision, "revision");
			}),

		readTenantRoles: (input) => read((tx) => readTenantRolesInTransaction(tx, input.tenantId)),

		writeTenantRole: (input) => {
			assertPolicyTenantId(input.role.tenantId);
			assertPolicyAuditEventFields(input.audit);
			return write(async (tx) => {
				if (!CUSTOM_ROLE_LABEL.test(input.role.name)) {
					throw new PolicyStoreRowError(tables.tenantRole, "name");
				}
				const pointer = await readPointer(tx);
				await ensureRevision(tx, input.role.tenantId);
				const current = await lockRevision(tx, input.role.tenantId);
				const existing = first(
					await tx.query<SqlRow>(
						`SELECT deleted_at FROM ${tenantRole}
WHERE tenant_id = ? AND resource_type = ? AND name = ?`,
						[input.role.tenantId, input.role.resourceType, input.role.name],
					),
				);
				if (existing && existing.deleted_at !== null && existing.deleted_at !== undefined) {
					return { status: "retired" as const };
				}
				const counts = first(
					await tx.query<SqlRow>(
						`SELECT CAST(count(*) FILTER (WHERE deleted_at IS NULL) AS TEXT) AS live,
  CAST(count(*) AS TEXT) AS total
FROM ${tenantRole} WHERE tenant_id = ?`,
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
					`INSERT INTO ${tenantRole} (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id
) VALUES (?, ?, ?, ?, ?, CAST(? AS INTEGER), ?, ?, ?, ?, ?, ?)
ON CONFLICT (tenant_id, resource_type, name) DO UPDATE SET
  template = excluded.template,
  rules = excluded.rules,
  defined_at_revision = excluded.defined_at_revision,
  updated_at = excluded.updated_at,
  updated_by_type = excluded.updated_by_type,
  updated_by_id = excluded.updated_by_id,
  deleted_at = NULL`,
					[
						input.role.tenantId,
						input.role.resourceType,
						input.role.name,
						input.role.template,
						input.role.rules,
						next,
						epochMilliseconds(input.role.createdAt),
						input.role.createdBy.type,
						input.role.createdBy.id,
						epochMilliseconds(input.role.updatedAt),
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
			return write(async (tx) => {
				await readPointer(tx);
				await ensureRevision(tx, input.tenantId);
				const current = await lockRevision(tx, input.tenantId);
				const existing = first(
					await tx.query<SqlRow>(
						`SELECT deleted_at FROM ${tenantRole}
WHERE tenant_id = ? AND resource_type = ? AND name = ?`,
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
					`UPDATE ${tenantRole}
SET deleted_at = ?, updated_at = ?, updated_by_type = ?, updated_by_id = ?
WHERE tenant_id = ? AND resource_type = ? AND name = ? AND deleted_at IS NULL`,
					[
						epochMilliseconds(input.deletedAt),
						epochMilliseconds(input.deletedAt),
						input.deletedBy.type,
						input.deletedBy.id,
						input.tenantId,
						input.resourceType,
						input.name,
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
			return write(async (tx) => {
				// The fences first, as in the memory and PostgreSQL stores: a concurrent role write or
				// publish is a conflict, never a refusal judged against rows the caller did not read.
				// The generation is compared before the tenant's revision row is created, so a refused
				// write leaves no row behind.
				// Every refusal is decided before the tenant's revision row is created, so a refused
				// write leaves the store unchanged; BEGIN IMMEDIATE already holds the write lock.
				const pointer = await readPointer(tx);
				if (!sameCounter(pointer.generation, input.expectedGeneration)) {
					return { status: "generation_conflict" as const };
				}
				const existing = first(
					await tx.query<SqlRow>(
						`SELECT CAST(revision AS TEXT) AS revision FROM ${revisionTable} WHERE tenant_id = ?`,
						[input.tenantId],
					),
				);
				const current = existing
					? requireCounter(existing.revision, tables.tenantRoleRevision, "revision")
					: "0";
				if (!sameCounter(current, input.expectedRevision)) return { status: "conflict" as const };
				if ((parseCounter(current) ?? 0n) >= MAX_POLICY_COUNTER)
					return { status: "exhausted" as const };
				const stored = await readRoleStates(tx, input);
				let { live, total } = stored;
				for (const role of input.define) {
					const state = await stored.stateOf(role.resourceType, role.name);
					if (state === "tombstoned") return { status: "retired" as const };
					if (state === undefined) {
						live += 1;
						total += 1;
					}
				}
				for (const role of input.remove) {
					const state = await stored.stateOf(role.resourceType, role.name);
					if (state !== "live") return { status: "not_found" as const };
					live -= 1;
				}
				if (live > MAX_CUSTOM_ROLES_PER_TENANT || total > MAX_CUSTOM_ROLE_RECORDS_PER_TENANT) {
					return { status: "too_many" as const };
				}
				if (!existing) {
					// A tenant with no row yet: insert it. The insert itself answers whether this
					// transaction created the row; when another writer's row is already there, nothing
					// is inserted and the answer is the conflict, with nothing written. (The write lock
					// held since the first read means no other writer can get there first; this does
					// not rely on it.)
					const inserted = await tx.query<SqlRow>(
						`INSERT INTO ${revisionTable} (tenant_id, revision) VALUES (?, 0)
ON CONFLICT (tenant_id) DO NOTHING RETURNING tenant_id`,
						[input.tenantId],
					);
					if (inserted.rows.length !== 1) return { status: "conflict" as const };
				}
				const next = ((parseCounter(current) ?? 0n) + 1n).toString();
				for (const role of input.define) {
					await tx.query(
						`INSERT INTO ${tenantRole} (
  tenant_id, resource_type, name, template, rules, defined_at_revision,
  created_at, created_by_type, created_by_id, updated_at, updated_by_type, updated_by_id
) VALUES (?, ?, ?, ?, ?, CAST(? AS INTEGER), ?, ?, ?, ?, ?, ?)
ON CONFLICT (tenant_id, resource_type, name) DO UPDATE SET
  template = excluded.template,
  rules = excluded.rules,
  defined_at_revision = excluded.defined_at_revision,
  updated_at = excluded.updated_at,
  updated_by_type = excluded.updated_by_type,
  updated_by_id = excluded.updated_by_id,
  deleted_at = NULL`,
						[
							input.tenantId,
							role.resourceType,
							role.name,
							role.template,
							role.rules,
							next,
							epochMilliseconds(role.createdAt),
							role.createdBy.type,
							role.createdBy.id,
							epochMilliseconds(role.updatedAt),
							role.updatedBy.type,
							role.updatedBy.id,
						],
					);
				}
				for (const role of input.remove) {
					await tx.query(
						`UPDATE ${tenantRole}
SET deleted_at = ?, updated_at = ?, updated_by_type = ?, updated_by_id = ?
WHERE tenant_id = ? AND resource_type = ? AND name = ? AND deleted_at IS NULL`,
						[
							epochMilliseconds(input.removedAt),
							epochMilliseconds(input.removedAt),
							input.removedBy.type,
							input.removedBy.id,
							input.tenantId,
							role.resourceType,
							role.name,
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
				filters.push(`tenant_id = ?`);
			}
			if (input.cursor !== undefined) {
				const cursor = payloadOf("audit", input.cursor);
				const occurredAt = admittedInstant(cursor, "occurredAt");
				values.push(occurredAt, occurredAt, admittedAuditId(cursor, "id"));
				filters.push(`(occurred_at < ? OR (occurred_at = ? AND event_id < ?))`);
			}
			values.push(limit + 1);
			const where = filters.length === 0 ? "" : `WHERE ${filters.join(" AND ")}`;
			return read(async (tx) => {
				const result = await tx.query<SqlRow>(
					`SELECT event_id, tenant_id, action, digest, CAST(generation AS TEXT) AS generation,
  resource_type, role_name, actor_type, actor_id, occurred_at
FROM ${audit} ${where}
ORDER BY occurred_at DESC, event_id DESC
LIMIT ?`,
					values,
				);
				return page(
					result.rows.map((row) => storedAudit(row, tables.audit)),
					limit,
					(item) =>
						encodeCursor("audit", { occurredAt: item.occurredAt.toISOString(), id: item.id }),
					(items, nextCursor) => ({ events: items, ...(nextCursor ? { nextCursor } : {}) }),
				);
			});
		},

		listTenantsWithCustomRoles: async (input) => {
			const limit = pageLimit(input.limit);
			const values: SqlValue[] = [];
			let where = "";
			if (input.cursor !== undefined) {
				values.push(admittedOpaqueId(payloadOf("tenant", input.cursor), "tenantId"));
				where = `WHERE tenant_id > ?`;
			}
			values.push(limit + 1);
			return read(async (tx) => {
				const result = await tx.query<SqlRow>(
					`SELECT tenant_id FROM (
  SELECT DISTINCT tenant_id FROM ${tenantRole}
) tenants ${where}
ORDER BY tenant_id ASC
LIMIT ?`,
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
	// SQLite stores are always `main`-qualified: a known issuer `["main", prefix]` (v3 §1).
	registerQualifiedPolicyIssuer(store, canonicalPairId("main", options.tablePrefix ?? "rolebook"));
	policyAuthorities.set(store, {
		executor,
		active,
		async readInTransaction(tx, tenantId) {
			await captureSqlitePolicyStore(tx, options.tablePrefix);
			const pointer = await readPointer(tx);
			return {
				pointer,
				version: pointer.digest ? await readVersionInTransaction(tx, pointer.digest) : undefined,
				tenantRoles: await readTenantRolesInTransaction(tx, tenantId),
			};
		},
	});
	return Object.freeze(store);
}

async function assertPolicyStoreShape(
	tx: ParameterizedSqliteExecutor,
	tables: PolicyStoreTableNames,
): Promise<void> {
	await assertStrict(
		tx,
		tables.version,
		[
			["digest", "TEXT", true],
			["document", "TEXT", true],
			["label", "TEXT", false],
			["created_at", "INTEGER", true],
			["created_by_type", "TEXT", true],
			["created_by_id", "TEXT", true],
		],
		["digest"],
	);
	await assertIndex(tx, tables.version, `${tables.version}_created_idx`);
	await assertStrict(
		tx,
		tables.active,
		[
			["singleton", "INTEGER", true],
			["generation", "INTEGER", true],
			["digest", "TEXT", false],
			["activated_at", "INTEGER", false],
		],
		["singleton"],
	);
	await assertStrict(
		tx,
		tables.activation,
		[
			["generation", "INTEGER", true],
			["digest", "TEXT", true],
			["activated_at", "INTEGER", true],
			["activated_by_type", "TEXT", true],
			["activated_by_id", "TEXT", true],
		],
		["generation"],
	);
	await assertStrict(
		tx,
		tables.tenantRoleRevision,
		[
			["tenant_id", "TEXT", true],
			["revision", "INTEGER", true],
		],
		["tenant_id"],
	);
	await assertStrict(
		tx,
		tables.tenantRole,
		[
			["tenant_id", "TEXT", true],
			["resource_type", "TEXT", true],
			["name", "TEXT", true],
			["template", "TEXT", true],
			["rules", "TEXT", true],
			["defined_at_revision", "INTEGER", true],
			["created_at", "INTEGER", true],
			["created_by_type", "TEXT", true],
			["created_by_id", "TEXT", true],
			["updated_at", "INTEGER", true],
			["updated_by_type", "TEXT", true],
			["updated_by_id", "TEXT", true],
			["deleted_at", "INTEGER", false],
		],
		["tenant_id", "resource_type", "name"],
	);
	await assertStrict(
		tx,
		tables.audit,
		[
			["event_id", "TEXT", true],
			["tenant_id", "TEXT", false],
			["action", "TEXT", true],
			["digest", "TEXT", false],
			["generation", "INTEGER", false],
			["resource_type", "TEXT", false],
			["role_name", "TEXT", false],
			["actor_type", "TEXT", true],
			["actor_id", "TEXT", true],
			["occurred_at", "INTEGER", true],
		],
		["event_id"],
	);
	await assertIndex(tx, tables.audit, `${tables.audit}_tenant_idx`);
}

async function assertStrict(
	tx: ParameterizedSqliteExecutor,
	table: string,
	columns: readonly (readonly [string, string, boolean])[],
	primaryKey: readonly string[],
): Promise<void> {
	const listed = first(
		await tx.query<SqlRow>(
			`SELECT strict FROM pragma_table_list WHERE schema = 'main' AND name = ?`,
			[table],
		),
	);
	if (!listed || Number(listed.strict) !== 1) {
		throw new Error(`rolebook policy table ${table} must be an ordinary STRICT table`);
	}
	const info = await tx.query<SqlRow>(
		`SELECT name, type, "notnull" AS column_not_null, pk FROM pragma_table_info('${table}')`,
	);
	for (const [name, type, notNull] of columns) {
		const column = info.rows.find((candidate) => candidate.name === name);
		if (!column || column.type !== type || Boolean(column.column_not_null) !== notNull) {
			throw new Error(`rolebook policy table ${table} has incompatible required column ${name}`);
		}
	}
	const primary = info.rows
		.filter((column) => Number(column.pk) > 0)
		.sort((left, right) => Number(left.pk) - Number(right.pk))
		.map((column) => String(column.name));
	if (primary.join(",") !== primaryKey.join(",")) {
		throw new Error(`rolebook policy table ${table} has an incompatible primary key`);
	}
}

async function assertIndex(
	tx: ParameterizedSqliteExecutor,
	table: string,
	index: string,
): Promise<void> {
	const found = first(
		await tx.query<SqlRow>(`SELECT 1 AS found FROM pragma_index_list('${table}') WHERE name = ?`, [
			index,
		]),
	);
	if (!found) throw new Error(`rolebook policy table ${table} is missing index ${index}`);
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

function textField(payload: Record<string, unknown>, key: string): string {
	const value = payload[key];
	if (typeof value !== "string" || value.length === 0) {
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

/** The epoch milliseconds of an instant in the exact form the store issues, `toISOString()`. */
function admittedInstant(payload: Record<string, unknown>, key: string): number {
	const value = textField(payload, key);
	const instant = new Date(value);
	if (Number.isNaN(instant.getTime()) || instant.toISOString() !== value) {
		throw new PolicyAdministrationError("INVALID_CURSOR", "The cursor does not decode.");
	}
	return instant.getTime();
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
	/** `undefined` when the tenant has no row for the role. */
	stateOf(resourceType: string, name: string): Promise<StoredRoleState | undefined>;
}

function roleState(row: SqlRow): StoredRoleState {
	return row.deleted_at === null || row.deleted_at === undefined ? "live" : "tombstoned";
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

const policyFences = new WeakMap<SqlitePolicyFence, string>();
const policyAuthorities = new WeakMap<
	PolicyStore,
	{
		readonly executor: ParameterizedSqliteExecutor;
		readonly active: string;
		readInTransaction(
			tx: ParameterizedSqliteExecutor,
			tenantId: string,
		): Promise<{
			pointer: ActivePolicyPointer;
			version: StoredPolicyVersion | undefined;
			tenantRoles: TenantCustomRoles;
		}>;
	}
>();
export function getSqlitePolicyAuthority(store: PolicyStore) {
	return policyAuthorities.get(store);
}
export function sameSqlitePolicyFence(fence: SqlitePolicyFence, active: string): boolean {
	return policyFences.get(fence) === active;
}
