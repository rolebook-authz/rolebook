import { randomUUID } from "node:crypto";
import type { ResourceRef } from "@rolebook/core";
import type {
	ApplyMutationRequest,
	ReadMutationIdempotencyRequest,
	ReadMutationIdempotencyResult,
	SharingAuditEvent,
} from "@rolebook/sharing";
import { MAX_AUDIT_EVENT_ID_LENGTH, validAuditEventId, validOpaqueId } from "@rolebook/sharing";
import type { CreateSqliteSharingAdapterOptions } from "./adapter.js";
import {
	descriptorControlPrefix,
	type HierarchyControlTableNames,
	hierarchyControlTables,
	type SqliteDescriptorProfileClaim,
} from "./hierarchy-store.js";
import {
	asString,
	epochMilliseconds,
	first,
	MAX_SQLITE_INTEGER,
	type ResourceRow,
	refFrom,
	SHARING_REVISION_PATTERN,
	single,
	subjectValues,
	values,
} from "./rows.js";
import {
	quoteIdentifier,
	RESOURCE_VERSION_ALIAS,
	type ResourceKeyGuard,
	resourceDeleteCleanup,
	resourceKeyGuard,
	resourceTableName,
	SHARING_REVISION_ALIAS,
	type SqliteResourceDescriptor,
	sharingTables,
	sqliteDescriptorBinding,
} from "./schema.js";
import type { ParameterizedSqliteExecutor, SqlResult, SqlRow, SqlValue } from "./sql.js";

/**
 * Everything an adapter operation needs, fixed when the adapter is created: the caller's options
 * (whose fences are still looked up at each use), the resource descriptor, and every identifier
 * already validated and quoted.
 */
export interface SqliteAdapterContext {
	readonly options: CreateSqliteSharingAdapterOptions;
	/** Subject types that may hold memberships but never own a resource. */
	readonly groupSubjectTypes: ReadonlySet<string>;
	/** Log an operator configuration message at most once per adapter. */
	readonly warnOnce: (message: string) => void;
	/**
	 * Log the missing verified-email invitation fence diagnostic at most once per adapter, on
	 * its own latch: it neither suppresses nor is suppressed by `warnOnce`.
	 */
	readonly warnEmailInvitationOnce: (message: string) => void;
	readonly descriptor: SqliteResourceDescriptor;
	readonly sql: ParameterizedSqliteExecutor;
	readonly resourceTable: string;
	readonly tenantColumn: string;
	readonly idColumn: string;
	readonly revisionColumn: string;
	/** The application table's name, unquoted, for catalog reads. */
	readonly applicationTable: string;
	/** The select list when `resourceColumns` fixes it; otherwise it is read per transaction. */
	readonly configuredSelection: string | undefined;
	/** The reserved version and revision aliases every application-table read ends with. */
	readonly selectionAliases: string;
	readonly ownerTable: string;
	readonly memberTable: string;
	readonly invitationTable: string;
	readonly auditTable: string;
	readonly idempotencyTable: string;
	readonly lifecycleTable: string;
	readonly revisionFloorTable: string;
	readonly deleteCleanup: ResourceKeyGuard;
	readonly keyGuard: ResourceKeyGuard;
	/** The descriptor's bound R6 control profile tables (main namespace). */
	readonly writerBarrier: HierarchyControlTableNames;
	/** What this descriptor claims, validated against the profile registry before B. */
	readonly profileClaim: SqliteDescriptorProfileClaim;
}

/**
 * The sharing revision and an INTEGER resource version, read as exact text under reserved
 * aliases: an SQLite INTEGER above 2^53 does not survive a JavaScript number, and two versions
 * that round to the same number would pass the version compare. Only INTEGER values are cast, so
 * every other version reads exactly as before: a JavaScript number is already exact for a REAL
 * (whose text cast renders differently and, in older SQLite, to 15 digits), and a BLOB cast to
 * text can decode two different values to one string. The revision alias stays last.
 */
function selectionAliases(versionColumn: string, revisionColumn: string): string {
	const version = `CASE typeof(${versionColumn}) WHEN 'integer' THEN CAST(${versionColumn} AS TEXT) END AS ${quoteIdentifier(RESOURCE_VERSION_ALIAS)}`;
	const revision = `CAST(${revisionColumn} AS TEXT) AS ${quoteIdentifier(SHARING_REVISION_ALIAS)}`;
	return `${version}, ${revision}`;
}

/**
 * With `resourceColumns`, the select list is fixed: the key, version, and revision columns the
 * adapter itself needs plus exactly the named ones, then the aliases. Without it, `undefined`: the
 * whole row is read through a list built from the catalog (see `resourceSelectList`).
 */
function configuredSelectList(
	descriptor: SqliteResourceDescriptor,
	aliases: string,
): string | undefined {
	const resourceColumns: unknown = descriptor.resourceColumns;
	if (resourceColumns === undefined) return undefined;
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
	return [...columns, aliases].join(", ");
}

/** Quote any catalog column name: SQLite escapes a double quote inside one by doubling it. */
function quoteColumnName(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

/**
 * The select list for one application-table read, in the transaction that runs it. Without
 * `resourceColumns` the whole row is read, but never as `*`: the current columns are read from the
 * catalog in that same snapshot and each is selected under its own name as an explicit alias. A
 * row is then keyed by the names written in the statement, whatever column metadata a driver
 * reports or caches for it. (A driver that names `*` columns from an earlier preparation, as bun's
 * `Database.query()` cache does after an `ALTER TABLE`, would otherwise put one column's value
 * under another column's name.) Generated columns are included, as `*` includes them; an
 * application column named like a reserved alias is left out, so the alias always wins.
 */
export async function resourceSelectList(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
): Promise<string> {
	if (context.configuredSelection !== undefined) return context.configuredSelection;
	const rows = (
		await executor.query<SqlRow>(
			"SELECT name FROM pragma_table_xinfo(?, 'main') WHERE hidden <> 1 ORDER BY cid",
			[context.applicationTable],
		)
	).rows;
	const columns = rows.flatMap((row) => {
		const name = row.name;
		return typeof name === "string" &&
			name !== SHARING_REVISION_ALIAS &&
			name !== RESOURCE_VERSION_ALIAS
			? [`${quoteColumnName(name)} AS ${quoteColumnName(name)}`]
			: [];
	});
	if (columns.length === 0) {
		throw new Error(
			`rolebook sharing cannot read the columns of application table ${context.applicationTable}`,
		);
	}
	return [...columns, context.selectionAliases].join(", ");
}

/** Validate and quote every identifier once, before any SQL runs. */
export function createAdapterContext(
	options: CreateSqliteSharingAdapterOptions,
): SqliteAdapterContext {
	const descriptor = Object.freeze({
		...options.resource,
		...(Array.isArray(options.resource.resourceColumns)
			? { resourceColumns: Object.freeze([...options.resource.resourceColumns]) }
			: {}),
	});
	options = Object.freeze({ ...options, resource: descriptor });
	const sql = options.executor;
	const tables = sharingTables(descriptor);
	const applicationTable = resourceTableName(descriptor);
	const resourceTable = quoteIdentifier(["main", applicationTable]);
	const tenantColumn = quoteIdentifier([descriptor.tenantColumn]);
	const idColumn = quoteIdentifier([descriptor.idColumn]);
	const revisionColumn = quoteIdentifier([
		descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision",
	]);
	const aliases = selectionAliases(
		quoteIdentifier([descriptor.resourceVersionColumn]),
		revisionColumn,
	);
	const configuredSelection = configuredSelectList(descriptor, aliases);
	const groupTypes: unknown = options.groupSubjectTypes ?? ["team"];
	if (!Array.isArray(groupTypes) || !groupTypes.every((type) => typeof type === "string"))
		throw new TypeError("groupSubjectTypes must be an array of subject types");
	const groupSubjectTypes: ReadonlySet<string> = new Set(groupTypes as readonly string[]);
	// R6: every adapter binds its descriptor's explicit (main-pinned) hierarchy control profile,
	// validated against the immutable registry before B on every read and write.
	const writerBarrier = hierarchyControlTables(descriptorControlPrefix(descriptor));
	const profileClaim: SqliteDescriptorProfileClaim = Object.freeze({
		sharingTablePrefix: descriptor.sharingTablePrefix,
		resourceType: descriptor.resourceType,
		descriptorBinding: sqliteDescriptorBinding(descriptor),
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
		options,
		groupSubjectTypes,
		warnOnce,
		warnEmailInvitationOnce,
		descriptor,
		sql,
		resourceTable,
		tenantColumn,
		idColumn,
		revisionColumn,
		applicationTable,
		configuredSelection,
		selectionAliases: aliases,
		ownerTable: quoteIdentifier(["main", tables.owner]),
		memberTable: quoteIdentifier(["main", tables.member]),
		invitationTable: quoteIdentifier(["main", tables.invitation]),
		auditTable: quoteIdentifier(["main", tables.audit]),
		idempotencyTable: quoteIdentifier(["main", tables.idempotency]),
		lifecycleTable: quoteIdentifier(["main", tables.lifecycle]),
		revisionFloorTable: quoteIdentifier(["main", tables.revisionFloor]),
		deleteCleanup: resourceDeleteCleanup(descriptor),
		keyGuard: resourceKeyGuard(descriptor),
		writerBarrier,
		profileClaim,
	});
}

/**
 * The one place a sharing row is matched to a subject. Every subject-scoped lookup (the
 * membership projection of `readAccess`/`readAccessBatch` and the owner/member candidate scans)
 * builds its predicate here: the row's `(subject_type, subject_id)` pair equals one of the
 * principals, bound as one JSON array of `[type, id]` pairs. Pairs are compared exactly as row
 * values, never as a type in one list and an ID in the other, so `(user, design)` never matches
 * principals `(user, alice)` and `(team, design)`.
 */
export function principalFilter(
	alias: string,
	principals: readonly ResourceRef[],
): {
	readonly sql: string;
	readonly values: readonly SqlValue[];
} {
	return {
		sql: `(${alias}.subject_type, ${alias}.subject_id) IN (SELECT json_extract(principal.value, '$[0]'), json_extract(principal.value, '$[1]') FROM json_each(?) AS principal)`,
		values: [JSON.stringify(principals.map((principal) => subjectValues(principal)))],
	};
}

/** Bind a bounded ID list as one JSON array parameter, read in SQL with `json_each(?)`. */
export function jsonArray(items: readonly string[]): SqlValue {
	return JSON.stringify(items);
}

export async function resourceRow(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
): Promise<ResourceRow | undefined> {
	const { resourceTable, tenantColumn, idColumn } = context;
	const selection = await resourceSelectList(context, executor);
	return first(
		await executor.query<ResourceRow>(
			`SELECT ${selection} FROM ${resourceTable} WHERE ${tenantColumn} = ? AND ${idColumn} = ? LIMIT 1`,
			values(tenantId, resourceId),
		),
	);
}

export function resourceVersionFrom(
	context: SqliteAdapterContext,
	row: ResourceRow,
): string | undefined {
	const { descriptor } = context;
	return (
		descriptor.resourceVersion?.(row) ??
		asString(row[RESOURCE_VERSION_ALIAS] ?? row[descriptor.resourceVersionColumn])
	);
}

export function sharingRevisionFrom(row: ResourceRow): string | undefined {
	return asString(row[SHARING_REVISION_ALIAS]);
}

/**
 * The row checks both read paths must agree on: the row maps to this descriptor's resource type
 * and to the ID it was fetched for, and carries a well-formed revision and resource version.
 */
export function validatedSnapshot(
	context: SqliteAdapterContext,
	row: ResourceRow,
	resourceId: string,
):
	| {
			readonly resource: ReturnType<SqliteResourceDescriptor["resourceFromRow"]>;
			readonly resourceVersion: string;
			readonly sharingRevision: string;
	  }
	| undefined {
	const { descriptor } = context;
	const resource = descriptor.resourceFromRow(row);
	if (resource.ref.type !== descriptor.resourceType || resource.ref.id !== resourceId)
		return undefined;
	const sharingRevision = sharingRevisionFrom(row);
	const resourceVersion = resourceVersionFrom(context, row);
	if (!sharingRevision || !resourceVersion || !SHARING_REVISION_PATTERN.test(sharingRevision))
		return undefined;
	return { resource, resourceVersion, sharingRevision };
}

/**
 * The incarnation identifier of the key's live owner row, read in the caller's writing
 * transaction, or `null` when the key has no owner row. An owner row without one (written by an
 * instance still running an older release during a rollout) is given one here, with an `UPDATE`
 * in the same transaction, so the event about to be stamped and every later one share it. Every
 * audit row is stamped with the result (see `appendAudit`).
 */
export async function ownerIncarnation(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
): Promise<string | null> {
	const row = first(
		await executor.query<SqlRow>(
			`SELECT incarnation_id FROM ${context.ownerTable} WHERE tenant_id = ? AND resource_id = ?`,
			values(tenantId, resourceId),
		),
	);
	if (!row) return null;
	if (typeof row.incarnation_id === "string" && row.incarnation_id.length > 0)
		return row.incarnation_id;
	const minted = randomUUID();
	await executor.query(
		`UPDATE ${context.ownerTable} SET incarnation_id = ? WHERE tenant_id = ? AND resource_id = ?`,
		values(minted, tenantId, resourceId),
	);
	return minted;
}

/**
 * Append one audit row stamped with `incarnationId`, the identifier of the owner row that is
 * live for the event's key in the writing transaction (for a deletion, the row being removed).
 * Refuses an event ID that fails `validAuditEventId` (a string of 1 to `MAX_AUDIT_EVENT_ID_LENGTH`
 * UTF-16 units whose JSON form leaves room for a cursor) with `RangeError`, so no row the read path
 * would reject or could not page past can be written through a direct adapter call.
 */
export async function appendAudit(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	audit: SharingAuditEvent,
	incarnationId: string | null,
): Promise<void> {
	const { auditTable } = context;
	if (!validAuditEventId(audit.id))
		throw new RangeError(
			`audit event id must be a string of 1 to ${MAX_AUDIT_EVENT_ID_LENGTH} characters that can be issued as a cursor`,
		);
	await executor.query(
		`INSERT INTO ${auditTable} (event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, invitation_id, from_tenant_id, to_tenant_id, occurred_at, idempotency_key, incarnation_id, lineage_direct, lineage_witness)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		values(
			audit.id,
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
			epochMilliseconds(audit.occurredAt),
			audit.idempotencyKey,
			incarnationId,
			audit.lineageDirect ?? null,
			audit.lineageWitness ?? null,
		),
	);
}

/** Lock the resource and require the versions an operation was authorized against. */
export async function lockExpectedResource(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	expected: {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly expectedResourceVersion: string;
		readonly expectedSharingRevision: string;
	},
): Promise<"ok" | "not_found" | "conflict"> {
	// The write lock taken by BEGIN IMMEDIATE already excludes every other writer; there is no
	// row lock to take, so the read itself is the check.
	const row = await resourceRow(context, executor, expected.tenantId, expected.resourceId);
	if (!row) return "not_found";
	// A stored revision must be well formed, as validatedSnapshot and readIdempotency require.
	const revision = sharingRevisionFrom(row);
	return resourceVersionFrom(context, row) === expected.expectedResourceVersion &&
		revision !== undefined &&
		SHARING_REVISION_PATTERN.test(revision) &&
		revision === expected.expectedSharingRevision
		? "ok"
		: "conflict";
}

export function ownerRows(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
	projection: "identity" | "provenance" = "identity",
): Promise<SqlResult<SqlRow>> {
	const { ownerTable } = context;
	// Only receipt verification needs the creation evidence. Keep ordinary owner reads narrow.
	const columns =
		projection === "provenance"
			? "subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id"
			: "subject_type, subject_id, incarnation_id";
	return executor.query<SqlRow>(
		`SELECT ${columns} FROM ${ownerTable} WHERE tenant_id = ? AND resource_id = ?`,
		values(tenantId, resourceId),
	);
}

export async function currentOwner(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
): Promise<ResourceRef | undefined> {
	// Exactly one owner row, like readAccess: two rows mean corrupted state, never a transferable owner.
	const row = single(await ownerRows(context, executor, tenantId, resourceId));
	return row ? refFrom(row, "subject_type", "subject_id") : undefined;
}

/** Whether `subject` is the owner. An owner is never also an ordinary member row. */
export function ownerRowFor(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
	subject: ResourceRef,
): Promise<SqlResult> {
	const { ownerTable } = context;
	return executor.query(
		`SELECT 1 FROM ${ownerTable} WHERE tenant_id = ? AND resource_id = ? AND subject_type = ? AND subject_id = ?`,
		values(tenantId, resourceId, ...subjectValues(subject)),
	);
}

export function deleteMember(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
	subject: ResourceRef,
): Promise<SqlResult> {
	const { memberTable } = context;
	return executor.query(
		`DELETE FROM ${memberTable} WHERE tenant_id = ? AND resource_id = ? AND subject_type = ? AND subject_id = ? RETURNING 1`,
		values(tenantId, resourceId, ...subjectValues(subject)),
	);
}

/**
 * The instant membership expiry is compared with, as epoch milliseconds: the adapter's `clock`
 * when one is configured (the same clock `createSharing` uses in deterministic tests), otherwise
 * the process clock. Computed once per statement and bound as a parameter, so every row one
 * statement touches is compared with the same instant; mutations run under `BEGIN IMMEDIATE`, so
 * no other writer changes a row between that instant and the commit.
 */
export function expiryNow(context: SqliteAdapterContext): number {
	return epochMilliseconds(context.options.clock?.now() ?? new Date());
}

/**
 * Insert a membership row. On a conflict with the subject's existing row:
 * - `replaceExpired` (grants and invitation acceptance) overwrites the row only when it has
 *   expired, taking every column from the new one, and leaves a live row exactly as it is;
 * - `replaceRole` (the former owner after a transfer) sets the role and makes the row permanent.
 *
 * `RETURNING 1` yields one row for an insert or a replacement and none for a live-row conflict,
 * whatever changed-row count a driver reports for an upsert.
 */
export function insertMember(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	member: {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly subject: ResourceRef;
		readonly role: string;
		readonly createdAt: Date;
		readonly createdBy: ResourceRef;
		/** Absent for a permanent membership. */
		readonly expiresAt?: Date;
	},
	onConflict: "replaceExpired" | "replaceRole",
): Promise<SqlResult> {
	const { memberTable } = context;
	const conflict =
		onConflict === "replaceRole"
			? "DO UPDATE SET role = excluded.role, expires_at = NULL"
			: `DO UPDATE SET role = excluded.role, expires_at = excluded.expires_at, created_at = excluded.created_at, created_by_type = excluded.created_by_type, created_by_id = excluded.created_by_id
  WHERE membership.expires_at IS NOT NULL AND membership.expires_at <= ?`;
	return executor.query(
		`INSERT INTO ${memberTable} AS membership (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (tenant_id, resource_id, subject_type, subject_id) ${conflict}
RETURNING 1`,
		values(
			member.tenantId,
			member.resourceId,
			...subjectValues(member.subject),
			member.role,
			epochMilliseconds(member.createdAt),
			...subjectValues(member.createdBy),
			member.expiresAt === undefined ? null : epochMilliseconds(member.expiresAt),
			...(onConflict === "replaceExpired" ? values(expiryNow(context)) : []),
		),
	);
}

/** Mutation and lifecycle receipts have separate key namespaces. */
export async function receiptAudit(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	input: ReadMutationIdempotencyRequest,
	incarnationId: string,
) {
	const { tenantId, resourceId, idempotencyKey } = input;
	const { rows } = await tx.query(
		`SELECT rowid, event_id, action, invitation_id, actor_type, actor_id, subject_type, subject_id, incarnation_id FROM ${context.auditTable}
WHERE tenant_id = ? AND resource_id = ? AND idempotency_key = ? AND incarnation_id = ?
AND action NOT IN ('resource.initialized', 'resource.deleted', 'resource.moved') LIMIT 2`,
		[tenantId, resourceId, idempotencyKey, incarnationId],
	);
	const eventId = rows[0]?.event_id;
	return { rows, eventId: validOpaqueId(eventId) ? eventId : undefined };
}

export async function readIdempotency(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	request: ReadMutationIdempotencyRequest,
): Promise<ReadMutationIdempotencyResult> {
	const { idempotencyTable } = context;
	const existing = first(
		await executor.query<SqlRow>(
			`SELECT CAST(resulting_sharing_revision AS TEXT) AS resulting_sharing_revision, idempotency_fingerprint, policy_version FROM ${idempotencyTable}
WHERE tenant_id = ? AND resource_id = ? AND idempotency_key = ?`,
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
			...(policyVersion && policyVersion.length > 0 && policyVersion.length <= 512
				? { policyVersion }
				: {}),
		};
	}
	if (existing) return { status: "conflict" };
	return { status: "missing" };
}

export async function recordIdempotency(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	resultingSharingRevision: string,
): Promise<void> {
	const { idempotencyTable } = context;
	await executor.query(
		`INSERT INTO ${idempotencyTable} (tenant_id, resource_id, idempotency_key, idempotency_fingerprint, resulting_sharing_revision, policy_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		values(
			input.tenantId,
			input.resourceId,
			input.idempotencyKey,
			input.idempotencyFingerprint,
			resultingSharingRevision,
			typeof input.policyVersion === "string" &&
				input.policyVersion.length > 0 &&
				input.policyVersion.length <= 512
				? input.policyVersion
				: null,
			expiryNow(context),
		),
	);
}

/*
 * The revision floor table holds the highest sharing revision each `(tenant, resource)` key has
 * held. It has no foreign key, so it survives a deletion, a move, or a direct application DELETE.
 * Every revision this adapter writes lands strictly above the key's floor and raises it, so a
 * resource re-created under a reused ID never repeats a revision a stale authorization holds.
 */

/** SQL: the key's floor, or NULL when it has none. Binds the tenant and resource IDs. */
function floorSql(context: SqliteAdapterContext): string {
	return `(SELECT revision_floor.sharing_revision FROM ${context.revisionFloorTable} AS revision_floor WHERE revision_floor.tenant_id = ? AND revision_floor.resource_id = ?)`;
}

/** Raise the key's floor to `sharingRevision`, an exact decimal string; it never lowers. */
export async function recordRevisionFloor(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
	sharingRevision: string,
): Promise<void> {
	await executor.query(
		`INSERT INTO ${context.revisionFloorTable} (tenant_id, resource_id, sharing_revision) VALUES (?, ?, CAST(? AS INTEGER))
ON CONFLICT (tenant_id, resource_id) DO UPDATE SET sharing_revision = MAX(sharing_revision, excluded.sharing_revision)`,
		values(tenantId, resourceId, sharingRevision),
	);
}

/**
 * On initialization, lift a re-created resource's revision past every revision an earlier resource
 * with this key held, then record the result as the floor. A key with no floor keeps its revision,
 * so a resource that never existed before still starts at zero, and its application row is not
 * touched. Returns `false` when the key holds a floor the revision cannot be placed above: a floor
 * at SQLite's largest INTEGER has no successor (`+ 1` would silently become a REAL), and an owner
 * committed at the column default would hold a revision the earlier generation already used, so
 * the caller must abort the initialization rather than write the owner.
 */
export async function seedSharingRevision(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
): Promise<boolean> {
	const { resourceTable, tenantColumn, idColumn, revisionColumn, revisionFloorTable } = context;
	const floor = floorSql(context);
	if (await revisionFloorExists(context, executor, tenantId, resourceId)) {
		// With a floor, the update must reach the row: a revision already above the floor is kept
		// as it is, and only a floor with no successor matches nothing, which is the failure.
		const seeded = first(
			await executor.query<SqlRow>(
				`UPDATE ${resourceTable} SET ${revisionColumn} = CASE WHEN ${revisionColumn} <= ${floor} THEN ${floor} + 1 ELSE ${revisionColumn} END
WHERE ${tenantColumn} = ? AND ${idColumn} = ? AND ${floor} < ${MAX_SQLITE_INTEGER}
RETURNING CAST(${revisionColumn} AS TEXT) AS sharing_revision`,
				values(
					tenantId,
					resourceId,
					tenantId,
					resourceId,
					tenantId,
					resourceId,
					tenantId,
					resourceId,
				),
			),
		);
		const revision = seeded && asString(seeded.sharing_revision);
		if (!revision || !SHARING_REVISION_PATTERN.test(revision)) return false;
	}
	await executor.query(
		`INSERT INTO ${revisionFloorTable} (tenant_id, resource_id, sharing_revision)
SELECT ${tenantColumn}, ${idColumn}, ${revisionColumn} FROM ${resourceTable} WHERE ${tenantColumn} = ? AND ${idColumn} = ?
ON CONFLICT (tenant_id, resource_id) DO UPDATE SET sharing_revision = MAX(sharing_revision, excluded.sharing_revision)`,
		values(tenantId, resourceId),
	);
	return true;
}

/**
 * Whether the key holds a revision floor: an earlier generation lived under it (initialized, or
 * removed through a lifecycle seam), whatever happened to its rows since.
 */
export async function revisionFloorExists(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
): Promise<boolean> {
	return (
		first(
			await executor.query<SqlRow>(
				`SELECT 1 AS held FROM ${context.revisionFloorTable} WHERE tenant_id = ? AND resource_id = ?`,
				values(tenantId, resourceId),
			),
		) !== undefined
	);
}

/** Distinguish a floor ahead of the move precondition from exhaustion at that revision. */
export async function revisionFloorExceeds(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
	expectedSharingRevision: string,
): Promise<boolean> {
	const row = first(
		await executor.query<SqlRow>(
			`SELECT CAST(${floorSql(context)} AS TEXT) AS sharing_revision`,
			values(tenantId, resourceId),
		),
	);
	const floor = row?.sharing_revision;
	return (
		typeof floor === "string" &&
		SHARING_REVISION_PATTERN.test(floor) &&
		BigInt(floor) > BigInt(expectedSharingRevision)
	);
}

/**
 * Advance the sharing revision by compare-and-increment to one past both the current revision and
 * the key's floor, then raise the floor to match. The revision is compared and read back as exact
 * text, and neither `+ 1` may pass SQLite's largest INTEGER (it would silently become a REAL). The
 * resource must still be initialized: a row re-created under a deleted resource's ID, before
 * anyone initializes it, can carry the revision a stale authorization expects. Returns `undefined`
 * when the compare-and-increment matched no row.
 */
export async function bumpSharingRevision(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
	expectedSharingRevision: string,
): Promise<string | undefined> {
	const { resourceTable, tenantColumn, idColumn, revisionColumn, ownerTable } = context;
	const floor = floorSql(context);
	const revised = first(
		await executor.query<SqlRow>(
			`UPDATE ${resourceTable} SET ${revisionColumn} = MAX(${revisionColumn} + 1, COALESCE(${floor} + 1, 0))
WHERE ${tenantColumn} = ? AND ${idColumn} = ? AND CAST(${revisionColumn} AS TEXT) = ?
  AND ${revisionColumn} < ${MAX_SQLITE_INTEGER} AND COALESCE(${floor}, 0) < ${MAX_SQLITE_INTEGER}
  AND EXISTS (SELECT 1 FROM ${ownerTable} WHERE tenant_id = ? AND resource_id = ?)
RETURNING CAST(${revisionColumn} AS TEXT) AS sharing_revision`,
			values(
				tenantId,
				resourceId,
				tenantId,
				resourceId,
				expectedSharingRevision,
				tenantId,
				resourceId,
				tenantId,
				resourceId,
			),
		),
	);
	const revision = revised && asString(revised.sharing_revision);
	if (!revision || !SHARING_REVISION_PATTERN.test(revision)) return undefined;
	await recordRevisionFloor(context, executor, tenantId, resourceId, revision);
	return revision;
}

/**
 * Whether any row of `tables` (quoted live sharing tables) remains for the key. Each lookup is a
 * primary-key prefix.
 */
export async function sharingRowsExist(
	executor: ParameterizedSqliteExecutor,
	tables: readonly string[],
	tenantId: string,
	resourceId: string,
): Promise<boolean> {
	const found = await executor.query<SqlRow>(
		`${tables.map((table) => `SELECT 1 FROM ${table} WHERE tenant_id = ? AND resource_id = ?`).join("\nUNION ALL ")}\nLIMIT 1`,
		tables.flatMap(() => values(tenantId, resourceId)),
	);
	return first(found) !== undefined;
}
