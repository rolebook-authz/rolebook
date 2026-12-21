import type { ResourceRef, RoleAssignment } from "@rolebook/core";
import {
	bindPrincipal,
	canonicalOutcome,
	deniedWithoutAccess,
	flatDecisionRefused,
	lacksResourcePermission,
	principalFor,
	readState,
	requestingPrincipals,
	resourceConfiguration,
	type SharingAccess,
} from "./access.js";
import {
	type CapturedSharingCommand,
	captureSharingCommand,
	commandFingerprintPayload,
	memberSubjectOf,
	validAuditEventId,
	validOpaqueId,
} from "./commands.js";
import {
	assignmentApplies,
	actorCoversRole,
	temporalCeiling,
	type DelegationChange,
	factDeadlines,
	identityAssignmentEnds,
	membershipEnd,
	type DelegatingActor,
	roleHasDeny,
} from "./delegation.js";
import { validEpochMs } from "./epoch.js";
import {
	carryFactExpiryLookup,
	createFactExpiryObservation,
	type FactExpiryObservations,
	mergeFactExpiryObservations,
	observedFactExpiries,
	type SealedFactPrincipal,
	sealPrincipalFactExpiries,
} from "./fact-expiry-seal.js";
import { isGovernedExecutionKey } from "./governance-foundation-state.js";
import { GOVERNANCE_FOUNDATION_COMMAND_KINDS } from "./governance-foundation-types.js";
import { inheritedInvitationsSafe } from "./governance-invitations.js";
import {
	applyGraphSnapshotPrincipal,
	attachGraphSnapshotDecision,
	graphSnapshotDecision,
	graphSnapshotInspected,
	GROUP_LINEAGE_FACT_TYPE,
	GROUP_MEMBER_FACT_TYPE,
	isUnqualifiedGraphSnapshot,
	markUnqualifiedGraphSnapshot,
} from "./group-graph-facts.js";
import { hierarchyMutationEntry } from "./hierarchy-mutation-entry.js";
import { runEnrolledMutation } from "./hierarchy-mutation-runner.js";
import {
	attachInheritedEvidence,
	hierarchyReadEntry,
	hierarchyReadRuntime,
	inheritedEvidence,
} from "./hierarchy-runtime.js";
import {
	DelegationUnavailableError,
	HierarchyUnavailableError,
	InheritedScopeUnsupportedError,
} from "./hierarchy-structure.js";
import {
	beginBoundAttempt,
	boundInvocationActive,
	clearBoundProof,
	MembershipBridgeError,
	refuseBoundRoute,
	requireBoundProof,
	sealBoundPlan,
} from "./membership-bridge.js";
import {
	bindMutationHooks,
	type MutationTransactionHooks,
	remainingMutationBudget,
	waitWithinMutationBudget,
} from "./mutation-transaction.js";
import {
	boundCommandPlan,
	boundMutationPlan,
	type createMutationPreparation,
	type PreparationPorts,
	type InvitationCandidate,
	ineligibleInvitationRecipient,
	invalidMutation,
	mutationAuditEvent,
	mutationSubject,
	type PreparedMutation,
} from "./mutations.js";
import { dedupeRefs, sameRef } from "./refs.js";
import type { SharingDiagnosticsSink } from "./sharing-diagnostics.js";
import type {
	ApplyMutationRequest,
	ApplyMutationResult,
	ReadMutationIdempotencyResult,
	ResourceKey,
	SharingAccessSnapshot,
	SharingClock,
	SharingCommand,
	SharingExecutionLookupResult,
	SharingIdGenerator,
	SharingMembership,
	SharingMutationResult,
	SharingResourceConfiguration,
	SharingResourceConfigurations,
	TenantContext,
	TenantPrincipal,
	TransactionalAuthorizationFact,
} from "./types.js";

const MUTATION_BACKOFF_BASE_MS = 5;
const MUTATION_BACKOFF_CAP_MS = 50;
const MAX_MUTATION_BACKOFF_MS = 1_000;

/** Everything `execute` needs beyond the shared access context. */
export interface MutationExecution {
	readonly access: SharingAccess;
	readonly clock: SharingClock;
	readonly ids: SharingIdGenerator;
	readonly retries: number;
	readonly backoffMs: (retry: number) => number;
	readonly wait: (milliseconds: number) => Promise<void>;
	readonly prepareMutation: ReturnType<typeof createMutationPreparation>;
	/** The factory's diagnostics sink (retry events only); never read by the retry decision. */
	readonly diagnostics?: SharingDiagnosticsSink;
}

/**
 * A whole number of milliseconds drawn uniformly from zero to 5 ms doubled per retry, capped at
 * 50 ms. Randomizing the whole interval, rather than adding jitter to a fixed delay, is what stops
 * writers that conflicted with each other from retrying in lockstep and conflicting again.
 */
export function jitteredMutationBackoffMs(retry: number): number {
	const ceiling = Math.min(MUTATION_BACKOFF_CAP_MS, MUTATION_BACKOFF_BASE_MS * 2 ** (retry - 1));
	return Math.floor(Math.random() * (ceiling + 1));
}

export function timerWait(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// Read only the fields of the observed variant. Verification and publication must use
// the same values even when an adapter returns accessors.
function captureSuccess<S extends "applied" | "already_applied">(
	status: S,
	result: { readonly sharingRevision: string; readonly policyVersion?: string },
) {
	const { sharingRevision, policyVersion } = result;
	return Object.freeze({
		status,
		sharingRevision,
		...(policyVersion === undefined ? {} : { policyVersion }),
	});
}

function captureApplyResult(result: ApplyMutationResult): ApplyMutationResult {
	const { status } = result;
	if (status === "applied" || status === "already_applied") return captureSuccess(status, result);
	if (status === "invalid") return Object.freeze({ status, reason: result.reason });
	return Object.freeze({ status });
}

function captureReplayResult(result: ReadMutationIdempotencyResult): ReadMutationIdempotencyResult {
	const { status } = result;
	return status === "already_applied" ? captureSuccess(status, result) : Object.freeze({ status });
}

function successfulMutation(
	result: Extract<ApplyMutationResult, { status: "applied" | "already_applied" }>,
	invitation?: { readonly id: string; readonly token: string },
	policyVersion?: string,
): SharingMutationResult {
	// Raw invitation secrets are never persisted. An idempotent replay can confirm that the
	// original issue command committed, but must not return a freshly generated, unbound token.
	const issuedInvitation = result.status === "applied" ? invitation : undefined;
	const reported =
		result.policyVersion ?? (result.status === "applied" ? policyVersion : undefined);
	return Object.freeze({
		ok: true,
		code: result.status === "applied" ? "APPLIED" : "ALREADY_APPLIED",
		sharingRevision: result.sharingRevision,
		...(issuedInvitation ? { invitation: issuedInvitation } : {}),
		...(reported === undefined ? {} : { policyVersion: reported }),
	});
}

type AdapterRejectionReason = Extract<ApplyMutationResult, { status: "invalid" }>["reason"];
type InvalidMutationCode = Extract<SharingMutationResult, { ok: false }>["code"];

/** The public code for each adapter rejection. A reason missing here is a compile error. */
const ADAPTER_REJECTION_CODES = Object.freeze({
	last_owner: "OWNER_TRANSFER_REQUIRED",
	group_owner: "GROUP_CANNOT_OWN",
	member_exists: "MEMBER_ALREADY_EXISTS",
	invitation_unavailable: "INVITATION_UNAVAILABLE",
	invitation_recipient_mismatch: "INVITATION_RECIPIENT_MISMATCH",
	identity_ineligible: "NOT_TENANT_MEMBER",
	policy_generation_changed: "POLICY_GENERATION_CHANGED",
	tenant_roles_changed: "TENANT_ROLES_CHANGED",
	policy_unfenced: "POLICY_UNAVAILABLE",
	hierarchy_unavailable: "HIERARCHY_UNAVAILABLE",
	delegation_unavailable: "DELEGATION_UNAVAILABLE",
	inherited_scope_unsupported: "INHERITED_SCOPE_UNSUPPORTED",
	governance_required: "GOVERNANCE_REQUIRED",
} as const satisfies Record<AdapterRejectionReason, InvalidMutationCode>);

/** A storage adapter answered a rejection reason outside its closed contract. */
export class AdapterContractError extends Error {
	constructor() {
		super("storage adapter returned a rejection reason outside its contract");
		this.name = "AdapterContractError";
	}
}

function adapterRejectionCode(reason: AdapterRejectionReason): InvalidMutationCode {
	// R6 §7: a reason outside the adapter contract never becomes an ordinary refusal such as
	// OWNER_TRANSFER_REQUIRED. The adapter reported no effect; this fails loudly instead.
	if (typeof reason === "string" && Object.hasOwn(ADAPTER_REJECTION_CODES, reason))
		return ADAPTER_REJECTION_CODES[reason];
	throw new AdapterContractError();
}

function adapterFailure(result: ApplyMutationResult): SharingMutationResult | undefined {
	if (result.status === "not_found") return invalidMutation("NOT_FOUND_OR_DENIED");
	if (result.status === "invalid") return invalidMutation(adapterRejectionCode(result.reason));
	return undefined;
}

/**
 * The facts a storage adapter must revalidate for this mutation. Facts about the subject itself
 * always travel, and mapped workspace assignments require at least one of them. A group fact
 * travels only when its group can affect this mutation: the group holds a membership on the
 * resource (unless the owner's recovery decision left memberships out), it is the subject of one
 * of the principal's assignments (a group rule at workspace or ancestor scope), or the mutation
 * accepts an invitation on the group's behalf. Every such group
 * must carry at least one fact tagged with it; a relevant group without one makes the mutation
 * unfenceable, so it is refused. A user in many teams therefore fences only the teams that matter
 * here, and a concurrent change to an unrelated team cannot fail the mutation.
 */
export function authorizationFactsForMutation(
	principal: TenantPrincipal,
	tenantId: string,
	relevantGroups: readonly ResourceRef[],
): readonly TransactionalAuthorizationFact[] | undefined {
	const facts = principal.authorizationFacts ?? [];
	const groups = principal.groups ?? [];
	const required: TransactionalAuthorizationFact[] = [];
	// Each fact's observable `group`, read exactly once in the loop below (a
	// provider getter included) and judged from this capture thereafter.
	const requiredGroups: (ResourceRef | undefined)[] = [];
	let subjectFacts = 0;
	// Presence and validity judge one observation of each end: on a sealed
	// principal it is the authorization observation itself, read from the
	// seal lookup without touching the original object's `expiresAt`; a
	// fact with no seal observation is a missing required observation and
	// the selection is refused. On an unsealed principal each distinct
	// fact object is read live once for this selection.
	const observedEnds = observedFactExpiries(principal);
	if (observedEnds === undefined) return undefined;
	for (const [index, fact] of facts.entries()) {
		const end: unknown = observedEnds[index];
		if (
			(end !== undefined && !validEpochMs(end)) ||
			typeof fact.type !== "string" ||
			fact.type.length === 0 ||
			fact.tenantId !== tenantId ||
			!sameRef(fact.subject, principal.subject)
		) {
			return undefined;
		}
		const group = fact.group;
		if (group === undefined) {
			subjectFacts += 1;
			required.push(fact);
			requiredGroups.push(undefined);
			continue;
		}
		if (!groups.some((candidate) => sameRef(candidate, group))) return undefined;
		// Flat group facts still travel only when that group can affect this mutation. Nested
		// lineage and member facts are the complete set: omitting one would hide an ancestor.
		const nested = fact.type === GROUP_LINEAGE_FACT_TYPE || fact.type === GROUP_MEMBER_FACT_TYPE;
		if (nested || relevantGroups.some((candidate) => sameRef(candidate, group))) {
			required.push(fact);
			requiredGroups.push(group);
		}
	}
	if (principal.assignments.length > 0 && subjectFacts === 0) return undefined;
	// Every group that can affect this mutation must be fenceable. A relevant group the identity
	// adapter reported without a fact tagged with it would contribute its rules unfenced, so a
	// concurrent removal from that group could not close the mutation: refuse instead.
	for (const group of relevantGroups) {
		if (!requiredGroups.some((candidate) => candidate !== undefined && sameRef(candidate, group)))
			return undefined;
	}
	return Object.freeze(required);
}

/**
 * The groups whose membership can affect a mutation on this snapshot, apart
 * from the group an invitation consumption is addressed to (known only once
 * the mutation is prepared): see `authorizationFactsForMutation`. Copied
 * references, so a caller may capture the answer at authorization time and
 * judge the prepared mutation against it after the preparation `await`s.
 */
function groupsAffectingMutationBase(
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
	memberships = true,
): readonly ResourceRef[] {
	const groups = principal.groups ?? [];
	// sharing.inheritance/1 (contract OR-5): on an inherited snapshot a group's rows on any
	// ancestor contribute rules too, and stay in the binding even under owner recovery, so such a
	// group must be fenced like one holding a row on the target.
	const evidence = inheritedEvidence(state);
	const target = evidence?.snapshot.chain[0]?.ref;
	const ancestorRows =
		evidence === undefined
			? []
			: evidence.snapshot.memberships.filter(
					(membership) => target === undefined || !sameRef(membership.scope, target),
				);
	return Object.freeze(
		groups
			.filter(
				(group) =>
					(memberships &&
						state.memberships.some((membership) => sameRef(membership.subject, group))) ||
					ancestorRows.some((membership) => sameRef(membership.subject, group)) ||
					// A group assignment contributes rules without any stored resource membership.
					principal.assignments.some((assignment) =>
						assignmentApplies(state.resource, [group], assignment),
					),
			)
			.map((group) => copyRef(group)),
	);
}

/** `base` plus the group an invitation consumption is addressed to, when it is one of `groups`. */
function withConsumptionGroup(
	base: readonly ResourceRef[],
	groups: readonly ResourceRef[] | undefined,
	mutation: PreparedMutation["mutation"],
): readonly ResourceRef[] {
	if (mutation.kind !== "consumeInvitation") return base;
	let consumed: ResourceRef | undefined;
	for (const group of groups ?? []) {
		if (sameRef(mutation.subject, group)) {
			consumed = group;
			break;
		}
	}
	if (consumed === undefined) return base;
	for (const group of base) if (sameRef(group, consumed)) return base;
	return Object.freeze([...base, copyRef(consumed)]);
}

/** The groups whose membership can affect this mutation; see `authorizationFactsForMutation`. */
function groupsAffectingMutation(
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
	mutation: PreparedMutation["mutation"],
	memberships = true,
): readonly ResourceRef[] {
	return withConsumptionGroup(
		groupsAffectingMutationBase(principal, state, memberships),
		principal.groups,
		mutation,
	);
}

/**
 * Seal one authorization observation of a snapshot's effective principal:
 * on an inherited snapshot the binding judges the evidence principal, not
 * the principal the caller presented, so that principal's fact list is
 * sealed and re-attached on a detached copy of the snapshot (the graph
 * decision carried over with it). The adapter's own snapshot object is
 * never rewritten — a shared snapshot served again later keeps its own
 * evidence — and a flat snapshot is returned unchanged. When the evidence
 * principal IS the presented principal, its seal is the presented party's
 * own, passed in as `presentedSeal`, so its facts are still observed once.
 * Sealing only snapshots the list and records the expiry lookup on the
 * wrapper: the evidence principal's subject and fact objects travel as
 * their originals.
 */
export function sealEffectiveState(
	state: SharingAccessSnapshot,
	presented: TenantPrincipal,
	presentedSeal: SealedFactPrincipal,
): {
	readonly state: SharingAccessSnapshot;
	readonly effectiveSeal: SealedFactPrincipal | undefined;
} {
	const evidence = inheritedEvidence(state);
	if (!evidence) return Object.freeze({ state, effectiveSeal: undefined });
	// `effectiveSeal` is only a DISTINCT principal's seal: when the evidence
	// principal is the presented one, the presented seal already covers it.
	const distinct = evidence.principal !== presented;
	// The effective principal is the SAME party's same observation: it
	// seals under the presented seal's explicit observation, so a fact
	// object both wrappers list is observed once for this party and turn,
	// while a fact unique to the effective wrapper is observed as it seals.
	const seal = distinct
		? sealPrincipalFactExpiries(evidence.principal, presentedSeal.observation)
		: presentedSeal;
	const effectiveSeal = distinct ? seal : undefined;
	if (seal.principal === evidence.principal) return Object.freeze({ state, effectiveSeal });
	const copy: SharingAccessSnapshot = Object.freeze({ ...state });
	attachInheritedEvidence(copy, { ...evidence, principal: seal.principal });
	const decision = graphSnapshotDecision(state);
	if (decision) attachGraphSnapshotDecision(copy, decision);
	if (isUnqualifiedGraphSnapshot(state)) markUnqualifiedGraphSnapshot(copy);
	return Object.freeze({ state: copy, effectiveSeal });
}

/**
 * The actor principal as authorization observed it, detached from every
 * provider-owned container later code re-reads across the preparation
 * `await`s: the subject and tenant-scope references, the group list, and
 * the assignment and fact arrays. The fact OBJECTS travel unchanged, as the
 * adapter contract requires (`TransactionalAuthorizationFact` is transported
 * verbatim for the adapter to revalidate, and internal graph facts carry
 * identity-keyed audit metadata); sealing the array still stops facts being
 * added, removed, or swapped after authorization, and the fence selection
 * reads each fact's observable `group` exactly once. Preparation, the
 * group-deny ownership check, the transaction fences and the audit event
 * all judge this capture, so in-place mutation of the resolved principal
 * while the target is being resolved cannot rewrite the actor or its groups.
 */
function captureAuthorizedPrincipal(
	principal: TenantPrincipal,
	actor: ResourceRef,
): TenantPrincipal {
	// The full subject, attributes included (Core spreads them into the
	// `subject.*` fact root and recipient matching reads them), with the
	// reference itself bound to the authorization-time observation.
	const subject = Object.freeze({
		...principal.subject,
		type: actor.type,
		id: actor.id,
		...(principal.subject.attributes === undefined
			? {}
			: { attributes: Object.freeze({ ...principal.subject.attributes }) }),
	});
	// A capture derived from a sealed principal carries its seal lookup:
	// the copied fact array lists the same original objects, so the
	// identity-keyed observations stay the ones selection must judge.
	return carryFactExpiryLookup(
		principal,
		Object.freeze({
			eligible: principal.eligible,
			subject,
			tenantScope: copyRef(principal.tenantScope),
			assignments: Object.freeze([...principal.assignments]),
			...(principal.assignmentExpiries === undefined
				? {}
				: { assignmentExpiries: Object.freeze([...principal.assignmentExpiries]) }),
			...(principal.authorizationFacts === undefined
				? {}
				: { authorizationFacts: Object.freeze([...principal.authorizationFacts]) }),
			...(principal.attributes === undefined ? {} : { attributes: principal.attributes }),
			...(principal.group === true ? { group: true as const } : {}),
			...(principal.groups === undefined
				? {}
				: { groups: Object.freeze(principal.groups.map((group) => copyRef(group))) }),
		}),
	);
}

/**
 * The principal the synchronous authorization itself judges, before any
 * `await`: the group, assignment, and fact LISTS are snapshotted (their
 * elements the original objects), but the subject — its `attributes`
 * included — is the ORIGINAL object the identity resolution produced,
 * unflattened and unread here beyond taking the reference. Core therefore
 * snapshots the effective actor subject exactly as presented: an
 * accessor-bearing or otherwise unplain `attributes` value is Core's
 * ordinary refusal, judged by Core in the authorization order (replay
 * verdicts included), never laundered into plain data or read eagerly by
 * a capture running ahead of it. The authorization-time copies later
 * phases rest on are taken separately, once authorization has passed:
 * the copied actor/owner references every caller holds, and
 * `captureAuthorizedPrincipal` for preparation, the fences, and the
 * audit event. A seal lookup on the source is carried onto this wrapper.
 */
function captureDecisionPrincipal(principal: TenantPrincipal): TenantPrincipal {
	return carryFactExpiryLookup(
		principal,
		Object.freeze({
			eligible: principal.eligible,
			subject: principal.subject,
			tenantScope: copyRef(principal.tenantScope),
			assignments: Object.freeze([...principal.assignments]),
			...(principal.assignmentExpiries === undefined
				? {}
				: { assignmentExpiries: Object.freeze([...principal.assignmentExpiries]) }),
			...(principal.authorizationFacts === undefined
				? {}
				: { authorizationFacts: Object.freeze([...principal.authorizationFacts]) }),
			...(principal.attributes === undefined ? {} : { attributes: principal.attributes }),
			...(principal.group === true ? { group: true as const } : {}),
			...(principal.groups === undefined
				? {}
				: { groups: Object.freeze(principal.groups.map((group) => copyRef(group))) }),
		}),
	);
}

export function validateMutationCommand(
	command: CapturedSharingCommand,
	configuration: SharingResourceConfiguration,
	actor: ResourceRef,
): SharingMutationResult | undefined {
	if (
		command.kind === "leave" &&
		(!Object.hasOwn(configuration, "allowLeave") || configuration.allowLeave !== true)
	)
		return invalidMutation("NOT_FOUND_OR_DENIED");
	const role = "role" in command ? command.role : undefined;
	if (role !== undefined && !Object.hasOwn(configuration.memberRoles, role)) {
		return invalidMutation("ROLE_NOT_ALLOWED");
	}
	if (
		command.kind === "transferOwnership" &&
		command.formerOwnerRole !== undefined &&
		!Object.hasOwn(configuration.memberRoles, command.formerOwnerRole)
	) {
		return invalidMutation("ROLE_NOT_ALLOWED");
	}
	if (
		(command.kind === "grantRole" ||
			command.kind === "changeRole" ||
			command.kind === "revokeMember") &&
		sameRef(actor, command.subject)
	) {
		return invalidMutation("SELF_PROMOTION");
	}
	return undefined;
}

/** Every replay port, including transaction-bound ports, must attest this exact read. */
async function readIdempotencyReplay(
	configuration: SharingResourceConfiguration,
	context: TenantContext,
	command: CapturedSharingCommand,
	idempotencyFingerprint: string,
	ports?: MutationPorts,
): Promise<ReadMutationIdempotencyResult> {
	const bound = boundInvocationActive();
	if (bound) clearBoundProof(configuration.adapter);
	const replay = captureReplayResult(
		ports
			? await ports.readReplay(configuration, context, command, idempotencyFingerprint)
			: await readAdapterReplay(configuration, context, command, idempotencyFingerprint),
	);
	if (bound && replay.status === "already_applied")
		requireBoundProof(configuration.adapter, ["replay"], replay.sharingRevision);
	return replay;
}

const readAdapterReplay: MutationPorts["readReplay"] = (
	configuration,
	context,
	command,
	idempotencyFingerprint,
) =>
	configuration.adapter.readMutationIdempotency({
		tenantId: context.tenantId,
		resourceId: command.resource.id,
		idempotencyKey: command.idempotencyKey,
		idempotencyFingerprint,
	});

/**
 * The read that produced `state` already expanded this snapshot's team closure. Apply that
 * decision before any group check. A principal that has no decision (flat, or no graph row)
 * is unchanged. Applying the same decision twice is stable.
 *
 * ROLEBOOK-111: a graph read replaces requested team principals with the directory's lineage, so a
 * `changeRole`/`revokeMember`/`leave` snapshot is usable only when its decision attests that the changed
 * member's own row was read (selected exactly, or every row unprojected). Without that attestation
 * (a forwarding adapter that copied the input and dropped Sharing's read mark, or an adapter that
 * predates it) the member's current role may be missing and the delegation ceiling would see
 * nothing to take away. That fails closed as `HIERARCHY_UNAVAILABLE (lineage_invalid)`, before any
 * check or effect. A snapshot without a graph decision selected the requested member as given.
 */
function qualifyGraphPrincipal(
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
	member: ResourceRef | undefined,
): TenantPrincipal {
	const decision = graphSnapshotDecision(state);
	if (boundInvocationActive() && (decision !== undefined || isUnqualifiedGraphSnapshot(state)))
		throw new MembershipBridgeError("UNSUPPORTED_ROUTE", "groupGraph");
	if (!decision) {
		if (isUnqualifiedGraphSnapshot(state)) throw new HierarchyUnavailableError("lineage_invalid");
		return principal;
	}
	if (member !== undefined && !graphSnapshotInspected(decision, member))
		throw new HierarchyUnavailableError("lineage_invalid");
	return applyGraphSnapshotPrincipal(principal, decision);
}

/**
 * An actor cannot change a membership or address an invitation to a group they currently belong
 * to: through that group it would be their own access. This is the group form of the direct
 * self-promotion check, evaluated against the freshly resolved principal on every attempt.
 */
function targetsOwnGroup(command: CapturedSharingCommand, principal: TenantPrincipal): boolean {
	const target =
		command.kind === "grantRole" || command.kind === "changeRole" || command.kind === "revokeMember"
			? command.subject
			: command.kind === "issueInvitation" && command.recipient.type === "subject"
				? command.recipient.subject
				: undefined;
	return target !== undefined && (principal.groups ?? []).some((group) => sameRef(group, target));
}

/** Whether the principal owns the resource. A group never owns, so only the subject is compared. */
function isOwner(state: SharingAccessSnapshot, principal: TenantPrincipal): boolean {
	return sameRef(state.ownership.subject, principal.subject);
}

/**
 * The owner's recovery: removing or changing a membership is decided from ownership and the
 * identity adapter's assignments alone, so a deny that reaches the owner through a group's
 * membership, attached by a less-trusted actor, can never stop the owner from removing it.
 */
function ownerRecovery(
	command: CapturedSharingCommand,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
): boolean {
	return (
		(command.kind === "revokeMember" || command.kind === "changeRole") && isOwner(state, principal)
	);
}

/** The policy role a member role label maps to, looked up as an own property only. */
function memberPolicyRole(
	configuration: SharingResourceConfiguration,
	label: string,
): string | undefined {
	return Object.hasOwn(configuration.memberRoles, label)
		? configuration.memberRoles[label]
		: undefined;
}

/**
 * Revoking a group's membership removes that group's rules from every member, the actor included.
 * When the group's role allows only, that can only reduce the actor's own access, so an actor may
 * un-share a resource from a group they belong to. When the role carries a deny, removing it could
 * raise the actor's own access, so it remains self-promotion, exactly as for a direct membership.
 * The owner is exempt: a deny that reaches the owner through a group must always be removable.
 */
function selfRevocationThroughGroup(
	access: SharingAccess,
	command: CapturedSharingCommand,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
): SharingMutationResult | undefined {
	if (command.kind !== "revokeMember" || isOwner(state, principal)) return undefined;
	const target = command.subject;
	if (!targetsOwnGroup(command, principal)) return undefined;
	const membership = state.memberships.find((candidate) => sameRef(candidate.subject, target));
	if (!membership) return undefined;
	const role = memberPolicyRole(configuration, membership.role);
	return role === undefined || roleHasDeny(access.policy, role)
		? invalidMutation("SELF_PROMOTION")
		: undefined;
}

/**
 * The authorization instant of one attempt as immutable epoch milliseconds: an
 * inherited read point's `evaluatedAt` where the snapshot carries one, else one
 * reading of the configured clock, reduced to a number the moment it is read.
 * A clock may return the same provider-owned `Date` on every call and mutate it
 * later; only the extracted number is ever kept, so no later mutation can move
 * the instant authorization, its dependent checks, or the audit event refer to.
 */
function authorizationInstant(state: SharingAccessSnapshot, clock: SharingClock): number {
	const inherited = inheritedEvidence(state);
	return inherited ? Date.parse(inherited.readPoint.evaluatedAt) : clock.now().getTime();
}

/** A clock pinned to one immutable instant, handing out a detached `Date` per call. */
function pinnedClock(instant: number): SharingClock {
	return Object.freeze({ now: () => new Date(instant) });
}

/** A frozen copy of one reference, detached from the provider-owned original. */
function copyRef(ref: ResourceRef): ResourceRef {
	return Object.freeze({ type: ref.type, id: ref.id });
}

/**
 * The synchronous verdict of `authorizeMutationSynchronously`: either settled
 * (`undefined` authorized, or a refusal/success result), or decidable only once
 * the idempotency record is read. A `replay` verdict is returned ONLY on paths
 * that always end with that read (a denied leave or own-group revocation, a transfer the
 * actor may not freshly make), and its `finish` judges exclusively what was
 * observed synchronously — the decision and the precomputed denial — so a
 * provider mutation during the replay read cannot rewrite the answer, and the
 * authorized path never crosses an `await` before its dependent checks run.
 */
type SynchronousAuthorization =
	| { readonly kind: "settled"; readonly result: SharingMutationResult | undefined }
	| {
			readonly kind: "replay";
			readonly finish: (replay: ReadMutationIdempotencyResult) => SharingMutationResult;
	  };

/**
 * Only the target resource's direct row can be left. Even a conditional or inherited deny
 * could protect access granted elsewhere, so removing one is never a self-service operation.
 */
function authorizeLeave(
	access: SharingAccess,
	actor: ResourceRef,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	expiries: Set<number>,
): SharingMutationResult | undefined {
	if (!sameRef(principal.subject, actor)) return invalidMutation("NOT_TENANT_MEMBER");
	if (sameRef(state.ownership.subject, actor)) return invalidMutation("OWNER_TRANSFER_REQUIRED");
	const rows = state.memberships.filter((row) => sameRef(row.subject, actor));
	const [membership] = rows;
	if (!membership || rows.length !== 1) return invalidMutation("NOT_FOUND_OR_DENIED");
	const now = access.clock.now().getTime();
	const end = membershipEnd(membership);
	if (!validEpochMs(now) || !(end > now)) return invalidMutation("NOT_FOUND_OR_DENIED");
	const label = membership.role;
	const role = typeof label === "string" ? memberPolicyRole(configuration, label) : undefined;
	if (role === undefined || roleHasDeny(access.policy, role))
		return invalidMutation("SELF_PROMOTION");
	// Keep the hierarchy, expiry and Core input checks. Either ordinary decision is valid here:
	// the actor needs no management permission to give up a deny-free membership.
	const binding = bindPrincipal(access, configuration, state, principal);
	const decision = binding?.bound.check({
		permission: configuration.management.members,
		resource: state.resource,
	});
	if (canonicalOutcome(decision) === undefined) return invalidMutation("NOT_FOUND_OR_DENIED");
	// A revoke can clean up an expired row, but a leave must still be live at the writer's seal.
	if (end !== Infinity) expiries.add(Math.floor(end));
	return undefined;
}

function authorizeMutationSynchronously(
	access: SharingAccess,
	actor: ResourceRef,
	command: CapturedSharingCommand,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	expiries: Set<number>,
): SynchronousAuthorization {
	const settled = (result: SharingMutationResult | undefined): SynchronousAuthorization =>
		Object.freeze({ kind: "settled" as const, result });
	if (command.kind === "acceptInvitation") return settled(undefined);
	if (command.kind === "leave") {
		const denial = authorizeLeave(access, actor, configuration, state, principal, expiries);
		if (!denial) return settled(undefined);
		// A successful leave removed its own authority. Only this actor's exact replay may
		// override the fresh denial; a different fingerprint must not disclose a stored key.
		return Object.freeze({
			kind: "replay" as const,
			finish: (replay) =>
				replay.status === "already_applied" ? successfulMutation(replay) : denial,
		});
	}
	const permission =
		command.kind === "transferOwnership"
			? configuration.management.ownership
			: command.kind === "issueInvitation" || command.kind === "revokeInvitation"
				? configuration.management.invitations
				: configuration.management.members;
	const membershipEnds = new Map<RoleAssignment, number>();
	const binding = bindPrincipal(access, configuration, state, principal, {
		membershipEnds,
		memberships: !ownerRecovery(command, state, principal),
	});
	const decision = binding?.bound.check({ permission, resource: state.resource });
	if (decision?.allowed && binding) {
		for (const assignment of binding.assignments) {
			const end = membershipEnds.get(assignment);
			if (end !== undefined && end !== Infinity) expiries.add(Math.floor(end));
		}
	}
	// On an own-group command, the target membership itself cannot justify disclosing existence.
	// Keep FORBIDDEN for a caller who already holds an effective resource permission.
	const denied = () => {
		const hideExistence = targetsOwnGroup(command, principal)
			? lacksResourcePermission
			: deniedWithoutAccess;
		return invalidMutation(
			hideExistence(access, configuration, state, principal) ? "NOT_FOUND_OR_DENIED" : "FORBIDDEN",
		);
	};
	if (command.kind !== "transferOwnership") {
		if (decision?.allowed) return settled(undefined);
		// Un-sharing from one's own group can remove the very permission that allowed it, so a
		// same-key retry of a committed revocation is denied now. Replay it instead of reporting
		// FORBIDDEN; the fingerprint binds the key to this actor, tenant, and command.
		if (command.kind === "revokeMember" && targetsOwnGroup(command, principal)) {
			// The denial is computed NOW, from the observed evidence: only this actor's own
			// committed revocation replays (the fingerprint binds the key to the actor, so no
			// other caller gets this answer — it still tells the actor whether the resource
			// exists, a documented exception that keeps the retry idempotent), and a key that
			// another command recorded is no replay and is denied like any other attempt.
			const denial = denied();
			return Object.freeze({
				kind: "replay" as const,
				finish: (replay) =>
					replay.status === "already_applied" ? successfulMutation(replay) : denial,
			});
		}
		return settled(denied());
	}
	if (decision?.allowed && sameRef(state.ownership.subject, principal.subject))
		return settled(undefined);
	// As above, only the actor's own committed transfer replays, so a former owner's retry still
	// succeeds after the transfer left it with no access. The allowed bit and the denial are
	// judged from the observed evidence here, before the caller reads the record.
	const allowed = decision?.allowed === true;
	const denial = allowed ? undefined : denied();
	return Object.freeze({
		kind: "replay" as const,
		finish: (replay) => {
			if (replay.status === "already_applied") return successfulMutation(replay);
			if (replay.status === "conflict")
				return allowed ? invalidMutation("CONFLICT") : (denial as SharingMutationResult);
			return allowed
				? invalidMutation("OWNER_TRANSFER_REQUIRED")
				: (denial as SharingMutationResult);
		},
	});
}

/** Prove and fence the exact sources of a non-owner transition at the captured instant. */
function coversChange(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	change: DelegationChange,
	expiries: Set<number>,
): boolean {
	const membershipEnds = new Map<RoleAssignment, number>();
	const binding = bindPrincipal(access, configuration, state, principal, { membershipEnds });
	if (!binding) return false;
	const inherited = inheritedEvidence(state);
	const effective = inherited?.principal ?? principal;
	const actor: DelegatingActor = {
		policy: access.policy,
		resource: state.resource,
		bound: binding.bound,
		assignments: binding.assignments,
		principals: requestingPrincipals(effective),
	};
	// Existing take-away guard still protects stronger roles from a weaker manager.
	if (change.current !== undefined && !actorCoversRole(actor, change.current)) return false;
	const deadlines = factDeadlines(effective);
	const identityEnds = identityAssignmentEnds(effective);
	let actorEnd = deadlines(effective.subject);
	for (const at of inherited?.expiryDependencies ?? [])
		actorEnd = Math.min(actorEnd, Date.parse(at));
	for (const [assignment, end] of membershipEnds) {
		if (end !== Infinity && assignmentApplies(actor.resource, actor.principals, assignment))
			expiries.add(Math.floor(end));
	}
	if (Number.isFinite(change.currentEnd) && change.currentEnd > change.now)
		expiries.add(Math.floor(change.currentEnd));
	return temporalCeiling(
		actor,
		{ membershipEnds, identityEnds, rebind: binding.rebind, actorEnd, principalEnd: deadlines },
		change,
	);
}

function delegationCeiling(
	now: number,
	expiries: Set<number>,
	access: SharingAccess,
	command: CapturedSharingCommand,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
): SharingMutationResult | undefined {
	if (isOwner(state, principal)) return undefined;
	const handsOut =
		command.kind === "grantRole" ||
		command.kind === "changeRole" ||
		command.kind === "issueInvitation";
	const next = handsOut ? memberPolicyRole(configuration, command.role) : undefined;
	// Without a current membership there is nothing to take away. The adapter rejects the command,
	// and its revision check pins the state this was read from.
	const membership =
		command.kind === "changeRole" || command.kind === "revokeMember"
			? state.memberships.find((candidate) => sameRef(candidate.subject, command.subject))
			: undefined;
	if (!handsOut && !membership) return undefined;
	const current = membership && memberPolicyRole(configuration, membership.role);
	if ((handsOut && next === undefined) || (membership && current === undefined))
		return invalidMutation("FORBIDDEN");
	const currentEnd = membership ? membershipEnd(membership) : now;
	const nextEnd =
		command.kind === "issueInvitation"
			? (command.membershipExpiresAt ?? Infinity)
			: command.kind === "changeRole" && command.expiresAt === undefined
				? membership
					? currentEnd
					: now + 1
				: command.kind === "grantRole" || command.kind === "changeRole"
					? (command.expiresAt ?? Infinity)
					: now;
	const covered = coversChange(
		access,
		configuration,
		state,
		principal,
		{
			now,
			current,
			next,
			currentEnd,
			nextEnd,
			management:
				command.kind === "issueInvitation"
					? configuration.management.invitations
					: configuration.management.members,
			target:
				command.kind === "issueInvitation"
					? command.recipient.type === "subject"
						? command.recipient.subject
						: undefined
					: "subject" in command
						? command.subject
						: undefined,
		},
		expiries,
	);
	return covered ? undefined : invalidMutation("FORBIDDEN");
}

/**
 * A deny attached to a group reaches every member, the owner included. Sharing grants are made by
 * actors less trusted than the owner, so only the current owner may attach one: granting, changing,
 * or inviting a group to a role that carries a deny requires ownership. An invitation recipient is
 * resolved only to learn whether it is a group; one that does not resolve now is judged again when
 * the invitation is accepted, where the consuming group is known.
 */
async function groupDenyRequiresOwnership(
	access: SharingAccess,
	context: TenantContext,
	command: CapturedSharingCommand,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	prepared: PreparedMutation,
	ports: MutationPorts,
): Promise<SharingMutationResult | undefined> {
	if (
		(command.kind !== "grantRole" &&
			command.kind !== "changeRole" &&
			command.kind !== "issueInvitation") ||
		isOwner(state, principal)
	)
		return undefined;
	const role = memberPolicyRole(configuration, command.role);
	if (role !== undefined && !roleHasDeny(access.policy, role)) return undefined;
	const group =
		command.kind === "issueInvitation"
			? command.recipient.type === "subject" &&
				(await ports.principal(context, command.recipient.subject, "target"))?.group === true
			: prepared.targetGroup === true;
	return group ? invalidMutation("FORBIDDEN") : undefined;
}

/**
 * What one attempt's authorization observed, captured synchronously before its
 * first preparation `await`: the authorized snapshot's versions, the pinned
 * authorization instant, the groups whose facts this mutation must fence
 * (apart from a consumption group, added once prepared), the identity
 * assignment fence verdict at that instant, and the actor's authorization-
 * time fact-expiry observations, keyed by the original fact objects. Every
 * post-preparation judgment — the creator revision comparison, the fact
 * fences, the adapter's expected versions — is made from this capture, never
 * from a snapshot or fact object its owner may have rewritten while the
 * target was being resolved.
 */
interface AttemptAuthorizationCapture {
	readonly resourceVersion: string;
	readonly sharingRevision: string;
	readonly instant: number;
	readonly relevantGroups: readonly ResourceRef[];
	readonly identityFenceOk: boolean;
	readonly factExpiries: FactExpiryObservations;
}

/** The invitation creator a first acceptance must also fence in the storage transaction. */
interface CreatorFence {
	readonly subject: ResourceRef;
	readonly facts: readonly TransactionalAuthorizationFact[];
	/** The creator's own authorization-time fact-expiry observations, at the attempt's pinned clock. */
	readonly factExpiries: FactExpiryObservations;
}

/**
 * An invitation carries its creator's authority only while the creator still holds it. A first
 * acceptance resolves the creator again in the tenant, as an actor, and requires that they may
 * still manage invitations here and still clear the issuing rules: cover the invited role and, when
 * a group receives a role carrying a deny, own the resource. Any failure is the uniform
 * `INVITATION_UNAVAILABLE`. The creator's state is read on its own; a read at another revision
 * than the acceptor's is retried like any revision conflict. The creator's eligibility and relevant
 * authorization facts are then fenced in the same transaction as the acceptor's.
 */
async function invitationCreatorAuthority(
	expiries: Set<number>,
	access: SharingAccess,
	context: TenantContext,
	command: CapturedSharingCommand,
	configuration: SharingResourceConfiguration,
	authorized: AttemptAuthorizationCapture,
	principal: TenantPrincipal,
	prepared: PreparedMutation,
	ports: MutationPorts,
): Promise<CreatorFence | "unavailable" | "conflict" | undefined> {
	const acceptance = prepared.acceptance;
	if (!acceptance) return undefined;
	if (!inheritedInvitationsSafe(access.policy, access.resources, "tenant")) return "unavailable";
	const creatorContext: TenantContext = Object.freeze({
		tenantId: context.tenantId,
		actor: acceptance.createdBy,
	});
	const creator = await ports.principal(creatorContext, creatorContext.actor, "actor");
	if (!creator) return "unavailable";
	const creatorState = await ports.readState(
		creatorContext,
		command.resource,
		configuration,
		creator,
	);
	if (!creatorState) return "unavailable";
	if (
		creatorState.sharingRevision !== authorized.sharingRevision ||
		creatorState.resourceVersion !== authorized.resourceVersion
	)
		return "conflict";
	// From here every judgment runs in this same turn, with no `await`
	// before the binding, the cover check, or the fences below — the
	// revision check above already ran first, ahead of all of it. Just
	// after that gate, only the creator subject's `type`/`id` are copied
	// (`copyRef` below): no creator attributes are read, copied, or
	// flattened there. The creator is then qualified and sealed under
	// its OWN explicit observation (its fact list and each fact's one
	// `expiresAt` observation, the creator state's effective principal
	// sharing that same observation), and the binding judges the
	// resulting DECISION principal, so the original creator subject —
	// `subject.attributes` included, unflattened — reaches Core exactly
	// as the actor's does. Creator attributes Core cannot snapshot (an
	// accessor included) therefore take Core's ordinary refusal here —
	// the uniform `INVITATION_UNAVAILABLE`, with the accessor never
	// invoked by any Sharing capture. Only on success, once every
	// creator judgment below has passed, is a creator fence returned
	// for later stages: that earlier `type`/`id` copy, the selected
	// original fact objects, and the creator's expiry observations.
	const creatorRef = copyRef(creator.subject);
	const qualifiedCreator = qualifyGraphPrincipal(creator, creatorState, undefined);
	const creatorSeal = sealPrincipalFactExpiries(qualifiedCreator, createFactExpiryObservation());
	const sealedCreator = sealEffectiveState(creatorState, qualifiedCreator, creatorSeal);
	const creatorSnapshot = sealedCreator.state;
	const qualified = captureDecisionPrincipal(creatorSeal.principal);
	const binding = bindPrincipal(access, configuration, creatorSnapshot, qualified);
	const permission = configuration.management.invitations;
	if (!binding?.bound.check({ permission, resource: creatorSnapshot.resource }).allowed)
		return "unavailable";
	if (!isOwner(creatorSnapshot, qualified)) {
		const role = memberPolicyRole(configuration, acceptance.role);
		const consumer = mutationSubject(prepared.mutation);
		const toGroup = consumer === undefined || !sameRef(consumer, principal.subject);
		if (
			role === undefined ||
			!coversChange(
				access,
				configuration,
				creatorSnapshot,
				qualified,
				{
					now: authorized.instant,
					current: undefined,
					currentEnd: authorized.instant,
					next: role,
					nextEnd: acceptance.membershipEnd,
					management: permission,
					target: consumer,
				},
				expiries,
			) ||
			(toGroup && roleHasDeny(access.policy, role))
		)
			return "unavailable";
	}
	if (!fenceIdentityAssignments(qualified, creatorSnapshot, authorized.instant, expiries))
		return "unavailable";
	const facts = authorizationFactsForMutation(
		qualified,
		context.tenantId,
		groupsAffectingMutation(qualified, creatorSnapshot, prepared.mutation),
	);
	if (!facts) return "unavailable";
	// Success: return the creator fence later stages need. Its subject
	// is the `type`/`id` copy made just after the revision gate above —
	// later stages need no creator attributes. The selected facts are
	// the original objects throughout (sealing never clones a fact), so
	// they travel to the adapter as selected; the ends that bind them are
	// the creator's seal observations (the effective principal's merged
	// in where it is a different principal), so a later in-place
	// extension or removal on a creator fact object cannot relax the end
	// this authorization relied on.
	return Object.freeze({
		subject: creatorRef,
		facts,
		factExpiries: mergeFactExpiryObservations(
			creatorSeal.observations,
			sealedCreator.effectiveSeal?.observations,
		),
	});
}

/**
 * The mutation audit event's ID from the configured generator. It must pass `validAuditEventId`,
 * the bound every adapter applies at write time: an ID storage would refuse is a configuration
 * error, so it throws before the adapter write (`applyMutation`). The state and identity reads
 * that authorized the command have already run.
 */
function auditEventId(ids: SharingIdGenerator): string {
	const id: unknown = ids.next();
	if (!validAuditEventId(id) || isGovernedExecutionKey(id)) {
		throw new TypeError("Sharing id generator returned an invalid audit event id");
	}
	return id;
}

function fenceIdentityAssignments(
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
	now: number,
	expiries: Set<number>,
): boolean {
	const effective = inheritedEvidence(state)?.principal ?? principal;
	const principals = requestingPrincipals(effective);
	if (!effective.assignmentExpiries) return true;
	for (const [index, assignment] of effective.assignments.entries()) {
		const end = effective.assignmentExpiries[index];
		if (end === null || !assignmentApplies(state.resource, principals, assignment)) continue;
		if (!validEpochMs(end) || end <= now) return false;
		expiries.add(end);
	}
	return true;
}

async function applyPreparedMutation(
	expiries: Set<number>,
	access: SharingAccess,
	ids: SharingIdGenerator,
	command: CapturedSharingCommand,
	context: TenantContext,
	configuration: SharingResourceConfiguration,
	authorized: AttemptAuthorizationCapture,
	principal: TenantPrincipal,
	sealedActor: TenantPrincipal,
	idempotencyFingerprint: string,
	prepared: PreparedMutation,
	creator: CreatorFence | undefined,
	ports: MutationPorts,
	hooks: MutationTransactionHooks | undefined,
): Promise<SharingMutationResult | undefined> {
	const audit = mutationAuditEvent(auditEventId(ids), context, command, principal, prepared);
	const eligibilityTarget =
		prepared.mutation.kind === "revokeMember" ? undefined : mutationSubject(prepared.mutation);
	// The fenceable groups were captured at authorization (memberships the
	// owner's recovery decision ignored already excluded there); only the
	// group an invitation consumption is addressed to is known now.
	const relevantGroups = withConsumptionGroup(
		authorized.relevantGroups,
		principal.groups,
		prepared.mutation,
	);
	// Selection judges the actor's sealed principal — the frozen fact
	// list authorization made, the actor reference it captured, and its
	// seal lookup's expiry observations — and the selected facts are the
	// original objects the adapter then receives.
	const authorizationFacts = authorizationFactsForMutation(
		sealedActor,
		context.tenantId,
		relevantGroups,
	);
	if (!authorizationFacts) return invalidMutation("FORBIDDEN");
	const requiredAuthorizationFacts = creator
		? Object.freeze([...authorizationFacts, ...creator.facts])
		: authorizationFacts;
	// Only the facts selected above, by the existing fence rules, bind their
	// captured ends — an unrelated group fact's expiry is never added. The
	// actor's and the creator's captures merge by appending, so when both
	// parties observed the same fact object, each party's
	// authorization-time end is retained and judged at the
	// attempt's pinned instant. A required fact object no party observed at
	// authorization has no capture to fence and is refused; a present
	// observation of `undefined` is the explicit no-expiry case and adds no
	// limit. The fact object itself is also read once more here, at commit:
	// a subsequently shortened (or newly added) end still binds, while a
	// later extension or removal cannot erase a captured numeric limit.
	const observedEnds = new Map<TransactionalAuthorizationFact, unknown[]>();
	for (const capture of [authorized.factExpiries, creator?.factExpiries]) {
		if (!capture) continue;
		for (const [fact, ends] of capture) {
			const seen = observedEnds.get(fact);
			if (seen) seen.push(...ends);
			else observedEnds.set(fact, [...ends]);
		}
	}
	const judgedFacts = new Set<TransactionalAuthorizationFact>();
	for (const fact of requiredAuthorizationFacts) {
		if (judgedFacts.has(fact)) continue;
		judgedFacts.add(fact);
		const observations = observedEnds.get(fact);
		if (observations === undefined) return invalidMutation("FORBIDDEN");
		for (const end of [...observations, fact.expiresAt as unknown]) {
			if (end === undefined) continue;
			if (!validEpochMs(end) || end <= authorized.instant) return invalidMutation("FORBIDDEN");
			expiries.add(end);
		}
	}
	if (!authorized.identityFenceOk) return invalidMutation("FORBIDDEN");
	// The budget is checked once more before the write; the adapter enforces it from here on.
	remainingMutationBudget(hooks?.deadline);
	const request: ApplyMutationRequest = {
		tenantId: context.tenantId,
		resourceId: command.resource.id,
		...(expiries.size > 0 && { reliedAuthorityExpiries: [...expiries] }),
		expectedResourceVersion: authorized.resourceVersion,
		expectedSharingRevision: authorized.sharingRevision,
		actor: principal.subject,
		requiredEligibleSubjects: dedupeRefs([
			principal.subject,
			...(eligibilityTarget ? [eligibilityTarget] : []),
			...(creator ? [creator.subject] : []),
		]),
		requiredAuthorizationFacts,
		mutation: prepared.mutation,
		audit,
		idempotencyKey: command.idempotencyKey,
		idempotencyFingerprint,
		...(access.expectedPolicy ? { expectedPolicy: access.expectedPolicy } : {}),
		...(access.policyVersion === undefined ? {} : { policyVersion: access.policyVersion }),
	};
	const bound = boundInvocationActive();
	if (bound) clearBoundProof(configuration.adapter);
	const applied = captureApplyResult(
		await ports.apply(configuration, bindMutationHooks(request, hooks)),
	);
	if (bound && applied.status === "applied")
		requireBoundProof(configuration.adapter, ["write"], applied.sharingRevision);
	if (bound && applied.status === "already_applied")
		requireBoundProof(
			configuration.adapter,
			prepared.mutation.kind === "transferOwnership" ? ["replay", "noop"] : ["replay"],
			applied.sharingRevision,
		);
	if (applied.status === "applied" || applied.status === "already_applied") {
		return successfulMutation(applied, prepared.invitation, access.policyVersion);
	}
	if (applied.status === "conflict") {
		// Adapters also report an idempotency key already recorded under another fingerprint as a
		// conflict, and that one is permanent: retrying would replay the whole attempt only to reach
		// the same answer. Tell it apart from a revision race before the caller retries.
		const replay = await readIdempotencyReplay(
			configuration,
			context,
			command,
			idempotencyFingerprint,
			ports,
		);
		if (replay.status === "conflict") return invalidMutation("CONFLICT");
		if (replay.status === "already_applied") return successfulMutation(replay);
		return undefined;
	}
	return adapterFailure(applied);
}

/**
 * Every I/O the ordinary mutation planner performs. The generic ports are the established calls;
 * an enrolled writer supplies transaction-bound ports (fenced complete local projections, its
 * inherited reads, locked rows, its own in-transaction apply), so the SAME planner decides.
 */
export interface MutationPorts {
	readonly principal: (
		context: TenantContext,
		subject: ResourceRef,
		role: "actor" | "target",
	) => Promise<TenantPrincipal | undefined>;
	readonly readState: (
		context: TenantContext,
		resource: ResourceKey,
		configuration: SharingResourceConfiguration,
		principal: TenantPrincipal,
		member?: ResourceRef,
	) => Promise<SharingAccessSnapshot | undefined>;
	readonly readReplay: (
		configuration: SharingResourceConfiguration,
		context: TenantContext,
		command: CapturedSharingCommand,
		idempotencyFingerprint: string,
	) => Promise<ReadMutationIdempotencyResult>;
	readonly apply: (
		configuration: SharingResourceConfiguration,
		request: ApplyMutationRequest,
	) => Promise<ApplyMutationResult>;
	/** Preparation I/O; `undefined` keeps the preparation's own generic calls. */
	readonly preparation: PreparationPorts | undefined;
	/**
	 * Optional enrolled-tenant creator hand-out check run before `expectedSharingRevision` on a
	 * first invitation acceptance so a lapsed enrolled invitation never leaks revision status.
	 */
	readonly beforeAcceptanceRevision?: (prepared: PreparedMutation) => Promise<void>;
}

export function genericMutationPorts(access: SharingAccess): MutationPorts {
	return Object.freeze({
		principal: (context: TenantContext, subject: ResourceRef, role: "actor" | "target") =>
			principalFor(access, context, subject, role),
		readState: (
			context: TenantContext,
			resource: ResourceKey,
			configuration: SharingResourceConfiguration,
			principal: TenantPrincipal,
			member?: ResourceRef,
		) => readState(context, resource, configuration, principal, member),
		readReplay: readAdapterReplay,
		apply: (configuration: SharingResourceConfiguration, request: ApplyMutationRequest) =>
			configuration.adapter.applyMutation(request),
		preparation: undefined,
	});
}

/**
 * A misbehaving backoff throws rather than stalling a request or silently skipping the pause. A
 * pause that would outlast a command's mutation budget is refused before it starts.
 */
async function pauseBeforeRetry(
	execution: MutationExecution,
	retry: number,
	hooks: MutationTransactionHooks | undefined,
): Promise<void> {
	// Caller-supplied callbacks are invoked unbound, never as methods of the execution context.
	const { backoffMs, wait } = execution;
	const delay = backoffMs(retry);
	if (!Number.isFinite(delay) || delay < 0 || delay > MAX_MUTATION_BACKOFF_MS) {
		throw new RangeError(
			`mutationBackoffMs must return between 0 and ${MAX_MUTATION_BACKOFF_MS} milliseconds`,
		);
	}
	if (hooks) await waitWithinMutationBudget(hooks.deadline, delay, wait);
	else if (delay > 0) await wait(delay);
}

/**
 * A caller's `expectedSharingRevision`, checked against the snapshot this attempt authorized. It
 * runs after authorization, so a caller who may not make the change learns nothing about the
 * revision. When the revision still matches, the write below commits under that same revision
 * (`expectedSharingRevision` of the adapter request), so a change that lands in between is a
 * conflict, and the next attempt answers here. A moved revision is first checked against the
 * idempotency record: the command's own earlier commit moved it, and that replay still answers.
 */
async function revisionPrecondition(
	command: CapturedSharingCommand,
	context: TenantContext,
	configuration: SharingResourceConfiguration,
	authorizedSharingRevision: string,
	fingerprint: string,
	ports: MutationPorts,
): Promise<SharingMutationResult | undefined> {
	const expected = command.expectedSharingRevision;
	if (expected === undefined || expected === authorizedSharingRevision) return undefined;
	const replay = await readIdempotencyReplay(configuration, context, command, fingerprint, ports);
	if (replay.status === "already_applied") return successfulMutation(replay);
	if (replay.status === "conflict") return invalidMutation("CONFLICT");
	return invalidMutation("SHARING_REVISION_CHANGED");
}

/** One complete authorization and commit attempt. `undefined` reports a revision conflict. */
export async function attemptMutation(
	execution: MutationExecution,
	context: TenantContext,
	command: CapturedSharingCommand,
	configuration: SharingResourceConfiguration,
	fingerprint: string,
	ports: MutationPorts = genericMutationPorts(execution.access),
	hooks?: MutationTransactionHooks,
	candidate?: InvitationCandidate,
): Promise<SharingMutationResult | undefined> {
	// Each attempt starts with the command's own vector; replay and preflight routes verify it.
	sealBoundPlan(
		{
			operation: command.kind,
			...boundCommandPlan(command, context.actor),
			idempotencyFingerprint: fingerprint,
		},
		{ openingCommand: true },
	);
	const resolved = await ports.principal(context, context.actor, "actor");
	if (!resolved) return invalidMutation("NOT_TENANT_MEMBER");
	const member = command.kind === "grantRole" ? undefined : memberSubjectOf(command, context.actor);
	const state = await ports.readState(context, command.resource, configuration, resolved, member);
	// No token is valid for a missing resource. Answering as for a wrong token keeps acceptance from
	// telling an existing resource from a missing one.
	if (!state)
		return invalidMutation(
			command.kind === "acceptInvitation" ? "INVITATION_UNAVAILABLE" : "NOT_FOUND_OR_DENIED",
		);
	// Group checks, delegation, recipient match and the effect all see this snapshot's closure.
	const qualified = qualifyGraphPrincipal(resolved, state, member);
	// Pin this attempt to one immutable instant (an inherited read point
	// where the snapshot carries one) before anything is authorized: every
	// binding, dependent check and audit timestamp below refers to it, and the
	// pinned clock hands out detached `Date`s, so mutation of a provider-owned
	// clock `Date` during the preparation `await`s cannot move it.
	const instant = authorizationInstant(state, execution.clock);
	const access = { ...execution.access, clock: pinnedClock(instant) };
	// Bind the actor and owner references authorization observes, copied now:
	// every later ownership judgment uses these, never the rewritable
	// snapshot or principal objects.
	const actorRef = command.kind === "leave" ? context.actor : copyRef(qualified.subject);
	const ownerRef = copyRef(state.ownership.subject);
	// Seal this attempt's authorization observation BEFORE any binding:
	// the actor's fact list as qualified (and, on an inherited snapshot,
	// the effective evidence principal's), with each original fact object's
	// raw `expiresAt` read exactly once into the seal lookup. Every
	// permission binding, group and delegation decision below, the fence
	// selection at commit, and the authorization-time fence itself judge
	// that one observation, on the original fact objects and the original
	// effective subject (`captureDecisionPrincipal`): no subject or fact
	// is flattened, cloned, or eagerly read ahead of Core. Only after the
	// synchronous authorization passes are the authorization-time captures
	// later phases rest on taken (`captureAuthorizedPrincipal` below,
	// still in this turn), so a subject Core refuses keeps its ordinary
	// refusal and replay precedence exactly as before.
	const actorSeal = sealPrincipalFactExpiries(qualified, createFactExpiryObservation());
	const sealedState = sealEffectiveState(state, qualified, actorSeal);
	const snapshot = sealedState.state;
	const principal = captureDecisionPrincipal(actorSeal.principal);
	const expiries = new Set<number>();
	// Authorization and its dependent actor/group/delegation checks run in
	// THIS turn, on the snapshot and principal as observed: the synchronous
	// verdict crosses an `await` only on the replay paths, which always end
	// there. No provider callback during a later `await` can split the
	// permission decision from the checks that rest on it.
	const authorization = authorizeMutationSynchronously(
		access,
		context.actor,
		command,
		configuration,
		snapshot,
		principal,
		expiries,
	);
	if (authorization.kind === "replay") {
		return authorization.finish(
			await readIdempotencyReplay(configuration, context, command, fingerprint, ports),
		);
	}
	if (authorization.result) return authorization.result;
	if (
		command.kind === "issueInvitation" &&
		!inheritedInvitationsSafe(access.policy, access.resources, "tenant")
	)
		return invalidMutation("FORBIDDEN");
	if (command.kind !== "revokeMember" && targetsOwnGroup(command, principal))
		return invalidMutation("SELF_PROMOTION");
	const selfRevocation = selfRevocationThroughGroup(
		access,
		command,
		configuration,
		snapshot,
		principal,
	);
	if (selfRevocation) return selfRevocation;
	const ceiling = delegationCeiling(
		instant,
		expiries,
		access,
		command,
		configuration,
		snapshot,
		principal,
	);
	if (ceiling) {
		// Older versions could commit a longer term. The actor-bound fingerprint proves this exact write.
		const replay = await readIdempotencyReplay(configuration, context, command, fingerprint, ports);
		return replay.status === "already_applied" ? successfulMutation(replay) : ceiling;
	}
	// Still the same turn: seal everything the post-preparation judgments use —
	// the authorized versions and revision, the fenceable groups (memberships
	// the owner's recovery decision ignored cannot affect it, so need no
	// fence), the identity assignment fence at the pinned instant, and the
	// actor's authorization-time fact-expiry observations — the seal's own
	// observations (the effective principal's merged in where distinct),
	// made above before any binding judged these facts.
	const authorized: AttemptAuthorizationCapture = Object.freeze({
		resourceVersion: snapshot.resourceVersion,
		sharingRevision: snapshot.sharingRevision,
		instant,
		relevantGroups: groupsAffectingMutationBase(
			principal,
			snapshot,
			// A leave never relies on a group's membership on this resource.
			command.kind !== "leave" && !ownerRecovery(command, snapshot, principal),
		),
		identityFenceOk: fenceIdentityAssignments(principal, snapshot, instant, expiries),
		factExpiries: mergeFactExpiryObservations(
			actorSeal.observations,
			sealedState.effectiveSeal?.observations,
		),
	});
	// Still this turn, with authorization passed: the authorization-time
	// captures the post-preparation phases rest on. The unsealed capture —
	// original fact objects included — is what preparation and the audit
	// event receive; the sealed capture (its lookup carried) is what the
	// fence selection at commit judges, its subject bound to the copied
	// actor reference above, exactly as authorization observed it.
	const authorizedPrincipal = captureAuthorizedPrincipal(qualified, actorRef);
	const sealedActor = captureAuthorizedPrincipal(actorSeal.principal, actorRef);
	const checkRevision = () =>
		revisionPrecondition(
			command,
			context,
			configuration,
			authorized.sharingRevision,
			fingerprint,
			ports,
		);
	if (command.kind !== "acceptInvitation") {
		const precondition = await checkRevision();
		if (precondition) return precondition;
	}
	const prepared = await execution.prepareMutation(
		command,
		context,
		authorizedPrincipal,
		configuration,
		new Date(instant),
		ports.preparation,
		checkRevision,
		false,
		candidate,
	);
	if ("code" in prepared && prepared.ok) return prepared;
	if (!prepared.ok) {
		// A refusal that time or identity can cause after the command first applied is checked
		// against the idempotency record: a retried grant whose short expiry has since passed, or
		// whose target has since left the tenant, still answers its original success.
		if (
			prepared.code === "NOT_TENANT_MEMBER" ||
			prepared === ineligibleInvitationRecipient ||
			(command.kind === "issueInvitation" && prepared.code === "INVITATION_EXPIRED") ||
			((command.kind === "grantRole" || command.kind === "changeRole") &&
				prepared.code === "MEMBERSHIP_EXPIRY_INVALID")
		) {
			const replay = await readIdempotencyReplay(
				configuration,
				context,
				command,
				fingerprint,
				ports,
			);
			if (replay.status === "already_applied") return successfulMutation(replay);
			if (replay.status === "conflict") return invalidMutation("CONFLICT");
		}
		return prepared;
	}
	// Pin discovered parties before creator authority or a revision conflict can retry this attempt.
	if (boundInvocationActive()) {
		const stored = prepared.boundParties;
		const plan = boundMutationPlan({
			command,
			actor: actorRef,
			owner: ownerRef,
			mutation: prepared.mutation,
			creator: stored?.creator?.subject,
			creatorPositive: stored?.creator?.positive ?? true,
			invitationParties: stored,
		});
		if (plan === "refused") throw new MembershipBridgeError("UNSUPPORTED_ROUTE", "participants");
		sealBoundPlan({
			operation: command.kind,
			...plan,
			resource: command.resource,
			idempotencyKey: command.idempotencyKey,
			idempotencyFingerprint: fingerprint,
			expectedResourceVersion: authorized.resourceVersion,
			expectedSharingRevision: String(authorized.sharingRevision),
		});
	}
	// The write and its audit event refer to the authorization instant, never
	// to a `Date` preparation or its callbacks could have moved.
	const preparedAtInstant: PreparedMutation = Object.freeze({
		...prepared,
		now: new Date(instant),
	});
	const groupDeny = await groupDenyRequiresOwnership(
		access,
		context,
		command,
		configuration,
		// Ownership is judged from both references as authorization observed
		// them, not from a snapshot rewritten during preparation.
		{ ...snapshot, ownership: { ...snapshot.ownership, subject: ownerRef } },
		authorizedPrincipal,
		preparedAtInstant,
		ports,
	);
	if (groupDeny) return groupDeny;
	const creator = await invitationCreatorAuthority(
		expiries,
		access,
		context,
		command,
		configuration,
		authorized,
		authorizedPrincipal,
		preparedAtInstant,
		ports,
	);
	if (creator === "unavailable") return invalidMutation("INVITATION_UNAVAILABLE");
	if (creator === "conflict") return undefined;
	if (preparedAtInstant.acceptance) {
		await ports.beforeAcceptanceRevision?.(preparedAtInstant);
		const precondition = await checkRevision();
		if (precondition) return precondition;
	}
	return applyPreparedMutation(
		expiries,
		access,
		execution.ids,
		command,
		context,
		configuration,
		authorized,
		authorizedPrincipal,
		sealedActor,
		fingerprint,
		preparedAtInstant,
		creator,
		ports,
		hooks,
	);
}

/**
 * Run a command already captured by `captureSharingCommand`. Versioned sharing captures before it
 * resolves the runtime, then calls this so a captured expiry timestamp is not read as a `Date`.
 */
export async function executeCaptured(
	execution: MutationExecution,
	context: TenantContext,
	command: CapturedSharingCommand,
	hooks?: MutationTransactionHooks,
): Promise<SharingMutationResult> {
	try {
		return await executeCapturedOnce(execution, context, command, hooks);
	} catch (error) {
		// R6 §7 / C0-1: a THROWN tenant-level hierarchy unavailability (lifecycle, profile, evidence,
		// budget) raised by the adapter's barrier/admission probe, before any resource lookup,
		// propagates unchanged with its exact reason, so the public boundary answers HTTP 503
		// `HIERARCHY_UNAVAILABLE` + allowlisted reason — never a 200 bare result, an ordinary denial
		// or a silent retry. (An adapter-RETURNED `hierarchy_unavailable` rejection stays a domain
		// result via ADAPTER_REJECTION_CODES.)
		if (error instanceof HierarchyUnavailableError) throw error;
		// DS-9: an enrolled writer's evidence refusal and first-slice unsupported authority.
		if (error instanceof DelegationUnavailableError)
			return invalidMutation("DELEGATION_UNAVAILABLE");
		if (error instanceof InheritedScopeUnsupportedError)
			return invalidMutation("INHERITED_SCOPE_UNSUPPORTED");
		throw error;
	}
}

async function executeCapturedOnce(
	execution: MutationExecution,
	context: TenantContext,
	command: CapturedSharingCommand,
	hooks: MutationTransactionHooks | undefined,
): Promise<SharingMutationResult> {
	remainingMutationBudget(hooks?.deadline);
	const { access } = execution;
	const configuration = resourceConfiguration(access.resources, command.resource.type);
	if (!configuration) return invalidMutation("NOT_FOUND_OR_DENIED");
	if (
		!validOpaqueId(context.tenantId) ||
		!validOpaqueId(context.actor.type) ||
		!validOpaqueId(context.actor.id)
	) {
		return invalidMutation("NOT_TENANT_MEMBER");
	}
	// W3: a first-party adapter is entered with the RAW actor before every generic gate (identity,
	// replay, token/recipient processing, applyMutation). Only a proved-flat token continues below.
	const entry = hierarchyMutationEntry(configuration.adapter);
	if (entry !== undefined) {
		// Pure, resource-independent: the fingerprint binds the key to this actor/tenant/command.
		const enrolledFingerprint = access.callbacks.invitationTokens.digest(
			commandFingerprintPayload(context, command),
		);
		const entered = await entry.mutate({
			tenantId: context.tenantId,
			actor: Object.freeze({ type: context.actor.type, id: context.actor.id }),
			resourceId: command.resource.id,
			command,
			hierarchy: hierarchyReadRuntime(access),
			...(hooks ? { hooks } : {}),
			// The ordinary planner bound to this command; the adapter runs it inside its writer
			// transaction after the enrolled prefix, with transaction-bound ports only. A
			// membership-bound invocation refuses this alternate identity route before planning.
			run: (io) => {
				refuseBoundRoute("enrolled");
				return runEnrolledMutation(
					{
						access,
						context,
						command,
						configuration,
						fingerprint: enrolledFingerprint,
						validate: () => validateMutationCommand(command, configuration, context.actor),
						attempt: (ports) =>
							attemptMutation(
								execution,
								context,
								command,
								configuration,
								enrolledFingerprint,
								ports,
								hooks,
							),
						// The enrolled runner has already read and narrowed the replay status.
						success: (replay) => successfulMutation(captureSuccess("already_applied", replay)),
					},
					io,
				);
			},
		});
		const { kind } = entered;
		if (kind === "enrolled") {
			refuseBoundRoute("enrolled");
			return entered.result;
		}
		if (kind === "closed")
			return invalidMutation(
				command.kind === "acceptInvitation" ? "INVITATION_UNAVAILABLE" : "NOT_FOUND_OR_DENIED",
			);
		if (kind !== "flat") throw new HierarchyUnavailableError("corrupt");
	}
	let fingerprint: string | undefined;
	if (access.expectedPolicy) {
		fingerprint = access.callbacks.invitationTokens.digest(
			commandFingerprintPayload(context, command),
		);
		const principal = await principalFor(access, context);
		if (!principal) return invalidMutation("NOT_TENANT_MEMBER");
		// Same-key replay stays before re-authorization (a committed command still returns its
		// stored success). The adapter proves the current B/Gg route before it reads the row, so
		// a graph activated after the original commit cannot be skipped. A different key misses
		// and runs the current contract; it does not borrow the stored issuer's facts.
		const replay = await readIdempotencyReplay(configuration, context, command, fingerprint);
		if (replay.status === "already_applied") return successfulMutation(replay);
	}
	const invalid = validateMutationCommand(command, configuration, context.actor);
	if (invalid) return invalid;
	// Bound v1 keeps email invitations closed: refused before any token or secret exists.
	if (command.kind === "issueInvitation" && command.recipient.type === "email")
		refuseBoundRoute("emailInvitation");
	if (fingerprint === undefined) {
		fingerprint = access.callbacks.invitationTokens.digest(
			commandFingerprintPayload(context, command),
		);
	}
	// Retain only the candidate credentials. Authorization, timestamps and audit IDs are fresh.
	const candidate: InvitationCandidate | undefined =
		command.kind === "issueInvitation" ? {} : undefined;
	for (let attempt = 0; attempt <= execution.retries; attempt += 1) {
		remainingMutationBudget(hooks?.deadline);
		// Fresh attempt state; the invocation's pins carry over unchanged and are never refreshed.
		beginBoundAttempt();
		const result = await attemptMutation(
			execution,
			context,
			command,
			configuration,
			fingerprint,
			undefined,
			hooks,
			candidate,
		);
		if (result) return result;
		// Only a revision conflict reaches here. Pause between attempts, never after the last.
		if (attempt < execution.retries) {
			// Diagnostics record the retry and never influence it; the sink catches its own faults.
			execution.diagnostics?.retry("scheduled", attempt + 1);
			try {
				await pauseBeforeRetry(execution, attempt + 1, hooks);
			} catch (error) {
				execution.diagnostics?.retry("backoff-failed", attempt + 1);
				throw error;
			}
		}
	}
	execution.diagnostics?.retry("exhausted", execution.retries);
	return invalidMutation("CONFLICT");
}

export async function execute(
	execution: MutationExecution,
	context: TenantContext,
	input: SharingCommand<SharingResourceConfigurations>,
	hooks?: MutationTransactionHooks,
): Promise<SharingMutationResult> {
	const captured = captureSharingCommand(input);
	if (!captured.ok) return captured;
	return executeCaptured(execution, context, captured.command, hooks);
}

/**
 * `TenantSharing.lookupExecution` for a command already captured. It runs the gates `execute`
 * runs before it replays an idempotency record on a versioned instance, and nothing after them:
 * a configured resource type, a well-formed tenant and actor, and an actor the identity adapter
 * resolves as a tenant member. It then reads the record through the adapter's pure
 * `lookupMutationIdempotency` (not `readMutationIdempotency`, whose replay route runs writer
 * barriers) under the fingerprint `execute` would write. A tenant whose hierarchy enrollment has
 * started is not read: the adapter refuses it and the lookup answers `refused` with
 * `HIERARCHY_UNAVAILABLE`. The fingerprint binds the record to this tenant, actor and command, so
 * a committed answer reaches only the actor who committed it, even one that has since lost access
 * to the resource. A record of another command is reported only when `visible` says the actor may
 * see the resource. Nothing is written, and the adapter's `applyMutation` is never called.
 */
export async function lookupCaptured(
	execution: MutationExecution,
	context: TenantContext,
	command: CapturedSharingCommand,
	visible: () => Promise<boolean>,
): Promise<SharingExecutionLookupResult> {
	try {
		const { access } = execution;
		const configuration = resourceConfiguration(access.resources, command.resource.type);
		if (!configuration) return lookupRefused("NOT_FOUND_OR_DENIED");
		if (
			!validOpaqueId(context.tenantId) ||
			!validOpaqueId(context.actor.type) ||
			!validOpaqueId(context.actor.id)
		)
			return lookupRefused("NOT_TENANT_MEMBER");
		// Bound v1 keeps email invitations closed, also for a lookup.
		if (command.kind === "issueInvitation" && command.recipient.type === "email")
			refuseBoundRoute("emailInvitation");
		const opening = { operation: command.kind, ...boundCommandPlan(command, context.actor) };
		const options = {
			openingCommand: true,
			requireReceiptInvitation: command.kind === "issueInvitation",
		};
		sealBoundPlan(opening, options);
		const principal = await principalFor(access, context);
		if (!principal) return lookupRefused("NOT_TENANT_MEMBER");
		const fingerprint = access.callbacks.invitationTokens.digest(
			commandFingerprintPayload(context, command),
		);
		sealBoundPlan({ ...opening, idempotencyFingerprint: fingerprint }, options);
		const adapter = configuration.adapter;
		const read = adapter.lookupMutationIdempotency;
		// The facade offers the lookup only when every resource adapter implements the pure read.
		if (typeof read !== "function") throw new AdapterContractError();
		const bound = boundInvocationActive();
		if (bound) clearBoundProof(adapter);
		const record = captureReplayResult(
			await read.call(adapter, {
				tenantId: context.tenantId,
				resourceId: command.resource.id,
				idempotencyKey: command.idempotencyKey,
				idempotencyFingerprint: fingerprint,
			}),
		);
		if (record.status === "already_applied") {
			// A bound committed answer needs the adapter's attested replay pass during this lookup.
			if (bound) requireBoundProof(adapter, ["replay"], record.sharingRevision);
			const replayed = successfulMutation(record);
			if (!replayed.ok || replayed.code !== "ALREADY_APPLIED") throw new AdapterContractError();
			return Object.freeze({
				status: "committed" as const,
				result: Object.freeze({
					ok: true as const,
					code: "ALREADY_APPLIED" as const,
					sharingRevision: replayed.sharingRevision,
					...(replayed.policyVersion === undefined
						? {}
						: { policyVersion: replayed.policyVersion }),
				}),
			});
		}
		// An actor without access must get the same answer for another command's record as for an
		// unused key, also when the access check itself cannot run (a read-only connection refusing
		// its row locks, say): a check that fails answers as one that denies.
		// A bridge refusal is never a denial: it propagates. A bound lookup propagates every failure
		// of the check (operational, driver or bridge); only a completed check answers.
		if (
			record.status === "conflict" &&
			(await visible().catch((error: unknown) => {
				if (bound || error instanceof MembershipBridgeError) throw error;
				return false;
			}))
		)
			return Object.freeze({ status: "different_command" as const });
		return Object.freeze({ status: "not_found" as const });
	} catch (error) {
		// A tenant whose hierarchy enrollment has started is not read: the pure read cannot take the
		// enrolled writer route a replay takes, so the lookup answers that it did not run.
		if (error instanceof HierarchyUnavailableError && error.reason === "enrolled")
			return lookupRefused("HIERARCHY_UNAVAILABLE");
		// As for `execute`: any other tenant-level hierarchy unavailability propagates with its reason.
		if (error instanceof HierarchyUnavailableError) throw error;
		if (error instanceof DelegationUnavailableError) return lookupRefused("DELEGATION_UNAVAILABLE");
		if (error instanceof InheritedScopeUnsupportedError)
			return lookupRefused("INHERITED_SCOPE_UNSUPPORTED");
		throw error;
	}
}

export function lookupRefused(
	code: Extract<SharingMutationResult, { ok: false }>["code"],
): SharingExecutionLookupResult {
	return Object.freeze({ status: "refused" as const, code });
}

export async function lookupExecution(
	execution: MutationExecution,
	context: TenantContext,
	input: SharingCommand<SharingResourceConfigurations>,
	visible: (resource: ResourceKey) => Promise<boolean>,
): Promise<SharingExecutionLookupResult> {
	const captured = captureSharingCommand(input);
	if (!captured.ok) return lookupRefused(captured.code);
	return lookupCaptured(execution, context, captured.command, () =>
		visible(captured.command.resource),
	);
}

/**
 * The minimal immutable evidence one preview gate authorization observed, copied
 * synchronously from the authorized snapshot and the qualified actor principal the
 * moment they are observed — before the synchronous authorization and every preparation
 * `await` inside the gate. Providers and adapters own the objects they return and
 * may mutate them in place while the gate's preparation resolves the target, so
 * everything a caller later rests on — the resource versions, the owner, the
 * projected rows and the projected member's own row, and the qualified actor's
 * live-end deadlines on this gate's evaluator basis — is taken from this capture,
 * never re-read from the returned snapshot or principal object.
 */
export interface PreviewGateCapture {
	readonly resourceVersion: string;
	readonly sharingRevision: string;
	readonly incarnationId: string | undefined;
	readonly owner: ResourceRef;
	/** The qualified actor's subject reference, copied when authorization observed it. */
	readonly actor: ResourceRef;
	/** One copied tuple per projected row: subject type/id, role, precise expiry end. */
	readonly rows: readonly (readonly [string, string, string, number])[];
	/** A frozen copy of the projected member's row, when the snapshot carries one. */
	readonly memberRow: SharingMembership | undefined;
	/** The qualified actor's attested ends that were valid and live at `instant`, copied. */
	readonly actorLiveEnds: readonly number[];
	readonly recipientLiveEnds?: readonly number[];
	/** This gate's evaluator instant: an inherited read point's `evaluatedAt`, else its clock. */
	readonly instant: number;
	/** The fixed evaluator basis for `actorLiveEnds`, when the snapshot carries a read point. */
	readonly evaluatedAt: number | undefined;
}

/** A frozen copy of one membership row, detached from the adapter-owned original. */
function copyPreviewMembership(row: SharingMembership): SharingMembership {
	return Object.freeze({
		subject: Object.freeze({ type: row.subject.type, id: row.subject.id }),
		role: row.role,
		createdAt: new Date(row.createdAt.getTime()),
		createdBy: Object.freeze({ type: row.createdBy.type, id: row.createdBy.id }),
		...(row.expiresAt === undefined ? {} : { expiresAt: new Date(row.expiresAt.getTime()) }),
		...(row.expiryRemainderMicros === undefined
			? {}
			: { expiryRemainderMicros: row.expiryRemainderMicros }),
	});
}

function capturePreviewGate(
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	member: ResourceRef | undefined,
	instant: number,
	inherited: boolean,
	leaving: boolean,
): PreviewGateCapture {
	// The gate-live ends judge the principal's seal observation, read from
	// its lookup — never another read of an original fact's `expiresAt`.
	// A fact with no seal observation contributes no live end here; the
	// binding below refuses that missing required observation outright.
	const ends = [
		...(principal.assignmentExpiries ?? []).filter((end) => end !== null),
		...(observedFactExpiries(principal) ?? []),
	].filter((end): end is number => end !== undefined && validEpochMs(end) && end > instant);
	const memberRow =
		member === undefined
			? undefined
			: state.memberships.find((entry) => sameRef(entry.subject, member));
	// A leave depends on its row remaining live through the last closing read.
	if (leaving && memberRow) ends.push(membershipEnd(memberRow));
	return Object.freeze({
		resourceVersion: state.resourceVersion,
		sharingRevision: state.sharingRevision,
		incarnationId: state.incarnationId,
		owner: Object.freeze({ type: state.ownership.subject.type, id: state.ownership.subject.id }),
		actor: copyRef(principal.subject),
		rows: Object.freeze(
			state.memberships.map((row) =>
				Object.freeze([row.subject.type, row.subject.id, row.role, membershipEnd(row)] as const),
			),
		),
		memberRow: memberRow ? copyPreviewMembership(memberRow) : undefined,
		actorLiveEnds: Object.freeze(ends),
		instant,
		evaluatedAt: inherited ? instant : undefined,
	});
}

/** The answer of `previewMutationAuthorization`. */
export type MutationAuthorizationPreview =
	| {
			readonly authorized: true;
			readonly state: SharingAccessSnapshot;
			readonly actor: TenantPrincipal;
			readonly access: SharingAccess;
			readonly capture: PreviewGateCapture;
	  }
	| { readonly authorized: false; readonly code: string };

/** A revision check with nothing to check: a native bound function, not a closure. */
const NO_REVISION_CHECK = Promise.resolve.bind(Promise, undefined) as () => Promise<undefined>;

/** The only idempotency answer a preview ever finishes a replay verdict with. */
const MISSING_REPLAY = Object.freeze({ status: "missing" as const });

/** A replay read that never reads: a native bound function, not a closure. */
const NO_REPLAY_READ = Promise.resolve.bind(Promise, MISSING_REPLAY) as MutationPorts["readReplay"];

/**
 * Every check `execute` runs for one captured command (not `acceptInvitation`) before it writes, in
 * the same order and on one resource snapshot: the command checks, the actor's tenant membership,
 * the management-permission or direct leave check, self-promotion, self-revocation through a group, the
 * delegation ceiling, the caller's `expectedSharingRevision`, the mutation's own preparation
 * (target resolution and eligibility, `GROUP_CANNOT_OWN`, expiry and invitation bounds) and the
 * owner-only rule for a deny-bearing role given to a group. No idempotency record is read (a
 * preview has no key to replay) and nothing is written: the prepared mutation is discarded and
 * `applyMutation` is never reached. A denial hides the resource's existence exactly as `execute`
 * does. The authorized answer carries a `PreviewGateCapture` taken synchronously when the
 * snapshot and qualified actor are observed, before the synchronous authorization and the preparation
 * below: callers rest every later decision and closing comparison on that capture, never on
 * the returned snapshot or principal object, which their owners may rewrite in place during
 * the preparation's target resolution.
 */
export async function previewMutationAuthorization(
	baseAccess: SharingAccess,
	context: TenantContext,
	command: CapturedSharingCommand,
	configuration: SharingResourceConfiguration,
	prepareMutation: MutationExecution["prepareMutation"],
): Promise<MutationAuthorizationPreview> {
	const refused = (code: string): MutationAuthorizationPreview =>
		Object.freeze({ authorized: false as const, code });
	if (command.kind === "acceptInvitation") return refused("INVALID_COMMAND");
	const invalid = validateMutationCommand(command, configuration, context.actor);
	if (invalid && !invalid.ok) return refused(invalid.code);
	// The ordinary preparation below resolves identities outside the adapter. Only run it when
	// the command can be decided on the flat route.
	if (
		flatDecisionRefused(baseAccess, command.resource.type) ||
		(configuration.adapter.governanceGate &&
			(command.kind === "leave" ||
				GOVERNANCE_FOUNDATION_COMMAND_KINDS.some((kind) => kind === command.kind)))
	)
		return refused("PREVIEW_UNAVAILABLE");
	const entry = hierarchyReadEntry(configuration.adapter);
	if (entry && (!entry.previewEnrolled || (await entry.previewEnrolled(context.tenantId))))
		return refused("PREVIEW_UNAVAILABLE");
	const ports: MutationPorts = Object.freeze({
		...genericMutationPorts(baseAccess),
		// A preview never reads or replays an idempotency record.
		readReplay: NO_REPLAY_READ,
	});
	const resolved = await ports.principal(context, context.actor, "actor");
	if (!resolved) return refused("NOT_TENANT_MEMBER");
	// A preview also projects the grant target and the transfer recipient into the authorized
	// snapshot: their direct row is then observed at the same read point as the actor's
	// authority, so no later read can mix a second observation into the answer.
	const member =
		command.kind === "transferOwnership" ? command.to : memberSubjectOf(command, context.actor);
	const state = await ports.readState(context, command.resource, configuration, resolved, member);
	if (!state) return refused("NOT_FOUND_OR_DENIED");
	const qualified = qualifyGraphPrincipal(resolved, state, member);
	// Pin the gate to one immutable instant (an inherited read point where
	// the snapshot carries one), reduced to epoch milliseconds the moment it
	// is read; the pinned clock hands out detached `Date`s, so a clock
	// provider mutating its returned `Date` during preparation cannot move
	// the instant this gate's decisions refer to.
	const instant = authorizationInstant(state, baseAccess.clock);
	const inherited = inheritedEvidence(state);
	const access: SharingAccess = { ...baseAccess, clock: pinnedClock(instant) };
	// Seal the gate's authorization observation first — the qualified
	// actor's fact list with each fact's one `expiresAt` observation in
	// its seal lookup (and the effective evidence principal's on an
	// inherited snapshot) — then capture the gate observation NOW,
	// synchronously, before authorization and every preparation `await`
	// below, so provider/adapter mutation of the returned snapshot, its
	// rows, or the qualified actor's fact arrays during those awaits
	// cannot rewrite what this authorization observes and rests on, and
	// the binding, delegation, and captured live ends all judge that one
	// observation. The gate's authorization judges the original effective
	// subject (see `captureDecisionPrincipal`), exactly as execute does;
	// the capture below takes only the copied actor reference from it, so
	// no subject value is flattened or eagerly read ahead of Core.
	const actorSeal = sealPrincipalFactExpiries(qualified, createFactExpiryObservation());
	const snapshot = sealEffectiveState(state, qualified, actorSeal).state;
	const capture = capturePreviewGate(
		snapshot,
		actorSeal.principal,
		member,
		instant,
		inherited !== undefined,
		command.kind === "leave",
	);
	const principal = captureDecisionPrincipal(actorSeal.principal);
	const expiries = new Set<number>();
	// Authorization and every dependent check through the revision
	// precondition run in THIS turn; a preview has no key to replay, so the
	// replay-only verdicts are finished with the same missing record the
	// stubbed port always answered — without crossing an `await` first.
	const synchronous = authorizeMutationSynchronously(
		access,
		context.actor,
		command,
		configuration,
		snapshot,
		principal,
		expiries,
	);
	const authorization =
		synchronous.kind === "replay" ? synchronous.finish(MISSING_REPLAY) : synchronous.result;
	if (authorization) return refused(authorization.ok ? "INVALID_COMMAND" : authorization.code);
	if (
		command.kind === "issueInvitation" &&
		!inheritedInvitationsSafe(access.policy, access.resources, "tenant")
	)
		return refused("FORBIDDEN");
	if (command.kind !== "revokeMember" && targetsOwnGroup(command, principal))
		return refused("SELF_PROMOTION");
	const selfRevocation = selfRevocationThroughGroup(
		access,
		command,
		configuration,
		snapshot,
		principal,
	);
	if (selfRevocation && !selfRevocation.ok) return refused(selfRevocation.code);
	const ceiling = delegationCeiling(
		instant,
		expiries,
		access,
		command,
		configuration,
		snapshot,
		principal,
	);
	if (ceiling && !ceiling.ok) return refused(ceiling.code);
	// Execute's revision precondition, without its replay lookup: a preview has nothing to replay.
	// Judged on the captured revision authorization observed, not the rewritable snapshot.
	const moved =
		command.expectedSharingRevision !== undefined &&
		command.expectedSharingRevision !== capture.sharingRevision;
	if (moved) return refused("SHARING_REVISION_CHANGED");
	// Preparation receives the actor as authorization observed it, at the
	// pinned instant, both detached from provider-owned objects — the
	// unsealed capture, original fact objects included, as before.
	const authorizedPrincipal = captureAuthorizedPrincipal(qualified, capture.actor);
	const prepared = (await prepareMutation(
		command,
		context,
		authorizedPrincipal,
		configuration,
		new Date(instant),
		ports.preparation,
		// Only `acceptInvitation` asks for a revision check, and it is never previewed.
		NO_REVISION_CHECK,
		// A preview allocates no invitation token or ID.
		true,
	)) as PreparedMutation | Extract<SharingMutationResult, { ok: false }>;
	if (!prepared.ok) return refused(prepared.code);
	// The one gate decision after the preparation `await` judges ownership
	// from BOTH captured references — actor and owner as authorization
	// observed them — not from a snapshot or principal their owners may have
	// rewritten in place while the target was being resolved.
	const groupDeny = await groupDenyRequiresOwnership(
		access,
		context,
		command,
		configuration,
		{ ...snapshot, ownership: { ...snapshot.ownership, subject: capture.owner } },
		authorizedPrincipal,
		prepared,
		ports,
	);
	if (groupDeny && !groupDeny.ok) return refused(groupDeny.code);
	return Object.freeze({
		authorized: true as const,
		state: snapshot,
		actor: principal,
		access,
		capture: prepared.recipientLiveEnds
			? Object.freeze({ ...capture, recipientLiveEnds: Object.freeze(prepared.recipientLiveEnds) })
			: capture,
	});
}
