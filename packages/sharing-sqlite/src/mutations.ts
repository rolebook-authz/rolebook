import type {
	AdapterMutation,
	ApplyMutationRequest,
	ApplyMutationResult,
	SharingMutationResult,
} from "@rolebook/sharing";
import { missingFactFenceMessage } from "@rolebook/sharing";
import {
	validEpochMs,
	fenceSharingMutation,
	governedEffectCommand,
	governedEnrolledEffect,
	type HierarchyEnteredMutation,
	type HierarchyMutationEntry,
	type HierarchyReadRuntime,
	HierarchyUnavailableError,
	isGovernedExecutionKey,
	mutationHooksOf,
	policyFenceRefusal,
	refuseGovernedDirectMutation,
} from "@rolebook/sharing/internal/transaction-runtime";
import { assertWritableConnection } from "./connection.js";
import { governedEffectGrant, type GovernedEffectGrant } from "./governance-effect-grant.js";
import {
	admitSqliteGroupGraph,
	compareSqliteGroupLineage,
	confirmAfterGraphCorruption,
	lockSqliteGraphSubjects,
	isGraphFact,
} from "./group-graph-fence.js";
import { runEnrolledSqliteMutation } from "./hierarchy-mutations.js";
import { classifySqliteWriterTenant, flatWriterBarrier } from "./hierarchy-store.js";
import {
	assertBoundFlatGraph,
	confirmBoundSameOwnerNoop,
	isBoundAdapter,
	mutationCompletionPlan,
	requireBoundOwner,
	requireBoundInvocation,
	refuseUnsupportedBoundRoute,
	verifyBoundReplay,
	verifyBoundTransaction,
} from "./membership-bridge.js";
import { captureMutationDates } from "./mutation-dates.js";
import {
	DATABASE_NOW_MS,
	type HookedTransaction,
	withHookedImmediateRetry,
} from "./mutation-transaction.js";
import { asDate, asString, epochMilliseconds, first, subjectValues, values } from "./rows.js";
import {
	isRetryableBusyError,
	markRecoverableRollbackOutcome,
	type ParameterizedSqliteExecutor,
	type SqlRow,
	withImmediateRetry,
	withReceiptRetry,
} from "./sql.js";
import {
	appendAudit,
	bumpSharingRevision,
	currentOwner,
	deleteMember,
	insertMember,
	lockExpectedResource,
	ownerIncarnation,
	ownerRowFor,
	readIdempotency,
	recordIdempotency,
	type SqliteAdapterContext,
} from "./statements.js";

/**
 * Even a replay or an early refusal can follow a write by the entry hook. Throw the result
 * through the transaction boundary so those writes roll back before the caller receives it.
 */
class StoppedMutationError extends Error {
	constructor(readonly result: ApplyMutationResult) {
		super(`Sharing mutation stopped with status ${result.status}`);
		this.name = "StoppedMutationError";
		markRecoverableRollbackOutcome(this);
	}
}

type MutationOf<TKind extends AdapterMutation["kind"]> = Extract<
	AdapterMutation,
	{ readonly kind: TKind }
>;

/**
 * SQL expression: the database clock in epoch milliseconds. SQLite fixes `'now'` for the whole
 * statement, so one UPDATE compares every row against the same instant. `julianday()` is used
 * rather than `unixepoch('subsec')` so SQLite releases before 3.42 work too.
 */
export { DATABASE_NOW_MS };

/*
 * Each handler writes one mutation kind inside the mutation transaction, after the resource row,
 * identities, authorization facts, and invitation recipient are checked under the write lock. It
 * returns a result to stop the mutation, or `undefined` to let `applyMutation` advance the sharing
 * revision and record the idempotency key and audit event. A stopped mutation rolls back: see
 * `StoppedMutationError`.
 */

/** The owner is never an ordinary member: granting, changing, or revoking it is `last_owner`. */
async function rejectOwnerSubject(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	subject: MutationOf<"grantRole">["subject"],
): Promise<ApplyMutationResult | undefined> {
	const owner = await ownerRowFor(context, executor, input.tenantId, input.resourceId, subject);
	return owner.rows.length > 0 ? { status: "invalid", reason: "last_owner" } : undefined;
}

async function grantRole(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"grantRole">,
): Promise<ApplyMutationResult | undefined> {
	const ownerConflict = await rejectOwnerSubject(context, executor, input, mutation.subject);
	if (ownerConflict) return ownerConflict;
	const inserted = await insertMember(
		context,
		executor,
		{
			tenantId: input.tenantId,
			resourceId: input.resourceId,
			subject: mutation.subject,
			role: mutation.role,
			createdAt: input.audit.occurredAt,
			createdBy: input.actor,
			...(mutation.expiresAt === undefined ? {} : { expiresAt: mutation.expiresAt }),
		},
		"replaceExpired",
	);
	// An expired row is replaced; only a live one is a conflict.
	return inserted.rows.length === 1 ? undefined : { status: "invalid", reason: "member_exists" };
}

async function changeRole(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"changeRole">,
): Promise<ApplyMutationResult | undefined> {
	const ownerConflict = await rejectOwnerSubject(context, executor, input, mutation.subject);
	if (ownerConflict) return ownerConflict;
	const { memberTable } = context;
	// Absent keeps the stored expiry, a Date replaces it, and null clears it. An expired row is
	// changed too: that is how an expired member is reinstated.
	const expiresAt = mutation.expiresAt;
	const changed = await executor.query(
		`UPDATE ${memberTable} SET role = ?, expires_at = CASE WHEN ? THEN ? ELSE expires_at END
WHERE tenant_id = ? AND resource_id = ? AND subject_type = ? AND subject_id = ? RETURNING 1`,
		values(
			mutation.role,
			expiresAt === undefined ? 0 : 1,
			expiresAt ? epochMilliseconds(expiresAt) : null,
			input.tenantId,
			input.resourceId,
			...subjectValues(mutation.subject),
		),
	);
	return changed.rows.length === 1 ? undefined : { status: "not_found" };
}

async function revokeMember(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"revokeMember">,
): Promise<ApplyMutationResult | undefined> {
	const ownerConflict = await rejectOwnerSubject(context, executor, input, mutation.subject);
	if (ownerConflict) return ownerConflict;
	// Expired rows are deleted too, so they can be cleaned up.
	const removed = await deleteMember(
		context,
		executor,
		input.tenantId,
		input.resourceId,
		mutation.subject,
	);
	return removed.rows.length === 1 ? undefined : { status: "not_found" };
}

async function transferOwnership(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"transferOwnership">,
): Promise<ApplyMutationResult | undefined> {
	const { ownerTable } = context;
	const oldOwner = await currentOwner(context, executor, input.tenantId, input.resourceId);
	if (!oldOwner) return { status: "not_found" };
	if (oldOwner.type === mutation.to.type && oldOwner.id === mutation.to.id) {
		await recordIdempotency(context, executor, input, input.expectedSharingRevision);
		return {
			status: "already_applied",
			sharingRevision: input.expectedSharingRevision,
		};
	}
	await deleteMember(context, executor, input.tenantId, input.resourceId, mutation.to);
	const changed = await executor.query(
		`UPDATE ${ownerTable} SET subject_type = ?, subject_id = ?, created_at = ?, created_by_type = ?, created_by_id = ?
WHERE tenant_id = ? AND resource_id = ? RETURNING 1`,
		values(
			...subjectValues(mutation.to),
			epochMilliseconds(input.audit.occurredAt),
			...subjectValues(input.actor),
			input.tenantId,
			input.resourceId,
		),
	);
	if (changed.rows.length !== 1) return { status: "not_found" };
	if (mutation.formerOwnerRole) {
		await insertMember(
			context,
			executor,
			{
				tenantId: input.tenantId,
				resourceId: input.resourceId,
				subject: oldOwner,
				role: mutation.formerOwnerRole,
				createdAt: input.audit.occurredAt,
				createdBy: input.actor,
			},
			"replaceRole",
		);
	}
	return undefined;
}

async function issueInvitation(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"issueInvitation">,
): Promise<ApplyMutationResult | undefined> {
	const { invitationTable } = context;
	const invitation = mutation.invitation;
	const recipient = invitation.recipient;
	const inserted = await executor.query(
		`INSERT INTO ${invitationTable} (tenant_id, resource_id, invitation_id, recipient_subject_type, recipient_subject_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id, membership_expires_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, resource_id, invitation_id) DO NOTHING RETURNING 1`,
		values(
			input.tenantId,
			input.resourceId,
			invitation.id,
			recipient.type === "subject" ? recipient.subject.type : null,
			recipient.type === "subject" ? recipient.subject.id : null,
			recipient.type === "email" ? recipient.email : null,
			invitation.role,
			invitation.tokenDigest,
			epochMilliseconds(invitation.expiresAt),
			epochMilliseconds(invitation.createdAt),
			...subjectValues(invitation.createdBy),
			invitation.membershipExpiresAt === undefined
				? null
				: epochMilliseconds(invitation.membershipExpiresAt),
		),
	);
	return inserted.rows.length === 1
		? undefined
		: { status: "invalid", reason: "invitation_unavailable" };
}

async function consumeInvitation(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"consumeInvitation">,
): Promise<ApplyMutationResult | undefined> {
	const { options, invitationTable } = context;
	const consumedAt = epochMilliseconds(mutation.consumedAt);
	const clock = options.clock?.now();
	const recipient = mutation.recipient;
	// Expiry is compared with the database clock inside this UPDATE, after every fence has run, so
	// time spent waiting for the write lock or identity checks cannot extend a token's validity.
	const invitation = first(
		await executor.query<SqlRow>(
			`UPDATE ${invitationTable} SET consumed_at = ?, consumed_by_type = ?, consumed_by_id = ?
WHERE tenant_id = ? AND resource_id = ? AND invitation_id = ? AND token_digest = ?
  AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
  AND expires_at > COALESCE(?, ${DATABASE_NOW_MS})
  AND ((? = 'email' AND recipient_email = ?)
    OR (? = 'subject' AND recipient_subject_type = ? AND recipient_subject_id = ?))
RETURNING role, membership_expires_at`,
			values(
				consumedAt,
				...subjectValues(mutation.subject),
				input.tenantId,
				input.resourceId,
				mutation.invitationId,
				mutation.tokenDigest,
				consumedAt,
				clock === undefined ? null : epochMilliseconds(clock),
				recipient.type,
				recipient.type === "email" ? recipient.email : null,
				recipient.type,
				recipient.type === "subject" ? recipient.subject.type : null,
				recipient.type === "subject" ? recipient.subject.id : null,
			),
		),
	);
	const role = invitation && asString(invitation.role);
	if (!role) return { status: "invalid", reason: "invitation_unavailable" };
	// The membership acceptance creates carries the invitation's membership expiry. A stored value
	// that is not a valid instant is never read as a permanent membership.
	const storedExpiry = invitation.membership_expires_at;
	const membershipExpiresAt =
		storedExpiry === null || storedExpiry === undefined ? undefined : asDate(storedExpiry);
	if (storedExpiry !== null && storedExpiry !== undefined && !membershipExpiresAt)
		return { status: "invalid", reason: "invitation_unavailable" };
	const owner = await ownerRowFor(
		context,
		executor,
		input.tenantId,
		input.resourceId,
		mutation.subject,
	);
	if (owner.rows.length === 0) {
		await insertMember(
			context,
			executor,
			{
				tenantId: input.tenantId,
				resourceId: input.resourceId,
				subject: mutation.subject,
				role,
				createdAt: mutation.consumedAt,
				createdBy: input.actor,
				...(membershipExpiresAt ? { expiresAt: membershipExpiresAt } : {}),
			},
			// A live membership is left as it is: acceptance never changes a member's role.
			"replaceExpired",
		);
	}
	return undefined;
}

async function revokeInvitation(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"revokeInvitation">,
): Promise<ApplyMutationResult | undefined> {
	const { invitationTable } = context;
	const revoked = await executor.query(
		`UPDATE ${invitationTable} SET revoked_at = ?, revoked_by_type = ?, revoked_by_id = ?
WHERE tenant_id = ? AND resource_id = ? AND invitation_id = ? AND consumed_at IS NULL AND revoked_at IS NULL RETURNING 1`,
		values(
			epochMilliseconds(mutation.revokedAt),
			...subjectValues(mutation.revokedBy),
			input.tenantId,
			input.resourceId,
			mutation.invitationId,
		),
	);
	return revoked.rows.length === 1
		? undefined
		: { status: "invalid", reason: "invitation_unavailable" };
}

async function applySqlMutation(
	context: SqliteAdapterContext,
	executor: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
): Promise<ApplyMutationResult | undefined> {
	const { mutation } = input;
	switch (mutation.kind) {
		case "grantRole":
			return grantRole(context, executor, input, mutation);
		case "changeRole":
			return changeRole(context, executor, input, mutation);
		case "revokeMember":
			return revokeMember(context, executor, input, mutation);
		case "transferOwnership":
			return transferOwnership(context, executor, input, mutation);
		case "issueInvitation":
			return issueInvitation(context, executor, input, mutation);
		case "consumeInvitation":
			return consumeInvitation(context, executor, input, mutation);
		case "revokeInvitation":
			return revokeInvitation(context, executor, input, mutation);
	}
}

/**
 * Re-check every identity fact the mutation was authorized with, in this transaction: the required
 * tenant identities, any mapped workspace authorization facts, and, when an invitation is
 * consumed, its recipient binding. The write lock keeps them current until commit.
 */
async function fenceMutation(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	beforeFacts?: () => Promise<void>,
): Promise<ApplyMutationResult | undefined> {
	const { options } = context;
	const { tenantId } = input;
	const registration = requireBoundInvocation(context);
	const fenced = await fenceSharingMutation(input, {
		...(registration
			? { boundWrite: { adapter: registration.adapter, scopedTransaction: transaction } }
			: {}),
		groupSubjectTypes: context.groupSubjectTypes,
		lockEligibleSubjects: (subjects) =>
			options.lockEligibleSubjects({ executor: transaction, tenantId, ...subjects }),
		revalidateAuthorizationFacts: options.revalidateAuthorizationFacts
			? async (facts) =>
					options.revalidateAuthorizationFacts?.({ executor: transaction, tenantId, facts })
			: undefined,
		lockInvitationRecipient: async (verification) =>
			options.lockInvitationRecipient?.({ executor: transaction, verification }),
		isGraphFact,
		warnMissingFactFence: (facts) =>
			context.warnOnce(
				missingFactFenceMessage(
					"SQLite sharing adapter",
					facts,
					"@rolebook/teams ships no SQLite team fence yet; for team facts write one that rechecks team membership inside this transaction (see the @rolebook/sharing-sqlite README, Initialization, lifecycle, and invitations).",
				),
			),
		...(beforeFacts ? { beforeFacts } : {}),
	});
	// Changed facts roll back with nothing written; the sharing module authorizes again.
	if (fenced === "conflict") throw new StoppedMutationError({ status: "conflict" });
	return fenced;
}

/**
 * Advance the sharing revision by compare-and-increment (see `bumpSharingRevision`), then record
 * idempotency and audit.
 */
async function commitSqlMutation(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	boundIncarnation?: string,
): Promise<Extract<ApplyMutationResult, { status: "applied" }>> {
	const revision = await bumpSharingRevision(
		context,
		transaction,
		input.tenantId,
		input.resourceId,
		input.expectedSharingRevision,
	);
	// Handlers have already written; a lost increment must undo them, not commit them.
	if (!revision) throw new StoppedMutationError({ status: "conflict" });
	await recordIdempotency(context, transaction, input, revision);
	// The owner row is live here: every mutation requires it, and a transfer keeps its identifier.
	await appendAudit(
		context,
		transaction,
		input.audit,
		boundIncarnation ??
			(await ownerIncarnation(context, transaction, input.tenantId, input.resourceId)),
	);
	return { status: "applied", sharingRevision: revision };
}

async function invitationCreatorSubject(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
): Promise<{ readonly type: string; readonly id: string } | undefined> {
	const mutation = input.mutation;
	if (mutation.kind !== "consumeInvitation") return undefined;
	const row = first(
		await transaction.query<SqlRow>(
			`SELECT created_by_type, created_by_id, consumed_at FROM ${context.invitationTable} WHERE tenant_id = ? AND resource_id = ? AND invitation_id = ?`,
			[input.tenantId, input.resourceId, mutation.invitationId],
		),
	);
	// An already-consumed invitation does not run the effect. Its creator is historical and is
	// not a subject of this attempt.
	if (!row || row.consumed_at != null) return undefined;
	const type = asString(row.created_by_type);
	const id = asString(row.created_by_id);
	return type && id ? { type, id } : undefined;
}

async function applyMutationInTransaction(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	grant?: GovernedEffectGrant,
	hooked?: HookedTransaction,
): Promise<ApplyMutationResult> {
	await assertWritableConnection(transaction);
	// R6: the writer barrier and admission probe precede every other read of the mutation.
	await flatWriterBarrier(context, transaction, [input.tenantId]);
	await assertBoundFlatGraph(context, transaction, input.tenantId);
	const gate = await admitSqliteGroupGraph(context, transaction, input.tenantId);
	if (gate.kind !== "flat") refuseUnsupportedBoundRoute(context, "groupGraph");
	// A hooked caller's admission, before any effect; a throw rolls the transaction back.
	if (hooked) await hooked.hooks.enter(hooked.tx);
	// A stored key is answered after the current route and before lineage comparison.
	const authorized = governedEffectGrant(grant, input.mutation.kind);
	const replay = await readIdempotency(context, transaction, input);
	if (replay.status !== "missing") {
		await verifyBoundReplay(context, transaction, input, replay, input.mutation);
		throw new StoppedMutationError(
			authorized && replay.status === "already_applied" ? { status: "conflict" } : replay,
		);
	}
	if (!authorized) {
		const governed = await refuseGovernedDirectMutation(
			context.options.governanceGate,
			transaction,
			input,
			isRetryableBusyError,
		);
		if (governed) throw new StoppedMutationError(governed);
	}
	const checked = await lockExpectedResource(context, transaction, {
		tenantId: input.tenantId,
		resourceId: input.resourceId,
		expectedResourceVersion: input.expectedResourceVersion,
		// The revision column is read back as text, so compare the expected revision as text.
		expectedSharingRevision: String(input.expectedSharingRevision),
	});
	if (checked !== "ok") throw new StoppedMutationError({ status: checked });
	if (
		gate.kind === "flat" &&
		(input.requiredAuthorizationFacts ?? []).some((fact) => isGraphFact(fact))
	)
		throw new HierarchyUnavailableError("lineage_invalid");
	const invitationCreator =
		gate.kind === "nested"
			? await invitationCreatorSubject(context, transaction, input)
			: undefined;
	const lineageSubjects = invitationCreator ? [invitationCreator] : [];
	const fencePolicy = context.options.fencePolicy;
	if (fencePolicy) {
		if (!input.expectedPolicy)
			throw new StoppedMutationError({ status: "invalid", reason: "policy_unfenced" });
		const refused = policyFenceRefusal(
			await fencePolicy({
				executor: transaction,
				tenantId: input.tenantId,
				expectedPolicy: input.expectedPolicy,
			}),
		);
		if (refused) throw new StoppedMutationError(refused);
	}
	await verifyBoundTransaction(context, transaction, "write");
	const fenced = await fenceMutation(context, transaction, input, async () => {
		if (gate.kind !== "nested") return;
		await lockSqliteGraphSubjects(context, transaction, gate, {
			tenantId: input.tenantId,
			actor: input.actor,
			subjects: lineageSubjects,
		});
	});
	if (fenced) throw new StoppedMutationError(fenced);
	if (gate.kind === "nested") {
		const lineage = await compareSqliteGroupLineage(context, transaction, gate, {
			tenantId: input.tenantId,
			actor: input.actor,
			subjects: lineageSubjects,
			facts: input.requiredAuthorizationFacts ?? [],
			directoryLock: "none",
		});
		if (lineage === "conflict") throw new StoppedMutationError({ status: "conflict" });
	}
	// A bound handler must not write (even a receipt) before its owner evidence is known.
	const boundOwner = isBoundAdapter(context)
		? await requireBoundOwner(context, transaction, input.tenantId, input.resourceId)
		: undefined;
	const stopped = await applySqlMutation(context, transaction, input);
	if (stopped && stopped.status !== "already_applied") throw new StoppedMutationError(stopped);
	// A same-owner transfer commits only its receipt, with no revision increment or event.
	if (stopped) confirmBoundSameOwnerNoop(context, transaction);
	const outcome =
		stopped ?? (await commitSqlMutation(context, transaction, input, boundOwner?.incarnationId));
	if (hooked) await hooked.hooks.beforeCommit(hooked.tx, String(outcome.sharingRevision));
	if (boundOwner)
		await verifyBoundTransaction(
			context,
			transaction,
			"completion",
			await mutationCompletionPlan(context, transaction, input, boundOwner, outcome),
		);
	await sealMutationExpiries(context, transaction, input.reliedAuthorityExpiries);
	return outcome;
}

async function sealMutationExpiries(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	expiries: ApplyMutationRequest["reliedAuthorityExpiries"],
): Promise<void> {
	if (expiries?.length) {
		let deadline = Infinity;
		for (const at of expiries) {
			if (!validEpochMs(at)) throw new StoppedMutationError({ status: "conflict" });
			deadline = Math.min(deadline, at);
		}
		const row = first(
			await transaction.query<SqlRow>(`SELECT (COALESCE(?, ${DATABASE_NOW_MS}) < ?) AS live`, [
				context.options.clock?.now().getTime() ?? null,
				deadline,
			]),
		);
		if (row?.live !== 1 && row?.live !== 1n) throw new StoppedMutationError({ status: "conflict" });
	}
}

const FLAT_MUTATION: HierarchyEnteredMutation = Object.freeze({ kind: "flat" });

/**
 * W3 sentinel (see the PostgreSQL twin): one BEGIN IMMEDIATE transaction runs the profile check +
 * writer barrier B + admission probe before any generic gate. Proved flat ⇒ the routing token; an
 * enrolled tenant runs the owning enrolled writer (`runEnrolledSqliteMutation`) in this transaction
 * when the internal hierarchy binding is configured, otherwise its typed refusal (`enrolled`). Busy
 * exhaustion is the closed `serialization_conflict`, never a flat fallback.
 */
export async function enteredMutation(
	context: SqliteAdapterContext,
	input: Parameters<HierarchyMutationEntry["mutate"]>[0],
): Promise<HierarchyEnteredMutation> {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context, "enteredMutation");
	return routeMutation(context, input);
}

/** Bound calls share the rollback-only routing probe, never the enrolled writer. */
export async function routeMutation(
	context: SqliteAdapterContext,
	input: Parameters<HierarchyMutationEntry["mutate"]>[0],
): Promise<HierarchyEnteredMutation> {
	const bound = requireBoundInvocation(context);
	const route = async (
		transaction: ParameterizedSqliteExecutor,
		hooked?: HookedTransaction,
	): Promise<HierarchyEnteredMutation> => {
		await assertWritableConnection(transaction);
		const route = await classifySqliteWriterTenant(context, transaction, input.tenantId);
		if (bound) {
			if (route.kind !== "flat") refuseUnsupportedBoundRoute(context, "enrolled");
			await assertBoundFlatGraph(context, transaction, input.tenantId);
		}
		// Proved flat: the routing answer needs nothing this transaction wrote. Roll it back so
		// a barrier row first inserted here does not outlive a mutation that is then refused
		// (an actor who is not a tenant member). The writer takes its own barrier later.
		if (route.kind === "flat") throw new RouteOutcome(FLAT_MUTATION);
		// Enrolled: the owning writer in THIS transaction; non-applied answers roll back.
		const result = await runEnrolledSqliteMutation(
			context,
			transaction,
			route,
			input,
			undefined,
			hooked,
		);
		if (!result.ok) throw new EnrolledOutcome(result);
		return Object.freeze({ kind: "enrolled", result });
	};
	try {
		const entered = await (input.hooks
			? withHookedImmediateRetry(context, input.hooks, (transaction, hooked) =>
					route(transaction, hooked),
				)
			: withImmediateRetry(
					context.sql,
					(transaction) => route(transaction),
					context.options.busyRetry,
				));
		if (
			entered.kind === "enrolled" &&
			entered.result.ok &&
			entered.result.code === "APPLIED" &&
			input.command.kind === "issueInvitation"
		)
			warnFreshEmailIssue(context, input.command.recipient.type);
		return entered;
	} catch (error) {
		if (error instanceof EnrolledOutcome)
			return Object.freeze({ kind: "enrolled", result: error.result });
		const routed = routeOutcome(error);
		if (routed !== undefined) return routed;
		await confirmAfterGraphCorruption(context.options, error);
		if (isRetryableBusyError(error))
			throw new HierarchyUnavailableError("serialization_conflict", { cause: error });
		throw error;
	}
}

/**
 * The routing answer carried by a thrown outcome. An executor must roll back and rethrow; one that
 * wraps the callback's error instead still carries it as a `cause`, so the chain is followed (at
 * most eight levels, so a cyclic chain ends). Any other error is not a routing answer.
 *
 * A wrapper cannot tell this function whether its rollback succeeded. That is safe: this
 * transaction wrote only the idempotent barrier row, and the flat writer re-takes the barrier and
 * re-proves the route in its own transaction, so a failed rollback at worst leaves that row, as
 * before this change. An executor that cannot roll back must not report the callback's error as
 * its cause. Exported for tests only (this module is not a package entry point).
 */
export function routeOutcome(error: unknown): HierarchyEnteredMutation | undefined {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		if (current instanceof RouteOutcome) return current.route;
		current = current.cause;
	}
	return undefined;
}

/** A routing answer, thrown to roll the routing-only transaction back. Exported for tests only. */
export class RouteOutcome extends Error {
	constructor(readonly route: HierarchyEnteredMutation) {
		super("Routing transaction rolled back");
		this.name = "RouteOutcome";
		markRecoverableRollbackOutcome(this);
	}
}

/** A non-applied enrolled answer, thrown to roll the writer transaction back. */
class EnrolledOutcome extends Error {
	constructor(readonly result: SharingMutationResult) {
		super("Enrolled mutation rolled back");
		this.name = "EnrolledOutcome";
		markRecoverableRollbackOutcome(this);
	}
}

/** The ordinary handlers + commit for the enrolled writer (see the PostgreSQL twin). */
export async function applyEnrolledSqlMutation(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	/** Effects on already-held rows that must precede J (the A membership revision). */
	beforeJ: () => Promise<void>,
): Promise<ApplyMutationResult> {
	try {
		const stopped = await applySqlMutation(context, transaction, input);
		if (stopped) return stopped;
		await beforeJ();
		return await commitSqlMutation(context, transaction, input);
	} catch (error) {
		if (error instanceof StoppedMutationError) return error.result;
		throw error;
	}
}

/**
 * Versioned same-key replay. B, then graph admission or proved absence, then the idempotency
 * row. The stored success does not require a new fact set; a missing key returns `missing`.
 */
export async function readGatedIdempotency(
	context: SqliteAdapterContext,
	input: Parameters<typeof readIdempotency>[2],
): Promise<Awaited<ReturnType<typeof readIdempotency>>> {
	const bound = requireBoundInvocation(context) !== undefined;
	try {
		return await withReceiptRetry(
			context.sql,
			"immediate",
			async (transaction) => {
				await assertWritableConnection(transaction);
				await flatWriterBarrier(context, transaction, [input.tenantId]);
				await assertBoundFlatGraph(context, transaction, input.tenantId);
				const gate = await admitSqliteGroupGraph(context, transaction, input.tenantId);
				if (gate.kind !== "flat") refuseUnsupportedBoundRoute(context, "groupGraph");
				const replay = await readIdempotency(context, transaction, input);
				await verifyBoundReplay(context, transaction, input, replay, "probe");
				return replay;
			},
			context.options.busyRetry,
			bound,
		);
	} catch (error) {
		await confirmAfterGraphCorruption(context.options, error);
		throw error;
	}
}

async function applyEnrolledSqliteGovernedEffect(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	route: Extract<Awaited<ReturnType<typeof classifySqliteWriterTenant>>, { kind: "enrolled" }>,
	input: ApplyMutationRequest,
	grant: GovernedEffectGrant,
	hierarchy: HierarchyReadRuntime | undefined,
): Promise<ApplyMutationResult> {
	if (!hierarchy) throw new HierarchyUnavailableError("enrolled");
	const effect = governedEnrolledEffect(input);
	await runEnrolledSqliteMutation(
		context,
		transaction,
		route,
		{
			tenantId: input.tenantId,
			actor: input.actor,
			resourceId: input.resourceId,
			command: governedEffectCommand(context.descriptor.resourceType, input),
			hierarchy,
			run: effect.run,
		},
		grant,
	);
	return effect.result();
}

export async function applySqliteGovernedEffect(
	context: SqliteAdapterContext,
	transaction: ParameterizedSqliteExecutor,
	input: ApplyMutationRequest,
	grant: GovernedEffectGrant,
	hierarchy?: HierarchyReadRuntime,
): Promise<ApplyMutationResult> {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context, "applySqliteGovernedEffect");
	if (!governedEffectGrant(grant, input.mutation.kind))
		throw new TypeError("Governed effect grant does not match the command");
	try {
		const route = await classifySqliteWriterTenant(context, transaction, input.tenantId);
		if (route.kind === "enrolled")
			return await applyEnrolledSqliteGovernedEffect(
				context,
				transaction,
				route,
				input,
				grant,
				hierarchy,
			);
		return await applyMutationInTransaction(context, transaction, input, grant);
	} catch (error) {
		if (error instanceof StoppedMutationError) return error.result;
		throw error;
	}
}

/**
 * The missing verified-email fence diagnostic, word for word `@rolebook/sharing`'s
 * `missingEmailInvitationFenceMessage`. Spelled locally on purpose: the declared peer range
 * is `^1.0.0`, and Sharing 1.0.0 predates that export, so a static import of it would fail
 * to link for a consumer still on the released peer.
 */
function missingEmailInvitationFenceMessage(adapter: string): string {
	return `${adapter}: an email invitation was issued but lockInvitationRecipient is not configured on this adapter. Configure the adapter that accepts invitations with a verified-email recipient fence. Use requireCapabilities: ["emailInvitations"] there to check the configuration at startup.`;
}

/**
 * Diagnose a genuinely applied fresh email issue once per adapter instance when no
 * verified-email recipient fence is configured. The options object is the caller's, so the
 * callback is looked up when the issue applies, exactly as the fence looks it up at acceptance.
 */
function warnFreshEmailIssue(context: SqliteAdapterContext, recipientType: string): void {
	if (recipientType !== "email") return;
	if (typeof context.options.lockInvitationRecipient === "function") return;
	context.warnEmailInvitationOnce(missingEmailInvitationFenceMessage("SQLite sharing adapter"));
}

export async function applyMutation(
	context: SqliteAdapterContext,
	request: ApplyMutationRequest,
): Promise<ApplyMutationResult> {
	requireBoundInvocation(context);
	const input = captureMutationDates(request);
	if (isGovernedExecutionKey(input.idempotencyKey) || isGovernedExecutionKey(input.audit.id))
		return { status: "not_found" };
	const { options, sql } = context;
	// Hooks are bound to the caller's own request object, never to the copy.
	const hooks = mutationHooksOf(request);
	try {
		const result = await (hooks
			? withHookedImmediateRetry(context, hooks, (transaction, hooked) =>
					applyMutationInTransaction(context, transaction, input, undefined, hooked),
				)
			: withImmediateRetry(
					sql,
					(transaction) => applyMutationInTransaction(context, transaction, input),
					options.busyRetry,
				));
		if (result.status === "applied" && input.mutation.kind === "issueInvitation")
			warnFreshEmailIssue(context, input.mutation.invitation.recipient.type);
		return result;
	} catch (error) {
		// Thrown inside the transaction so it rolls back, then reported as the ordinary result.
		if (error instanceof StoppedMutationError) return error.result;
		await confirmAfterGraphCorruption(context.options, error);
		throw error;
	}
}
