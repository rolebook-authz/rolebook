import { createHash } from "node:crypto";
import type { ResourceRef } from "@rolebook/core";
import {
	type ApplyMutationRequest,
	MAX_AUDIT_EVENT_ID_LENGTH,
	type ReadMutationIdempotencyRequest,
	type ReadMutationIdempotencyResult,
	type SharingAuditEvent,
	validAuditEventId,
} from "@rolebook/sharing";
import type { MutationTransactionHooks } from "@rolebook/sharing/internal/transaction-runtime";
import {
	type HierarchyAdmissionRow,
	HierarchyUnavailableError,
	InheritedScopeUnsupportedError,
	isHierarchyUnavailableError,
} from "@rolebook/sharing/internal/transaction-runtime";
import type { CreatePostgresSharingAdapterOptions } from "./adapter.js";
import { postgresGroupGraphPresent } from "./group-graph-sql.js";
import {
	postgresHierarchySession,
	assertPostgresFlatRead,
	assertPostgresFlatTenants,
	assertPostgresProtectedWritable,
	assertPostgresProfileBinding,
	type DescriptorProfileClaim,
	descriptorHierarchyProfile,
	type HierarchyControlTableNames,
	hierarchyControlTables,
} from "./hierarchy-store.js";
import { assertFlatRouteServed, storageInheriting } from "./inherited-flat-refusal.js";
import {
	boundAdapter,
	checkedOwnerIncarnation,
	refuseUnsupportedBoundRoute,
	requireBoundInvocation,
	withBoundSerializableRetry,
	withBoundHookedSerializableRetry,
} from "./membership-bridge.js";
import {
	asString,
	first,
	type ResourceRow,
	refFrom,
	SHARING_REVISION_PATTERN,
	single,
	subjectValues,
	values,
} from "./rows.js";
import {
	descriptorBinding,
	normalizePostgresResourceSqlTypes,
	type PostgresResourceDescriptor,
	type PostgresResourceSqlType,
	quoteIdentifier,
	sharingTables,
} from "./schema.js";
import {
	isSerializableTransactionRegistered,
	markSerializableTransactionRollbackOnly,
	safeInstanceOf,
	type SerializablePostgresTransaction,
	withSerializableRetry,
} from "./sql.js";
import type { ParameterizedSqlExecutor, SqlResult, SqlRow } from "./sql.js";
import { noncanonicalTenantKey } from "./tenant-key-codec.js";

/**
 * Everything an adapter operation needs, fixed when the adapter is created: the caller's options
 * (whose fences are still looked up at each use), the resource descriptor, and every identifier
 * already validated and quoted.
 */
export interface PostgresAdapterContext {
	/** Captured once from the identity bound to this adapter. */
	readonly accountTable: string | undefined;
	readonly options: CreatePostgresSharingAdapterOptions;
	/** Subject types that may hold memberships but never own a resource. */
	readonly groupSubjectTypes: ReadonlySet<string>;
	/** Log an operator configuration message at most once per adapter. */
	readonly warnOnce: (message: string) => void;
	/**
	 * Log the missing verified-email invitation fence diagnostic at most once per adapter, on
	 * its own latch: it neither suppresses nor is suppressed by `warnOnce`.
	 */
	readonly warnEmailInvitationOnce: (message: string) => void;
	readonly descriptor: PostgresResourceDescriptor;
	readonly tenantSqlType: PostgresResourceSqlType;
	readonly resourceSqlType: PostgresResourceSqlType;
	readonly sql: ParameterizedSqlExecutor;
	readonly resourceTable: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly revisionColumn: string;
	readonly resourceSelection: string;
	readonly ownerTable: string;
	readonly memberTable: string;
	readonly invitationTable: string;
	readonly auditTable: string;
	readonly idempotencyTable: string;
	readonly lifecycleTable: string;
	readonly revisionFloorTable: string;
	/** The descriptor's bound R6 control profile tables; undefined when unbound (unavailable). */
	readonly writerBarrier: HierarchyControlTableNames | undefined;
	/** What this descriptor claims, validated against the profile registry before B. */
	readonly profileClaim: DescriptorProfileClaim;
}

const POSTGRES_UUID = /^(?:[0-9A-Fa-f]{4}-?){7}[0-9A-Fa-f]{4}$/;

/**
 * Whether `value` is input the declared ID column type accepts: one of PostgreSQL's documented
 * UUID input forms (case variants, optional braces, omitted hyphens, and hyphens after a four-hex-
 * digit group), or, for `text`, any string without the NUL character PostgreSQL text cannot hold.
 * Checking before a query turns a malformed client ID into not-found instead of a raw cast error.
 */
export function validPostgresId(value: unknown, sqlType: PostgresResourceSqlType): value is string {
	if (typeof value !== "string") return false;
	if (sqlType === "text") return !value.includes("\u0000");
	const uuid = value.startsWith("{") && value.endsWith("}") ? value.slice(1, -1) : value;
	return POSTGRES_UUID.test(uuid);
}

/**
 * The form PostgreSQL stores and returns for an ID its column accepts: a `uuid` in its canonical
 * lowercase hyphenated spelling (braces stripped, hyphens after the 8th, 12th, 16th, and 20th hex
 * digits), a `text` value exactly as given. Two spellings of one uuid name the same row, so every
 * decision the adapter takes by comparing IDs in JavaScript compares these forms. The value must
 * already have passed `validPostgresId`.
 */
export function canonicalPostgresId(value: string, sqlType: PostgresResourceSqlType): string {
	if (sqlType === "text") return value;
	const hex = (value.startsWith("{") && value.endsWith("}") ? value.slice(1, -1) : value)
		.replaceAll("-", "")
		.toLowerCase();
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Whether a tenant and resource ID could name a row of the descriptor's table at all. */
export function validResourceKey(
	context: PostgresAdapterContext,
	tenantId: unknown,
	resourceId: unknown,
): boolean {
	return (
		validPostgresId(tenantId, context.tenantSqlType) &&
		validPostgresId(resourceId, context.resourceSqlType)
	);
}

/**
 * The select list for application-table reads. The adapter cannot know which columns the
 * descriptor's callbacks read, so without `resourceColumns` it keeps `*`. With it, a read fetches
 * the key, version, and revision columns the adapter itself needs plus exactly the named ones.
 * Every name is validated here, at construction, so a bad column fails before any SQL runs.
 */
function resourceSelectList(descriptor: PostgresResourceDescriptor): string {
	const resourceColumns: unknown = descriptor.resourceColumns;
	if (resourceColumns === undefined) return "*";
	if (!Array.isArray(resourceColumns)) {
		throw new TypeError("resourceColumns must be an array of column names");
	}
	const columns = new Set<string>();
	for (const column of [
		descriptor.tenantColumn,
		descriptor.idColumn,
		descriptor.resourceVersionColumn,
		descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision",
		...resourceColumns,
	]) {
		if (typeof column !== "string") {
			throw new TypeError("resourceColumns must be an array of column names");
		}
		// One part only: a column reference must never be qualified by another relation.
		columns.add(quoteIdentifier([column]));
	}
	return [...columns].join(", ");
}

/** Validate and quote every identifier once, in the order construction has always checked them. */
export function createAdapterContext(
	options: CreatePostgresSharingAdapterOptions,
	accountTable?: string,
): PostgresAdapterContext {
	const resource = options.resource;
	const descriptor = Object.freeze({
		...resource,
		table: Array.isArray(resource.table) ? Object.freeze([...resource.table]) : resource.table,
		...(resource.resourceColumns === undefined
			? {}
			: {
					resourceColumns: Array.isArray(resource.resourceColumns)
						? Object.freeze([...resource.resourceColumns])
						: resource.resourceColumns,
				}),
	});
	options = Object.freeze({ ...options, resource: descriptor });
	const { tenantSqlType, resourceSqlType } = normalizePostgresResourceSqlTypes(descriptor);
	const sql = options.executor;
	const tables = sharingTables(descriptor);
	const resourceTable = quoteIdentifier(descriptor.table);
	const tenantColumn = quoteIdentifier(descriptor.tenantColumn);
	const idColumn = quoteIdentifier(descriptor.idColumn);
	const revisionColumn = quoteIdentifier(
		descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision",
	);
	const resourceSelection = resourceSelectList(descriptor);
	const ownerTable = quoteIdentifier(tables.owner);
	const memberTable = quoteIdentifier(tables.member);
	const invitationTable = quoteIdentifier(tables.invitation);
	const auditTable = quoteIdentifier(tables.audit);
	const idempotencyTable = quoteIdentifier(tables.idempotency);
	const lifecycleTable = quoteIdentifier(tables.lifecycle);
	const revisionFloorTable = quoteIdentifier(tables.revisionFloor);
	const groupTypes: unknown = options.groupSubjectTypes ?? ["team"];
	if (!Array.isArray(groupTypes) || !groupTypes.every((type) => typeof type === "string"))
		throw new TypeError("groupSubjectTypes must be an array of subject types");
	const groupSubjectTypes: ReadonlySet<string> = new Set(groupTypes as readonly string[]);
	// R6: every adapter binds its descriptor's explicit, immutable hierarchy control profile. An
	// unqualified table with no explicit profile is unbound: its writers and readers are unavailable.
	const profile = descriptorHierarchyProfile(descriptor);
	const writerBarrier = profile === undefined ? undefined : hierarchyControlTables(profile);
	const profileClaim: DescriptorProfileClaim = Object.freeze({
		sharingTablePrefix: descriptor.sharingTablePrefix,
		resourceType: descriptor.resourceType,
		descriptorBinding: descriptorBinding(descriptor),
		resourceTable,
		ownerTable,
		bindingTable: quoteIdentifier(tables.binding),
		sharingTables: Object.freeze([
			memberTable,
			invitationTable,
			idempotencyTable,
			auditTable,
			lifecycleTable,
			revisionFloorTable,
			quoteIdentifier(tables.binding),
		]),
	});
	let warned = false;
	const warnOnce = (message: string) => {
		if (warned) return;
		warned = true;
		console.warn(message);
	};
	let warnedEmailInvitation = false;
	const warnEmailInvitationOnce = (message: string) => {
		if (warnedEmailInvitation) return;
		warnedEmailInvitation = true;
		try {
			console.warn(message);
		} catch {
			// A diagnostic must not turn a committed invitation into a failed command.
		}
	};
	return Object.freeze({
		accountTable,
		options,
		groupSubjectTypes,
		warnOnce,
		warnEmailInvitationOnce,
		descriptor,
		tenantSqlType,
		resourceSqlType,
		sql,
		resourceTable,
		tenantColumn,
		idColumn,
		revisionColumn,
		resourceSelection,
		ownerTable,
		memberTable,
		invitationTable,
		auditTable,
		idempotencyTable,
		lifecycleTable,
		revisionFloorTable,
		writerBarrier,
		profileClaim,
	});
}

/**
 * The captured profile after the immutable descriptor-binding validation. A refusal in a
 * registered caller-owned transaction is also rollback-only.
 */
async function boundProfile(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
): Promise<HierarchyControlTableNames> {
	try {
		if (context.writerBarrier === undefined) throw new HierarchyUnavailableError("profile_unbound");
		// Includes the codec header (missing/malformed/repair_required/other codec ⇒ mismatch).
		await assertPostgresProfileBinding(transaction, context.writerBarrier, context.profileClaim);
		return context.writerBarrier;
	} catch (error) {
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

/**
 * Codec v3 enrolled-alias rule for core-entered routes: once B/A (or the A probe) shows the
 * canonical tenant enrolled, a raw spelling that differs from its `TenantKey` is the closed
 * `profile_mismatch` refusal (cause `tenant_key_noncanonical`), decided here — before R/G/T/E/I and
 * never by passing an alias into raw-keyed core state. Flat tenants keep their raw bytes.
 */
/** A hierarchy refusal's reason; a value that cannot be inspected is no refusal. */
function hierarchyReason(error: unknown): string | undefined {
	try {
		return isHierarchyUnavailableError(error) ? error.reason : undefined;
	} catch {
		return undefined;
	}
}

function enrolledAliasRefusal(
	context: PostgresAdapterContext,
	tenantId: string,
	error: unknown,
): unknown {
	if (canonicalPostgresId(tenantId, context.tenantSqlType) === tenantId) return error;
	// Only the B/A outcomes that mean "enrollment started" (A present or a sticky mark); profile,
	// header and storage refusals keep their own reason.
	const reason = hierarchyReason(error);
	const enrolled =
		safeInstanceOf(error, InheritedScopeUnsupportedError) ||
		(reason !== undefined && ["enrolled", "building", "quarantined", "corrupt"].includes(reason));
	return enrolled ? noncanonicalTenantKey() : error;
}

/** Flat decision-read probe (see `assertPostgresFlatRead`), on the canonical tenant form. */
export async function flatReadProbe(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<void> {
	const tables = await boundProfile(context, transaction);
	try {
		await assertPostgresFlatRead(
			transaction,
			tables,
			canonicalPostgresId(tenantId, context.tenantSqlType),
		);
	} catch (error) {
		const enrolled = hierarchyReason(error) === "enrolled";
		if (enrolled) refuseUnsupportedBoundRoute(context);
		// Enrolled (or sticky) canonical tenant + alias spelling: refused, never an inherited read.
		throw enrolled ? enrolledAliasRefusal(context, tenantId, error) : error;
	}
	// Proved flat: an inheriting recursive-reaching type is never served flat (by type, no lookup).
	assertFlatRouteServed(context.options);
}

export async function assertBoundGraphAbsent(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<void> {
	if (
		boundAdapter(context) &&
		context.writerBarrier &&
		(await postgresGroupGraphPresent(tx, context.writerBarrier, tenantId))
	)
		refuseUnsupportedBoundRoute(context);
}

// Sharing calls the hierarchy sentinels even for static flat tenants. Prove the route without
// entering an enrolled handler or resolving identity. A writer probe leaves no barrier behind.
export async function boundFlatRoute(
	context: PostgresAdapterContext,
	tenantId: string,
	writer: boolean,
	hooks?: MutationTransactionHooks,
): Promise<{ readonly kind: "flat" }> {
	requireBoundInvocation(context);
	if (!validPostgresId(tenantId, context.tenantSqlType)) refuseUnsupportedBoundRoute(context);
	const flat = { kind: "flat" } as const;
	const probe = async (tx: SerializablePostgresTransaction) => {
		if (writer) {
			if ((await classifyWriterTenant(context, tx, tenantId)).kind !== "flat")
				refuseUnsupportedBoundRoute(context);
		} else await flatReadProbe(context, tx, tenantId);
		await assertBoundGraphAbsent(context, tx, tenantId);
		if (writer) throw flat;
		return flat;
	};
	try {
		return await (hooks
			? withBoundHookedSerializableRetry(context, hooks, probe, context.options.serializableRetry)
			: withBoundSerializableRetry(context, probe));
	} catch (error) {
		if (error === flat) return flat;
		throw error;
	}
}

/**
 * Every adapter writer's R6 prefix (flat profile): the immutable profile-binding validation, then
 * ensureB S plus the A-absent probe on every tenant the command touches, before any other
 * snapshot-taking statement of an adapter-owned transaction. Unconditional: an unbound or
 * mismatched profile, missing control tables, or an enrolled tenant refuses with
 * `HierarchyUnavailableError`.
 */
export async function flatWriterBarrier(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantIds: readonly string[],
	/**
	 * `lifecycle`: initialize, delete and move, which serve storage claimed as inheriting on a flat
	 * tenant; every other writer refuses it (`not_enrolled`) once the tenants are proved flat.
	 */
	route: "writer" | "lifecycle" = "writer",
): Promise<void> {
	const tables = await boundProfile(context, transaction);
	// Barrier keys are the stored canonical tenant form (TenantKey), so two uuid spellings share
	// one barrier; cross-tenant lifecycle normalizes each before the engine dedupes and orders them.
	try {
		await assertPostgresFlatTenants(
			transaction,
			tables,
			tenantIds.map((tenantId) => canonicalPostgresId(tenantId, context.tenantSqlType)),
			context.tenantSqlType,
		);
	} catch (error) {
		if (hierarchyReason(error) === "enrolled") refuseUnsupportedBoundRoute(context);
		// An enrolled tenant named by an alias spelling: the closed noncanonical refusal.
		const alias = tenantIds.find(
			(tenantId) => canonicalPostgresId(tenantId, context.tenantSqlType) !== tenantId,
		);
		throw alias === undefined ? error : enrolledAliasRefusal(context, alias, error);
	}
	if (route === "writer") assertFlatRouteServed(context.options);
}

/**
 * The mutation sentinel's classification (W3) in ONE adapter transaction, without marking it
 * rollback-only: profile binding, ensure B S, then A X. Absent A (no sticky mark) ⇒ proved flat;
 * a sticky mark without A or a malformed A ⇒ `corrupt`; otherwise the locked admission row.
 */
export async function classifyWriterTenant(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<
	| { readonly kind: "flat" }
	| {
			readonly kind: "enrolled";
			readonly tables: HierarchyControlTableNames;
			readonly tenantId: string;
			readonly admission: HierarchyAdmissionRow;
	  }
> {
	const tables = await boundProfile(context, transaction);
	const canonical = canonicalPostgresId(tenantId, context.tenantSqlType);
	const session = postgresHierarchySession(transaction, tables, context.tenantSqlType);
	const barrier = await session.ensureBarrier(canonical, "shared");
	const admission = await session.readAdmission(canonical, "update");
	if (admission === "malformed") throw new HierarchyUnavailableError("corrupt");
	if (admission === undefined) {
		if (barrier.enrollmentLifecycle !== null)
			throw enrolledAliasRefusal(context, tenantId, new HierarchyUnavailableError("corrupt"));
		assertFlatRouteServed(context.options);
		return { kind: "flat" };
	}
	// Codec v3: the enrolled runner mixes the canonical key with raw-keyed core facts, so an alias
	// spelling of an enrolled tenant is refused here, after B/A and before R/G/T/E/I.
	if (canonical !== tenantId) throw noncanonicalTenantKey();
	return { kind: "enrolled", tables, tenantId: canonical, admission };
}

/** The protected/managed content prefix (R6 matrix): profile check, then B S, A S. */
/**
 * A direct writer entry point given a key the column cannot hold: on storage claimed as inheriting
 * the tenant is classified first (a flat tenant refuses `not_enrolled`, an enrolled one `enrolled`),
 * so the closed answer depends on the type and tenant only. Other storage keeps its shortcut.
 */
export async function classifyBeforeClosedKey(
	context: PostgresAdapterContext,
	tenantId: string,
): Promise<void> {
	if (!storageInheriting(context.options) || !validPostgresId(tenantId, context.tenantSqlType))
		return;
	await withSerializableRetry(
		context.sql,
		(transaction) => flatWriterBarrier(context, transaction, [tenantId]),
		context.options.serializableRetry,
	);
}

export async function protectedWriterBarrier(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<void> {
	const tables = await boundProfile(context, transaction);
	try {
		await assertPostgresProtectedWritable(
			transaction,
			tables,
			canonicalPostgresId(tenantId, context.tenantSqlType),
			context.descriptor.resourceType,
			context.tenantSqlType,
		);
	} catch (error) {
		throw enrolledAliasRefusal(context, tenantId, error);
	}
	// Proved writable without hierarchy admission: storage claimed as inheriting refuses here too.
	assertFlatRouteServed(context.options);
}

export async function resourceRow(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
): Promise<ResourceRow | undefined> {
	const { resourceSelection, resourceTable, tenantColumn, idColumn } = context;
	return first(
		await executor.query<ResourceRow>(
			`SELECT ${resourceSelection} FROM ${resourceTable} WHERE ${tenantColumn} = $1 AND ${idColumn} = $2 LIMIT 1`,
			values(tenantId, resourceId),
		),
	);
}

export function resourceVersionFrom(
	context: PostgresAdapterContext,
	row: ResourceRow,
): string | undefined {
	const { descriptor } = context;
	return descriptor.resourceVersion?.(row) ?? asString(row[descriptor.resourceVersionColumn]);
}

/**
 * A driver may decode `bigint` as a JavaScript number (PGlite does), which silently rounds past
 * 2^53. Such a value cannot be the stored revision, so it reads as absent rather than as a
 * neighbouring revision.
 */
export function sharingRevisionFrom(
	context: PostgresAdapterContext,
	row: ResourceRow,
): string | undefined {
	const { descriptor } = context;
	const value = row[descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision"];
	return typeof value === "number" && !Number.isSafeInteger(value) ? undefined : asString(value);
}

/**
 * The row checks both read paths must agree on: the row maps to this descriptor's resource type
 * and to the ID it was fetched for, and carries a well-formed revision and resource version.
 * `readAccess` and `readAccessBatch` previously repeated this inline; a divergence between them
 * would be a security bug, so they share one implementation.
 */
export function validatedSnapshot(
	context: PostgresAdapterContext,
	row: ResourceRow,
	resourceId: string,
):
	| {
			readonly resource: ReturnType<PostgresResourceDescriptor["resourceFromRow"]>;
			readonly resourceVersion: string;
			readonly sharingRevision: string;
	  }
	| undefined {
	const { descriptor } = context;
	const resource = descriptor.resourceFromRow(row);
	if (resource.ref.type !== descriptor.resourceType || resource.ref.id !== resourceId)
		return undefined;
	const sharingRevision = sharingRevisionFrom(context, row);
	const resourceVersion = resourceVersionFrom(context, row);
	if (!sharingRevision || !resourceVersion || !SHARING_REVISION_PATTERN.test(sharingRevision))
		return undefined;
	return { resource, resourceVersion, sharingRevision };
}

/**
 * Which incarnation an audit row belongs to: the key's live owner row in the writing transaction
 * (`"live owner"`, read by the `INSERT` itself), or an identifier the caller read before the owner
 * row left the key (a deletion, a cross-tenant move); `null` when the key had no owner row.
 */
export type AuditIncarnation = "live owner" | { readonly incarnationId: string | null };

/**
 * Append one audit event, stamped with its incarnation. The event ID is checked here, at write
 * time, with `validAuditEventId`: at most `MAX_AUDIT_EVENT_ID_LENGTH` units and a JSON encoding
 * that always fits a cursor, so no direct adapter call can write a row that would make every page
 * holding it throw.
 */
export async function appendAudit(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	audit: SharingAuditEvent,
	incarnation: AuditIncarnation,
): Promise<void> {
	const { auditTable, ownerTable } = context;
	const id: unknown = audit.id;
	if (!validAuditEventId(id))
		throw new RangeError(
			`audit event id must be a string of 1 to ${MAX_AUDIT_EVENT_ID_LENGTH} characters whose JSON encoding fits an audit cursor`,
		);
	const incarnationSql =
		incarnation === "live owner"
			? `(SELECT incarnation_id FROM ${ownerTable} WHERE tenant_id = $2 AND resource_id = $3)`
			: "$14::text";
	await executor.query(
		`INSERT INTO ${auditTable} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, invitation_id, from_tenant_id, to_tenant_id, occurred_at, idempotency_key, incarnation_id, lineage_direct, lineage_witness)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, ${incarnationSql}, $${incarnation === "live owner" ? 14 : 15}, $${incarnation === "live owner" ? 15 : 16})`,
		values(
			id,
			audit.tenantId,
			audit.resourceId,
			audit.actor.type,
			audit.actor.id,
			audit.action,
			audit.subject?.type ?? null,
			audit.subject?.id ?? null,
			audit.invitationId ?? null,
			audit.fromTenantId ?? null,
			audit.toTenantId ?? null,
			audit.occurredAt,
			audit.idempotencyKey,
			...(incarnation === "live owner" ? [] : [incarnation.incarnationId]),
			audit.lineageDirect ?? null,
			audit.lineageWitness ?? null,
		),
	);
}

export function ownerRows(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
): Promise<SqlResult<SqlRow>> {
	return executor.query<SqlRow>(
		`SELECT incarnation_id FROM ${context.ownerTable} WHERE tenant_id = $1 AND resource_id = $2`,
		values(tenantId, resourceId),
	);
}

/** The incarnation identifier of the key's owner row, or `null` when the key has none. */
export async function ownerIncarnation(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
	backfill = false,
): Promise<string | null> {
	const row = first(await ownerRows(context, executor, tenantId, resourceId));
	const incarnation = asString(row?.incarnation_id);
	// A legacy, nullable owner column may survive until the migration completes.
	// Only unbound writers may repair it. Read-only callers never allocate an ID.
	if (!backfill || !row || incarnation) return incarnation ?? null;
	const repaired = single(
		await executor.query(
			`UPDATE ${context.ownerTable} SET incarnation_id = gen_random_uuid()::text
WHERE tenant_id = $1 AND resource_id = $2 AND (incarnation_id IS NULL OR incarnation_id = '')
RETURNING incarnation_id`,
			[tenantId, resourceId],
		),
	);
	return asString(repaired?.incarnation_id) ?? null;
}

/**
 * Lock the authoritative application row for the rest of the transaction. Mutations, lifecycle
 * sources, and move destinations all read the row they then compare through this one lock.
 */
export async function lockResourceRow(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
	/** `SHARE` for a transaction that relies on the row and does not write it. */
	mode: "UPDATE" | "SHARE" = "UPDATE",
): Promise<ResourceRow | undefined> {
	const { resourceSelection, resourceTable, tenantColumn, idColumn } = context;
	return first(
		await executor.query<ResourceRow>(
			`SELECT ${resourceSelection} FROM ${resourceTable}
WHERE ${tenantColumn} = $1 AND ${idColumn} = $2 FOR ${mode}`,
			values(tenantId, resourceId),
		),
	);
}

/** Lock the resource and require the versions an operation was authorized against. */
export async function lockExpectedResource(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	expected: {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly expectedResourceVersion: string;
		readonly expectedSharingRevision: string;
	},
): Promise<"ok" | "not_found" | "conflict"> {
	const row = await lockResourceRow(context, executor, expected.tenantId, expected.resourceId);
	if (!row) return "not_found";
	return resourceVersionFrom(context, row) === expected.expectedResourceVersion &&
		sharingRevisionFrom(context, row) === expected.expectedSharingRevision
		? "ok"
		: "conflict";
}

/** Lock the owner row. Initialization, ownership transfer, and moves all read it this way. */
export function lockOwnerRows(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
): Promise<SqlResult<SqlRow>> {
	const { ownerTable } = context;
	return executor.query<SqlRow>(
		`SELECT subject_type, subject_id, incarnation_id FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2 FOR UPDATE`,
		values(tenantId, resourceId),
	);
}

export async function lockOwner(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
): Promise<ResourceRef | undefined> {
	// Exactly one owner row, like readAccess: two rows mean corrupted state, never a transferable owner.
	const row = single(await lockOwnerRows(context, executor, tenantId, resourceId));
	if (row && boundAdapter(context)) checkedOwnerIncarnation(executor, row);
	return row ? refFrom(row, "subject_type", "subject_id") : undefined;
}

/** Whether `subject` is the owner. An owner is never also an ordinary member row. */
export function ownerRowFor(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
	subject: ResourceRef,
): Promise<SqlResult> {
	const { ownerTable } = context;
	return executor.query(
		`SELECT 1 FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
		values(tenantId, resourceId, ...subjectValues(subject)),
	);
}

export function deleteMember(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
	subject: ResourceRef,
): Promise<SqlResult> {
	const { memberTable } = context;
	return executor.query(
		`DELETE FROM ${memberTable} WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
		values(tenantId, resourceId, ...subjectValues(subject)),
	);
}

/**
 * SQL: the instant membership expiry is compared against. `parameter` carries `expiryClock()`:
 * the adapter's configured `clock` reading, or `NULL` for the database's wall clock. Every
 * statement that compares an expiry spells it this way, so reads and writes agree on `now`.
 */
export function expiryNowSql(parameter: string): string {
	return `COALESCE(${parameter}::timestamptz, clock_timestamp())`;
}

/** The value `expiryNowSql` reads: the configured clock's current time, or `null`. */
export function expiryClock(context: PostgresAdapterContext): Date | null {
	return context.options.clock?.now() ?? null;
}

/** SQL predicate: the membership row `alias` has no expiry or expires after `expiryNowSql`. */
export function liveMembershipSql(alias: string, parameter: string): string {
	return `(${alias}.expires_at IS NULL OR ${alias}.expires_at > ${expiryNowSql(parameter)})`;
}

/**
 * Insert a membership row. On a conflict with an existing row for the subject:
 * `"replaceExpired"` (grant and invitation acceptance) overwrites the row only when it has
 * expired, so `rowCount` is 1 for an insert or a replacement and 0 for a live row;
 * `"replaceRole"` (ownership transfer) overwrites the role and makes the row permanent.
 */
export function insertMember(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	member: {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly subject: ResourceRef;
		readonly role: string;
		readonly createdAt: Date;
		readonly createdBy: ResourceRef;
		readonly expiresAt: Date | null;
	},
	onConflict: "replaceExpired" | "replaceRole",
): Promise<SqlResult> {
	const { memberTable } = context;
	const insert = values(
		member.tenantId,
		member.resourceId,
		...subjectValues(member.subject),
		member.role,
		member.createdAt,
		...subjectValues(member.createdBy),
		member.expiresAt,
	);
	const conflict =
		onConflict === "replaceRole"
			? "DO UPDATE SET role = EXCLUDED.role, expires_at = NULL"
			: `DO UPDATE SET role = EXCLUDED.role, expires_at = EXCLUDED.expires_at, created_at = EXCLUDED.created_at, created_by_type = EXCLUDED.created_by_type, created_by_id = EXCLUDED.created_by_id
WHERE member.expires_at IS NOT NULL AND member.expires_at <= ${expiryNowSql("$10")}`;
	return executor.query(
		`INSERT INTO ${memberTable} AS member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
ON CONFLICT (tenant_id, resource_id, subject_type, subject_id) ${conflict}`,
		onConflict === "replaceRole" ? insert : [...insert, expiryClock(context)],
	);
}

export async function readIdempotency(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	request: ReadMutationIdempotencyRequest,
): Promise<ReadMutationIdempotencyResult> {
	const { idempotencyTable } = context;
	const existing = first(
		await executor.query<SqlRow>(
			`SELECT resulting_sharing_revision::text AS resulting_sharing_revision, idempotency_fingerprint, policy_version FROM ${idempotencyTable}
WHERE tenant_id = $1 AND resource_id = $2 AND idempotency_key = $3`,
			values(request.tenantId, request.resourceId, request.idempotencyKey),
		),
	);
	const rawRevision = existing && asString(existing.resulting_sharing_revision);
	const alreadyApplied =
		rawRevision && SHARING_REVISION_PATTERN.test(rawRevision) ? rawRevision : undefined;
	const existingFingerprint = existing && asString(existing.idempotency_fingerprint);
	const policyVersion = existing && asString(existing.policy_version);
	if (alreadyApplied && existingFingerprint === request.idempotencyFingerprint) {
		return {
			status: "already_applied",
			sharingRevision: alreadyApplied,
			...(policyVersion !== undefined && policyVersion.length > 0 && policyVersion.length <= 512
				? { policyVersion }
				: {}),
		};
	}
	if (existing) return { status: "conflict" };
	return { status: "missing" };
}

// A pruned key may be reused and a no-op transfer has no audit event. Bind the actor at
// insertion, independently of both the command fingerprint and the audit history.
export function replayActorDigest(tenantId: string, actor: ResourceRef): string {
	const payload = JSON.stringify([
		"rolebook:sharing:replay-actor:v1",
		tenantId,
		actor.type,
		actor.id,
	]);
	return `sha256:${createHash("sha256").update(payload, "utf8").digest("hex")}`;
}

export async function recordIdempotency(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	resultingSharingRevision: string,
): Promise<void> {
	const { idempotencyTable } = context;
	const recorded = values(
		input.tenantId,
		input.resourceId,
		input.idempotencyKey,
		input.idempotencyFingerprint,
		resultingSharingRevision,
		// An empty version is no version: replay omits it, so it is stored as NULL, as on SQLite.
		typeof input.policyVersion === "string" &&
			input.policyVersion.length > 0 &&
			input.policyVersion.length <= 512
			? input.policyVersion
			: null,
		replayActorDigest(canonicalPostgresId(input.tenantId, context.tenantSqlType), input.actor),
	);
	// Only a configured clock overrides the database default.
	const clock = expiryClock(context);
	await executor.query(
		clock === null
			? `INSERT INTO ${idempotencyTable} (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision, policy_version, actor_digest) VALUES ($1, $2, $3, $4, $5, $6, $7)`
			: `INSERT INTO ${idempotencyTable} (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision, policy_version, actor_digest, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
		clock === null ? recorded : [...recorded, clock],
	);
}

/*
 * The revision floor table holds the highest sharing revision each `(tenant, resource)` key has
 * held. It has no foreign key, so it survives a deletion, a move, or a direct application DELETE.
 * Every revision this adapter writes lands strictly above the key's floor and raises it, so a
 * resource re-created under a reused ID never repeats a revision a stale authorization holds.
 */

/** Raise the key's floor to `sharingRevision`; it never lowers. */
export async function recordRevisionFloor(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
	sharingRevision: string,
): Promise<void> {
	const { revisionFloorTable } = context;
	await executor.query(
		`INSERT INTO ${revisionFloorTable} AS revision_floor (tenant_id, resource_id, sharing_revision)
VALUES ($1, $2, $3)
ON CONFLICT (tenant_id, resource_id) DO UPDATE SET sharing_revision = GREATEST(revision_floor.sharing_revision, EXCLUDED.sharing_revision)`,
		values(tenantId, resourceId, sharingRevision),
	);
}

/** The largest value a PostgreSQL `bigint` holds; a floor there leaves no revision to start at. */
export const MAX_POSTGRES_BIGINT = "9223372036854775807";

/**
 * On initialization, lift a re-created resource's revision past every revision an earlier
 * resource with this key held, then record the result as the floor. A key with no floor keeps its
 * revision, so a resource that never existed before still starts at zero, and its application row
 * is not touched. Returns `false` when the key holds a floor the revision cannot be placed above:
 * a floor at the largest `bigint` has no successor, and an owner committed at the column default
 * would hold a revision the earlier generation already used, so the caller must abort the
 * initialization rather than write the owner. (Raising the floor by one would otherwise be a
 * `bigint out of range` error from the server, surfaced as a raw driver failure.)
 */
export async function seedSharingRevision(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
): Promise<boolean> {
	const { resourceTable, tenantColumn, idColumn, revisionColumn, revisionFloorTable } = context;
	const floor = `SELECT revision_floor.sharing_revision FROM ${revisionFloorTable} AS revision_floor
  WHERE revision_floor.tenant_id = $1 AND revision_floor.resource_id = $2`;
	if (await revisionFloorExists(context, executor, tenantId, resourceId)) {
		// With a floor, the update must reach the row: a revision already above the floor is kept
		// as it is, and only a floor with no successor matches nothing, which is the failure.
		const seeded = first(
			await executor.query<SqlRow>(
				`UPDATE ${resourceTable} SET ${revisionColumn} = CASE WHEN ${revisionColumn} <= (${floor}) THEN (${floor}) + 1 ELSE ${revisionColumn} END
WHERE ${tenantColumn} = $1 AND ${idColumn} = $2 AND (${floor}) < ${MAX_POSTGRES_BIGINT}
RETURNING ${revisionColumn}::text AS sharing_revision`,
				values(tenantId, resourceId),
			),
		);
		const revision = seeded && asString(seeded.sharing_revision);
		if (!revision || !SHARING_REVISION_PATTERN.test(revision)) return false;
	}
	await executor.query(
		`INSERT INTO ${revisionFloorTable} AS revision_floor (tenant_id, resource_id, sharing_revision)
SELECT ${tenantColumn}, ${idColumn}, ${revisionColumn} FROM ${resourceTable} WHERE ${tenantColumn} = $1 AND ${idColumn} = $2
ON CONFLICT (tenant_id, resource_id) DO UPDATE SET sharing_revision = GREATEST(revision_floor.sharing_revision, EXCLUDED.sharing_revision)`,
		values(tenantId, resourceId),
	);
	return true;
}

/**
 * Whether the key holds a revision floor: an earlier generation lived under it (initialized, or
 * removed through a lifecycle seam), whatever happened to its rows since.
 */
export async function revisionFloorExists(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
): Promise<boolean> {
	const { revisionFloorTable } = context;
	return (
		first(
			await executor.query<SqlRow>(
				`SELECT 1 AS held FROM ${revisionFloorTable} WHERE tenant_id = $1 AND resource_id = $2`,
				values(tenantId, resourceId),
			),
		) !== undefined
	);
}

export async function revisionFloorExceeds(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
	expected: string,
): Promise<boolean> {
	const result = await executor.query(
		`SELECT 1 FROM ${context.revisionFloorTable}
WHERE tenant_id = $1 AND resource_id = $2 AND sharing_revision > $3::bigint`,
		values(tenantId, resourceId, expected),
	);
	return result.rowCount !== 0;
}

/**
 * Advance the sharing revision by compare-and-swap to one past both the current revision and the
 * key's floor, and raise the floor to match, in one statement. The new revision is read back as
 * text, never through the driver's `bigint` decoding. The key must hold an owner: a re-created
 * application row nobody has initialized yet starts at the column default, which a request
 * authorized against the deleted resource could otherwise match. Returns `undefined` when the
 * compare-and-swap matched no initialized row or the database returned something that is not a
 * revision.
 */
export async function bumpSharingRevision(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
	expectedSharingRevision: string,
): Promise<string | undefined> {
	const { resourceTable, tenantColumn, idColumn, revisionColumn, revisionFloorTable, ownerTable } =
		context;
	const revised = first(
		await executor.query<SqlRow>(
			`WITH revised AS (
  UPDATE ${resourceTable} SET ${revisionColumn} = GREATEST(${revisionColumn} + 1, (
    SELECT revision_floor.sharing_revision + 1 FROM ${revisionFloorTable} AS revision_floor
    WHERE revision_floor.tenant_id = $1 AND revision_floor.resource_id = $2))
  WHERE ${tenantColumn} = $1 AND ${idColumn} = $2 AND ${revisionColumn} = $3
    AND EXISTS (SELECT 1 FROM ${ownerTable} AS ownership WHERE ownership.tenant_id = $1 AND ownership.resource_id = $2)
  RETURNING ${tenantColumn} AS tenant_id, ${idColumn} AS resource_id, ${revisionColumn} AS sharing_revision
), raised AS (
  INSERT INTO ${revisionFloorTable} AS revision_floor (tenant_id, resource_id, sharing_revision)
  SELECT tenant_id, resource_id, sharing_revision FROM revised
  ON CONFLICT (tenant_id, resource_id) DO UPDATE SET sharing_revision = GREATEST(revision_floor.sharing_revision, EXCLUDED.sharing_revision)
)
SELECT sharing_revision::text AS sharing_revision FROM revised`,
			values(tenantId, resourceId, expectedSharingRevision),
		),
	);
	const revision = revised && asString(revised.sharing_revision);
	return revision && SHARING_REVISION_PATTERN.test(revision) ? revision : undefined;
}
