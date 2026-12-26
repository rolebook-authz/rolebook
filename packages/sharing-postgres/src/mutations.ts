import type { ResourceRef } from "@rolebook/core";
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
import { StoppedMutationError } from "./errors.js";
import { governedEffectGrant, type GovernedEffectGrant } from "./governance-effect-grant.js";
import {
	admitPostgresGroupGraph,
	comparePostgresGroupLineage,
	confirmAfterGraphCorruption,
	isGraphFact,
	lockPostgresGraphMembership,
	lockPostgresGraphSubjects,
} from "./group-graph-fence.js";
import { runEnrolledPostgresMutation } from "./hierarchy-mutations.js";
import { postgresHierarchyReadConfiguration } from "./hierarchy-reads.js";
import { storageInheriting } from "./inherited-flat-refusal.js";
import {
	boundAdapter,
	requireBoundInvocation,
	requireBoundTransaction,
	refuseUnsupportedBoundRoute,
	withBoundSerializableRetry,
	verifyBoundReplay,
	verifyBoundTransaction,
	confirmBoundSameOwnerNoop,
	mutationCompletionPlan,
	requireBoundOwnerIncarnation,
	writeOwnerIncarnation,
	refuse,
} from "./membership-bridge.js";
import { captureMutationDates } from "./mutation-dates.js";
import { type HookedTransaction, withHookedSerializableRetry } from "./mutation-transaction.js";
import {
	asString,
	exactInstantSql,
	first,
	optionalDateFrom,
	subjectValues,
	values,
} from "./rows.js";
import {
	isRetryableSerializationError,
	type ParameterizedSqlExecutor,
	safeInstanceOf,
	type SqlRow,
	withSerializableRetry,
} from "./sql.js";
import { assertBoundGraphAbsent } from "./statements.js";
import {
	appendAudit,
	bumpSharingRevision,
	deleteMember,
	expiryClock,
	expiryNowSql,
	classifyBeforeClosedKey,
	classifyWriterTenant,
	flatWriterBarrier,
	insertMember,
	lockExpectedResource,
	lockOwner,
	ownerRowFor,
	type PostgresAdapterContext,
	readIdempotency,
	recordIdempotency,
	validPostgresId,
	validResourceKey,
} from "./statements.js";

type MutationOf<TKind extends AdapterMutation["kind"]> = Extract<
	AdapterMutation,
	{ readonly kind: TKind }
>;

/*
 * Each handler writes one mutation kind inside the mutation transaction, after the resource row,
 * identities, authorization facts, and invitation recipient are locked and checked. It returns a
 * result to stop the mutation, or `undefined` to let `applyMutation` advance the sharing revision
 * and record the idempotency key and audit event. A stopped mutation rolls back: see
 * `StoppedMutationError`.
 */

async function rejectOwnerSubject(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	subject: MutationOf<"grantRole">["subject"],
): Promise<ApplyMutationResult | undefined> {
	const owner = await ownerRowFor(context, executor, input.tenantId, input.resourceId, subject);
	return owner.rowCount > 0 ? { status: "invalid", reason: "last_owner" } : undefined;
}

async function grantRole(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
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
			expiresAt: mutation.expiresAt ?? null,
		},
		"replaceExpired",
	);
	// A live row conflicts; an expired one grants nothing and was replaced.
	return inserted.rowCount === 1 ? undefined : { status: "invalid", reason: "member_exists" };
}

async function changeRole(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"changeRole">,
): Promise<ApplyMutationResult | undefined> {
	const ownerConflict = await rejectOwnerSubject(context, executor, input, mutation.subject);
	if (ownerConflict) return ownerConflict;
	const { memberTable } = context;
	// An expired row is changed too: that is how an expired member is reinstated. An absent
	// expiry keeps the stored one, a date replaces it, and `null` makes the membership permanent.
	const changed = await executor.query(
		`UPDATE ${memberTable} SET role = $5, expires_at = CASE WHEN $6::boolean THEN $7::timestamptz ELSE expires_at END
WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
		values(
			input.tenantId,
			input.resourceId,
			...subjectValues(mutation.subject),
			mutation.role,
			mutation.expiresAt !== undefined,
			mutation.expiresAt ?? null,
		),
	);
	return changed.rowCount === 1 ? undefined : { status: "not_found" };
}

async function revokeMember(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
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
	return removed.rowCount === 1 ? undefined : { status: "not_found" };
}

async function transferOwnership(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"transferOwnership">,
	lockedOwner?: ResourceRef,
): Promise<ApplyMutationResult | undefined> {
	const { ownerTable } = context;
	const oldOwner =
		lockedOwner ?? (await lockOwner(context, executor, input.tenantId, input.resourceId));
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
		`UPDATE ${ownerTable} SET subject_type = $3, subject_id = $4, created_at = $5, created_by_type = $6, created_by_id = $7
WHERE tenant_id = $1 AND resource_id = $2`,
		values(
			input.tenantId,
			input.resourceId,
			...subjectValues(mutation.to),
			input.audit.occurredAt,
			...subjectValues(input.actor),
		),
	);
	if (changed.rowCount !== 1) return { status: "not_found" };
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
				expiresAt: null,
			},
			"replaceRole",
		);
	}
	return undefined;
}

async function issueInvitation(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"issueInvitation">,
): Promise<ApplyMutationResult | undefined> {
	const { invitationTable } = context;
	const invitation = mutation.invitation;
	const recipient = invitation.recipient;
	const inserted = await executor.query(
		`INSERT INTO ${invitationTable} (tenant_id, resource_id, invitation_id, recipient_subject_type, recipient_subject_id, recipient_email, role, token_digest, expires_at, created_at, created_by_type, created_by_id, membership_expires_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (tenant_id, resource_id, invitation_id) DO NOTHING`,
		values(
			input.tenantId,
			input.resourceId,
			invitation.id,
			recipient.type === "subject" ? recipient.subject.type : null,
			recipient.type === "subject" ? recipient.subject.id : null,
			recipient.type === "email" ? recipient.email : null,
			invitation.role,
			invitation.tokenDigest,
			invitation.expiresAt,
			invitation.createdAt,
			...subjectValues(invitation.createdBy),
			invitation.membershipExpiresAt ?? null,
		),
	);
	return inserted.rowCount === 1
		? undefined
		: { status: "invalid", reason: "invitation_unavailable" };
}

async function consumeInvitation(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"consumeInvitation">,
): Promise<ApplyMutationResult | undefined> {
	const { invitationTable } = context;
	const invitation = first(
		await executor.query<SqlRow>(
			`UPDATE ${invitationTable} SET consumed_at = $5, consumed_by_type = $6, consumed_by_id = $7
WHERE tenant_id = $1 AND resource_id = $2 AND invitation_id = $3 AND token_digest = $4
  AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $5
  AND expires_at > ${expiryNowSql("$11")}
  AND (($10::text = 'email' AND recipient_email = $8)
    OR ($10::text = 'subject' AND recipient_subject_type = $8 AND recipient_subject_id = $9))
RETURNING role, membership_expires_at,
  ${exactInstantSql("membership_expires_at")} AS membership_expires_exact`,
			values(
				input.tenantId,
				input.resourceId,
				mutation.invitationId,
				mutation.tokenDigest,
				mutation.consumedAt,
				...subjectValues(mutation.subject),
				mutation.recipient.type === "email"
					? mutation.recipient.email
					: mutation.recipient.subject.type,
				mutation.recipient.type === "email" ? null : mutation.recipient.subject.id,
				mutation.recipient.type,
				expiryClock(context),
			),
		),
	);
	const role = invitation && asString(invitation.role);
	// postgres.js reads a year below 100 as another year, so the text decides in years 0001 to 9999.
	// Outside them it is NULL and the column decides: a valid `Date` is kept, `infinity` fails closed.
	const membershipExpiry =
		invitation &&
		optionalDateFrom(invitation.membership_expires_exact ?? invitation.membership_expires_at);
	if (!role || !membershipExpiry) return { status: "invalid", reason: "invitation_unavailable" };
	const owner = await ownerRowFor(
		context,
		executor,
		input.tenantId,
		input.resourceId,
		mutation.subject,
	);
	if (owner.rowCount === 0) {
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
				expiresAt: membershipExpiry.present ? membershipExpiry.at : null,
			},
			// Acceptance never changes a live member's role or expiry, but replaces an expired one.
			"replaceExpired",
		);
	}
	return undefined;
}

async function revokeInvitation(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	mutation: MutationOf<"revokeInvitation">,
): Promise<ApplyMutationResult | undefined> {
	const { invitationTable } = context;
	const revoked = await executor.query(
		`UPDATE ${invitationTable} SET revoked_at = $4, revoked_by_type = $5, revoked_by_id = $6
WHERE tenant_id = $1 AND resource_id = $2 AND invitation_id = $3 AND consumed_at IS NULL AND revoked_at IS NULL`,
		values(
			input.tenantId,
			input.resourceId,
			mutation.invitationId,
			mutation.revokedAt,
			...subjectValues(mutation.revokedBy),
		),
	);
	return revoked.rowCount === 1
		? undefined
		: { status: "invalid", reason: "invitation_unavailable" };
}

/** Complete the rank-one prefix under the resource lock before the membership fence. */
async function lockBoundChildren(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	{ tenantId, resourceId, mutation }: ApplyMutationRequest,
): Promise<ResourceRef> {
	const owner = await lockOwner(context, tx, tenantId, resourceId);
	if (!owner) refuse("EVIDENCE_MISSING");
	const target =
		mutation.kind === "transferOwnership"
			? mutation.to
			: "subject" in mutation
				? mutation.subject
				: undefined;
	if (target) {
		const former =
			mutation.kind === "transferOwnership" && mutation.formerOwnerRole ? owner : target;
		await tx.query(
			`SELECT 1 FROM ${context.memberTable} WHERE tenant_id = $1 AND resource_id = $2
AND (subject_type, subject_id) IN (($3, $4), ($5, $6))
ORDER BY subject_type COLLATE "C", subject_id COLLATE "C" FOR UPDATE`,
			[tenantId, resourceId, ...subjectValues(target), ...subjectValues(former)],
		);
	}
	const invitationId =
		mutation.kind === "issueInvitation"
			? mutation.invitation.id
			: "invitationId" in mutation
				? mutation.invitationId
				: undefined;
	if (invitationId !== undefined)
		await tx.query(
			`SELECT 1 FROM ${context.invitationTable}
WHERE tenant_id = $1 AND resource_id = $2 AND invitation_id = $3 FOR UPDATE`,
			[tenantId, resourceId, invitationId],
		);
	return owner;
}

async function applySqlMutation(
	context: PostgresAdapterContext,
	executor: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	lockedOwner?: ResourceRef,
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
			return transferOwnership(context, executor, input, mutation, lockedOwner);
		case "issueInvitation":
			return issueInvitation(context, executor, input, mutation);
		case "consumeInvitation":
			return consumeInvitation(context, executor, input, mutation);
		case "revokeInvitation":
			return revokeInvitation(context, executor, input, mutation);
	}
}

/**
 * Lock and compare every identity fact the mutation was authorized with, in this transaction:
 * the required tenant identities, any mapped workspace authorization facts, and, when an
 * invitation is consumed, its recipient binding.
 */
async function fenceMutation(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	beforeFacts?: () => Promise<void>,
): Promise<ApplyMutationResult | undefined> {
	const { options } = context;
	const { tenantId } = input;
	const adapter = boundAdapter(context);
	// An individual-account invitation can target only an existing, enabled user. Add the
	// recipient to the same ordered lock pass as the actor. Other identity models may invite
	// prospective members and keep their existing behavior.
	if (context.accountTable && input.mutation.kind === "issueInvitation") {
		const { recipient } = input.mutation.invitation;
		if (recipient.type !== "subject" || recipient.subject.type !== "user")
			return { status: "invalid", reason: "identity_ineligible" };
		input = {
			...input,
			requiredEligibleSubjects: [...input.requiredEligibleSubjects, recipient.subject],
		};
	}
	const fenced = await fenceSharingMutation(input, {
		...(adapter ? { boundWrite: { adapter, scopedTransaction: transaction } } : {}),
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
					"PostgreSQL sharing adapter",
					facts,
					"For team facts use createPostgresTeamFences() from @rolebook/teams/sql.",
				),
			),
		...(beforeFacts ? { beforeFacts } : {}),
	});
	// Changed facts roll back with nothing written; the sharing module authorizes again.
	if (fenced === "conflict") throw new StoppedMutationError({ status: "conflict" });
	return fenced;
}

/** Advance the sharing revision by compare-and-swap, then record idempotency and audit. */
async function commitSqlMutation(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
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
	// The handler has already written: a failed compare-and-swap, including one against a
	// re-created row that has no owner yet, must not commit that write.
	if (!revision) throw new StoppedMutationError({ status: "conflict" });
	await recordIdempotency(context, transaction, input, revision);
	await appendAudit(context, transaction, input.audit, {
		incarnationId:
			boundIncarnation ??
			(await writeOwnerIncarnation(context, transaction, input.tenantId, input.resourceId)),
	});
	return { status: "applied", sharingRevision: revision };
}

async function invitationCreatorSubject(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
): Promise<{ readonly type: string; readonly id: string } | undefined> {
	const mutation = input.mutation;
	if (mutation.kind !== "consumeInvitation") return undefined;
	const row = first(
		await transaction.query<SqlRow>(
			`SELECT created_by_type, created_by_id, consumed_at FROM ${context.invitationTable}
WHERE tenant_id = $1 AND resource_id = $2 AND invitation_id = $3 FOR SHARE`,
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

export async function applyMutationInTransaction(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	grant?: GovernedEffectGrant,
	hooked?: HookedTransaction,
): Promise<ApplyMutationResult> {
	requireBoundInvocation(context);
	requireBoundTransaction(context, transaction);
	// R6: the writer barrier and admission probe precede every other snapshot-taking statement.
	await flatWriterBarrier(context, transaction, [input.tenantId]);
	// Gg share and graph state before the resource lock. Registry and membership stay at E.
	await assertBoundGraphAbsent(context, transaction, input.tenantId);
	const gate = await admitPostgresGroupGraph(context, transaction, input.tenantId);
	if (gate.kind !== "flat") refuseUnsupportedBoundRoute(context);
	// A hooked caller's admission, before any effect; a throw rolls the transaction back.
	if (hooked) await hooked.hooks.enter(hooked.tx);
	// Admission may have written application rows. Return its outcome only after rollback.
	const nonApplied = (result: ApplyMutationResult) => {
		if (hooked || boundAdapter(context)) throw new StoppedMutationError(result);
		return result;
	};
	// A stored key is answered after the current route and before lineage comparison. The effect
	// will not run, so it does not need a fresh fact set. A missing key continues.
	const authorized = governedEffectGrant(grant, input.mutation.kind);
	const replay = await readIdempotency(context, transaction, input);
	await verifyBoundReplay(context, transaction, input, replay, input.mutation);
	if (replay.status !== "missing") {
		return nonApplied(
			authorized && replay.status === "already_applied" ? { status: "conflict" } : replay,
		);
	}
	if (!authorized) {
		const governed = await refuseGovernedDirectMutation(
			context.options.governanceGate,
			transaction,
			input,
			isRetryableSerializationError,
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
	if (checked !== "ok") return nonApplied({ status: checked });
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
		if (!input.expectedPolicy) return nonApplied({ status: "invalid", reason: "policy_unfenced" });
		const refused = policyFenceRefusal(
			await fencePolicy({
				executor: transaction,
				tenantId: input.tenantId,
				expectedPolicy: input.expectedPolicy,
			}),
		);
		if (refused) return nonApplied(refused);
	}
	const owner = boundAdapter(context)
		? await lockBoundChildren(context, transaction, input)
		: undefined;
	await verifyBoundTransaction(context, transaction, "write");
	const fenced = await fenceMutation(context, transaction, input, async () => {
		if (gate.kind !== "nested") return;
		await lockPostgresGraphSubjects(context, transaction, gate, {
			tenantId: input.tenantId,
			actor: input.actor,
			subjects: lineageSubjects,
		});
	});
	if (fenced) return nonApplied(fenced);
	if (gate.kind === "nested") {
		const lineage = await comparePostgresGroupLineage(context, transaction, gate, {
			tenantId: input.tenantId,
			actor: input.actor,
			subjects: lineageSubjects,
			facts: input.requiredAuthorizationFacts ?? [],
			directoryLock: "none",
		});
		if (lineage === "conflict") throw new StoppedMutationError({ status: "conflict" });
	}
	const boundIncarnation = boundAdapter(context)
		? await requireBoundOwnerIncarnation(context, transaction, input.tenantId, input.resourceId)
		: undefined;
	const stopped = await applySqlMutation(context, transaction, input, owner);
	if (stopped && stopped.status !== "already_applied") throw new StoppedMutationError(stopped);
	// A same-owner transfer writes a new receipt without advancing the revision.
	if (stopped) confirmBoundSameOwnerNoop(context, transaction);
	const outcome =
		stopped ?? (await commitSqlMutation(context, transaction, input, boundIncarnation));
	if (hooked) await hooked.hooks.beforeCommit(hooked.tx, String(outcome.sharingRevision));
	if (boundIncarnation && owner)
		await verifyBoundTransaction(
			context,
			transaction,
			"completion",
			await mutationCompletionPlan(context, transaction, input, owner, boundIncarnation, outcome),
		);
	if (!stopped || boundIncarnation)
		await sealMutationExpiries(
			context,
			transaction,
			input.reliedAuthorityExpiries,
			input.mutation.kind === "issueInvitation" && context.accountTable
				? { tenantId: input.tenantId, recipient: input.mutation.invitation.recipient }
				: undefined,
		);
	return outcome;
}

export async function sealMutationExpiries(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	expiries: readonly number[] | undefined,
	invitation?: {
		tenantId: string;
		recipient: MutationOf<"issueInvitation">["invitation"]["recipient"];
	},
): Promise<void> {
	let deadline = Infinity;
	for (const at of expiries ?? []) {
		if (!validEpochMs(at)) throw new StoppedMutationError({ status: "conflict" });
		deadline = Math.min(deadline, at);
	}
	if (invitation) {
		// The recipient is still locked. Judge its full-precision expiry in the same
		// final statement as the issuer's deadline, after the effect and hooks.
		const { tenantId, recipient } = invitation;
		if (!context.accountTable || recipient.type !== "subject")
			throw new StoppedMutationError({ status: "conflict" });
		const result = await transaction.query(
			`SELECT (eligible AND (expires_at IS NULL OR expires_at > clock_timestamp())
 AND ($4::timestamptz IS NULL OR $4::timestamptz > clock_timestamp())) AS recipient_live
 FROM ${context.accountTable} WHERE tenant_id = $1 AND subject_type = $2 AND id = $3`,
			[
				tenantId,
				recipient.subject.type,
				recipient.subject.id,
				deadline === Infinity ? null : new Date(deadline),
			],
		);
		if (result.rows.length !== 1 || result.rows[0]?.recipient_live !== true)
			throw new StoppedMutationError({ status: "conflict" });
	} else if (deadline !== Infinity) {
		const row = first(
			await transaction.query<SqlRow>(`SELECT (${expiryNowSql("$1")} < $2::timestamptz) AS live`, [
				expiryClock(context),
				new Date(deadline),
			]),
		);
		if (row?.live !== true) throw new StoppedMutationError({ status: "conflict" });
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
 * its cause.
 */
function routeOutcome(error: unknown): HierarchyEnteredMutation | undefined {
	let current: unknown = error;
	// A link whose prototype or `cause` throws ends the chain; the caller keeps its own error.
	try {
		for (let depth = 0; depth < 8 && safeInstanceOf(current, Error); depth += 1) {
			const route = routeOutcomes.get(current);
			if (route !== undefined) return route;
			current = current.cause;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

// Outcomes are recognised by identity, so a caller's thrown value is never asked for its class.
const routeOutcomes = new WeakMap<object, HierarchyEnteredMutation>();
const enrolledOutcomes = new WeakMap<object, SharingMutationResult>();

/** A routing answer, thrown to roll the routing-only transaction back. */
class RouteOutcome extends Error {
	constructor(readonly route: HierarchyEnteredMutation) {
		super("Routing transaction rolled back");
		this.name = "RouteOutcome";
		routeOutcomes.set(this, route);
	}
}

/** A non-applied enrolled answer, thrown to roll the writer transaction back. */
class EnrolledOutcome extends Error {
	constructor(readonly result: SharingMutationResult) {
		super("Enrolled mutation rolled back");
		this.name = "EnrolledOutcome";
		enrolledOutcomes.set(this, result);
	}
}

/**
 * The ordinary SQL handlers + commit (revision CAS, idempotency, audit) for an enrolled writer that
 * already took its own prefix, E/I fences and P locks. A stopped handler is RETURNED (the enrolled
 * sentinel then rolls the whole transaction back).
 */
export async function applyEnrolledSqlMutation(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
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
		if (safeInstanceOf(error, StoppedMutationError)) return error.result;
		throw error;
	}
}

const FLAT_MUTATION: HierarchyEnteredMutation = Object.freeze({ kind: "flat" });
const CLOSED_MUTATION: HierarchyEnteredMutation = Object.freeze({ kind: "closed" });

/**
 * W3 sentinel (`HierarchyMutationEntry`): the raw-actor preflight Sharing enters before any generic
 * gate. One SERIALIZABLE transaction runs the profile binding + writer barrier B S + admission probe
 * and commits nothing: a routing answer (proved flat, or closed after classification) rolls it back,
 * so a barrier row first inserted here never outlives a refused mutation. Proved flat ⇒ the routing token; an enrolled
 * tenant runs the owning enrolled writer (`runEnrolledPostgresMutation`) in THIS transaction when
 * the adapter carries the internal hierarchy read/writer binding, otherwise it (like a sticky mark,
 * profile fault, …) throws its typed `HierarchyUnavailableError` (`enrolled`). An unaddressable
 * RESOURCE id still classifies the tenant through B/A; only after the tenant is PROVED flat does the
 * generic route answer it with its ordinary not-found. A statically impossible TENANT id closes
 * before SQL (`closed`: uniform refusal, no proof, no generic route).
 */
export async function enteredMutation(
	context: PostgresAdapterContext,
	input: Parameters<HierarchyMutationEntry["mutate"]>[0],
): Promise<HierarchyEnteredMutation> {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context);
	// Only a statically impossible TENANT closes before SQL (no proof, no generic route). A malformed
	// resource id still classifies the tenant through B/A: enrolled refuses, proved flat keeps the
	// generic route's ordinary not-found.
	if (!validPostgresId(input.tenantId, context.tenantSqlType)) return CLOSED_MUTATION;
	// On a publicly enabled adapter a resource key the column cannot hold is the command's closed
	// outcome (as the decision reads answer it), decided after the tenant is classified: a flat
	// tenant of storage claimed as inheriting refuses by type first, as for any well-formed key.
	const closedKey =
		!validResourceKey(context, input.tenantId, input.resourceId) &&
		postgresHierarchyReadConfiguration(context)?.inheritance !== undefined;
	// Storage that is not claimed as inheriting keeps the earlier shortcut: no classification.
	if (closedKey && !storageInheriting(context.options)) return CLOSED_MUTATION;
	const route = async (
		transaction: ParameterizedSqlExecutor,
		hooked?: HookedTransaction,
	): Promise<HierarchyEnteredMutation> => {
		await lockPostgresGraphMembership(context, transaction);
		const route = await classifyWriterTenant(context, transaction, input.tenantId);
		if (closedKey) throw new RouteOutcome(CLOSED_MUTATION);
		// Proved flat: the routing answer needs nothing this transaction wrote. Roll it back so
		// a barrier row first inserted here does not outlive a mutation that is then refused
		// (an actor who is not a tenant member). The writer takes its own barrier later.
		if (route.kind === "flat") throw new RouteOutcome(FLAT_MUTATION);
		// Enrolled: the owning writer, in THIS transaction (B S and A X already held).
		const result = await runEnrolledPostgresMutation(
			context,
			transaction,
			route,
			input,
			undefined,
			hooked,
		);
		// Every non-applied answer rolls the whole transaction back.
		if (!result.ok) throw new EnrolledOutcome(result);
		return Object.freeze({ kind: "enrolled", result });
	};
	try {
		const entered = await (input.hooks
			? withHookedSerializableRetry(
					context,
					input.hooks,
					(transaction, hooked) => route(transaction, hooked),
					context.options.serializableRetry,
				)
			: withSerializableRetry(
					context.sql,
					(transaction) => route(transaction),
					context.options.serializableRetry,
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
		const enrolled =
			typeof error === "object" && error !== null ? enrolledOutcomes.get(error) : undefined;
		if (enrolled !== undefined) return Object.freeze({ kind: "enrolled", result: enrolled });
		const routed = routeOutcome(error);
		if (routed !== undefined) return routed;
		await confirmAfterGraphCorruption(context.options, error);
		if (isRetryableSerializationError(error))
			throw new HierarchyUnavailableError("serialization_conflict", { cause: error });
		throw error;
	}
}

async function applyEnrolledPostgresGovernedEffect(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	route: Extract<Awaited<ReturnType<typeof classifyWriterTenant>>, { kind: "enrolled" }>,
	input: ApplyMutationRequest,
	grant: GovernedEffectGrant,
	hierarchy: HierarchyReadRuntime | undefined,
): Promise<ApplyMutationResult> {
	if (!hierarchy) throw new HierarchyUnavailableError("enrolled");
	const effect = governedEnrolledEffect(input);
	await runEnrolledPostgresMutation(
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

/**
 * One governed effect inside the governance transaction, which locked the team membership before
 * its first read (`lockPostgresGraphMembership`).
 */
export async function applyPostgresGovernedEffect(
	context: PostgresAdapterContext,
	transaction: ParameterizedSqlExecutor,
	input: ApplyMutationRequest,
	grant: GovernedEffectGrant,
	hierarchy?: HierarchyReadRuntime,
): Promise<ApplyMutationResult> {
	requireBoundInvocation(context);
	refuseUnsupportedBoundRoute(context);
	if (!governedEffectGrant(grant, input.mutation.kind))
		throw new TypeError("Governed effect grant does not match the command");
	try {
		const route = await classifyWriterTenant(context, transaction, input.tenantId);
		if (route.kind === "enrolled")
			return await applyEnrolledPostgresGovernedEffect(
				context,
				transaction,
				route,
				input,
				grant,
				hierarchy,
			);
		return await applyMutationInTransaction(context, transaction, input, grant);
	} catch (error) {
		if (safeInstanceOf(error, StoppedMutationError)) return error.result;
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
function warnFreshEmailIssue(context: PostgresAdapterContext, recipientType: string): void {
	if (recipientType !== "email") return;
	if (typeof context.options.lockInvitationRecipient === "function") return;
	context.warnEmailInvitationOnce(missingEmailInvitationFenceMessage("PostgreSQL sharing adapter"));
}

export async function applyMutation(
	context: PostgresAdapterContext,
	request: ApplyMutationRequest,
): Promise<ApplyMutationResult> {
	requireBoundInvocation(context);
	const input = captureMutationDates(request);
	if (isGovernedExecutionKey(input.idempotencyKey) || isGovernedExecutionKey(input.audit.id))
		return { status: "not_found" };
	const { options } = context;
	// No row can have a key its column type rejects; never send PostgreSQL a raw cast error. On
	// storage claimed as inheriting the tenant is classified first, as for any other key.
	if (!validResourceKey(context, input.tenantId, input.resourceId)) {
		await classifyBeforeClosedKey(context, input.tenantId);
		return { status: "not_found" };
	}
	const write = async (transaction: ParameterizedSqlExecutor, hooked?: HookedTransaction) => {
		await lockPostgresGraphMembership(context, transaction);
		if (options.beforeMutationSnapshot) {
			await options.beforeMutationSnapshot({
				executor: transaction,
				tenantId: input.tenantId,
			});
		}
		return applyMutationInTransaction(context, transaction, input, undefined, hooked);
	};
	// Hooks are bound to the caller's own request object, never to the copy.
	const hooks = mutationHooksOf(request);
	try {
		const result = await (hooks
			? withHookedSerializableRetry(
					context,
					hooks,
					(transaction, hooked) => write(transaction, hooked),
					options.serializableRetry,
				)
			: withBoundSerializableRetry(
					context,
					(transaction) => write(transaction),
					options.serializableRetry,
				));
		if (result.status === "applied" && input.mutation.kind === "issueInvitation")
			warnFreshEmailIssue(context, input.mutation.invitation.recipient.type);
		return result;
	} catch (error) {
		if (safeInstanceOf(error, StoppedMutationError)) return error.result;
		await confirmAfterGraphCorruption(context.options, error);
		throw error;
	}
}
