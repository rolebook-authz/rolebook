import type { ResourceRef, RoleAssignment } from "@rolebook/core";
import {
	bindPrincipal,
	deniedWithoutAccess,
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
import { isGovernedExecutionKey } from "./governance-foundation-state.js";
import { inheritedInvitationsSafe } from "./governance-invitations.js";
import {
	applyGraphSnapshotPrincipal,
	graphSnapshotDecision,
	graphSnapshotInspected,
	GROUP_LINEAGE_FACT_TYPE,
	GROUP_MEMBER_FACT_TYPE,
	isUnqualifiedGraphSnapshot,
} from "./group-graph-facts.js";
import { hierarchyMutationEntry } from "./hierarchy-mutation-entry.js";
import { runEnrolledMutation } from "./hierarchy-mutation-runner.js";
import { hierarchyReadRuntime, inheritedEvidence } from "./hierarchy-runtime.js";
import {
	DelegationUnavailableError,
	HierarchyUnavailableError,
	InheritedScopeUnsupportedError,
} from "./hierarchy-structure.js";
import {
	bindMutationHooks,
	type MutationTransactionHooks,
	remainingMutationBudget,
	waitWithinMutationBudget,
} from "./mutation-transaction.js";
import {
	type createMutationPreparation,
	type PreparationPorts,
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
	let subjectFacts = 0;
	for (const fact of facts) {
		if (
			(fact.expiresAt !== undefined && !validEpochMs(fact.expiresAt)) ||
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
			continue;
		}
		if (!groups.some((candidate) => sameRef(candidate, group))) return undefined;
		// Flat group facts still travel only when that group can affect this mutation. Nested
		// lineage and member facts are the complete set: omitting one would hide an ancestor.
		const nested = fact.type === GROUP_LINEAGE_FACT_TYPE || fact.type === GROUP_MEMBER_FACT_TYPE;
		if (nested || relevantGroups.some((candidate) => sameRef(candidate, group)))
			required.push(fact);
	}
	if (principal.assignments.length > 0 && subjectFacts === 0) return undefined;
	// Every group that can affect this mutation must be fenceable. A relevant group the identity
	// adapter reported without a fact tagged with it would contribute its rules unfenced, so a
	// concurrent removal from that group could not close the mutation: refuse instead.
	for (const group of relevantGroups) {
		if (!required.some((fact) => fact.group !== undefined && sameRef(fact.group, group)))
			return undefined;
	}
	return Object.freeze(required);
}

/** The groups whose membership can affect this mutation; see `authorizationFactsForMutation`. */
function groupsAffectingMutation(
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
	mutation: PreparedMutation["mutation"],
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
	return groups.filter(
		(group) =>
			(memberships && state.memberships.some((membership) => sameRef(membership.subject, group))) ||
			ancestorRows.some((membership) => sameRef(membership.subject, group)) ||
			// A group assignment contributes rules without any stored resource membership.
			principal.assignments.some((assignment) =>
				assignmentApplies(state.resource, [group], assignment),
			) ||
			(mutation.kind === "consumeInvitation" && sameRef(mutation.subject, group)),
	);
}

function validateMutationCommand(
	command: CapturedSharingCommand,
	configuration: SharingResourceConfiguration,
	actor: ResourceRef,
): SharingMutationResult | undefined {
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

function readIdempotencyReplay(
	configuration: SharingResourceConfiguration,
	context: TenantContext,
	command: CapturedSharingCommand,
	idempotencyFingerprint: string,
) {
	return configuration.adapter.readMutationIdempotency({
		tenantId: context.tenantId,
		resourceId: command.resource.id,
		idempotencyKey: command.idempotencyKey,
		idempotencyFingerprint,
	});
}

/**
 * The read that produced `state` already expanded this snapshot's team closure. Apply that
 * decision before any group check. A principal that has no decision (flat, or no graph row)
 * is unchanged. Applying the same decision twice is stable.
 *
 * ROLEBOOK-111: a graph read replaces requested team principals with the directory's lineage, so a
 * `changeRole`/`revokeMember` snapshot is usable only when its decision attests that the changed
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

async function authorizeMutation(
	access: SharingAccess,
	command: CapturedSharingCommand,
	context: TenantContext,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	idempotencyFingerprint: string,
	ports: MutationPorts,
	expiries: Set<number>,
): Promise<SharingMutationResult | undefined> {
	if (command.kind === "acceptInvitation") return undefined;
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
		if (decision?.allowed) return undefined;
		// Un-sharing from one's own group can remove the very permission that allowed it, so a
		// same-key retry of a committed revocation is denied now. Replay it instead of reporting
		// FORBIDDEN; the fingerprint binds the key to this actor, tenant, and command.
		if (command.kind === "revokeMember" && targetsOwnGroup(command, principal)) {
			const replay = await ports.readReplay(
				configuration,
				context,
				command,
				idempotencyFingerprint,
			);
			// Only this actor's own committed revocation replays: the fingerprint binds the key to the
			// actor, so no other caller gets this answer. It still tells the actor whether the resource
			// exists, a documented exception that keeps the retry idempotent. A key that another
			// command recorded is no replay and is denied like any other attempt.
			if (replay.status === "already_applied") return successfulMutation(replay);
		}
		return denied();
	}
	if (decision?.allowed && sameRef(state.ownership.subject, principal.subject)) return undefined;
	const replay = await ports.readReplay(configuration, context, command, idempotencyFingerprint);
	// As above, only the actor's own committed transfer replays, so a former owner's retry still
	// succeeds after the transfer left it with no access.
	if (replay.status === "already_applied") return successfulMutation(replay);
	if (replay.status === "conflict")
		return decision?.allowed ? invalidMutation("CONFLICT") : denied();
	return decision?.allowed ? invalidMutation("OWNER_TRANSFER_REQUIRED") : denied();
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

/** The invitation creator a first acceptance must also fence in the storage transaction. */
interface CreatorFence {
	readonly subject: ResourceRef;
	readonly facts: readonly TransactionalAuthorizationFact[];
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
	state: SharingAccessSnapshot,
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
		creatorState.sharingRevision !== state.sharingRevision ||
		creatorState.resourceVersion !== state.resourceVersion
	)
		return "conflict";
	const qualified = qualifyGraphPrincipal(creator, creatorState, undefined);
	const binding = bindPrincipal(access, configuration, creatorState, qualified);
	const permission = configuration.management.invitations;
	if (!binding?.bound.check({ permission, resource: creatorState.resource }).allowed)
		return "unavailable";
	if (!isOwner(creatorState, qualified)) {
		const role = memberPolicyRole(configuration, acceptance.role);
		const consumer = mutationSubject(prepared.mutation);
		const toGroup = consumer === undefined || !sameRef(consumer, principal.subject);
		if (
			role === undefined ||
			!coversChange(
				access,
				configuration,
				creatorState,
				qualified,
				{
					now: prepared.now.getTime(),
					current: undefined,
					currentEnd: prepared.now.getTime(),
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
	if (!fenceIdentityAssignments(qualified, creatorState, prepared.now.getTime(), expiries))
		return "unavailable";
	const facts = authorizationFactsForMutation(
		qualified,
		context.tenantId,
		groupsAffectingMutation(qualified, creatorState, prepared.mutation),
	);
	return facts ? Object.freeze({ subject: qualified.subject, facts }) : "unavailable";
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
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	idempotencyFingerprint: string,
	prepared: PreparedMutation,
	creator: CreatorFence | undefined,
	ports: MutationPorts,
	hooks: MutationTransactionHooks | undefined,
): Promise<SharingMutationResult | undefined> {
	const audit = mutationAuditEvent(auditEventId(ids), context, command, principal, prepared);
	const eligibilityTarget =
		prepared.mutation.kind === "revokeMember" ? undefined : mutationSubject(prepared.mutation);
	const authorizationFacts = authorizationFactsForMutation(
		principal,
		context.tenantId,
		// Memberships the owner's recovery decision ignored cannot affect it, so need no fence.
		groupsAffectingMutation(
			principal,
			state,
			prepared.mutation,
			!ownerRecovery(command, state, principal),
		),
	);
	if (!authorizationFacts) return invalidMutation("FORBIDDEN");
	const requiredAuthorizationFacts = creator
		? Object.freeze([...authorizationFacts, ...creator.facts])
		: authorizationFacts;
	for (const fact of requiredAuthorizationFacts) {
		if (fact.expiresAt === undefined) continue;
		if (!validEpochMs(fact.expiresAt) || fact.expiresAt <= prepared.now.getTime())
			return invalidMutation("FORBIDDEN");
		expiries.add(fact.expiresAt);
	}
	if (!fenceIdentityAssignments(principal, state, prepared.now.getTime(), expiries))
		return invalidMutation("FORBIDDEN");
	// The budget is checked once more before the write; the adapter enforces it from here on.
	remainingMutationBudget(hooks?.deadline);
	const request: ApplyMutationRequest = {
		tenantId: context.tenantId,
		resourceId: command.resource.id,
		...(expiries.size > 0 && { reliedAuthorityExpiries: [...expiries] }),
		expectedResourceVersion: state.resourceVersion,
		expectedSharingRevision: state.sharingRevision,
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
	const applied = await ports.apply(configuration, bindMutationHooks(request, hooks));
	if (applied.status === "applied" || applied.status === "already_applied") {
		return successfulMutation(applied, prepared.invitation, access.policyVersion);
	}
	if (applied.status === "conflict") {
		// Adapters also report an idempotency key already recorded under another fingerprint as a
		// conflict, and that one is permanent: retrying would replay the whole attempt only to reach
		// the same answer. Tell it apart from a revision race before the caller retries.
		const replay = await ports.readReplay(configuration, context, command, idempotencyFingerprint);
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
		readReplay: readIdempotencyReplay,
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
	state: SharingAccessSnapshot,
	fingerprint: string,
	ports: MutationPorts,
): Promise<SharingMutationResult | undefined> {
	const expected = command.expectedSharingRevision;
	if (expected === undefined || expected === state.sharingRevision) return undefined;
	const replay = await ports.readReplay(configuration, context, command, fingerprint);
	if (replay.status === "already_applied") return successfulMutation(replay);
	if (replay.status === "conflict") return invalidMutation("CONFLICT");
	return invalidMutation("SHARING_REVISION_CHANGED");
}

/** One complete authorization and commit attempt. `undefined` reports a revision conflict. */
async function attemptMutation(
	execution: MutationExecution,
	context: TenantContext,
	command: CapturedSharingCommand,
	configuration: SharingResourceConfiguration,
	fingerprint: string,
	ports: MutationPorts = genericMutationPorts(execution.access),
	hooks?: MutationTransactionHooks,
): Promise<SharingMutationResult | undefined> {
	const resolved = await ports.principal(context, context.actor, "actor");
	if (!resolved) return invalidMutation("NOT_TENANT_MEMBER");
	const member =
		command.kind === "changeRole" || command.kind === "revokeMember" ? command.subject : undefined;
	const state = await ports.readState(context, command.resource, configuration, resolved, member);
	// No token is valid for a missing resource. Answering as for a wrong token keeps acceptance from
	// telling an existing resource from a missing one.
	if (!state)
		return invalidMutation(
			command.kind === "acceptInvitation" ? "INVITATION_UNAVAILABLE" : "NOT_FOUND_OR_DENIED",
		);
	// Group checks, delegation, recipient match and the effect all see this snapshot's closure.
	const principal = qualifyGraphPrincipal(resolved, state, member);
	const inherited = inheritedEvidence(state);
	const now = inherited ? new Date(inherited.readPoint.evaluatedAt) : execution.clock.now();
	const access = { ...execution.access, clock: { now: () => now } };
	const expiries = new Set<number>();
	const authorizationResult = await authorizeMutation(
		access,
		command,
		context,
		configuration,
		state,
		principal,
		fingerprint,
		ports,
		expiries,
	);
	if (authorizationResult) return authorizationResult;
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
		state,
		principal,
	);
	if (selfRevocation) return selfRevocation;
	const ceiling = delegationCeiling(
		now.getTime(),
		expiries,
		access,
		command,
		configuration,
		state,
		principal,
	);
	if (ceiling) {
		// Older versions could commit a longer term. The actor-bound fingerprint proves this exact write.
		const replay = await ports.readReplay(configuration, context, command, fingerprint);
		return replay.status === "already_applied" ? successfulMutation(replay) : ceiling;
	}
	const checkRevision = () =>
		revisionPrecondition(command, context, configuration, state, fingerprint, ports);
	if (command.kind !== "acceptInvitation") {
		const precondition = await checkRevision();
		if (precondition) return precondition;
	}
	const prepared = await execution.prepareMutation(
		command,
		context,
		principal,
		configuration,
		now,
		ports.preparation,
		checkRevision,
	);
	if ("code" in prepared && prepared.ok) return prepared;
	if (!prepared.ok) {
		// A refusal that time or identity can cause after the command first applied is checked
		// against the idempotency record: a retried grant whose short expiry has since passed, or
		// whose target has since left the tenant, still answers its original success.
		if (
			prepared.code === "NOT_TENANT_MEMBER" ||
			(command.kind === "issueInvitation" && prepared.code === "INVITATION_EXPIRED") ||
			((command.kind === "grantRole" || command.kind === "changeRole") &&
				prepared.code === "MEMBERSHIP_EXPIRY_INVALID")
		) {
			const replay = await ports.readReplay(configuration, context, command, fingerprint);
			if (replay.status === "already_applied") return successfulMutation(replay);
			if (replay.status === "conflict") return invalidMutation("CONFLICT");
		}
		return prepared;
	}
	const groupDeny = await groupDenyRequiresOwnership(
		access,
		context,
		command,
		configuration,
		state,
		principal,
		prepared,
		ports,
	);
	if (groupDeny) return groupDeny;
	const creator = await invitationCreatorAuthority(
		expiries,
		access,
		context,
		command,
		configuration,
		state,
		principal,
		prepared,
		ports,
	);
	if (creator === "unavailable") return invalidMutation("INVITATION_UNAVAILABLE");
	if (creator === "conflict") return undefined;
	if (prepared.acceptance) {
		await ports.beforeAcceptanceRevision?.(prepared);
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
		state,
		principal,
		fingerprint,
		prepared,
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
			// transaction after the enrolled prefix, with transaction-bound ports only.
			run: (io) =>
				runEnrolledMutation(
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
						success: (replay) => successfulMutation(replay),
					},
					io,
				),
		});
		if (entered.kind === "enrolled") return entered.result;
		if (entered.kind === "closed")
			return invalidMutation(
				command.kind === "acceptInvitation" ? "INVITATION_UNAVAILABLE" : "NOT_FOUND_OR_DENIED",
			);
		if (entered.kind !== "flat") throw new HierarchyUnavailableError("corrupt");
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
	if (fingerprint === undefined) {
		fingerprint = access.callbacks.invitationTokens.digest(
			commandFingerprintPayload(context, command),
		);
	}
	for (let attempt = 0; attempt <= execution.retries; attempt += 1) {
		remainingMutationBudget(hooks?.deadline);
		const result = await attemptMutation(
			execution,
			context,
			command,
			configuration,
			fingerprint,
			undefined,
			hooks,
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
		const principal = await principalFor(access, context);
		if (!principal) return lookupRefused("NOT_TENANT_MEMBER");
		const fingerprint = access.callbacks.invitationTokens.digest(
			commandFingerprintPayload(context, command),
		);
		const adapter = configuration.adapter;
		const read = adapter.lookupMutationIdempotency;
		// The facade offers the lookup only when every resource adapter implements the pure read.
		if (typeof read !== "function") throw new AdapterContractError();
		const record = await read.call(adapter, {
			tenantId: context.tenantId,
			resourceId: command.resource.id,
			idempotencyKey: command.idempotencyKey,
			idempotencyFingerprint: fingerprint,
		});
		if (record.status === "already_applied") {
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
		if (record.status === "conflict" && (await visible().catch(() => false)))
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

function lookupRefused(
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

/** The answer of `previewMutationAuthorization`. */
export type MutationAuthorizationPreview =
	| {
			readonly authorized: true;
			readonly state: SharingAccessSnapshot;
			readonly actor: TenantPrincipal;
			readonly access: SharingAccess;
	  }
	| { readonly authorized: false; readonly code: string };

/** A revision check with nothing to check: a native bound function, not a closure. */
const NO_REVISION_CHECK = Promise.resolve.bind(Promise, undefined) as () => Promise<undefined>;

/**
 * Every check `execute` runs for one captured command (not `acceptInvitation`) before it writes, in
 * the same order and on one resource snapshot: the command checks, the actor's tenant membership,
 * the management-permission check, self-promotion, self-revocation through a group, the
 * delegation ceiling, the caller's `expectedSharingRevision`, the mutation's own preparation
 * (target resolution and eligibility, `GROUP_CANNOT_OWN`, expiry and invitation bounds) and the
 * owner-only rule for a deny-bearing role given to a group. No idempotency record is read (a
 * preview has no key to replay) and nothing is written: the prepared mutation is discarded and
 * `applyMutation` is never reached. A denial hides the resource's existence exactly as `execute`
 * does.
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
	const ports: MutationPorts = Object.freeze({
		...genericMutationPorts(baseAccess),
		// A preview never reads or replays an idempotency record.
		readReplay: async () => Object.freeze({ status: "missing" as const }),
	});
	const resolved = await ports.principal(context, context.actor, "actor");
	if (!resolved) return refused("NOT_TENANT_MEMBER");
	const member =
		command.kind === "changeRole" || command.kind === "revokeMember" ? command.subject : undefined;
	const state = await ports.readState(context, command.resource, configuration, resolved, member);
	if (!state) return refused("NOT_FOUND_OR_DENIED");
	const principal = qualifyGraphPrincipal(resolved, state, member);
	const inherited = inheritedEvidence(state);
	const now = inherited ? new Date(inherited.readPoint.evaluatedAt) : baseAccess.clock.now();
	const access: SharingAccess = { ...baseAccess, clock: { now: () => now } };
	const expiries = new Set<number>();
	const authorization = await authorizeMutation(
		access,
		command,
		context,
		configuration,
		state,
		principal,
		"preview",
		ports,
		expiries,
	);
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
		state,
		principal,
	);
	if (selfRevocation && !selfRevocation.ok) return refused(selfRevocation.code);
	const ceiling = delegationCeiling(
		now.getTime(),
		expiries,
		access,
		command,
		configuration,
		state,
		principal,
	);
	if (ceiling && !ceiling.ok) return refused(ceiling.code);
	// Execute's revision precondition, without its replay lookup: a preview has nothing to replay.
	const moved =
		command.expectedSharingRevision !== undefined &&
		command.expectedSharingRevision !== state.sharingRevision;
	if (moved) return refused("SHARING_REVISION_CHANGED");
	const prepared = (await prepareMutation(
		command,
		context,
		principal,
		configuration,
		now,
		ports.preparation,
		// Only `acceptInvitation` asks for a revision check, and it is never previewed.
		NO_REVISION_CHECK,
	)) as PreparedMutation | Extract<SharingMutationResult, { ok: false }>;
	if (!prepared.ok) return refused(prepared.code);
	const groupDeny = await groupDenyRequiresOwnership(
		access,
		context,
		command,
		configuration,
		state,
		principal,
		prepared,
		ports,
	);
	if (groupDeny && !groupDeny.ok) return refused(groupDeny.code);
	return Object.freeze({ authorized: true as const, state, actor: principal, access });
}
