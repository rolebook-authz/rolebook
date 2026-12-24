/**
 * Seal evidence from a locked sharing view. Core codes come from the policy authorizer and the
 * delegation ceiling. A missing role, an unreadable expiry, or a thrown check is unavailable.
 * This module never returns a constant allow.
 */
import type {
	BoundAuthorizer,
	ResourceRef,
	RoleAssignment,
	RolebookPolicy,
	TrustedResource,
} from "@rolebook/core";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import {
	actorCoversRole,
	temporalCeiling,
	identityEnd,
	identityDeadlines,
	preciseEnd,
	effectiveRules,
	type DelegatingActor,
} from "./delegation.js";
import { validEpochMs } from "./epoch.js";
import {
	classifyGovernanceFoundationRevokedEffect,
	governanceFoundationBeneficiary,
	governanceFoundationIndependence,
	governanceFoundationRequiredGuards,
	governanceFoundationTransferInitiation,
	readGovernanceFoundationClock,
	type GovernanceFoundationSealEvidence,
} from "./governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	type GovernanceFoundationGuardName,
	type GovernanceFoundationPartyRole,
	type GovernanceFoundationPayload,
	type GovernanceFoundationPolicyRolePair,
	type GovernanceFoundationPriorWitness,
	type GovernanceFoundationRef,
	type GovernanceFoundationRequest,
} from "./governance-foundation-types.js";
import {
	governanceActorKey,
	GOVERNANCE_UNRESOLVED_POLICY_ROLE,
	governanceDsActorResult,
	governanceRecordInheritanceProof,
	governanceUnresolvedRole,
	type GovernanceLockedResource,
	type GovernanceProjection,
} from "./governance-inheritance-proof.js";
import { governanceMembershipWitnessId } from "./governance-rehydrate.js";
import {
	createGovernanceFactAuthority,
	governanceOmitUnresolvedRole,
	governanceOperationTuples,
	governanceSessionFactGate,
	governanceSessionFreeAttributes,
	sessionFactFree,
	type GovernanceFactAuthority,
} from "./governance-session-facts.js";
import { MAX_BINDING_ASSIGNMENTS } from "./hierarchy-inheritance.js";

export interface GovernanceLiveMembership {
	readonly subject: GovernanceFoundationRef;
	readonly role: string;
	readonly expiresAt: number | null;
	readonly expiryRemainderMicros?: number;
}

export interface GovernanceSealFacts {
	readonly now: number;
	readonly policy:
		| { readonly pair: GovernanceFoundationPolicyRolePair; readonly threshold: number }
		| "unavailable";
	readonly incarnation: string | "unavailable";
	readonly memberships: readonly GovernanceLiveMembership[] | "unavailable";
	readonly owner: GovernanceFoundationRef | "unavailable";
	readonly sharingRevision: string | "unavailable";
	readonly targetEligibility: "eligible" | "ineligible" | "unavailable";
	readonly targetKind: "user" | "group";
	readonly partyEligibility: (
		subject: GovernanceFoundationRef,
	) => Promise<"eligible" | "ineligible" | "unavailable">;
	/**
	 * True when a locked group graph is bound. Without one, a group target's members cannot be seen,
	 * so such a request cannot seal (see `unresolvedGroupTarget`).
	 */
	readonly groupGraphBound: boolean;
	readonly inheritingTypes: ReadonlySet<string>;
	readonly projection: GovernanceProjection;
	readonly principalClosure: (
		subject: GovernanceFoundationRef,
	) => Promise<readonly GovernanceFoundationRef[] | "unavailable">;
	readonly policyDocument: RolebookPolicy;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly ownershipRole: string;
	readonly management: { readonly members: string; readonly ownership: string };
	readonly resource: GovernanceFoundationRef;
	readonly parents?: readonly GovernanceFoundationRef[];
	readonly attributes?: Readonly<Record<string, unknown>>;
	/**
	 * Chain and attributes from the locked resource row. `"unbound"` is unavailable.
	 * Omitted only as the interim default until the attachment passes the locked row.
	 */
	readonly lockedResource?: GovernanceLockedResource | "unbound";
	/** Same createGovernanceFactAuthority object as factSources. "unbound" is unavailable. Omitted fences are incomplete. */
	readonly factAuthority?: GovernanceFactAuthority | "unbound";
	/** Earliest validity boundaries of the transaction-local identity and group facts. */
	readonly identityExpiries?: ReadonlyMap<string, readonly string[]>;
	/**
	 * Subject-only group evidence that cannot see a team holding a role on this resource. A party's
	 * standing is then unavailable unless its own rows explicitly deny it (see `confirmable`), and an
	 * approve or reject by such a party is answered as for an unknown request. Terminal refusals
	 * decided before the parties stand.
	 */
	readonly subjectOnlyIncomplete?: boolean;
	/**
	 * The group subject types, set only under subject-only group evidence. An identity assignment
	 * held by such a subject may belong to any party: the direct check binds it for a member, and
	 * this evidence cannot see who is one. It is counted as possibly the party's (see
	 * `partyGuardAssignments`).
	 */
	readonly subjectOnlyGroupTypes?: ReadonlySet<string>;
}

/**
 * Seal evidence in which a party was not confirmed only because subject-only evidence could not
 * see its teams: their roles on the resource, or whether their roles count toward its bound. A caller in this set is answered as if the request were unknown: whether it may
 * act cannot be established, and a distinct answer would tell it the request exists.
 */
const UNCONFIRMED = new WeakMap<object, ReadonlySet<string>>();

/** Whether `party` was left unconfirmed in `evidence` by subject-only evidence. */
export function governanceEvidenceUnconfirmed(
	evidence: object,
	party: { readonly type: string; readonly id: string },
): boolean {
	return UNCONFIRMED.get(evidence)?.has(JSON.stringify([party.type, party.id])) === true;
}

/**
 * Under incomplete subject-only evidence a party's standing cannot be confirmed either way: a team
 * it may belong to could deny it (so passing guards prove nothing) or grant it the authority a
 * guard reports missing (so a rejection it recorded could still count). Only the party's own
 * explicit deny is decisive, because no team can lift a deny.
 *
 * A passing party is also unconfirmed when roles held by groups could carry its assignment count
 * over the binding bound (see `partyGuards`).
 */
function confirmable(
	facts: GovernanceSealFacts,
	guards: Readonly<Record<string, string>>,
	eligibility: "eligible" | "ineligible" | "unavailable",
	countUnconfirmed: boolean,
): "eligible" | "ineligible" | "unavailable" {
	if (eligibility !== "eligible") return eligibility;
	// A pass depends on the count being within the bound. A refusal stands whatever the count.
	if (countUnconfirmed && Object.values(guards).every((code) => code === "ALLOWED"))
		return "unavailable";
	if (facts.subjectOnlyIncomplete !== true) return eligibility;
	return Object.values(guards).some((code) => code === "EXPLICIT_DENY")
		? eligibility
		: "unavailable";
}

/**
 * The guards of a party left unconfirmed: every code becomes unavailable. `confirmable` leaves a
 * party unconfirmed only when none of its guards is an explicit deny (all of them pass, or the
 * evidence is incomplete and none denies), so there is no deny to keep.
 * The foundation reads a refusing guard before eligibility, so a `NOT_GRANTED` a team could have
 * supplied must not stay a refusal: it would skip a rejection that may be a veto, or terminally
 * refuse an owner's consent, on evidence known to be incomplete.
 */
function unconfirmedGuards(
	guards: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
	return Object.freeze(
		Object.fromEntries(Object.keys(guards).map((name) => [name, "AUTHORITY_UNAVAILABLE"])),
	);
}

/**
 * Without a bound group graph, closures are the subject alone, so they cannot show who belongs to
 * a group target. No party can then be shown independent of the group it would benefit, and the
 * request cannot seal. That must not decide how a caller is answered: a party its own evidence
 * already refuses is not counted whatever its groups, so it keeps its closure and stays
 * unqualified (an outsider is answered as for an unknown request); only a party that would
 * otherwise count is left with an unavailable closure.
 */
function unresolvedGroupTarget(facts: GovernanceSealFacts): boolean {
	return !facts.groupGraphBound && facts.targetKind === "group";
}

function wouldCount(
	eligibility: "eligible" | "ineligible" | "unavailable",
	guards: Readonly<Record<string, string>>,
): boolean {
	return eligibility === "eligible" && Object.values(guards).every((code) => code === "ALLOWED");
}

function reliedAuthorityExpiries(
	facts: GovernanceSealFacts,
	chain: readonly GovernanceFoundationRef[],
	closures: ReadonlyMap<string, readonly GovernanceFoundationRef[] | "unavailable">,
): readonly number[] | "unavailable" {
	const expiries = new Set<number>();
	const scopes = new Set(chain.map((ref) => JSON.stringify([ref.type, ref.id])));
	const principals = new Set<string>();
	for (const closure of closures.values()) {
		if (closure === "unavailable" || !closure[0]) continue;
		for (const principal of closure) {
			const key = JSON.stringify([principal.type, principal.id]);
			principals.add(key);
			for (const instant of identityDeadlines(facts.identityExpiries, closure[0], principal)) {
				const milliseconds = Date.parse(instant);
				if (!validEpochMs(milliseconds) || milliseconds <= facts.now) return "unavailable";
				expiries.add(milliseconds);
			}
		}
	}
	for (const [assignment, end] of facts.projection.identityEnds ?? []) {
		if (!principals.has(JSON.stringify([assignment.subject.type, assignment.subject.id]))) continue;
		const scope = assignment.scope.resource;
		if (
			!sameSubject(scope, facts.resource) &&
			!(
				assignment.scope.appliesTo === "descendants" &&
				scopes.has(JSON.stringify([scope.type, scope.id]))
			)
		)
			continue;
		if (!validEpochMs(end) || end <= facts.now) return "unavailable";
		expiries.add(end);
	}
	for (const membership of facts.projection.memberships) {
		if (
			membership.expiresAt === null ||
			!scopes.has(JSON.stringify([membership.scope.type, membership.scope.id])) ||
			!principals.has(JSON.stringify([membership.subject.type, membership.subject.id]))
		)
			continue;
		if (!validEpochMs(membership.expiresAt) || membership.expiresAt <= facts.now)
			return "unavailable";
		expiries.add(membership.expiresAt);
	}
	return Object.freeze([...expiries].sort((left, right) => left - right));
}

interface GuardInput {
	readonly facts: GovernanceSealFacts;
	readonly party: GovernanceFoundationRef;
	readonly partyRole: GovernanceFoundationPartyRole;
	readonly command: GovernanceFoundationPayload;
	readonly trusted: TrustedResource;
	readonly principals?: readonly GovernanceFoundationRef[];
	/**
	 * The current owner asked for this command or approved it. Only then can another approver pass
	 * the ceiling of a role that no longer resolves; the inheritance admission rechecks the owner.
	 */
	readonly ownerBacked?: boolean;
}

function sameSubject(left: GovernanceFoundationRef, right: GovernanceFoundationRef): boolean {
	return left.type === right.type && left.id === right.id;
}

function mappedRole(
	roles: Readonly<Record<string, string>>,
	sharingRole: string,
): string | undefined {
	return Object.hasOwn(roles, sharingRole) ? roles[sharingRole] : undefined;
}

function coreCode(
	decision: { readonly allowed?: boolean; readonly code?: unknown } | undefined,
): string {
	if (decision?.allowed === true) return "ALLOWED";
	if (decision?.code === "NOT_GRANTED" || decision?.code === "EXPLICIT_DENY") return decision.code;
	return "AUTHORITY_UNAVAILABLE";
}

function checkPermission(
	bound: BoundAuthorizer,
	permission: string,
	resource: TrustedResource,
): string {
	try {
		const decision = bound.check({ permission: permission as never, resource });
		return coreCode(decision);
	} catch {
		return "AUTHORITY_UNAVAILABLE";
	}
}

function liveMemberships(
	memberships: readonly GovernanceLiveMembership[],
	party: GovernanceFoundationRef,
	now: number,
): readonly GovernanceLiveMembership[] | undefined {
	const live: GovernanceLiveMembership[] = [];
	for (const membership of memberships) {
		if (!sameSubject(membership.subject, party)) continue;
		if (membership.expiresAt === null) {
			live.push(membership);
			continue;
		}
		if (!validEpochMs(membership.expiresAt)) return undefined;
		if (preciseEnd(membership.expiresAt, membership.expiryRemainderMicros) > now)
			live.push(membership);
	}
	return live;
}

/** A blank or unread sharing revision is unavailable. Never fabricate `"0"`. */
export function missingSharingRevision(revision: string | "unavailable"): boolean {
	return revision === "unavailable" || revision.length === 0;
}

function membershipWitness(membership: GovernanceLiveMembership): GovernanceFoundationPriorWitness {
	return Object.freeze({
		kind: "membership",
		membershipId: governanceMembershipWitnessId(membership.subject),
		role: membership.role,
		expiresAt: membership.expiresAt,
	});
}

/**
 * Prior row for `target` at `now`. A malformed expiry is unreadable. No row is a readable absence
 * (`absent`), so grant matches and change/revoke compare as a terminal prior mismatch.
 *
 * An expired row grants nothing, so for a grant and a change it is not prior state either: a grant
 * replaces it outright (as on the direct path) and a change names a live membership. A revoke is
 * the one command that deletes an expired row (the direct path cleans it up the same way), so for
 * a revoke (`stored: true`) an expired row is witnessed exactly as stored, with its past expiry. A
 * live row is still preferred: there is at most one row per subject, and taking access away never
 * needs that access to still be live.
 */
function priorMembership(
	memberships: readonly GovernanceLiveMembership[],
	target: GovernanceFoundationRef,
	now: number,
	stored: boolean,
): GovernanceLiveMembership | "absent" | "unavailable" {
	if (!validEpochMs(now) || now < 0) return "unavailable";
	let live: GovernanceLiveMembership | undefined;
	let expired: GovernanceLiveMembership | undefined;
	for (const membership of memberships) {
		if (!sameSubject(membership.subject, target)) continue;
		// A foundation prior witness carries whole milliseconds and cannot pin a fractional end.
		if (membership.expiryRemainderMicros) return "unavailable";
		if (membership.expiresAt !== null) {
			if (!validEpochMs(membership.expiresAt) || membership.expiresAt < 0) return "unavailable";
			if (membership.expiresAt <= now) {
				if (expired === undefined) expired = membership;
				continue;
			}
		}
		if (live === undefined) live = membership;
	}
	return live ?? (stored ? expired : undefined) ?? "absent";
}

export function governanceLivePrior(
	payload: GovernanceFoundationPayload,
	memberships: readonly GovernanceLiveMembership[],
	owner: GovernanceFoundationRef | "unavailable",
	sharingRevision: string | "unavailable",
	now: number,
): GovernanceFoundationPriorWitness | "unavailable" {
	if (
		payload.command === "grantRole" ||
		payload.command === "changeRole" ||
		payload.command === "revokeMember"
	) {
		const target = priorMembership(
			memberships,
			payload.target,
			now,
			payload.command === "revokeMember",
		);
		if (target === "unavailable") return "unavailable";
		if (target === "absent") return Object.freeze({ kind: "absent" });
		return membershipWitness(target);
	}
	if (owner === "unavailable" || missingSharingRevision(sharingRevision)) return "unavailable";
	return Object.freeze({ kind: "ownership", owner, ownershipRevision: sharingRevision });
}

function roleEffects(
	policy: RolebookPolicy,
	name: string,
): readonly ("allow" | "deny")[] | undefined {
	const roles = (policy as { readonly roles?: unknown }).roles;
	if (roles === null || typeof roles !== "object") return undefined;
	const role = (roles as Record<string, unknown>)[name];
	if (role === null || typeof role !== "object") return undefined;
	const rules = (role as { readonly rules?: unknown }).rules;
	if (!Array.isArray(rules)) return undefined;
	const effects: ("allow" | "deny")[] = [];
	for (const rule of rules) {
		if (rule === null || typeof rule !== "object") return undefined;
		const effect = (rule as { readonly effect?: unknown }).effect;
		if (effect !== "allow" && effect !== "deny") return undefined;
		effects.push(effect);
	}
	return effects;
}

function inherited(policy: RolebookPolicy, name: string): readonly string[] | undefined {
	const roles = (policy as { readonly roles?: unknown }).roles;
	if (roles === null || typeof roles !== "object") return undefined;
	const role = (roles as Record<string, unknown>)[name];
	if (role === null || typeof role !== "object") return undefined;
	const value = (role as { readonly inherits?: unknown }).inherits;
	if (value === undefined) return [];
	if (!Array.isArray(value)) return undefined;
	const names: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || item.length === 0) return undefined;
		names.push(item);
	}
	return names;
}

/**
 * Removed-role closure. The first label is the sharing role. Inherited policy roles are tracked
 * by policy-role name, not by that sharing label. A policy role that reuses the sharing name keeps
 * the one foundation label and its deny effects are merged into that entry.
 */
export function governanceRoleClosure(
	policy: RolebookPolicy,
	sharingRole: string,
	policyRoleName: string,
):
	| readonly { readonly role: string; readonly effects: readonly ("allow" | "deny")[] }[]
	| undefined {
	const first = roleEffects(policy, policyRoleName);
	if (!first) return undefined;
	const closure: { role: string; effects: readonly ("allow" | "deny")[] }[] = [
		{ role: sharingRole, effects: [...first] },
	];
	const seenPolicy = new Set<string>([policyRoleName]);
	const pending = [policyRoleName];
	const walked = new Set<string>();
	while (pending.length > 0) {
		const name = pending.pop();
		if (name === undefined || walked.has(name)) continue;
		walked.add(name);
		const next = inherited(policy, name);
		if (!next) return undefined;
		for (const parent of next) {
			if (closure.length > 128) return undefined;
			if (!seenPolicy.has(parent)) {
				const effects = roleEffects(policy, parent);
				if (!effects) return undefined;
				seenPolicy.add(parent);
				const existing = closure.findIndex((entry) => entry.role === parent);
				if (existing >= 0) {
					const prior = closure[existing];
					if (!prior) return undefined;
					closure[existing] = { role: prior.role, effects: [...prior.effects, ...effects] };
				} else {
					closure.push({ role: parent, effects });
				}
			}
			pending.push(parent);
		}
	}
	return closure;
}

function resolvedResource(facts: GovernanceSealFacts):
	| {
			readonly parents: readonly GovernanceFoundationRef[];
			readonly attributes: Readonly<Record<string, unknown>> | undefined;
	  }
	| "unavailable" {
	if (facts.lockedResource === "unbound") return "unavailable";
	const locked =
		facts.lockedResource !== undefined ? facts.lockedResource : facts.projection.lockedResource;
	if (locked === undefined) return { parents: facts.parents ?? [], attributes: facts.attributes };
	if (locked.hierarchyRevision.length === 0) return "unavailable";
	for (const parent of locked.parents) {
		if (parent.type.length === 0 || parent.id.length === 0) return "unavailable";
	}
	return { parents: locked.parents, attributes: locked.attributes };
}

function sameFactValue(left: unknown, right: unknown, seen: WeakMap<object, object>): boolean {
	if (Object.is(left, right)) return true;
	if (left === null || right === null) return false;
	if (typeof left !== "object" || typeof right !== "object") return false;
	if (seen.get(left) === right) return true;
	seen.set(left, right);
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
		for (let index = 0; index < left.length; index += 1) {
			if (!sameFactValue(left[index], right[index], seen)) return false;
		}
		return true;
	}
	const leftRecord = left as Record<string, unknown>;
	const rightRecord = right as Record<string, unknown>;
	const leftKeys = Object.keys(leftRecord);
	if (leftKeys.length !== Object.keys(rightRecord).length) return false;
	for (const key of leftKeys) {
		if (!Object.hasOwn(rightRecord, key)) return false;
		if (!sameFactValue(leftRecord[key], rightRecord[key], seen)) return false;
	}
	return true;
}

function factProjectionMatches(
	authority: GovernanceFactAuthority,
	party: GovernanceFoundationRef,
	tenantId: string,
	sharingRevision: string,
	attributes: Readonly<Record<string, unknown>>,
): boolean {
	if (authority.identity === "complete" && (party.type.length === 0 || party.id.length === 0))
		return false;
	if (
		authority.resource === "complete" &&
		!sameFactValue(attributes, authority.resourceAttributes, new WeakMap())
	)
		return false;
	const tenant = authority.context.tenant;
	if (authority.durableContext.includes("tenant") !== (tenant !== undefined)) return false;
	if (tenant !== undefined && (tenant.id.length === 0 || tenant.id !== tenantId)) return false;
	const sharing = authority.context.sharing;
	if (authority.durableContext.includes("sharing") !== (sharing !== undefined)) return false;
	if (
		sharing !== undefined &&
		(sharing.revision.length === 0 || sharing.revision !== sharingRevision)
	)
		return false;
	for (const key of Object.keys(authority.context)) {
		if (key !== "tenant" && key !== "sharing") return false;
	}
	return true;
}

function trustedFor(facts: GovernanceSealFacts): TrustedResource | undefined {
	const resolved = resolvedResource(facts);
	if (resolved === "unavailable") return undefined;
	const authority = resolveFactAuthority(facts);
	if (authority === "unavailable") return undefined;
	const filtered = governanceSessionFreeAttributes(resolved.attributes);
	if (
		authority.resource === "complete" &&
		!sameFactValue(filtered, authority.resourceAttributes, new WeakMap())
	)
		return undefined;
	try {
		return trustedResource(
			{ type: facts.resource.type, id: facts.resource.id },
			resolved.parents,
			authority.resource === "complete" ? { ...authority.resourceAttributes } : filtered,
		);
	} catch {
		return undefined;
	}
}

function operationRoles(
	facts: GovernanceSealFacts,
	payload: GovernanceFoundationPayload,
	includeRemoved = true,
): readonly string[] | "unavailable" {
	const roles: string[] = [];
	const addSharing = (name: string): boolean => {
		const mapped = mappedRole(facts.memberRoles, name);
		if (mapped === undefined || mapped.length === 0) return false;
		roles.push(mapped);
		return true;
	};
	if (payload.command === "grantRole" || payload.command === "changeRole") {
		if (!addSharing(payload.role)) return "unavailable";
	}
	if (includeRemoved && (payload.command === "changeRole" || payload.command === "revokeMember")) {
		if (governanceUnresolvedRole(facts.memberRoles, payload.prior.role))
			return governanceOmitUnresolvedRole(roles);
		if (!addSharing(payload.prior.role)) return "unavailable";
	}
	if (payload.command === "transferOwnership") {
		if (facts.ownershipRole.length === 0) return "unavailable";
		roles.push(facts.ownershipRole);
		if (payload.formerOwner.mode === "role" && !addSharing(payload.formerOwner.role))
			return "unavailable";
	}
	return roles.length === 0 && includeRemoved ? "unavailable" : roles;
}

function operationTuplesFor(facts: GovernanceSealFacts, payload: GovernanceFoundationPayload) {
	const boundRoles = operationRoles(facts, payload);
	if (boundRoles === "unavailable") return "unavailable" as const;
	const permission =
		payload.command === "transferOwnership" ? facts.management.ownership : facts.management.members;
	return governanceOperationTuples({
		policy: facts.policyDocument,
		managementPermissions: [permission],
		boundRoles,
	});
}

function resolveFactAuthority(facts: GovernanceSealFacts): GovernanceFactAuthority | "unavailable" {
	if (facts.factAuthority === "unbound") return "unavailable";
	if (facts.factAuthority !== undefined) return facts.factAuthority;
	return createGovernanceFactAuthority({ identity: "absent", resource: "absent" });
}

function proveCommandFacts(
	facts: GovernanceSealFacts,
	payload: GovernanceFoundationPayload,
): "ok" | "unavailable" {
	const authority = resolveFactAuthority(facts);
	if (authority === "unavailable") return "unavailable";
	const tuples = operationTuplesFor(facts, payload);
	if (tuples === "unavailable") return "unavailable";
	return sessionFactFree(facts.policyDocument, tuples, authority);
}

function provePartyFacts(
	facts: GovernanceSealFacts,
	payload: GovernanceFoundationPayload,
	fieldRoles: readonly string[],
): "ok" | "unavailable" {
	const authority = resolveFactAuthority(facts);
	if (authority === "unavailable") return "unavailable";
	const tuples = operationTuplesFor(facts, payload);
	if (tuples === "unavailable") return "unavailable";
	return governanceSessionFactGate(facts.policyDocument, fieldRoles, tuples, authority);
}

export function evaluateGovernancePartyGuards(
	input: GuardInput,
): Readonly<Record<string, string>> | "unavailable" {
	const evaluated = partyGuards(input);
	if (evaluated === "unavailable") return "unavailable";
	// Read alone, a pass whose count cannot be confirmed is not a pass.
	if (
		evaluated.countUnconfirmed &&
		Object.values(evaluated.guards).every((code) => code === "ALLOWED")
	)
		return "unavailable";
	return evaluated.guards;
}

/**
 * A party's guards, and whether its assignment count is confirmed within the binding bound.
 * `countUnconfirmed` is true when roles held by groups, which subject-only evidence cannot
 * attribute, could carry the count over the bound. The seal evidence then leaves a passing party
 * unconfirmed instead of failing the whole evidence, so another caller's answer does not change.
 */
function partyGuards(input: GuardInput):
	| {
			readonly guards: Readonly<Record<string, string>>;
			readonly countUnconfirmed: boolean;
	  }
	| "unavailable" {
	const required = governanceFoundationRequiredGuards(input.command.command, input.partyRole);
	if (
		!required ||
		input.facts.memberships === "unavailable" ||
		input.facts.owner === "unavailable" ||
		missingSharingRevision(input.facts.sharingRevision)
	)
		return "unavailable";
	const live = liveMemberships(input.facts.memberships, input.party, input.facts.now);
	if (!live) return "unavailable";
	const principals = input.principals ?? [input.party];
	const first = principals[0];
	if (!first || !sameSubject(first, input.party)) return "unavailable";
	const resolved = resolvedResource(input.facts);
	if (resolved === "unavailable") return "unavailable";
	const recovery =
		sameSubject(input.party, input.facts.owner) &&
		(input.command.command === "changeRole" || input.command.command === "revokeMember");
	const binding = partyGuardAssignments(input.facts, principals, resolved.parents, recovery);
	if (binding === "unavailable") return "unavailable";
	const assignments = recovery
		? binding.assignments.filter((assignment) => {
				const scope = assignmentScope(assignment);
				return (
					!binding.membershipEnds.has(assignment) ||
					!scope ||
					!sameSubject(scope.resource, input.facts.resource)
				);
			})
		: binding.assignments;
	const counted = binding.counted - (binding.assignments.length - assignments.length);
	// The direct check binds `counted` entries, and Core refuses a binding of more than 256. A
	// complete count over that bound is the same refusal here, not unreadable evidence.
	if (counted > MAX_BINDING_ASSIGNMENTS)
		return {
			guards: Object.freeze(Object.fromEntries(required.map((name) => [name, "NOT_GRANTED"]))),
			countUnconfirmed: false,
		};
	// Rows a team holds may be the party's too, and this evidence cannot tell.
	const countUnconfirmed = counted + binding.unseen > MAX_BINDING_ASSIGNMENTS;
	const owner = sameSubject(input.party, input.facts.owner);
	const revision = input.facts.sharingRevision;
	if (revision === "unavailable" || revision.length === 0) return "unavailable";
	const groups = principals.slice(1);
	const nextSharing =
		input.command.command === "grantRole" || input.command.command === "changeRole"
			? input.command.role
			: undefined;
	const currentSharing =
		input.command.command === "changeRole" || input.command.command === "revokeMember"
			? input.command.prior.role
			: undefined;
	const next =
		nextSharing === undefined ? undefined : mappedRole(input.facts.memberRoles, nextSharing);
	const current =
		currentSharing === undefined ? undefined : mappedRole(input.facts.memberRoles, currentSharing);
	const currentUnresolved =
		currentSharing !== undefined &&
		governanceUnresolvedRole(input.facts.memberRoles, currentSharing);
	if (
		(nextSharing !== undefined && next === undefined) ||
		(currentSharing !== undefined && current === undefined && !currentUnresolved)
	)
		return "unavailable";
	const grantedRoles = operationRoles(input.facts, input.command, false);
	if (grantedRoles === "unavailable") return "unavailable";
	if (provePartyFacts(input.facts, input.command, grantedRoles) !== "ok") return "unavailable";
	const authority = resolveFactAuthority(input.facts);
	if (authority === "unavailable") return "unavailable";
	if (
		!factProjectionMatches(
			authority,
			input.party,
			input.command.tenantId,
			revision,
			governanceSessionFreeAttributes(resolved.attributes),
		)
	)
		return "unavailable";
	let bound: BoundAuthorizer;
	let authorizer: ReturnType<typeof createAuthorizer>;
	try {
		authorizer = createAuthorizer(input.facts.policyDocument);
	} catch {
		return "unavailable";
	}
	const rebind = (assignments: readonly RoleAssignment[]) =>
		authorizer.bind({
			subject: { type: input.party.type, id: input.party.id },
			...(groups.length > 0 ? { principals: groups } : {}),
			assignments,
			context: {
				...(authority.context.tenant !== undefined
					? { tenant: { id: authority.context.tenant.id } }
					: {}),
				...(authority.context.sharing !== undefined
					? { sharing: { revision: authority.context.sharing.revision } }
					: {}),
			},
		} as never) as BoundAuthorizer;
	try {
		bound = rebind(assignments);
	} catch {
		return "unavailable";
	}
	const actor: DelegatingActor = {
		policy: input.facts.policyDocument,
		bound,
		resource: input.trusted,
		assignments,
		principals: principals as readonly ResourceRef[],
	};
	const ceiling = (roleName: string | undefined, lift: boolean): string => {
		if (owner) return "ALLOWED";
		// No rules to cover: only the owner's authority reaches a role that no longer resolves.
		if (lift && currentUnresolved)
			return input.ownerBacked === true ? "ALLOWED" : "AUTHORITY_UNAVAILABLE";
		if (roleName === undefined || !effectiveRules(actor.policy, roleName))
			return "AUTHORITY_UNAVAILABLE";
		try {
			const command = input.command;
			if (command.command === "transferOwnership") return "AUTHORITY_UNAVAILABLE";
			if (lift && !actorCoversRole(actor, roleName)) return "NOT_GRANTED";

			const now = input.facts.now;
			const endFor = (subject: ResourceRef) =>
				identityEnd(input.facts.identityExpiries, input.party, subject);
			return temporalCeiling(
				actor,
				{
					membershipEnds: binding.membershipEnds,
					...(input.facts.projection.identityEnds && {
						identityEnds: input.facts.projection.identityEnds,
					}),
					principalEnd: endFor,
					actorEnd: endFor(input.party),
					rebind,
				},
				{
					now,
					management: input.facts.management.members,
					target: command.target,
					current,
					currentEnd:
						command.prior.kind === "membership" ? (command.prior.expiresAt ?? Infinity) : now,
					next,
					nextEnd: command.command === "revokeMember" ? now : (command.expiresAt ?? Infinity),
				},
				lift ? "deny" : "allow",
			)
				? "ALLOWED"
				: "NOT_GRANTED";
		} catch {
			return "AUTHORITY_UNAVAILABLE";
		}
	};
	const guards: Record<string, string> = {};
	for (const name of required) {
		const code = guardCode(name, bound, input, actor, ceiling, next, current);
		if (code === "AUTHORITY_UNAVAILABLE") return "unavailable";
		guards[name] = code;
	}
	return { guards: Object.freeze(guards), countUnconfirmed };
}

/**
 * Core's decision, from the locked facts of one governance transaction, on whether `party` holds
 * `permission` on the facts' resource: the `management.governanceInspect` check of
 * `governance.listRequests()`. It binds exactly the assignments a party's seal guard binds (owner
 * row, live memberships, inheritance and identity rows) under the same fact authority, and maps
 * Core's answer: an allow is `"allowed"`, `NOT_GRANTED` or `EXPLICIT_DENY` is `"denied"`, and every
 * unreadable fact, unbound source, over-bound count or Core error is `"unavailable"`. Never an
 * allow by default.
 */
export async function governanceInspectDecision(
	facts: GovernanceSealFacts,
	party: GovernanceFoundationRef,
	permission: string,
	tenantId: string,
): Promise<"allowed" | "denied" | "unavailable"> {
	try {
		if (
			typeof permission !== "string" ||
			permission.length === 0 ||
			facts.memberships === "unavailable" ||
			facts.owner === "unavailable" ||
			missingSharingRevision(facts.sharingRevision) ||
			facts.subjectOnlyIncomplete === true
		)
			return "unavailable";
		const revision = facts.sharingRevision;
		if (revision === "unavailable") return "unavailable";
		const principals = await facts.principalClosure(party);
		if (principals === "unavailable") return "unavailable";
		const first = principals[0];
		if (!first || !sameSubject(first, party)) return "unavailable";
		const resolved = resolvedResource(facts);
		if (resolved === "unavailable") return "unavailable";
		const binding = partyGuardAssignments(facts, principals, resolved.parents);
		if (binding === "unavailable") return "unavailable";
		if (binding.counted > MAX_BINDING_ASSIGNMENTS) return "denied";
		if (binding.counted + binding.unseen > MAX_BINDING_ASSIGNMENTS) return "unavailable";
		const authority = resolveFactAuthority(facts);
		if (authority === "unavailable") return "unavailable";
		if (
			!factProjectionMatches(
				authority,
				party,
				tenantId,
				revision,
				governanceSessionFreeAttributes(resolved.attributes),
			)
		)
			return "unavailable";
		// The same fact gate a party guard runs, on the inspection permission: a rule reading a
		// session, request or unprojected fact (an `exists: false` allow, a deny the bound context
		// omits) cannot be decided from these facts, so the inspection is unavailable.
		const separator = permission.indexOf(":");
		const tuples = [
			{ type: permission.slice(0, separator), action: permission.slice(separator + 1) },
		];
		const fieldRoles = [...new Set(binding.assignments.map((assignment) => assignment.role))];
		if (
			separator <= 0 ||
			governanceSessionFactGate(facts.policyDocument, fieldRoles, tuples, authority) !== "ok"
		)
			return "unavailable";
		const trusted = trustedFor(facts);
		if (!trusted) return "unavailable";
		const groups = principals.slice(1);
		const bound = createAuthorizer(facts.policyDocument).bind({
			subject: { type: party.type, id: party.id },
			...(groups.length > 0 ? { principals: groups } : {}),
			assignments: binding.assignments,
			context: {
				...(authority.context.tenant !== undefined
					? { tenant: { id: authority.context.tenant.id } }
					: {}),
				...(authority.context.sharing !== undefined
					? { sharing: { revision: authority.context.sharing.revision } }
					: {}),
			},
		} as never) as BoundAuthorizer;
		const code = checkPermission(bound, permission, trusted);
		if (code === "ALLOWED") return "allowed";
		if (code === "NOT_GRANTED" || code === "EXPLICIT_DENY") return "denied";
		return "unavailable";
	} catch {
		return "unavailable";
	}
}

/**
 * Assignments Core sees for one party. The locked projection already holds every contribution the
 * SQL sources supply: this resource, transitive group principals, identity roles, and ancestor
 * scopes. A live row on this resource that the projection does not represent is incomplete.
 *
 * A membership stored on an ancestor reaches this resource only when the resource's type inherits,
 * exactly as `projectInheritedAssignments` decides it for a direct check. A flat type counts only
 * the rows stored on the resource itself, so a manager of the parent is not an approver here.
 * Identity-adapter assignments keep their own scope: they are application policy on both paths.
 *
 * `counted` is the length of the list the direct check binds for the same party: the owner row,
 * the memberships above, and every one of the closure's identity assignments wherever it applies,
 * because the direct check binds the identity adapter's complete list and Core counts all of it
 * toward its 256-entry bound before filtering by applicability. Identity rows that do not reach
 * this resource are counted but not bound.
 *
 * `unseen` is the number of identity rows held by a group outside the closure when the evidence is
 * subject-only. The direct check binds them for a member of that group, so the party's true count
 * lies between `counted` and `counted + unseen`.
 *
 * A row that reaches this resource and whose custom role no longer resolves could allow or deny
 * anything, so the party's authority is unavailable. `recovery` is the owner changing or revoking
 * a member: rows stored on the resource itself never bind the owner there, so an unresolved one
 * is skipped.
 */
function partyGuardAssignments(
	facts: GovernanceSealFacts,
	principals: readonly GovernanceFoundationRef[],
	ancestors: readonly GovernanceFoundationRef[],
	recovery = false,
):
	| {
			readonly assignments: readonly RoleAssignment[];
			readonly membershipEnds: ReadonlyMap<RoleAssignment, number>;
			readonly counted: number;
			readonly unseen: number;
	  }
	| "unavailable" {
	if (facts.memberships === "unavailable" || facts.owner === "unavailable") return "unavailable";
	const owner = facts.owner;
	const resource = facts.resource;
	const inherits = facts.inheritingTypes.has(resource.type);
	const assignments: RoleAssignment[] = [];
	const membershipEnds = new Map<RoleAssignment, number>();
	if (principals.some((principal) => sameSubject(principal, owner))) {
		assignments.push({
			subject: { type: owner.type, id: owner.id },
			role: facts.ownershipRole,
			scope: {
				resource: { type: resource.type, id: resource.id },
				appliesTo: "self",
			},
		} as RoleAssignment);
	}
	for (const row of facts.projection.memberships) {
		if (!principals.some((principal) => sameSubject(principal, row.subject))) continue;
		const onResource = sameSubject(row.scope, resource);
		const onAncestor = inherits && ancestors.some((ancestor) => sameSubject(ancestor, row.scope));
		if (!onResource && !onAncestor) continue;
		if (row.policyRole === GOVERNANCE_UNRESOLVED_POLICY_ROLE) {
			if (recovery && onResource) continue;
			return "unavailable";
		}
		if (row.policyRole.length === 0) return "unavailable";
		const assignment = {
			subject: { type: row.subject.type, id: row.subject.id },
			role: row.policyRole,
			scope: {
				resource: { type: row.scope.type, id: row.scope.id },
				appliesTo: onResource ? "self" : "descendants",
			},
		} as RoleAssignment;
		if (
			row.expiresAt !== null &&
			(!validEpochMs(row.expiresAt) ||
				preciseEnd(row.expiresAt, row.expiryRemainderMicros) <= facts.now)
		)
			return "unavailable";
		membershipEnds.set(
			assignment,
			preciseEnd(row.expiresAt ?? Infinity, row.expiryRemainderMicros),
		);
		assignments.push(assignment);
	}
	let offChain = 0;
	let unseen = 0;
	for (const assignment of facts.projection.identityAssignments) {
		if (!principals.some((principal) => sameSubject(principal, assignment.subject))) {
			if (facts.subjectOnlyGroupTypes?.has(assignment.subject.type)) unseen += 1;
			continue;
		}
		const scope = assignmentScope(assignment);
		if (!scope) return "unavailable";
		const onResource = sameSubject(scope.resource, resource);
		const onAncestor =
			scope.appliesTo === "descendants" &&
			ancestors.some((ancestor) => sameSubject(ancestor, scope.resource));
		if (!onResource && !onAncestor) {
			offChain += 1;
			continue;
		}
		assignments.push(assignment);
	}
	for (const membership of facts.memberships) {
		if (!principals.some((principal) => sameSubject(principal, membership.subject))) continue;
		if (membership.expiresAt !== null) {
			if (!validEpochMs(membership.expiresAt)) return "unavailable";
			if (preciseEnd(membership.expiresAt, membership.expiryRemainderMicros) <= facts.now) continue;
		}
		if (recovery && governanceUnresolvedRole(facts.memberRoles, membership.role)) continue;
		const role = mappedRole(facts.memberRoles, membership.role);
		if (!role) return "unavailable";
		const represented = assignments.some((assignment) => {
			const scope = assignmentScope(assignment);
			return (
				scope !== undefined &&
				sameSubject(assignment.subject, membership.subject) &&
				membershipEnds.get(assignment) ===
					preciseEnd(membership.expiresAt ?? Infinity, membership.expiryRemainderMicros) &&
				assignment.role === role &&
				sameSubject(scope.resource, resource)
			);
		});
		if (!represented) return "unavailable";
	}
	return { assignments, membershipEnds, counted: assignments.length + offChain, unseen };
}

function assignmentScope(
	assignment: RoleAssignment,
): { readonly resource: GovernanceFoundationRef; readonly appliesTo: string } | undefined {
	const scope = assignment.scope as {
		readonly resource?: { readonly type?: unknown; readonly id?: unknown };
		readonly appliesTo?: unknown;
	};
	if (typeof scope.resource?.type !== "string" || typeof scope.resource.id !== "string")
		return undefined;
	if (scope.appliesTo !== "self" && scope.appliesTo !== "descendants") return undefined;
	return {
		resource: { type: scope.resource.type, id: scope.resource.id },
		appliesTo: scope.appliesTo,
	};
}

function guardCode(
	name: GovernanceFoundationGuardName,
	bound: BoundAuthorizer,
	input: GuardInput,
	actor: DelegatingActor,
	ceiling: (roleName: string | undefined, lift: boolean) => string,
	next: string | undefined,
	current: string | undefined,
): string {
	if (name === "management.members")
		return checkPermission(bound, input.facts.management.members, input.trusted);
	if (name === "management.ownership")
		return checkPermission(bound, input.facts.management.ownership, input.trusted);
	if (name === "ceiling.next_role") return ceiling(next, false);
	if (name === "ceiling.current_role") return ceiling(current, true);
	if (!effectiveRules(actor.policy, input.facts.ownershipRole)) return "AUTHORITY_UNAVAILABLE";
	try {
		return actorCoversRole(actor, input.facts.ownershipRole) ? "ALLOWED" : "NOT_GRANTED";
	} catch {
		return "AUTHORITY_UNAVAILABLE";
	}
}

export async function governanceOwnerGuards(
	facts: GovernanceSealFacts,
	tenantId: string,
	party: GovernanceFoundationRef,
): Promise<
	| {
			readonly eligibility: "eligible" | "ineligible" | "unavailable";
			readonly guards: Readonly<Record<string, string>>;
	  }
	| "unavailable"
> {
	if (
		facts.policy === "unavailable" ||
		facts.incarnation === "unavailable" ||
		missingSharingRevision(facts.sharingRevision)
	)
		return "unavailable";
	const eligibility = await facts.partyEligibility(party);
	if (eligibility === "unavailable") return "unavailable";
	const trusted = trustedFor(facts);
	if (!trusted) return "unavailable";
	const command: GovernanceFoundationPayload = {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: "transferOwnership",
		tenantId,
		resource: { type: facts.resource.type, id: facts.resource.id, incarnation: facts.incarnation },
		target: party,
		formerOwner: { mode: "none" },
		prior: { kind: "ownership", owner: party, ownershipRevision: facts.sharingRevision },
	};
	const principals = await facts.principalClosure(party);
	if (principals === "unavailable") return "unavailable";
	const evaluated = partyGuards({
		facts,
		party,
		partyRole: "consenter",
		command,
		trusted,
		principals,
	});
	if (evaluated === "unavailable") return "unavailable";
	const guards = evaluated.guards;
	const confirmed = confirmable(facts, guards, eligibility, evaluated.countUnconfirmed);
	return confirmed === eligibility
		? { eligibility, guards }
		: { eligibility: confirmed, guards: unconfirmedGuards(guards) };
}

export interface GovernanceCountedSealParty {
	readonly approver: GovernanceFoundationRef;
	readonly closure: readonly GovernanceFoundationRef[] | "unavailable";
	readonly eligibility: "eligible" | "ineligible" | "unavailable";
	readonly guards: Readonly<Record<string, string>>;
}

function sealParty(party: GovernanceCountedSealParty): GovernanceCountedSealParty {
	return {
		approver: party.approver,
		closure: party.closure,
		eligibility: party.eligibility,
		guards: party.guards,
	};
}

/**
 * Drop DS-forbidden approvers from the party list the foundation counts.
 * An unresolved approver stays, marked unavailable, only when the DS-ok qualified
 * survivors do not already meet `required`. Transfer is not filtered here.
 */
export function governanceExcludeDsUnqualifiedParties(input: {
	readonly required: number;
	readonly parties: readonly (GovernanceCountedSealParty & {
		readonly decision: "approve" | "reject";
		readonly ds: "ok" | "forbidden" | "unavailable";
		readonly foundationQualified: boolean;
	})[];
}): GovernanceCountedSealParty[] {
	let qualified = 0;
	for (const party of input.parties) {
		if (party.decision === "approve" && party.ds === "ok" && party.foundationQualified)
			qualified += 1;
	}
	const survivorsMeet = qualified >= input.required;
	const result: GovernanceCountedSealParty[] = [];
	for (const party of input.parties) {
		if (party.decision !== "approve") {
			result.push(sealParty(party));
			continue;
		}
		if (party.ds === "forbidden") continue;
		if (party.ds !== "ok") {
			if (survivorsMeet) continue;
			result.push({
				approver: party.approver,
				closure: party.closure,
				eligibility: "unavailable",
				guards: party.guards,
			});
			continue;
		}
		result.push(sealParty(party));
	}
	return result;
}

function approverFoundationQualified(
	request: GovernanceFoundationRequest,
	party: GovernanceCountedSealParty,
	beneficiary: ReturnType<typeof governanceFoundationBeneficiary>,
): boolean {
	if (beneficiary === undefined || party.eligibility !== "eligible") return false;
	const required = governanceFoundationRequiredGuards(request.payload.command, "approver");
	if (!required) return false;
	for (const name of required) {
		if (party.guards[name] !== "ALLOWED") return false;
	}
	return (
		governanceFoundationIndependence(
			party.approver,
			party.closure,
			request.requester,
			request.payload.target,
			beneficiary,
		) === "independent"
	);
}

/** Proven DS deny, expressed as the approver guard set so admission is unqualified. */
function explicitDenyGuards(
	command: GovernanceFoundationPayload["command"],
): Readonly<Record<string, string>> | undefined {
	const required = governanceFoundationRequiredGuards(command, "approver");
	if (!required) return undefined;
	const guards: Record<string, string> = {};
	for (const name of required) guards[name] = "EXPLICIT_DENY";
	return Object.freeze(guards);
}

export async function governanceSealEvidence(
	request: GovernanceFoundationRequest,
	facts: GovernanceSealFacts,
): Promise<GovernanceFoundationSealEvidence | "unavailable"> {
	const liveOwner = facts.owner;
	if (facts.memberships === "unavailable" || liveOwner === "unavailable") return "unavailable";
	const now = readGovernanceFoundationClock(() => facts.now);
	if (!now.ok) return "unavailable";
	const prior = governanceLivePrior(
		request.payload,
		facts.memberships,
		liveOwner,
		facts.sharingRevision,
		facts.now,
	);
	const current =
		facts.incarnation === "unavailable" || prior === "unavailable"
			? "unavailable"
			: { incarnation: facts.incarnation, prior };
	const trusted = trustedFor(facts);
	if (!trusted) return "unavailable";
	if (proveCommandFacts(facts, request.payload) !== "ok") return "unavailable";
	const mode = governanceFoundationTransferInitiation(request);
	const groupTargetUnresolved = unresolvedGroupTarget(facts);
	const ownerBacked =
		sameSubject(request.requester, liveOwner) ||
		request.decisions.some(
			(decision) => decision.decision === "approve" && sameSubject(decision.approver, liveOwner),
		);
	const closures = new Map<string, readonly GovernanceFoundationRef[] | "unavailable">();
	const unconfirmed = new Set<string>();
	const built: (GovernanceCountedSealParty & {
		readonly decision: "approve" | "reject";
		readonly guardsReady: boolean;
	})[] = [];
	for (const decision of request.decisions) {
		const eligibility = await facts.partyEligibility(decision.approver);
		const transfer = request.payload.command === "transferOwnership";
		// A rejection we cannot read might be qualified. The transfer DS actor (prior owner,
		// sponsor or consenter) is mandatory. An extra approval is unresolved instead.
		const failClosed =
			decision.decision === "reject" ||
			(transfer && sameSubject(decision.approver, request.payload.prior.owner));
		if (eligibility === "unavailable") {
			if (failClosed) return "unavailable";
			closures.set(governanceActorKey(decision.approver), "unavailable");
			built.push({
				approver: decision.approver,
				closure: "unavailable",
				eligibility,
				guards: {},
				decision: decision.decision,
				guardsReady: false,
			});
			continue;
		}
		const closure = await facts.principalClosure(decision.approver);
		if (closure === "unavailable") {
			if (failClosed) return "unavailable";
			closures.set(governanceActorKey(decision.approver), "unavailable");
			built.push({
				approver: decision.approver,
				closure: "unavailable",
				eligibility,
				guards: {},
				decision: decision.decision,
				guardsReady: false,
			});
			continue;
		}
		closures.set(governanceActorKey(decision.approver), closure);
		const sponsor =
			mode === "owner_sponsor" &&
			transfer &&
			sameSubject(decision.approver, request.payload.prior.owner);
		const evaluated = partyGuards({
			facts,
			party: decision.approver,
			partyRole: sponsor ? "sponsor" : "approver",
			command: request.payload,
			trusted,
			principals: closure,
			ownerBacked,
		});
		if (evaluated === "unavailable") {
			if (failClosed) return "unavailable";
			built.push({
				approver: decision.approver,
				closure,
				eligibility,
				guards: {},
				decision: decision.decision,
				guardsReady: false,
			});
			continue;
		}
		const guards = evaluated.guards;
		const confirmed = confirmable(facts, guards, eligibility, evaluated.countUnconfirmed);
		const left = confirmed !== eligibility;
		if (left) unconfirmed.add(JSON.stringify([decision.approver.type, decision.approver.id]));
		const unresolved = groupTargetUnresolved && wouldCount(confirmed, guards);
		built.push({
			approver: decision.approver,
			closure: unresolved ? "unavailable" : closure,
			eligibility: confirmed,
			guards: left ? unconfirmedGuards(guards) : guards,
			decision: decision.decision,
			guardsReady: true,
		});
	}
	const remember = async (subject: GovernanceFoundationRef) => {
		const key = governanceActorKey(subject);
		if (closures.has(key)) return;
		closures.set(key, await facts.principalClosure(subject));
	};
	await remember(liveOwner);
	await remember(request.payload.target);
	if (request.payload.command === "transferOwnership") await remember(request.payload.prior.owner);
	let owner: GovernanceFoundationSealEvidence["owner"];
	if (mode === "owner_consent") {
		if (request.payload.command !== "transferOwnership") return "unavailable";
		const guards = await governanceOwnerGuards(
			facts,
			request.tenantId,
			request.payload.prior.owner,
		);
		if (guards === "unavailable") return "unavailable";
		owner = guards;
	}
	let revokedRole: GovernanceFoundationSealEvidence["revokedRole"];
	let revokedEffect: ReturnType<typeof classifyGovernanceFoundationRevokedEffect> = undefined;
	if (request.payload.command === "revokeMember") {
		const sharingRole = request.payload.prior.role;
		const mapped = mappedRole(facts.memberRoles, sharingRole);
		// The rules of a role that no longer resolves are unknown: assume it carries a deny, so the
		// target counts as the beneficiary and cannot approve its own removal through a group.
		const roleClosure = governanceUnresolvedRole(facts.memberRoles, sharingRole)
			? [{ role: sharingRole, effects: ["deny" as const] }]
			: mapped
				? governanceRoleClosure(facts.policyDocument, sharingRole, mapped)
				: undefined;
		if (!roleClosure) return "unavailable";
		revokedEffect = classifyGovernanceFoundationRevokedEffect(sharingRole, roleClosure);
		if (!revokedEffect) return "unavailable";
		revokedRole = {
			role: sharingRole,
			policyRolePair: request.policyRolePair,
			closure: roleClosure,
		};
	}
	const resolved = resolvedResource(facts);
	if (resolved === "unavailable") return "unavailable";
	const chain = [{ type: facts.resource.type, id: facts.resource.id }, ...resolved.parents];
	const recorded = governanceRecordInheritanceProof(request, {
		...(sameSubject(request.requester, liveOwner) &&
			(request.payload.command === "revokeMember" || request.payload.command === "changeRole") && {
				recoveryEligibility: await facts.partyEligibility(liveOwner),
			}),
		recoveryStanding(principals) {
			const guards = evaluateGovernancePartyGuards({
				facts,
				party: liveOwner,
				principals,
				partyRole: "approver",
				command: request.payload,
				trusted,
			});
			if (guards === "unavailable") return "unavailable";
			const management = guards["management.members"];
			if (management === "ALLOWED") return "ok";
			return management === "EXPLICIT_DENY"
				? "forbidden"
				: management === "NOT_GRANTED"
					? "not_granted"
					: "unavailable";
		},
		...(facts.identityExpiries && { identityExpiries: facts.identityExpiries }),
		policy: facts.policyDocument,
		inheritingTypes: facts.inheritingTypes,
		chain,
		projection: facts.projection,
		memberRoles: facts.memberRoles,
		ownershipRole: facts.ownershipRole,
		owner: liveOwner,
		targetKind: facts.targetKind,
		closures,
	});
	if (recorded !== "ok") return "unavailable";
	const expiries = reliedAuthorityExpiries(facts, chain, closures);
	if (expiries === "unavailable") return "unavailable";
	let parties: GovernanceCountedSealParty[];
	if (request.payload.command === "transferOwnership" || facts.policy === "unavailable") {
		parties = built.map((party) => sealParty(party));
	} else {
		const beneficiary = governanceFoundationBeneficiary(request, facts.targetKind, revokedEffect);
		if (beneficiary === undefined) return "unavailable";
		parties = governanceExcludeDsUnqualifiedParties({
			required: Math.max(facts.policy.threshold, 1),
			parties: built.map((party) => {
				// A party left unconfirmed by incomplete subject-only evidence: its delegation proof
				// read the same incomplete closure, so a "forbidden" there is not proven either.
				const left = unconfirmed.has(JSON.stringify([party.approver.type, party.approver.id]));
				const proof = governanceDsActorResult(request, party.approver);
				const actor = left && proof === "forbidden" ? "unavailable" : proof;
				// A proven deny must stay on the party. Dropping it makes admission unavailable.
				const provenDeny =
					party.decision === "approve" && actor === "forbidden"
						? explicitDenyGuards(request.payload.command)
						: undefined;
				const ds =
					provenDeny !== undefined
						? "ok"
						: actor === "forbidden"
							? "forbidden"
							: !party.guardsReady || actor !== "ok"
								? "unavailable"
								: "ok";
				return {
					approver: party.approver,
					closure: party.closure,
					eligibility: party.eligibility,
					guards: provenDeny ?? party.guards,
					decision: party.decision,
					ds,
					foundationQualified:
						provenDeny === undefined &&
						party.guardsReady &&
						ds === "ok" &&
						approverFoundationQualified(request, party, beneficiary),
				};
			}),
		});
	}
	const evidence: GovernanceFoundationSealEvidence = {
		now,
		expiries,
		policy:
			facts.policy === "unavailable"
				? "unavailable"
				: { pair: facts.policy.pair, threshold: facts.policy.threshold },
		current,
		target: {
			// An ineligible target is still refused; an eligible one whose members cannot be seen
			// leaves the seal unavailable.
			eligibility:
				groupTargetUnresolved && facts.targetEligibility === "eligible"
					? "unavailable"
					: facts.targetEligibility,
			kind: facts.targetKind,
		},
		parties,
		...(owner ? { owner } : {}),
		...(revokedRole ? { revokedRole } : {}),
	};
	if (unconfirmed.size > 0) UNCONFIRMED.set(evidence, unconfirmed);
	return evidence;
}
