import type { ResourceRef } from "@rolebook/core";
/**
 * Dialect-neutral parts of the first-party SQL adapters' mutation path: the identity/fact/recipient
 * fence order and its answers, the policy-fence refusal, and the governed effect's captured command
 * and enrolled run. Each adapter still opens and retries its own transaction, binds every fence to
 * that transaction's executor, takes its own locks and keeps its own rollback signal. Internal:
 * reached only through `@rolebook/sharing/internal/transaction-runtime`.
 */
import type { CapturedSharingCommand } from "./commands.js";
import { validEpochMs } from "./epoch.js";
import { governedEnrolledEffectSeeds } from "./governance-effect.js";
import type { EnrolledMutationIO } from "./hierarchy-mutation-runner.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";
import {
	boundInvocationActive,
	boundSubsetVerified,
	MembershipBridgeError,
} from "./membership-bridge.js";
import type {
	ApplyMutationRequest,
	ApplyMutationResult,
	InvitationRecipientFenceInput,
	SharingMutationResult,
	TransactionalAuthorizationFact,
} from "./types.js";

/** Each fence, already bound by the adapter to its transaction executor and tenant. */
export interface SharingMutationFences {
	/** The adapter's configured group subject types: a group never owns. */
	readonly groupSubjectTypes: ReadonlySet<string>;
	readonly lockEligibleSubjects: (input: {
		readonly subjects: readonly ResourceRef[];
		readonly ownerCandidates?: readonly ResourceRef[];
	}) => Promise<unknown>;
	/** Absent when the adapter has no fact fence configured. */
	readonly revalidateAuthorizationFacts:
		| ((facts: readonly TransactionalAuthorizationFact[]) => Promise<unknown>)
		| undefined;
	readonly lockInvitationRecipient: (
		verification: InvitationRecipientFenceInput,
	) => Promise<unknown>;
	/** Team-graph facts are fenced by the graph lineage comparison, not the fact fence. */
	readonly isGraphFact: (fact: TransactionalAuthorizationFact) => boolean;
	/** Called once per mutation whose non-graph facts reach an adapter without a fact fence. */
	readonly warnMissingFactFence: (facts: readonly TransactionalAuthorizationFact[]) => void;
	/** Runs after the eligibility fence and before the fact fence (graph subject locks). */
	readonly beforeFacts?: () => Promise<void>;
	/**
	 * Membership-bound backends only: the registered adapter and the scoped transaction whose write
	 * verification ran the ordered eligibility locks. Organization adapters omit it.
	 */
	readonly boundWrite?: { readonly adapter: object; readonly scopedTransaction: object };
}

/**
 * Lock and compare every identity fact the mutation was authorized with, in order: a group owner
 * is refused before any fence; then the required tenant identities; then the mapped workspace
 * authorization facts; then, when an invitation is consumed, its recipient binding. Only a literal
 * `true` from a fence passes. `"conflict"` means the facts changed in a way that calls for a fresh
 * authorization: the adapter rolls back with nothing written. `undefined` means every fence held.
 */
export async function fenceSharingMutation(
	input: ApplyMutationRequest,
	fences: SharingMutationFences,
): Promise<ApplyMutationResult | "conflict" | undefined> {
	const mutation = input.mutation;
	// The bound backend already locked the sealed plan on this scoped transaction. Missing,
	// unverified or incomplete write proof raises MembershipBridgeError("EVIDENCE_MISSING")
	// before any further fence runs. A poisoned transaction rethrows its first failure.
	const bound = boundInvocationActive();
	if (bound) {
		const subjects =
			mutation.kind === "transferOwnership"
				? [...input.requiredEligibleSubjects, mutation.to]
				: input.requiredEligibleSubjects;
		if (!fences.boundWrite || !boundSubsetVerified(subjects, fences.boundWrite))
			throw new MembershipBridgeError("EVIDENCE_MISSING", "mutation fence");
	}
	// The cheaper first layer: a configured group type never owns, before any fence runs. The
	// eligibility fence's ownerCandidates check is the second layer when this list is incomplete.
	if (mutation.kind === "transferOwnership" && fences.groupSubjectTypes.has(mutation.to.type)) {
		return { status: "invalid", reason: "group_owner" };
	}
	if (!bound) {
		const identitiesCurrent = await fences.lockEligibleSubjects({
			subjects: input.requiredEligibleSubjects,
			...(mutation.kind === "transferOwnership"
				? { ownerCandidates: Object.freeze([mutation.to]) }
				: {}),
		});
		if (identitiesCurrent !== true) return { status: "invalid", reason: "identity_ineligible" };
	}
	if (fences.beforeFacts) await fences.beforeFacts();
	const authorizationFacts = (input.requiredAuthorizationFacts ?? []).filter(
		(fact) => !fences.isGraphFact(fact),
	);
	if (authorizationFacts.length > 0) {
		const revalidate = fences.revalidateAuthorizationFacts;
		if (!revalidate) {
			fences.warnMissingFactFence(authorizationFacts);
			return { status: "invalid", reason: "identity_ineligible" };
		}
		const factsCurrent = await revalidate(authorizationFacts);
		// Facts that changed since preflight (a team joined, say) call for a fresh authorization, not a
		// refusal: roll back with nothing written and let the sharing module retry from the start.
		if (factsCurrent === "conflict") return "conflict";
		if (factsCurrent !== true) return { status: "invalid", reason: "identity_ineligible" };
	}
	if (mutation.kind === "consumeInvitation") {
		const recipientCurrent =
			mutation.recipient.type === "subject"
				? mutation.recipient.subject.type === mutation.subject.type &&
					mutation.recipient.subject.id === mutation.subject.id
				: (await fences.lockInvitationRecipient({
						tenantId: input.tenantId,
						resourceId: input.resourceId,
						invitationId: mutation.invitationId,
						tokenDigest: mutation.tokenDigest,
						recipient: mutation.recipient,
						subject: mutation.subject,
					})) === true;
		if (!recipientCurrent) return { status: "invalid", reason: "invitation_recipient_mismatch" };
	}
	return undefined;
}

/**
 * The refusal for a policy fence answer other than `true`: a changed generation or tenant-role
 * revision is reported as such; anything else is `policy_unfenced`.
 */
export function policyFenceRefusal(answer: unknown): ApplyMutationResult | undefined {
	if (answer === true) return undefined;
	return {
		status: "invalid",
		reason:
			answer === "policy_generation_changed" || answer === "tenant_roles_changed"
				? answer
				: "policy_unfenced",
	};
}

/** A governed effect's adapter mutation as the enrolled writer's captured sharing command. */
export function governedEffectCommand(
	resourceType: string,
	input: ApplyMutationRequest,
): CapturedSharingCommand {
	const resource = { type: resourceType, id: input.resourceId };
	const idempotencyKey = input.idempotencyKey;
	const mutation = input.mutation;
	if (mutation.kind === "grantRole") {
		return {
			kind: "grantRole",
			resource,
			subject: mutation.subject,
			role: mutation.role,
			idempotencyKey,
			...(mutation.expiresAt === undefined ? {} : { expiresAt: mutation.expiresAt.getTime() }),
		};
	}
	if (mutation.kind === "changeRole") {
		return {
			kind: "changeRole",
			resource,
			subject: mutation.subject,
			role: mutation.role,
			idempotencyKey,
			...(mutation.expiresAt === undefined
				? {}
				: { expiresAt: mutation.expiresAt === null ? null : mutation.expiresAt.getTime() }),
		};
	}
	if (mutation.kind === "revokeMember") {
		return { kind: "revokeMember", resource, subject: mutation.subject, idempotencyKey };
	}
	if (mutation.kind === "transferOwnership") {
		return {
			kind: "transferOwnership",
			resource,
			to: mutation.to,
			idempotencyKey,
			...(mutation.formerOwnerRole === undefined
				? {}
				: { formerOwnerRole: mutation.formerOwnerRole }),
		};
	}
	throw new TypeError("Governed effect command is not one of the four sharing commands");
}

export function authorityExpiryInstant(at: number): string {
	if (!validEpochMs(at)) throw new HierarchyUnavailableError("identity_unavailable");
	return new Date(at).toISOString();
}

/**
 * The enrolled writer's `run` for a governed effect: fence the effect's seeds, require a
 * projection for every checked subject, apply the already-authorized request, and report the
 * sharing answer. `result()` is the adapter answer the run produced (`not_found` before it ran).
 */
export function governedEnrolledEffect(input: ApplyMutationRequest): {
	readonly run: (io: EnrolledMutationIO) => Promise<SharingMutationResult>;
	readonly result: () => ApplyMutationResult;
} {
	let effect: ApplyMutationResult = { status: "not_found" };
	return {
		result: () => effect,
		run: async (io) => {
			const projections = await io.fenceSeeds(governedEnrolledEffectSeeds(input, io.locked.owner));
			for (const subject of input.requiredEligibleSubjects) {
				if (projections.get(JSON.stringify([subject.type, subject.id])) === undefined)
					throw new HierarchyUnavailableError("identity_unavailable");
			}
			effect = await io.apply(input, {
				principals: [...input.requiredEligibleSubjects],
				expiries: (input.reliedAuthorityExpiries ?? []).map(authorityExpiryInstant),
			});
			if (effect.status === "applied" || effect.status === "already_applied") {
				return {
					ok: true as const,
					code: effect.status === "applied" ? ("APPLIED" as const) : ("ALREADY_APPLIED" as const),
					sharingRevision: effect.sharingRevision,
					...(effect.policyVersion === undefined ? {} : { policyVersion: effect.policyVersion }),
				};
			}
			return { ok: false as const, code: "NOT_FOUND_OR_DENIED" as const };
		},
	};
}
