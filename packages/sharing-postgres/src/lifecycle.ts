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
	DeletePostgresResourceInTransactionInput,
	InitializePostgresSharingResourceInput,
	InitializePostgresSharingResourceResult,
	MovePostgresResourceInTransactionInput,
	PostgresLifecycleResult,
} from "./adapter.js";
import { PostgresLifecycleConflictError } from "./errors.js";
import { refusePostgresGraphLifecycle } from "./group-graph-fence.js";
import {
	boundAdapter,
	markLifecycleRollbackNonApplied,
	markLifecycleApplied,
	checkedOwnerIncarnation,
	requireBoundOwnerIncarnation,
	ownerBeforeAudit,
	writeOwnerIncarnation,
	refuseUnsupportedBoundRoute,
	runBoundLifecycle,
	samePostgresTenant,
	verifyBoundTransaction,
	runBoundInitialization,
	withBoundLifecycleTransaction,
	refuse,
} from "./membership-bridge.js";
import {
	SHARING_REVISION_PATTERN,
	asString,
	first,
	refFrom,
	single,
	subjectValues,
	values,
} from "./rows.js";
import {
	assertSerializableTransactionRegistered,
	isSerializableTransactionRegistered,
	markSerializableTransactionRollbackOnly,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SqlRow,
} from "./sql.js";
import { assertBoundGraphAbsent } from "./statements.js";
import {
	appendAudit,
	bumpSharingRevision,
	canonicalPostgresId,
	flatWriterBarrier,
	lockExpectedResource,
	lockOwner,
	lockOwnerRows,
	lockResourceRow,
	ownerRows,
	type PostgresAdapterContext,
	recordRevisionFloor,
	resourceRow,
	resourceVersionFrom,
	revisionFloorExists,
	revisionFloorExceeds,
	MAX_POSTGRES_BIGINT,
	seedSharingRevision,
	sharingRevisionFrom,
	validPostgresId,
	validResourceKey,
} from "./statements.js";

/** A key already in the digest form is digested too, so the two forms can never collide. */
const DIGEST_FORM = /^[0-9a-f]{64}$/;

/**
 * The audit event ID of a deletion or move: `prefix:key` when that is at most
 * `MAX_OPAQUE_ID_LENGTH` UTF-16 units, passes `validAuditEventId` (its JSON encoding fits a
 * cursor), and the key is not itself 64 lowercase hex digits; otherwise `prefix:` and the SHA-256
 * hex digest of the key's UTF-8 bytes, which always passes. Lifecycle idempotency
 * keys are not length-checked, so the digest keeps a long key's event ID bounded; it is
 * deterministic, so a replay writes the same ID, and an ID from a short key is unchanged.
 *
 * Exported for tests only; it is not part of the package API.
 */
export function lifecycleEventId(
	prefix: "resource.deleted" | "resource.moved",
	idempotencyKey: string,
): string {
	const id = `${prefix}:${idempotencyKey}`;
	if (
		id.length <= MAX_OPAQUE_ID_LENGTH &&
		validAuditEventId(id) &&
		!DIGEST_FORM.test(idempotencyKey)
	)
		return id;
	return `${prefix}:${createHash("sha256").update(idempotencyKey, "utf8").digest("hex")}`;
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
	input: InitializePostgresSharingResourceInput,
): InitializePostgresSharingResourceInput {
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
	input: DeletePostgresResourceInTransactionInput,
): DeletePostgresResourceInTransactionInput {
	return Object.freeze({
		tenantId: input.tenantId,
		...snapshotLifecycleFields(input),
		deleteResource: input.deleteResource,
	});
}

function snapshotMoveInput(
	input: MovePostgresResourceInTransactionInput,
): MovePostgresResourceInTransactionInput {
	return Object.freeze({
		fromTenantId: input.fromTenantId,
		toTenantId: input.toTenantId,
		...snapshotLifecycleFields(input),
		resultingResourceVersion: input.resultingResourceVersion,
		moveResource: input.moveResource,
	});
}

type LifecycleInput =
	| DeletePostgresResourceInTransactionInput
	| MovePostgresResourceInTransactionInput;

interface BoundLifecycle {
	readonly operation: "delete" | "move";
	readonly tenantId: string;
	readonly receipt: Awaited<ReturnType<typeof lifecycleIdempotency>>;
	readonly owner: ResourceRef;
}

function lifecycleJournal(context: PostgresAdapterContext, input: LifecycleInput) {
	return {
		resource: { type: context.descriptor.resourceType, id: input.resourceId },
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint: input.idempotencyFingerprint,
		expectedResourceVersion: String(input.expectedResourceVersion),
		expectedSharingRevision: String(input.expectedSharingRevision),
	};
}

function lifecyclePlan(
	context: PostgresAdapterContext,
	input: LifecycleInput,
	{ operation, tenantId, owner }: BoundLifecycle,
	{ incarnationId, eventId }: { incarnationId: string | null; eventId: string },
): MembershipPlan {
	if (!incarnationId) refuse("EVIDENCE_MISSING", "owner incarnation");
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

async function nonApplied<
	T extends Exclude<PostgresLifecycleResult | InitializePostgresSharingResourceResult, "applied">,
>(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	result: T,
	replayPlan?: MembershipPlan,
): Promise<T> {
	markLifecycleRollbackNonApplied(context, tx);
	if (result === "already_applied" && boundAdapter(context)) {
		if (!replayPlan) refuse("EVIDENCE_MISSING", "lifecycle receipt");
		await verifyBoundTransaction(context, tx, "replay", replayPlan);
	} else await verifyBoundTransaction(context, tx, "read");
	return result;
}

async function initializedOwnerResult(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	input: InitializePostgresSharingResourceInput,
	row: SqlRow | undefined,
): Promise<"already_initialized" | "owner_mismatch"> {
	markLifecycleRollbackNonApplied(context, tx);
	const current = row && refFrom(row, "subject_type", "subject_id");
	if (!current || !sameRef(current, input.owner)) return "owner_mismatch";
	if (boundAdapter(context)) {
		const incarnation = row?.incarnation_id;
		if (!validOpaqueId(incarnation)) refuse("EVIDENCE_MISSING");
		const event = single(
			await tx.query(
				`SELECT subject_type, subject_id, actor_type, actor_id FROM ${context.auditTable}
WHERE tenant_id = $1 AND resource_id = $2 AND incarnation_id = $3 AND action = 'resource.initialized' LIMIT 2`,
				[input.tenantId, input.resourceId, incarnation],
			),
		);
		if (
			!event ||
			event.subject_type !== input.owner.type ||
			event.subject_id !== input.owner.id ||
			!validOpaqueId(event.actor_type) ||
			!validOpaqueId(event.actor_id)
		)
			refuse("EVIDENCE_MISSING");
	}
	return "already_initialized";
}

/**
 * Mirrors the core sharing command fence: the caller can nominate additional
 * identities, but the lifecycle actor is always a source-tenant requirement.
 */
function lifecycleEligibleSubjects(
	input: Pick<DeletePostgresResourceInTransactionInput, "actor" | "requiredEligibleSubjects">,
): readonly ResourceRef[] {
	return dedupeRefs([input.actor, ...input.requiredEligibleSubjects]);
}

function initializationRequest(
	context: PostgresAdapterContext,
	input: InitializePostgresSharingResourceInput,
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
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	input: InitializePostgresSharingResourceInput,
): Promise<InitializePostgresSharingResourceResult> {
	return runBoundLifecycle(
		context,
		transaction,
		() => snapshotInitializeInput(input),
		async (snapshot) => initializationRequest(context, snapshot),
		(snapshot) => initializeInScope(context, transaction, snapshot),
	);
}

async function initializeInScope(
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	input: InitializePostgresSharingResourceInput,
): Promise<InitializePostgresSharingResourceResult> {
	const { options, descriptor, resourceTable, tenantColumn, idColumn, ownerTable } = context;
	// Checked before any lock or write: a group principal never owns a resource.
	if (context.groupSubjectTypes.has(input.owner.type))
		return nonApplied(context, transaction, "group_owner");
	if (!validResourceKey(context, input.tenantId, input.resourceId))
		return nonApplied(context, transaction, "not_found");
	// R6 legacy caller-owned exemption: the application may already hold its own row locks here.
	await flatWriterBarrier(context, transaction, [input.tenantId], "lifecycle");
	await assertBoundGraphAbsent(context, transaction, input.tenantId);
	await refusePostgresGraphLifecycle(context, transaction, [input.tenantId]);
	const resource = await transaction.query(
		`SELECT 1 FROM ${resourceTable} WHERE ${tenantColumn} = $1 AND ${idColumn} = $2 FOR UPDATE`,
		values(input.tenantId, input.resourceId),
	);
	if (resource.rowCount !== 1) return nonApplied(context, transaction, "not_found");
	if (!boundAdapter(context)) {
		const identitiesCurrent =
			(await options.lockEligibleSubjects({
				executor: transaction,
				tenantId: input.tenantId,
				subjects: Object.freeze([input.actor, input.owner]),
				ownerCandidates: Object.freeze([input.owner]),
			})) === true;
		if (!identitiesCurrent) return nonApplied(context, transaction, "identity_ineligible");
	}
	const existing = first(
		await lockOwnerRows(context, transaction, input.tenantId, input.resourceId),
	);
	await verifyBoundTransaction(context, transaction, "lifecycle");
	if (existing) {
		return initializedOwnerResult(context, transaction, input, existing);
	}
	// A resource re-created under a reused ID starts past every revision the old one held. The
	// revision is seeded before the owner row is written: a key whose floor has reached the largest
	// bigint has no revision left to start a new generation at, and an owner committed at the
	// column default would hold a revision the earlier generation already used, so the
	// initialization is abandoned here with nothing of it written.
	if (!(await seedSharingRevision(context, transaction, input.tenantId, input.resourceId)))
		abortInitialization(
			transaction,
			"Resource initialization cannot seed a sharing revision past the key's exhausted revision floor",
		);
	const owner = await transaction.query(
		// Every initialization starts a new incarnation; transfers and moves keep its identifier.
		`INSERT INTO ${ownerTable} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, gen_random_uuid()::text) ON CONFLICT (tenant_id, resource_id) DO NOTHING`,
		values(
			input.tenantId,
			input.resourceId,
			...subjectValues(input.owner),
			input.occurredAt,
			...subjectValues(input.actor),
		),
	);
	if (owner.rowCount === 1) {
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
			"live owner",
		);
		markLifecycleApplied(context, transaction);
		return "applied";
	}
	return initializedOwnerResult(
		context,
		transaction,
		input,
		single(await lockOwnerRows(context, transaction, input.tenantId, input.resourceId)),
	);
}

export async function initializeResource(
	context: PostgresAdapterContext,
	input: InitializePostgresSharingResourceInput,
): Promise<InitializePostgresSharingResourceResult> {
	return runBoundInitialization(
		context,
		() => snapshotInitializeInput(input),
		(snapshot) => initializationRequest(context, snapshot),
		(tx, snapshot) => initializeInScope(context, tx, snapshot),
	);
}

export function withLifecycleTransaction<T>(
	context: PostgresAdapterContext,
	operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
): Promise<T> {
	return withBoundLifecycleTransaction(context, operation);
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
 * under a reused key. This runs before the resource is locked, because a replay normally finds
 * the row gone, so the record is bound to more than the caller's fingerprint: it also carries the
 * sharing revision the command was authorized against. A resource re-created under the same key
 * (and even the same application version) never repeats a sharing revision, since the revision
 * floor starts it past every revision the old one held, so a same-key, same-fingerprint command
 * authorized against the new generation conflicts instead of replaying as applied and leaving the
 * new generation's owner and grants live. A record written before the revision was stored
 * (`NULL`) can only be matched by fingerprint, so it replays as applied only while the row the
 * command removed is still gone; with a row under the source key it conflicts.
 */
export async function lifecycleIdempotency(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: LifecycleCommand,
): Promise<"new" | "already_applied" | "conflict"> {
	const { lifecycleTable } = context;
	const existing = first(
		await transaction.query<SqlRow>(
			`SELECT idempotency_fingerprint, expected_sharing_revision::text AS expected_sharing_revision FROM ${lifecycleTable}
WHERE tenant_id = $1 AND resource_id = $2 AND operation = $3 AND idempotency_key = $4`,
			values(input.tenantId, input.resourceId, input.operation, input.idempotencyKey),
		),
	);
	if (!existing) return "new";
	if (asString(existing.idempotency_fingerprint) !== input.idempotencyFingerprint)
		return "conflict";
	const recorded = existing.expected_sharing_revision;
	if (recorded === null || recorded === undefined) {
		if (boundAdapter(context)) return "conflict";
		// A fingerprint alone cannot tell a re-created resource from the one this record's command
		// removed, so the record vouches for a replay only while the operation's postcondition
		// still holds: no row under the source key, as after an applied delete or cross-tenant
		// move. A row there is a later generation (or a same-tenant move, whose row stays), and the
		// safe answer for a command the record cannot vouch for is a conflict.
		return (await resourceRow(context, transaction, input.tenantId, input.resourceId))
			? "conflict"
			: "already_applied";
	}
	// Compared as text, like every revision this adapter reads back; anything that is not a
	// revision cannot be the one the command was authorized against.
	if (asString(recorded) !== input.expectedSharingRevision) return "conflict";
	if (
		boundAdapter(context) &&
		input.operation === "delete" &&
		((await resourceRow(context, transaction, input.tenantId, input.resourceId)) !== undefined ||
			first(await ownerRows(context, transaction, input.tenantId, input.resourceId)) !== undefined)
	)
		return "conflict";
	return "already_applied";
}

export async function recordLifecycle(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: LifecycleCommand & { readonly occurredAt: Date },
): Promise<void> {
	const { lifecycleTable } = context;
	// The revision is bound as its decimal text, as the idempotency table's revision is, so the
	// server parses the bigint and no JavaScript number rounds it.
	await transaction.query(
		`INSERT INTO ${lifecycleTable} (tenant_id, resource_id, operation, idempotency_key, idempotency_fingerprint, expected_sharing_revision, occurred_at)
VALUES ($1, $2, $3, $4, $5, $6, $7)`,
		values(
			input.tenantId,
			input.resourceId,
			input.operation,
			input.idempotencyKey,
			input.idempotencyFingerprint,
			input.expectedSharingRevision,
			input.occurredAt,
		),
	);
}

export function abortLifecycle(
	transaction: SerializablePostgresTransaction,
	message: string,
): never {
	const error = new PostgresLifecycleConflictError(message);
	markSerializableTransactionRollbackOnly(transaction, error);
	throw error;
}

/**
 * Abort an initialization before its owner row is written. Unlike the lifecycle seams, the
 * caller-owned initializer also accepts a transaction the application opened itself and passed
 * through `asSerializablePostgresTransaction()`, which carries no rollback-only state to mark: the
 * thrown error is then the caller's only signal, and nothing of the initialization has been
 * written for a caller that swallows it to commit. A registered transaction is marked, so the
 * application row created alongside rolls back with it, as a lifecycle postcondition failure does.
 */
function abortInitialization(transaction: SerializablePostgresTransaction, message: string): never {
	const error = new PostgresLifecycleConflictError(message);
	if (isSerializableTransactionRegistered(transaction))
		markSerializableTransactionRollbackOnly(transaction, error);
	throw error;
}

/**
 * Before a deletion's identity fence and callback: whether the locked row is a later generation
 * under a key an earlier resource held, that nobody has initialized yet. Such a row sits at the
 * column-default revision with no owner, which is exactly the state a deletion authorized against
 * the earlier generation (removed through this seam, or by the application) expects when that
 * generation was never mutated, so the version and revision compare cannot tell the two apart.
 * The revision floor outlives the earlier generation and marks the key. Mutations and moves need
 * no such check: their owner-row compare-and-swap and owner lock already require an initialized
 * resource. A key with no floor never held an initialized resource and was never removed through
 * a seam, so a first generation nobody initialized may still be deleted here.
 */
async function uninitializedLaterGeneration(
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	tenantId: string,
	resourceId: string,
): Promise<boolean> {
	if (first(await lockOwnerRows(context, transaction, tenantId, resourceId))) return false;
	return revisionFloorExists(context, transaction, tenantId, resourceId);
}

/** SQL: the tenant of every live sharing row matching `predicate`, across the four live tables. */
export function liveSharingSql(context: PostgresAdapterContext, predicate: string): string {
	const { ownerTable, memberTable, invitationTable, idempotencyTable } = context;
	return [ownerTable, memberTable, invitationTable, idempotencyTable]
		.map((table) => `SELECT tenant_id FROM ${table} WHERE ${predicate}`)
		.join("\nUNION ALL ");
}

/**
 * Whether a live foreign key still cascades key changes, as on an install that has not yet applied
 * the restricting-key migration. Only then can an application `UPDATE` carry sharing rows to a key
 * other than the one it was given; a restricting key refuses the update instead.
 */
export async function keyChangesCascade(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
): Promise<boolean> {
	const { ownerTable, memberTable, invitationTable, idempotencyTable } = context;
	const cascading = await transaction.query<SqlRow>(
		`SELECT 1 FROM pg_constraint WHERE contype = 'f' AND confupdtype = 'c'
  AND conrelid IN (to_regclass($1), to_regclass($2), to_regclass($3), to_regclass($4)) LIMIT 1`,
		values(ownerTable, memberTable, invitationTable, idempotencyTable),
	);
	return first(cascading) !== undefined;
}

/**
 * Before a deletion callback, on cascading keys only: the other tenants already holding sharing
 * rows under this ID, each for its own resource. Matching the ID alone scans every tenant, which
 * is why restricting keys skip it. A tenant that does not decode is left out, which only makes the
 * check after the callback stricter.
 */
export async function otherTenantsSharingId(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: DeletePostgresResourceInTransactionInput,
): Promise<readonly string[]> {
	const tenants = await transaction.query<SqlRow>(
		`SELECT DISTINCT live.tenant_id::text AS tenant_id FROM (${liveSharingSql(context, "resource_id = $2")}) AS live
WHERE live.tenant_id <> $1`,
		values(input.tenantId, input.resourceId),
	);
	return Object.freeze(
		tenants.rows.flatMap((row) => {
			const tenant = asString(row.tenant_id);
			return tenant === undefined ? [] : [tenant];
		}),
	);
}

/**
 * After a deletion callback: whether sharing rows for the deleted resource survive under any
 * tenant. They may remain under its own key; on cascading keys they may also have followed an
 * application `UPDATE` of the key to a tenant that held none for this ID before the callback.
 */
export async function deletedSharingSurvives(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: DeletePostgresResourceInTransactionInput,
	otherTenants: readonly string[] | undefined,
): Promise<boolean> {
	const survivor = await transaction.query<SqlRow>(
		otherTenants === undefined
			? `${liveSharingSql(context, "tenant_id = $1 AND resource_id = $2")}\nLIMIT 1`
			: `SELECT 1 FROM (${liveSharingSql(context, "resource_id = $2")}) AS live
WHERE live.tenant_id = $1 OR live.tenant_id::text <> ALL(CAST($3 AS text[])) LIMIT 1`,
		otherTenants === undefined
			? values(input.tenantId, input.resourceId)
			: values(input.tenantId, input.resourceId, otherTenants),
	);
	return first(survivor) !== undefined;
}

async function withLifecycleRollback<T>(
	transaction: SerializablePostgresTransaction,
	operation: () => Promise<T>,
): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		markSerializableTransactionRollbackOnly(transaction, error);
		throw error;
	}
}

/** A reused key may have a new live owner. Recover the one named by the deletion's incarnation. */
async function deletedOwner(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	input: DeletePostgresResourceInTransactionInput,
) {
	const { tenantId, resourceId, idempotencyKey, actor } = input;
	const event = single(
		await tx.query(
			`SELECT actor_type, actor_id, incarnation_id, event_id FROM ${context.auditTable}
WHERE tenant_id = $1 AND resource_id = $2 AND action = 'resource.deleted' AND idempotency_key = $3 LIMIT 2`,
			[tenantId, resourceId, idempotencyKey],
		),
	);
	if (
		!event ||
		event.event_id !== lifecycleEventId("resource.deleted", input.idempotencyKey) ||
		event.actor_type !== actor.type ||
		event.actor_id !== actor.id ||
		!validOpaqueId(event.incarnation_id)
	)
		refuse("EVIDENCE_MISSING");
	return {
		owner: await ownerBeforeAudit(context, tx, tenantId, resourceId, event),
		incarnationId: event.incarnation_id,
		eventId: event.event_id,
	};
}

export async function resourceDeletedInTransaction(
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	input: DeletePostgresResourceInTransactionInput,
): Promise<PostgresLifecycleResult> {
	let bound: BoundLifecycle | undefined;
	return runBoundLifecycle(
		context,
		transaction,
		() => snapshotDeleteInput(input),
		async (snapshot) => {
			const tenantId = snapshot.tenantId;
			let owner: ResourceRef | undefined;
			let receipt: BoundLifecycle["receipt"] | undefined;
			if (validResourceKey(context, tenantId, snapshot.resourceId)) {
				await flatWriterBarrier(context, transaction, [tenantId], "lifecycle");
				await assertBoundGraphAbsent(context, transaction, tenantId);
				receipt = await lifecycleIdempotency(context, transaction, {
					...snapshot,
					operation: "delete",
				});
				if (
					receipt !== "already_applied" &&
					(await lockResourceRow(context, transaction, tenantId, snapshot.resourceId))
				)
					owner = await lockOwner(context, transaction, tenantId, snapshot.resourceId);
				owner ??= (await deletedOwner(context, transaction, snapshot)).owner;
			}
			if (!owner || !receipt) refuse("EVIDENCE_MISSING");
			bound = { operation: "delete", tenantId, receipt, owner };
			return {
				...lifecycleJournal(context, snapshot),
				operation: "delete",
				tenantId,
				actor: snapshot.actor,
				owner,
				required: snapshot.requiredEligibleSubjects,
			};
		},
		(snapshot) => deleteInScope(context, transaction, snapshot, bound),
	);
}

async function deleteInScope(
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	input: DeletePostgresResourceInTransactionInput,
	bound: BoundLifecycle | undefined,
): Promise<PostgresLifecycleResult> {
	const { options, descriptor } = context;
	assertSerializableTransactionRegistered(transaction);
	if (!validResourceKey(context, input.tenantId, input.resourceId))
		return nonApplied(context, transaction, "not_found");
	if (!boundAdapter(context)) {
		await flatWriterBarrier(context, transaction, [input.tenantId], "lifecycle");
		await refusePostgresGraphLifecycle(context, transaction, [input.tenantId]);
	}
	const idempotency =
		bound?.receipt ??
		(await lifecycleIdempotency(context, transaction, {
			tenantId: input.tenantId,
			resourceId: input.resourceId,
			operation: "delete",
			idempotencyKey: input.idempotencyKey,
			idempotencyFingerprint: input.idempotencyFingerprint,
			expectedSharingRevision: input.expectedSharingRevision,
		}));
	if (idempotency === "already_applied" && bound) {
		const audit = await deletedOwner(context, transaction, input);
		if (!sameRef(audit.owner, bound.owner)) refuse("EVIDENCE_MISSING");
		return nonApplied(
			context,
			transaction,
			idempotency,
			lifecyclePlan(context, input, bound, audit),
		);
	}
	if (idempotency !== "new") return nonApplied(context, transaction, idempotency);
	const locked = await lockExpectedResource(context, transaction, input);
	if (locked !== "ok") return nonApplied(context, transaction, locked);
	// The expected version and revision are also what a re-created row nobody has initialized yet
	// carries, so a deletion authorized against the earlier generation would otherwise pass.
	if (await uninitializedLaterGeneration(context, transaction, input.tenantId, input.resourceId))
		return nonApplied(context, transaction, "conflict");
	if (!boundAdapter(context)) {
		const identitiesCurrent =
			(await options.lockEligibleSubjects({
				executor: transaction,
				tenantId: input.tenantId,
				subjects: lifecycleEligibleSubjects(input),
			})) === true;
		if (!identitiesCurrent) return "identity_ineligible";
	}
	if (
		boundAdapter(context) &&
		!(await lockOwner(context, transaction, input.tenantId, input.resourceId))
	)
		return nonApplied(context, transaction, "conflict");
	await verifyBoundTransaction(context, transaction, "lifecycle");
	return withLifecycleRollback(transaction, async () => {
		const otherTenants = (await keyChangesCascade(context, transaction))
			? await otherTenantsSharingId(context, transaction, input)
			: undefined;
		// The callback removes the owner row, so the deletion event's incarnation is read first.
		const incarnationId = await writeOwnerIncarnation(
			context,
			transaction,
			input.tenantId,
			input.resourceId,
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
		if (await deletedSharingSurvives(context, transaction, input, otherTenants))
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
			{ incarnationId },
		);
		if (bound) {
			await verifyBoundTransaction(
				context,
				transaction,
				"completion",
				lifecyclePlan(context, input, bound, { incarnationId, eventId }),
			);
			markLifecycleApplied(context, transaction);
		}
		return "applied" as const;
	});
}

/**
 * Lock and check the source before the application callback runs: the source row at the expected
 * versions, every required source-tenant identity, and the retained owner: never a configured
 * group type, and, on every move, eligible in the destination tenant (the source tenant when it is
 * unchanged) with the owner passed as an owner candidate. Returns the retained owner, or the result that stops
 * the move before any application work. `crossTenant` is the one decision of whether the move
 * changes tenant (see `resourceMovedInTransaction`).
 */
async function lockMoveSource(
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	input: MovePostgresResourceInTransactionInput,
	crossTenant: boolean,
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
		crossTenant &&
		(await resourceRow(context, transaction, input.toTenantId, input.resourceId))
	)
		abortLifecycle(
			transaction,
			"Resource already sits in the destination tenant; it was moved outside the lifecycle seam",
		);
	if (locked !== "ok") return locked;
	if (!boundAdapter(context)) {
		const identitiesCurrent =
			(await options.lockEligibleSubjects({
				executor: transaction,
				tenantId: input.fromTenantId,
				subjects: lifecycleEligibleSubjects(input),
			})) === true;
		if (!identitiesCurrent) return "identity_ineligible";
	}
	const owner = await lockOwner(context, transaction, input.fromTenantId, input.resourceId);
	if (!owner) return "not_found";
	// A group never owns. Check the configured group types first, then pass the retained owner as an
	// owner candidate for every move, intra-tenant included, so a team-aware fence refuses it too
	// before any application work runs. The destination tenant is the source tenant when unchanged.
	if (context.groupSubjectTypes.has(owner.type)) return "identity_ineligible";
	if (boundAdapter(context)) {
		await verifyBoundTransaction(context, transaction, "lifecycle");
		return owner;
	}
	const ownerEligible = await options.lockEligibleSubjects({
		executor: transaction,
		tenantId: input.toTenantId,
		subjects: [owner],
		ownerCandidates: [owner],
	});
	if (ownerEligible !== true) return "identity_ineligible";
	return owner;
}

/** Provenance of the detached owner row, re-attached unchanged at the destination. */
interface RetainedOwner {
	readonly createdAt: string;
	readonly createdBy: ResourceRef;
	/** The incarnation the owner row carries to the destination key. */
	readonly incarnationId: string;
}

/**
 * Before a cross-tenant move callback: remove the source key's live sharing rows, so the
 * restricting foreign keys let the application change its row's key and nothing follows it. Only
 * the owner is kept, to re-attach at the destination: memberships, invitations, and mutation
 * idempotency records are source-tenant grants and never become destination access. The owner's
 * timestamp is read as text so it round-trips at full precision.
 */
async function detachSourceSharing(
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	input: MovePostgresResourceInTransactionInput,
	owner: ResourceRef,
): Promise<RetainedOwner> {
	const { ownerTable, memberTable, invitationTable, idempotencyTable } = context;
	const detached = single(
		await transaction.query<SqlRow>(
			`WITH members AS (DELETE FROM ${memberTable} WHERE tenant_id = $1 AND resource_id = $2),
  invitations AS (DELETE FROM ${invitationTable} WHERE tenant_id = $1 AND resource_id = $2),
  idempotency AS (DELETE FROM ${idempotencyTable} WHERE tenant_id = $1 AND resource_id = $2)
DELETE FROM ${ownerTable} WHERE tenant_id = $1 AND resource_id = $2
RETURNING subject_type, subject_id, created_at::text AS created_at, created_by_type, created_by_id, incarnation_id`,
			values(input.fromTenantId, input.resourceId),
		),
	);
	const subject = detached && refFrom(detached, "subject_type", "subject_id");
	const createdAt = detached && asString(detached.created_at);
	const createdBy = detached && refFrom(detached, "created_by_type", "created_by_id");
	const incarnationId = detached && asString(detached.incarnation_id);
	if (!subject || !sameRef(subject, owner) || !createdAt || !createdBy || !incarnationId)
		abortLifecycle(transaction, "Resource move could not detach the retained owner");
	return { createdAt, createdBy, incarnationId };
}

/**
 * Only the owner is re-attached at the destination. A membership, invitation, or idempotency
 * record found there was written by the application callback rather than carried by this adapter,
 * and would hand source-tenant grants to the new tenant: refuse the move.
 */
async function assertDestinationHoldsOnlyOwner(
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	input: MovePostgresResourceInTransactionInput,
): Promise<void> {
	const { memberTable, invitationTable, idempotencyTable } = context;
	const granted = first(
		await transaction.query<SqlRow>(
			`SELECT 1 FROM ${memberTable} WHERE tenant_id = $1 AND resource_id = $2
UNION ALL SELECT 1 FROM ${invitationTable} WHERE tenant_id = $1 AND resource_id = $2
UNION ALL SELECT 1 FROM ${idempotencyTable} WHERE tenant_id = $1 AND resource_id = $2
LIMIT 1`,
			values(input.toTenantId, input.resourceId),
		),
	);
	if (granted)
		abortLifecycle(transaction, "Resource move callback wrote sharing grants at the destination");
}

/**
 * Verify, after the application callback, that it honoured the move contract: the source row is
 * gone for a cross-tenant move, and the destination row carries the declared version and the
 * unchanged sharing revision. A cross-tenant move then re-attaches the detached owner there. The
 * destination must hold exactly the retained owner, who must still be destination-eligible.
 * `crossTenant` is the one decision of whether the move changes tenant.
 */
async function verifyMoveDestination(
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	input: MovePostgresResourceInTransactionInput,
	owner: ResourceRef,
	retained: RetainedOwner | undefined,
	crossTenant: boolean,
): Promise<void> {
	const { options, ownerTable } = context;
	if (
		crossTenant &&
		(await resourceRow(context, transaction, input.fromTenantId, input.resourceId))
	)
		abortLifecycle(transaction, "Resource move callback left the source tenant resource row live");
	const destination = await lockResourceRow(
		context,
		transaction,
		input.toTenantId,
		input.resourceId,
	);
	if (!destination)
		abortLifecycle(transaction, "Resource move callback did not create the destination row");
	if (
		resourceVersionFrom(context, destination) !== input.resultingResourceVersion ||
		sharingRevisionFrom(context, destination) !== input.expectedSharingRevision
	)
		abortLifecycle(
			transaction,
			"Resource move callback did not satisfy the destination version contract",
		);
	if (retained) {
		// A conflicting owner the callback wrote stays, and fails the owner check below.
		// `$5` is declared `text`, as it was read: postgres.js would send a `timestamptz` parameter
		// through a JavaScript `Date` and drop its microseconds.
		await transaction.query(
			`INSERT INTO ${ownerTable} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES ($1, $2, $3, $4, $5::text::timestamptz, $6, $7, $8) ON CONFLICT (tenant_id, resource_id) DO NOTHING`,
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
	const destinationOwners = await lockOwnerRows(
		context,
		transaction,
		input.toTenantId,
		input.resourceId,
	);
	const destinationOwner = first(destinationOwners);
	const destinationRef =
		destinationOwner && refFrom(destinationOwner, "subject_type", "subject_id");
	if (
		destinationOwners.rowCount !== 1 ||
		!destinationRef ||
		destinationRef.type !== owner.type ||
		destinationRef.id !== owner.id ||
		// A cross-tenant move carries the owner's incarnation; an owner row the callback wrote at
		// the destination with another identifier would start a new incarnation and orphan history.
		(retained !== undefined && destinationOwner?.incarnation_id !== retained.incarnationId)
	) {
		abortLifecycle(transaction, "Resource move callback did not preserve the retained owner");
	}
	if (boundAdapter(context)) await verifyBoundTransaction(context, transaction, "lifecycle");
	else {
		const ownerStillEligible =
			(await options.lockEligibleSubjects({
				executor: transaction,
				tenantId: input.toTenantId,
				subjects: [owner],
				ownerCandidates: [owner],
			})) === true;
		if (!ownerStillEligible)
			abortLifecycle(transaction, "Retained owner is no longer eligible in the destination tenant");
	}
	if (retained) await assertDestinationHoldsOnlyOwner(context, transaction, input);
}

async function verifyMoveReceipt(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	input: MovePostgresResourceInTransactionInput,
	ownerRow: SqlRow | undefined,
) {
	const event = single(
		await tx.query(
			`SELECT event_id, actor_type, actor_id, from_tenant_id, to_tenant_id, incarnation_id
FROM ${context.auditTable}
WHERE tenant_id = $1 AND resource_id = $2 AND action = 'resource.moved' AND idempotency_key = $3
LIMIT 2`,
			[input.fromTenantId, input.resourceId, input.idempotencyKey],
		),
	);
	if (
		!event ||
		event.event_id !== lifecycleEventId("resource.moved", input.idempotencyKey) ||
		event.actor_type !== input.actor.type ||
		event.actor_id !== input.actor.id ||
		!samePostgresTenant(context, event.from_tenant_id, input.fromTenantId) ||
		!samePostgresTenant(context, event.to_tenant_id, input.toTenantId) ||
		!validOpaqueId(event.incarnation_id) ||
		event.incarnation_id !== ownerRow?.incarnation_id
	)
		refuse("EVIDENCE_MISSING");
	const live = await resourceRow(context, tx, input.toTenantId, input.resourceId);
	const revision = live && sharingRevisionFrom(context, live);
	if (
		!revision ||
		!SHARING_REVISION_PATTERN.test(revision) ||
		BigInt(revision) <= BigInt(input.expectedSharingRevision)
	)
		refuse("EVIDENCE_MISSING", "move revision");
	return {
		owner: await ownerBeforeAudit(context, tx, input.fromTenantId, input.resourceId, event),
		incarnationId: event.incarnation_id,
		eventId: event.event_id,
	};
}

export async function resourceMovedInTransaction(
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	input: MovePostgresResourceInTransactionInput,
): Promise<PostgresLifecycleResult> {
	let bound: BoundLifecycle | undefined;
	return runBoundLifecycle(
		context,
		transaction,
		() => snapshotMoveInput(input),
		async (snapshot) => {
			const tenantId = snapshot.fromTenantId;
			let owner: ResourceRef | undefined;
			let receipt: BoundLifecycle["receipt"] | undefined;
			if (
				validResourceKey(context, tenantId, snapshot.resourceId) &&
				validPostgresId(snapshot.toTenantId, context.tenantSqlType)
			) {
				if (!samePostgresTenant(context, snapshot.toTenantId, tenantId))
					refuseUnsupportedBoundRoute(context);
				await flatWriterBarrier(context, transaction, [tenantId], "lifecycle");
				await assertBoundGraphAbsent(context, transaction, tenantId);
				receipt = await lifecycleIdempotency(context, transaction, {
					...snapshot,
					tenantId,
					operation: "move",
				});
				const ownerRow = (await lockResourceRow(
					context,
					transaction,
					tenantId,
					snapshot.resourceId,
				))
					? single(await lockOwnerRows(context, transaction, tenantId, snapshot.resourceId))
					: undefined;
				if (ownerRow) checkedOwnerIncarnation(transaction, ownerRow);
				owner =
					receipt === "already_applied"
						? (await verifyMoveReceipt(context, transaction, snapshot, ownerRow)).owner
						: ownerRow && refFrom(ownerRow, "subject_type", "subject_id");
			}
			if (!owner || !receipt) refuse("EVIDENCE_MISSING");
			bound = { operation: "move", tenantId, receipt, owner };
			return {
				...lifecycleJournal(context, snapshot),
				operation: "move",
				tenantId,
				actor: snapshot.actor,
				owner,
				required: snapshot.requiredEligibleSubjects,
				// Sharing compares opaque tenant IDs literally. Both keys proved the same tenant above.
				destinationTenantId: tenantId,
			};
		},
		(snapshot) => moveInScope(context, transaction, snapshot, bound),
	);
}

async function moveInScope(
	context: PostgresAdapterContext,
	transaction: SerializablePostgresTransaction,
	input: MovePostgresResourceInTransactionInput,
	bound: BoundLifecycle | undefined,
): Promise<PostgresLifecycleResult> {
	const { descriptor } = context;
	assertSerializableTransactionRegistered(transaction);
	if (input.resultingResourceVersion === input.expectedResourceVersion) {
		throw new RangeError("Resource move must write a new authoritative resource version");
	}
	if (
		!validResourceKey(context, input.fromTenantId, input.resourceId) ||
		!validPostgresId(input.toTenantId, context.tenantSqlType)
	)
		return nonApplied(context, transaction, "not_found");
	// A cross-tenant move probes both tenants' barriers and admission in canonical tenant order.
	if (!boundAdapter(context)) {
		await flatWriterBarrier(
			context,
			transaction,
			[input.fromTenantId, input.toTenantId],
			"lifecycle",
		);
		await refusePostgresGraphLifecycle(context, transaction, [
			input.fromTenantId,
			input.toTenantId,
		]);
	}
	const idempotency =
		bound?.receipt ??
		(await lifecycleIdempotency(context, transaction, {
			tenantId: input.fromTenantId,
			resourceId: input.resourceId,
			operation: "move",
			idempotencyKey: input.idempotencyKey,
			idempotencyFingerprint: input.idempotencyFingerprint,
			expectedSharingRevision: input.expectedSharingRevision,
		}));
	if (idempotency === "already_applied" && bound) {
		const ownerRow = single(
			await lockOwnerRows(context, transaction, input.fromTenantId, input.resourceId),
		);
		const audit = await verifyMoveReceipt(context, transaction, input, ownerRow);
		if (!sameRef(audit.owner, bound.owner)) refuse("EVIDENCE_MISSING");
		return nonApplied(
			context,
			transaction,
			idempotency,
			lifecyclePlan(context, input, bound, audit),
		);
	}
	if (idempotency !== "new") return nonApplied(context, transaction, idempotency);
	// Whether the move changes tenant is decided once, on the form PostgreSQL stores: two spellings
	// of one uuid tenant (case, braces, hyphens) name the same tenant, and a same-tenant move taken
	// for a cross-tenant one would detach the source's sharing rows and then fail on the source row
	// it expects to be gone. Every step below (source check, detachment, destination verification,
	// revision floor) follows this one decision. Text tenants compare exactly, as stored.
	const crossTenant =
		canonicalPostgresId(input.fromTenantId, context.tenantSqlType) !==
		canonicalPostgresId(input.toTenantId, context.tenantSqlType);
	const owner = await lockMoveSource(context, transaction, input, crossTenant);
	if (typeof owner === "string") return nonApplied(context, transaction, owner);
	return withLifecycleRollback(transaction, async () => {
		const retained = crossTenant
			? await detachSourceSharing(context, transaction, input, owner)
			: undefined;
		const boundIncarnation = boundAdapter(context)
			? await requireBoundOwnerIncarnation(
					context,
					transaction,
					input.fromTenantId,
					input.resourceId,
				)
			: undefined;
		const { moveResource } = input;
		const application = await moveResource(transaction);
		if (application !== "applied")
			abortLifecycle(
				transaction,
				"Resource move callback did not report a completed conditional update",
			);
		await verifyMoveDestination(context, transaction, input, owner, retained, crossTenant);
		if (
			boundIncarnation !== undefined &&
			boundIncarnation !==
				(await requireBoundOwnerIncarnation(
					context,
					transaction,
					input.toTenantId,
					input.resourceId,
				))
		)
			refuse("EVIDENCE_MISSING");
		// Check before arithmetic so an exhausted bigint cannot abort the transaction
		// before we distinguish a floor ahead of the request from genuine exhaustion.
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
			refuse("EVIDENCE_MISSING", "move revision");
		if (bound && input.expectedSharingRevision === MAX_POSTGRES_BIGINT)
			abortLifecycle(transaction, "Resource move sharing-revision compare-and-swap failed");
		const revised = await bumpSharingRevision(
			context,
			transaction,
			input.toTenantId,
			input.resourceId,
			input.expectedSharingRevision,
		);
		if (!revised)
			abortLifecycle(transaction, "Resource move sharing-revision compare-and-swap failed");
		if (bound && revised !== String(BigInt(input.expectedSharingRevision) + 1n))
			refuse("EVIDENCE_MISSING", "move revision");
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
		const incarnationId =
			retained?.incarnationId ??
			boundIncarnation ??
			(await writeOwnerIncarnation(context, transaction, input.toTenantId, input.resourceId));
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
				// A cross-tenant move has re-keyed the owner row; the event stays under the source key
				// with the moved owner's identifier. A same-tenant move leaves the owner row in place.
			},
			{ incarnationId },
		);
		if (bound) {
			await verifyBoundTransaction(
				context,
				transaction,
				"completion",
				lifecyclePlan(context, input, bound, { incarnationId, eventId }),
			);
			markLifecycleApplied(context, transaction);
		}
		return "applied" as const;
	});
}
