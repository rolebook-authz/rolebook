import { createHash, randomUUID } from "node:crypto";
import type { ResourceRef, TrustedResource } from "@rolebook/core";
import { validAuditEventId, validOpaqueId } from "./commands.js";
import {
	type CapturedPageInput,
	createConsistentPageRunner,
	type PageBackend,
	type PageBackendSession,
	type PageDeadline,
	pageUnavailable,
} from "./consistent-page.js";
import { ConsistencyUnavailableError } from "./decision-metadata.js";
import { membershipEnd } from "./delegation.js";
import { validEpochMs } from "./epoch.js";
import { AccessListingUnavailableError, InvalidCursorError } from "./errors.js";
import { captureRepresentable } from "./fingerprint.js";
import { GOVERNANCE_FOUNDATION_COMMAND_KINDS } from "./governance-foundation-types.js";
import { inheritedInvitationOptIn } from "./governance-invitations.js";
import {
	refuseGovernedDirectMutation,
	type GovernanceBinding,
	type GovernanceDirectGate,
} from "./governance.js";
import { memoryPolicyStateReader, memoryPolicyWrites } from "./memory-policy-store.js";
import { captureMutationDates, validDate } from "./mutation-dates.js";
import { captureOwnerRead, compareOwnerIds } from "./owner-inventory.js";
import type { ExpectedPolicy, PolicyFenceResult } from "./policy-store.js";
import {
	captureMemberRoleHint,
	captureRequestingPrincipals,
	sameRef,
	missingFactFenceMessage,
} from "./refs.js";
import {
	capturePruneSettledRecordsInput,
	invitationSettledBefore,
	pruneCutoffs,
	pruneResult,
	type SettledRecordPruner,
} from "./retention.js";
import { systemClock } from "./tokens.js";
import type {
	AccessibleCandidatePage,
	AdapterMutation,
	ApplyMutationRequest,
	ApplyMutationResult,
	AuditEventPage,
	InvitationRecipientFenceInput,
	OwnerRef,
	ReadMutationIdempotencyRequest,
	ReadMutationIdempotencyResult,
	SharingAccessSnapshot,
	SharingAdapter,
	SharingAuditEvent,
	SharingClock,
	SharingCommandPreviewFacts,
	SharingCommandPreviewFactsInput,
	SharingInvitation,
	SharingMembership,
	SharingOwnership,
	TransactionalAuthorizationFact,
} from "./types.js";
import {
	MAX_ACCESS_BATCH_SIZE,
	MAX_AUDIT_CURSOR_LENGTH,
	MAX_AUDIT_EVENT_ID_LENGTH,
	MAX_AUDIT_PAGE_LIMIT,
	MAX_PENDING_INVITATIONS,
	MAX_CANDIDATE_HINT_SIZE,
	MAX_GROUP_PRINCIPALS,
	MAX_OPAQUE_ID_LENGTH,
	type RoleUsageCount,
} from "./types.js";

interface MutableState {
	tenantId: string;
	resourceId: string;
	resource: TrustedResource;
	resourceVersion: string;
	sharingRevision: string;
	ownership: SharingOwnership;
	memberships: Map<string, SharingMembership>;
	invitations: Map<string, SharingInvitation>;
	idempotency: Map<
		string,
		{
			readonly revision: string;
			readonly fingerprint: string;
			readonly policyVersion?: string;
			/** Epoch milliseconds the record was written at, by the adapter clock. */
			readonly createdAt: number;
		}
	>;
	/** Minted by each `seed()`; every audit event written while this state is live carries it. */
	readonly incarnationId: string;
}

/** An audit event as the memory adapter stores it: stamped with the incarnation that wrote it. */
interface StoredAuditEvent {
	readonly event: SharingAuditEvent;
	readonly incarnationId: string;
}

function subjectKey(subject: ResourceRef): string {
	return JSON.stringify([subject.type, subject.id]);
}

function stateKey(tenantId: string, resourceId: string): string {
	return JSON.stringify([tenantId, resourceId]);
}

function cloneRef(ref: ResourceRef): ResourceRef {
	return Object.freeze({ type: ref.type, id: ref.id });
}

function cloneOwnership(ownership: SharingOwnership): SharingOwnership {
	return Object.freeze({
		subject: cloneRef(ownership.subject),
		createdAt: new Date(ownership.createdAt),
		createdBy: cloneRef(ownership.createdBy),
	});
}

function cloneMembership(membership: SharingMembership): SharingMembership {
	return Object.freeze({
		subject: cloneRef(membership.subject),
		role: membership.role,
		...(membership.expiryRemainderMicros !== undefined && {
			expiryRemainderMicros: membership.expiryRemainderMicros,
		}),
		createdAt: new Date(membership.createdAt),
		createdBy: cloneRef(membership.createdBy),
		...(membership.expiresAt ? { expiresAt: new Date(membership.expiresAt) } : {}),
	});
}

/**
 * The adapter clock's current instant in milliseconds. A clock that answers a non-finite time
 * would make every expiry comparison false and silently drop expiring memberships, deny-carrying
 * ones included, so it throws instead.
 */
function clockNow(clock: SharingClock): number {
	const now = clock.now().getTime();
	if (!Number.isFinite(now)) throw new RangeError("Sharing clock returned a non-finite time");
	return now;
}

/** A membership grants until its expiry; one without an expiry is permanent. */
function membershipLive(membership: SharingMembership, now: number): boolean {
	const end = membershipEnd(membership);
	if (Number.isNaN(end)) throw new ConsistencyUnavailableError("dependency_unavailable");
	return end > now;
}

function cloneInvitation(invitation: SharingInvitation): SharingInvitation {
	return Object.freeze({
		...invitation,
		recipient:
			invitation.recipient.type === "subject"
				? Object.freeze({
						type: "subject" as const,
						subject: cloneRef(invitation.recipient.subject),
					})
				: Object.freeze({ type: "email" as const, email: invitation.recipient.email }),
		createdAt: new Date(invitation.createdAt),
		createdBy: cloneRef(invitation.createdBy),
		expiresAt: new Date(invitation.expiresAt),
		...(invitation.consumedAt ? { consumedAt: new Date(invitation.consumedAt) } : {}),
		...(invitation.consumedBy ? { consumedBy: cloneRef(invitation.consumedBy) } : {}),
		...(invitation.revokedAt ? { revokedAt: new Date(invitation.revokedAt) } : {}),
		...(invitation.revokedBy ? { revokedBy: cloneRef(invitation.revokedBy) } : {}),
		...(invitation.membershipExpiresAt
			? { membershipExpiresAt: new Date(invitation.membershipExpiresAt) }
			: {}),
	});
}

function cloneAuditEvent(event: SharingAuditEvent): SharingAuditEvent {
	return Object.freeze({
		...event,
		actor: cloneRef(event.actor),
		occurredAt: new Date(event.occurredAt),
		...(event.subject ? { subject: cloneRef(event.subject) } : {}),
	});
}

/** The resource's sharing state as a read returns it: expired memberships are left out. */
function accessSnapshot(
	state: MutableState,
	now: number,
	requestingPrincipals?: readonly ResourceRef[],
): SharingAccessSnapshot {
	const stored = requestingPrincipals
		? requestingPrincipals.flatMap((principal) => {
				const membership = state.memberships.get(subjectKey(principal));
				return membership ? [membership] : [];
			})
		: [...state.memberships.values()];
	const memberships = stored
		.filter((membership) => membershipLive(membership, now))
		.map(cloneMembership);
	return Object.freeze({
		tenantId: state.tenantId,
		resourceId: state.resourceId,
		resource: state.resource,
		resourceVersion: state.resourceVersion,
		sharingRevision: state.sharingRevision,
		ownership: cloneOwnership(state.ownership),
		memberships: Object.freeze(memberships),
		incarnationId: state.incarnationId,
	});
}

/**
 * A resource to place in the memory adapter. Seeding starts a new incarnation of the key, with a
 * fresh incarnation identifier that every audit event written while it is live carries, and
 * records a `resource.initialized` audit event at `createdAt`. `createdAt` defaults to the adapter
 * clock's current time and also stamps the ownership and seeded memberships, so the adapter and
 * `createSharing` must share one clock.
 */
export interface MemorySharingSeed {
	readonly tenantId: string;
	readonly resourceId: string;
	readonly resource: TrustedResource;
	readonly owner: OwnerRef;
	readonly createdAt?: Date;
	readonly createdBy?: ResourceRef;
	readonly resourceVersion?: string;
	/** Ordinary memberships, each optionally expiring at `expiresAt`. */
	readonly memberships?: readonly Omit<SharingMembership, "createdAt" | "createdBy">[];
}

export interface MemorySharingAdapter extends SharingAdapter, SettledRecordPruner {
	seed(seed: MemorySharingSeed): void;
	readAudit(): readonly SharingAuditEvent[];
	advanceResourceVersion(input: {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly resource: TrustedResource;
	}): void;
}

/** A strict page's eligibility evidence: see `CreateMemorySharingAdapterOptions.readEligibleSubjects`. */
export interface MemoryEligibilityEvidence {
	/** Exactly a boolean: whether every subject is eligible at `evaluatedAt`. */
	readonly eligible: boolean;
	/** ISO 8601 UTC instants with exactly three fractional digits. Empty only with no time dependency. */
	readonly expiryDependencies: readonly string[];
}

export type MemoryEligibilityReader = (input: {
	readonly tenantId: string;
	readonly subjects: readonly ResourceRef[];
	readonly evaluatedAt: string;
}) => MemoryEligibilityEvidence;

export interface CreateMemorySharingAdapterOptions {
	/** Uses wall-clock time by default. Inject the same clock as createSharing in deterministic tests. */
	readonly clock?: SharingClock;
	/**
	 * Re-check that every supplied subject is still eligible in the tenant, at the point the
	 * adapter reads or mutates sharing state. This is the in-memory stand-in for the row lock a
	 * transactional adapter takes over the authoritative identity rows, and it closes the same
	 * window between the core's identity preflight and the committed mutation.
	 *
	 * Supply it whenever tenant eligibility can change while this adapter is in use. It is left
	 * optional so the deterministic fixtures in the contract kit stay terse, and an adapter built
	 * without it treats every supplied subject as eligible: the one documented divergence from
	 * `SharingAdapter.requiredEligibleSubjects`, and a further reason this adapter is unsuitable
	 * for production. See `packages/sharing/README.md`.
	 */
	readonly fenceEligibleSubjects?: (input: {
		readonly tenantId: string;
		readonly subjects: readonly ResourceRef[];
	}) => boolean | Promise<boolean>;
	/**
	 * The strict-page evidence of `fenceEligibleSubjects`, for `listAccess()`/`listAccessible()`
	 * (ROLEBOOK-33): the same authority's answer at the page's `evaluatedAt` (the adapter clock's
	 * reading, which it must judge by rather than reading a clock itself), returned synchronously,
	 * with every instant at which that answer could change on its own (an expiry, or the start of a
	 * refusing condition). A page seals all of them. A boolean fence says nothing about the time it
	 * depends on, so when `fenceEligibleSubjects` is configured without this, every strict page is
	 * `identity_evidence_missing`. Ordinary reads and mutations keep using `fenceEligibleSubjects`.
	 */
	readonly readEligibleSubjects?: MemoryEligibilityReader;
	/**
	 * Synchronously check the recipient against the authoritative in-memory identity state at the
	 * point the invitation is consumed. It is required for email invitations; subject invitations
	 * use their exact immutable subject binding and the core's tenant-eligibility check.
	 */
	readonly fenceInvitationRecipient?: (input: InvitationRecipientFenceInput) => boolean;
	/**
	 * Subject types that are flat group principals, such as teams. A group can hold memberships but
	 * is refused as an owner: `seed` throws and `transferOwnership` returns `group_owner`. Defaults to
	 * `["team"]`.
	 */
	readonly groupSubjectTypes?: readonly string[];
	/** Required for mutations authorized by mapped workspace roles or group memberships. */
	readonly revalidateAuthorizationFacts?: (input: {
		readonly tenantId: string;
		readonly facts: readonly TransactionalAuthorizationFact[];
	}) => boolean | Promise<boolean>;
	/**
	 * Synchronous policy fence. A returned promise is not `true`, so the mutation is `policy_unfenced`.
	 * A throw propagates and writes nothing. Set only by versioned sharing.
	 */
	readonly fencePolicy?: (input: {
		readonly tenantId: string;
		readonly expectedPolicy: ExpectedPolicy;
	}) => PolicyFenceResult;
	/**
	 * In-transaction direct-execute gate. Governed commands are asked, after idempotency replay
	 * and before any effect write, whether a governing rule applies. `required` and any unreadable
	 * answer refuse with `governance_required`. Invitations are not asked.
	 */
	readonly governanceGate?: GovernanceDirectGate;
	/** Object identity shared with the sharing attachment. */
	readonly governanceBinding?: GovernanceBinding;
}

function sameRecipient(
	left: SharingInvitation["recipient"],
	right: SharingInvitation["recipient"],
): boolean {
	if (left.type !== right.type) return false;
	if (left.type === "email") return right.type === "email" && left.email === right.email;
	return (
		right.type === "subject" &&
		left.subject.type === right.subject.type &&
		left.subject.id === right.subject.id
	);
}

function priorMutationResult(
	state: MutableState,
	input: ApplyMutationRequest,
): ApplyMutationResult | undefined {
	const applied = state.idempotency.get(input.idempotencyKey);
	if (applied !== undefined) {
		if (applied.fingerprint !== input.idempotencyFingerprint) return { status: "conflict" };
		return {
			status: "already_applied",
			sharingRevision: applied.revision,
			...(applied.policyVersion === undefined ? {} : { policyVersion: applied.policyVersion }),
		};
	}
	if (
		state.resourceVersion !== input.expectedResourceVersion ||
		state.sharingRevision !== input.expectedSharingRevision
	)
		return { status: "conflict" };
	return undefined;
}

/**
 * Re-read the resource after a callback that could reenter the adapter. The mutation may continue
 * only against the same state object at the revision and resource version it was authorized for.
 */
function stateChangedSince(
	states: ReadonlyMap<string, MutableState>,
	state: MutableState,
	input: ApplyMutationRequest,
): ApplyMutationResult | undefined {
	const current = states.get(stateKey(input.tenantId, input.resourceId));
	if (!current) return { status: "not_found" };
	if (current !== state) return { status: "conflict" };
	return priorMutationResult(current, input);
}

function recordIdempotency(state: MutableState, input: ApplyMutationRequest, now: number): void {
	state.idempotency.set(
		input.idempotencyKey,
		Object.freeze({
			revision: state.sharingRevision,
			fingerprint: input.idempotencyFingerprint,
			...(input.policyVersion === undefined ? {} : { policyVersion: input.policyVersion }),
			createdAt: now,
		}),
	);
}

type MutationOf<TKind extends AdapterMutation["kind"]> = Extract<
	AdapterMutation,
	{ readonly kind: TKind }
>;

/**
 * The adapter-wide values a mutation handler may consult. `options` is the caller's object, so
 * its recipient fence is still looked up when an invitation is consumed.
 */
interface MemoryMutationContext {
	readonly options: CreateMemorySharingAdapterOptions;
	readonly groupSubjectTypes: ReadonlySet<string>;
	readonly clock: SharingClock;
	readonly states: ReadonlyMap<string, MutableState>;
}

/*
 * Each handler applies one mutation kind to the resource state. It returns a result to stop the
 * mutation, or `undefined` to let `applyMutation` commit the revision, idempotency record, and
 * audit event. Handlers are synchronous, so no other adapter call can run between a handler's
 * final check and that commit.
 */

function nonOwnerSubjectKey(
	state: MutableState,
	subject: MutationOf<"grantRole">["subject"],
): string | undefined {
	const key = subjectKey(subject);
	return key === subjectKey(state.ownership.subject) ? undefined : key;
}

function grantRole(
	state: MutableState,
	input: ApplyMutationRequest,
	mutation: MutationOf<"grantRole">,
	now: number,
): ApplyMutationResult | undefined {
	const key = nonOwnerSubjectKey(state, mutation.subject);
	if (!key) return { status: "invalid", reason: "last_owner" };
	// An expired membership grants nothing, so a grant replaces it outright; a live one is a
	// duplicate.
	const existing = state.memberships.get(key);
	if (existing && membershipLive(existing, now)) {
		return { status: "invalid", reason: "member_exists" };
	}
	state.memberships.set(
		key,
		cloneMembership({
			subject: mutation.subject,
			role: mutation.role,
			createdAt: input.audit.occurredAt,
			createdBy: input.actor,
			...(mutation.expiresAt ? { expiresAt: mutation.expiresAt } : {}),
		}),
	);
	return undefined;
}

function changeRole(
	state: MutableState,
	mutation: MutationOf<"changeRole">,
): ApplyMutationResult | undefined {
	const key = nonOwnerSubjectKey(state, mutation.subject);
	if (!key) return { status: "invalid", reason: "last_owner" };
	// An expired row is changed too: that is how an expired member is reinstated.
	const existing = state.memberships.get(key);
	if (!existing) return { status: "not_found" };
	const expiresAt = mutation.expiresAt === undefined ? existing.expiresAt : mutation.expiresAt;
	state.memberships.set(
		key,
		cloneMembership({
			subject: existing.subject,
			role: mutation.role,
			createdAt: existing.createdAt,
			createdBy: existing.createdBy,
			...(expiresAt ? { expiresAt } : {}),
			...(mutation.expiresAt === undefined &&
				existing.expiryRemainderMicros !== undefined && {
					expiryRemainderMicros: existing.expiryRemainderMicros,
				}),
		}),
	);
	return undefined;
}

function revokeMember(
	state: MutableState,
	mutation: MutationOf<"revokeMember">,
): ApplyMutationResult | undefined {
	const key = nonOwnerSubjectKey(state, mutation.subject);
	if (!key) return { status: "invalid", reason: "last_owner" };
	// Expired rows are deleted too, so they can be cleaned up.
	if (!state.memberships.delete(key)) return { status: "not_found" };
	return undefined;
}

function transferOwnership(
	context: MemoryMutationContext,
	state: MutableState,
	input: ApplyMutationRequest,
	mutation: MutationOf<"transferOwnership">,
	now: number,
): ApplyMutationResult | undefined {
	if (context.groupSubjectTypes.has(mutation.to.type)) {
		return { status: "invalid", reason: "group_owner" };
	}
	const previous = state.ownership;
	const nextKey = subjectKey(mutation.to);
	if (nextKey === subjectKey(previous.subject)) {
		recordIdempotency(state, input, now);
		return { status: "already_applied", sharingRevision: state.sharingRevision };
	}
	state.memberships.delete(nextKey);
	state.ownership = cloneOwnership({
		subject: mutation.to,
		createdAt: input.audit.occurredAt,
		createdBy: input.actor,
	});
	if (mutation.formerOwnerRole) {
		state.memberships.set(
			subjectKey(previous.subject),
			cloneMembership({
				subject: previous.subject,
				role: mutation.formerOwnerRole,
				createdAt: input.audit.occurredAt,
				createdBy: input.actor,
			}),
		);
	}
	return undefined;
}

function issueInvitation(
	state: MutableState,
	mutation: MutationOf<"issueInvitation">,
): ApplyMutationResult | undefined {
	if (state.invitations.has(mutation.invitation.id)) {
		return { status: "invalid", reason: "invitation_unavailable" };
	}
	state.invitations.set(mutation.invitation.id, cloneInvitation(mutation.invitation));
	return undefined;
}

function consumeInvitation(
	context: MemoryMutationContext,
	state: MutableState,
	input: ApplyMutationRequest,
	mutation: MutationOf<"consumeInvitation">,
): ApplyMutationResult | undefined {
	const invitation = state.invitations.get(mutation.invitationId);
	if (
		!invitation ||
		invitation.tokenDigest !== mutation.tokenDigest ||
		invitation.consumedAt ||
		invitation.revokedAt ||
		invitation.expiresAt.getTime() <= mutation.consumedAt.getTime()
	) {
		return { status: "invalid", reason: "invitation_unavailable" };
	}
	if (!sameRecipient(invitation.recipient, mutation.recipient)) {
		return { status: "invalid", reason: "invitation_unavailable" };
	}
	const recipientCurrent =
		mutation.recipient.type === "subject"
			? mutation.recipient.subject.type === mutation.subject.type &&
				mutation.recipient.subject.id === mutation.subject.id
			: context.options.fenceInvitationRecipient?.({
					tenantId: input.tenantId,
					resourceId: input.resourceId,
					invitationId: mutation.invitationId,
					tokenDigest: mutation.tokenDigest,
					recipient: mutation.recipient,
					subject: mutation.subject,
				}) === true;
	if (!recipientCurrent) {
		return { status: "invalid", reason: "invitation_recipient_mismatch" };
	}
	const now = clockNow(context.clock);
	// Even a synchronous recipient/clock callback can reenter the adapter.
	const afterRecipient = stateChangedSince(context.states, state, input);
	if (afterRecipient) return afterRecipient;
	if (invitation.expiresAt.getTime() <= now) {
		return { status: "invalid", reason: "invitation_unavailable" };
	}
	// Acceptance never changes a live member's role or expiry, but replaces an expired membership.
	const memberKey = subjectKey(mutation.subject);
	const existing = state.memberships.get(memberKey);
	if (
		memberKey !== subjectKey(state.ownership.subject) &&
		(!existing || !membershipLive(existing, now))
	) {
		state.memberships.set(
			memberKey,
			cloneMembership({
				subject: mutation.subject,
				role: invitation.role,
				createdAt: mutation.consumedAt,
				createdBy: input.actor,
				...(invitation.membershipExpiresAt ? { expiresAt: invitation.membershipExpiresAt } : {}),
			}),
		);
	}
	state.invitations.set(
		invitation.id,
		cloneInvitation({
			...invitation,
			consumedAt: mutation.consumedAt,
			consumedBy: mutation.subject,
		}),
	);
	return undefined;
}

function revokeInvitation(
	state: MutableState,
	mutation: MutationOf<"revokeInvitation">,
): ApplyMutationResult | undefined {
	const invitation = state.invitations.get(mutation.invitationId);
	if (!invitation || invitation.consumedAt || invitation.revokedAt) {
		return { status: "invalid", reason: "invitation_unavailable" };
	}
	state.invitations.set(
		invitation.id,
		cloneInvitation({
			...invitation,
			revokedAt: mutation.revokedAt,
			revokedBy: mutation.revokedBy,
		}),
	);
	return undefined;
}

function applyStateMutation(
	context: MemoryMutationContext,
	state: MutableState,
	input: ApplyMutationRequest,
	now: number,
): ApplyMutationResult | undefined {
	const mutation = input.mutation;
	switch (mutation.kind) {
		case "grantRole":
			return grantRole(state, input, mutation, now);
		case "changeRole":
			return changeRole(state, mutation);
		case "revokeMember":
			return revokeMember(state, mutation);
		case "transferOwnership":
			return transferOwnership(context, state, input, mutation, now);
		case "issueInvitation":
			return issueInvitation(state, mutation);
		case "consumeInvitation":
			return consumeInvitation(context, state, input, mutation);
		case "revokeInvitation":
			return revokeInvitation(state, mutation);
	}
}

function commitMutation(
	state: MutableState,
	input: ApplyMutationRequest,
	audit: StoredAuditEvent[],
	now: number,
): ApplyMutationResult {
	state.sharingRevision = (BigInt(state.sharingRevision) + 1n).toString();
	recordIdempotency(state, input, now);
	audit.push(storedAuditEvent(input.audit, state.incarnationId));
	return { status: "applied", sharingRevision: state.sharingRevision };
}

function seededState(seed: MemorySharingSeed, at: Date): MutableState {
	const by = seed.createdBy ?? seed.owner;
	const ownerKey = subjectKey(seed.owner);
	const memberships = new Map<string, SharingMembership>();
	for (const membership of seed.memberships ?? []) {
		const key = subjectKey(membership.subject);
		if (key === ownerKey) {
			throw new RangeError("Owner cannot also be seeded as an ordinary member");
		}
		memberships.set(key, cloneMembership({ ...membership, createdAt: at, createdBy: by }));
	}
	return {
		tenantId: seed.tenantId,
		resourceId: seed.resourceId,
		resource: detachedResource(seed.resource),
		resourceVersion: seed.resourceVersion ?? "1",
		sharingRevision: "1",
		ownership: cloneOwnership({ subject: seed.owner, createdAt: at, createdBy: by }),
		memberships,
		invitations: new Map(),
		idempotency: new Map(),
		incarnationId: randomUUID(),
	};
}

/**
 * Copy an audit event into storage under the incarnation that writes it. An event ID that a
 * history read would refuse (one that fails `validAuditEventId`: not a string of 1 to
 * `MAX_AUDIT_EVENT_ID_LENGTH` UTF-16 units, or one whose JSON encoding overflows a cursor) would
 * poison every page holding it, so it is refused here, before anything is written.
 */
function storedAuditEvent(event: SharingAuditEvent, incarnationId: string): StoredAuditEvent {
	assertAuditEventId(event.id);
	return Object.freeze({ event: cloneAuditEvent(event), incarnationId });
}

function assertAuditEventId(id: unknown): void {
	if (!validAuditEventId(id)) {
		throw new RangeError(
			`audit event id must be a string of 1 to ${MAX_AUDIT_EVENT_ID_LENGTH} characters whose JSON encoding fits an audit cursor`,
		);
	}
}

/** A key that already has the digest's shape, so its readable form could collide with a digest. */
const DIGEST_SHAPED = /^[0-9a-f]{64}$/;

/**
 * The lifecycle event ID the SQL adapters write: `resource.deleted:<key>` when that is a short
 * opaque ID an audit read admits and the key does not look like a digest, otherwise
 * `resource.deleted:<sha256 hex of the key>`. Deterministic, so a replay produces the same ID,
 * and any idempotency key, however long or unusual, is accepted.
 */
function deletedEventId(idempotencyKey: string): string {
	const readable = `resource.deleted:${idempotencyKey}`;
	if (
		readable.length <= MAX_OPAQUE_ID_LENGTH &&
		!DIGEST_SHAPED.test(idempotencyKey) &&
		validAuditEventId(readable)
	)
		return readable;
	return `resource.deleted:${createHash("sha256").update(idempotencyKey, "utf8").digest("hex")}`;
}

function byCreationThenId(left: SharingInvitation, right: SharingInvitation): number {
	const byTime = left.createdAt.getTime() - right.createdAt.getTime();
	if (byTime !== 0) return byTime;
	return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** Newest first: `(occurredAt, id)` descending, a total order within one resource. */
function newestFirst(left: SharingAuditEvent, right: SharingAuditEvent): number {
	const byTime = right.occurredAt.getTime() - left.occurredAt.getTime();
	if (byTime !== 0) return byTime;
	// Byte order of the UTF-8 encoding, as PostgreSQL `COLLATE "C"` and SQLite `BINARY` compare.
	return Buffer.compare(Buffer.from(right.id, "utf8"), Buffer.from(left.id, "utf8"));
}

/**
 * The memory audit position after an event: `[occurredAt milliseconds, event ID]` as JSON. A
 * position longer than `MAX_AUDIT_CURSOR_LENGTH` cannot be issued, and answering the page as
 * exhausted would silently truncate the history, so it throws.
 */
function auditPosition(event: SharingAuditEvent): string {
	const position = JSON.stringify([event.occurredAt.getTime(), event.id]);
	if (position.length > MAX_AUDIT_CURSOR_LENGTH) {
		throw new RangeError(
			`audit event ${JSON.stringify(event.id.slice(0, 32))} cannot be encoded as a continuation cursor of at most ${MAX_AUDIT_CURSOR_LENGTH} characters`,
		);
	}
	return position;
}

/**
 * Open a memory audit cursor strictly: a JSON two-element array of a safe integer and an event ID
 * of at most `MAX_AUDIT_EVENT_ID_LENGTH` characters, at most `MAX_AUDIT_CURSOR_LENGTH` characters
 * in all. Anything else, including a value that is not a string at all, throws
 * `InvalidCursorError`.
 */
function parseAuditPosition(cursor: unknown): { readonly at: number; readonly id: string } {
	const invalid = () =>
		new InvalidCursorError(
			`audit cursor must be a position this adapter issued, of at most ${MAX_AUDIT_CURSOR_LENGTH} characters`,
		);
	if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > MAX_AUDIT_CURSOR_LENGTH)
		throw invalid();
	let parsed: unknown;
	try {
		parsed = JSON.parse(cursor);
	} catch {
		throw invalid();
	}
	if (!Array.isArray(parsed) || parsed.length !== 2) throw invalid();
	const [at, id] = parsed as readonly unknown[];
	if (!validEpochMs(at) || !validAuditEventId(id)) throw invalid();
	return Object.freeze({ at: at as number, id });
}

/**
 * One page of the live incarnation's audit events. Only events stamped with the identifier of the
 * state that is live for the key now are listed, and only such an event opens as a position; with
 * no live state there is nothing to list. Timestamps play no part in which incarnation an event
 * belongs to, so ties and skewed clocks at a deletion and re-creation cannot leak or hide events.
 */
function auditPage(
	audit: readonly StoredAuditEvent[],
	live: MutableState | undefined,
	input: Parameters<SharingAdapter["listAuditEvents"]>[0],
): AuditEventPage | undefined {
	const { limit } = input;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_AUDIT_PAGE_LIMIT) {
		throw new RangeError(`limit must be an integer from 1 to ${MAX_AUDIT_PAGE_LIMIT}`);
	}
	const position = input.cursor === undefined ? undefined : parseAuditPosition(input.cursor);
	if (!liveIncarnation(live, input.incarnationId)) return undefined;
	const events = audit
		.filter(
			(stored) =>
				live !== undefined &&
				stored.incarnationId === live.incarnationId &&
				stored.event.tenantId === input.tenantId &&
				stored.event.resourceId === input.resourceId,
		)
		.map((stored) => stored.event)
		.sort(newestFirst);
	let start = 0;
	if (position) {
		// The position must name an event of this tenant and resource's live incarnation. A
		// position that parses but names nothing here, such as one issued for another tenant or
		// for an incarnation that was deleted and created again, is refused rather than read as a
		// place in this resource's history.
		const index = events.findIndex(
			(event) => event.occurredAt.getTime() === position.at && event.id === position.id,
		);
		if (index < 0)
			throw new InvalidCursorError("audit cursor does not name an event of this resource");
		start = index + 1;
	}
	const page = events.slice(start, start + limit);
	const exhausted = start + page.length >= events.length;
	const last = page[page.length - 1];
	return Object.freeze({
		events: Object.freeze(page.map(cloneAuditEvent)),
		...(exhausted || !last ? {} : { nextCursor: auditPosition(last) }),
		exhausted,
	});
}

/**
 * Whether a list read may answer for the key: always when the caller names no incarnation (an
 * older module), otherwise only when the named incarnation is the one live now. A deletion and
 * re-creation between the caller's authorizing read and the list read makes this false.
 */
function liveIncarnation(
	live: MutableState | undefined,
	incarnationId: string | undefined,
): boolean {
	return incarnationId === undefined || live?.incarnationId === incarnationId;
}

function candidatePage(
	states: ReadonlyMap<string, MutableState>,
	input: Parameters<SharingAdapter["listCandidates"]>[0],
): AccessibleCandidatePage {
	if (input.resourceIds.length > MAX_CANDIDATE_HINT_SIZE) {
		throw new RangeError(`resourceIds must contain at most ${MAX_CANDIDATE_HINT_SIZE} entries`);
	}
	// Reject what no adapter could have issued, exactly as the PostgreSQL adapter does,
	// so a malformed position fails the same way in fixtures and in production.
	const afterCursor = input.cursor;
	if (afterCursor !== undefined && !validOpaqueId(afterCursor)) {
		throw new InvalidCursorError();
	}
	const principals = captureRequestingPrincipals(input.principals);
	if (!principals) {
		throw new RangeError(
			`principals must contain 1 to ${1 + MAX_GROUP_PRINCIPALS} well-formed references`,
		);
	}
	const memberRoles = captureMemberRoleHint(input.memberRoles);
	if (memberRoles === null) {
		throw new RangeError(
			`memberRoles must contain at most ${MAX_CANDIDATE_HINT_SIZE} valid member-role labels`,
		);
	}
	const principalKeys = new Set(principals.map(subjectKey));
	const candidates = [...states.values()]
		.filter((state) => {
			if (state.tenantId !== input.tenantId) return false;
			if (input.includeAllTenantResources) return true;
			return (
				principalKeys.has(subjectKey(state.ownership.subject)) ||
				[...principalKeys].some((key) => {
					const membership = state.memberships.get(key);
					return (
						membership !== undefined &&
						(memberRoles === undefined || memberRoles.includes(membership.role))
					);
				}) ||
				input.resourceIds.includes(state.resourceId)
			);
		})
		.map((state) => state.resourceId)
		.sort();
	const start = afterCursor ? candidates.findIndex((id) => id > afterCursor) : 0;
	const safeStart = start < 0 ? candidates.length : start;
	const page = candidates.slice(safeStart, safeStart + input.limit);
	const exhausted = safeStart + page.length >= candidates.length;
	const nextCursor = exhausted || page.length === 0 ? undefined : page[page.length - 1];
	return Object.freeze({
		candidates: Object.freeze(
			page.map((resourceId) => Object.freeze({ resourceId, cursor: resourceId })),
		),
		...(nextCursor ? { nextCursor } : {}),
		exhausted,
	});
}

/**
 * Resources this adapter detached from their caller when they were stored: deeply frozen copies
 * nothing outside the adapter holds.
 */
const detachedResources = new WeakSet<object>();

/**
 * Store a caller's resource by value. `seed` and `advanceResourceVersion` take a structural
 * `TrustedResource`; keeping the caller's object would let any code still holding it (an identity
 * callback a strict page runs, say) change the stored resource without a write the page's witness
 * sees. A resource that cannot be copied faithfully is kept as given and is corrupt for every
 * strict page that examines it.
 */
function detachedResource(resource: TrustedResource): TrustedResource {
	const captured = captureRepresentable(resource)?.value;
	if (captured === undefined) return resource;
	detachedResources.add(captured);
	return captured;
}

/**
 * One resource's state as a strict page sees it: an immutable copy taken in the page's opening
 * JavaScript turn. The resource, memberships and their dates are copied, so no later write to the
 * live state (a grant, revoke, transfer, deletion, re-seed or version advance) can reach it.
 * `corrupt` when the stored resource cannot be copied faithfully.
 */
function pageCopy(state: MutableState): {
	readonly state: MutableState;
	readonly corrupt: boolean;
} {
	// Only a resource the adapter detached when storing it is immutable and unshared; any other
	// (one that could not be copied faithfully) is corrupt for every page that examines it, even if
	// its holder has since made it copyable. Candidacy never reads the resource.
	const resource = detachedResources.has(state.resource) ? state.resource : undefined;
	const memberships = new Map<string, SharingMembership>();
	for (const [key, membership] of state.memberships)
		memberships.set(key, cloneMembership(membership));
	const copy = Object.freeze({
		tenantId: state.tenantId,
		resourceId: state.resourceId,
		resource: resource ?? state.resource,
		resourceVersion: state.resourceVersion,
		sharingRevision: state.sharingRevision,
		ownership: cloneOwnership(state.ownership),
		memberships,
		invitations: new Map(),
		idempotency: new Map(),
		incarnationId: state.incarnationId,
	}) as MutableState;
	return { state: copy, corrupt: resource === undefined };
}

/**
 * The adapter clock's reading for a strict page, in epoch milliseconds. A clock that throws or
 * answers something other than a valid `Date` cannot place the snapshot: `snapshot_unavailable`,
 * never its raw error.
 */
function readClock(clock: SharingClock): number {
	let value: unknown;
	try {
		value = clock.now();
	} catch {
		return pageUnavailable("snapshot_unavailable");
	}
	const at = value instanceof Date ? value.getTime() : Number.NaN;
	if (!validEpochMs(at)) return pageUnavailable("snapshot_unavailable");
	return at;
}

/** How often the page copy checks its deadline, in resources copied. */
const COPY_DEADLINE_STRIDE = 256;

/**
 * The memory adapter's strict page (ROLEBOOK-33). In ONE synchronous turn it reads the adapter
 * clock (`evaluatedAt`), copies every resource of the tenant, reads the versioned policy state of
 * an original memory policy store, reads the eligibility evidence (`readEligibleSubjects`) and captures
 * the actor through the identity adapter's synchronous `capturePagePrincipal` (unless the
 * identity offers bracketed evidence instead). No other task can interleave, so the copy,
 * principal and policy share one point; writers are never blocked. The copy is deadline-checked as
 * it goes. An asynchronous fence or identity answer cannot be part of that turn and is unavailable.
 *
 * One turn is not atomic against the application callbacks it runs (the clock, the fence and the
 * capture): one may synchronously reenter this adapter or the policy store (a deletion, grant,
 * publish or restore whose body runs before its first `await`). Both keep a strictly increasing
 * write witness; one that moved between before the first callback and after the last means the
 * copy and the principal need not share a point, and the attempt is `changed` (retried).
 */
function memoryPageBackend(
	states: ReadonlyMap<string, MutableState>,
	clock: SharingClock,
	options: CreateMemorySharingAdapterOptions,
	writes: () => number,
): PageBackend {
	const eligibilityReader = options.readEligibleSubjects;
	return Object.freeze({
		microsecondInstants: false,
		prepare(input: CapturedPageInput) {
			if (input.policyStore !== undefined && !memoryPolicyStateReader(input.policyStore))
				pageUnavailable("policy_evidence_missing");
			// A configured fence without evidence cannot prove a strict page.
			if (options.fenceEligibleSubjects && typeof eligibilityReader !== "function")
				pageUnavailable("identity_evidence_missing");
			return { identityInSnapshot: typeof input.identity.capturePagePrincipal === "function" };
		},
		open(input: CapturedPageInput, deadline: PageDeadline): PageBackendSession {
			let copy: ReadonlyMap<string, MutableState> | undefined;
			/** Keys whose stored resource could not be copied: corrupt if a page examines them. */
			const corrupt = new Set<string>();
			let evaluatedAtMs = 0;
			const examinedExpiries: number[] = [];
			const snapshot = () => copy ?? pageUnavailable("snapshot_unavailable");
			return {
				async begin() {
					const policyWrites =
						input.policyStore === undefined ? undefined : memoryPolicyWrites(input.policyStore);
					const witness = () => `${writes()}:${policyWrites?.() ?? ""}`;
					// Before the first application callback (the clock is one).
					const before = witness();
					const now = readClock(clock);
					if (!Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime()))
						pageUnavailable("snapshot_unavailable");
					evaluatedAtMs = now;
					const evaluatedAt = new Date(now).toISOString();
					// Storage first, then the application's callbacks: the copy and policy state are fixed
					// before any application code runs in this turn.
					const reader =
						input.policyStore === undefined
							? undefined
							: memoryPolicyStateReader(input.policyStore);
					let policyState: ReturnType<NonNullable<typeof reader>> | undefined;
					try {
						policyState = reader?.(input.tenantId);
					} catch {
						// The store could not answer its state for this snapshot: missing policy evidence.
						// Its error (which may name storage details) is not passed on.
						return pageUnavailable("policy_evidence_missing");
					}
					const copied = new Map<string, MutableState>();
					let visited = 0;
					for (const [key, state] of states) {
						visited += 1;
						if (visited % COPY_DEADLINE_STRIDE === 0 && deadline.remainingMs() < 1)
							pageUnavailable("session_expired");
						if (state.tenantId !== input.tenantId) continue;
						const page = pageCopy(state);
						copied.set(key, page.state);
						if (page.corrupt) corrupt.add(key);
					}
					// The adapter's eligibility authority as evidence, in this same turn and judged at
					// evaluatedAt; the runner validates it and seals its dependencies. An application
					// callback, so it is inside the write witness below.
					let eligibility: unknown;
					if (eligibilityReader) {
						let answer: unknown;
						try {
							answer = eligibilityReader({
								tenantId: input.tenantId,
								subjects: Object.freeze([input.subject]),
								evaluatedAt,
							});
						} catch {
							// No evidence; its error is not passed on.
							return pageUnavailable("identity_evidence_missing");
						}
						if (answer instanceof Promise) {
							answer.catch(() => undefined);
							pageUnavailable("identity_evidence_missing");
						}
						// Copied in this turn: a caller-owned object changed later must not reach the page.
						const frozen = captureRepresentable(answer);
						if (!frozen) pageUnavailable("identity_evidence_missing");
						eligibility = frozen.value;
					}
					let captured: unknown;
					const capture = input.identity.capturePagePrincipal;
					if (typeof capture === "function") {
						try {
							captured = capture.call(input.identity, {
								tenantId: input.tenantId,
								subject: input.subject,
								evaluatedAt,
							});
						} catch (error) {
							if (error instanceof AccessListingUnavailableError) throw error;
							// No evidence; the provider's error (which may name identity details) is dropped.
							return pageUnavailable("identity_evidence_missing");
						}
						if (captured instanceof Promise) {
							captured.catch(() => undefined);
							pageUnavailable("identity_evidence_missing");
						}
						// Copy it in this same turn: a caller-owned object mutated by a later microtask
						// must not change the identity this snapshot was taken with.
						const frozen = captureRepresentable(captured);
						if (!frozen) pageUnavailable("unrepresentable_identity");
						captured = frozen.value;
					}
					// After the last: a callback that wrote to this adapter or the policy store tore the
					// copy from the principal (or the policy state from both). Retry the page.
					if (witness() !== before) pageUnavailable("changed");
					copy = copied;
					return {
						evaluatedAt,
						...(typeof capture === "function"
							? { identity: { kind: "capture" as const, snapshot: captured } }
							: {}),
						...(policyState === undefined ? {} : { policyState }),
						// Present whenever a reader answered, even with `undefined`: the runner refuses it.
						...(eligibilityReader ? { eligibility } : {}),
					};
				},
				async listCandidates(request) {
					return candidatePage(snapshot(), request);
				},
				async hydrate(request) {
					const states = snapshot();
					const principalKeys = new Set(request.principals.map(subjectKey));
					return Object.freeze(
						request.resourceIds.map((resourceId) => {
							const key = stateKey(request.tenantId, resourceId);
							const state = states.get(key);
							if (!state || corrupt.has(key))
								throw new ConsistencyUnavailableError("dependency_unavailable");
							// Every projected membership, live or not, must carry a usable expiry: one the
							// filter would silently skip could be the one carrying a deny.
							for (const [memberKey, membership] of state.memberships) {
								if (!principalKeys.has(memberKey) || membership.expiresAt === undefined) continue;
								const expiry = membershipEnd(membership);
								if (!validEpochMs(membership.expiresAt.getTime()) || !Number.isFinite(expiry))
									throw new ConsistencyUnavailableError("dependency_unavailable");
								if (expiry > evaluatedAtMs) examinedExpiries.push(expiry);
							}
							return accessSnapshot(state, evaluatedAtMs, request.principals);
						}),
					);
				},
				async seal({ judged, bracketed, maxLifetimeMs }) {
					const sealedAt = readClock(clock);
					if (
						!Number.isSafeInteger(sealedAt) ||
						sealedAt < evaluatedAtMs ||
						!(sealedAt - evaluatedAtMs < maxLifetimeMs)
					)
						return "session_expired";
					const crossed =
						judged.some((at) => {
							const expiry = Date.parse(at);
							return expiry > evaluatedAtMs && expiry <= sealedAt;
						}) ||
						bracketed.some((at) => Date.parse(at) <= sealedAt) ||
						examinedExpiries.some((expiry) => expiry <= sealedAt);
					return crossed ? "expiry_crossed" : "sealed";
				},
				async commit() {
					copy = undefined;
				},
				abort() {
					copy = undefined;
				},
				settled: Promise.resolve(),
			};
		},
	});
}

/**
 * Deterministic local adapter used by the contract kit; production callers should use PostgreSQL.
 *
 * It holds no transaction and takes no locks, so `requiredEligibleSubjects` is only enforced when
 * `fenceEligibleSubjects` is configured. Without it the adapter reports every subject eligible.
 */
export function createMemorySharingAdapter(
	options: CreateMemorySharingAdapterOptions = {},
): MemorySharingAdapter {
	inheritedInvitationOptIn(options.governanceBinding);
	const clock = options.clock ?? systemClock;
	const states = new Map<string, MutableState>();
	// The highest sharing revision each key has held, kept after a deletion like the SQL adapters'
	// revision floors, so a re-created resource never repeats a revision a stale authorization
	// for its predecessor still expects.
	const revisionFloors = new Map<string, bigint>();
	const audit: StoredAuditEvent[] = [];
	let initializations = 0;
	const lifecycleIdempotency = new Set<string>();
	let warnedFactFence = false;
	/** Strictly increasing count of state writes started, the strict page's write witness. */
	let writes = 0;
	const groupTypes: unknown = options.groupSubjectTypes ?? ["team"];
	if (!Array.isArray(groupTypes) || !groupTypes.every((type) => typeof type === "string"))
		throw new TypeError("groupSubjectTypes must be an array of subject types");
	const groupSubjectTypes: ReadonlySet<string> = new Set(groupTypes as readonly string[]);
	const mutationContext: MemoryMutationContext = Object.freeze({
		options,
		groupSubjectTypes,
		clock,
		states,
	});

	/**
	 * Mirrors `PostgresEligibilityFence`: every supplied subject must still be eligible, and an
	 * absent or non-`true` answer fails closed. Callers which configure no fence opt out entirely.
	 */
	function subjectsEligible(
		tenantId: string,
		subjects: readonly ResourceRef[],
	): boolean | Promise<boolean> {
		const fence = options.fenceEligibleSubjects;
		if (!fence) return true;
		return fence({ tenantId, subjects });
	}

	function policyFence(input: ApplyMutationRequest): ApplyMutationResult | undefined {
		if (!options.fencePolicy) return undefined;
		if (!input.expectedPolicy) return { status: "invalid", reason: "policy_unfenced" };
		const result = options.fencePolicy({
			tenantId: input.tenantId,
			expectedPolicy: input.expectedPolicy,
		});
		if (result === true) return undefined;
		if (result === "policy_generation_changed" || result === "tenant_roles_changed") {
			return { status: "invalid", reason: result };
		}
		return { status: "invalid", reason: "policy_unfenced" };
	}

	const idempotencyRecord = (
		input: ReadMutationIdempotencyRequest,
	): ReadMutationIdempotencyResult => {
		const applied = states
			.get(stateKey(input.tenantId, input.resourceId))
			?.idempotency.get(input.idempotencyKey);
		if (applied === undefined) return { status: "missing" };
		if (applied.fingerprint !== input.idempotencyFingerprint) return { status: "conflict" };
		return {
			status: "already_applied",
			sharingRevision: applied.revision,
			...(applied.policyVersion === undefined ? {} : { policyVersion: applied.policyVersion }),
		};
	};
	const adapter: MemorySharingAdapter = {
		...(options.fencePolicy ? { policyFence: "enforced" as const } : {}),
		...(options.governanceGate ? { governanceGate: options.governanceGate } : {}),
		...(options.governanceBinding ? { governanceBinding: options.governanceBinding } : {}),
		runConsistentPage: createConsistentPageRunner(
			memoryPageBackend(states, clock, options, () => writes),
		),
		seed(seed) {
			const key = stateKey(seed.tenantId, seed.resourceId);
			if (states.has(key)) throw new Error("Resource is already seeded");
			if (groupSubjectTypes.has(seed.owner.type))
				throw new Error("A group principal cannot own a resource");
			if (seed.resource.ref.id !== seed.resourceId) {
				throw new RangeError("Seeded resource ref.id must match resourceId");
			}
			const at = seed.createdAt ?? new Date(clockNow(clock));
			const state = seededState(seed, at);
			const floor = revisionFloors.get(key);
			if (floor !== undefined) state.sharingRevision = (floor + 1n).toString();
			writes += 1;
			states.set(key, state);
			// Seeding starts a new incarnation of the key, with its own identifier, recorded like the
			// SQL adapters' initialization; history never reaches an earlier incarnation's events.
			initializations += 1;
			audit.push(
				storedAuditEvent(
					{
						id: `resource.initialized:${initializations}`,
						tenantId: seed.tenantId,
						resourceType: seed.resource.ref.type,
						resourceId: seed.resourceId,
						actor: seed.owner,
						subject: seed.owner,
						action: "resource.initialized",
						occurredAt: at,
						idempotencyKey: "resource.initialized",
					},
					state.incarnationId,
				),
			);
		},

		async readAccess(input) {
			const requestingPrincipals = captureRequestingPrincipals(input.requestingPrincipals);
			if (requestingPrincipals === null) return undefined;
			const eligibility = subjectsEligible(input.tenantId, input.requiredEligibleSubjects);
			if ((typeof eligibility === "boolean" ? eligibility : await eligibility) !== true)
				return undefined;
			const state = states.get(stateKey(input.tenantId, input.resourceId));
			return state ? accessSnapshot(state, clockNow(clock), requestingPrincipals) : undefined;
		},

		async readAccessBatch(input) {
			if (input.resourceIds.length > MAX_ACCESS_BATCH_SIZE) {
				throw new RangeError(`resourceIds must contain at most ${MAX_ACCESS_BATCH_SIZE} entries`);
			}
			const requestingPrincipals = captureRequestingPrincipals(input.requestingPrincipals);
			if (requestingPrincipals === null) return Object.freeze([]);
			const eligibility = subjectsEligible(input.tenantId, input.requiredEligibleSubjects);
			if ((typeof eligibility === "boolean" ? eligibility : await eligibility) !== true)
				return Object.freeze([]);
			const requested = new Set(input.resourceIds);
			const now = clockNow(clock);
			return Object.freeze(
				[...states.values()]
					.filter((state) => state.tenantId === input.tenantId && requested.has(state.resourceId))
					.map((state) => accessSnapshot(state, now, requestingPrincipals)),
			);
		},

		async readInvitation(input) {
			const invitation = states
				.get(stateKey(input.tenantId, input.resourceId))
				?.invitations.get(input.invitationId);
			return invitation ? cloneInvitation(invitation) : undefined;
		},

		async listPendingInvitations(input) {
			const state = states.get(stateKey(input.tenantId, input.resourceId));
			if (!liveIncarnation(state, input.incarnationId)) return undefined;
			const pending: SharingInvitation[] = [];
			for (const invitation of state?.invitations.values() ?? []) {
				if (invitation.consumedAt || invitation.revokedAt) continue;
				if (input.bounded && pending.length === MAX_PENDING_INVITATIONS) return undefined;
				pending.push(cloneInvitation(invitation));
			}
			return Object.freeze(pending.sort(byCreationThenId));
		},

		async listAuditEvents(input) {
			return auditPage(audit, states.get(stateKey(input.tenantId, input.resourceId)), input);
		},

		async readMutationIdempotency(input: ReadMutationIdempotencyRequest) {
			return idempotencyRecord(input);
		},

		// Reads the in-memory record only and writes nothing; the memory adapter has no hierarchy
		// enrollment to refuse.
		async lookupMutationIdempotency(input: ReadMutationIdempotencyRequest) {
			return idempotencyRecord(input);
		},

		// Counts only the named tenant's states; writes nothing.
		async countRoleUsage(input: { readonly tenantId: string; readonly roles: readonly string[] }) {
			const now = clockNow(clock);
			const roles = [...new Set(input.roles)];
			const counts = new Map(roles.map((role) => [role, { memberships: 0, invitations: 0 }]));
			for (const state of states.values()) {
				if (state.tenantId !== input.tenantId) continue;
				for (const membership of state.memberships.values()) {
					const count = counts.get(membership.role);
					if (count && membershipLive(membership, now)) count.memberships += 1;
				}
				for (const invitation of state.invitations.values()) {
					const count = counts.get(invitation.role);
					if (
						count &&
						!invitation.consumedAt &&
						!invitation.revokedAt &&
						invitation.expiresAt.getTime() > now
					)
						count.invitations += 1;
				}
			}
			return Object.freeze(
				roles.map((role) => Object.freeze({ role, ...(counts.get(role) as object) })),
			) as readonly RoleUsageCount[];
		},

		// One synchronous read of the stored row (expired rows included) after the clock reading,
		// so a reentrant clock callback cannot split the evidence. Writes nothing. A governed
		// command has no flat preview route and answers `undefined`.
		async readCommandPreviewFacts(
			input: SharingCommandPreviewFactsInput,
		): Promise<SharingCommandPreviewFacts | null | undefined> {
			if (
				options.governanceGate &&
				(GOVERNANCE_FOUNDATION_COMMAND_KINDS as readonly string[]).includes(input.mutationKind)
			)
				return undefined;
			const now = clockNow(clock);
			const proposedEnd =
				input.proposedExpiresAt === undefined
					? undefined
					: membershipEnd({ expiresAt: input.proposedExpiresAt });
			if (proposedEnd !== undefined && !Number.isFinite(proposedEnd)) return undefined;
			const state = states.get(stateKey(input.tenantId, input.resourceId));
			if (!state) return null;
			const stored = input.subject ? state.memberships.get(subjectKey(input.subject)) : undefined;
			const invitation = input.invitationId ? state.invitations.get(input.invitationId) : undefined;
			return Object.freeze({
				resourceVersion: state.resourceVersion,
				sharingRevision: state.sharingRevision,
				incarnationId: state.incarnationId,
				...(input.subject
					? {
							membership: Object.freeze({
								stored: stored ? cloneMembership(stored) : null,
								live: stored ? membershipLive(stored, now) : false,
							}),
						}
					: {}),
				...(input.invitationId
					? {
							invitation: Object.freeze({
								status: !invitation
									? ("missing" as const)
									: invitation.consumedAt
										? ("consumed" as const)
										: invitation.revokedAt
											? ("revoked" as const)
											: ("pending" as const),
							}),
						}
					: {}),
				...(proposedEnd === undefined ? {} : { proposedExpiryLive: proposedEnd > now }),
			});
		},

		async applyMutation(request: ApplyMutationRequest): Promise<ApplyMutationResult> {
			const input = captureMutationDates(request);
			assertAuditEventId(input.audit.id);
			const state = states.get(stateKey(input.tenantId, input.resourceId));
			if (!state) return { status: "not_found" };
			const prior = priorMutationResult(state, input);
			if (prior) return prior;
			const fenced = policyFence(input);
			if (fenced) return fenced;
			// Keep synchronous fences on the same turn so reentrant revocations are visible before
			// an outer mutation's final revision check. Await only genuinely asynchronous fences.
			const eligibility = subjectsEligible(input.tenantId, input.requiredEligibleSubjects);
			if ((typeof eligibility === "boolean" ? eligibility : await eligibility) !== true) {
				return { status: "invalid", reason: "identity_ineligible" };
			}
			const authorizationFacts = input.requiredAuthorizationFacts ?? [];
			if (
				authorizationFacts.length > 0 &&
				!options.revalidateAuthorizationFacts &&
				!warnedFactFence
			) {
				warnedFactFence = true;
				console.warn(
					missingFactFenceMessage(
						"memory sharing adapter",
						authorizationFacts,
						"For team facts, pass a revalidateAuthorizationFacts that checks current team membership.",
					),
				);
			}
			if (authorizationFacts.length > 0) {
				const factsValid = options.revalidateAuthorizationFacts
					? options.revalidateAuthorizationFacts({
							tenantId: input.tenantId,
							facts: authorizationFacts,
						})
					: false;
				// Do not simplify to `await factsValid`: awaiting a plain boolean yields a microtask
				// and would let another caller interleave between these checks and the state change.
				// A synchronous revalidation must stay on this turn, like the eligibility fence above.
				if ((typeof factsValid === "boolean" ? factsValid : await factsValid) !== true) {
					return { status: "invalid", reason: "identity_ineligible" };
				}
			}
			// Read the expiry clock before the final revalidation: even a synchronous clock callback
			// can reenter the adapter, and the check below must see whatever it did.
			const now = clockNow(clock);
			const fencedAgain = policyFence(input);
			if (fencedAgain) return fencedAgain;
			// Revalidate after the asynchronous callback, before making any writes.
			// A removed/reseeded resource must not inherit an old authorization snapshot.
			const afterFence = stateChangedSince(states, state, input);
			if (afterFence) return afterFence;
			// Same turn when the gate is synchronous: awaiting a plain refusal would let another
			// caller interleave before this write. A throw or any answer other than `clear` refuses.
			const governed = refuseGovernedDirectMutation(options.governanceGate, state, input);
			if (governed !== undefined) {
				const decided: ApplyMutationResult | undefined =
					typeof (governed as { then?: unknown }).then === "function"
						? await (governed as Promise<ApplyMutationResult | undefined>)
						: (governed as ApplyMutationResult);
				const raced = stateChangedSince(states, state, input);
				if (raced) return raced;
				if (decided) return decided;
			}
			if (input.reliedAuthorityExpiries?.length) {
				const sealedAt = clockNow(clock);
				if (input.reliedAuthorityExpiries.some((at) => !validEpochMs(at) || at <= sealedAt))
					return { status: "conflict" };
				const raced = stateChangedSince(states, state, input);
				if (raced) return raced;
			}
			writes += 1;
			return (
				applyStateMutation(mutationContext, state, input, now) ??
				commitMutation(state, input, audit, now)
			);
		},

		async readOwnerInventory(input) {
			const { tenantId, type, owner, after, limit } = captureOwnerRead(input);
			if (groupSubjectTypes.has(owner.type)) throw new TypeError("Groups cannot own resources");
			const rows = [...states.values()]
				.filter(
					(state) =>
						state.tenantId === tenantId &&
						state.resource.ref.type === type &&
						sameRef(state.ownership.subject, owner) &&
						(after === undefined || compareOwnerIds(state.resourceId, after) > 0),
				)
				.sort((a, b) => compareOwnerIds(a.resourceId, b.resourceId))
				.slice(0, limit + 1)
				.map(({ resourceId, incarnationId, sharingRevision }) => ({
					tenantId,
					resource: { type, id: resourceId },
					owner,
					incarnationId,
					sharingRevision,
				}));
			return { rows, exhausted: rows.length <= limit };
		},

		async listCandidates(input): Promise<AccessibleCandidatePage> {
			return candidatePage(states, input);
		},

		async resourceDeleted(input) {
			const occurredAt = validDate(input.occurredAt);
			const lifecycleKey = JSON.stringify([
				"delete",
				input.tenantId,
				input.resourceId,
				input.idempotencyKey,
			]);
			if (lifecycleIdempotency.has(lifecycleKey)) return "already_applied";
			const key = stateKey(input.tenantId, input.resourceId);
			const state = states.get(key);
			if (!state) return "not_found";
			// The deletion is recorded under the incarnation it ends, so it never lists afterwards.
			const deleted = storedAuditEvent(
				{
					id: deletedEventId(input.idempotencyKey),
					tenantId: input.tenantId,
					resourceType: state.resource.ref.type,
					resourceId: input.resourceId,
					actor: input.actor,
					action: "resource.deleted",
					occurredAt,
					idempotencyKey: input.idempotencyKey,
				},
				state.incarnationId,
			);
			const held = BigInt(state.sharingRevision);
			if (held > (revisionFloors.get(key) ?? 0n)) revisionFloors.set(key, held);
			writes += 1;
			states.delete(key);
			lifecycleIdempotency.add(lifecycleKey);
			audit.push(deleted);
			return "applied";
		},

		async resourceMoved(_input) {
			return "unsupported";
		},

		readAudit() {
			return Object.freeze(audit.map((stored) => cloneAuditEvent(stored.event)));
		},

		async pruneSettledRecords(input) {
			const request = capturePruneSettledRecordsInput(input);
			const cutoffs = pruneCutoffs(request, clockNow(clock));
			const scoped = [...states.values()].filter(
				(state) => request.tenantId === undefined || state.tenantId === request.tenantId,
			);
			let idempotency = 0;
			if (cutoffs.idempotency) {
				const before = cutoffs.idempotency.getTime();
				const doomed = scoped
					.flatMap((state) =>
						[...state.idempotency].map(([key, record]) => ({ state, key, at: record.createdAt })),
					)
					.filter((entry) => entry.at < before)
					.sort((left, right) => left.at - right.at)
					.slice(0, request.limit);
				for (const entry of doomed) entry.state.idempotency.delete(entry.key);
				idempotency = doomed.length;
			}
			let invitations = 0;
			if (cutoffs.invitations) {
				const before = cutoffs.invitations;
				const doomed = scoped
					.flatMap((state) =>
						[...state.invitations].map(([key, invitation]) => ({ state, key, invitation })),
					)
					.filter((entry) => invitationSettledBefore(entry.invitation, before))
					.sort(
						(left, right) =>
							left.invitation.createdAt.getTime() - right.invitation.createdAt.getTime(),
					)
					.slice(0, request.limit);
				for (const entry of doomed) entry.state.invitations.delete(entry.key);
				invitations = doomed.length;
			}
			return pruneResult(request, cutoffs, { idempotency, invitations });
		},

		advanceResourceVersion(input) {
			const state = states.get(stateKey(input.tenantId, input.resourceId));
			if (!state) throw new Error("Unknown resource");
			const resourceVersion = (BigInt(state.resourceVersion) + 1n).toString();
			writes += 1;
			state.resource = detachedResource(input.resource);
			state.resourceVersion = resourceVersion;
		},
	};
	return Object.freeze(adapter);
}
