import { createHash, randomUUID } from "node:crypto";
import type { ResourceRef } from "@rolebook/core";
import {
	dedupeRefs,
	MAX_OPAQUE_ID_LENGTH,
	sameRef,
	validOpaqueId,
	validAuditEventId,
} from "@rolebook/sharing";
import type { MembershipPlan } from "@rolebook/sharing/internal/transaction-runtime";
import type {
	DeleteSqliteResourceInTransactionInput,
	InitializeSqliteSharingResourceInput,
	InitializeSqliteSharingResourceResult,
	MoveSqliteResourceInTransactionInput,
	SqliteLifecycleResult,
} from "./adapter.js";
import { assertWritableConnection } from "./connection.js";
import { SqliteLifecycleConflictError } from "./errors.js";
import { refuseSqliteGraphLifecycle } from "./group-graph-fence.js";
import { flatWriterBarrier } from "./hierarchy-store.js";
import {
	assertBoundFlatGraph,
	isBoundAdapter,
	refuseUnsupportedBoundRoute,
	refusal,
	runBoundLifecycle,
	runBoundInitialization,
	verifyBoundTransaction,
	writeOwnerIncarnation,
} from "./membership-bridge.js";
import { resourceKeyGuardState } from "./migrate.js";
import {
	asString,
	epochMilliseconds,
	first,
	refFrom,
	SHARING_REVISION_PATTERN,
	single,
	subjectValues,
	values,
} from "./rows.js";
import {
	assertImmediateTransactionRegistered,
	attestedScopedTransaction,
	type ImmediateSqliteTransaction,
	isImmediateTransactionRegistered,
	LifecycleRollbackOutcome,
	markImmediateTransactionRollbackOnly,
	markLifecycleApplied,
	markLifecycleRollbackNonApplied,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	withImmediateRetryWithin,
} from "./sql.js";
import {
	appendAudit,
	bumpSharingRevision,
	currentOwner,
	lockExpectedResource,
	ownerRows,
	recordRevisionFloor,
	resourceRow,
	resourceVersionFrom,
	revisionFloorExceeds,
	revisionFloorExists,
	type SqliteAdapterContext,
	seedSharingRevision,
	sharingRevisionFrom,
	sharingRowsExist,
} from "./statements.js";

function initializedOwnerResult(
	current: ResourceRef | undefined,
	owner: ResourceRef,
): "already_initialized" | "owner_mismatch" {
	return current !== undefined && sameRef(current, owner)
		? "already_initialized"
		: "owner_mismatch";
}

/**
 * Mirrors the core sharing command fence: the caller can nominate additional identities, but the
 * lifecycle actor is always a source-tenant requirement.
 */
function lifecycleEligibleSubjects(
	input: Pick<DeleteSqliteResourceInTransactionInput, "actor" | "requiredEligibleSubjects">,
): readonly ResourceRef[] {
	return dedupeRefs([input.actor, ...input.requiredEligibleSubjects]);
}

/** A key that already reads as a SHA-256 hex digest always takes the digest form too. */
const DIGEST_SHAPED = /^[0-9a-f]{64}$/;

/**
 * The audit event ID of a lifecycle event: `prefix:key` when that fits in `MAX_OPAQUE_ID_LENGTH`
 * characters, otherwise `prefix:` and the SHA-256 hex digest of the key's UTF-8 bytes (64
 * characters). A key that is itself 64 lowercase hex characters takes the digest form as well, so a
 * readable ID can never equal the digest ID of another key, and so does a readable form that fails
 * `validAuditEventId` (one whose JSON escapes would leave no room for a cursor). Lifecycle idempotency keys are not
 * length-checked, so the digest keeps every event ID within the bound. It is deterministic, so a
 * replay produces the same ID, and short keys keep the readable form existing rows already hold.
 *
 * Exported for tests only; it is not part of the package API.
 */
export function lifecycleEventId(
	prefix: "resource.deleted" | "resource.moved",
	key: string,
): string {
	const readable = `${prefix}:${key}`;
	if (
		readable.length <= MAX_OPAQUE_ID_LENGTH &&
		validAuditEventId(readable) &&
		!DIGEST_SHAPED.test(key)
	)
		return readable;
	return `${prefix}:${createHash("sha256").update(key, "utf8").digest("hex")}`;
}

// Verification, retries and writes must all see the values supplied at entry. Freezing the
// caller's object would still leave its getters, nested references and Date under caller control.
function snapshotRef(ref: ResourceRef): ResourceRef {
	return Object.freeze({ type: ref.type, id: ref.id });
}

function snapshotDate(date: Date): Date {
	return date instanceof Date ? new Date(date.getTime()) : date;
}

function snapshotInitializeInput(
	input: InitializeSqliteSharingResourceInput,
): InitializeSqliteSharingResourceInput {
	return Object.freeze({
		tenantId: input.tenantId,
		resourceId: input.resourceId,
		owner: snapshotRef(input.owner),
		actor: snapshotRef(input.actor),
		occurredAt: snapshotDate(input.occurredAt),
	});
}

function snapshotLifecycleFields(input: LifecycleInput) {
	return {
		resourceId: input.resourceId,
		actor: snapshotRef(input.actor),
		requiredEligibleSubjects: Object.freeze(
			Array.from(input.requiredEligibleSubjects, snapshotRef),
		),
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint: input.idempotencyFingerprint,
		occurredAt: snapshotDate(input.occurredAt),
		expectedResourceVersion: input.expectedResourceVersion,
		expectedSharingRevision: input.expectedSharingRevision,
	};
}

function snapshotDeleteInput(
	input: DeleteSqliteResourceInTransactionInput,
): DeleteSqliteResourceInTransactionInput {
	return Object.freeze({
		tenantId: input.tenantId,
		...snapshotLifecycleFields(input),
		deleteResource: input.deleteResource,
	});
}

function snapshotMoveInput(
	input: MoveSqliteResourceInTransactionInput,
): MoveSqliteResourceInTransactionInput {
	return Object.freeze({
		fromTenantId: input.fromTenantId,
		toTenantId: input.toTenantId,
		...snapshotLifecycleFields(input),
		resultingResourceVersion: input.resultingResourceVersion,
		moveResource: input.moveResource,
	});
}

function initializationRequest(
	context: SqliteAdapterContext,
	input: InitializeSqliteSharingResourceInput,
) {
	return {
		operation: "initialize" as const,
		tenantId: input.tenantId,
		actor: input.actor,
		owner: input.owner,
		resource: { type: context.descriptor.resourceType, id: input.resourceId },
	};
}

export async function initializeResourceInTransaction(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: InitializeSqliteSharingResourceInput,
): Promise<InitializeSqliteSharingResourceResult> {
	return runBoundLifecycle(
		context,
		transaction,
		() => snapshotInitializeInput(input),
		async (snapshot) => initializationRequest(context, snapshot),
		(snapshot) => initializeInScope(context, transaction, snapshot),
	);
}

async function initializeInScope(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: InitializeSqliteSharingResourceInput,
): Promise<InitializeSqliteSharingResourceResult> {
	const result = await initializeOwner(context, transaction, input);
	if (isBoundAdapter(context)) {
		// These early outcomes precede the owner fence. Verify on this same worker
		// before releasing any result from a bound initialization.
		if (result === "not_found" || result === "group_owner")
			await verifyBoundTransaction(context, transaction, "read");
		if (result === "applied") markLifecycleApplied(context.sql, transaction);
		else if (markLifecycleRollbackNonApplied(context.sql, transaction))
			refuseUnsupportedBoundRoute(context, "mixedLifecycle");
	}
	return result;
}

async function initializeOwner(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: InitializeSqliteSharingResourceInput,
): Promise<InitializeSqliteSharingResourceResult> {
	const { options, descriptor, resourceTable, tenantColumn, idColumn, ownerTable } = context;
	// Checked before any read or write: a group principal never owns a resource.
	if (context.groupSubjectTypes.has(input.owner.type)) return "group_owner";
	await assertWritableConnection(transaction);
	// R6 legacy caller-owned exemption: the application may already have written in this transaction.
	await flatWriterBarrier(context, transaction, [input.tenantId], "lifecycle");
	await assertBoundFlatGraph(context, transaction, input.tenantId);
	await refuseSqliteGraphLifecycle(context, transaction, [input.tenantId]);
	const resource = await transaction.query(
		`SELECT 1 FROM ${resourceTable} WHERE ${tenantColumn} = ? AND ${idColumn} = ?`,
		values(input.tenantId, input.resourceId),
	);
	if (resource.rows.length !== 1) return "not_found";
	if (isBoundAdapter(context)) await verifyBoundTransaction(context, transaction, "lifecycle");
	else {
		const identitiesCurrent = await options.lockEligibleSubjects({
			executor: transaction,
			tenantId: input.tenantId,
			subjects: Object.freeze([input.actor, input.owner]),
			ownerCandidates: Object.freeze([input.owner]),
		});
		if (identitiesCurrent !== true) return "identity_ineligible";
	}
	const existing = first(await ownerRows(context, transaction, input.tenantId, input.resourceId));
	if (existing) {
		const result = initializedOwnerResult(
			refFrom(existing, "subject_type", "subject_id"),
			input.owner,
		);
		if (result === "already_initialized" && isBoundAdapter(context)) {
			const incarnation = existing.incarnation_id;
			if (!validOpaqueId(incarnation)) refusal("EVIDENCE_MISSING", "initialized audit");
			const audit = single(
				await transaction.query(
					`SELECT subject_type, subject_id, actor_type, actor_id FROM ${context.auditTable}
WHERE tenant_id = ? AND resource_id = ? AND incarnation_id = ? AND action = 'resource.initialized' LIMIT 2`,
					[input.tenantId, input.resourceId, incarnation],
				),
			);
			if (
				!audit ||
				audit.subject_type !== input.owner.type ||
				audit.subject_id !== input.owner.id ||
				!validOpaqueId(audit.actor_type) ||
				!validOpaqueId(audit.actor_id)
			)
				refusal("EVIDENCE_MISSING", "initialized audit");
		}
		return result;
	}
	// A resource re-created under a reused ID starts past every revision the old one held. The
	// revision is seeded before the owner row is written: a key whose floor has reached SQLite's
	// largest INTEGER has no revision left to start a new generation at, and an owner committed at
	// the column default would hold a revision the earlier generation already used, so the
	// initialization is abandoned here with nothing of it written.
	if (!(await seedSharingRevision(context, transaction, input.tenantId, input.resourceId)))
		abortInitialization(
			transaction,
			"Resource initialization cannot seed a sharing revision past the key's exhausted revision floor",
		);
	// Each initialization opens a new incarnation of the key. Its identifier stays on the owner
	// row across transfers and moves and scopes the audit history to this generation.
	const incarnationId = randomUUID();
	const owner = await transaction.query(
		`INSERT INTO ${ownerTable} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, resource_id) DO NOTHING RETURNING 1`,
		values(
			input.tenantId,
			input.resourceId,
			...subjectValues(input.owner),
			epochMilliseconds(input.occurredAt),
			...subjectValues(input.actor),
			incarnationId,
		),
	);
	if (owner.rows.length === 1) {
		await appendAudit(
			context,
			transaction,
			{
				id: `resource.initialized:${randomUUID()}`,
				tenantId: input.tenantId,
				resourceType: descriptor.resourceType,
				resourceId: input.resourceId,
				actor: input.actor,
				action: "resource.initialized",
				subject: input.owner,
				occurredAt: input.occurredAt,
				idempotencyKey: "resource.initialized",
			},
			incarnationId,
		);
		return "applied";
	}
	return initializedOwnerResult(
		await currentOwner(context, transaction, input.tenantId, input.resourceId),
		input.owner,
	);
}

export async function initializeResource(
	context: SqliteAdapterContext,
	input: InitializeSqliteSharingResourceInput,
): Promise<InitializeSqliteSharingResourceResult> {
	const snapshot = snapshotInitializeInput(input);
	const { sql } = context;
	const initialize = () =>
		withLifecycleTransaction(context, (transaction) => {
			if (isBoundAdapter(context) && !attestedScopedTransaction(sql, transaction, "immediate"))
				refuseUnsupportedBoundRoute(context, "initialize");
			return initializeInScope(context, transaction, snapshot);
		});
	return isBoundAdapter(context)
		? runBoundInitialization(context, initializationRequest(context, snapshot), initialize)
		: initialize();
}

export async function withLifecycleTransaction<T>(
	context: SqliteAdapterContext,
	operation: (transaction: ImmediateSqliteTransaction) => Promise<T>,
): Promise<T> {
	const { options, sql } = context;
	const lifecycle = isBoundAdapter(context) ? { context, entered: false } : undefined;
	try {
		return await withImmediateRetryWithin(
			sql,
			operation,
			options.busyRetry ?? {},
			undefined,
			lifecycle,
		);
	} catch (error) {
		if (lifecycle && error instanceof LifecycleRollbackOutcome && error.lifecycle === lifecycle)
			return error.value as T;
		throw error;
	}
}

/** The lifecycle command a record is matched against: its key, digest, and authorized revision. */
interface LifecycleCommand {
	readonly tenantId: string;
	readonly resourceId: string;
	readonly operation: "delete" | "move";
	readonly idempotencyKey: string;
	readonly idempotencyFingerprint: string;
	/** The sharing revision the command was authorized against; see `lifecycleIdempotency`. */
	readonly expectedSharingRevision: string;
}

/**
 * Whether a lifecycle command is new, a replay of one already applied, or a different command
 * under a reused key. This runs before the resource is read, because a replay normally finds the
 * row gone, so the record is bound to more than the caller's fingerprint: it also carries the
 * sharing revision the command was authorized against. A resource re-created under the same key
 * (and even the same application version) never repeats a sharing revision, since the revision
 * floor starts it past every revision the old one held, so a same-key, same-fingerprint command
 * authorized against the new generation conflicts instead of replaying as applied and leaving the
 * new generation's owner and grants live. A record written before the revision was stored
 * (`NULL`) can only be matched by fingerprint, so it replays as applied only while the row the
 * command removed is still gone; with a row under the source key it conflicts.
 */
export async function lifecycleIdempotency(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: LifecycleCommand,
): Promise<"new" | "already_applied" | "conflict"> {
	const { lifecycleTable } = context;
	const existing = first(
		await transaction.query<SqlRow>(
			`SELECT idempotency_fingerprint, CAST(expected_sharing_revision AS TEXT) AS expected_sharing_revision FROM ${lifecycleTable}
WHERE tenant_id = ? AND resource_id = ? AND operation = ? AND idempotency_key = ?`,
			values(input.tenantId, input.resourceId, input.operation, input.idempotencyKey),
		),
	);
	if (!existing) return "new";
	if (asString(existing.idempotency_fingerprint) !== input.idempotencyFingerprint)
		return "conflict";
	const recorded = existing.expected_sharing_revision;
	if (recorded === null || recorded === undefined) {
		if (isBoundAdapter(context)) return "conflict";
		// A fingerprint alone cannot tell a re-created resource from the one this record's command
		// removed, so the record vouches for a replay only while the operation's postcondition
		// still holds: no row under the source key, as after an applied delete or cross-tenant
		// move. A row there is a later generation (or a same-tenant move, whose row stays), and the
		// safe answer for a command the record cannot vouch for is a conflict.
		return (await resourceRow(context, transaction, input.tenantId, input.resourceId))
			? "conflict"
			: "already_applied";
	}
	// Compared as exact text, like every revision this adapter reads back; anything that is not a
	// revision cannot be the one the command was authorized against.
	if (asString(recorded) !== input.expectedSharingRevision) return "conflict";
	if (
		isBoundAdapter(context) &&
		input.operation === "delete" &&
		((await resourceRow(context, transaction, input.tenantId, input.resourceId)) !== undefined ||
			first(await ownerRows(context, transaction, input.tenantId, input.resourceId)) !== undefined)
	)
		return "conflict";
	return "already_applied";
}

export async function recordLifecycle(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: LifecycleCommand & { readonly occurredAt: Date },
): Promise<void> {
	const { lifecycleTable } = context;
	// The revision is bound as its decimal text, as the idempotency table's revision is: the STRICT
	// INTEGER column converts it exactly, and no JavaScript number rounds it.
	await transaction.query(
		`INSERT INTO ${lifecycleTable} (tenant_id, resource_id, operation, idempotency_key, idempotency_fingerprint, expected_sharing_revision, occurred_at)
VALUES (?, ?, ?, ?, ?, ?, ?)`,
		values(
			input.tenantId,
			input.resourceId,
			input.operation,
			input.idempotencyKey,
			input.idempotencyFingerprint,
			input.expectedSharingRevision,
			epochMilliseconds(input.occurredAt),
		),
	);
}

export function abortLifecycle(transaction: ImmediateSqliteTransaction, message: string): never {
	const error = new SqliteLifecycleConflictError(message);
	markImmediateTransactionRollbackOnly(transaction, error);
	throw error;
}

/**
 * Abort an initialization before its owner row is written. Unlike the lifecycle seams, the
 * caller-owned initializer also accepts a transaction the application opened itself and passed
 * through `asImmediateSqliteTransaction()`, which carries no rollback-only state to mark: the
 * thrown error is then the caller's only signal, and nothing of the initialization has been
 * written for a caller that swallows it to commit. A registered transaction is marked, so the
 * application row created alongside rolls back with it, as a lifecycle postcondition failure does.
 */
function abortInitialization(transaction: ImmediateSqliteTransaction, message: string): never {
	const error = new SqliteLifecycleConflictError(message);
	if (isImmediateTransactionRegistered(transaction))
		markImmediateTransactionRollbackOnly(transaction, error);
	throw error;
}

/**
 * Before a deletion's identity fence and callback: whether the row is a later generation under a
 * key an earlier resource held, that nobody has initialized yet. Such a row sits at the
 * column-default revision with no owner, which is exactly the state a deletion authorized against
 * the earlier generation (removed through this seam, or by the application) expects when that
 * generation was never mutated, so the version and revision compare cannot tell the two apart.
 * The revision floor outlives the earlier generation and marks the key. Mutations and moves need
 * no such check: their owner-row compare-and-increment and owner read already require an
 * initialized resource. A key with no floor never held an initialized resource and was never
 * removed through a seam, so a first generation nobody initialized may still be deleted here.
 */
export async function uninitializedLaterGeneration(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	tenantId: string,
	resourceId: string,
): Promise<boolean> {
	if (first(await ownerRows(context, transaction, tenantId, resourceId))) return false;
	return revisionFloorExists(context, transaction, tenantId, resourceId);
}

async function withLifecycleRollback<T>(
	transaction: ImmediateSqliteTransaction,
	operation: () => Promise<T>,
): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		markImmediateTransactionRollbackOnly(transaction, error);
		throw error;
	}
}

/** Lifecycle receipts outlive their application row and may predate the current incarnation. */
async function lifecycleAudit(
	context: SqliteAdapterContext,
	tx: ImmediateSqliteTransaction,
	input: DeleteSqliteResourceInTransactionInput | MoveSqliteResourceInTransactionInput,
	tenantId: string,
	action: "resource.deleted" | "resource.moved",
) {
	const row = single(
		await tx.query(
			`SELECT rowid, event_id, actor_type, actor_id, incarnation_id, from_tenant_id, to_tenant_id FROM ${context.auditTable}
WHERE tenant_id = ? AND resource_id = ? AND action = ? AND idempotency_key = ? LIMIT 2`,
			[tenantId, input.resourceId, action, input.idempotencyKey],
		),
	);
	if (
		!row ||
		typeof row.rowid !== "number" ||
		!Number.isSafeInteger(row.rowid) ||
		!validOpaqueId(row.event_id) ||
		row.event_id !== lifecycleEventId(action, input.idempotencyKey) ||
		row.actor_type !== input.actor.type ||
		row.actor_id !== input.actor.id ||
		!validOpaqueId(row.incarnation_id) ||
		(action === "resource.moved" &&
			(row.from_tenant_id !== tenantId || row.to_tenant_id !== tenantId))
	)
		refusal("EVIDENCE_MISSING", action);
	return { rowid: row.rowid, incarnationId: row.incarnation_id, eventId: row.event_id };
}

async function lifecycleOwner(
	context: SqliteAdapterContext,
	tx: ImmediateSqliteTransaction,
	tenantId: string,
	resourceId: string,
	audit: { rowid: number; incarnationId: string },
	detail: "deleted owner" | "moved owner",
) {
	const row = first(
		await tx.query(
			`SELECT subject_type, subject_id FROM ${context.auditTable}
WHERE tenant_id = ? AND resource_id = ? AND incarnation_id = ?
  AND action IN ('resource.initialized', 'ownership.transferred') AND rowid < ?
ORDER BY rowid DESC LIMIT 1`,
			[tenantId, resourceId, audit.incarnationId, audit.rowid],
		),
	);
	if (!row || !validOpaqueId(row.subject_type) || !validOpaqueId(row.subject_id))
		refusal("EVIDENCE_MISSING", detail);
	return { type: row.subject_type, id: row.subject_id };
}

function boundLiveOwner(row: SqlRow | undefined) {
	if (row && !validOpaqueId(row.incarnation_id)) refusal("EVIDENCE_MISSING", "owner incarnation");
	return row && refFrom(row, "subject_type", "subject_id");
}

type LifecycleInput = DeleteSqliteResourceInTransactionInput | MoveSqliteResourceInTransactionInput;

interface BoundLifecycle {
	readonly operation: "delete" | "move";
	readonly tenantId: string;
	readonly receipt: Awaited<ReturnType<typeof lifecycleIdempotency>>;
	readonly owner: ResourceRef;
}

function lifecycleJournal(context: SqliteAdapterContext, input: LifecycleInput) {
	return {
		resource: { type: context.descriptor.resourceType, id: input.resourceId },
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint: input.idempotencyFingerprint,
		expectedResourceVersion: String(input.expectedResourceVersion),
		expectedSharingRevision: String(input.expectedSharingRevision),
	};
}

function lifecyclePlan(
	context: SqliteAdapterContext,
	input: LifecycleInput,
	{ operation, tenantId, owner }: BoundLifecycle,
	{ incarnationId, eventId }: { incarnationId: string | null; eventId: string },
): MembershipPlan {
	if (!incarnationId) refusal("EVIDENCE_MISSING", "owner incarnation");
	return {
		...lifecycleJournal(context, input),
		operation,
		lifecycleOperation: operation,
		tenantId,
		participants: [
			{ role: "actor", subject: input.actor, positive: true },
			{ role: "owner", subject: owner, positive: true },
			...input.requiredEligibleSubjects.map((subject) => ({
				role: "subject" as const,
				subject,
				positive: true,
			})),
		],
		resultingSharingRevision:
			operation === "delete"
				? String(input.expectedSharingRevision)
				: String(BigInt(input.expectedSharingRevision) + 1n),
		incarnationId,
		eventId,
	};
}

async function nonAppliedLifecycle(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	result: Exclude<SqliteLifecycleResult, "applied">,
	replayPlan?: MembershipPlan,
): Promise<SqliteLifecycleResult> {
	if (isBoundAdapter(context)) {
		if (markLifecycleRollbackNonApplied(context.sql, transaction))
			refuseUnsupportedBoundRoute(context, "mixedLifecycle");
		if (result === "already_applied") {
			if (!replayPlan) refusal("EVIDENCE_MISSING", "lifecycle receipt");
			await verifyBoundTransaction(context, transaction, "replay", replayPlan);
		} else await verifyBoundTransaction(context, transaction, "read");
	}
	return result;
}

function deleteReceipt(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: DeleteSqliteResourceInTransactionInput,
) {
	return lifecycleIdempotency(context, transaction, {
		tenantId: input.tenantId,
		resourceId: input.resourceId,
		operation: "delete",
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint: input.idempotencyFingerprint,
		expectedSharingRevision: input.expectedSharingRevision,
	});
}

export async function resourceDeletedInTransaction(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: DeleteSqliteResourceInTransactionInput,
): Promise<SqliteLifecycleResult> {
	let bound: BoundLifecycle | undefined;
	return runBoundLifecycle(
		context,
		transaction,
		() => snapshotDeleteInput(input),
		async (snapshot) => {
			const tenantId = snapshot.tenantId;
			await assertWritableConnection(transaction);
			await flatWriterBarrier(context, transaction, [tenantId], "lifecycle");
			await assertBoundFlatGraph(context, transaction, tenantId);
			// A replayed delete has no live owner. The replay fence must prove its stored parties.
			const receipt = await deleteReceipt(context, transaction, snapshot);
			const owner =
				receipt === "already_applied"
					? undefined
					: boundLiveOwner(
							single(await ownerRows(context, transaction, tenantId, snapshot.resourceId)),
						);
			bound = {
				operation: "delete",
				tenantId,
				receipt,
				owner:
					owner ??
					(await lifecycleOwner(
						context,
						transaction,
						tenantId,
						snapshot.resourceId,
						await lifecycleAudit(context, transaction, snapshot, tenantId, "resource.deleted"),
						"deleted owner",
					)),
			};
			return {
				...lifecycleJournal(context, snapshot),
				operation: "delete",
				tenantId,
				actor: snapshot.actor,
				owner: bound.owner,
				required: snapshot.requiredEligibleSubjects,
			};
		},
		(snapshot) => deleteInScope(context, transaction, snapshot, bound),
	);
}

async function deleteInScope(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: DeleteSqliteResourceInTransactionInput,
	bound: BoundLifecycle | undefined,
): Promise<SqliteLifecycleResult> {
	const { options, descriptor } = context;
	assertImmediateTransactionRegistered(transaction);
	if (!isBoundAdapter(context)) {
		await assertWritableConnection(transaction);
		await flatWriterBarrier(context, transaction, [input.tenantId], "lifecycle");
		await refuseSqliteGraphLifecycle(context, transaction, [input.tenantId]);
	}
	const idempotency = bound?.receipt ?? (await deleteReceipt(context, transaction, input));
	if (idempotency === "already_applied" && bound) {
		const audit = await lifecycleAudit(
			context,
			transaction,
			input,
			input.tenantId,
			"resource.deleted",
		);
		return nonAppliedLifecycle(
			context,
			transaction,
			idempotency,
			lifecyclePlan(context, input, bound, audit),
		);
	}
	if (idempotency !== "new") return nonAppliedLifecycle(context, transaction, idempotency);
	const locked = await lockExpectedResource(context, transaction, input);
	if (locked !== "ok") return nonAppliedLifecycle(context, transaction, locked);
	// The expected version and revision are also what a re-created row nobody has initialized yet
	// carries, so a deletion authorized against the earlier generation would otherwise pass.
	if (await uninitializedLaterGeneration(context, transaction, input.tenantId, input.resourceId))
		return nonAppliedLifecycle(context, transaction, "conflict");
	if (isBoundAdapter(context)) await verifyBoundTransaction(context, transaction, "lifecycle");
	else {
		const identitiesCurrent = await options.lockEligibleSubjects({
			executor: transaction,
			tenantId: input.tenantId,
			subjects: lifecycleEligibleSubjects(input),
		});
		if (identitiesCurrent !== true) return "identity_ineligible";
	}
	// The deletion event belongs to the incarnation it ends: read the owner row before it goes.
	const incarnationId = await writeOwnerIncarnation(
		context,
		transaction,
		input.tenantId,
		input.resourceId,
	);
	return withLifecycleRollback(transaction, async () => {
		// The key guard is what stops a callback that re-keys the row instead of deleting it from
		// taking the sharing rows along; without it the check below would look under the old key only.
		if ((await resourceKeyGuardState(transaction, context.keyGuard)) !== "exact")
			abortLifecycle(
				transaction,
				`Resource key guard trigger ${context.keyGuard.name} is missing or altered; rerun applyResourceSharingMigrations()`,
			);
		if ((await resourceKeyGuardState(transaction, context.deleteCleanup)) !== "exact")
			abortLifecycle(
				transaction,
				`Resource delete cleanup trigger ${context.deleteCleanup.name} is missing or altered; rerun applyResourceSharingMigrations()`,
			);
		const { deleteResource } = input;
		const application = await deleteResource(transaction);
		if (application !== "applied")
			abortLifecycle(
				transaction,
				"Resource deletion callback did not report a completed conditional delete",
			);
		if (await resourceRow(context, transaction, input.tenantId, input.resourceId))
			abortLifecycle(
				transaction,
				"Resource deletion callback left the authoritative resource row live",
			);
		const { ownerTable, memberTable, invitationTable, idempotencyTable } = context;
		if (
			await sharingRowsExist(
				transaction,
				[ownerTable, memberTable, invitationTable, idempotencyTable],
				input.tenantId,
				input.resourceId,
			)
		)
			abortLifecycle(
				transaction,
				"Resource deletion callback left the resource's sharing state live",
			);
		// The floor outlives the row, so a resource re-created under this ID cannot repeat a revision.
		await recordRevisionFloor(
			context,
			transaction,
			input.tenantId,
			input.resourceId,
			input.expectedSharingRevision,
		);
		await recordLifecycle(context, transaction, {
			tenantId: input.tenantId,
			resourceId: input.resourceId,
			operation: "delete",
			idempotencyKey: input.idempotencyKey,
			idempotencyFingerprint: input.idempotencyFingerprint,
			expectedSharingRevision: input.expectedSharingRevision,
			occurredAt: input.occurredAt,
		});
		const eventId = lifecycleEventId("resource.deleted", input.idempotencyKey);
		await appendAudit(
			context,
			transaction,
			{
				id: eventId,
				tenantId: input.tenantId,
				resourceType: descriptor.resourceType,
				resourceId: input.resourceId,
				actor: input.actor,
				action: "resource.deleted",
				occurredAt: input.occurredAt,
				idempotencyKey: input.idempotencyKey,
			},
			incarnationId,
		);
		if (bound) {
			await verifyBoundTransaction(
				context,
				transaction,
				"completion",
				lifecyclePlan(context, input, bound, { incarnationId, eventId }),
			);
			markLifecycleApplied(context.sql, transaction);
		}
		return "applied" as const;
	});
}

/**
 * Check the source before the application callback runs: the source row at the expected versions,
 * every required source-tenant identity, and the retained owner: never a configured group type,
 * and, on every move, eligible in the destination tenant (the source tenant when it is unchanged)
 * with the owner passed as an owner candidate. Returns the retained owner, or the result that stops the move
 * before any application work.
 */
async function checkMoveSource(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: MoveSqliteResourceInTransactionInput,
): Promise<ResourceRef | "not_found" | "conflict" | "identity_ineligible"> {
	const { options } = context;
	const locked = await lockExpectedResource(context, transaction, {
		tenantId: input.fromTenantId,
		resourceId: input.resourceId,
		expectedResourceVersion: input.expectedResourceVersion,
		expectedSharingRevision: input.expectedSharingRevision,
	});
	// The source is gone and the destination holds the ID: the application changed the key before
	// calling this seam, outside every check here. Committing would keep whatever that update did.
	if (
		locked === "not_found" &&
		input.fromTenantId !== input.toTenantId &&
		(await resourceRow(context, transaction, input.toTenantId, input.resourceId))
	)
		abortLifecycle(
			transaction,
			"Resource already sits in the destination tenant; it was moved outside the lifecycle seam",
		);
	if (locked !== "ok") return locked;
	if (isBoundAdapter(context)) await verifyBoundTransaction(context, transaction, "lifecycle");
	else {
		const identitiesCurrent = await options.lockEligibleSubjects({
			executor: transaction,
			tenantId: input.fromTenantId,
			subjects: lifecycleEligibleSubjects(input),
		});
		if (identitiesCurrent !== true) return "identity_ineligible";
	}
	const owner = await currentOwner(context, transaction, input.fromTenantId, input.resourceId);
	if (!owner) return "not_found";
	// A group never owns. Check the configured group types first, then pass the retained owner as an
	// owner candidate for every move, intra-tenant included, so a team-aware fence refuses it too
	// before any application work runs. The destination tenant is the source tenant when unchanged.
	if (context.groupSubjectTypes.has(owner.type)) return "identity_ineligible";
	if (!isBoundAdapter(context)) {
		const ownerEligible = await options.lockEligibleSubjects({
			executor: transaction,
			tenantId: input.toTenantId,
			subjects: [owner],
			ownerCandidates: [owner],
		});
		if (ownerEligible !== true) return "identity_ineligible";
	}
	return owner;
}

/** Provenance of the detached owner row, re-attached unchanged at the destination. */
interface RetainedOwner {
	/** The stored epoch milliseconds as exact text. */
	readonly createdAt: string;
	readonly createdBy: ResourceRef;
	/** The owner row's incarnation identifier, carried to the destination unchanged. */
	readonly incarnationId: string | null;
}

/**
 * Before a cross-tenant move callback: remove the source key's live sharing rows, so the key guard
 * lets the application change its row's key and nothing cascades with it. Only the owner is kept,
 * to re-attach at the destination: memberships, invitations, and mutation idempotency records are
 * source-tenant grants and never become destination access.
 */
async function detachSourceSharing(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: MoveSqliteResourceInTransactionInput,
	owner: ResourceRef,
): Promise<RetainedOwner> {
	const { ownerTable, memberTable, invitationTable, idempotencyTable } = context;
	for (const table of [memberTable, invitationTable, idempotencyTable]) {
		await transaction.query(
			`DELETE FROM ${table} WHERE tenant_id = ? AND resource_id = ?`,
			values(input.fromTenantId, input.resourceId),
		);
	}
	const detached = single(
		await transaction.query<SqlRow>(
			`DELETE FROM ${ownerTable} WHERE tenant_id = ? AND resource_id = ?
RETURNING subject_type, subject_id, CAST(created_at AS TEXT) AS created_at, created_by_type, created_by_id, incarnation_id`,
			values(input.fromTenantId, input.resourceId),
		),
	);
	const subject = detached && refFrom(detached, "subject_type", "subject_id");
	const createdAt = detached && asString(detached.created_at);
	const createdBy = detached && refFrom(detached, "created_by_type", "created_by_id");
	if (!subject || !sameRef(subject, owner) || !createdAt || !createdBy)
		abortLifecycle(transaction, "Resource move could not detach the retained owner");
	const incarnationId =
		typeof detached.incarnation_id === "string" ? detached.incarnation_id : null;
	return { createdAt, createdBy, incarnationId };
}

/**
 * Verify, after the application callback, that it honoured the move contract: the source row is
 * gone for a cross-tenant move, and the destination row carries the declared version and the
 * unchanged sharing revision. A cross-tenant move then re-attaches the detached owner there. The
 * destination must hold exactly the retained owner, who must still be destination-eligible, and a
 * cross-tenant destination nothing else: a membership, invitation, or idempotency record found
 * there was written by the callback and would hand source-tenant grants to the new tenant.
 */
async function verifyMoveDestination(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: MoveSqliteResourceInTransactionInput,
	owner: ResourceRef,
	retained: RetainedOwner | undefined,
	incarnationId: string | null,
): Promise<void> {
	const { options, ownerTable, memberTable, invitationTable, idempotencyTable } = context;
	if (
		input.fromTenantId !== input.toTenantId &&
		(await resourceRow(context, transaction, input.fromTenantId, input.resourceId))
	)
		abortLifecycle(transaction, "Resource move callback left the source tenant resource row live");
	const destination = await resourceRow(context, transaction, input.toTenantId, input.resourceId);
	if (!destination)
		abortLifecycle(transaction, "Resource move callback did not create the destination row");
	if (
		resourceVersionFrom(context, destination) !== input.resultingResourceVersion ||
		sharingRevisionFrom(destination) !== input.expectedSharingRevision
	)
		abortLifecycle(
			transaction,
			"Resource move callback did not satisfy the destination version contract",
		);
	if (retained) {
		// A conflicting owner the callback wrote stays, and fails the owner check below.
		await transaction.query(
			`INSERT INTO ${ownerTable} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES (?, ?, ?, ?, CAST(? AS INTEGER), ?, ?, ?) ON CONFLICT (tenant_id, resource_id) DO NOTHING`,
			values(
				input.toTenantId,
				input.resourceId,
				...subjectValues(owner),
				retained.createdAt,
				...subjectValues(retained.createdBy),
				retained.incarnationId,
			),
		);
	}
	const destinationOwners = await ownerRows(
		context,
		transaction,
		input.toTenantId,
		input.resourceId,
	);
	const destinationOwner = first(destinationOwners);
	const destinationRef =
		destinationOwner && refFrom(destinationOwner, "subject_type", "subject_id");
	if (
		destinationOwners.rows.length !== 1 ||
		!destinationRef ||
		destinationRef.type !== owner.type ||
		destinationRef.id !== owner.id ||
		(incarnationId !== null && destinationOwner.incarnation_id !== incarnationId)
	) {
		abortLifecycle(transaction, "Resource move callback did not preserve the retained owner");
	}
	if (isBoundAdapter(context)) await verifyBoundTransaction(context, transaction, "lifecycle");
	else {
		const ownerStillEligible = await options.lockEligibleSubjects({
			executor: transaction,
			tenantId: input.toTenantId,
			subjects: [owner],
			ownerCandidates: [owner],
		});
		if (ownerStillEligible !== true)
			abortLifecycle(transaction, "Retained owner is no longer eligible in the destination tenant");
	}
	if (
		retained &&
		(await sharingRowsExist(
			transaction,
			[memberTable, invitationTable, idempotencyTable],
			input.toTenantId,
			input.resourceId,
		))
	)
		abortLifecycle(transaction, "Resource move callback wrote sharing grants at the destination");
}

function moveReceipt(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: MoveSqliteResourceInTransactionInput,
) {
	return lifecycleIdempotency(context, transaction, {
		tenantId: input.fromTenantId,
		resourceId: input.resourceId,
		operation: "move",
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint: input.idempotencyFingerprint,
		expectedSharingRevision: input.expectedSharingRevision,
	});
}

async function verifyMoveIncarnation(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: MoveSqliteResourceInTransactionInput,
	ownerRow: SqlRow | undefined,
) {
	const audit = await lifecycleAudit(
		context,
		transaction,
		input,
		input.fromTenantId,
		"resource.moved",
	);
	if (
		!ownerRow ||
		!validOpaqueId(ownerRow.incarnation_id) ||
		ownerRow.incarnation_id !== audit.incarnationId
	)
		refusal("EVIDENCE_MISSING", "move incarnation");
	const live = await resourceRow(context, transaction, input.toTenantId, input.resourceId);
	const revision = live && sharingRevisionFrom(live);
	if (
		!revision ||
		!SHARING_REVISION_PATTERN.test(revision) ||
		BigInt(revision) <= BigInt(input.expectedSharingRevision)
	)
		refusal("EVIDENCE_MISSING", "move revision");
	return audit;
}

export async function resourceMovedInTransaction(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: MoveSqliteResourceInTransactionInput,
): Promise<SqliteLifecycleResult> {
	let bound: BoundLifecycle | undefined;
	return runBoundLifecycle(
		context,
		transaction,
		() => snapshotMoveInput(input),
		async (snapshot) => {
			const tenantId = snapshot.fromTenantId;
			if (snapshot.fromTenantId !== snapshot.toTenantId)
				refuseUnsupportedBoundRoute(context, "crossTenantMove");
			await assertWritableConnection(transaction);
			await flatWriterBarrier(context, transaction, [tenantId], "lifecycle");
			await assertBoundFlatGraph(context, transaction, tenantId);
			const receipt = await moveReceipt(context, transaction, snapshot);
			const ownerRow = single(await ownerRows(context, transaction, tenantId, snapshot.resourceId));
			const owner =
				receipt === "already_applied"
					? await lifecycleOwner(
							context,
							transaction,
							tenantId,
							snapshot.resourceId,
							await verifyMoveIncarnation(context, transaction, snapshot, ownerRow),
							"moved owner",
						)
					: boundLiveOwner(ownerRow);
			bound = {
				operation: "move",
				tenantId,
				receipt,
				owner: owner ?? refusal("EVIDENCE_MISSING", "move owner"),
			};
			return {
				...lifecycleJournal(context, snapshot),
				operation: "move",
				tenantId,
				actor: snapshot.actor,
				owner: bound.owner,
				required: snapshot.requiredEligibleSubjects,
				destinationTenantId: snapshot.toTenantId,
			};
		},
		(snapshot) => moveInScope(context, transaction, snapshot, bound),
	);
}

async function moveInScope(
	context: SqliteAdapterContext,
	transaction: ImmediateSqliteTransaction,
	input: MoveSqliteResourceInTransactionInput,
	bound: BoundLifecycle | undefined,
): Promise<SqliteLifecycleResult> {
	const { descriptor } = context;
	assertImmediateTransactionRegistered(transaction);
	if (input.resultingResourceVersion === input.expectedResourceVersion) {
		throw new RangeError("Resource move must write a new authoritative resource version");
	}
	if (!isBoundAdapter(context)) {
		await assertWritableConnection(transaction);
		// A cross-tenant move probes both tenants' barriers and admission in canonical order.
		await flatWriterBarrier(
			context,
			transaction,
			[input.fromTenantId, input.toTenantId],
			"lifecycle",
		);
		await refuseSqliteGraphLifecycle(context, transaction, [input.fromTenantId, input.toTenantId]);
	}
	const idempotency = bound?.receipt ?? (await moveReceipt(context, transaction, input));
	if (idempotency === "already_applied" && bound) {
		const ownerRow = single(
			await ownerRows(context, transaction, input.fromTenantId, input.resourceId),
		);
		const audit = await verifyMoveIncarnation(context, transaction, input, ownerRow);
		return nonAppliedLifecycle(
			context,
			transaction,
			idempotency,
			lifecyclePlan(context, input, bound, audit),
		);
	}
	if (idempotency !== "new") return nonAppliedLifecycle(context, transaction, idempotency);
	const owner = await checkMoveSource(context, transaction, input);
	if (typeof owner === "string") return nonAppliedLifecycle(context, transaction, owner);
	const crossTenant = input.fromTenantId !== input.toTenantId;
	// The moved owner row keeps this identifier; the move event under the source key carries it.
	const incarnationId = await writeOwnerIncarnation(
		context,
		transaction,
		input.fromTenantId,
		input.resourceId,
	);
	return withLifecycleRollback(transaction, async () => {
		const retained = crossTenant
			? await detachSourceSharing(context, transaction, input, owner)
			: undefined;
		const { moveResource } = input;
		const application = await moveResource(transaction);
		if (application !== "applied")
			abortLifecycle(
				transaction,
				"Resource move callback did not report a completed conditional update",
			);
		await verifyMoveDestination(context, transaction, input, owner, retained, incarnationId);
		const revised = await bumpSharingRevision(
			context,
			transaction,
			input.toTenantId,
			input.resourceId,
			input.expectedSharingRevision,
		);
		if (!revised) {
			if (
				bound &&
				(await revisionFloorExceeds(
					context,
					transaction,
					input.toTenantId,
					input.resourceId,
					input.expectedSharingRevision,
				))
			)
				refusal("EVIDENCE_MISSING", "move revision");
			abortLifecycle(transaction, "Resource move sharing-revision compare-and-swap failed");
		}
		if (bound && revised !== String(BigInt(input.expectedSharingRevision) + 1n))
			refusal("EVIDENCE_MISSING", "move revision");
		// The source key's floor outlives it, so a resource re-created there cannot repeat a revision.
		if (crossTenant)
			await recordRevisionFloor(
				context,
				transaction,
				input.fromTenantId,
				input.resourceId,
				input.expectedSharingRevision,
			);
		await recordLifecycle(context, transaction, {
			tenantId: input.fromTenantId,
			resourceId: input.resourceId,
			operation: "move",
			idempotencyKey: input.idempotencyKey,
			idempotencyFingerprint: input.idempotencyFingerprint,
			expectedSharingRevision: input.expectedSharingRevision,
			occurredAt: input.occurredAt,
		});
		const eventId = lifecycleEventId("resource.moved", input.idempotencyKey);
		await appendAudit(
			context,
			transaction,
			{
				id: eventId,
				tenantId: input.fromTenantId,
				resourceType: descriptor.resourceType,
				resourceId: input.resourceId,
				actor: input.actor,
				action: "resource.moved",
				fromTenantId: input.fromTenantId,
				toTenantId: input.toTenantId,
				occurredAt: input.occurredAt,
				idempotencyKey: input.idempotencyKey,
			},
			incarnationId,
		);
		if (bound) {
			await verifyBoundTransaction(
				context,
				transaction,
				"completion",
				lifecyclePlan(context, input, bound, { incarnationId, eventId }),
			);
			markLifecycleApplied(context.sql, transaction);
		}
		return "applied" as const;
	});
}
