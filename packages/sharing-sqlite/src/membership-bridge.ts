/** Private binding of a flat adapter to its worker and the Sharing protocol. */
import { types } from "node:util";
import {
	validOpaqueId,
	sameRef,
	type AdapterMutation,
	type ApplyMutationRequest,
	type ReadMutationIdempotencyRequest,
	type ReadMutationIdempotencyResult,
} from "@rolebook/sharing";
import * as runtimeExports from "@rolebook/sharing/internal/transaction-runtime";
import type { CreateSqliteSharingAdapterOptions } from "./adapter.js";
import { isRealBunSqliteQueryExecutor } from "./bun-query-executor.js";
import { sqliteGroupGraphPresent } from "./group-graph-sql.js";
import { SHARING_REVISION_PATTERN, single } from "./rows.js";
import {
	attestedScopedTransaction,
	poisonScopedTransaction,
	type ParameterizedSqliteExecutor,
	type SqlRow,
} from "./sql.js";
import {
	ownerIncarnation,
	ownerRows,
	receiptAudit,
	type SqliteAdapterContext,
} from "./statements.js";

// Older compatible peers lack both properties. They cannot register or attach a bound adapter.
const { membershipBridgeV1: bridge, MembershipBridgeError } = runtimeExports as Partial<
	typeof runtimeExports
>;
const registrations = new WeakMap<
	SqliteAdapterContext,
	{
		readonly adapter: object;
		readonly handle: runtimeExports.MembershipBackendHandle;
	}
>();

function plain(value: unknown): value is object {
	if (!value || typeof value !== "object" || types.isProxy(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === null || prototype === Object.prototype;
}

/** Capture own data without invoking any extra getters on an organization adapter. */
export function captureSqliteBridgeInputs(options: CreateSqliteSharingAdapterOptions) {
	if (!bridge || !MembershipBridgeError || !plain(options)) return undefined;
	const fields = Object.getOwnPropertyDescriptors(options);
	const executor: unknown = fields.executor?.value;
	const resource: unknown = fields.resource?.value;
	const pageIdentity: unknown = fields.pageIdentity?.value;
	const lockEligibleSubjects: unknown = fields.lockEligibleSubjects?.value;
	if (
		!isRealBunSqliteQueryExecutor(executor) ||
		!plain(resource) ||
		!plain(pageIdentity) ||
		typeof lockEligibleSubjects !== "function" ||
		types.isProxy(lockEligibleSubjects)
	)
		return undefined;
	return { executor, resource, pageIdentity, lockEligibleSubjects };
}

/**
 * The attachment's context is the caller's exact options.resource descriptor object, before
 * createAdapterContext copies it. The kit can present that same identity without a new export.
 */
export function registerSqliteMembershipBridge(
	adapter: object,
	context: SqliteAdapterContext,
	captured: ReturnType<typeof captureSqliteBridgeInputs>,
): void {
	const { options } = context;
	if (
		!bridge ||
		!captured ||
		captured.executor !== context.sql ||
		captured.lockEligibleSubjects !== options.lockEligibleSubjects ||
		captured.pageIdentity !== options.pageIdentity ||
		options.groupGraph !== undefined ||
		options.fencePolicy !== undefined ||
		options.governanceGate !== undefined ||
		options.governanceBinding !== undefined ||
		context.descriptor.delegation !== undefined
	)
		return;
	const handle = bridge.registerAdapter(adapter, {
		protocol: bridge.protocol,
		dialect: "sqlite",
		executor: captured.executor,
		context: captured.resource,
		pageIdentity: captured.pageIdentity,
		capabilities: [...bridge.capabilities],
		eligibility: captured.lockEligibleSubjects as unknown as runtimeExports.MembershipFence,
	});
	registrations.set(context, { adapter, handle });
}

export function isBoundAdapter(context: SqliteAdapterContext): boolean {
	return registrations.get(context)?.handle.bound() === true;
}

/** Bound evidence must already exist, even for a receipt-only write. */
export async function requireBoundOwner(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
) {
	const row = single(await ownerRows(context, tx, tenantId, resourceId));
	if (!row || !validOpaqueId(row.incarnation_id)) {
		if (!MembershipBridgeError) throw new TypeError("Membership bridge unavailable");
		const error = new MembershipBridgeError("EVIDENCE_MISSING", "owner incarnation");
		poisonScopedTransaction(tx, error);
		throw error;
	}
	return {
		incarnationId: row.incarnation_id,
		priorOwner: auditRef(row.subject_type, row.subject_id),
	};
}

/** Only an unbound organization adapter may backfill a legacy incarnation. */
export async function writeOwnerIncarnation(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
) {
	return isBoundAdapter(context)
		? (await requireBoundOwner(context, tx, tenantId, resourceId)).incarnationId
		: ownerIncarnation(context, tx, tenantId, resourceId);
}

export function refusal(code: runtimeExports.MembershipBridgeErrorCode, reason?: string): never {
	if (!MembershipBridgeError) throw new TypeError("Membership bridge unavailable");
	throw new MembershipBridgeError(code, reason);
}

export function requireBoundInvocation(context: SqliteAdapterContext) {
	const registration = registrations.get(context);
	if (!registration?.handle.bound()) return undefined;
	if (!registration.handle.invocation()) refusal("NO_INVOCATION");
	return registration;
}

export function refuseUnsupportedBoundRoute(context: SqliteAdapterContext, route: string): void {
	if (isBoundAdapter(context)) refusal("UNSUPPORTED_ROUTE", route);
}

export async function assertBoundFlatGraph(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
) {
	if (
		isBoundAdapter(context) &&
		(await sqliteGroupGraphPresent(tx, context.writerBarrier, tenantId))
	)
		refusal("UNSUPPORTED_ROUTE", "groupGraph");
}

export async function verifyBoundTransaction(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	phase: runtimeExports.MembershipPhase,
	plan?: runtimeExports.MembershipPlan,
): Promise<void> {
	if (!isBoundAdapter(context)) return;
	try {
		const { handle } = requireBoundInvocation(context) ?? refusal("NO_INVOCATION");
		const attempt =
			attestedScopedTransaction(context.sql, tx, "immediate") ??
			((phase === "read" || phase === "replay") &&
				attestedScopedTransaction(context.sql, tx, "deferred"));
		if (!attempt) refusal("STALE_FRAME");
		attempt.bridge = handle;
		attempt.pending++;
		try {
			const check = () => {
				const failure = attempt.rollbackOnly ?? handle.poisoned(tx) ?? attempt.owner?.poisoned();
				if (failure) throw failure.error;
				if (attestedScopedTransaction(context.sql, tx, attempt.behavior) !== attempt)
					refusal("STALE_FRAME");
			};
			check();
			await handle.verify(tx, phase, plan);
			check();
			if (
				phase === "lifecycle" &&
				attempt.lifecycle?.context === context &&
				!attempt.rollbackNonApplied
			)
				attempt.verifiedLifecycle = true;
		} finally {
			attempt.pending--;
		}
	} catch (error) {
		poisonScopedTransaction(tx, error);
		throw error;
	}
}

type ReplaySource = "lookup" | "probe" | AdapterMutation;

function auditRef(type: unknown, id: unknown) {
	if (!validOpaqueId(type) || !validOpaqueId(id)) refusal("EVIDENCE_MISSING", "audit participant");
	return { type, id };
}

/** The stored row, never a newly generated candidate, identifies the invitation and its parties. */
async function invitationReceipt(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	input: ReadMutationIdempotencyRequest,
	invitationId: unknown,
) {
	if (!validOpaqueId(invitationId)) refusal("EVIDENCE_MISSING", "invitation");
	const { rows } = await tx.query(
		`SELECT recipient_email, recipient_subject_type, recipient_subject_id, created_by_type, created_by_id,
consumed_by_type, consumed_by_id, revoked_by_type, revoked_by_id FROM ${context.invitationTable}
WHERE tenant_id = ? AND resource_id = ? AND invitation_id = ? LIMIT 2`,
		[input.tenantId, input.resourceId, invitationId],
	);
	const row = rows[0];
	if (!row || rows.length !== 1) refusal("EVIDENCE_MISSING", "invitation");
	if (row.recipient_email !== null) refusal("UNSUPPORTED_ROUTE", "emailInvitation");
	return {
		invitationId,
		row,
		issuer: auditRef(row.created_by_type, row.created_by_id),
		recipient: auditRef(row.recipient_subject_type, row.recipient_subject_id),
	};
}

function mutationJournal(context: SqliteAdapterContext, input: ReadMutationIdempotencyRequest) {
	return {
		tenantId: input.tenantId,
		resource: { type: context.descriptor.resourceType, id: input.resourceId },
		idempotencyKey: input.idempotencyKey,
		idempotencyFingerprint: input.idempotencyFingerprint,
	};
}

/** The owner must be captured before the transfer replaces it. Invitation parties remain stored. */
export async function mutationCompletionPlan(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	evidence: Awaited<ReturnType<typeof requireBoundOwner>>,
	outcome: { status: "applied" | "already_applied"; sharingRevision: string },
): Promise<runtimeExports.MembershipPlan> {
	const { actor, mutation } = input;
	const participants: runtimeExports.MembershipParticipant[] = [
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
				{ role: "formerOwner", subject: evidence.priorOwner, positive: true },
				{ role: "destination", subject: mutation.to, positive: true },
			);
			break;
		case "issueInvitation": {
			const { invitation } = mutation;
			if (invitation.recipient.type !== "subject") refusal("UNSUPPORTED_ROUTE", "emailInvitation");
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
		incarnationId: evidence.incarnationId,
		...(outcome.status === "already_applied"
			? { sameOwnerNoop: true }
			: { eventId: input.audit.id }),
		...(invitationId === undefined ? {} : { invitationId }),
	};
}

/** A no-op has no audit of its own. Prove both the owner and the origin of its revision. */
async function verifyNoopReceipt(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	input: ReadMutationIdempotencyRequest,
	owner: SqlRow,
	incarnationId: string,
	revision: string,
) {
	const { tenantId, resourceId, idempotencyKey } = input;
	const latest = single(
		await tx.query(
			`SELECT rowid, action, subject_type, subject_id, actor_type, actor_id, occurred_at
FROM ${context.auditTable}
WHERE tenant_id = ? AND resource_id = ? AND incarnation_id = ?
  AND action IN ('resource.initialized', 'ownership.transferred')
ORDER BY rowid DESC LIMIT 1`,
			[tenantId, resourceId, incarnationId],
		),
	);
	if (
		!latest ||
		(latest.action !== "resource.initialized" && latest.action !== "ownership.transferred") ||
		typeof latest.rowid !== "number" ||
		!Number.isSafeInteger(latest.rowid) ||
		!runtimeExports.validEpochMs(latest.occurred_at) ||
		!runtimeExports.validEpochMs(owner.created_at) ||
		latest.subject_type !== owner.subject_type ||
		latest.subject_id !== owner.subject_id ||
		latest.actor_type !== owner.created_by_type ||
		latest.actor_id !== owner.created_by_id ||
		String(latest.occurred_at) !== String(owner.created_at) ||
		!SHARING_REVISION_PATTERN.test(revision)
	)
		refusal("EVIDENCE_MISSING", "missing audit");

	const initAudit = single(
		await tx.query(
			`SELECT rowid FROM ${context.auditTable}
WHERE tenant_id = ? AND resource_id = ? AND incarnation_id = ?
  AND action = 'resource.initialized' LIMIT 2`,
			[tenantId, resourceId, incarnationId],
		),
	);
	if (typeof initAudit?.rowid !== "number" || !Number.isSafeInteger(initAudit.rowid))
		refusal("EVIDENCE_MISSING", "missing audit");

	// Count every matching row, even when two receipts point to the same event.
	const origins: unknown[] = revision === "0" ? [initAudit.rowid] : [];
	const mutations = await tx.query(
		`SELECT audit.rowid FROM ${context.idempotencyTable} AS other
JOIN ${context.auditTable} AS audit USING (tenant_id, resource_id, idempotency_key)
WHERE other.tenant_id = ? AND other.resource_id = ? AND other.idempotency_key <> ?
  AND CAST(other.resulting_sharing_revision AS TEXT) = ? AND audit.incarnation_id = ?
  AND audit.action NOT IN ('resource.initialized', 'resource.deleted', 'resource.moved')
LIMIT 2`,
		[tenantId, resourceId, idempotencyKey, revision, incarnationId],
	);
	for (const row of mutations.rows) origins.push(row.rowid);

	if (revision !== "0") {
		const previous = (BigInt(revision) - 1n).toString();
		const moves = await tx.query(
			`SELECT audit.rowid FROM ${context.lifecycleTable} AS receipt
JOIN ${context.auditTable} AS audit USING (tenant_id, resource_id, idempotency_key)
WHERE receipt.tenant_id = ? AND receipt.resource_id = ? AND receipt.operation = 'move'
  AND CAST(receipt.expected_sharing_revision AS TEXT) = ?
  AND audit.action = 'resource.moved' AND audit.incarnation_id = ?
  AND audit.from_tenant_id = ? AND audit.to_tenant_id = ? LIMIT 2`,
			[tenantId, resourceId, previous, incarnationId, tenantId, tenantId],
		);
		for (const row of moves.rows) origins.push(row.rowid);

		// Check uniqueness before chronology or incarnation can hide a duplicate deletion.
		const deletions = await tx.query(
			`SELECT audit.rowid, audit.incarnation_id FROM ${context.lifecycleTable} AS receipt
JOIN ${context.auditTable} AS audit USING (tenant_id, resource_id, idempotency_key)
WHERE receipt.tenant_id = ? AND receipt.resource_id = ? AND receipt.operation = 'delete'
  AND CAST(receipt.expected_sharing_revision AS TEXT) = ?
  AND audit.action = 'resource.deleted' LIMIT 2`,
			[tenantId, resourceId, previous],
		);
		if (deletions.rows.length > 1) refusal("EVIDENCE_MISSING", "missing audit");
		const deletion = single(deletions);
		if (deletion) {
			if (
				typeof deletion.rowid !== "number" ||
				!Number.isSafeInteger(deletion.rowid) ||
				deletion.rowid >= initAudit.rowid ||
				!validOpaqueId(deletion.incarnation_id) ||
				deletion.incarnation_id === incarnationId
			)
				refusal("EVIDENCE_MISSING", "missing audit");
			// Deletion seeds the revision at the next initialization, before any later transfer.
			origins.push(initAudit.rowid);
		}
	}

	const [originRowid] = origins;
	if (origins.length !== 1 || typeof originRowid !== "number" || !Number.isSafeInteger(originRowid))
		refusal("EVIDENCE_MISSING", "missing audit");
	const historical = single(
		await tx.query(
			`SELECT subject_type, subject_id FROM ${context.auditTable}
WHERE tenant_id = ? AND resource_id = ? AND incarnation_id = ?
  AND action IN ('resource.initialized', 'ownership.transferred') AND rowid <= ?
ORDER BY rowid DESC LIMIT 1`,
			[tenantId, resourceId, incarnationId, originRowid],
		),
	);
	return auditRef(historical?.subject_type, historical?.subject_id);
}

async function receiptPlan(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	input: ReadMutationIdempotencyRequest,
	replaySharingRevision: string,
	source: ReplaySource,
): Promise<runtimeExports.MembershipPlan> {
	const { tenantId, resourceId } = input;
	const liveOwnerRow = single(await ownerRows(context, tx, tenantId, resourceId, "provenance"));
	if (!liveOwnerRow || !validOpaqueId(liveOwnerRow.incarnation_id))
		refusal("EVIDENCE_MISSING", "audit incarnation");
	const { rows, eventId } = await receiptAudit(context, tx, input, liveOwnerRow.incarnation_id);
	if (rows.length > 1) refusal("EVIDENCE_MISSING", "ambiguous audit");
	const audit = rows[0];
	const journal = {
		...mutationJournal(context, input),
		resultingSharingRevision: String(replaySharingRevision),
		incarnationId: liveOwnerRow.incarnation_id,
	};
	if (!audit) {
		// Only a same-owner transfer writes a receipt without an audit event. The
		// opening command pins must cover this exact actor and destination on lookup.
		if (typeof source === "object" && source.kind !== "transferOwnership")
			refusal("EVIDENCE_MISSING", "missing audit");
		const historicalOwner = await verifyNoopReceipt(
			context,
			tx,
			input,
			liveOwnerRow,
			liveOwnerRow.incarnation_id,
			replaySharingRevision,
		);
		if (typeof source === "object" && !sameRef(historicalOwner, source.to))
			refusal("EVIDENCE_MISSING", "missing audit");
		const participants: runtimeExports.MembershipParticipant[] = [
			{ role: "actor", subject: historicalOwner, positive: true },
			{ role: "formerOwner", subject: historicalOwner, positive: true },
			{ role: "destination", subject: historicalOwner, positive: true },
		];
		return { ...journal, operation: "transferOwnership", participants, sameOwnerNoop: true };
	}
	if (!eventId) refusal("EVIDENCE_MISSING", "audit event id");
	const actor = auditRef(audit.actor_type, audit.actor_id);
	const participants: runtimeExports.MembershipParticipant[] = [
		{ role: "actor", subject: actor, positive: true },
	];
	let operation: string;
	let invitationId: string | undefined;
	switch (audit.action) {
		case "member.granted":
		case "member.role_changed":
			operation = audit.action === "member.granted" ? "grantRole" : "changeRole";
			participants.push({
				role: "target",
				subject: auditRef(audit.subject_type, audit.subject_id),
				positive: true,
			});
			break;
		case "member.revoked":
		case "member.left": {
			operation = audit.action === "member.left" ? "leave" : "revokeMember";
			const subject = auditRef(audit.subject_type, audit.subject_id);
			if (operation === "leave" && !sameRef(subject, actor))
				refusal("EVIDENCE_MISSING", "leave subject");
			participants.push({ role: "removedMember", subject, positive: false });
			break;
		}
		case "ownership.transferred": {
			operation = "transferOwnership";
			const destination = auditRef(audit.subject_type, audit.subject_id);
			if (
				typeof source === "object" &&
				(source.kind !== "transferOwnership" || !sameRef(destination, source.to))
			)
				refusal("EVIDENCE_MISSING", "transfer destination");
			if (typeof audit.rowid !== "number" || !Number.isSafeInteger(audit.rowid))
				refusal("EVIDENCE_MISSING", "transfer rowid");
			const prior = single(
				await tx.query(
					`SELECT subject_type, subject_id FROM ${context.auditTable}
WHERE tenant_id = ? AND resource_id = ? AND incarnation_id = ?
  AND action IN ('resource.initialized', 'ownership.transferred') AND rowid < ?
ORDER BY rowid DESC LIMIT 1`,
					[tenantId, resourceId, liveOwnerRow.incarnation_id, audit.rowid],
				),
			);
			const formerOwner = auditRef(prior?.subject_type, prior?.subject_id);
			participants.push(
				{ role: "formerOwner", subject: formerOwner, positive: true },
				{ role: "destination", subject: destination, positive: true },
			);
			break;
		}
		case "invitation.issued":
		case "invitation.consumed":
		case "invitation.revoked": {
			const stored = await invitationReceipt(context, tx, input, audit.invitation_id);
			const { row, issuer, recipient } = stored;
			invitationId = stored.invitationId;
			if (audit.action === "invitation.issued") {
				operation = "issueInvitation";
				if (!sameRef(actor, issuer)) refusal("EVIDENCE_MISSING", "invitation parties");
				participants.push(
					{ role: "issuer", subject: issuer, positive: true },
					{ role: "recipient", subject: recipient, positive: true },
				);
			} else if (audit.action === "invitation.consumed") {
				operation = "acceptInvitation";
				if (
					!sameRef(actor, recipient) ||
					!sameRef(actor, auditRef(audit.subject_type, audit.subject_id)) ||
					!sameRef(actor, auditRef(row.consumed_by_type, row.consumed_by_id))
				)
					refusal("EVIDENCE_MISSING", "invitation parties");
				participants.push(
					{ role: "acceptor", subject: actor, positive: true },
					{ role: "recipient", subject: recipient, positive: true },
					{ role: "creator", subject: issuer, positive: false },
				);
			} else {
				operation = "revokeInvitation";
				if (!sameRef(actor, auditRef(row.revoked_by_type, row.revoked_by_id)))
					refusal("EVIDENCE_MISSING", "invitation parties");
				participants.push(
					{ role: "issuer", subject: issuer, positive: false },
					{ role: "recipient", subject: recipient, positive: false },
				);
			}
			break;
		}
		default:
			refusal("EVIDENCE_MISSING", "audit action");
	}
	return {
		...journal,
		operation,
		eventId,
		participants,
		...(invitationId === undefined ? {} : { invitationId }),
	};
}

export async function verifyBoundReplay(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	input: ReadMutationIdempotencyRequest,
	replay: ReadMutationIdempotencyResult,
	source: ReplaySource,
) {
	if (!isBoundAdapter(context)) return;
	if (replay.status !== "already_applied") return verifyBoundTransaction(context, tx, "read");
	try {
		const plan = await receiptPlan(context, tx, input, replay.sharingRevision, source);
		await verifyBoundTransaction(context, tx, "replay", plan);
	} catch (error) {
		poisonScopedTransaction(tx, error);
		throw error;
	}
}

export function confirmBoundSameOwnerNoop(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
) {
	const registration = requireBoundInvocation(context);
	if (registration) bridge?.confirmSameOwnerNoop(registration.adapter, tx);
}

export function readAndClearBoundScope(target: object) {
	try {
		return bridge?.readPageScope(target);
	} finally {
		bridge?.clearPageScope(target);
	}
}

export function bindBoundAuditScope(
	page: object,
	scope: runtimeExports.MembershipScope | undefined,
	incarnationId: string | undefined,
) {
	if (!scope || !incarnationId || !bridge) refusal("EVIDENCE_MISSING", "audit scope");
	bridge.bindAuditScope(page, scope, incarnationId);
}

/** An adapter-owned initialization keeps one set of pins over every busy retry. */
export function runBoundInitialization<T>(
	context: SqliteAdapterContext,
	request: runtimeExports.MembershipLifecycleRequest,
	run: () => Promise<T>,
): Promise<T> {
	const registration = registrations.get(context);
	if (!registration?.handle.bound()) return run();
	return registration.handle.runLifecycle(request, run);
}

export async function runBoundLifecycle<Snapshot, T>(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	capture: () => Snapshot,
	request: (snapshot: Snapshot) => Promise<runtimeExports.MembershipLifecycleRequest>,
	run: (snapshot: Snapshot) => Promise<T>,
): Promise<T> {
	const registration = registrations.get(context);
	if (!registration?.handle.bound()) return run(capture());
	try {
		const attempt = attestedScopedTransaction(context.sql, tx, "immediate");
		if (attempt?.lifecycle?.context !== context) refusal("STALE_FRAME");
		attempt.lifecycle.entered = true;
		if (attempt.rollbackNonApplied) refusal("UNSUPPORTED_ROUTE", "mixedLifecycle");
		if (attempt.pending || registration.handle.invocation())
			refusal("UNSUPPORTED_ROUTE", "nestedLifecycle");
		attempt.pending++;
		try {
			// Capture synchronously after admission, with reentrant calls already blocked.
			const snapshot = capture();
			const input = await request(snapshot);
			return await registration.handle.runLifecycle(input, () => run(snapshot));
		} finally {
			attempt.pending--;
		}
	} catch (error) {
		poisonScopedTransaction(tx, error);
		throw error;
	}
}
