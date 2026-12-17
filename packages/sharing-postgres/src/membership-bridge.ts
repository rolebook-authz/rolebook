/** Private backend half of the membership protocol. No SQL object crosses the attachment. */
import { types } from "node:util";
import type { ResourceRef } from "@rolebook/core";
import {
	validOpaqueId,
	sameRef,
	type AdapterMutation,
	type ApplyMutationRequest,
	type ReadMutationIdempotencyRequest,
	type ReadMutationIdempotencyResult,
} from "@rolebook/sharing";
import * as runtime from "@rolebook/sharing/internal/transaction-runtime";
import type { CreatePostgresSharingAdapterOptions } from "./adapter.js";
import { isCheckedPgExecutor, openPgBoundTransaction } from "./pg-executor.js";

import { single, SHARING_REVISION_PATTERN } from "./rows.js";
import {
	attestedScopedPgTransaction,
	RollbackOutcome,
	isRollbackOutcome,
	poisonScopedPgTransaction,
	serializableRetry,
	withSerializableRetry,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SerializableRetryOptions,
} from "./sql.js";
import type { SqlRow } from "./sql.js";
import {
	canonicalPostgresId,
	validPostgresId,
	ownerRows,
	ownerIncarnation,
	replayActorDigest,
	type PostgresAdapterContext,
} from "./statements.js";

// An older organization peer need not export either name.
const bridge = Reflect.get(runtime, "membershipBridgeV1") as
	| typeof runtime.membershipBridgeV1
	| undefined;
const BridgeError = Reflect.get(runtime, "MembershipBridgeError") as
	| typeof runtime.MembershipBridgeError
	| undefined;
interface Registration {
	readonly adapter: object;
	readonly handle: runtime.MembershipBackendHandle;
}
const registrations = new WeakMap<object, Registration>();
const attempts = new WeakMap<object, Registration>();
const pending = new WeakSet<object>();
const lifecycle = new WeakSet<object>();
interface LifecycleAttempt {
	readonly retry: { pinned: boolean };
	appliedLifecycle?: boolean;
	verifiedLifecycle: boolean;
	rollbackNonApplied: boolean;
}
const lifecycleAttempts = new WeakMap<object, LifecycleAttempt>();

// Only the bound adapter that owns tx's attempt records its outcome. An unbound adapter sharing
// the transaction neither marks it applied nor forces it to roll back.
function ownedLifecycleAttempt(context: PostgresAdapterContext, tx: ParameterizedSqlExecutor) {
	const entry = registration(context);
	if (!entry || attempts.get(tx) !== entry) return undefined;
	return lifecycleAttempts.get(tx);
}

export function markLifecycleApplied(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
): void {
	const attempt = ownedLifecycleAttempt(context, tx);
	if (attempt) attempt.appliedLifecycle = true;
}

export function markLifecycleRollbackNonApplied(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
): void {
	const attempt = ownedLifecycleAttempt(context, tx);
	if (!attempt) return;
	attempt.verifiedLifecycle = false;
	attempt.rollbackNonApplied = true;
	if (attempt.appliedLifecycle) refuse("UNSUPPORTED_ROUTE", "mixedLifecycle");
}

function plain(value: unknown): value is object {
	if (!value || typeof value !== "object" || types.isProxy(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

// Do not introduce any additional getter calls for unattached adapters.
export function capturePostgresMembership(options: CreatePostgresSharingAdapterOptions) {
	if (!bridge || !BridgeError || !plain(options)) return undefined;
	const descriptors = Object.getOwnPropertyDescriptors(options);
	const executor = descriptors.executor?.value as ParameterizedSqlExecutor;
	const resource: unknown = descriptors.resource?.value;
	const pageIdentity: unknown = descriptors.pageIdentity?.value;
	const lockEligibleSubjects: unknown = descriptors.lockEligibleSubjects?.value;
	if (
		!isCheckedPgExecutor(executor) ||
		!plain(resource) ||
		!plain(pageIdentity) ||
		typeof lockEligibleSubjects !== "function" ||
		types.isProxy(lockEligibleSubjects)
	)
		return undefined;
	return { executor, resource, pageIdentity, lockEligibleSubjects };
}

/** The attachment context is the caller's exact options.resource, before descriptor normalization. */
export function registerPostgresMembership(
	adapter: object,
	context: PostgresAdapterContext,
	captured: ReturnType<typeof capturePostgresMembership>,
): void {
	const { options } = context;
	if (
		!bridge ||
		!captured ||
		captured.executor !== context.sql ||
		captured.pageIdentity !== options.pageIdentity ||
		captured.lockEligibleSubjects !== options.lockEligibleSubjects ||
		options.groupGraph !== undefined ||
		options.fencePolicy !== undefined ||
		options.governanceGate !== undefined ||
		options.governanceBinding !== undefined ||
		context.descriptor.delegation !== undefined ||
		options.beforeMutationSnapshot !== undefined
	)
		return;
	const { executor, resource, pageIdentity, lockEligibleSubjects } = captured;
	const handle = bridge.registerAdapter(adapter, {
		protocol: bridge.protocol,
		dialect: "postgres",
		executor,
		context: resource,
		pageIdentity,
		capabilities: [...bridge.capabilities],
		eligibility: lockEligibleSubjects as unknown as runtime.MembershipFence,
	});
	registrations.set(context, { adapter, handle });
}

function registration(context: PostgresAdapterContext) {
	const entry = registrations.get(context);
	return entry?.handle.bound() ? entry : undefined;
}

export function boundAdapter(context: PostgresAdapterContext) {
	return registration(context)?.adapter;
}

export function refuse(code: runtime.MembershipBridgeErrorCode, detail?: string): never {
	if (!BridgeError) throw new TypeError("Membership bridge unavailable");
	throw new BridgeError(code, detail);
}

export function requireBoundInvocation(context: PostgresAdapterContext): void {
	const entry = registration(context);
	if (entry && !entry.handle.invocation()) refuse("NO_INVOCATION");
}

export function refuseUnsupportedBoundRoute(context: PostgresAdapterContext): void {
	if (registration(context)) refuse("UNSUPPORTED_ROUTE");
}

export function requireBoundTransaction(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
): void {
	const entry = registration(context);
	if (!entry) return;
	if (attempts.get(tx) !== entry || !attestedScopedPgTransaction(context.sql, tx))
		refuse("STALE_FRAME");
	const poisoned = entry.handle.poisoned(tx);
	if (poisoned) throw poisoned.error;
}

async function runAttempt<T>(
	entry: Registration,
	tx: SerializablePostgresTransaction,
	operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
	retry?: LifecycleAttempt["retry"],
	rollback?: (value: T) => never,
): Promise<T> {
	attempts.set(tx, entry);
	const attempt = retry && { retry, verifiedLifecycle: false, rollbackNonApplied: false };
	if (attempt) lifecycleAttempts.set(tx, attempt);
	const assertComplete = () => {
		const poisoned = entry.handle.poisoned(tx);
		if (poisoned) throw poisoned.error;
		if (pending.has(tx) || lifecycle.has(tx)) refuse("STALE_FRAME");
	};
	try {
		let result: T;
		try {
			result = await operation(tx);
		} catch (error) {
			if (isRollbackOutcome(error)) assertComplete();
			throw error;
		}
		assertComplete();
		if (attempt && !attempt.verifiedLifecycle) {
			if (attempt.rollbackNonApplied && rollback) return rollback(result);
			refuse("EVIDENCE_MISSING");
		}
		if (!attempt && rollback) return rollback(result);
		return result;
	} finally {
		bridge?.clearPageScope(tx);
		lifecycleAttempts.delete(tx);
		attempts.delete(tx);
	}
}

export function withBoundSerializableRetry<T>(
	context: PostgresAdapterContext,
	operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
	options = context.options.serializableRetry,
): Promise<T> {
	const entry = registration(context);
	if (!entry) return withSerializableRetry(context.sql, operation, options);
	return serializableRetry(context.sql, (tx) => runAttempt(entry, tx, operation), options, {
		open: openPgBoundTransaction,
		bridge: entry.handle,
	});
}

export function withBoundHookedSerializableRetry<T>(
	context: PostgresAdapterContext,
	hooks: runtime.MutationTransactionHooks,
	operation: (transaction: SerializablePostgresTransaction, bounded: boolean) => Promise<T>,
	options: SerializableRetryOptions | undefined,
): Promise<T> {
	const entry = registration(context);
	if (!entry || !hooks.deadline) refuse("UNSUPPORTED_ROUTE");
	return serializableRetry(
		context.sql,
		(tx, bounded) => {
			if (!bounded) refuse("UNSUPPORTED_ROUTE");
			return runAttempt(entry, tx, (scoped) => operation(scoped, true));
		},
		options,
		{ open: openPgBoundTransaction, deadline: hooks.deadline, bridge: entry.handle },
	);
}

export async function verifyBoundTransaction(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	phase: runtime.MembershipPhase,
	plan?: runtime.MembershipPlan,
): Promise<void> {
	const entry = registration(context);
	if (!entry) return;
	try {
		requireBoundTransaction(context, tx);
		requireBoundInvocation(context);
		if (pending.has(tx)) refuse("CONCURRENT_VERIFICATION");
		pending.add(tx);
		try {
			await entry.handle.verify(tx, phase, plan);
		} finally {
			pending.delete(tx);
		}
		requireBoundTransaction(context, tx);
		const attempt = lifecycleAttempts.get(tx);
		if (attempt && phase === "lifecycle" && !attempt.rollbackNonApplied)
			attempt.verifiedLifecycle = true;
	} catch (error) {
		poisonScopedPgTransaction(tx, error);
		throw error;
	}
}

export function confirmBoundSameOwnerNoop(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
): void {
	const adapter = boundAdapter(context);
	if (adapter) bridge?.confirmSameOwnerNoop(adapter, tx);
}

export function readAndClearBoundScope(source: object) {
	try {
		return bridge?.readPageScope(source);
	} finally {
		bridge?.clearPageScope(source);
	}
}

export function bindBoundAuditScope(
	page: object,
	scope: runtime.MembershipScope | undefined,
	incarnation: unknown,
): void {
	if (!scope || typeof incarnation !== "string") refuse("EVIDENCE_MISSING");
	bridge?.bindAuditScope(page, scope, incarnation);
}

function lifecycleEntry(context: PostgresAdapterContext) {
	const entry = registration(context);
	if (entry?.handle.invocation()) refuse("UNSUPPORTED_ROUTE", "nestedLifecycle");
	return entry;
}

/** Receipt probes always roll back. Lifecycle work commits only verified applied calls. */
async function withRollbackResult<T>(
	context: PostgresAdapterContext,
	entry: Registration,
	operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
	mode: "receipt" | "lifecycle",
): Promise<T> {
	const retry = mode === "receipt" ? undefined : { pinned: false };
	let outcome: RollbackOutcome<T> | undefined;
	const rollback = (value: T): never => {
		outcome = new RollbackOutcome(value);
		throw outcome;
	};
	try {
		return await serializableRetry(
			context.sql,
			(tx) => runAttempt(entry, tx, operation, retry, rollback),
			context.options.serializableRetry,
			{ open: openPgBoundTransaction, bridge: entry.handle, ...(retry && { lifecycle: retry }) },
		);
	} catch (error) {
		if (outcome && error === outcome) return outcome.value;
		throw error;
	}
}

export function withReceiptRetry<T>(
	context: PostgresAdapterContext,
	operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
): Promise<T> {
	const entry = registration(context);
	return entry
		? withRollbackResult(context, entry, operation, "receipt")
		: withSerializableRetry(context.sql, operation, context.options.serializableRetry);
}

export async function runBoundInitialization<Snapshot, T>(
	context: PostgresAdapterContext,
	capture: () => Snapshot,
	request: (snapshot: Snapshot) => runtime.MembershipLifecycleRequest,
	run: (tx: SerializablePostgresTransaction, snapshot: Snapshot) => Promise<T>,
): Promise<T> {
	const entry = lifecycleEntry(context);
	const snapshot = capture();
	const initialize = (tx: SerializablePostgresTransaction) => run(tx, snapshot);
	if (!entry)
		return withSerializableRetry(context.sql, initialize, context.options.serializableRetry);
	// The invocation, including its generation pins, outlives every SQL attempt.
	return entry.handle.runLifecycle(request(snapshot), () =>
		withRollbackResult(context, entry, initialize, "lifecycle"),
	);
}

export async function withBoundLifecycleTransaction<T>(
	context: PostgresAdapterContext,
	operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
): Promise<T> {
	const entry = lifecycleEntry(context);
	return entry
		? withRollbackResult(context, entry, operation, "lifecycle")
		: withSerializableRetry(context.sql, operation, context.options.serializableRetry);
}

export async function runBoundLifecycle<Snapshot, T>(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	capture: () => Snapshot,
	request: (snapshot: Snapshot) => Promise<runtime.MembershipLifecycleRequest>,
	run: (snapshot: Snapshot) => Promise<T>,
): Promise<T> {
	const entry = registration(context);
	if (!entry) return run(capture());
	try {
		requireBoundTransaction(context, tx);
		const attempt = lifecycleAttempts.get(tx);
		if (!attempt) refuse("STALE_FRAME");
		attempt.retry.pinned = true;
		if (attempt.rollbackNonApplied) refuse("UNSUPPORTED_ROUTE", "mixedLifecycle");
		if (lifecycle.has(tx) || pending.has(tx) || entry.handle.invocation())
			refuse("UNSUPPORTED_ROUTE", "nestedLifecycle");
		lifecycle.add(tx);
		try {
			// Block reentry before getters run and make a caught capture failure sticky.
			const snapshot = capture();
			const input = await request(snapshot);
			requireBoundTransaction(context, tx);
			return await entry.handle.runLifecycle(input, () => run(snapshot));
		} finally {
			lifecycle.delete(tx);
		}
	} catch (error) {
		poisonScopedPgTransaction(tx, error);
		throw error;
	}
}

function party(
	role: runtime.MembershipRole,
	subject: ResourceRef,
	positive = true,
): runtime.MembershipParticipant {
	return { role, subject, positive };
}

function evidenceRef(type: unknown, id: unknown): ResourceRef {
	if (!validOpaqueId(type) || !validOpaqueId(id)) refuse("EVIDENCE_MISSING");
	return { type, id };
}

/** A bound writer must prove the live incarnation before even a receipt-only effect. */
export async function requireBoundOwnerIncarnation(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
): Promise<string> {
	return checkedOwnerIncarnation(tx, single(await ownerRows(context, tx, tenantId, resourceId)));
}

export function checkedOwnerIncarnation(
	tx: ParameterizedSqlExecutor,
	row: SqlRow | undefined,
): string {
	if (!row || !validOpaqueId(row.incarnation_id)) {
		if (!BridgeError) throw new TypeError("Membership bridge unavailable");
		const error = new BridgeError("EVIDENCE_MISSING", "owner incarnation");
		poisonScopedPgTransaction(tx, error);
		throw error;
	}
	return row.incarnation_id;
}

export function writeOwnerIncarnation(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
) {
	return boundAdapter(context)
		? requireBoundOwnerIncarnation(context, tx, tenantId, resourceId)
		: ownerIncarnation(context, tx, tenantId, resourceId, true);
}

// Rows predating delivery positions sort before all positioned events. Keep timestamp
// comparisons in PostgreSQL so events a microsecond apart never collapse to one JS Date.
// Events committed by one transaction share a position; caller timestamps cannot order them.
// An incarnation begins with its initialization and ends with its deletion.
const lifecyclePhase = (action: string) =>
	`CASE ${action} WHEN 'resource.initialized' THEN 0 WHEN 'resource.deleted' THEN 2 ELSE 1 END`;
const initializedFirst = (action: string) =>
	`CASE ${action} WHEN 'resource.initialized' THEN 0 ELSE 1 END`;

export async function ownerBeforeAudit(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
	event: SqlRow,
	inclusive = false,
): Promise<ResourceRef> {
	if (!validOpaqueId(event.incarnation_id) || typeof event.event_id !== "string")
		refuse("EVIDENCE_MISSING");
	const owner = single(
		await tx.query(
			`SELECT a.subject_type, a.subject_id
FROM ${context.auditTable} a
JOIN ${context.auditTable} boundary USING (tenant_id, resource_id, incarnation_id)
WHERE a.tenant_id = $1 AND a.resource_id = $2 AND a.incarnation_id = $3 AND boundary.event_id = $4
  AND a.action IN ('resource.initialized', 'ownership.transferred')
  AND (COALESCE(a.delivery_xid, '0'::xid8), ${lifecyclePhase("a.action")}, a.occurred_at, a.event_id)
    ${inclusive ? "<=" : "<"} (COALESCE(boundary.delivery_xid, '0'::xid8), ${lifecyclePhase("boundary.action")}, boundary.occurred_at, boundary.event_id)
ORDER BY a.delivery_xid DESC NULLS LAST, ${initializedFirst("a.action")} DESC, a.occurred_at DESC, a.event_id DESC LIMIT 1`,
			[tenantId, resourceId, event.incarnation_id, event.event_id],
		),
	);
	return evidenceRef(owner?.subject_type, owner?.subject_id);
}

/** Move audit fields are text even when the validated request names a UUID tenant. */
export function samePostgresTenant(
	{ tenantSqlType }: PostgresAdapterContext,
	value: unknown,
	expected: string,
): boolean {
	return (
		validPostgresId(value, tenantSqlType) &&
		canonicalPostgresId(value, tenantSqlType) === canonicalPostgresId(expected, tenantSqlType)
	);
}

async function invitationReceipt(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	{ tenantId, resourceId }: ReadMutationIdempotencyRequest,
	invitationId: string,
) {
	const row = single(
		await tx.query(
			`SELECT recipient_subject_type, recipient_subject_id, recipient_email, created_by_type, created_by_id,
 consumed_by_type, consumed_by_id, revoked_by_type, revoked_by_id FROM ${context.invitationTable}
WHERE tenant_id = $1 AND resource_id = $2 AND invitation_id = $3 LIMIT 2`,
			[tenantId, resourceId, invitationId],
		),
	);
	if (!row) refuse("EVIDENCE_MISSING");
	if (row.recipient_email !== null) refuse("UNSUPPORTED_ROUTE");
	const recipient = evidenceRef(row.recipient_subject_type, row.recipient_subject_id);
	const creator = evidenceRef(row.created_by_type, row.created_by_id);
	if (sameRef(recipient, creator)) refuse("EVIDENCE_MISSING");
	return { row, issuer: creator, recipient };
}

function mutationJournal(context: PostgresAdapterContext, input: ReadMutationIdempotencyRequest) {
	return {
		tenantId: input.tenantId,
		resource: { type: context.descriptor.resourceType, id: input.resourceId },
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint: input.idempotencyFingerprint,
	};
}

/** The owner must be captured before the transfer replaces it. Invitation parties remain stored. */
export async function mutationCompletionPlan(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	priorOwner: ResourceRef,
	incarnationId: string,
	outcome: { status: "applied" | "already_applied"; sharingRevision: string },
): Promise<runtime.MembershipPlan> {
	const { actor, mutation } = input;
	const participants: runtime.MembershipParticipant[] = [
		{ role: "actor", subject: actor, positive: true },
	];
	let operation: string = mutation.kind;
	let invitationId: string | undefined;
	switch (mutation.kind) {
		case "grantRole":
		case "changeRole":
			participants.push({ role: "target", subject: mutation.subject, positive: true });
			break;
		case "revokeMember":
			if (input.audit.action === "member.left") operation = "leave";
			participants.push({ role: "removedMember", subject: mutation.subject, positive: false });
			break;
		case "transferOwnership":
			participants.push(
				{ role: "formerOwner", subject: priorOwner, positive: true },
				{ role: "destination", subject: mutation.to, positive: true },
			);
			break;
		case "issueInvitation": {
			const { invitation } = mutation;
			if (invitation.recipient.type !== "subject") refuse("UNSUPPORTED_ROUTE", "emailInvitation");
			invitationId = invitation.id;
			participants.push(
				{ role: "issuer", subject: invitation.createdBy, positive: true },
				{ role: "recipient", subject: invitation.recipient.subject, positive: true },
			);
			break;
		}
		case "consumeInvitation":
		case "revokeInvitation": {
			invitationId = mutation.invitationId;
			const { issuer, recipient } = await invitationReceipt(context, tx, input, invitationId);
			if (mutation.kind === "consumeInvitation") {
				operation = "acceptInvitation";
				participants.push(
					{ role: "acceptor", subject: actor, positive: true },
					{ role: "recipient", subject: recipient, positive: true },
				);
				if (!sameRef(issuer, actor))
					participants.push({ role: "creator", subject: issuer, positive: true });
			} else {
				participants.push(
					{ role: "issuer", subject: issuer, positive: false },
					{ role: "recipient", subject: recipient, positive: false },
				);
			}
			break;
		}
	}
	return {
		...mutationJournal(context, input),
		operation,
		participants,
		expectedResourceVersion: String(input.expectedResourceVersion),
		expectedSharingRevision: String(input.expectedSharingRevision),
		resultingSharingRevision: String(outcome.sharingRevision),
		incarnationId,
		...(outcome.status === "already_applied"
			? { sameOwnerNoop: true }
			: { eventId: input.audit.id }),
		...(invitationId === undefined ? {} : { invitationId }),
	};
}

/** A no-op has no event. Establish its revision origin and recover ownership at that boundary. */
async function verifyNoopReceipt(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	input: ReadMutationIdempotencyRequest,
	revision: string,
	mutation?: AdapterMutation,
) {
	if (!SHARING_REVISION_PATTERN.test(revision)) refuse("EVIDENCE_MISSING");
	const { tenantId, resourceId, idempotencyKey } = input;
	const row = single(
		await tx.query(
			`SELECT o.incarnation_id, o.created_by_type, o.created_by_id, i.actor_digest, init.event_id
FROM ${context.ownerTable} o
JOIN ${context.idempotencyTable} i USING (tenant_id, resource_id)
JOIN ${context.auditTable} init USING (tenant_id, resource_id, incarnation_id)
JOIN LATERAL (
  SELECT subject_type, subject_id, actor_type, actor_id, occurred_at
  FROM ${context.auditTable}
  WHERE tenant_id = o.tenant_id AND resource_id = o.resource_id AND incarnation_id = o.incarnation_id
    AND action IN ('resource.initialized', 'ownership.transferred')
  ORDER BY delivery_xid DESC NULLS LAST, ${initializedFirst("action")} DESC, occurred_at DESC, event_id DESC
  LIMIT 1
) latest ON latest.subject_type = o.subject_type AND latest.subject_id = o.subject_id
  AND latest.actor_type = o.created_by_type AND latest.actor_id = o.created_by_id
  AND latest.occurred_at = o.created_at AND isfinite(o.created_at)
WHERE o.tenant_id = $1 AND o.resource_id = $2 AND i.idempotency_key = $3
  AND i.resulting_sharing_revision = $4::bigint AND init.action = 'resource.initialized'
LIMIT 2 ${mutation ? "FOR UPDATE OF o" : ""}`,
			[tenantId, resourceId, idempotencyKey, revision],
		),
	);
	if (
		!row ||
		!validOpaqueId(row.incarnation_id) ||
		!validOpaqueId(row.event_id) ||
		!validOpaqueId(row.created_by_type) ||
		!validOpaqueId(row.created_by_id)
	)
		refuse("EVIDENCE_MISSING");
	const incarnationId = row.incarnation_id;
	const origins: unknown[] = revision === "0" ? [row.event_id] : [];
	const other = await tx.query(
		`SELECT a.event_id FROM ${context.idempotencyTable} i
JOIN ${context.auditTable} a USING (tenant_id, resource_id, idempotency_key)
WHERE i.tenant_id = $1 AND i.resource_id = $2 AND i.idempotency_key <> $3
  AND i.resulting_sharing_revision = $4::bigint AND a.incarnation_id = $5
  AND a.action NOT IN ('resource.initialized', 'resource.deleted', 'resource.moved') LIMIT 2`,
		[tenantId, resourceId, idempotencyKey, revision, incarnationId],
	);
	for (const audit of other.rows) origins.push(audit.event_id);
	if (revision !== "0") {
		// Count every deletion before checking its chronology or incarnation. Neither
		// condition may hide an ambiguous receipt. A deletion seeds the next initialization,
		// which may share its transaction position: the old incarnation ends first.
		const lifecycleOrigins = await tx.query(
			`SELECT r.operation, a.event_id, a.incarnation_id, a.from_tenant_id, a.to_tenant_id,
  ((a.delivery_xid IS NOT NULL AND init.delivery_xid IS NOT NULL AND a.delivery_xid <= init.delivery_xid)
    OR (a.delivery_xid IS NULL AND init.delivery_xid IS NOT NULL)
    OR (a.delivery_xid IS NULL AND init.delivery_xid IS NULL
      AND (a.occurred_at, a.event_id) < (init.occurred_at, init.event_id))) AS before_init
FROM ${context.lifecycleTable} r
JOIN ${context.auditTable} a USING (tenant_id, resource_id, idempotency_key)
JOIN ${context.auditTable} init ON init.tenant_id = r.tenant_id AND init.resource_id = r.resource_id AND init.event_id = $4
WHERE r.tenant_id = $1 AND r.resource_id = $2 AND r.expected_sharing_revision = $3::bigint - 1
  AND ((r.operation = 'move' AND a.action = 'resource.moved' AND a.incarnation_id = $5)
    OR (r.operation = 'delete' AND a.action = 'resource.deleted')) LIMIT 2`,
			[tenantId, resourceId, revision, row.event_id, incarnationId],
		);
		if (lifecycleOrigins.rows.length > 1) refuse("EVIDENCE_MISSING");
		const prior = lifecycleOrigins.rows[0];
		if (prior?.operation === "delete") {
			if (
				prior.before_init !== true ||
				!validOpaqueId(prior.incarnation_id) ||
				prior.incarnation_id === incarnationId
			)
				refuse("EVIDENCE_MISSING");
			origins.push(row.event_id);
		} else if (prior) {
			if (
				!samePostgresTenant(context, prior.from_tenant_id, tenantId) ||
				!samePostgresTenant(context, prior.to_tenant_id, tenantId)
			)
				refuse("EVIDENCE_MISSING");
			origins.push(prior.event_id);
		}
	}
	const [eventId] = origins;
	if (origins.length !== 1 || !validOpaqueId(eventId)) refuse("EVIDENCE_MISSING");
	const owner = await ownerBeforeAudit(
		context,
		tx,
		tenantId,
		resourceId,
		{
			incarnation_id: incarnationId,
			event_id: eventId,
		},
		true,
	);
	if (
		(mutation && (mutation.kind !== "transferOwnership" || !sameRef(owner, mutation.to))) ||
		row.actor_digest !==
			replayActorDigest(canonicalPostgresId(tenantId, context.tenantSqlType), owner)
	)
		refuse("EVIDENCE_MISSING");
	return { owner, incarnationId };
}

/** Rebuild the participant vector from the committed event, never from a fresh issue candidate. */
async function auditPlan(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	input: ReadMutationIdempotencyRequest,
	event: SqlRow,
	mutation?: AdapterMutation,
): Promise<runtime.MembershipPlan> {
	const { tenantId, resourceId } = input;
	const actor = evidenceRef(event.actor_type, event.actor_id);
	if (
		event.actor_digest !==
			replayActorDigest(canonicalPostgresId(tenantId, context.tenantSqlType), actor) ||
		!validOpaqueId(event.incarnation_id) ||
		!validOpaqueId(event.event_id)
	)
		refuse("EVIDENCE_MISSING");
	const participants = [party("actor", actor)];
	let operation: string;
	let invitationId: string | undefined;
	switch (event.action) {
		case "member.granted":
		case "member.role_changed":
			operation = event.action === "member.granted" ? "grantRole" : "changeRole";
			participants.push(party("target", evidenceRef(event.subject_type, event.subject_id)));
			break;
		case "member.revoked":
		case "member.left": {
			operation = event.action === "member.left" ? "leave" : "revokeMember";
			const removed = evidenceRef(event.subject_type, event.subject_id);
			if (operation === "leave" && !sameRef(removed, actor)) refuse("EVIDENCE_MISSING");
			participants.push(party("removedMember", removed, false));
			break;
		}
		case "ownership.transferred": {
			operation = "transferOwnership";
			const destination = evidenceRef(event.subject_type, event.subject_id);
			if (mutation && (mutation.kind !== "transferOwnership" || !sameRef(destination, mutation.to)))
				refuse("EVIDENCE_MISSING");
			const formerOwner = await ownerBeforeAudit(context, tx, tenantId, resourceId, event);
			participants.push(party("formerOwner", formerOwner), party("destination", destination));
			break;
		}
		case "invitation.issued":
		case "invitation.consumed":
		case "invitation.revoked": {
			if (!validOpaqueId(event.invitation_id)) refuse("EVIDENCE_MISSING");
			invitationId = event.invitation_id;
			const {
				row,
				issuer: creator,
				recipient,
			} = await invitationReceipt(context, tx, input, invitationId);
			if (event.action === "invitation.issued") {
				operation = "issueInvitation";
				if (!sameRef(actor, creator)) refuse("EVIDENCE_MISSING");
				participants.push(party("issuer", creator), party("recipient", recipient));
			} else if (event.action === "invitation.consumed") {
				operation = "acceptInvitation";
				if (
					!sameRef(actor, recipient) ||
					!sameRef(actor, evidenceRef(event.subject_type, event.subject_id)) ||
					!sameRef(actor, evidenceRef(row.consumed_by_type, row.consumed_by_id))
				)
					refuse("EVIDENCE_MISSING");
				participants.push(
					party("acceptor", actor),
					party("recipient", recipient),
					party("creator", creator, false),
				);
			} else {
				operation = "revokeInvitation";
				if (!sameRef(actor, evidenceRef(row.revoked_by_type, row.revoked_by_id)))
					refuse("EVIDENCE_MISSING");
				participants.push(party("issuer", creator, false), party("recipient", recipient, false));
			}
			break;
		}
		default:
			refuse("EVIDENCE_MISSING");
	}
	return {
		...mutationJournal(context, input),
		eventId: event.event_id,
		incarnationId: event.incarnation_id,
		operation,
		participants,
		...(invitationId === undefined ? {} : { invitationId }),
	};
}

/** An issued invitation's receipt names the original ID, never a new candidate or its secret. */
export async function verifyBoundReplay(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	input: ReadMutationIdempotencyRequest,
	replay: ReadMutationIdempotencyResult,
	mutation?: AdapterMutation,
): Promise<void> {
	if (!boundAdapter(context)) return;
	try {
		requireBoundTransaction(context, tx);
		if (replay.status !== "already_applied") {
			// A miss is not a replay proof (in particular, a fresh same-owner transfer).
			await verifyBoundTransaction(context, tx, "read");
			return;
		}
		const { tenantId, resourceId, idempotencyKey } = input;
		const key = [tenantId, resourceId, idempotencyKey];
		const audit = await tx.query(
			`SELECT a.action, a.invitation_id, a.actor_type, a.actor_id, a.subject_type, a.subject_id, a.incarnation_id,
 a.event_id, i.actor_digest
FROM ${context.auditTable} a
JOIN ${context.idempotencyTable} i USING (tenant_id, resource_id, idempotency_key)
JOIN ${context.ownerTable} o USING (tenant_id, resource_id, incarnation_id)
WHERE a.tenant_id = $1 AND a.resource_id = $2 AND a.idempotency_key = $3
 AND a.action NOT IN ('resource.initialized', 'resource.deleted', 'resource.moved') LIMIT 2`,
			key,
		);
		if (audit.rows.length !== audit.rowCount || audit.rows.length > 1) refuse("EVIDENCE_MISSING");
		const event = audit.rows[0];
		if (event) {
			const plan = await auditPlan(context, tx, input, event, mutation);
			await verifyBoundTransaction(context, tx, "replay", {
				...plan,
				resultingSharingRevision: replay.sharingRevision,
			});
			return;
		}
		// The only receipt without a native event is a transfer to the unchanged owner.
		const { owner, incarnationId } = await verifyNoopReceipt(
			context,
			tx,
			input,
			replay.sharingRevision,
			mutation,
		);
		await verifyBoundTransaction(context, tx, "replay", {
			...mutationJournal(context, input),
			operation: "transferOwnership",
			incarnationId,
			resultingSharingRevision: replay.sharingRevision,
			sameOwnerNoop: true,
			participants: [
				party("actor", owner),
				party("formerOwner", owner),
				party("destination", owner),
			],
		});
	} catch (error) {
		poisonScopedPgTransaction(tx, error);
		throw error;
	}
}
